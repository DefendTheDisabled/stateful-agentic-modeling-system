/**
 * CP-stm-086 stage A, step 3 — realm registry (D14), the session-index background run
 * (D12 steps 2, 5, 6; D6 slicing), maintenance awaiting nothing (D7), and the tie-safe batch
 * cursor (Fresh recheck N4).
 *
 * E1-B: the v1 session-index runner is retired. What it composed stays tested on the shared functions (batch core,
 * pending drain, orphan cleanup); its start / single-flight / disposal / maintenance arms are re-tested on the ACTUAL
 * v2 indexer in the last describe of this file. Retired without replacement (named in the ledger): the tick-gap
 * duty-cycle run, the v1 start guards, the per-page fetch count and the runner's step selection.
 *
 * Author: Partner-Opus 2026-10-14 (CP-stm-086 §7.2, §7.3 items 10, 11, 16, 17).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  processSessionBatch,
  indexSessionBatchSync,
  readSessionBatchCursor,
  embedPendingChunks,
  drainPendingSessionEmbeddings,
  cleanupOrphanedSessionIndexSliced,
  fetchSessionBatchPage,
  indexSessionPart,
  SESSION_EMBEDDING_CURSOR_KEY,
  SESSION_EMBEDDING_CURSOR_ID_KEY,
} from '../../src/session/session-embeddings.js';
import { createBusyBackoff, createSliceController } from '../../src/session/background-slice.js';
import {
  createOwnerToken,
  tryAcquireSingleFlight,
  singleFlightHolder,
  releaseSingleFlightOwner,
  normalizeRegistryPath,
} from '../../src/core/single-flight-registry.js';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { gpuAttributedBatch, unitTestVector, plantLegacyProvenance, provenanceCount, TEST_VECTOR_ATTRIBUTION } from '../fixtures/cp106-vectors.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import { createOpenCodeTestDb, seedOpenCodeData, ensureSessionFTS, PROJECT_IDS, PROJECT_DIRS, SESSION_IDS, testOwnership, TEST_SOURCE_KEY } from './session-test-helpers.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Activation } from '../../src/host/v2/activation.js';
import { createSessionIndexer, indexProgress } from '../../src/host/v2/session-index.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { migratedDb } from '../fixtures/cp108-families.js';
import { v2Database, seedSession as seedHostSession, seedMessage as seedHostMessage } from '../host/v2/fixtures/v2-db.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

function vectorFor(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < text.length; i++) v[i % EMBEDDING_DIMENSIONS] += text.charCodeAt(i) / 1000;
  v[0] += 1;
  // CP-stm-106 G1: storeVector admits only unit-norm vectors.
  return unitTestVector(v);
}

class GatedProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;
  allNull = false;
  /** Item 0 of each call is null (a mixed result). */
  firstNull = false;
  calls = 0;
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  private enteredResolve: (() => void) | null = null;
  entered: Promise<void> = Promise.resolve();
  hold(): void {
    this.gate = new Promise(r => { this.releaseGate = r; });
    this.entered = new Promise(r => { this.enteredResolve = r; });
  }
  release(): void { this.releaseGate?.(); this.gate = null; }
  async embedDocument(t: string) { return vectorFor(t); }
  async embedQuery(t: string) { return vectorFor(t); }
  // CP-stm-106 §2.4.4 (G1): an unattributed query vector is refused, so the semantic route needs
  // the query's space too (the same synthetic GPU space as the stored vectors).
  async embedQueryAttributed(t: string) { return { vector: vectorFor(t), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION }; }
  async embedDocumentBatch(texts: string[]) { return (await this.embedDocumentBatchAttributed(texts)).vectors as (Float32Array | null)[]; }
  async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    this.calls++;
    this.enteredResolve?.();
    if (this.gate) await this.gate;
    const vectors = texts.map((t, i) => (this.allNull || (this.firstNull && i === 0) ? null : vectorFor(t)));
    return gpuAttributedBatch(vectors) as unknown as ReportedEmbeddings;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function insertSession(db: Database, id: string, projectId = PROJECT_IDS.MAIN): void {
  db.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, 0, 0)')
    .run(id, projectId, id);
}

