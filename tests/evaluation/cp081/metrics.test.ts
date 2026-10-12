// CP-stm-081 Phase 3 — §4.5 metric tests: exact math, boundaries at the actual doubles, usable-set rules, strata, pairwise.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — F3 preflight/acceptance requirements/roster; required empty strata; one-entry
//   rule; gain token condition; §5.1 changed = wins + losses with list/set/in-band reporting.
import { describe, expect, test } from 'bun:test';
import { MetricsError, acceptanceSummary, callRankerMetrics, computeMetrics, dcg, gainClass, idcg, isOneEntry, outcomeOf } from './metrics.js';
import { SealError, createSeal } from './seal.js';
import { eid, loadedOf, type SynthCall } from './fixtures.js';

const f64 = new Float64Array(1), u64 = new BigUint64Array(f64.buffer);
const nextUp = (x: number): number => { f64[0] = x; u64[0] = x > 0 ? u64[0] + 1n : u64[0] - 1n; return f64[0]; };
const nextDown = (x: number): number => -nextUp(-x);
const INC = { calibration: ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'], heldOut: ['H1', 'H2', 'H3'], reserves: ['C9'] };
const calSeal = () => createSeal({ kind: 'calibration' }, INC);
const accSeal = () => createSeal({ kind: 'acceptance', selected: { kind: 'stage1', ranker: 'I' } }, INC);
const L = (c: SynthCall) => loadedOf(c);

describe('DCG / IDCG exactly as §4.5', () => {
  test('gain / log2(i + 1), truncated to D; IDCG sorts all pool grades descending', () => {
    const d = dcg([2, 1, 0, 2], 3);
    expect(d).toBe(2 / Math.log2(2) + 1 / Math.log2(3) + 0 / Math.log2(4));
    expect(idcg([0, 1, 2, 2], 3)).toBe(2 / Math.log2(2) + 2 / Math.log2(3) + 1 / Math.log2(4));
    expect(idcg([0, 0], 5)).toBe(0);
    expect(dcg([], 5)).toBe(0);
  });
});

describe('outcome boundaries at the actual doubles', () => {
  test('Δ = 0.01 unchanged; nextUp(0.01) win; −0.01 unchanged; nextDown(−0.01) loss', () => {
    expect(outcomeOf(0.01)).toBe('unchanged');
    expect(outcomeOf(nextUp(0.01))).toBe('win');
    expect(outcomeOf(-0.01)).toBe('unchanged');
    expect(outcomeOf(nextDown(-0.01))).toBe('loss');
    expect(outcomeOf(0)).toBe('unchanged');
  });
});

describe('per-call metrics (unguarded primitives over a LoadedCall)', () => {
  const C: SynthCall = { key: 'C1', split: 'calibration', N: 3, status_matters: true, entries: [
    { seq: 1, grade: 2, tokens: 50, status_role: 'current guidance' }, { seq: 2, grade: 1, tokens: 70, status_role: 'historical record' }, { seq: 3, grade: 0, tokens: 30, status_role: 'historical record' }, { seq: 4, grade: 2, tokens: 10, status_role: 'current guidance' }],
    orders: { R0: [3, 2, 1], I: [1, 4, 2] } };
  test('nDCG, useful, first grade-2, reciprocal rank, tokens, historical-above-first-grade-2', () => {
    const r0 = callRankerMetrics(L(C), 'R0');
    expect(r0.delivered).toEqual([eid(3), eid(2), eid(1)]);
    const ideal = 2 / Math.log2(2) + 2 / Math.log2(3) + 1 / Math.log2(4);
    expect(r0.idcg).toBe(ideal);
    expect(r0.dcg).toBe(0 + 1 / Math.log2(3) + 2 / Math.log2(4));
    expect(r0.ndcg).toBe(r0.dcg / ideal);
    expect(r0).toMatchObject({ useful_within_D: 2, first_grade2_rank: 3, grade2_is_first: false, grade2_reciprocal_rank: 1 / 3, tokens_within_D: 150, tokens_before_first_grade2: 100, historical_above_first_grade2: 2 });
    const i = callRankerMetrics(L(C), 'I');
    expect(i.ndcg).toBe(1);
    expect(i).toMatchObject({ first_grade2_rank: 1, grade2_is_first: true, grade2_reciprocal_rank: 1, tokens_before_first_grade2: 0, historical_above_first_grade2: 0 });
  });
  test('IDCG 0 → ndcg null; a delivered unknown-eligibility entry is an error (no CP rule), not a zero', () => {
    const z = L({ key: 'C2', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 0 }, { seq: 2, grade: 0 }], orders: { R0: [1, 2] } });
    expect(callRankerMetrics(z, 'R0').ndcg).toBeNull();
    const u = L({ key: 'C3', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 2, expected: true, unknown: true }, { seq: 2, grade: 1 }], orders: { R0: [2], I: [1, 2] } });
    expect(callRankerMetrics(u, 'R0').idcg).toBe(1);   // the unknown-eligibility grade-2 is excluded from IDCG
    expect(() => callRankerMetrics(u, 'I')).toThrow('unknown-eligibility entry');
  });
  test('a grade-2 nowhere in the pool → grade-2 fields null; grade-2 in the pool but undelivered → false / 0', () => {
    const noG2 = callRankerMetrics(L({ key: 'C4', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 1 }], orders: { R0: [1] } }), 'R0');
    expect([noG2.grade2_is_first, noG2.grade2_reciprocal_rank, noG2.first_grade2_rank]).toEqual([null, null, null]);
    const missed = callRankerMetrics(L({ key: 'C5', split: 'calibration', N: 1, entries: [{ seq: 1, grade: 1 }, { seq: 2, grade: 2 }], orders: { R0: [1] } }), 'R0');
    expect([missed.grade2_is_first, missed.grade2_reciprocal_rank, missed.tokens_before_first_grade2]).toEqual([false, 0, null]);
  });
});

