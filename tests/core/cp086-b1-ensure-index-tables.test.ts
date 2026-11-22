/**
 * CP-stm-086 B1 (CP v0.8.1 section 8.1) — `ensureIndexTables`: the startup check, run before the
 * migrations, that re-creates the regenerable session- and file-index tables a restored database
 * lacks.
 *
 * Elsewhere: the end-to-end restore and its canonical positive control
 * (tests/plugin/cp086-b1-restore-startup.test.ts); retained vectors from a real backup
 * (tests/core/cp086-b1-retained-vectors.test.ts).
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B1).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, loadExtensions } from '../../src/core/database.js';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import {
  applySchema,
  applyVecSchema,
  ensureIndexTables,
  verifySchema,
  installProvenanceTriggers,
  INDEX_TABLES_RECREATED_KEY,
  SESSION_INDEX_PROGRESS_KEYS,
  VECTOR_PROVENANCE_MIGRATION_VERSION,
} from '../../src/core/schema.js';
import { SESSION_EMBEDDING_CURSOR_KEY, SESSION_EMBEDDING_CURSOR_ID_KEY } from '../../src/session/session-embeddings.js';
import { SESSION_INDEX_LAST_RUN_KEY, SESSION_INDEX_LAST_FULL_RUN_KEY } from '../../src/session/session-index-contract.js';
import { getStatus } from '../../src/read/status.js';
import { EMBEDDING_DIMENSIONS } from '../../src/constants.js';

const VEC_AVAILABLE = (() => {
  const probe = new Database(':memory:');
  const loaded = loadExtensions(probe).vecLoaded;
  probe.close();
  return loaded;
})();

const SESSION_TABLES = ['session_message_embeddings', 'session_content_fts'];
const FILE_TABLES = ['project_file_manifest', 'project_files', 'project_files_fts'];
const ALL_TABLES = [...SESSION_TABLES, ...FILE_TABLES];
const LATEST_VERSION = Math.max(...getMigrationManifest().map(m => m.version));

let dir: string;
let dbPath: string;
let db: Database;
let vecLoaded: boolean;
const extra: Database[] = [];

function open(withVec = true): Database {
  const conn = withVec ? openDatabase(dbPath) : new Database(dbPath);
  if (withVec) loadExtensions(conn);
  extra.push(conn);
  return conn;
}

function meta(conn: Database, key: string): string | null {
  return conn.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
}

function setMeta(conn: Database, key: string, value: string): void {
  conn.prepare("INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

function tables(conn: Database): Set<string> {
  return new Set(conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
}

function count(conn: Database, sql: string): number {
  return conn.query<{ c: number }, []>(sql).get()!.c;
}

/** The schema objects belonging to the index tables: tables, FTS shadow tables, triggers, indexes. */
function indexObjects(conn: Database): Array<{ type: string; name: string; sql: string | null }> {
  return conn.query<{ type: string; name: string; sql: string | null }, []>(`
    SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name IN ('session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files', 'project_files_fts')
       OR name LIKE 'session_content_fts_%' OR name LIKE 'project_files_fts_%'
    ORDER BY type, name`).all();
}

function dropAll(conn: Database, names: readonly string[]): void {
  // The backup copy's own order (backup.ts).
  for (const name of names) conn.exec(`DROP TABLE IF EXISTS ${name}`);
}

function seedProgress(conn: Database): void {
  setMeta(conn, SESSION_EMBEDDING_CURSOR_KEY, '1760000000000');
  setMeta(conn, SESSION_EMBEDDING_CURSOR_ID_KEY, JSON.stringify({ t: 1760000000000, id: 'msg_x' }));
  setMeta(conn, 'session_reconciliation_cursor', JSON.stringify({ time_created: 1, message_id: 'msg_a' }));
  setMeta(conn, SESSION_INDEX_LAST_RUN_KEY, JSON.stringify({ outcome: 'complete' }));
  setMeta(conn, SESSION_INDEX_LAST_FULL_RUN_KEY, JSON.stringify({ outcome: 'error' })); // B3
  setMeta(conn, 'project_name', 'cp086-b1');
}

function fileHash(path: string): string {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent';
}

