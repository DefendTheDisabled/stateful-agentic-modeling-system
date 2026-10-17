// CP-stm-081 Phase 3 — §4.5 metrics over loaded calls: nDCG per call and ranker, win/loss, the "also reported" fields,
// strata, equal-weight means and every-pair pairwise records (the selector's evidence), and the §5 held-out summary.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18, Principal msg0358): per call ×
//   ranker `status_within_D` (current/historical/labelled/unknown within D; null = N/A) and `historical_above_first_grade2`
//   as a {lower, upper} bound (unknown-role entries in the prefix widen it; null when no grade-2 is delivered within D);
//   `status_diagnostics` totals by ranker over all loaded calls and the usable/limited/idcg0 subsets; `status_coverage`
//   census over all pool rows, each call once, held-out reported unavailable. REPORT ONLY: `table`, means, pairwise,
//   comparisons and everything the selector or attribution consume are byte-identical for any role labelling.
// Edited by: Associate-Fable 2026-10-12 (fix 1, machine clock in raw/fix1/receipt.json) — F3: `computeMetrics` preflights every
//   call key and split through the seal before computing; `acceptanceSummary` requires an acceptance seal, held-out-only
//   input and uses the seal's own selected label; an optional computed-profile roster distinguishes "measured empty" from
//   "profile absent". Rulings msg0222/0236: one-entry = (known entry ∧ exactly one eligible expected id) ∨ explicit
//   `final.post_write_readback`; every required stratum is reported even when empty (mean null, never NaN); gain classes get
//   'mixed/unclassified' and the token-decrease condition; §5.1 "changed" = wins + losses, with ordered-list, set and
//   in-band nonzero changes reported alongside.
//
// Guarded entry points: `computeMetrics`, `acceptanceSummary`. Pure primitives (`dcg`, `idcg`, `deliveredOrder`,
// `callRankerMetrics`, `outcomeOf`, `gainClass`, `buildStrata`) take no seal and are UNGUARDED arithmetic over whatever
// LoadedCall they are handed; they are exported for tests and for the guarded entry points, not as sealed APIs.
//
// Exact CP math: gain = grade (0, 1, 2); DCG = Σ_{i=1..D} gain_i / log2(i + 1) over the delivered order; IDCG from ALL pool
// grades sorted descending, truncated to D (unknown-eligibility entries excluded); IDCG = 0 → the call is excluded from means
// and counted; reconstruction-limited calls are excluded from means, selection and attribution and reported; the usable call
// set is the same for every ranker (it depends on the pool, not the ranker); every call weighs equally; nothing is rounded;
// win = Δ > 0.01, loss = Δ < −0.01, else unchanged (strict, unrounded). Wins and losses are counted per call — never
// inferred from means. Means are summed in ascending call-key order so a rerun reproduces the same double.
import { SealError, type Seal } from './seal.js';
import {
  PURPOSE_KINDS, type GainClass, type HistoricalBound, type LoadedCall, type MetricTable, type Outcome, type PairwiseRecord, type PerCallRankerMetrics, type PoolFile,
  type Split, type StatusCoverage, type StatusCoverageSplit, type StatusCoverageUnavailable, type StatusTotals, type StatusWithinD, type StratumMean,
} from './types.js';

export class MetricsError extends Error {
  constructor(message: string) { super(message); this.name = 'MetricsError'; }
}
function fail(msg: string): never { throw new MetricsError(msg); }

export const WIN_THRESHOLD = 0.01;
export const discount = (position: number): number => 1 / Math.log2(position + 1);

/** DCG over the first min(D, gains.length) positions, 1-based discount. */
export function dcg(gains: number[], D: number): number {
  let s = 0;
  for (let i = 0; i < Math.min(D, gains.length); i++) s += gains[i] * discount(i + 1);
  return s;
}
/** IDCG: the pool's grades sorted descending, truncated to D. */
export function idcg(poolGrades: number[], D: number): number {
  return dcg([...poolGrades].sort((a, b) => b - a), D);
}

