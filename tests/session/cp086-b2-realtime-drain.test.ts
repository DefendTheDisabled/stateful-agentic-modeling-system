/**
 * CP-stm-086 B2 (CP v0.8.1 section 8.1) — a real-time drain that finds the drain mutex held waits
 * for it (FIFO) and then claims exactly the rows its write produced, instead of skipping and
 * leaving them `pending` until a window start or maintenance.
 *
 * Positive controls (implementation log): against canonical 06dbba6 source the first test fails —
 * both messages' rows stay `pending` after the holder finishes — and so does the 129-chunk case,
 * which leaves one row `pending` with no contention at all (a pass claims at most 128 rows).
 * The paired 129-row claim-count cases (GPT stage-B code audit B-F01) kill the mutant that drops
 * the busy stop: with the lock held it makes a second claim attempt.
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B2).
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { applyConnectionPragmas, loadExtensions } from '../../src/core/database.js';
import { chunkMessage, embedPendingChunks, indexSessionPart } from '../../src/session/session-embeddings.js';
import { samsDebug } from '../../src/core/debug.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MAX_BATCH_SIZE, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { gpuAttributedBatch, unitTestVector } from '../fixtures/cp106-vectors.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import { createOpenCodeTestDb, PROJECT_IDS, testOwnership, certifyTestSessions } from './session-test-helpers.js';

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
  calls = 0;
  embeddedTexts: string[] = [];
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
    this.calls++;
    this.embeddedTexts.push(...texts);
    this.enteredResolve?.();
    if (this.gate) await this.gate;
    const vectors = texts.map(t => vectorFor(t));
    // CP-stm-106 G1: a GPU-mode producer reports each vector's full attribution (was a bare cpu/q8 label).
    return gpuAttributedBatch(vectors) as unknown as ReportedEmbeddings;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(10);
  }
  return true;
}

let samsDb: Database;
let sessionDb: Database;

function addMessage(id: string, time: number, text: string): void {
  sessionDb.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'ses_b2', time, time, JSON.stringify({ role: 'user' }));
  sessionDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, 'ses_b2', time, time, JSON.stringify({ type: 'text', text }));
}

function partFor(id: string, text: string) {
  return { id: `part_${id}`, sessionID: 'ses_b2', messageID: id, type: 'text', text } as Parameters<typeof indexSessionPart>[0]['part'];
}

function statusCounts(): Record<string, number> {
  return Object.fromEntries(samsDb.query<{ s: string; c: number }, []>(
    'SELECT embedding_status AS s, COUNT(*) AS c FROM session_message_embeddings GROUP BY embedding_status',
  ).all().map(r => [r.s, r.c]));
}

/** Hold the per-process drain mutex: a one-row pass whose embedding call does not return yet. */
async function holdMutex(): Promise<{ holder: GatedProvider; done: Promise<number> }> {
  samsDb.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
    VALUES ('ses_old', 0, 0, 'user', 'h-old', 'pending')`);
  const id = samsDb.query<{ id: number }, []>("SELECT id FROM session_message_embeddings WHERE session_id = 'ses_old'").get()!.id;
  samsDb.prepare("INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_old', 0, 0, 'an older message')").run(id);
  certifyTestSessions(samsDb, ['ses_old']); // CP-stm-094 E: claims require an own certificate
  const holder = new GatedProvider();
  holder.hold();
  const done = embedPendingChunks(samsDb, holder, 1);
  await holder.entered;
  return { holder, done };
}

/** GPT's v0.8 review probe: a text that chunks into exactly `n` chunks. */
function textOfChunks(n: number): string {
  const text = Array.from({ length: n }, (_, i) => `section-${i} ${'a'.repeat(1990)}`).join('\n\n');
  expect(chunkMessage(text).length).toBe(n);
  return text;
}

/**
 * A provider that returns no vector at all (an unavailable embedder), counting its calls. CP-stm-111 v0.5.1:
 * an unavailable embedder is a `service` failure, as the broker provider reports one; an unclassified
 * all-null batch is instead retried item by item (tests/embedding/cp111-token-stall.test.ts).
 */
class NullProvider extends GatedProvider {
  override async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    this.calls++;
    this.embeddedTexts.push(...texts);
    return { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'service' } as unknown as ReportedEmbeddings;
  }
}

function rowIdsOf(sessionId: string): number[] {
  return samsDb.query<{ id: number }, [string]>('SELECT id FROM session_message_embeddings WHERE session_id = ? ORDER BY id')
    .all(sessionId).map(r => r.id);
}
beforeEach(() => {
  const created = createTestDb();
  samsDb = created.db;
  sessionDb = createOpenCodeTestDb();
  sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/b2');
  sessionDb.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, 0, 0)')
    .run('ses_b2', PROJECT_IDS.MAIN, 'b2');
});

afterEach(() => {
  sessionDb.close();
  cleanupDb(samsDb);
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 B2 — real-time drains wait for the mutex and claim their own rows', () => {
  test('mutex held, two real-time writes, release: every row completes with no startup or maintenance drain', async () => {
    const { holder, done } = await holdMutex();
    const provider = new GatedProvider();
    addMessage('msg_b2_1', 1000, 'The first message written while the drain mutex is held.');
    addMessage('msg_b2_2', 2000, 'The second message written while the drain mutex is held.');
    for (const [id, text] of [['msg_b2_1', 'The first message written while the drain mutex is held.'], ['msg_b2_2', 'The second message written while the drain mutex is held.']]) {
      expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, part: partFor(id, text), embeddingProvider: provider, vecAvailable: true })).toBe(1);
    }
    await sleep(30);
    expect(provider.calls).toBe(0); // waiting, not running alongside the holder
    holder.release();
    expect(await done).toBe(1);
    const drained = await waitFor(() => (statusCounts().pending ?? 0) === 0 && (statusCounts().in_progress ?? 0) === 0, 3_000);
    expect(drained).toBe(true);
    expect(statusCounts()).toEqual({ complete: 3 });
    expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_session_messages_rowids').get()!.c).toBe(3);
    // Each waiter embedded its own message, not the newest pending rows.
    expect(provider.embeddedTexts.sort()).toEqual([
      'The first message written while the drain mutex is held.',
      'The second message written while the drain mutex is held.',
    ]);
  });

  test('a waiter claims only the rows it wrote; other pending rows are left for the background drain', async () => {
    const { holder, done } = await holdMutex();
    const provider = new GatedProvider();
    addMessage('msg_b2_1', 1000, 'Only this message belongs to the waiter.');
    expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, part: partFor('msg_b2_1', 'Only this message belongs to the waiter.'), embeddingProvider: provider, vecAvailable: true })).toBe(1);
    // While it waits, NEWER pending rows appear from elsewhere (another window's write, a released
    // claim): a claim of the newest pending rows would take one of these instead of its own.
    samsDb.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
      VALUES ('ses_other', 0, 0, 'user', 'h-a', 'pending'), ('ses_other', 1, 0, 'user', 'h-b', 'pending')`);
    for (const row of samsDb.query<{ id: number }, []>("SELECT id FROM session_message_embeddings WHERE session_id = 'ses_other'").all()) {
      samsDb.prepare("INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_other', 0, 0, 'elsewhere')").run(row.id);
    }
    certifyTestSessions(samsDb, ['ses_other']); // claimable, so leaving them is the waiter's choice
    holder.release();
    await done;
    expect(await waitFor(() => provider.calls > 0 && (statusCounts().in_progress ?? 0) === 0, 3_000)).toBe(true);
    expect(provider.embeddedTexts).toEqual(['Only this message belongs to the waiter.']);
    expect(samsDb.query<{ s: string }, []>("SELECT embedding_status AS s FROM session_message_embeddings WHERE session_id = 'ses_b2'").get()!.s).toBe('complete');
    expect(samsDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE session_id = 'ses_other' AND embedding_status = 'pending'").get()!.c).toBe(2);
  });

  test('disposal while waiting: the waiter stops quietly and touches nothing; its rows stay pending for a later drain', async () => {
    const warn = spyOn(samsDebug, 'warn');
    try {
      const { holder, done } = await holdMutex();
      const provider = new GatedProvider();
      let active = true;
      addMessage('msg_b2_1', 1000, 'Written just before the window closed.');
      expect(await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, part: partFor('msg_b2_1', 'Written just before the window closed.'), embeddingProvider: provider, vecAvailable: true,
        eligible: () => active,
      })).toBe(1);
      active = false; // the instance is disposed while its drain waits
      holder.release();
      await done;
      await sleep(50);
      expect(provider.calls).toBe(0);
      expect(samsDb.query<{ s: string }, []>("SELECT embedding_status AS s FROM session_message_embeddings WHERE session_id = 'ses_b2'").get()!.s).toBe('pending');
      expect(statusCounts().in_progress ?? 0).toBe(0);
      expect(warn.mock.calls.filter(call => String(call[1]).includes('Async embedding failed'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test('an aborted background slicer stops after the wait, before touching the database', async () => {
    const { holder, done } = await holdMutex();
    const { createSliceController } = await import('../../src/session/background-slice.js');
    const aborted = new AbortController();
    const waiting = embedPendingChunks(samsDb, new GatedProvider(), 5, createSliceController({ signal: aborted.signal }))
      .then(() => 'finished', (err: Error) => err.name);
    await sleep(20);
    aborted.abort();
    holder.release();
    await done;
    expect(await waiting).toBe('SliceAbortedError');
    // The mutex was passed on: a later drain runs.
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    expect(await embedPendingChunks(samsDb, new GatedProvider(), 5)).toBe(1);
  });

  for (const n of [EMBEDDING_MAX_BATCH_SIZE, EMBEDDING_MAX_BATCH_SIZE + 1]) {
    test(`one message of ${n} chunks: every row completes from its own real-time drain (no contention)`, async () => {
      const provider = new GatedProvider();
      const text = textOfChunks(n);
      addMessage(`msg_b2_${n}`, 1000, text);
      expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, part: partFor(`msg_b2_${n}`, text), embeddingProvider: provider, vecAvailable: true })).toBe(n);
      expect(await waitFor(() => (statusCounts().pending ?? 0) === 0 && (statusCounts().in_progress ?? 0) === 0, 10_000)).toBe(true);
      expect(statusCounts()).toEqual({ complete: n });
      expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_session_messages_rowids').get()!.c).toBe(n);
      expect(provider.calls).toBe(Math.ceil(n / EMBEDDING_MAX_BATCH_SIZE));
    }, 20_000);
  }

  test('a chunk whose rows were already taken does not stop the rest of the drain', async () => {
    const { holder, done } = await holdMutex();
    const provider = new GatedProvider();
    const n = EMBEDDING_MAX_BATCH_SIZE + 1;
    const text = textOfChunks(n);
    addMessage('msg_b2_taken', 1000, text);
    expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, part: partFor('msg_b2_taken', text), embeddingProvider: provider, vecAvailable: true })).toBe(n);
    // While the waiter waits, another drain completes its first 128 rows (another window's pass).
    const ids = rowIdsOf('ses_b2');
    samsDb.prepare("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(ids.slice(0, EMBEDDING_MAX_BATCH_SIZE)));
    holder.release();
    await done;
    expect(await waitFor(() => provider.calls > 0 && (statusCounts().in_progress ?? 0) === 0, 5_000)).toBe(true);
    expect(provider.calls).toBe(1);
    expect(provider.embeddedTexts).toHaveLength(1);
    expect(samsDb.query<{ s: string }, [number]>('SELECT embedding_status AS s FROM session_message_embeddings WHERE id = ?').get(ids[n - 1])!.s).toBe('complete');
  }, 20_000);

  test('an all-null provider result releases its claims and leaves the later, unclaimed chunk pending', async () => {
    const provider = new NullProvider();
    const n = EMBEDDING_MAX_BATCH_SIZE + 1;
    const text = textOfChunks(n);
    addMessage('msg_b2_null', 1000, text);
    expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, part: partFor('msg_b2_null', text), embeddingProvider: provider, vecAvailable: true })).toBe(n);
    expect(await waitFor(() => provider.calls > 0 && (statusCounts().in_progress ?? 0) === 0, 5_000)).toBe(true);
    await sleep(50);
    expect(provider.calls).toBe(1); // the second chunk was not attempted after the all-null pass
    expect(provider.embeddedTexts).toHaveLength(EMBEDDING_MAX_BATCH_SIZE);
    expect(statusCounts()).toEqual({ pending: n });
    // The next drain (here the background one) picks them up once the provider works.
    expect(await embedPendingChunks(samsDb, new GatedProvider(), n, undefined, { rowIds: rowIdsOf('ses_b2') })).toBe(n);
    expect(statusCounts()).toEqual({ complete: n });
  }, 20_000);
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 B2 — a busy write lock leaves the written rows pending', () => {
  let dir: string;
  let fileDb: Database;
  let other: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cp086-b2-busy-'));
    const path = join(dir, 'sams.db');
    fileDb = new Database(path);
    applyConnectionPragmas(fileDb);
    applySchema(fileDb);
    if (loadExtensions(fileDb).vecLoaded) applyVecSchema(fileDb);
    other = new Database(path);
    applyConnectionPragmas(other);
  });

  afterEach(() => {
    try { other.exec('ROLLBACK'); } catch { /* none open */ }
    other.close();
    fileDb.close();
    // Bun 1.3.14's close() leaves cached statements open, so Windows may keep the file locked; the
    // test runner's temporary root is removed with the run.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* locked on Windows */ }
  });

  test('another connection holds the write lock: the claim defers, nothing is claimed or embedded, and a later drain completes', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      fileDb.prepare(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
        VALUES ('ses_busy', 0, ?, 'user', ?, 'pending')`).run(i, `h-${i}`);
      const id = fileDb.query<{ id: number }, []>('SELECT last_insert_rowid() AS id').get()!.id;
      fileDb.prepare("INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_busy', 0, ?, ?)").run(id, i, `busy chunk ${i}`);
      ids.push(id);
    }
    certifyTestSessions(fileDb, ['ses_busy']);
    const provider = new GatedProvider();
    other.exec('BEGIN IMMEDIATE');
    const started = performance.now();
    expect(await embedPendingChunks(fileDb, provider, ids.length, undefined, { rowIds: ids })).toBe(0);
    expect(performance.now() - started).toBeLessThan(1_000); // a short wait, not the 5 s timeout
    expect(provider.calls).toBe(0);
    const counts = Object.fromEntries(fileDb.query<{ s: string; c: number }, []>(
      'SELECT embedding_status AS s, COUNT(*) AS c FROM session_message_embeddings GROUP BY embedding_status').all().map(r => [r.s, r.c]));
    expect(counts).toEqual({ pending: 3 });
    other.exec('ROLLBACK');
    expect(await embedPendingChunks(fileDb, provider, ids.length, undefined, { rowIds: ids })).toBe(3);
  }, 20_000);

  // GPT stage-B code audit B-F01 (its Appendix B): the busy case above has a single claim group,
  // so removing the busy stop survived it. 129 written rows make two claim groups: with the lock
  // held the drain must make ONE claim attempt and stop, not pay another short busy wait per
  // group. Counting the claim statements discriminates without a timing threshold; the free-lock
  // case is the confusable control (two claims, everything embedded).
  for (const held of [false, true]) {
    test(`129 written rows, write lock ${held ? 'held: one claim attempt, then stop' : 'free: two claims, all embedded'} (B-F01)`, async () => {
      const ids: number[] = [];
      for (let i = 0; i < 129; i++) {
        const row = fileDb.prepare(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash)
          VALUES ('ses_busy', 0, ?, 'user', 'h') RETURNING id`).get(i) as { id: number };
        ids.push(row.id);
        fileDb.prepare("INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_busy', 0, ?, 'synthetic busy chunk')").run(row.id, i);
      }
      certifyTestSessions(fileDb, ['ses_busy']);
      let claims = 0;
      const prepare = fileDb.prepare.bind(fileDb);
      const spy = spyOn(fileDb, 'prepare').mockImplementation(((sql: string, ...args: unknown[]) => {
        if (sql.includes("UPDATE session_message_embeddings SET embedding_status = 'in_progress'")) claims++;
        return (prepare as (...a: unknown[]) => ReturnType<Database['prepare']>)(sql, ...args);
      }) as typeof fileDb.prepare);
      const provider = new GatedProvider();
      try {
        if (held) other.exec('BEGIN IMMEDIATE');
        const written = await embedPendingChunks(fileDb, provider, ids.length, undefined, { rowIds: ids });
        expect(claims).toBe(held ? 1 : 2);
        expect(provider.calls).toBe(held ? 0 : 2);
        expect(written).toBe(held ? 0 : 129);
        const pending = fileDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status = 'pending'").get()!.c;
        expect(pending).toBe(held ? 129 : 0);
      } finally {
        spy.mockRestore();
        if (held) other.exec('ROLLBACK');
      }
    }, 20_000);
  }
});