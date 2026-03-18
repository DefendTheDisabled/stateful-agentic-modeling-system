/**
 * Module 6 — Activation Scoring (§6.11.2, §6.11.3)
 *
 * Computes activation_score and effective_activation for stimulus candidates,
 * then applies awareness, novelty, and threshold gates.
 *
 * Formula (§6.11.2):
 *   activation_score = w_trigger × trigger_match
 *                    + w_keyword × fts5_rank_normalized
 *                    + w_semantic × cosine_similarity     (Phase 2 only)
 *                    + subject_activation_bonus
 *   effective_activation = activation_score × effectiveConfidence × statusMultiplier
 *
 * ⚠ Use effectiveConfidence() and statusMultiplier() from scoring-helpers — do NOT duplicate
 * ⚠ Subject-match alone CANNOT cross 0.65 in trigger mode (Decision 46, HM-06-004)
 * ⚠ Awareness gate: injection_log.still_in_context = 1 entries locked out (HM-06-006)
 */

import { Database } from 'bun:sqlite';
import type { SessionContext, EpistemicStatus } from '../types.js';
import type { StimulusCandidate } from './stimulus.js';
import type { ActivationMode } from '../types.js';
import {
  ACTIVATION_WEIGHTS_PHASE1,
  ACTIVATION_WEIGHT_PROFILES,
  ACTIVATION_THRESHOLD,
  NOVELTY_GATE_THRESHOLD,
  SUBJECT_ACTIVATION_BONUS,
} from '../constants.js';
import { effectiveConfidence, statusMultiplier } from '../utils/scoring-helpers.js';
import { cosineSimilarity } from '../utils/math.js';

// ─── Internal Types ──────────────────────────────────────────

/** Candidate after scoring, ready for gate filtering */
export interface ScoredCandidate {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  content: string;
  compact_summary: string | null;
  section: string | null;
  confidence: number;
  epistemic_status: EpistemicStatus;
  activation_score: number;
  effective_activation: number;
  trigger_match: number;
  keyword_score: number;
  subject_bonus: number;
  match_sources: ('trigger' | 'keyword' | 'semantic' | 'subject')[];
}

// ─── FTS5 Rank Normalization ────────────────────────────────

/**
 * Normalize FTS5 BM25 rank to [0, 1] range.
 *
 * §6.11.2: `1.0 / (1.0 + abs(fts_rank))`
 * BM25 scores are negative in SQLite FTS5; lower = better match.
 * Subject-match candidates have fts_rank = 0.0 → normalized = 1.0 (but
 * their keyword_contribution is forced to 0.0 in scoring).
 */
export function normalizeFtsRank(ftsRank: number): number {
  return 1.0 / (1.0 + Math.abs(ftsRank));
}

// ─── Activation Scoring ─────────────────────────────────────

/**
 * Get the weight profile for an activation mode (§6.11.2, CP-016).
 */
export function getWeightProfile(activationMode: ActivationMode): { trigger: number; keyword: number; semantic: number } {
  if (activationMode === 'trigger' || activationMode === 'disabled') {
    return { ...ACTIVATION_WEIGHT_PROFILES.trigger };
  }
  if (activationMode === 'semantic') {
    return { ...ACTIVATION_WEIGHT_PROFILES.semantic };
  }
  // hybrid (default)
  return { ...ACTIVATION_WEIGHT_PROFILES.hybrid };
}

/**
 * Score a single activation candidate.
 *
 * §6.11.2 formula:
 *   activation_score = trigger_weight × trigger_match
 *                    + keyword_weight × fts5_rank_normalized
 *                    + semantic_weight × cosine_similarity  (hybrid/semantic modes)
 *                    + subject_activation_bonus
 *   effective_activation = activation_score × effectiveConfidence × statusMultiplier
 *
 * For subject-match candidates (no FTS5 hit), keyword_contribution = 0.0
 * regardless of fts_rank normalization (§6.11.2).
 *
 * @param activationMode - The resolved activation mode (default: 'trigger' for backward compat)
 */
