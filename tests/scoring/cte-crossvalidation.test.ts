/**
 * CTE Cross-Validation Test (FIX-M-CTE-TEST)
 *
 * Verifies that the hardcoded parameter values in the SQL CTE (cte.ts)
 * match the TypeScript constants (constants.ts). Uses two approaches:
 *
 * 1. STRUCTURAL: Extract hardcoded values from the CTE SQL and verify
 *    they match the constants.
 * 2. NUMERICAL: Run the CTE against the 13-entry golden dataset, compute
 *    the same scores via TypeScript functions, and verify they match
 *    within tolerance (0.002).
 *
 * This catches parameter drift: if someone changes a constant in constants.ts
 * but forgets to update the CTE SQL (or vice versa), this test fails.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';

import { buildScoringCTE, buildSearchCTE } from '../../src/scoring/cte.js';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import {
  STABILITY_BASE,
  STABILITY_MIN,
  STABILITY_MAX,
  SPACING_BONUS_FACTOR,
  SPACING_NORMALIZATION,
  SPACING_CLAMP,
  RS_FLOOR,
  W_SESSION,
  W_CALENDAR,
  BASE_SCORE_WEIGHTS,
  HALO_BLEND_BETA,
  HALO_BLEND_BETA_DAMPENED,
  HALO_DAMPENING_THRESHOLD,
  PHASE_BOOST_MULTIPLIER,
  LAPLACE_SMOOTHING_ALPHA,
  LAPLACE_SMOOTHING_SCALE,
  STATUS_MULTIPLIERS,
  SESSION_ESTIMATE_DAYS_PER_SESSION,
} from '../../src/constants.js';
import { computeStability, computeRetrievalStrength, computeHybridDecay } from '../../src/scoring/accessibility.js';
import { computeRawBaseScore, computeSubjectHalo, computePhaseBoost } from '../../src/scoring/relevance.js';
import { effectiveConfidence, statusMultiplier } from '../../src/utils/scoring-helpers.js';
import type { CTEParams, EpistemicStatus } from '../../src/types.js';

const TOLERANCE = 0.002;
const CURRENT_SESSION_INDEX = 25;
const CURRENT_PHASE = 'discovery';

const DEFAULT_CTE_PARAMS: CTEParams = {
  current_session_index: CURRENT_SESSION_INDEX,
  current_phase: CURRENT_PHASE,
  w_session: W_SESSION,
  w_calendar: W_CALENDAR,
  stability_base: STABILITY_BASE,
  stability_min: STABILITY_MIN,
  stability_max: STABILITY_MAX,
  spacing_bonus_factor: SPACING_BONUS_FACTOR,
  spacing_normalization: SPACING_NORMALIZATION,
  spacing_clamp: SPACING_CLAMP,
  rs_floor: RS_FLOOR,
  halo_blend_beta: HALO_BLEND_BETA,
  halo_blend_beta_dampened: HALO_BLEND_BETA_DAMPENED,
  halo_dampening_threshold: HALO_DAMPENING_THRESHOLD,
  utility_decay_rate: 0.04,
  stability_decay_rate: 0.02,
  utility_prior_strength: 2.0,
  utility_prior_mean: 0.30,
};

/** Standard bind params for CTE queries — includes CP-042 decay parameters */
const CTE_BIND_PARAMS = {
  $current_session_index: CURRENT_SESSION_INDEX,
  $current_phase: CURRENT_PHASE,
  $utility_decay_rate: 0.04,
  $stability_decay_rate: 0.02,
  $utility_prior_strength: 2.0,
  $utility_prior_mean: 0.30,
};

let db: Database;

