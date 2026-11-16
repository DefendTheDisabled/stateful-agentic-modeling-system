/**
 * CP-stm-099 Part A (§4.1–4.4; gates G-A2, G-A5 and the Part A focused tests of §13.1): the sams_search page.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:21-05:00
 * Edited by: Partner-Opus 2026-10-24T03:28-05:00 - note-clause seam test (audit confirmation F6)
 *
 * Every row the search returns appears, in its order; an entry of at most read_full_text_max_bytes is whole, a longer
 * one is its summary plus passages with its size and a fetch cue; the final page is measured against the budget and
 * the host's lines, shortening full rows to passages, then rows to summaries, then deferring the last rows.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { presentSearchPage, searchPageLine } from '../../src/plugin/search-page.js';
import { READ_NOTE_SEARCH, READ_PAGE_SHIFT_CLAUSE, READ_PARTIAL_ROW_CUE, utf8Length } from '../../src/plugin/read-output.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SearchResult } from '../../src/types.js';
import { LOCAL_ID, LOCAL_UUID, buildCp099World, disposeCp099World, observations, type Cp099World } from '../fixtures/cp099-world.js';

const HOST_BYTES = 50 * 1024;
const HOST_LINES = 2000;
/** OpenCode's head truncation (packages/opencode/src/tool/truncate.ts:94–120): whole lines from the top. */
function hostKeep(text: string): string {
  const lines = text.split('\n');
  let bytes = 0; const kept: string[] = [];
  for (let i = 0; i < lines.length && i < HOST_LINES; i++) {
    const size = Buffer.byteLength(lines[i], 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + size > HOST_BYTES) break;
    kept.push(lines[i]); bytes += size;
  }
  return kept.join('\n');
}
/** Entry IDs whose row line the agent receives under the host rule. */
const visibleIds = (text: string) => hostKeep(text).split('\n').slice(2)
  .map(l => { try { return JSON.parse(l.replace(/,$/, '')).entry_id as string; } catch { return null; } }).filter((x): x is string => !!x);
const sentence = (word: string, i: number) => `Paragraph ${i} talks about ${word} and other matters in some detail here. `;
const long = (word: string, bytes: number) => { let s = ''; for (let i = 0; utf8Length(s) < bytes; i++) s += sentence(i % 40 === 0 ? word : 'filler', i); return s.slice(0, bytes); };

let w: Cp099World;
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => disposeCp099World(w));

