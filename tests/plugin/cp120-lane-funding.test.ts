/**
 * CP-stm-120 M1: lane-funded tail displacement in the search presenter (no database).
 * Author: Partner-Opus (ses_e5fe16f8affeDudFhH2t2B66Za) 2026-11-03T02:10-06:00
 *
 * When CP-stm-114's ranked-first fit leaves OWL lane rows out, the presenter tries to deliver more of them: those lane rows
 * show a 600-byte opening of their span and no entry summary (session 3's lean ruling, 2026-11-03), and only the k lowest
 * ranked rows (k = lane rows tried) step down. Properties:
 *  - ranked identity: rows, order, count and every row above the lowest k are the lane-free page's; no row is deferred;
 *  - lane rows: a funded page keeps every lane row the try-each fit delivered and adds the highest-ranked others, in lane order;
 *    each keeps its whole span coordinates;
 *  - monotonic: the page never delivers fewer lane rows than the ranked-first try-each fit, and when funding cannot
 *    deliver more, the output IS that fit's output (reference re-implemented here from the lane-free page);
 *  - budget: the output fits read_output_max_bytes; each step makes its row smaller; facts count and mark the stepped rows;
 *  - A2: a delivered excerpt lane row is recorded delivered with form 'excerpt'; a lane ID inside a ranked row is not a lane row.
 *
 *   bun run test -- tests/plugin/cp120-lane-funding.test.ts
 */
import { describe, expect, test } from 'bun:test';
import type { OwlLaneParent, OwlSinkOut } from '../../src/read/search.js';
import { presentSearchPage, type OwlPageRendering, type SearchPageOptions } from '../../src/plugin/search-page.js';
import { owlDeliveryOf } from '../../src/plugin/search-observations.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import { READ_PARTIAL_ROW_CUE } from '../../src/plugin/read-output-text.js';
import { READ_OUTPUT_MAX_LINES, SEARCH_LANE_EXCERPT_BYTES } from '../../src/constants.js';
import type { SearchOutput, SearchResult } from '../../src/types.js';

const words = (seed: number, bytes: number) => {
  let out = '', i = seed;
  while (out.length < bytes) { i = (i * 1103515245 + 12345) % 2147483648; out += `w${i % 997} `; }
  return out.slice(0, bytes);
};
const ranked = (n: number, bytes: number): SearchResult => ({
  entry_id: `p:${n}`, type: 'observation', section: null, title: `Ranked ${n}`, content: `ledger ${words(n, bytes)}`, score: 1 - n / 100,
  highlight: '', project_id: 'p', confidence: 0.9, epistemic_status: 'asserted', staleness_days: 0, class: 'current', overlays: [],
} as unknown as SearchResult);
const raw = (rows: SearchResult[]): SearchOutput & Record<string, unknown> => ({ results: rows, total_matches: rows.length }) as never;
interface Lane { id: number; spanBytes: number; summary?: string | null }
function rendering(lanes: readonly Lane[]): OwlPageRendering {
  return {
    laneLabel: 'Also matched in a later passage (not in the ranked list)',
    lane: lanes.map(l => {
      const content = `${words(500 + l.id, 3000)}${words(900 + l.id, l.spanBytes)}${words(700 + l.id, 400)}`;
      const start = 3000, end = 3000 + l.spanBytes;
      const parent: OwlLaneParent = {
        row: { ...ranked(100 + l.id, 10), entry_id: `p:${100 + l.id}`, content, title: `Holder ${l.id}` },
        facts: { compact_summary: l.summary === undefined ? `Summary of holder ${l.id}` : l.summary, summary_source: null },
        state: { epistemic_status: 'asserted', invalid_at: null },
      };
      return { entry_id: `p:${100 + l.id}`, project_id: 'p', title: `Holder ${l.id}`, summary: null, start, end, text: content.slice(start, end), parent };
    }),
  };
}
const opts = (budget: number, over: Partial<SearchPageOptions> = {}): SearchPageOptions =>
  ({ query: 'ledger', route: 'ranked', offset: 0, facts: new Map(), budget, fullMax: 16384, ...over });
const bytesOf = (value: object) => utf8Length(formatSearchOutputText(value));
type Row = Record<string, unknown>;

/** CP-stm-114's ranked-first try-each fit, rebuilt from the lane-free page and whole lane rows (the reference). */
function tryEach(rows: SearchResult[], lanes: OwlPageRendering, budget: number): { value: Row; shown: number; ids: Set<unknown> } {
  const plain = presentSearchPage(raw(rows), opts(budget)).value;
  const whole = presentSearchPage(raw(rows), opts(10_000_000, { owl: lanes })).value.results as Row[];
  const laneRows = whole.slice(rows.length); // every lane row whole (nothing to fund at this budget)
  const ranked = plain.results as Row[], shown: Row[] = [];
  for (const row of laneRows) {
    const trial = { ...plain, results: [...ranked, ...shown, row] };
    if (bytesOf(trial) <= budget && ranked.length + shown.length + 1 + 4 <= READ_OUTPUT_MAX_LINES) shown.push(row);
  }
  return { value: shown.length ? { ...plain, results: [...ranked, ...shown] } : plain, shown: shown.length, ids: new Set(shown.map(r => r.entry_id)) };
}

