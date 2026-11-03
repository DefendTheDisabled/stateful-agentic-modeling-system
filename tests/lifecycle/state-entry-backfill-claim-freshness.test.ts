/**
 * CP-stm-080 Part C, R1 safety precondition — a backfill result may write ONLY rows its claim
 * still owns.
 *
 * The drain claims rows (`pending` → `in_progress`, capturing their content), then awaits the
 * provider. In production that await is the background broker, with no exclusion barrier, so a
 * foreground writer on the same connection can commit in between. R1's pre-INSERT DELETE made
 * an older result destructive: it would replace the foreground's newer vector. These tests
 * reproduce that interleaving with REAL writers (updateEntry / supersedeEntry) and a gated batch
 * provider standing in for the broker await — they call backfillStateEntryEmbeddings directly,
 * the function both the startup drain and maintenance Task 4 use; broker scheduling itself is
 * not exercised. Each guard has one test where it alone decides the outcome:
 *   - status    (`embedding_status === 'in_progress'`): content back to the claimed text, but a
 *               newer foreground write already completed it;
 *   - content   (`content === claimed content`): a second claim owns the row (status IS
 *               in_progress) for newer content;
 *   - lifecycle (`invalid_at IS NULL`): the row was superseded mid-await, status and content
 *               unchanged.
 * The same guard precedes the per-item failure ('failed') branch; one test pins that too.
 * Real vec0 is required and asserted in every test.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { supersedeEntry, updateEntry } from '../../src/write/tools.js';
import type { EmbeddingProvider, ExecutionBinding } from '../../src/types.js';
import { cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { GPU_ATTR, ProvenanceMockEmbeddingProvider, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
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

function insertEntry(entryId: string, type: string, content: string, status: string): number {
  db.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
    VALUES (?, ?, ?, ?, 'agent', ?)
  `).run(entryId, type, entryId, content, status);
  return (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

function filled(value: number): Float32Array {
  return new Float32Array(768).fill(value);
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
 * Batch provider whose result is withheld until release() — the broker await, held open.
 * Texts in `nullFor` come back null (a per-item, provider-confirmed failure).
 */
function gatedBatchProvider(binding: ExecutionBinding, nullFor: Set<string> = new Set()): {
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
        const vectors = await Promise.all(texts.map(t => (nullFor.has(t) ? null : mock.embedDocument(t))));
        return { vectors, bindings: texts.map(() => binding), attributions: texts.map(() => ({ ...GPU_ATTR, binding })) };
      },
    },
  };
}

/** Foreground scalar provider: admitted GPU provenance, mock vectors unless overridden. */
function foregroundProvider(overrides: Map<string, Float32Array> = new Map()): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  return {
    dimensions: 768,
    modelId: EMBEDDING_MODEL_ID,
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentAttributed: async text => ({ vector: overrides.get(text) ?? await mock.embedDocument(text), binding: 'webgpu/fp16', attribution: GPU_ATTR }),
  };
}

const A = 'claimed content A';
const B = 'foreground content B';
const INNOCENT = 'innocent pending member';