/** The delivered order of `list` within the judged depth: pool entries carrying that list, by rank (contiguity validated by the loader). */
export function deliveredOrder(pool: PoolFile, list: string): string[] {
  const rows: Array<[number, string]> = [];
  for (const e of pool.entries) for (const s of e.sources) if (s.list === list && typeof s.rank === 'number') rows.push([s.rank, e.entry_id]);
  rows.sort((a, b) => a[0] - b[0]);
  rows.forEach(([r], i) => { if (r !== i + 1) fail(`${pool.call_key}: list ${list} ranks are not contiguous`); });
  return rows.map(([, id]) => id);
}

export const outcomeOf = (delta: number): Outcome => (delta > WIN_THRESHOLD ? 'win' : delta < -WIN_THRESHOLD ? 'loss' : 'unchanged');

export function callRankerMetrics(call: LoadedCall, ranker: string): PerCallRankerMetrics {
  const delivered = deliveredOrder(call.pool, ranker);
  const gradeOf = (id: string): number => {
    const g = call.grades.get(id);
    if (!g) return fail(`${call.key}: delivered entry ${id} has no grade`);
    return g.grade;
  };
  for (const id of delivered) if (call.unknown_eligibility.has(id)) fail(`${call.key}: ranker ${ranker} delivered ${id}, an unknown-eligibility entry — the CP excludes such entries from IDCG only; no rule for its delivered gain (decision needed)`);
  const gains = delivered.map(gradeOf);
  const poolGrades = [...call.grades.values()].filter((g) => !call.unknown_eligibility.has(g.entry_id)).map((g) => g.grade);
  const d = dcg(gains, call.D), i = idcg(poolGrades, call.D);
  const ndcg = i > 0 ? d / i : null;
  const firstG2 = gains.findIndex((g) => g === 2);
  const hasG2InPool = poolGrades.some((g) => g === 2);
  const tok = (id: string): number => call.tokens.get(id) ?? fail(`${call.key}: no token count for ${id}`);
  // Status diagnostics (CP v0.3.18; REPORT ONLY). Reported for every kind whose grades carry status roles (ruling: final.status_matters
  // governs; history/falsification included). An explicit-null role under status_matters is UNKNOWN: counted, never imputed.
  let statusWithinD: StatusWithinD | null = null;
  let historical: HistoricalBound | null = null;
  if (call.status_matters) {
    const tally = (ids: string[]): StatusWithinD => {
      const t: StatusWithinD = { current_guidance: 0, historical_record: 0, labelled: 0, unknown: 0 };
      for (const id of ids) {
        const role = call.grades.get(id)!.status_role;
        if (role === 'current guidance') t.current_guidance++;
        else if (role === 'historical record') t.historical_record++;
        else if (role === null) t.unknown++;
        else fail(`${call.key}: ${id} carries an unexpected status_role ${String(role)}`);
      }
      t.labelled = t.current_guidance + t.historical_record;
      return t;
    };
    statusWithinD = tally(delivered);
    if (firstG2 >= 0) {
      // Above the first delivered grade-2: a BOUND, because unknown-role entries in the prefix may or may not be historical.
      const prefix = tally(delivered.slice(0, firstG2));
      historical = { lower: prefix.historical_record, upper: prefix.historical_record + prefix.unknown };
    } // else: no first grade-2 delivered within D — the bound is undefined (null), not the count over the whole list
  }
  return {
    key: call.key, ranker, delivered, dcg: d, idcg: i, ndcg,
    useful_within_D: gains.filter((g) => g >= 1).length,
    first_grade2_rank: firstG2 >= 0 ? firstG2 + 1 : null,
    grade2_is_first: hasG2InPool ? firstG2 === 0 : null,
    grade2_reciprocal_rank: hasG2InPool ? (firstG2 >= 0 ? 1 / (firstG2 + 1) : 0) : null,
    tokens_within_D: delivered.reduce((s, id) => s + tok(id), 0),
    tokens_before_first_grade2: firstG2 >= 0 ? delivered.slice(0, firstG2).reduce((s, id) => s + tok(id), 0) : null,
    status_within_D: statusWithinD,
    historical_above_first_grade2: historical,
  };
}

