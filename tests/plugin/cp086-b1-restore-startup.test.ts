/**
 * CP-stm-086 B1 (CP v0.8 section 8.1) — a restored database regains its index tables at startup
 * and the session index is rebuilt from all history. End to end: a real backup copy from the
 * backup code, a real restore of its bytes, then the real plugin startup.
 *
 * Positive control (implementation log): run against canonical 06dbba6 source, this file fails at
 * the first table assertion — a restored database starts without the five tables.
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B1).
 */

import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { applySchema, applyVecSchema, verifySchema } from '../../src/core/schema.js';
import { openDatabase, loadExtensions } from '../../src/core/database.js';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { processSessionBatch } from '../../src/session/session-embeddings.js';
import { sessionSearch } from '../../src/session/session-access.js';
import { searchFileProject } from '../../src/files/search-snapshot.js';
// CP-stm-106 G1 (§2.4.3): a stored vector needs full attribution (binding + manifests) admitted for the mode;
// the unattributed MockEmbeddingProvider's vectors stay pending. Same deterministic vectors, attributed.
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { runUpgradeForTests, upgradeForTests } from '../fixtures/migration-receipt.js';
import { createOpenCodeTestDb, seedOpenCodeData, PROJECT_DIRS, PROJECT_IDS, SESSION_IDS, testOwnership } from '../session/session-test-helpers.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

const INDEX_TABLES = ['session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files', 'project_files_fts'];
const FILE_MARKER = 'quokkaledger';

function tableNames(db: Database): Set<string> {
  return new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
}

function objectNames(db: Database, type: 'index' | 'trigger'): Set<string> {
  return new Set(db.query<{ name: string }, [string]>('SELECT name FROM sqlite_master WHERE type = ?').all(type).map(r => r.name));
}

function count(db: Database, sql: string): number {
  return db.query<{ c: number }, []>(sql).get()!.c;
}

function metaValue(db: Database, key: string): string | null {
  return db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** OpenCode's database (the isolation layout's OPENCODE_DB), written once, its project re-pointed per case. */
function pointOpenCodeProjectAt(sessionDbPath: string, projectPath: string): void {
  if (!existsSync(sessionDbPath)) {
    const oc = createOpenCodeTestDb();
    seedOpenCodeData(oc, { includeSystemMessage: false });
    oc.exec(`VACUUM INTO '${sessionDbPath.replace(/'/g, "''")}'`);
    oc.close();
  }
  const oc = new Database(sessionDbPath);
  oc.prepare('UPDATE project SET worktree = ? WHERE id = ?').run(projectPath.replace(/\\/g, '/'), PROJECT_IDS.MAIN);
  // The database is shared by every file in this test process. cp106-g1-startup-session-run moves
  // MAIN's sessions to its own directory; put them back in MAIN's, which testOwnership() certifies
  // (CP-stm-094 E), so this file does not depend on running first. Linux readdir order runs that
  // file first; with this line missing, the source run below indexed nothing.
  oc.prepare('UPDATE session SET directory = ? WHERE project_id = ?').run(PROJECT_DIRS.MAIN, PROJECT_IDS.MAIN);
  oc.close();
}

/**
 * A database's session index from OpenCode's history, by the shared batch indexer run to the end of the history
 * (the batch cursor ends at the newest message). E1-B: the plugin starts no session run of its own any more (the
 * native indexer reads the v2 host store; its restore/late-session catch-up is tests/host/v2/p7-index.test.ts ::
 * "P7 first-run readiness gate precedes ranking, never empty success; restore/late native session catches up"),
 * so this file builds the index, and rebuilds it after the restore, explicitly.
 */
async function indexHistory(sessionDb: Database, samsDb: Database, provider: EmbeddingProvider | null, vecAvailable: boolean): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const batch = await processSessionBatch({
      sessionDb, samsDb, embeddingProvider: provider, vecAvailable, ownership: testOwnership(), batchSize: 512,
    });
    if (batch.fetched === 0) return;
  }
  throw new Error('session history did not finish indexing');
}