describe('one-entry rule (ruling): known entry with exactly one eligible expected id, or explicit post_write_readback', () => {
  test('by rule / by readback / neither / undeclared reported', () => {
    const byRule = L({ key: 'C1', split: 'calibration', N: 2, kind: 'known entry', entries: [{ seq: 1, grade: 2, expected: true }, { seq: 2, grade: 0 }], orders: { R0: [2, 1] } });
    expect(isOneEntry(byRule)).toEqual({ one_entry: true, by_rule: true, by_readback: false, readback_declared: false });
    const twoExpected = L({ key: 'C2', split: 'calibration', N: 2, kind: 'known entry', entries: [{ seq: 1, grade: 2, expected: true }, { seq: 2, grade: 2, expected: true }], orders: { R0: [1, 2] } });
    expect(isOneEntry(twoExpected).one_entry).toBe(false);
    const otherKind = L({ key: 'C3', split: 'calibration', N: 2, kind: 'task answer', entries: [{ seq: 1, grade: 2, expected: true }, { seq: 2, grade: 0 }], orders: { R0: [2, 1] } });
    expect(isOneEntry(otherKind).one_entry).toBe(false);
    const readback = L({ key: 'C4', split: 'calibration', N: 2, kind: 'task answer', post_write_readback: true, entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 0 }], orders: { R0: [2, 1] } });
    expect(isOneEntry(readback)).toEqual({ one_entry: true, by_rule: false, by_readback: true, readback_declared: true });
    const declaredFalse = L({ key: 'C5', split: 'calibration', N: 1, kind: 'task answer', post_write_readback: false, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1] } });
    expect(isOneEntry(declaredFalse)).toEqual({ one_entry: false, by_rule: false, by_readback: false, readback_declared: true });   // N = 1 alone is not one-entry
    const unknownExpected = L({ key: 'C6', split: 'calibration', N: 2, kind: 'known entry', entries: [{ seq: 1, grade: 2, expected: true, unknown: true }, { seq: 2, grade: 1 }], orders: { R0: [2] } });
    expect(isOneEntry(unknownExpected).one_entry).toBe(false);   // the only expected id is unknown-eligibility: not eligible
  });
});

