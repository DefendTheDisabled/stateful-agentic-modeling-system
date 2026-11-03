/**
 * CP-stm-114 OWL (test build): the pure contract of search-owl.ts and the presenter's lane rendering (search-page.ts).
 * Identifier tokens, header admission (positive and confusable negative), exact route, cmZ holders, the prior clamp,
 * the zero-spread sigma guard, window tie-breaks, delivery counting and partial regimes.
 * Author: Associate-Opus (CP-114 build stream A, ses_e7a4f5caeffenVWT5xlssrDCTD) 2026-10-28
 */
import { describe, expect, test } from 'bun:test';
import {
  OWL_ALL_ON, owlAblate, owlCoverage, owlEntryModel, owlExactNeedle, owlIdf, owlJoinedTokens, owlLaneCandidates, owlLaneSize, owlNulls, owlOwnIdTokens,
  owlPrior, owlQueryTerms, owlScoreCall, owlState, owlZStar, type OwlEntryText, type OwlParams, type OwlRowInput,
} from '../../src/read/search-owl';
import { queryTerms } from '../../src/read/search-coverage';
import { cmZ } from '../../src/read/search-meaning';
import { evidenceTie } from '../../src/read/search-experiment';
import { presentSearchPage } from '../../src/plugin/search-page';
import { formatSearchOutputText } from '../../src/plugin/search-output';
import type { SearchResult } from '../../src/types';

const P: OwlParams = { lambda: 0.135, c0: 0.15, wP: 1, sigmaFloor: null, t: 0.38, reference: { mu: 0.36, sigma: 0.0575 }, switches: OWL_ALL_ON };
const text = (n: number, over: Partial<OwlEntryText> = {}): OwlEntryText => ({ entry_id: `u-1:${n}`, title: null, summary: null, subject: null, section: null,
  tags: null, triggers: null, content: '', ...over });
