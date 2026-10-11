/**
 * CP-stm-080 Part C, R1 — the state-entry backfill must repair a `pending` row that still holds
 * a vector, without giving up whole-batch atomicity.
 *
 * sqlite-vec 0.1.9 rejects `INSERT OR REPLACE` on an existing vec0 rowid ("UNIQUE constraint
 * failed on vec_state_entries primary key"), and the drain writes every claimed row in ONE
 * transaction. So a single pending row with a stale vector — which a sams_update over a
 * connection without vec0 (the cross-project target shape) or a rowid collision leaves behind —
 * rolled back the whole batch on every retry, and every other row in it stayed unembedded.
 *
 * Obligations pinned here, all on a REAL vec0 table (asserted, never silently skipped):
 *   - a stale-vector pending row and a vectorless pending row are repaired in one batch;
 *   - a known binding re-attributes the replaced vector as `batch`; an unknown binding clears
 *     the stale attribution rather than leaving it describing a vector that no longer exists;
 *   - a real INSERT rejection mid-batch still rolls back the WHOLE batch — old vector bytes and
 *     old attribution retained, statuses back to pending — and a valid retry then repairs both;
 *   - unrelated vectors, attribution rows and entry fields are untouched.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { updateEntry, writeEntry } from '../../src/write/tools.js';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { samsDebug } from '../../src/core/debug.js';
import type { EmbeddingProvider, ExecutionBinding } from '../../src/types.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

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

const STALE = 'stale vector pending content';
const MISSING = 'missing vector pending content';
const UNRELATED = 'unrelated complete content';

function insertEntry(target: Database, entryId: string, content: string, status: string): number {
  target.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status, content_hash)
    VALUES (?, 'observation', ?, ?, 'agent', ?, ?)
  `).run(entryId, entryId, content, status, `hash-${entryId}`);
  return (target.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

function filled(value: number, dims = 768): Float32Array {
  return new Float32Array(dims).fill(value);
}

function insertVector(id: number, vector: Float32Array, binding: ExecutionBinding, path: 'scalar' | 'batch'): void {
  db.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)').run(id, vector);
  db.prepare(
    "INSERT INTO vector_attribution (vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_state_entries', ?, ?, ?)",
  ).run(id, binding, path);
}

function vectorBytes(id: number): number[] | null {
  const row = db.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
    .get(id) as { content_embedding: Uint8Array } | null;
  return row ? Array.from(row.content_embedding) : null;
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

async function mockBytes(content: string): Promise<number[]> {
  return bytesOf((await new MockEmbeddingProvider().embedDocument(content))!);
}

function attribution(id: number): { execution_binding: string; embedding_path: string } | null {
  return db.prepare(
    "SELECT execution_binding, embedding_path FROM vector_attribution WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
  ).get(id) as { execution_binding: string; embedding_path: string } | null;
}

/** Every state_entries column except embedding_status (which the drain is meant to change). */
function fieldsExceptStatus(id: number): Record<string, unknown> {
  const row = { ...(db.prepare('SELECT * FROM state_entries WHERE id = ?').get(id) as Record<string, unknown>) };
  delete row.embedding_status;
  return row;
}

function statusOf(id: number): string {
  return (db.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(id) as { embedding_status: string })
    .embedding_status;
}

/** Mock vectors through the attributed batch API, every item reported under `binding`. */
function attributedBatchProvider(
  binding: ExecutionBinding,
  overrides: Map<string, Float32Array> = new Map(),
): EmbeddingProvider & { batchCalls: string[][] } {
  const mock = new MockEmbeddingProvider();
  const batchCalls: string[][] = [];
  return {
    batchCalls,
    dimensions: 768,
    modelId: 'cp080-r1-attributed-batch',
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentBatchAttributed: async texts => {
      batchCalls.push([...texts]);
      const vectors = await Promise.all(texts.map(async t => overrides.get(t) ?? await mock.embedDocument(t)));
      return { vectors, bindings: texts.map(() => binding) };
    },
  };
}