const emptyTotals = (): StatusTotals => ({ calls: 0, status_matters_calls: 0, not_applicable_calls: 0, within_D: { current_guidance: 0, historical_record: 0, labelled: 0, unknown: 0 }, bound_defined_calls: 0, bound_undefined_calls: 0, historical_above_first_grade2_sum: { lower: 0, upper: 0 } });
function addTotals(t: StatusTotals, m: PerCallRankerMetrics): void {
  t.calls++;
  if (m.status_within_D === null) { t.not_applicable_calls++; return; }
  t.status_matters_calls++;
  t.within_D.current_guidance += m.status_within_D.current_guidance; t.within_D.historical_record += m.status_within_D.historical_record;
  t.within_D.labelled += m.status_within_D.labelled; t.within_D.unknown += m.status_within_D.unknown;
  if (m.historical_above_first_grade2 === null) t.bound_undefined_calls++;
  else { t.bound_defined_calls++; t.historical_above_first_grade2_sum.lower += m.historical_above_first_grade2.lower; t.historical_above_first_grade2_sum.upper += m.historical_above_first_grade2.upper; }
}

/**
 * Status diagnostics totals per ranker (CP v0.3.18; REPORT ONLY): over ALL loaded calls and separately over the usable,
 * limited and IDCG-0 subsets. Nothing here feeds `table`, means, pairwise, selection or attribution.
 */
export function statusDiagnostics(perCall: Record<string, Record<string, PerCallRankerMetrics>>, rankers: readonly string[], subsets: { usable: readonly string[]; limited: readonly string[]; idcg0: readonly string[] }): StatusDiagnosticsReport {
  const keys = Object.keys(perCall).sort();
  const totals: StatusDiagnosticsReport['totals_by_ranker'] = {};
  for (const r of rankers) {
    const t = { all: emptyTotals(), usable: emptyTotals(), limited: emptyTotals(), idcg0: emptyTotals() };
    for (const k of keys) {
      const m = perCall[k][r];
      addTotals(t.all, m);
      if (subsets.usable.includes(k)) addTotals(t.usable, m); else if (subsets.limited.includes(k)) addTotals(t.limited, m); else if (subsets.idcg0.includes(k)) addTotals(t.idcg0, m);
    }
    totals[r] = t;
  }
  return {
    unit: 'calls: each loaded call once per ranker; within_D: entry × call incidences delivered within D on status-matters calls (an entry delivered in two calls counts twice); bound sums: over calls whose bound is defined; status-matters-false calls are N/A (counted, contributing nothing); report only — never in means, pairwise, selection or attribution',
    scope: { all: keys.length, usable: subsets.usable.length, limited: subsets.limited.length, idcg0: subsets.idcg0.length },
    totals_by_ranker: totals,
  };
}
export interface StatusDiagnosticsReport {
  unit: string;
  scope: { all: number; usable: number; limited: number; idcg0: number };
  totals_by_ranker: Record<string, { all: StatusTotals; usable: StatusTotals; limited: StatusTotals; idcg0: StatusTotals }>;
}

/**
 * Status-annotation coverage census (CP v0.3.18; REPORT ONLY): over the loaded calls' final structure, each call once (not
 * per ranker), over ALL pool rows (limited and IDCG-0 calls included). Not grade-weighted. A split absent from the batch is
 * reported unavailable with the reason — the held-out roles are co-located with the sealed grades and are never read here.
 */