describe('computeMetrics (guarded): preflight, usable set, equal-weight means, every-pair pairwise, required strata, roster', () => {
  const calls = new Map([
    ['C1', L({ key: 'C1', split: 'calibration', N: 2, caller_class: 'state-manager', entries: [{ seq: 1, grade: 2, expected: true }, { seq: 2, grade: 0 }], orders: { R0: [2, 1], I: [1, 2] } })],      // one-entry by rule
    ['C2', L({ key: 'C2', split: 'calibration', N: 2, caller_class: 'other', caller: 'principal-opus', project: 'context-management', absence_check: true, family: 'F002', entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 1 }], orders: { R0: [1, 2], I: [2, 1] } })],
    ['C3', L({ key: 'C3', split: 'calibration', N: 2, limited: true, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1], I: [1] } })],   // limited: excluded
    ['C4', L({ key: 'C4', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 0 }], orders: { R0: [1], I: [1] } })],                  // IDCG 0: excluded
    ['C5', L({ key: 'C5', split: 'calibration', N: 2, post_write_readback: true, kind: 'task answer', entries: [{ seq: 1, grade: 1 }, { seq: 2, grade: 1 }], orders: { R0: [1, 2], I: [2, 1] } })], // equal; one-entry by readback
  ]);
  test('usable = not limited and IDCG > 0, identical for every ranker; means are plain equal-weight averages in key order', () => {
    const m = computeMetrics(calls, ['R0', 'I'], calSeal());
    expect(m.table.usable).toEqual(['C1', 'C2', 'C5']);
    expect(m.excluded).toEqual({ limited: ['C3'], idcg0: ['C4'] });
    const n = (k: string, r: string) => m.perCall[k][r].ndcg as number;
    expect(m.table.means.R0.all).toEqual({ calls: 3, meanNdcg: (n('C1', 'R0') + n('C2', 'R0') + n('C5', 'R0')) / 3 });
    expect(m.table.means.I.all.meanNdcg).toBe((n('C1', 'I') + n('C2', 'I') + n('C5', 'I')) / 3);
    expect(m.table.counts).toEqual({ usable: 3, limited: 1, idcg0: 1, one_entry_by_rule: 1, one_entry_by_readback: 1, readback_undeclared: 2, tokens_estimated: 0 });
  });
  test('pairwise counts come from per-call outcomes, both directions; gain classes reported', () => {
    const m = computeMetrics(calls, ['R0', 'I'], calSeal());
    expect(m.table.pairwise.I.R0.all).toEqual({ calls: 3, wins: 1, losses: 1, unchanged: 1 });
    expect(m.table.pairwise.R0.I.all).toEqual({ calls: 3, wins: 1, losses: 1, unchanged: 1 });
    expect(m.comparisons.I.R0.C1).toMatchObject({ outcome: 'win', gain: 'same set reordered' });
    expect(m.comparisons.I.R0.C2.outcome).toBe('loss');
    expect(m.comparisons.I.R0.C5).toMatchObject({ delta: 0, outcome: 'unchanged', gain: null });
  });
  test('required strata are always present — empty ones explicitly, with mean null (not NaN, not 0) and zero pairwise', () => {
    const m = computeMetrics(calls, ['R0', 'I'], calSeal());
    const s = m.table.strata;
    expect(s['caller:state-manager']).toEqual(['C1', 'C5']);
    expect(s['caller:other']).toEqual(['C2']);
    expect(s['agent:principal-opus']).toEqual(['C2']);
    expect(s['project:context-management']).toEqual(['C2']);
    expect(s['project:state-model']).toEqual(['C1', 'C5']);
    expect(s['kind:task answer']).toEqual(['C5']);
    expect(s['kind:known entry']).toEqual(['C1', 'C2']);
    expect(s['kind:topic coverage']).toEqual([]);
    expect(s['kind:history/falsification']).toEqual([]);
    expect(s['absence-check']).toEqual(['C2']);
    expect(s['one-entry']).toEqual(['C1', 'C5']);
    expect(s['query-implied']).toEqual([]);
    expect(s['family:F002']).toEqual(['C2']);
    expect(m.table.means.R0['query-implied']).toEqual({ calls: 0, meanNdcg: null });
    expect(m.table.means.I['kind:topic coverage']).toEqual({ calls: 0, meanNdcg: null });
    expect(m.table.pairwise.I.R0['query-implied']).toEqual({ calls: 0, wins: 0, losses: 0, unchanged: 0 });
    const withExtraProject = computeMetrics(calls, ['R0', 'I'], calSeal(), { projects: ['state-model', 'context-management', 'system-management'] });
    expect(withExtraProject.table.means.R0['project:system-management']).toEqual({ calls: 0, meanNdcg: null });
  });
  test('F3 — a held-out record under a calibration seal, a reserve, a wrong split, or a map-key mismatch is refused before any arithmetic', () => {
    const held = new Map([['H1', L({ key: 'H1', split: 'held-out', N: 1, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1], I: [1] } })]]);
    expect(() => computeMetrics(held, ['R0', 'I'], calSeal())).toThrow('deferred-by-seal');
    const mixed = new Map([...calls, ...held]);
    expect(() => computeMetrics(mixed, ['R0', 'I'], calSeal())).toThrow(SealError);
    const reserve = new Map([['C9', L({ key: 'C9', split: 'calibration', N: 1, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1], I: [1] } })]]);
    expect(() => computeMetrics(reserve, ['R0', 'I'], calSeal())).toThrow('ungraded reserve');
    const wrongSplit = new Map([['C1', L({ key: 'C1', split: 'held-out', N: 1, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1], I: [1] } })]]);
    expect(() => computeMetrics(wrongSplit, ['R0', 'I'], calSeal())).toThrow('≠ sealed split calibration');
    const misKeyed = new Map([['C2', calls.get('C1')!]]);
    expect(() => computeMetrics(misKeyed, ['R0', 'I'], calSeal())).toThrow('map key ≠ record key');
    // confusable positive: the same held-out map under an acceptance seal computes (metrics locked to R0 + I)
    expect(computeMetrics(held, ['R0', 'I'], accSeal()).table.usable).toEqual(['H1']);
  });
  test('acceptance mode locks rankers: a third ranker throws; a ranker outside the computed-profile roster is "absent", not empty', () => {
    expect(() => computeMetrics(calls, ['R0', 'I', 'E'], accSeal())).toThrow('metrics are locked to [R0, I]');
    expect(computeMetrics(calls, ['R0', 'I'], accSeal()).table.usable).toEqual(['C1', 'C2', 'C5']);
    expect(() => computeMetrics(calls, [], calSeal())).toThrow(MetricsError);
    expect(() => computeMetrics(calls, ['R0', 'I', 'E'], calSeal(), { roster: ['R0', 'I'] })).toThrow('ranker E is not in the computed-profile roster');
    // without a roster, a ranker with no sources in the pool is measured as an empty delivered list (nDCG 0): the roster is what distinguishes the two
    expect(computeMetrics(calls, ['R0', 'E'], calSeal()).perCall.C1.E.ndcg).toBe(0);
  });
  test('gain classes: newly delivered entry / complement / reordered / tokens removed only when grade-0 tokens decrease / mixed', () => {
    const c = L({ key: 'C1', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 2, tokens: 10 }, { seq: 2, grade: 0, tokens: 11 }, { seq: 3, grade: 1, tokens: 10 }, { seq: 4, grade: 0, tokens: 1000 }], orders: { R0: [2, 4], A: [1, 2], B: [3, 2], C: [2], R1: [2, 1], E: [1] } });
    const r0 = callRankerMetrics(c, 'R0');
    expect(gainClass(callRankerMetrics(c, 'A'), r0, c)).toBe('newly delivered entry');
    expect(gainClass(callRankerMetrics(c, 'B'), r0, c)).toBe('newly delivered complement');
    expect(gainClass(callRankerMetrics(c, 'C'), r0, c)).toBeNull();   // R0 and C both score 0 here: no gain
    // E = [1] vs R1 = [2, 1]: no new useful entry, different set, grade-0 tokens 11 → 0 decrease → irrelevant tokens removed
    expect(gainClass(callRankerMetrics(c, 'E'), callRankerMetrics(c, 'R1'), c)).toBe('irrelevant tokens removed');
    const g = L({ key: 'C2', split: 'calibration', N: 3, entries: [{ seq: 1, grade: 2, tokens: 10 }, { seq: 2, grade: 0, tokens: 11 }, { seq: 3, grade: 1, tokens: 10 }, { seq: 4, grade: 0, tokens: 1000 }], orders: { R2: [3, 2, 1], G: [3, 1, 4] } });
    // G = [3, 1, 4] vs R2 = [3, 2, 1]: Δ > 0 (grade-2 moves up), no newly delivered useful entry, sets differ, grade-0 tokens 11 → 1000 INCREASE → mixed/unclassified
    expect(gainClass(callRankerMetrics(g, 'G'), callRankerMetrics(g, 'R2'), g)).toBe('mixed/unclassified');
  });
});

