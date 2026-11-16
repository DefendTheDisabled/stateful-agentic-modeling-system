/**
 * CP-stm-128 A1 (a)-(e) and stage 1's backup, restore and journal-image cases: migration 23 (cp128_state_entry_links).
 * (f) and (g) are withdrawn with the v1 fallback (v1.2.3). Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { getMigrationManifest, initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { applySchema, ensureIndexTables } from '../../src/core/schema.js';
import { ENTRY_LINKS_COLUMN_DDL, ENTRY_LINKS_MIGRATION_NAME, ENTRY_LINKS_MIGRATION_VERSION, entryLinksColumnPresent,
  entryLinksSlotConflict } from '../../src/core/entry-links-schema.js';
import { SERVED_MODEL_MIGRATION_VERSION } from '../../src/core/served-model-schema.js';
import { applyPreCp068Schema } from '../fixtures/historical-schema.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { getDefaultBackupConfig, performBackup } from '../../src/lifecycle/backup.js';
import { loadExtensions } from '../../src/core/database.js';

const opened: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* keep the test's own failure */ } }
  // A backup's own connections may hold a file briefly on Windows; the test supervisor owns the run root's cleanup.
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* owned supervisor cleanup */ } }
});
const tempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

const definition = (db: Database) => ({
  table: db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='state_entries'").get()!.sql,
  indexes: db.query<{ name: string; sql: string | null }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='state_entries' ORDER BY name").all(),
  columns: db.query<{ name: string }, []>("SELECT name FROM pragma_table_xinfo('state_entries')").all().map(row => row.name),
});
const stamps = (db: Database) => db.query('SELECT version, name FROM schema_migrations ORDER BY version').all();
function fresh(): Database {
  const db = new Database(':memory:'); opened.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  return db;
}
/** A database exactly as a build without migration 23 leaves it: stamped 1..22, no `links` column or index. */
function at22(db = fresh()): Database {
  db.exec(`DROP INDEX idx_entries_links_current; ALTER TABLE state_entries DROP COLUMN links;
    DELETE FROM schema_migrations WHERE version = ${ENTRY_LINKS_MIGRATION_VERSION};`);
  return db;
}
function seed(db: Database): void {
  const insert = db.prepare(`INSERT INTO state_entries (entry_id, type, section, title, content, actor_type, tags, metadata, invalid_at)
    VALUES (?, 'observation', 'observations', ?, ?, 'agent', ?, ?, ?)`);
  insert.run('cp128:1', 'one', 'First entry, current.', '["a"]', '{"k":1}', null);
  insert.run('cp128:2', 'two', 'Second entry, retired.', null, null, '2026-11-01 00:00:00');
  insert.run('cp128:3', 'three', 'Third entry.', '["b","c"]', null, null);
  insert.finalize(); // an unfinalized statement keeps a closed connection's file open
}
/** Every column but `links`, every row, in id order. */
const rowsWithoutLinks = (db: Database) => {
  const columns = definition(db).columns.filter(name => name !== 'links').map(name => `"${name}"`).join(', ');
  return db.query(`SELECT ${columns} FROM state_entries ORDER BY id`).all();
};

