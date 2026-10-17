// CP-stm-081 Phase 3 — §4.7 residual-loss attribution on S1 (calibration, reconstruction-limited calls excluded).
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1, machine clock in raw/fix1/receipt.json) — F5: entry-id ties use production's
//   plain string comparison (`sams/src/read/search.ts:544–547`, HM-03-012: `a.entry_id < b.entry_id`), for neutral-order ties
//   AND the pair-choice "lower entry ID"; F6: balanced quoted phrases are recognized after ordinary opening punctuation, the
//   apostrophe-only negative stays; CP v0.3.16 (Principal msg0236): the competitor is the lowest-graded entry ranked above the
//   target WITHIN THE TOP D (nearest), the target may lie outside D; Stage-2 trigger compares eight kinds (pool N<10, pool
//   N≥10, the other six classes) with strict-greater rules and one permitted tie; `candidates_complete` must be asserted
//   before an absent trace record may mean "pool".
// Edited by: Partner-GPT 2026-10-13T06:55-05:00 — P(a): neutral delivery repairs an outside-D target; neutral relative order repairs an inside-D target.
//
// Settled by the CP and the Principal's rulings (v0.3.14–16):
//   - a call has a residual loss only if some eligible grade-2 entry lies outside the top D while an entry of lower grade is
//     inside it, or a grade-0 entry ranks above a grade-2 one (deliberately NOT every DCG-improving swap);
//   - one pair per call: the worst-placed such grade-2 entry (ties: lower stored entry ID, plain string order) and its
//     competitor — the lowest-graded entry ranked above it within the top D, nearest to it; classes in order: pool,
//     admission, preference, broad entry, score gap, erased form, unclassified; the neutral-preference order (type,
//     confidence, status, dampening all 1.0) is an offline diagnostic over the current S1 trace with production ties, and
//     never selects;
//   - preference: for an outside-D target, neutral preferences must deliver it within the judged depth D; for an inside-D
//     target, they must place it above its competitor. The D reading was confirmed by the Principal (msg0236).
//   - broad entry: the competitor is on BOTH query lists AND strictly longer than the call's P90, where P90 is the
//     nearest-rank ceil(0.9·n) of stored estimated_tokens over active-type entries existing and valid at the call's as_of,
//     before metadata filters (computed by the outer provider per call; `nearestRankP90` here is that arithmetic); null
//     stored tokens use the writer estimator and are counted; lengths are the latest stored values;
//   - erased form: a hyphenated alphanumeric identifier of ≥ 2 segments or a balanced quoted phrase in the query that the
//     grade-2 entry contains verbatim and the competitor does not — containment case-insensitive after whitespace collapse,
//     over latest title + content; classified after score gap and reported;
//   - Stage-2 trigger (v0.3.16): report the seven classes with the pool class split by N; compare eight kinds; CC iff score
//     gap ≥ 5 and strictly greater than every other kind; B iff pool (N < 10) ≥ 5 and strictly greater than every other
//     kind; the only permitted maximum tie is score gap = pool (N < 10), both ≥ 5 → CC; any other maximum tie → stop.
import type { Grade } from './types.js';

export class AttributionError extends Error {
  constructor(message: string) { super(message); this.name = 'AttributionError'; }
}
function fail(msg: string): never { throw new AttributionError(msg); }

export interface CandidateTrace {
  entry_id: string;
  /** Lists that carried the candidate at the call's N: list name → rank, or null for a rankless source (trigger-only). */
  sources: Record<string, number | null>;
  admitted: boolean;
  /** Preference-free fusion score (every preference = 1) reconstructed from the trace by the provider; null when not admitted. */
  neutral_score: number | null;
  /** Production tie-break field (ISO timestamp). */
  modified_at: string;
  /** Latest stored estimated_tokens, or the writer estimator when stored is null. */
  length: number;
  length_source: 'stored' | 'estimated';
  latest_title?: string;
  latest_content?: string;
}

export interface AttributionCall {
  key: string;
  N: number;
  D: number;
  query: string;
  /** S1's full production order over admitted candidates (ranks 1..m). */
  order: string[];
  /** Pool grades after amendments. */
  grades: Map<string, Grade>;
  /** Pool entries minus unknown-eligibility entries. */
  eligible: Set<string>;
  /** Every candidate on any of S1's lists at the call's N (the trace), by entry id. */
  candidates: Record<string, CandidateTrace>;
  /** The provider asserts the trace holds EVERY candidate of every list; only then may an absent target mean "pool". */
  candidates_complete: boolean;
  /** The call's P90 at its as_of (declared by the outer provider per the ruling above). */
  p90_tokens: number;
  /** Optional override of the extracted query forms. */
  query_forms?: string[];
  /** Optional override of the offline neutral order (admitted candidates); otherwise computed here with production ties. */
  neutral_order?: string[];
}

