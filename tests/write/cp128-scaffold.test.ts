/**
 * CP-stm-128 link arguments on the write tools, and writes that give none. This file began as the tests of the MCP
 * scaffold (src/plugin/mcp-bridge.ts), which mirrored the native link arguments at stage 5 (porter, ISC 19333) and passed
 * the registry handle to its merge. E1-B retired that scaffold; what its tests pinned and still holds is pinned here
 * against the real surfaces: the native write tools declare the link arguments, the native sams_merge passes the registry
 * handle, and a supersede or merge that is given no link argument keeps every stored link (an update with none is
 * pinned by cp128-revision.test.ts, A3).
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import {
  AS_ON_SUPERSEDE_DESCRIPTION, SUPERSEDE_LINKS_CHANGE_DESCRIPTION, SUPERSEDE_LINKS_DESCRIPTION, UPDATE_LINKS_DESCRIPTION,
  WRITE_LINKS_DESCRIPTION, createOpenCodeTools,
} from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { create, linksOf, rawLinks, carried, writerDb, steppingClock, resetClock, registry, supersede, merge, OTHER } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

/** The native tools over the fixture database, built as cp128-write-links.test.ts builds them. */
const nativeTools = (fed: Database | null = null) => createOpenCodeTools({ db, readDb: db, embeddingProvider: null,
  sessionManager: new SessionManager(), federationDb: fed, projectPath: '/cp128', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
  sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost } as never);
const nativeCtx = { sessionID: 'ses_cp128_native', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
const C1 = { rel: 'relies_on', citation: 'Poe R. A null result. 2022.', note: 'the main source' };
const F2 = { rel: 'conflicts_with', file: 'records/deposition.md', at: '45:12-18', quote: 'I do not recall', checked: '2026-11-11T09:30-06:00' };
const C4 = { rel: 'relies_on', citation: 'Roe S. A replication. 2024.' };
/** A link's own fields: everything but the marker, which says for which text it was given. */
const own = ({ given_for: _marker, ...rest }: Record<string, unknown>) => rest;

describe('the native write tools declare the link arguments (stage 5, porter ISC 19333)', () => {
  /** The argument schema of a native tool as a host is shown it. */
  const properties = (name: string) => {
    const tool = (nativeTools() as unknown as Record<string, { args: Record<string, z.ZodType> }>)[name];
    return (z.toJSONSchema(z.object(tool.args)) as { properties: Record<string, any> }).properties;
  };

  test('links on the four write tools and links_change on three, with their texts; the link item names its eight fields and two relations', () => {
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
  });

  test('the native sams_merge passes the registry handle: a link to another project resolves by its name', async () => {
    const fed = registry([[OTHER, 'other-project']]);
    try {
      const a = (await create(db, 'Source A.', [C1])).entry_id;
      const b = (await create(db, 'Source B.')).entry_id;
      const merged = JSON.parse(await (nativeTools(fed) as any).sams_merge.execute({ source_entry_ids: [a, b],
        content: 'Merged with a link to another project.', links_change: { add: [{ rel: 'relies_on', entry: 'other-project:3' }] } }, nativeCtx));
      expect(linksOf(db, merged.new_entry_id).map(link => link.project)).toEqual([undefined, OTHER]);
    } finally { fed.close(); }
  });
});

describe('a supersede or merge given no link argument keeps stored links (the core writers, as the scaffold handlers called them)', () => {
  test('a supersede carries the set byte-identical to the successor, carried; the predecessor keeps its links', async () => {
    const e = (await create(db, 'An entry with links.', [C1, F2])).entry_id;
    const before = rawLinks(db, e);
    const out = await supersede(db, e, { new_content: 'The successor, with no link argument.' });
    expect(rawLinks(db, out.new_entry_id)).toBe(before);
    expect(rawLinks(db, e)).toBe(before);
    expect(linksOf(db, out.new_entry_id).every(link => carried(db, out.new_entry_id, link))).toBe(true);
  });

  test('a merge carries the union, each link\'s own fields unaltered, every link carried', async () => {
    const a = (await create(db, 'Source A.', [C1, F2])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const sources = [...linksOf(db, a), ...linksOf(db, b)];
    const out = await merge(db, [a, b], { content: 'Merged with no link argument.' });
    const merged = linksOf(db, out.new_entry_id);
    expect(merged.map(link => own(link as never))).toEqual(sources.map(link => own(link as never)));
    expect(merged.every(link => carried(db, out.new_entry_id, link))).toBe(true);
    expect(linksOf(db, a)).toEqual(sources.slice(0, 2));
  });
});
