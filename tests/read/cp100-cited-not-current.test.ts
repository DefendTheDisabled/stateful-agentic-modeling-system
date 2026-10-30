/**
 * CP-stm-100 A-read (§3.3; §9.1 "Read field"): `cited_not_current` / `cited_currency_unverified` on `sams_search` rows
 * and `sams_get_state` entries, with CP-100's two clauses of CP-099's composed `note`, on the native tools and the bridge.
 * Author: Partner-Opus (ses_e93388df8ffeLW3rX1SNXrU89s) 2026-10-24T03:40-05:00
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { READ_NOTE_CITED_CURRENCY, READ_NOTE_SEARCH, READ_NOTE_UNVERIFIED_CURRENCY, utf8Length } from '../../src/plugin/read-output.js';
import { presentSearchPage } from '../../src/plugin/search-page.js';
import { citedCurrencyFields, citedCurrencyNoteClauses, citedNotCurrent, type CitedNotCurrentItem } from '../../src/read/cited-currency.js';
import type { SearchResult } from '../../src/types.js';
import { LOCAL_ID, REMOTE_NAME, buildCp099World, disposeCp099World, type Cp099World } from '../fixtures/cp099-world.js';

let w: Cp099World;
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => disposeCp099World(w));

const num = (id: string) => id.split(':').at(-1)!;
const display = (project: string, id: string) => `${project}:${num(id)}`;
const firstLine = (text: string) => JSON.parse(text.split('\n')[0].replace(/,$/, '') + '}');

/**
 * A cites, in order: a superseded entry (sentence-initial capitalized form), a current entry, its own ID, a retired
 * entry, a ruled-out entry, an ID never created, and the superseded entry again. Returns the IDs.
 */
async function world(db: Database, project: string) {
  const old = await w.create(db, { title: 'Old model', content: 'The old model of gannets.' });
  const successor = await w.supersede(db, old, 'The new model of gannets.', 'New model');
  const current = await w.create(db, { title: 'Current', content: 'A current entry.' });
  const retired = await w.create(db, { title: 'Retired', content: 'A retired entry.' });
  db.query("UPDATE state_entries SET invalid_at = '2026-10-20 00:00:00', epistemic_status = 'superseded' WHERE entry_id = ?").run(retired);
  const ruledOut = await w.create(db, { title: 'Ruled out', content: 'A ruled-out hypothesis.' });
  db.query("UPDATE state_entries SET epistemic_status = 'eliminated' WHERE entry_id = ?").run(ruledOut);
  const cap = project[0].toUpperCase() + project.slice(1);
  const self = await w.create(db, { title: 'Citer', content: 'placeholder' });
  const content = `${cap}:${num(old)} owns the gannet model. See ${project}:${num(current)} and ${project}:${num(self)}; `
    + `${project}:${num(retired)}, ${project}:${num(ruledOut)} and ${project}:99999 too. Again ${project}:${num(old)}.`;
  db.query('UPDATE state_entries SET content = ? WHERE entry_id = ?').run(content, self);
  return { old, successor, current, retired, ruledOut, self, content };
}

function expectedList(project: string, ids: Awaited<ReturnType<typeof world>>): CitedNotCurrentItem[] {
  return [
    { id: display(project, ids.old), state: 'superseded', current_successor: display(project, ids.successor) },
    { id: display(project, ids.retired), state: 'retired', current_successor: null },
    { id: display(project, ids.ruledOut), state: 'ruled_out', current_successor: null },
    { id: `${project}:99999`, state: 'not_found', current_successor: null },
  ];
}

describe('CP-100 A-read: the list', () => {
  test('states, first-citation order, own ID, current entries and repeats excluded, capitalized name matched', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    expect(citedNotCurrent(w.localDb, ids.self, ids.content)).toEqual(expectedList(LOCAL_ID, ids));
  });

  test('another project\'s IDs and non-IDs are not checked', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const text = `${REMOTE_NAME}:${num(ids.old)} x${LOCAL_ID}:${num(ids.old)} ${LOCAL_ID}:0${num(ids.old)} ${LOCAL_ID}: ${num(ids.old)}`;
    expect(citedNotCurrent(w.localDb, ids.self, text)).toEqual([]);
  });

  test('a failed lookup gives the unverified flag, never a list', () => {
    const broken = { query() { throw new Error('database is locked'); } } as unknown as Database;
    expect(citedCurrencyFields(broken, 'x:1', 'cp099-local:5')).toEqual({ cited_currency_unverified: true });
    expect(citedCurrencyFields(w.localDb, 'x:1', '')).toEqual({});
  });

  test('note clauses follow the delivered rows', () => {
    expect(citedCurrencyNoteClauses([{}, { cited_not_current: [] }])).toEqual({ cited_currency: undefined, unverified_currency: undefined });
    expect(citedCurrencyNoteClauses([{ cited_not_current: [{ id: 'a:1' }] }])).toEqual({ cited_currency: READ_NOTE_CITED_CURRENCY, unverified_currency: undefined });
    expect(citedCurrencyNoteClauses([{ cited_currency_unverified: true }])).toEqual({ cited_currency: undefined, unverified_currency: READ_NOTE_UNVERIFIED_CURRENCY });
  });
});

