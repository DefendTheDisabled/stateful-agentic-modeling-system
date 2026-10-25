/**
 * CP-stm-080 Part C audit follow-up C-1 — the two reset paths of the state-entry drain may
 * return to `pending` only a claim that is still `in_progress`.
 *
 * Both resets run OUTSIDE the result transaction, after the provider await: the all-null batch
 * reset and the catch after a failed result transaction. A foreground writer can complete a
 * claimed row during that await (the freshness guard then skips it inside the transaction). An
 * unguarded reset flips that completed row back to `pending` — a false re-queue of a row whose
 * vector and attribution are current. The fix adds only `AND embedding_status = 'in_progress'`;
 * no content, lease or ABA mechanism.
 *
 * REAL writers and REAL vec0: the foreground completion is `updateEntry`. CP106 refuses a
 * malformed vector before vec0, in its own savepoint: that row is pending, while an innocent
 * sibling can commit. Neither that refusal nor an all-null reset may undo the foreground.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { updateEntry } from '../../src/write/tools.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { GPU_ATTR, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

let db: Database;
let vecAvailable: boolean;

beforeEach(() => {
  const created = createTestDb();
  db = created.db;
  vecAvailable = created.vecAvailable;
  seedProjectMeta(db);
});

afterEach(() => {
  cleanupDb(db);
});

function insertEntry(entryId: string, content: string): number {
  db.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
    VALUES (?, 'observation', ?, ?, 'agent', 'pending')
  `).run(entryId, entryId, content);
  return (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

async function mockBytes(content: string): Promise<number[]> {
  return bytesOf((await new MockEmbeddingProvider().embedDocument(content))!);
}

function vectorBytes(id: number): number[] | null {
  const row = db.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
    .get(id) as { content_embedding: Uint8Array } | null;
  return row ? Array.from(row.content_embedding) : null;
}

function attribution(id: number): { execution_binding: string; embedding_path: string } | null {
  return db.prepare(
    "SELECT execution_binding, embedding_path FROM vector_provenance WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
  ).get(id) as { execution_binding: string; embedding_path: string } | null;
}

function fullRow(id: number): Record<string, unknown> {
  return { ...(db.prepare('SELECT * FROM state_entries WHERE id = ?').get(id) as Record<string, unknown>) };
}

/**
 * Batch provider held open until release() — the broker await. `allNull` returns a null for
 * every text (the transient whole-batch failure); `overrides` substitutes a given text's vector.
 */
function gatedBatchProvider(options: { allNull?: boolean; overrides?: Map<string, Float32Array> } = {}): {
  provider: EmbeddingProvider;
  calls: string[][];
  release: () => void;
} {
  const mock = new MockEmbeddingProvider();
  const calls: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  return {
    calls,
    release: () => release(),
    provider: {
      dimensions: 768,
      modelId: EMBEDDING_MODEL_ID,
      embedDocument: text => mock.embedDocument(text),
      embedQuery: text => mock.embedQuery(text),
      embedDocumentBatchAttributed: async texts => {
        calls.push([...texts]);
        await gate;
        if (options.allNull) return { vectors: texts.map(() => null), bindings: texts.map(() => null) };
        const vectors = await Promise.all(texts.map(t => options.overrides?.get(t) ?? mock.embedDocument(t)));
        return { vectors, bindings: texts.map(() => 'webgpu/fp16' as const), attributions: texts.map(() => GPU_ATTR) };
      },
    },
  };
}

/** Foreground scalar provider, with explicit admitted GPU provenance. */
function foregroundProvider(): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  return {
    dimensions: 768,
    modelId: EMBEDDING_MODEL_ID,
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentAttributed: async text => ({ vector: await mock.embedDocument(text), binding: 'webgpu/fp16', attribution: GPU_ATTR }),
  };
}

const CLAIMED = 'claimed content of the row the foreground completes';
const FOREGROUND = 'foreground content committed during the provider await';
const INNOCENT = 'innocent claim that is still in progress';
const BAD = 'claim whose vector vec0 will reject';

/** Foreground completes the claimed row mid-await; returns its committed state. */
async function completeInForeground(entryId: string, id: number): Promise<{ row: Record<string, unknown>; vector: number[] | null; attribution: ReturnType<typeof attribution> }> {
  expect(fullRow(id).embedding_status).toBe('in_progress');
  await updateEntry(db, { entry_id: entryId, version: 1, content: FOREGROUND }, foregroundProvider());
  const committed = { row: fullRow(id), vector: vectorBytes(id), attribution: attribution(id) };
  expect(committed.row).toMatchObject({ content: FOREGROUND, version: 2, embedding_status: 'complete' });
  expect(committed.vector).toEqual(await mockBytes(FOREGROUND));
  expect(committed.attribution).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
  return committed;
}

describe('C-1: the drain\'s reset paths re-queue only claims that are still in progress', () => {
  test('all-null batch: a row the foreground completed during the await keeps complete, its vector and attribution; the in-progress claim is re-queued', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('reset-allnull-target', CLAIMED);
    const innocent = insertEntry('reset-allnull-innocent', INNOCENT);
    const gated = gatedBatchProvider({ allNull: true });

    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls.map(texts => [...texts].sort())).toEqual([[CLAIMED, INNOCENT].sort()]);
    const committed = await completeInForeground('reset-allnull-target', target);

    gated.release();
    expect(await drain).toBe(0);

    // The foreground's committed state, checked first so a regression reports the re-queue itself.
    expect(fullRow(target)).toEqual(committed.row);
    expect(vectorBytes(target)).toEqual(committed.vector);
    expect(attribution(target)).toEqual(committed.attribution);
    // The genuinely in-progress claim still returns to pending for retry.
    expect(fullRow(innocent).embedding_status).toBe('pending');
    expect(vectorBytes(innocent)).toBeNull();
  });

  test('per-vector refusal: the foreground-completed row survives, the malformed claim re-queues and the innocent claim commits', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('reset-txfail-target', CLAIMED);
    const bad = insertEntry('reset-txfail-bad', BAD);
    const innocent = insertEntry('reset-txfail-innocent', INNOCENT);
    const gated = gatedBatchProvider({ overrides: new Map([[BAD, new Float32Array(767).fill(0.01)]]) });

    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls.map(texts => [...texts].sort())).toEqual([[CLAIMED, BAD, INNOCENT].sort()]);
    const committed = await completeInForeground('reset-txfail-target', target);

    gated.release();
    expect(await drain).toBe(1);

    expect(fullRow(target)).toEqual(committed.row);
    expect(vectorBytes(target)).toEqual(committed.vector);
    expect(attribution(target)).toEqual(committed.attribution);
    // CP106 isolates refusal: only the malformed genuine claim is pending; the sibling lands.
    expect(fullRow(bad).embedding_status).toBe('pending');
    expect(vectorBytes(bad)).toBeNull();
    expect(fullRow(innocent).embedding_status).toBe('complete');
    expect(vectorBytes(innocent)).toEqual(await mockBytes(INNOCENT));
    expect(attribution(innocent)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
  });
});