function insertTextMessage(db: Database, sessionId: string, id: string, role: 'user' | 'assistant', time: number, text: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, time, time, JSON.stringify({ role }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
}

function indexedMessageCount(samsDb: Database, sessionId?: string): number {
  return sessionId
    ? samsDb.query<{ c: number }, [string]>('SELECT COUNT(DISTINCT message_index) AS c FROM session_message_embeddings WHERE session_id = ?').get(sessionId)!.c
    : samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c;
}

let dbCounter = 0;
function uniqueDbPath(): string {
  dbCounter += 1;
  return `C:\\cp086-test\\${crypto.randomUUID()}-${dbCounter}\\.state\\sams.db`;
}

// ─── D14 registry ──────────────────────────────────────────────

describe('CP-stm-086 D14 — realm single-flight registry', () => {
  test('keys are resolved and case-folded on Windows', () => {
    const a = normalizeRegistryPath('C:\\Proj\\.state\\sams.db');
    const b = normalizeRegistryPath('c:/proj/./.state/sams.db');
    if (process.platform === 'win32') expect(a).toBe(b);
    else expect(a).not.toBe(''); // POSIX: case-sensitive by design
  });

  test('one entry per key; only the creating lease clears it; owner release clears all its entries', () => {
    const path = uniqueDbPath();
    const ownerA = createOwnerToken('a');
    const ownerB = createOwnerToken('b');
    const leaseA = tryAcquireSingleFlight('session-index-run', path, ownerA)!;
    expect(leaseA.held).toBe(true);
    expect(tryAcquireSingleFlight('session-index-run', path.toUpperCase(), ownerB)).toBeNull();
    // A different kind on the same path is independent.
    const backupA = tryAcquireSingleFlight('backup', path, ownerA)!;
    expect(backupA).not.toBeNull();

    // Owner disposal releases both of A's entries.
    expect(releaseSingleFlightOwner(ownerA).length).toBe(2);
    expect(singleFlightHolder('session-index-run', path)).toBeNull();

    // B takes over; A's stale lease can never clear B's entry.
    const leaseB = tryAcquireSingleFlight('session-index-run', path, ownerB)!;
    expect(leaseA.release()).toBe(false);
    expect(singleFlightHolder('session-index-run', path)).toBe(ownerB);
    expect(leaseB.release()).toBe(true);
    expect(singleFlightHolder('session-index-run', path)).toBeNull();
  });

  test('the registry lives on globalThis under a Symbol.for key (shared by separately loaded copies)', () => {
    const slot = (globalThis as Record<symbol, unknown>)[Symbol.for('dtd.sams.single-flight-registry')] as { schema: number; entries: Map<string, unknown> };
    const path = uniqueDbPath();
    const lease = tryAcquireSingleFlight('file-index', path, createOwnerToken('slot'))!;
    expect(slot.schema).toBe(1);
    expect(slot.entries.has(lease.key)).toBe(true);
    lease.release();
  });
});

// ─── N4 tie-safe batch cursor ─────────────────────────────────

describe('CP-stm-086 recheck N4 — the batch cursor is safe at same-millisecond ties', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    insertSession(sessionDb, 'ses_tie');
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  function seedTieGroup(n: number, time = 5_000): void {
    insertTextMessage(sessionDb, 'ses_tie', 'msg_before', 'user', time - 1, 'before the tie');
    for (let i = 0; i < n; i++) insertTextMessage(sessionDb, 'ses_tie', `msg_tie_${i}`, i % 2 ? 'assistant' : 'user', time, `tie member ${i}`);
    insertTextMessage(sessionDb, 'ses_tie', 'msg_after', 'assistant', time + 1, 'after the tie');
  }

  test('a fetch limit that splits a tie group skips nothing (old code skipped the rest)', async () => {
    seedTieGroup(3);
    for (let i = 0; i < 10; i++) {
      const r = await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 2 });
      if (r.fetched === 0) break;
    }
    expect(indexedMessageCount(samsDb, 'ses_tie')).toBe(5);
  });

  test('a tie group larger than one batch still progresses', async () => {
    seedTieGroup(7);
    let calls = 0;
    for (; calls < 20; calls++) {
      const r = await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 2 });
      if (r.fetched === 0) break;
    }
    expect(calls).toBeLessThan(20);
    expect(indexedMessageCount(samsDb, 'ses_tie')).toBe(9);
  });

  test('a time-budget commit inside a tie group skips nothing', () => {
    seedTieGroup(4);
    let clock = 0;
    const slicer = createSliceController({ budgetMs: 1, now: () => (clock += 5), sleep: async () => {} });
    let transactions = 0;
    for (;;) {
      const r = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: 50, slicer });
      if (r.fetched === 0) break;
      expect(r.consumed).toBe(1); // every check reads as a spent budget: one message per transaction
      transactions++;
    }
    expect(transactions).toBe(6);
    expect(indexedMessageCount(samsDb, 'ses_tie')).toBe(6);
  });

  function rawCursor(): { integer: string; companion: unknown } {
    const get = (key: string) => samsDb.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)!.value;
    return { integer: get(SESSION_EMBEDDING_CURSOR_KEY), companion: JSON.parse(get(SESSION_EMBEDDING_CURSOR_ID_KEY)) };
  }

  test('the integer cursor key stays a plain integer; a stop inside a group writes it one ms back (audit C1)', async () => {
    seedTieGroup(3);
    // Page [msg_before, msg_tie_0] is full, so the 5000 group may continue past it.
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 2 });
    const split = rawCursor();
    expect(split.integer).toMatch(/^\d+$/);
    expect(parseInt(split.integer, 10)).toBe(4_999);
    expect(split.companion).toEqual({ t: 5_000, id: 'msg_tie_0' });
    // This build resumes exactly after msg_tie_0 ...
    expect(readSessionBatchCursor(samsDb)).toEqual({ time: 5_000, id: 'msg_tie_0' });
    // ... and an older build (19d18de: `time_created > cursor`) re-reads the whole group, skipping none.
    const oldBuildNext = sessionDb.query<{ id: string }, [number]>(
      "SELECT id FROM message WHERE session_id = 'ses_tie' AND time_created > ? ORDER BY time_created, id"
    ).all(parseInt(split.integer, 10)).map(r => r.id);
    expect(oldBuildNext).toEqual(['msg_tie_0', 'msg_tie_1', 'msg_tie_2', 'msg_after']);
  });

  test('a stop where the group is known complete writes the message time itself (audit C1)', async () => {
    seedTieGroup(3);
    // A page that is not full ends at msg_after (5001): nothing at 5001 follows it.
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 50 });
    const done = rawCursor();
    expect(parseInt(done.integer, 10)).toBe(5_001);
    expect(done.companion).toEqual({ t: 5_001, id: 'msg_after' });
    expect(readSessionBatchCursor(samsDb)).toEqual({ time: 5_001, id: 'msg_after' });
  });

  test('CALIBRATION (audit C1) - with the integer at t, an older build skips the rest of a split group', () => {
    seedTieGroup(3);
    // What 90b429d..be9f737 wrote after the same split: integer 5000.
    const oldBuildNext = sessionDb.query<{ id: string }, [number]>(
      "SELECT id FROM message WHERE session_id = 'ses_tie' AND time_created > ? ORDER BY time_created, id"
    ).all(5_000).map(r => r.id);
    expect(oldBuildNext).toEqual(['msg_after']); // msg_tie_1 and msg_tie_2 skipped
  });

  test('a legacy integer-only cursor resumes AT its time; a stale companion is ignored', () => {
    seedTieGroup(2);
    // Legacy: old code consumed the whole 5000 group and wrote only the integer.
    samsDb.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, '5000', datetime('now'))").run(SESSION_EMBEDDING_CURSOR_KEY);
    samsDb.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))")
      .run(SESSION_EMBEDDING_CURSOR_ID_KEY, JSON.stringify({ t: 4_000, id: 'msg_tie_1' })); // older pair, e.g. a rollback window
    expect(readSessionBatchCursor(samsDb)).toEqual({ time: 5_000, id: '' });
    const r = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: 50 });
    // Re-reads the 5000 group (idempotent) and the later message; never skips.
    expect(r.consumed).toBe(3);
    expect(indexedMessageCount(samsDb, 'ses_tie')).toBe(3);
  });
});

// ─── GPT recheck A6: positions are fresh after every yield ─────

