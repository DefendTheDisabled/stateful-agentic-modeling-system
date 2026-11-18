/**
 * CP-stm-128 A9, stage 1 (C4): `links` is a journaled field; the journal image works on a database with and without
 * the column; sams_sql maintenance refuses `links` with the message that names the route, and read mode returns it.
 * The write-path parts of A9 (a links change through sams_update, include_history, session start) are in
 * cp128-write-links.test.ts. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { JOURNALED_STATE_FIELDS, UNJOURNALED_STATE_COLUMNS, journalImageChanges, journalTimestamp, readJournalImage } from '../../src/write/history.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { executeMaintenanceSQL, executeSamsSQL } from '../../src/read/tools.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext } from '../../src/types.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* keep the failure */ } } });

function migrated(): Database {
  const db = new Database(':memory:'); opened.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  for (const [key, value] of Object.entries({ project_id: 'cp128', project_name: 'cp128', project_uuid: 'c1280000-0000-4000-8000-000000000001', entry_sequence: '0' })) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
  }
  return db;
}
const columnsOf = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM pragma_table_xinfo('state_entries')").all().map(row => row.name);

describe('A9: links is journaled', () => {
  test('T13 counterpart: links is classified journaled, once, and every state_entries column is classified', () => {
    expect(JOURNALED_STATE_FIELDS).toContain('links');
    expect((UNJOURNALED_STATE_COLUMNS as readonly string[]).includes('links')).toBe(false);
    const db = migrated();
    const classified = new Set<string>([...JOURNALED_STATE_FIELDS, ...UNJOURNALED_STATE_COLUMNS]);
    expect(columnsOf(db).filter(name => !classified.has(name))).toEqual([]);
  });

  test('a change to links is journaled as one history row with the old and new JSON', () => {
    const db = migrated();
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('cp128:1', 'observation', 'text', 'agent')`);
    const id = db.query<{ id: number }, []>('SELECT id FROM state_entries').get()!.id;
    const value = '[{"rel":"relies_on","kind":"citation","text":"Source.","recorded":"2026-11-16T00:00:00Z","given_for":"h"}]';
    db.exec('BEGIN IMMEDIATE');
    const before = readJournalImage(db, id)!;
    db.query('UPDATE state_entries SET links = ? WHERE id = ?').run(value, id);
    const after = readJournalImage(db, id)!;
    const ids = journalImageChanges(db, { stateEntryId: id, before, after, at: journalTimestamp(db), reason: 'links', actorType: 'agent', actorId: 'test', sessionId: null });
    db.exec('COMMIT');
    expect(ids).toHaveLength(1);
    expect(db.query('SELECT field_changed, old_value, new_value FROM state_history WHERE id = ?').get(ids[0])).toEqual({
      field_changed: 'links', old_value: 'null', new_value: value });
  });
});

describe('A9: the journal image on a database with and without the column', () => {
  test('without the column (a fixture from older DDL): writes journal every other field, no links row, no error', async () => {
    const { db } = createTestDb(); opened.push(db);
    db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES ('entry_sequence','0'), ('project_uuid','c1280000-0000-4000-8000-000000000002')").run();
    expect(columnsOf(db)).not.toContain('links');
    const created = await writeEntry(db, { type: 'observation', content: 'An entry on an old fixture.', skip_audn: true }, null);
    const image = readJournalImage(db, 1)!;
    // Exactly the other journaled fields. (Without the probe, this host's SQLite reads a missing "links" as the string
    // literal 'links' under a key '"links"', so the check is on the whole key set, not only on `links`.)
    expect(Object.keys(image)).toEqual(JOURNALED_STATE_FIELDS.filter(field => field !== 'links'));
    expect(image.content).toBe('An entry on an old fixture.');
    const updated = await updateEntry(db, { entry_id: created.entry_id, version: 1, tags: ['old'], content: 'Changed on an old fixture.', reason: 'old' }, null);
    expect(updated.fields_changed).toEqual(expect.arrayContaining(['content', 'tags']));
    expect(db.query("SELECT field_changed FROM state_history WHERE state_entry_id = 1 ORDER BY sequence_number").all()
      .map((row: any) => row.field_changed)).toEqual(expect.arrayContaining(['content', 'tags']));
    const successor = await supersedeEntry(db, { entry_id: created.entry_id, new_content: 'A successor on an old fixture.', reason: 'old' }, null);
    expect(JSON.stringify(successor)).not.toContain('"links"');
    const second = await writeEntry(db, { type: 'observation', content: 'A second entry on an old fixture.', skip_audn: true }, null);
    const merged = await mergeEntries(db, { source_entry_ids: [successor.new_entry_id, second.entry_id], content: 'Merged on an old fixture.' }, null);
    expect(JSON.stringify(merged)).not.toContain('"links"');
    expect(db.query("SELECT count(*) AS n FROM state_history WHERE field_changed = 'links'").get()).toEqual({ n: 0 });
  });

  test('audit C2: a link argument on a database without the column is refused under the argument it came in, nothing stored', async () => {
    const { db } = createTestDb(); opened.push(db);
    db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES ('entry_sequence','0'), ('project_uuid','c1280000-0000-4000-8000-000000000003')").run();
    const created = await writeEntry(db, { type: 'observation', content: 'An entry on an old fixture.', skip_audn: true }, null);
    const message = 'this database has no links column (migration 23 has not run); nothing was stored';
    const attempt = async (run: () => Promise<unknown>) => {
      const before = Buffer.from(db.serialize());
      const error = await run().then(() => null, (err: Error) => err);
      expect(Buffer.from(db.serialize()).equals(before)).toBe(true);
      return error?.message;
    };
    const link = { rel: 'relies_on' as const, citation: 'A source.' };
    expect(await attempt(() => writeEntry(db, { type: 'observation', content: 'With a link.', links: [link] }, null)))
      .toBe(`Validation error on field 'links': ${message}`);
    expect(await attempt(() => updateEntry(db, { entry_id: created.entry_id, version: 1, links_change: { add: [link] }, reason: 'old' }, null)))
      .toBe(`Validation error on field 'links_change': ${message}`);
    expect(await attempt(() => supersedeEntry(db, { entry_id: created.entry_id, new_content: 'Next.', links_change: { add: [link] }, reason: 'old' }, null)))
      .toBe(`Validation error on field 'links_change': ${message}`);
  });

  test('a connection that read the old form reads links once migration 23 adds the column', () => {
    const db = migrated();
    db.exec(`DROP INDEX idx_entries_links_current; ALTER TABLE state_entries DROP COLUMN links; DELETE FROM schema_migrations WHERE version = 23;
      INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('cp128:1', 'observation', 'text', 'agent')`);
    // The form is cached per connection: read the old form first, so the migration must make the cache forget it.
    expect('links' in (readJournalImage(db, 1) ?? {})).toBe(false);
    expect(runMigrations(db).success).toBe(true);
    expect(readJournalImage(db, 1)).toMatchObject({ links: null, content: 'text' });
  });
});

describe('A9: sams_sql', () => {
  const ctx = { session_id: 'ses-cp128', project_path: '/tmp/cp128', session_index: 1, session_injected: false, agent_name: 'state-manager',
    entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-11-16T12:00:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 0,
  } as unknown as SessionContext;
  const ROUTE = '`links` is written through the write tools, which record the change, check the targets and compare the links against the ones already there. Edit it with `sams_update`: a `links` list for the whole set, or `links_change` to add or remove. Not SQL.';

  test('maintenance refuses UPDATE and INSERT naming links with the route message; read mode returns the column', () => {
    const db = migrated();
    db.exec(`INSERT INTO sessions (id, started_at, last_activity_at) VALUES ('ses-cp128', '2026-11-16T12:00:00', '2026-11-16T12:00:00');
      INSERT INTO state_entries (entry_id, type, content, actor_type, links) VALUES ('cp128:1', 'observation', 'text', 'agent', '[]')`);
    for (const query of ['UPDATE state_entries SET links = ? WHERE entry_id = ?', 'INSERT INTO state_entries (links) VALUES (?)']) {
      let error: unknown;
      try {
        executeMaintenanceSQL(db, { query, params: query.startsWith('UPDATE') ? ['[]', 'cp128:1'] : ['[]'], write_tables: ['state_entries'], reason: 'try links', max_rows: 1 }, ctx);
      } catch (err) { error = err; }
      expect(error).toBeInstanceOf(SqlSecurityError);
      expect((error as SqlSecurityError).violation).toBe('frozen_column');
      expect((error as Error).message).toBe(`SQL security violation (frozen_column): ${ROUTE}`);
    }
    expect(executeSamsSQL(db, db, { query: "SELECT entry_id, links FROM state_entries WHERE entry_id = 'cp128:1'" }).rows)
      .toEqual([{ entry_id: 'cp128:1', links: '[]' }]);
  });

  test('a maintenance edit of epistemic_status reports no links: the stated limit of §7 (no linked_from there)', () => {
    const db = migrated();
    db.exec(`INSERT INTO sessions (id, started_at, last_activity_at) VALUES ('ses-cp128', '2026-11-16T12:00:00', '2026-11-16T12:00:00');
      INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('cp128:1', 'observation', 'named', 'agent'), ('cp128:2', 'observation', 'naming', 'agent');
      UPDATE state_entries SET links = '[{"rel":"relies_on","kind":"entry","project":"c1280000-0000-4000-8000-000000000001","n":1,"written":"cp128:1","recorded":"2026-11-16T00:00:00Z"}]' WHERE entry_id = 'cp128:2'`);
    const result = executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET epistemic_status = ? WHERE entry_id = ?',
      params: ['disputed', 'cp128:1'], write_tables: ['state_entries'], reason: 'dispute', max_rows: 1 }, ctx);
    expect(result.row_count).toBe(1);
    expect(JSON.stringify(result)).not.toContain('linked_from');
    expect(JSON.stringify(result)).not.toContain('"links"');
  });
});
