/**
 * CP-stm-080 Part C — the shared state-entry embedding reconcile helper, called directly.
 *
 * Contract under test: mark `pending` ONLY rows that are current (`invalid_at IS NULL`), of an
 * active entry type, claim `embedding_status = 'complete'`, and have no `vec_state_entries` row —
 * the same missing-vector predicate maintenance Task 5 uses to defer session indexing. When the
 * vector table cannot be read (absent, or vec0 not loaded on this connection) it marks nothing.
 * Production-path coverage of the same behavior lives in state-entry-reconcile-maintenance.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import {
  backfillStateEntryEmbeddings,
  reconcileStateEntryEmbeddingStatus,
} from '../../src/lifecycle/state-entry-backfill.js';
// CP-stm-106 G1 (§2.4.3): a stored vector needs full attribution (binding + manifests) admitted for the mode;
// the unattributed MockEmbeddingProvider's vectors stay pending. Same deterministic vectors, attributed.
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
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

function insertEntry(
  target: Database,
  entryId: string,
  type: string,
  status: string,
  options: { invalidated?: boolean } = {},
): number {
  target.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status, invalid_at)
    VALUES (?, ?, ?, ?, 'agent', ?, ${options.invalidated ? "datetime('now')" : 'NULL'})
  `).run(entryId, type, entryId, `${entryId} content`, status);
  return (target.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

function statuses(target: Database): Record<string, string> {
  const rows = target.prepare('SELECT entry_id, embedding_status FROM state_entries ORDER BY id')
    .all() as Array<{ entry_id: string; embedding_status: string }>;
  return Object.fromEntries(rows.map(row => [row.entry_id, row.embedding_status]));
}

function oneHot(index: number): Float32Array {
  const vector = new Float32Array(768);
  vector[index] = 1;
  return vector;
}

describe('reconcileStateEntryEmbeddingStatus', () => {
  test('re-queues exactly the false-complete row; the ordinary backfill then obtains its vector', async () => {
    expect(vecAvailable).toBe(true);
    const id = insertEntry(db, 'reconcile-target', 'working_model', 'complete');

    expect(reconcileStateEntryEmbeddingStatus(db, 'test')).toBe(1);
    expect(statuses(db)).toEqual({ 'reconcile-target': 'pending' });

    expect(await backfillStateEntryEmbeddings(db, new MockEmbeddingProvider(), 16)).toBe(1);
    expect(statuses(db)).toEqual({ 'reconcile-target': 'complete' });
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(id)).not.toBeNull();

    // Idempotent: once the vector exists there is nothing left to withdraw.
    expect(reconcileStateEntryEmbeddingStatus(db, 'test')).toBe(0);
  });

  test('preservation: real vectors, invalidated, retired-type, pending, failed and in-progress rows are untouched', () => {
    expect(vecAvailable).toBe(true);
    const withVector = insertEntry(db, 'complete-with-vector', 'decision', 'complete');
    db.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)').run(withVector, oneHot(3));
    insertEntry(db, 'invalidated-complete', 'observation', 'complete', { invalidated: true });
    insertEntry(db, 'retired-complete', 'context_consolidated', 'complete');
    insertEntry(db, 'pending-row', 'observation', 'pending');
    insertEntry(db, 'failed-row', 'observation', 'failed');
    insertEntry(db, 'in-progress-row', 'observation', 'in_progress');
    const before = statuses(db);

    expect(reconcileStateEntryEmbeddingStatus(db, 'test')).toBe(0);
    expect(statuses(db)).toEqual(before);
    const vector = db.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
      .get(withVector) as { content_embedding: Uint8Array };
    expect(Array.from(vector.content_embedding)).toEqual(Array.from(new Uint8Array(oneHot(3).buffer)));
  });

  test('no-op without a vector table: returns 0, does not throw, marks nothing', () => {
    const plain = new Database(':memory:');
    try {
      applySchema(plain);
      seedProjectMeta(plain);
      insertEntry(plain, 'novec-complete', 'observation', 'complete');
      insertEntry(plain, 'novec-pending', 'observation', 'pending');

      expect(reconcileStateEntryEmbeddingStatus(plain, 'test')).toBe(0);
      expect(statuses(plain)).toEqual({ 'novec-complete': 'complete', 'novec-pending': 'pending' });
    } finally {
      cleanupDb(plain);
    }
  });

  test('no-op when vec0 is not loaded on the connection (the vector rows cannot be read, so none are presumed absent)', () => {
    expect(vecAvailable).toBe(true);
    const dbPath = join(createIsolatedTestDir('cp080-novec-module-'), 'sams.db');
    const withModule = new Database(dbPath);
    try {
      expect(loadExtensions(withModule).vecLoaded).toBe(true);
      applySchema(withModule);
      applyVecSchema(withModule);
      seedProjectMeta(withModule);
      const embedded = insertEntry(withModule, 'module-complete-with-vector', 'observation', 'complete');
      withModule.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)').run(embedded, oneHot(1));
      insertEntry(withModule, 'module-complete-without-vector', 'observation', 'complete');
    } finally {
      cleanupDb(withModule);
    }

    const withoutModule = new Database(dbPath);
    try {
      expect(() => withoutModule.prepare('SELECT rowid FROM vec_state_entries').all()).toThrow(/no such module: vec0/);
      expect(reconcileStateEntryEmbeddingStatus(withoutModule, 'test')).toBe(0);
      expect(statuses(withoutModule)).toEqual({
        'module-complete-with-vector': 'complete',
        'module-complete-without-vector': 'complete',
      });
    } finally {
      cleanupDb(withoutModule);
    }
  });
});
