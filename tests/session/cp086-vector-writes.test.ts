/**
 * CP-stm-086 stage A, step 2 — vector writes bound to the text they embed (D10), with the
 * write loop committed and yielded in slices (Fresh recheck N3).
 *
 * Author: Partner-Opus 2026-10-14 (CP-stm-086 §7.3 item 8, §6 D10 rows).
 *
 * Each case is calibrated against 19d18de behavior (see the implementation log):
 * - livelock: a pending row whose id already holds a vector made vec0 reject the insert, the
 *   drain rolled back its whole chunk and stopped, every run (E12, C E4);
 * - id reuse during a paused embed: a delayed result landed on a row whose text had changed;
 * - failure overlaps: all-null, per-item-null and failed-transaction resets undid another
 *   process's completed row;
 * - attribution: single and current after delete-then-insert.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  processSessionBatch,
  indexSessionPart,
  embedPendingChunks,
  drainPendingSessionEmbeddings,
} from '../../src/session/session-embeddings.js';
import { createSliceController } from '../../src/session/background-slice.js';
import { createTestDb, createMigratedSchemaTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { GPU_ATTR } from '../fixtures/cp106-writer-fixture.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  JAN_16_14PM,
  MIN,
  testOwnership,
} from './session-test-helpers.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

function vectorFor(text: string, salt = 0): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < text.length; i++) v[(i + salt) % EMBEDDING_DIMENSIONS] += text.charCodeAt(i) / 1000;
  v[EMBEDDING_DIMENSIONS - 1] += 1 + salt;
  const norm = Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

/** A provider whose batch call can be held open and whose results can be forced null. */
class GatedProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;
  mode: 'ok' | 'all-null' | 'per-item-null' = 'ok';
  binding: 'cpu/q8' | 'webgpu/fp16' = 'webgpu/fp16';
  salt = 0;
  calls: string[][] = [];
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  private enteredResolve: (() => void) | null = null;
  entered: Promise<void> = Promise.resolve();

  hold(): void {
    this.gate = new Promise(r => { this.releaseGate = r; });
    this.entered = new Promise(r => { this.enteredResolve = r; });
  }
  release(): void {
    this.releaseGate?.();
    this.gate = null;
  }
  async embedDocument(text: string): Promise<Float32Array | null> { return vectorFor(text, this.salt); }
  async embedQuery(text: string): Promise<Float32Array | null> { return vectorFor(text, this.salt); }
  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    return (await this.embedDocumentBatchAttributed(texts)).vectors as (Float32Array | null)[];
  }
  async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    this.calls.push(texts);
    const attribution = { ...GPU_ATTR, binding: this.binding };
    this.enteredResolve?.();
    if (this.gate) await this.gate;
    const vectors = texts.map((t, i) => {
      if (this.mode === 'all-null') return null;
      if (this.mode === 'per-item-null' && i === 0) return null;
      return vectorFor(t, this.salt);
    });
    return { vectors, bindings: vectors.map(() => attribution.binding), attributions: vectors.map(() => attribution) };
  }
}

function status(db: Database, id: number): string | undefined {
  return db.query<{ embedding_status: string }, [number]>(
    'SELECT embedding_status FROM session_message_embeddings WHERE id = ?'
  ).get(id)?.embedding_status;
}

function vecCount(db: Database, id: number): number {
  return db.query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM vec_session_messages WHERE rowid = ?').get(id)!.c;
}

function attributions(db: Database, id: number): string[] {
  return db.query<{ execution_binding: string }, [number]>(
    "SELECT execution_binding FROM vector_provenance WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?"
  ).all(id).map(r => r.execution_binding);
}

function plantVector(db: Database, id: number, salt = 99): void {
  db.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)').run(id, vectorFor('planted', salt));
}

function indexedIds(db: Database): number[] {
  return db.query<{ id: number }, []>('SELECT id FROM session_message_embeddings ORDER BY id').all().map(r => r.id);
}

async function realTime(sessionDb: Database, samsDb: Database, provider: EmbeddingProvider | null, partId: string, sessionId: string, messageId: string): Promise<void> {
  await indexSessionPart({ ownership: testOwnership(), 
    samsDb, sessionDb, embeddingProvider: provider, vecAvailable: provider !== null,
    part: { id: partId, sessionID: sessionId, messageID: messageId, type: 'text', text: 'trigger' },
  });
}

