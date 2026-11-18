/**
 * Module 4 — Hybrid Search Pipeline (§5.2)
 * FTS5 keyword + vec0 semantic + importance_score ranking → RRF fusion
 *
 * ⚠ Search path uses importance_score (NO confidence/status/gate) — applied post-RRF only
 * ⚠ RRF formula: score = Σ 1/(K + rank) with K_FTS=60, K_VECTOR=40, K_IMPORTANCE=120
 * ⚠ 3× overfetch from each source before fusion
 * ⚠ BM25 weights: title:5.0, content:1.0, section:2.0, tags:3.0, triggers:4.0
 * ⚠ Semantic admission uses true cosine: 1 − L2²/2 for unit vectors
 * ⚠ keyword_match is keyword-list presence, NOT a BM25 threshold
 * ⚠ Embed the raw query; the provider owns its search_query: prefix
 * ⚠ FTS5 query sanitization is MUST (HM-04-003)
 * ⚠ Cross-project merge: each project's final score, then scope position; NOT second RRF
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC (HM-03-012)
 */

import { Database } from 'bun:sqlite';
import { admitDatabaseFrom } from '../core/remote-admission.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  SearchInput, SearchOutput, SearchResult,
  EmbeddingProvider, EntryType, EpistemicStatus, CTEParams, ActorType, CcScoringBreakdown,
} from '../types.js';
import {
  K_FTS, K_VECTOR, K_IMPORTANCE,
  FTS5_WEIGHTS, OVERFETCH_MULTIPLIER,
  RELEVANCE_GATEKEEPER_THRESHOLD, VEC0_MAX_K,
  TYPE_BOOSTS,
  W_SESSION, W_CALENDAR,
  STABILITY_BASE, STABILITY_MIN, STABILITY_MAX,
  SPACING_BONUS_FACTOR, SPACING_NORMALIZATION, SPACING_CLAMP,
  RS_FLOOR,
  STORAGE_STRENGTH_CAP,
} from '../constants.js';
import { getDecayConfig } from '../plugin/config.js';
import type { SamsConfig } from '../plugin/config.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { toSqliteUtcBound } from '../utils/date-bounds.js';
import { effectiveConfidence, statusMultiplier } from '../utils/scoring-helpers.js';
import { buildSearchCTE, ACTIVE_ENTRY_TYPE_SQL_LIST } from '../scoring/cte.js';
// CP-070 B-04: DB-derived `type` stays a raw string until this helper narrows it. The SQL
// predicates below reduce candidate volume; they never replace runtime narrowing.
import { isActiveEntryType } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { resolveActiveStateEndpoint } from './tools.js';
import { findLatestSearchSuccessor } from './search-successor.js';
import { buildSearchReplay, SEARCH_PROJECTED_FIELDS } from './search-replay.js';
import type { SearchReplay, SearchReconstructionTrace } from './search-replay.js';
import {
  resolveSearchScope, searchScopeMode, searchSources, openSearchProject as openUnboundSearchProject,
  searchProjectFailure, searchMeaningVerdict, SearchLeaseDatabase,
} from '../core/search-scope.js';
import type { SearchListOutcomes } from '../core/search-scope.js';
import { turnBetweenTargets, yieldToLoop } from '../core/loop-yield.js';
// CP-stm-087: compiled ranking family, B2c kernels, word-coverage store and A1 labels.
import { SEARCH_RANKING_FAMILY } from '../constants.js';
import type { SearchRankingFamily } from '../constants.js';
import {
  B2C_PROFILE, gatherCompleteEvidence, evidenceRanks, evidenceTie, scoreExperiment, withSearchReadSnapshot, documentTokens,
} from './search-experiment.js';
import type { SearchGatheringTrace } from './search-experiment.js';
import { scoreFusionCall, selectLane, type FusionCallScore, type FusionProfile, type FusionRowInput, type FusionTestVectors, type LaneConfig } from './search-fusion.js';
import {
  owlEntryModel, owlExactGroup, owlExactNeedle, owlEntryIdOrder, owlIdf, owlLaneSize, owlLaneSpan, owlNulls, owlQueryTerms, owlScoreCall,
  owlWindowSpan, OwlWindowCache, validateOwlParams, type OwlCallResult, type OwlEntryModel, type OwlEntryText, type OwlParams, type OwlRowInput,
} from './search-owl.js';
import {
  OWL_CORPUS, OwlCorpusCall, owlCorpusEnsure, owlCorpusSettle, owlCorpusUsable, owlPageMemoToken, inheritOwlCorpusCache, type OwlCorpusCallTelemetry, type OwlCorpusRow, type OwlCorpusUncached,
} from './search-owl-corpus.js';
import { callNulls, type CallNulls, type NullRow } from './search-meaning.js';
import { coverage as coverageOf, queryTerms } from './search-coverage.js';
import type { Idf } from './search-coverage.js';
import { indexedCoverage, uncachedCoverage } from './search-coverage-postings.js';
import type { CoverageResult } from './search-coverage-postings.js';
import { coverageStoreCondition } from '../core/search-coverage-schema.js';
import { withResultLabels } from './search-labels.js';
import { citedCurrencyFields, type CitedMemo, type CitedNotCurrentItem } from './cited-currency.js';
import { pageMemoFor, inheritPageMemoCache, type PageMemo } from './search-page-memo.js';
import type { SuccessorReads } from './search-successor.js';
import { OwlCosineReuse, owlMeaningVerdict, prepareStateSearch, productionOwlCosines, requireOwlParamsForSpace, stateSearchRegimeReason,
  type OwlProductionInput, type StateSearchPlan, type StateSearchRegime, type StateSearchRegimeReason } from './search-owl-production.js';
import type { ScopeSpaceRecord } from '../core/scope-space.js';
import { queryVector, queryLossFields, type QueryVectorResult } from '../embedding/query.js';
import { eligibleCutSql, type VectorSpace } from '../embedding/vector-space.js';
import { readStateVectors } from '../embedding/state-vectors.js';

function bindSearchCaches(source: Database | null | undefined, target: Database): void {
  inheritOwlCorpusCache(source, target); inheritPageMemoCache(source, target);
}
function openSearchProject(project: Parameters<typeof openUnboundSearchProject>[0], source?: Database) {
  const lease = openUnboundSearchProject(project, source);
  if (lease) bindSearchCaches(source, lease.db);
  return lease;
}


/** Row shape from FTS5 BM25 query */
interface FTSRow {
  rowid: number;
  raw_bm25: number;
}

/** Row shape from vec0 distance query */
interface VecRow {
  rowid: number;
  distance: number;
}

/** Row shape from importance_score CTE */
interface ImportanceRow {
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  estimated_tokens: number | null;
  confidence: number;
  epistemic_status: string;
  foundational: number;
  tags: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  current_retrieval_strength: number;
  importance_score: number;
}

/** Intermediate candidate during RRF fusion */
interface FusionCandidate {
  rowid: number;
  entry_id: string;
  fts_rank: number | null;
  vec_rank: number | null;
  importance_rank: number | null;
  raw_bm25: number | null;
  cosine_sim: number | null;
  importance_score: number | null;
  rrf_score: number;
  type: EntryType;
  section: string | null;
  title: string | null;
  content: string;
  confidence: number;
  epistemic_status: EpistemicStatus;
  stored_confidence: number;
  stored_epistemic_status: EpistemicStatus;
  stored_type: EntryType;
  stored_section: string | null;
  foundational: number;
  tags: string | null;
  triggers: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  actor_id: string | null;
  current_retrieval_strength: number;
  estimated_tokens: number | null;
  invalid_at: string | null;
  /** CP-stm-087 A1: stored injection priority. */
  injection_priority: string | null;
  keyword_match: boolean;
  trigger_match: boolean;
  admitted: boolean;
}

/**
 * CP-stm-078 §4.3: the status and validity of a LOCAL result as read with its returned content.
 * Filled through hybridSearch's optional `delivery` map, keyed by entry_id, so that a retrieval's
 * logged revision describes what the agent was given. The tool output itself is unchanged.
 */
export interface DeliveredEntryState {
  epistemic_status: string;
  invalid_at: string | null;
}

/**
 * CP-stm-081 Stage 2: the CC score combination (§4.3). Internal hook only, never a tool, bridge or config parameter.
 * alpha and lambda come from the pre-registered grid; kappa is the label-free calibration (a positive finite number).
 */
export interface CcProfile {
  alpha: number;
  lambda: number;
  kappa: number;
}

/** CP-stm-080: internal measurement/test seam, never a tool or config parameter. */
export interface SearchTuning {
  gateThreshold: number;
  idLookup?: boolean;
  kFts?: number;
  kVector?: number;
  kImportance?: number;
  importanceCredit?: boolean;
  candidateSource?: 'importance' | 'trigger';
  typeBoost?: boolean;
  minListDepth?: number;
  asOf?: string;
  /** Hook-only expected addresses, used solely to detect reconstruction-limited calls. */
  expectedEntryIds?: readonly string[];
  /**
   * CP-stm-081 Stage 2: score the call by CC instead of rank fusion (validated first by resolveCcProfile). CC takes no importance
   * points and the trigger-phrase candidate source, so `importanceCredit` and `candidateSource` need not be set; an explicit
   * `importanceCredit: true` or `candidateSource: 'importance'` beside `cc` contradicts it and is rejected.
   */
  cc?: CcProfile;
  trace?: (trace: SearchTrace) => void;
  /**
   * CP-stm-087 private gate/test seam (never a tool, bridge, config or index export): run this family instead of the
   * compiled SEARCH_RANKING_FAMILY. Absent: the compiled family, except that any CP-080/081 R0 hook above (cc, k-values,
   * importance/candidate source, list depth, gate, type boost) keeps the call on the R0 pipeline it was written for.
   */
  family?: SearchRankingFamily;
  /** CP-stm-087 private gate seam: B2c computes coverage by exact tokenization even when the store is usable. */
  forceCoverageUncached?: boolean;
  /**
   * CP-stm-105 round 2 private test seam (never a tool, bridge, config or index export): rank this b2c call by the
   * fused rule (search-fusion.ts). `vectors` injects test-space unit vectors in place of the home's lead vectors, with
   * pieces; absent, the call's own lead cosines are used and no pieces are read. Absent `fusion`: unchanged B2c.
   * Cross-project requests (CP-105 r2 3.6): `vectorsFor` supplies each project's vectors by its result id; the
   * dispatcher pools the meaning nulls over every project's eligible rows (phase 1) and scores each project against
   * that record (`pooledNulls`, phase 2). A project without vectors makes the whole request uniform B2c.
   */
  fusion?: { profile: FusionProfile; vectors?: FusionTestVectors; vectorsFor?: (projectResultId: string) => FusionTestVectors | undefined; pooledNulls?: CallNulls;
    /**
     * CP-stm-114 test seam: the late-passage lane (search-fusion.ts selectLane), reported in the trace only. Single-project
     * selection; a cross-project request pools the lane's HP nulls (`lanePooledNulls`) and each project reports its own
     * lane candidates. The merged cross-project lane is not built here.
     */
    lane?: LaneConfig; lanePooledNulls?: CallNulls };
  /**
   * CP-stm-114 OWL test seam (never a tool, bridge, config or index export; search-owl.ts): rank this b2c call by OWL.
   * `vectors` injects test-space unit vectors (leads and current pieces); absent, the call's own lead cosines and no
   * pieces. `meaning: false` scores without meaning (3.7). Cross-project requests use `vectorsFor`: the dispatcher pools
   * the nulls, N and the exact-route decision over every project (phase 1), scores each project against them (`pooled`)
   * and selects the lane from the merged candidates not on the merged page. `sink` receives the call's OWL outputs
   * (page windows, lane rows); the page itself is the ordinary output.
   */
  owl?: OwlTuning;
}

/** CP-stm-114 OWL: one call's outputs beside its page (test seam). */
export interface OwlLaneRowOut {
  entry_id: string; project_id: string; title: string | null; summary: string | null; modified_at: string;
  start: number; end: number; text: string; lambda: number; z_tilde: number; z_r: number; z_l: number | null; cos_eff: number; best_piece: number; pieces: number;
}
export interface OwlSinkOut {
  exact: 'exact' | 'fallthrough' | 'none';
  /** The ranked list's rows to depth offset + max_results whose winning window is not the head, with the span they deliver. */
  page_windows: { entry_id: string; project_id: string; kind: string; piece: number; start: number; end: number }[];
  /** Single project: the lane (at most s rows). Cross-project phase 2: every holder candidate, for the dispatcher's merge. */
  lane: OwlLaneRowOut[];
  lane_size: number;
  N: number;
  nulls: CallNulls;
  counts: Record<string, unknown>;
}
export interface OwlTuning {
  params: OwlParams;
  /** Production uses CP-108's SHA-checked raw-vector reader, never FusionTestVectors. */
  production?: OwlProductionInput;
  /** Explicit per-invocation numerical reuse for the production dispatcher's two snapshots; never retained across calls. */
  cosineReuse?: OwlCosineReuse;
  vectors?: FusionTestVectors;
  vectorsFor?: (projectResultId: string) => FusionTestVectors | undefined;
  meaning?: boolean;
  pooled?: { nulls: CallNulls; N: number; exactMode?: 'exact' | 'ordinary' };
  sink?: (out: OwlSinkOut) => void;
  /** Corpus retention class only (never scoring): 'remote' for a cross-project lease, released after an idle interval. */
  retention?: 'home' | 'remote';
}
/**
 * CP-stm-087 test-only seam: the pre-existing R0-pipeline contract suites (CP-080/081/082/083) pin 'r0f' as the default
 * so they keep verifying the R0 pipeline the release still compiles (the r0f option and B2c's L1 fallback base).
 * Never called from src (pinned by tests/static/cp087-family-seam.test.ts); null restores the compiled constant.
 */
let testOnlyDefaultFamily: SearchRankingFamily | null = null;
export function __testOnlySetDefaultSearchFamily(family: SearchRankingFamily | null): void { testOnlyDefaultFamily = family; }

/** CP-stm-087: the family a call runs (see SearchTuning.family). */
export function resolveSearchFamily(tuning: Partial<SearchTuning> | undefined): SearchRankingFamily {
  const family = resolveSearchFamilyInner(tuning);
  // CP-stm-105 round 2: the fused test seam exists only on b2c; never silently ignore it on another family.
  if (tuning?.fusion !== undefined && family !== 'b2c') throw new Error('CP105r2: the fused test seam runs only on the b2c family');
  if (tuning?.owl !== undefined) {
    if (family !== 'b2c') throw new Error('CP114: the OWL test seam runs only on the b2c family');
    if (tuning.fusion !== undefined) throw new Error('CP114: the OWL and fused test seams are exclusive');
    validateOwlParams(tuning.owl.params);
  }
  return family;
}
function resolveSearchFamilyInner(tuning: Partial<SearchTuning> | undefined): SearchRankingFamily {
  if (tuning?.family !== undefined) {
    if (tuning.family !== 'b2c' && tuning.family !== 'l1' && tuning.family !== 'r0f') throw new Error(`CP087: unknown family ${String(tuning.family)}`);
    if (tuning.family !== 'r0f' && (tuning.cc !== undefined || tuning.importanceCredit === true || tuning.candidateSource === 'importance')) {
      throw new Error('CP087: an R0-only hook contradicts the requested family');
    }
    return tuning.family;
  }
  if (tuning && (tuning.cc !== undefined || tuning.importanceCredit !== undefined || tuning.candidateSource !== undefined
    || tuning.kFts !== undefined || tuning.kVector !== undefined || tuning.kImportance !== undefined || tuning.minListDepth !== undefined
    || tuning.gateThreshold !== undefined || tuning.typeBoost !== undefined)) return 'r0f';
  return testOnlyDefaultFamily ?? SEARCH_RANKING_FAMILY;
}

/**
 * CP-stm-087 A2: what one project's ranking actually did, captured privately for the search observation even
 * without include_scoring. Observed values only; nothing is inferred for rows outside the final page.
 */
export interface SearchTargetObservation {
  family: SearchRankingFamily | 'owl';
  regime?: StateSearchRegime;
  regime_reason?: StateSearchRegimeReason;
  /** 'indexed' | 'uncached' (B2c current coverage), 'replay' (B2c asOf), 'lists' (L1/R0 bounded lists). */
  path: 'indexed' | 'uncached' | 'replay' | 'lists' | 'owl-corpus';
  fallback: string | null;
  coverage_store: string | null;
  tokenized_rows: number | null;
  pending_rows: number | null;
  tokenize_ms: number | null;
  total_matches: number;
  owl?: { exact: 'exact' | 'fallthrough' | 'none'; space: string; meaning: boolean; span_refused: number };
  /** CP-stm-120 M2 (payload v4): an OWL pass's retained-corpus use ({ state: 'uncached' } when it ranked without the corpus); absent for other families and fallbacks. */
  owl_corpus?: OwlCorpusCallTelemetry | OwlCorpusUncached;
  /** CP-stm-125 B (payload v5): on a cross-project OWL call, this target's phase-1 pass over the same corpus, in the same
   * five-key form. Phase 1 runs first, so a cold or revalidated corpus shows here and `owl_corpus` (the ranking pass)
   * then reads 'trusted'. Absent where phase 1 built no row models for the target. */
  owl_corpus_phase1?: OwlCorpusCallTelemetry | OwlCorpusUncached;
  page: Array<{
    entry_id: string; rank: number; final_score: number; cosine: number | null; coverage: number | null;
    word_rank: number | null; meaning_rank: number | null; physical_word: boolean | null; physical_vector: boolean | null; trigger: boolean;
    owl_window?: { kind: string; piece: number };
  }>;
}
export interface SearchTraceCandidate {
  entry_id: string;
  raw_bm25: number | null;
  importance_score: number | null;
  estimated_tokens: number | null;
  type: EntryType;
  epistemic_status: EpistemicStatus | null;
  confidence: number | null;
  section: string | null;
  tags: string | null;
  triggers: string | null;
  subject_type: string | null;
  subject_id: string | null;
  actor_id: string | null;
  modified_at: string;
  source: Array<'keyword' | 'vector' | 'importance' | 'trigger'>;
  has_vector: boolean | null;
  fts_rank: number | null;
  vec_rank: number | null;
  importance_rank: number | null;
  semantic_similarity: number | null;
  in_keyword_list: boolean;
  keyword_match: boolean;
  trigger_match: boolean;
  admitted: boolean;
  confidence_multiplier: number;
  status_multiplier: number;
  type_boost: number;
  /** Null under the CC profile: no importance computation, so no phase boost, is applied. */
  phase_boost: number | null;
  project_multiplier: number;
  /** Actual admitted score/order, never a hypothetical score for a rejected row. */
  final_score: number | null;
  final_rank: number | null;
  /** CC profile only: the components behind final_score (null when CC did not score the candidate). Absent without the CC profile. */
  cc?: CcScoringBreakdown | null;
  /** CP087 B2c only. Physical absence is distinct from list truncation or an unavailable arm. */
  evidence?: {
    physical_word_match: boolean | null;
    physical_vector: boolean | null;
    word_signal: 'bm25' | 'coverage';
    word_rank: number | null;
    coverage: number | null;
    coverage_rank: number | null;
    word_credit: number;
    meaning_credit: number;
    match_score: number;
    preference_product: number;
  };
  /** CP-stm-105 round 2 fused test seam only: the row's fused inputs (absent without the seam). */
  fusion?: { z: number | null; cos_eff: number | null; source: string; piece_index: number | null; piece_count: number; word: number; content_changed: boolean };
  /** CP-stm-114 OWL test seam only: the row's OWL components (absent without the seam). */
  owl?: { W: number; cov: number; window: string; piece: number; z_raw: number | null; z0: number; lnpi: number | null; P: number; S: number;
    via: string[]; exact_group: number | null };
}

