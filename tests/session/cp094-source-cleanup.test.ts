/**
 * CP-stm-094 E2/E3.2/E3.5/E5 (G-E) - producer custody and deletion authority, the one-time
 * gone-legacy plan, migration 16 and catalog reconstruction/backup retention.
 *
 * - Same session id in two stores: no-op reads do not retag; a real text write retags and wins
 *   over a stale cleanup of the other store. The accepted REVERSE race (the producer deletes, its
 *   legitimate cleanup removes the other store's cached hit) is demonstrated with its recovery:
 *   the other store's cursor reset/replay rebuilds it from raw history, which survives.
 * - Custody re-tested in every deletion transaction.
 * - Gone-legacy: exact census-bound plan; unreadable/mismatched store sets refuse; revival wins.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E, G-E).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import {
  processSessionBatch,
  cleanupOrphanedEmbeddings,
  cleanupOrphanedSessionIndexSliced,
  indexSessionPart,
  SESSION_EMBEDDING_CURSOR_KEY,
  SESSION_EMBEDDING_CURSOR_ID_KEY,
} from '../../src/session/session-embeddings.js';
import { sessionRead, sessionSearchDetailed } from '../../src/session/session-access.js';
import { applyGoneLegacyCleanup, planGoneLegacyCleanup } from '../../src/session/session-classification.js';
import { bindSessionSource, directoryKey, readCatalogRow, retagSessionSource } from '../../src/session/session-directory.js';
import { createBusyBackoff, createSliceController } from '../../src/session/background-slice.js';
import { ensureIndexTables, SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION } from '../../src/core/schema.js';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { SESSION_INDEX_LAST_RUN_KEY, SESSION_INDEX_LAST_FULL_RUN_KEY } from '../../src/session/session-index-run.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_DIRS, TEST_SOURCE_KEY, testOwnership } from './session-test-helpers.js';

const D = (name: string): string => (process.platform === 'win32' ? `C:\\cp094-src\\${name}` : `/cp094-src/${name}`);
const SOURCE_A = process.platform === 'win32' ? 'C:\\cp094-src\\a\\opencode.db' : '/cp094-src/a/opencode.db';
const SOURCE_B = process.platform === 'win32' ? 'C:\\cp094-src\\b\\opencode.db' : '/cp094-src/b/opencode.db';
const KEY_A = directoryKey(SOURCE_A)!;
const KEY_B = directoryKey(SOURCE_B)!;

function store(source: string): Database {
  const db = createOpenCodeTestDb();
  bindSessionSource(db, source);
  return db;
}

function addSession(db: Database, id: string, directory = PROJECT_DIRS.MAIN, created = 1): void {
  db.prepare('INSERT OR IGNORE INTO project (id, worktree) VALUES (?, ?)').run('proj_test', '/');
  db.prepare('INSERT INTO session (id, directory, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, NULL, ?, ?, ?)')
    .run(id, directory, 'proj_test', id, created, created);
}

function addText(db: Database, sessionId: string, id: string, time: number, text: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, time, time, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
}

function newSamsDb(): Database {
  const db = createTestDb().db;
  seedProjectMeta(db);
  ensureSessionFTS(db);
  return db;
}

function resetCursor(samsDb: Database): void {
  samsDb.prepare('DELETE FROM project_meta WHERE key IN (?, ?)').run(SESSION_EMBEDDING_CURSOR_KEY, SESSION_EMBEDDING_CURSOR_ID_KEY);
}

async function catchUp(sessionDb: Database, samsDb: Database, sourceKey: string): Promise<void> {
  const ownership = testOwnership(PROJECT_DIRS.MAIN, { sourceKey });
  for (let i = 0; i < 50; i++) {
    const r = await processSessionBatch({ sessionDb, samsDb, ownership, embeddingProvider: null, batchSize: 50 });
    if (r.fetched === 0) return;
  }
  throw new Error('catch-up did not finish');
}

const rows = (samsDb: Database, id: string): number =>
  samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_message_embeddings WHERE session_id = ?').get(id)!.c;

// ─── Same session id, two stores ───────────────────────────────

describe('CP-stm-094 E2/E5 - one current producer per session; source-matched absence cleanup', () => {
  let a: Database;
  let b: Database;
  let samsDb: Database;

  beforeEach(() => {
    a = store(SOURCE_A);
    b = store(SOURCE_B);
    for (const s of [a, b]) {
      addSession(s, 'ses_shared');
      addText(s, 'ses_shared', 'm1', 1_000, 'wombat shared history line');
    }
    samsDb = newSamsDb();
  });
  afterEach(() => {
    a.close();
    b.close();
    cleanupDb(samsDb);
  });

  test("a no-op read does not take custody; a real text write does, and the stale producer's cleanup then loses", async () => {
    await catchUp(a, samsDb, KEY_A);
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_A);

    resetCursor(samsDb);
    await catchUp(b, samsDb, KEY_B); // unchanged text: inspection only
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_A);
    // A real-time event from B carrying the same text is also a no-op, not custody.
    const sameText = { id: 'part_m1', messageID: 'm1', sessionID: 'ses_shared', type: 'text', text: 'wombat shared history line' };
    expect(await indexSessionPart({
      samsDb, sessionDb: b, part: sameText as never, embeddingProvider: null, vecAvailable: false,
      ownership: testOwnership(PROJECT_DIRS.MAIN, { sourceKey: KEY_B }),
    })).toBe(0);
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_A);

    addText(b, 'ses_shared', 'm2', 2_000, 'wombat text only the second store wrote');
    await catchUp(b, samsDb, KEY_B);
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_B);

    a.exec("DELETE FROM session WHERE id = 'ses_shared'");
    expect(cleanupOrphanedEmbeddings(a, samsDb, false, KEY_A).deletedRows).toBe(0);
    // A's sliced cleanup does not even select B's session: its absence from A is not evidence.
    const slicer = createSliceController({ sleep: async () => {} });
    const sliced = await cleanupOrphanedSessionIndexSliced({
      sessionDb: a, samsDb, vecAvailable: false, sourceKey: KEY_A, slicer, backoff: createBusyBackoff(slicer),
    });
    expect([sliced.orphanSessions, sliced.deletedRows]).toEqual([0, 0]);
    expect(cleanupOrphanedEmbeddings(b, samsDb, false, KEY_B).deletedRows).toBe(0); // B still has it
    expect(rows(samsDb, 'ses_shared')).toBe(2);
  });

  test('ACCEPTED REVERSE RACE: the producer deletes and its legitimate cleanup removes the shared hit; raw B survives and B cursor reset/replay restores it', async () => {
    await catchUp(a, samsDb, KEY_A);
    resetCursor(samsDb);
    await catchUp(b, samsDb, KEY_B); // B's no-op: custody stays A, B's cursor passes the session

    a.exec("DELETE FROM session WHERE id = 'ses_shared'");
    const cleaned = cleanupOrphanedEmbeddings(a, samsDb, false, KEY_A);
    expect(cleaned.deletedSessions).toEqual(['ses_shared']);
    expect(readCatalogRow(samsDb, 'ses_shared')).toBeNull();
    expect((await sessionSearchDetailed(b, samsDb, null, { query: 'wombat', limit: 5 })).results).toEqual([]);

    // Raw B history is intact and readable by id.
    expect(sessionRead(b, { session_id: 'ses_shared' }).map(m => m.content)).toEqual(['wombat shared history line']);
    // B's ordinary catch-up does not see it again: its cursor already passed (the disclosed miss).
    await catchUp(b, samsDb, KEY_B);
    expect(rows(samsDb, 'ses_shared')).toBe(0);
    // Recovery: an explicit B cursor reset/replay with normal ownership evidence.
    resetCursor(samsDb);
    await catchUp(b, samsDb, KEY_B);
    expect(rows(samsDb, 'ses_shared')).toBe(1);
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_B);
    expect((await sessionSearchDetailed(b, samsDb, null, { query: 'wombat', limit: 5 })).results.map(r => r.session_id)).toEqual(['ses_shared']);
  });

  test("custody is re-tested in every deletion transaction: another store's committed write between slices keeps the rest", async () => {
    for (let i = 0; i < 4; i++) addText(a, 'ses_shared', `m_more_${i}`, 3_000 + i, `wombat extra line ${i}`);
    await catchUp(a, samsDb, KEY_A);
    expect(rows(samsDb, 'ses_shared')).toBe(5);
    a.exec("DELETE FROM session WHERE id = 'ses_shared'");

    let retagged = false;
    const slicer = createSliceController({
      sleep: async () => {
        if (!retagged && rows(samsDb, 'ses_shared') < 5) {
          retagSessionSource(samsDb, 'ses_shared', KEY_B); // B's text write committed meanwhile
          retagged = true;
        }
      },
    });
    const r = await cleanupOrphanedSessionIndexSliced({
      sessionDb: a, samsDb, vecAvailable: false, sourceKey: KEY_A, slicer, backoff: createBusyBackoff(slicer), txMaxRows: 2,
    });
    expect(retagged).toBe(true);
    expect([r.orphanSessions, r.deletedRows, r.deletedSessions, r.revivedSessions]).toEqual([1, 2, 0, 1]);
    expect(rows(samsDb, 'ses_shared')).toBe(3);
    expect(readCatalogRow(samsDb, 'ses_shared')?.source_key).toBe(KEY_B);
  });

  test('CONTROL: without a custody change the same sliced cleanup removes every row and then the record', async () => {
    for (let i = 0; i < 4; i++) addText(a, 'ses_shared', `m_more_${i}`, 3_000 + i, `wombat extra line ${i}`);
    await catchUp(a, samsDb, KEY_A);
    a.exec("DELETE FROM session WHERE id = 'ses_shared'");
    const slicer = createSliceController({ sleep: async () => {} });
    const r = await cleanupOrphanedSessionIndexSliced({
      sessionDb: a, samsDb, vecAvailable: false, sourceKey: KEY_A, slicer, backoff: createBusyBackoff(slicer), txMaxRows: 2,
    });
    expect([r.deletedRows, r.deletedSessions, r.revivedSessions]).toEqual([5, 1, 0]);
    expect(readCatalogRow(samsDb, 'ses_shared')).toBeNull();
  });
});

// ─── Inherited residual: one cursor per database ───────────────

describe('CP-stm-094 E - DISCLOSED RESIDUAL: one batch cursor is shared by every producing store', () => {
  test("a second store's older never-indexed session is skipped after the first store's replay passed it; a cursor reset recovers it", async () => {
    const a = store(SOURCE_A);
    const b = store(SOURCE_B);
    const samsDb = newSamsDb();
    try {
      addSession(a, 'ses_in_a');
      addText(a, 'ses_in_a', 'm_a', 5_000, 'quoll first store text');
      addSession(b, 'ses_only_b');
      addText(b, 'ses_only_b', 'm_b', 1_000, 'quoll older text only the second store has');
      await catchUp(a, samsDb, KEY_A);
      await catchUp(b, samsDb, KEY_B);
      expect(rows(samsDb, 'ses_only_b')).toBe(0); // the miss: B's message is behind the shared cursor
      resetCursor(samsDb);
      await catchUp(b, samsDb, KEY_B);
      expect(rows(samsDb, 'ses_only_b')).toBe(1);
      expect(readCatalogRow(samsDb, 'ses_only_b')?.source_key).toBe(KEY_B);
    } finally {
      a.close();
      b.close();
      cleanupDb(samsDb);
    }
  });
});
// ─── E3.2 one-time gone-legacy plan ────────────────────────────

describe('CP-stm-094 E3.2 - the one-time gone-legacy plan is bound to the contributing stores', () => {
  let host: Database;
  let samsDb: Database;
  let a: Database;
  let b: Database;

  beforeEach(async () => {
    // Legacy stock: four sessions indexed before the catalog; one is tagged withheld by a later pass.
    host = createOpenCodeTestDb();
    for (const [i, id] of ['ses_in_a', 'ses_in_b', 'ses_gone', 'ses_tagged'].entries()) {
      addSession(host, id);
      addText(host, id, `m_${id}`, 1_000 + i, `legacy ${id}`);
    }
    samsDb = newSamsDb();
    await catchUp(host, samsDb, TEST_SOURCE_KEY);
    samsDb.exec('DELETE FROM session_index_directories');
    samsDb.prepare("INSERT INTO session_index_directories (session_id, directory_key, source_key) VALUES ('ses_tagged', NULL, ?)").run(KEY_A);
    a = store(SOURCE_A);
    b = store(SOURCE_B);
    addSession(a, 'ses_in_a');
    addSession(b, 'ses_in_b');
  });
  afterEach(() => {
    host.close();
    a.close();
    b.close();
    cleanupDb(samsDb);
  });

  test('two contributors: only sessions absent from every bound store are planned; tagged rows are not legacy', async () => {
    const plan = planGoneLegacyCleanup(samsDb, [{ sourceKey: KEY_A, db: a }, { sourceKey: KEY_B, db: b }]);
    expect(plan.sessions).toEqual(['ses_gone']);
    expect(plan.rows).toBe(1);
    const applied = await applyGoneLegacyCleanup(samsDb, plan, [{ sourceKey: KEY_A, db: a }, { sourceKey: KEY_B, db: b }], false);
    expect(applied).toEqual({ deletedSessions: 1, deletedRows: 1, keptChanged: 0, deferredBusy: false, transactions: 1 });
    // Idempotent: a new plan finds nothing.
    expect(planGoneLegacyCleanup(samsDb, [{ sourceKey: KEY_A, db: a }, { sourceKey: KEY_B, db: b }]).sessions).toEqual([]);
    expect(['ses_in_a', 'ses_in_b', 'ses_gone', 'ses_tagged'].map(id => rows(samsDb, id))).toEqual([1, 1, 0, 1]);
  });

  test('CONTROL: binding only one contributor would plan the other store\'s session as gone (why the census binds the set)', () => {
    const plan = planGoneLegacyCleanup(samsDb, [{ sourceKey: KEY_A, db: a }]);
    expect(plan.sessions).toEqual(['ses_gone', 'ses_in_b']);
  });

  test('an unreadable contributor refuses the plan (no candidates) and apply refuses it', async () => {
    const closed = store(D('closed.db'));
    closed.close();
    const stores = [{ sourceKey: KEY_A, db: a }, { sourceKey: directoryKey(D('closed.db'))!, db: closed }];
    const plan = planGoneLegacyCleanup(samsDb, stores);
    expect(plan.unreadable.length).toBe(1);
    expect(plan.sessions).toEqual([]);
    await expect(applyGoneLegacyCleanup(samsDb, plan, stores, false)).rejects.toThrow(/unreadable/);
    expect(planGoneLegacyCleanup(samsDb, []).sessions).toEqual([]); // no bound store: nothing is gone
  });

  test('apply must use exactly the bound stores, and a session revived meanwhile is kept', async () => {
    const stores = [{ sourceKey: KEY_A, db: a }, { sourceKey: KEY_B, db: b }];
    const plan = planGoneLegacyCleanup(samsDb, stores);
    await expect(applyGoneLegacyCleanup(samsDb, plan, [stores[0]!], false)).rejects.toThrow(/exactly the stores/);
    addSession(b, 'ses_gone'); // revived in a bound store after the plan
    expect(await applyGoneLegacyCleanup(samsDb, plan, stores, false)).toEqual({ deletedSessions: 0, deletedRows: 0, keptChanged: 1, deferredBusy: false, transactions: 0 });
    expect(rows(samsDb, 'ses_gone')).toBe(1);
  });
});

// ─── E3.5 migration 16, B1 reconstruction, backup retention ────

describe('CP-stm-094 E3.5 - migration 16, catalog reconstruction and unique-data backups', () => {
  const PROGRESS = [SESSION_EMBEDDING_CURSOR_KEY, SESSION_EMBEDDING_CURSOR_ID_KEY, 'session_reconciliation_cursor', SESSION_INDEX_LAST_RUN_KEY, SESSION_INDEX_LAST_FULL_RUN_KEY];
  const meta = (db: Database, key: string) => db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
  const setMeta = (db: Database, key: string, value: string) =>
    db.prepare("INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  const hasCatalog = (db: Database) =>
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index_directories'").get() !== null;

  function pre16(): Database {
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    db.exec('DROP TABLE session_index_directories');
    db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION); // CP-stm-104: a pre-16 database also lacks 17
    for (const key of PROGRESS) setMeta(db, key, 'old');
    setMeta(db, 'project_name', 'cp094');
    db.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
             VALUES ('ses_legacy', 0, 0, 'user', 'h', 'pending')`);
    return db;
  }

  test('migration 16 creates the catalog and resets the batch cursor/run health once; chunks and other meta untouched; idempotent', () => {
    const db = pre16();
    try {
      // B1 leaves a pre-16 database's absent catalog to the migration.
      expect(ensureIndexTables(db).created).not.toContain('session_index_directories');
      expect(hasCatalog(db)).toBe(false);
      const first = runMigrations(db);
      expect(first.success).toBe(true);
      expect(hasCatalog(db)).toBe(true);
      for (const key of PROGRESS) expect(meta(db, key)).toBeNull();
      expect(meta(db, 'project_name')).toBe('cp094');
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c).toBe(1);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_index_directories').get()!.c).toBe(0);
      // A later run applies nothing: the reset happens once.
      setMeta(db, SESSION_EMBEDDING_CURSOR_KEY, '42');
      expect(runMigrations(db).success).toBe(true);
      expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('42');
    } finally {
      db.close();
    }
  });

  test('B1 re-creates an absent catalog on a database stamped 16, keeping chunks and progress', () => {
    const db = new Database(':memory:');
    try {
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      db.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
               VALUES ('ses_kept', 0, 0, 'user', 'h', 'pending')`);
      setMeta(db, SESSION_EMBEDDING_CURSOR_KEY, '7');
      db.exec('DROP TABLE session_index_directories');
      const r = ensureIndexTables(db);
      expect(r.outcome).toBe('recreated');
      expect(r.created).toEqual(['session_index_directories']);
      expect(r.sessionIndexReset).toBe(false);
      expect(hasCatalog(db)).toBe(true);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_message_embeddings').get()!.c).toBe(1);
      expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('7');
      expect(ensureIndexTables(db).outcome).toBe('present'); // an ordinary start writes nothing
    } finally {
      db.close();
    }
  });

  test('a unique-data backup keeps the ownership/source catalog while dropping the regenerable index; restore rebuilds the index around it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp094-backup-'));
    const db = new Database(join(dir, 'sams.db'));
    try {
      db.exec('PRAGMA journal_mode = WAL');
      expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
      const vec = (() => { try { return loadExtensions(db).vecLoaded; } catch { return false; } })();
      seedProjectMeta(db);
      db.prepare('INSERT INTO session_index_directories (session_id, directory_key, source_key) VALUES (?, ?, ?)')
        .run('ses_own', directoryKey(PROJECT_DIRS.MAIN), TEST_SOURCE_KEY);
      db.prepare('INSERT INTO session_index_directories (session_id, directory_key, source_key) VALUES (?, NULL, ?)')
        .run('ses_withheld', TEST_SOURCE_KEY);
      db.exec(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
               VALUES ('ses_own', 0, 0, 'user', 'h', 'pending')`);
      const result = await performBackup(db, 25, { ...getDefaultBackupConfig(), enabled: true }, dir, vec, true);
      expect(result).not.toBeNull();
      const copyPath = join(dir, 'restored.db');
      writeFileSync(copyPath, zlib.brotliDecompressSync(readFileSync(result!.path)));
      const copy = new Database(copyPath);
      try {
        const tables = new Set(copy.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
        expect(tables.has('session_message_embeddings')).toBe(false);
        expect(copy.query<{ session_id: string; directory_key: string | null; source_key: string | null }, []>(
          'SELECT session_id, directory_key, source_key FROM session_index_directories ORDER BY session_id').all()).toEqual([
          { session_id: 'ses_own', directory_key: directoryKey(PROJECT_DIRS.MAIN), source_key: TEST_SOURCE_KEY },
          { session_id: 'ses_withheld', directory_key: null, source_key: TEST_SOURCE_KEY },
        ]);
        const rebuilt = ensureIndexTables(copy, { vecLoaded: vec ? loadExtensions(copy).vecLoaded : false });
        expect(rebuilt.created).toContain('session_message_embeddings');
        expect(rebuilt.created).not.toContain('session_index_directories');
        expect(copy.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_index_directories').get()!.c).toBe(2);
      } finally {
        copy.close();
      }
    } finally {
      db.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* supervisor cleanup */ }
    }
  });
});