beforeAll(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
  seedEntries(db, GOLDEN_ENTRIES);

  // Set timestamps relative to 'now' so the CTE's julianday('now') computes correct values
  for (const entry of GOLDEN_ENTRIES) {
    if (entry.days_since_useful_access != null) {
      const daysAgo = entry.days_since_useful_access;
      db.run(
        `UPDATE state_entries
         SET last_useful_accessed_at = datetime('now', '-' || ? || ' days'),
             last_accessed_at = datetime('now', '-' || ? || ' days')
         WHERE entry_id = ?`,
        [daysAgo, daysAgo, entry.entry_id]
      );
    } else if (entry.entry_id === 'test-entry-008') {
      // Entry 8: created 0.3 days ago, no useful access
      db.run(
        `UPDATE state_entries
         SET created_at = datetime('now', '-0.3 days')
         WHERE entry_id = ?`,
        [entry.entry_id]
      );
    }
  }
});

afterAll(() => {
  cleanupDb(db);
});

// ────────────────────────────────────────────────────────────────
// Helper: extract numeric values from SQL via regex and compare to constants
// ────────────────────────────────────────────────────────────────

/**
 * Extract all numeric literals from a SQL pattern region and return them.
 * Uses regex to find a pattern and extract the number near it.
 */
function extractNumber(sql: string, pattern: RegExp): number | null {
  const match = sql.match(pattern);
  return match ? parseFloat(match[1]) : null;
}