export function statusCoverage(calls: Map<string, LoadedCall>): StatusCoverage {
  const splits: Record<Split, LoadedCall[]> = { calibration: [], 'held-out': [] };
  for (const key of [...calls.keys()].sort()) { const c = calls.get(key)!; splits[c.split].push(c); }
  const census = (list: LoadedCall[], split: Split): StatusCoverageSplit | StatusCoverageUnavailable => {
    if (list.length === 0) return { available: false, reason: split === 'held-out' ? 'roles co-located with sealed grades; not read' : 'no calibration call in this batch' };
    const part = (meaning: 'unknown' | 'not applicable') => ({ calls: 0, entries: 0, calls_with_null_role: 0, entries_with_null_role: 0, meaning });
    const t = part('unknown'), f = part('not applicable');
    const withUnknown: string[] = [];
    for (const c of list) {
      const p = c.status_matters ? t : f;
      p.calls++;
      let nulls = 0;
      for (const g of c.grades.values()) { p.entries++; if (g.status_role === null) nulls++; }
      p.entries_with_null_role += nulls;
      if (nulls > 0) { p.calls_with_null_role++; if (c.status_matters) withUnknown.push(c.key); }
    }
    return {
      available: true,
      unit: 'calls once each; entries = graded pool rows, entry × call (duplicate IDs across calls counted per call); not grade-weighted',
      calls: list.length, entries: t.entries + f.entries,
      status_matters_true: t as StatusCoverageSplit['status_matters_true'], status_matters_false: f as StatusCoverageSplit['status_matters_false'],
      null_role_cells_all: { calls_with_null_role: t.calls_with_null_role + f.calls_with_null_role, entries_with_null_role: t.entries_with_null_role + f.entries_with_null_role },
      unknown_cells: { calls_with_null_role: t.calls_with_null_role, entries_with_null_role: t.entries_with_null_role },
      calls_with_unknown: withUnknown,
    };
  };
  return { calibration: census(splits.calibration, 'calibration'), 'held-out': census(splits['held-out'], 'held-out') };
}

/**
 * §4.5 gain class for a candidate that scores above the reference on a call (Δ > 0), per the Principal's ruling: a grade-2
 * entry delivered within D that the reference did not deliver → "newly delivered entry"; else a grade-1 such entry →
 * "newly delivered complement"; else the same full delivered set → "same set reordered"; otherwise "irrelevant tokens
 * removed" ONLY if the grade-0 token total within D decreased, else "mixed/unclassified". null when Δ ≤ 0.
 */
export function gainClass(cand: PerCallRankerMetrics, ref: PerCallRankerMetrics, call: LoadedCall): GainClass | null {
  if (cand.ndcg === null || ref.ndcg === null || cand.ndcg - ref.ndcg <= 0) return null;
  const refSet = new Set(ref.delivered);
  const grade = (id: string) => call.grades.get(id)!.grade;
  const added = cand.delivered.filter((id) => !refSet.has(id));
  if (added.some((id) => grade(id) === 2)) return 'newly delivered entry';
  if (added.some((id) => grade(id) === 1)) return 'newly delivered complement';
  const candSet = new Set(cand.delivered);
  if (candSet.size === refSet.size && [...candSet].every((id) => refSet.has(id))) return 'same set reordered';
  const zeroTokens = (ids: string[]) => ids.filter((id) => grade(id) === 0).reduce((s, id) => s + (call.tokens.get(id) ?? fail(`${call.key}: no token count for ${id}`)), 0);
  return zeroTokens(cand.delivered) < zeroTokens(ref.delivered) ? 'irrelevant tokens removed' : 'mixed/unclassified';
}

/** One-entry rule (ruling): known-entry kind with exactly one eligible expected entry, or an explicitly reviewed post-write readback. */
export function isOneEntry(c: LoadedCall): { one_entry: boolean; by_rule: boolean; by_readback: boolean; readback_declared: boolean } {
  const eligibleExpected = c.manifest.expected_entry_ids.filter((id) => !c.unknown_eligibility.has(id));
  const by_rule = c.purpose.final.kind === 'known entry' && eligibleExpected.length === 1;
  const declared = c.purpose.final.post_write_readback;
  const by_readback = declared === true;
  return { one_entry: by_rule || by_readback, by_rule, by_readback, readback_declared: declared !== undefined };
}