export interface SearchTrace {
  max_results: number;
  list_depth: number;
  as_of: string | null;
  reconstruction: SearchReconstructionTrace | null;
  /** Hook-only per-home diagnostics; reconstruction above is the whole-call aggregate. */
  remote_reconstruction?: Record<string, SearchReconstructionTrace>;
  /** CP-stm-083: complete per-database traces, before the aggregate or cross-project cut. */
  project_traces?: Record<string, SearchTrace>;
  semantic_arm_operational: boolean;
  /** Active-type invalidated-vector eligibility population excluded by C1b; not nearest-prefix losses. */
  excluded_invalid_vector_count: number | null;
  candidates: SearchTraceCandidate[];
  /** CP087 B2c / its L1 fallback only; absent from R0. */
  gathering?: SearchGatheringTrace;
  /** CP-stm-105 round 2 fused test seam only: the call's profile, injected space and nulls. */
  fusion?: { profile: string; rule: string; space: string | null; nulls: CallNulls; fallback: boolean; pieces_lead_only_content_changed: number };
  /** CP-stm-114 lane test seam only: rows after the page that matched in a later passage (never page positions). */
  lane?: { profile: string; s: number; theta: number | null; shown: boolean; max_coverage: number; nulls: CallNulls | null;
    rows: { entry_id: string; lane_rank: number; final: number; z: number | null; cos_eff: number | null; piece_index: number | null; piece_count: number }[] };
  /** CP-stm-114 OWL test seam only: the call's OWL record. */
  owl?: { params: OwlParams; space: string | null; meaning: boolean; nulls: CallNulls; mu_l: number; sigma_l: number; N: number; z_star: number;
    terms: string[]; idf_population: number; exact: string; pooled: boolean; lane: OwlLaneRowOut[]; counts: Record<string, unknown>;
    cache: { hits: number; misses: number } };
}

/** Row shape for entry lookup */
interface EntryRow {
  id: number;
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  confidence: number;
  epistemic_status: string;
  foundational: number;
  tags: string | null;
  triggers: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  estimated_tokens: number | null;
  invalid_at: string | null;
  /** CP-012: Added for actor_type filter in passesFilters */
  actor_type: string;
  /** CP-012: Added for actor_id filter in passesFilters */
  actor_id: string | null;
  /** CP-stm-087 A1: stored priority, read with the row (ARCHIVE → class record). */
  injection_priority?: string | null;
  /** CP-stm-099: present on full-row reads (SELECT *); the search presenter's summary facts. */
  compact_summary?: string | null;
  metadata?: string | null;
}

/**
 * Execute hybrid FTS5+vector search with RRF fusion (§5.2).
 *
 * Pipeline:
 * 1. Sanitize query for FTS5
 * 2. FTS5 keyword search with BM25 weights (3× overfetch)
 * 3. Embed the raw query; vec0 semantic search among eligible rows (3× overfetch)
 * 4. importance_score ranking from scoring CTE (3× overfetch)
 * 5. RRF fusion: score = Σ 1/(K + rank)
 * 6. Post-RRF: type boost, negative feedback dampening
 * 7. Gatekeeper: true cosine ≥ T OR keyword-list presence OR phrase-in-query trigger
 *    (CP-030.04: no foundational bypass)
 * 8. final_score = boosted_score × effective_confidence × status_multiplier
 * 9. Return top N with scoring breakdown
 */
type StateList = 'keyword' | 'meaning' | 'importance' | 'trigger';
type StateContext = { session_index: number; current_phase: string | null; project_id: string; project_uuid?: string };

/** Both scope paths share one query producer; only their existing readiness/order gates differ. */
function embedStateQuery(embeddingProvider: EmbeddingProvider, query: string, onElapsed?: (ms: number) => void): Promise<QueryVectorResult> {
  return queryVector(embeddingProvider, query, 'sams_search', onElapsed ? { onElapsed } : {});
}

/** CP-stm-120 M2: adds a query-vector wait to the call's observation. */
function vectorWaitInto(observation: SearchCallObservation | undefined): ((ms: number) => void) | undefined {
  return observation ? (ms) => { observation.query_vector_ms = (observation.query_vector_ms ?? 0) + ms; } : undefined;
}

/**
 * CP-stm-087 A2: the call-level facts a tool wrapper records. Filled by hybridSearch when supplied; never read by
 * ranking. `route` is the branch actually taken; `targets` lists each executed project's own observation.
 */
export interface SearchCallObservation {
  family: SearchRankingFamily | 'owl';
  regime?: StateSearchRegime;
  regime_reason?: StateSearchRegimeReason;
  route: 'inactive_type' | 'exact_id' | 'metadata' | 'no_word_query' | 'ranked' | null;
  /** CP-stm-132 (payload v6): on a call whose homes did not share one qualified OWL space, which homes set the space and
   * which did not (with regime_reason 'scope_space_mixed'). Never read by ranking. */
  scope_space?: ScopeSpaceRecord;
  targets: Array<{ project_id: string; observation: SearchTargetObservation | null }>;
  /** CP-stm-120 M2: milliseconds this call waited for query vectors (summed when planning tried more than one space); absent: none requested. */
  query_vector_ms?: number;
}

/**
 * CP-stm-099: what the search tool's presenter needs about a returned row besides its content: the stored
 * `compact_summary` and its source (`metadata.compact_summary_source`). Filled, keyed by entry ID (local and remote
 * IDs are both `<uuid>:<n>`), only when a caller supplies the map; never read by ranking.
 */
export interface EntryPresentationFacts {
  compact_summary: string | null;
  summary_source: string | null;
  /** CP-stm-100 C-R2: `cited_not_current` or `cited_currency_unverified`, placed by the presenter before the body. */
  cited?: { cited_not_current?: CitedNotCurrentItem[]; cited_currency_unverified?: true };
}

