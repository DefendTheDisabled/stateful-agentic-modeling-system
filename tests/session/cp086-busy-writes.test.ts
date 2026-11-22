/**
 * CP-stm-086 audit S2 - session-index writes never hold OpenCode's thread on a busy write lock.
 *
 * Another connection (an older build's VACUUM, a long batch transaction) holds SQLite's write
 * lock. Every background write (batch slices, drain claims and result writes, the run summary),
 * the real-time indexing write and the backup marker claim take the lock with a short wait and
 * defer: the run backs off and retries, real time retries on a timer, the claim skips. The old
 * code waited the connection's 5 s busy timeout on the thread - and, since the holder's own
 * release is a timer on that same thread, the full 5 s.
 *
 * E1-B: the retired v1 runner's batch-slice and summary-write arms are gone. The batch slice's busy contract is tested
 * on the shared function (`indexSessionBatchSync`, `shortBusyWait`); the actual v2 indexer's back-off under a held
 * lock is the last describe of this file.
 *
 * Author: Partner-Opus 2026-10-14 (CP-stm-086 audit S2).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  processSessionBatch,
  indexSessionBatchSync,
  indexSessionPart,
  drainPendingSessionEmbeddings,
  embedPendingChunks,
  readSessionBatchCursor,
  createRealtimeIndexGate,
} from '../../src/session/session-embeddings.js';
import { createBusyBackoff, createSliceController } from '../../src/session/background-slice.js';
import { Activation } from '../../src/host/v2/activation.js';
import { createSessionIndexer, indexProgress } from '../../src/host/v2/session-index.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { migratedDb } from '../fixtures/cp108-families.js';
import { v2Database, seedSession as seedHostSession, seedMessage as seedHostMessage } from '../host/v2/fixtures/v2-db.js';
import { claimBackupMarker } from '../../src/lifecycle/backup.js';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { applyConnectionPragmas, loadExtensions } from '../../src/core/database.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MAX_BATCH_SIZE, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { gpuAttributedBatch, unitTestVector } from '../fixtures/cp106-vectors.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_IDS, PROJECT_DIRS, testOwnership } from './session-test-helpers.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Opus recheck C14: drain tests skip visibly without sqlite-vec instead of passing empty. */
const VEC_AVAILABLE = (() => {
  const probe = new Database(':memory:');
  try {
    return loadExtensions(probe).vecLoaded;
  } catch {
    return false;
  } finally {
    probe.close();
  }
})();

/**
 * Opus recheck M1: bound on the thread gap when a drain gives its claims back with the lock
 * held. Row-by-row releases measured 7.3 s at the default 128-claim pass; one statement under
 * one short wait is ~50 ms.
 */
const M1_GAP_BOUND_MS = 300;

/**
 * Bound on any thread gap while the lock is held elsewhere. The old code waited the 5 s busy
 * timeout on the thread (calibrated: 5,000-10,000 ms gaps); the new code waits ~50 ms plus a
 * slice. The bound sits far from both so host load (other suites, I/O) cannot flip it; slice
 * length itself is measured in the field (R1 a).
 */
const GAP_BOUND_MS = 1_000;

function openFileSams(path: string): { db: Database; vecAvailable: boolean } {
  const db = new Database(path);
  applyConnectionPragmas(db); // production connection settings: WAL, 5 s busy timeout, synchronous NORMAL
  // These tests measure lock waits. A commit past 1,000 WAL pages checkpoints synchronously
  // with an fsync that a loaded disk can stretch past a second; keep that out of the gaps.
  db.exec('PRAGMA wal_autocheckpoint = 0');
  applySchema(db);
  let vecAvailable = false;
  try {
    vecAvailable = loadExtensions(db).vecLoaded;
    if (vecAvailable) applyVecSchema(db);
  } catch { /* FTS-only */ }
  return { db, vecAvailable };
}

function vectorFor(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < text.length; i++) v[i % EMBEDDING_DIMENSIONS] += text.charCodeAt(i) / 1000;
  v[0] += 1;
  // CP-stm-106 G1: storeVector admits only unit-norm vectors.
  return unitTestVector(v);
}

class HoldableProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;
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
  async embedDocumentBatch(texts: string[]) { return (await this.embedDocumentBatchAttributed(texts)).vectors as (Float32Array | null)[]; }
  async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    this.enteredResolve?.();
    if (this.gate) await this.gate;
    const vectors = texts.map(t => vectorFor(t));
    return gpuAttributedBatch(vectors) as unknown as ReportedEmbeddings;
  }
}