/** Required strata, always present (possibly empty), plus observed agent:* and family:* strata, over the usable calls. */
export function buildStrata(calls: Map<string, LoadedCall>, usable: string[], callerGroups: readonly string[] = ['state-manager', 'other'], projects: readonly string[] = []): Record<string, string[]> {
  const strata: Record<string, string[]> = { all: [...usable] };
  for (const g of callerGroups) strata[`caller:${g}`] = [];
  for (const p of projects) strata[`project:${p}`] = [];
  for (const k of PURPOSE_KINDS) strata[`kind:${k}`] = [];
  strata['absence-check'] = []; strata['one-entry'] = []; strata['query-implied'] = [];
  const add = (name: string, key: string) => (strata[name] ??= []).push(key);
  for (const key of usable) {
    const c = calls.get(key)!, p = c.purpose;
    add(`caller:${p.caller_class}`, key);
    add(`agent:${p.caller}`, key);
    add(`project:${c.project}`, key);
    add(`kind:${p.final.kind}`, key);
    if (p.final.absence_check) add('absence-check', key);
    if (isOneEntry(c).one_entry) add('one-entry', key);
    if (p.final.purpose_basis === 'query-implied') add('query-implied', key);
    add(`family:${p.family}`, key);
  }
  return strata;
}

export interface MetricsResult {
  perCall: Record<string, Record<string, PerCallRankerMetrics>>;
  table: MetricTable;
  excluded: { limited: string[]; idcg0: string[] };
  /** Per candidate-vs-reference, per usable call: Δ, outcome and gain class (reported). */
  comparisons: Record<string, Record<string, Record<string, { delta: number; outcome: Outcome; gain: GainClass | null }>>>;
  /** CP v0.3.18 status diagnostics (REPORT ONLY; `table` is unaffected). */
  status_diagnostics: StatusDiagnosticsReport;
  /** CP v0.3.18 coverage census of the loaded calls' annotations (REPORT ONLY; each call once). */
  status_coverage: StatusCoverage;
}

export interface ComputeOptions {
  /** Strata the report must carry even when empty (defaults: caller groups state-manager/other; projects from the calls). */
  callerGroups?: readonly string[];
  projects?: readonly string[];
  /**
   * Computed-profile roster for this batch (e.g. the pool summary's `lists`). When given, every ranker must be in it so a
   * profile that was never materialized is an error, not an empty delivered list measured as nDCG 0.
   */
  roster?: readonly string[];
}

/**
 * GUARDED: every call key and split is preflighted through the seal before anything is computed; a held-out record under a
 * calibration seal, a reserve, an unknown key or a split that contradicts the seal is refused. Then every ranker's per-call
 * metrics and the equal-weight means and every-pair pairwise records over the usable calls.
 */
