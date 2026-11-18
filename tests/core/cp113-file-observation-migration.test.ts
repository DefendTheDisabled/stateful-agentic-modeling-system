/** CP-stm-113 migration: actual family manifests, create-only upgrade, rollback and pre-reconstruction refusal. */
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { ensureIndexTables } from '../../src/core/schema.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { FILE_SEARCH_OBSERVATION_MIGRATION_NAME } from '../../src/core/file-search-observation-schema.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* owned supervisor cleanup */ } } });

for (const family of ['b2c', 'l1', 'r0f']) test(`migration 20 installs in actual compiled ${family} family`, async () => {
  const dir = createIsolatedTestDir(`cp113-${family}`); dirs.push(dir);
  // Compile the real migration module with only its existing internal family constant varied.
  const built = await Bun.build({ entrypoints: [fileURLToPath(new URL('../../src/core/migrations.ts', import.meta.url))],
    target: 'bun', external: ['sqlite-vec'], plugins: [{ name: 'compiled-family', setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]constants\.ts$/ }, ({ path }) => {
        const source = readFileSync(path, 'utf8');
        const declaration = "export const SEARCH_RANKING_FAMILY: SearchRankingFamily = 'b2c';";
        expect(source.includes(declaration)).toBe(true);
        return { contents: source.replace(declaration, `export const SEARCH_RANKING_FAMILY: SearchRankingFamily = '${family}';`), loader: 'ts' };
      });
    } }] });
  expect(built.success).toBe(true);
  const entry = join(dir, 'migration.js'); await Bun.write(entry, built.outputs[0]);
  const module = await import(entry) as typeof import('../../src/core/migrations.js');
  const db = new Database(':memory:');
  try {
    expect(module.getMigrationManifest().find(row => row.version === 20)?.name).toBe(FILE_SEARCH_OBSERVATION_MIGRATION_NAME);
    expect(module.getMigrationManifest().some(row => row.version === 15)).toBe(family === 'b2c');
    expect(module.initializeProjectDatabase(db).migrationResult.success).toBe(true);
    expect(db.query('SELECT name FROM schema_migrations WHERE version=20').get()).toEqual({ name: FILE_SEARCH_OBSERVATION_MIGRATION_NAME });
    for (const name of ['file_search_observations', 'file_search_observation_meta', 'file_search_observation_days']) {
      expect(db.query("SELECT type FROM sqlite_master WHERE name=?").get(name)).toEqual({ type: 'table' });
    }
  } finally { db.close(); }
});

function migrated() {
  const db = new Database(':memory:');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  return db;
}
test('upgrade installs idempotently; blocked DDL rolls back and re-entry succeeds without changing A2', () => {
  const db = migrated();
  try {
    db.exec(`DELETE FROM schema_migrations WHERE version IN (20,21,22,23); -- CP-108: 21 follows 20, CP-stm-126: 22 follows 21, CP-stm-128: 23 follows 22; reset to a database at 19
      DROP TABLE file_search_observations; DROP TABLE file_search_observation_meta; DROP TABLE file_search_observation_days;
      CREATE VIEW file_search_observations AS SELECT 1 AS event_seq,NULL AS root_session_id`);
    const a2 = db.query("SELECT sql FROM sqlite_master WHERE name LIKE 'search_observation%' ORDER BY name").all();
    expect(runMigrations(db).success).toBe(false);
    expect(db.query('SELECT * FROM schema_migrations WHERE version=20').get()).toBeNull();
    expect(db.query("SELECT name FROM sqlite_master WHERE name='file_search_observation_meta'").get()).toBeNull();
    db.exec('DROP VIEW file_search_observations');
    expect(runMigrations(db).success).toBe(true);
    expect(runMigrations(db).applied).toEqual([]);
    expect(db.query("SELECT sql FROM sqlite_master WHERE name LIKE 'search_observation%' ORDER BY name").all()).toEqual(a2);
  } finally { db.close(); }
});

test('foreign slot, skipped own slot and absent genuine predecessor refuse before reconstruction', () => {
  for (const change of ["UPDATE schema_migrations SET name='cp_foreign' WHERE version=20",
    "DELETE FROM schema_migrations WHERE version IN (20,21); INSERT INTO schema_migrations(version,name) VALUES(24,'later')",
    'DELETE FROM schema_migrations WHERE version=19']) {
    const db = migrated();
    try {
      db.exec("INSERT INTO project_meta(key,value) VALUES('session_embedding_cursor','42')");
      db.exec(change);
      expect(runMigrations(db).success).toBe(false);
      expect(ensureIndexTables(db).outcome).toBe('refused');
      expect(db.query("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()).toEqual({ value: '42' });
    } finally { db.close(); }
  }
});