/** A cleaned backup's shape at migration stamp `stamp` (current empty core DDL, as GPT R2's driver). */
function backupShapeAt(stamp: number): Database {
  const shape = new Database(':memory:');
  applySchema(shape);
  for (const row of getMigrationManifest().filter(m => m.version <= stamp)) {
    shape.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(row.version, row.name);
  }
  dropAll(shape, ALL_TABLES);
  return shape;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cp086-b1-'));
  dbPath = join(dir, 'sams.db');
  db = openDatabase(dbPath);
  vecLoaded = loadExtensions(db).vecLoaded;
  const { migrationResult } = initializeProjectDatabase(db);
  expect(migrationResult.success).toBe(true);
  // Migration 2 drops the file query indexes; the next plugin open repairs them (CP-111 N+2).
  ensureIndexTables(db, { vecLoaded });
  if (vecLoaded) applyVecSchema(db);
  seedProgress(db);
});

afterEach(() => {
  for (const conn of extra.splice(0)) { try { conn.close(); } catch { /* closed */ } }
  try { db.close(); } catch { /* closed */ }
  // Best effort: Windows keeps a file whose connection still holds cached statements.
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* the supervisor removes the run root */ }
});

describe('CP-stm-086 B1 — ensureIndexTables', () => {
  test('progress keys are the session modules\' own keys', () => {
    for (const key of [SESSION_EMBEDDING_CURSOR_KEY, SESSION_EMBEDDING_CURSOR_ID_KEY, SESSION_INDEX_LAST_RUN_KEY, SESSION_INDEX_LAST_FULL_RUN_KEY, 'session_reconciliation_cursor']) {
      expect([...SESSION_INDEX_PROGRESS_KEYS] as string[]).toContain(key);
    }
  });

  test('a fresh database (no schema_migrations) is left to migration 1', () => {
    const fresh = new Database(':memory:');
    expect(ensureIndexTables(fresh, { vecLoaded: false }).outcome).toBe('fresh');
    expect(tables(fresh).size).toBe(0);
    fresh.close();
  });

  test('a complete database is left unchanged and no write lock is taken', () => {
    // Another window holds the write lock; this connection may not wait for it at all.
    const holder = open(); // its connection pragmas may write, so open it before hashing
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = [fileHash(dbPath), fileHash(`${dbPath}-wal`)];
    holder.exec('BEGIN IMMEDIATE');
    db.exec('PRAGMA busy_timeout = 0');
    try {
      const result = ensureIndexTables(db, { vecLoaded });
      expect(result.outcome).toBe('present');
      expect(result.created).toEqual([]);
    } finally {
      holder.exec('ROLLBACK');
    }
    expect([fileHash(dbPath), fileHash(`${dbPath}-wal`)]).toEqual(before);
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('1760000000000');
    expect(meta(db, INDEX_TABLES_RECREATED_KEY)).toBeNull();
  });

  test('all five missing (a backup copy): CORE_DDL objects with migration 2\'s AUTOINCREMENT keys, progress reset, marker written', () => {
    dropAll(db, ALL_TABLES);
    if (vecLoaded) dropAll(db, ['vec_session_messages', 'vec_project_files']); // a normal backup drops them too
    const result = ensureIndexTables(db, { vecLoaded, now: () => new Date('2026-10-19T20:00:00.000Z') });
    expect(result.outcome).toBe('recreated');
    expect([...result.created].sort()).toEqual([...ALL_TABLES].sort());
    expect(result.deferred).toEqual([]);
    expect(result.sessionIndexReset).toBe(true);

    // The same objects as a fresh applySchema database, except the two metadata tables' key,
    // plus the CP-stm-106 provenance triggers (§2.4.2): B1 reinstalls them after every rebuild;
    // CORE_DDL alone has the sidecar tables but leaves trigger installation to the caller.
    const fresh = new Database(':memory:');
    applySchema(fresh);
    installProvenanceTriggers(fresh);
    const autoincrement = ['session_message_embeddings', 'project_files'];
    // CP-stm-111 gave CORE_DDL's project_files the AUTOINCREMENT key itself; only the session table differs from fresh.
    const normalized = indexObjects(db).map(o => o.name === 'session_message_embeddings' && o.type === 'table'
      ? { ...o, sql: o.sql!.replace('INTEGER PRIMARY KEY AUTOINCREMENT,', 'INTEGER PRIMARY KEY,') } : o);
    expect(normalized).toEqual(indexObjects(fresh));
    fresh.close();
    for (const table of autoincrement) {
      const sql = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)!.sql;
      expect(sql).toContain('id              INTEGER PRIMARY KEY AUTOINCREMENT,');
    }
    expect(verifySchema(db).tables_missing).toEqual([]);

    for (const key of SESSION_INDEX_PROGRESS_KEYS) expect(meta(db, key)).toBeNull();
    expect(meta(db, 'project_name')).toBe('cp086-b1');
    const marker = JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!);
    expect(marker.at).toBe('2026-10-19T20:00:00.000Z');
    expect([...marker.created].sort()).toEqual([...ALL_TABLES].sort());
    expect(marker.deferred).toEqual([]);
    expect(marker.session_index_reset).toBe(true);
    // A second check finds everything present.
    expect(ensureIndexTables(db, { vecLoaded }).outcome).toBe('present');
  });

  test('ids are never reused after re-creation (AUTOINCREMENT)', () => {
    dropAll(db, ALL_TABLES);
    if (vecLoaded) dropAll(db, ['vec_session_messages', 'vec_project_files']);
    ensureIndexTables(db, { vecLoaded });
    const insert = db.prepare("INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash) VALUES ('ses_a', ?, 0, 'user', 'h') RETURNING id");
    const first = (insert.get(0) as { id: number }).id;
    db.prepare('DELETE FROM session_message_embeddings WHERE id = ?').run(first);
    expect((insert.get(1) as { id: number }).id).toBe(first + 1);
  });

  test('the file keyword index works through its triggers: insert, content update, status-only update, delete', () => {
    dropAll(db, ALL_TABLES);
    if (vecLoaded) dropAll(db, ['vec_session_messages', 'vec_project_files']);
    ensureIndexTables(db, { vecLoaded });
    const match = (term: string) => count(db, `SELECT COUNT(*) AS c FROM project_files_fts WHERE project_files_fts MATCH '${term}'`);
    db.exec("INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size) VALUES ('a.md', 'h', 0, 1)");
    db.exec("INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content, section_heading) VALUES (1, 's', 'h', 0, 'BeforeUniqueTerm', 'Heading')");
    expect(match('BeforeUniqueTerm')).toBe(1);
    db.exec("UPDATE project_files SET chunk_content = 'AfterUniqueTerm' WHERE file_id = 1");
    expect([match('BeforeUniqueTerm'), match('AfterUniqueTerm')]).toEqual([0, 1]);
    db.exec("UPDATE project_files SET embedding_status = 'complete' WHERE file_id = 1");
    expect(match('AfterUniqueTerm')).toBe(1);
    db.exec('DELETE FROM project_files WHERE file_id = 1');
    expect(match('AfterUniqueTerm')).toBe(0);
    // Control (GPT R6): without the update trigger the table exists and MATCH misses the update.
    db.exec("INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content) VALUES (1, 's', 'h', 0, 'BeforeUniqueTerm')");
    db.exec('DROP TRIGGER project_files_fts_update');
    db.exec("UPDATE project_files SET chunk_content = 'AfterUniqueTerm' WHERE file_id = 1");
    expect(match('AfterUniqueTerm')).toBe(0);
  });

  for (const stamp of [2, 13, LATEST_VERSION]) {
    test(`a cleaned backup at stamp ${stamp}: the check before migrations lets them complete with all five present`, () => {
      // Control first: the same shape migrated without the check.
      const control = backupShapeAt(stamp);
      const controlResult = initializeProjectDatabase(control).migrationResult;
      if (stamp <= 2) {
        expect(controlResult.success).toBe(false);
        expect(controlResult.error ?? '').toMatch(/Migration 3.*no such table.*project_files/);
      } else if (stamp < VECTOR_PROVENANCE_MIGRATION_VERSION) {
        // CP-stm-106 §2.4.2 step 1: migration 18 refuses missing source tables (a restored copy
        // before ensureIndexTables) with index_tables_missing rather than creating anything.
        expect(controlResult.success).toBe(false);
        expect(controlResult.error ?? '').toContain('CP106_INDEX_TABLES_MISSING');
        for (const table of ALL_TABLES) expect(tables(control).has(table)).toBe(false);
      } else {
        expect(controlResult.success).toBe(true);
        for (const table of ALL_TABLES) expect(tables(control).has(table)).toBe(false);
      }
      control.close();

      const shape = backupShapeAt(stamp);
      expect(ensureIndexTables(shape, { vecLoaded: false }).outcome).toBe('recreated');
      const migrated = initializeProjectDatabase(shape).migrationResult;
      expect(migrated.success).toBe(true);
      expect(migrated.current_version).toBe(LATEST_VERSION);
      for (const table of ALL_TABLES) expect(tables(shape).has(table)).toBe(true);
      expect(verifySchema(shape).tables_missing).toEqual([]);
      shape.close();
    });
  }

  // GPT stage-B code audit B-F03: the cross-product the stamp and deferral cases above cover only
  // separately. A stamp-2 backup that KEPT its vector tables, opened by a connection without
  // sqlite-vec: B1 must defer (no metadata over retained vectors), so migration 3 - which names
  // project_files - fails, and startup stops (the plugin then says to use a window with
  // sqlite-vec; tests/plugin/cp086-b1-restore-startup.test.ts). Nothing is bypassed or half-made:
  // the stamps stay at 2 and the retained vectors stay. A capable connection then completes.
  test.skipIf(!VEC_AVAILABLE)('a stamp-2 backup that kept its vector tables, without sqlite-vec: ensure defers, migration 3 fails, nothing changes; a capable connection completes', () => {
    const shape = new Database(':memory:');
    applySchema(shape);
    expect(loadExtensions(shape).vecLoaded).toBe(true);
    applyVecSchema(shape);
    for (const row of getMigrationManifest().filter(m => m.version <= 2)) {
      shape.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(row.version, row.name);
    }
    const stale = new Float32Array(EMBEDDING_DIMENSIONS);
    stale[0] = 1;
    shape.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (1, ?)').run(stale);
    shape.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (1, ?)').run(stale);
    dropAll(shape, ALL_TABLES); // what the backup copy drops; the vector tables stay
    const bytes = shape.serialize();
    shape.close();

    // A genuinely extension-free connection over the restored bytes.
    const restored = Database.deserialize(bytes);
    extra.push(restored);
    expect(() => restored.query('SELECT vec_version()').get()).toThrow();

    const ensured = ensureIndexTables(restored, { vecLoaded: false });
    expect(ensured.outcome).toBe('deferred');
    expect([...ensured.deferred].sort()).toEqual([...ALL_TABLES].sort());
    expect(ensured.created).toEqual([]);
    const blocked = initializeProjectDatabase(restored).migrationResult;
    expect(blocked.success).toBe(false);
    expect(blocked.error ?? '').toMatch(/Migration 3.*no such table.*project_files/);
    // Fail closed: no stamp past 2, no metadata table created, both retained vector tables kept.
    expect(count(restored, 'SELECT MAX(version) AS c FROM schema_migrations')).toBe(2);
    for (const table of ALL_TABLES) expect(tables(restored).has(table)).toBe(false);
    expect(tables(restored).has('vec_session_messages')).toBe(true);
    expect(tables(restored).has('vec_project_files')).toBe(true);
    expect(count(restored, 'SELECT COUNT(*) AS c FROM vec_session_messages_rowids')).toBe(1);
    expect(JSON.parse(meta(restored, INDEX_TABLES_RECREATED_KEY) ?? 'null')?.deferred).toEqual(expect.arrayContaining(ALL_TABLES));

    // A later window with sqlite-vec: the retained vectors are replaced, and the migrations finish.
    expect(loadExtensions(restored).vecLoaded).toBe(true);
    const recovered = ensureIndexTables(restored, { vecLoaded: true });
    expect(recovered.outcome).toBe('recreated');
    expect([...recovered.vectorTablesRecreated].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
    const migrated = initializeProjectDatabase(restored).migrationResult;
    expect(migrated.success).toBe(true);
    expect(migrated.current_version).toBe(LATEST_VERSION);
    for (const table of ALL_TABLES) expect(tables(restored).has(table)).toBe(true);
    expect(count(restored, 'SELECT COUNT(*) AS c FROM vec_session_messages_rowids')).toBe(0);
    expect(count(restored, 'SELECT COUNT(*) AS c FROM vec_project_files_rowids')).toBe(0);
  });

  test('sams_status shows the re-creation, and the session rebuild until a full run completes after it', async () => {
    const report = async () => {
      const { projects } = await getStatus({ readDb: db, federationDb: null, projectPath: dir, embeddingProvider: null }, {});
      return projects[0] as Exclude<(typeof projects)[number], { error: string }>;
    };
    expect((await report()).index_tables_recreated).toBe('none');
    dropAll(db, ALL_TABLES);
    if (vecLoaded) dropAll(db, ['vec_session_messages', 'vec_project_files']);
    ensureIndexTables(db, { vecLoaded, now: () => new Date('2026-10-19T20:00:00.000Z') });
    const rebuilding = await report();
    expect(rebuilding.index_tables_recreated).toMatchObject({ at: '2026-10-19T20:00:00.000Z', deferred: [], session_index_reset: true, session_rebuild: 'in_progress' });
    expect(rebuilding.anomalies.some(line => line.startsWith('Index tables re-created at 2026-10-19T20:00:00.000Z'))).toBe(true);
    // A full run writes its summary to both keys (B3); the rebuild completes on the full-run record.
    const run = (finishedAt: string, outcome: string) => {
      const summary = JSON.stringify({
        trigger: 'startup', steps: 'full', finished_at: finishedAt, outcome, drain: { ran: false, write_failed: false, claims_stranded: 0 },
      });
      setMeta(db, SESSION_INDEX_LAST_RUN_KEY, summary);
      setMeta(db, SESSION_INDEX_LAST_FULL_RUN_KEY, summary);
    };
    run('2026-10-19T20:05:00.000Z', 'deferred_busy');
    expect((await report()).index_tables_recreated).toMatchObject({ session_rebuild: 'in_progress' });
    run('2026-10-19T20:09:00.000Z', 'complete');
    const rebuilt = await report();
    expect(rebuilt.index_tables_recreated).toMatchObject({ session_rebuild: 'completed' });
    expect(rebuilt.anomalies.some(line => line.startsWith('Index tables re-created'))).toBe(false);
  });

  test('only the file index missing: re-created, session progress untouched', () => {
    dropAll(db, FILE_TABLES);
    if (vecLoaded) dropAll(db, ['vec_project_files']);
    const result = ensureIndexTables(db, { vecLoaded });
    expect(result.outcome).toBe('recreated');
    expect([...result.created].sort()).toEqual([...FILE_TABLES].sort());
    expect(result.sessionIndexReset).toBe(false);
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('1760000000000');
    expect(meta(db, SESSION_INDEX_LAST_RUN_KEY)).not.toBeNull();
    expect(meta(db, SESSION_INDEX_LAST_FULL_RUN_KEY)).not.toBeNull(); // B3: reset only with the session table
  });

  test('an incomplete session pair is rebuilt whole: rows keyed to a missing partner are dropped', () => {
    db.exec("INSERT INTO session_message_embeddings (session_id, message_index, chunk_index, role, content_hash) VALUES ('ses_a', 0, 0, 'user', 'h')");
    dropAll(db, ['session_content_fts']);
    const result = ensureIndexTables(db, { vecLoaded });
    expect(result.outcome).toBe('recreated');
    expect([...result.created].sort()).toEqual([...SESSION_TABLES].sort());
    expect(result.dropped).toContain('session_message_embeddings');
    expect(count(db, 'SELECT COUNT(*) AS c FROM session_message_embeddings')).toBe(0);
    for (const key of SESSION_INDEX_PROGRESS_KEYS) expect(meta(db, key)).toBeNull();
  });

  test('two windows start together: one creates and resets; the other re-tests under its lock and changes nothing', () => {
    dropAll(db, ALL_TABLES);
    if (vecLoaded) dropAll(db, ['vec_session_messages', 'vec_project_files']);
    const other = open();
    let otherResult: ReturnType<typeof ensureIndexTables> | null = null;
    const result = ensureIndexTables(db, {
      vecLoaded,
      beforeLock: () => {
        otherResult = ensureIndexTables(other, { vecLoaded });
        // The other window's background run has started indexing from the reset cursor.
        setMeta(other, SESSION_EMBEDDING_CURSOR_KEY, '777');
      },
    });
    expect(otherResult!.outcome).toBe('recreated');
    expect(result.outcome).toBe('raced');
    expect(result.created).toEqual([]);
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('777');
  });

  test('a busy write lock: reported as failed, nothing changed, nothing thrown', () => {
    dropAll(db, ALL_TABLES);
    const holder = open();
    holder.exec('BEGIN IMMEDIATE');
    db.exec('PRAGMA busy_timeout = 0');
    try {
      const result = ensureIndexTables(db, { vecLoaded });
      expect(result.outcome).toBe('failed');
      expect(result.error).toMatch(/locked|busy/i);
    } finally {
      holder.exec('ROLLBACK');
    }
    const names = tables(db);
    for (const table of ALL_TABLES) expect(names.has(table)).toBe(false);
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('1760000000000');
    // The next start succeeds.
    db.exec('PRAGMA busy_timeout = 5000');
    expect(ensureIndexTables(db, { vecLoaded }).outcome).toBe('recreated');
  });

  test.skipIf(!VEC_AVAILABLE)('a retained vector table is dropped and re-created empty with its index; attribution cleared', () => {
    const vec = new Float32Array(768).fill(0.5);
    db.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)').run(1, vec);
    db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(1, vec);
    db.exec("INSERT INTO vector_attribution (vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_session_messages', 1, 'cpu/q8', 'batch'), ('vec_project_files', 1, 'cpu/q8', 'batch'), ('vec_state_entries', 1, 'cpu/q8', 'batch')");
    dropAll(db, ALL_TABLES);
    const result = ensureIndexTables(db, { vecLoaded: true });
    expect(result.outcome).toBe('recreated');
    expect([...result.vectorTablesRecreated].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
    // Re-created in the same transaction, before any later startup step.
    expect(count(db, 'SELECT COUNT(*) AS c FROM vec_session_messages_rowids')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS c FROM vec_project_files_rowids')).toBe(0);
    expect(db.query<{ vec_table: string }, []>('SELECT vec_table FROM vector_attribution').all().map(r => r.vec_table)).toEqual(['vec_state_entries']);
  });

  test.skipIf(!VEC_AVAILABLE)('without sqlite-vec a retained vector table defers its index; a later window with it completes the work', () => {
    dropAll(db, ALL_TABLES);
    const plain = open(false); // no sqlite-vec on this connection
    const deferred = ensureIndexTables(plain, { vecLoaded: false, now: () => new Date('2026-10-19T20:00:00.000Z') });
    expect(deferred.outcome).toBe('deferred');
    expect(deferred.created).toEqual([]);
    expect([...deferred.deferred].sort()).toEqual([...ALL_TABLES].sort());
    for (const table of ALL_TABLES) expect(tables(db).has(table)).toBe(false);
    expect(JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!)).toMatchObject({ created: [], session_index_reset: false });
    // The cursor stays until the session index is actually re-created.
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBe('1760000000000');

    const capable = ensureIndexTables(db, { vecLoaded: true });
    expect(capable.outcome).toBe('recreated');
    expect([...capable.created].sort()).toEqual([...ALL_TABLES].sort());
    expect([...capable.vectorTablesRecreated].sort()).toEqual(['vec_project_files', 'vec_session_messages']);
    expect(meta(db, SESSION_EMBEDDING_CURSOR_KEY)).toBeNull();
    expect(JSON.parse(meta(db, INDEX_TABLES_RECREATED_KEY)!).deferred).toEqual([]);
  });

  test.skipIf(!VEC_AVAILABLE)('sams_status reports a deferral, with the missing session table, instead of failing', async () => {
    dropAll(db, ALL_TABLES);
    ensureIndexTables(open(false), { vecLoaded: false, now: () => new Date('2026-10-19T20:00:00.000Z') });
    const { projects } = await getStatus({ readDb: db, federationDb: null, projectPath: dir, embeddingProvider: null }, {});
    const report = projects[0] as Exclude<(typeof projects)[number], { error: string }>;
    expect('error' in report).toBe(false);
    expect(report.index_tables_recreated).toMatchObject({ created: [], session_rebuild: 'not_reset' });
    expect(report.anomalies.some(line => line.startsWith('Index tables not re-created at 2026-10-19T20:00:00.000Z'))).toBe(true);
    expect(report.anomalies.some(line => line.startsWith('Session index unreadable'))).toBe(true);
    expect(report.session_index.by_embedding_status).toEqual({});
  });
});
