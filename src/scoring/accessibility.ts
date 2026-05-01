/**
 * Module 3 — Accessibility Dynamics (§7.4)
 * Hybrid session-based decay: stability, retrieval_strength, effective_distance.
 *
 * ⚠ Stability uses avg_session_gap, NOT avg_useful_spacing_days (HM-03-007)
 * ⚠ TANH computed in application code via Math.tanh(), NOT in SQL (HM-01-002)
 * ⚠ avg_session_gap intra-session guard: only update spacing when session differs (HM-03-008)
 */

import {
  W_SESSION,
  W_CALENDAR,
  STABILITY_BASE,
  STABILITY_MIN,
  STABILITY_MAX,
  SPACING_BONUS_FACTOR,
  SPACING_NORMALIZATION,
  SPACING_CLAMP,
  RS_FLOOR,
  NEGATIVE_DAMPENING_THRESHOLDS,
  NEGATIVE_DAMPENING_FACTORS,
} from '../constants.js';

/**
 * Compute stability using hybrid session-based formula (§7.4, HM-03-006, HM-03-007).
 *
 * stability = clamp(LN(utilityMass + 1) × STABILITY_BASE × (1 + spacingBonus), MIN, MAX)
 *
 * where spacingBonus = SPACING_BONUS_FACTOR × tanh(MIN(avgSessionGap, SPACING_CLAMP) / SPACING_NORMALIZATION)
 * When avgSessionGap is NULL: spacingBonus = 0.
 *
 * STABILITY_BASE = 8.0, STABILITY_MIN = 3.0, STABILITY_MAX = 100.0
 * SPACING_BONUS_FACTOR = 0.5, SPACING_NORMALIZATION = 3.0, SPACING_CLAMP = 10.0
 *
 * Note: The production CTE (cte.ts) uses decayed_twem for the utility mass input
 * (CP-042 replaced access_utility_sum in the scoring pipeline). This JS function
 * retains the original parameter name for backward compatibility with tests.
 * The CTE uses decayed_twem > 1 as a guard for spacing bonus.
 * When utilityMass <= 1 or avgSessionGap is null, no spacing bonus is applied
 * (consistent with spec §6.2).
 */
export function computeStability(
  accessUtilitySum: number,
  avgSessionGap: number | null,
): number {
  const utilityComponent = Math.log(accessUtilitySum + 1); // LN(aus + 1)

  let spacingBonus = 0;
  if (accessUtilitySum > 1 && avgSessionGap != null) {
    const clampedGap = Math.min(avgSessionGap, SPACING_CLAMP);
    spacingBonus = SPACING_BONUS_FACTOR * Math.tanh(clampedGap / SPACING_NORMALIZATION);
  }

  const rawStability = utilityComponent * STABILITY_BASE * (1 + spacingBonus);

  return Math.max(STABILITY_MIN, Math.min(STABILITY_MAX, rawStability));
}

/**
 * Compute dynamic retrieval strength (§7.4).
 *
 * RS = MAX(RS_FLOOR, exp(-effectiveDistance / stability))
 *
 * ⚠ ALWAYS dynamically recomputed at scoring time.
 * The stored retrieval_strength column is a diagnostic cache ONLY.
 */
export function computeRetrievalStrength(
  effectiveDistance: number,
  stability: number,
): number {
  if (stability <= 0) return RS_FLOOR;
  return Math.max(RS_FLOOR, Math.exp(-effectiveDistance / stability));
}

/**
 * Compute hybrid effective_distance (session + calendar components, §7.4).
 *
 * Three-branch CASE:
 * 1. lastUsefulAccessedSessionIndex IS NOT NULL:
 *    W_SESSION × (currentSessionIndex - lastUsefulIdx) + W_CALENDAR × LN(1 + daysSinceUsefulAccess)
 * 2. createdSessionIndex IS NOT NULL (session-tracked, no useful access):
 *    W_SESSION × (currentSessionIndex - createdIdx) + W_CALENDAR × LN(1 + daysSinceCreation)
 * 3. Pre-migration fallback:
 *    W_SESSION × CEIL(daysSinceAccess / SESSION_ESTIMATE) + W_CALENDAR × LN(1 + daysSinceAccess)
 *
 * W_SESSION = 1.0, W_CALENDAR = 0.3
 */
export function computeHybridDecay(
  currentSessionIndex: number,
  lastUsefulAccessedSessionIndex: number | null,
  createdSessionIndex: number | null,
  daysSinceUsefulAccess: number | null,
  daysSinceCreation: number,
): number {
  if (lastUsefulAccessedSessionIndex != null && daysSinceUsefulAccess != null) {
    // Branch 1: has useful access history
    const sessionDistance = currentSessionIndex - lastUsefulAccessedSessionIndex;
    const calendarComponent = W_CALENDAR * Math.log(1 + daysSinceUsefulAccess);
    return W_SESSION * sessionDistance + calendarComponent;
  }

  if (createdSessionIndex != null) {
    // Branch 2: session-tracked but no useful access yet
    const sessionDistance = currentSessionIndex - createdSessionIndex;
    const calendarComponent = W_CALENDAR * Math.log(1 + daysSinceCreation);
    return W_SESSION * sessionDistance + calendarComponent;
  }

  // Branch 3: pre-migration fallback
  const estimatedSessions = Math.ceil(daysSinceCreation / 1.0); // SESSION_ESTIMATE_DAYS_PER_SESSION = 1.0
  const calendarComponent = W_CALENDAR * Math.log(1 + daysSinceCreation);
  return W_SESSION * estimatedSessions + calendarComponent;
}

/**
 * Apply negative feedback dampening to a score (§7.4).
 *
 * Thresholds: [3, 7] — NEGATIVE_DAMPENING_THRESHOLDS
 * Factors: [0.80, 0.70, 0.60] — NEGATIVE_DAMPENING_FACTORS
 *
 * negativeFeedbackCount < 3 → factor = 0.80
 * 3 <= count < 7 → factor = 0.70
 * count >= 7 → factor = 0.60
 *
 * Returns: score × factor
 */
export function applyNegativeDampening(
  score: number,
  negativeFeedbackCount: number,
): number {
  if (negativeFeedbackCount <= 0) return score;

  let factor: number;
  if (negativeFeedbackCount < NEGATIVE_DAMPENING_THRESHOLDS[0]) {
    factor = NEGATIVE_DAMPENING_FACTORS[0]; // 0.80
  } else if (negativeFeedbackCount < NEGATIVE_DAMPENING_THRESHOLDS[1]) {
    factor = NEGATIVE_DAMPENING_FACTORS[1]; // 0.70
  } else {
    factor = NEGATIVE_DAMPENING_FACTORS[2]; // 0.60
  }

  return score * factor;
}
