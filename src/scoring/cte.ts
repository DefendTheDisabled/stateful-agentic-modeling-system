/**
 * Module 3 — Scoring CTE Builder (§6.2)
 * Builds the SQL CTE chain: stability_base → stability_calc → subject_halo → final SELECT
 *
 * ⚠ CTE chain SQL must be CHARACTER-IDENTICAL to spec §6.2 (L2636-2729)
 * ⚠ SQLite lacks native TANH — computed via (EXP(2*x)-1)/(EXP(2*x)+1)
 * ⚠ Subject Halo uses DYNAMIC RS recomputation — do NOT read stored retrieval_strength
 * ⚠ Content gate applied in APPLICATION CODE, not in the CTE
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC
 */

import type { CTEParams } from '../types.js';

/**
 * Build the complete scoring CTE SQL for injection ranking (§6.2, L2636-2729).
 *
 * Returns the SQL string with named parameter placeholders ($current_session_index, $current_phase).
 * The CTE computes: stability → dynamic RS → Subject Halo → raw_base_score × modifiers = base_score.
 *
 * NOTE: content_gate is NOT included in this SQL — it's applied in application code
 * as a pre-pass multiplier when user_prompt is available (§6.2 L2732).
 * When no prompt: this SQL alone produces the full base_score.
 *
 * The injection variant filters for SEARCH_AVAILABLE entries (Tier 2 auto-loading).
 * The search variant computes importance_score instead (no conf/status/gate).
 */
