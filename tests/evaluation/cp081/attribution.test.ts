// CP-stm-081 Phase 3 — §4.7 attribution tests: predicate, pair choice, each class in order, the v0.3.16 trigger, P90
// arithmetic, form extraction and containment. Synthetic traces only.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — F5 lexical ids with confusable numeric-vs-lexical fixtures; F6 quotes after
//   opening punctuation; competitor within the top D (N25/D20 fixture); candidates_complete; v0.3.16 trigger tests A–E.
// Edited by: Partner-GPT 2026-10-13T06:55-05:00 — P(a): discriminate inside-D preference repair from mere continued delivery.
import { describe, expect, test } from 'bun:test';
import { AttributionError, PREFERENCE_DEPTH_NOTE, attributeCall, compareEntryIds, containsForm, extractQueryForms, nearestRankP90, neutralOrder, stage2Decision, type AttributionCall, type AttributionResult, type CandidateTrace } from './attribution.js';
import type { Grade } from './types.js';

const P = 'p';
const id = (n: number) => `${P}:${n}`;
const cand = (n: number, over: Partial<CandidateTrace> = {}): CandidateTrace => ({ entry_id: id(n), sources: { keyword: n, meaning: n }, admitted: true, neutral_score: 1 / n, modified_at: '2026-09-01T00:00:00Z', length: 100, length_source: 'stored', latest_title: `title ${n}`, latest_content: `content ${n}`, ...over });
type CallSpec = Partial<Omit<AttributionCall, 'grades' | 'order' | 'candidates'>> & { grades: Array<[number, Grade]>; order: number[]; candidates: CandidateTrace[] };
function call(over: CallSpec): AttributionCall {
  const grades = new Map(over.grades.map(([n, g]) => [id(n), g]));
  return { key: over.key ?? 'C1', N: over.N ?? 3, D: over.D ?? Math.min(over.N ?? 3, 20), query: over.query ?? 'plain words only', order: over.order.map(id), grades, eligible: over.eligible ?? new Set(grades.keys()), candidates: Object.fromEntries(over.candidates.map((c) => [c.entry_id, c])), candidates_complete: over.candidates_complete ?? true, p90_tokens: over.p90_tokens ?? 500, query_forms: over.query_forms, neutral_order: over.neutral_order };
}

describe('P90 (nearest rank ceil(0.9·n)), query forms and containment', () => {
  test('nearest-rank P90', () => {
    expect(nearestRankP90([10, 1, 2, 3, 4, 5, 6, 7, 8, 9])).toBe(9);   // ceil(9) = 9th smallest
    expect(nearestRankP90([3, 1, 2])).toBe(3);                          // ceil(2.7) = 3rd
    expect(nearestRankP90([42])).toBe(42);
    expect(() => nearestRankP90([])).toThrow(AttributionError);
    expect(() => nearestRankP90([1, Number.NaN])).toThrow('non-finite');
  });
  test('forms: hyphenated identifiers with ≥ 2 segments and balanced quoted phrases; apostrophes are not quotes', () => {
    expect(extractQueryForms('CP-063 stage a and "exact phrase here" plus agent\'s \'single quoted\' thing cp-stm-081')).toEqual(['CP-063', 'cp-stm-081', 'exact phrase here', 'single quoted']);
    expect(extractQueryForms("the agent's note isn't quoted")).toEqual([]);
    expect(extractQueryForms('x- -y a--b “curly phrase” plain')).toEqual(['curly phrase']);
    expect(extractQueryForms('unbalanced "quote here')).toEqual([]);
  });
  test('F6 — a balanced quoted phrase next to ordinary opening punctuation is a form; the apostrophe-only negative stays', () => {
    expect(extractQueryForms('("exact phrase")')).toEqual(['exact phrase']);
    expect(extractQueryForms('see ["exact phrase"], then ({\'single\'})')).toEqual(['exact phrase', 'single']);
    expect(extractQueryForms('<"angled phrase">')).toEqual(['angled phrase']);
    expect(extractQueryForms("the agent's record isn't quoted")).toEqual([]);
    expect(extractQueryForms("agents' records aren't quoted either")).toEqual([]);
    expect(extractQueryForms('say "hello"world')).toEqual([]);          // closing quote must be followed by a boundary
  });
  test('containment: case-insensitive after whitespace collapse, over title + content', () => {
    expect(containsForm('Title', 'the CP-063   Stage\nA report', 'cp-063 stage a')).toBe(true);
    expect(containsForm('T', 'no match', 'cp-063')).toBe(false);
    expect(containsForm('Exact Phrase', '', 'exact  phrase')).toBe(true);
  });
  test('F5 — entry ids compare as plain stored strings (production search.ts:547): p:10 < p:2; neutral order honors that', () => {
    expect(compareEntryIds('p:10', 'p:2')).toBeLessThan(0);
    expect(compareEntryIds('p:2', 'p:10')).toBeGreaterThan(0);
    expect(['p:9', 'p:10', 'p:2', 'p:1'].sort(compareEntryIds)).toEqual(['p:1', 'p:10', 'p:2', 'p:9']);
    const o = neutralOrder({ a: cand(10, { neutral_score: 0.5, modified_at: '2026-01-01' }), b: cand(2, { neutral_score: 0.5, modified_at: '2026-02-01' }), c: cand(9, { neutral_score: 0.5, modified_at: '2026-02-01' }), d: cand(1, { neutral_score: 0.9 }), e: cand(3, { admitted: false, neutral_score: null }) });
    expect(o).toEqual([id(1), id(2), id(9), id(10)]);   // score, then modified_at desc (2 and 9 share the newer date; '2' < '9'), then '10' last by date
    const tie = neutralOrder({ a: cand(10, { neutral_score: 0.5 }), b: cand(2, { neutral_score: 0.5 }) });
    expect(tie).toEqual([id(10), id(2)]);               // numeric order would give [2, 10]
  });
});

