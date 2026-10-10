/**
 * Module 4 — Hybrid Search Pipeline (§5.2)
 * FTS5 keyword + vec0 semantic + importance_score ranking → RRF fusion
 *
 * ⚠ Search path uses importance_score (NO confidence/status/gate) — applied post-RRF only
 * ⚠ RRF formula: score = Σ 1/(K + rank) with K_FTS=60, K_VECTOR=40, K_IMPORTANCE=120
 * ⚠ 3× overfetch from each source before fusion
 * ⚠ BM25 weights: title:5.0, content:1.0, section:2.0, tags:3.0, triggers:4.0
 * ⚠ Semantic admission uses true cosine: 1 − L2²/2 for unit vectors
 * ⚠ keyword_match is qualification/presence, NOT a BM25 threshold (CP-stm-080)
 * ⚠ Embed the raw query; the provider owns its search_query: prefix
 * ⚠ FTS5 query sanitization is MUST (HM-04-003)
 * ⚠ Cross-project merge: score × project_multiplier, NOT second RRF (HM-03-013)
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC (HM-03-012)
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  SearchInput, SearchOutput, SearchResult,
  EmbeddingProvider, EntryType, EpistemicStatus, CTEParams, ActorType,
} from '../types.js';
import {
  K_FTS, K_VECTOR, K_IMPORTANCE,
  FTS5_WEIGHTS, OVERFETCH_MULTIPLIER,
  RELEVANCE_GATEKEEPER_THRESHOLD,
  SEARCH_KEYWORD_RULE, SEARCH_DISTINCTIVE_CEILING, SEARCH_DISTINCTIVE_FLOOR,
  TYPE_BOOSTS,
  W_SESSION, W_CALENDAR,
  STABILITY_BASE, STABILITY_MIN, STABILITY_MAX,
  SPACING_BONUS_FACTOR, SPACING_NORMALIZATION, SPACING_CLAMP,
  RS_FLOOR,
  NEGATIVE_DAMPENING_THRESHOLDS, NEGATIVE_DAMPENING_FACTORS,
  STORAGE_STRENGTH_CAP,
  STATE_CROSS_PROJECT_MULTIPLIER,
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
import { applyNegativeDampening } from '../scoring/accessibility.js';
import { samsDebug } from '../core/debug.js';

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
  importance_score: number;
  rrf_score: number;
  type: EntryType;
  section: string | null;
  title: string | null;
  content: string;
  confidence: number;
  epistemic_status: EpistemicStatus;
  foundational: number;
  tags: string | null;
  triggers: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  negative_feedback_count: number;
  current_retrieval_strength: number;
  estimated_tokens: number | null;
  invalid_at: string | null;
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

/** CP-stm-080: internal measurement/test seam, never a tool or config parameter. */
export interface SearchTuning {
  gateThreshold: number;
  keywordRule: 'K0' | 'K1' | 'K2';
  distinctiveCeiling: number;
  trace?: (trace: SearchTrace) => void;
}

export interface SearchTraceTerm {
  term: string;
  /** Null when frequency was not measured or the measurement was unavailable. */
  df: number | null;
  distinctive: boolean | null;
}

export interface SearchTraceCandidate {
  entry_id: string;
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
  phase_boost: number;
  project_multiplier: number;
  /** Actual admitted score/order, never a hypothetical score for a rejected row. */
  final_score: number | null;
  final_rank: number | null;
}

export interface SearchTrace {
  requested_rule: SearchTuning['keywordRule'];
  applied_rule: SearchTuning['keywordRule'];
  fallback_reason: 'semantic_unavailable' | 'no_distinctive_terms' | 'df_error' | 'vector_presence_error' | 'qualification_error' | null;
  /** Project-wide valid active population; null if not measured. */
  N: number | null;
  terms: SearchTraceTerm[];
  semantic_arm_operational: boolean;
  /** Active-type invalidated-vector eligibility population excluded by C1b; not nearest-prefix losses. */
  excluded_invalid_vector_count: number | null;
  candidates: SearchTraceCandidate[];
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
  negative_feedback_count: number;
  estimated_tokens: number | null;
  invalid_at: string | null;
  /** CP-012: Added for actor_type filter in passesFilters */
  actor_type: string;
  /** CP-012: Added for actor_id filter in passesFilters */
  actor_id: string | null;
}

/**
 * Execute hybrid FTS5+vector search with RRF fusion (§5.2).
 *
 * Pipeline:
 * 1. Sanitize query for FTS5
 * 2. Embed the raw query; vec0 semantic search among eligible rows (3× overfetch)
 * 3. FTS5 keyword search with BM25 weights and the resolved keyword rule (3× overfetch)
 * 4. importance_score ranking from scoring CTE (3× overfetch)
 * 5. RRF fusion: score = Σ 1/(K + rank)
 * 6. Post-RRF: type boost, negative feedback dampening
 * 7. Gatekeeper: true cosine ≥ T OR qualifying keyword OR phrase-in-query trigger
 *    (CP-030.04: no foundational bypass; CP-stm-080: actual-outcome K0 fallbacks)
 * 8. final_score = boosted_score × effective_confidence × status_multiplier
 * 9. Return top N with scoring breakdown
 */