describe('CP-stm-086 GPT recheck A6 — no position map survives a yield', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.OTHER, '/o');
    insertSession(sessionDb, 'ses_a6');
    for (let i = 0; i < 5; i++) insertTextMessage(sessionDb, 'ses_a6', `msg_a6_${i}`, i % 2 ? 'assistant' : 'user', 1_000 + i * 10, `unique a6 text number${i}`);
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  /** One message per transaction, with `between` run at every slice boundary. */
  function runSlices(between: (sliceNo: number) => void): void {
    let clock = 0;
    const slicer = createSliceController({ budgetMs: 1, now: () => (clock += 5), sleep: async () => {} });
    for (let n = 0; n < 50; n++) {
      const r = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: 50, slicer });
      if (r.fetched === 0) return;
      between(n);
    }
  }

  test('a deletion between slices: session_search then session_read return the right message', async () => {
    runSlices(n => {
      if (n === 0) {
        // OpenCode deletes msg_a6_1 (parts cascade) after the first slice indexed msg_a6_0.
        sessionDb.exec("DELETE FROM part WHERE message_id = 'msg_a6_1'; DELETE FROM message WHERE id = 'msg_a6_1'");
      }
    });
    const { sessionSearch, sessionRead } = await import('../../src/session/session-access.js');
    for (const [id, expectedPosition] of [['msg_a6_2', 1], ['msg_a6_3', 2], ['msg_a6_4', 3]] as const) {
      const n = id.slice(-1);
      const hits = await sessionSearch(sessionDb, samsDb, null, { query: `number${n}`, session_id: 'ses_a6', limit: 5 });
      const hit = hits.find(h => h.content_excerpt?.includes(`number${n}`));
      expect({ id, position: hit?.message_index }).toEqual({ id, position: expectedPosition });
      const read = sessionRead(sessionDb, { session_id: 'ses_a6', offset: hit!.message_index, limit: 1 });
      expect(read[0]?.message_id).toBe(id);
    }
    // No row sits at or beyond the session's end.
    const maxIndex = samsDb.query<{ m: number }, []>("SELECT MAX(message_index) AS m FROM session_message_embeddings WHERE session_id = 'ses_a6'").get()!.m;
    expect(maxIndex).toBe(3);
  });

  test('an older-timestamped message imported between slices: later rows take fresh positions', async () => {
    runSlices(n => {
      if (n === 0) {
        // After msg_a6_0 (t=1000) is indexed at position 0, an import lands BEFORE it (t=995).
        insertTextMessage(sessionDb, 'ses_a6', 'msg_a6_imp', 'user', 995, 'imported older text numberimp');
      }
    });
    const { sessionSearch, sessionRead } = await import('../../src/session/session-access.js');
    // Rows written after the import use the current order: imp=0, a6_0=1, a6_1=2, ...
    for (const [id, expectedPosition] of [['msg_a6_1', 2], ['msg_a6_2', 3], ['msg_a6_3', 4], ['msg_a6_4', 5]] as const) {
      const n = id.slice(-1);
      const hits = await sessionSearch(sessionDb, samsDb, null, { query: `number${n}`, session_id: 'ses_a6', limit: 5 });
      const hit = hits.find(h => h.content_excerpt?.includes(`number${n}`));
      expect({ id, position: hit?.message_index }).toEqual({ id, position: expectedPosition });
      const read = sessionRead(sessionDb, { session_id: 'ses_a6', offset: hit!.message_index, limit: 1 });
      expect(read[0]?.message_id).toBe(id);
    }
    // Accepted stage-A residual (D16, GPT A4): the row written before the import keeps its old
    // position, and the import itself lies behind the cursor - stage B's verifier repairs both.
    const stale = samsDb.query<{ m: number }, []>(
      "SELECT MIN(message_index) AS m FROM session_message_embeddings WHERE session_id = 'ses_a6'").get()!.m;
    expect(stale).toBe(0);
    expect(indexedMessageCount(samsDb, 'ses_a6')).toBe(5);
  });

  test('a deletion between slices: the semantic and the project-scoped routes return the right message too (audit C6)', async () => {
    const provider = new GatedProvider();
    let clock = 0;
    const slicer = createSliceController({ budgetMs: 1, now: () => (clock += 5), sleep: async () => {} });
    for (let n = 0; n < 50; n++) {
      const r = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: provider, vecAvailable: VEC_AVAILABLE, ownership: testOwnership(), batchSize: 50, slicer });
      if (r.fetched === 0) break;
      if (n === 0) sessionDb.exec("DELETE FROM part WHERE message_id = 'msg_a6_1'; DELETE FROM message WHERE id = 'msg_a6_1'");
    }
    const { sessionSearch, sessionSearchWithProject, sessionRead } = await import('../../src/session/session-access.js');

    // Project-scoped route: the project's sams.db opened by path, read-only, keyword only.
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'cp086-c6-'));
    const samsDbPath = join(dir, 'sams.db');
    writeFileSync(samsDbPath, samsDb.serialize());
    const resolved = {
      scope: 'single' as const, projectPath: '/p', samsDbPath, samsProjectUuid: 'cp086-c6',
      opencodeProjectId: PROJECT_IDS.MAIN, projectName: 'cp086-c6',
    };
    try {
      for (const [id, expectedPosition] of [['msg_a6_2', 1], ['msg_a6_3', 2], ['msg_a6_4', 3]] as const) {
        const n = id.slice(-1);
        const scoped = await sessionSearchWithProject(sessionDb, samsDb, null, { query: `number${n}`, session_id: 'ses_a6', limit: 5 }, resolved, null);
        // Integration-3: under CP-stm-084 the 'all' scope returns { results, partial_failures };
        // this single-project route returns rows. Narrow explicitly (CP-084's own tests do too).
        if (!Array.isArray(scoped)) throw new Error('Expected single-project rows');
        const hit = scoped.find(h => h.content_excerpt?.includes(`number${n}`));
        expect({ id, route: 'project', position: hit?.message_index }).toEqual({ id, route: 'project', position: expectedPosition });
        expect(sessionRead(sessionDb, { session_id: 'ses_a6', offset: hit!.message_index, limit: 1 })[0]?.message_id).toBe(id);
      }
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the file briefly */ }
    }

    if (!VEC_AVAILABLE) return;
    // Semantic route: vectors for every row, then a query whose vector is the message's own.
    await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController() });
    for (const [id, expectedPosition] of [['msg_a6_2', 1], ['msg_a6_3', 2], ['msg_a6_4', 3]] as const) {
      const n = id.slice(-1);
      const text = `unique a6 text number${n}`;
      const hits = await sessionSearch(sessionDb, samsDb, provider, { query: text, session_id: 'ses_a6', limit: 5 });
      const hit = hits.find(h => h.content_excerpt?.includes(`number${n}`));
      expect({ id, route: 'semantic', position: hit?.message_index, vector: hit?.match_type !== 'keyword' })
        .toEqual({ id, route: 'semantic', position: expectedPosition, vector: true });
      expect(sessionRead(sessionDb, { session_id: 'ses_a6', offset: hit!.message_index, limit: 1 })[0]?.message_id).toBe(id);
    }
  });

  test('a session whose directory changes to another project between slices is not indexed further', () => {
    // CP-stm-094 E: ownership is the recorded directory. Its certificate came from MAIN, so the
    // contradictory OTHER content is refused rather than written over own history.
    runSlices(n => {
      if (n === 1) sessionDb.prepare('UPDATE session SET directory = ? WHERE id = ?').run(PROJECT_DIRS.OTHER, 'ses_a6');
    });
    expect(indexedMessageCount(samsDb, 'ses_a6')).toBe(2);
  });

  test('CONTROL: a repository-ID change alone does not move the session (directory unchanged)', () => {
    runSlices(n => {
      if (n === 1) sessionDb.exec(`UPDATE session SET project_id = '${PROJECT_IDS.OTHER}' WHERE id = 'ses_a6'`);
    });
    expect(indexedMessageCount(samsDb, 'ses_a6')).toBe(5);
  });
});