describe('residual-loss predicate and pair choice', () => {
  test('no residual loss when every grade-2 is inside the top D with no grade-0 above it', () => {
    const r = attributeCall(call({ grades: [[1, 2], [2, 1], [3, 0]], order: [1, 2, 3], candidates: [cand(1), cand(2), cand(3)] }));
    expect(r.residual).toBe(false);
    expect(r.class).toBeNull();
    expect(r.notes).toEqual([PREFERENCE_DEPTH_NOTE]);
  });
  test('a grade-1 above a grade-2 inside the top D is NOT a residual loss (predicate is deliberately narrow)', () => {
    const r = attributeCall(call({ grades: [[1, 1], [2, 2]], order: [1, 2], candidates: [cand(1), cand(2)] }));
    expect(r.residual).toBe(false);
  });
  test('worst-placed grade-2 (unranked worst; ties → lower STORED id) and the nearest lowest-graded competitor above it', () => {
    // order: 5(0) 6(1) 7(0) 8(2) | outside: 9(2, unranked), 4(2, unranked); D = 4
    const r = attributeCall(call({ N: 4, grades: [[5, 0], [6, 1], [7, 0], [8, 2], [9, 2], [4, 2]], order: [5, 6, 7, 8], candidates: [cand(5), cand(6), cand(7), cand(8)] }));
    expect(r.residual).toBe(true);
    expect(r.target).toBe(id(4));            // both 9 and 4 unranked; 'p:4' < 'p:9'
    expect(r.target_rank).toBeNull();
    expect(r.competitor).toBe(id(7));        // lowest grade above (0) nearest to it (rank 3 over rank 1)
    expect(r.competitor_rank).toBe(3);
    expect(r.class).toBe('pool');            // not in the trace at all (trace asserted complete)
  });
  test('F5 confusable — two unranked grade-2 targets p:10 (on no list) and p:2 (on a list, not admitted): lexical picks p:10 → pool; numeric would pick p:2 → admission', () => {
    const spec: CallSpec = { N: 1, grades: [[1, 0], [10, 2], [2, 2]], order: [1], candidates: [cand(1), cand(2, { admitted: false, neutral_score: null })] };
    const r = attributeCall(call(spec));
    expect(r.target).toBe(id(10));
    expect(r.class).toBe('pool');
    // the numeric reading (not production) would have chosen p:2 and classified the call as admission
    const numericTarget = [id(10), id(2)].sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]))[0];
    expect(numericTarget).toBe(id(2));
    expect(attributeCall(call({ ...spec, grades: [[1, 0], [2, 2]] })).class).toBe('admission');
  });
  test('inside the top D: a grade-0 above a grade-2 makes the pair; the competitor is the nearest grade-0 above', () => {
    const r = attributeCall(call({ N: 4, grades: [[1, 0], [2, 1], [3, 0], [4, 2]], order: [1, 2, 3, 4], candidates: [cand(1), cand(2), cand(3), cand(4, { neutral_score: 0.01 })] }));
    expect(r).toMatchObject({ residual: true, target: id(4), target_rank: 4, competitor: id(3), competitor_rank: 3, competitor_grade: 0 });
  });
  test('v0.3.16 — N = 25, D = 20: competitor is within the top D only; a grade-0 at rank 24 is ignored, the grade-0 at rank 7 is chosen', () => {
    // S1 order: ranks 1..25; grade-2 target at 25; grade-0 at 24 (graded, outside D); grade-0 at 7 inside D; everything else grade 1.
    const order = Array.from({ length: 25 }, (_, i) => i + 1);
    const grades: Array<[number, Grade]> = order.map((n) => [n, n === 25 ? 2 : n === 24 || n === 7 ? 0 : 1]);
    const candidates = order.map((n) => cand(n, { neutral_score: 1 - n * 0.01, sources: { keyword: n, meaning: n } }));
    const r = attributeCall(call({ N: 25, D: 20, grades, order, candidates }));
    expect(r).toMatchObject({ residual: true, target: id(25), target_rank: 25, competitor: id(7), competitor_rank: 7, competitor_grade: 0 });
    expect(r.competitor).not.toBe(id(24));
  });
  test('an absent target trace record is "pool" only when the trace is asserted complete; otherwise an error', () => {
    const spec: CallSpec = { N: 2, grades: [[1, 2], [2, 0], [9, 2]], order: [1, 2], candidates: [cand(1), cand(2)] };
    expect(attributeCall(call({ ...spec, candidates_complete: true })).class).toBe('pool');
    expect(() => attributeCall(call({ ...spec, candidates_complete: false }))).toThrow('not asserted complete');
    expect(() => attributeCall({ ...call(spec), candidates_complete: 'yes' as unknown as boolean })).toThrow('candidates_complete must be asserted');
  });
});