const search = async (args: Record<string, unknown>, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  w.tools(config).sams_search.execute(args as never, w.ctx('m-search', extra) as never) as Promise<string>;

describe('CP-099 Part A — row forms, page members, records', () => {
  test('forms at the threshold and one byte over; the body is last; highlight is gone; note exactly when a row is partial', async () => {
    await w.create(w.localDb, { title: 'At the threshold', content: 'quokka ' + 'a'.repeat(16_384 - 7) });
    await w.create(w.localDb, { title: 'One byte over', content: 'quokka ' + 'b'.repeat(16_385 - 7), compact_summary: 'An agent summary of the one-byte-over entry.' } as never);
    const text = await search({ query: 'quokka', max_results: 5 });
    const page = JSON.parse(text);
    const byTitle = Object.fromEntries(page.results.map((r: any) => [r.title, r]));
    const whole = byTitle['At the threshold'], partial = byTitle['One byte over'];
    expect(utf8Length(whole.content)).toBe(16_384);
    expect(Object.keys(whole).at(-1)).toBe('content');
    expect('highlight' in whole || 'highlight' in partial).toBe(false);
    expect(partial).toMatchObject({ shown: 'passages', content_bytes: 16_385, full_text: READ_PARTIAL_ROW_CUE, summary: 'An agent summary of the one-byte-over entry.' });
    expect('content' in partial).toBe(false);
    const keys = Object.keys(partial);
    expect(keys.slice(keys.indexOf('overlays') + 1)).toEqual(['shown', 'content_bytes', 'full_text', 'summary', 'passages', 'other_matches']);
    expect(partial.passages.every((p: any) => typeof p.text === 'string')).toBe(true);
    expect(page.note).toBe(READ_NOTE_SEARCH);
    const firstLine = JSON.parse(text.split('\n')[0].replace(/,$/, '') + '}');
    expect(Object.keys(firstLine)).toEqual(['total_matches', 'page', 'next_offset', 'search_ref', 'note']);
    const allWhole = JSON.parse(await search({ query: 'quokka', max_results: 5 }, { read_full_text_max_bytes: 1_000_000 }));
    expect('note' in allWhole).toBe(false);
  });

  test('an extract summary is labelled; no summary gives the opening (≤ 300 bytes)', async () => {
    const id = await w.create(w.localDb, { title: 'Extract only', content: 'wombat ' + long('wombat', 20_000) });
    w.localDb.query(`UPDATE state_entries SET compact_summary = NULL, metadata = json_set(COALESCE(metadata,'{}'), '$.compact_summary_source', 'extractive') WHERE entry_id = ?`).run(id);
    let row = JSON.parse(await search({ query: 'wombat' })).results[0];
    expect('summary' in row).toBe(false); expect('excerpt' in row).toBe(false); expect(utf8Length(row.opening)).toBeLessThanOrEqual(300);
    w.localDb.query('UPDATE state_entries SET compact_summary = ? WHERE entry_id = ?').run('Opening sentence copied by SAMS.', id);
    row = JSON.parse(await search({ query: 'wombat' })).results[0];
    expect(row).toMatchObject({ summary: 'Opening sentence copied by SAMS.', summary_source: 'opening extract, not an agent summary' });
  });

  test("G-A2: rank 1 a 70 KB status entry and nine more rows — every row visible; d75a812's text shows none", async () => {
    await w.create(w.localDb, { type: 'decision', title: 'Project status', confidence: 1, content: 'status ' + long('status', 70_000) });
    for (let i = 0; i < 9; i++) await w.create(w.localDb, { title: `Row ${i}`, content: i % 3 === 0 ? 'status ' + long('status', 20_000) : `status note number ${i}` });
    const text = await search({ query: 'status', max_results: 10 });
    const page = JSON.parse(text);
    expect(page.results).toHaveLength(10);
    expect(page.results[0]).toMatchObject({ title: 'Project status', shown: 'passages' });
    expect(visibleIds(text)).toEqual(page.results.map((r: any) => r.entry_id));
    expect(utf8Length(text)).toBeLessThanOrEqual(CONFIG_DEFAULTS.read_output_max_bytes);
    // Negative control: the same search as d75a812 rendered it (full bodies, one row per line) — the host keeps no row.
    const raw = await w.tools().sams_search.execute({ query: 'status', max_results: 10 } as never, w.ctx('m-raw') as never);
    const rawRows = JSON.parse(raw).results.map((r: any) => r.entry_id);
    const { hybridSearch } = await import('../../src/read/search.js');
    const before = await hybridSearch(w.localDb, { query: 'status', max_results: 10 }, null,
      { session_index: 25, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID }, undefined, w.fedDb, CONFIG_DEFAULTS, new Map());
    expect(before.results.map(r => r.entry_id)).toEqual(rawRows);
    expect(visibleIds(formatSearchOutputText(before))).toEqual([]);
  });

  test('exact-ID route: the whole entry when it fits; a 70 KB addressed entry becomes passages; offset ignored; result 1 of 1', async () => {
    const small = await w.create(w.localDb, { title: 'Small', content: 'addressed entry' });
    const big = await w.create(w.localDb, { title: 'Big', content: long('ledger', 70_000) });
    const seq = (id: string) => id.slice(id.lastIndexOf(':') + 1);
    for (const offset of [0, 20]) {
      const s = JSON.parse(await search({ query: `${LOCAL_ID}:${seq(small)}`, offset }));
      expect(s).toMatchObject({ page: 'result 1 of 1', next_offset: null, total_matches: 1 });
      expect(s.results[0].content).toBe('addressed entry'); expect('sources' in s).toBe(false);
      const b = JSON.parse(await search({ query: `${LOCAL_ID}:${seq(big)}`, offset }));
      expect(b.results).toHaveLength(1); expect(b.results[0]).toMatchObject({ entry_id: big, shown: 'passages', content_bytes: 70_000 });
    }
    const events = observations(w.localDb).filter(e => e.kind === 'search');
    for (const e of events) { expect(e.payload.effective.offset).toBe(0); expect(e.payload.page[0].rank).toBe(1); }
  });

  test('page strings and the shift clause', async () => {
    expect(searchPageLine(10, 10, 47, 20, 'best first')).toBe('results 11-20 of 47 matching, best first; next page: offset=20' + READ_PAGE_SHIFT_CLAUSE);
    expect(searchPageLine(0, 10, 47, 10, 'best first')).toBe('results 1-10 of 47 matching, best first; next page: offset=10');
    expect(searchPageLine(40, 7, 47, null, 'best first')).toBe('results 41-47 of 47 matching, best first; no more results' + READ_PAGE_SHIFT_CLAUSE);
    expect(searchPageLine(60, 0, 47, null, 'best first')).toBe('no results at offset 60; 47 matching');
    expect(searchPageLine(0, 0, 0, null, 'best first')).toBe('no matching results');
    for (let i = 0; i < 3; i++) await w.create(w.localDb, { title: `Filter ${i}`, section: 'zone', content: `zone note ${i}` });
    const filter = JSON.parse(await search({ section: 'zone', max_results: 2 }));
    expect(filter.page).toBe('results 1-2 of 3 matching, newest first; next page: offset=2');
    const second = JSON.parse(await search({ section: 'zone', max_results: 2, offset: filter.next_offset }));
    expect(second.page).toBe('results 3-3 of 3 matching, newest first; no more results' + READ_PAGE_SHIFT_CLAUSE);
  });

  test('search_ref on every successful page (native and bridge), none on errors; A2 records the same observation ID', async () => {
    await w.create(w.localDb, { title: 'Ref', content: 'reference entry' });
    const ok = JSON.parse(await search({ query: 'reference' }, {}, { callID: 'call_123' }));
    expect(ok.search_ref).toMatch(new RegExp(`^${LOCAL_UUID}/[0-9a-f-]{36}$`));
    const err = JSON.parse(await search({ query: 'reference', since: 'not a date' }));
    expect(err.error).toBeDefined(); expect('search_ref' in err).toBe(false);
    const bridgePage = await w.bridge().find(t => t.name === 'sams_search')!.handler({ query: 'reference' }) as any;
    expect(bridgePage.search_ref).toMatch(new RegExp(`^${LOCAL_UUID}/[0-9a-f-]{36}$`));
    const events = observations(w.localDb).filter(e => e.kind === 'search');
    expect(events[0].observation_id).toBe(ok.search_ref.split('/')[1]);
    expect(events[0].host_call_id).toBe('call_123');
    expect(events[0].payload_version).toBe(6); // CP-stm-114 v3 adds regime / owl keys, CP-stm-120 v4 timing and lane form, CP-stm-125 v5 phase-1 corpus use, CP-stm-132 v6 the scope-space record; every v2 key keeps its meaning
    expect(events.at(-1)!.observation_id).toBe(bridgePage.search_ref.split('/')[1]);
    expect(events.at(-1)!.host_call_id).toBeNull();
  });

  test('include_scoring at a tight budget: every row present, scoring kept, page within the budget', async () => {
    for (let i = 0; i < 12; i++) await w.create(w.localDb, { title: `Scored ${i}`, content: 'kestrel ' + long('kestrel', 3_000 + i * 200) });
    const text = await search({ query: 'kestrel', max_results: 12, include_scoring: true }, { read_output_max_bytes: 8_192 });
    const page = JSON.parse(text);
    expect(utf8Length(text)).toBeLessThanOrEqual(8_192);
    expect(page.results.length + (page.next_offset === null ? 0 : 0)).toBeGreaterThan(0);
    for (const row of page.results) expect(row.scoring_breakdown).toBeDefined();
    expect(page.results.length === 12 || page.next_offset === page.results.length).toBe(true);
  });

  test("unknown parameter next_offset hints offset on sams_search; continue_with hints 'pass its contents' on sams_get_state", async () => {
    const tools = w.tools();
    const s = JSON.parse(await tools.sams_search.execute({ query: 'x', next_offset: 10 } as never, w.ctx('m-u1') as never));
    expect(s).toMatchObject({ code: 'UNKNOWN_PARAMETER', hints: { next_offset: 'offset' } });
    const g = JSON.parse(await tools.sams_get_state.execute({ entry_ids: ['x:1'], continue_with: {} } as never, w.ctx('m-u2') as never));
    expect(g).toMatchObject({ code: 'UNKNOWN_PARAMETER', hints: { continue_with: 'pass its contents as the arguments' } });
    const f = JSON.parse(await tools.file_search.execute({ query: 'x', next_offset: 3 } as never, w.ctx('m-u3') as never));
    expect(f.hints).toEqual({});
  });

  test('a bridge presenter fault takes the search-error path: the handler throws and A2 records an error with page []', async () => {
    await w.create(w.localDb, { title: 'Fault', content: 'falcon entry' });
    const original = JSON.stringify;
    let injected = 0;
    const spy = spyOn(JSON, 'stringify').mockImplementation(((v: any, r: any, s: any) => {
      if (injected === 0 && v && typeof v === 'object' && typeof v.entry_id === 'string' && 'class' in v && !('score' in v && 'highlight' in v)) { injected++; throw new TypeError('presenter fault'); }
      return original(v, r, s);
    }) as typeof JSON.stringify);
    let error: unknown = null;
    try { await w.bridge().find(t => t.name === 'sams_search')!.handler({ query: 'falcon' }); } catch (e) { error = e; } finally { spy.mockRestore(); }
    expect(injected).toBe(1); expect((error as Error).message).toBe('presenter fault');
    const e = observations(w.localDb).filter(x => x.kind === 'search').at(-1)!;
    expect(e.payload.error_code).toBe('TypeError'); expect(e.payload.page).toEqual([]); expect(e.payload.undelivered_page.length).toBe(1);
  });
});

describe('CP-099 Part A — the three-step backstop (presenter unit)', () => {
  const row = (i: number, content: string, title = `T${i}`): SearchResult => ({ entry_id: `p:${i}`, type: 'observation', section: 's', title, content,
    score: 1 - i / 100, project_id: 'p', confidence: 0.8, staleness_days: 1, epistemic_status: 'asserted', class: 'current', overlays: [] } as unknown as SearchResult);
  const facts = new Map([...Array(30).keys()].map(i => [`p:${i}`, { compact_summary: `Summary of entry ${i}.`, summary_source: 'agent_generated' }]));
  const present = (rows: SearchResult[], budget: number, fullMax = 16_384, offset = 0) =>
    presentSearchPage({ results: rows, total_matches: rows.length + offset } as never, { query: 'alpha', route: 'ranked', offset, facts, budget, fullMax, searchRef: 'u/ref' });

  test('a low-ranked long row and a higher full row compete: the full row is shortened to passages before any row becomes a summary', () => {
    const rows = [row(0, 'alpha ' + long('alpha', 7_500)), row(1, 'alpha short'), row(2, 'alpha ' + long('alpha', 20_000))];
    const p = present(rows, 8_192);
    expect(p.facts.rows.map(r => r.shown)).toEqual(['passages', 'full', 'passages']);
    expect(p.facts).toMatchObject({ shortened_to_passages: 1, reduced_to_summary: 0, deferred_to_next_page: 0 });
    expect(utf8Length(formatSearchOutputText(p.value))).toBeLessThanOrEqual(8_192);
  });
  test('then summaries, lowest-ranked first; then deferral with page and next_offset recomputed', () => {
    const rows = [...Array(30).keys()].map(i => row(i, 'alpha ' + long('alpha', 3_000)));
    const p = present(rows, 8_192, 16_384, 10);
    const shown = p.facts.rows.map(r => r.shown);
    expect(p.facts.deferred_to_next_page).toBeGreaterThan(0);
    expect(shown.every(s => s === 'summary')).toBe(true);
    const n = p.returnedRows.length;
    expect(p.value.next_offset).toBe(10 + n);
    expect(p.value.page).toBe(`results 11-${10 + n} of 40 matching, best first; next page: offset=${10 + n}` + READ_PAGE_SHIFT_CLAUSE);
    expect(utf8Length(formatSearchOutputText(p.value))).toBeLessThanOrEqual(8_192);
    // a page whose summaries all fit keeps passages on the higher rows
    const q = present(rows.slice(0, 4), 8_192);
    expect(q.facts.rows.map(r => r.shown)).not.toContain('summary');
  });
  test('composed note (X3): other CPs\' clauses join the partial-row clause in the fixed order, from the delivered rows, inside the measured page', () => {
    const cited = (r: SearchResult) => ({ ...r, cited_not_current: [{ id: 'p:9' }] } as unknown as SearchResult);
    const clauses = (rows: readonly Record<string, unknown>[]) => ({
      meaning_cue: 'M-clause.', cited_currency: rows.some(r => 'cited_not_current' in r) ? 'C-clause.' : undefined,
    });
    const withNote = (rows: SearchResult[], budget = 49_152) => presentSearchPage({ results: rows, total_matches: rows.length } as never,
      { query: 'alpha', route: 'ranked', offset: 0, facts, budget, fullMax: 16_384, searchRef: 'u/ref', noteClauses: clauses });
    const partial = withNote([cited(row(0, 'alpha ' + long('alpha', 20_000))), row(1, 'alpha short')]);
    expect(partial.value.note).toBe(`${READ_NOTE_SEARCH} C-clause. M-clause.`);
    const whole = withNote([row(0, 'alpha short'), cited(row(1, 'alpha also short'))]);
    expect(whole.value.note).toBe('C-clause. M-clause.');
    const plain = presentSearchPage({ results: [row(0, 'alpha short')], total_matches: 1 } as never,
      { query: 'alpha', route: 'ranked', offset: 0, facts, budget: 49_152, fullMax: 16_384 });
    expect('note' in plain.value).toBe(false);
    expect(Object.keys(whole.value).indexOf('note')).toBe(Object.keys(whole.value).indexOf('results') - 1);
    // A clause computed from the delivered rows: when the cited row is deferred off a tight page, its clause goes with it.
    const rows = [...Array(30).keys()].map(i => i === 29 ? cited(row(i, 'alpha ' + long('alpha', 3_000))) : row(i, 'alpha ' + long('alpha', 3_000)));
    const tight = withNote(rows, 8_192);
    expect(tight.facts.deferred_to_next_page).toBeGreaterThan(0);
    expect(String(tight.value.note)).not.toContain('C-clause.');
    expect(utf8Length(formatSearchOutputText(tight.value))).toBeLessThanOrEqual(8_192);
  });
  test('note-clause seam (audit confirmation F6): a frozen copy of the rows, one call per candidate page, and the page returned is the page measured', () => {
    const one = [row(0, 'alpha short', 'T')];
    type Provider = (rows: readonly Readonly<Record<string, unknown>>[]) => Record<string, string | undefined>;
    const run = (provider: Provider) => presentSearchPage({ results: one, total_matches: 1 } as never,
      { query: 'alpha', route: 'ranked', offset: 0, facts, budget: 8_192, fullMax: 16_384, noteClauses: provider });
    const lineBytes = (value: Record<string, unknown>) => formatSearchOutputText(value).split('\n').slice(2, -2)
      .map(l => Buffer.byteLength(l.replace(/,$/, ''), 'utf8'));
    // pure control: one call, the note shown, byte facts equal to the wire rows
    let calls = 0;
    const pure = run(() => { calls++; return { meaning_cue: 'M.' }; });
    expect(calls).toBe(1);
    expect(pure.value.note).toBe('M.');
    expect(pure.facts.rows.map(r => r.displayed_bytes)).toEqual(lineBytes(pure.value));
    // a provider that tries to change a row receives a frozen copy: the wire row and its byte fact are unchanged
    let threw = false;
    const mut = run((rows) => {
      try { (rows[0] as Record<string, unknown>).content = 'Z'.repeat(60_000); } catch { threw = true; }
      return { meaning_cue: 'M.' };
    });
    expect(threw).toBe(true);
    expect((mut.value.results as Record<string, unknown>[])[0].content).toBe('alpha short');
    expect(utf8Length(formatSearchOutputText(mut.value))).toBe(utf8Length(formatSearchOutputText(pure.value)));
    expect(mut.facts.rows.map(r => r.displayed_bytes)).toEqual(lineBytes(mut.value));
    // a provider whose answer would change between calls is called once for this page: the returned note is the measured one
    let k = 0;
    const flip = run(() => (++k === 1 ? { meaning_cue: 'M.' } : { meaning_cue: 'Z'.repeat(60_000) }));
    expect(k).toBe(1);
    expect(flip.value.note).toBe('M.');
    expect(utf8Length(formatSearchOutputText(flip.value))).toBeLessThanOrEqual(8_192);
    // over several candidate pages (a tight page that defers rows) the page returned fits, with the note of its own rows
    const many = [...Array(30).keys()].map(i => row(i, 'alpha ' + long('alpha', 3_000)));
    let seen = 0;
    const tight = presentSearchPage({ results: many, total_matches: 30 } as never, {
      query: 'alpha', route: 'ranked', offset: 0, facts, budget: 8_192, fullMax: 16_384,
      noteClauses: (rows) => { seen++; return { meaning_cue: `rows=${rows.length}.` }; },
    });
    expect(tight.facts.deferred_to_next_page).toBeGreaterThan(0);
    expect(seen).toBeGreaterThan(1);
    expect(String(tight.value.note)).toContain(`rows=${tight.returnedRows.length}.`);
    expect(utf8Length(formatSearchOutputText(tight.value))).toBeLessThanOrEqual(8_192);
    expect(tight.facts.rows.map(r => r.displayed_bytes)).toEqual(lineBytes(tight.value));
  });
  test('single-row residual: one summary row still over the budget is returned as is', () => {
    const p = present([row(0, 'alpha ' + long('alpha', 30_000), 'T'.repeat(10_000))], 8_192);
    expect(p.returnedRows).toHaveLength(1);
    expect(p.facts.rows[0].shown).toBe('summary');
    expect(utf8Length(formatSearchOutputText(p.value))).toBeGreaterThan(8_192);
  });
  test('A2 display facts: shown always, displayed bytes equal the serialized row line, Unicode and escapes included', () => {
    const rows = [row(0, 'alpha "q" 漢字😀\n' + 'x'.repeat(100)), row(1, 'alpha ' + long('alpha', 20_000))];
    const p = present(rows, 49_152);
    const lines = formatSearchOutputText(p.value).split('\n').slice(2, -2).map(l => l.replace(/,$/, ''));
    expect(p.facts.rows.map(r => r.shown)).toEqual(['full', 'passages']);
    expect(p.facts.rows.map(r => r.displayed_bytes)).toEqual(lines.map(l => Buffer.byteLength(l, 'utf8')));
    expect(p.facts.rows.map(r => r.content_bytes)).toEqual(rows.map(r => utf8Length(r.content)));
  });
  test('G-A5: presenter cost on long rows', () => {
    const rows = [...Array(10).keys()].map(i => row(i, 'alpha ' + long('alpha', 60_000)));
    const times: number[] = [];
    for (let k = 0; k < 20; k++) { const t0 = performance.now(); present(rows, 49_152); times.push(performance.now() - t0); }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.95) - 1]).toBeLessThan(50); // a 600 KB page of long rows; the gate's 5 ms is on G-A1 inputs
  });
});