/**
 * A working project's database — migrated schema, its session index built from OpenCode's history
 * (the batch cursor ends at the newest message), a file-index row — and a real backup of it.
 * Built at its own path: the plugin under test then opens a restored file nothing else has open.
 */
async function backupOfWorkingProject(sourceRoot: string, sessionDbPath: string): Promise<string> {
  mkdirSync(join(sourceRoot, '.state'), { recursive: true });
  const sourcePath = join(sourceRoot, '.state', 'sams.db');
  const source = openDatabase(sourcePath);
  const oc = new Database(sessionDbPath, { readonly: true });
  try {
    const vec = loadExtensions(source).vecLoaded;
    expect(initializeProjectDatabase(source).migrationResult.success).toBe(true);
    if (vec) applyVecSchema(source);
    await indexHistory(oc, source, null, vec);
    expect(count(source, 'SELECT COUNT(*) AS c FROM session_message_embeddings')).toBeGreaterThan(0);
    // Every fixture message predates the cursor the backup carries.
    expect(Number(metaValue(source, 'session_embedding_cursor'))).toBeGreaterThan(0);
    source.exec("INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size, index_status) VALUES ('old.md', 'h', 0, 1, 'indexed')");
    source.exec("INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content) VALUES (1, 's', 'h', 0, 'an old chunk')");
    const backup = await performBackup(source, 99, getDefaultBackupConfig(), sourceRoot, vec, true);
    expect(backup).not.toBeNull();
    return backup!.path;
  } finally {
    oc.close();
    source.close();
  }
}

function restoreBackupBytes(backupPath: string, dbPath: string): void {
  const bytes = readFileSync(backupPath);
  writeFileSync(dbPath, backupPath.endsWith('.br') ? zlib.brotliDecompressSync(bytes) : bytes);
}

function start(projectPath: string, provider: EmbeddingProvider | null): SAMSPluginState {
  return initializeTestPlugin({ projectPath, embeddingProvider: provider });
}