/** Every M1 invariant at one budget; returns the outcome class for coverage accounting. */
function check(rows: SearchResult[], lanes: OwlPageRendering, budget: number): string {
  const page = presentSearchPage(raw(rows), opts(budget, { owl: lanes }));
  const plain = presentSearchPage(raw(rows), opts(budget));
  const reference = tryEach(rows, lanes, budget);
  const out = page.value.results as Row[], base = plain.value.results as Row[];
  const n = base.length, shown = page.owl!.lane_shown, laneOut = out.slice(n);
  // ranked identity: same rows, order and count; returned rows unchanged; nothing deferred by funding
  expect(out.slice(0, n).map(r => r.entry_id)).toEqual(base.map(r => r.entry_id));
  expect(page.returnedRows.map(r => r.entry_id)).toEqual(plain.returnedRows.map(r => r.entry_id));
  expect(page.facts.deferred_to_next_page).toBe(plain.facts.deferred_to_next_page);
  expect(laneOut.every(r => typeof r.lane === 'string')).toBe(true);
  expect(page.owl!.lane_omitted).toBe(lanes.lane!.length - shown);
  expect(bytesOf(page.value)).toBeLessThanOrEqual(budget);
  // monotonic: never fewer lane rows than the try-each fit
  expect(shown).toBeGreaterThanOrEqual(reference.shown);
  const changed = base.map((row, i) => JSON.stringify(row) !== JSON.stringify(out[i])).map((c, i) => c ? i : -1).filter(i => i >= 0);
  expect(page.owl!.displaced_for_lane).toBe(changed.length);
  expect(page.facts.displaced_for_lane).toBe(changed.length);
  if (shown === reference.shown) {
    // funding could not deliver more: the output is the ranked-first fit's, byte for byte
    expect(formatSearchOutputText(page.value)).toBe(formatSearchOutputText(reference.value));
    return shown === lanes.lane!.length ? 'all-fit' : reference.shown > 0 ? 'fallback-kept' : 'none';
  }
  // funded: every lane row the try-each fit delivered plus the highest-ranked others, in lane order; each an excerpt of
  // at most 600 bytes with its whole span
  let extra = shown - reference.shown;
  const expected = lanes.lane!.filter(l => reference.ids.has(l.entry_id) || (extra > 0 && extra-- > 0));
  expect(laneOut.map(r => r.entry_id)).toEqual(expected.map(l => l.entry_id));
  laneOut.forEach((r, k) => {
    const l = expected[k]!;
    expect(r.span).toEqual([l.start, l.end]);
    expect(utf8Length(r.passage as string)).toBeLessThanOrEqual(SEARCH_LANE_EXCERPT_BYTES);
    if (utf8Length(l.text) > SEARCH_LANE_EXCERPT_BYTES) expect(r.passage_partial).toBe(true);
    else expect([r.passage, r.passage_partial]).toEqual([l.text, undefined]);
    // lean form: a funded lane row carries its title, span and passage, never the entry summary or opening
    expect(['summary', 'summary_source', 'opening'].filter(k => k in r)).toEqual([]);
    expect([r.title, r.full_text]).toEqual([l.title, READ_PARTIAL_ROW_CUE]);
  });
  // only the lowest `shown` ranked rows changed, each to a smaller form, and exactly those rows are marked for A2
  for (const i of changed) {
    expect(i).toBeGreaterThanOrEqual(n - shown);
    expect(utf8Length(JSON.stringify(out[i]))).toBeLessThan(utf8Length(JSON.stringify(base[i])));
    expect(page.facts.rows[i]!.shown).toBe(out[i]!.shown as never);
  }
  expect(page.facts.rows.map((r, i) => r.displaced_for_lane === true ? i : -1).filter(i => i >= 0)).toEqual(changed);
  return `funded-${shown}${reference.shown ? '-over-' + reference.shown : ''}`;
}