export type LossClass = 'pool' | 'admission' | 'preference' | 'broad entry' | 'score gap' | 'erased form' | 'unclassified';
export const LOSS_CLASSES: readonly LossClass[] = ['pool', 'admission', 'preference', 'broad entry', 'score gap', 'erased form', 'unclassified'];

export const PREFERENCE_DEPTH_NOTE = 'preference evaluated at the judged depth D (Principal-confirmed): an outside-D target must enter D; an inside-D target must outrank its competitor with neutral preferences';

export interface AttributionResult {
  key: string;
  N: number;
  D: number;
  residual: boolean;
  target: string | null;
  /** 1-based rank in S1's order; null = not in the order (not admitted or on no list). */
  target_rank: number | null;
  competitor: string | null;
  competitor_rank: number | null;
  competitor_grade: Grade | null;
  class: LossClass | null;
  neutral_rank_target: number | null;
  neutral_rank_competitor: number | null;
  query_forms: string[];
  length_estimated_cases: number;
  detail: string;
  notes: string[];
}

/** Nearest-rank P90: the ceil(0.9·n)-th smallest value (1-based). Throws on an empty or non-finite population. */
export function nearestRankP90(values: number[]): number {
  if (values.length === 0) fail('P90: empty population');
  for (const v of values) if (!Number.isFinite(v)) fail(`P90: non-finite value ${String(v)}`);
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.9 * sorted.length) - 1];
}

/**
 * Query forms: hyphenated alphanumeric identifiers with ≥ 2 segments, and balanced quoted phrases — straight double or single
 * quotes whose opening quote follows the start, whitespace or ordinary opening punctuation and whose closing quote precedes
 * the end, whitespace or ordinary punctuation; curly quotes anywhere. An apostrophe inside a word is not an opening quote.
 */
export function extractQueryForms(query: string): string[] {
  const forms = new Set<string>();
  for (const m of query.matchAll(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g)) forms.add(m[0]);
  const quoted = /(?:^|[\s([{<])"([^"]+?)"(?=$|[\s.,;:!?)\]}>])|(?:^|[\s([{<])'([^']+?)'(?=$|[\s.,;:!?)\]}>])|“([^”]+?)”|‘([^’]+?)’/g;
  for (const m of query.matchAll(quoted)) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (inner) forms.add(inner);
  }
  return [...forms];
}

export const normalizeText = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** Verbatim containment, case-insensitive after whitespace collapse, over latest title + content. */
export function containsForm(title: string, content: string, form: string): boolean {
  return normalizeText(`${title} ${content}`).includes(normalizeText(form));
}

/** Production entry-id order (search.ts:547, HM-03-012): plain string comparison of the stored id — `p:10` sorts before `p:2`. */
export function compareEntryIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Offline neutral order: admitted candidates by neutral score desc, then modified_at desc, then stored entry id asc (production ties). */
export function neutralOrder(candidates: Record<string, CandidateTrace>): string[] {
  const admitted = Object.values(candidates).filter((c) => c.admitted);
  for (const c of admitted) if (c.neutral_score === null || !Number.isFinite(c.neutral_score)) fail(`neutral order: admitted candidate ${c.entry_id} has no finite neutral_score`);
  return admitted.sort((x, y) => (y.neutral_score as number) - (x.neutral_score as number) || (y.modified_at < x.modified_at ? -1 : y.modified_at > x.modified_at ? 1 : 0) || compareEntryIds(x.entry_id, y.entry_id)).map((c) => c.entry_id);
}

const bestListRank = (c: CandidateTrace | undefined): number => {
  if (!c) return Number.POSITIVE_INFINITY;
  const ranks = Object.values(c.sources).filter((r): r is number => typeof r === 'number');
  return ranks.length ? Math.min(...ranks) : Number.POSITIVE_INFINITY;
};
const onBothQueryLists = (c: CandidateTrace): boolean => typeof c.sources.keyword === 'number' && typeof c.sources.meaning === 'number';

