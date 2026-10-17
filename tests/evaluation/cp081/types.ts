// CP-stm-081 Phase 3 — evaluation pipeline types: the file shapes the pipeline consumes and the records it produces.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12T13:53-05:00 — status-coverage disposition (CP v0.3.18, Principal msg0358): an explicit
//   JSON `status_role: null` under `status_matters: true` is UNKNOWN (loaded as null, never imputed); report-only status
//   diagnostics per call × ranker (`status_within_D`, `historical_above_first_grade2` as a {lower, upper} bound), totals by
//   ranker and a coverage census (`StatusTotals`, `StatusCoverage`). Nothing here enters DCG/IDCG, means, pairwise or selection.
//
// Shapes were discovered from SOURCE only (queries/grading/{README.md,grades-lib.ts,build-packets.ts,reconcile.ts,freeze.ts},
// queries/pool-interface.md, and the permitted manifests' key sets); no grade file was read. Test-evidence code: no
// production import, no I/O here. Governing text: CP-stm-081 v0.3.13 (c087bbf) §4.2 (a), §4.5, §4.6, §4.7, §5, plus the
// Principal's Phase-3 rulings (parent msg0211, to be recorded as v0.3.14) on P90, erased forms and amendment sealing.

export type Split = 'calibration' | 'held-out';
export type Grade = 0 | 1 | 2;
export type StatusRole = 'current guidance' | 'historical record';
export const STATUS_ROLES: readonly StatusRole[] = ['current guidance', 'historical record'];

/** Stage-1 ranker ids (§4.3) — also the pool-file list names for round 1; later rounds declare their own (e.g. 'CC', 'B'). */
export type Stage1RankerId = 'R0' | 'I' | 'E' | 'Q' | 'IE' | 'QI' | 'QE' | 'QIE';
export const STAGE1_RANKERS: readonly Stage1RankerId[] = ['R0', 'I', 'E', 'Q', 'IE', 'QI', 'QE', 'QIE'];

// ───────── inputs: manifest, pool, keys, final grades, purpose metadata ─────────

/** One record of queries/grading/pool-calls{,-ext1}.json `calls[]` (pool-interface.md §2). */
export interface ManifestCall {
  call_key: string;
  split: Split;
  project: string;
  project_uuid?: string;
  as_of: string;
  as_of_ms: number;
  query: string;
  N: number;
  /** D = min(N, 20) unless the summary's D_rule says min(N, 10). */
  D: number;
  filters: Record<string, unknown>;
  include_archived: boolean;
  expected_entry_ids: string[];
  /** Expected entries whose eligibility at call time could not be established: excluded from IDCG (§4.2 a). */
  unknown_eligibility_ids: string[];
}

export interface PoolSource { list: string; rank?: number }
export interface PoolEntry { entry_id: string; sources: PoolSource[]; first_round?: number }

/** queries/pools/<round>/<KEY>.json (pool-interface.md §3.1). */
export interface PoolFile {
  format: string;
  call_key: string;
  split: Split;
  project: string;
  N: number;
  D: number;
  as_of: string;
  round: number;
  reconstruction_limited: boolean;
  entries: PoolEntry[];
  content_changed_after_call?: number;
  uncertain?: unknown[];
  projection_counts?: Record<string, number>;
  meaning_unavailable?: boolean;
}

/** <run>/keys/<KEY>.json (build-packets.ts): the handle → stored-entry map graders never saw. */
export interface KeysFile {
  call_key: string;
  seed: number;
  round: number | null;
  entries: Array<{ handle: string; entry_id: string; display_id: string }>;
}

/**
 * <run>/final/<KEY>.json entries (reconcile.ts merge). `status_role` is always an own property in the frozen files
 * (reconcile.ts:126–127): a role, or JSON null. Under `status_matters: false` null is N/A (the conventional representation);
 * under `status_matters: true` null is UNKNOWN — the grader left the cell unannotated (CP v0.3.18 disposition). The loader
 * accepts both nulls as they are, never imputes a role, and rejects an ABSENT property.
 */
export interface FinalGradeEntry {
  handle: string;
  entry_id: string;
  display_id: string;
  grade: Grade;
  status_role: StatusRole | null;
  reason: string;
  resolution: string;
  sampled: boolean;
  writer?: unknown;
  checker?: unknown;
}

/** <run>/final/<KEY>.json (format cp081-final-grades/1). `split` here is copied from packets-index (manifest spelling). */
export interface FinalGradesFile {
  format: string;
  call_key: string;
  split: string;
  project: string;
  status_matters: boolean;
  reconstruction_limited: boolean | null;
  content_changed_after_call: number | null;
  entries: FinalGradeEntry[];
}

