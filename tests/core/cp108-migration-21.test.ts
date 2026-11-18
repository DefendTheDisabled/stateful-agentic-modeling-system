/** CP-stm-108 G-MIGRATE (§8.11, §12.9): migration 21 after genuine 19 and 20; schema and seed only; legacy space
 * identities unchanged; foreign, skipped and predecessor-less slots refused before reconstruction. */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getMigrationManifest, runMigrations } from '../../src/core/migrations.js';
import { ensureIndexTables, verifySchema } from '../../src/core/schema.js';
import { VECTOR_SWITCH_MIGRATION_NAME } from '../../src/core/vector-switch-schema.js';
import { SERVED_MODEL_MIGRATION_NAME, SERVED_MODEL_MIGRATION_VERSION } from '../../src/core/served-model-schema.js';
import { ENTRY_LINKS_MIGRATION_NAME, ENTRY_LINKS_MIGRATION_VERSION } from '../../src/core/entry-links-schema.js';
import { addEntry, migratedDb } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const identity = (db: Database) => ({
  spaces: db.query('SELECT * FROM vector_spaces ORDER BY space_id').all(),
  tables: db.query('SELECT * FROM vector_table_spaces ORDER BY vec_table').all(),
  provenance: db.query('SELECT * FROM vector_provenance ORDER BY pid').all(),
  provisional: db.query('SELECT * FROM vector_legacy_provisional ORDER BY vec_table').all(),
});
function rewindTo20(db: Database): void {
  // CP-stm-126: 22 follows 21; its stamp goes too (its columns stay, and its re-entry is exact), so the database is at 20.
  // CP-stm-128: likewise 23, which follows 22.
  db.exec('DELETE FROM schema_migrations WHERE version IN (21,22,23); DROP TABLE vector_consumers; DROP TABLE vector_family_work;');
}
const seed = (db: Database) => db.query('SELECT * FROM vector_consumers ORDER BY consumer').all();

test('composed order: 19, 20, 21 by name, then 22 (CP-stm-126), then 23 (CP-stm-128) last', () => {
  const manifest = getMigrationManifest();
  expect(manifest.slice(-5)).toEqual([
    { version: 19, name: 'cp111_file_layout_scope' }, { version: 20, name: 'cp113_file_search_observations' },
    { version: 21, name: VECTOR_SWITCH_MIGRATION_NAME }, { version: SERVED_MODEL_MIGRATION_VERSION, name: SERVED_MODEL_MIGRATION_NAME },
    { version: ENTRY_LINKS_MIGRATION_VERSION, name: ENTRY_LINKS_MIGRATION_NAME }]);
});

test('fresh database: three consumers on the legacy tables, unpinned, no space inferred, no new triggers', () => {
  const db = fresh();
  expect(db.query('SELECT name FROM schema_migrations WHERE version=21').get()).toEqual({ name: VECTOR_SWITCH_MIGRATION_NAME });
  const rows = seed(db) as Record<string, unknown>[];
  expect(rows.map(r => [r.consumer, r.active_table, r.active_space, r.pinned_space, r.target_table, r.retained_table, r.generation]))
    .toEqual([['files', 'vec_project_files', null, null, null, null, 0], ['sessions', 'vec_session_messages', null, null, null, null, 0],
      ['state', 'vec_state_entries', null, null, null, null, 0]]);
  expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp\\_vec\\_%\\_\\_%' ESCAPE '\\'").get()).toEqual({ n: 0 });
  expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%\\_\\_%' ESCAPE '\\' AND name LIKE 'vec\\_%' ESCAPE '\\'").get()).toEqual({ n: 0 });
  const status = verifySchema(db);
  expect(status.is_complete).toBe(true);
  expect(status.vec_tables_present.sort()).toEqual(['vec_project_files', 'vec_session_messages', 'vec_state_entries', 'vec_state_nodes']);
});

for (const [arm, arrange] of [
  ['empty', (_db: Database) => {}],
  ['all-pending', (db: Database) => { for (let i = 0; i < 5; i++) addEntry(db, `pending ${i}`); }],
  ['legacy label-only', (db: Database) => {
    db.exec("UPDATE vector_table_spaces SET space_id=NULL, legacy_label='nomic-embed-text-v1.5/fp16/tp1' WHERE vec_table='vec_state_entries'");
  }],
  ['unknown cohort', (db: Database) => {
    const id = addEntry(db, 'legacy row');
    db.exec(`UPDATE state_entries SET embedding_status='complete' WHERE id=${id}`);
    db.exec(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis) VALUES ('vec_state_entries',${id},'legacy-unknown@legacy','legacy')`);
  }],
  ['nomic files absent', (db: Database) => { db.exec('DROP TABLE vec_project_files'); }],
] as const) test(`G-MIGRATE ${arm}: 21 applies alone, without inference, every legacy identity unchanged`, () => {
  const db = fresh();
  rewindTo20(db);
  arrange(db);
  const before = identity(db);
  const result = runMigrations(db);
  expect(result.success).toBe(true);
  expect(result.applied).toEqual([21, SERVED_MODEL_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_VERSION]); // CP-stm-126/128: 22 and 23 re-enter after 21, adding nothing
  expect(identity(db)).toEqual(before);
  expect((seed(db) as { active_space: unknown; pinned_space: unknown }[]).every(r => r.active_space === null && r.pinned_space === null)).toBe(true);
  expect(runMigrations(db).applied).toEqual([]);
});

test('blocked DDL rolls back 21 and re-entry succeeds', () => {
  const db = fresh();
  rewindTo20(db);
  db.exec('CREATE VIEW vector_family_work AS SELECT 1 AS vec_table');
  expect(runMigrations(db).success).toBe(false);
  expect(db.query('SELECT 1 FROM schema_migrations WHERE version=21').get()).toBeNull();
  expect(db.query("SELECT 1 FROM sqlite_master WHERE name='vector_consumers'").get()).toBeNull();
  db.exec('DROP VIEW vector_family_work');
  expect(runMigrations(db).applied).toEqual([21, SERVED_MODEL_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_VERSION]);
});

for (const [arm, change] of [
  ['foreign 21', "UPDATE schema_migrations SET name='cp_foreign' WHERE version=21"],
  ['21 without genuine 20', 'DELETE FROM schema_migrations WHERE version=20'],
  ['skipped 21 behind MAX', "DELETE FROM schema_migrations WHERE version=21; INSERT INTO schema_migrations(version,name) VALUES (24,'later')"],
] as const) test(`slot ${arm} is refused by the runner and before index reconstruction`, () => {
  const db = fresh();
  db.exec("INSERT INTO project_meta(key,value) VALUES('session_embedding_cursor','42')");
  db.exec(change);
  const result = runMigrations(db);
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/^CP1(08|13)_/); // an earlier slot's guard may name the missing 20 first
  expect(ensureIndexTables(db).outcome).toBe('refused');
  expect(db.query("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()).toEqual({ value: '42' });
});