describe('acceptanceSummary (guarded §5.1 fields, reported not decided)', () => {
  const held = () => new Map([
    ['H1', L({ key: 'H1', split: 'held-out', N: 2, family: 'F010', entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 0 }], orders: { R0: [1, 2], I: [2, 1] } })],       // loss, list changed, set same
    ['H2', L({ key: 'H2', split: 'held-out', N: 1, family: 'F010', caller_class: 'other', entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 1 }], orders: { R0: [2], I: [1] } })],   // win, set changed
    ['H3', L({ key: 'H3', split: 'held-out', N: 20, family: 'F011', entries: Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, grade: (i === 19 ? 2 : i === 18 ? 1 : i === 17 ? 0 : i % 2 ? 1 : 0) as 0 | 1 | 2 })), orders: { R0: Array.from({ length: 20 }, (_, i) => i + 1), I: (() => { const t = Array.from({ length: 20 }, (_, i) => i + 1); [t[17], t[18]] = [t[18], t[17]]; return t; })() } })],   // tiny Δ > 0 inside the band
  ]);
  test('requires an acceptance seal and held-out-only input; label comes from the seal', () => {
    expect(() => acceptanceSummary(held(), calSeal())).toThrow('requires an acceptance seal');
    const withCal = new Map([...held(), ['C1', L({ key: 'C1', split: 'calibration', N: 1, entries: [{ seq: 1, grade: 2 }], orders: { R0: [1], I: [1] } })]]);
    expect(() => acceptanceSummary(withCal, accSeal())).toThrow('accepts held-out calls only');
    expect(acceptanceSummary(held(), accSeal()).selected).toBe('I');
  });
  test('per-call Δ; changed = wins + losses; list/set/in-band changes reported separately; strata incl. family and empty ones', () => {
    const s = acceptanceSummary(held(), accSeal());
    expect(s.usable).toEqual(['H1', 'H2', 'H3']);
    expect(s.perCall.H1).toMatchObject({ outcome: 'loss', delivered_list_changed: true, delivered_set_changed: false, newly_undelivered_grade2: [] });
    expect(s.perCall.H2).toMatchObject({ outcome: 'win', delivered_list_changed: true, delivered_set_changed: true, newly_undelivered_grade2: [] });
    expect(s.perCall.H3.delta).toBeGreaterThan(0);
    expect(s.perCall.H3.delta).toBeLessThan(0.01);
    expect(s.perCall.H3).toMatchObject({ outcome: 'unchanged', delivered_list_changed: true, delivered_set_changed: false });
    expect([s.changed, s.wins, s.losses, s.delivered_list_changed, s.delivered_set_changed, s.nonzero_delta_within_band]).toEqual([2, 1, 1, 3, 1, 1]);
    expect(s.by_stratum['family:F010']).toMatchObject({ calls: 2, wins: 1, losses: 1 });
    expect(s.by_stratum['caller:other']).toMatchObject({ calls: 1, wins: 1, losses: 0 });
    expect(s.by_stratum['absence-check']).toEqual({ calls: 0, mean_delta: null, wins: 0, losses: 0 });
    expect(s.by_stratum['query-implied']).toEqual({ calls: 0, mean_delta: null, wins: 0, losses: 0 });
  });
});