export function scoreActivation(
  candidate: StimulusCandidate,
  _sessionState: SessionContext,
  activationMode: ActivationMode = 'trigger',
): ScoredCandidate {
  const weights = getWeightProfile(activationMode);

  // Trigger component
  const triggerComponent = weights.trigger * candidate.trigger_match;

  // Keyword component — 0.0 when candidate has no keyword match source (§6.11.2)
  // This covers subject-only AND semantic-only candidates; prevents phantom boost
  // from fts_rank=0.0 normalizing to 1.0 for non-FTS5 candidates.
  const hasKeywordSource = candidate.match_sources.includes('keyword');
  const keywordNormalized = normalizeFtsRank(candidate.fts_rank);
  const keywordComponent = hasKeywordSource ? weights.keyword * keywordNormalized : 0.0;

  // Semantic component (§6.11.2, CP-016)
  const cosineSim = candidate.cosine_similarity ?? 0.0;
  const semanticComponent = weights.semantic * cosineSim;

  // Subject activation bonus (§6.11.2)
  const subjectBonus = candidate.subject_match ? SUBJECT_ACTIVATION_BONUS : 0.0;

  // Activation score
  const activationScore = triggerComponent + keywordComponent + semanticComponent + subjectBonus;

  // Effective activation (§6.11.2)
  const effConf = effectiveConfidence(candidate.confidence);
  const statusMult = statusMultiplier(candidate.epistemic_status);
  const effectiveAct = activationScore * effConf * statusMult;

  return {
    id: candidate.id,
    entry_id: candidate.entry_id,
    title: candidate.title,
    type: candidate.type,
    content: candidate.content,
    compact_summary: candidate.compact_summary,
    section: candidate.section,
    confidence: candidate.confidence,
    epistemic_status: candidate.epistemic_status,
    activation_score: activationScore,
    effective_activation: effectiveAct,
    trigger_match: candidate.trigger_match,
    keyword_score: hasKeywordSource ? keywordNormalized : 0.0,
    subject_bonus: subjectBonus,
    match_sources: candidate.match_sources,
  };
}

// ─── Gate Application ───────────────────────────────────────

/**
 * Apply activation gates to filter candidates (§6.11.3).
 *
 * Gates applied in order:
 * 1. **Awareness gate**: entries with injection_log.still_in_context = 1
 *    are locked out (unless version changed). Already applied in stimulus
 *    detection SQL — this function handles the semantic novelty and threshold gates.
 * 2. **Semantic novelty gate**: entries with cosine ≥ 0.85 to any in-context
 *    entry are suppressed (Phase 2 only; degrades to awareness-only in Phase 1).
 * 3. **Threshold gate**: effective_activation must be ≥ ACTIVATION_THRESHOLD (0.65).
 */
export function applyGates(
  db: Database,
  candidates: ScoredCandidate[],
  sessionState: SessionContext,
): ScoredCandidate[] {
  // Gate 1: Awareness gate is applied in stimulus detection SQL (§6.11.1).
  // No additional filtering needed here for awareness.

  // Gate 2: Semantic novelty gate (§6.11.3)
  // Phase 1: degrades to exact-ID dedup only (awareness gate handles it).
  // When embeddings are available, check cosine similarity against in-context entries.
  // For now, this is a no-op in Phase 1 — the function signature supports Phase 2 extension.
  let surviving = semanticNoveltyGate(db, candidates, sessionState);

  // Gate 3: Threshold gate
  surviving = surviving.filter(c => c.effective_activation >= ACTIVATION_THRESHOLD);

  return surviving;
}

/**
 * Semantic novelty gate (§6.11.3).
 *
 * In Phase 2 with embeddings: suppresses candidates with cosine ≥ 0.85
 * to any entry already in context.
 *
 * Phase 1 degradation: exact-ID dedup only (handled by awareness gate in SQL).
 * This function returns all candidates unchanged in Phase 1.
 */
function semanticNoveltyGate(
  _db: Database,
  candidates: ScoredCandidate[],
  _sessionState: SessionContext,
): ScoredCandidate[] {
  // Phase 1: no embeddings available for novelty computation.
  // Degrades to awareness gate only (§6.11.3: "fail-open — more notifications
  // are allowed, but no useful notifications are suppressed").
  //
  // Phase 2 implementation would:
  // 1. Get embeddings for in-context entries from vec_state_entries
  // 2. Get embeddings for each candidate
  // 3. Compute max cosine similarity to any in-context entry
  // 4. Filter candidates with cosine ≥ NOVELTY_GATE_THRESHOLD (0.85)
  return candidates;
}