// ─── E3.2 operator script ──────────────────────────────────────

describe('CP-stm-094 E3.2 - scripts/session-scope-legacy.ts', () => {
  let dir: string;
  let samsPath: string;
  let storePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cp094-legacy-'));
    samsPath = join(dir, 'sams.db');
    storePath = join(dir, 'opencode.db');
    const sams = new Database(samsPath);
    sams.exec('PRAGMA journal_mode = WAL');
    expect(initializeProjectDatabase(sams).migrationResult.success).toBe(true);
    for (const [i, id] of ['ses_present', 'ses_gone'].entries()) {
      sams.prepare(`INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash, embedding_status)
                    VALUES (?, 0, 0, 'user', ?, 'pending')`).run(id, `h${i}`);
    }
    sams.close();
    const host = new Database(storePath);
    host.exec("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '', time_created INTEGER)");
    host.exec("INSERT INTO session (id) VALUES ('ses_present')");
    host.close();
  });
  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* supervisor cleanup */ }
  });

  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', '..', 'scripts', 'session-scope-legacy.ts'), ...args], { stdout: 'pipe', stderr: 'pipe' });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test('report-only binds the store set, plans the gone session and writes nothing; --apply removes it; report again is empty', () => {
    const fileHash = () => readFileSync(samsPath).toString('base64');
    const before = fileHash();
    const report = run('--database', samsPath, '--store', storePath);
    expect(report.code).toBe(0);
    const parsed = JSON.parse(report.out);
    expect(parsed.mode).toBe('report');
    expect(parsed.stores).toEqual([{ file: storePath, source_key: directoryKey(storePath) }]);
    expect(parsed.planned).toEqual({ sessions: 1, rows: 1, listed: ['ses_gone'] });
    expect(fileHash()).toBe(before);

    const applied = run('--database', samsPath, '--store', storePath, '--apply');
    const result = JSON.parse(applied.out || '{}');
    if (result.sqlite_vec) {
      expect(applied.code).toBe(0);
      expect(result.outcome).toBe('complete');
      expect(result.applied).toEqual(expect.objectContaining({ deletedSessions: 1, deletedRows: 1, keptChanged: 0 }));
      const again = JSON.parse(run('--database', samsPath, '--store', storePath).out);
      expect(again.planned.sessions).toBe(0);
    } else {
      expect([applied.code, result.outcome]).toEqual([1, 'refused']); // no sqlite-vec: refuses to strand vectors
    }
  });

  test('refusals: no store, relative paths, a database without the catalog', () => {
    expect(run('--database', samsPath).code).toBe(1);
    expect(run('--database', 'sams.db', '--store', storePath).err).toContain('absolute');
    const sams = new Database(samsPath);
    sams.exec('DROP TABLE session_index_directories');
    sams.close();
    const r = run('--database', samsPath, '--store', storePath);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).reason).toContain('ownership catalog is missing');
  });
});