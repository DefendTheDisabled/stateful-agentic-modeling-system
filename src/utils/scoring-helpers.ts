/**
 * Shared scoring helper functions used across SAMS modules.
 * These MUST be shared — not duplicated in individual modules (HM note).
 * 
 * §6.2, §7.4.1 — effectiveConfidence and statusMultiplier
 */

import type { EpistemicStatus } from '../types.js';
import { LAPLACE_SMOOTHING_ALPHA, LAPLACE_SMOOTHING_SCALE, STATUS_MULTIPLIERS } from '../constants.js';

/**
 * Compute Laplace-smoothed effective confidence (§6.2, §7.4.1).
 * Applied at SCORING TIME ONLY — never stored.
 * 
 * Formula: effective_confidence = 0.95 × stored + 0.025
 * Bounds: [0.025, 0.975]
 * 
 * Used in: base_score (§6.2), final_score (§5.2 step 6)
 * Activation scoring (§6.11.2) uses raw activation_score directly, without these multipliers.
 */
export function effectiveConfidence(stored: number): number {
  return LAPLACE_SMOOTHING_SCALE * stored + LAPLACE_SMOOTHING_ALPHA;
}

/**
 * Get the scoring multiplier for an epistemic status (§6.2).
 * 
 * verified=1.00, asserted=1.00, hypothesis=0.75,
 * disputed=0.60, eliminated=0.25, superseded=0.10
 */
export function statusMultiplier(status: EpistemicStatus): number {
  return STATUS_MULTIPLIERS[status] ?? 1.0;
}

/**
 * The epistemic status → multiplier mapping object.
 * Exported for direct use in SQL CTE construction.
 */
export const epistemicStatusMap: Readonly<Record<EpistemicStatus, number>> = STATUS_MULTIPLIERS;