async function restoreCase(label: string, provider: EmbeddingProvider | null): Promise<void> {
  const layout = getCurrentIsolationLayout();
  const name = `cp086-b1-${label}-${crypto.randomUUID().slice(0, 8)}`;
  const projectPath = join(layout.workspace, name);
  mkdirSync(join(projectPath, '.state'), { recursive: true });
  writeFileSync(join(projectPath, 'notes.md'), `# Restore notes\n\nThe ${FILE_MARKER} appears only in this file.\n`);
  pointOpenCodeProjectAt(layout.sessionDb, projectPath);
  const dbPath = join(projectPath, '.state', 'sams.db');

  // ── 1-2. A backup of a working project, restored as this project's database ──
  restoreBackupBytes(await backupOfWorkingProject(join(layout.workspace, `${name}-source`), layout.sessionDb), dbPath);
  const restored = new Database(dbPath, { readonly: true });
  try {
    // Precondition: the backup copy dropped the regenerable index tables and kept the cursor.
    const names = tableNames(restored);
    for (const table of INDEX_TABLES) expect(names.has(table)).toBe(false);
    expect(Number(metaValue(restored, 'session_embedding_cursor'))).toBeGreaterThan(0);
  } finally {
    restored.close();
  }

  // ── 3. Start the plugin on the restored database ──
  const second = start(projectPath, provider);
  try {
    const db = second.db!;
    // The tables are back as soon as initialization returns (B1 runs before any timer).
    const names = tableNames(db);
    for (const table of INDEX_TABLES) expect(names.has(table)).toBe(true);
    const schema = verifySchema(db);
    expect(schema.tables_missing).toEqual([]);
    expect(schema.fts_tables_present).toEqual(expect.arrayContaining(['session_content_fts', 'project_files_fts']));
    const triggers = objectNames(db, 'trigger');
    for (const trigger of ['project_files_fts_insert', 'project_files_fts_delete', 'project_files_fts_update']) {
      expect(triggers.has(trigger)).toBe(true);
    }
    const indexes = objectNames(db, 'index');
    for (const index of ['idx_session_msg_embed_status', 'idx_session_msg_session', 'idx_files_file_id', 'idx_files_section',
      'idx_manifest_status', 'idx_manifest_category', 'idx_files_embedding_status']) {
      expect(indexes.has(index)).toBe(true);
    }
    const marker = JSON.parse(metaValue(db, 'index_tables_recreated') ?? 'null');
    expect(marker?.created).toEqual(expect.arrayContaining(INDEX_TABLES));
    expect(marker?.deferred).toEqual([]);
    // Migration 2's key form on the two metadata tables (CP v0.8.1 B1).
    for (const table of ['session_message_embeddings', 'project_files']) {
      expect(db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)!.sql)
        .toContain('AUTOINCREMENT');
    }
    expect(marker?.session_index_reset).toBe(true);

    // B1 reset the session cursor with the index tables, so the shared batch indexer reads ALL history again:
    // the messages older than the cursor the backup carried come back.
    expect(metaValue(db, 'session_embedding_cursor')).toBeNull();
    await waitFor(() => count(db, `SELECT COUNT(*) AS c FROM project_files WHERE chunk_content LIKE '%${FILE_MARKER}%'`) > 0, 'the file rescan');
    const oc = new Database(layout.sessionDb, { readonly: true });
    try {
      await indexHistory(oc, db, provider, second.vecAvailable);
      const indexedSessions = db.query<{ session_id: string }, []>('SELECT DISTINCT session_id FROM session_message_embeddings').all()
        .map(r => r.session_id).sort();
      expect(indexedSessions).toEqual([SESSION_IDS.S1, SESSION_IDS.S2, SESSION_IDS.S3, SESSION_IDS.S4].sort());
      const hits = await sessionSearch(oc, db, provider, { query: 'refresh token support' });
      expect(hits.some(hit => hit.session_id === SESSION_IDS.S1)).toBe(true);
    } finally {
      oc.close();
    }

    if (provider && second.vecAvailable) {
      // Vectors on: the batch indexer embedded every rebuilt row.
      expect(count(db, "SELECT COUNT(*) AS c FROM session_message_embeddings WHERE embedding_status <> 'complete'")).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS c FROM vec_session_messages_rowids'))
        .toBe(count(db, 'SELECT COUNT(*) AS c FROM session_message_embeddings'));
    }

    const files = searchFileProject(db, { query: FILE_MARKER } as Parameters<typeof searchFileProject>[1], 'cp086-b1');
    expect(files.results.length).toBeGreaterThan(0);
  } finally {
    // The isolation root (and these projects in it) is removed by the test supervisor.
    shutdownPlugin(second);
  }
}