export async function hybridSearch(
  db: Database,
  input: SearchInput,
  embeddingProvider?: EmbeddingProvider | null,
  sessionContext?: { session_index: number; current_phase: string | null; project_id: string; project_uuid?: string },
  vecAvailable?: boolean,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional config authority (sams_search_max_results + decay)
  delivery?: Map<string, DeliveredEntryState>, // CP-stm-078: filled for local results only
  tuning?: Partial<SearchTuning>, // CP-stm-080: call-local, internal only
): Promise<SearchOutput> {
  // CP-029.02: Auto-infer cross_project from project_ids or project_group
  if (input.cross_project !== false && (input.project_ids?.length || input.project_group)) {
    input = { ...input, cross_project: true };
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
  const projectId = sessionContext?.project_id ?? 'local';
  const projectUuid = sessionContext?.project_uuid ?? projectId;
  const searchStartMs = Date.now();

  // ─── CP-012: Query-optional mode ─────────────────────────────
  // When query is omitted, skip FTS5+vector+RRF pipeline and keyword qualification.
  // Apply metadata filters only, order by modified_at DESC.
  if (!input.query || input.query.trim() === '') {
    const localMeta = metadataOnlySearch(db, input, maxResults, projectId, delivery);
    // CP-029.01: Cross-project fan-out for metadata-only mode
    if (input.cross_project && federationDb) {
      return mergeWithRemoteStateResults(localMeta, db, input, maxResults, projectUuid, federationDb);
    }
    return localMeta;
  }

  // ─── Standard hybrid search pipeline ─────────────────────────
  const overfetch = maxResults * OVERFETCH_MULTIPLIER;
  const currentSessionIndex = sessionContext?.session_index ?? 25;
  const currentPhase = sessionContext?.current_phase ?? null;

  // At this point, input.query is guaranteed non-empty (query-omitted path returned above)
  const query = input.query!;

  // Step 1: Sanitize query for FTS5 (HM-04-003 — MUST)
  const sanitizedQuery = sanitizeFTS5Query(query);
  if (!sanitizedQuery) {
    return { results: [], total_matches: 0 };
  }

  const gateThreshold = tuning?.gateThreshold ?? RELEVANCE_GATEKEEPER_THRESHOLD;
  const requestedKeywordRule = tuning?.keywordRule ?? SEARCH_KEYWORD_RULE;
  const distinctiveCeiling = tuning?.distinctiveCeiling ?? SEARCH_DISTINCTIVE_CEILING;

  // Step 2: the actual vector outcome must be known before choosing K2's keyword query.
  // The provider, not search, supplies the model's search_query: prefix.
  let vecResults: Map<number, { rank: number; distance: number }> = new Map();
  let queryEmbedding: Float32Array | null = null;
  let excludedInvalidVectorCount: number | null = input.include_archived ? 0 : null;
  if (embeddingProvider && vecAvailable !== false) {
    queryEmbedding = await embeddingProvider.embedQuery(query);
    if (queryEmbedding) {
      const vectorSearch = vec0Search(db, queryEmbedding, overfetch, input.include_archived ?? false);
      vecResults = vectorSearch.results;
      excludedInvalidVectorCount = vectorSearch.excludedInvalidVectorCount;
    }
  }

  const semanticArmOperational = queryEmbedding !== null && vecResults.size > 0;
  let keywordRule: SearchTuning['keywordRule'] = requestedKeywordRule;
  let fallbackReason: SearchTrace['fallback_reason'] = null;
  let population: number | null = null;
  let terms: SearchTraceTerm[] = queryTerms(query).map(term => ({ term, df: null, distinctive: null }));
  let distinctiveTerms: string[] = [];
  if (!semanticArmOperational) {
    keywordRule = 'K0';
    if (requestedKeywordRule !== 'K0') fallbackReason = 'semantic_unavailable';
  }
  // C4 lookups serve qualification only. A trace never causes additional lookups.
  if (keywordRule !== 'K0') {
    try {
      const frequencies = queryTermFrequencies(db, terms, distinctiveCeiling);
      population = frequencies.N;
      terms = frequencies.terms;
      distinctiveTerms = terms.filter(term => term.distinctive).map(term => term.term);
      if (distinctiveTerms.length === 0) {
        keywordRule = 'K0';
        fallbackReason = 'no_distinctive_terms';
      }
    } catch (err) {
      samsDebug.warn('search', 'Keyword document-frequency query failed; using K0', {
        error: err instanceof Error ? err.message : String(err),
      });
      keywordRule = 'K0';
      fallbackReason = 'df_error';
    }
  }

  // Step 3: Q0 stays available for a complete K0 fallback (list, ranks and admission).
  // Auxiliary Q0/D rows do not become candidates merely because C4 inspected them.
  const distinctiveQuery = quotedTerms(distinctiveTerms);
  const k0Results = fts5Search(db, sanitizedQuery, overfetch, input);
  let ftsResults = k0Results;
  const distinctiveResults = keywordRule === 'K2'
    ? fts5Search(db, distinctiveQuery, overfetch, input)
    : [];
  let distinctiveMatches = new Set<number>();
  let vectorPresence: Map<number, boolean> | null = null;
  if (keywordRule === 'K1') {
    try {
      distinctiveMatches = matchingKeywordRowids(db, distinctiveQuery, k0Results.map(row => row.rowid));
    } catch (err) {
      samsDebug.warn('search', 'Keyword qualification lookup failed; using K0', {
        error: err instanceof Error ? err.message : String(err),
      });
      keywordRule = 'K0';
      fallbackReason = 'qualification_error';
    }
  }
  if (keywordRule !== 'K0') {
    // Only keyword rows need the no-vector exemption. K2 additionally inspects D
    // before choosing its final list; vec0 membership itself already proves presence.
    const rowids = [...new Set([...k0Results, ...distinctiveResults].map(row => row.rowid))];
    try {
      const stored = storedVectorRowids(db, rowids);
      vectorPresence = new Map(rowids.map(rowid => [rowid, stored.has(rowid)]));
      if (keywordRule === 'K2') {
        const reserved = k0Results.filter(row => vectorPresence!.get(row.rowid) === false);
        ftsResults = combineKeywordLists(distinctiveResults, reserved, overfetch);
      }
    } catch (err) {
      samsDebug.warn('search', 'Keyword vector-presence lookup failed; using K0', {
        error: err instanceof Error ? err.message : String(err),
      });
      keywordRule = 'K0';
      fallbackReason = 'vector_presence_error';
      vectorPresence = null;
      ftsResults = k0Results;
    }
  }

  // Step 4: importance_score ranking via scoring CTE
  const importanceResults = importanceScoreSearch(db, overfetch, currentSessionIndex, currentPhase, input, config);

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
  if (candidateRowids.size > 0) {
    const placeholders = Array.from(candidateRowids).map(() => '?').join(',');
    const rows = db.query<EntryRow, number[]>(
      `SELECT id, entry_id, type, section, title, content, confidence, epistemic_status,
              foundational, tags, triggers, modified_at, subject_type, subject_id,
              negative_feedback_count, estimated_tokens, invalid_at,
              actor_type, actor_id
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
                negative_feedback_count, estimated_tokens, invalid_at,
                actor_type, actor_id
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
    if (!passesFilters(entry, input)) continue;

    const ftsData = ftsRankMap.get(rowid);
    const vecData = vecResults.get(rowid);
    const impData = importanceRankByRowid.get(rowid);

    // Compute RRF score: sum of 1/(K + rank) for each source where entry appears
    let rrfScore = 0;
    if (ftsData) rrfScore += 1.0 / (K_FTS + ftsData.rank);
    if (vecData) rrfScore += 1.0 / (K_VECTOR + vecData.rank);
    if (impData) rrfScore += 1.0 / (K_IMPORTANCE + impData.rank);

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
      importance_score: impData?.score ?? 0,
      rrf_score: rrfScore,
      type: entry.type as EntryType,
      section: entry.section,
      title: entry.title,
      content: entry.content,
      confidence: entry.confidence,
      epistemic_status: entry.epistemic_status as EpistemicStatus,
      foundational: entry.foundational,
      tags: entry.tags,
      triggers: entry.triggers,
      modified_at: entry.modified_at,
      subject_type: entry.subject_type,
      subject_id: entry.subject_id,
      negative_feedback_count: entry.negative_feedback_count,
      current_retrieval_strength: impData?.score ?? 0,
      estimated_tokens: entry.estimated_tokens,
      invalid_at: entry.invalid_at,
      keyword_match: false,
      trigger_match: false,
      admitted: false,
    });
  }

  // Step 6: Post-RRF modifiers
  for (const c of candidates) {
    // Type boost (§5.2 step 3b)
    const typeBoost = TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0;
    let boostedScore = c.rrf_score * typeBoost;

    // Negative feedback dampening (§7.4)
    if (c.negative_feedback_count > 0) {
      boostedScore = applyNegativeDampening(boostedScore, c.negative_feedback_count);
    }

    // Project multiplier — local = 1.0 (cross-project handled separately)
    const projectMultiplier = 1.0;
    boostedScore *= projectMultiplier;

    c.rrf_score = boostedScore;
  }

  // Step 7: Relevance gatekeeper (§5.2 step 5)
  const gated = candidates.filter(c => {
    c.keyword_match = c.fts_rank !== null && (
      keywordRule !== 'K1' || distinctiveMatches.has(c.rowid) || vectorPresence?.get(c.rowid) === false
    );
    // C9 matches a declared phrase in the raw query, not individual query words.
    c.trigger_match = hasTriggerMatch(c.triggers, query);
    // CP-030.04: foundational entries pass the same gate. Carry the exact inputs
    // to both output and trace instead of recomputing admission in either consumer.
    c.admitted = (c.cosine_sim !== null && c.cosine_sim >= gateThreshold)
      || c.keyword_match || c.trigger_match;
    return c.admitted;
  });

  // Step 8: Apply post-RRF confidence and status multipliers (§5.2 step 6)
  const scored = gated.map(c => {
    const effConf = effectiveConfidence(c.confidence);
    const statusMult = statusMultiplier(c.epistemic_status);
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

  if (tuning?.trace) {
    const admittedOrder = new Map(scored.map((c, idx) => [c.rowid, { score: c.finalScore, rank: idx + 1 }]));
    tuning.trace({
      requested_rule: requestedKeywordRule,
      applied_rule: keywordRule,
      fallback_reason: fallbackReason,
      N: population,
      terms: terms.map(term => ({ ...term })),
      semantic_arm_operational: semanticArmOperational,
      excluded_invalid_vector_count: excludedInvalidVectorCount,
      candidates: candidates.map(c => ({
        entry_id: c.entry_id,
        has_vector: c.vec_rank !== null ? true : (vectorPresence?.get(c.rowid) ?? null),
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
        type_boost: TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0,
        phase_boost: searchPhaseBoost(c.tags, c.section, currentPhase),
        project_multiplier: 1.0,
        final_score: admittedOrder.get(c.rowid)?.score ?? null,
        final_rank: admittedOrder.get(c.rowid)?.rank ?? null,
      })),
    });
  }

  // Return top N
  const topN = scored.slice(0, maxResults);
  if (delivery) {
    for (const c of topN) delivery.set(c.entry_id, { epistemic_status: c.epistemic_status, invalid_at: c.invalid_at });
  }

  // Build results
  const results: SearchResult[] = topN.map(c => {
    const result: SearchResult = {
      entry_id: c.entry_id,
      type: c.type,
      section: c.section,
      title: c.title,
      content: c.content,
      score: c.finalScore,
      highlight: generateHighlight(c.content, query),
      project_id: projectId,
      confidence: c.confidence,
      staleness_days: computeStaleness(c.modified_at),
    };

    if (input.include_scoring) {
      const typeBoost = TYPE_BOOSTS[c.type as keyof typeof TYPE_BOOSTS] ?? 1.0;
      // Compute individual RRF contributions for the breakdown
      const ftsContribution = c.fts_rank !== null ? 1.0 / (K_FTS + c.fts_rank) : 0;
      const vecContribution = c.vec_rank !== null ? 1.0 / (K_VECTOR + c.vec_rank) : 0;
      const impContribution = c.importance_rank !== null ? 1.0 / (K_IMPORTANCE + c.importance_rank) : 0;

      // Compute phase boost for breakdown
      const phaseBoost = searchPhaseBoost(c.tags, c.section, currentPhase);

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
        negative_feedback_count: c.negative_feedback_count,
        content_gate: null, // Search path has NO content gate (§6.2)
        project_multiplier: 1.0,
        final_score: c.finalScore,
      };
    }

    return result;
  });

  samsDebug.info('search', 'Hybrid search executed', { hasQuery: !!input.query, ftsHits: ftsResults.length, vecHits: vecResults.size, importanceHits: importanceResults.length, afterRRF: scored.length, returned: results.length, durationMs: Date.now() - searchStartMs });

  const localOutput: SearchOutput = {
    results,
    total_matches: totalMatches,
  };

  // CP-029.01: Cross-project fan-out
  if (input.cross_project && federationDb) {
    return mergeWithRemoteStateResults(localOutput, db, input, maxResults, projectUuid, federationDb);
  }

  return localOutput;
}

// ─── CP-012: Metadata-Only Search (query-omitted mode) ──────────

/** Row shape for metadata-only search */
interface MetadataRow {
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
}

/**
 * Metadata-only search path (CP-012.01).
 * When query is omitted: skip FTS5, vector, RRF and keyword qualification.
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
): SearchOutput {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  // CP-070 B-04: active-set predicate applies to BOTH the count and the row query, so a
  // physically-retained retired row cannot influence total_matches, ordering, or results.
  conditions.push(`se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`);

  // Default: exclude invalidated entries
  if (!input.include_archived) {
    conditions.push('se.invalid_at IS NULL');
  }

  if (input.type) {
    conditions.push('se.type = ?');
    params.push(input.type);
  }

  if (input.section) {
    conditions.push('(se.section = ? OR se.section LIKE ? || \'/%\')');
    params.push(input.section, input.section);
  }

  if (input.since) {
    conditions.push('se.modified_at >= ?');
    params.push(input.since);
  }

  if (input.subject_type) {
    conditions.push('se.subject_type = ?');
    params.push(input.subject_type);
  }

  if (input.subject_id) {
    conditions.push('se.subject_id = ?');
    params.push(input.subject_id);
  }

  if (input.epistemic_status && input.epistemic_status.length > 0) {
    const placeholders = input.epistemic_status.map(() => '?').join(',');
    conditions.push(`se.epistemic_status IN (${placeholders})`);
    params.push(...input.epistemic_status);
  }

  // CP-012.01: New filter parameters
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

  // CP-012.05: Tags filter using json_each — AND semantics
  if (input.tags && input.tags.length > 0) {
    const tagPlaceholders = input.tags.map(() => '?').join(',');
    conditions.push(
      `(SELECT COUNT(*) FROM json_each(se.tags) WHERE json_each.value IN (${tagPlaceholders})) = ?`
    );
    params.push(...input.tags, input.tags.length);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Count total matches
  const countRow = db.query<{ cnt: number }, (string | number)[]>(
    `SELECT COUNT(*) as cnt FROM state_entries se ${whereClause}`
  ).get(...params);
  const totalMatches = countRow?.cnt ?? 0;

  // Get entries with deterministic tie-breaking (HM-03-012)
  const entries = db.query<MetadataRow, (string | number)[]>(
    `SELECT se.entry_id, se.type, se.section, se.title, se.content,
            se.confidence, se.epistemic_status, se.foundational,
            se.tags, se.modified_at, se.subject_type, se.subject_id,
            se.estimated_tokens, se.invalid_at
     FROM state_entries se ${whereClause}
     ORDER BY se.modified_at DESC, se.entry_id ASC
     LIMIT ?`
  ).all(...params, maxResults);

  // Build results — score, highlight, scoring_breakdown ABSENT (not null)
  // CP-070 B-04: runtime narrowing of the DB-derived type, in addition to the SQL predicate.
  const active = entries.filter(entry => isActiveEntryType(entry.type));
  if (delivery) {
    for (const entry of active) delivery.set(entry.entry_id, { epistemic_status: entry.epistemic_status, invalid_at: entry.invalid_at });
  }
  const results: SearchResult[] = active.map(entry => ({
    entry_id: entry.entry_id,
    type: entry.type as EntryType,
    section: entry.section,
    title: entry.title,
    content: entry.content,
    project_id: projectId,
    confidence: entry.confidence,
    staleness_days: computeStaleness(entry.modified_at),
    // score, highlight, scoring_breakdown intentionally absent per CP-012
  }));

  return {
    results,
    total_matches: totalMatches,
  };
}

/**
 * FTS5 keyword search with field-weighted BM25 (§5.2 step 1).
 */
function fts5Search(
  db: Database,
  sanitizedQuery: string,
  limit: number,
  input: SearchInput,
): FTSRow[] {
  if (!sanitizedQuery) return [];

  try {
    // Build filter subquery for valid entries
    let filterClause = '';
    const filterParams: (string | number)[] = [];

    // CP-070 B-04: keep retired rows out of the keyword candidate set. Each search arm
    // excludes them before ranking; passesFilters repeats the runtime boundary on fusion.
    filterClause += ` AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`;

    if (!input.include_archived) {
      filterClause += ' AND se.invalid_at IS NULL';
    }
    if (input.type) {
      filterClause += ' AND se.type = ?';
      filterParams.push(input.type);
    }
    if (input.section) {
      filterClause += ' AND (se.section = ? OR se.section LIKE ? || \'/%\')';
      filterParams.push(input.section, input.section);
    }
    if (input.since) {
      filterClause += ' AND se.modified_at >= ?';
      filterParams.push(input.since);
    }
    if (input.epistemic_status && input.epistemic_status.length > 0) {
      const placeholders = input.epistemic_status.map(() => '?').join(',');
      filterClause += ` AND se.epistemic_status IN (${placeholders})`;
      filterParams.push(...input.epistemic_status);
    }
    if (input.subject_type) {
      filterClause += ' AND se.subject_type = ?';
      filterParams.push(input.subject_type);
    }
    if (input.subject_id) {
      filterClause += ' AND se.subject_id = ?';
      filterParams.push(input.subject_id);
    }
    // CP-012: New filter parameters in FTS5 pre-filter
    if (input.actor_type) {
      filterClause += ' AND se.actor_type = ?';
      filterParams.push(input.actor_type);
    }
    if (input.actor_id) {
      filterClause += ' AND se.actor_id = ?';
      filterParams.push(input.actor_id);
    }
    if (input.confidence_min !== undefined && input.confidence_min !== null) {
      filterClause += ' AND se.confidence >= ?';
      filterParams.push(input.confidence_min);
    }
    if (input.tags && input.tags.length > 0) {
      const tagPlaceholders = input.tags.map(() => '?').join(',');
      filterClause += ` AND (SELECT COUNT(*) FROM json_each(se.tags) WHERE json_each.value IN (${tagPlaceholders})) = ?`;
      filterParams.push(...input.tags, input.tags.length);
    }

    // FTS5 query with BM25 weights: title:5.0, content:1.0, section:2.0, tags:3.0, triggers:4.0
    const sql = `
      SELECT fts.rowid AS rowid,
             bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS raw_bm25
      FROM state_entries_fts fts
      JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ?
        ${filterClause}
      ORDER BY raw_bm25
      LIMIT ?
    `;

    const params: (string | number)[] = [sanitizedQuery, ...filterParams, limit];
    return db.query<FTSRow, (string | number)[]>(sql).all(...params);
  } catch (err) {
    // FTS5 can throw on malformed queries despite sanitization — graceful degradation
    samsDebug.warn('search', 'FTS5 search error', { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * vec0 semantic search (§5.2 step 2).
 * Returns Map<rowid, {rank, distance}> for RRF fusion.
 */
function vec0Search(
  db: Database,
  queryEmbedding: Float32Array,
  limit: number,
  includeArchived: boolean,
): { results: Map<number, { rank: number; distance: number }>; excludedInvalidVectorCount: number | null } {
  const results = new Map<number, { rank: number; distance: number }>();
  let excludedInvalidVectorCount: number | null = includeArchived ? 0 : null;

  try {
    // vec0 applies k before relational eligibility. Count the union of orphan,
    // inactive and (unless requested) invalidated vectors, without double-counting.
    // Filter before the outer LIMIT and before assigning ranks (CP-070; C1b).
    const invalidPredicate = includeArchived ? '' : ' OR se.invalid_at IS NOT NULL';
    const counts = db.query<{ count: number; invalidated: number }, []>(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN se.invalid_at IS NOT NULL
                AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST}) THEN 1 ELSE 0 END), 0) AS invalidated
       FROM vec_state_entries vse
       LEFT JOIN state_entries se ON se.id = vse.rowid
       WHERE se.id IS NULL OR se.type NOT IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})${invalidPredicate}`
    ).get();
    if (!counts) throw new Error('Vector eligibility count unavailable');
    excludedInvalidVectorCount = includeArchived ? 0 : counts.invalidated;
    const expandedK = limit + counts.count;
    const rows = db.query<VecRow & { type: string }, [Float32Array, number, number]>(
      `WITH nearest AS (
         SELECT rowid, distance
         FROM vec_state_entries
         WHERE content_embedding MATCH ? AND k = ?
       )
       SELECT nearest.rowid, nearest.distance, se.type
       FROM nearest
       JOIN state_entries se ON se.id = nearest.rowid
        WHERE se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
          ${includeArchived ? '' : 'AND se.invalid_at IS NULL'}
       ORDER BY nearest.distance
       LIMIT ?`
    ).all(queryEmbedding, expandedK, limit)
      .filter(row => isActiveEntryType(row.type));

    rows.forEach((r, idx) => {
      results.set(r.rowid, { rank: idx + 1, distance: r.distance });
    });
  } catch (err) {
    // vec0 not available — proceed without semantic search
    samsDebug.warn('search', 'vec0 search error', { error: err instanceof Error ? err.message : String(err) });
  }
  return { results, excludedInvalidVectorCount };
}

/** Terms follow the shared sanitizer exactly, without changing any other search caller. */
function queryTerms(query: string): string[] {
  const sanitized = sanitizeFTS5Query(query);
  return sanitized ? [...new Set(sanitized.split(' OR ').map(term => term.replace(/[A-Z]/g, c => c.toLowerCase())))] : [];
}

function quotedTerms(terms: string[]): string {
  return terms.map(term => `"${term}"`).join(' OR ');
}

function queryTermFrequencies(
  db: Database, terms: SearchTraceTerm[], ceiling: number,
): { N: number; terms: SearchTraceTerm[] } {
  const N = db.query<{ count: number }, []>(
    `SELECT COUNT(*) AS count FROM state_entries
     WHERE invalid_at IS NULL AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`,
  ).get()!.count;
  const maxDf = Math.max(SEARCH_DISTINCTIVE_FLOOR, Math.floor(ceiling * N));
  const frequency = db.query<{ count: number }, [string]>(
    `SELECT COUNT(*) AS count FROM state_entries_fts f JOIN state_entries se ON se.id = f.rowid
     WHERE state_entries_fts MATCH ? AND se.invalid_at IS NULL
       AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`,
  );
  return {
    N,
    terms: terms.map(({ term }) => {
      const df = frequency.get(quotedTerms([term]))!.count;
      return { term, df, distinctive: df <= maxDf }; // df = 0 is distinctive (DD13)
    }),
  };
}

function matchingKeywordRowids(db: Database, query: string, rowids: number[]): Set<number> {
  if (rowids.length === 0) return new Set();
  const rows = db.query<{ rowid: number }, (string | number)[]>(
    `SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?
     AND rowid IN (${rowids.map(() => '?').join(',')})`,
  ).all(query, ...rowids);
  return new Set(rows.map(row => row.rowid));
}

function storedVectorRowids(db: Database, rowids: number[]): Set<number> {
  if (rowids.length === 0) return new Set();
  const rows = db.query<{ rowid: number }, number[]>(
    `SELECT rowid FROM vec_state_entries WHERE rowid IN (${rowids.map(() => '?').join(',')})`,
  ).all(...rowids);
  return new Set(rows.map(row => row.rowid));
}

function combineKeywordLists(distinctive: FTSRow[], reserved: FTSRow[], limit: number): FTSRow[] {
  // CP v0.2.1: reserve only R members not yet in the prefix, including overlap.
  const remaining = new Set(reserved.map(row => row.rowid));
  const seen = new Set<number>();
  const combined: FTSRow[] = [];
  for (const row of distinctive) {
    if (!seen.has(row.rowid) && (remaining.has(row.rowid) || combined.length + remaining.size < limit)) {
      combined.push(row);
      seen.add(row.rowid);
      remaining.delete(row.rowid);
    }
  }
  for (const row of reserved) {
    if (!seen.has(row.rowid)) combined.push(row);
  }
  return combined;
}

function searchPhaseBoost(tagsJson: string | null, section: string | null, phase: string | null): number {
  if (phase) {
    try {
      const tags = tagsJson ? JSON.parse(tagsJson) : [];
      if ((Array.isArray(tags) && tags.includes(phase))
        || section === phase || (section && section.startsWith(phase + '/'))) return 1.3;
    } catch { /* preserve the existing invalid-tags behavior */ }
  }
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
 * Note: actor_type/actor_id are not projected by the CTE; those filters are
 * handled downstream by passesFilters() in the main RRF fusion loop.
 */
function importanceScoreSearch(
  db: Database,
  limit: number,
  currentSessionIndex: number,
  currentPhase: string | null,
  input: SearchInput,
  config?: SamsConfig, // CP-050: in-memory decay authority (local path)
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

    const cteSql = buildSearchCTE(cteParams);

    // ── Build metadata filter conditions over the CTE output columns ──────────
    // Uses the same filter fields as fts5Search(), named with $imp_ prefix to
    // avoid colliding with the CTE's $current_session_index / $current_phase.
    const filterConditions: string[] = [];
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
    };

    // invalid_at is already excluded inside stability_base; skip include_archived here.

    if (input.type) {
      filterConditions.push('imp.type = $imp_type');
      allParams['$imp_type'] = input.type;
    }

    if (input.section) {
      filterConditions.push("(imp.section = $imp_section OR imp.section LIKE $imp_section || '/%')");
      allParams['$imp_section'] = input.section;
    }

    if (input.since) {
      filterConditions.push('imp.modified_at >= $imp_since');
      allParams['$imp_since'] = input.since;
    }

    if (input.epistemic_status && input.epistemic_status.length > 0) {
      // Named params can't be used in IN() with an array — expand as OR clauses
      const esClauses = input.epistemic_status
        .map((_, i) => `imp.epistemic_status = $imp_es_${i}`)
        .join(' OR ');
      filterConditions.push(`(${esClauses})`);
      input.epistemic_status.forEach((s, i) => { allParams[`$imp_es_${i}`] = s; });
    }

    if (input.subject_type) {
      filterConditions.push('imp.subject_type = $imp_subject_type');
      allParams['$imp_subject_type'] = input.subject_type;
    }

    if (input.subject_id) {
      filterConditions.push('imp.subject_id = $imp_subject_id');
      allParams['$imp_subject_id'] = input.subject_id;
    }

    if (input.confidence_min !== undefined && input.confidence_min !== null) {
      filterConditions.push('imp.confidence >= $imp_conf_min');
      allParams['$imp_conf_min'] = input.confidence_min;
    }

    if (input.tags && input.tags.length > 0) {
      const tagClauses = input.tags.map((_, i) => `$imp_tag_${i}`).join(', ');
      filterConditions.push(
        `(SELECT COUNT(*) FROM json_each(imp.tags) WHERE json_each.value IN (${tagClauses})) = $imp_tag_count`
      );
      input.tags.forEach((t, i) => { allParams[`$imp_tag_${i}`] = t; });
      allParams['$imp_tag_count'] = input.tags.length;
    }

    const whereClause = filterConditions.length > 0
      ? `WHERE ${filterConditions.join(' AND ')}`
      : '';

    // Wrap the CTE in a subquery and apply filters.
    // SQLite 3.35+ (Bun ships 3.46+) supports CTEs inside subqueries.
    // Named parameters are statement-wide, so $current_session_index etc. bind correctly.
    const sql = `
      SELECT * FROM (${cteSql}) AS imp
      ${whereClause}
      ORDER BY imp.importance_score DESC, imp.modified_at DESC, imp.entry_id ASC
      LIMIT $imp_limit
    `;

    const rows = db.query<ImportanceRow, Record<string, any>>(sql).all(allParams);
    return rows;
  } catch (err) {
    samsDebug.warn('search', 'Importance score search error', { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Check if entry passes the filter criteria from SearchInput.
 * Updated CP-012: includes actor_type, actor_id, confidence_min, tags filters.
 */
function passesFilters(entry: EntryRow, input: SearchInput): boolean {
  // CP-070 B-04: authoritative runtime narrowing of the DB-derived type, applied before any
  // FusionCandidate is constructed. vec0 candidates reach this point without passing through a
  // state_entries SQL join, so this — not the SQL prefilter — is what closes the semantic boundary.
  if (!isActiveEntryType(entry.type)) return false;

  // Temporal filter (§5.2 step 4)
  if (!input.include_archived && entry.invalid_at !== null) {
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
    if (entry.confidence < input.confidence_min) return false;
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
function hasTriggerMatch(triggersJson: string | null, query: string): boolean {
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

// ─── CP-029.01: Cross-Project State Entry Search Fan-Out ─────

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
): Array<{ id: string; path: string; db_relative: string }> {
  // Fix 6: Empty array means explicitly no remote projects
  if (input.project_ids && input.project_ids.length === 0) {
    return [];
  }

  let projects: Array<{ id: string; path: string; db_relative: string }>;

  if (input.project_ids && input.project_ids.length > 0) {
    // CP-029.02: Targeted search — only named projects
    const placeholders = input.project_ids.map(() => '?').join(',');
    projects = federationDb.prepare(
      `SELECT id, path, db_relative FROM projects WHERE active = 1 AND (id IN (${placeholders}) OR name IN (${placeholders}))`
    ).all(...input.project_ids, ...input.project_ids) as typeof projects;
  } else if (input.project_group) {
    // CP-029.03: Group-based search — resolve group members
    projects = federationDb.prepare(
      `SELECT p.id, p.path, p.db_relative FROM projects p
       JOIN project_group_members pgm ON p.id = pgm.project_id
       JOIN project_groups pg ON pgm.group_id = pg.id
       WHERE p.active = 1 AND pg.name = ?`
    ).all(input.project_group) as typeof projects;
  } else {
    // All active federated projects
    projects = federationDb.prepare(
      'SELECT id, path, db_relative FROM projects WHERE active = 1'
    ).all() as typeof projects;
  }

  // Exclude local project
  return projects.filter(p => p.id !== localProjectId);
}

/**
 * Merge local search results with remote federated project results (CP-029.01).
 * For remote projects: opens sams.db readonly, runs FTS5-only or metadata-only search,
 * applies STATE_CROSS_PROJECT_MULTIPLIER (0.75), merges and re-sorts.
 *
 * Follows the established file_search fan-out pattern (files/search.ts).
 */
function mergeWithRemoteStateResults(
  localResults: SearchOutput,
  _localDb: Database, // CP-050 (DD-L8): no longer reads a project_meta override — kept for call-site stability
  input: SearchInput,
  maxResults: number,
  localProjectId: string,
  federationDb: Database,
): SearchOutput {
  const remoteProjects = resolveRemoteProjects(federationDb, localProjectId, input);

  // Accumulate all results with a sortScore for merged ranking
  const allResults: Array<SearchResult & { sortScore: number }> = [];

  // Add local results (multiplier 1.0)
  for (const r of localResults.results) {
    allResults.push({ ...r, sortScore: r.score ?? 0 });
  }

  // CP-050 (DD-L8): use the STATE_CROSS_PROJECT_MULTIPLIER constant directly. The former
  // project_meta `cross_project_score_multiplier` override was an unused, untested seam
  // (never set → always 0.75), absent from SamsConfig and the SPEC. Removing it restores
  // symmetry with the file sibling (FILE_CROSS_PROJECT_MULTIPLIER, constant-only). Any
  // orphan row is swept by the Change-3 cleanup DELETE.
  const multiplier = STATE_CROSS_PROJECT_MULTIPLIER;

  const localSearchInput: SearchInput = { ...input, cross_project: false, project_ids: undefined, project_group: undefined };

  for (const project of remoteProjects) {
    try {
      const dbPath = join(project.path, project.db_relative);
      if (!existsSync(dbPath)) continue;

      const remoteDb = new Database(dbPath, { readonly: true });
      try {
        remoteDb.exec('PRAGMA busy_timeout = 2000');

        // FTS5-only for remote projects (no vec0 semantic) or metadata-only
        const remoteResults = (!input.query || input.query.trim() === '')
          ? metadataOnlySearch(remoteDb, localSearchInput, maxResults, project.id)
          : remoteKeywordSearch(remoteDb, localSearchInput, maxResults, project.id);

        for (const r of remoteResults.results) {
          const remoteScore = (r.score ?? 0) * multiplier;
          allResults.push({
            ...r,
            project_id: project.id,
            score: remoteScore || r.score,
            sortScore: remoteScore,
          });
        }
      } finally {
        remoteDb.close();
      }
    } catch (err) {
      samsDebug.warn('search', 'Cross-project search failed for remote project', {
        projectId: project.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
  }

  // Sort by sortScore DESC, project_id ASC (§5.4 — deterministic tie-breaking)
  allResults.sort((a, b) => {
    if (b.sortScore !== a.sortScore) return b.sortScore - a.sortScore;
    return a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : 0;
  });

  const totalMatches = allResults.length;
  const limited = allResults.slice(0, maxResults);
  const results: SearchResult[] = limited.map(({ sortScore, ...rest }) => rest);

  return {
    results,
    total_matches: totalMatches,
  };
}

/**
 * FTS5-only keyword search for remote projects (CP-029.01).
 * Simplified version that runs against a remote sams.db opened readonly.
 * No vec0, no importance_score CTE — just FTS5 + metadata filters + scoring.
 */
function remoteKeywordSearch(
  db: Database,
  input: SearchInput,
  maxResults: number,
  projectId: string,
): SearchOutput {
  const query = input.query!;
  const sanitizedQuery = sanitizeFTS5Query(query);
  if (!sanitizedQuery) {
    return { results: [], total_matches: 0 };
  }

  try {
    // Build filter clause
    let filterClause = '';
    const filterParams: (string | number)[] = [];

    // CP-070 B-04: remote keyword fan-out quarantines retired rows in SQL; the mapping below
    // narrows the DB-derived type at runtime as well.
    filterClause += ` AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`;

    if (!input.include_archived) {
      filterClause += ' AND se.invalid_at IS NULL';
    }
    if (input.type) {
      filterClause += ' AND se.type = ?';
      filterParams.push(input.type);
    }
    if (input.section) {
      filterClause += ' AND (se.section = ? OR se.section LIKE ? || \'/%\')';
      filterParams.push(input.section, input.section);
    }
    if (input.since) {
      filterClause += ' AND se.modified_at >= ?';
      filterParams.push(input.since);
    }
    if (input.epistemic_status && input.epistemic_status.length > 0) {
      const placeholders = input.epistemic_status.map(() => '?').join(',');
      filterClause += ` AND se.epistemic_status IN (${placeholders})`;
      filterParams.push(...input.epistemic_status);
    }
    if (input.subject_type) {
      filterClause += ' AND se.subject_type = ?';
      filterParams.push(input.subject_type);
    }
    if (input.subject_id) {
      filterClause += ' AND se.subject_id = ?';
      filterParams.push(input.subject_id);
    }
    if (input.confidence_min !== undefined && input.confidence_min !== null) {
      filterClause += ' AND se.confidence >= ?';
      filterParams.push(input.confidence_min);
    }
    if (input.tags && input.tags.length > 0) {
      const tagPlaceholders = input.tags.map(() => '?').join(',');
      filterClause += ` AND (SELECT COUNT(*) FROM json_each(se.tags) WHERE json_each.value IN (${tagPlaceholders})) = ?`;
      filterParams.push(...input.tags, input.tags.length);
    }

    const sql = `
      SELECT se.entry_id, se.type, se.section, se.title, se.content,
             se.confidence, se.epistemic_status, se.modified_at,
             bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS raw_bm25
      FROM state_entries_fts fts
      JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ?
        ${filterClause}
      ORDER BY raw_bm25
      LIMIT ?
    `;

    const params: (string | number)[] = [sanitizedQuery, ...filterParams, maxResults];
    const rows = db.prepare(sql).all(...params) as Array<{
      entry_id: string; type: string; section: string | null; title: string | null;
      content: string; confidence: number; epistemic_status: string; modified_at: string;
      raw_bm25: number;
    }>;

    // CP-070 B-04: narrow before ranking so a retired row cannot occupy a rank slot.
    const results: SearchResult[] = rows.filter(row => isActiveEntryType(row.type)).map((row, idx) => {
      // Simple score: 1/(K_FTS + rank) for a single-source RRF-like score
      const score = 1.0 / (K_FTS + idx + 1);
      return {
        entry_id: row.entry_id,
        type: row.type as EntryType,
        section: row.section,
        title: row.title,
        content: row.content,
        score,
        highlight: generateHighlight(row.content, query),
        project_id: projectId,
        confidence: row.confidence,
        staleness_days: computeStaleness(row.modified_at),
      };
    });

    return {
      results,
      total_matches: results.length,
    };
  } catch (err) {
    samsDebug.warn('search', 'Remote keyword search error', {
      projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { results: [], total_matches: 0 };
  }
}

/**
 * Compute normalized BM25 for scoring breakdown (§5.2 step 1b).
 * tanh(-raw_bm25) — since raw_bm25 is negative, this produces [0, 1).
 * SQLite lacks TANH so we compute in JS: Math.tanh(-raw_bm25)
 */
export function normalizeBM25(rawBm25: number): number {
  return Math.tanh(-rawBm25);
}