/** Pass-through spy on prepared statements: records every vec_state_entries statement that threw. */
function recordVecStatementFailures(target: Database): Array<{ sql: string; error: string }> {
  const failures: Array<{ sql: string; error: string }> = [];
  const originalPrepare = target.prepare.bind(target) as (...args: unknown[]) => { run: (...a: unknown[]) => unknown };
  (target as unknown as { prepare: (...args: unknown[]) => unknown }).prepare = (...args: unknown[]) => {
    const statement = originalPrepare(...args);
    const sql = String(args[0]);
    if (/vec_state_entries/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = (...runArgs: unknown[]) => {
        try {
          return run(...runArgs);
        } catch (err) {
          failures.push({ sql: sql.trim(), error: err instanceof Error ? err.message : String(err) });
          throw err;
        }
      };
    }
    return statement;
  };
  return failures;
}

function captureWarnings(): { warnings: Array<{ event: string; payload: Record<string, unknown> }>; restore: () => void } {
  const warnings: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const original = samsDebug.warn;
  samsDebug.warn = (_component: string, event: string, payload?: Record<string, unknown>) => {
    warnings.push({ event, payload: payload ?? {} });
  };
  return { warnings, restore: () => { samsDebug.warn = original; } };
}

/** S: pending WITH a stale vector + attribution; M: pending, no vector; U: unrelated, complete. */
function seedBatch(): { stale: number; missing: number; unrelated: number; staleVector: Float32Array; unrelatedVector: Float32Array } {
  const staleVector = filled(0.011);
  const unrelatedVector = filled(0.022);
  const unrelated = insertEntry(db, 'r1-unrelated', UNRELATED, 'complete');
  insertVector(unrelated, unrelatedVector, 'webgpu/fp16', 'scalar');
  const stale = insertEntry(db, 'r1-stale', STALE, 'pending');
  insertVector(stale, staleVector, 'webgpu/fp16', 'scalar');
  const missing = insertEntry(db, 'r1-missing', MISSING, 'pending');
  return { stale, missing, unrelated, staleVector, unrelatedVector };
}

