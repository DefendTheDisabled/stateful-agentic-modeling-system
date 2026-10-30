/**
 * CP-stm-080 Part C — a durable writer may record `embedding_status = 'complete'` only after its
 * vector write actually succeeded.
 *
 * Every fault here is a REAL SQLite-level vector/provenance write failure — never an embedding
 * that came back null (that is the separate, already-correct
 * "re-embedding failed" branch):
 *   - sams_update: CP106 now rejects bad dimensions before SQLite. Instead a real provenance
 *     INSERT trigger aborts AFTER the valid vec0 INSERT, after the old-vector DELETE succeeded.
 *   - sams_write / sams_supersede / sams_merge: the project DB has vec0 tables but the writing
 *     connection never loaded sqlite-vec — the shape of a cross-project target connection
 *     (`openTargetDb`) — so the INSERT fails with "no such module: vec0". The target project's
 *     own (module-loaded) backfill must then be able to repair the pending row.
 * A pass-through query/statement spy records which write threw rather than inferring failure.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { mergeEntries, supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider, GPU_ATTR, refuseProvenance, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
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

/** Pass-through spy: records an actual vector/provenance INSERT prepare or execution failure. */
function recordVecInsertFailures(target: Database): string[] {
  const failures: string[] = [];
  const original = target.query.bind(target) as (...args: unknown[]) => { run: (...params: unknown[]) => unknown };
  (target as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const watched = typeof args[0] === 'string' && /INSERT INTO (vec_state_entries|vector_provenance)/.test(args[0]);
    try {
      const statement = original(...args);
      if (watched) {
        const run = statement.run.bind(statement);
        statement.run = (...params: unknown[]) => {
          try { return run(...params); }
          catch (err) { failures.push(err instanceof Error ? err.message : String(err)); throw err; }
        };
      }
      return statement;
    } catch (err) {
      if (watched) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  };
  return failures;
}

/** Same mock vectors with explicit admitted GPU manifests. */
function attributedProvider(overrides: Map<string, Float32Array> = new Map()): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  return {
    dimensions: 768,
    modelId: EMBEDDING_MODEL_ID,
    embedDocument: async text => overrides.get(text) ?? mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentBatch: texts => mock.embedDocumentBatch(texts),
    embedDocumentAttributed: async text => ({
      vector: overrides.get(text) ?? await mock.embedDocument(text),
      binding: 'webgpu/fp16', attribution: GPU_ATTR,
    }),
  };
}

function rowOf(entryId: string): { id: number; embedding_status: string; version: number; content: string; invalid_at: string | null } {
  return db.prepare('SELECT id, embedding_status, version, content, invalid_at FROM state_entries WHERE entry_id = ?')
    .get(entryId) as { id: number; embedding_status: string; version: number; content: string; invalid_at: string | null };
}