describe('CP-100 A-read: sams_get_state', () => {
  test('field before content, key current_successor, note first; no field and no note without a list', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const text = await w.tools().sams_get_state.execute({ entry_ids: [ids.self, ids.current] } as never, w.ctx('g1') as never) as string;
    const out = JSON.parse(text);
    expect(Object.keys(out)[0]).toBe('note');
    expect(out.note).toBe(READ_NOTE_CITED_CURRENCY);
    expect(Object.keys(firstLine(text))).toEqual(['note']); // line 1 holds the members other than entries
    expect(text.split('\n')[1]).toBe('"entries": [');
    const [citer, plain] = out.entries;
    expect(citer.cited_not_current).toEqual(expectedList(LOCAL_ID, ids));
    const keys = Object.keys(citer);
    expect(keys[keys.indexOf('cited_not_current') + 1]).toBe('content');
    expect('cited_not_current' in plain).toBe(false);
    const none = JSON.parse(await w.tools().sams_get_state.execute({ entry_ids: [ids.current] } as never, w.ctx('g2') as never) as string);
    expect('note' in none).toBe(false);
  });

  test('remote home: the list is resolved and named in the entry\'s own project', async () => {
    const ids = await world(w.remoteDb, REMOTE_NAME);
    const out = JSON.parse(await w.tools().sams_get_state.execute({ entry_ids: [display(REMOTE_NAME, ids.self)] } as never, w.ctx('g3') as never) as string);
    expect(out.entries[0].cited_not_current).toEqual(expectedList(REMOTE_NAME, ids));
    expect(out.note).toBe(READ_NOTE_CITED_CURRENCY);
  });

  test('bridge parity', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const getState = w.bridge().find(t => t.name === 'sams_get_state')!;
    const out = await getState.handler({ entry_ids: [ids.self] }) as Record<string, any>;
    expect(Object.keys(out)[0]).toBe('note');
    expect(out.note).toBe(READ_NOTE_CITED_CURRENCY);
    expect(out.entries[0].cited_not_current).toEqual(expectedList(LOCAL_ID, ids));
  });

  test('a list long enough to cross a part boundary: the first part carries the list ahead of the body', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const extra: string[] = [];
    for (let i = 0; i < 60; i++) extra.push(`${LOCAL_ID}:${90000 + i}`);
    w.localDb.query('UPDATE state_entries SET content = ? WHERE entry_id = ?').run(`${ids.content} ${extra.join(' ')} ${'z'.repeat(9000)}`, ids.self);
    const text = await w.tools({ read_output_max_bytes: 4096 }).sams_get_state.execute({ entry_ids: [ids.self] } as never, w.ctx('g4') as never) as string;
    expect(text.startsWith('{"output_part"')).toBe(true);
    const part1 = text.slice(text.indexOf('\n') + 1);
    expect(part1.includes('"cited_not_current"')).toBe(true);
    expect(part1.indexOf('"cited_not_current"')).toBeLessThan(part1.indexOf('"content"') < 0 ? Infinity : part1.indexOf('"content"'));
  });

  test('G-R2: a cited entry superseded between two parts restarts the result once, which then completes', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    w.localDb.query('UPDATE state_entries SET content = ? WHERE entry_id = ?').run(`${ids.content} ${'z'.repeat(9000)}`, ids.self);
    const tools = w.tools({ read_output_max_bytes: 4096 });
    const call = async (args: Record<string, unknown>, n: number) => await tools.sams_get_state.execute(args as never, w.ctx(`r${n}`) as never) as string;
    const head = (text: string) => JSON.parse(text.slice(0, text.indexOf('\n'))).output_part;
    const first = await call({ entry_ids: [ids.self] }, 0);
    const next = head(first).continue_with;
    expect(next).not.toBeNull();
    expect(first.includes(`"id":"${display(LOCAL_ID, ids.current)}"`)).toBe(false);
    // the current entry the citer names is superseded after part 1: its list, ahead of the body, changes
    const successor = await w.supersede(w.localDb, ids.current, 'A later current entry.', 'Current, revised');
    let text = await call(next, 1);
    expect(head(text).restarted).toBe(true);
    let body = text.slice(text.indexOf('\n') + 1);
    let restarts = 1;
    for (let n = 2, args = head(text).continue_with; args; n++) {
      text = await call(args, n);
      if (text.startsWith('{"output_part"')) {
        if (head(text).restarted) restarts++;
        body += text.slice(text.indexOf('\n') + 1); args = head(text).continue_with;
      } else { body += text; args = null; }
      expect(n).toBeLessThan(20);
    }
    expect(restarts).toBe(1);
    const whole = JSON.parse(body);
    expect(whole.entries[0].cited_not_current[0]).toEqual({ id: display(LOCAL_ID, ids.old), state: 'superseded', current_successor: display(LOCAL_ID, ids.successor) });
    expect(whole.entries[0].cited_not_current).toContainEqual({ id: display(LOCAL_ID, ids.current), state: 'superseded', current_successor: display(LOCAL_ID, successor) });
  });
});