describe('R1 — backfill repairs pending rows that still hold a vector', () => {
  test('a stale-vector row and a vectorless row are both repaired in ONE batch; a known binding re-attributes as batch', async () => {
    expect(vecAvailable).toBe(true);
    const seeded = seedBatch();
    const before = {
      stale: fieldsExceptStatus(seeded.stale),
      missing: fieldsExceptStatus(seeded.missing),
      unrelated: { ...(db.prepare('SELECT * FROM state_entries WHERE id = ?').get(seeded.unrelated) as object) },
    };
    const provider = attributedBatchProvider('cpu/q8');

    expect(await backfillStateEntryEmbeddings(db, provider, 16)).toBe(2);

    expect(provider.batchCalls).toHaveLength(1);
    expect([...provider.batchCalls[0]].sort()).toEqual([MISSING, STALE].sort());
    expect(statusOf(seeded.stale)).toBe('complete');
    expect(statusOf(seeded.missing)).toBe('complete');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    expect(vectorBytes(seeded.stale)).not.toEqual(bytesOf(seeded.staleVector));
    expect(vectorBytes(seeded.missing)).toEqual(await mockBytes(MISSING));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'cpu/q8', embedding_path: 'batch' });
    expect(attribution(seeded.missing)).toEqual({ execution_binding: 'cpu/q8', embedding_path: 'batch' });

    // Nothing else moved.
    expect(fieldsExceptStatus(seeded.stale)).toEqual(before.stale);
    expect(fieldsExceptStatus(seeded.missing)).toEqual(before.missing);
    expect(db.prepare('SELECT * FROM state_entries WHERE id = ?').get(seeded.unrelated)).toEqual(before.unrelated);
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
    expect((db.prepare('SELECT COUNT(*) AS c FROM vector_attribution').get() as { c: number }).c).toBe(3);
  });

  test('an unknown binding replaces the stale vector and CLEARS its stale attribution', async () => {
    expect(vecAvailable).toBe(true);
    const seeded = seedBatch();
    // MockEmbeddingProvider has no attributed API, so every binding is unknown (null).
    expect(await backfillStateEntryEmbeddings(db, new MockEmbeddingProvider(), 16)).toBe(2);

    expect(statusOf(seeded.stale)).toBe('complete');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    // The webgpu/fp16 row described the vector that was just replaced; it must not survive.
    expect(attribution(seeded.stale)).toBeNull();
    expect(attribution(seeded.missing)).toBeNull();
    expect(vectorBytes(seeded.missing)).toEqual(await mockBytes(MISSING));
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
  });

  test('a real INSERT rejection mid-batch rolls back the WHOLE batch (old bytes + attribution kept); a valid retry repairs both', async () => {
    expect(vecAvailable).toBe(true);
    const seeded = seedBatch();
    const malformed = attributedBatchProvider('cpu/q8', new Map([[MISSING, filled(0.5, 767)]]));
    const failures = recordVecStatementFailures(db);
    const captured = captureWarnings();
    let first: number;
    try {
      first = await backfillStateEntryEmbeddings(db, malformed, 16);
    } finally {
      captured.restore();
    }

    // Precondition: the stale row is written BEFORE the malformed one, so its replacement is
    // already inside the transaction when the batch aborts — the case rollback must undo.
    expect(malformed.batchCalls).toEqual([[STALE, MISSING]]);
    expect(first).toBe(0);
    expect(statusOf(seeded.stale)).toBe('pending');
    expect(statusOf(seeded.missing)).toBe('pending');
    expect(vectorBytes(seeded.stale)).toEqual(bytesOf(seeded.staleVector));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
    expect(vectorBytes(seeded.missing)).toBeNull();
    expect(attribution(seeded.missing)).toBeNull();
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });

    // It was the malformed row's real vec0 INSERT that aborted the batch — not the stale vector.
    expect(failures).toHaveLength(1);
    expect(failures[0].sql).toMatch(/^INSERT INTO vec_state_entries/);
    expect(failures[0].error).toMatch(/Dimension mismatch/);
    expect(captured.warnings.map(w => w.event)).toEqual([
      'State entry batch write transaction failed — rows reset to pending',
    ]);
    expect(String(captured.warnings[0].payload.error)).toMatch(/Dimension mismatch/);

    // A valid retry repairs both rows in one batch.
    const valid = attributedBatchProvider('cpu/q8');
    expect(await backfillStateEntryEmbeddings(db, valid, 16)).toBe(2);
    expect(valid.batchCalls).toEqual([[STALE, MISSING]]);
    expect(statusOf(seeded.stale)).toBe('complete');
    expect(statusOf(seeded.missing)).toBe('complete');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    expect(vectorBytes(seeded.missing)).toEqual(await mockBytes(MISSING));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'cpu/q8', embedding_path: 'batch' });
    expect(attribution(seeded.missing)).toEqual({ execution_binding: 'cpu/q8', embedding_path: 'batch' });
  });

  test('end to end: a cross-project-shaped sams_update no longer blocks the target project backfill', async () => {
    expect(vecAvailable).toBe(true);
    // Target project DB with vec0 tables; the writer's connection never loads sqlite-vec
    // (openTargetDb shape), so its DELETE of the old vector fails and the stale vector stays.
    const path = join(createIsolatedTestDir('cp080-r1-e2e-'), 'sams.db');
    let entryId: string;
    let innocentId: number;
    const updated = 'Cross-project updated content.';
    const setup = new Database(path);
    try {
      expect(loadExtensions(setup).vecLoaded).toBe(true);
      applySchema(setup);
      applyVecSchema(setup);
      seedProjectMeta(setup);
      entryId = (await writeEntry(setup, { type: 'observation', content: 'Cross-project original content.' }, new MockEmbeddingProvider())).entry_id;
      innocentId = insertEntry(setup, 'r1-e2e-innocent', 'innocent pending content', 'pending');
    } finally {
      cleanupDb(setup);
    }
    const moduleLess = new Database(path);
    try {
      await updateEntry(moduleLess, { entry_id: entryId, version: 1, content: updated }, new MockEmbeddingProvider());
    } finally {
      cleanupDb(moduleLess);
    }

    const target = new Database(path);
    try {
      expect(loadExtensions(target).vecLoaded).toBe(true);
      const row = target.prepare('SELECT id, embedding_status FROM state_entries WHERE entry_id = ?')
        .get(entryId) as { id: number; embedding_status: string };
      expect(row.embedding_status).toBe('pending');
      expect(target.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(row.id)).not.toBeNull();

      expect(await backfillStateEntryEmbeddings(target, new MockEmbeddingProvider(), 16)).toBe(2);
      const after = target.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
        .get(row.id) as { content_embedding: Uint8Array };
      expect(Array.from(after.content_embedding)).toEqual(await mockBytes(updated));
      expect(target.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(row.id))
        .toEqual({ embedding_status: 'complete' });
      expect(target.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(innocentId))
        .toEqual({ embedding_status: 'complete' });
      expect(target.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(innocentId)).not.toBeNull();
    } finally {
      cleanupDb(target);
    }
  });
});
