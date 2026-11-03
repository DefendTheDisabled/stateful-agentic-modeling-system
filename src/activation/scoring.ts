/**
 * Module 6 — Activation Scoring (§6.11.2, §6.11.3)
 *
 * Computes activation_score and effective_activation for stimulus candidates,
 * then applies awareness, novelty, and threshold gates.
 *
 * Formula (§6.11.2):
 *   activation_score = w_trigger × trigger_match
 *                    + w_keyword × fts5_rank_normalized
 *                    + w_semantic × cosine_similarity     (hybrid/semantic modes)
 *                    + subject_activation_bonus
 *   effective_activation = activation_score  (raw match quality — no confidence/status multipliers)
 *
 * Mode 2 is discovery, not curation. Asymmetric cost: missing a relevant entry is worse
 * than surfacing a low-confidence one. Confidence/status multipliers remain in Mode 1
 * injection scoring (§6.2) and Mode 3 search scoring (§5.2).
 *
 * ⚠ Subject-match alone CANNOT cross 0.45 in trigger mode (Decision 46, HM-06-004)
 * ⚠ Awareness gate: injection_log.still_in_context = 1 entries locked out (HM-06-006)
 */

import { Database } from 'bun:sqlite';
import type { SessionContext, EpistemicStatus, EmbeddingProvider } from '../types.js';
import { eligibleRowidsSql } from '../embedding/vector-space.js';
import { withSearchReadSnapshot } from '../read/search-experiment.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import type { StimulusCandidate } from './stimulus.js';
import type { ActivationMode } from '../types.js';
import {
  ACTIVATION_WEIGHT_PROFILES,
  ACTIVATION_THRESHOLD,
  NOVELTY_GATE_THRESHOLD,
  SUBJECT_ACTIVATION_BONUS,
} from '../constants.js';
import { samsDebug } from '../core/debug.js';
import { cosineSimilarity } from '../utils/math.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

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
 * Normalize FTS5 BM25 rank to [0, 1] range (CP-035 Bug C fix).
 *
 * §6.11.2: `abs(fts_rank) / (1.0 + abs(fts_rank))`
 * BM25 scores are negative in SQLite FTS5; more negative = better match.
 * Strong matches (large |rank|) → high normalized score.
 * Weak matches (small |rank|) → low normalized score.
 * Subject-match candidates have fts_rank = 0.0 → normalized = 0.0 (but
 * their keyword_contribution is forced to 0.0 in scoring anyway).
 */
export function normalizeFtsRank(ftsRank: number): number {
  const abs = Math.abs(ftsRank);
  return abs / (1.0 + abs);
}

// ─── Trigger Detection ──────────────────────────────────────

/**
 * Check whether an entry has usable trigger phrases (CP-035 Bug B).
 * Treats null, empty string, '[]', 'null', and arrays with no valid
 * string entries as absent.
 */
export function candidateHasUsableTriggers(triggersJson: string | null): boolean {
  if (!triggersJson) return false;
  try {
    const parsed = JSON.parse(triggersJson);
    return Array.isArray(parsed) && parsed.some(
      (t: unknown) => typeof t === 'string' && t.length > 0,
    );
  } catch {
    return false;
  }
}

// ─── Activation Scoring ─────────────────────────────────────

/**
 * Get the weight profile for an activation mode (§6.11.2, CP-016).
 */