export function buildScoringCTE(params: CTEParams): string {
  // The CTE uses parameter placeholders; the CTEParams are documented for the caller
  // to bind when executing. The SQL itself references $current_session_index and $current_phase.
  // CP-031.01: Weight overrides for Cold Start Scenario C (§6.6)
  const w = params.weight_overrides ?? {
    retrieval_strength: 0.40,
    storage_strength: 0.20,
    access_frequency: 0.25,
    times_derived: 0.15,
  };
  return `\
WITH utility_decay AS (
  -- CP-042: Compute decayed TWU/TWEM at query time
  SELECT
    se.id,
    se.twu * EXP(-$utility_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twu,
    se.twem * EXP(-$stability_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twem
  FROM state_entries se
  WHERE se.invalid_at IS NULL
    AND se.injection_priority = 'SEARCH_AVAILABLE'
    AND se.epistemic_status NOT IN ('eliminated', 'superseded')
),
stability_base AS (
  -- Step 1: compute stability per entry (session-based, uses decayed TWEM — CP-042)
  SELECT se.id, se.entry_id, se.type, se.section, se.title, se.estimated_tokens,
    se.storage_strength, se.access_utility_sum, se.times_derived,
    ud.decayed_twu, ud.decayed_twem,
    se.confidence, se.tags, se.subject_type, se.subject_id, se.epistemic_status,
    se.foundational,
    se.modified_at,
    se.last_accessed_at, se.last_useful_accessed_at, se.created_at,
    se.last_useful_accessed_session_index, se.avg_session_gap, se.created_session_index,
    MAX(3.0, MIN(100.0,
      LN(ud.decayed_twem + 1) * 8.0 * (1.0 + 0.5 *
        CASE WHEN ud.decayed_twem > 1 AND se.avg_session_gap IS NOT NULL
          THEN (EXP(2.0 * MIN(se.avg_session_gap, 10.0) / 3.0) - 1.0)
             / (EXP(2.0 * MIN(se.avg_session_gap, 10.0) / 3.0) + 1.0)
          ELSE 0.0
        END
      )
    )) AS stability
  FROM state_entries se
  JOIN utility_decay ud ON ud.id = se.id
  WHERE se.invalid_at IS NULL
    AND se.injection_priority = 'SEARCH_AVAILABLE'
    AND se.epistemic_status NOT IN ('eliminated', 'superseded')
),
stability_calc AS (
  -- Step 2: compute dynamic retrieval_strength using hybrid session+calendar distance
  SELECT sb.*,
    MAX(0.05, EXP(
      -(CASE
          WHEN sb.last_useful_accessed_session_index IS NOT NULL THEN
            1.0 * ($current_session_index - sb.last_useful_accessed_session_index)
            + 0.3 * LN(1.0 + COALESCE(
                julianday('now') - julianday(sb.last_useful_accessed_at),
                julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))
              ))
          WHEN sb.created_session_index IS NOT NULL THEN
            1.0 * ($current_session_index - sb.created_session_index)
            + 0.3 * LN(1.0 + (julianday('now') - julianday(sb.created_at)))
          ELSE
            1.0 * CEIL(
              (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))) / 1.0
            )
            + 0.3 * LN(1.0 + (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))))
        END)
      / sb.stability
    )) AS current_retrieval_strength
  FROM stability_base sb
),
subject_halo AS (
  -- Step 3: max dynamic RS per (subject_type, subject_id) + entry count for dampening
  SELECT subject_type, subject_id,
         MAX(current_retrieval_strength) AS max_subject_rs,
         COUNT(*) AS subject_entry_count
  FROM stability_calc
  WHERE subject_type IS NOT NULL AND subject_id IS NOT NULL
  GROUP BY subject_type, subject_id
)
SELECT sc.entry_id, sc.type, sc.section, sc.title, sc.estimated_tokens,
    sc.confidence, sc.epistemic_status, sc.foundational, sc.tags, sc.modified_at,
    sc.subject_type, sc.subject_id,
    sc.current_retrieval_strength,
    sc.storage_strength, sc.access_utility_sum, sc.times_derived,
    sc.decayed_twu, sc.decayed_twem,
    sc.stability,
    COALESCE(sh.max_subject_rs, sc.current_retrieval_strength) AS max_subject_rs,
    COALESCE(sh.subject_entry_count, 1) AS subject_entry_count,
    -- Subject Halo: blend entry dynamic RS with subject-level max (dampened for high-population subjects)
    -- CP-031.01: Weights parameterized for Cold Start Scenario C override (§6.6)
    -- CP-042: access_frequency uses Bayesian posterior of TWU/TWEM instead of access_utility_sum
    (${w.retrieval_strength} * CASE
        WHEN sc.subject_type IS NOT NULL
         AND sc.subject_id IS NOT NULL
         AND sh.max_subject_rs IS NOT NULL THEN
          ((1.0 - CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sc.current_retrieval_strength
           + (CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sh.max_subject_rs)
        ELSE sc.current_retrieval_strength
      END
   + ${w.storage_strength} * MIN(sc.storage_strength / 5.0, 1.0)
   + ${w.access_frequency} * MIN(1.0, ($utility_prior_strength * $utility_prior_mean + sc.decayed_twu)
                                / ($utility_prior_strength + sc.decayed_twem))
   + ${w.times_derived} * MIN(sc.times_derived / 5.0, 1.0)
    ) AS raw_base_score,
    (${w.retrieval_strength} * CASE
        WHEN sc.subject_type IS NOT NULL
         AND sc.subject_id IS NOT NULL
         AND sh.max_subject_rs IS NOT NULL THEN
          ((1.0 - CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sc.current_retrieval_strength
           + (CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sh.max_subject_rs)
        ELSE sc.current_retrieval_strength
      END
   + ${w.storage_strength} * MIN(sc.storage_strength / 5.0, 1.0)
   + ${w.access_frequency} * MIN(1.0, ($utility_prior_strength * $utility_prior_mean + sc.decayed_twu)
                                / ($utility_prior_strength + sc.decayed_twem))
   + ${w.times_derived} * MIN(sc.times_derived / 5.0, 1.0)
    ) * (0.95 * sc.confidence + 0.025)
      * CASE sc.epistemic_status
          WHEN 'verified'   THEN 1.00
          WHEN 'asserted'   THEN 1.00
          WHEN 'hypothesis' THEN 0.75
          WHEN 'disputed'   THEN 0.60
          WHEN 'eliminated' THEN 0.25
          WHEN 'superseded' THEN 0.10
        END
      * CASE
          WHEN $current_phase IS NOT NULL AND (
              EXISTS (SELECT 1 FROM json_each(sc.tags) jt WHERE jt.value = $current_phase)
              OR sc.section = $current_phase
              OR sc.section LIKE $current_phase || '/%'
          ) THEN 1.3
          ELSE 1.0
        END AS base_score
FROM stability_calc sc
LEFT JOIN subject_halo sh
  ON sc.subject_type = sh.subject_type AND sc.subject_id = sh.subject_id
ORDER BY base_score DESC, sc.modified_at DESC, sc.entry_id ASC`;
}

/**
 * Build the scoring CTE for the SEARCH path.
 * Computes importance_score = raw_base_score × phase_boost.
 * NO confidence, status, or content_gate — those are applied post-RRF (§5.2 step 6).
 */