export function attributeCall(call: AttributionCall): AttributionResult {
  if (typeof call.candidates_complete !== 'boolean') fail(`${call.key}: candidates_complete must be asserted by the provider`);
  const rankOf = new Map<string, number>();
  call.order.forEach((id, i) => { if (rankOf.has(id)) fail(`${call.key}: ${id} appears twice in the order`); rankOf.set(id, i + 1); });
  const rank = (id: string): number => rankOf.get(id) ?? Number.POSITIVE_INFINITY;
  const gradeOf = (id: string): Grade | undefined => call.grades.get(id);
  const forms = call.query_forms ?? extractQueryForms(call.query);
  const estimatedCases = Object.values(call.candidates).filter((c) => c.length_source === 'estimated').length;
  const notes = [PREFERENCE_DEPTH_NOTE];
  const base = { key: call.key, N: call.N, D: call.D, query_forms: forms, length_estimated_cases: estimatedCases, notes };
  const none = (detail: string): AttributionResult => ({ ...base, residual: false, target: null, target_rank: null, competitor: null, competitor_rank: null, competitor_grade: null, class: null, neutral_rank_target: null, neutral_rank_competitor: null, detail });

  // Residual-loss targets: eligible grade-2 entries that the CP's predicate names.
  const graded = [...call.grades.keys()];
  const insideLower = graded.some((id) => rank(id) <= call.D && (gradeOf(id) as number) < 2);
  const targets = graded.filter((id) => {
    if (gradeOf(id) !== 2 || !call.eligible.has(id)) return false;
    const r = rank(id);
    if (r > call.D) return insideLower;                                   // outside the top D while a lower-graded entry is inside
    return graded.some((o) => gradeOf(o) === 0 && rank(o) < r);           // inside, with a grade-0 entry above it
  });
  if (targets.length === 0) return none('no residual loss: no eligible grade-2 entry is displaced under the CP predicate');
  targets.sort((a, b) => (rank(b) - rank(a)) || compareEntryIds(a, b));   // worst placed first (∞ worst); ties → lower stored id
  const target = targets[0];
  const tRank = rank(target);
  // Competitor (v0.3.16): among graded entries ranked above the target AND within the top D, the lowest grade; nearest (largest rank).
  const above = graded.filter((id) => rank(id) < tRank && rank(id) <= call.D);
  if (above.length === 0) return none(`residual target ${target} has no graded entry above it within the top D (cannot form a pair)`);
  const minGrade = Math.min(...above.map((id) => gradeOf(id) as number));
  const competitor = above.filter((id) => gradeOf(id) === minGrade).sort((a, b) => rank(b) - rank(a))[0];
  const cRank = rank(competitor);

  const tTrace = call.candidates[target], cTrace = call.candidates[competitor];
  if (!cTrace) fail(`${call.key}: competitor ${competitor} is in S1's order but not in the trace`);
  const result = (cls: LossClass, detail: string, nt: number | null = null, nc: number | null = null): AttributionResult => ({ ...base, residual: true, target, target_rank: Number.isFinite(tRank) ? tRank : null, competitor, competitor_rank: cRank, competitor_grade: minGrade as Grade, class: cls, neutral_rank_target: nt, neutral_rank_competitor: nc, detail });

  // 1. Pool — on no list at the call's N. An absent trace record means "pool" only when the provider proved the trace complete.
  if (!tTrace || Object.keys(tTrace.sources).length === 0) {
    if (!call.candidates_complete) fail(`${call.key}: target ${target} has no trace record and the trace is not asserted complete — cannot classify as pool (provider must supply the full candidate roster)`);
    return result('pool', `${target} is on no list at N = ${call.N}`);
  }
  // 2. Admission — on a list but rejected by the matching rule.
  if (!tTrace.admitted) return result('admission', `${target} is on a list [${Object.keys(tTrace.sources).join(', ')}] but not admitted`);
  // 3. Preference repairs the specific loss: entry into D for an outside target,
  // or relative order against the competitor for an already-delivered target.
  const order = call.neutral_order ?? neutralOrder(call.candidates);
  const nt = order.indexOf(target) + 1, nc = order.indexOf(competitor) + 1;
  if (nt === 0 || nc === 0) fail(`${call.key}: neutral order lacks ${nt === 0 ? target : competitor}`);
  const preferenceRepairsLoss = tRank > call.D ? nt <= call.D : nt < nc;
  if (preferenceRepairsLoss) return result('preference', `neutral rank ${nt} (D = ${call.D}; competitor ${nc}; target was ${tRank > call.D ? 'outside' : 'inside'} D)`, nt, nc);
  // 4. Broad entry — competitor on both query lists and strictly longer than P90.
  if (onBothQueryLists(cTrace) && cTrace.length > call.p90_tokens) return result('broad entry', `competitor on both query lists, length ${cTrace.length} > P90 ${call.p90_tokens}${cTrace.length_source === 'estimated' ? ' (estimated)' : ''}`, nt, nc);
  // 5. Score gap — target's best single-list rank better, yet the competitor is above it with neutral preferences.
  const bt = bestListRank(tTrace), bc = bestListRank(cTrace);
  if (bt < bc && nc < nt) return result('score gap', `best list rank ${bt} vs competitor ${bc}; neutral ranks ${nt} vs ${nc}`, nt, nc);
  // 6. Erased form — a query form the target contains verbatim and the competitor does not.
  if (forms.length > 0) {
    for (const [id, tr] of [[target, tTrace], [competitor, cTrace]] as const) if (tr.latest_title === undefined || tr.latest_content === undefined) fail(`${call.key}: ${id} lacks latest title/content needed for erased-form containment (forms: ${forms.join(' | ')})`);
    const hit = forms.find((f) => containsForm(tTrace.latest_title!, tTrace.latest_content!, f) && !containsForm(cTrace.latest_title!, cTrace.latest_content!, f));
    if (hit) return result('erased form', `form "${hit}" in ${target}, not in ${competitor}`, nt, nc);
  }
  return result('unclassified', `no class applies (neutral ranks ${nt} vs ${nc}; best list ranks ${bt} vs ${bc}; forms ${forms.length})`, nt, nc);
}

