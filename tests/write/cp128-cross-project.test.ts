/**
 * CP-stm-128 C3: links on a write routed to another project (target_project). The entry lives in the target project,
 * so its own forms resolve there and the writing project's name resolves through the registry; the target database
 * stores the links. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { federationFixture, OTHER, seed, UUID } from '../fixtures/cp084.js';
import { applyEntryLinksSchema } from '../../src/core/entry-links-schema.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { steppingClock, resetClock } from './cp128-fixture.js';

beforeEach(() => { steppingClock(); });
afterEach(() => { resetClock(); });

const linksIn = (db: Database, entryId: string) => {
  const row = db.query<{ links: string | null }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(entryId);
  return row?.links ? JSON.parse(row.links) as Array<Record<string, unknown>> : [];
};

test('update, supersede and write routed to another project store links there, resolving own and foreign names', async () => {
  const fed = federationFixture();
  const local = fed.project('own-name', UUID); const target = fed.project('other', OTHER);
  try {
    // The fixture builds from older DDL; give both databases the column migration 23 adds.
    applyEntryLinksSchema(local.db); applyEntryLinksSchema(target.db);
    const id = seed(target.db, 1, { entry_id: `${OTHER}:1`, content: 'A remote entry.' });
    const links = [{ rel: 'relies_on', entry: 'other:3' }, { rel: 'conflicts_with', entry: 'Own-Name:5' }, { rel: 'relies_on', file: 'notes/a.md' }];
    const updated = await updateEntry(local.db, { entry_id: id, version: 1, links, target_project: 'other', reason: 'r' } as never, null, undefined, fed.fed);
    expect(updated.fields_changed).toEqual(['links']);
    expect(linksIn(target.db, id).map(link => [link.kind, link.project ?? link.path, link.n ?? null])).toEqual([
      ['entry', OTHER, 3], ['entry', UUID, 5], ['file', 'notes/a.md', null]]);
    expect(local.db.query('SELECT count(*) AS n FROM state_entries WHERE links IS NOT NULL').get()).toEqual({ n: 0 });

    // A supersede routed there carries them to the successor, carried.
    const successor = await supersedeEntry(local.db, { entry_id: id, new_content: 'The remote successor.', reason: 'r', target_project: 'other' } as never,
      null, undefined, fed.fed, UUID);
    expect(linksIn(target.db, successor.new_entry_id)).toEqual(linksIn(target.db, id));
    expect(successor.links?.carried?.map(item => item.target)).toEqual(['other:3', 'Own-Name:5', 'notes/a.md']);

    // A new entry written there links to the target's entry 1 by its ID form.
    const written = await writeEntry(local.db, { type: 'observation', content: 'Written into the other project.', skip_audn: true,
      target_project: 'other', links: [{ rel: 'relies_on', entry: `${OTHER}:1` }] }, null, undefined, fed.fed, UUID);
    expect(linksIn(target.db, written.entry_id)).toMatchObject([{ project: OTHER, n: 1 }]);
  } finally { fed.close(); local.db.close(); target.db.close(); }
});