function vectorBytes(id: number): number[] | null {
  const row = db.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
    .get(id) as { content_embedding: Uint8Array } | null;
  return row ? Array.from(row.content_embedding) : null;
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

function attributionOf(id: number): string | null {
  const row = db.prepare(
    "SELECT execution_binding FROM vector_provenance WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
  ).get(id) as { execution_binding: string } | null;
  return row?.execution_binding ?? null;
}

/**
 * The cross-project target shape (`openTargetDb` in core/federation.ts applies pragmas and
 * migrations but never loads sqlite-vec): a project DB whose vec0 tables exist, opened on a
 * connection without the module, so every vec_state_entries statement fails with
 * "no such module: vec0". `setup` runs first on a connection that HAS the module.
 */
function moduleLessProjectDb(prefix: string, setup: (withModule: Database) => void = () => {}): string {
  const path = join(createIsolatedTestDir(prefix), 'sams.db');
  const withModule = openWithModule(path);
  try {
    applySchema(withModule);
    applyVecSchema(withModule);
    seedProjectMeta(withModule);
    setup(withModule);
  } finally {
    cleanupDb(withModule);
  }
  return path;
}

function openWithModule(path: string): Database {
  const conn = new Database(path);
  expect(loadExtensions(conn).vecLoaded).toBe(true);
  return conn;
}

function rowIn(conn: Database, entryId: string): { id: number; embedding_status: string; invalid_at: string | null } {
  return conn.prepare('SELECT id, embedding_status, invalid_at FROM state_entries WHERE entry_id = ?')
    .get(entryId) as { id: number; embedding_status: string; invalid_at: string | null };
}

/** Re-open WITH the module (as the target project's own plugin does) and run the ordinary backfill. */
async function backfillWithModule(path: string, entryId: string, content: string): Promise<void> {
  const conn = openWithModule(path);
  try {
    expect(await backfillStateEntryEmbeddings(conn, new MockEmbeddingProvider(), 16)).toBe(1);
    const row = rowIn(conn, entryId);
    expect(row.embedding_status).toBe('complete');
    const vector = conn.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
      .get(row.id) as { content_embedding: Uint8Array };
    expect(Array.from(vector.content_embedding))
      .toEqual(bytesOf((await new MockEmbeddingProvider().embedDocument(content))!));
  } finally {
    cleanupDb(conn);
  }
}

describe('sams_update — complete only after the vector write succeeds', () => {
  test('a real post-vec0 provenance INSERT failure ends pending, drops stale provenance, and keeps the update', async () => {
    expect(vecAvailable).toBe(true);
    const created = await writeEntry(db, { type: 'observation', content: 'Original update content.' }, attributedProvider());
    const before = rowOf(created.entry_id);
    expect(before.embedding_status).toBe('complete');
    expect(vectorBytes(before.id)).not.toBeNull();
    expect(attributionOf(before.id)).toBe('webgpu/fp16');

    const newContent = 'Updated content whose vector vec0 will reject.';
    const failures = recordVecInsertFailures(db);
    refuseProvenance(db, 'vec_state_entries', before.id);
    const output = await updateEntry(db, {
      entry_id: created.entry_id,
      version: 1,
      content: newContent,
    }, attributedProvider());

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/CP106 forced after vector insert/);
    const after = rowOf(created.entry_id);
    expect(after.embedding_status).toBe('pending');
    expect(vectorBytes(after.id)).toBeNull();
    expect(attributionOf(after.id)).toBeNull();

    // The rest of the update transaction is intact.
    expect(output.version).toBe(2);
    expect(output.fields_changed).toContain('content');
    expect(after.content).toBe(newContent);
    expect(after.version).toBe(2);
    const fts = db.prepare("SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH 'reject'").all() as Array<{ rowid: number }>;
    expect(fts.map(row => row.rowid)).toEqual([after.id]);
    const history = db.prepare(
      "SELECT new_value FROM state_history WHERE state_entry_id = ? AND field_changed = 'content' ORDER BY sequence_number DESC LIMIT 1",
    ).get(after.id) as { new_value: string };
    expect(history.new_value).toBe(newContent);
    const audit = db.prepare("SELECT COUNT(*) AS c FROM write_audit_log WHERE action = 'UPDATE' AND target_state_entry_id = ?")
      .get(after.id) as { c: number };
    expect(audit.c).toBe(1);

    // pending is a real retry: the ordinary backfill obtains the vector.
    db.exec('DROP TRIGGER cp106_force_failure');
    expect(await backfillStateEntryEmbeddings(db, new MockEmbeddingProvider(), 16)).toBe(1);
    expect(rowOf(created.entry_id).embedding_status).toBe('complete');
    expect(vectorBytes(after.id)).toEqual(bytesOf((await new MockEmbeddingProvider().embedDocument(newContent))!));
  });

  test('a real post-vec0 failure removes the provenance of the vector its DELETE already destroyed', async () => {
    expect(vecAvailable).toBe(true);
    const created = await writeEntry(db, { type: 'observation', content: 'Attributed original content.' }, attributedProvider());
    const id = rowOf(created.entry_id).id;
    expect(attributionOf(id)).toBe('webgpu/fp16');
    const newContent = 'Attributed update whose vector vec0 will reject.';
    const failures = recordVecInsertFailures(db);
    refuseProvenance(db, 'vec_state_entries', id);

    await updateEntry(db, { entry_id: created.entry_id, version: 1, content: newContent },
      attributedProvider());

    expect(failures).toHaveLength(1);
    expect(vectorBytes(id)).toBeNull();
    // The old vector is gone, so a surviving row would describe a vector that no longer exists
    // and be inherited by whatever the backfill writes at this rowid next.
    expect(attributionOf(id)).toBeNull();
  });

  test('control: a successful vector write still ends complete with the new vector and its attribution', async () => {
    expect(vecAvailable).toBe(true);
    const created = await writeEntry(db, { type: 'observation', content: 'Control original content.' }, attributedProvider());
    const newContent = 'Control updated content.';
    const failures = recordVecInsertFailures(db);

    await updateEntry(db, { entry_id: created.entry_id, version: 1, content: newContent }, attributedProvider());

    expect(failures).toEqual([]);
    const after = rowOf(created.entry_id);
    expect(after.embedding_status).toBe('complete');
    expect(vectorBytes(after.id)).toEqual(bytesOf((await new MockEmbeddingProvider().embedDocument(newContent))!));
    expect(attributionOf(after.id)).toBe('webgpu/fp16');
  });

  test('FTS5-only: with no vector table, a content update with an embedding ends pending, not complete', async () => {
    const plain = new Database(':memory:');
    try {
      applySchema(plain);
      seedProjectMeta(plain);
      const provider = new MockEmbeddingProvider();
      const created = await writeEntry(plain, { type: 'observation', content: 'Plain original content.' }, null);
      await updateEntry(plain, { entry_id: created.entry_id, version: 1, content: 'Plain updated content.' }, provider);
      const row = plain.prepare('SELECT embedding_status, version FROM state_entries WHERE entry_id = ?')
        .get(created.entry_id) as { embedding_status: string; version: number };
      expect(provider.embedDocumentCalls).toContain('Plain updated content.');
      expect(row).toEqual({ embedding_status: 'pending', version: 2 });
    } finally {
      cleanupDb(plain);
    }
  });
});

