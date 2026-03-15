/**
 * Module 3 — Confidence Dynamics (§7.4.1)
 * Bayesian confidence updates: reinforce, contradict, access boost, consolidate, confirm.
 *
 * ⚠ Laplace smoothing is universal including activation (HM-03-010)
 *   — effectiveConfidence = 0.95 × stored + 0.025, bounds [0.025, 0.975]
 *   — applied at SCORING TIME ONLY, never stored
 * ⚠ These functions update the RAW confidence value (stored column).
 *   — effectiveConfidence is a separate, read-only transform.
 */

import {
  CONFIDENCE_REINFORCE_RATE,
  CONFIDENCE_CONTRADICTION_FACTOR,
  CONFIDENCE_MERGE_PENALTY,
  CONFIDENCE_ACCESS_BOOST_RATE,
  CONFIDENCE_EXPLICIT_FLOOR,
} from '../constants.js';

// Re-export effectiveConfidence for module API consistency
export { effectiveConfidence } from '../utils/scoring-helpers.js';

/**
 * REINFORCE confidence (§7.4.1).
 * Used when AUDN detects near-duplicate (cosine ≥ 0.92) or exact hash match.
 *
 * new = old + CONFIDENCE_REINFORCE_RATE × (1 - old)
 * new = old + 0.15 × (1 - old)
 *
 * Approaches 1.0 asymptotically. Sets confidence_source = 'bayesian'.
 */
export function reinforceConfidence(current: number): number {
  return Math.min(1.0, current + CONFIDENCE_REINFORCE_RATE * (1.0 - current));
}

/**
 * Contradiction halves confidence (§7.4.1).
 * Used when entry is superseded or validation finding is applied.
 *
 * new = old × CONFIDENCE_CONTRADICTION_FACTOR
 * new = old × 0.5
 *
 * Multiple findings compound: two high-severity → 25% of original.
 */
export function contradictConfidence(current: number): number {
  return current * CONFIDENCE_CONTRADICTION_FACTOR;
}

/**
 * Access boost — Testing Effect (§7.4.1).
 * Tiny confidence increase on each useful retrieval.
 *
 * new = old + CONFIDENCE_ACCESS_BOOST_RATE × (1 - old)
 * new = old + 0.02 × (1 - old)
 *
 * Prevents access alone from inflating confidence — 0.02 is intentionally small.
 */
export function accessBoostConfidence(current: number): number {
  return Math.min(1.0, current + CONFIDENCE_ACCESS_BOOST_RATE * (1.0 - current));
}

/**
 * Consolidate (merge) confidence (§7.4.1).
 * Applied when multiple entries are merged via sams_merge.
 *
 * new = mean(sourceConfidences) × CONFIDENCE_MERGE_PENALTY
 * new = mean(sources) × 0.9
 *
 * Sets confidence_source = 'derived' (unless all sources are 'explicit').
 */
export function consolidateConfidence(sourceConfidences: number[]): number {
  if (sourceConfidences.length === 0) return 0;
  const mean =
    sourceConfidences.reduce((sum, c) => sum + c, 0) / sourceConfidences.length;
  return mean * CONFIDENCE_MERGE_PENALTY;
}

/**
 * Confirm confidence — explicit user confirmation (§7.4.1).
 *
 * new = max(CONFIDENCE_EXPLICIT_FLOOR, old)
 * new = max(0.95, old)
 *
 * Guarantees a minimum floor from user confirmation.
 */
export function confirmConfidence(current: number): number {
  return Math.max(CONFIDENCE_EXPLICIT_FLOOR, current);
}
