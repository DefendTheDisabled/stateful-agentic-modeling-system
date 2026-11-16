/**
 * CP-stm-128, the scaffold (src/plugin/mcp-bridge.ts): protected, and left without link arguments in stages 1-2; at
 * stage 5 it mirrors the link arguments and sams_links in one change under a control re-pin (porter, ISC 19333), and
 * its merge passes the registry handle. Writes made through it with no link argument must still
 * keep every stored link: an update and a supersede keep the set byte for byte (carried where the text changed), a
 * merge carries the union with each link's own fields unaltered, and a metadata-only update leaves the set untouched.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import {
  AS_ON_SUPERSEDE_DESCRIPTION, LINKS_ARGS, LINKS_DESCRIPTION, SEARCH_LINKS_CLAUSE, SUPERSEDE_LINKS_CHANGE_DESCRIPTION,
  SUPERSEDE_LINKS_DESCRIPTION, UPDATE_LINKS_DESCRIPTION, WRITE_LINKS_DESCRIPTION,
} from '../../src/plugin/tools.js';
import { create, linksOf, rawLinks, carried, writerDb, steppingClock, resetClock, registry, OTHER } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const tool = (name: string) => createMCPTools({ db, readDb: db, embeddingProvider: null }).find(t => t.name === name)!;
const version = (entryId: string) => db.query<{ v: number }, [string]>('SELECT version AS v FROM state_entries WHERE entry_id = ?').get(entryId)!.v;
const C1 = { rel: 'relies_on', citation: 'Poe R. A null result. 2022.', note: 'the main source' };
const F2 = { rel: 'conflicts_with', file: 'records/deposition.md', at: '45:12-18', quote: 'I do not recall', checked: '2026-11-11T09:30-06:00' };
const C4 = { rel: 'relies_on', citation: 'Roe S. A replication. 2024.' };
/** A link's own fields: everything but the marker, which says for which text it was given. */
const own = ({ given_for: _marker, ...rest }: Record<string, unknown>) => rest;

describe('the scaffold mirrors the link arguments (stage 5, porter ISC 19333)', () => {
  test('links on the four write tools and links_change on three, with the native texts; sams_links with its texts; the search clause', () => {
    const properties = (name: string) => (tool(name).inputSchema as { properties: Record<string, any> }).properties;
    expect(properties('sams_write').links.description).toBe(WRITE_LINKS_DESCRIPTION);
    expect(properties('sams_write').links_change).toBeUndefined();
    expect(properties('sams_update').links.description).toBe(UPDATE_LINKS_DESCRIPTION);
    expect(properties('sams_update').links_change.description).toBe(AS_ON_SUPERSEDE_DESCRIPTION);
    expect(properties('sams_supersede').links.description).toBe(SUPERSEDE_LINKS_DESCRIPTION);
    expect(properties('sams_supersede').links_change.description).toBe(SUPERSEDE_LINKS_CHANGE_DESCRIPTION);
    expect(properties('sams_merge').links.description).toBe(AS_ON_SUPERSEDE_DESCRIPTION);
    expect(properties('sams_merge').links_change.description).toBe(AS_ON_SUPERSEDE_DESCRIPTION);
    for (const name of ['sams_write', 'sams_update', 'sams_supersede', 'sams_merge']) {
      const item = properties(name).links.items;
      expect(item.required).toEqual(['rel']);
      expect(item.properties.rel.enum).toEqual(['relies_on', 'conflicts_with']);
      expect(Object.keys(item.properties)).toEqual(['rel', 'entry', 'file', 'citation', 'at', 'quote', 'checked', 'note']);
    }
    expect(Object.keys(properties('sams_update').links_change.properties.remove.items.properties)).toEqual(['entry', 'file', 'citation', 'rel', 'at', 'quote']);
    const links = tool('sams_links');
    expect(links.description).toBe(LINKS_DESCRIPTION);
    expect(Object.fromEntries(Object.entries((links.inputSchema as any).properties).map(([key, value]: [string, any]) => [key, value.description])))
      .toEqual(Object.fromEntries(Object.entries(LINKS_ARGS).filter(([key]) => key !== 'output_cursor')));
    expect(tool('sams_search').description).toContain(` ${SEARCH_LINKS_CLAUSE} project_ids (or project_group`);
  });

  test('links given through the scaffold are stored, the merge resolves another project by its handle, and sams_links answers', async () => {
    const target = (await create(db, 'A target.')).entry_id;
    const written = await tool('sams_write').handler({ type: 'observation', content: 'Written through the scaffold.', skip_audn: true,
      links: [{ rel: 'relies_on', entry: `cp106:${target.split(':').at(-1)}` }] }) as any;
    expect(written.links.added).toHaveLength(1);
    const fed = registry([[OTHER, 'other-project']]);
    try {
      const a = (await create(db, 'Source A.', [C1])).entry_id;
      const b = (await create(db, 'Source B.')).entry_id;
      const merged = await createMCPTools({ db, readDb: db, embeddingProvider: null, federationDb: fed }).find(t => t.name === 'sams_merge')!
        .handler({ source_entry_ids: [a, b], content: 'Merged with a link to another project.', links_change: { add: [{ rel: 'relies_on', entry: 'other-project:3' }] } }) as any;
      expect(linksOf(db, merged.new_entry_id).map(link => link.project)).toEqual([undefined, OTHER]);
    } finally { fed.close(); }
    const result = await tool('sams_links').handler({ target: `cp106:${target.split(':').at(-1)}` }) as any;
    expect(result.rows.map((row: { from: string }) => row.from)).toEqual([`cp106:${written.entry_id.split(':').at(-1)}`]);
  });
});