describe('same caught-failure class in the creating writers', () => {
  test('sams_write: a vec0 INSERT failure (module not loaded) leaves the new entry pending; the backfill repairs it', async () => {
    expect(vecAvailable).toBe(true);
    const path = moduleLessProjectDb('cp080-write-');
    const content = 'Created entry on a connection without vec0.';
    const conn = new Database(path);
    let entryId: string;
    try {
      const failures = recordVecInsertFailures(conn);
      const created = await writeEntry(conn, { type: 'observation', content }, new MockEmbeddingProvider());
      entryId = created.entry_id;

      expect(created.action).toBe('CREATE');
      expect(failures).toEqual(['no such module: vec0']);
      expect(rowIn(conn, entryId).embedding_status).toBe('pending');
    } finally {
      cleanupDb(conn);
    }
    await backfillWithModule(path, entryId, content);
  });

  test('FTS5-only: with no vector table, a created entry with an embedding ends pending, not complete', async () => {
    const plain = new Database(':memory:');
    try {
      applySchema(plain);
      seedProjectMeta(plain);
      const created = await writeEntry(plain, { type: 'observation', content: 'Plain created content.' }, new MockEmbeddingProvider());
      const row = plain.prepare('SELECT embedding_status FROM state_entries WHERE entry_id = ?')
        .get(created.entry_id) as { embedding_status: string };
      expect(row.embedding_status).toBe('pending');
    } finally {
      cleanupDb(plain);
    }
  });

  test('sams_supersede: a vec0 INSERT failure (module not loaded) leaves the replacement pending, supersession intact', async () => {
    expect(vecAvailable).toBe(true);
    // The original is written where vec0 IS loaded, so it carries a real vector.
    const originalId = 'supersede-original';
    const path = moduleLessProjectDb('cp080-supersede-', withModule => {
      withModule.prepare(`
        INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
        VALUES (?, 'decision', 'Original decision', 'Decision to be superseded.', 'agent', 'complete')
      `).run(originalId);
      withModule.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)')
        .run(rowIn(withModule, originalId).id, new Float32Array(768).fill(0.02));
    });
    const content = 'Replacement decision on a connection without vec0.';
    const conn = new Database(path);
    let newEntryId: string;
    try {
      const failures = recordVecInsertFailures(conn);
      const output = await supersedeEntry(conn, {
        entry_id: originalId,
        new_content: content,
        reason: 'CP-stm-080 Part C fault-injection test',
      }, new MockEmbeddingProvider());
      newEntryId = output.new_entry_id;

      expect(failures).toEqual(['no such module: vec0']);
      expect(rowIn(conn, newEntryId).embedding_status).toBe('pending');
      expect(rowIn(conn, originalId).invalid_at).not.toBeNull();
    } finally {
      cleanupDb(conn);
    }
    await backfillWithModule(path, newEntryId, content);
  });

  test('sams_merge: a vec0 INSERT failure (module not loaded) leaves the merged entry pending, sources invalidated', async () => {
    expect(vecAvailable).toBe(true);
    const path = moduleLessProjectDb('cp080-merge-', withModule => {
      for (const [entryId, content] of [['merge-source-a', 'Merge source A content.'], ['merge-source-b', 'Merge source B content.']]) {
        withModule.prepare(`
          INSERT INTO state_entries (entry_id, type, section, title, content, actor_type, embedding_status, created_at)
          VALUES (?, 'observation', 'Recent Observations', ?, ?, 'agent', 'complete', datetime('now', '-5 days'))
        `).run(entryId, entryId, content);
        withModule.prepare('INSERT INTO vec_state_entries (rowid, content_embedding) VALUES (?, ?)')
          .run(rowIn(withModule, entryId).id, new Float32Array(768).fill(0.03));
      }
    });
    const content = 'Merged content on a connection without vec0.';
    const conn = new Database(path);
    let newEntryId: string;
    try {
      const failures = recordVecInsertFailures(conn);
      const output = await mergeEntries(conn, {
        source_entry_ids: ['merge-source-a', 'merge-source-b'],
        content,
      }, new MockEmbeddingProvider());
      newEntryId = output.new_entry_id;

      expect(failures).toEqual(['no such module: vec0']);
      expect(rowIn(conn, newEntryId).embedding_status).toBe('pending');
      expect(rowIn(conn, 'merge-source-a').invalid_at).not.toBeNull();
      expect(rowIn(conn, 'merge-source-b').invalid_at).not.toBeNull();
    } finally {
      cleanupDb(conn);
    }
    await backfillWithModule(path, newEntryId, content);
  });
});
