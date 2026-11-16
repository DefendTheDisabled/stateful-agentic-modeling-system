/**
 * CP-stm-128 audit S1 and dispositions item 5 (2026-11-16): what an update does to the full-text index, and the work a
 * write involving no links does not do. The statements a write sends are recorded through a proxy of its connection,
 * so the test sees FTS work that leaves equal index values behind (comparing index values alone would pass a write that
 * still drops the trigger and rewrites the postings). Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { updateEntry, writeEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { create, linksOf, writerDb, steppingClock, resetClock, provider } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

/** The connection, with every SQL text it is given recorded in order. */
function recording(target: Database): { db: Database; statements: string[] } {
  const statements: string[] = [];
  const proxy = new Proxy(target, {
    get(object, key) {
      const value = (object as unknown as Record<PropertyKey, unknown>)[key];
      if (typeof value !== 'function') return value;
      if (key === 'query' || key === 'prepare' || key === 'run' || key === 'exec') {
        return (sql: string, ...rest: unknown[]) => { statements.push(String(sql)); return (value as Function).call(object, sql, ...rest); };
      }
      return (value as Function).bind(object);
    },
  });
  return { db: proxy, statements };
}
const ftsWork = (statements: string[]) => statements.filter(sql => /state_entries_fts/i.test(sql));
const triggerSql = (database: Database) => database.query<{ sql: string }, []>(
  "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'state_entries_fts_update'").get()?.sql;
// The content column only: a title derived from the first text keeps its words after the text changes.
const finds = (database: Database, word: string) => database.query<{ rowid: number }, [string]>(
  'SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?').all(`content:${word}`).map(row => row.rowid);
const versionOf = (database: Database, entryId: string) => database.query<{ v: number }, [string]>(
  'SELECT version AS v FROM state_entries WHERE entry_id = ?').get(entryId)!.v;
const C1 = { rel: 'relies_on' as const, citation: 'Poe R. A null result. 2022.' };

describe('audit S1: a links-only update leaves the full-text index alone', () => {
  test('every database this build opens holds the column-scoped trigger the skip relies on', () => {
    expect(triggerSql(db)).toMatch(/AFTER UPDATE OF title, content, section, tags, triggers ON state_entries/);
  });

  test('links only: no statement against the index, the trigger as it was, the entry still found by its words', async () => {
    const e = (await create(db, 'Pelicans nest on the eastern shore.')).entry_id;
    const trigger = triggerSql(db);
    const { db: watched, statements } = recording(db);
    const out = await updateEntry(watched, { entry_id: e, version: 1, links_change: { add: [C1] }, reason: 'cp128' } as never, provider());
    expect(out.fields_changed).toEqual(['links']);
    expect(out.version).toBe(2);
    expect(ftsWork(statements)).toEqual([]);
    expect(triggerSql(db)).toBe(trigger);
    expect(finds(db, 'pelicans')).toHaveLength(1);
    expect(linksOf(db, e)).toHaveLength(1);
    // And the index stays usable: a later text change syncs it.
    await updateEntry(db, { entry_id: e, version: 2, content: 'Herons nest on the western shore.', reason: 'cp128' } as never, provider());
    expect(finds(db, 'herons')).toHaveLength(1);
    expect(finds(db, 'pelicans')).toEqual([]);
  });

  test('a text change still syncs: the index finds the new words and not the old, and the trigger is recreated column-scoped', async () => {
    const e = (await create(db, 'Pelicans nest on the eastern shore.', [C1])).entry_id;
    const { db: watched, statements } = recording(db);
    await updateEntry(watched, { entry_id: e, version: 1, content: 'Herons nest on the western shore.', reason: 'cp128' } as never, provider());
    expect(ftsWork(statements).some(sql => /DROP TRIGGER IF EXISTS state_entries_fts_update/.test(sql))).toBe(true);
    expect(ftsWork(statements).filter(sql => /^\s*INSERT INTO state_entries_fts/.test(sql))).toHaveLength(2);
    // (The update path recreates the trigger in its own spelling, as on the base: the stored text is not the migration's.)
    expect(triggerSql(db)).toMatch(/AFTER UPDATE OF title, content, section, tags, triggers ON state_entries/);
    expect(finds(db, 'herons')).toHaveLength(1);
    expect(finds(db, 'pelicans')).toEqual([]);
  });

  test('links with any other stored change keeps today\'s path', async () => {
    const e = (await create(db, 'Pelicans nest on the eastern shore.')).entry_id;
    const { db: watched, statements } = recording(db);
    const out = await updateEntry(watched, { entry_id: e, version: 1, tags: ['birds'], links_change: { add: [C1] }, reason: 'cp128' } as never, provider());
    expect(out.fields_changed).toEqual(expect.arrayContaining(['tags', 'links']));
    expect(ftsWork(statements).some(sql => /DROP TRIGGER IF EXISTS state_entries_fts_update/.test(sql))).toBe(true);
    expect(db.query("SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH 'tags:birds'").all()).toHaveLength(1);
  });

  test('a refused links-only update (a stale version) changes nothing, the trigger included', async () => {
    const e = (await create(db, 'Pelicans nest on the eastern shore.')).entry_id;
    await updateEntry(db, { entry_id: e, version: 1, tags: ['birds'], reason: 'cp128' } as never, provider());
    const before = Buffer.from(db.serialize());
    const error = await updateEntry(db, { entry_id: e, version: 1, links_change: { add: [C1] }, reason: 'cp128' } as never, provider())
      .then(() => null, (err: Error) => err);
    expect(error?.name).toMatch(/VersionConflict/);
    expect(Buffer.from(db.serialize()).equals(before)).toBe(true);
    expect(versionOf(db, e)).toBe(2);
  });
});