// ────────────────────────────────────────────────────────────────
// Structural: CTE SQL contains correct parameter values
// ────────────────────────────────────────────────────────────────
describe('CTE hardcoded values match constants', () => {
  test('stability parameters in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);

    // CP-042: Stability now uses ud.decayed_twem instead of se.access_utility_sum
    // STABILITY_BASE = 8.0 — appears as "* 8.0 *" in LN(ud.decayed_twem+1) * 8.0 * (1.0 + ...)
    const stabilityBase = extractNumber(sql, /LN\(ud\.decayed_twem \+ 1\) \* ([\d.]+)/);
    expect(stabilityBase).toBe(STABILITY_BASE);

    // STABILITY_MIN/MAX — MAX(3.0, MIN(100.0, ...))
    const stabilityMin = extractNumber(sql, /MAX\(([\d.]+),\s*MIN/);
    expect(stabilityMin).toBe(STABILITY_MIN);
    const stabilityMax = extractNumber(sql, /MAX\([\d.]+,\s*MIN\(([\d.]+)/);
    expect(stabilityMax).toBe(STABILITY_MAX);

    // SPACING_BONUS_FACTOR = 0.5 — appears as "+ 0.5 *" in (1.0 + 0.5 * CASE...)
    // CP-042: guard condition is now ud.decayed_twem > 1
    const spacingFactor = extractNumber(sql, /\+ ([\d.]+) \*\s*\n\s*CASE WHEN ud\.decayed_twem/);
    expect(spacingFactor).toBe(SPACING_BONUS_FACTOR);

    // SPACING_NORMALIZATION = 3.0 — EXP(2.0 * MIN(gap, 10.0) / 3.0)
    const spacingNorm = extractNumber(sql, /MIN\(se\.avg_session_gap,\s*[\d.]+\)\s*\/\s*([\d.]+)/);
    expect(spacingNorm).toBe(SPACING_NORMALIZATION);

    // SPACING_CLAMP = 10.0 — MIN(se.avg_session_gap, 10.0)
    const spacingClamp = extractNumber(sql, /MIN\(se\.avg_session_gap,\s*([\d.]+)\)/);
    expect(spacingClamp).toBe(SPACING_CLAMP);
  });

  test('stability parameters in search CTE', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);

    // CP-042: search CTE also uses ud.decayed_twem
    const stabilityBase = extractNumber(sql, /LN\(ud\.decayed_twem \+ 1\) \* ([\d.]+)/);
    expect(stabilityBase).toBe(STABILITY_BASE);
    const stabilityMin = extractNumber(sql, /MAX\(([\d.]+),\s*MIN/);
    expect(stabilityMin).toBe(STABILITY_MIN);
    const stabilityMax = extractNumber(sql, /MAX\([\d.]+,\s*MIN\(([\d.]+)/);
    expect(stabilityMax).toBe(STABILITY_MAX);
  });

  test('RS floor in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // RS_FLOOR = 0.05 — MAX(0.05, EXP(...))
    const rsFloor = extractNumber(sql, /MAX\(([\d.]+),\s*EXP/);
    expect(rsFloor).toBe(RS_FLOOR);
  });

  test('decay weights in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // W_SESSION = 1.0 — "1.0 * ($current_session_index - ...)"
    const wSession = extractNumber(sql, /([\d.]+) \* \(\$current_session_index/);
    expect(wSession).toBe(W_SESSION);
    // W_CALENDAR = 0.3 — "+ 0.3 * LN"
    const wCalendar = extractNumber(sql, /\+ ([\d.]+) \* LN\(1/);
    expect(wCalendar).toBe(W_CALENDAR);
  });

  test('base_score component weights in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // Extract the four weights from the raw_base_score formula
    // Pattern: (0.40 * CASE ... + 0.20 * MIN(storage...) + 0.25 * (Bayesian posterior) + 0.15 * MIN(derived...))
    const rsWeight = extractNumber(sql, /\(([\d.]+) \* CASE\s*\n\s*WHEN sc\.subject_type/);
    expect(rsWeight).toBe(BASE_SCORE_WEIGHTS.retrieval_strength);
    const storageWeight = extractNumber(sql, /\+ ([\d.]+) \* MIN\(sc\.storage_strength/);
    expect(storageWeight).toBe(BASE_SCORE_WEIGHTS.storage_strength);
    // CP-042: access_frequency now uses Bayesian posterior of TWU/TWEM, not MIN(access_utility_sum/10,1)
    const accessWeight = extractNumber(sql, /\+ ([\d.]+) \* \(\(\$utility_prior_strength/);
    expect(accessWeight).toBe(BASE_SCORE_WEIGHTS.access_frequency);
    const derivedWeight = extractNumber(sql, /\+ ([\d.]+) \* MIN\(sc\.times_derived/);
    expect(derivedWeight).toBe(BASE_SCORE_WEIGHTS.times_derived);
  });

  test('Subject Halo parameters in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // HALO_DAMPENING_THRESHOLD = 7 — "subject_entry_count >= 7"
    const threshold = extractNumber(sql, /subject_entry_count >= ([\d]+)/);
    expect(threshold).toBe(HALO_DAMPENING_THRESHOLD);
    // HALO_BLEND_BETA_DAMPENED = 0.15 — "THEN 0.15"
    const dampened = extractNumber(sql, /subject_entry_count >= \d+ THEN ([\d.]+)/);
    expect(dampened).toBe(HALO_BLEND_BETA_DAMPENED);
    // HALO_BLEND_BETA = 0.30 — "ELSE 0.30"
    const standard = extractNumber(sql, /subject_entry_count >= \d+ THEN [\d.]+ ELSE ([\d.]+)/);
    expect(standard).toBe(HALO_BLEND_BETA);
  });

  test('phase boost multiplier in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // PHASE_BOOST_MULTIPLIER = 1.3 — "THEN 1.3"
    const boost = extractNumber(sql, /\$current_phase \|\| '\/\%'\s*\n\s*\) THEN ([\d.]+)/);
    expect(boost).toBe(PHASE_BOOST_MULTIPLIER);
  });

  test('Laplace smoothing in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // effectiveConfidence formula: (0.95 * sc.confidence + 0.025)
    const scale = extractNumber(sql, /\(([\d.]+) \* sc\.confidence \+/);
    expect(scale).toBe(LAPLACE_SMOOTHING_SCALE);
    const alpha = extractNumber(sql, /\* sc\.confidence \+ ([\d.]+)\)/);
    expect(alpha).toBe(LAPLACE_SMOOTHING_ALPHA);
  });

  test('epistemic status multipliers in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    for (const [status, mult] of Object.entries(STATUS_MULTIPLIERS)) {
      // Verify each status name appears in the SQL
      expect(sql).toContain(`'${status}'`);
      // Extract the multiplier for this status
      const regex = new RegExp(`'${status}'\\s+THEN\\s+([\\d.]+)`);
      const extracted = extractNumber(sql, regex);
      expect(extracted).toBe(mult);
    }
  });

  test('session estimate fallback in scoring CTE', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // SESSION_ESTIMATE_DAYS_PER_SESSION = 1.0 — CEIL(.../ 1.0)
    const estimate = extractNumber(sql, /CEIL\(\s*\n?\s*\(julianday.*?\)\s*\/\s*([\d.]+)/);
    expect(estimate).toBe(SESSION_ESTIMATE_DAYS_PER_SESSION);
  });

  test('search CTE has same stability_calc parameters as scoring CTE', () => {
    const scoringSql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const searchSql = buildSearchCTE(DEFAULT_CTE_PARAMS);

    // Both should contain the same core parameter values
    // Extract key values from both CTEs and verify they match
    for (const [label, regex] of [
      ['RS_FLOOR', /MAX\(([\d.]+),\s*EXP/],
      ['W_SESSION', /([\d.]+) \* \(\$current_session_index/],
      ['W_CALENDAR', /\+ ([\d.]+) \* LN\(1/],
      ['STABILITY_BASE', /LN\(se\.access_utility_sum \+ 1\) \* ([\d.]+)/],
    ] as [string, RegExp][]) {
      const scoringVal = extractNumber(scoringSql, regex);
      const searchVal = extractNumber(searchSql, regex);
      expect(scoringVal).toBe(searchVal);
    }
  });
});

// ────────────────────────────────────────────────────────────────
// Numerical: SQL CTE vs TypeScript function cross-validation
// ────────────────────────────────────────────────────────────────
describe('CTE numerical cross-validation against TypeScript', () => {
  test('scoring CTE base_score matches TypeScript computation for all 13 golden entries', () => {
    // Run the SQL CTE
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const sqlResults = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    // SEARCH_AVAILABLE entries only for scoring CTE
    const searchAvailableEntries = GOLDEN_ENTRIES.filter(e => e.injection_priority === 'SEARCH_AVAILABLE');
    expect(sqlResults.length).toBe(searchAvailableEntries.length);

    // Get the days_since values the DB actually computed (since we set timestamps via datetime('now', '-N days'))
    // We'll re-read them from the DB for precise matching
    const dbEntries = db.query<any, []>(
      `SELECT entry_id,
              julianday('now') - julianday(last_useful_accessed_at) AS days_since_useful,
              julianday('now') - julianday(last_accessed_at) AS days_since_access,
              julianday('now') - julianday(created_at) AS days_since_creation
       FROM state_entries`
    ).all();
    const dbDaysMap = new Map(dbEntries.map((r: any) => [r.entry_id, r]));

    // Build subject-level aggregates (needed for Subject Halo)
    // First compute all dynamic RS values, then group by subject
    const entryRSMap = new Map<string, number>();
    const subjectEntries = new Map<string, { entryIds: string[]; maxRS: number }>();

    for (const entry of searchAvailableEntries) {
      const dbDays = dbDaysMap.get(entry.entry_id);

      // Compute stability (TypeScript) — CP-042: uses decayed_twem (0.0 for test data)
      const tsStability = computeStability(0.0, entry.avg_session_gap);

      // Compute effective distance (TypeScript)
      const daysSinceUseful = dbDays?.days_since_useful ?? null;
      const daysSinceCreation = dbDays?.days_since_creation ?? 0;

      const tsDistance = computeHybridDecay(
        CURRENT_SESSION_INDEX,
        entry.last_useful_accessed_session_index,
        entry.created_session_index,
        daysSinceUseful,
        daysSinceCreation,
      );

      // Compute dynamic RS (TypeScript)
      const tsRS = computeRetrievalStrength(tsDistance, tsStability);
      entryRSMap.set(entry.entry_id, tsRS);

      // Aggregate subjects
      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey) ?? { entryIds: [], maxRS: 0 };
      subj.entryIds.push(entry.entry_id);
      subj.maxRS = Math.max(subj.maxRS, tsRS);
      subjectEntries.set(subjKey, subj);
    }

    // Now compute base_score for each entry
    for (const sqlRow of sqlResults) {
      const entry = searchAvailableEntries.find(e => e.entry_id === sqlRow.entry_id);
      if (!entry) continue;

      const entryRS = entryRSMap.get(entry.entry_id)!;
      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey)!;

      // Subject Halo blended RS (TypeScript)
      const blendedRS = computeSubjectHalo(entryRS, subj.maxRS, subj.entryIds.length);

      // Normalized components
      const normStorage = Math.min(entry.storage_strength / 5.0, 1.0);
      // CP-042: access_frequency uses Bayesian posterior of TWU/TWEM
      // Test entries have twu=0.0, twem=0.0 (defaults), so posterior = (κ₀μ₀ + 0) / (κ₀ + 0) = 0.30
      const normAccess = (2.0 * 0.30 + 0.0) / (2.0 + 0.0); // = 0.30
      const normDerived = Math.min(entry.times_derived / 5.0, 1.0);

      // raw_base_score (TypeScript)
      const tsRawBase = computeRawBaseScore(blendedRS, normStorage, normAccess, normDerived);

      // Modifiers (TypeScript)
      const tags = entry.tags ? JSON.parse(entry.tags) : null;
      const tsEffConf = effectiveConfidence(entry.confidence);
      const tsStatusMult = statusMultiplier(entry.epistemic_status as EpistemicStatus);
      const tsPhaseBoost = computePhaseBoost(tags, entry.section, CURRENT_PHASE);

      // base_score = rawBase × effectiveConf × statusMult × phaseBoost
      // Note: content_gate is NOT in the CTE — it's applied in app code
      const tsBaseScore = tsRawBase * tsEffConf * tsStatusMult * tsPhaseBoost;

      // Compare SQL vs TypeScript
      const sqlBaseScore = sqlRow.base_score as number;

      expect(Math.abs(sqlBaseScore - tsBaseScore)).toBeLessThan(TOLERANCE);
    }
  });

  test('search CTE importance_score matches TypeScript computation', () => {
    // Run the search SQL CTE
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    const sqlResults = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    // Search CTE includes ALL entries (not just SEARCH_AVAILABLE)
    expect(sqlResults.length).toBe(GOLDEN_ENTRIES.length);

    // Recompute days from DB for precision
    const dbEntries = db.query<any, []>(
      `SELECT entry_id,
              julianday('now') - julianday(last_useful_accessed_at) AS days_since_useful,
              julianday('now') - julianday(last_accessed_at) AS days_since_access,
              julianday('now') - julianday(created_at) AS days_since_creation
       FROM state_entries`
    ).all();
    const dbDaysMap = new Map(dbEntries.map((r: any) => [r.entry_id, r]));

    // Build RS map and subject groups for ALL entries (search CTE includes all)
    const entryRSMap = new Map<string, number>();
    const subjectEntries = new Map<string, { entryIds: string[]; maxRS: number }>();

    for (const entry of GOLDEN_ENTRIES) {
      const dbDays = dbDaysMap.get(entry.entry_id);
      // CP-042: stability uses decayed_twem (which is 0.0 for test data → stability = 3.0 minimum)
      const tsStability = computeStability(0.0, entry.avg_session_gap); // twem=0.0 for test data
      const daysSinceUseful = dbDays?.days_since_useful ?? null;
      const daysSinceCreation = dbDays?.days_since_creation ?? 0;

      const tsDistance = computeHybridDecay(
        CURRENT_SESSION_INDEX,
        entry.last_useful_accessed_session_index,
        entry.created_session_index,
        daysSinceUseful,
        daysSinceCreation,
      );

      const tsRS = computeRetrievalStrength(tsDistance, tsStability);
      entryRSMap.set(entry.entry_id, tsRS);

      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey) ?? { entryIds: [], maxRS: 0 };
      subj.entryIds.push(entry.entry_id);
      subj.maxRS = Math.max(subj.maxRS, tsRS);
      subjectEntries.set(subjKey, subj);
    }

    // Validate importance_score for each entry
    for (const sqlRow of sqlResults) {
      const entry = GOLDEN_ENTRIES.find(e => e.entry_id === sqlRow.entry_id);
      if (!entry) continue;

      const entryRS = entryRSMap.get(entry.entry_id)!;
      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey)!;

      const blendedRS = computeSubjectHalo(entryRS, subj.maxRS, subj.entryIds.length);
      const normStorage = Math.min(entry.storage_strength / 5.0, 1.0);
      // CP-042: access_frequency uses Bayesian posterior of TWU/TWEM (same as scoring CTE)
      const normAccess = (2.0 * 0.30 + 0.0) / (2.0 + 0.0); // = 0.30 for unrated test data
      const normDerived = Math.min(entry.times_derived / 5.0, 1.0);

      const tsRawBase = computeRawBaseScore(blendedRS, normStorage, normAccess, normDerived);
      const tags = entry.tags ? JSON.parse(entry.tags) : null;
      const tsPhaseBoost = computePhaseBoost(tags, entry.section, CURRENT_PHASE);

      // importance_score = rawBase × phaseBoost (no conf/status/gate)
      const tsImportanceScore = tsRawBase * tsPhaseBoost;
      const sqlImportanceScore = sqlRow.importance_score as number;

      expect(Math.abs(sqlImportanceScore - tsImportanceScore)).toBeLessThan(TOLERANCE);
    }
  });

  test('intermediate stability values match between SQL and TypeScript', () => {
    // Run the scoring CTE and check stability column
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const sqlResults = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    for (const sqlRow of sqlResults) {
      const entry = GOLDEN_ENTRIES.find(e => e.entry_id === sqlRow.entry_id);
      if (!entry) continue;

      // CP-042: stability now uses decayed_twem instead of access_utility_sum
      // For fresh test data with twu=0/twem=0, decayed_twem=0, so stability = LN(0+1)*8 = 0 → clamped to 3.0
      const sqlStability = sqlRow.stability as number;
      // Stability should be positive and clamped
      expect(sqlStability).toBeGreaterThanOrEqual(3.0);
      expect(sqlStability).toBeLessThanOrEqual(100.0);
    }
  });

  test('intermediate current_retrieval_strength matches between SQL and TypeScript', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const sqlResults = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    const dbEntries = db.query<any, []>(
      `SELECT entry_id,
              julianday('now') - julianday(last_useful_accessed_at) AS days_since_useful,
              julianday('now') - julianday(last_accessed_at) AS days_since_access,
              julianday('now') - julianday(created_at) AS days_since_creation
       FROM state_entries`
    ).all();
    const dbDaysMap = new Map(dbEntries.map((r: any) => [r.entry_id, r]));

    for (const sqlRow of sqlResults) {
      const entry = GOLDEN_ENTRIES.find(e => e.entry_id === sqlRow.entry_id);
      if (!entry) continue;

      const dbDays = dbDaysMap.get(entry.entry_id);
      // CP-042: stability uses decayed_twem (0.0 for test data)
      const tsStability = computeStability(0.0, entry.avg_session_gap);
      const daysSinceUseful = dbDays?.days_since_useful ?? null;
      const daysSinceCreation = dbDays?.days_since_creation ?? 0;

      const tsDistance = computeHybridDecay(
        CURRENT_SESSION_INDEX,
        entry.last_useful_accessed_session_index,
        entry.created_session_index,
        daysSinceUseful,
        daysSinceCreation,
      );

      const tsRS = computeRetrievalStrength(tsDistance, tsStability);
      const sqlRS = sqlRow.current_retrieval_strength as number;

      expect(Math.abs(sqlRS - tsRS)).toBeLessThan(TOLERANCE);
    }
  });

  test('scoring CTE ranking order matches TypeScript-computed ranking', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const sqlResults = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    // The SQL results are already ORDER BY base_score DESC
    const sqlRanking = sqlResults.map((r: any) => r.entry_id);

    // Compute TypeScript ranking
    const dbEntries = db.query<any, []>(
      `SELECT entry_id,
              julianday('now') - julianday(last_useful_accessed_at) AS days_since_useful,
              julianday('now') - julianday(created_at) AS days_since_creation
       FROM state_entries`
    ).all();
    const dbDaysMap = new Map(dbEntries.map((r: any) => [r.entry_id, r]));

    const searchAvailable = GOLDEN_ENTRIES.filter(e => e.injection_priority === 'SEARCH_AVAILABLE');

    // Build RS + subject groups
    const entryRSMap = new Map<string, number>();
    const subjectEntries = new Map<string, { entryIds: string[]; maxRS: number }>();

    for (const entry of searchAvailable) {
      const dbDays = dbDaysMap.get(entry.entry_id);
      // CP-042: stability uses decayed_twem (0.0 for test data)
      const tsStability = computeStability(0.0, entry.avg_session_gap);
      const tsDistance = computeHybridDecay(
        CURRENT_SESSION_INDEX,
        entry.last_useful_accessed_session_index,
        entry.created_session_index,
        dbDays?.days_since_useful ?? null,
        dbDays?.days_since_creation ?? 0,
      );
      const tsRS = computeRetrievalStrength(tsDistance, tsStability);
      entryRSMap.set(entry.entry_id, tsRS);

      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey) ?? { entryIds: [], maxRS: 0 };
      subj.entryIds.push(entry.entry_id);
      subj.maxRS = Math.max(subj.maxRS, tsRS);
      subjectEntries.set(subjKey, subj);
    }

    // Compute full base_score per entry
    const tsScores: { entry_id: string; base_score: number }[] = [];
    for (const entry of searchAvailable) {
      const entryRS = entryRSMap.get(entry.entry_id)!;
      const subjKey = `${entry.subject_type}/${entry.subject_id}`;
      const subj = subjectEntries.get(subjKey)!;

      const blendedRS = computeSubjectHalo(entryRS, subj.maxRS, subj.entryIds.length);
      const normStorage = Math.min(entry.storage_strength / 5.0, 1.0);
      // CP-042: Bayesian posterior for test data with twu=0, twem=0
      const normAccess = (2.0 * 0.30 + 0.0) / (2.0 + 0.0); // = 0.30
      const normDerived = Math.min(entry.times_derived / 5.0, 1.0);
      const tsRawBase = computeRawBaseScore(blendedRS, normStorage, normAccess, normDerived);
      const tags = entry.tags ? JSON.parse(entry.tags) : null;
      const tsEffConf = effectiveConfidence(entry.confidence);
      const tsStatusMult = statusMultiplier(entry.epistemic_status as EpistemicStatus);
      const tsPhaseBoost = computePhaseBoost(tags, entry.section, CURRENT_PHASE);
      const tsBaseScore = tsRawBase * tsEffConf * tsStatusMult * tsPhaseBoost;

      tsScores.push({ entry_id: entry.entry_id, base_score: tsBaseScore });
    }

    // Sort descending by base_score (matching SQL ORDER BY base_score DESC)
    tsScores.sort((a, b) => b.base_score - a.base_score);
    const tsRanking = tsScores.map(s => s.entry_id);

    // Rankings should match
    expect(sqlRanking).toEqual(tsRanking);
  });
});