// ─── D12 step 5 pending drain ─────────────────────────────────

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 D12 step 5 — the pending drain', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    const created = createTestDb();
    samsDb = created.db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    // A backlog with nothing new to fetch: everything indexed, every row pending.
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  function pending(): number {
    return samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'pending'").get()!.c;
  }

  test('drains a backlog with no new messages, over several passes', async () => {
    const backlog = pending();
    expect(backlog).toBeGreaterThan(5);
    // Nothing new to fetch: every message is already indexed, so only the drain has work.
    expect(fetchSessionBatchPage({ sessionDb, samsDb, ownership: testOwnership(), limit: 512 }).candidates).toHaveLength(0);
    const result = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: new GatedProvider(), slicer: createSliceController() });
    expect(result).toMatchObject({ passes: 2, embedded: backlog, pendingRemaining: 0, writeFailed: false, claimsStranded: 0 });
    expect(pending()).toBe(0);
  });

  test('waits for the drain mutex instead of skipping', async () => {
    const holder = new GatedProvider();
    holder.hold();
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id NOT IN (SELECT MAX(id) FROM session_message_embeddings)");
    // Real time's fire-and-forget drain holds the mutex on one row.
    const realTime = embedPendingChunks(samsDb, holder, 1);
    await holder.entered;
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status = 'complete'");

    const background = new GatedProvider();
    let finished = false;
    const drain = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: background, slicer: createSliceController() })
      .then(r => { finished = true; return r; });
    await sleep(50);
    expect(finished).toBe(false);
    expect(background.calls).toBe(0);
    holder.release();
    await realTime;
    const result = await drain;
    expect(background.calls).toBeGreaterThan(0);
    expect(result.pendingRemaining).toBe(0);
  });

  test('several waiters: each re-tests and acquires in turn; a disposed waiter wakes, aborts and passes the mutex on', async () => {
    const holder = new GatedProvider();
    holder.hold();
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id NOT IN (SELECT MAX(id) FROM session_message_embeddings)");
    const realTime = embedPendingChunks(samsDb, holder, 1);
    await holder.entered;
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status = 'complete'");

    const disposed = new AbortController();
    const order: string[] = [];
    const providerA = new GatedProvider();
    const providerC = new GatedProvider();
    const waiterA = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: providerA, slicer: createSliceController() })
      .then(r => { order.push('A'); return r; });
    const waiterB = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: new GatedProvider(), slicer: createSliceController({ signal: disposed.signal }) })
      .then(() => { order.push('B-ok'); }, (err: Error) => { order.push(`B-${err.name}`); });
    const waiterC = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: providerC, slicer: createSliceController() })
      .then(r => { order.push('C'); return r; });
    await sleep(30);
    disposed.abort(); // B is disposed while still waiting
    holder.release();
    await realTime;
    const [a, , c] = await Promise.all([waiterA, waiterB, waiterC]);

    expect(order).toContain('B-SliceAbortedError');
    expect(a.pendingRemaining + c.pendingRemaining).toBe(0);
    expect(providerA.calls + providerC.calls).toBeGreaterThan(0);
    expect(samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'in_progress'").get()!.c).toBe(0);
    // The mutex is free afterwards: a real-time drain is not skipped.
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE id = (SELECT MAX(id) FROM session_message_embeddings)");
    expect(await embedPendingChunks(samsDb, new GatedProvider(), 5)).toBe(1);
  });

  // CP-stm-106 G1: CP-106 commit 1a2c4c0 (ISC 6641; tests/lifecycle/cp106-recovery-disposal) makes
  // disposal perform ZERO database access, replacing CP-086's best-effort release against a closing
  // connection. The claims therefore wait, in_progress, for the next startup reset; nothing completes.
  test('disposal during an embedding await: no vector is written and the claims wait for the next startup reset', async () => {
    const backlog = pending();
    const provider = new GatedProvider();
    provider.hold();
    const disposed = new AbortController();
    const drain = drainPendingSessionEmbeddings({
      samsDb, embeddingProvider: provider, slicer: createSliceController({ signal: disposed.signal }),
    }).then(() => 'finished', (err: Error) => err.name);
    await provider.entered;
    disposed.abort();
    provider.release();
    expect(await drain).toBe('SliceAbortedError');
    expect(samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'complete'").get()!.c).toBe(0);
    const claimed = samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'in_progress'").get()!.c;
    expect(claimed).toBeGreaterThan(0);
    expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_session_messages').get()!.c).toBe(0);
    expect(pending() + claimed).toBe(backlog);
  });

  test('stops when a pass makes no progress', async () => {
    const provider = new GatedProvider();
    provider.allNull = true;
    const backlog = pending();
    const result = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController() });
    expect(result.passes).toBe(1);
    expect(result.embedded).toBe(0);
    expect(result.pendingRemaining).toBe(backlog);
  });
});

// ─── Audit C4: roles other than user and assistant are counted ─

describe('CP-stm-086 audit C4 - the batch counts roles outside D2 premise', () => {
  test('a system-role message is consumed, not indexed, and counted', () => {
    const sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    insertSession(sessionDb, 'ses_roles');
    insertTextMessage(sessionDb, 'ses_roles', 'msg_r0', 'user', 100, 'role check user');
    sessionDb.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run('msg_r1', 'ses_roles', 110, 110, JSON.stringify({ role: 'system' }));
    insertTextMessage(sessionDb, 'ses_roles', 'msg_r2', 'assistant', 120, 'role check assistant');
    const samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    try {
      const slice = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: 50 });
      expect(slice.consumed).toBe(3);
      expect(slice.otherRoles).toBe(1);
      expect(indexedMessageCount(samsDb, 'ses_roles')).toBe(2);
    } finally {
      sessionDb.close();
      cleanupDb(samsDb);
    }
  });
});