describe('CP-100 A-read: sams_search', () => {
  test('native page: field before the body on a full row and before shown on a partial row; clauses after partial_rows', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const big = await w.create(w.localDb, { title: 'Big gannet', content: `${LOCAL_ID}:${num(ids.old)} gannets ` + 'gannet filler sentence here. '.repeat(1200) });
    const page = JSON.parse(await w.tools().sams_search.execute({ query: 'gannet', max_results: 10 } as never, w.ctx('s1') as never) as string);
    const row = page.results.find((r: any) => r.entry_id === ids.self || r.entry_id.endsWith(`:${num(ids.self)}`));
    const partial = page.results.find((r: any) => r.entry_id.endsWith(`:${num(big)}`));
    expect(row.cited_not_current).toEqual(expectedList(LOCAL_ID, ids));
    let keys = Object.keys(row);
    expect(keys.slice(keys.indexOf('cited_not_current') + 1)).toEqual(['content']);
    expect(partial.shown).toBe('passages');
    keys = Object.keys(partial);
    expect(keys[keys.indexOf('cited_not_current') + 1]).toBe('shown');
    expect(page.note).toBe(`${READ_NOTE_SEARCH} ${READ_NOTE_CITED_CURRENCY}`);
    expect(utf8Length(JSON.stringify(page))).toBeGreaterThan(0);
  });

  test('an all-full page carries only CP-100\'s clause; a page with no list has no note', async () => {
    const ids = await world(w.localDb, LOCAL_ID);
    const page = JSON.parse(await w.tools().sams_search.execute({ query: 'gannet', max_results: 10 } as never, w.ctx('s2') as never) as string);
    expect(page.results.every((r: any) => !('shown' in r))).toBe(true);
    expect(page.note).toBe(READ_NOTE_CITED_CURRENCY);
    const quiet = JSON.parse(await w.tools().sams_search.execute({ query: 'hypothesis', max_results: 10 } as never, w.ctx('s3') as never) as string);
    expect(quiet.results.length).toBeGreaterThan(0);
    expect(quiet.results.some((r: any) => 'cited_not_current' in r)).toBe(false);
    expect('note' in quiet).toBe(false);
    void ids;
  });

  test('entry-ID route, remote row and bridge carry the same field', async () => {
    const local = await world(w.localDb, LOCAL_ID);
    const remote = await world(w.remoteDb, REMOTE_NAME);
    const exact = JSON.parse(await w.tools().sams_search.execute({ query: local.self } as never, w.ctx('s4') as never) as string);
    expect(exact.results[0].cited_not_current).toEqual(expectedList(LOCAL_ID, local));
    const cross = JSON.parse(await w.tools().sams_search.execute({ query: 'gannet', cross_project: true, max_results: 20 } as never, w.ctx('s5') as never) as string);
    const remoteRow = cross.results.find((r: any) => r.project_id !== undefined && r.content === remote.content);
    expect(remoteRow.cited_not_current).toEqual(expectedList(REMOTE_NAME, remote));
    const search = w.bridge().find(t => t.name === 'sams_search')!;
    const bridged = await search.handler({ query: 'gannet', max_results: 10 }) as Record<string, any>;
    const row = bridged.results.find((r: any) => r.content === local.content);
    expect(row.cited_not_current).toEqual(expectedList(LOCAL_ID, local));
    expect(bridged.note).toBe(READ_NOTE_CITED_CURRENCY);
  });

  test('presenter: an unverified-only page gets only the unverified clause, and the flag sits before the body', () => {
    const row = { entry_id: 'u:1', type: 'observation', section: null, title: 't', content: 'body', project_id: 'p' } as unknown as SearchResult;
    const facts = new Map([['u:1', { compact_summary: null, summary_source: null, cited: { cited_currency_unverified: true as const } }]]);
    const page = presentSearchPage({ results: [row], total_matches: 1 } as never, {
      query: 'body', route: null, offset: 0, facts, budget: 51_200, fullMax: 16_384, noteClauses: citedCurrencyNoteClauses,
    });
    const shown = (page.value.results as Record<string, unknown>[])[0];
    expect(Object.keys(shown).slice(-2)).toEqual(['cited_currency_unverified', 'content']);
    expect(page.value.note).toBe(READ_NOTE_UNVERIFIED_CURRENCY);
  });
});
