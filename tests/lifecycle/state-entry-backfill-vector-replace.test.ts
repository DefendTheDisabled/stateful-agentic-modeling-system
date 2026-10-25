/**
 * CP-stm-080 Part C, R1 — the state-entry backfill must repair a `pending` row that still holds
 * a vector. CP106 now isolates vector refusals with per-row savepoints, not whole-batch loss.
 *
 * sqlite-vec 0.1.9 rejects `INSERT OR REPLACE` on an existing vec0 rowid ("UNIQUE constraint
 * failed on vec_state_entries primary key"), and the drain writes every claimed row in ONE
 * transaction. So a single pending row with a stale vector — which a sams_update over a
 * connection without vec0 (the cross-project target shape) or a rowid collision leaves behind —
 * rolled back the whole batch on every retry, and every other row in it stayed unembedded.
 *
 * Obligations pinned here, all on a REAL vec0 table (asserted, never silently skipped):
 *   - a stale-vector pending row and a vectorless pending row are repaired in one batch;
 *   - an admitted binding produces provenance as `batch`; missing metadata is refused, leaving
 *     pending rows and no new provenance, not a false successful write;
 *   - a malformed member is refused without losing its successful sibling; a valid retry
 *     repairs only the remaining pending member;
 *   - unrelated vectors, attribution rows and entry fields are untouched.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { updateEntry, writeEntry } from '../../src/write/tools.js';
import { applySchema, applyVecSchema, installProvenanceTriggers } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { samsDebug } from '../../src/core/debug.js';
import type { EmbeddingProvider, ExecutionBinding } from '../../src/types.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { GPU_ATTR, plant, createWriterTestDb, ProvenanceMockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

let db: Database;
let vecAvailable: boolean;

beforeEach(() => {
  const created = createWriterTestDb();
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
  return new Float32Array(dims).fill(value / Math.sqrt(dims * value * value));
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
    "SELECT execution_binding, embedding_path FROM vector_provenance WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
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
    modelId: EMBEDDING_MODEL_ID,
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentBatchAttributed: async texts => {
      batchCalls.push([...texts]);
      const vectors = await Promise.all(texts.map(async t => overrides.get(t) ?? await mock.embedDocument(t)));
      return { vectors, bindings: texts.map(() => binding), attributions: texts.map(() => ({ ...GPU_ATTR, binding })) };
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
  plant(db, 'vec_state_entries', unrelated, UNRELATED, unrelatedVector);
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
    const provider = attributedBatchProvider('webgpu/fp16');

    expect(await backfillStateEntryEmbeddings(db, provider, 16)).toBe(2);

    expect(provider.batchCalls).toHaveLength(1);
    expect([...provider.batchCalls[0]].sort()).toEqual([MISSING, STALE].sort());
    expect(statusOf(seeded.stale)).toBe('complete');
    expect(statusOf(seeded.missing)).toBe('complete');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    expect(vectorBytes(seeded.stale)).not.toEqual(bytesOf(seeded.staleVector));
    expect(vectorBytes(seeded.missing)).toEqual(await mockBytes(MISSING));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
    expect(attribution(seeded.missing)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });

    // Nothing else moved.
    expect(fieldsExceptStatus(seeded.stale)).toEqual(before.stale);
    expect(fieldsExceptStatus(seeded.missing)).toEqual(before.missing);
    expect(db.prepare('SELECT * FROM state_entries WHERE id = ?').get(seeded.unrelated)).toEqual(before.unrelated);
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
    expect((db.prepare('SELECT COUNT(*) AS c FROM vector_provenance').get() as { c: number }).c).toBe(3);
    // Retained legacy history is not rewritten by the new writer.
    expect((db.prepare('SELECT COUNT(*) AS c FROM vector_attribution').get() as { c: number }).c).toBe(2);
  });

  test('missing producing metadata refuses both pending vectors, does not count success, and keeps the unrelated row', async () => {
    expect(vecAvailable).toBe(true);
    const seeded = seedBatch();
    // MockEmbeddingProvider has no attributed API, so every binding is unknown (null).
    expect(await backfillStateEntryEmbeddings(db, new MockEmbeddingProvider(), 16)).toBe(0);

    expect(statusOf(seeded.stale)).toBe('pending');
    expect(statusOf(seeded.missing)).toBe('pending');
    expect(vectorBytes(seeded.stale)).toEqual(bytesOf(seeded.staleVector));
    // No produced provenance falsely admits those retained, pending bytes.
    expect(attribution(seeded.stale)).toBeNull();
    expect(attribution(seeded.missing)).toBeNull();
    expect(vectorBytes(seeded.missing)).toBeNull();
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });
  });

  test('a malformed vector is refused before INSERT, its sibling commits, and a valid retry repairs the remaining row', async () => {
    expect(vecAvailable).toBe(true);
    const seeded = seedBatch();
    const malformed = attributedBatchProvider('webgpu/fp16', new Map([[MISSING, filled(0.5, 767)]]));
    const failures = recordVecStatementFailures(db);
    const captured = captureWarnings();
    let first: number;
    try {
      first = await backfillStateEntryEmbeddings(db, malformed, 16);
    } finally {
      captured.restore();
    }

    // The first row has a committed replacement despite the second row's refusal.
    expect(malformed.batchCalls).toEqual([[STALE, MISSING]]);
    expect(first).toBe(1);
    expect(statusOf(seeded.stale)).toBe('complete');
    expect(statusOf(seeded.missing)).toBe('pending');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
    expect(vectorBytes(seeded.missing)).toBeNull();
    expect(attribution(seeded.missing)).toBeNull();
    expect(vectorBytes(seeded.unrelated)).toEqual(bytesOf(seeded.unrelatedVector));
    expect(attribution(seeded.unrelated)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });

    expect(failures).toHaveLength(0); // validation, not a fabricated SQL-failure claim
    expect(captured.warnings).toHaveLength(0);

    const valid = attributedBatchProvider('webgpu/fp16');
    expect(await backfillStateEntryEmbeddings(db, valid, 16)).toBe(1);
    expect(valid.batchCalls).toEqual([[MISSING]]);
    expect(statusOf(seeded.stale)).toBe('complete');
    expect(statusOf(seeded.missing)).toBe('complete');
    expect(vectorBytes(seeded.stale)).toEqual(await mockBytes(STALE));
    expect(vectorBytes(seeded.missing)).toEqual(await mockBytes(MISSING));
    expect(attribution(seeded.stale)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
    expect(attribution(seeded.missing)).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'batch' });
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
      installProvenanceTriggers(setup);
      seedProjectMeta(setup);
      entryId = (await writeEntry(setup, { type: 'observation', content: 'Cross-project original content.' }, new ProvenanceMockEmbeddingProvider())).entry_id;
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

      expect(await backfillStateEntryEmbeddings(target, new ProvenanceMockEmbeddingProvider(), 16)).toBe(2);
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