function insertSession(db: Database, id: string): void {
  db.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, 0, 0)')
    .run(id, PROJECT_IDS.MAIN, id);
}

function insertTextMessage(db: Database, sessionId: string, id: string, role: 'user' | 'assistant', time: number, text: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, time, time, JSON.stringify({ role }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
}

async function measureTickGaps(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
  }, 5);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return Math.max(maxGapMs, performance.now() - last);
}

describe('CP-stm-086 audit S2 - writes defer on a busy write lock instead of blocking the thread', () => {
  let dir: string;
  let path: string;
  let samsDb: Database;
  let vecAvailable: boolean;
  let holder: Database;
  let sessionDb: Database;
  let total: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cp086-busy-'));
    path = join(dir, 'sams.db');
    ({ db: samsDb, vecAvailable } = openFileSams(path));
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    holder = new Database(path);
    holder.exec('PRAGMA busy_timeout = 0');

    sessionDb = createOpenCodeTestDb();
    sessionDb.exec(`
      CREATE INDEX message_session_time_created_id_idx ON message(session_id, time_created, id);
      CREATE INDEX part_message_id_id_idx ON part(message_id, id);`);
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    total = 0;
    for (let s = 0; s < 4; s++) {
      insertSession(sessionDb, `ses_busy_${s}`);
      for (let m = 0; m < 50; m++) {
        insertTextMessage(sessionDb, `ses_busy_${s}`, `msg_busy_${s}_${m}`, m % 2 ? 'assistant' : 'user', 1_000 + s * 1_000 + m, `busy fixture ${s} ${m}`);
        total++;
      }
    }
  }, 30_000);
  afterEach(() => {
    try { if (holder.inTransaction) holder.exec('ROLLBACK'); } catch { /* ignore */ }
    holder.close();
    samsDb.close();
    sessionDb.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the WAL files briefly; the run root is temporary */ }
  }, 30_000);

  const indexed = () => samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c;

  test('a batch slice defers on a busy write lock instead of blocking the thread, writes nothing, and loses nothing once the lock frees', async () => {
    holder.exec('BEGIN IMMEDIATE');
    const before = readSessionBatchCursor(samsDb);
    const maxGap = await measureTickGaps(async () => {
      const t0 = performance.now();
      const slice = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: total, shortBusyWait: true });
      expect(slice.busy).toBe(true);
      expect(slice.consumed).toBe(0);
      expect(performance.now() - t0).toBeLessThan(GAP_BOUND_MS);
    });
    expect(maxGap).toBeLessThan(GAP_BOUND_MS);
    expect(indexed()).toBe(0);
    expect(readSessionBatchCursor(samsDb)).toEqual(before);
    holder.exec('COMMIT');
    const done = indexSessionBatchSync({ sessionDb, samsDb, embeddingProvider: null, ownership: testOwnership(), batchSize: total, shortBusyWait: true });
    expect(done.busy).toBe(false);
    expect(done.consumed).toBe(total);
    expect(indexed()).toBe(total);
  }, 30_000);

  test('a real-time write returns at once on a busy lock and is retried after it frees', async () => {
    holder.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    const n = await indexSessionPart({
      ownership: testOwnership(), samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
      part: { id: 'part_msg_busy_0_0', sessionID: 'ses_busy_0', messageID: 'msg_busy_0_0', type: 'text', text: 'trigger' },
    } as Parameters<typeof indexSessionPart>[0]);
    expect(performance.now() - t0).toBeLessThan(GAP_BOUND_MS);
    expect(n).toBe(0);
    holder.exec('COMMIT');
    for (let i = 0; i < 40 && indexed() === 0; i++) await sleep(50); // first retry at 500 ms
    expect(indexed()).toBe(1);
  }, 30_000);

  describe('GPT recheck F08 - a busy retry re-runs the hook gate before touching either database', () => {
    const retryWithGate = async (change: () => void, isActive?: () => boolean) => {
      const decisions: boolean[] = [];
      const gate = createRealtimeIndexGate({ sessionDb, samsDb, ownership: testOwnership(), sessionId: 'ses_busy_1', isActive });
      holder.exec('BEGIN IMMEDIATE');
      const n = await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
        part: { id: 'part_msg_busy_1_0', sessionID: 'ses_busy_1', messageID: 'msg_busy_1_0', type: 'text', text: 'trigger' },
        eligible: () => { const ok = gate(); decisions.push(ok); return ok; },
      } as Parameters<typeof indexSessionPart>[0]);
      expect(n).toBe(0);
      change(); // while the write waits for its first retry (500 ms)
      holder.exec('COMMIT');
      for (let i = 0; i < 40 && decisions.length === 0; i++) await sleep(50);
      await sleep(100); // let a retry that passed the gate finish its write
      return decisions;
    };

    test('CONTROL: the session still in the project - the retry passes the gate and indexes', async () => {
      expect(await retryWithGate(() => {})).toEqual([true]);
      expect(indexed()).toBe(1);
    }, 30_000);

    test('moved to another project\'s directory meanwhile: the retry is dropped and nothing is written', async () => {
      // CP-stm-094 E: the gate is directory admission, not the repository ID.
      const decisions = await retryWithGate(() => {
        sessionDb.prepare('UPDATE session SET directory = ? WHERE id = ?').run(PROJECT_DIRS.OTHER, 'ses_busy_1');
      });
      expect(decisions).toEqual([false]);
      expect(indexed()).toBe(0); // d19d873 wrote the other project's text into this sams.db
    }, 30_000);

    test('disposed or pipeline-ineligible meanwhile: the retry is dropped', async () => {
      let active = true;
      const decisions = await retryWithGate(() => { active = false; }, () => active);
      expect(decisions).toEqual([false]);
      expect(indexed()).toBe(0);
    }, 30_000);
  });

  test('the backup marker claim reports busy at once instead of waiting', () => {
    holder.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    expect(claimBackupMarker(samsDb, 'job-busy')).toBe('busy');
    expect(performance.now() - t0).toBeLessThan(GAP_BOUND_MS);
    expect(samsDb.inTransaction).toBe(false);
    holder.exec('COMMIT');
    expect(claimBackupMarker(samsDb, 'job-free')).toBe('admitted');
  }, 30_000);

  test.skipIf(!VEC_AVAILABLE)('the pending drain: a busy claim and a busy result write both wait, then every vector lands', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: total });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    const rows = indexed();
    const provider = new HoldableProvider();

    // (1) Busy at the claim.
    holder.exec('BEGIN IMMEDIATE');
    setTimeout(() => holder.exec('COMMIT'), 400);
    // (2) Busy at the result write: hold the provider, take the lock once it has the texts.
    provider.hold();
    const drained = drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController() });
    const maxGap = await measureTickGaps(async () => {
      await provider.entered;
      holder.exec('BEGIN IMMEDIATE');
      setTimeout(() => holder.exec('COMMIT'), 400);
      provider.release();
      const result = await drained;
      expect(result.busyGaveUp).toBe(false);
      expect(result.embedded).toBe(rows);
    });
    expect(maxGap).toBeLessThan(GAP_BOUND_MS);
    expect(samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'complete'").get()!.c).toBe(rows);
  }, 30_000);

  test.skipIf(!VEC_AVAILABLE)('GPT F03: a result write busy past its back-off reports no progress, counts the claims it could not release, and the next drain releases them', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: total });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    const inProgress = () => samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'in_progress'").get()!.c;
    const provider = new HoldableProvider();
    provider.hold();
    const slicer = createSliceController();
    const drained = drainPendingSessionEmbeddings({
      samsDb, embeddingProvider: provider, slicer, passSize: 16, maxPasses: 1,
      backoff: createBusyBackoff(slicer, { initialMs: 50, maxMs: 100, maxTotalMs: 300 }),
    });
    await provider.entered;
    holder.exec('BEGIN IMMEDIATE'); // held through the whole back-off, and the releases after it
    provider.release();
    const maxGap = await measureTickGaps(async () => {
      const result = await drained;
      expect(result).toMatchObject({ embedded: 0, busyGaveUp: true, writeFailed: false, claimsStranded: 16 });
    });
    expect(maxGap).toBeLessThan(GAP_BOUND_MS);
    expect(inProgress()).toBe(16); // stranded: no release could take the lock

    holder.exec('COMMIT');
    const next = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController(), passSize: 16, maxPasses: 1 });
    expect(inProgress()).toBe(0); // 97073fb left them in_progress until a window restarted
    expect(next.embedded).toBe(16);
  }, 30_000);

  test.skipIf(!VEC_AVAILABLE)('Opus recheck M1: a give-up at the default pass size releases its claims in one statement - no thread freeze, and the next drain neither', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: total });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    expect(indexed()).toBeGreaterThan(EMBEDDING_MAX_BATCH_SIZE); // a full default pass is claimed
    const inProgress = () => samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'in_progress'").get()!.c;
    const provider = new HoldableProvider();
    provider.hold();
    const slicer = createSliceController();
    const drained = drainPendingSessionEmbeddings({
      samsDb, embeddingProvider: provider, slicer, maxPasses: 1, // default pass size
      backoff: createBusyBackoff(slicer, { initialMs: 50, maxMs: 100, maxTotalMs: 300 }),
    });
    await provider.entered;
    holder.exec('BEGIN IMMEDIATE'); // another window holds the lock past the back-off
    provider.release();
    const giveUpGap = await measureTickGaps(async () => {
      const result = await drained;
      expect(result).toMatchObject({ embedded: 0, busyGaveUp: true, writeFailed: false, claimsStranded: EMBEDDING_MAX_BATCH_SIZE });
    });
    expect(giveUpGap).toBeLessThan(M1_GAP_BOUND_MS); // d19d873: ~7,300 ms (128 releases x ~57 ms)
    expect(inProgress()).toBe(EMBEDDING_MAX_BATCH_SIZE);

    // A message completes while the lock is still held: the real-time drain retries the
    // stranded set once, finds the lock busy, and claims nothing.
    const realtimeGap = await measureTickGaps(async () => {
      expect(await embedPendingChunks(samsDb, provider, 4)).toBe(0);
    });
    expect(realtimeGap).toBeLessThan(M1_GAP_BOUND_MS); // d19d873: ~7,300 ms again
    expect(inProgress()).toBe(EMBEDDING_MAX_BATCH_SIZE);

    holder.exec('COMMIT');
    const next = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: provider, slicer: createSliceController(), maxPasses: 1 });
    expect(inProgress()).toBe(0);
    expect(next.embedded).toBe(EMBEDDING_MAX_BATCH_SIZE);
  }, 60_000);
});