describe('the scaffold passes no link argument, and stored links are kept', () => {

  test('an update that changes metadata only leaves links byte-identical and reports nothing', async () => {
    const e = (await create(db, 'An entry with links.', [C1, F2])).entry_id;
    const before = rawLinks(db, e);
    const out = await tool('sams_update').handler({ entry_id: e, version: version(e), tags: ['scaffold'], reason: 'metadata' }) as Record<string, unknown>;
    expect(rawLinks(db, e)).toBe(before);
    expect(out.links).toBeUndefined();
    expect(linksOf(db, e).every(link => !carried(db, e, link))).toBe(true);
  });

  test('an update that changes the text keeps the set byte-identical; every link is now carried', async () => {
    const e = (await create(db, 'An entry with links.', [C1, F2])).entry_id;
    const before = rawLinks(db, e);
    const out = await tool('sams_update').handler({ entry_id: e, version: version(e), content: 'The entry, revised through the scaffold.', reason: 'r' }) as any;
    expect(rawLinks(db, e)).toBe(before);
    expect(linksOf(db, e).every(link => carried(db, e, link))).toBe(true);
    expect(out.links.carried.map((item: { target: string }) => item.target)).toEqual([C1.citation, F2.file]);
  });

  test('a supersede carries the set byte-identical to the successor, carried; the predecessor keeps its links', async () => {
    const e = (await create(db, 'An entry with links.', [C1, F2])).entry_id;
    const before = rawLinks(db, e);
    const out = await tool('sams_supersede').handler({ entry_id: e, new_content: 'The successor, through the scaffold.', reason: 'r' }) as any;
    expect(rawLinks(db, out.new_entry_id)).toBe(before);
    expect(rawLinks(db, e)).toBe(before);
    expect(linksOf(db, out.new_entry_id).every(link => carried(db, out.new_entry_id, link))).toBe(true);
  });

  test('a merge carries the union, each link\'s own fields unaltered, every link carried', async () => {
    const a = (await create(db, 'Source A.', [C1, F2])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const sources = [...linksOf(db, a), ...linksOf(db, b)];
    const out = await tool('sams_merge').handler({ source_entry_ids: [a, b], content: 'Merged through the scaffold.' }) as any;
    const merged = linksOf(db, out.new_entry_id);
    expect(merged.map(link => own(link as never))).toEqual(sources.map(link => own(link as never)));
    expect(merged.every(link => carried(db, out.new_entry_id, link))).toBe(true);
    expect(linksOf(db, a)).toEqual(sources.slice(0, 2));
  });
});
