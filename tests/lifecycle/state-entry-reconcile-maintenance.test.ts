/**
 * CP-stm-080 Part C — false-`complete` state-entry embeddings, through the PRODUCTION
 * maintenance path (`runProgrammaticMaintenance`: Task 4 drain, then Task 5 session catch-up).
 *
 * The defect: the drain claims only `pending` rows, but Task 5 defers session indexing on any
 * active current row with no physical vector, whatever its status. A row whose status says
 * `complete` while `vec_state_entries` has no row for it is therefore invisible to the repair
 * path and blocks session catch-up indefinitely. These tests drive the real Task 4/Task 5
 * sequence on a real vec0 table; the preservation and no-vec0 cases are controls whose
 * expected behavior is unchanged by the fix.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
// CP-stm-106 G1 (§2.4.3): a stored vector needs full attribution (binding + manifests) admitted for the mode;
// the unattributed MockEmbeddingProvider's vectors stay pending. Same deterministic vectors, attributed.
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { applySchema } from '../../src/core/schema.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { createOpenCodeTestDb, PROJECT_IDS, seedOpenCodeData, testOwnership } from '../session/session-test-helpers.js';
import { createSessionIndexRunner } from '../../src/session/session-index-run.js';
import { createOwnerToken } from '../../src/core/single-flight-registry.js';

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
  content: string,
  status: string,
  options: { invalidated?: boolean } = {},
): number {
  target.prepare(`
    INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status, invalid_at)
    VALUES (?, ?, ?, ?, 'agent', ?, ${options.invalidated ? "datetime('now')" : 'NULL'})
  `).run(entryId, type, entryId, content, status);
  return (target.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

function oneHot(index: number): Float32Array {
  const vector = new Float32Array(768);
  vector[index] = 1;
  return vector;
}

function insertVector(id: number, vector: Float32Array): void {
  db.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)').run(id, vector);
}

function vectorBytes(id: number): number[] | null {
  const row = db.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
    .get(id) as { content_embedding: Uint8Array } | null;
  return row ? Array.from(row.content_embedding) : null;
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

function statusOf(target: Database, id: number): string {
  return (target.prepare('SELECT embedding_status FROM state_entries WHERE id = ?').get(id) as { embedding_status: string })
    .embedding_status;
}

describe('CP-stm-080 Part C — maintenance Task 4 reconciles false-complete rows', () => {
  test('a complete-claimed active entry with no physical vector is re-queued and obtains a real vector', async () => {
    // A stand-in BLOB table would not exercise vec0's rowid set; require the real module.
    expect(vecAvailable).toBe(true);
    const content = 'false complete active content';
    const id = insertEntry(db, 'falsecomplete-active', 'observation', content, 'complete');
    expect(vectorBytes(id)).toBeNull();
    const provider = new MockEmbeddingProvider();

    const result = await runProgrammaticMaintenance(db, 20, {
      embeddingProvider: provider,
      vecAvailable: true,
      budgetMs: 10_000,
    });

    expect(result.tasks_run).toContain('embedding_backfill:1');
    expect(provider.embedDocumentBatchCalls).toEqual([[content]]);
    expect(statusOf(db, id)).toBe('complete');
    const expected = await new MockEmbeddingProvider().embedDocument(content);
    expect(vectorBytes(id)).toEqual(bytesOf(expected!));
  });

  test('Task 4 withdraws the false claim even without a provider, and embeds nothing', async () => {
    expect(vecAvailable).toBe(true);
    const id = insertEntry(db, 'falsecomplete-no-provider', 'decision', 'no provider content', 'complete');

    const result = await runProgrammaticMaintenance(db, 20, { budgetMs: 10_000 });

    expect(result.tasks_run).toContain('embedding_backfill:skipped_no_provider');
    expect(statusOf(db, id)).toBe('pending');
    expect(vectorBytes(id)).toBeNull();
  });

  test('preservation control: real vectors, invalidated rows, retired types and non-complete statuses are untouched', async () => {
    expect(vecAvailable).toBe(true);
    const realVector = oneHot(7);
    const withVector = insertEntry(db, 'keep-complete-with-vector', 'decision', 'already embedded content', 'complete');
    insertVector(withVector, realVector);
    const invalidated = insertEntry(db, 'keep-invalidated', 'observation', 'invalidated content', 'complete', { invalidated: true });
    const retired = insertEntry(db, 'keep-retired', 'context_consolidated', 'retired content', 'complete');
    const pending = insertEntry(db, 'normal-pending', 'observation', 'ordinary pending content', 'pending');
    const failed = insertEntry(db, 'keep-failed', 'observation', 'failed content', 'failed');
    const inProgress = insertEntry(db, 'keep-in-progress', 'observation', 'in progress content', 'in_progress');
    const provider = new MockEmbeddingProvider();

    const result = await runProgrammaticMaintenance(db, 20, {
      embeddingProvider: provider,
      vecAvailable: true,
      budgetMs: 10_000,
    });

    // Only the ordinary pending row reaches the provider — the normal drain, unchanged.
    expect(provider.embedDocumentBatchCalls).toEqual([['ordinary pending content']]);
    expect(result.tasks_run).toContain('embedding_backfill:1');
    expect(statusOf(db, pending)).toBe('complete');
    expect(vectorBytes(pending)).not.toBeNull();

    expect(statusOf(db, withVector)).toBe('complete');
    expect(vectorBytes(withVector)).toEqual(bytesOf(realVector));
    expect(statusOf(db, invalidated)).toBe('complete');
    expect(vectorBytes(invalidated)).toBeNull();
    expect(statusOf(db, retired)).toBe('complete');
    expect(vectorBytes(retired)).toBeNull();
    expect(statusOf(db, failed)).toBe('failed');
    expect(vectorBytes(failed)).toBeNull();
    expect(statusOf(db, inProgress)).toBe('in_progress');
    expect(vectorBytes(inProgress)).toBeNull();
  });

  test('no-op control: with no vector table at all, Task 4 marks nothing and does not error', async () => {
    // The FTS5-only shape: core schema without vec0 DDL, so vec_state_entries does not exist.
    const plain = new Database(':memory:');
    try {
      applySchema(plain);
      seedProjectMeta(plain);
      expect(plain.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).toBeNull();
      const claimed = insertEntry(plain, 'novec-complete', 'observation', 'novec complete content', 'complete');
      const queued = insertEntry(plain, 'novec-pending', 'observation', 'novec pending content', 'pending');

      const result = await runProgrammaticMaintenance(plain, 20, {
        embeddingProvider: new MockEmbeddingProvider(),
        vecAvailable: false,
        budgetMs: 10_000,
      });

      // C-2 (audit follow-up): with vecAvailable false the drain no longer runs at all.
      expect(result.tasks_run).toContain('embedding_backfill:skipped_no_vec');
      expect(result.tasks_run).not.toContain('embedding_backfill:error');
      expect(statusOf(plain, claimed)).toBe('complete');
      expect(statusOf(plain, queued)).toBe('pending');
    } finally {
      cleanupDb(plain);
    }
  });

  /** Log every embedding_status transition on `target` (TEMP trigger: test-connection only). */
  function recordStatusTransitions(target: Database): () => Array<{ entry_id: string; old_status: string; new_status: string }> {
    target.exec(`
      CREATE TEMP TABLE cp080_status_log (entry_id TEXT, old_status TEXT, new_status TEXT);
      CREATE TEMP TRIGGER cp080_status_log_trigger AFTER UPDATE OF embedding_status ON main.state_entries
      WHEN old.embedding_status IS NOT new.embedding_status BEGIN
        INSERT INTO cp080_status_log VALUES (new.entry_id, old.embedding_status, new.embedding_status);
      END;
    `);
    return () => target.prepare('SELECT entry_id, old_status, new_status FROM cp080_status_log ORDER BY rowid')
      .all() as Array<{ entry_id: string; old_status: string; new_status: string }>;
  }

  test('C-2 negative: FTS5-only project with a provider and vecAvailable false — no embedding call and no claim churn', async () => {
    const plain = new Database(':memory:');
    try {
      applySchema(plain);
      seedProjectMeta(plain);
      expect(plain.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).toBeNull();
      const queued = insertEntry(plain, 'c2-fts-pending', 'observation', 'fts-only pending content', 'pending');
      const claimed = insertEntry(plain, 'c2-fts-complete', 'observation', 'fts-only complete content', 'complete');
      const transitions = recordStatusTransitions(plain);
      const provider = new MockEmbeddingProvider();

      const result = await runProgrammaticMaintenance(plain, 20, {
        embeddingProvider: provider,
        vecAvailable: false,
        budgetMs: 10_000,
      });

      expect(provider.embedDocumentBatchCalls).toEqual([]);
      expect(provider.embedDocumentCalls).toEqual([]);
      expect(transitions()).toEqual([]);
      expect(result.tasks_run).toContain('embedding_backfill:skipped_no_vec');
      expect(statusOf(plain, queued)).toBe('pending');
      expect(statusOf(plain, claimed)).toBe('complete');
    } finally {
      cleanupDb(plain);
    }
  });

  test('C-2 negative: Task 4 reconcile still runs first when vecAvailable is false, but the drain does not', async () => {
    // vec0 IS readable on this connection, so reconcile can act; only the caller's flag is false.
    expect(vecAvailable).toBe(true);
    const falseComplete = insertEntry(db, 'c2-reconcile-false-complete', 'decision', 'reconciled but not drained', 'complete');
    const transitions = recordStatusTransitions(db);
    const provider = new MockEmbeddingProvider();

    const result = await runProgrammaticMaintenance(db, 20, {
      embeddingProvider: provider,
      vecAvailable: false,
      budgetMs: 10_000,
    });

    expect(transitions()).toEqual([
      { entry_id: 'c2-reconcile-false-complete', old_status: 'complete', new_status: 'pending' },
    ]);
    expect(provider.embedDocumentBatchCalls).toEqual([]);
    expect(provider.embedDocumentCalls).toEqual([]);
    expect(result.tasks_run).toContain('embedding_backfill:skipped_no_vec');
    expect(statusOf(db, falseComplete)).toBe('pending');
    expect(vectorBytes(falseComplete)).toBeNull();
  });

  test('session catch-up (Task 5) runs in the same pass once the false-complete backlog clears', async () => {
    expect(vecAvailable).toBe(true);
    const blocker = insertEntry(db, 'falsecomplete-blocker', 'observation', 'blocking false complete content', 'complete');
    const sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);
    try {
      // CP-stm-086 D7: Task 5 starts the session-index background run and returns.
      const runner = createSessionIndexRunner({
        samsDb: db,
        sessionDb,
        dbPath: `memory-reconcile-${crypto.randomUUID()}`,
        ownership: testOwnership(),
        vecAvailable: true,
        embeddingProvider: new MockEmbeddingProvider(),
        owner: createOwnerToken('reconcile-maintenance-test'),
        signal: new AbortController().signal,
      });
      const result = await runProgrammaticMaintenance(db, 20, {
        embeddingProvider: new MockEmbeddingProvider(),
        sessionDb,
        sessionScopeReady: true,
        vecAvailable: true,
        budgetMs: 10_000,
        startSessionIndexRun: runner.start,
      });

      expect(result.tasks_run).not.toContain('session_indexing_backfill:deferred_state_queue');
      expect(result.tasks_run).toContain('session_indexing_backfill:background_started');
      await runner.whenIdle();
      const indexed = db.prepare('SELECT COUNT(*) AS c FROM session_message_embeddings').get() as { c: number };
      expect(indexed.c).toBeGreaterThan(0);
      expect(vectorBytes(blocker)).not.toBeNull();
    } finally {
      sessionDb.close();
    }
  });
});
