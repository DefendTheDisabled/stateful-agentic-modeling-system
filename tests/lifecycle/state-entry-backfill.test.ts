/**
 * CP-070 state-entry embedding backfill quarantine tests.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

let db: Database;

function ensureVectorSink(): void {
  const exists = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'"
  ).get();
  if (!exists) {
    db.exec('CREATE TABLE vec_state_entries (rowid INTEGER PRIMARY KEY, content_embedding BLOB)');
  }
}

function insertEntry(entryId: string, type: string, content: string, status = 'pending'): number {
  db.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
    VALUES (?, ?, ?, ?, 'agent', ?)
  `).run(entryId, type, entryId, content, status);
  return (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

beforeEach(() => {
  db = createTestDb().db;
  seedProjectMeta(db);
  ensureVectorSink();
});

afterEach(() => {
  cleanupDb(db);
});

describe('backfillStateEntryEmbeddings active-type boundary', () => {
  test('never claims or embeds a retired pending physical row', async () => {
    const retiredId = insertEntry(
      'backfill-retired-only',
      'context_consolidated',
      'RETIRED BACKFILL SECRET',
    );
    const provider = new MockEmbeddingProvider();

    expect(await backfillStateEntryEmbeddings(db, provider, 16)).toBe(0);
    expect(provider.embedDocumentBatchCalls).toHaveLength(0);
    expect(db.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(retiredId))
      .toEqual({ embedding_status: 'pending' });
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(retiredId)).toBeNull();
  });

  test('embeds the active control while leaving retired residue untouched', async () => {
    const activeId = insertEntry('backfill-active', 'observation', 'active backfill content');
    const retiredId = insertEntry('backfill-retired', 'context_consolidated', 'retired backfill content');
    const provider = new MockEmbeddingProvider();

    expect(await backfillStateEntryEmbeddings(db, provider, 16)).toBe(1);
    expect(provider.embedDocumentBatchCalls).toEqual([['active backfill content']]);
    expect(db.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(activeId))
      .toEqual({ embedding_status: 'complete' });
    expect(db.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(retiredId))
      .toEqual({ embedding_status: 'pending' });
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(activeId)).not.toBeNull();
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(retiredId)).toBeNull();
  });

  test('revalidates type before status and vec writes when a claimed row becomes inactive', async () => {
    const rowId = insertEntry('backfill-race', 'observation', 'race backfill content');
    const vector = new Float32Array(768);
    vector[0] = 1;
    const provider: EmbeddingProvider = {
      dimensions: 768,
      modelId: 'backfill-race-test',
      embedDocument: async () => vector,
      embedQuery: async () => vector,
      embedDocumentBatch: async () => {
        db.prepare("UPDATE state_entries SET type = 'context_consolidated' WHERE id = ?").run(rowId);
        return [vector];
      },
    };

    expect(await backfillStateEntryEmbeddings(db, provider, 16)).toBe(0);
    expect(db.prepare('SELECT type, embedding_status FROM state_entries WHERE id = ?').get(rowId))
      .toEqual({ type: 'context_consolidated', embedding_status: 'in_progress' });
    expect(db.prepare('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(rowId)).toBeNull();
  });
});
