/**
 * CP-stm-114 production delivery, helper level (no database): what the native tool and the bridge hand to the presenter
 * and to A2 from the ranker's delivery container.
 *  - owlRenderingOf: the frozen window/lane selection plus the correct home's full parent and partial-entry facts.
 *  - presentSearchPage with the OWL option: lane rows follow the ranked rows, the ranked page is not shortened when that
 *    cannot buy room (CP-stm-120's lane funding by the lowest rows: cp120-lane-funding.test.ts), a lane row is delivered
 *    only when its ID, label and whole span fit, a partial window preview keeps its
 *    span, partial marker and fetch cue, the whole presentation-facts map (cited currency) is kept, and
 *    `space_metadata_unavailable` survives presentation.
 *  - owlDeliveryOf: selected vs delivered lane rows are read from the rendered output (project, ID and whole span).
 *  - the retired unconditional preference wording of the sams_search description.
 *
 *   bun run test -- tests/plugin/cp114-delivery.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { EntryPresentationFacts, OwlLaneParent, OwlLaneRowOut, OwlSinkOut } from '../../src/read/search.js';
import { OWL_LANE_LABEL, owlExactNeedle } from '../../src/read/search-owl.js';
import { citedCurrencyNoteClauses } from '../../src/read/cited-currency.js';
import { owlRenderingOf, presentSearchPage, type SearchPageOptions } from '../../src/plugin/search-page.js';
import { owlDeliveryOf } from '../../src/plugin/search-observations.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { READ_NOTE_CITED_CURRENCY, READ_PARTIAL_ROW_CUE } from '../../src/plugin/read-output-text.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import { createOpenCodeTools, SEARCH_RANKING_DESCRIPTION } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { SEARCH_PASSAGE_ROW_BYTES } from '../../src/constants.js';
import type { SearchOutput, SearchResult } from '../../src/types.js';

const row = (n: number, content = `ranked entry ${n} about ledger settlement`): SearchResult => ({
  entry_id: `p:${n}`, type: 'observation', section: null, title: `Ranked ${n}`, content, score: 1 - n / 100, highlight: '', project_id: 'p',
  confidence: 0.9, epistemic_status: 'asserted', staleness_days: 0, class: 'current', overlays: [],
});
const raw = (rows: ReturnType<typeof row>[], extra: Record<string, unknown> = {}): SearchOutput & Record<string, unknown> =>
  ({ results: rows, total_matches: rows.length, ...extra }) as never;
const laneRow = (n: number, over: Partial<OwlLaneRowOut> = {}): OwlLaneRowOut => ({
  entry_id: `p:${100 + n}`, project_id: 'p', title: `Holder ${n}`, summary: `Summary of holder ${n}`, modified_at: '2026-10-31T00:00:00.000Z',
  start: 2100 + n, end: 2400 + n, text: `late passage ${n} `.repeat(32).slice(0, 300), lambda: 0.41, z_tilde: 3.1, z_r: 3.3, z_l: 1.2, cos_eff: 0.45, best_piece: 2, pieces: 4, ...over,
});
const sink = (over: Partial<OwlSinkOut> = {}): OwlSinkOut =>
  ({ exact: 'none', page_windows: [], lane: [], lane_size: 2, N: 50, nulls: {} as never, counts: {}, ...over });
const options = (over: Partial<SearchPageOptions> = {}): SearchPageOptions =>
  ({ query: 'ledger', route: 'ranked', offset: 0, facts: new Map(), budget: 1_000_000, fullMax: 1_000_000, ...over });
const bytesOf = (value: object) => utf8Length(formatSearchOutputText(value));
const parentOf = (l: OwlLaneRowOut): OwlLaneParent => ({
  row: { ...row(101, `${'κ'.repeat(l.start)}${l.text} tail of full stored parent`), entry_id: l.entry_id,
    project_id: l.project_id, title: l.title, score: l.lambda },
  facts: { compact_summary: l.summary, summary_source: null },
  state: { epistemic_status: 'asserted', invalid_at: null },
});
const parentsOf = (value: OwlSinkOut) => {
  const homes = new Map<string, Map<string, OwlLaneParent>>();
  for (const l of value.lane) {
    let home = homes.get(l.project_id); if (!home) { home = new Map(); homes.set(l.project_id, home); }
    home.set(l.entry_id, parentOf(l));
  }
  return homes;
};
const renderingOf = (value?: OwlSinkOut | null) => owlRenderingOf(value, value ? parentsOf(value) : undefined);

describe('CP-114 delivery container → presenter options', () => {
  test('owlRenderingOf carries the frozen windowsOf / laneOf shape and the existing lane label', () => {
    const windows = [{ entry_id: 'p:1', project_id: 'p', kind: 'single', piece: 1, start: 10, end: 20 }];
    const value = sink({ page_windows: windows, lane: [laneRow(1)] }), parents = parentsOf(value);
    const rendering = owlRenderingOf(value, parents)!;
    expect(rendering.laneLabel).toBe(OWL_LANE_LABEL);
    expect([...rendering.passages!]).toEqual([['p:1', { start: 10, end: 20 }]]);
    expect(rendering.lane).toEqual([{ entry_id: 'p:101', project_id: 'p', title: 'Holder 1', summary: 'Summary of holder 1', start: 2101, end: 2401, text: laneRow(1).text,
      parent: parents.get('p')!.get('p:101')! }]);
    expect(renderingOf(undefined)).toBeUndefined();
    expect(renderingOf(null)).toBeUndefined();
  });

  test('a missing parent or the same ID under a different home never becomes a bare lane passage', () => {
    const value = sink({ lane: [laneRow(1)] });
    expect(() => owlRenderingOf(value, undefined)).toThrow('CP114 lane parent missing');
    const wrong = new Map([['other', new Map([['p:101', parentOf(laneRow(1))]])]]);
    expect(() => owlRenderingOf(value, wrong)).toThrow('CP114 lane parent missing');
    expect(owlRenderingOf(value, parentsOf(value))!.lane![0]!.parent.row.project_id).toBe('p');
  });
});

describe('CP-114 presenter with the OWL option', () => {
  const ranked = [row(1), row(2), row(3)];

  test('lane rows follow the ranked rows; the ranked rows, head, facts and returned rows are those of the page without a lane', () => {
    const base = presentSearchPage(raw(ranked), options());
    const withLane = presentSearchPage(raw(ranked), options({ owl: renderingOf(sink({ lane: [laneRow(1), laneRow(2)] })) }));
    const results = withLane.value.results as Record<string, unknown>[];
    expect(results.slice(0, 3)).toEqual(base.value.results as never);
    expect(results.slice(3).map(r => [r.lane, r.entry_id, r.project_id, r.span, r.passage])).toEqual([
      [OWL_LANE_LABEL, 'p:101', 'p', [2101, 2401], laneRow(1).text],
      [OWL_LANE_LABEL, 'p:102', 'p', [2102, 2402], laneRow(2).text],
    ]);
    const { results: _w, ...headWith } = withLane.value, { results: _b, ...headBase } = base.value;
    expect(headWith).toEqual(headBase); // the page line counts ranked rows only; the lane is outside total_matches and paging
    expect(withLane.facts).toEqual({ ...base.facts, displaced_for_lane: 0 }); // CP-stm-120: OWL pages report lane displacement
    expect(withLane.returnedRows).toEqual(base.returnedRows);
    expect(withLane.returnedLaneParents?.map(p => p.row.entry_id)).toEqual(['p:101', 'p:102']);
    expect(withLane.owl).toEqual({ lane_shown: 2, lane_omitted: 0, displaced_for_lane: 0 });
    expect(base.owl).toBeUndefined();
  });

  test('no room for the lane, even by stepping down the lowest rows (CP-stm-120): it is omitted and counted; the ranked page is unchanged', () => {
    const base = presentSearchPage(raw(ranked), options());
    const oneRow = presentSearchPage(raw(ranked), options({ owl: renderingOf(sink({ lane: [laneRow(1)] })) }));
    const rendering = renderingOf(sink({ lane: [laneRow(1), laneRow(2)] }));
    // the budget holds the ranked page plus exactly the first lane row
    const room = presentSearchPage(raw(ranked), options({ owl: rendering, budget: bytesOf(oneRow.value) }));
    expect(room.owl).toEqual({ lane_shown: 1, lane_omitted: 1, displaced_for_lane: 0 }); // these short rows cannot shrink
    expect(room.returnedLaneParents?.map(p => p.row.entry_id)).toEqual(['p:101']);
    expect((room.value.results as unknown[]).slice(0, 3)).toEqual(base.value.results as never);
    // the budget holds the ranked page and nothing more: every lane row is omitted and the value is the lane-free page
    const none = presentSearchPage(raw(ranked), options({ owl: rendering, budget: bytesOf(base.value) }));
    expect(none.owl).toEqual({ lane_shown: 0, lane_omitted: 2, displaced_for_lane: 0 });
    expect(none.value).toEqual(base.value);
    expect(none.returnedLaneParents).toBeUndefined();
    // the page facts record the budget they were measured against; every other fact is the lane-free page's
    expect({ ...none.facts, read_output_max_bytes: 0 }).toEqual({ ...base.facts, read_output_max_bytes: 0, displaced_for_lane: 0 });
  });

  test('lane and ranked partial entries carry the same lifecycle/advisory/citation/fetch facts, with a whole uncut lane span', () => {
    const l = laneRow(1, { text: '🙂'.repeat(170), end: 2101 + 340 }), value = sink({ lane: [l] });
    const parents = parentsOf(value), parent = parents.get('p')!.get(l.entry_id)!;
    parent.row.epistemic_status = 'superseded'; parent.row.invalid_at = '2026-10-30 12:00:00';
    parent.row.superseded_by = 'p:202'; parent.row.class = 'retired'; parent.row.overlays = [];
    parent.facts.summary_source = 'extractive';
    parent.facts.cited = { cited_not_current: [{ id: 'p:9', state: 'ruled_out', current_successor: null }] };
    const asRanked = presentSearchPage(raw([parent.row]), options({ fullMax: 1, facts: new Map([[l.entry_id, parent.facts]]) }));
    const withLane = presentSearchPage(raw(ranked), options({ owl: owlRenderingOf(value, parents) }));
    const rank = (asRanked.value.results as Record<string, unknown>[])[0]!, lane = (withLane.value.results as Record<string, unknown>[])[3]!;
    for (const key of ['type', 'section', 'confidence', 'epistemic_status', 'invalid_at', 'superseded_by', 'staleness_days', 'class', 'overlays',
      'cited_not_current', 'cited_currency_unverified', 'shown', 'content_bytes', 'full_text', 'summary', 'summary_source', 'opening']) {
      expect(lane[key]).toEqual(rank[key]);
    }
    expect(lane.span).toEqual([l.start, l.end]); expect(lane.passage).toBe(l.text);
    expect(lane).not.toHaveProperty('score'); expect(lane).not.toHaveProperty('scoring_breakdown');
    expect(withLane.returnedLaneParents).toEqual([parent]);
    expect(parent.row.content).not.toBe(l.text);
  });

  test('a ranked row whose winning window is not the head shows that span; a preview that cannot carry it says so and keeps the fetch cue', () => {
    const body = 'filler words '.repeat(1500); // 19.5 KB: a passages-form row at fullMax 500
    const longSpan = { start: 100, end: 100 + SEARCH_PASSAGE_ROW_BYTES + 400 }, shortSpan = { start: 300, end: 480 };
    const windows = [
      { entry_id: 'p:1', project_id: 'p', kind: 'single', piece: 2, ...longSpan },
      { entry_id: 'p:2', project_id: 'p', kind: 'pair', piece: 3, ...shortSpan },
    ];
    const page = presentSearchPage(raw([row(1, body), row(2, body), row(3, body)]), options({ fullMax: 500, owl: renderingOf(sink({ page_windows: windows })) }));
    const [a, b, c] = page.value.results as Record<string, any>[];
    expect(a).toMatchObject({ shown: 'passages', passage_span: [longSpan.start, longSpan.end], passage_partial: true, full_text: READ_PARTIAL_ROW_CUE });
    expect(a.passages[0].text.endsWith('…')).toBe(true);
    expect(utf8Length(a.passages[0].text)).toBeLessThanOrEqual(SEARCH_PASSAGE_ROW_BYTES);
    expect(b).toMatchObject({ shown: 'passages', passage_span: [shortSpan.start, shortSpan.end], full_text: READ_PARTIAL_ROW_CUE });
    expect(b.passages[0].text).toBe(body.slice(shortSpan.start, shortSpan.end));
    expect('passage_partial' in b).toBe(false); // whole span shown: no partial marker
    // confusable negative: a row without a recorded window keeps the ordinary query-word passages
    expect('passage_span' in c).toBe(false);
    expect(c.other_matches).toBeDefined();
  });

  test('the whole presentation-facts map is kept: cited currency reaches the row and the note; a stripped map loses it', () => {
    const cited: EntryPresentationFacts = { compact_summary: 'summary', summary_source: null,
      cited: { cited_not_current: [{ id: 'p:9', state: 'superseded', current_successor: 'p:10' }] } };
    const present = (facts: Map<string, EntryPresentationFacts>) => presentSearchPage(raw([row(1), row(2)]), options({ facts,
      noteClauses: rows => citedCurrencyNoteClauses(rows), owl: renderingOf(sink({ lane: [laneRow(1)] })) }));
    const whole = present(new Map([['p:1', cited]]));
    const first = (whole.value.results as Record<string, unknown>[])[0]!;
    expect(first.cited_not_current).toEqual(cited.cited!.cited_not_current);
    expect(whole.value.note).toBe(READ_NOTE_CITED_CURRENCY);
    // the frozen harness's builtFacts simplification keeps only the summary fields: the control must differ
    const stripped = present(new Map([['p:1', { compact_summary: cited.compact_summary, summary_source: cited.summary_source }]]));
    expect('cited_not_current' in (stripped.value.results as Record<string, unknown>[])[0]!).toBe(false);
    expect(stripped.value.note).toBeUndefined();
  });

  test('space_metadata_unavailable survives presentation and formatting; absent when the search did not report it', () => {
    const fault = [{ project_id: 'p', reason: 'unavailable' }];
    const page = presentSearchPage(raw([row(1)], { space_metadata_unavailable: fault }), options({ owl: renderingOf(sink()) }));
    expect(page.value.space_metadata_unavailable).toEqual(fault);
    expect(JSON.parse(formatSearchOutputText(page.value)).space_metadata_unavailable).toEqual(fault);
    expect('space_metadata_unavailable' in presentSearchPage(raw([row(1)]), options()).value).toBe(false);
  });
});

describe('CP-114 A2 delivery facts read from the rendered output', () => {
  const ranked = [row(1), row(2), row(3)];
  const render = (laneRows: OwlLaneRowOut[], budget?: number, windows: OwlSinkOut['page_windows'] = []) => {
    const owl = sink({ lane: laneRows, page_windows: windows, exact: 'fallthrough' });
    const page = presentSearchPage(raw(ranked), options({ owl: renderingOf(owl), ...(budget ? { budget } : {}) }));
    return { owl, page, delivery: owlDeliveryOf(owl, page.value.results as unknown[]) };
  };

  test('selected, delivered and omitted lane rows; lane positions and spans are the lane\'s own', () => {
    const lane = [laneRow(1), laneRow(2), laneRow(3)];
    const full = render(lane);
    expect(full.delivery).toMatchObject({ exact: 'fallthrough', lane: { size: 2, selected: 3, delivered: 3, omitted: 0 } });
    expect(full.delivery!.lane.rows.map(r => [r.canonical_id, r.target, r.lane_rank, r.span, r.delivered])).toEqual([
      ['p:101', 'p', 1, [2101, 2401], true], ['p:102', 'p', 2, [2102, 2402], true], ['p:103', 'p', 3, [2103, 2403], true]]);
    expect(full.delivery!.lane.rows[0]).toMatchObject({ score: 0.41, cos_eff: 0.45, piece: 2, pieces: 4 });
    // a budget holding the ranked rows and one lane row: the second and third are selected but not delivered
    const base = presentSearchPage(raw(ranked), options());
    const one = presentSearchPage(raw(ranked), options({ owl: renderingOf(sink({ lane: [laneRow(1)] })) }));
    const tight = render(lane, bytesOf(one.value));
    expect(base.value.results).toHaveLength(3);
    expect(tight.delivery!.lane).toMatchObject({ selected: 3, delivered: 1, omitted: 2 });
    expect(tight.delivery!.lane.rows.map(r => [r.lane_rank, r.delivered])).toEqual([[1, true], [2, false], [3, false]]);
  });

  test('delivery is counted by project, ID and the whole span of what was rendered, not by selection', () => {
    const owl = sink({ lane: [laneRow(1), laneRow(2)] });
    const rendered = (over: Record<string, unknown>[]) => [...ranked.map(r => ({ ...r })), ...over];
    const shown = (n: number, over: Record<string, unknown> = {}) => ({ lane: OWL_LANE_LABEL, entry_id: `p:${100 + n}`, project_id: 'p', title: 't', span: [2100 + n, 2400 + n], passage: 'x', ...over });
    expect(owlDeliveryOf(owl, rendered([shown(1), shown(2)]))!.lane.delivered).toBe(2);
    // confusable negatives: same entry ID in another project; same ID with a different span; an unlabelled row of the same ID
    expect(owlDeliveryOf(owl, rendered([shown(1, { project_id: 'other' }), shown(2)]))!.lane.rows.map(r => r.delivered)).toEqual([false, true]);
    expect(owlDeliveryOf(owl, rendered([shown(1, { span: [2101, 2400] }), shown(2)]))!.lane.rows.map(r => r.delivered)).toEqual([false, true]);
    expect(owlDeliveryOf(owl, rendered([{ entry_id: 'p:101', project_id: 'p' }, shown(2)]))!.lane.rows.map(r => r.delivered)).toEqual([false, true]);
    expect(owlDeliveryOf(owl, ranked)!.lane).toMatchObject({ selected: 2, delivered: 0, omitted: 2 });
  });

  test('page passages are positional over the ranked rows only; a null sink records nothing', () => {
    const body = 'filler words '.repeat(1500);
    const windows = [{ entry_id: 'p:2', project_id: 'p', kind: 'single', piece: 1, start: 50, end: 120 },
      { entry_id: 'p:3', project_id: 'p', kind: 'pair', piece: 2, start: 60, end: 60 + SEARCH_PASSAGE_ROW_BYTES + 10 }];
    const owl = sink({ page_windows: windows, lane: [laneRow(1)] });
    const page = presentSearchPage(raw([row(1, body), row(2, body), row(3, body)]), options({ fullMax: 500, owl: renderingOf(owl) }));
    const delivery = owlDeliveryOf(owl, page.value.results as unknown[])!;
    expect(delivery.pagePassages).toEqual([null, { span: [50, 120], partial: false }, { span: [60, 60 + SEARCH_PASSAGE_ROW_BYTES + 10], partial: true }]);
    expect(delivery.lane.delivered).toBe(1);
    expect(owlDeliveryOf(undefined, page.value.results as unknown[])).toBeNull();
    expect(owlDeliveryOf(null, [])).toBeNull();
  });
});

describe('CP-114 sams_search description', () => {
  const db = new Database(':memory:');
  const native = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
    projectPath: 'cp114-descriptions', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS }).sams_search.description as string;
  const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null }).find(tool => tool.name === 'sams_search')!.description;
  db.close();

  test('both surfaces carry one ranking sentence; the preference weighting is stated only as the earlier regime\'s', () => {
    for (const d of [native, bridge]) {
      expect(d).toContain(SEARCH_RANKING_DESCRIPTION);
      expect(d).not.toContain('ranked by meaning similarity, weighted query-term coverage and entry type, confidence and status.');
    }
    const sentences = SEARCH_RANKING_DESCRIPTION.split('. ');
    expect(sentences).toHaveLength(3);
    const preference = sentences.filter(s => s.includes('entry type, confidence and status'));
    expect(preference).toHaveLength(1);
    expect(preference[0]).toMatch(/^Otherwise the earlier ranking can apply: /); // the only place the preference product is named
    expect(sentences[0]).not.toMatch(/confidence|status|entry type/);
    expect(sentences[1]).not.toMatch(/confidence|status|entry type/);
  });

  test('later-passage rows and literal routing are described by what the output and the router show, scoped to the regime that has them', () => {
    // the OWL window / lead distinction: words together in one passage; meaning of the opening
    expect(SEARCH_RANKING_DESCRIPTION).toContain('query words found together in one passage and by meaning similarity of the entry\'s opening');
    // the gate precedes the behaviors it governs
    const gate = SEARCH_RANKING_DESCRIPTION.indexOf('With the current embedding model,');
    expect(gate).toBeGreaterThan(0);
    expect(SEARCH_RANKING_DESCRIPTION.indexOf('`lane`')).toBeGreaterThan(gate);
    expect(SEARCH_RANKING_DESCRIPTION.indexOf('CP identifier')).toBeGreaterThan(gate);
    expect(SEARCH_RANKING_DESCRIPTION).toContain('a long entry that matched in a later passage can follow the ranked rows as an unranked `lane` row');
    expect(SEARCH_RANKING_DESCRIPTION).toContain('only one hyphenated CP identifier or one double-quoted phrase returns only the entries containing it, else is ranked as above');
    // CP-109: the entry-ID route and the citing-entry limit are other sentences, untouched; the new literal route is not an entry-ID route
    expect(SEARCH_RANKING_DESCRIPTION).not.toContain('entry ID');
    for (const d of [native, bridge]) {
      expect(d).toContain('A query that is exactly one entry ID (name:number or UUID:number) returns that entry alone');
      expect(d).toContain('A successful ID lookup returns no entries that cite the ID');
    }
  });

  test('literal CP wording distinguishes the router\'s hyphenated identifiers from bare CP tokens', () => {
    expect(SEARCH_RANKING_DESCRIPTION).toContain('one hyphenated CP identifier');
    for (const query of ['CP-114', 'CP-stm-114']) expect(owlExactNeedle(query)?.kind).toBe('cp');
    for (const query of ['CP114', 'CP045', 'CP-stm-114 discussion']) expect(owlExactNeedle(query)).toBeNull();
  });

  test('both surfaces describe request-wide ranking rather than each home\'s local selection', () => {
    for (const description of [native, bridge]) {
      expect(description).toContain('Query ranking is selected for the whole request, and results are merged by score;');
      expect(description).not.toContain('ranked as it ranks its own entries');
    }
  });
});
