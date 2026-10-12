// CP-stm-081 Phase 3 — §4.5 metric tests: exact math, boundaries at the actual doubles, usable-set rules, strata, pairwise.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — F3 preflight/acceptance requirements/roster; required empty strata; one-entry
//   rule; gain token condition; §5.1 changed = wins + losses with list/set/in-band reporting.
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18): within-D tally, {lower, upper}
//   bound with unknowns before/after the first grade-2, null bound without a grade-2, N/A; totals by ranker and subsets;
//   coverage census (held-out unread); same-data role-labelling invariance of every gating output.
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
    expect(r0).toMatchObject({ useful_within_D: 2, first_grade2_rank: 3, grade2_is_first: false, grade2_reciprocal_rank: 1 / 3, tokens_within_D: 150, tokens_before_first_grade2: 100, historical_above_first_grade2: { lower: 2, upper: 2 } });
    expect(r0.status_within_D).toEqual({ current_guidance: 1, historical_record: 2, labelled: 3, unknown: 0 });
    const i = callRankerMetrics(L(C), 'I');
    expect(i.ndcg).toBe(1);
    expect(i).toMatchObject({ first_grade2_rank: 1, grade2_is_first: true, grade2_reciprocal_rank: 1, tokens_before_first_grade2: 0, historical_above_first_grade2: { lower: 0, upper: 0 } });
  });
  describe('CP v0.3.18 status diagnostics (report only)', () => {
    // status matters; roles: 1 historical, 2 UNKNOWN (explicit null), 3 current (grade 2), 4 UNKNOWN, 5 historical, 6 current
    const S: SynthCall = { key: 'C1', split: 'calibration', N: 6, status_matters: true, entries: [
      { seq: 1, grade: 0, status_role: 'historical record' }, { seq: 2, grade: 1, status_role: null }, { seq: 3, grade: 2, status_role: 'current guidance' },
      { seq: 4, grade: 0, status_role: null }, { seq: 5, grade: 1, status_role: 'historical record' }, { seq: 6, grade: 2, status_role: 'current guidance' }],
      orders: { R0: [1, 2, 3, 4, 5, 6], U: [2, 4, 1, 3], N: [1, 2, 4, 5], F: [3, 6] } };
    test('within-D tally counts current/historical/labelled/unknown; unknown is the explicit null, never imputed', () => {
      expect(callRankerMetrics(L(S), 'R0').status_within_D).toEqual({ current_guidance: 2, historical_record: 2, labelled: 4, unknown: 2 });
      expect(callRankerMetrics(L(S), 'U').status_within_D).toEqual({ current_guidance: 1, historical_record: 1, labelled: 2, unknown: 2 });
    });
    test('bound: unknowns BEFORE the first grade-2 widen upper only; unknowns AFTER it do not count; lower = upper when the prefix has no unknown', () => {
      expect(callRankerMetrics(L(S), 'R0').historical_above_first_grade2).toEqual({ lower: 1, upper: 2 });   // prefix [1 hist, 2 unknown]; 4 unknown is after
      expect(callRankerMetrics(L(S), 'U').historical_above_first_grade2).toEqual({ lower: 1, upper: 3 });    // prefix [2 unk, 4 unk, 1 hist]
      expect(callRankerMetrics(L(S), 'F').historical_above_first_grade2).toEqual({ lower: 0, upper: 0 });    // grade-2 first: empty prefix
    });
    test('no grade-2 delivered within D → bound null (undefined, not the whole-list count); status N/A → both fields null', () => {
      const n = callRankerMetrics(L(S), 'N');
      expect(n.historical_above_first_grade2).toBeNull();
      expect(n.status_within_D).toEqual({ current_guidance: 0, historical_record: 2, labelled: 2, unknown: 2 });   // [1 hist, 2 unk, 4 unk, 5 hist]: still tallied
      const na = callRankerMetrics(L({ ...S, status_matters: false, entries: S.entries.map((e) => ({ seq: e.seq, grade: e.grade })) }), 'R0');
      expect([na.status_within_D, na.historical_above_first_grade2]).toEqual([null, null]);
    });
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

describe('CP v0.3.18 status diagnostics totals and coverage census (report only); same-data invariance of everything that gates', () => {
  // Four calibration calls: two status-matters (one with unknowns, one fully labelled), one N/A, one limited status-matters with an unknown; one IDCG-0 N/A call.
  const S1: SynthCall = { key: 'C1', split: 'calibration', N: 3, status_matters: true, entries: [{ seq: 1, grade: 0, status_role: 'historical record' }, { seq: 2, grade: 1, status_role: null }, { seq: 3, grade: 2, status_role: 'current guidance' }, { seq: 4, grade: 0, status_role: null }], orders: { R0: [1, 2, 3], I: [3, 2, 1] } };
  const S2: SynthCall = { key: 'C2', split: 'calibration', N: 2, status_matters: true, project: 'context-management', caller_class: 'other', caller: 'principal-opus', entries: [{ seq: 1, grade: 2, status_role: 'historical record' }, { seq: 2, grade: 0, status_role: 'historical record' }], orders: { R0: [2, 1], I: [1, 2] } };
  const S3: SynthCall = { key: 'C3', split: 'calibration', N: 2, entries: [{ seq: 1, grade: 2 }, { seq: 2, grade: 1 }], orders: { R0: [2, 1], I: [1, 2] } };                                                   // N/A
  const S4: SynthCall = { key: 'C4', split: 'calibration', N: 2, limited: true, status_matters: true, entries: [{ seq: 1, grade: 2, status_role: null }, { seq: 2, grade: 0, status_role: null }], orders: { R0: [2, 1], I: [1, 2] } };   // limited, all unknown
  const S5: SynthCall = { key: 'C5', split: 'calibration', N: 1, entries: [{ seq: 1, grade: 0 }], orders: { R0: [1], I: [1] } };                                                                                       // IDCG 0, N/A
  const batch = (...cs: SynthCall[]) => new Map(cs.map((c) => [c.key, L(c)] as const));
  const m = () => computeMetrics(batch(S1, S2, S3, S4, S5), ['R0', 'I'], calSeal());
  test('totals by ranker: calls once each; within-D incidences over status-matters calls; defined/undefined bounds; N/A counted, contributing nothing; subsets', () => {
    const t = m().status_diagnostics;
    expect(t.scope).toEqual({ all: 5, usable: 3, limited: 1, idcg0: 1 });
    // R0: C1 delivers [1 hist, 2 unk, 3 cur] (G2 at 3 → bound {1,2}); C2 [2 hist, 1 hist] (G2 at 2 → {1,1}); C4 limited [2 unk, 1 unk] (G2 at 2 → {0,1}); C3/C5 N/A
    expect(t.totals_by_ranker.R0.all).toEqual({ calls: 5, status_matters_calls: 3, not_applicable_calls: 2, within_D: { current_guidance: 1, historical_record: 3, labelled: 4, unknown: 3 }, bound_defined_calls: 3, bound_undefined_calls: 0, historical_above_first_grade2_sum: { lower: 2, upper: 4 } });
    expect(t.totals_by_ranker.R0.usable).toEqual({ calls: 3, status_matters_calls: 2, not_applicable_calls: 1, within_D: { current_guidance: 1, historical_record: 3, labelled: 4, unknown: 1 }, bound_defined_calls: 2, bound_undefined_calls: 0, historical_above_first_grade2_sum: { lower: 2, upper: 3 } });
    expect(t.totals_by_ranker.R0.limited).toEqual({ calls: 1, status_matters_calls: 1, not_applicable_calls: 0, within_D: { current_guidance: 0, historical_record: 0, labelled: 0, unknown: 2 }, bound_defined_calls: 1, bound_undefined_calls: 0, historical_above_first_grade2_sum: { lower: 0, upper: 1 } });
    expect(t.totals_by_ranker.R0.idcg0).toEqual({ calls: 1, status_matters_calls: 0, not_applicable_calls: 1, within_D: { current_guidance: 0, historical_record: 0, labelled: 0, unknown: 0 }, bound_defined_calls: 0, bound_undefined_calls: 0, historical_above_first_grade2_sum: { lower: 0, upper: 0 } });
    // I: C1 [3 cur, 2 unk, 1 hist] → G2 first → {0,0}; C2 [1 hist, 2 hist] → {0,0}; C4 [1 unk, 2 unk] → {0,0}
    expect(t.totals_by_ranker.I.all.historical_above_first_grade2_sum).toEqual({ lower: 0, upper: 0 });
    expect(t.totals_by_ranker.I.all.within_D).toEqual({ current_guidance: 1, historical_record: 3, labelled: 4, unknown: 3 });
    // an undefined bound (no grade-2 within D) is counted, not summed as zero
    const noG2 = computeMetrics(batch({ ...S1, orders: { R0: [1, 2, 4], I: [3, 2, 1] } }), ['R0', 'I'], calSeal()).status_diagnostics.totals_by_ranker;
    expect(noG2.R0.all).toMatchObject({ bound_defined_calls: 0, bound_undefined_calls: 1, historical_above_first_grade2_sum: { lower: 0, upper: 0 }, within_D: { unknown: 2 } });
    expect(noG2.I.all).toMatchObject({ bound_defined_calls: 1, bound_undefined_calls: 0 });
  });
  test('coverage census: each call once over ALL pool rows (limited and IDCG-0 included), null cells split into unknown (true) and N/A (false); held-out unavailable, unread', () => {
    const c = m().status_coverage;
    expect(c['held-out']).toEqual({ available: false, reason: 'roles co-located with sealed grades; not read' });
    const cal = c.calibration;
    expect(cal.available).toBe(true);
    if (!cal.available) return;
    expect(cal.calls).toBe(5); expect(cal.entries).toBe(4 + 2 + 2 + 2 + 1);
    expect(cal.status_matters_true).toEqual({ calls: 3, entries: 8, calls_with_null_role: 2, entries_with_null_role: 4, meaning: 'unknown' });       // C1 (2 null of 4), C2 (0), C4 (2 of 2)
    expect(cal.status_matters_false).toEqual({ calls: 2, entries: 3, calls_with_null_role: 2, entries_with_null_role: 3, meaning: 'not applicable' });
    expect(cal.null_role_cells_all).toEqual({ calls_with_null_role: 4, entries_with_null_role: 7 });
    expect(cal.unknown_cells).toEqual({ calls_with_null_role: 2, entries_with_null_role: 4 });
    expect(cal.calls_with_unknown).toEqual(['C1', 'C4']);
    // the census is not grade-weighted and counts entry × call: the same seq pooled in two calls counts twice
    expect(cal.entries).toBe([S1, S2, S3, S4, S5].reduce((s, x) => s + x.entries.length, 0));
    // acceptance batch (held-out only): calibration unavailable with its own reason; held-out census computed from the loaded calls
    const acc = computeMetrics(batch({ key: 'H1', split: 'held-out', N: 2, status_matters: true, entries: [{ seq: 1, grade: 2, status_role: null }, { seq: 2, grade: 0, status_role: 'historical record' }], orders: { R0: [2, 1], I: [1, 2] } }), ['R0', 'I'], accSeal()).status_coverage;
    expect(acc.calibration).toEqual({ available: false, reason: 'no calibration call in this batch' });
    expect(acc['held-out']).toMatchObject({ available: true, calls: 1, entries: 2, unknown_cells: { calls_with_null_role: 1, entries_with_null_role: 1 } });
  });
  test('INVARIANCE on the same grades/orders/purposes/tokens: role label → null → other label changes ONLY the status diagnostics; table, means, pairwise, comparisons, strata, exclusions identical', () => {
    const roles = (c: SynthCall, f: (i: number) => 'current guidance' | 'historical record' | null): SynthCall => ({ ...c, entries: c.entries.map((e, i) => ({ ...e, status_role: f(i) })) });
    const variants = {
      labelled: [S1, S2, S4],
      all_null: [roles(S1, () => null), roles(S2, () => null), roles(S4, () => null)],
      swapped: [roles(S1, (i) => (i % 2 ? 'historical record' : 'current guidance')), roles(S2, () => 'current guidance'), roles(S4, (i) => (i ? null : 'historical record'))],
    };
    const strip = (r: ReturnType<typeof computeMetrics>) => {
      const perCall: Record<string, Record<string, unknown>> = {};
      for (const [k, byR] of Object.entries(r.perCall)) { perCall[k] = {}; for (const [ranker, x] of Object.entries(byR)) { const { status_within_D: _s, historical_above_first_grade2: _h, ...rest } = x; perCall[k][ranker] = rest; } }
      return JSON.stringify({ table: r.table, excluded: r.excluded, comparisons: r.comparisons, perCall });
    };
    const results = Object.fromEntries(Object.entries(variants).map(([name, cs]) => [name, computeMetrics(batch(...cs, S3, S5), ['R0', 'I'], calSeal())]));
    const gating = Object.values(results).map(strip);
    expect(new Set(gating).size).toBe(1);                                                      // byte-identical gating output across the three labellings
    expect(JSON.stringify(results.labelled.table)).toBe(JSON.stringify(results.all_null.table));
    // ... while the diagnostics do move
    expect(results.labelled.perCall.C1.R0.historical_above_first_grade2).toEqual({ lower: 1, upper: 2 });
    expect(results.all_null.perCall.C1.R0.historical_above_first_grade2).toEqual({ lower: 0, upper: 2 });
    expect(results.swapped.perCall.C1.R0.historical_above_first_grade2).toEqual({ lower: 1, upper: 1 });
    expect(results.all_null.status_coverage.calibration).toMatchObject({ unknown_cells: { calls_with_null_role: 3, entries_with_null_role: 8 } });
    expect(results.labelled.status_coverage.calibration).toMatchObject({ unknown_cells: { calls_with_null_role: 2, entries_with_null_role: 4 } });
    // status fields never appear in the selector-facing table, nor in comparisons
    expect(JSON.stringify(results.all_null.table)).not.toContain('status');
    expect(JSON.stringify(results.all_null.comparisons)).not.toContain('status');
  });
});
