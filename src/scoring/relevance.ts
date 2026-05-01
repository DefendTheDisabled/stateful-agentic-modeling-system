/**
 * Module 3 — Relevance Scoring (§6.2)
 * Canonical scoring formulas for injection and search paths.
 *
 * ⚠ base_score (injection) ≠ importance_score (search)
 * ⚠ Content gate is sigmoid on INJECTION path only — search path has NO content gate
 * ⚠ Foundational entries get content_gate floor 0.40
 * ⚠ Phase matching uses json_each exact element match, NOT substring LIKE
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC on ALL ordering surfaces
 */

import {
  BASE_SCORE_WEIGHTS,
  CONTENT_GATE_CENTER,
  CONTENT_GATE_STEEPNESS,
  CONTENT_GATE_FOUNDATIONAL_FLOOR,
  CONTENT_GATE_DEFAULT_FLOOR,
  PHASE_BOOST_MULTIPLIER,
} from '../constants.js';

// Re-export shared helpers for module API consistency
export { effectiveConfidence } from '../utils/scoring-helpers.js';
export { statusMultiplier as computeStatusMultiplier } from '../utils/scoring-helpers.js';

/**
 * Compute raw_base_score: the weighted sum of four normalized components (§6.2).
 *
 * raw_base_score = 0.40 × retrievalStrength + 0.20 × normStorage + 0.25 × normAccess + 0.15 × normDerived
 *
 * All inputs should be pre-normalized to [0, 1]:
 *   - retrievalStrength: dynamic current_retrieval_strength (NOT stored column)
 *   - normStorage: MIN(storage_strength / 5.0, 1.0)
 *   - normAccess: MIN(1.0, Bayesian posterior of TWU/TWEM) — CP-042 replaced access_utility_sum
 *   - normDerived: MIN(times_derived / 5.0, 1.0)
 *
 * Note: access_utility_sum is retained as a diagnostic column; scoring uses
 * the Bayesian posterior MIN(1.0, (κ₀μ₀ + TWU) / (κ₀ + TWEM)) for this component.
 *
 * CP-038: Subject Halo blending removed — uses direct current_retrieval_strength.
 */
export function computeRawBaseScore(
  retrievalStrength: number,
  normStorageStrength: number,
  normAccessFrequency: number,
  normTimesDerived: number,
): number {
  return (
    BASE_SCORE_WEIGHTS.retrieval_strength * retrievalStrength +
    BASE_SCORE_WEIGHTS.storage_strength * normStorageStrength +
    BASE_SCORE_WEIGHTS.access_frequency * normAccessFrequency +
    BASE_SCORE_WEIGHTS.times_derived * normTimesDerived
  );
}

/**
 * Compute sigmoid content gate (§6.2, HM-03-003).
 *
 * sigmoid_gate(x) = 1 / (1 + exp(-STEEPNESS × (x - CENTER)))
 * content_gate = MAX(sigmoid_gate(cosineSim), floor)
 *
 * floor = 0.40 for foundational entries (CONTENT_GATE_FOUNDATIONAL_FLOOR)
 * floor = 0.10 for non-foundational (CONTENT_GATE_DEFAULT_FLOOR)
 *
 * ⚠ Injection path ONLY — search path does NOT use content_gate.
 * When no user_prompt or embeddings unavailable: return 1.0 (bypass).
 * When entry lacks embedding: return floor value.
 */
export function computeContentGate(
  cosineSim: number,
  foundational: boolean,
): number {
  const floor = foundational
    ? CONTENT_GATE_FOUNDATIONAL_FLOOR
    : CONTENT_GATE_DEFAULT_FLOOR;

  const sigmoid =
    1.0 / (1.0 + Math.exp(-CONTENT_GATE_STEEPNESS * (cosineSim - CONTENT_GATE_CENTER)));

  return Math.max(sigmoid, floor);
}

/**
 * Compute phase_boost using exact tag match (§6.2, HM-03-011).
 *
 * Returns PHASE_BOOST_MULTIPLIER (1.3) if:
 *   - currentPhase is an exact element in tags array, OR
 *   - section equals currentPhase (exact match), OR
 *   - section starts with currentPhase + '/' (slash-delimited descendant)
 * Otherwise returns 1.0.
 *
 * ⚠ Uses exact element match on tags, NOT substring matching.
 */
export function computePhaseBoost(
  tags: string[] | null,
  section: string | null,
  currentPhase: string | null,
): number {
  if (currentPhase == null || currentPhase === '') {
    return 1.0;
  }

  // Check tags for exact phase match
  if (tags != null && tags.includes(currentPhase)) {
    return PHASE_BOOST_MULTIPLIER;
  }

  // Check section for exact match or slash-delimited descendant
  if (section != null) {
    if (section === currentPhase || section.startsWith(currentPhase + '/')) {
      return PHASE_BOOST_MULTIPLIER;
    }
  }

  return 1.0;
}

/**
 * Compute full base_score for INJECTION path (§6.2, canonical definition, HM-03-002).
 *
 * base_score = rawBase × contentGate × effectiveConfidence × statusMultiplier × phaseBoost
 *
 * ⚠ This is the INJECTION formula. Search uses importance_score instead.
 * ⚠ content_gate is applied here — it's computed in app code, not SQL.
 */
export function computeBaseScore(
  rawBase: number,
  contentGate: number,
  effectiveConfidence: number,
  statusMultiplier: number,
  phaseBoost: number,
): number {
  return rawBase * contentGate * effectiveConfidence * statusMultiplier * phaseBoost;
}

/**
 * Compute importance_score for SEARCH path (§6.2 L2478).
 *
 * importance_score = rawBase × phaseBoost
 *
 * ⚠ NO confidence, status, or content_gate — those are applied post-RRF (§5.2 step 6).
 */
export function computeImportanceScore(
  rawBase: number,
  phaseBoost: number,
): number {
  return rawBase * phaseBoost;
}