describe('CP-stm-086 B1 — restore, then startup', () => {
  test('an older cleaned backup (stamp 2) starts: the check runs before migration 3, which names project_files', async () => {
    const layout = getCurrentIsolationLayout();
    const projectPath = join(layout.workspace, `cp086-b1-stamp2-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(join(projectPath, '.state'), { recursive: true });
    pointOpenCodeProjectAt(layout.sessionDb, projectPath);
    // GPT R2's backup shape: current empty core DDL, stamps 1-2, the five tables dropped.
    const shape = new Database(join(projectPath, '.state', 'sams.db'));
    applySchema(shape);
    for (const row of getMigrationManifest().filter(m => m.version <= 2)) {
      shape.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(row.version, row.name);
    }
    for (const table of INDEX_TABLES) shape.exec(`DROP TABLE ${table}`);
    shape.close();
    // Release item D (round 5): the host's backup-and-upgrade sequence runs the same index check and migrations; it would
    // fail with MIGRATION_FAILED if the check ran after migrations. Then the start finds the database current.
    await upgradeForTests(join(projectPath, '.state', 'sams.db'));
    const state = start(projectPath, null);
    try {
      const names = tableNames(state.db!);
      for (const table of INDEX_TABLES) expect(names.has(table)).toBe(true);
      const latest = Math.max(...getMigrationManifest().map(m => m.version));
      expect(count(state.db!, 'SELECT MAX(version) AS c FROM schema_migrations')).toBe(latest);
    } finally {
      shutdownPlugin(state);
    }
  });

  // GPT stage-B code audit B-F03: the same stamp-2 shape, but the backup KEPT its vector tables
  // and this window cannot load sqlite-vec. B1 defers (it must not allocate metadata over retained
  // vectors), so migration 3 fails and startup stops - with a message saying to use a window with
  // sqlite-vec, not a bare "no such table". The database is left as it was; a window with
  // sqlite-vec then starts and completes the recovery.
  test.skipIf(!VEC_AVAILABLE)('an older backup that kept its vector tables, in a window without sqlite-vec: startup stops with an actionable message; a window with sqlite-vec completes', async () => {
    const layout = getCurrentIsolationLayout();
    const projectPath = join(layout.workspace, `cp086-b1-novec-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(join(projectPath, '.state'), { recursive: true });
    pointOpenCodeProjectAt(layout.sessionDb, projectPath);
    const dbPath = join(projectPath, '.state', 'sams.db');
    const shape = new Database(dbPath);
    applySchema(shape);
    expect(loadExtensions(shape).vecLoaded).toBe(true);
    applyVecSchema(shape);
    for (const row of getMigrationManifest().filter(m => m.version <= 2)) {
      shape.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(row.version, row.name);
    }
    const stale = new Float32Array(768);
    stale[0] = 1;
    shape.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (1, ?)').run(stale);
    for (const table of INDEX_TABLES) shape.exec(`DROP TABLE ${table}`);
    shape.close();
    // A window where sqlite-vec does not load (every loadExtension call fails). Release item D (round 5): the upgrade
    // runs in the backup-and-upgrade sequence, the same index check and migrations a start ran before.
    const proto = Database.prototype as unknown as { loadExtension: (...args: unknown[]) => unknown };
    const original = proto.loadExtension;
    proto.loadExtension = function () { throw new Error('cp086 B-F03 fixture: sqlite-vec unavailable'); };
    let message = '';
    try {
      const outcome = await runUpgradeForTests(dbPath);
      message = outcome.status === 'migration_failed' ? outcome.reason : JSON.stringify(outcome);
    } finally {
      proto.loadExtension = original;
    }
    expect(message).toContain('needs a window with sqlite-vec to rebuild its index tables');
    expect(message).toContain('before its migrations can finish');
    expect(message).toMatch(/Migration 3.*no such table.*project_files/); // kept as the detail

    // Failed closed: stamps still at 2, no metadata table, the retained vector tables untouched.
    const check = new Database(dbPath, { readonly: true });
    try {
      expect(count(check, 'SELECT MAX(version) AS c FROM schema_migrations')).toBe(2);
      const names = tableNames(check);
      for (const table of INDEX_TABLES) expect(names.has(table)).toBe(false);
      expect(names.has('vec_session_messages')).toBe(true);
      expect(names.has('vec_project_files')).toBe(true);
    } finally {
      check.close();
    }

    // A window with sqlite-vec: the tables are rebuilt (retained vectors replaced) and every
    // migration finishes.
    await upgradeForTests(dbPath);
    const state = start(projectPath, null);
    try {
      const db = state.db!;
      const names = tableNames(db);
      for (const table of INDEX_TABLES) expect(names.has(table)).toBe(true);
      const latest = Math.max(...getMigrationManifest().map(m => m.version));
      expect(count(db, 'SELECT MAX(version) AS c FROM schema_migrations')).toBe(latest);
      const marker = JSON.parse(metaValue(db, 'index_tables_recreated') ?? 'null');
      expect(marker?.deferred).toEqual([]);
      expect([...(marker?.vector_tables_recreated ?? [])].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
      expect(count(db, 'SELECT COUNT(*) AS c FROM vec_session_messages_rowids')).toBe(0);
    } finally {
      shutdownPlugin(state);
    }
  });

  test('vectors off: tables re-created, session history re-indexed, file_search works', async () => {
    await restoreCase('fts', null);
  }, 60_000);

  test.skipIf(!VEC_AVAILABLE)('vectors on: the same, and every rebuilt row is embedded', async () => {
    await restoreCase('vec', new MockEmbeddingProvider());
  }, 60_000);
});