export function getWeightProfile(activationMode: ActivationMode): { trigger: number; keyword: number; semantic: number } {
  // CP-047 Rev 3: `'disabled'` is grouped with `'trigger'` for type-completeness only — it is
  // UNREACHABLE from production. scoreActivation (the sole caller of getWeightProfile) runs only
  // inside the engine's Step 3a, which is gated on `mode !== 'disabled'` (engine.ts), so
  // getWeightProfile is never invoked with `'disabled'`. Under Rev 3 the engine no longer returns
  // unconditionally on `'disabled'` (it still runs the critical-entry monitor, §6.11.0, when
  // mode === 'disabled'), but the semantic scoring path stays gated off → this branch remains
  // dead. A disabled session produces zero semantic activations.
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
 * Apply per-entry trigger weight redistribution when triggers are absent (CP-035 Bug B).
 *
 * §6.11.2: When a candidate has no usable trigger phrases, the trigger weight
 * is redistributed proportionally to keyword and semantic weights. This ensures
 * entries are not penalized for lacking an optional signal while preserving
 * trigger precision for entries that have it.
 *
 * For hybrid mode with empty triggers: keyword ≈ 0.286, semantic ≈ 0.714.
 */
export function getEffectiveWeights(
  baseWeights: { trigger: number; keyword: number; semantic: number },
  hasTriggers: boolean,
): { trigger: number; keyword: number; semantic: number } {
  if (hasTriggers || baseWeights.trigger === 0) {
    return baseWeights;
  }
  const remaining = baseWeights.keyword + baseWeights.semantic;
  if (remaining === 0) return baseWeights; // degenerate case
  return {
    trigger: 0,
    keyword: baseWeights.keyword / remaining,
    semantic: baseWeights.semantic / remaining,
  };
}

/**
 * Score a single activation candidate.
 *
 * §6.11.2 formula:
 *   activation_score = trigger_weight × trigger_match
 *                    + keyword_weight × fts5_rank_normalized
 *                    + semantic_weight × cosine_similarity  (hybrid/semantic modes)
 *                    + subject_activation_bonus
 *   effective_activation = activation_score  (raw match quality, no multipliers — CP-043)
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
  const baseWeights = getWeightProfile(activationMode);

  // CP-035 Bug B: Per-entry weight redistribution when triggers absent
  const hasTriggers = candidateHasUsableTriggers(candidate.triggers);
  const weights = getEffectiveWeights(baseWeights, hasTriggers);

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

  // Effective activation (§6.11.2, CP-043: raw match quality, no multipliers)
  const effectiveAct = activationScore;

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
 * 2. **Semantic novelty gate**: entries with cosine ≥ 0.90 to any in-context
 *    entry are suppressed. Degrades to awareness-only when embeddings unavailable.
 * 3. **Threshold gate**: effective_activation must be ≥ ACTIVATION_THRESHOLD (0.45).
 */
export function applyGates(
  db: Database,
  candidates: ScoredCandidate[],
  sessionState: SessionContext,
  embeddingProvider?: EmbeddingProvider | null,
  vecAvailable?: boolean,
): ScoredCandidate[] {
  // Gate 1: Awareness gate is applied in stimulus detection SQL (§6.11.1).
  // No additional filtering needed here for awareness.

  // Gate 2: Semantic novelty gate (§6.11.3)
  // When embeddings + vec0 are available, suppress candidates semantically redundant
  // with in-context entries. Otherwise degrades to awareness gate only (fail-open).
  let surviving = candidates.filter(candidate => isActiveEntryType(candidate.type));
  if (embeddingProvider && vecAvailable && surviving.length) {
    try {
      surviving = withSearchReadSnapshot(db, () => semanticNoveltyGate(
        db, surviving, sessionState, embeddingProvider, vecAvailable,
      ));
    } catch { /* Unavailable vector reads retain the existing awareness-only degradation. */ }
  }

  // Gate 3: Threshold gate
  surviving = surviving.filter(c => c.effective_activation >= ACTIVATION_THRESHOLD);

  return surviving;
}

/**
 * Semantic novelty gate (§6.11.3).
 *
 * When embeddings + vec0 are available: suppresses candidates with cosine ≥ 0.90
 * to any entry already in context (semantically redundant).
 *
 * Degradation: when embeddings or vec0 unavailable, returns all candidates
 * unchanged (fail-open — awareness gate handles exact-ID dedup).
 */
function semanticNoveltyGate(
  db: Database,
  candidates: ScoredCandidate[],
  sessionState: SessionContext,
  embeddingProvider?: EmbeddingProvider | null,
  vecAvailable?: boolean,
): ScoredCandidate[] {
  // Graceful degradation: no embeddings or no vec0 → return unchanged (§6.11.3)
  if (!embeddingProvider || !vecAvailable) {
    return candidates;
  }

  if (candidates.length === 0) {
    return candidates;
  }

  // Step 1: Fetch embeddings for in-context entries
  // Join injection_log (still_in_context=1) with vec_state_entries to get embeddings
  let inContextEmbeddings: Float32Array[];
  try {
    const mode = embeddingProvider.embeddingMode ?? 'gpu';
    const eligible = eligibleRowidsSql(db, 'vec_state_entries', undefined, undefined, [], mode);
    const rows = db.prepare(`
      SELECT DISTINCT se.type, vse.content_embedding
      FROM injection_log il
      JOIN state_entries se ON se.id = il.state_entry_id
      JOIN vec_state_entries vse ON vse.rowid = se.id
      WHERE il.session_id = ? AND il.still_in_context = 1
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND vse.rowid IN (${eligible.sql})
    `).all(sessionState.session_id, ...eligible.params as any[]) as Array<{ type: string; content_embedding: Uint8Array }>;

    inContextEmbeddings = rows
      .filter(row => isActiveEntryType(row.type))
      .map(r => r.content_embedding)
      .filter((e): e is Uint8Array => e != null && e.length > 0)
      .map(blob => new Float32Array(new Uint8Array(blob).buffer));
  } catch (err) {
    // vec_state_entries table may not exist or query may fail → degrade gracefully
    samsDebug.warn('activation', 'Novelty gate query failed — gate disabled for this cycle', {
      error: err instanceof Error ? err.message : String(err),
    });
    return candidates;
  }

  // No in-context embeddings → nothing to compare against → pass all through
  if (inContextEmbeddings.length === 0) {
    return candidates;
  }

  // Step 2: For each candidate, get its embedding and check novelty
  return candidates.filter(candidate => {
    if (!isActiveEntryType(candidate.type)) return false;

    let candidateEmbedding: Float32Array | null = null;
    try {
      const mode = embeddingProvider.embeddingMode ?? 'gpu';
      const eligible = eligibleRowidsSql(db, 'vec_state_entries', undefined, undefined, [], mode);
      const row = db.prepare(`
        SELECT se.type, vse.content_embedding
        FROM state_entries se
        LEFT JOIN vec_state_entries vse ON vse.rowid = se.id AND vse.rowid IN (${eligible.sql})
        WHERE se.entry_id = ?
      `).get(...eligible.params as any[], candidate.entry_id) as { type: string; content_embedding: Uint8Array } | null;

      // A direct inactive target is not equivalent to a missing embedding: fail closed.
      if (row && !isActiveEntryType(row.type)) return false;

      candidateEmbedding = row?.content_embedding
        ? new Float32Array(new Uint8Array(row.content_embedding).buffer)
        : null;
    } catch {
      // Can't get embedding → pass through (fail-open)
      return true;
    }

    if (!candidateEmbedding || candidateEmbedding.length === 0) {
      // No embedding for this candidate → pass through (fail-open)
      return true;
    }

    // Step 3: Compute max cosine similarity against all in-context embeddings
    let maxSim = 0;
    for (const inContextEmb of inContextEmbeddings) {
      try {
        const sim = cosineSimilarity(candidateEmbedding, inContextEmb);
        if (sim > maxSim) maxSim = sim;
      } catch {
        // Dimension mismatch or other error → skip this comparison
        continue;
      }
    }

    // Step 4: Suppress if maxSim ≥ NOVELTY_GATE_THRESHOLD (0.90)
    // novelty = 1.0 - maxSim; suppress if novelty < 0.10 (i.e., maxSim ≥ 0.90)
    return maxSim < NOVELTY_GATE_THRESHOLD;
  });
}
