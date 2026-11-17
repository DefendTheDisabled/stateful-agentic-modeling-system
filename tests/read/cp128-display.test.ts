/**
 * CP-stm-128 stage 3: A6 (`sams_get_state` shows links), A7 (export), A8 (search rows untouched; a links-only update
 * touches no index, coverage row or embedding). Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getState } from '../../src/read/tools.js';
import { findReplacements } from '../../src/core/replacement.js';
import { applyEntryLinksSchema } from '../../src/core/entry-links-schema.js';
import { exportToMarkdown } from '../../src/migration/export.js';
import { READ_NOTE_CITED_CURRENCY, READ_NOTE_LINKS } from '../../src/plugin/read-output-text.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { owlRenderingOf, presentSearchPage, type SearchPageOptions } from '../../src/plugin/search-page.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import type { OwlLaneParent, OwlSinkOut } from '../../src/read/search.js';
import type { SearchResult } from '../../src/types.js';
import { WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { federationFixture, OTHER, seed } from '../fixtures/cp084.js';
import { create, update, supersede, merge, registry, writerDb, steppingClock, resetClock, OWN } from '../write/cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const C1 = { rel: 'relies_on' as const, citation: 'Poe R. A null result. 2022.' };
const F2 = { rel: 'conflicts_with' as const, file: 'records/deposition.md', at: '45:12-18', quote: 'I do not recall', checked: '2026-11-11T09:30-06:00', note: 'mine' };
const fetch = (database: Database, ids: string[], fed: Database | null = null) => getState(database, { entry_ids: ids }, fed);
const columnsOf = (database: Database) => database.query<{ name: string }, []>("SELECT name FROM pragma_table_info('state_entries')").all().map(row => row.name);

describe('A6: sams_get_state', () => {
  test('links sit immediately before content, after the currency fields; each link shows what §3.8 lists and nothing more', async () => {
    const cited = (await create(db, 'A cited entry.')).entry_id;                                   // 101
    await supersede(db, cited, { new_content: 'Its successor.' });                                 // 102 replaces 101
    const e = (await create(db, 'Cites cp106:101 in its text.', [C1, F2, { rel: 'relies_on', entry: 'CP106:101' }])).entry_id;
    await update(db, e, { content: 'Cites cp106:101 in its text, revised.', links_change: { add: [{ rel: 'relies_on', citation: 'Given now.' }] } });
    const entry = fetch(db, [e]).entries[0];
    const keys = Object.keys(entry);
    expect(keys.slice(keys.indexOf('cited_not_current'), keys.indexOf('content') + 1)).toEqual(['cited_not_current', 'links', 'content']);
    expect(entry.links).toEqual({ items: [
      { rel: 'relies_on', kind: 'citation', citation: C1.citation, recorded: entry.links.items[0].recorded, carried: true },
      { rel: 'conflicts_with', kind: 'file', file: F2.file, at: F2.at, quote: F2.quote, checked: F2.checked, note: F2.note, recorded: entry.links.items[1].recorded, carried: true },
      { rel: 'relies_on', kind: 'entry', entry: 'CP106:101', recorded: entry.links.items[2].recorded, carried: true,
        target_now: { entry: 'replaced', via: 'supersede', successor: 'cp106:102', current_successor: 'cp106:102' } },
      { rel: 'relies_on', kind: 'citation', citation: 'Given now.', recorded: entry.links.items[3].recorded },
    ] });
    // No file observation and no stored marker on a fetch (§3.8, v1.1 rulings F).
    expect(JSON.stringify(entry.links)).not.toMatch(/observed|given_for/);
    // The link's `note` is shown where it has one (ruling of 20:14: a writer giving a held link again replaces it, so a
    // fetch that hid it would let it be dropped unseen), placed as sams_links rows place it: after `checked`, before
    // `recorded`. A link without one has no `note` key at all.
    expect(Object.keys(entry.links.items[1])).toEqual(['rel', 'kind', 'file', 'at', 'quote', 'checked', 'note', 'recorded', 'carried']);
    for (const index of [0, 2, 3]) expect(Object.keys(entry.links.items[index])).not.toContain('note');
  });

  test('target_now matches findReplacements for this project\'s entries: current, disputed, replaced by merge, not found; none for other targets', async () => {
    const a = (await create(db, 'Source A.')).entry_id;                 // 101
    const b = (await create(db, 'Source B.')).entry_id;                 // 102
    const merged = await merge(db, [a, b], { content: 'A and B merged.' }); // 103
    const disputed = (await create(db, 'A disputed entry.')).entry_id;  // 104
    db.query("UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = ?").run(disputed);
    const fed = registry([[OTHER, 'other-project']]);
    const e = (await create(db, 'Links to many things.', [
      { rel: 'relies_on', entry: 'cp106:101' }, { rel: 'relies_on', entry: 'cp106:103' }, { rel: 'conflicts_with', entry: 'cp106:104' },
      { rel: 'relies_on', entry: 'cp106:999' }, { rel: 'relies_on', entry: 'other-project:3' }, C1, { rel: 'relies_on', file: 'a.md' },
    ], fed)).entry_id;
    const items = fetch(db, [e]).entries[0].links.items as Array<Record<string, unknown>>;
    const route = findReplacements(db, [db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(a)!.id]).values().next().value!;
    expect(items[0].target_now).toEqual({ entry: 'replaced', via: route.immediate!.via, successor: 'cp106:103', current_successor: 'cp106:103' });
    expect(route.immediate!.entry_id).toBe(merged.new_entry_id);
    expect(items[1].target_now).toEqual({ entry: 'current' });
    expect(items[2].target_now).toEqual({ entry: 'current', status: 'disputed' });
    expect(items[3].target_now).toEqual({ entry: 'not_found' });
    for (const item of items.slice(4)) expect('target_now' in item).toBe(false);
    fed.close();
  });

  test('the links clause once per call, after CP-100\'s; none for entries without links; a ten-entry call carries it once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await create(db, `Entry ${i} cites cp106:999.`, [C1])).entry_id);
    const plain = (await create(db, 'Entry without links cites cp106:999.')).entry_id;
    const withLinks = fetch(db, ids);
    expect(withLinks.note).toBe(`${READ_NOTE_CITED_CURRENCY} ${READ_NOTE_LINKS}`);
    expect(withLinks.note!.split(READ_NOTE_LINKS)).toHaveLength(2);
    // Without links: the note is exactly CP-100's.
    expect(fetch(db, [plain]).note).toBe(READ_NOTE_CITED_CURRENCY);
    const none = (await create(db, 'Entry without links or citations.')).entry_id;
    expect(fetch(db, [none]).note).toBeUndefined();
    // A carried link counts: the clause appears.
    await update(db, ids[0], { content: 'Entry 0, revised.' });
    expect(fetch(db, [ids[0]]).note).toContain(READ_NOTE_LINKS);
  });

  test('a link-free entry shows no links key: its keys are the row\'s columns without links, in order, as on the base', async () => {
    const e = (await create(db, 'A link-free entry.')).entry_id;
    const entry = fetch(db, [e]).entries[0];
    expect('links' in entry).toBe(false);
    const columns = columnsOf(db).filter(name => name !== 'links');
    expect(Object.keys(entry).filter(key => columns.includes(key))).toEqual(columns);
    expect(Object.keys(entry).filter(key => !columns.includes(key))).toEqual(['project_id']);
  });

  test('a split entry: the links travel in its first part, before the text', async () => {
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
      projectPath: '/cp128', sessionDb: null, resolvedConfig: { ...CONFIG_DEFAULTS, read_output_max_bytes: 4_000 },
      sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost } as never);
    const ctx = { sessionID: 'ses_cp128', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
    const e = (await create(db, `${'A long body. '.repeat(1_200)}The end.`, [C1, F2])).entry_id;
    const first = await tools.sams_get_state.execute({ entry_ids: [e] } as never, ctx);
    expect(first).toContain('"links":{"items":[');
    expect(first).toContain(READ_NOTE_LINKS);
    expect(first).not.toContain('The end.');
    expect(first.indexOf('"links"')).toBeLessThan(first.indexOf('"content"'));
  });

  test('a migrated remote shows its links; an unmigrated remote shows the predates marker and brings no clause', async () => {
    const fed = federationFixture();
    const migrated = fed.project('migrated', OTHER);
    const older = fed.project('older', 'd0000000-0000-4000-8000-0000000000dd');
    try {
      applyEntryLinksSchema(migrated.db);
      const withLinks = seed(migrated.db, 1, { entry_id: `${OTHER}:1`, links: JSON.stringify([{ rel: 'relies_on', kind: 'citation', text: 'Remote source.', recorded: '2026-11-16T12:00:00Z' }]) });
      seed(older.db, 1, { entry_id: 'd0000000-0000-4000-8000-0000000000dd:1' });
      expect(columnsOf(older.db)).not.toContain('links');
      const remote = fetch(db, ['migrated:1'], fed.fed);
      expect(remote.entries[0].entry_id).toBe(withLinks);
      expect(remote.entries[0].links).toEqual({ items: [{ rel: 'relies_on', kind: 'citation', citation: 'Remote source.', recorded: '2026-11-16T12:00:00Z', carried: true }] });
      expect(remote.note).toContain(READ_NOTE_LINKS);
      const unmigrated = fetch(db, ['older:1'], fed.fed);
      expect(unmigrated.entries[0].links).toEqual({ unavailable: 'predates_links' });
      expect(unmigrated.note ?? '').not.toContain(READ_NOTE_LINKS);
    } finally { fed.close(); migrated.db.close(); older.db.close(); }
  });

  test("a remote holder's link to its own project's entry is resolved in the holder's database, not the caller's", async () => {
    const fed = federationFixture();
    const other = fed.project('other', OTHER);
    try {
      applyEntryLinksSchema(other.db);
      // Here, cp106:101 is current; in the other project, its own 101 was retired, and its 102 is current.
      const here = (await create(db, 'The caller\'s own entry 101.')).entry_id;
      expect(here.endsWith(':101')).toBe(true);
      seed(other.db, 101, { entry_id: `${OTHER}:101`, invalid_at: '2026-11-01T00:00:00.000Z' });
      seed(other.db, 102, { entry_id: `${OTHER}:102` });
      const linksJson = JSON.stringify([
        { rel: 'relies_on', kind: 'entry', project: OTHER, n: 101, written: 'other:101', recorded: '2026-11-16T12:00:00Z' },
        { rel: 'relies_on', kind: 'entry', project: OTHER, n: 102, written: 'other:102', recorded: '2026-11-16T12:00:00Z' },
      ]);
      seed(other.db, 7, { entry_id: `${OTHER}:7`, links: linksJson });
      const items = fetch(db, ['other:7'], fed.fed).entries[0].links.items as Array<Record<string, unknown>>;
      expect(items.map(item => item.target_now)).toEqual([
        { entry: 'replaced', via: null, successor: null, current_successor: null }, { entry: 'current' }]);
    } finally { fed.close(); other.db.close(); }
  });

  test('a stored value that is not a list of links shows unreadable on a fetch and in an export, never its text', async () => {
    const e = (await create(db, 'An entry whose stored links were edited outside SAMS.', [C1])).entry_id;
    for (const value of ['{"note":"raw stored words"}', '["raw stored words"]', '"raw stored words"', '[{"kind":"citation","text":"raw stored words"}]']) {
      db.query('UPDATE state_entries SET links = ? WHERE entry_id = ?').run(value, e);
      const entry = fetch(db, [e]).entries[0];
      expect(entry.links).toEqual({ unavailable: 'unreadable' });
      expect(JSON.stringify(entry)).not.toContain('raw stored words');
      const md = exportToMarkdown(db, 'cp106');
      expect(md).toContain('*Links: unreadable*');
      expect(md).not.toContain('raw stored words');
    }
  });

  test('the fetch observation row records the same fields with or without links', async () => {
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
      projectPath: '/cp128', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, sessionOperations: pendingSessionOperations,
      observationHost: pendingObservationHost } as never);
    const ctx = { sessionID: 'ses_cp128', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
    const plain = (await create(db, 'Fetched without links.')).entry_id;
    const linked = (await create(db, 'Fetched with links.', [C1])).entry_id;
    const observed = async (id: string) => {
      await tools.sams_get_state.execute({ entry_ids: [id] } as never, ctx);
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%observation%' ORDER BY name").all();
      return tables.map(({ name }) => [name, Object.keys(db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}" ORDER BY rowid DESC LIMIT 1`).get() ?? {})]);
    };
    expect(await observed(linked)).toEqual(await observed(plain));
  });
});

describe('A7: export', () => {
  test('an entry with links gets a links block after its metadata line; a link-free entry renders as before', async () => {
    const plain = (await create(db, 'A link-free entry.')).entry_id;
    const linked = (await create(db, 'An entry with links.', [C1, F2, { rel: 'relies_on', entry: 'cp106:101' }])).entry_id;
    await update(db, linked, { content: 'An entry with links, revised.', links_change: { add: [{ rel: 'relies_on', citation: 'Given now.' }] } });
    const md = exportToMarkdown(db, 'cp106');
    const section = (id: string) => {
      const at = md.indexOf(`*ID: ${id} `);
      const end = md.indexOf('\n### ', at);
      return md.slice(md.lastIndexOf('### ', at), end === -1 ? md.indexOf('\n---', at) : end);
    };
    const linkedPart = section(linked);
    expect(linkedPart).toContain(['Links:',
      `- relies_on citation ${C1.citation}; carried`,
      `- conflicts_with file ${F2.file}; at: ${F2.at}; quote: "${F2.quote}"; checked: ${F2.checked}; note: ${F2.note}; carried`,
      '- relies_on entry cp106:101; carried',
      '- relies_on citation Given now.',
      '', 'An entry with links, revised.'].join('\n'));
    expect(linkedPart.indexOf('Links:')).toBeGreaterThan(linkedPart.indexOf(`ID: ${linked}`));
    const plainPart = section(plain);
    expect(plainPart).not.toContain('Links:');
    expect(plainPart).toMatch(/\*ID: [^*]+\*\n\nA link-free entry\.\n$/);
  });
});

describe('A8: search rows do not carry links', () => {
  const row = (n: number, content: string, extra: Record<string, unknown> = {}): SearchResult => ({
    entry_id: `p:${n}`, type: 'observation', section: null, title: `Ranked ${n}`, content, score: 1 - n / 100, highlight: '', project_id: 'p',
    confidence: 0.9, epistemic_status: 'asserted', staleness_days: 0, class: 'current', overlays: [], ...extra,
  }) as SearchResult;
  const LINKS = JSON.stringify([{ rel: 'relies_on', kind: 'citation', text: 'A source.', recorded: '2026-11-16T12:00:00Z', given_for: 'x' }]);
  const options = (over: Partial<SearchPageOptions> = {}): SearchPageOptions =>
    ({ query: 'ledger', route: 'ranked', offset: 0, facts: new Map(), budget: 1_000_000, fullMax: 1_000_000, ...over });
  const page = (rows: SearchResult[], over: Partial<SearchPageOptions> = {}) => JSON.stringify(presentSearchPage({ results: rows, total_matches: rows.length } as never, options(over)).value);

  test('full, passages and summary rows render byte-identical with and without a links value on the row', () => {
    const body = 'ledger settlement words '.repeat(400);
    const facts = new Map([['p:3', { compact_summary: 'A summary of the third.', summary_source: null }]]);
    const rows = (extra: Record<string, unknown>) => [row(1, 'short ledger entry', extra), row(2, body, extra), row(3, body, extra)];
    // A budget one byte short of the page as passages steps the last row down to its summary.
    const roomy = presentSearchPage({ results: rows({}), total_matches: 3 } as never, options({ fullMax: 500, facts }));
    const budget = utf8Length(formatSearchOutputText(roomy.value)) - 1;
    for (const extra of [{}, { links: null }]) {
      expect(page(rows({ links: LINKS }), { fullMax: 500, facts, budget })).toBe(page(rows(extra), { fullMax: 500, facts, budget }));
    }
    const forms = JSON.parse(page(rows({ links: LINKS }), { fullMax: 500, facts, budget })).results.map((r: any) => r.shown ?? 'full');
    expect(forms).toEqual(['full', 'passages', 'summary']);
  });

  test('a lane row renders byte-identical with and without links on its parent', () => {
    const lane = (links: boolean): OwlSinkOut => ({ exact: 'none', page_windows: [], lane: [{ entry_id: 'p:101', project_id: 'p', title: 'Holder', summary: 'Holder summary',
      modified_at: '2026-10-31T00:00:00.000Z', start: 20, end: 60, text: 'late passage about the ledger and more', lambda: 0.4, z_tilde: 3, z_r: 3, z_l: 1, cos_eff: 0.4, best_piece: 2, pieces: 4 }],
      lane_size: 2, N: 50, nulls: {} as never, counts: {} }) as never;
    const parents = (links: boolean) => new Map([['p', new Map<string, OwlLaneParent>([['p:101', {
      row: row(101, `${'x'.repeat(20)}late passage about the ledger and more tail`, links ? { links: LINKS } : {}),
      facts: { compact_summary: 'Holder summary', summary_source: null }, state: { epistemic_status: 'asserted', invalid_at: null } }]])]]);
    const render = (links: boolean) => page([row(1, 'ranked ledger row')], { owl: owlRenderingOf(lane(links), parents(links)) });
    expect(render(true)).toBe(render(false));
    expect(JSON.parse(render(true)).results[1]).toMatchObject({ lane: expect.any(String), entry_id: 'p:101' });
  });

  test('through sams_search on a database: the row of an entry with links equals the row of the same entry without them', async () => {
    const search = async (database: Database) => {
      const tools = createOpenCodeTools({ db: database, readDb: database, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
        projectPath: '/cp128', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, sessionOperations: pendingSessionOperations,
        observationHost: pendingObservationHost } as never);
      const ctx = { sessionID: 'ses_cp128', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
      return await tools.sams_search.execute({ query: 'pelicans' } as never, ctx);
    };
    const other = writerDb();
    try {
      await create(db, 'Pelicans nest on the eastern shore.', [C1, F2]);
      await create(other, 'Pelicans nest on the eastern shore.');
      const [withLinks, without] = [await search(db), await search(other)];
      expect(withLinks).toContain('Pelicans nest');
      const strip = (text: string) => text.replace(/"search_ref":"[^"]*"/g, '').replace(/"(created_at|modified_at|valid_at|staleness_days)":[^,}]*/g, '');
      expect(strip(withLinks)).toBe(strip(without));
      expect(withLinks).not.toContain('relies_on');
    } finally { other.close(); }
  });

  test('a links-only update writes no full-text row, marks no coverage row and makes no embedding call', async () => {
    const e = (await create(db, 'Pelicans nest on the eastern shore.')).entry_id;
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'search_cov%' OR name LIKE 'state_entries_fts%') ORDER BY name").all().map(row => row.name);
    const image = () => JSON.stringify(tables.map(name => db.query(`SELECT * FROM "${name}"`).all()));
    const before = image();
    const provider = new WriterProvider();
    const { updateEntry } = await import('../../src/write/tools.js');
    await updateEntry(db, { entry_id: e, version: 1, links: [C1], reason: 'cp128' } as never, provider);
    expect(image()).toBe(before);
    expect(provider.documentCalls).toHaveLength(0);
  });
});

void OWN;