export function computeMetrics(calls: Map<string, LoadedCall>, rankers: string[], seal: Seal, options: ComputeOptions = {}): MetricsResult {
  if (rankers.length === 0) fail('no rankers named');
  if (new Set(rankers).size !== rankers.length) fail('rankers repeat');
  // Preflight the whole batch (F3): keys through the seal, split identity, ranker lock, roster — before any arithmetic.
  for (const [key, c] of calls) {
    if (c.key !== key) throw new SealError(`${key}: map key ≠ record key ${c.key}`);
    const split = seal.assertReadable(key);
    if (c.split !== split || c.manifest.split !== split) throw new SealError(`${key}: record split ${c.split}/${c.manifest.split} ≠ sealed split ${split}`);
  }
  for (const r of rankers) seal.assertRankerAllowed(r);
  if (options.roster) for (const r of rankers) if (!options.roster.includes(r)) fail(`ranker ${r} is not in the computed-profile roster [${options.roster.join(', ')}] — profile absent, not an empty result`);
  const keys = [...calls.keys()].sort();
  const perCall: Record<string, Record<string, PerCallRankerMetrics>> = {};
  const limited: string[] = [], idcg0: string[] = [], usable: string[] = [];
  for (const key of keys) {
    const c = calls.get(key)!;
    perCall[key] = {};
    for (const r of rankers) perCall[key][r] = callRankerMetrics(c, r);
    const idcgs = new Set(rankers.map((r) => perCall[key][r].idcg));
    if (idcgs.size !== 1) fail(`${key}: IDCG differs between rankers — the usable set would not be shared`);
    if (c.limited) limited.push(key);
    else if (perCall[key][rankers[0]].ndcg === null) idcg0.push(key);
    else usable.push(key);
  }
  const projects = options.projects ?? [...new Set(keys.map((k) => calls.get(k)!.project))].sort();
  const strata = buildStrata(calls, usable, options.callerGroups, projects);
  const means: Record<string, Record<string, StratumMean>> = {};
  for (const r of rankers) {
    means[r] = {};
    for (const [name, ks] of Object.entries(strata)) {
      let sum = 0;
      for (const k of ks) sum += perCall[k][r].ndcg as number;
      means[r][name] = { calls: ks.length, meanNdcg: ks.length ? sum / ks.length : null };
    }
  }
  const comparisons: MetricsResult['comparisons'] = {};
  const pairwise: MetricTable['pairwise'] = {};
  for (const cand of rankers) {
    comparisons[cand] = {}; pairwise[cand] = {};
    for (const ref of rankers) {
      if (ref === cand) continue;
      comparisons[cand][ref] = {};
      for (const k of usable) {
        const a = perCall[k][cand], b = perCall[k][ref];
        const delta = (a.ndcg as number) - (b.ndcg as number);
        comparisons[cand][ref][k] = { delta, outcome: outcomeOf(delta), gain: gainClass(a, b, calls.get(k)!) };
      }
      pairwise[cand][ref] = {};
      for (const [name, ks] of Object.entries(strata)) {
        const rec: PairwiseRecord = { calls: ks.length, wins: 0, losses: 0, unchanged: 0 };
        for (const k of ks) { const o = comparisons[cand][ref][k].outcome; if (o === 'win') rec.wins++; else if (o === 'loss') rec.losses++; else rec.unchanged++; }
        pairwise[cand][ref][name] = rec;
      }
    }
  }
  let byRule = 0, byReadback = 0, undeclared = 0, tokensEstimated = 0;
  for (const k of usable) { const o = isOneEntry(calls.get(k)!); if (o.by_rule) byRule++; if (o.by_readback) byReadback++; if (!o.readback_declared) undeclared++; tokensEstimated += calls.get(k)!.tokens_estimated; }
  return {
    perCall,
    table: { rankers: [...rankers], usable, strata, means, pairwise, counts: { usable: usable.length, limited: limited.length, idcg0: idcg0.length, one_entry_by_rule: byRule, one_entry_by_readback: byReadback, readback_undeclared: undeclared, tokens_estimated: tokensEstimated } },
    excluded: { limited, idcg0 }, comparisons,
    status_diagnostics: statusDiagnostics(perCall, rankers, { usable, limited, idcg0 }),
    status_coverage: statusCoverage(calls),
  };
}