describe('dispositions item 5: a write involving no links does no link work', () => {
  // The statement the link plan's own-project lookup sends (core/citations.ts ownProjectForms). Entry-ID resolution
  // sends the same text (read/tools.ts), so the test compares one sequence of writes with and without links.
  const FORMS_SQL = "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')";
  const lookups = (statements: string[]) => statements.filter(sql => sql === FORMS_SQL).length;
  async function sequence(withLinks: boolean): Promise<{ count: number; merged: Record<string, unknown> & { new_entry_id: string }; database: Database }> {
    const database = writerDb();
    const { db: watched, statements } = recording(database);
    const a = (await writeEntry(watched, { type: 'observation', content: 'Entry A.', skip_audn: true, ...(withLinks ? { links: [C1] } : {}) }, provider())).entry_id;
    const b = (await writeEntry(watched, { type: 'observation', content: 'Entry B, no links.', skip_audn: true }, provider())).entry_id;
    await updateEntry(watched, { entry_id: a, version: 1, content: 'Entry A, changed.', reason: 'cp128' } as never, provider());
    const successor = await supersedeEntry(watched, { entry_id: a, new_content: 'Entry A, superseded.', reason: 'cp128' } as never, provider());
    const merged = await mergeEntries(watched, { source_entry_ids: [successor.new_entry_id, b], content: 'A and B merged.' } as never, provider());
    return { count: lookups(statements), merged: merged as never, database };
  }

  test('create, a text-changing update, supersede and merge make the plan\'s lookup only where links are involved', async () => {
    const without = await sequence(false);
    const linked = await sequence(true);
    // The create given links looks up twice (its parse reads the address forms, its plan the canonical form); the
    // update, supersede and merge of an entry holding links once each. Without links: none of these.
    expect(linked.count - without.count).toBe(5);
    expect(linksOf(without.database, without.merged.new_entry_id)).toEqual([]);
    expect(JSON.stringify(without.merged)).not.toContain('"links"');
    expect(linksOf(linked.database, linked.merged.new_entry_id)).toHaveLength(1);
    without.database.close(); linked.database.close();
  });
});