export type TriggerKind = 'pool (N<10)' | 'pool (N>=10)' | 'admission' | 'preference' | 'broad entry' | 'score gap' | 'erased form' | 'unclassified';
export const TRIGGER_KINDS: readonly TriggerKind[] = ['pool (N<10)', 'pool (N>=10)', 'admission', 'preference', 'broad entry', 'score gap', 'erased form', 'unclassified'];

export interface Stage2Decision {
  decision: 'CC' | 'B' | 'none';
  /** The seven §4.7 classes, reported; pool is also split by N below. */
  classes: Record<LossClass, number>;
  /** The eight kinds the rule compares (v0.3.16). */
  kinds: Record<TriggerKind, number>;
  max: number;
  kinds_at_max: TriggerKind[];
  detail: string;
}

/** §4.7 trigger, CP v0.3.16. Counts are over calls with a residual loss. The rule decides; nothing here is a default. */
export function stage2Decision(results: AttributionResult[]): Stage2Decision {
  const classes = Object.fromEntries(LOSS_CLASSES.map((c) => [c, 0])) as Record<LossClass, number>;
  const kinds = Object.fromEntries(TRIGGER_KINDS.map((k) => [k, 0])) as Record<TriggerKind, number>;
  for (const r of results) {
    if (!r.residual || !r.class) continue;
    classes[r.class]++;
    kinds[r.class === 'pool' ? (r.N < 10 ? 'pool (N<10)' : 'pool (N>=10)') : r.class]++;
  }
  const max = Math.max(...Object.values(kinds));
  const atMax = TRIGGER_KINDS.filter((k) => kinds[k] === max);
  const sg = kinds['score gap'], low = kinds['pool (N<10)'];
  let decision: Stage2Decision['decision'] = 'none';
  let detail: string;
  if (max === 0) detail = 'no residual losses';
  else if (atMax.length === 1 && atMax[0] === 'score gap' && sg >= 5) { decision = 'CC'; detail = `score gap ${sg} ≥ 5 and strictly greater than every other kind → CC`; }
  else if (atMax.length === 1 && atMax[0] === 'pool (N<10)' && low >= 5) { decision = 'B'; detail = `pool (N<10) ${low} ≥ 5 and strictly greater than every other kind → B`; }
  else if (atMax.length === 2 && atMax.includes('score gap') && atMax.includes('pool (N<10)') && sg >= 5 && low >= 5) { decision = 'CC'; detail = `score gap ${sg} = pool (N<10) ${low}, both ≥ 5, the only permitted maximum tie → CC`; }
  else if (atMax.length > 1) detail = `maximum ${max} tied among [${atMax.join(', ')}] — not the permitted score-gap/pool(N<10) tie → stop`;
  else detail = `largest kind ${atMax[0]} = ${max}${atMax[0] === 'score gap' || atMax[0] === 'pool (N<10)' ? ' < 5' : ' (not a trigger kind)'} → stop`;
  return { decision, classes, kinds, max, kinds_at_max: atMax, detail };
}
