/**
 * Module 3 — Scoring CTE Builder (§6.2)
 * Builds the SQL CTE chain: utility_decay → stability_base → stability_calc → final SELECT
 *
 * ⚠ CTE chain SQL must be CHARACTER-IDENTICAL to spec §6.2
 * ⚠ SQLite lacks native TANH — computed via (EXP(2*x)-1)/(EXP(2*x)+1)
 * ⚠ CP-038: Subject Halo removed — uses direct current_retrieval_strength
 * ⚠ Content gate applied in APPLICATION CODE, not in the CTE
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC
 */

import type { CTEParams } from '../types.js';
import { ENTRY_TYPES } from '../types.js';

/**
 * SQL literal list of the active application entry types, derived from the single
 * `ENTRY_TYPES` source of truth (CP-070 B-01). This is a projection of that tuple into
 * SQL text — not a second active-type list. Values are compile-time constants, never
 * caller input, so inlining them as literals introduces no injection surface.
 *
 * CP-070 B-04: candidate-source CTEs carry the active-set predicate so physically
 * retained retired rows never enter SQL scoring. Downstream runtime narrowing with
 * `isActiveEntryType` remains as defense; the SQL predicate does not replace it.
 */
export const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/**
 * Build the complete scoring CTE SQL for injection ranking (§6.2, L2636-2729).
 *
 * Returns the SQL string with named parameter placeholders ($current_session_index, $current_phase).
 * The CTE computes: utility_decay → stability → dynamic RS → raw_base_score × modifiers = base_score.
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
    AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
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
    AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    AND se.injection_priority = 'SEARCH_AVAILABLE'
    AND se.epistemic_status NOT IN ('eliminated', 'superseded')
),
stability_calc AS (
  -- Step 2: compute dynamic retrieval_strength using hybrid session+calendar distance
  SELECT sb.*,
    MIN(1.0, MAX(0.05, EXP(
      -(CASE
          WHEN sb.last_useful_accessed_session_index IS NOT NULL
            AND sb.last_useful_accessed_session_index <= $current_session_index THEN
            1.0 * ($current_session_index - sb.last_useful_accessed_session_index)
            + 0.3 * LN(1.0 + COALESCE(
                julianday('now') - julianday(sb.last_useful_accessed_at),
                julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))
              ))
          WHEN sb.last_useful_accessed_session_index IS NULL
            AND sb.created_session_index IS NOT NULL
            AND sb.created_session_index <= $current_session_index THEN
            1.0 * ($current_session_index - sb.created_session_index)
            + 0.3 * LN(1.0 + (julianday('now') - julianday(sb.created_at)))
          ELSE
            1.0 * CEIL(
              (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))) / 1.0
            )
            + 0.3 * LN(1.0 + (julianday('now') - julianday(COALESCE(sb.last_accessed_at, sb.created_at))))
        END)
      / sb.stability
    ))) AS current_retrieval_strength
  FROM stability_base sb
)
SELECT sc.entry_id, sc.type, sc.section, sc.title, sc.estimated_tokens,
    sc.confidence, sc.epistemic_status, sc.foundational, sc.tags, sc.modified_at,
    sc.subject_type, sc.subject_id,
    sc.current_retrieval_strength,
    sc.storage_strength, sc.access_utility_sum, sc.times_derived,
    sc.decayed_twu, sc.decayed_twem,
    sc.stability,
    -- CP-038: Subject Halo removed — direct current_retrieval_strength
    -- CP-031.01: Weights parameterized for Cold Start Scenario C override (§6.6)
    -- CP-042: access_frequency uses Bayesian posterior of TWU/TWEM instead of access_utility_sum
    (${w.retrieval_strength} * sc.current_retrieval_strength
   + ${w.storage_strength} * MIN(sc.storage_strength / 5.0, 1.0)
   + ${w.access_frequency} * MIN(1.0, ($utility_prior_strength * $utility_prior_mean + sc.decayed_twu)
                                / ($utility_prior_strength + sc.decayed_twem))
   + ${w.times_derived} * MIN(sc.times_derived / 5.0, 1.0)
    ) AS raw_base_score,
    (${w.retrieval_strength} * sc.current_retrieval_strength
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
ORDER BY base_score DESC, sc.modified_at DESC, sc.entry_id ASC`;
}

/**
 * Build the scoring CTE for the SEARCH path.
 * Computes importance_score = raw_base_score × phase_boost.
 * NO confidence, status, or content_gate — those are applied post-RRF (§5.2 step 6).
 *
 * CP-stm-090 P5: read only by the unreachable 'r0f' comparator family. Its inputs (storage_strength,
 * TWU/TWEM, the retrieval-strength anchors and spacing averages) are frozen legacy values that this
 * build no longer updates, so on live data it no longer reproduces historical CP-081 R0+F.
 */
export function buildSearchCTE(params: CTEParams, validityPredicate?: string, stateSource?: string): string {
  // CP-stm-081: internal replay only; callers supply a fixed fragment with named bindings.
  // Unset hook arguments preserve the production SQL, including the Phase 4 phase guard.
  const validity = validityPredicate ?? 'se.invalid_at IS NULL';
  const source = stateSource ?? 'state_entries';
  return `\
WITH utility_decay AS (
  -- CP-042: Compute decayed TWU/TWEM at query time (search path)
  SELECT
    se.id,
    se.twu * EXP(-$utility_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twu,
    se.twem * EXP(-$stability_decay_rate * MAX(0, $current_session_index - COALESCE(se.last_twu_session_index, $current_session_index))) AS decayed_twem
  FROM ${source} se
  WHERE ${validity}
    AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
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
  FROM ${source} se
  JOIN utility_decay ud ON ud.id = se.id
  WHERE ${validity}
    AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
),
stability_calc AS (
  SELECT sb.*,
    MAX(0.05, EXP(
      -(MAX(0.0, CASE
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
        END))
      / sb.stability
    )) AS current_retrieval_strength
  FROM stability_base sb
)
SELECT sc.entry_id, sc.type, sc.section, sc.title, sc.estimated_tokens,
    sc.confidence, sc.epistemic_status, sc.foundational, sc.tags, sc.modified_at,
    sc.subject_type, sc.subject_id,
    sc.current_retrieval_strength,
    -- importance_score = raw_base_score × phase_boost (search path — no conf/status/gate)
    -- CP-038: Subject Halo removed — direct current_retrieval_strength
    -- CP-042: access_frequency uses Bayesian posterior of TWU/TWEM
    (0.40 * sc.current_retrieval_strength
   + 0.20 * MIN(sc.storage_strength / 5.0, 1.0)
   + 0.25 * MIN(1.0, ($utility_prior_strength * $utility_prior_mean + sc.decayed_twu)
                / ($utility_prior_strength + sc.decayed_twem))
   + 0.15 * MIN(sc.times_derived / 5.0, 1.0)
    ) * CASE
          -- Match String.trim's whitespace set; nonblank phase values remain literal.
          WHEN $current_phase IS NOT NULL
            AND trim($current_phase, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) <> '' AND (
              CASE WHEN json_valid(sc.tags) THEN
                CASE WHEN json_type(sc.tags) = 'array' THEN
                  EXISTS (SELECT 1 FROM json_each(sc.tags) jt
                          WHERE jt.type = 'text' AND jt.value = $current_phase COLLATE BINARY)
                ELSE 0 END ELSE 0 END
              OR sc.section = $current_phase COLLATE BINARY
              OR instr(sc.section, $current_phase || '/') = 1
          ) THEN 1.3
          ELSE 1.0
        END AS importance_score
FROM stability_calc sc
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