/** Let the real-time path's fire-and-forget drain finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5));
}

const SCHEMAS = [
  { name: 'applySchema fixture', create: createTestDb, autoincrement: false },
  { name: 'migrated AUTOINCREMENT schema', create: createMigratedSchemaTestDb, autoincrement: true },
] as const;

for (const schema of SCHEMAS) {
  describe.skipIf(!VEC_AVAILABLE)(`CP-stm-086 D10 — content-bound vector writes (${schema.name})`, () => {
    let sessionDb: Database;
    let samsDb: Database;

    beforeEach(() => {
      sessionDb = createOpenCodeTestDb();
      seedOpenCodeData(sessionDb, { includeSystemMessage: false });
      samsDb = schema.create().db;
      seedProjectMeta(samsDb);
      ensureSessionFTS(samsDb);
    });
    afterEach(() => {
      sessionDb.close();
      cleanupDb(samsDb);
    });

    test('livelock (C E4): pending rows that already hold vectors complete — batch drain', async () => {
      const provider = new GatedProvider();
      provider.mode = 'all-null';
      await processSessionBatch({ sessionDb, samsDb, embeddingProvider: provider, vecAvailable: true, ownership: testOwnership() });
      const ids = indexedIds(samsDb);
      expect(ids.length).toBeGreaterThan(3);
      for (const id of ids) expect(status(samsDb, id)).toBe('pending');
      // The August shape: the OLDEST pending rows already hold vectors (E12: 192 / 4 / 64).
      plantVector(samsDb, ids[0]!);
      plantVector(samsDb, ids[1]!);

      provider.mode = 'ok';
      // processSessionBatch drains only when it fetched new messages.
      sessionDb.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
        .run('msg_new', SESSION_IDS.S2, JAN_16_14PM + 10 * 24 * 60 * MIN, JAN_16_14PM + 10 * 24 * 60 * MIN, JSON.stringify({ role: 'user' }));
      sessionDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run('part_new', 'msg_new', SESSION_IDS.S2, JAN_16_14PM + 10 * 24 * 60 * MIN, JAN_16_14PM + 10 * 24 * 60 * MIN, JSON.stringify({ type: 'text', text: 'one more message' }));
      const result = await processSessionBatch({ sessionDb, samsDb, embeddingProvider: provider, vecAvailable: true, ownership: testOwnership() });

      expect(result.embedded).toBe(ids.length + 1);
      for (const id of indexedIds(samsDb)) {
        expect({ id, status: status(samsDb, id), vectors: vecCount(samsDb, id) }).toEqual({ id, status: 'complete', vectors: 1 });
      }
    });

    test('livelock (C E4): a pending row that already holds a vector completes — pending drain', async () => {
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      await realTime(sessionDb, samsDb, null, 'part_006', SESSION_IDS.S2, 'msg_006');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      const ids = indexedIds(samsDb);
      // embedPendingChunks claims newest first.
      plantVector(samsDb, ids[ids.length - 1]!);

      const embedded = await embedPendingChunks(samsDb, new GatedProvider(), 50);
      expect(embedded).toBe(ids.length);
      for (const id of ids) expect({ id, status: status(samsDb, id), vectors: vecCount(samsDb, id) }).toEqual({ id, status: 'complete', vectors: 1 });
    });

    test('id reuse during a paused embed: the delayed result never lands on changed text', async () => {
      const provider = new GatedProvider();
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      const [oldId] = indexedIds(samsDb);

      provider.hold();
      const drain = embedPendingChunks(samsDb, provider, 50);
      await provider.entered;
      expect(status(samsDb, oldId!)).toBe('in_progress');

      // While the embed is out, the message text changes: real time replaces the row.
      sessionDb.prepare('UPDATE part SET data = ? WHERE id = ?')
        .run(JSON.stringify({ type: 'text', text: 'Completely different replacement text for CP086.' }), 'part_005');
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      const [newId] = indexedIds(samsDb);
      if (schema.autoincrement) expect(newId).not.toBe(oldId);
      else expect(newId).toBe(oldId); // the reused id the delayed write could land on

      provider.release();
      expect(await drain).toBe(0);
      // No vector at either id: the old text's vector belongs to neither row.
      expect(vecCount(samsDb, oldId!)).toBe(0);
      expect(vecCount(samsDb, newId!)).toBe(0);
      expect(status(samsDb, newId!)).toBe('pending'); // no provider leaves a future vector pending
      expect(attributions(samsDb, newId!)).toEqual([]);
    });

    test('a changed-text claim is released so the current text is embedded later', async () => {
      const provider = new GatedProvider();
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      const [id] = indexedIds(samsDb);
      provider.hold();
      const drain = embedPendingChunks(samsDb, provider, 50);
      await provider.entered;
      // Same row, same metadata, different FTS text (the batch parity repair's shape).
      samsDb.prepare('UPDATE session_content_fts SET content = ? WHERE rowid = ?').run('rewritten text', id!);
      provider.release();
      expect(await drain).toBe(0);
      expect(status(samsDb, id!)).toBe('pending');
      expect(vecCount(samsDb, id!)).toBe(0);
    });

    for (const failure of ['all-null', 'per-item-null', 'transaction'] as const) {
      test(`${failure} after another process completed the row: the completion stands`, async () => {
        const provider = new GatedProvider();
        await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
        samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
        const [id] = indexedIds(samsDb);

        if (failure !== 'transaction') provider.mode = failure;
        provider.hold();
        const drain = embedPendingChunks(samsDb, provider, 50);
        await provider.entered;

        // Another window: its startup reset re-queued the claim, it embedded and completed it.
        plantVector(samsDb, id!, 7);
        samsDb.prepare("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id = ?").run(id!);
        if (failure === 'transaction') {
          // CP106 rolls this refusal back within the per-vector savepoint, then marks pending.
          samsDb.exec(`CREATE TEMP TRIGGER cp086_fail_write BEFORE UPDATE OF embedding_status ON session_message_embeddings
            WHEN NEW.embedding_status = 'complete'
            BEGIN SELECT RAISE(ABORT, 'cp086 forced write failure'); END`);
        }

        provider.release();
        expect(await drain).toBe(0);
        expect(status(samsDb, id!)).toBe(failure === 'transaction' ? 'pending' : 'complete');
        expect(vecCount(samsDb, id!)).toBe(1);
      });
    }

    // GPT code audit F05: these two cases kill mutants M8 (per-item `failed` without the
    // `in_progress` predicate) and M15 (success without the metadata-existence check), which
    // survived every earlier vector test.
    test('a mixed result (one null, one vector) leaves the null item\'s row completed by another process as it is', async () => {
      const provider = new GatedProvider();
      provider.mode = 'per-item-null'; // item 0 null, item 1 a vector
      // Two user messages (real time indexes assistant text only once it carries time.end).
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      await realTime(sessionDb, samsDb, null, 'part_007', SESSION_IDS.S2, 'msg_007');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      expect(indexedIds(samsDb).length).toBe(2);

      provider.hold();
      const drain = embedPendingChunks(samsDb, provider, 50);
      await provider.entered;
      // The claim order is unspecified: find the null item's row by the text it was given.
      const texts = provider.calls[0]!;
      expect(texts.length).toBe(2);
      const rowOf = (text: string) => samsDb.query<{ rowid: number }, [string]>('SELECT rowid FROM session_content_fts WHERE content = ?').get(text)!.rowid;
      const nullId = rowOf(texts[0]!);
      const vectorId = rowOf(texts[1]!);
      // Another window completes the null item's row while the call is out.
      plantVector(samsDb, nullId, 7);
      samsDb.prepare("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id = ?").run(nullId);

      provider.release();
      expect(await drain).toBe(1);
      expect({ status: status(samsDb, nullId), vectors: vecCount(samsDb, nullId), attributions: attributions(samsDb, nullId) })
        .toEqual({ status: 'complete', vectors: 1, attributions: [] });
      expect({ status: status(samsDb, vectorId), vectors: vecCount(samsDb, vectorId), attributions: attributions(samsDb, vectorId) })
        .toEqual({ status: 'complete', vectors: 1, attributions: ['webgpu/fp16'] });
    });

    test('a delayed vector never lands on an orphan FTS row whose metadata row was deleted', async () => {
      const provider = new GatedProvider();
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      const [id] = indexedIds(samsDb);

      provider.hold();
      const drain = embedPendingChunks(samsDb, provider, 50);
      await provider.entered;
      // The metadata row goes; its FTS row stays behind with the very text that was embedded.
      samsDb.prepare('DELETE FROM session_message_embeddings WHERE id = ?').run(id!);
      expect(samsDb.query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM session_content_fts WHERE rowid = ?').get(id!)!.c).toBe(1);

      provider.release();
      expect(await drain).toBe(0);
      expect(vecCount(samsDb, id!)).toBe(0);
      expect(attributions(samsDb, id!)).toEqual([]);
    });

    test('attribution is single and current after delete-then-insert', async () => {
      const provider = new GatedProvider();
      await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
      samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
      const [id] = indexedIds(samsDb);
      plantVector(samsDb, id!, 3);
      samsDb.prepare(
        "INSERT INTO vector_attribution (vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_session_messages', ?, 'webgpu/fp16', 'scalar')"
      ).run(id!);

      provider.binding = 'webgpu/fp16';
      expect(await embedPendingChunks(samsDb, provider, 50)).toBe(1);
      expect(vecCount(samsDb, id!)).toBe(1);
      expect(attributions(samsDb, id!)).toEqual(['webgpu/fp16']);
      const path = samsDb.query<{ embedding_path: string }, [number]>(
        "SELECT embedding_path FROM vector_provenance WHERE vec_table = 'vec_session_messages' AND vec_rowid = ?"
      ).get(id!)!.embedding_path;
      expect(path).toBe('batch');
    });
  });
}

/** CP106 refuses the second item's malformed vector before the physical write. */
class SecondWriteFailsProvider extends GatedProvider {
  override async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    const vectors = texts.map((t, i) => (i === 1 ? new Float32Array(3) : vectorFor(t)));
    return { vectors, bindings: vectors.map(() => 'webgpu/fp16'), attributions: vectors.map(() => GPU_ATTR) };
  }
}