function lcg(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const filler = (r: () => number, words: number) => Array.from({ length: words }, () => `w${Math.floor(r() * 5000)}`).join(' ');
function row(t: OwlEntryText, over: Partial<OwlRowInput> = {}): OwlRowInput {
  return { text: t, model: owlEntryModel(t, 'proj'), modifiedAt: '2026-10-01 00:00:00', lead: null, pieces: null, product: 1, keyword: false, trigger: false, ...over };
}
function call(rows: OwlRowInput[], query: string, over: Partial<Parameters<typeof owlScoreCall>[0]> = {}) {
  const terms = owlQueryTerms(query, (over.params ?? P).switches.idTokens);
  return owlScoreCall({ params: P, query, rows, idf: owlIdf(terms, rows.map(r => r.model)), meaning: true, pageEnd: 10, laneSize: 2, tie: evidenceTie, ...over });
}

describe('CP114 OWL identifier tokens', () => {
  test('each form is recognised before punctuation stripping; parts stay on the ordinary path', () => {
    expect(queryTerms('CP-114')).toEqual(['cp', '114']);
    expect(owlQueryTerms('CP-114', true)).toEqual(['cp', '114', 'cp#114']);
    expect(owlJoinedTokens('CP045 and CP-ocp-045')).toEqual(['cp#45', 'cp#ocp#45']);
    expect(owlJoinedTokens('CP-stm-074')).toEqual(['cp#74', 'cp#stm#74']);
    expect(owlJoinedTokens('see state-model:1628 and :1628')).toEqual(['id#state-model#1628', 'id#1628']);
    expect(owlJoinedTokens('v0.2, 1.5.3 and b11811')).toEqual(['ver#0.2', 'ver#1.5.3', 'ver#b11811']);
    expect(owlJoinedTokens('the content_filter flag')).toEqual(['content_filter']);
  });
  test('bare integers are not IDs; no partial-word matches', () => {
    expect(owlJoinedTokens('entry 1628 in 2026')).toEqual([]);
    // R-7 (owner): short B-labels are not build numbers
    expect(owlJoinedTokens('B2 and b3 and B123')).toEqual([]);
    expect(owlJoinedTokens('XCP-114 cpu-114 CP-114a')).toEqual([]);
    expect(owlQueryTerms('1628 decisions', true)).toEqual(queryTerms('1628 decisions'));
  });
  test('joined tokens are opaque and unstemmed; the ablation drops them from the query only', () => {
    expect(owlJoinedTokens('Running_Tests')).toEqual(['running_tests']);
    expect(owlQueryTerms('CP-114 notes', false)).toEqual(queryTerms('CP-114 notes'));
  });
  test("an entry's own ID uses the entry_id suffix, never a row id", () => {
    expect(owlOwnIdTokens('State-Model', 'ce01-uuid:1467')).toEqual(['id#state-model#1467', 'id#1467']);
    const m = owlEntryModel(text(77, { content: 'nothing numeric here' }), 'anthropic-oauth');
    expect(m.header.has('id#anthropic-oauth#77')).toBe(true);
    expect(m.header.has('id#77')).toBe(true);
  });
});

describe('CP114 OWL header admission', () => {
  const r = lcg(3);
  const base = Array.from({ length: 30 }, (_, i) => row(text(100 + i, { title: `note ${i}`, content: filler(r, 40) })));
  test('positive: a row matching only in its summary is admitted (no lead, keyword or trigger)', () => {
    const rows = [...base, row(text(1, { title: 'unrelated title', summary: 'Covers the quokka census', content: filler(r, 30) }))];
    const out = call(rows, 'quokka census', { meaning: false });
    const s = out.scores[rows.length - 1]!;
    expect(s.viaHeader).toBe(true);
    expect(s.admitted).toBe(true);
    expect(out.order).toContain(rows.length - 1);
    expect(owlScoreCall({ params: owlAblate(P, 'no-header-admission'), query: 'quokka census', rows, idf: out.state.terms.length ? owlIdf(out.state.terms, rows.map(x => x.model)) : { n: 0, df: new Map() },
      meaning: false, pageEnd: 10, laneSize: 2, tie: evidenceTie }).scores[rows.length - 1]!.admitted).toBe(false);
  });
  test('confusable negative: a term shared by an unrelated summary does not outrank its owners', () => {
    const owners = [row(text(2, { title: 'Quokka census method', content: `The quokka census method counts quokka groups. ${filler(r, 30)}` }), { keyword: true }),
      row(text(3, { title: 'Census of quokka colonies', content: `quokka census results ${filler(r, 30)}` }), { keyword: true })];
    const stranger = row(text(4, { title: 'Budget review', summary: 'Mentions a census in passing', content: filler(r, 40) }));
    const rows = [...base, ...owners, stranger];
    const out = call(rows, 'quokka census', { meaning: false });
    const pos = (i: number) => out.order.indexOf(i);
    expect(out.scores[rows.length - 1]!.admitted).toBe(true);
    expect(pos(rows.length - 1)).toBeGreaterThan(pos(rows.length - 2));
    expect(pos(rows.length - 1)).toBeGreaterThan(pos(rows.length - 3));
  });
});

describe('CP114 OWL exact route', () => {
  test('covered syntax only: a whole CP identifier or one double-quoted literal', () => {
    expect(owlExactNeedle('CP-114')?.kind).toBe('cp');
    expect(owlExactNeedle(' cp-stm-074 ')?.kind).toBe('cp');
    expect(owlExactNeedle('"late  passage lane"')?.kind).toBe('literal');
    expect(owlExactNeedle('what did CP-114 decide')).toBeNull();
    expect(owlExactNeedle('CP114')).toBeNull();
    expect(owlExactNeedle('state-model:1628')).toBeNull();
  });
  const rows = [
    row(text(9, { title: 'Other', content: 'mentions CP-114 in the body twice CP-114' })),
    row(text(5, { title: 'Other too', content: 'mentions CP-114 once' })),
    row(text(12, { title: 'CP-114 design', content: 'design text' })),
    row(text(8, { title: 'Plan', summary: 'Covers cp-114 scope', content: 'scope' })),
    row(text(7, { title: 'CP-1145 is different', content: 'XCP-114 not a match' })),
  ];
  test('header matches first, then body; within each by W, then entry ID ascending; no lane', () => {
    const out = call(rows, 'CP-114');
    expect(out.exact).toBe('exact');
    expect(out.order.slice(0, 2).sort()).toEqual([2, 3]);
    expect(out.order.slice(2)).not.toContain(4);
    expect(out.order.length).toBe(4);
    const W = (i: number) => out.scores[i]!.W;
    const [a, b] = out.order.slice(0, 2);
    expect(W(a!) > W(b!) || (W(a!) === W(b!) && Number(rows[a!]!.text.entry_id.split(':')[1]) < Number(rows[b!]!.text.entry_id.split(':')[1]))).toBe(true);
    expect(out.lane).toEqual([]);
  });
  test('the literal form, whitespace-normalised and boundary-respecting', () => {
    const lit = [row(text(1, { content: 'the late\n passage   lane here' })), row(text(2, { content: 'thelate passage lane' })), row(text(3, { content: 'nothing' }))];
    const out = call(lit, '"late passage lane"');
    expect(out.order).toEqual([0]);
  });
  test('no exact match falls through to the ordinary path (recorded); the ablation never takes the route', () => {
    const out = call(rows, 'CP-999', { meaning: false });
    expect(out.exact).toBe('fallthrough');
    expect(owlScoreCall({ params: owlAblate(P, 'no-exact-route'), query: 'CP-114', rows, idf: owlIdf(owlQueryTerms('CP-114', true), rows.map(x => x.model)),
      meaning: false, pageEnd: 10, laneSize: 2, tie: evidenceTie }).exact).toBe('none');
  });
  // R-3 check (i), session 3's R1 answer: the exact route keeps body matches after header matches, ordered by W, then ID.
  test('body matches are kept after the header group, by W, then entry ID ascending', () => {
    const out = call(rows, 'CP-114');
    expect(out.order.slice(2).sort()).toEqual([0, 1]);
    const W = (i: number) => out.scores[i]!.W, id = (i: number) => Number(rows[i]!.text.entry_id.split(':')[1]);
    for (const [a, b] of [[out.order[0]!, out.order[1]!], [out.order[2]!, out.order[3]!]]) expect(W(a) > W(b) || (W(a) === W(b) && id(a) < id(b))).toBe(true);
    expect([...out.order].map(i => out.groups![i])).toEqual([1, 1, 2, 2]);
  });
  // R-3 check (ii): a covered query with no exact match takes the whole ordinary path (page and lane), so an identifier or
  // literal that is described but never written verbatim is still found.
  test('zero exact matches: the ordinary page and lane, identical to the route switched off; a described target is found', () => {
    const r = lcg(11);
    const pool = Array.from({ length: 20 }, (_, i) => row(text(200 + i, { title: `note ${i}`, content: filler(r, 40) })));
    for (const [query, describer] of [
      ['CP-999', row(text(30, { title: 'Proposal 999', content: `The CP series proposal numbered 999 changes the page rule. ${filler(r, 30)}` }), { keyword: true })],
      ['"late passage lane"', row(text(31, { title: 'Holder lane', content: `A lane for passages that come late in long entries. ${filler(r, 30)}` }), { keyword: true })],
    ] as const) {
      const rs = [...pool, describer];
      const on = call(rs, query), off = call(rs, query, { params: owlAblate(P, 'no-exact-route') });
      expect(on.exact).toBe('fallthrough');
      expect(off.exact).toBe('none');
      expect(on.order).toEqual(off.order);
      expect(on.lane.map(c => c.index)).toEqual(off.lane.map(c => c.index));
      expect(on.order).toContain(rs.length - 1);
    }
  });
});

describe('CP114 OWL prior, nulls and windows', () => {
  test('the prior is clamped to [-0.3, +0.1] z units; pi <= 0 reads the floor', () => {
    expect(owlZStar(5)).toBeCloseTo(1.6448536, 5);
    expect(owlPrior(0.025, owlZStar(100)).P).toBe(-0.3);
    expect(owlPrior(1, owlZStar(100)).P).toBe(0);
    expect(owlPrior(1e6, owlZStar(100)).P).toBe(0.1);
    expect(owlPrior(0, owlZStar(100))).toEqual({ lnpi: null, P: -0.3 });
    const p = owlPrior(0.8, owlZStar(400));
    expect(p.P).toBeCloseTo(Math.log(0.8) / owlZStar(400), 12);
  });
  test('zero-spread sigma: a one-lead call blends toward sigma_ref and stays finite', () => {
    const n = owlNulls([{ leadCosine: 0.5, pieceCosines: null }], P.reference);
    expect(n.lead).toBe('blended');
    const st = owlState(P, 'x', { n: 1, df: new Map() }, n, 1, true);
    expect(st.sigmaL).toBeCloseTo(0.99 * P.reference.sigma, 12);
    const out = call([row(text(1, { content: 'x' }), { lead: 0.5 })], 'x');
    expect(Number.isFinite(out.scores[0]!.S)).toBe(true);
    const floored = owlState({ ...P, sigmaFloor: 0.5 }, 'x', { n: 1, df: new Map() }, { ...n, sigma_lead: 0.001 }, 1, true);
    expect(floored.sigmaL).toBe(0.5 * P.reference.sigma);
  });
  test('window ties go to the head, then the lowest starting piece (single before pair at the same k)', () => {
    const r = lcg(9);
    const big = (w: string) => `${w} ${filler(r, 330)}`;
    const content = [big('alpha'), big('beta'), big('alpha beta'), big('gamma')].join('\n\n');
    const m = owlEntryModel(text(1, { content }), 'p');
    expect(m.long).toBe(true);
    expect(m.pieces.length).toBeGreaterThanOrEqual(3);
    const terms = ['alpha', 'beta'], w = Float64Array.from([1, 1]);
    const c = owlCoverage(m, terms, w, 2, OWL_ALL_ON);
    expect(c.cov).toBe(1);
    // the head (tq1) holds alpha and beta when both fall in the first 2,048 units; otherwise the earliest window wins
    if (m.head.has('alpha') && m.head.has('beta')) expect(c.kind).toBe('head');
    else expect(c.kind === 'pair' || c.kind === 'single').toBe(true);
    const single = owlCoverage(m, ['gamma'], Float64Array.from([1]), 1, OWL_ALL_ON);
    expect(single.cov).toBe(1);
    const k = m.pieces.findIndex(p => p.has('gamma'));
    if (!m.head.has('gamma')) expect(single.kind === 'pair' ? single.piece === k - 1 : single.piece === k).toBe(true);
    expect(owlCoverage(m, terms, w, 2, { ...OWL_ALL_ON, windows: false }).kind).toBe('whole');
  });
});

describe('CP114 OWL holder lane and partial regimes', () => {
  const r = lcg(21);
  const longText = (n: number) => text(n, { title: `long ${n}`, content: Array.from({ length: 4 }, () => filler(r, 360)).join('\n\n') });
  function population(): OwlRowInput[] {
    return Array.from({ length: 160 }, (_, i) => {
      if (i % 5 === 4) { const t = longText(1000 + i), m = owlEntryModel(t, 'proj');
        return row(t, { model: m, lead: 0.32 + 0.06 * r(), pieces: m.spans.map(() => 0.3 + 0.05 * r()) }); }
      return row(text(1000 + i, { content: filler(r, 20) }), { lead: 0.32 + 0.06 * r() });
    });
  }
  test('holders by cmZ(z_R, n - 1) > z_L with cos_eff >= t; Lambda order; page rows excluded; s = ceil(Ps / 5)', () => {
    const rows = population();
    const planted = rows[4]!;
    planted.pieces = planted.model.spans.map((_, k) => (k === 2 ? 0.6 : 0.3));
    planted.lead = 0.33;
    const out = call(rows, 'zzz', {});
    const c = out.laneCandidates.find(x => x.index === 4)!;
    expect(c).toBeDefined();
    expect(c.best).toBe(2);
    expect(c.zTilde).toBe(cmZ(c.zR, c.n - 1));
    expect(c.zTilde).toBeGreaterThan(c.zL!);
    expect(c.cosEff).toBeGreaterThanOrEqual(P.t);
    for (let i = 1; i < out.laneCandidates.length; i++) expect(out.laneCandidates[i - 1]!.Lambda).toBeGreaterThanOrEqual(out.laneCandidates[i]!.Lambda);
    expect(out.lane.length).toBeLessThanOrEqual(2);
    const excluded = owlLaneCandidates(P, out.state, rows, out.scores, new Set([4]));
    expect(excluded.candidates.some(x => x.index === 4)).toBe(false);
    expect([1, 5, 10, 15, 20].map(owlLaneSize)).toEqual([1, 1, 2, 3, 4]);
  });
  test('a missing pieces set is not lane-eligible and is counted; the page is unaffected', () => {
    const rows = population();
    rows[9]!.pieces = null;
    const out = call(rows, 'zzz');
    expect(out.counts.lane_lacking_current_set).toBe(1);
    expect(out.laneCandidates.some(x => x.index === 9)).toBe(false);
  });
  test('lead missing: z0 = 0, admitted only by keyword, trigger or header; meaning off: S = W + lambda * wP * P, no lane', () => {
    const rows = population();
    rows[0]!.lead = null;
    const out = call(rows, 'zzz');
    expect(out.scores[0]!.z0).toBe(0);
    expect(out.scores[0]!.admitted).toBe(false);
    rows[0]!.keyword = true;
    expect(call(rows, 'zzz').scores[0]!.admitted).toBe(true);
    const off = call(rows, 'zzz', { meaning: false, params: { ...P, wP: 0.5 } });
    expect(off.lane).toEqual([]);
    expect(off.laneCandidates).toEqual([]);
    for (const s of off.scores) expect(s.S).toBe(s.W + 0.135 * 0.5 * s.P);
  });
});

describe('CP114 OWL delivery rendering', () => {
  const r = lcg(5);
  const result = (n: number, content: string): SearchResult => ({ entry_id: `u-1:${n}`, type: 'decision', section: null, title: `t${n}`, content, score: 1,
    highlight: '', project_id: 'proj', confidence: 0.9, epistemic_status: 'asserted', staleness_days: 0 } as unknown as SearchResult);
  const rows = Array.from({ length: 10 }, (_, i) => result(i, filler(r, 300)));
  const lane = [{ entry_id: 'u-1:50', title: 'lane one', summary: 's', start: 0, end: 40, text: 'x'.repeat(40) },
    { entry_id: 'u-1:51', title: 'lane two', summary: null, start: 0, end: 8000, text: 'y'.repeat(8000) }].map((l, i) => ({
      ...l, project_id: 'proj', parent: { row: { ...result(50 + i, l.text), title: l.title },
        facts: { compact_summary: l.summary, summary_source: null }, state: { epistemic_status: 'asserted', invalid_at: null } },
    }));
  const opts = (budget: number) => ({ query: 'w1', route: 'ranked', offset: 0, facts: new Map(), budget, fullMax: 16384 });
  test('the default page is unchanged without the seam; lane rows follow the page when they fit', () => {
    const plain = presentSearchPage({ results: rows, total_matches: 10 }, opts(49152));
    const withLane = presentSearchPage({ results: rows, total_matches: 10 }, { ...opts(49152), owl: { lane, laneLabel: 'L' } });
    expect(plain.owl).toBeUndefined();
    expect((withLane.value.results as unknown[]).slice(0, 10)).toEqual(plain.value.results as unknown[]);
    expect(withLane.owl).toEqual({ lane_shown: 2, lane_omitted: 0, displaced_for_lane: 0 });
  });
  test('CP-stm-120 M1: a lane row that does not fit whole is delivered as an excerpt when the two lowest ranked rows step down', () => {
    const one = presentSearchPage({ results: rows, total_matches: 10 }, { ...opts(49152), owl: { lane: lane.slice(0, 1), laneLabel: 'L' } });
    const budget = new TextEncoder().encode(formatSearchOutputText(one.value)).length;
    const tight = presentSearchPage({ results: rows, total_matches: 10 }, { ...opts(budget), owl: { lane, laneLabel: 'L' } });
    const plain = presentSearchPage({ results: rows, total_matches: 10 }, opts(budget)).value.results as Record<string, unknown>[];
    const out = tight.value.results as Record<string, unknown>[];
    // ranks 1-8 are the lane-free page's rows; all ten ranked rows keep their order; only the lowest k = 2 step down
    expect(out.slice(0, 8)).toEqual(plain.slice(0, 8));
    expect(out.slice(0, 10).map(x => x.entry_id)).toEqual(rows.map(x => x.entry_id));
    expect(out.slice(8, 10).map(x => x.shown)).toEqual(['passages', 'passages']); // lean lane rows need less room
    expect(tight.owl).toEqual({ lane_shown: 2, lane_omitted: 0, displaced_for_lane: 2 });
    expect(out.slice(10).map(x => x.entry_id)).toEqual(['u-1:50', 'u-1:51']);
    expect(out.slice(10).map(x => 'summary' in x || 'opening' in x)).toEqual([false, false]); // funded rows: no entry summary
    expect([out[10]!.span, out[10]!.passage, out[10]!.passage_partial]).toEqual([[0, 40], 'x'.repeat(40), undefined]); // short span: whole
    expect([out[11]!.span, out[11]!.passage_partial]).toEqual([[0, 8000], true]);
    expect(new TextEncoder().encode(out[11]!.passage as string).length).toBeLessThanOrEqual(600);
    expect(new TextEncoder().encode(formatSearchOutputText(tight.value)).length).toBeLessThanOrEqual(budget);
  });  test("a passages row whose window is not the head shows the window's span, marked partial when cut", () => {
    const long = result(99, filler(r, 4000));
    const span = { start: 100, end: 4100 };
    const page = presentSearchPage({ results: [long], total_matches: 1 }, { ...opts(49152), owl: { passages: new Map([['u-1:99', span]]), laneLabel: 'L' } });
    const row0 = (page.value.results as Record<string, unknown>[])[0]!;
    expect(row0.shown).toBe('passages');
    expect(row0.passage_span).toEqual([100, 4100]);
    expect(row0.passage_partial).toBe(true);
  });
});