describe('classes in CP order', () => {
  // Base: target 9 is grade 2 outside the top D (D = 2); competitor is 2 (grade 0, rank 2); 1 is grade 2 at rank 1.
  const base = (target: CandidateTrace | null, competitor: Partial<CandidateTrace> = {}, over: Partial<Omit<AttributionCall, 'grades' | 'order' | 'candidates'>> = {}) =>
    call({ N: 2, grades: [[1, 2], [2, 0], [9, 2]], order: [1, 2], candidates: [cand(1), cand(2, { neutral_score: 0.6, ...competitor }), ...(target ? [target] : [])], ...over });
  test('1 pool: on no list', () => { expect(attributeCall(base(null)).class).toBe('pool'); });
  test('2 admission: on a list, not admitted', () => {
    expect(attributeCall(base(cand(9, { admitted: false, neutral_score: null }))).class).toBe('admission');
  });
  test('3 preference: neutral preferences would deliver it (rank ≤ D, reported as the D reading) or place it above the competitor', () => {
    const r = attributeCall(base(cand(9, { neutral_score: 0.7 })));   // neutral: 1 (1.0), 9 (0.7), 2 (0.6) → rank 2 ≤ D
    expect(r).toMatchObject({ class: 'preference', neutral_rank_target: 2, neutral_rank_competitor: 3 });
    expect(r.notes[0]).toContain('judged depth D');
  });
  test('P(a): an inside-D target staying below its competitor is not a preference repair', () => {
    const competitor = cand(1, { sources: { keyword: 2, meaning: 2 }, neutral_score: 1 / 62 + 1 / 42 });
    const target = cand(9, { sources: { keyword: 1, meaning: 4 }, neutral_score: 1 / 61 + 1 / 44 });
    const r = attributeCall(call({ N: 2, grades: [[1, 0], [9, 2]], order: [1, 9], candidates: [competitor, target] }));
    expect(r).toMatchObject({ residual: true, target_rank: 2, competitor_rank: 1,
      neutral_rank_target: 2, neutral_rank_competitor: 1, class: 'score gap' });
  });
  test('P(a): an inside-D target moving above its competitor is a genuine preference repair', () => {
    const competitor = cand(1, { sources: { keyword: 2, meaning: 4 }, neutral_score: 1 / 62 + 1 / 44 });
    const target = cand(9, { sources: { keyword: 4, meaning: 1 }, neutral_score: 1 / 64 + 1 / 41 });
    const r = attributeCall(call({ N: 2, grades: [[1, 0], [9, 2]], order: [1, 9], candidates: [competitor, target] }));
    expect(r).toMatchObject({ residual: true, target_rank: 2, competitor_rank: 1,
      neutral_rank_target: 1, neutral_rank_competitor: 2, class: 'preference' });
  });
  test('P(a): an outside-D target outranking its competitor but still outside D is not delivered', () => {
    const r = attributeCall(call({ N: 2, grades: [[1, 2], [2, 0], [10, 1], [9, 2]], order: [1, 2, 10, 9],
      candidates: [cand(1), cand(2, { neutral_score: 0.05 }), cand(10, { neutral_score: 0.8 }), cand(9, { neutral_score: 0.1 })] }));
    expect(r).toMatchObject({ residual: true, target_rank: 4, competitor_rank: 2,
      neutral_rank_target: 3, neutral_rank_competitor: 4, class: 'unclassified' });
  });
  test('F5 confusable — equal score and date, D = 1, trigger-only candidates p:10 (grade 0) and p:2 (grade 2): lexical → unclassified; a numeric neutral order → preference', () => {
    const spec: CallSpec = { N: 1, grades: [[10, 0], [2, 2]], order: [10, 2], candidates: [cand(10, { sources: { trigger: null }, neutral_score: 0 }), cand(2, { sources: { trigger: null }, neutral_score: 0 })] };
    const lexical = attributeCall(call(spec));
    expect(lexical).toMatchObject({ class: 'unclassified', neutral_rank_target: 2, neutral_rank_competitor: 1 });
    const numeric = attributeCall(call({ ...spec, neutral_order: [id(2), id(10)] }));   // the non-production order, supplied explicitly
    expect(numeric).toMatchObject({ class: 'preference', neutral_rank_target: 1 });
  });
  test('4 broad entry: competitor on both query lists and STRICTLY longer than P90 (equal is not broad)', () => {
    const t = cand(9, { neutral_score: 0.1, sources: { keyword: 9 } });
    expect(attributeCall(base(t, { length: 501 }, { p90_tokens: 500 })).class).toBe('broad entry');
    expect(attributeCall(base(t, { length: 500 }, { p90_tokens: 500 })).class).not.toBe('broad entry');
    expect(attributeCall(base(t, { length: 900, sources: { keyword: 2 } }, { p90_tokens: 500 })).class).not.toBe('broad entry');   // one list only
    const est = attributeCall(base(t, { length: 501, length_source: 'estimated' }, { p90_tokens: 500 }));
    expect(est.class).toBe('broad entry');
    expect(est.length_estimated_cases).toBe(1);
  });
  test('5 score gap: target has the better best-list rank, yet the competitor is above it with neutral preferences', () => {
    const r = attributeCall(base(cand(9, { neutral_score: 0.1, sources: { keyword: 1, meaning: 4 } }), { sources: { keyword: 2, meaning: 2 } }));
    expect(r.class).toBe('score gap');
    expect(r.detail).toContain('best list rank 1 vs competitor 2');
  });
  test('6 erased form: a query form the target contains verbatim and the competitor does not (after score gap); parenthesized quote counts', () => {
    const t = cand(9, { neutral_score: 0.1, sources: { keyword: 5, meaning: 5 }, latest_title: 'About CP-063', latest_content: 'stage a' });
    const r = attributeCall(base(t, { sources: { keyword: 2, meaning: 2 }, latest_content: 'nothing hyphenated' }, { query: 'CP-063 stage' }));
    expect(r).toMatchObject({ class: 'erased form', query_forms: ['CP-063'] });
    const both = attributeCall(base(t, { sources: { keyword: 2, meaning: 2 }, latest_content: 'also cp-063' }, { query: 'CP-063 stage' }));
    expect(both.class).toBe('unclassified');
    const quoted = cand(9, { neutral_score: 0.1, sources: { keyword: 5, meaning: 5 }, latest_title: 'x', latest_content: 'has the exact phrase inside' });
    expect(attributeCall(base(quoted, { sources: { keyword: 2, meaning: 2 } }, { query: '("exact phrase")' })).class).toBe('erased form');
    expect(attributeCall(base(quoted, { sources: { keyword: 2, meaning: 2 } }, { query: "the agent's exact phrase isn't quoted" })).class).toBe('unclassified');
    const missing = cand(9, { neutral_score: 0.1, sources: { keyword: 5, meaning: 5 }, latest_title: undefined });
    expect(() => attributeCall(base(missing, {}, { query: 'CP-063 stage' }))).toThrow('lacks latest title/content');
  });
  test('7 unclassified when nothing applies; a declared neutral order override is honored', () => {
    const r = attributeCall(base(cand(9, { neutral_score: 0.1, sources: { keyword: 5, meaning: 5 } }), { sources: { keyword: 2, meaning: 2 } }));
    expect(r.class).toBe('unclassified');
    const o = attributeCall(base(cand(9, { neutral_score: 0.1 }), {}, { neutral_order: [id(9), id(1), id(2)] }));
    expect(o).toMatchObject({ class: 'preference', neutral_rank_target: 1 });
  });
});