/** A malformed vector for the third item, without discarding valid siblings. */
class ThirdWriteFailsProvider extends GatedProvider {
  override async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    const vectors = texts.map((t, i) => (i === 2 ? new Float32Array(3) : vectorFor(t)));
    return { vectors, bindings: vectors.map(() => 'webgpu/fp16'), attributions: vectors.map(() => GPU_ATTR) };
  }
}

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 GPT recheck A1 — progress is committed progress', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    // Two user messages (real time indexes user text without time.end).
    await realTime(sessionDb, samsDb, null, 'part_005', SESSION_IDS.S2, 'msg_005');
    await realTime(sessionDb, samsDb, null, 'part_007', SESSION_IDS.S2, 'msg_007');
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('a second-row refusal retains only the first committed vector; all-refused next pass stops without false progress', async () => {
    const ids = indexedIds(samsDb);
    expect(ids).toHaveLength(2);
    const unsliced = () => createSliceController({ budgetMs: 1e9 });
    // The first claimed row (newest) gets a valid vector, the second a malformed one.
    expect(await embedPendingChunks(samsDb, new SecondWriteFailsProvider(), 50, unsliced())).toBe(1);
    expect(ids.filter(id => status(samsDb, id) === 'complete' && vecCount(samsDb, id) === 1)).toHaveLength(1);
    expect(ids.filter(id => status(samsDb, id) === 'pending' && vecCount(samsDb, id) === 0)).toHaveLength(1);

    // The outer drain sees no committed progress and stops after one pass (no retry loop).
    const refused = new GatedProvider();
    refused.embedDocumentBatchAttributed = async texts => ({ vectors: texts.map(() => new Float32Array(3)),
      bindings: texts.map(() => 'webgpu/fp16'), attributions: texts.map(() => GPU_ATTR) });
    const drained = await drainPendingSessionEmbeddings({ samsDb, embeddingProvider: refused, slicer: unsliced() });
    expect(drained).toEqual({ passes: 1, embedded: 0, pendingRemaining: 1, writeFailed: false, busyGaveUp: false, claimsStranded: 0 });
  });

  test('CONTROL — valid vectors through the same path complete', async () => {
    const drained = await drainPendingSessionEmbeddings({
      samsDb, embeddingProvider: new GatedProvider(), slicer: createSliceController({ budgetMs: 1e9 }),
    });
    expect(drained).toEqual({ passes: 2, embedded: 2, pendingRemaining: 0, writeFailed: false, busyGaveUp: false, claimsStranded: 0 });
    for (const id of indexedIds(samsDb)) expect(vecCount(samsDb, id)).toBe(1);
  });

  test('a per-item null for text that has since changed re-queues the row instead of failing it', async () => {
    // Item 0 gets a null result, item 1 a vector (so the all-null path is not taken).
    const provider = new GatedProvider();
    provider.mode = 'per-item-null';
    provider.hold();
    const drain = embedPendingChunks(samsDb, provider, 50);
    await provider.entered;
    // Both rows' text changes while the embed is out.
    for (const id of indexedIds(samsDb)) {
      samsDb.prepare('UPDATE session_content_fts SET content = ? WHERE rowid = ?').run(`changed under the claim ${id}`, id);
    }
    provider.release();
    expect(await drain).toBe(0);
    // The null was for text the row no longer holds: re-queued, not failed (19d18de: failed).
    for (const id of indexedIds(samsDb)) {
      expect({ id, status: status(samsDb, id), vectors: vecCount(samsDb, id) }).toEqual({ id, status: 'pending', vectors: 0 });
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 recheck N3 — the drain commits and yields between slices', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('a spent budget ends the write transaction before every yield', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    const ids = indexedIds(samsDb);
    expect(ids.length).toBeGreaterThan(3);

    const yields: boolean[] = [];
    let clock = 0;
    const slicer = createSliceController({
      budgetMs: 1,
      now: () => (clock += 5), // every check reads as a spent budget
      sleep: async () => { yields.push(samsDb.inTransaction); },
    });
    const embedded = await embedPendingChunks(samsDb, new GatedProvider(), 50, slicer);
    expect(embedded).toBe(ids.length);
    // One row per transaction, a yield between each, and never inside a transaction.
    expect(yields.length).toBe(ids.length - 1);
    expect(yields.every(open => open === false)).toBe(true);
    for (const id of ids) expect(status(samsDb, id)).toBe('complete');
  });

  test('a later per-vector refusal preserves every earlier slice and other valid siblings', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    const ids = indexedIds(samsDb);
    expect(ids.length).toBeGreaterThan(3);
    let clock = 0;
    const slicer = createSliceController({ budgetMs: 1, now: () => (clock += 5), sleep: async () => {} });
    const embedded = await embedPendingChunks(samsDb, new ThirdWriteFailsProvider(), 50, slicer);
    // A vector savepoint refuses only item three; earlier and later valid slices commit.
    expect(embedded).toBe(ids.length - 1);
    const rows = ids.map(id => ({ status: status(samsDb, id), vectors: vecCount(samsDb, id) }));
    expect(rows.filter(r => r.status === 'complete' && r.vectors === 1)).toHaveLength(ids.length - 1);
    expect(rows.filter(r => r.status === 'pending' && r.vectors === 0)).toHaveLength(1);
    expect(samsDb.inTransaction).toBe(false);
  });

  // CP-stm-106 G1: an abort is disposal, and CP-106 commit 515bbe4 (ISC 6641) makes disposal touch the
  // database not at all; the unwritten claims wait in_progress for the next startup reset. An ordinary
  // yield failure still releases them (tests/lifecycle/cp106-recovery-disposal, the session slice case).
  test('an abort at a yield leaves the unwritten claims for the next startup reset and nothing open', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'");
    const ids = indexedIds(samsDb);
    const controller = new AbortController();
    let clock = 0;
    const slicer = createSliceController({
      budgetMs: 1,
      signal: controller.signal,
      now: () => (clock += 5),
      sleep: async () => { controller.abort(); },
    });
    await expect(embedPendingChunks(samsDb, new GatedProvider(), 50, slicer)).rejects.toThrow('background run aborted');
    expect(samsDb.inTransaction).toBe(false);
    const statuses = ids.map(id => status(samsDb, id));
    expect(statuses.filter(s => s === 'complete')).toHaveLength(1);
    expect(statuses.filter(s => s === 'pending')).toHaveLength(0);
    expect(statuses.filter(s => s === 'in_progress')).toHaveLength(ids.length - 1);
  });
});