export type PurposeKind = 'known entry' | 'task answer' | 'topic coverage' | 'history/falsification';
export const PURPOSE_KINDS: readonly PurposeKind[] = ['known entry', 'task answer', 'topic coverage', 'history/falsification'];

/**
 * One record of real-set/purposes-expected{,-ext1}.json (held-out metadata is permitted; grades are not). Note the split
 * spelling there is 'heldout' while the manifest says 'held-out'; the loader normalizes and cross-checks.
 */
export interface PurposeMeta {
  call_key: string;
  split: string;
  project: string;
  caller: string;
  caller_class: 'state-manager' | 'other';
  family: string;
  final: {
    kind: PurposeKind;
    secondary_kind: PurposeKind | null;
    /** 'stated' | 'inferred' | the query-implied marker ('query-implied'; no included call carries it, §4.2 a). */
    purpose_basis: string;
    absence_check: boolean;
    no_servable_answer?: boolean;
    /**
     * §4.5 one-entry stratum, second disjunct (Principal ruling, msg0222/0236): an explicitly reviewed post-write readback.
     * Absent → false and reported as undeclared; the first disjunct (kind 'known entry' with exactly one eligible expected
     * entry) is computed from the manifest, never declared.
     */
    post_write_readback?: boolean;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

// ───────── amendments (overlay on frozen final grades; base bytes never edited) ─────────

export interface GradeAmendment {
  /** Application order; unique and ascending. */
  seq: number;
  call_key: string;
  handle: string;
  field: 'grade' | 'status_role';
  /** The value the base (or the previous amendment) must hold — verified before the change is applied. */
  old: Grade | StatusRole | null;
  new: Grade | StatusRole | null;
  by: string;
  reason: string;
  /** Provenance of the record: the file it came from and that file's SHA-256 (hex, upper-case as HASHES.txt writes it). */
  source: { file: string; sha256: string | null };
}

/** A director-declared amendment source: which calls it may touch is known BEFORE its bytes are read (seal order). */
export interface AmendmentSource {
  /** Path handed to the injected reader. */
  file: string;
  /** Director-known call keys the file amends — the seal is evaluated on these, never by reading the file first. */
  call_keys: string[];
  note?: string;
}

export interface AmendmentLogEntry {
  seq: number;
  call_key: string;
  handle: string;
  entry_id: string;
  field: 'grade' | 'status_role';
  old: Grade | StatusRole | null;
  new: Grade | StatusRole | null;
  by: string;
  reason: string;
  source: { file: string; sha256: string | null };
}

// ───────── loaded call ─────────

export interface FileProvenance { role: 'pool' | 'keys' | 'final' | 'amendments'; path: string; sha256: string; bytes: number }

/**
 * `status_role` semantics follow the call's `status_matters` (LoadedCall): true → a role, or null = UNKNOWN (explicit in the
 * frozen file, not imputed); false → null = N/A. The internal value is the file's value; no fake 'current guidance' or
 * 'historical record' is ever substituted.
 */
export interface LoadedGrade { entry_id: string; handle: string; display_id: string; grade: Grade; status_role: StatusRole | null }

export interface LoadedCall {
  key: string;
  split: Split;
  project: string;
  N: number;
  D: number;
  query: string;
  manifest: ManifestCall;
  purpose: PurposeMeta;
  pool: PoolFile;
  /** Every pooled entry exactly once, after amendments. */
  grades: Map<string, LoadedGrade>;
  status_matters: boolean;
  limited: boolean;
  /** Entries excluded from IDCG (manifest unknown_eligibility_ids); delivering one is an error (no CP rule for its gain). */
  unknown_eligibility: Set<string>;
  /**
   * Token burden per pooled entry: the LATEST stored `estimated_tokens`, with the writer estimator substituted where the
   * stored value is NULL (count in `tokens_estimated`). Storage estimates — not call-time packet text, not wire tokens.
   */
  tokens: Map<string, number>;
  tokens_estimated: number;
  provenance: FileProvenance[];
  amendments_applied: AmendmentLogEntry[];
}

// ───────── metrics ─────────

export type Outcome = 'win' | 'loss' | 'unchanged';
/**
 * §4.5 gain class (Principal ruling msg0222/0236): a newly delivered grade-2 → entry; else a newly delivered grade-1 →
 * complement; else the same full delivered set → reordered; otherwise 'irrelevant tokens removed' ONLY if the grade-0 token
 * total within D decreased, else 'mixed/unclassified'. Reported, never used by selection.
 */
export type GainClass = 'newly delivered entry' | 'newly delivered complement' | 'same set reordered' | 'irrelevant tokens removed' | 'mixed/unclassified';

/**
 * Status-role tally of one ranker's delivered list within D (CP v0.3.18 disposition; REPORT ONLY — never in DCG/IDCG, means,
 * pairwise, selection or attribution). Unit: entry × call incidences. `labelled` = current_guidance + historical_record;
 * `unknown` counts explicit-null roles, which exist only under `status_matters: true`.
 */
export interface StatusWithinD { current_guidance: number; historical_record: number; labelled: number; unknown: number }
/**
 * Historical-record entries ranked above the first delivered grade-2 within D, as a BOUND because unknown-role entries in
 * that prefix may or may not be historical: `lower` counts the labelled historical ones, `upper` = lower + unknown ones.
 * lower = upper exactly when the prefix has no unknown role.
 */
export interface HistoricalBound { lower: number; upper: number }

export interface PerCallRankerMetrics {
  key: string;
  ranker: string;
  /** Delivered entry ids within the judged depth D, ranks 1..k. */
  delivered: string[];
  dcg: number;
  idcg: number;
  /** null when IDCG = 0 (excluded from means, counted). */
  ndcg: number | null;
  /** §4.5 "also reported" */
  useful_within_D: number;
  first_grade2_rank: number | null;
  grade2_is_first: boolean | null;
  grade2_reciprocal_rank: number | null;
  tokens_within_D: number;
  tokens_before_first_grade2: number | null;
  /** null = N/A (the call's status does not matter). Report only. */
  status_within_D: StatusWithinD | null;
  /**
   * null when N/A (status does not matter) OR undefined (no grade-2 delivered within D: "above the first grade-2" names
   * no prefix, so the bound is not reported for the whole list). Distinguish the two by `status_within_D === null` (N/A).
   */
  historical_above_first_grade2: HistoricalBound | null;
}

/**
 * Status diagnostics totals for one ranker over a set of loaded calls (CP v0.3.18; REPORT ONLY). Units: `calls*` count calls
 * once each; `within_D` sums entry × call incidences within D over the status-matters calls; the bound sums are over the
 * calls whose bound is defined. Status-matters-false calls are N/A: counted in `not_applicable_calls`, contributing nothing.
 */
export interface StatusTotals {
  calls: number;
  status_matters_calls: number;
  not_applicable_calls: number;
  within_D: StatusWithinD;
  bound_defined_calls: number;
  /** status-matters calls where this ranker delivers no grade-2 within D (bound undefined, not zero). */
  bound_undefined_calls: number;
  historical_above_first_grade2_sum: HistoricalBound;
}

/** Status-annotation coverage over the loaded calls' final files, each call once (not per ranker), over ALL pool rows. */
export interface StatusCoverageSplit {
  available: true;
  unit: string;
  calls: number;
  /** Every graded pool row, entry × call (an entry pooled in two calls counts twice). */
  entries: number;
  status_matters_true: { calls: number; entries: number; calls_with_null_role: number; entries_with_null_role: number; meaning: 'unknown' };
  status_matters_false: { calls: number; entries: number; calls_with_null_role: number; entries_with_null_role: number; meaning: 'not applicable' };
  /** Raw null cells regardless of the flag (= true.entries_with_null_role + false.entries_with_null_role). */
  null_role_cells_all: { calls_with_null_role: number; entries_with_null_role: number };
  /** Null cells that mean UNKNOWN (status_matters true only). */
  unknown_cells: { calls_with_null_role: number; entries_with_null_role: number };
  /** Call keys with at least one unknown cell, ascending. */
  calls_with_unknown: string[];
}
export interface StatusCoverageUnavailable { available: false; reason: string }
export interface StatusCoverage { calibration: StatusCoverageSplit | StatusCoverageUnavailable; 'held-out': StatusCoverageSplit | StatusCoverageUnavailable }

/** An empty stratum is reported explicitly as { calls: 0, meanNdcg: null } — never NaN, never 0, never omitted. */
export interface StratumMean { calls: number; meanNdcg: number | null }
export interface PairwiseRecord { calls: number; wins: number; losses: number; unchanged: number }

export interface MetricTable {
  rankers: string[];
  /** Usable call keys (not limited, IDCG > 0), identical for every ranker, in the deterministic order used for means. */
  usable: string[];
  /** Every stratum the report requires is present (possibly empty): all, caller:*, project:*, kind:* (all four kinds), absence-check, one-entry, query-implied, agent:*, family:*. */
  strata: Record<string, string[]>;
  means: Record<string, Record<string, StratumMean>>;
  /** pairwise[candidate][reference][stratum] — every ordered pair of rankers, from per-call Δ, never from means. */
  pairwise: Record<string, Record<string, Record<string, PairwiseRecord>>>;
  /** Report counts so an empty stratum cannot be confused with missing data. */
  counts: { usable: number; limited: number; idcg0: number; one_entry_by_rule: number; one_entry_by_readback: number; readback_undeclared: number; tokens_estimated: number };
}
