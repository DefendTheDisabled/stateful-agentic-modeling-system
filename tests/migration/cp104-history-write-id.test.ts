// CP-stm-104 v0.9: migration 17 `cp104_history_write_id` and the write identity every history writer stamps.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { getMigrationManifest, runMigrations, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_NAME } from '../../src/core/migrations.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { forgetWriteIdColumn } from '../../src/write/history.js';

const ctx = (session_id = 'ses_sm', agent_name = 'state-manager'): any => ({ session_id, agent_name, project_path: 'cp104-writeid', session_index: 3,
  session_injected: true, entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1 });

function fresh(): Database {
  const { db } = createTestDb();
  seedProjectMeta(db, 'writeid');
  const run = runMigrations(db);
  expect(run.success).toBe(true);
  return db;
}
const columns = (db: Database) => db.query<{ name: string }, []>('PRAGMA table_info(state_history)').all().map(c => c.name);
const pk = (db: Database, id: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(id)!.id;
const rows = (db: Database, entry: string) => db.query<{ id: number; field_changed: string; write_id: number | null }, [number]>(
  'SELECT id, field_changed, write_id FROM state_history WHERE state_entry_id = ? ORDER BY sequence_number').all(pk(db, entry));
const create = async (db: Database, content: string) =>
  (await writeEntry(db, { type: 'project_state', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Write id', content }, null, ctx('ses_author', 'principal-opus'))).entry_id;
const version = (db: Database, id: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(id)!.version;

test('a fresh database has the column and the stamp under its name', () => {
  const db = fresh();
  expect(columns(db)).toContain('write_id');
  expect(db.query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version = ?').get(CP104_HISTORY_WRITE_ID_MIGRATION_VERSION)?.name)
    .toBe(CP104_HISTORY_WRITE_ID_MIGRATION_NAME);
});

test('migration 17 on a pre-17 database adds only the column: existing history rows are kept and stay unstamped', async () => {
  const db = fresh();
  const id = await create(db, 'Before the migration.');
  // This disposable fixture must really be pre-17, not missing 17 behind CP-106's
  // higher MAX (which correctly refuses). Discard the later derived unit and its
  // stamp before reconstructing the old shape; never restamp an old lab database.
  for (const trigger of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp_%'").all()) {
    db.exec(`DROP TRIGGER ${trigger.name}`);
  }
  for (const table of ['vector_provenance', 'vector_legacy_verdicts', 'vector_legacy_provisional', 'vector_table_spaces', 'vector_spaces']) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  db.query('DELETE FROM schema_migrations WHERE version>?').run(CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
  db.exec('ALTER TABLE state_history DROP COLUMN write_id');
  db.query('DELETE FROM schema_migrations WHERE version = ?').run(CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
  forgetWriteIdColumn(db);
  const before = db.query<{ c: string }, []>("SELECT group_concat(id || field_changed || new_value, '|') AS c FROM state_history").get()!.c;
  const run = runMigrations(db);
  expect(run.success).toBe(true);
  expect(run.applied).toEqual(getMigrationManifest().filter(m => m.version >= CP104_HISTORY_WRITE_ID_MIGRATION_VERSION).map(m => m.version));
  expect(columns(db)).toContain('write_id');
  expect(db.query<{ c: string }, []>("SELECT group_concat(id || field_changed || new_value, '|') AS c FROM state_history").get()!.c).toBe(before);
  expect(rows(db, id).every(r => r.write_id === null)).toBe(true);
  // A write after the migration is stamped.
  const w = await updateEntry(db, { entry_id: id, version: version(db, id), title: 'After the migration' }, null, ctx());
  expect(rows(db, id).filter(r => r.write_id !== null).map(r => r.write_id)).toEqual([w.history_id]);
});

test('a foreign stamp at 17 refuses the run before anything changes', () => {
  const db = fresh();
  db.query('UPDATE schema_migrations SET name = ? WHERE version = ?').run('cp093_cuda_vector_attribution', CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
  const run = runMigrations(db);
  expect(run.success).toBe(false);
  expect(run.error).toContain('MIGRATION_SLOT_CONFLICT: schema version 17');
  expect(run.error).toContain(`as '${CP104_HISTORY_WRITE_ID_MIGRATION_NAME}'`);
  // Confusable control: the database's own stamp at 17 runs normally.
  const own = fresh();
  expect(runMigrations(own).success).toBe(true);
});

test('one update is one write: every row it journals carries the history_id it returned', async () => {
  const db = fresh();
  const id = await create(db, 'First body.');
  const w = await updateEntry(db, { entry_id: id, version: version(db, id), title: 'Two fields', content: 'Second body, long enough to change.' }, null, ctx());
  const written = rows(db, id).filter(r => r.write_id === w.history_id);
  expect(written.length).toBeGreaterThanOrEqual(2);
  expect(written[0].id).toBe(w.history_id);
});

test('two updates in the same second by one session with one reason stay two writes', async () => {
  const db = fresh();
  const id = await create(db, 'Body.');
  const a = await updateEntry(db, { entry_id: id, version: version(db, id), title: 'A title', reason: 'same' }, null, ctx());
  const b = await updateEntry(db, { entry_id: id, version: version(db, id), tags: ['a-tag'], reason: 'same' }, null, ctx());
  db.query("UPDATE state_history SET created_at = datetime('now') WHERE state_entry_id = ?").run(pk(db, id));
  expect(a.history_id).not.toBe(b.history_id);
  const ids = new Set(rows(db, id).filter(r => r.field_changed !== 'content' || r.write_id !== null).map(r => r.write_id));
  expect(ids.has(a.history_id) && ids.has(b.history_id)).toBe(true);
});

test('a supersession stamps the retired entry\'s rows and the successor\'s creation row as separate writes', async () => {
  const db = fresh();
  const id = await create(db, 'Old body.');
  const s = await supersedeEntry(db, { entry_id: id, new_content: 'New body.', reason: 'Revision' }, null, ctx());
  const old = rows(db, id).filter(r => r.write_id !== null && r.field_changed !== 'content');
  expect(old.length).toBeGreaterThan(0);
  expect(new Set(old.map(r => r.write_id)).size).toBe(1);
  const created = rows(db, s.new_entry_id as string);
  expect(created).toHaveLength(1);
  expect(created[0].write_id).toBe(created[0].id);
});
