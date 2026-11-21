import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema, ensureIndexTables, INDEX_TABLES_RECREATED_KEY } from '../../src/core/schema.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';

const indexes = ['idx_files_embedding_status', 'idx_files_file_id', 'idx_files_section'];
const present = (db: Database) => db.query<{ name: string }, []>(
  "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='project_files' ORDER BY name",
).all().map(row => row.name).filter(name => indexes.includes(name));

test('plugin open repairs indexes lost by migration 2 without rebuilding source tables or receipts', () => {
  const db = new Database(':memory:');
  try {
    // A database the migration-2 rebuild left without its indexes, as builds before release item D did (that build's
    // first start now adds them; see the fresh-open test below). Dropped here to give the repair something to do.
    expect(initializeProjectDatabase(db).migrationResult.success).toBeTrue();
    db.exec('DROP INDEX idx_files_embedding_status; DROP INDEX idx_files_file_id; DROP INDEX idx_files_section');
    expect(present(db)).toEqual([]);
    db.exec("INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size) VALUES('a.md','h',0,4)");
    db.exec("INSERT INTO project_files(file_id,section_key,section_hash,chunk_content) VALUES(1,'s','h','kept')");
    db.prepare('INSERT INTO project_meta(key,value) VALUES(?,?)').run(INDEX_TABLES_RECREATED_KEY, '{"at":"2026-11-01T00:00:00Z","created":["project_files"]}');
    const snapshot = () => JSON.stringify([
      db.query('SELECT * FROM project_file_manifest').all(), db.query('SELECT * FROM project_files').all(),
      db.query('SELECT * FROM project_meta ORDER BY key').all(), db.query('SELECT * FROM schema_migrations ORDER BY version').all(),
    ]);
    const before = snapshot();
    // The plugin calls ensureIndexTables before initializeProjectDatabase on every open.
    const result = ensureIndexTables(db);
    expect(initializeProjectDatabase(db).migrationResult.success).toBeTrue();
    expect(present(db)).toEqual(indexes);
    expect(snapshot()).toBe(before);
    expect(result.created).toEqual([]);
    expect(result.dropped).toEqual([]);
    expect(result.sessionIndexReset).toBeFalse();
    expect(db.query("SELECT rowid FROM project_files_fts WHERE project_files_fts MATCH 'kept'").all()).toEqual([{ rowid: 1 }]);
  } finally { db.close(); }
});

test('complete indexes require no write lock and leave the database bytes unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'cp111-indexes-'));
  const path = join(root, 'sams.db'), db = new Database(path);
  let holder: Database | undefined;
  try {
    applySchema(db); // All three canonical indexes are present.
    holder = new Database(path);
    holder.exec('BEGIN IMMEDIATE');
    db.exec('PRAGMA busy_timeout=0');
    const before = readFileSync(path);
    let locks = 0;
    expect(ensureIndexTables(db, { beforeLock() { locks++; } }).outcome).toBe('present');
    expect(locks).toBe(0);
    expect(readFileSync(path)).toEqual(before);
  } finally { holder?.exec('ROLLBACK'); holder?.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('fresh first open stays delegated to migrations, which leave the indexes in place (release item D)', () => {
  const db = new Database(':memory:');
  try {
    expect(ensureIndexTables(db, { beforeLock() { throw new Error('unexpected lock'); } }).outcome).toBe('fresh');
    expect(db.query('SELECT name FROM sqlite_master').all()).toEqual([]);
    expect(initializeProjectDatabase(db).migrationResult.success).toBeTrue();
    // initializeProjectDatabase restores what migration 2's rebuild drops, on the first start itself.
    expect(present(db)).toEqual(indexes);
  } finally { db.close(); }
});

test('an index installed by another opener before the lock is rechecked without a rebuild marker', () => {
  const db = new Database(':memory:');
  try {
    applySchema(db);
    db.exec('DROP INDEX idx_files_section');
    const result = ensureIndexTables(db, { beforeLock() {
      db.exec('CREATE INDEX idx_files_section ON project_files(file_id,section_key)');
    } });
    expect(result.outcome).toBe('raced');
    expect(present(db)).toEqual(indexes);
    expect(db.query('SELECT value FROM project_meta WHERE key=?').get(INDEX_TABLES_RECREATED_KEY)).toBeNull();
  } finally { db.close(); }
});