// ─── Audit S4: deleted-session cleanup in the background run ──

describe('CP-stm-086 audit S4 - orphan cleanup is sliced (CP-stm-094 E5: source-matched absence only)', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.OTHER, '/o');
    for (const sid of ['ses_keep', 'ses_gone', 'ses_back', 'ses_moved']) {
      insertSession(sessionDb, sid);
      for (let m = 0; m < 30; m++) insertTextMessage(sessionDb, sid, `${sid}_${m}`, m % 2 ? 'assistant' : 'user', 1_000 + m, `orphan fixture ${sid} ${m}`);
    }
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 500 });
    // Provenance on every index row (it must follow the deletions). CP-stm-106 §2.4.2/§2.8 (G1):
    // provenance replaced attribution as the record readers rely on, and CP-106 code never writes
    // vector_attribution (the one-time job empties it), so pre-CP-106 attribution rows stay as planted.
    const { recordVectorAttribution } = await import('../../src/core/schema.js');
    for (const { id } of samsDb.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').all()) {
      recordVectorAttribution(samsDb, 'vec_session_messages', id, 'cpu/q8', 'batch');
      plantLegacyProvenance(samsDb, 'vec_session_messages', id);
    }
    // OpenCode deletes two sessions from this store; a third's directory changes to another project.
    for (const sid of ['ses_gone', 'ses_back']) {
      sessionDb.exec(`DELETE FROM part WHERE session_id = '${sid}'; DELETE FROM message WHERE session_id = '${sid}'; DELETE FROM session WHERE id = '${sid}'`);
    }
    sessionDb.prepare('UPDATE session SET directory = ? WHERE id = ?').run(PROJECT_DIRS.OTHER, 'ses_moved');
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  const rowsOf = (sid: string) => samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_message_embeddings WHERE session_id = ?').get(sid)!.c;
  const ftsOf = (sid: string) => samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_content_fts WHERE session_id = ?').get(sid)!.c;
  const recordOf = (sid: string) => samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_index_directories WHERE session_id = ?').get(sid)!.c;
  const attributionCount = () => samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM vector_attribution WHERE vec_table = 'vec_session_messages'").get()!.c;

  test('the sliced cleanup deletes the gone sessions across several transactions; a moved session and the live one are untouched', async () => {
    expect(rowsOf('ses_gone')).toBe(30);
    // Tiny slices: the 60 deletions span several transactions.
    const slicer = createSliceController({ budgetMs: 0.01 });
    const result = await cleanupOrphanedSessionIndexSliced({
      sessionDb, samsDb, vecAvailable: VEC_AVAILABLE, sourceKey: TEST_SOURCE_KEY, slicer, backoff: createBusyBackoff(slicer),
    });
    expect([rowsOf('ses_gone'), ftsOf('ses_gone'), rowsOf('ses_back'), ftsOf('ses_back')]).toEqual([0, 0, 0, 0]);
    expect([recordOf('ses_gone'), recordOf('ses_back')]).toEqual([0, 0]); // the record goes with the last chunk
    // No directory-mismatch purge: the moved session keeps its rows and its certificate.
    expect([rowsOf('ses_moved'), ftsOf('ses_moved'), recordOf('ses_moved')]).toEqual([30, 30, 1]);
    expect(rowsOf('ses_keep')).toBe(30);
    expect(provenanceCount(samsDb, 'vec_session_messages')).toBe(60); // the live and moved sessions' provenance remains
    expect(attributionCount()).toBe(120); // CP-106 never writes vector_attribution
    expect(result).toMatchObject({ orphanSessions: 2, deletedRows: 60, deletedSessions: 2, busyGaveUp: false });
    expect(slicer.finish().slices).toBeGreaterThan(3);
  });

  test('another producer\'s gone session is not this store\'s to delete; its producer may', async () => {
    const otherSource = process.platform === 'win32' ? 'w1:d:/elsewhere/opencode-v2.db' : 'p1:/elsewhere/opencode-v2.db';
    samsDb.prepare('UPDATE session_index_directories SET source_key = ? WHERE session_id = ?').run(otherSource, 'ses_back');
    const slicer = createSliceController({ budgetMs: 10_000 });
    const mine = await cleanupOrphanedSessionIndexSliced({
      sessionDb, samsDb, vecAvailable: VEC_AVAILABLE, sourceKey: TEST_SOURCE_KEY, slicer, backoff: createBusyBackoff(slicer),
    });
    expect(mine).toMatchObject({ orphanSessions: 1, deletedSessions: 1, deletedRows: 30 });
    expect([rowsOf('ses_gone'), rowsOf('ses_back')]).toEqual([0, 30]);
    const slicer2 = createSliceController({ budgetMs: 10_000 });
    const theirs = await cleanupOrphanedSessionIndexSliced({
      sessionDb, samsDb, vecAvailable: VEC_AVAILABLE, sourceKey: otherSource, slicer: slicer2, backoff: createBusyBackoff(slicer2),
    });
    expect(theirs).toMatchObject({ orphanSessions: 1, deletedSessions: 1, deletedRows: 30 });
    expect(rowsOf('ses_back')).toBe(0);
  });

  test('Opus recheck S5: each cleanup transaction deletes at most 16 rows, so its COMMIT stays in a short slice', async () => {
    // Count the rows each COMMIT covers: a TEMP trigger counts deletions, a wrapper on exec
    // reads and resets the count at every COMMIT. 97073fb/d19d873 deleted a whole 30-row
    // session per transaction under a generous slice budget.
    samsDb.exec(`
      CREATE TEMP TABLE cp086_deleted (n INTEGER NOT NULL);
      INSERT INTO cp086_deleted (n) VALUES (0);
      CREATE TEMP TRIGGER cp086_count_delete AFTER DELETE ON main.session_message_embeddings
      BEGIN UPDATE cp086_deleted SET n = n + 1; END;`);
    const perCommit: number[] = [];
    const exec = samsDb.exec.bind(samsDb);
    (samsDb as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      const r = exec(sql);
      if (sql === 'COMMIT') {
        perCommit.push(samsDb.query<{ n: number }, []>('SELECT n FROM cp086_deleted').get()!.n);
        exec('UPDATE cp086_deleted SET n = 0');
      }
      return r;
    };
    try {
      const slicer = createSliceController({ budgetMs: 10_000 }); // the slice budget never ends a transaction here
      const result = await cleanupOrphanedSessionIndexSliced({
        sessionDb, samsDb, vecAvailable: VEC_AVAILABLE, sourceKey: TEST_SOURCE_KEY, slicer, backoff: createBusyBackoff(slicer),
      });
      expect(result).toMatchObject({ orphanSessions: 2, deletedRows: 60, deletedSessions: 2, busyGaveUp: false });
      expect(perCommit.reduce((a, b) => a + b, 0)).toBe(60);
      expect(Math.max(...perCommit)).toBeLessThanOrEqual(16);
      expect(slicer.finish().slices).toBeGreaterThanOrEqual(4); // one transaction per slice
    } finally {
      (samsDb as unknown as { exec: (sql: string) => unknown }).exec = exec;
    }
    expect([rowsOf('ses_gone'), rowsOf('ses_back'), rowsOf('ses_moved'), rowsOf('ses_keep')]).toEqual([0, 0, 30, 30]);
  });

  describe('GPT recheck F09 - absence is re-tested in every deletion transaction (CP-stm-094 E5: revival wins)', () => {
    /**
     * Cleanup with a slicer whose yields run `onYield` (at most once, when `when()` holds): the
     * deleted session reappears in its producing store and real time indexes a fresh message.
     */
    const cleanupWithRevival = async (when: (yieldNo: number) => boolean) => {
      let fired = false;
      let yieldNo = 0;
      const slicer = createSliceController({
        budgetMs: 0.001, // every maybeYield yields
        sleep: async () => {
          yieldNo++;
          if (fired || !when(yieldNo)) return;
          fired = true;
          // A restore/import brings the session back with its history, then real time continues it.
          insertSession(sessionDb, 'ses_back');
          for (let m = 0; m < 30; m++) insertTextMessage(sessionDb, 'ses_back', `ses_back_${m}`, m % 2 ? 'assistant' : 'user', 1_000 + m, `orphan fixture ses_back ${m}`);
          insertTextMessage(sessionDb, 'ses_back', 'ses_back_new', 'user', 9_000, 'written after the revival');
          await indexSessionPart({
            ownership: testOwnership(), samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
            part: { id: 'part_ses_back_new', sessionID: 'ses_back', messageID: 'ses_back_new', type: 'text', text: 'written after the revival' },
          } as Parameters<typeof indexSessionPart>[0]);
        },
      });
      const result = await cleanupOrphanedSessionIndexSliced({
        sessionDb, samsDb, vecAvailable: VEC_AVAILABLE, sourceKey: TEST_SOURCE_KEY, slicer, backoff: createBusyBackoff(slicer),
      });
      return { fired, result };
    };

    test('revived after discovery, before its first deletion: every row stays, the fresh one too', async () => {
      // Yield 1 follows the session list, yield 2 the orphan lookup; deletions start after it.
      const { fired, result } = await cleanupWithRevival(n => n === 2);
      expect(fired).toBe(true);
      expect(rowsOf('ses_back')).toBe(31);
      expect(rowsOf('ses_gone')).toBe(0); // the still-gone session is cleaned as before
      expect(result).toMatchObject({ orphanSessions: 2, deletedSessions: 1, revivedSessions: 1, deletedRows: 30 });
    });

    test('revived between two deletion transactions: the rest stays, the fresh row too', async () => {
      const { fired, result } = await cleanupWithRevival(() => rowsOf('ses_back') > 0 && rowsOf('ses_back') < 30);
      expect(fired).toBe(true);
      expect(rowsOf('ses_back')).toBe(30 - 16 + 1); // one 16-row transaction ran before the revival
      expect(recordOf('ses_back')).toBe(1);
      expect(result).toMatchObject({ deletedSessions: 1, revivedSessions: 1, deletedRows: 30 + 16 });
    });

    test('CONTROL: still gone - the session is deleted as before', async () => {
      const { fired, result } = await cleanupWithRevival(() => false);
      expect(fired).toBe(false);
      expect([rowsOf('ses_gone'), rowsOf('ses_back'), rowsOf('ses_keep'), rowsOf('ses_moved')]).toEqual([0, 0, 30, 30]);
      expect(result).toMatchObject({ deletedSessions: 2, revivedSessions: 0, deletedRows: 60 });
    });
  });
});

