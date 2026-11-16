/**
 * CP-stm-128, the frozen surface (Principal, msg of Nov 16): the MCP definition scaffold (src/plugin/mcp-bridge.ts) is
 * protected and left without link arguments in stages 1-2. Writes made through it with no link argument must still
 * keep every stored link: an update and a supersede keep the set byte for byte (carried where the text changed), a
 * merge carries the union with each link's own fields unaltered, and a metadata-only update leaves the set untouched.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { create, linksOf, rawLinks, carried, writerDb, steppingClock, resetClock } from './cp128-fixture.js';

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

describe('the scaffold passes no link argument, and stored links are kept', () => {
  test('the scaffold\'s write tools do not offer links (frozen in stages 1-2)', () => {
    for (const name of ['sams_write', 'sams_update', 'sams_supersede', 'sams_merge']) {
      const properties = (tool(name).inputSchema as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(properties)).not.toContain('links');
      expect(Object.keys(properties)).not.toContain('links_change');
    }
  });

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