/** §5.1 summary of the selected configuration against R0 on the (sealed) held-out usable calls. Criteria are reported, not decided. */
export interface AcceptanceSummary {
  selected: string;
  usable: string[];
  excluded: { limited: string[]; idcg0: string[] };
  perCall: Record<string, { delta: number; outcome: Outcome; delivered_list_changed: boolean; delivered_set_changed: boolean; newly_undelivered_grade2: string[] }>;
  /** §5.1 "calls changed" (ruling): wins + losses, i.e. |Δ| > 0.01. */
  changed: number;
  /** Reported alongside, not the gate: ordered top-D list differs; delivered set differs; Δ ≠ 0 but within the ±0.01 band. */
  delivered_list_changed: number;
  delivered_set_changed: number;
  nonzero_delta_within_band: number;
  mean_delta: number | null;
  wins: number;
  losses: number;
  by_stratum: Record<string, { calls: number; mean_delta: number | null; wins: number; losses: number }>;
}

/**
 * GUARDED: requires an acceptance seal (the selected label comes from the seal, not the caller), and a batch of held-out
 * calls only (a calibration call here is refused — the calibration fidelity view is `computeMetrics` on calibration input).
 */
export function acceptanceSummary(calls: Map<string, LoadedCall>, seal: Seal, options: ComputeOptions = {}): AcceptanceSummary {
  if (seal.mode.kind !== 'acceptance' || seal.selectedLabel === null) throw new SealError('acceptanceSummary requires an acceptance seal naming the selected configuration');
  const selected = seal.selectedLabel;
  for (const [key, c] of calls) if (c.split !== 'held-out' || seal.classify(key) !== 'held-out') throw new SealError(`${key}: acceptanceSummary accepts held-out calls only (got ${c.split}/${seal.classify(key)})`);
  const m = computeMetrics(calls, ['R0', selected], seal, options);
  const perCall: AcceptanceSummary['perCall'] = {};
  let listChanged = 0, setChanged = 0, inBand = 0, sum = 0, wins = 0, losses = 0;
  const strata: Record<string, { calls: number; sum: number; wins: number; losses: number }> = {};
  for (const name of Object.keys(m.table.strata)) if (name !== 'all' && !name.startsWith('agent:') && !name.startsWith('kind:')) strata[name] = { calls: 0, sum: 0, wins: 0, losses: 0 };
  for (const k of m.table.usable) {
    const sel = m.perCall[k][selected], r0 = m.perCall[k].R0;
    const delta = (sel.ndcg as number) - (r0.ndcg as number);
    const o = outcomeOf(delta);
    const c = calls.get(k)!;
    const grade = (id: string) => c.grades.get(id)!.grade;
    const selSet = new Set(sel.delivered), r0Set = new Set(r0.delivered);
    const listDiff = sel.delivered.length !== r0.delivered.length || sel.delivered.some((id, i) => r0.delivered[i] !== id);
    const setDiff = selSet.size !== r0Set.size || [...selSet].some((id) => !r0Set.has(id));
    perCall[k] = { delta, outcome: o, delivered_list_changed: listDiff, delivered_set_changed: setDiff, newly_undelivered_grade2: r0.delivered.filter((id) => grade(id) === 2 && !selSet.has(id)) };
    if (listDiff) listChanged++;
    if (setDiff) setChanged++;
    if (delta !== 0 && o === 'unchanged') inBand++;
    sum += delta; if (o === 'win') wins++; else if (o === 'loss') losses++;
    for (const [name, ks] of Object.entries(m.table.strata)) {
      if (!(name in strata) || !ks.includes(k)) continue;
      const st = strata[name];
      st.calls++; st.sum += delta; if (o === 'win') st.wins++; else if (o === 'loss') st.losses++;
    }
  }
  const by_stratum: AcceptanceSummary['by_stratum'] = {};
  for (const [s, st] of Object.entries(strata)) by_stratum[s] = { calls: st.calls, mean_delta: st.calls ? st.sum / st.calls : null, wins: st.wins, losses: st.losses };
  return { selected, usable: m.table.usable, excluded: m.excluded, perCall, changed: wins + losses, delivered_list_changed: listChanged, delivered_set_changed: setChanged, nonzero_delta_within_band: inBand, mean_delta: m.table.usable.length ? sum / m.table.usable.length : null, wins, losses, by_stratum };
}