describe('A1 (a): a fresh database reaches the column and index only through migration 23', () => {
  test('stamped by name; column and partial index present; not in CORE_DDL or applySchema', () => {
    const db = fresh();
    expect(db.query('SELECT name FROM schema_migrations WHERE version = 23').get()).toEqual({ name: ENTRY_LINKS_MIGRATION_NAME });
    expect(getMigrationManifest().at(-1)).toEqual({ version: ENTRY_LINKS_MIGRATION_VERSION, name: ENTRY_LINKS_MIGRATION_NAME });
    const { columns, indexes, table } = definition(db);
    expect(columns.at(-1)).toBe('links');
    expect(table.replace(/\s+/g, ' ')).toContain(`, ${ENTRY_LINKS_COLUMN_DDL}) STRICT`);
    expect(indexes.find(index => index.name === 'idx_entries_links_current')?.sql)
      .toBe('CREATE INDEX idx_entries_links_current ON state_entries(id) WHERE links IS NOT NULL AND invalid_at IS NULL');
    // applySchema runs CORE_DDL: neither carries the column.
    const bare = new Database(':memory:'); opened.push(bare);
    applySchema(bare);
    expect(definition(bare).columns).not.toContain('links');
  });

  test('fresh, upgraded from 22 and upgraded from pre-v11 end with identical state_entries definitions', () => {
    const reference = definition(fresh());
    const v22 = at22();
    expect(definition(v22).columns).not.toContain('links');
    expect(runMigrations(v22)).toMatchObject({ success: true, applied: [ENTRY_LINKS_MIGRATION_VERSION] });
    expect(definition(v22)).toEqual(reference);

    const old = new Database(':memory:'); opened.push(old);
    old.exec('PRAGMA foreign_keys = ON');
    applyPreCp068Schema(old);
    old.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;`);
    for (const m of getMigrationManifest()) if (m.version <= 10) {
      old.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
    }
    expect(runMigrations(old).success).toBe(true);
    expect(definition(old)).toEqual(reference);
  });
});

describe('A1 (b): an existing 22-stamped database gains the column with every row NULL and nothing else changed', () => {
  test('rows, values and other columns unchanged; links NULL on every row; the column accepts only valid JSON', () => {
    const db = at22(); seed(db);
    const before = rowsWithoutLinks(db);
    const otherSchema = db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT IN ('state_entries', 'idx_entries_links_current') ORDER BY type, name").all();
    expect(runMigrations(db)).toMatchObject({ success: true, applied: [ENTRY_LINKS_MIGRATION_VERSION] });
    expect(rowsWithoutLinks(db)).toEqual(before);
    expect(db.query('SELECT count(*) AS n, count(links) AS linked FROM state_entries').get()).toEqual({ n: 3, linked: 0 });
    expect(db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT IN ('state_entries', 'idx_entries_links_current') ORDER BY type, name").all())
      .toEqual(otherSchema);
    expect(() => db.exec("UPDATE state_entries SET links = 'not json' WHERE entry_id = 'cp128:1'")).toThrow(/CHECK/);
    db.exec(`UPDATE state_entries SET links = '[{"rel":"relies_on"}]' WHERE entry_id = 'cp128:1'`);
    // The partial index holds current rows with links only (the query planner uses it for that predicate).
    db.exec(`UPDATE state_entries SET links = '[]' WHERE entry_id = 'cp128:2'`);
    const plan = db.query('EXPLAIN QUERY PLAN SELECT id FROM state_entries WHERE links IS NOT NULL AND invalid_at IS NULL').all() as Array<{ detail: string }>;
    expect(plan.map(row => row.detail).join(' ')).toContain('idx_entries_links_current');
  });
});

describe('A1 (c): exact re-entry adds nothing; another prior form refuses unstamped', () => {
  test('re-entry after the 23 stamp is removed is exact', () => {
    const again = fresh();
    const before = definition(again);
    again.exec('DELETE FROM schema_migrations WHERE version = 23');
    expect(runMigrations(again)).toMatchObject({ success: true, applied: [ENTRY_LINKS_MIGRATION_VERSION] });
    expect(definition(again)).toEqual(before);
  });
  test('a links column in another form, or an index of the name in another form, refuses and stays unstamped', () => {
    const column = at22();
    column.exec('ALTER TABLE state_entries ADD COLUMN links TEXT');
    const refused = runMigrations(column);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('CP128_COLUMN_CONFLICT');
    expect(column.query('SELECT 1 FROM schema_migrations WHERE version = 23').get()).toBeNull();
    expect(definition(column).indexes.map(index => index.name)).not.toContain('idx_entries_links_current');

    const index = at22();
    index.exec('CREATE INDEX idx_entries_links_current ON state_entries(id)');
    const indexRefused = runMigrations(index);
    expect(indexRefused.error).toContain('CP128_INDEX_CONFLICT');
    expect(definition(index).columns).not.toContain('links');
    expect(index.query('SELECT 1 FROM schema_migrations WHERE version = 23').get()).toBeNull();
  });
});

describe('A1 (d): slot 23 bound to number and name (the porter\'s first and second gates)', () => {
  const unchanged = (db: Database, run: () => void) => {
    const before = { definition: definition(db), stamps: stamps(db) };
    run();
    expect({ definition: definition(db), stamps: stamps(db) }).toEqual(before);
  };
  test('a foreign name at 23 refuses before any migration; the true name passes', () => {
    const foreign = at22();
    foreign.query("INSERT INTO schema_migrations (version, name) VALUES (23, 'cp999_other')").run();
    unchanged(foreign, () => {
      const refused = runMigrations(foreign);
      expect(refused.success).toBe(false);
      expect(refused.error).toContain('CP128_MIGRATION_SLOT_CONFLICT');
    });
    expect(runMigrations(fresh()).success).toBe(true);
  });
  test('a stamp at 24 without 23 refuses; 23 without its predecessor 22 refuses', () => {
    const skipped = at22();
    skipped.query("INSERT INTO schema_migrations (version, name) VALUES (24, 'later')").run();
    unchanged(skipped, () => expect(runMigrations(skipped).error).toContain('CP128_MIGRATION_STAMP_MISSING'));
    // 23 stamped with 22's stamp gone: CP-126's guard (ahead of this one) or this one refuses, nothing applied; this
    // slot's own guard names the missing predecessor.
    const orphan = fresh();
    orphan.exec('DELETE FROM schema_migrations WHERE version = 22');
    unchanged(orphan, () => {
      const result = runMigrations(orphan);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/CP126_MIGRATION_STAMP_MISSING|CP128_PREDECESSOR_MISSING_OR_FOREIGN/);
    });
    expect(entryLinksSlotConflict(orphan)).toContain('CP128_PREDECESSOR_MISSING_OR_FOREIGN');
    // Not a conflict: a database at 21 with 22's columns re-applies 22 exactly, then 23.
    const at21 = at22();
    at21.exec('DELETE FROM schema_migrations WHERE version = 22');
    expect(runMigrations(at21)).toMatchObject({ success: true, applied: [SERVED_MODEL_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_VERSION] });
    // The predecessor rule itself: 22 under another name while 23 is pending.
    const foreign22 = at22();
    foreign22.exec("UPDATE schema_migrations SET name = 'cp999_other' WHERE version = 22");
    unchanged(foreign22, () => expect(runMigrations(foreign22).success).toBe(false));
  });
  test('index reconstruction refuses a foreign 23 before touching anything; the true 23 does not', () => {
    const foreign = at22();
    foreign.query("INSERT INTO schema_migrations (version, name) VALUES (23, 'cp999_other')").run();
    foreign.exec("INSERT INTO project_meta(key,value) VALUES('session_embedding_cursor','42')");
    const refused = ensureIndexTables(foreign);
    expect(refused.outcome).toBe('refused');
    expect(refused.error).toContain('CP128_MIGRATION_SLOT_CONFLICT');
    expect(foreign.query("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()).toEqual({ value: '42' });
    expect(ensureIndexTables(fresh()).outcome).not.toBe('refused');
  });
  test('a foreign 23 committed between the first check and the write lock is refused under the lock', () => {
    const raced = at22();
    const exec = raced.exec.bind(raced);
    let done = false;
    (raced as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      if (!done && /BEGIN IMMEDIATE/i.test(sql)) { done = true; raced.query("INSERT INTO schema_migrations (version, name) VALUES (23, 'cp999_other')").run(); }
      return exec(sql);
    };
    const refused = runMigrations(raced);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('CP128_MIGRATION_SLOT_CONFLICT');
    expect(definition(raced).columns).not.toContain('links');
  });
});

describe('A1 (d)/(e): the v2 newer-schema guard admits 23 by name and refuses a foreign 23 or a 24', () => {
  test('locally and through the remote admission it installs', () => {
    const dir = tempDir('cp128-admit-');
    const write = (file: string, rows: Array<[number, string]>) => {
      const db = new Database(join(dir, file), { create: true });
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)');
      for (const [version, name] of rows) db.query('INSERT INTO schema_migrations VALUES (?, ?)').run(version, name);
      db.close();
      return join(dir, file);
    };
    const manifest = getMigrationManifest().map(m => [m.version, m.name] as [number, string]);
    expect(manifest.at(-1)).toEqual([ENTRY_LINKS_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_NAME]);
    expect(() => admitDatabase(write('ok.db', manifest))).not.toThrow();
    expect(() => admitDatabase(write('foreign.db', [...manifest.slice(0, -1), [23, 'cp999_other']]))).toThrow(/newer SAMS/);
    expect(() => admitDatabase(write('newer.db', [...manifest, [24, 'later']]))).toThrow(/newer SAMS/);
    // (e), the mechanism: a build refuses every stamp its own manifest lacks, which for a build without 23 is 23.
    // The run of the actual base build (c4dd84d1) against a migrated database is evidence/cp128/stage-1.
    expect(() => admitDatabase(write('without-23.db', manifest.slice(0, -1)))).not.toThrow();
  });
});

describe('Stage 1: backup keeps links; a restored pre-migration copy gets the column with links NULL', () => {
  async function backupOf(root: string, db: Database): Promise<Database> {
    db.query("INSERT INTO project_meta(key,value) VALUES ('backup_change_counter','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
    const result = await performBackup(db, 1, getDefaultBackupConfig(), root, false, false);
    expect(result).not.toBeNull();
    const bytes = readFileSync(result!.path);
    const plain = join(root, 'inspection.db');
    writeFileSync(plain, result!.path.endsWith('.br') ? brotliDecompressSync(bytes) : gunzipSync(bytes));
    const copy = new Database(plain); opened.push(copy);
    return copy;
  }
  test('a backup of a migrated database keeps every row\'s links', async () => {
    const root = tempDir('cp128-backup-'); mkdirSync(join(root, '.state'));
    const db = new Database(join(root, '.state', 'sams.db')); opened.push(db);
    expect(runMigrations(db).success).toBe(true);
    expect(loadExtensions(db).vecLoaded).toBe(true);
    seed(db);
    const links = '[{"rel":"relies_on","kind":"citation","text":"Poe R. A null result. 2022.","recorded":"2026-11-16T00:00:00Z","given_for":"x"}]';
    db.query("UPDATE state_entries SET links = ? WHERE entry_id = 'cp128:1'").run(links);
    const copy = await backupOf(root, db);
    expect(copy.query("SELECT entry_id, links FROM state_entries ORDER BY id").all()).toEqual([
      { entry_id: 'cp128:1', links }, { entry_id: 'cp128:2', links: null }, { entry_id: 'cp128:3', links: null }]);
    expect(stamps(copy).at(-1)).toEqual({ version: 23, name: ENTRY_LINKS_MIGRATION_NAME });
  });
  test('restoring a pre-migration backup and reopening with this build gives the column with links NULL on every row', async () => {
    const root = tempDir('cp128-restore-'); mkdirSync(join(root, '.state'));
    const db = new Database(join(root, '.state', 'sams.db')); opened.push(db);
    expect(runMigrations(db).success).toBe(true);
    at22(db); seed(db);
    const before = rowsWithoutLinks(db);
    const copy = await backupOf(root, db);
    expect(entryLinksColumnPresent(copy)).toBe(false);
    copy.close();
    // Reopen the restored copy as this build opens a project database: migrations first.
    const restored = new Database(join(root, 'inspection.db')); opened.push(restored);
    expect(initializeProjectDatabase(restored).migrationResult).toMatchObject({ success: true, applied: [ENTRY_LINKS_MIGRATION_VERSION] });
    expect(entryLinksColumnPresent(restored)).toBe(true);
    expect(restored.query('SELECT count(*) AS n, count(links) AS linked FROM state_entries').get()).toEqual({ n: 3, linked: 0 });
    expect(rowsWithoutLinks(restored).map((row: any) => row.entry_id)).toEqual((before as any[]).map(row => row.entry_id));
  });
});

test('A1 (d), the porter\'s second gate: no test on this line stamps 23 as a stand-in for a foreign migration', () => {
  // The two stand-in tests moved to (24,'later'); a stamp of 23 elsewhere must be this migration or a deliberate foreign name.
  const root = join(import.meta.dir, '..');
  for (const file of ['core/cp113-file-observation-migration.test.ts', 'core/cp108-migration-21.test.ts']) {
    const text = readFileSync(join(root, file), 'utf8');
    expect(text).not.toContain("(23,'later')");
    expect(text).not.toContain("(23, 'later')");
    expect(text).toMatch(/\(24, ?'later'\)/);
  }
  expect(SERVED_MODEL_MIGRATION_VERSION).toBe(22);
});