// ─── GPT audit (be9f737): fractional times, disposal after an all-null call, BEGIN faults ─

describe('CP-stm-086 GPT audit - fractional time_created never repeats a message', () => {
  test('imported fractional times (and a fractional tie) progress and index once', async () => {
    const sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    insertSession(sessionDb, 'ses_frac');
    insertTextMessage(sessionDb, 'ses_frac', 'msg_f0', 'user', 1_000.5, 'fractional zero');
    insertTextMessage(sessionDb, 'ses_frac', 'msg_f1', 'assistant', 1_000.5, 'fractional one');
    insertTextMessage(sessionDb, 'ses_frac', 'msg_f2', 'user', 1_001.25, 'fractional two');
    const samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    try {
      const fetched: number[] = [];
      for (let i = 0; i < 6; i++) {
        const r = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: 1 });
        fetched.push(r.fetched);
        if (r.fetched === 0) break;
      }
      // be9f737 rounded the cursor down and refetched msg_f0 forever: 1, 1, 1, 1, 1, 1.
      expect(fetched).toEqual([1, 1, 1, 0]);
      expect(indexedMessageCount(samsDb, 'ses_frac')).toBe(3);
      expect(readSessionBatchCursor(samsDb)).toEqual({ time: 1_001.25, id: 'msg_f2' });
    } finally {
      sessionDb.close();
      cleanupDb(samsDb);
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 GPT audit - the drain after disposal, BEGIN faults and await accounting', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
  });
  afterEach(() => {
    if (samsDb.inTransaction) samsDb.exec('ROLLBACK');
    sessionDb.close();
    cleanupDb(samsDb);
  });

  const count = (status: string) => samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = ?').get(status)!.c;

  // GPT code audit F02: every result kind returning after disposal - not only vectors.
  // CP-stm-106 G1: after disposal nothing touches the database (commit 1a2c4c0, ISC 6641), so the
  // claims stay in_progress for the next startup reset instead of a best-effort release.
  for (const result of ['all-null', 'mixed', 'all vectors'] as const) {
    test(`an embedding call that returns ${result} after disposal writes nothing`, async () => {
      const total = samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c;
      const provider = new GatedProvider();
      provider.allNull = result === 'all-null';
      provider.firstNull = result === 'mixed';
      provider.hold();
      const abort = new AbortController();
      // Disposal ends the drain quietly, by throwing or by returning: the outcome name is not the predicate.
      const drain = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController({ signal: abort.signal }) })
        .then(() => 'finished', (err: Error) => err.name);
      await provider.entered;
      abort.abort();
      provider.release();
      await drain;
      expect(count('complete')).toBe(0);
      expect(count('failed')).toBe(0);
      expect(count('in_progress')).toBe(total);
      expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_session_messages').get()!.c).toBe(0);
    });
  }

  test('disposal while waiting for the drain mutex: the waiter never reaches the provider', async () => {
    // Another drain holds the mutex with its embedding call out.
    const holderProvider = new GatedProvider();
    holderProvider.hold();
    const holding = embedPendingChunks(samsDb, holderProvider, 1);
    await holderProvider.entered;

    const provider = new GatedProvider();
    const abort = new AbortController();
    const waiter = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController({ signal: abort.signal }) })
      .then(() => 'finished', (err: Error) => err.name);
    await sleep(100); // the drain reaches the mutex and waits for it
    abort.abort();
    holderProvider.release();
    await holding;
    expect(await waiter).toBe('SliceAbortedError');
    expect(provider.calls).toBe(0);
  });

  test('a BEGIN fault in the vector write: no foreign rollback, a typed write failure, no rejection', async () => {
    const provider = new GatedProvider();
    provider.hold();
    const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController() });
    await provider.entered;
    // Another owner's transaction is open on this connection when the write tries to begin.
    samsDb.exec('BEGIN');
    samsDb.exec("INSERT INTO project_meta (key, value) VALUES ('cp086_foreign_tx', '1')");
    provider.release();
    const result = await drained; // be9f737: rejected ("cannot start a transaction within a transaction")
    expect(result.writeFailed).toBe(true);
    expect(result.embedded).toBe(0);
    // The foreign transaction is still open and intact; SAMS rolled nothing back.
    expect(samsDb.inTransaction).toBe(true);
    expect(samsDb.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'cp086_foreign_tx'").get()?.value).toBe('1');
    samsDb.exec('COMMIT');
    expect(count('complete')).toBe(0);
    // The claims could not be released inside the foreign transaction: stranded, counted, and
    // released by the next drain pass on this connection, which then embeds them.
    expect(result.claimsStranded).toBeGreaterThan(0);
    expect(count('in_progress')).toBe(result.claimsStranded);
    const next = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: new GatedProvider(), slicer: createSliceController() });
    expect(next.embedded).toBe(result.claimsStranded);
    expect(count('in_progress')).toBe(0);
    expect(count('pending')).toBe(0);
  });

  /** Make the n-th `BEGIN IMMEDIATE` after `arm()` fail with a non-busy error. */
  function failNthBegin(n: number): { arm(): void; restore(): void } {
    const realExec = samsDb.exec.bind(samsDb);
    let armed = false;
    let seen = 0;
    samsDb.exec = ((sql: string) => {
      if (armed && sql === 'BEGIN IMMEDIATE' && ++seen === n) throw new Error('cp086 simulated BEGIN failure');
      return realExec(sql);
    }) as typeof samsDb.exec;
    return { arm: () => { armed = true; }, restore: () => { samsDb.exec = realExec as typeof samsDb.exec; } };
  }

  test('GPT F03: the first BEGIN of the result write fails: zero progress, a typed write failure, claims back to pending', async () => {
    const total = count('pending');
    const provider = new GatedProvider();
    provider.hold();
    const fault = failNthBegin(1);
    try {
      const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController() });
      await provider.entered;
      fault.arm();
      provider.release();
      const result = await drained; // be9f737: rejected and left the claims in_progress
      expect(result).toMatchObject({ embedded: 0, writeFailed: true, claimsStranded: 0 });
    } finally {
      fault.restore();
    }
    expect(count('in_progress')).toBe(0);
    expect(count('pending')).toBe(total);
    expect(samsDb.inTransaction).toBe(false);
  });

  test('GPT F03: a later sub-transaction\'s BEGIN fails: earlier commits are reported, the rest go back to pending', async () => {
    const total = count('pending');
    expect(total).toBeGreaterThan(2);
    const provider = new GatedProvider();
    provider.hold();
    // One row per write transaction (a fake clock spends the budget on every row).
    let clock = 0;
    const slicer = createSliceController({ budgetMs: 1, now: () => (clock += 5), sleep: async () => {} });
    const fault = failNthBegin(2);
    try {
      const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer, maxPasses: 1 });
      await provider.entered;
      fault.arm();
      provider.release();
      const result = await drained;
      expect(result).toMatchObject({ embedded: 1, writeFailed: true, claimsStranded: 0 });
    } finally {
      fault.restore();
    }
    expect(count('complete')).toBe(1);
    expect(count('in_progress')).toBe(0);
    expect(count('pending')).toBe(total - 1);
  });

  test('GPT F04: time spent waiting for the drain mutex is neither slice work nor rested for', async () => {
    const holderProvider = new GatedProvider();
    holderProvider.hold();
    const holding = embedPendingChunks(samsDb, holderProvider, 1);
    await holderProvider.entered;
    const slicer = createSliceController();
    const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: new GatedProvider(), slicer, maxPasses: 1 });
    await sleep(400);
    holderProvider.release();
    await holding;
    await drained;
    const stats = slicer.finish();
    expect(stats.longestSliceMs).toBeLessThan(200);
    expect(stats.restMs).toBeLessThan(200);
  });

  test('time spent awaiting the embedding call is neither slice work nor rested for', async () => {
    const provider = new GatedProvider();
    provider.hold();
    const slicer = createSliceController();
    const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer, maxPasses: 1 });
    await provider.entered;
    await sleep(400);
    provider.release();
    await drained;
    const stats = slicer.finish();
    // be9f737 counted the 400 ms await as work in one slice, then rested at least as long.
    expect(stats.longestSliceMs).toBeLessThan(200);
    expect(stats.restMs).toBeLessThan(200);
  });
});