describe('Stage-2 trigger (§4.7, CP v0.3.16): eight kinds, strict greater, one permitted tie', () => {
  const res = (cls: AttributionResult['class'], N = 10): AttributionResult => ({ key: 'k', N, D: Math.min(N, 20), residual: cls !== null, target: null, target_rank: null, competitor: null, competitor_rank: null, competitor_grade: null, class: cls, neutral_rank_target: null, neutral_rank_competitor: null, query_forms: [], length_estimated_cases: 0, detail: '', notes: [] });
  const many = (cls: AttributionResult['class'], n: number, N = 10) => Array.from({ length: n }, () => res(cls, N));
  test('A: score gap 5 / pool (N≥10) 5 → STOP (maximum tie with a non-permitted partner)', () => {
    const d = stage2Decision([...many('score gap', 5), ...many('pool', 5, 12)]);
    expect(d).toMatchObject({ decision: 'none', max: 5, kinds_at_max: ['pool (N>=10)', 'score gap'] });
    expect(d.classes.pool).toBe(5);
    expect(d.kinds['pool (N<10)']).toBe(0);
  });
  test('B: score gap 6 / pool (N<10) 5 / pool (N≥10) 3 → CC', () => {
    const d = stage2Decision([...many('score gap', 6), ...many('pool', 5, 4), ...many('pool', 3, 15)]);
    expect(d).toMatchObject({ decision: 'CC', kinds_at_max: ['score gap'] });
    expect(d.classes.pool).toBe(8);
    expect(d.kinds).toMatchObject({ 'pool (N<10)': 5, 'pool (N>=10)': 3, 'score gap': 6 });
  });
  test('C: pool (N<10) 5 / preference 5 → STOP', () => {
    expect(stage2Decision([...many('pool', 5, 3), ...many('preference', 5)])).toMatchObject({ decision: 'none', kinds_at_max: ['pool (N<10)', 'preference'] });
  });
  test('D: score gap 5 / pool (N<10) 5 → CC (the only permitted tie)', () => {
    expect(stage2Decision([...many('score gap', 5), ...many('pool', 5, 2)])).toMatchObject({ decision: 'CC', kinds_at_max: ['pool (N<10)', 'score gap'] });
  });
  test('E: pool (N<10) 6 / score gap 5 → B', () => {
    expect(stage2Decision([...many('pool', 6, 2), ...many('score gap', 5)])).toMatchObject({ decision: 'B', kinds_at_max: ['pool (N<10)'] });
  });
  test('minimums and other stops: 4/4 none; score gap 5 with preference 6 none; three-way tie including the pair none; no losses none', () => {
    expect(stage2Decision([...many('score gap', 4), ...many('pool', 4, 5)]).decision).toBe('none');
    expect(stage2Decision([...many('score gap', 5), ...many('preference', 6)]).decision).toBe('none');
    expect(stage2Decision([...many('score gap', 5), ...many('pool', 5, 2), ...many('admission', 5)]).decision).toBe('none');
    expect(stage2Decision([...many('pool', 5, 12)])).toMatchObject({ decision: 'none', kinds_at_max: ['pool (N>=10)'] });
    expect(stage2Decision([])).toMatchObject({ decision: 'none', max: 0, detail: 'no residual losses' });
    expect(stage2Decision([res(null)]).max).toBe(0);
  });
  test('demonstration (not a code path): a merged erased+unclassified bucket is NOT how the rule counts — the literal kinds decide', () => {
    const rs = [...many('score gap', 5), ...many('erased form', 3), ...many('unclassified', 3)];
    const d = stage2Decision(rs);
    expect(d.decision).toBe('CC');                                      // 5 > 3 and 5 > 3 under the literal eight kinds
    expect(d.kinds['erased form'] + d.kinds.unclassified).toBe(6);     // a folded bucket would have exceeded 5; no such bucket exists in the rule
    expect(Object.keys(d.kinds)).not.toContain('fallback (erased form + unclassified)');
  });
});