// ─── The actual v2 indexer (E1-B: replaces the retired runner's back-off arms) ───

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 audit S2 - the actual v2 indexer takes the write lock without blocking the thread', () => {
  test('the v2 indexer backs off while another connection holds the write lock, then completes; no slice blocks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp086-busy-native-'));
    writeFileSync(join(root, 'OWNER.md'), 'Owner: Assistant-Sonnet (E1-B session-index test rebinding)\nSynthetic native busy-lock fixture; test-owned cleanup after termination.\n');
    const dbPath = join(root, 'sams.db');
    const db = migratedDb(dbPath);
    ensureSessionFTS(db);
    for (const [key, value] of [['project_name', 'cp086-busy-native'], ['project_uuid', 'cp086-busy-native'], ['backup_change_counter', '0']]) {
      db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
    }
    const holder = new Database(dbPath);
    holder.exec('PRAGMA busy_timeout = 0');
    const host = v2Database(join(root, 'host.db'));
    host.exec(`CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);
      CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE _acf_message_update(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER);
      CREATE TABLE _acf_session_history(session_id TEXT PRIMARY KEY,generation TEXT,removed_seq INTEGER);`);
    let hostTotal = 0;
    for (let s = 0; s < 4; s++) {
      seedHostSession(host, `ses_busy_${s}`);
      for (let m = 1; m <= 6; m++) { seedHostMessage(host, `ses_busy_${s}`, m, 'user', { text: `busy fixture ${s} ${m}` }); hostTotal++; }
    }
    const activation = new Activation(root);
    const state = {
      db, readDb: db, dbPath, projectPath: 'C:/repository/sub-a', vecAvailable: true, embeddingProvider: null,
      backgroundEmbeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS, federation: { current: { state: 'disabled' } },
      federationDb: null, federationReadDb: null,
    } as unknown as SAMSPluginState;
    const runner = createSessionIndexer(state, activation, () => host);
    try {
      holder.exec('BEGIN IMMEDIATE');
      setTimeout(() => holder.exec('COMMIT'), 600);
      const maxGap = await measureTickGaps(async () => {
        expect(runner.start('startup')).toBe('background_started');
        await runner.whenIdle();
      });
      expect(maxGap).toBeLessThan(GAP_BOUND_MS);
      expect(indexProgress(db)).toMatchObject({ state: 'reconciled' });
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c).toBe(hostTotal);
    } finally {
      try { if (holder.inTransaction) holder.exec('ROLLBACK'); } catch { /* ignore */ }
      holder.close();
      await activation.cleanup();
      host.close();
      db.close();
    }
  }, 30_000);
});