describe('backfill result writes only rows its claim still owns', () => {
  test('foreground completes the row with new content mid-await: its content, vector and attribution win; the innocent member repairs', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('fresh-target', 'observation', A, 'pending');
    db.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)').run(target, filled(0.011));
    db.prepare(
      "INSERT INTO vector_attribution (vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_state_entries', ?, 'webgpu/fp16', 'scalar')",
    ).run(target);
    const innocent = insertEntry('fresh-innocent', 'observation', INNOCENT, 'pending');
    const gated = gatedBatchProvider('webgpu/fp16');

    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls).toEqual([[A, INNOCENT]]);
    expect(fullRow(target).embedding_status).toBe('in_progress');

    await updateEntry(db, { entry_id: 'fresh-target', version: 1, content: B }, foregroundProvider());
    const committed = { row: fullRow(target), vector: vectorBytes(target), attribution: attribution(target) };
    expect(committed.row).toMatchObject({ content: B, version: 2, embedding_status: 'complete' });
    expect(committed.vector).toEqual(await mockBytes(B));
    expect(committed.attribution).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });

    gated.release();
    const embedded = await drain;

    // The foreground's committed state is checked FIRST, so a regression reports the overwrite itself.
    expect(vectorBytes(target)).toEqual(committed.vector);
    expect(attribution(target)).toEqual(committed.attribution);
    expect(fullRow(target)).toEqual(committed.row);
    expect(embedded).toBe(1);
    expect(fullRow(innocent).embedding_status).toBe('complete');
    expect(vectorBytes(innocent)).toEqual(await mockBytes(INNOCENT));
    expect(attribution(innocent)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
  });

  test('status guard: content returned to the claimed text but a newer foreground write completed it — the older result is skipped', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('fresh-aba', 'observation', A, 'pending');
    const gated = gatedBatchProvider('webgpu/fp16');
    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls).toEqual([[A]]);

    // A → B → A, both foreground writes embedded; the second yields distinct scalar numerics.
    await updateEntry(db, { entry_id: 'fresh-aba', version: 1, content: B }, foregroundProvider());
    const foregroundA = new Float32Array(768); foregroundA[7] = 1;
    await updateEntry(db, { entry_id: 'fresh-aba', version: 2, content: A }, foregroundProvider(new Map([[A, foregroundA]])));
    const committed = fullRow(target);
    expect(committed).toMatchObject({ content: A, version: 3, embedding_status: 'complete' });
    expect(vectorBytes(target)).toEqual(bytesOf(foregroundA));

    gated.release();
    const embedded = await drain;

    expect(vectorBytes(target)).toEqual(bytesOf(foregroundA));
    expect(attribution(target)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
    expect(fullRow(target)).toEqual(committed);
    expect(embedded).toBe(0);
  });

  test('content guard: a second claim owns the row (status in_progress) for newer content — the older result is skipped, the newer one lands', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('fresh-reclaim', 'observation', A, 'pending');
    const first = gatedBatchProvider('webgpu/fp16');
    const firstDrain = backfillStateEntryEmbeddings(db, first.provider, 16);
    expect(first.calls).toEqual([[A]]);

    // Foreground update WITHOUT an embedding re-queues the row as pending with content B ...
    await updateEntry(db, { entry_id: 'fresh-reclaim', version: 1, content: B }, null);
    expect(fullRow(target)).toMatchObject({ content: B, embedding_status: 'pending', version: 2 });
    // ... and a second worker claims B and awaits its own provider.
    const second = gatedBatchProvider('webgpu/fp16');
    const secondDrain = backfillStateEntryEmbeddings(db, second.provider, 16);
    expect(second.calls).toEqual([[B]]);
    expect(fullRow(target)).toMatchObject({ content: B, embedding_status: 'in_progress' });

    first.release();
    const firstEmbedded = await firstDrain;
    expect(vectorBytes(target)).toBeNull();
    expect(attribution(target)).toBeNull();
    expect(fullRow(target)).toMatchObject({ content: B, embedding_status: 'in_progress' });
    expect(firstEmbedded).toBe(0);

    second.release();
    expect(await secondDrain).toBe(1);
    expect(fullRow(target)).toMatchObject({ content: B, embedding_status: 'complete', version: 2 });
    expect(vectorBytes(target)).toEqual(await mockBytes(B));
    expect(attribution(target)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
  });

  test('per-item failure branch: a provider null for a stale claim does not mark the foreground-completed row failed', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('fresh-null-target', 'observation', A, 'pending');
    const innocent = insertEntry('fresh-null-innocent', 'observation', INNOCENT, 'pending');
    // Not allFailed: the innocent member still embeds, so the per-item 'failed' branch is reached.
    const gated = gatedBatchProvider('webgpu/fp16', new Set([A]));
    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls).toEqual([[A, INNOCENT]]);

    await updateEntry(db, { entry_id: 'fresh-null-target', version: 1, content: B }, foregroundProvider());
    const committed = fullRow(target);
    expect(committed).toMatchObject({ content: B, embedding_status: 'complete' });

    gated.release();
    const embedded = await drain;

    expect(fullRow(target)).toEqual(committed);
    expect(vectorBytes(target)).toEqual(await mockBytes(B));
    expect(attribution(target)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
    expect(embedded).toBe(1);
    expect(fullRow(innocent).embedding_status).toBe('complete');
  });

  test('lifecycle guard: a row superseded mid-await (status and content unchanged) gets no vector; the innocent member repairs', async () => {
    expect(vecAvailable).toBe(true);
    const target = insertEntry('fresh-superseded', 'decision', A, 'pending');
    const innocent = insertEntry('fresh-innocent-2', 'observation', INNOCENT, 'pending');
    const gated = gatedBatchProvider('webgpu/fp16');
    const drain = backfillStateEntryEmbeddings(db, gated.provider, 16);
    expect(gated.calls).toEqual([[A, INNOCENT]]);

    const replacement = await supersedeEntry(db, {
      entry_id: 'fresh-superseded',
      new_content: 'replacement decision content',
      reason: 'CP-stm-080 Part C freshness test',
    }, new ProvenanceMockEmbeddingProvider());
    const supersededRow = fullRow(target);
    expect(supersededRow).toMatchObject({ content: A, embedding_status: 'in_progress' });
    expect(supersededRow.invalid_at).not.toBeNull();
    const replacementId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(replacement.new_entry_id) as { id: number }).id;
    const replacementRow = fullRow(replacementId);
    const replacementVector = vectorBytes(replacementId);
    expect(replacementVector).toEqual(await mockBytes('replacement decision content'));

    gated.release();
    const embedded = await drain;

    expect(vectorBytes(target)).toBeNull();
    expect(attribution(target)).toBeNull();
    expect(fullRow(target)).toEqual(supersededRow);
    expect(embedded).toBe(1);
    expect(fullRow(replacementId)).toEqual(replacementRow);
    expect(vectorBytes(replacementId)).toEqual(replacementVector);
    expect(fullRow(innocent).embedding_status).toBe('complete');
    expect(vectorBytes(innocent)).toEqual(await mockBytes(INNOCENT));
  });
});