describe('CP-stm-120 M1 lane funding', () => {
  test('sweep: every invariant at every budget, across all-fit, funded (3, 2, 1 lanes) and fallback outcomes', () => {
    const seen = new Map<string, number>();
    const tally = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);
    // A: fifteen ~2.9 KB rows, three 1.5 KB spans (a 15-row state-manager page and its three lane rows)
    const big = Array.from({ length: 15 }, (_, i) => ranked(i + 1, 2900));
    const three = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }, { id: 3, spanBytes: 1500 }]);
    const base = bytesOf(presentSearchPage(raw(big), opts(10_000_000)).value);
    for (let b = base - 2000; b <= base + 6000; b += 97) if (b >= 8192) tally(check(big, three, b));
    // B: the third-lowest row cannot shrink, so three lanes cannot be funded where two can
    const mixed = big.map((r, i) => i === 12 ? ranked(13, 20) : r);
    const baseB = bytesOf(presentSearchPage(raw(mixed), opts(10_000_000)).value);
    for (let b = baseB - 1000; b <= baseB + 4000; b += 53) tally(check(mixed, three, b));
    // C: a short third lane fits whole where the long ones do not; rows that cannot shrink keep the try-each output
    const tiny = Array.from({ length: 12 }, (_, i) => ranked(i + 1, 20));
    const shortThird = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }, { id: 3, spanBytes: 100 }]);
    const baseC = bytesOf(presentSearchPage(raw(tiny), opts(10_000_000)).value);
    for (let b = baseC; b <= baseC + 4000; b += 61) tally(check(tiny, shortThird, b));
    // D: a ten-row page and two lanes (ordinary working-agent width)
    const ten = Array.from({ length: 10 }, (_, i) => ranked(i + 1, 4200));
    const two = rendering([{ id: 1, spanBytes: 2400 }, { id: 2, spanBytes: 900, summary: null }]);
    const baseD = bytesOf(presentSearchPage(raw(ten), opts(10_000_000)).value);
    for (let b = baseD - 3000; b <= baseD + 4000; b += 89) if (b >= 8192) tally(check(ten, two, b));
    // E: only the lowest row can shrink (by about a kilobyte): one lane can be funded where two cannot
    const oneShrinks = [...Array.from({ length: 9 }, (_, i) => ranked(i + 1, 20)), ranked(10, 1400)];
    const twoLong = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }]);
    const baseE = bytesOf(presentSearchPage(raw(oneShrinks), opts(10_000_000)).value);
    for (let b = baseE; b <= baseE + 2500; b += 41) tally(check(oneShrinks, twoLong, b));
    // the fixtures must actually reach every outcome class, or the sweep proves less than it claims
    const keys = [...seen.keys()];
    for (const needed of ['all-fit', 'none', 'fallback-kept', 'funded-3', 'funded-2', 'funded-1'])
      expect(keys.some(k => k === needed || k.startsWith(`${needed}-`))).toBe(true);
    expect(keys.some(k => k.includes('-over-'))).toBe(true); // funding beat a non-zero try-each fit
  });

  test('a funded page: ranks above the lowest k are untouched, the page line and paging are unchanged, the note reports partial rows', () => {
    const big = Array.from({ length: 15 }, (_, i) => ranked(i + 1, 2900));
    const three = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }, { id: 3, spanBytes: 1500 }]);
    const budget = bytesOf(presentSearchPage(raw(big), opts(10_000_000)).value) + 50; // all fifteen whole, no whole lane fits
    const page = presentSearchPage(raw(big), opts(budget, { owl: three }));
    const plain = presentSearchPage(raw(big), opts(budget));
    expect(page.owl).toMatchObject({ lane_shown: 3, lane_omitted: 0 });
    expect(page.owl!.displaced_for_lane).toBeGreaterThan(0);
    expect(page.owl!.displaced_for_lane).toBeLessThanOrEqual(3);
    const out = page.value.results as Row[];
    expect(out.slice(0, 12)).toEqual((plain.value.results as Row[]).slice(0, 12));
    expect([page.value.page, page.value.next_offset, page.value.total_matches]).toEqual([plain.value.page, plain.value.next_offset, plain.value.total_matches]);
    expect(plain.value.note).toBeUndefined(); // every ranked row whole
    expect(typeof page.value.note).toBe('string'); // a stepped-down row is partial, so the page says so
    expect(page.returnedLaneParents!.map(p => p.row.entry_id)).toEqual(['p:101', 'p:102', 'p:103']);
  });

  test('lean form is funding-only: a lane row that fits whole keeps the entry summary; the same row funded drops it', () => {
    const big = Array.from({ length: 15 }, (_, i) => ranked(i + 1, 2900));
    const three = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }, { id: 3, spanBytes: 1500 }]);
    const roomy = (presentSearchPage(raw(big), opts(10_000_000, { owl: three })).value.results as Row[]).slice(15);
    expect(roomy.map(r => r.summary)).toEqual(['Summary of holder 1', 'Summary of holder 2', 'Summary of holder 3']); // confusable control
    const tight = presentSearchPage(raw(big), opts(bytesOf(presentSearchPage(raw(big), opts(10_000_000)).value) + 50, { owl: three }));
    const funded = (tight.value.results as Row[]).slice(15);
    expect(funded.map(r => ['summary' in r, r.passage_partial, r.title])).toEqual([[false, true, 'Holder 1'], [false, true, 'Holder 2'], [false, true, 'Holder 3']]);
    // the saved summary is what funds the page: every funded lane row is smaller than its whole-span twin by more than the summary
    funded.forEach((r, k) => expect(utf8Length(JSON.stringify(roomy[k])) - utf8Length(JSON.stringify(r))).toBeGreaterThan(utf8Length(`Summary of holder ${k + 1}`)));
  });

  test('step priority follows the ranked fitter: every full-to-passages step among the k lowest precedes any step to summary', () => {
    // Audit r1 F2: rows [full, passages] with two lanes. The higher full row shortens before the lowest row goes to summary.
    const rows = [ranked(1, 4900), ranked(2, 20_000)];
    const two = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }]);
    const whole = presentSearchPage(raw(rows), opts(10_000_000));
    expect(whole.facts.rows.map(r => r.shown)).toEqual(['full', 'passages']);
    const base = bytesOf(whole.value);
    let higherFirst = 0, summaryAfterPassages = 0;
    for (let b = base - 3000; b < base + 4000; b += 10) {
      const page = presentSearchPage(raw(rows), opts(b, { owl: two }));
      const [top, low] = page.facts.rows;
      if (low.shown === 'summary' && low.displaced_for_lane) { expect(top.shown).not.toBe('full'); summaryAfterPassages++; }
      if (top.displaced_for_lane && !low.displaced_for_lane) higherFirst++;
    }
    expect(higherFirst).toBeGreaterThan(0); // the discriminating case: a row-first order would step the lowest row instead
    expect(summaryAfterPassages).toBeGreaterThan(0); // and the summary step is reached once no full row remains
  });

  test('A2: a funded excerpt is recorded delivered with form excerpt; a whole span with form span; a lane ID in a ranked row is not a lane row', () => {
    const big = Array.from({ length: 15 }, (_, i) => ranked(i + 1, 2900));
    const lanes = rendering([{ id: 1, spanBytes: 1500 }, { id: 2, spanBytes: 1500 }, { id: 3, spanBytes: 1500 }]);
    const sink = (lane: OwlPageRendering['lane']): OwlSinkOut => ({ exact: 'none', page_windows: [], lane_size: 3, N: 40, nulls: {} as never, counts: {},
      lane: lane!.map((l, i) => ({ entry_id: l.entry_id, project_id: 'p', title: l.title, summary: null, modified_at: '2026-11-03T00:00:00.000Z',
        start: l.start, end: l.end, text: l.text, lambda: 0.4 - i / 100, z_tilde: 3, z_r: 3, z_l: 1, cos_eff: 0.4, best_piece: 1, pieces: 2 })) });
    const funded = presentSearchPage(raw(big), opts(bytesOf(presentSearchPage(raw(big), opts(10_000_000)).value) + 50, { owl: lanes }));
    const a2 = owlDeliveryOf(sink(lanes.lane), funded.value.results as unknown[])!;
    expect(a2.lane).toMatchObject({ selected: 3, delivered: 3, omitted: 0 });
    expect(a2.lane.rows.map(r => [r.delivered, r.form])).toEqual([[true, 'excerpt'], [true, 'excerpt'], [true, 'excerpt']]);
    const roomy = presentSearchPage(raw(big), opts(10_000_000, { owl: lanes }));
    expect(owlDeliveryOf(sink(lanes.lane), roomy.value.results as unknown[])!.lane.rows.map(r => r.form)).toEqual(['span', 'span', 'span']);
    // confusable negative: the holder's ID and span text inside a ranked row, with no lane row, is not a delivery
    const decoy = [...(presentSearchPage(raw(big), opts(10_000_000)).value.results as Row[])];
    decoy[0] = { ...decoy[0], content: `see ${lanes.lane![0]!.entry_id} ${lanes.lane![0]!.text}`, span: [lanes.lane![0]!.start, lanes.lane![0]!.end] };
    const none = owlDeliveryOf(sink(lanes.lane), decoy)!;
    expect(none.lane).toMatchObject({ delivered: 0, omitted: 3 });
    expect(none.lane.rows.every(r => r.form === undefined)).toBe(true);
  });

  test('without the OWL option the page is unchanged and reports no lane displacement', () => {
    const rows = Array.from({ length: 15 }, (_, i) => ranked(i + 1, 2900));
    const page = presentSearchPage(raw(rows), opts(30_000));
    expect(page.owl).toBeUndefined();
    expect('displaced_for_lane' in page.facts).toBe(false);
  });
});