export function buildSearchCTE(params: CTEParams): string {
  return `\
WITH utility_decay AS (
  -- CP-042: Compute decayed TWU/TWEM at query time (search path)
  SELECT
    se.id,
    se.twu * EXP(-$utility_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twu,
    se.twem * EXP(-$stability_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twem
  FROM state_entries se
  WHERE se.invalid_at IS NULL
),
stability_base AS (
  SELECT se.id, se.entry_id, se.type, se.section, se.title, se.estimated_tokens,
    se.storage_strength, se.access_utility_sum, se.times_derived,
    ud.decayed_twu, ud.decayed_twem,
    se.confidence, se.tags, se.subject_type, se.subject_id, se.epistemic_status,
    se.foundational,
    se.modified_at,
    se.last_accessed_at, se.last_useful_accessed_at, se.created_at,
    se.last_useful_accessed_session_index, se.avg_session_gap, se.created_session_index,
    MAX(3.0, MIN(100.0,
      LN(ud.decayed_twem + 1) * 8.0 * (1.0 + 0.5 *
        CASE WHEN ud.decayed_twem > 1 AND se.avg_session_gap IS NOT NULL
          THEN (EXP(2.0 * MIN(se.avg_session_gap, 10.0) / 3.0) - 1.0)
             / (EXP(2.0 * MIN(se.avg_session_gap, 10.0) / 3.0) + 1.0)
          ELSE 0.0
        END
      )
    )) AS stability
  FROM state_entries se
  JOIN utility_decay ud ON ud.id = se.id
  WHERE se.invalid_at IS NULL
),
stability_calc AS (
  SELECT sb.*,
    MAX(0.05, EXP(
      -(CASE
          WHEN sb.last_useful_accessed_session_index IS NOT NULL THEN
            1.0 * ($current_session_index - sb.last_useful_accessed_session_index)
            + 0.3 * LN(1.0 + COALESCE(
                julianday('now') - julianday(sb.last_useful_accessed_at),
                julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))
              ))
          WHEN sb.created_session_index IS NOT NULL THEN
            1.0 * ($current_session_index - sb.created_session_index)
            + 0.3 * LN(1.0 + (julianday('now') - julianday(sb.created_at)))
          ELSE
            1.0 * CEIL(
              (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))) / 1.0
            )
            + 0.3 * LN(1.0 + (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))))
        END)
      / sb.stability
    )) AS current_retrieval_strength
  FROM stability_base sb
),
subject_halo AS (
  SELECT subject_type, subject_id,
         MAX(current_retrieval_strength) AS max_subject_rs,
         COUNT(*) AS subject_entry_count
  FROM stability_calc
  WHERE subject_type IS NOT NULL AND subject_id IS NOT NULL
  GROUP BY subject_type, subject_id
)
SELECT sc.entry_id, sc.type, sc.section, sc.title, sc.estimated_tokens,
    sc.confidence, sc.epistemic_status, sc.foundational, sc.tags, sc.modified_at,
    sc.subject_type, sc.subject_id,
    sc.current_retrieval_strength,
    -- importance_score = raw_base_score × phase_boost (search path — no conf/status/gate)
    -- CP-042: access_frequency uses Bayesian posterior of TWU/TWEM
    (0.40 * CASE
        WHEN sc.subject_type IS NOT NULL
         AND sc.subject_id IS NOT NULL
         AND sh.max_subject_rs IS NOT NULL THEN
          ((1.0 - CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sc.current_retrieval_strength
           + (CASE WHEN sh.subject_entry_count >= 7 THEN 0.15 ELSE 0.30 END)
            * sh.max_subject_rs)
        ELSE sc.current_retrieval_strength
      END
   + 0.20 * MIN(sc.storage_strength / 5.0, 1.0)
   + 0.25 * MIN(1.0, ($utility_prior_strength * $utility_prior_mean + sc.decayed_twu)
               / ($utility_prior_strength + sc.decayed_twem))
   + 0.15 * MIN(sc.times_derived / 5.0, 1.0)
    ) * CASE
          WHEN $current_phase IS NOT NULL AND (
              EXISTS (SELECT 1 FROM json_each(sc.tags) jt WHERE jt.value = $current_phase)
              OR sc.section = $current_phase
              OR sc.section LIKE $current_phase || '/%'
          ) THEN 1.3
          ELSE 1.0
        END AS importance_score
FROM stability_calc sc
LEFT JOIN subject_halo sh
  ON sc.subject_type = sh.subject_type AND sc.subject_id = sh.subject_id
ORDER BY importance_score DESC, sc.modified_at DESC, sc.entry_id ASC`;
}

/**
 * Build the injection-specific CTE (alias for buildScoringCTE — injection uses base_score).
 * Included for API clarity: injection callers use buildInjectionCTE,
 * search callers use buildSearchCTE.
 */
export function buildInjectionCTE(params: CTEParams): string {
  return buildScoringCTE(params);
}