/** CP-stm-099 §3.5: the requested list position (0-based); non-finite or negative is 0, a fraction is floored. */
export function searchOffset(input: Pick<SearchInput, 'offset'>): number {
  const raw = input.offset;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function presentationFactsOf(summary: string | null | undefined, metadata: string | null | undefined): EntryPresentationFacts {
  let source: string | null = null;
  try {
    const value: unknown = JSON.parse(metadata ?? '{}')?.compact_summary_source;
    if (typeof value === 'string') source = value;
  } catch { /* unparseable metadata: source unknown */ }
  return { compact_summary: typeof summary === 'string' ? summary : null, summary_source: source };
}

/**
 * CP-stm-099: read the presentation facts of B2c's returned rows, by entry ID, inside the read snapshot that read
 * their content (metadata, L1/R0 and exact-ID rows take them from the content's own row read). A failure leaves the facts absent: the presenter
 * then shows the entry's opening as `opening`, never fails the search.
 */
function readPresentationFacts(db: Database, entryIds: readonly string[], facts: Map<string, EntryPresentationFacts> | undefined): void {
  if (!facts || entryIds.length === 0) return;
  try {
    for (const row of db.query<{ entry_id: string; compact_summary: string | null; metadata: string | null }, [string]>(
      'SELECT entry_id, compact_summary, metadata FROM state_entries WHERE entry_id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(entryIds))) facts.set(row.entry_id, presentationFactsOf(row.compact_summary, row.metadata));
  } catch (error) {
    samsDebug.warn('search', 'CP099 presentation facts unavailable', { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * CP-stm-100 C-R2: add each returned row's cited-currency fields to its presentation facts, resolved in the row's home
 * database (`db` is the pipeline's own). Not under an as-of replay: currency there would be today's, not the replayed
 * moment's. Rows with nothing to show get no `cited` member. `memo` (CP-114 I1; OWL page phase only) serves state_entries
 * facts the connection's token shows unchanged; absent, every read is live as before.
 */
function addCitedCurrencyFacts(
  db: Database, rows: Iterable<{ entry_id: string; content: string | null | undefined }>,
  facts: Map<string, EntryPresentationFacts> | undefined, replay: SearchReplay | undefined, memo?: CitedMemo | null,
): void {
  if (!facts || replay) return;
  for (const row of rows) {
    const cited = citedCurrencyFields(db, row.entry_id, row.content, memo);
    if (!cited.cited_not_current && !cited.cited_currency_unverified) continue;
    facts.set(row.entry_id, { ...(facts.get(row.entry_id) ?? { compact_summary: null, summary_source: null }), cited });
  }
}

/** CP-stm-125 B: the target observation's sink, with that target's phase-1 corpus use added when phase 1 recorded one. */
function withPhase1Corpus(sink: (o: SearchTargetObservation | null) => void,
  phase1: OwlCorpusCallTelemetry | OwlCorpusUncached | undefined): (o: SearchTargetObservation | null) => void {
  return phase1 ? o => sink(o ? { ...o, owl_corpus_phase1: phase1 } : o) : sink;
}

/** CP-stm-083 dispatcher: one address lookup, then each requested project's own pipeline. */
export async function hybridSearch(
  db: Database, input: SearchInput, embeddingProvider?: EmbeddingProvider | null,
  sessionContext?: StateContext, vecAvailable?: boolean, federationDb?: Database | null,
  config?: SamsConfig, delivery?: Map<string, DeliveredEntryState>, tuning?: Partial<SearchTuning>,
  observation?: SearchCallObservation,
  presentation?: Map<string, EntryPresentationFacts>, // CP-stm-099: trailing; filled for returned rows only when supplied
  page?: StateSearchPage,
): Promise<SearchOutput> {
  const cc = resolveCcProfile(tuning); // The existing hook rejects invalid profiles before I/O.
  const family = resolveSearchFamily(tuning);
  if (observation) { observation.family = family; observation.route = null; observation.targets = []; delete observation.regime; delete observation.regime_reason; delete observation.scope_space; delete observation.query_vector_ms; }
  // These are per-call output containers, not cursors. A reused holder must not
  // carry an earlier OWL lane/regime into an address, metadata or legacy call.
  if (page) { delete page.owl; delete page.regime; delete page.laneParents; }
  if (input.cross_project !== false && (input.project_ids?.length || input.project_group)) input = { ...input, cross_project: true };
  if (input.tags?.length) input = { ...input, tags: [...new Set(input.tags)] };
  if (input.since) input = { ...input, since: toSqliteUtcBound(input.since, 'lower', 'since') };
  const projectId = sessionContext?.project_id ?? 'local';
  const home = { project_id: projectId, project_uuid: sessionContext?.project_uuid };
  const decision = searchScopeMode(input);
  // Retired-type and sanitization returns never execute a project. Reported requests still finalize sources.
  const empty = (): SearchOutput => {
    if (!decision.report) return { results: [], total_matches: 0 };
    return { sources: searchSources<'hybrid' | 'keyword' | 'metadata', StateList>(resolveSearchScope(db, input, home, federationDb)), results: [], total_matches: 0 };
  };
  if (input.type !== undefined && input.type !== null && !isActiveEntryType(input.type)) {
    if (observation) observation.route = 'inactive_type';
    return empty();
  }
  const queryMode = !!input.query?.trim();
  if (queryMode && (tuning?.idLookup ?? true)) {
    const idMatch = /^\s*(["']?)([^\s:"']+):(\d+)\1\s*$/.exec(input.query!);
    if (idMatch) {
      const addressed = exactIdSearch(db, `${idMatch[2]}:${idMatch[3]}`, input, projectId,
        sessionContext?.project_uuid ?? projectId, federationDb, delivery,
        createSearchReplay(db, tuning, federationDb), tuning, presentation);
      if (addressed) {
        if (observation) observation.route = 'exact_id';
        return addressed;
      }
    }
  }
  const observe = observation
    ? (project: string) => (o: SearchTargetObservation | null) => {
      observation.targets.push({ project_id: project, observation: o });
      // Local dispatch has no preselected plan; federated dispatch keeps its call-wide selection.
      if (o?.regime && observation.regime === undefined) { observation.regime = o.regime; observation.family = o.family; }
      if (o?.regime_reason && observation.regime_reason === undefined) observation.regime_reason = o.regime_reason;
    }
    : undefined;
  if (observation) observation.route = queryMode ? 'ranked' : 'metadata';
  // The plain local request preserves the home pipeline's embedding order and failure behavior.
  if (!decision.report) {
    const vectorWait = vectorWaitInto(observation);
    const out = await searchStateProject(db, input, embeddingProvider, sessionContext,
      vecAvailable, federationDb, config, delivery, tuning, observe || presentation || page
        ? { ...(observe ? { observe: observe(projectId) } : {}), ...(presentation ? { presentation } : {}), ...(page ? { page } : {}),
          ...(vectorWait ? { vectorWait } : {}) } : undefined);
    if (observation && page?.regime) { observation.regime = page.regime; if (page.regime.startsWith('owl')) observation.family = 'owl'; }
    if (observation && queryMode && observation.targets.length === 0) observation.route = 'no_word_query';
    return out;
  }
  const scope = resolveSearchScope(db, input, home, federationDb);
  const sources = searchSources<'hybrid' | 'keyword' | 'metadata', StateList>(scope);
  // R0's bounded importance list has no clean-empty-query route; L1 and B2c keep raw-trigger and meaning admission.
  const candidateSource = family !== 'r0f' || cc ? 'trigger' : (tuning?.candidateSource ?? 'importance');
  if (queryMode && !sanitizeFTS5Query(input.query!) && candidateSource !== 'trigger') {
    if (observation) observation.route = 'no_word_query';
    return empty();
  }
  let maxResults = input.max_results ?? config?.sams_search_max_results ?? 10;
  if (isNaN(maxResults) || maxResults < 1) maxResults = 10;
  // CP-stm-099 §3.5: each home returns its prefix to depth offset + page at offset 0; the merged order is sliced.
  const offset = searchOffset(input);
  const held = new Map<string, { db: Database; usable: boolean }>();
  const planOpenFailures = new Map<string, 'unavailable' | 'error'>();
  let owlDeferred = false; // CP-stm-120 M3: an OWL phase 1 ran, so this call settles the corpus budgets it deferred
  try {
  // All remote handles opened for regime selection/phase 1 are held through phase 2 and
  // closed by the same lease's finalizer, including a query or phase-1 exception.
  let plan: StateSearchPlan | undefined;
  if (queryMode && family === 'b2c' && tuning?.family === undefined && !tuning?.owl && !tuning?.fusion && testOnlyDefaultFamily === null) {
    const homes = scope.projects.map(project => {
      if (project.home) return { db, projectId: project.result_id, meaning: vecAvailable !== false };
      let lease: ReturnType<typeof openSearchProject> = null;
      try { lease = openSearchProject(project, db); }
      catch (error) {
        planOpenFailures.set(project.id, 'error');
        samsDebug.warn('search', 'Project search failed', { projectId: project.id, error: error instanceof Error ? error.message : String(error) });
      }
      if (!lease) {
        if (!planOpenFailures.has(project.id)) planOpenFailures.set(project.id, 'unavailable');
        // An unreadable home's metadata still participates in the request-wide regime decision.
        return { db, projectId: project.result_id, meaning: false, unavailable: true };
      }
      held.set(project.id, { db: lease.db, usable: lease.vecLoaded });
      return { db: lease.db, projectId: project.result_id, meaning: lease.vecLoaded };
    });
    plan = await prepareStateSearch(homes, embeddingProvider, input.query!, vectorWaitInto(observation));
    if (page) page.regime = plan.regime;
    if (observation) {
      observation.regime = plan.regime;
      // CP-stm-132: a mixed scope is why the call left OWL, so it is the call's reason; each target keeps its own (a nomic miss included).
      if (plan.scopeSpace) { observation.regime_reason = { reason: 'scope_space_mixed' }; observation.scope_space = plan.scopeSpace; }
      else if (plan.regimeReason) observation.regime_reason = plan.regimeReason;
      if (plan.owl) observation.family = 'owl';
    }
  }
  // Query inference is call-level, outside every project's failure catch.
  const queryResult = plan?.query ?? (queryMode && embeddingProvider
    && scope.projects.some(project => !project.home || vecAvailable !== false)
    ? await embedStateQuery(embeddingProvider, input.query!, vectorWaitInto(observation)) : { vector: null, space: null });
  const candidates: Array<{ row: SearchResult; position: number; order: number; modified: string }> = [];
  const projectTraces: Record<string, SearchTrace> = {};
  const homeDelivery = delivery ? new Map<string, DeliveredEntryState>() : undefined;
  let totalMatches = 0;
  // CP-stm-125 C: between two targets' passes, let the process's event loop run other work (another tool's I/O, a
  // broker reply); the rule is turnBetweenTargets'. Each pass reads its own snapshot, as across processes already;
  // the yield changes when other in-process work may run, not what any pass computes.
  const betweenTargets = turnBetweenTargets(scope.projects.length, () => [db, ...[...held.values()].map(kept => kept.db)], yieldToLoop);
  // CP-stm-105 round 2 test seam (§3.6): a cross-project fused request pools the meaning nulls over every project's
  // eligible rows (phase 1, remote leases held for phase 2), then scores each project against that one record. A
  // project without test vectors makes the whole request uniform B2c (no mixed scales in the merge).
  const fusionX = queryMode && tuning?.fusion?.vectorsFor ? tuning.fusion : undefined;
  let tuningFor: (project: (typeof scope.projects)[number]) => Partial<SearchTuning> | undefined = () => tuning;
  let xt = OWL_PROFILE.on ? performance.now() : 0;
  if (fusionX) {
    const union: NullRow[] = [];
    let uniform = false;
    for (const project of scope.projects) {
      const vectors = fusionX.vectorsFor!(project.result_id);
      if (!vectors) { uniform = true; break; }
      let target = db;
      if (!project.home) {
        const lease = openSearchProject(project, db);
        if (!lease) continue; // phase 2 records it as not searched
        held.set(project.id, { db: lease.db, usable: lease.vecLoaded });
        target = lease.db;
      }
      try { for (const row of collectFusionNullInputs(target, { ...input, max_results: offset + maxResults, offset: 0 }, tuning, federationDb, vectors)) union.push(row); }
      catch { /* phase 2's own search classifies the project's failure */ }
    }
    if (uniform) tuningFor = () => ({ ...tuning, fusion: undefined });
    else {
      const pooled = callNulls(union, fusionX.profile.aggregation, fusionX.profile.referenceNull);
      const lanePooled = fusionX.lane ? callNulls(union, 'hp', fusionX.lane.profile.referenceNull) : undefined;
      tuningFor = project => ({ ...tuning, fusion: { ...fusionX, vectors: fusionX.vectorsFor!(project.result_id), pooledNulls: pooled,
        ...(lanePooled ? { lanePooledNulls: lanePooled } : {}) } });
    }
  }
  // CP-stm-114 OWL test seam (3.8): phase 1 pools the nulls, N and the exact-route decision over every project; phase 2
  // scores each project against them; the lane is chosen from the merged candidates not on the merged page. A project
  // without test vectors makes the whole request score without meaning (the uniform fallback).
  const owlX: OwlTuning | undefined = plan?.owl ? { params: requireOwlParamsForSpace(plan.owl.spaceId), production: plan.owl,
    meaning: plan.regime === 'owl', ...(plan.owl.query ? { cosineReuse: new OwlCosineReuse() } : {}) }
    : queryMode && tuning?.owl?.vectorsFor ? tuning.owl : undefined;
  const owlParts = new Map<string, OwlSinkOut>();
  const laneParents = new Map<string, ReadonlyMap<string, OwlLaneParent>>();
  const phase1Corpus = new Map<string, OwlCorpusCallTelemetry | OwlCorpusUncached>(); // CP-stm-125 B
  let owlExactMode: 'exact' | 'ordinary' | undefined;
  if (OWL_PROFILE.on) xt = owlLap('x.fusion_p1', xt);
  if (owlX) {
    owlDeferred = true;
    const union: NullRow[] = [];
    let n = 0, matches = 0;
    const uniform = !owlX.production && scope.projects.some(project => !owlX.vectorsFor!(project.result_id));
    for (const project of scope.projects) {
      await betweenTargets();
      let target = db;
      if (!project.home) {
        const kept = held.get(project.id);
        const lease = kept ? { db: kept.db, vecLoaded: kept.usable } : openSearchProject(project, db);
        if (!lease) continue; // phase 2 records it as not searched
        if (!kept) held.set(project.id, { db: lease.db, usable: lease.vecLoaded });
        target = lease.db;
      }
      try {
        const p1 = collectOwlPhase1(target, { ...input, max_results: offset + maxResults, offset: 0 },
          owlX.production ? { ...tuning, owl: { ...owlX, retention: project.home ? 'home' : 'remote' } } : tuning, federationDb,
          uniform || owlX.production ? undefined : owlX.vectorsFor!(project.result_id));
        for (const row of p1.rows) union.push(row);
        n += p1.n; matches += p1.exactMatches;
        if (p1.corpus) phase1Corpus.set(project.result_id, p1.corpus);
      } catch { /* phase 2's own search classifies the project's failure */ }
    }
    const needle = owlX.params.switches.exactRoute ? owlExactNeedle(input.query!) : null;
    owlExactMode = needle ? (matches > 0 ? 'exact' : 'ordinary') : undefined;
    const pooled = { nulls: owlNulls(union, owlX.params.reference), N: n, ...(owlExactMode ? { exactMode: owlExactMode } : {}) };
    tuningFor = project => ({ ...tuning, owl: { ...owlX, vectorsFor: undefined, vectors: uniform || owlX.production ? undefined : owlX.vectorsFor!(project.result_id),
      meaning: uniform ? false : owlX.meaning, pooled, sink: (out: OwlSinkOut) => { owlParts.set(project.result_id, out); },
      retention: project.home ? 'home' : 'remote' } });
  }
  if (OWL_PROFILE.on) xt = owlLap('x.owl_p1', xt);
  for (const [position, project] of scope.projects.entries()) {
    await betweenTargets();
    const openFailure = planOpenFailures.get(project.id);
    if (openFailure) {
      (sources.not_searched ??= []).push(searchProjectFailure(project, openFailure));
      continue; // Do not retry a failed plan-time open, even if the failure was transient.
    }
    let remote: Database | undefined;
    const projectTuning = tuningFor(project);
    try {
      let target = db;
      let usable = vecAvailable !== false;
      let context = sessionContext;
      if (!project.home) {
        const kept = held.get(project.id);
        const lease = kept ? { db: kept.db, vecLoaded: kept.usable } : openSearchProject(project, db);
        if (!lease) {
          (sources.not_searched ??= []).push(searchProjectFailure(project, 'unavailable'));
          continue;
        }
        target = lease.db;
        if (!kept) remote = lease.db;
        usable = lease.vecLoaded;
        const meta = target.query<{ key: string; value: string }, []>(
          "SELECT key, value FROM project_meta WHERE key IN ('session_counter', 'current_phase')",
        ).all();
        const counter = Number(meta.find(row => row.key === 'session_counter')?.value ?? 25);
        context = { session_index: counter, current_phase: meta.find(row => row.key === 'current_phase')?.value ?? null,
          project_id: project.id, project_uuid: project.id };
      }
      const outcomes: SearchListOutcomes<StateList> = new Map();
      const sortKeys = new Map<string, string>();
      const projectPage: StateSearchPage | undefined = page ? {} : undefined;
      const output = await searchStateProject(target, { ...input, max_results: offset + maxResults, offset: 0 }, null, context,
        usable, federationDb, project.home ? config : undefined, project.home ? homeDelivery : undefined,
        projectTuning ? { ...projectTuning, trace: projectTuning.trace ? trace => { projectTraces[project.result_id] = trace; } : undefined } : undefined,
        { queryResult, outcomes, metadataSortKeys: sortKeys, ...(plan ? { plan } : {}),
          ...(observe ? { observe: withPhase1Corpus(observe(project.result_id), phase1Corpus.get(project.result_id)) } : {}), ...(presentation ? { presentation } : {}),
          ...(projectPage ? { page: projectPage } : {}) });
      if (projectPage?.laneParents?.has(project.result_id)) laneParents.set(project.result_id, projectPage.laneParents.get(project.result_id)!);
      if (queryMode && ![...outcomes.values()].some(success => success)) {
        owlParts.delete(project.result_id); laneParents.delete(project.result_id);
        (sources.not_searched ??= []).push(searchProjectFailure(project, 'error'));
        continue;
      }
      const failed = [...outcomes].filter(([, success]) => !success).map(([list]) => list);
      sources.searched.push({ project: project.name, project_id: project.result_id,
        search: !queryMode ? 'metadata' : outcomes.has('meaning') ? 'hybrid' : 'keyword',
        ...(output.meaning_skipped ? { meaning: { status: output.meaning_skipped.partial ? 'partial' as const : 'skipped' as const,
          reason: output.meaning_skipped.reason } } : {}),
        ...(failed.length ? { failed } : {}) });
      totalMatches += output.total_matches;
      output.results.forEach((row, order) => candidates.push({ row, position, order, modified: sortKeys.get(row.entry_id) ?? '' }));
    } catch (error) {
      owlParts.delete(project.result_id); laneParents.delete(project.result_id);
      (sources.not_searched ??= []).push(searchProjectFailure(project, 'error'));
      samsDebug.warn('search', 'Project search failed', { projectId: project.id, error: error instanceof Error ? error.message : String(error) });
    } finally { remote?.close(); }
  }
  if (OWL_PROFILE.on) xt = owlLap('x.p2', xt);
  if (owlX && owlExactMode === 'exact') candidates.sort((a, b) => (b.row.score! - a.row.score!) || owlEntryIdOrder(a.row.entry_id, b.row.entry_id));
  else if (scope.mode !== 'local') candidates.sort((a, b) => queryMode
    ? (b.row.score! - a.row.score!) || (a.position - b.position) || (a.order - b.order)
    : (b.modified > a.modified ? 1 : b.modified < a.modified ? -1 : 0)
      || (a.row.project_id < b.row.project_id ? -1 : a.row.project_id > b.row.project_id ? 1 : 0)
      || (a.row.entry_id < b.row.entry_id ? -1 : a.row.entry_id > b.row.entry_id ? 1 : 0));
  const results = candidates.slice(offset, offset + maxResults).map(candidate => candidate.row);
  if (owlX && owlParts.size) {
    // CP-stm-114 3.8: the lane from the merged candidates not on the merged page (this or an earlier one), in Lambda order.
    const onPage = new Set(candidates.slice(0, offset + maxResults).map(c => `${c.row.project_id}|${c.row.entry_id}`));
    const pool: OwlLaneRowOut[] = [];
    for (const part of owlParts.values()) for (const l of part.lane) if (!onPage.has(`${l.project_id}|${l.entry_id}`)) pool.push(l);
    pool.sort((a, b) => b.lambda - a.lambda || evidenceTie(a, b));
    const windows = new Map<string, OwlSinkOut['page_windows'][number]>();
    for (const part of owlParts.values()) for (const w of part.page_windows) windows.set(`${w.project_id}|${w.entry_id}`, w);
    const first = [...owlParts.values()][0]!, s = owlLaneSize(maxResults);
    const mergedOwl: OwlSinkOut = { exact: owlExactMode === 'exact' ? 'exact' : owlExactMode === 'ordinary' ? 'fallthrough' : 'none',
      page_windows: candidates.slice(0, offset + maxResults).flatMap(c => { const w = windows.get(`${c.row.project_id}|${c.row.entry_id}`); return w ? [w] : []; }),
      lane: pool.slice(0, s), lane_size: s, N: first.N, nulls: first.nulls,
      counts: { projects: Object.fromEntries([...owlParts].map(([id, part]) => [id, part.counts])), lane_pool: pool.length } };
    if (page) {
      page.owl = mergedOwl;
      const selected = new Map<string, Map<string, OwlLaneParent>>();
      for (const row of mergedOwl.lane) {
        const parent = laneParents.get(row.project_id)?.get(row.entry_id);
        if (!parent) throw new Error(`CP114 lane parent missing: ${row.project_id}/${row.entry_id}`);
        let home = selected.get(row.project_id); if (!home) { home = new Map(); selected.set(row.project_id, home); }
        home.set(row.entry_id, parent);
      }
      page.laneParents = selected;
    }
    owlX.sink?.(mergedOwl);
  }
  if (OWL_PROFILE.on) owlLap('x.merge', xt);
  if (delivery && homeDelivery) for (const row of results) {
    const state = homeDelivery.get(row.entry_id);
    if (state) delivery.set(row.entry_id, state);
  }
  if (tuning?.trace && Object.keys(projectTraces).length) {
    const base = projectTraces[projectId] ?? Object.values(projectTraces)[0];
    const aggregate = { ...base, reconstruction: base.reconstruction ? structuredClone(base.reconstruction) : null };
    const remoteDiagnostics: Record<string, SearchReconstructionTrace> = {};
    for (const [id, trace] of Object.entries(projectTraces)) {
      if (id !== projectId && trace.reconstruction) remoteDiagnostics[id] = trace.reconstruction;
      if (trace !== base && aggregate.reconstruction && trace.reconstruction) mergeReplayDiagnostics(aggregate.reconstruction, trace.reconstruction);
    }
    tuning.trace({ ...aggregate, project_traces: projectTraces,
      ...(Object.keys(remoteDiagnostics).length ? { remote_reconstruction: remoteDiagnostics } : {}) });
  }
  return { sources, results, total_matches: totalMatches, ...queryLossFields(queryResult),
    ...(plan?.metadataUnavailable ? { space_metadata_unavailable: plan.metadataUnavailable } : {}) };
  } finally { for (const kept of held.values()) kept.db.close(); if (owlDeferred) owlCorpusSettle(db); }
}

export interface StateProjectSearchOptions {
  /** Settled once for a federated request, or by another in-process state consumer. */
  plan?: StateSearchPlan;
  page?: StateSearchPage;
  queryResult?: QueryVectorResult;
  /** Required with a supplied queryEmbedding. An unattributed vector is never compared. */
  querySpace?: VectorSpace | null;
  /** Present (including null) means inference already ran once at the dispatcher. */
  queryEmbedding?: Float32Array | null;
  outcomes?: SearchListOutcomes<StateList>;
  metadataSortKeys?: Map<string, string>;
  /** CP-stm-087 A2: receives this project's ranking observation (query routes only). */
  observe?: (observation: SearchTargetObservation | null) => void;
  /** CP-stm-099: filled with the returned rows' presentation facts when supplied. */
  presentation?: Map<string, EntryPresentationFacts>;
  /** CP-stm-120 M2: told each query-vector wait this project's pass makes itself (the call's timing); never read by ranking. */
  vectorWait?: (ms: number) => void;
}

/** Production delivery alongside ranked results, not a tool/config tuning surface. */
export interface OwlLaneParent {
  /** Full stored content and lifecycle from the same home read snapshot, never just the matched passage. */
  row: SearchResult;
  facts: EntryPresentationFacts;
  state: DeliveredEntryState;
}
export type OwlLaneParents = ReadonlyMap<string, ReadonlyMap<string, OwlLaneParent>>;
export interface StateSearchPage { owl?: OwlSinkOut; regime?: StateSearchRegime; laneParents?: OwlLaneParents }

/** One supplied database/context, no address lookup and no federation dispatch. Acceptance seam. */
export async function searchStateProject(
  db: Database,
  input: SearchInput,
  embeddingProvider?: EmbeddingProvider | null,
  sessionContext?: StateContext,
  vecAvailable?: boolean,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional config authority (sams_search_max_results + decay)
  delivery?: Map<string, DeliveredEntryState>, // CP-stm-078: filled for local results only
  tuning?: Partial<SearchTuning>, // CP-stm-080: call-local, internal only
  options?: StateProjectSearchOptions,
): Promise<SearchOutput> {
  if (options?.page) { delete options.page.owl; delete options.page.regime; delete options.page.laneParents; }
  // CP-stm-081 Stage 2: a CC profile is validated before any I/O, embedding, trace or delivery; a malformed or contradictory one throws here.
  const cc = resolveCcProfile(tuning);
  // CP-stm-087: the family runs per target. L1 is R0's pipeline without the importance list or its credit.
  const family = resolveSearchFamily(tuning);
  if (family === 'l1') tuning = { ...tuning, importanceCredit: false, candidateSource: 'trigger' };

  // CP-029.02: Auto-infer cross_project from project_ids or project_group
  if (input.cross_project !== false && (input.project_ids?.length || input.project_group)) {
    input = { ...input, cross_project: true };
  }

  // CP-stm-082 B2: tags are a distinct AND-set. Normalize once for every local/remote
  // SQL arm and the in-memory guard, without changing case/whitespace or caller-owned input.
  if (input.tags?.length) {
    input = { ...input, tags: [...new Set(input.tags)] };
  }

  // `since` is converted once to the stored SQLite UTC form (state-model:890); the local and
  // federated paths below all read this input. An unparseable value throws, and the tool wrapper
  // returns it as an error.
  if (input.since) {
    input = { ...input, since: toSqliteUtcBound(input.since, 'lower', 'since') };
  }

  // CP-070 B-04: a filter request naming a retired/inactive type yields NO semantic result rather
  // than physical access — locally and through federation fan-out. Governed `sams_sql mode:'read'`
  // remains the only diagnostic path to a physically-retained row.
  if (input.type !== undefined && input.type !== null && !isActiveEntryType(input.type)) {
    return { results: [], total_matches: 0 };
  }

  // CP-050 (1d): per-call input.max_results overrides; otherwise config; otherwise the
  // constant default. No longer read from project_meta (config authority is in-memory).
  let maxResults = input.max_results ?? config?.sams_search_max_results ?? 10;
  if (isNaN(maxResults) || maxResults < 1) maxResults = 10;
  // CP-stm-099 §3.5: the page holds list positions [offset, offset + maxResults); each call recomputes.
  const offset = searchOffset(input);
  const projectId = sessionContext?.project_id ?? 'local';
  const projectUuid = sessionContext?.project_uuid ?? projectId;
  const searchStartMs = Date.now();
  if (family === 'b2c' && input.query?.trim()) {
    return b2Search(db, input, maxResults, offset, projectId, embeddingProvider, sessionContext, vecAvailable, federationDb,
      config, delivery, tuning, options);
  }
  const replay = createSearchReplay(db, tuning, federationDb);
  const kFts = tuning?.kFts ?? K_FTS;
  const kVector = tuning?.kVector ?? K_VECTOR;
  const kImportance = tuning?.kImportance ?? K_IMPORTANCE;
  const importanceCredit = tuning?.importanceCredit ?? true;
  // CC takes no importance points: it uses the trigger-phrase candidate source (§4.3), which builds no importance list, so no
  // importance rank or score exists for it and `importanceCredit` has nothing to credit.
  const candidateSource = cc ? 'trigger' : (tuning?.candidateSource ?? 'importance');
  const typeBoostEnabled = tuning?.typeBoost ?? true;

  // ─── CP-012: Query-optional mode ─────────────────────────────
  // When query is omitted, skip the FTS5+vector+RRF pipeline.
  // Apply metadata filters only, order by modified_at DESC.
  if (!input.query || input.query.trim() === '') {
    if (replay) detectReplayUncertainty(db, replay, '', '', null);
    const bufferedDelivery = tuning?.trace ? new Map<string, DeliveredEntryState>() : delivery;
    const localMeta = metadataOnlySearch(db, input, maxResults, projectId, bufferedDelivery, replay, options?.metadataSortKeys,
      offset, options?.presentation);
    countReplayContentChanges(replay, localMeta.results.map(row => row.entry_id));
    tuning?.trace?.({ max_results: maxResults, list_depth: maxResults, as_of: replay?.requestedAsOf ?? null,
      reconstruction: replay?.trace ?? null, semantic_arm_operational: false,
      excluded_invalid_vector_count: null, candidates: [] });
    if (delivery && bufferedDelivery !== delivery) for (const [id, state] of bufferedDelivery!) delivery.set(id, state);
    return localMeta;
  }

  // ─── Standard hybrid search pipeline ─────────────────────────
  // CP-stm-099: list depth grows with the page's end, so deeper pages come from deeper bounded lists (disclosed, D-8).
  const overfetch = Math.max((offset + maxResults) * OVERFETCH_MULTIPLIER, tuning?.minListDepth ?? 0);
  const currentSessionIndex = sessionContext?.session_index ?? 25;
  const currentPhase = sessionContext?.current_phase ?? null;

  // At this point, input.query is guaranteed non-empty (query-omitted path returned above)
  const query = input.query!;
  let queryResult: QueryVectorResult = options?.queryResult ? { ...options.queryResult } : {
    vector: options?.queryEmbedding ?? null, space: options?.querySpace ?? null,
  };
  // One producer coordinate and one invocation per request. The hook prepares this before
  // metadata filtering for diagnostics; production still embeds after its keyword arm.
  async function embedCurrentQuery(): Promise<Float32Array | null> {
    if (options && ('queryEmbedding' in options || 'queryResult' in options)) return queryResult.vector;
    if (!embeddingProvider || vecAvailable === false) return null;
    queryResult = await embedStateQuery(embeddingProvider, query, options?.vectorWait);
    return queryResult.vector;
  }

  // Step 1: Sanitize query for FTS5 (HM-04-003 — MUST)
  const sanitizedQuery = sanitizeFTS5Query(query);
  if (!sanitizedQuery && candidateSource !== 'trigger') {
    if (replay) {
      const diagnosticVector = await embedCurrentQuery();
      detectReplayUncertainty(db, replay, '', query, diagnosticVector);
      tuning?.trace?.({ max_results: maxResults, list_depth: overfetch, as_of: replay.requestedAsOf,
        reconstruction: replay.trace, semantic_arm_operational: false, excluded_invalid_vector_count: null, candidates: [] });
    }
    return { results: [], total_matches: 0 };
  }

  const gateThreshold = tuning?.gateThreshold ?? RELEVANCE_GATEKEEPER_THRESHOLD;

  let queryEmbedding: Float32Array | null = null;
  if (replay) {
    queryEmbedding = await embedCurrentQuery();
    detectReplayUncertainty(db, replay, sanitizedQuery, query, queryEmbedding);
  }

  // Shared metadata eligibility for the bounded search arms (CP-stm-080 C13; CP-stm-082 B2).
  const entryFilter = entryFilterSql(input, replay);

  // Step 2: keyword-list membership supplies admission and rank credit (K0).
  const ftsResults = fts5Search(db, sanitizedQuery, overfetch, entryFilter, options?.outcomes);

  // Step 3: embed the query as written, then search eligible vectors.
  // The provider, not search, supplies the model's search_query: prefix.
  let vecResults: Map<number, { rank: number; distance: number }> = new Map();
  let excludedInvalidVectorCount: number | null = input.include_archived ? 0 : null;
  if ((embeddingProvider || options && ('queryEmbedding' in options || 'queryResult' in options)) && vecAvailable !== false) {
    if (!replay) queryEmbedding = await embedCurrentQuery();
    if (queryEmbedding) {
      withSearchReadSnapshot(db, () => {
        const verdict = searchMeaningVerdict(db, 'vec_state_entries', queryResult.space, queryEmbedding!.length, vecAvailable);
        if (verdict.meaning_skipped) queryResult.meaning_skipped = verdict.meaning_skipped;
        if (!verdict.usable) { queryEmbedding = null; return; }
        const vectorSearch = vec0Search(db, queryEmbedding!, overfetch, input.include_archived ?? false, entryFilter, options?.outcomes, queryResult.space);
        vecResults = vectorSearch.results;
        excludedInvalidVectorCount = vectorSearch.excludedInvalidVectorCount;
      });
    }
  }

  const semanticArmOperational = queryEmbedding !== null && vecResults.size > 0;

  // Step 4: importance_score ranking via scoring CTE
  const importanceResults = candidateSource === 'importance'
    ? importanceScoreSearch(db, overfetch, currentSessionIndex, currentPhase, input, config, replay, options?.outcomes) : [];
  let triggerRows: EntryRow[] = [];
  if (candidateSource === 'trigger') {
    try {
      triggerRows = triggerSourceSearch(db, entryFilter, query, replay);
      // CP-stm-087: L1 reports its own trigger list; legacy CC hooks keep the CP-081 'importance' slot.
      options?.outcomes?.set(family === 'l1' ? 'trigger' : 'importance', true);
    } catch (error) {
      if (!options?.outcomes) throw error;
      options.outcomes.set(family === 'l1' ? 'trigger' : 'importance', false);
    }
  }

  // Collect all candidate rowids
  const candidateRowids = new Set<number>();
  for (const r of ftsResults) candidateRowids.add(r.rowid);
  for (const [rowid] of vecResults) candidateRowids.add(rowid);

  // Map entry_ids from importance CTE to rowids
  const importanceByEntryId = new Map<string, { rank: number; score: number; data: ImportanceRow }>();
  importanceResults.forEach((row, idx) => {
    importanceByEntryId.set(row.entry_id, { rank: idx + 1, score: row.importance_score, data: row });
  });

  // Look up all entries for rowid-based sources (FTS5, vec0)
  const rowidToEntry = new Map<number, EntryRow>();
  for (const row of triggerRows) rowidToEntry.set(row.id, row);
  if (candidateRowids.size > 0) {
    const placeholders = Array.from(candidateRowids).map(() => '?').join(',');
    const rows = db.query<EntryRow, number[]>(
      `SELECT id, entry_id, type, section, title, content, confidence, epistemic_status,
              foundational, tags, triggers, modified_at, subject_type, subject_id,
              estimated_tokens, invalid_at, injection_priority,
              actor_type, actor_id, compact_summary, metadata
       FROM state_entries WHERE id IN (${placeholders})`
    ).all(...Array.from(candidateRowids));
    for (const r of rows) {
      rowidToEntry.set(r.id, r);
    }
  }

  // Also add importance-score entries that weren't in FTS5/vec0
  for (const [entryId, impData] of importanceByEntryId) {
    let found = false;
    for (const [_, entry] of rowidToEntry) {
      if (entry.entry_id === entryId) { found = true; break; }
    }
    if (!found) {
      // Look up this entry by entry_id
      const row = db.query<EntryRow, [string]>(
        `SELECT id, entry_id, type, section, title, content, confidence, epistemic_status,
                foundational, tags, triggers, modified_at, subject_type, subject_id,
                estimated_tokens, invalid_at, injection_priority,
                actor_type, actor_id, compact_summary, metadata
         FROM state_entries WHERE entry_id = ?`
      ).get(entryId);
      if (row) {
        rowidToEntry.set(row.id, row);
        candidateRowids.add(row.id);
      }
    }
  }

  // Build FTS5 rank map (1-based, position in result set)
  const ftsRankMap = new Map<number, { rank: number; bm25: number }>();
  ftsResults.forEach((r, idx) => {
    ftsRankMap.set(r.rowid, { rank: idx + 1, bm25: r.raw_bm25 });
  });

  // Build importance rank map keyed on rowid
  const importanceRankByRowid = new Map<number, { rank: number; score: number }>();
  for (const [_, entry] of rowidToEntry) {
    const impData = importanceByEntryId.get(entry.entry_id);
    if (impData) {
      importanceRankByRowid.set(entry.id, { rank: impData.rank, score: impData.score });
    }
  }

  // Step 5: RRF fusion
  const candidates: FusionCandidate[] = [];
  for (const [rowid, entry] of rowidToEntry) {
    // Apply filters
    if (!passesFilters(entry, input, replay)) continue;
    const applied = projectedEntry(entry, replay);

    const ftsData = ftsRankMap.get(rowid);
    const vecData = vecResults.get(rowid);
    const impData = importanceRankByRowid.get(rowid);

    // Compute RRF score: sum of 1/(K + rank) for each source where entry appears
    let rrfScore = 0;
    if (!cc && ftsData) rrfScore += 1.0 / (kFts + ftsData.rank);
    if (!cc && vecData) rrfScore += 1.0 / (kVector + vecData.rank);
    if (!cc && impData && importanceCredit) rrfScore += 1.0 / (kImportance + impData.rank);

    // Cosine similarity for gatekeeper and scoring breakdown
    let cosineSim: number | null = null;
    if (queryEmbedding && vecData) {
      // vec0 is declared with the default L2 metric. SAMS vectors are unit length,
      // so squared L2 = 2(1 − cosine), not 1 − cosine (CP-stm-080 C1).
      cosineSim = 1 - (vecData.distance * vecData.distance) / 2;
    }

    candidates.push({
      rowid,
      entry_id: entry.entry_id,
      fts_rank: ftsData?.rank ?? null,
      vec_rank: vecData?.rank ?? null,
      importance_rank: impData?.rank ?? null,
      raw_bm25: ftsData?.bm25 ?? null,
      cosine_sim: cosineSim,
      importance_score: impData?.score ?? null,
      rrf_score: rrfScore,
      type: applied.type as EntryType,
      section: applied.section,
      title: entry.title,
      content: entry.content,
      confidence: applied.confidence,
      epistemic_status: applied.epistemic_status as EpistemicStatus,
      stored_confidence: entry.confidence,
      stored_epistemic_status: entry.epistemic_status as EpistemicStatus,
      stored_type: entry.type as EntryType,
      stored_section: entry.section,
      foundational: entry.foundational,
      tags: applied.tags,
      triggers: applied.triggers,
      modified_at: entry.modified_at,
      subject_type: applied.subject_type,
      subject_id: applied.subject_id,
      actor_id: applied.actor_id,
      current_retrieval_strength: impData?.score ?? 0,
      estimated_tokens: entry.estimated_tokens,
      invalid_at: entry.invalid_at,
      injection_priority: entry.injection_priority ?? null,
      keyword_match: false,
      trigger_match: false,
      admitted: false,
    });
  }

  // Step 6: Post-RRF modifiers
  // CC has no fused score to modify: its preferences enter in Step 8.
  for (const c of cc ? [] : candidates) {
    // Type boost (§5.2 step 3b)
    const typeBoost = typeBoostEnabled ? (TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0) : 1.0;
    let boostedScore = c.rrf_score * typeBoost;

    // CP-stm-090 B-N2: no negative-feedback damping; ratings have no negative category (state-model:1337).

    // Every project's own pipeline uses multiplier 1.0; the merge adds no discount.
    const projectMultiplier = 1.0;
    boostedScore *= projectMultiplier;

    c.rrf_score = boostedScore;
  }

  // Step 7: Relevance gatekeeper (§5.2 step 5)
  const gated = candidates.filter(c => {
    c.keyword_match = c.fts_rank !== null;
    // C9 matches a declared phrase in the raw query, not individual query words.
    c.trigger_match = hasTriggerMatch(c.triggers, query);
    // CP-030.04: foundational entries pass the same gate. Carry the exact inputs
    // to both output and trace instead of recomputing admission in either consumer.
    c.admitted = (c.cosine_sim !== null && c.cosine_sim >= gateThreshold)
      || c.keyword_match || c.trigger_match;
    return c.admitted;
  });

  // Step 8: Apply post-RRF confidence and status multipliers (§5.2 step 6)
  // CC (§4.3) replaces the fused score by its own components; ccParts keeps what each scored candidate used.
  const ccParts = new Map<number, CcScoringBreakdown>();
  const scored = gated.map(c => {
    const effConf = effectiveConfidence(c.confidence);
    const statusMult = statusMultiplier(c.epistemic_status);
    if (cc) {
      const typeBoost = typeBoostEnabled ? (TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0) : 1.0;
      // List membership is the candidate's own list rank (never a stored vector or a missing value): a member without a usable value stops the call.
      const parts = ccScoreParts(
        cc,
        { keywordMember: c.fts_rank !== null, rawBm25: c.raw_bm25, vectorMember: c.vec_rank !== null, cosine: c.cosine_sim },
        ccPreferenceProduct(typeBoost, effConf, statusMult),
      );
      ccParts.set(c.rowid, parts);
      return { ...c, finalScore: parts.final, effConf, statusMult };
    }
    const finalScore = c.rrf_score * effConf * statusMult;
    return { ...c, finalScore, effConf, statusMult };
  });

  // Sort by final_score DESC, modified_at DESC, entry_id ASC (HM-03-012)
  scored.sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    if (b.modified_at !== a.modified_at) return b.modified_at > a.modified_at ? 1 : -1;
    return a.entry_id < b.entry_id ? -1 : 1;
  });

  const totalMatches = scored.length;

  let pendingTrace: SearchTrace | undefined;
  if (tuning?.trace) {
    countReplayContentChanges(replay, candidates.map(c => c.entry_id));
    const admittedOrder = new Map(scored.map((c, idx) => [c.rowid, { score: c.finalScore, rank: idx + 1 }]));
    pendingTrace = {
      max_results: maxResults,
      list_depth: overfetch,
      as_of: replay?.requestedAsOf ?? null,
      reconstruction: replay?.trace ?? null,
      semantic_arm_operational: semanticArmOperational,
      excluded_invalid_vector_count: excludedInvalidVectorCount,
      candidates: candidates.map(c => ({
        entry_id: c.entry_id,
        raw_bm25: c.raw_bm25,
        importance_score: c.importance_score,
        estimated_tokens: c.estimated_tokens,
        type: c.type,
        epistemic_status: c.epistemic_status,
        confidence: c.confidence,
        section: c.section, tags: c.tags, triggers: c.triggers,
        subject_type: c.subject_type, subject_id: c.subject_id, actor_id: c.actor_id,
        modified_at: c.modified_at,
        source: [
          ...(c.fts_rank !== null ? ['keyword' as const] : []),
          ...(c.vec_rank !== null ? ['vector' as const] : []),
          ...(c.importance_rank !== null ? ['importance' as const] : []),
          ...(candidateSource === 'trigger' && hasTriggerMatch(c.triggers, query) ? ['trigger' as const] : []),
        ],
        has_vector: c.vec_rank !== null ? true : null,
        fts_rank: c.fts_rank,
        vec_rank: c.vec_rank,
        importance_rank: c.importance_rank,
        semantic_similarity: c.cosine_sim,
        in_keyword_list: c.fts_rank !== null,
        keyword_match: c.keyword_match,
        trigger_match: c.trigger_match,
        admitted: c.admitted,
        confidence_multiplier: effectiveConfidence(c.confidence),
        status_multiplier: statusMultiplier(c.epistemic_status),
        type_boost: typeBoostEnabled ? (TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0) : 1.0,
        phase_boost: cc ? null : (candidateSource === 'importance' ? searchPhaseBoost(c.tags, c.section, currentPhase) : 1.0),
        project_multiplier: 1.0,
        final_score: admittedOrder.get(c.rowid)?.score ?? null,
        final_rank: admittedOrder.get(c.rowid)?.rank ?? null,
        ...(cc ? { cc: ccParts.get(c.rowid) ?? null } : {}), // the key exists only under the CC profile
      })),
    };
  }

  // Return the page (CP-stm-099: positions [offset, offset + maxResults))
  const topN = scored.slice(offset, offset + maxResults);
  // CP-stm-099: the summary facts come from the same row read as the content (trigger rows read se.*).
  if (options?.presentation) {
    for (const c of topN) {
      const row = rowidToEntry.get(c.rowid);
      if (row) options.presentation.set(c.entry_id, presentationFactsOf(row.compact_summary, row.metadata));
    }
    addCitedCurrencyFacts(db, topN, options.presentation, replay); // CP-stm-100 C-R2
  }

  // Build results
  const results: SearchResult[] = topN.map(c => {
    const result: SearchResult = {
      entry_id: c.entry_id,
      type: c.stored_type,
      section: c.stored_section,
      title: c.title,
      content: c.content,
      score: c.finalScore,
      highlight: generateHighlight(c.content, query),
      project_id: projectId,
      confidence: c.stored_confidence,
      ...resultLifecycle(db, c.entry_id, c.stored_epistemic_status, c.invalid_at, c.rowid),
      staleness_days: computeStaleness(c.modified_at),
    };

    if (input.include_scoring) {
      const typeBoost = typeBoostEnabled ? (TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0) : 1.0;
      // Compute individual RRF contributions for the breakdown. Under CC none is computed: they are null and the applied components are in `cc`.
      const ftsContribution = cc ? null : (c.fts_rank !== null ? 1.0 / (kFts + c.fts_rank) : 0);
      const vecContribution = cc ? null : (c.vec_rank !== null ? 1.0 / (kVector + c.vec_rank) : 0);
      const impContribution = cc ? null : (c.importance_rank !== null && importanceCredit ? 1.0 / (kImportance + c.importance_rank) : 0);

      // Compute phase boost for breakdown
      const phaseBoost = cc ? null : (candidateSource === 'importance' ? searchPhaseBoost(c.tags, c.section, currentPhase) : 1.0);

      result.scoring_breakdown = {
        semantic_similarity: c.cosine_sim,
        keyword_match: c.keyword_match,
        trigger_match: c.trigger_match,
        fts_contribution: ftsContribution,
        vector_contribution: vecContribution,
        importance_score_contribution: impContribution,
        confidence_multiplier: c.effConf,
        status_multiplier: c.statusMult,
        type_boost: typeBoost,
        phase_boost: phaseBoost,
        content_gate: null, // Search path has NO content gate (§6.2)
        project_multiplier: 1.0,
        final_score: c.finalScore,
        ...(cc ? { cc: ccParts.get(c.rowid) } : {}),
      };
    }

    // CP-stm-087 A1: the stored row's labels, appended after every other key.
    return withResultLabels(result, c.stored_epistemic_status, c.invalid_at, c.injection_priority);
  });
  options?.observe?.({
    family: family === 'l1' ? 'l1' : 'r0f', path: 'lists', fallback: null, coverage_store: null,
    tokenized_rows: null, pending_rows: null, tokenize_ms: null, total_matches: totalMatches,
    page: topN.map((c, index) => ({
      entry_id: c.entry_id, rank: offset + index + 1, final_score: c.finalScore, cosine: c.cosine_sim, coverage: null,
      word_rank: c.fts_rank, meaning_rank: c.vec_rank, physical_word: c.fts_rank !== null ? true : null,
      physical_vector: c.vec_rank !== null ? true : null, trigger: c.trigger_match,
    })),
  });

  samsDebug.info('search', 'Hybrid search executed', { hasQuery: !!input.query, ftsHits: ftsResults.length, vecHits: vecResults.size, importanceHits: importanceResults.length, afterRRF: scored.length, returned: results.length, durationMs: Date.now() - searchStartMs });

  const localOutput: SearchOutput = {
    results,
    total_matches: totalMatches,
    ...queryLossFields(queryResult),
  };

  if (pendingTrace) {
    tuning!.trace!(pendingTrace);
  }
  if (delivery) {
    for (const c of topN) delivery.set(c.entry_id, { epistemic_status: c.stored_epistemic_status, invalid_at: c.invalid_at });
  }
  return localOutput;
}

/**
 * CP-stm-087 B2c narrow projection: every column eligibility, scoring, ties, labels and the trace read. Bodies
 * (title/content) are hydrated for the final page only, inside the same snapshot.
 */
const B2_NARROW_COLUMNS = `se.id, se.entry_id, se.type, se.section, se.tags, se.triggers, se.confidence, se.epistemic_status,
  se.foundational, se.modified_at, se.subject_type, se.subject_id, se.actor_type, se.actor_id, se.invalid_at,
  se.estimated_tokens, se.injection_priority, se.version`;

/** asOf replay only: the frozen exact tokenization over projected full rows (no store, no cache). */
function projectedRowsCoverage(query: string, population: readonly EntryRow[], rows: readonly EntryRow[]): CoverageResult {
  const terms = queryTerms(query), idf: Idf = { n: population.length, df: new Map() };
  const t0 = performance.now();
  for (const row of population) {
    const document = documentTokens(row);
    for (const term of terms) if (document.has(term)) idf.df.set(term, (idf.df.get(term) ?? 0) + 1);
  }
  const covered = new Map<number, number>();
  for (const row of rows) covered.set(row.id, coverageOf(terms, documentTokens(row), idf));
  return { coverage: covered, idfPopulation: idf.n, path: 'uncached', tokenizedRows: population.length + rows.length, pendingRows: null, tokenizeMs: performance.now() - t0 };
}

/**
 * CP-stm-087 B2c-0.5 for one project: the frozen e1060cb experimentalSearch (exhaustive gathering, CC ordering,
 * word coverage, alpha 0.5) with production adapters — supplied/once-settled query vector, per-target outcomes,
 * private observation, A1 labels — and word coverage from the same-database store when usable (search-coverage-postings.ts).
 * A coverage-store read failure falls back to exact uncached coverage; only a genuine source/FTS/vector acquisition
 * failure takes the frozen L1 fallback, with the SAME vector and no partial outcome.
 */
/**
 * CP-stm-105 round 2 test seam, cross-project phase 1: this project's null inputs for the request. They are the lead and
 * current-piece cosines of exactly the rows b2Search would score: the same eligibility, filters and replay, and the same
 * replay rule (a row whose content changed after the bound reads its lead alone). Nothing is scored or hydrated.
 */
export function collectFusionNullInputs(db: Database, input: SearchInput, tuning: Partial<SearchTuning> | undefined,
  federationDb: Database | null | undefined, vectors: FusionTestVectors): NullRow[] {
  return withSearchReadSnapshot(db, () => {
    const replay = createSearchReplay(db, tuning, federationDb);
    const filter = entryFilterSql(input, replay);
    const stored = replay
      ? db.query<EntryRow, (string | number)[]>(`SELECT se.* FROM state_entries se WHERE ${filter.predicates}`).all(...filter.params).filter(row => passesFilters(row, input, replay))
      : db.query<EntryRow, (string | number)[]>(`SELECT ${B2_NARROW_COLUMNS} FROM state_entries se WHERE ${filter.predicates}`).all(...filter.params).filter(row => passesFilters(row, input));
    const leads = vectors.leadCosines(stored), pieces = vectors.pieceCosines(stored);
    return stored.map(row => ({ leadCosine: leads.get(row.id) ?? null,
      pieceCosines: replay?.contentChanged.has(row.entry_id) ? null : (pieces.get(row.id) ?? null) }));
  });
}

// ---------- CP-stm-114 OWL test seam helpers ----------
/**
 * CP-114 build-stage component profiler (test seam only; off unless a harness sets `on`): milliseconds accumulated per
 * named component across calls. It never changes a computation; when off, each mark is one boolean test.
 */
export const OWL_PROFILE: { on: boolean; ms: Record<string, number> } = { on: false, ms: {} };
function owlLap(name: string, since: number): number {
  const t = performance.now();
  OWL_PROFILE.ms[name] = (OWL_PROFILE.ms[name] ?? 0) + (t - since);
  return t;
}
/** Legacy verification counters only. Production retains models exclusively in the compact corpus. */
export const OWL_CACHE = new OwlWindowCache();
const owlDbKeys = new WeakMap<Database, string>();
let owlDbCounter = 0;
/** Database identity: the database file (every handle on one file shares its windows); an unnamed database, its handle. */
function owlDbKey(db: Database): string {
  let k = owlDbKeys.get(db);
  if (!k) { k = db.filename && db.filename !== ':memory:' ? `file:${db.filename}` : `handle:${++owlDbCounter}`; owlDbKeys.set(db, k); }
  return k;
}
/** Resolve both logical identity and the own-ID token name on every route/call. */
function owlProject(db: Database, fallback: string): { id: string; name: string } {
  try {
    const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')").all();
    const name = rows.find(r => r.key === 'project_id')?.value ?? rows.find(r => r.key === 'project_name')?.value ?? fallback;
    return { id: rows.find(r => r.key === 'project_uuid')?.value ?? name, name };
  } catch { return { id: fallback, name: fallback }; }
}
function owlTextOf(row: { entry_id: string }, header: Pick<EntryRow, 'subject_id' | 'section' | 'tags' | 'triggers'>, title: string | null, summary: string | null, content: string): OwlEntryText {
  return { entry_id: row.entry_id, title, summary, subject: header.subject_id, section: header.section, tags: header.tags, triggers: header.triggers, content: content ?? '' };
}
function owlModel(_dbKey: string, project: string, text: OwlEntryText, _version: number): OwlEntryModel {
  // Retention belongs to the compact, byte-budgeted corpus, not a second Set-based cache.
  // Uncached/replay calls always model their actual content and project identity.
  return owlEntryModel(text, project);
}
/** Texts of the call's rows: current title, summary and content; header fields from the (replay-projected) applied row. */
function owlTextsFor(db: Database, stored: readonly EntryRow[], applied: readonly EntryRow[]): { text: OwlEntryText; version: number }[] {
  const body = new Map<number, { version: number; title: string | null; compact_summary: string | null; content: string }>();
  for (const r of db.query<{ id: number; version: number; title: string | null; compact_summary: string | null; content: string }, [string]>(
    'SELECT id, version, title, compact_summary, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))',
  ).all(JSON.stringify(stored.map(r => r.id)))) body.set(r.id, r);
  return stored.map((row, i) => {
    const b = body.get(row.id);
    if (!b) throw new Error(`CP114 OWL: row ${row.id} unreadable`);
    return { text: owlTextOf(row, applied[i]!, b.title, b.compact_summary, b.content), version: b.version };
  });
}
/** R2b: current raw content by row id (the cache keeps none), in the call's snapshot; content is as owlTextOf stores it. */
function owlContents(db: Database, ids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (!ids.length) return out;
  for (const r of db.query<{ id: number; content: string }, [string]>('SELECT id, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
    .all(JSON.stringify(ids))) out.set(r.id, r.content ?? '');
  return out;
}
function owlTextsById(db: Database, ids: readonly number[]): { id: number; text: OwlEntryText; version: number }[] {
  if (!ids.length) return [];
  return db.query<EntryRow & { version: number }, [string]>(
    `SELECT id, entry_id, version, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries
     WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
  ).all(JSON.stringify(ids)).map(r => ({ id: r.id, text: owlTextOf(r, r, r.title, r.compact_summary ?? null, r.content), version: r.version }));
}

/**
 * CP-stm-114 OWL cross-project phase 1: this project's null inputs (as collectFusionNullInputs), its eligible count for
 * the pooled N, and its exact-route match count when the query is covered (eligibility, filters and replay as phase 2).
 */
export function collectOwlPhase1(db: Database, input: SearchInput, tuning: Partial<SearchTuning> | undefined,
  federationDb: Database | null | undefined, vectors: FusionTestVectors | undefined): {
  rows: NullRow[]; n: number; exactMatches: number;
  /** CP-stm-125 B: this pass's corpus use, read after finish() as the ranking pass's is; absent when the pass built no row models. */
  corpus?: OwlCorpusCallTelemetry | OwlCorpusUncached } {
  const production = tuning?.owl?.production;
  const cacheOk = !!production && !db.inTransaction && OWL_CORPUS.mode !== 'off';
  if (cacheOk) owlCorpusEnsure(db);
  const active: { corpus?: OwlCorpusCall; uncached?: true } = {};
  let out: { rows: NullRow[]; n: number; exactMatches: number; corpus?: OwlCorpusCallTelemetry | OwlCorpusUncached };
  try { out = withSearchReadSnapshot(db, () => {
    let pt = OWL_PROFILE.on ? performance.now() : 0;
    const replay = createSearchReplay(db, tuning, federationDb);
    const filter = entryFilterSql(input, replay);
    const stored = replay
      ? db.query<EntryRow, (string | number)[]>(`SELECT se.* FROM state_entries se WHERE ${filter.predicates}`).all(...filter.params).filter(row => passesFilters(row, input, replay))
      : db.query<EntryRow, (string | number)[]>(`SELECT ${B2_NARROW_COLUMNS} FROM state_entries se WHERE ${filter.predicates}`).all(...filter.params).filter(row => passesFilters(row, input));
    if (OWL_PROFILE.on) pt = owlLap('p1.select', pt);
    let leads = vectors?.leadCosines(stored), pieces = vectors?.pieceCosines(stored);
    if (production?.query) {
      const vectorsRead = readStateVectors(db, production.spaceId, stored.map(row => ({ id: row.id })));
      const witnesses = vectorsRead.ok && vectorsRead.spaceId === production.spaceId && vectorsRead.dims === production.query.length ? vectorsRead : undefined;
      const applied = stored.map(row => projectedEntry(row, replay));
      const identity = owlProject(db, 'local'), project = identity.name, key = owlDbKey(db);
      const corpus = cacheOk && !replay && owlCorpusUsable(db)
        ? new OwlCorpusCall(db, key, project, (text, version) => owlModel(key, project, text, version), identity.id, tuning?.owl?.retention ?? 'home') : null;
      active.corpus = corpus ?? undefined;
      if (!corpus) active.uncached = true;
      const read = corpus ? corpus.rows(stored, witnesses) : owlTextsFor(db, stored, applied).map(t => ({ ...t,
        contentSha256: createHash('sha256').update(t.text.content, 'utf8').digest('hex'), model: owlModel(key, project, t.text, t.version) }));
      const produced = productionOwlCosines(db, production, stored.map((row, i) => ({ id: row.id,
        contentSha256: read[i]!.contentSha256, model: read[i]!.model })), vectorsRead, tuning?.owl?.cosineReuse);
      if (produced.reason) throw new Error(`CP114_VECTOR_READ:${produced.reason}`);
      leads = produced.leads; pieces = produced.pieces;
    }
    const rows = stored.map(row => ({ leadCosine: leads?.get(row.id) ?? null,
      pieceCosines: replay?.contentChanged.has(row.entry_id) ? null : (pieces?.get(row.id) ?? null) }));
    if (OWL_PROFILE.on) pt = owlLap('p1.vec', pt);
    const needle = tuning?.owl?.params.switches.exactRoute && input.query ? owlExactNeedle(input.query) : null;
    let exactMatches = 0;
    if (needle) {
      // texts read as at 94b39ce3 (audit M3: phase 1 builds no window model and resolves no project name)
      const applied = stored.map(row => projectedEntry(row, replay));
      for (const t of owlTextsFor(db, stored, applied)) if (owlExactGroup(needle.re, t.text, needle.quick) > 0) exactMatches++;
    }
    if (OWL_PROFILE.on) owlLap('p1.exact', pt);
    return { rows, n: stored.length, exactMatches };
  }); } finally { active.corpus?.finish(false); } // CP-stm-120 M3: budgets apply after phase 2 (its pass, or the dispatcher's settle)
  if (active.corpus) out.corpus = active.corpus.telemetry();
  else if (active.uncached) out.corpus = { state: 'uncached' };
  return out;
}

async function b2Search(
  db: Database, input: SearchInput, maxResults: number, offset: number, projectId: string,
  embeddingProvider: EmbeddingProvider | null | undefined, sessionContext: StateContext | undefined,
  vecAvailable: boolean | undefined, federationDb: Database | null | undefined, config: SamsConfig | undefined,
  delivery: Map<string, DeliveredEntryState> | undefined, tuning: Partial<SearchTuning> | undefined,
  options: StateProjectSearchOptions | undefined,
): Promise<SearchOutput> {
  const profile = B2C_PROFILE;
  const progress: SearchGatheringTrace = { requested: 'exhaustive', applied: 'exhaustive', complete: false,
    block_size: profile.vectorBlockSize, blocks_attempted: 0, blocks_completed: 0, eligible_entries: null,
    eligible_vectors: null, idf_population: null, word: 'not_run', meaning: 'not_run', degraded_reason: null };
  const suppliedInitially = !!options && ('queryEmbedding' in options || 'queryResult' in options);
  const query = input.query!, sanitized = sanitizeFTS5Query(query);
  let plan = options?.plan;
  let supplied = suppliedInitially || !!plan;
  let queryResult: QueryVectorResult = options?.queryResult ? { ...options.queryResult } : { vector: options?.queryEmbedding ?? null, space: options?.querySpace ?? null };
  let queryEmbedding: Float32Array | null = null;
  let attempted = false;

  async function l1(reason: string): Promise<SearchOutput> {
    // Frozen fallback: CP-081 L1 (no importance list or credit), never CC or R0's importance source. No partial
    // exhaustive evidence or outcome survives. Once embedding was attempted, its settled value (null after a throw)
    // is passed on and the original provider is not called again.
    options?.outcomes?.clear();
    const trace = tuning?.trace;
    const legacy: Partial<SearchTuning> = { asOf: tuning?.asOf, expectedEntryIds: tuning?.expectedEntryIds, family: 'l1',
      ...(trace ? { trace: (value: SearchTrace) => trace({ ...value, gathering: { ...progress,
        applied: 'l1_fallback', complete: false, word: 'bounded', meaning: 'bounded', degraded_reason: reason } }) } : {}) };
    const observe = options?.observe;
    const legacyRegime: StateSearchRegime = queryEmbedding && queryResult.space?.label.startsWith('nomic-embed-text-v1.5/')
      ? 'b2c-nomic' : 'b2c-words';
    if (options?.page) { delete options.page.owl; delete options.page.laneParents; }
    const out = await searchStateProject(db, input, embeddingProvider, sessionContext, vecAvailable, federationDb, config, delivery, legacy, {
      ...options, ...(supplied || attempted ? { queryResult: { ...queryResult, vector: queryEmbedding } } : {}),
      ...(observe ? { observe: (o: SearchTargetObservation | null) => observe(o ? { ...o, ...(plan ? { regime: legacyRegime,
        ...(plan.regimeReason ? { regime_reason: plan.regimeReason } : {}) } : {}), fallback: reason } : o) } : {}),
    });
    if (options?.page) options.page.regime = legacyRegime;
    return plan?.metadataUnavailable ? { ...out, space_metadata_unavailable: plan.metadataUnavailable } : out;
  }

  try {
    if (!plan && !suppliedInitially && tuning?.family === undefined && tuning?.owl === undefined
      && tuning?.fusion === undefined && testOnlyDefaultFamily === null) {
      // Planning may call either provider. Keep raw local throws in the existing L1 boundary,
      // with an attempted null query so fallback never retries the failed provider.
      attempted = true;
      plan = await prepareStateSearch([{ db, projectId, meaning: vecAvailable !== false }], embeddingProvider, query, options?.vectorWait);
    }
    if (plan) {
      options = { ...options, queryResult: plan.query };
      if (options.page) options.page.regime = plan.regime;
      if (plan.owl && !tuning?.owl) tuning = { ...tuning, owl: { params: requireOwlParamsForSpace(plan.owl.spaceId), production: plan.owl,
        meaning: plan.regime === 'owl' } };
    }
    supplied = suppliedInitially || !!plan;
    queryResult = options?.queryResult ? { ...options.queryResult } : { vector: options?.queryEmbedding ?? null, space: options?.querySpace ?? null };
    if (vecAvailable === false && !tuning?.owl?.production) progress.meaning = 'disabled';
    else if (!embeddingProvider && !supplied) progress.meaning = 'no_provider';
    else {
      attempted = true;
      if (!supplied) queryResult = await embedStateQuery(embeddingProvider!, query, options?.vectorWait); // before the read snapshot
      queryEmbedding = queryResult.vector;
      progress.meaning = queryEmbedding === null ? 'embedding_unavailable' : 'not_run';
    }
  } catch (error) {
    const reason = `embedding: ${error instanceof Error ? error.message : String(error)}`;
    samsDebug.warn('search', 'CP087 exhaustive gather failed; using L1', { reason });
    return l1(reason);
  }

  type Evaluated = { output: SearchOutput; trace?: SearchTrace; delivery: Map<string, DeliveredEntryState>; observation: SearchTargetObservation;
    owl?: OwlSinkOut; laneParents?: ReadonlyMap<string, OwlLaneParent> };
  let evaluated: Evaluated;
  // CP-114 R2b: the corpus cache serves only calls outside a caller's open transaction (audit M1: state seen inside a transaction
  // could be rolled back after the cache recorded it); its TEMP objects are created before the read snapshot.
  const owlCorpusOk = OWL_CORPUS.mode !== 'off' && !db.inTransaction;
  if (owlCorpusOk) owlCorpusEnsure(db);
  const activeCorpus: { value?: OwlCorpusCall } = {};
  try {
    evaluated = withSearchReadSnapshot(db, (): Evaluated => {
      let pt = OWL_PROFILE.on ? performance.now() : 0;
      let owlMeaningUsable = true;
      if (queryEmbedding) {
        const verdict = tuning?.owl?.production ? owlMeaningVerdict(db, queryResult.space)
          : searchMeaningVerdict(db, 'vec_state_entries', queryResult.space, queryEmbedding.length, vecAvailable);
        if (verdict.meaning_skipped) queryResult.meaning_skipped = verdict.meaning_skipped;
        if (!verdict.usable) { queryEmbedding = null; owlMeaningUsable = false; }
      }
      // Replay construction, both populations, FTS, every native block, coverage and page hydration share THIS snapshot.
      const replay = createSearchReplay(db, tuning, federationDb);
      if (replay) detectReplayUncertainty(db, replay, sanitized, query, queryEmbedding);
      const filter = entryFilterSql(input, replay);
      let stored: EntryRow[], applied: EntryRow[];
      let coverageFor: () => { result: CoverageResult; store: string | null };
      let owlPopRows: EntryRow[] | null = null, owlPopIds: number[] | null = null; // CP-stm-114 OWL: the IDF population P
      if (replay) {
        stored = db.query<EntryRow, (string | number)[]>(`SELECT se.* FROM state_entries se WHERE ${filter.predicates}`)
          .all(...filter.params).filter(row => passesFilters(row, input, replay));
        applied = stored.map(row => projectedEntry(row, replay));
        // IDF never sees the request's filters or include_archived. It is active/valid at call time.
        const projectFilter = entryFilterSql({}, replay);
        const population = db.query<EntryRow, (string | number)[]>(`SELECT se.* FROM state_entries se WHERE ${projectFilter.predicates}`)
          .all(...projectFilter.params).filter(row => passesFilters(row, {}, replay)).map(row => projectedEntry(row, replay));
        owlPopRows = population;
        coverageFor = () => ({ result: projectedRowsCoverage(query, population, applied), store: null });
      } else {
        stored = db.query<EntryRow, (string | number)[]>(`SELECT ${B2_NARROW_COLUMNS} FROM state_entries se WHERE ${filter.predicates}`)
          .all(...filter.params).filter(row => passesFilters(row, input));
        applied = stored;
        const rowIds = applied.map(row => row.id);
        // IDF population P: current active rows, independent of the request. With no request filter and no archive
        // inclusion the request's rows ARE P (same SQL predicate and the same JS checks), so there is no second scan.
        // Otherwise P is read as ids (plus type for the authoritative JS type check): the (type, section) WHERE
        // invalid_at IS NULL partial index answers it without reading table rows. Order is irrelevant to coverage.
        let population: number[];
        if (!filter.hasRequestFilter && !input.include_archived) population = rowIds;
        else {
          const projectFilter = entryFilterSql({});
          population = db.query<{ id: number; type: string }, (string | number)[]>(`SELECT se.id, se.type FROM state_entries se WHERE ${projectFilter.predicates}`)
            .all(...projectFilter.params).filter(row => isActiveEntryType(row.type)).map(row => row.id);
        }
        owlPopIds = population;
        coverageFor = () => {
          if (tuning?.forceCoverageUncached) return { result: uncachedCoverage(db, query, population, rowIds), store: 'forced_uncached' };
          const condition = coverageStoreCondition(db);
          if (condition.state !== 'usable') {
            return { result: uncachedCoverage(db, query, population, rowIds), store: condition.state === 'needs_build' || condition.state === 'unknown' ? `${condition.state}: ${condition.reason}` : condition.state };
          }
          try { return { result: indexedCoverage(db, query, population, rowIds), store: 'usable' }; }
          catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            samsDebug.warn('search', 'CP087 coverage store read failed; exact uncached coverage', { reason });
            return { result: uncachedCoverage(db, query, population, rowIds), store: `unknown: ${reason}` };
          }
        };
      }
      if (OWL_PROFILE.on) pt = owlLap('b2c.select', pt);
      const productionOwl = tuning?.owl?.production;
      const evidence = gatherCompleteEvidence(db, applied, filter, sanitized, productionOwl ? null : queryEmbedding, profile, progress, queryResult.space);
      if (OWL_PROFILE.on) pt = owlLap('b2c.evidence', pt);
      const { result: covered, store } = productionOwl
        ? { result: { coverage: new Map<number, number>(), idfPopulation: owlPopRows?.length ?? owlPopIds?.length ?? 0,
          path: 'uncached' as const, tokenizedRows: 0, pendingRows: null, tokenizeMs: 0 }, store: null }
        : coverageFor();
      if (OWL_PROFILE.on) pt = owlLap('b2c.coverage', pt);
      progress.idf_population = covered.idfPopulation;
      // Principal's v0.5.2 ruling: coverage is its OWN signal, including non-FTS rows and rows
      // subsequently rejected by admission. Coverage NEVER supplies an admission leg.
      // Coverage ranks feed only RRF ordering and the trace: CC scores the coverage VALUE. An ordinary (non-trace) CC
      // search therefore skips them, and builds per-row score objects only for admitted rows (output-identical).
      const traced = !!tuning?.trace;
      const coverageRanks = traced || profile.ordering === 'rrf'
        ? evidenceRanks(applied, new Map([...covered.coverage].filter(([, value]) => value > 0)), true, profile.ordering === 'rrf')
        : null;
      // CP-stm-105 round 2 fused test seam: one fused pass over the call's whole eligible population (the nulls' population).
      // A replayed row whose content changed after the bound reads its lead alone (CP-101 3.6's replay rule).
      const fusion = tuning?.fusion;
      let fusedInputs: FusionRowInput[] | null = null, fused: FusionCallScore | null = null, contentChangedLeadOnly = 0;
      if (fusion) {
        const leads = fusion.vectors ? fusion.vectors.leadCosines(stored) : null;
        const pieces = fusion.vectors ? fusion.vectors.pieceCosines(stored) : null;
        fusedInputs = stored.map((row, index) => {
          const entry = applied[index]!;
          let pieceCosines = pieces?.get(row.id) ?? null;
          if (pieceCosines && replay?.contentChanged.has(row.entry_id)) { pieceCosines = null; contentChangedLeadOnly++; }
          return { coverage: covered.coverage.get(row.id) ?? null,
            leadCosine: leads ? (leads.get(row.id) ?? null) : (evidence.cosines.get(row.id) ?? null), pieceCosines,
            product: (TYPE_BOOSTS[entry.type as keyof typeof TYPE_BOOSTS] ?? 1) * effectiveConfidence(entry.confidence)
              * statusMultiplier(entry.epistemic_status as EpistemicStatus),
            keyword: evidence.physicalWord.has(row.id), trigger: hasTriggerMatch(entry.triggers, query) };
        });
        fused = scoreFusionCall(fusion.profile, fusedInputs, fusion.pooledNulls);
        if (fusion.vectors) progress.meaning = stored.length ? 'complete' : 'empty_population';
      }
      if (OWL_PROFILE.on) pt = owlLap('b2c.fusion', pt);
      // CP-stm-114 OWL test seam: windows, page score, exact route and holder lane over the call's eligible population.
      const owl = tuning?.owl;
      let owlRes: OwlCallResult | null = null, owlInputs: OwlRowInput[] | null = null, owlMeaning = false, owlPopN = 0, owlTerms: string[] = [], owlSpanRefused = 0;
      let owlLaneContent = false; // R2b: the rows' texts carry no content; lane text is read fresh for the lane rows
      let owlCorpusRows: OwlCorpusRow[] | null = null; // R2b: the corpus rows, for the scorer's term presence
      let pageMemo: PageMemo | null = owlCorpusOk && !replay ? pageMemoFor(db, owlPageMemoToken(db)) : null;
      const owlAdmitted = owl ? new Uint8Array(stored.length) : null;
      if (owl) {
        owlMeaning = owlMeaningUsable && (owl.meaning ?? (owl.vectors ? true : queryEmbedding !== null));
        const vectorsRead = owlMeaning && owl.production?.query
          ? readStateVectors(db, owl.production.spaceId, stored.map(row => ({ id: row.id }))) : undefined;
        const witnesses = vectorsRead?.ok && vectorsRead.spaceId === owl.production!.spaceId && vectorsRead.dims === owl.production!.query!.length ? vectorsRead : undefined;
        const identity = owlProject(db, projectId), project = identity.name, dbKey = owlDbKey(db);
        // CP-114 R2b: outside replay the corpus cache supplies texts, models and the population's frequencies (computation only)
        const corpus = owlCorpusOk && !replay && owlCorpusUsable(db)
          ? new OwlCorpusCall(db, dbKey, project, (text, version) => owlModel(dbKey, project, text, version), identity.id, owl.retention ?? 'home') : null;
        activeCorpus.value = corpus ?? undefined;
        // The page memo was opened once above, with the same token and for every ranker.
        let texts: { text: OwlEntryText; contentSha256?: string }[], models: OwlEntryModel[];
        if (corpus) {
          // The cache keeps no raw content: an exact-route query reads every row's content now, as 94b39ce3 did; lane text is read below.
          const got = corpus.rows(stored, witnesses); models = got.map(r => r.model); owlCorpusRows = got;
          if (owl.params.switches.exactRoute && owlExactNeedle(query)) {
            const body = owlContents(db, stored.map(r => r.id));
            texts = got.map((r, i) => ({ text: { ...r.text, content: body.get(stored[i]!.id) ?? '' }, contentSha256: r.contentSha256 }));
          } else { texts = got; owlLaneContent = true; }
        }
        else { const read = owlTextsFor(db, stored, applied); texts = read; models = read.map(t => owlModel(dbKey, project, t.text, t.version)); }
        if (OWL_PROFILE.on) pt = owlLap('owl.texts', pt);
        owlTerms = owlQueryTerms(query, owl.params.switches.idTokens);
        let idf: Idf;
        if ((owl.params.idfScope ?? 'population') === 'eligible') { idf = owlIdf(owlTerms, models); owlPopN = models.length; }
        else if (corpus) { idf = corpus.idf(owlTerms, owlPopIds!); owlPopN = owlPopIds!.length; }
        else {
          let popModels: OwlEntryModel[];
          if (owlPopRows) popModels = owlPopRows.map(r => owlModel(dbKey, project, owlTextOf(r, r, r.title, r.compact_summary ?? null, r.content), (r as unknown as { version: number }).version));
          else {
            const byId = new Map<number, OwlEntryModel>(stored.map((r, i) => [r.id, models[i]!]));
            for (const t of owlTextsById(db, owlPopIds!.filter(id => !byId.has(id)))) byId.set(t.id, owlModel(dbKey, project, t.text, t.version));
            popModels = owlPopIds!.map(id => { const m = byId.get(id); if (!m) throw new Error(`CP114 OWL: population row ${id} unreadable`); return m; });
          }
          idf = owlIdf(owlTerms, popModels); owlPopN = popModels.length;
        }
        if (OWL_PROFILE.on) pt = owlLap('owl.idf', pt);
        const produced = owlMeaning && owl.production ? productionOwlCosines(db, owl.production, stored.map((r, i) => ({ id: r.id,
          contentSha256: texts[i]!.contentSha256 ?? createHash('sha256').update(texts[i]!.text.content, 'utf8').digest('hex'), model: models[i]! })), vectorsRead, owl.cosineReuse) : null;
        if (produced?.reason) { queryResult.meaning_skipped = { reason: produced.reason }; owlMeaning = false; }
        owlSpanRefused = produced?.spanRefused ?? 0;
        const leads = owlMeaning ? produced?.leads ?? (owl.vectors ? owl.vectors.leadCosines(stored) : evidence.cosines) : null;
        if (OWL_PROFILE.on) pt = owlLap('owl.vec_lead', pt);
        const pieces = owlMeaning ? produced?.pieces ?? (owl.vectors ? owl.vectors.pieceCosines(stored) : null) : null;
        if (produced) {
          evidence.cosines = produced.leads;
          evidence.physicalVectors = new Set(produced.leads.keys());
          evidence.vecRanks = evidenceRanks(applied, produced.leads, true);
          progress.meaning = produced.reason ? 'embedding_unavailable' : stored.length ? produced.leads.size ? 'complete' : 'no_vectors' : 'empty_population';
        }
        if (OWL_PROFILE.on) pt = owlLap('owl.vec_pieces', pt);
        owlInputs = stored.map((row, index) => {
          const entry = applied[index]!;
          let pc = pieces?.get(row.id) ?? null;
          if (pc && replay?.contentChanged.has(row.entry_id)) { pc = null; contentChangedLeadOnly++; }
          return { text: texts[index]!.text, model: models[index]!, modifiedAt: row.modified_at, lead: leads?.get(row.id) ?? null, pieces: pc,
            product: (TYPE_BOOSTS[entry.type as keyof typeof TYPE_BOOSTS] ?? 1) * effectiveConfidence(entry.confidence) * statusMultiplier(entry.epistemic_status as EpistemicStatus),
            keyword: evidence.physicalWord.has(row.id), trigger: hasTriggerMatch(entry.triggers, query) };
        });
        const cross = !!owl.pooled;
        if (OWL_PROFILE.on) pt = owlLap('owl.inputs', pt);
        const presence = corpus && owlCorpusRows ? corpus.presence(owlCorpusRows, owlTerms) : undefined;
        if (OWL_PROFILE.on) pt = owlLap('owl.presence', pt);
        owlRes = owlScoreCall({ params: owl.params, query, rows: owlInputs, idf, nulls: owl.pooled?.nulls, N: owl.pooled?.N, meaning: owlMeaning,
          exactMode: owl.pooled?.exactMode, pageEnd: cross ? 0 : offset + maxResults, laneSize: cross ? 0 : owlLaneSize(maxResults), tie: evidenceTie,
          ...(presence ? { presence } : {}),
          ...(OWL_PROFILE.on ? { lap: (name: string) => { pt = owlLap(`owl.${name}`, pt); } } : {}) });
        for (const i of owlRes.order) owlAdmitted![i] = 1;
        if (owl.vectors) progress.meaning = stored.length ? 'complete' : 'empty_population';
        if (OWL_PROFILE.on) pt = owlLap('owl.score.tail', pt);
      }
      type Candidate = ReturnType<typeof candidate>;
      const all: Candidate[] = [];
      for (let index = 0; index < stored.length; index++) {
        const row = stored[index]!, entry = applied[index]!;
        const cosine = fusedInputs ? fusedInputs[index]!.leadCosine : evidence.cosines.get(row.id) ?? null;
        const keyword = evidence.physicalWord.has(row.id), trigger = hasTriggerMatch(entry.triggers, query);
        const admitted = owlAdmitted ? owlAdmitted[index] === 1
          : fused ? fused.rows[index]!.admitted : (cosine !== null && cosine >= RELEVANCE_GATEKEEPER_THRESHOLD) || keyword || trigger;
        if (admitted || traced) all.push(candidate(row, entry, cosine, keyword, trigger, admitted, index));
      }
      if (OWL_PROFILE.on) pt = owlLap('b2c.candidates', pt);
      function candidate(row: EntryRow, entry: EntryRow, cosine: number | null, keyword: boolean, trigger: boolean, admitted: boolean, index: number) {
        const ftsRank = evidence.ftsRanks.get(row.id) ?? null, vecRank = evidence.vecRanks.get(row.id) ?? null;
        const coveredValue = productionOwl && owlRes ? owlRes.scores[index]!.covMax : covered.coverage.get(row.id) ?? null;
        const wordRank = profile.wordSignal === 'coverage' ? coverageRanks?.get(row.id) ?? null : ftsRank;
        const effConf = effectiveConfidence(entry.confidence), statusMult = statusMultiplier(entry.epistemic_status as EpistemicStatus);
        const typeBoost = TYPE_BOOSTS[entry.type as keyof typeof TYPE_BOOSTS] ?? 1;
        const base = scoreExperiment(profile, { wordRank, vecRank, rawBm25: evidence.bm25.get(row.id) ?? null, cosine, coverage: coveredValue },
          { typeBoost, effectiveConfidence: effConf, statusMultiplier: statusMult });
        const f = fused?.rows[index];
        const score = owlRes ? { ...base, final: owlRes.shown[index]!, cc: undefined } : f ? { ...base, final: f.final, cc: undefined } : base;
        return { row, entry, cosine, keyword, trigger, ftsRank, vecRank, wordRank, covered: coveredValue, score, effConf, statusMult, typeBoost, admitted, index };
      }
      // CP-stm-114 OWL: the order is OWL's own (S then evidenceTie; the exact route's group, W, entry ID).
      const byIndex = owlRes ? new Map(all.map(value => [value.index, value])) : null;
      const scored = owlRes ? owlRes.order.map(i => byIndex!.get(i)!)
        : all.filter(value => value.admitted).sort((a, b) => b.score.final - a.score.final || evidenceTie(a.row, b.row));
      const top = scored.slice(offset, offset + maxResults); // CP-stm-099: the page; only it is hydrated
      // CP-stm-114 lane test seam: after this page; never a page row and never a row of an earlier page.
      const lane = fusion?.lane && fusedInputs && fused
        ? selectLane(fusion.lane, fusedInputs, fused.rows.map(r => r.admitted), new Set(scored.slice(0, offset + maxResults).map(v => v.index)),
          (a, b) => evidenceTie(stored[a]!, stored[b]!), fusion.lanePooledNulls)
        : null;
      if (OWL_PROFILE.on) pt = owlLap('b2c.order', pt);
      // CP-stm-114 OWL outputs: page windows (3.6) and lane rows (single project: the lane; cross-project: all holders).
      let owlOut: OwlSinkOut | null = null;
      let parentRows: Map<string, OwlLaneParent> | undefined;
      if (owl && owlRes && owlInputs) {
        const R = owlRes, I = owlInputs;
        const laneSource = owl.pooled ? R.laneCandidates : R.lane;
        const laneBody = owlLaneContent ? owlContents(db, laneSource.map(c => stored[c.index]!.id)) : null;
        const laneRows = laneSource.map(c => {
          const t = I[c.index]!.text, span = owlLaneSpan(I[c.index]!.model, c);
          const content = laneBody ? laneBody.get(stored[c.index]!.id) ?? '' : t.content;
          return { entry_id: t.entry_id, project_id: projectId, title: t.title, summary: t.summary, modified_at: I[c.index]!.modifiedAt,
            start: span.start, end: span.end, text: content.slice(span.start, span.end), lambda: c.Lambda, z_tilde: c.zTilde, z_r: c.zR, z_l: c.zL,
            cos_eff: c.cosEff, best_piece: c.best, pieces: c.n };
        });
        const pageWindows = R.order.slice(0, offset + maxResults).flatMap(i => {
          const s = R.scores[i]!, span = owlWindowSpan(I[i]!.model, { cov: s.covMax, kind: s.kind, piece: s.piece });
          return span ? [{ entry_id: I[i]!.text.entry_id, project_id: projectId, kind: s.kind, piece: s.piece, start: span.start, end: span.end }] : [];
        });
        owlOut = { exact: R.exact, page_windows: pageWindows, lane: laneRows, lane_size: owl.pooled ? 0 : owlLaneSize(maxResults), N: R.state.N, nulls: R.state.nulls,
          counts: { ...R.counts, replay_lead_only: contentChangedLeadOnly, idf_population: owlPopN,
            ...(productionOwl ? { span_refused: owlSpanRefused } : {}) } };
        if (options?.page && laneSource.length) {
          // A federated winner is among this home's first depth+s holders: at most depth
          // can be excluded by the merged ranked prefix. Keep no other full parent bodies/facts.
          // The dispatcher asks each home for depth=offset+page at offset 0; using ceil(depth/5)
          // is an upper bound on the final lane width, including later pages.
          const capture = laneSource.slice(0, owl.pooled ? offset + maxResults + owlLaneSize(maxResults) : laneSource.length);
          const facts = new Map<string, EntryPresentationFacts>();
          if (replay) for (const c of capture) { const row = stored[c.index]!; facts.set(row.entry_id, presentationFactsOf(row.compact_summary, row.metadata)); }
          else readPresentationFacts(db, capture.map(c => stored[c.index]!.entry_id), facts);
          const bodyOf = (c: (typeof capture)[number]) => laneBody ? laneBody.get(stored[c.index]!.id) ?? '' : I[c.index]!.text.content;
          addCitedCurrencyFacts(db, capture.map(c => ({ entry_id: stored[c.index]!.entry_id, content: bodyOf(c) })), facts, replay, pageMemo);
          parentRows = new Map(capture.map(c => {
            const row = stored[c.index]!, text = I[c.index]!.text;
            const parent = withResultLabels({ entry_id: row.entry_id, type: row.type as EntryType, section: row.section,
              title: text.title, content: bodyOf(c), score: c.Lambda, project_id: projectId, confidence: row.confidence,
              ...resultLifecycle(db, row.entry_id, row.epistemic_status, row.invalid_at, row.id, pageMemo?.successor),
              staleness_days: computeStaleness(row.modified_at) }, row.epistemic_status, row.invalid_at, row.injection_priority);
            return [row.entry_id, { row: parent, facts: facts.get(row.entry_id) ?? presentationFactsOf(null, null),
              state: { epistemic_status: row.epistemic_status, invalid_at: row.invalid_at } }];
          }));
        }
      }
      if (OWL_PROFILE.on) pt = owlLap('owl.out', pt);
      // Page hydration by physical id, emitted in ranked order (narrow rows carry no body).
      const bodies = new Map<number, { title: string | null; content: string }>();
      if (replay) for (const { row } of top) bodies.set(row.id, { title: row.title, content: row.content });
      else if (top.length) {
        for (const body of db.query<{ id: number; title: string | null; content: string }, [string]>(
          'SELECT id, title, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))',
        ).all(JSON.stringify(top.map(({ row }) => row.id)))) {
          if (bodies.has(body.id)) throw new Error(`CP087 page hydration: duplicate row ${body.id}`);
          bodies.set(body.id, { title: body.title, content: body.content });
        }
      }
      // CP-stm-099: the page's summaries, in this same snapshot (replay rows carry their own columns).
      if (options?.presentation) {
        if (replay) for (const { row } of top) options.presentation.set(row.entry_id, presentationFactsOf(row.compact_summary, row.metadata));
        else readPresentationFacts(db, top.map(({ row }) => row.entry_id), options.presentation);
        addCitedCurrencyFacts(db, top.map(({ row }) => ({ entry_id: row.entry_id, content: bodies.get(row.id)?.content })),
          options.presentation, replay, pageMemo); // CP-stm-100 C-R2
      }
      const resultDelivery = new Map<string, DeliveredEntryState>();
      const results: SearchResult[] = top.map(({ row, cosine, keyword, trigger, score, effConf, statusMult, typeBoost }) => {
        const body = bodies.get(row.id);
        if (!body) throw new Error(`CP087 page hydration: row ${row.id} missing`);
        resultDelivery.set(row.entry_id, { epistemic_status: row.epistemic_status, invalid_at: row.invalid_at });
        const result: SearchResult = { entry_id: row.entry_id, type: row.type as EntryType, section: row.section, title: body.title,
          content: body.content, score: score.final, highlight: generateHighlight(body.content, query), project_id: projectId,
          confidence: row.confidence, ...resultLifecycle(db, row.entry_id, row.epistemic_status, row.invalid_at, row.id, pageMemo?.successor),
          staleness_days: computeStaleness(row.modified_at) };
        if (input.include_scoring) result.scoring_breakdown = {
          semantic_similarity: cosine, keyword_match: keyword, trigger_match: trigger,
          // Do not relabel coverage credit as an FTS contribution. Its applied credit is in the internal trace.
          fts_contribution: profile.ordering === 'cc' || profile.wordSignal === 'coverage' ? null : score.word_credit,
          vector_contribution: profile.ordering === 'cc' ? null : score.meaning_credit,
          importance_score_contribution: profile.ordering === 'cc' ? null : 0,
          confidence_multiplier: effConf, status_multiplier: statusMult, type_boost: typeBoost,
          phase_boost: profile.ordering === 'cc' ? null : 1,
          content_gate: null, project_multiplier: 1, final_score: score.final, ...(score.cc ? { cc: score.cc } : {}),
        };
        // A1: the stored row's labels, appended after every other key.
        return withResultLabels(result, row.epistemic_status, row.invalid_at, row.injection_priority);
      });
      if (OWL_PROFILE.on) pt = owlLap('b2c.page', pt);
      progress.complete = progress.meaning === 'complete' || progress.meaning === 'empty_population' || progress.meaning === 'no_vectors';
      if (!progress.complete) progress.degraded_reason = `meaning: ${progress.meaning}`;
      const output: SearchOutput = { results, total_matches: scored.length, ...queryLossFields(queryResult),
        ...(plan?.metadataUnavailable ? { space_metadata_unavailable: plan.metadataUnavailable } : {}) };
      const appliedRegime = plan ? productionOwl && !owlMeaning ? 'owl-words' as const : plan.regime : undefined;
      if (options?.page && appliedRegime) options.page.regime = appliedRegime;
      const observation: SearchTargetObservation = {
        family: productionOwl ? 'owl' : 'b2c', ...(appliedRegime ? { regime: appliedRegime } : {}),
        ...((plan?.regimeReason ?? stateSearchRegimeReason(queryResult)) ? {
          regime_reason: plan?.regimeReason ?? stateSearchRegimeReason(queryResult) } : {}),
        path: replay ? 'replay' : productionOwl && activeCorpus.value ? 'owl-corpus' : covered.path,
        fallback: null, coverage_store: productionOwl ? activeCorpus.value ? 'owl-corpus' : 'owl-uncached' : store,
        // The retired B2c coverage work did not run; do not report its placeholder zeroes as measurements.
        tokenized_rows: productionOwl ? null : covered.tokenizedRows, pending_rows: productionOwl ? null : covered.pendingRows,
        tokenize_ms: productionOwl ? null : covered.tokenizeMs,
        total_matches: scored.length,
        ...(productionOwl && owlRes ? { owl: { exact: owlRes.exact, space: productionOwl.spaceId, meaning: owlMeaning, span_refused: owlSpanRefused } } : {}),
        page: top.map((value, index) => ({ entry_id: value.row.entry_id, rank: offset + index + 1, final_score: value.score.final,
          cosine: value.cosine, coverage: value.covered, word_rank: productionOwl ? null : value.ftsRank, meaning_rank: value.vecRank,
          physical_word: value.keyword, physical_vector: evidence.physicalVectors ? evidence.physicalVectors.has(value.row.id) : null,
          trigger: value.trigger, ...(productionOwl && owlRes ? { owl_window: { kind: owlRes.scores[value.index]!.kind, piece: owlRes.scores[value.index]!.piece } } : {}) })),
      };
      if (!tuning?.trace) return { output, delivery: resultDelivery, observation,
        ...(owlOut ? { owl: owlOut, laneParents: parentRows } : {}) };
      const order = new Map(scored.map((value, index) => [value.row.id, index + 1]));
      countReplayContentChanges(replay, stored.map(row => row.entry_id));
      const trace: SearchTrace = { max_results: maxResults, list_depth: 0, as_of: replay?.requestedAsOf ?? null,
        reconstruction: replay?.trace ?? null, semantic_arm_operational: queryEmbedding !== null && evidence.cosines.size > 0,
        excluded_invalid_vector_count: input.include_archived ? 0 : null, gathering: { ...progress },
        ...(fused && fusion ? { fusion: { profile: fusion.profile.id, rule: fusion.profile.rule ?? 'fused', space: fusion.vectors?.space ?? null,
          nulls: fused.nulls, fallback: fused.fallback, pieces_lead_only_content_changed: contentChangedLeadOnly } } : {}),
        ...(lane && fusion?.lane ? { lane: { profile: fusion.lane.profile.id, s: fusion.lane.s, theta: fusion.lane.theta, shown: lane.shown,
          max_coverage: lane.maxCoverage, nulls: lane.scores?.nulls ?? null,
          rows: lane.rows.map((i, k) => { const r = lane.scores!.rows[i]!;
            return { entry_id: stored[i]!.entry_id, lane_rank: k + 1, final: r.final, z: r.meaningZ, cos_eff: r.cosEff,
              piece_index: r.meaning.pieceIndex, piece_count: r.meaning.pieceCount }; }) } } : {}),
        ...(owlRes && owlOut && owl ? { owl: { params: owl.params, space: owl.production?.spaceId ?? owl.vectors?.space ?? null, meaning: owlMeaning, nulls: owlRes.state.nulls,
          mu_l: owlRes.state.muL, sigma_l: owlRes.state.sigmaL, N: owlRes.state.N, z_star: owlRes.state.zStarN, terms: owlTerms, idf_population: owlPopN,
          exact: owlRes.exact, pooled: !!owl.pooled, lane: owlOut.lane, counts: owlOut.counts, cache: { hits: OWL_CACHE.hits, misses: OWL_CACHE.misses } } } : {}),
        candidates: all.map(value => {
          const { row, entry, cosine, keyword, trigger, ftsRank, vecRank, wordRank, covered: coveredValue, score, effConf, statusMult, typeBoost, admitted, index } = value;
          const f = fused?.rows[index];
          return { entry_id: row.entry_id, raw_bm25: evidence.bm25.get(row.id) ?? null,
            importance_score: null, estimated_tokens: row.estimated_tokens, type: entry.type as EntryType,
            epistemic_status: entry.epistemic_status as EpistemicStatus, confidence: entry.confidence,
            section: entry.section, tags: entry.tags, triggers: entry.triggers, subject_type: entry.subject_type,
            subject_id: entry.subject_id, actor_id: entry.actor_id, modified_at: row.modified_at,
            source: [...(keyword ? ['keyword' as const] : []), ...(evidence.physicalVectors?.has(row.id) ? ['vector' as const] : []),
              ...(trigger ? ['trigger' as const] : [])], has_vector: evidence.physicalVectors?.has(row.id) ?? null,
            fts_rank: ftsRank, vec_rank: vecRank, importance_rank: null, semantic_similarity: cosine,
            in_keyword_list: keyword, keyword_match: keyword, trigger_match: trigger, admitted,
            confidence_multiplier: effConf, status_multiplier: statusMult, type_boost: typeBoost,
            phase_boost: profile.ordering === 'cc' ? null : 1, project_multiplier: 1,
            final_score: admitted ? score.final : null, final_rank: order.get(row.id) ?? null,
            evidence: { physical_word_match: keyword, physical_vector: evidence.physicalVectors?.has(row.id) ?? null,
              word_signal: profile.wordSignal, word_rank: wordRank, coverage: coveredValue, coverage_rank: coverageRanks?.get(row.id) ?? null,
              word_credit: score.word_credit, meaning_credit: score.meaning_credit, match_score: score.match_score, preference_product: score.preference_product },
            ...(score.cc ? { cc: admitted ? score.cc : null } : {}),
            ...(f ? { fusion: { z: f.meaningZ, cos_eff: f.cosEff, source: f.meaning.source, piece_index: f.meaning.pieceIndex,
              piece_count: f.meaning.pieceCount, word: f.word, content_changed: !!replay?.contentChanged.has(row.entry_id) } } : {}),
            ...(owlRes ? (() => { const o = owlRes!.scores[index]!;
              return { owl: { W: o.W, cov: o.covMax, window: o.kind, piece: o.piece, z_raw: o.zRaw, z0: o.z0, lnpi: o.lnpi, P: o.P, S: o.S,
                via: [...(o.viaLead ? ['lead'] : []), ...(o.viaKeyword ? ['keyword'] : []), ...(o.viaTrigger ? ['trigger'] : []), ...(o.viaHeader ? ['header'] : [])],
                exact_group: owlRes!.groups ? owlRes!.groups[index]! : null } }; })() : {}),
          };
        }) };
      return { output, trace, delivery: resultDelivery, observation,
        ...(owlOut ? { owl: owlOut, laneParents: parentRows } : {}) };
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    samsDebug.warn('search', 'CP087 exhaustive gather failed; using L1', { reason });
    return l1(reason);
  } finally {
    activeCorpus.value?.finish();
  }
  // CP-stm-120 M2: the pass's corpus use, read after finish() (an L1 fallback reports none: it ranked without the corpus).
  if (activeCorpus.value && evaluated.observation.path === 'owl-corpus') evaluated.observation.owl_corpus = activeCorpus.value.telemetry();
  else if (evaluated.observation.coverage_store === 'owl-uncached') evaluated.observation.owl_corpus = { state: 'uncached' };
  if (evaluated.trace) tuning?.trace?.(evaluated.trace);
  if (delivery) for (const [id, state] of evaluated.delivery) delivery.set(id, state);
  // CP-083 reported mode: what this project's evaluated pass actually executed (healthy-empty is success, not failure).
  if (sanitized) options?.outcomes?.set('keyword', true);
  if (evaluated.observation.owl?.meaning ?? (queryEmbedding !== null)) options?.outcomes?.set('meaning', true);
  options?.outcomes?.set('trigger', true);
  options?.observe?.(evaluated.observation);
  // Publish no OWL part from a failed pass. In particular a per-home L1 fallback
  // cannot leave candidates beside healthy homes' OWL parts in the federation merge.
  if (evaluated.owl) {
    if (options?.page) {
      options.page.owl = evaluated.owl;
      options.page.laneParents = new Map([[projectId, evaluated.laneParents ?? new Map()]]);
    }
    tuning?.owl?.sink?.(evaluated.owl);
  }
  return evaluated.output;
}

/** C5's fields describe the stored row, not the hook's call-time scoring projection. `reads` (CP-114 I1): see SuccessorReads. */
function resultLifecycle(
  db: Database, entryId: string, status: string, invalidAt: string | null, rowid?: number, reads?: SuccessorReads,
): Pick<SearchResult, 'epistemic_status' | 'invalid_at' | 'superseded_by'> {
  const fields: Pick<SearchResult, 'epistemic_status' | 'invalid_at' | 'superseded_by'> = {
    epistemic_status: status as EpistemicStatus,
  };
  if (invalidAt === null) return fields;
  fields.invalid_at = invalidAt;
  // The replacement pointer is best-effort: a failure resolving it (a federated database of an older schema, a
  // locked database) costs this one field, never the row, its status or its invalid_at.
  try {
    const id = rowid ?? db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)?.id;
    const successor = id === undefined ? null : findLatestSearchSuccessor(db, id, reads);
    if (successor !== null) fields.superseded_by = successor;
  } catch {
    // superseded_by stays absent for this row.
  }
  return fields;
}

/** One whole-query physical endpoint, eligible as an archived address, with no fan-out. */
function exactIdSearch(
  db: Database, endpointId: string, input: SearchInput, projectId: string, projectUuid: string,
  federationDb: Database | null | undefined, delivery: Map<string, DeliveredEntryState> | undefined,
  replay: SearchReplay | undefined, tuning: Partial<SearchTuning> | undefined,
  presentation?: Map<string, EntryPresentationFacts>,
): SearchOutput | null {
  const endpoint = resolveActiveStateEndpoint(db, endpointId, federationDb);
  if (!endpoint) return null;
  let remoteDb: Database | undefined;
  let home = db;
  let homeId = projectId;
  try {
    if (endpoint.project_id !== null) {
      if (!input.cross_project || !federationDb) return null;
      const project = resolveRemoteProjects(federationDb, projectUuid, input, db, projectId)
        .find(row => row.id === endpoint.project_id);
      if (!project) return null;
      const path = join(project.path, project.db_relative);
      admitDatabaseFrom(federationDb, path);
      remoteDb = new SearchLeaseDatabase(path, { readonly: true });
      bindSearchCaches(federationDb, remoteDb);
      remoteDb.exec('PRAGMA busy_timeout = 2000');
      home = remoteDb;
      homeId = project.id;
      replay = createSearchReplay(home, tuning, federationDb);
    }
    const row = home.query<EntryRow, [string]>('SELECT * FROM state_entries WHERE entry_id = ?').get(endpoint.entry_id);
    if (!row || !passesFilters(row, { ...input, include_archived: true }, replay)) return null;
    const result: SearchResult = {
      entry_id: row.entry_id, type: row.type as EntryType, section: row.section, title: row.title,
      content: row.content, highlight: generateHighlight(row.content, input.query!), score: 1,
      project_id: homeId, confidence: row.confidence, staleness_days: computeStaleness(row.modified_at),
      ...resultLifecycle(home, row.entry_id, row.epistemic_status, row.invalid_at, row.id),
    };
    if (tuning?.trace) {
      countReplayContentChanges(replay, [row.entry_id]);
      tuning.trace({ max_results: input.max_results ?? 10, list_depth: 0, as_of: replay?.requestedAsOf ?? null,
        reconstruction: replay?.trace ?? null, semantic_arm_operational: false,
        excluded_invalid_vector_count: null, candidates: [] });
    }
    if (endpoint.project_id === null) delivery?.set(row.entry_id, { epistemic_status: row.epistemic_status, invalid_at: row.invalid_at });
    presentation?.set(row.entry_id, presentationFactsOf(row.compact_summary, row.metadata)); // CP-stm-099
    addCitedCurrencyFacts(home, [row], presentation, replay); // CP-stm-100 C-R2: in the entry's home database
    return { results: [withResultLabels(result, row.epistemic_status, row.invalid_at, row.injection_priority)], total_matches: 1 };
  } catch (err) {
    // The constructor can fail before remoteDb is assigned. Endpoint identity, not
    // successful handle creation, distinguishes a remote fallthrough from a local error.
    if (endpoint.project_id === null) throw err;
    samsDebug.warn('search', 'ID endpoint unavailable', { error: err instanceof Error ? err.message : String(err) });
    return null;
  } finally {
    remoteDb?.close();
  }
}

/** C3b: exhaustive eligible phrase matching, independent of the importance top-D budget. */
function triggerSourceSearch(db: Database, filter: EntryFilterSql, query: string, replay?: SearchReplay): EntryRow[] {
  const rows = db.query<EntryRow, (string | number)[]>(`
    SELECT se.* FROM state_entries se WHERE ${filter.predicates}
      ${replay ? '' : "AND se.triggers IS NOT NULL AND se.triggers != ''"}
  `).all(...filter.params);
  return rows.filter(row => activeReplayType(row, replay) && hasTriggerMatch(projectedEntry(row, replay).triggers, query));
}

function createSearchReplay(db: Database, tuning: Partial<SearchTuning> | undefined, federationDb?: Database | null): SearchReplay | undefined {
  if (tuning?.asOf === undefined) return undefined;
  const unresolved: string[] = [];
  const expected = (tuning.expectedEntryIds ?? []).flatMap(id => {
    const endpoint = resolveActiveStateEndpoint(db, id, federationDb);
    if (!endpoint) unresolved.push(id);
    return endpoint?.project_id === null ? [endpoint.entry_id] : [];
  });
  const replay = buildSearchReplay(db, toSqliteUtcBound(tuning.asOf, 'lower', 'asOf'), tuning.asOf, expected);
  replay.trace.expected_entry_ids_unresolved = [...new Set(unresolved)].sort();
  return replay;
}

/** Never use ?? here: existence of the projection, including a NULL value, governs. */
function projectedEntry<T extends { entry_id: string }>(entry: T, replay?: SearchReplay): T {
  const p = replay?.byEntryId.get(entry.entry_id);
  return p ? { ...entry, ...Object.fromEntries(SEARCH_PROJECTED_FIELDS.map(field => [field, p[field]])) } as T : entry;
}

function activeReplayType(row: { entry_id: string; type: string }, replay?: SearchReplay): boolean {
  const type = replay ? replay.byEntryId.get(row.entry_id)?.type : row.type;
  return typeof type === 'string' && isActiveEntryType(type);
}

/** The diagnostic has no request metadata predicates, list budget, or final-order dependence. */
function detectReplayUncertainty(
  db: Database, replay: SearchReplay, sanitizedQuery: string, query: string, queryEmbedding: Float32Array | null,
): void {
  const uncertain = [...replay.projections].filter(([, p]) => p.uncertain_status || p.uncertain_confidence || p.uncertain_existence || p.uncertain_validity);
  if (!uncertain.length) return;
  const ids = JSON.stringify(uncertain.map(([id]) => id));
  const matched = new Set<string>(uncertain.filter(([, p]) => replay.expectedEntryIds.has(p.entry_id)).map(([, p]) => p.entry_id));
  if (sanitizedQuery) {
    const rows = db.query<{ entry_id: string }, [string, string]>(`
      SELECT se.entry_id FROM state_entries_fts fts JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ? AND se.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
    `).all(sanitizedQuery, ids);
    for (const row of rows) matched.add(row.entry_id);
  }
  for (const [, p] of uncertain) if (hasTriggerMatch(p.triggers, query)) matched.add(p.entry_id);
  if (queryEmbedding) {
    const vectorRows = vec0Search(db, queryEmbedding, Math.min(uncertain.length, VEC0_MAX_K), true,
      { predicates: 'se.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))', params: [ids], hasRequestFilter: true, diagnosticOnly: true }).results;
    for (const [id, data] of vectorRows) {
      if (1 - data.distance * data.distance / 2 >= RELEVANCE_GATEKEEPER_THRESHOLD) {
        matched.add(replay.projections.get(id)!.entry_id);
      }
    }
  }
  replay.trace.reconstruction_limited_entry_ids = [...matched].sort();
  replay.trace.reconstruction_limited = matched.size > 0;
}

function countReplayContentChanges(replay: SearchReplay | undefined, pool: string[]): void {
  if (!replay) return;
  const changed = [...new Set(pool)].filter(id => replay.contentChanged.has(id)).sort();
  replay.trace.content_changed_after_as_of_entry_ids = changed;
  replay.trace.content_changed_after_as_of_count = changed.length;
  const indexChanged = [...new Set(pool)].filter(id => replay.keywordIndexChanged.has(id)).sort();
  replay.trace.keyword_index_changed_after_as_of_entry_ids = indexChanged;
  replay.trace.keyword_index_changed_after_as_of_count = indexChanged.length;
}

/** Whole-call rule/residual accounting includes the remote homes actually searched. */
function mergeReplayDiagnostics(aggregate: SearchReconstructionTrace, remote: SearchReconstructionTrace): void {
  aggregate.entries_created_by_as_of += remote.entries_created_by_as_of;
  for (const key of Object.keys(aggregate.rule_counts) as Array<keyof typeof aggregate.rule_counts>) aggregate.rule_counts[key] += remote.rule_counts[key];
  aggregate.rule3_history_changes += remote.rule3_history_changes;
  aggregate.uncertain_entries.push(...remote.uncertain_entries);
  aggregate.reconstruction_limited_entry_ids = [...new Set([...aggregate.reconstruction_limited_entry_ids, ...remote.reconstruction_limited_entry_ids])].sort();
  aggregate.reconstruction_limited ||= remote.reconstruction_limited;
  aggregate.content_changed_after_as_of_entry_ids = [...new Set([...aggregate.content_changed_after_as_of_entry_ids, ...remote.content_changed_after_as_of_entry_ids])].sort();
  aggregate.content_changed_after_as_of_count = aggregate.content_changed_after_as_of_entry_ids.length;
  aggregate.keyword_index_changed_after_as_of_entry_ids = [...new Set([...aggregate.keyword_index_changed_after_as_of_entry_ids, ...remote.keyword_index_changed_after_as_of_entry_ids])].sort();
  aggregate.keyword_index_changed_after_as_of_count = aggregate.keyword_index_changed_after_as_of_entry_ids.length;
  aggregate.expected_entry_ids_unresolved = [...new Set([...aggregate.expected_entry_ids_unresolved, ...remote.expected_entry_ids_unresolved])].sort();
}

// ─── CP-012: Metadata-Only Search (query-omitted mode) ──────────

/** Row shape for metadata-only search */
interface MetadataRow {
  id: number;
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  confidence: number;
  epistemic_status: string;
  foundational: number;
  tags: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  estimated_tokens: number | null;
  invalid_at: string | null;
  injection_priority: string | null;
  /** CP-stm-099: read with the content, for the search presenter. */
  compact_summary: string | null;
  metadata: string | null;
}

/**
 * Metadata-only search path (CP-012.01).
 * When query is omitted: skip FTS5, vector and RRF.
 * Apply metadata filters, return entries ordered by modified_at DESC.
 * Response uses same top-level structure but search-specific fields
 * (score, highlight, scoring_breakdown) are ABSENT.
 */
function metadataOnlySearch(
  db: Database,
  input: SearchInput,
  maxResults: number,
  projectId: string,
  delivery?: Map<string, DeliveredEntryState>, // CP-stm-078: passed by the local call only
  replay?: SearchReplay,
  sortKeys?: Map<string, string>,
  offset = 0, // CP-stm-099: list position of the page's first row
  presentation?: Map<string, EntryPresentationFacts>,
): SearchOutput {
  // The same active/validity/request predicates govern the count and returned rows.
  const filter = entryFilterSql(input, replay);
  const whereClause = `WHERE ${filter.predicates}`;
  const params = filter.params;

  // Count total matches
  const countRow = db.query<{ cnt: number }, (string | number)[]>(
    `SELECT COUNT(*) as cnt FROM state_entries se ${whereClause}`
  ).get(...params);
  const totalMatches = countRow?.cnt ?? 0;

  // Get entries with deterministic tie-breaking (HM-03-012)
  const entries = db.query<MetadataRow, (string | number)[]>(
    `SELECT se.id, se.entry_id, se.type, se.section, se.title, se.content,
            se.confidence, se.epistemic_status, se.foundational,
            se.tags, se.modified_at, se.subject_type, se.subject_id,
            se.estimated_tokens, se.invalid_at, se.injection_priority,
            se.compact_summary, se.metadata
     FROM state_entries se ${whereClause}
     ORDER BY se.modified_at DESC, se.entry_id ASC
     LIMIT ? OFFSET ?`
  ).all(...params, maxResults, offset);

  // Build results — score, highlight, scoring_breakdown ABSENT (not null)
  // CP-070 B-04: runtime narrowing of the DB-derived type, in addition to the SQL predicate.
  const active = entries.filter(entry => activeReplayType(entry, replay));
  for (const entry of active) sortKeys?.set(entry.entry_id, entry.modified_at);
  for (const entry of active) presentation?.set(entry.entry_id, presentationFactsOf(entry.compact_summary, entry.metadata)); // CP-stm-099
  addCitedCurrencyFacts(db, active, presentation, replay); // CP-stm-100 C-R2
  if (delivery) {
    for (const entry of active) delivery.set(entry.entry_id, { epistemic_status: entry.epistemic_status, invalid_at: entry.invalid_at });
  }
  const results: SearchResult[] = active.map(entry => withResultLabels({
    entry_id: entry.entry_id,
    type: entry.type as EntryType,
    section: entry.section,
    title: entry.title,
    content: entry.content,
    project_id: projectId,
    confidence: entry.confidence,
    ...resultLifecycle(db, entry.entry_id, entry.epistemic_status, entry.invalid_at, entry.id),
    staleness_days: computeStaleness(entry.modified_at),
    // score, highlight, scoring_breakdown intentionally absent per CP-012
  } as SearchResult, entry.epistemic_status, entry.invalid_at, entry.injection_priority));

  return {
    results,
    total_matches: totalMatches,
  };
}

/**
 * SQL eligibility over `state_entries se`, shared by all local/remote entry-search SQL arms
 * (CP-stm-080 C13; CP-stm-082 B1/B2). `predicates` joins, in this order: the active-type
 * rule (CP-070 B-04), validity unless include_archived, then each request metadata filter;
 * `params` binds them in the same order. `hasRequestFilter` is true when the request adds any
 * metadata filter — include_archived alone is baseline eligibility, not a request filter.
 * passesFilters remains the runtime boundary after fusion.
 */
export interface EntryFilterSql {
  predicates: string;
  params: (string | number)[];
  hasRequestFilter: boolean;
  replay?: SearchReplay;
  diagnosticOnly?: boolean;
}

/** Exported for `sams_links` gaps (CP-stm-128 C9), which scopes by the same filters. */
export function entryFilterSql(input: SearchInput, replay?: SearchReplay): EntryFilterSql {
  if (replay) {
    // Every supported field is projected BEFORE every bounded arm. One JSON ID-set binding
    // shares the runtime predicate exactly, including nullable values and historical type.
    const allowed = [...replay.projections].filter(([, p]) => passesFilters(p as unknown as EntryRow, input, replay)).map(([id]) => id);
    return { predicates: 'se.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))',
      params: [JSON.stringify(allowed)], hasRequestFilter: true, replay };
  }
  const conditions: string[] = [`se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`];
  const params: (string | number)[] = [];
  if (!input.include_archived) {
    conditions.push('se.invalid_at IS NULL');
  }
  const baselineCount = conditions.length;

  if (input.type) {
    conditions.push('se.type = ?');
    params.push(input.type);
  }
  if (input.section) {
    // Exact or literal slash-descendant, case-sensitive just like String.startsWith.
    // instr avoids LIKE's case folding and treats percent/underscore as ordinary characters.
    conditions.push("(se.section = ? COLLATE BINARY OR instr(se.section, ? || '/') = 1)");
    params.push(input.section, input.section);
  }
  if (input.since) {
    conditions.push('se.modified_at >= ?');
    params.push(input.since);
  }
  if (input.epistemic_status && input.epistemic_status.length > 0) {
    const placeholders = input.epistemic_status.map(() => '?').join(',');
    conditions.push(`se.epistemic_status IN (${placeholders})`);
    params.push(...input.epistemic_status);
  }
  if (input.subject_type) {
    conditions.push('se.subject_type = ?');
    params.push(input.subject_type);
  }
  if (input.subject_id) {
    conditions.push('se.subject_id = ?');
    params.push(input.subject_id);
  }
  // CP-012: New filter parameters in FTS5 pre-filter
  if (input.actor_type) {
    conditions.push('se.actor_type = ?');
    params.push(input.actor_type);
  }
  if (input.actor_id) {
    conditions.push('se.actor_id = ?');
    params.push(input.actor_id);
  }
  if (input.confidence_min !== undefined && input.confidence_min !== null) {
    conditions.push('se.confidence >= ?');
    params.push(input.confidence_min);
  }
  if (input.tags && input.tags.length > 0) {
    const tagPlaceholders = input.tags.map(() => '?').join(',');
    // Nested CASE guards throwing JSON functions (AND order is not an evaluation guarantee).
    // json_valid without flags accepts strict JSON, matching JSON.parse rather than JSON5.
    conditions.push(`CASE WHEN json_valid(se.tags) THEN
      CASE WHEN json_type(se.tags) = 'array' THEN
        (SELECT COUNT(DISTINCT j.value) FROM json_each(se.tags) j
         WHERE j.type = 'text' AND j.value IN (${tagPlaceholders}))
      ELSE 0 END ELSE 0 END = ?`);
    params.push(...input.tags, input.tags.length);
  }

  return {
    predicates: conditions.join(' AND '),
    params,
    hasRequestFilter: conditions.length > baselineCount,
  };
}

/** Adapt only our fixed helper fragment, never the CTE or user text, to its named bindings. */
function namedEntryFilterSql(filter: EntryFilterSql): { predicates: string; params: Record<string, string | number> } {
  let index = 0;
  const params: Record<string, string | number> = {};
  const predicates = filter.predicates.replace(/\?/g, () => {
    const name = `$imp_filter_${index}`;
    params[name] = filter.params[index++];
    return name;
  });
  return { predicates, params };
}

/**
 * FTS5 keyword search with field-weighted BM25 (§5.2 step 1).
 */
function fts5Search(
  db: Database,
  sanitizedQuery: string,
  limit: number,
  filter: EntryFilterSql,
  outcomes?: SearchListOutcomes<StateList>,
): FTSRow[] {
  if (!sanitizedQuery) return [];

  try {
    // CP-070 B-04: keep retired rows out of the keyword candidate set. Each search arm
    // excludes them before ranking; passesFilters repeats the runtime boundary on fusion.
    // FTS5 query with BM25 weights: title:5.0, content:1.0, section:2.0, tags:3.0, triggers:4.0
    const sql = `
      SELECT fts.rowid AS rowid,
             bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS raw_bm25
      FROM state_entries_fts fts
      JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ?
        AND ${filter.predicates}
      ORDER BY raw_bm25
      LIMIT ?
    `;

    const params: (string | number)[] = [sanitizedQuery, ...filter.params, limit];
    const rows = db.query<FTSRow, (string | number)[]>(sql).all(...params);
    outcomes?.set('keyword', true);
    return rows;
  } catch (err) {
    outcomes?.set('keyword', false);
    // FTS5 can throw on malformed queries despite sanitization — graceful degradation
    samsDebug.warn('search', 'FTS5 search error', { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * vec0 semantic search (§5.2 step 2).
 * Returns Map<rowid, {rank, distance}> for RRF fusion.
 * Every request takes its nearest rows among entries passing the shared eligibility clause,
 * k = min(M, 4096). Excluded-vector growth never consumes the KNN allowance (CP-stm-082 B5).
 * The invalidated-vector population is a separate diagnostic, not a budget or eligibility input.
 */
function vec0Search(
  db: Database,
  queryEmbedding: Float32Array,
  limit: number,
  includeArchived: boolean,
  filter: EntryFilterSql,
  outcomes?: SearchListOutcomes<StateList>,
  querySpace?: VectorSpace | null,
): { results: Map<number, { rank: number; distance: number }>; excludedInvalidVectorCount: number | null } {
  const results = new Map<number, { rank: number; distance: number }>();
  let excludedInvalidVectorCount: number | null = includeArchived ? 0 : null;

  if (!includeArchived && !filter.hasRequestFilter) {
    try {
      // Preserve the trace population, independent of geometry and trace enablement.
      // A count failure must not disable a working semantic arm.
      // CROSS JOIN keeps vec0 as the outer scan, not one vec0 lookup per invalidated row.
      const count = db.query<{ count: number }, []>(
        `SELECT COUNT(*) AS count FROM vec_state_entries vse
         CROSS JOIN state_entries se ON se.id = vse.rowid
         WHERE se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST}) AND se.invalid_at IS NOT NULL`
      ).get();
      if (!count) throw new Error('Vector exclusion diagnostic unavailable');
      excludedInvalidVectorCount = count.count;
    } catch (err) {
      samsDebug.warn('search', 'Vector exclusion diagnostic unavailable', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  try {
    // Eligibility is inside the KNN for filtered and unfiltered requests alike. Always
    // rowid IN (SELECT …): sqlite-vec 0.1.9 applies a literal singleton after the cut (DD17).
    const knnK = Math.min(limit, VEC0_MAX_K);
    if (knnK < limit) {
      samsDebug.warn('search', 'vec0 KNN budget clamped to sqlite-vec limit', {
        M: limit, k: knnK, filtered: filter.hasRequestFilter,
      });
    }
    const eligible = eligibleCutSql(db, 'vec_state_entries', querySpace,
      `SELECT se.id FROM state_entries se WHERE ${filter.predicates}`, filter.params);
    const rows = db.query<VecRow & { type: string }, any[]>(
      `WITH nearest AS MATERIALIZED (
         SELECT rowid, distance
         FROM vec_state_entries
         WHERE content_embedding MATCH ?
            AND rowid IN (${eligible.sql})
           AND k = ?
       )
       SELECT nearest.rowid, nearest.distance, se.type
       FROM nearest
       JOIN state_entries se ON se.id = nearest.rowid
       ORDER BY nearest.distance
       LIMIT ?`
    ).all(queryEmbedding, ...eligible.params, knnK, limit)
      .filter(row => filter.diagnosticOnly || (filter.replay ? typeof filter.replay.projections.get(row.rowid)?.type === 'string'
        && isActiveEntryType(filter.replay.projections.get(row.rowid)!.type as string) : isActiveEntryType(row.type)));

    rows.forEach((r, idx) => {
      results.set(r.rowid, { rank: idx + 1, distance: r.distance });
    });
    outcomes?.set('meaning', true);
  } catch (err) {
    outcomes?.set('meaning', false);
    // vec0 not available — proceed without semantic search
    samsDebug.warn('search', 'vec0 search error', { error: err instanceof Error ? err.message : String(err) });
  }
  return { results, excludedInvalidVectorCount };
}

function searchPhaseBoost(tagsJson: string | null, section: string | null, phase: string | null): number {
  // Blank phases are absent; a nonblank phase is compared literally, never trimmed.
  if (phase === null || phase.trim() === '') return 1.0;
  // A corrupt tag value cannot hide an independently matching section.
  if (section === phase || section?.startsWith(phase + '/')) return 1.3;
  try {
    const tags = tagsJson ? JSON.parse(tagsJson) : [];
    if (Array.isArray(tags) && tags.includes(phase)) return 1.3;
  } catch { /* Invalid JSON has no tag match, just like buildSearchCTE's guarded branch. */ }
  return 1.0;
}

/**
 * Importance score ranking via the search-path CTE (§5.2 step 3a, §6.2).
 * importance_score = raw_base_score × phase_boost (NO confidence/status/gate)
 *
 * Applies the same metadata filters as fts5Search() so that filtered searches
 * (e.g. type='todo') get proper RRF contribution from the importance path.
 * The CTE itself is not modified — filters are applied in the wrapper SELECT.
 *
 * The wrapper joins the canonical row to share eligibility, including actor fields not
 * projected by the CTE. Its inherent current-only population and scoring remain unchanged.
 */
function importanceScoreSearch(
  db: Database,
  limit: number,
  currentSessionIndex: number,
  currentPhase: string | null,
  input: SearchInput,
  config?: SamsConfig, // CP-050: in-memory decay authority (local path)
  replay?: SearchReplay,
  outcomes?: SearchListOutcomes<StateList>,
): ImportanceRow[] {
  try {
    // CP-050: local decay authority is the threaded in-memory config (DD-L3). Absent config
    // (legacy/test) falls back to snapshot → legacy project_meta → constants.
    const decayConfig = getDecayConfig(db, config);

    const cteParams: CTEParams = {
      current_session_index: currentSessionIndex,
      current_phase: currentPhase,
      w_session: W_SESSION,
      w_calendar: W_CALENDAR,
      stability_base: STABILITY_BASE,
      stability_min: STABILITY_MIN,
      stability_max: STABILITY_MAX,
      spacing_bonus_factor: SPACING_BONUS_FACTOR,
      spacing_normalization: SPACING_NORMALIZATION,
      spacing_clamp: SPACING_CLAMP,
      rs_floor: RS_FLOOR,
      utility_decay_rate: decayConfig.utility_decay_rate,
      stability_decay_rate: decayConfig.stability_decay_rate,
      utility_prior_strength: decayConfig.utility_prior_strength,
      utility_prior_mean: decayConfig.utility_prior_mean,
    };

    // B0's importance source is inherently valid-only, even for include_archived requests.
    // Its replay analogue is valid at call time; the other arms remain archive-aware.
    const replayValidity = replay ? 'se.created_at <= $search_as_of AND (se.invalid_at IS NULL OR se.invalid_at > $search_as_of)' : undefined;
    const cteSql = buildSearchCTE(cteParams, replayValidity, replay?.stateSource);

    // Keep every scoring parameter and the CTE intact; adapt only helper-owned eligibility.
    const filter = namedEntryFilterSql(entryFilterSql(input, replay));
    const allParams: Record<string, any> = {
      $current_session_index: currentSessionIndex,
      $current_phase: currentPhase,
      $imp_limit: limit,
      // CP-050: Utility decay bind parameters for the search CTE — sourced from the threaded
      // in-memory resolvedConfig on the local path (snapshot/legacy only when config absent).
      $utility_decay_rate: decayConfig.utility_decay_rate,
      $stability_decay_rate: decayConfig.stability_decay_rate,
      $utility_prior_strength: decayConfig.utility_prior_strength,
      $utility_prior_mean: decayConfig.utility_prior_mean,
      ...filter.params,
      ...(replay ? { $search_as_of: replay.asOf } : {}),
      ...(replay?.stateSourceParams ?? {}),
    };

    // Wrap the CTE in a subquery and apply filters.
    // SQLite 3.35+ (Bun ships 3.46+) supports CTEs inside subqueries.
    // Named parameters are statement-wide, so $current_session_index etc. bind correctly.
    const sql = `
      SELECT imp.* FROM (${cteSql}) AS imp
      JOIN state_entries se ON se.entry_id = imp.entry_id
      WHERE ${filter.predicates}
      ORDER BY imp.importance_score DESC, imp.modified_at DESC, imp.entry_id ASC
      LIMIT $imp_limit
    `;

    const rows = db.query<ImportanceRow, Record<string, any>>(sql).all(allParams);
    outcomes?.set('importance', true);
    return rows;
  } catch (err) {
    outcomes?.set('importance', false);
    samsDebug.warn('search', 'Importance score search error', { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Check if entry passes the filter criteria from SearchInput.
 * Updated CP-012: includes actor_type, actor_id, confidence_min, tags filters.
 */
function passesFilters(entry: EntryRow, input: SearchInput, replay?: SearchReplay): boolean {
  if (replay) {
    if (!replay.byEntryId.has(entry.entry_id)) return false; // created after asOf
    entry = projectedEntry(entry, replay);
  }
  // CP-070 B-04: authoritative runtime narrowing of the DB-derived type, applied before any
  // FusionCandidate is constructed. The keyword and vector arms both join state_entries and
  // narrow eligibility in SQL (CP-070; CP-stm-080 C1b/C13), but every candidate, whichever arm
  // or lookup supplied it, is decided here: this — not the SQL prefilters — is the boundary.
  if (!isActiveEntryType(entry.type)) return false;

  // Temporal filter (§5.2 step 4)
  if (!input.include_archived && entry.invalid_at !== null && (!replay || entry.invalid_at <= replay.asOf)) {
    return false;
  }

  if (input.type && entry.type !== input.type) return false;

  if (input.section) {
    if (entry.section !== input.section && !(entry.section && entry.section.startsWith(input.section + '/'))) {
      return false;
    }
  }

  if (input.subject_type && entry.subject_type !== input.subject_type) return false;
  if (input.subject_id && entry.subject_id !== input.subject_id) return false;

  if (input.epistemic_status && input.epistemic_status.length > 0) {
    if (!input.epistemic_status.includes(entry.epistemic_status as EpistemicStatus)) {
      return false;
    }
  }

  if (input.since && entry.modified_at < input.since) return false;

  // CP-012.01: New filter parameters — applied in search mode too
  if (input.actor_type && entry.actor_type !== input.actor_type) return false;
  if (input.actor_id && entry.actor_id !== input.actor_id) return false;

  if (input.confidence_min !== undefined && input.confidence_min !== null) {
    if (entry.confidence === null || entry.confidence < input.confidence_min) return false;
  }

  // CP-012.05: Tags filter — AND semantics
  if (input.tags && input.tags.length > 0) {
    try {
      const entryTags: string[] = entry.tags ? JSON.parse(entry.tags) : [];
      if (!Array.isArray(entryTags)) return false;
      const allPresent = input.tags.every(tag => entryTags.includes(tag));
      if (!allPresent) return false;
    } catch {
      return false; // Invalid JSON tags — doesn't match
    }
  }

  return true;
}

/**
 * Check whether a declared, non-empty trigger phrase occurs in the raw query (C9).
 * trigger_match is a binary presence flag.
 * The triggers column is a JSON array of strings in state_entries.
 */
export function hasTriggerMatch(triggersJson: string | null, query: string): boolean {
  if (!triggersJson) return false;
  try {
    const triggers: string[] = JSON.parse(triggersJson);
    if (!Array.isArray(triggers) || triggers.length === 0) return false;
    const lowerQuery = query.toLowerCase();
    return triggers.some(trigger => {
      if (typeof trigger !== 'string') return false;
      const phrase = trigger.trim().toLowerCase();
      return phrase.length > 0 && lowerQuery.includes(phrase);
    });
  } catch {
    return false;
  }
}

/**
 * Generate a highlight snippet with matched terms bolded.
 */
function generateHighlight(content: string, query: string): string {
  const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
  const snippet = content.substring(0, 200);

  if (terms.length === 0) return snippet + (content.length > 200 ? '...' : '');

  let highlighted = snippet;
  for (const term of terms) {
    const regex = new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    highlighted = highlighted.replace(regex, '**$1**');
  }

  return highlighted + (content.length > 200 ? '...' : '');
}

/**
 * Compute staleness in days from modified_at to now.
 */
function computeStaleness(modifiedAt: string): number {
  const modified = new Date(modifiedAt).getTime();
  const now = Date.now();
  return Math.max(0, Math.floor((now - modified) / (1000 * 60 * 60 * 24)));
}

// ─── Address scope (C2 is called once, before ordinary search dispatch) ─────

/**
 * Resolve which project IDs to fan-out to based on search input and federation DB.
 * Returns filtered list of { id, path, db_relative } for remote projects.
 *
 * CP-029.02: project_ids limits to specific projects.
 * CP-029.03: project_group resolves group membership.
 * Neither: all active federated projects.
 */
function resolveRemoteProjects(
  federationDb: Database,
  localProjectId: string,
  input: SearchInput,
  db: Database,
  projectId: string,
): Array<{ id: string; path: string; db_relative: string }> {
  return resolveSearchScope(db, input, { project_id: projectId, project_uuid: localProjectId === projectId ? undefined : localProjectId }, federationDb)
    .projects.filter(project => !project.home)
    .map(project => ({ id: project.id, path: project.path!, db_relative: project.db_relative! }));
}

/**
 * Compute normalized BM25 for scoring breakdown (§5.2 step 1b).
 * tanh(-raw_bm25) — since raw_bm25 is negative, this produces [0, 1).
 * SQLite lacks TANH so we compute in JS: Math.tanh(-raw_bm25)
 */
export function normalizeBM25(rawBm25: number): number {
  return Math.tanh(-rawBm25);
}

// ─── CP-stm-081 Stage 2: CC score combination (internal hook) ───

/** The pre-registered grid (§4.3): a CC call outside it is a configuration error, not a tuning choice. */
const CC_ALPHA_GRID: readonly number[] = [0.3, 0.5, 0.7];
const CC_LAMBDA_GRID: readonly number[] = [0.5, 1];
/** Meaning points rise linearly from 0 at the low cosine to 1 at the high one: fixed constants of the CC definition. */
const CC_COSINE_LOW = 0.40;
const CC_COSINE_HIGH = 0.80;

/**
 * Validate the CC profile before any I/O or embedding; undefined when the call is not CC.
 * kappa must be a positive finite number (a calibration result, never a default); alpha and lambda members of the grid.
 * CC takes no importance points and the trigger-phrase candidate source, so a tuning object that also asks for importance
 * points or the importance candidate source contradicts it and is rejected rather than resolved either way.
 */
export function resolveCcProfile(tuning: Partial<SearchTuning> | undefined): CcProfile | undefined {
  const raw: unknown = tuning?.cc;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('CC profile must be an object {alpha, lambda, kappa}');
  const keys = Object.keys(raw).sort().join(',');
  if (keys !== 'alpha,kappa,lambda') throw new Error(`CC profile must have exactly alpha, lambda and kappa (got ${keys})`);
  const { alpha, lambda, kappa } = raw as Record<'alpha' | 'lambda' | 'kappa', unknown>;
  if (typeof kappa !== 'number' || !Number.isFinite(kappa) || !(kappa > 0)) throw new Error(`CC kappa must be a positive finite number (got ${String(kappa)})`);
  if (typeof alpha !== 'number' || !CC_ALPHA_GRID.includes(alpha)) throw new Error(`CC alpha must be one of ${CC_ALPHA_GRID.join(', ')} (got ${String(alpha)})`);
  if (typeof lambda !== 'number' || !CC_LAMBDA_GRID.includes(lambda)) throw new Error(`CC lambda must be one of ${CC_LAMBDA_GRID.join(', ')} (got ${String(lambda)})`);
  if (tuning?.importanceCredit === true || tuning?.candidateSource === 'importance') {
    throw new Error("CC contradicts importanceCredit true / candidateSource 'importance': CC has no importance points and uses the trigger-phrase source");
  }
  return { alpha, lambda, kappa };
}

/**
 * What CC reads from one candidate: its list memberships (decided by the candidate's own list rank, never by whether a vector is
 * stored or a value is missing) and the values those lists supply.
 */
export interface CcInput {
  keywordMember: boolean;
  rawBm25: number | null;
  vectorMember: boolean;
  cosine: number | null;
}

/** S: the true cosine of a meaning-list member mapped from [0.40, 0.80] onto [0, 1]; every other candidate earns 0. A member without a usable cosine stops the call. */
export function ccSimilarity(vectorMember: boolean, cosine: number | null): number {
  if (!vectorMember) return 0;
  if (cosine === null || !Number.isFinite(cosine)) throw new Error(`CC: meaning-list member with unusable cosine ${String(cosine)}`);
  return Math.min(1, Math.max(0, (cosine - CC_COSINE_LOW) / (CC_COSINE_HIGH - CC_COSINE_LOW)));
}

/** b = -raw_bm25 for a keyword-list member and 0 for any other candidate. A member without a usable BM25 value stops the call. */
export function ccKeywordB(keywordMember: boolean, rawBm25: number | null): number {
  if (!keywordMember) return 0;
  if (rawBm25 === null || !Number.isFinite(rawBm25) || rawBm25 > 0) throw new Error(`CC: keyword-list member with unusable raw_bm25 ${String(rawBm25)}`);
  return rawBm25 === 0 ? 0 : -rawBm25;
}

/** L = 1 - exp(-b / kappa). */
export function ccKeywordL(b: number, kappa: number): number {
  return 1 - Math.exp(-b / kappa);
}

/** relevance = alpha x S + (1 - alpha) x L. */
export function ccRelevance(alpha: number, s: number, l: number): number {
  return alpha * s + (1 - alpha) * l;
}

/** The CC components of one candidate; final = relevance x preferenceProduct ^ lambda. */
export function ccScoreParts(cc: CcProfile, input: CcInput, preferenceProduct: number): CcScoringBreakdown {
  const s = ccSimilarity(input.vectorMember, input.cosine);
  const b = ccKeywordB(input.keywordMember, input.rawBm25);
  const l = ccKeywordL(b, cc.kappa);
  const relevance = ccRelevance(cc.alpha, s, l);
  const power = Math.pow(preferenceProduct, cc.lambda);
  return {
    similarity_s: s, keyword_b: b, keyword_l: l, kappa: cc.kappa, alpha: cc.alpha, lambda: cc.lambda,
    relevance, preference_product: preferenceProduct, preference_power: power, final: relevance * power,
  };
}

/** The base of the lambda power: type setting, effective confidence, status; the order rank fusion applies them. CP-stm-090 B-N2: no negative-feedback damping. */
function ccPreferenceProduct(typeBoost: number, effConf: number, statusMult: number): number {
  return typeBoost * effConf * statusMult;
}

/** Legacy CP-stm-081 diagnostic: a keyword-only neutral candidate's CC relevance. No production caller after CP-stm-083. */
export function ccRemoteRelevance(cc: CcProfile, rawBm25: number): number {
  return ccScoreParts(cc, { keywordMember: true, rawBm25, vectorMember: false, cosine: null }, 1).final;
}