// ─── The actual v2 indexer (E1-B: replaces the retired v1 runner's start / lease / disposal / maintenance arms) ───

/**
 * A native indexer over a one-project host store: a migrated SAMS database, a v2 host store of `sessions` x
 * `perSession` user messages, and one Activation per indexer (each its own lease owner). Adapted from the P7 unit
 * fixture (tests/host/v2/p7-index.test.ts) without its vector-family arrangement, which these cases do not need.
 */
function nativeIndexerFixture(sessions: number, perSession: number) {
  const root = mkdtempSync(join(tmpdir(), 'cp086-native-'));
  writeFileSync(join(root, 'OWNER.md'), 'Owner: Assistant-Sonnet (E1-B session-index test rebinding)\nSynthetic native-indexer fixture; test-owned cleanup after termination.\n');
  const host = v2Database(join(root, 'host.db')), db = migratedDb();
  host.exec(`CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE _acf_message_update(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER);
    CREATE TABLE _acf_session_history(session_id TEXT PRIMARY KEY,generation TEXT,removed_seq INTEGER);`);
  ensureSessionFTS(db);
  for (const [key, value] of [['project_name', 'cp086-native'], ['project_uuid', 'cp086-native'], ['backup_change_counter', '0']]) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
  }
  let hostMessages = 0;
  for (let s = 0; s < sessions; s++) {
    seedHostSession(host, `ses_native_${s}`);
    for (let m = 1; m <= perSession; m++) {
      seedHostMessage(host, `ses_native_${s}`, m, 'user', { text: `native fixture ${s} ${m}` });
      hostMessages++;
    }
  }
  const dbPath = join(root, 'sams.db');
  const state = {
    db, readDb: db, dbPath, projectPath: 'C:/repository/sub-a', vecAvailable: true, embeddingProvider: null,
    backgroundEmbeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS, federation: { current: { state: 'disabled' } },
    federationDb: null, federationReadDb: null,
  } as unknown as SAMSPluginState;
  const activations: Activation[] = [];
  const indexer = () => {
    const activation = new Activation(`${root}#${activations.length}`);
    activations.push(activation);
    let sourceReads = 0;
    const runner = createSessionIndexer(state, activation, () => { sourceReads++; return host; });
    return { activation, runner, sourceReads: () => sourceReads };
  };
  return {
    db, host, dbPath, hostMessages, indexer,
    async close(): Promise<void> {
      for (const activation of activations) await activation.cleanup();
      host.close();
      db.close();
    },
  };
}

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 D12/D14 on the actual v2 indexer', () => {
  test('two indexers on one database (two activations) run once; the blocked one is served when the key frees', async () => {
    const f = nativeIndexerFixture(1, 3);
    try {
      const a = f.indexer(), b = f.indexer();
      expect(a.runner.start('startup')).toBe('background_started');
      expect(b.runner.start('startup')).toBe('background_running'); // the key is held by the first activation's run
      expect(a.runner.start('maintenance')).toBe('background_running'); // its own run is in flight
      expect(b.sourceReads()).toBe(0);
      await a.runner.whenIdle();
      // The release hands the blocked indexer's demand to it: it runs once, without a second trigger.
      for (let i = 0; i < 100 && !b.sourceReads(); i++) await sleep(20);
      expect(b.sourceReads()).toBeGreaterThan(0);
      await b.runner.whenIdle();
      expect(singleFlightHolder('session-index-run', f.dbPath)).toBeNull();
      expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled' });
      expect(indexedMessageCount(f.db)).toBe(f.hostMessages);
    } finally {
      await f.close();
    }
  });

  test('disposal: an activation disposed mid-run stops quietly and frees the key; its indexer starts nothing afterwards; a survivor starts', async () => {
    const f = nativeIndexerFixture(1, 3);
    try {
      const a = f.indexer(), b = f.indexer();
      expect(a.runner.start('startup')).toBe('background_started');
      await a.activation.cleanup(); // disposal mid-run: admission closes and the run aborts
      expect(f.db.inTransaction).toBe(false);
      await a.runner.whenIdle();
      expect(singleFlightHolder('session-index-run', f.dbPath)).toBeNull();
      expect(a.runner.start('maintenance')).toBe('skipped_disposed');
      expect(b.runner.start('maintenance')).toBe('background_started');
      await b.runner.whenIdle();
      expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled' });
      expect(indexedMessageCount(f.db)).toBe(f.hostMessages);
    } finally {
      await f.close();
    }
  });

  test('a reconciled native cleanup-only run retires an absent owned session but does not catch up a fresh one', async () => {
    const f = nativeIndexerFixture(1, 3);
    try {
      const { runner } = f.indexer();
      const ids = () => f.db.query('SELECT DISTINCT session_id FROM session_message_embeddings ORDER BY session_id')
        .all().map(row => (row as { session_id: string }).session_id);
      expect(runner.start('startup')).toBe('background_started');
      await runner.whenIdle();
      expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled' });
      expect(ids()).toEqual(['ses_native_0']);
      f.host.query('DELETE FROM session_v2 WHERE id = ?').run('ses_native_0');
      seedHostSession(f.host, 'ses_native_new');
      seedHostMessage(f.host, 'ses_native_new', 1, 'user', { text: 'fresh fixture row' });
      expect(runner.start('maintenance', { cleanupOnly: true })).toBe('background_started');
      await runner.whenIdle();
      expect(ids()).toEqual([]);
      expect(runner.start('maintenance')).toBe('background_started');
      await runner.whenIdle();
      expect(ids()).toEqual(['ses_native_new']);
    } finally {
      await f.close();
    }
  });

  test('maintenance Task 5/6 start the actual v2 indexer and return; the host store is then indexed', async () => {
    const f = nativeIndexerFixture(1, 3);
    try {
      const a = f.indexer(), calls: unknown[][] = [];
      for (const [key, value] of [['session_counter', '25'], ['migration_status', 'adopted'], ['hook_enabled', 'true']]) {
        f.db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
      }
      const result = await runProgrammaticMaintenance(f.db, 20, {
        sessionDb: f.host, sessionScopeReady: true, vecAvailable: false, budgetMs: 10_000,
        startSessionIndexRun: (...args) => { calls.push(args); return a.runner.start(...args); },
      });
      expect(calls).toEqual([['maintenance']]);
      expect(result.tasks_run).toContain('session_indexing_backfill:background_started');
      expect(result.tasks_run).toContain('session_orphan_cleanup:in_session_index_run');
      // Tasks 6-9 are reached (the 22-128 s Task 5 starved them every time, CP E8). CP-stm-090 B-L1 removed
      // tasks 7 (spacing_recalculation) and 8 (passive_decay).
      for (const task of ['session_orphan_cleanup', 'stale_session_closure', 'file_embedding_backfill',
        'file_embedding_orphan_cleanup', 'federation_project_pruning']) {
        expect({ task, ran: result.tasks_run.some(t => t.startsWith(task)) }).toEqual({ task, ran: true });
      }
      expect(result.tasks_skipped).toEqual([]);
      await a.runner.whenIdle();
      expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled' });
      expect(indexedMessageCount(f.db)).toBe(f.hostMessages);
    } finally {
      await f.close();
    }
  });
});
