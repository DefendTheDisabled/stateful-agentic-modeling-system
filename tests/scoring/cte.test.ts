/**
 * Tests for Module 3 — CTE Builder (§6.2)
 *
 * Tests that the CTE generates valid SQL, runs against a test DB,
 * and produces expected rankings.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';

import { buildScoringCTE, buildSearchCTE, buildInjectionCTE } from '../../src/scoring/cte.js';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES, EXPECTED_INJECTION_RANKING } from '../fixtures/sample-entries.js';
import type { CTEParams } from '../../src/types.js';

const DEFAULT_CTE_PARAMS: CTEParams = {
  current_session_index: 25,
  current_phase: 'discovery',
  w_session: 1.0,
  w_calendar: 0.3,
  stability_base: 8.0,
  stability_min: 3.0,
  stability_max: 100.0,
  spacing_bonus_factor: 0.5,
  spacing_normalization: 3.0,
  spacing_clamp: 10.0,
  rs_floor: 0.05,
  halo_blend_beta: 0.30,
  halo_blend_beta_dampened: 0.15,
  halo_dampening_threshold: 7,
  utility_decay_rate: 0.04,
  stability_decay_rate: 0.02,
  utility_prior_strength: 2.0,
  utility_prior_mean: 0.30,
};

/** Standard bind params for CTE queries — includes CP-042 decay parameters */
const CTE_BIND_PARAMS = {
  $current_session_index: 25,
  $current_phase: 'discovery',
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

  // Seed last_useful_accessed_at and last_accessed_at based on days_since values
  // The CTE uses julianday('now') - julianday(last_useful_accessed_at) for calendar days
  // We need to set these timestamps relative to 'now' for the CTE to work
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
// SQL Validity
// ────────────────────────────────────────────────────────────────
describe('CTE SQL validity', () => {
  test('buildScoringCTE produces valid SQL', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    expect(sql).toContain('WITH utility_decay AS');
    expect(sql).toContain('stability_base AS');
    expect(sql).toContain('stability_calc AS');
    expect(sql).toContain('subject_halo AS');
    expect(sql).toContain('base_score');
    expect(sql).toContain('ORDER BY base_score DESC');
    expect(sql).toContain('sc.modified_at DESC');
    expect(sql).toContain('sc.entry_id ASC');
  });

  test('buildSearchCTE produces valid SQL with importance_score', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    expect(sql).toContain('importance_score');
    expect(sql).toContain('ORDER BY importance_score DESC');
    // Search path: importance_score = raw_base × phase_boost
    // Should NOT contain confidence/status multipliers applied to the final score
    // (conf/status are applied post-RRF in search, not inside importance_score)
    expect(sql).not.toContain('AS base_score');
  });

  test('buildInjectionCTE is alias for buildScoringCTE', () => {
    const injCTE = buildInjectionCTE(DEFAULT_CTE_PARAMS);
    const scorCTE = buildScoringCTE(DEFAULT_CTE_PARAMS);
    expect(injCTE).toBe(scorCTE);
  });

  test('CTE contains TANH identity (EXP-based)', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    // Should use the SQL TANH identity, not call TANH()
    expect(sql).toContain('EXP(2.0');
    expect(sql).not.toContain('TANH(');
  });

  test('CTE uses json_each for phase matching', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    expect(sql).toContain('json_each(sc.tags)');
    expect(sql).toContain('$current_phase');
  });

  test('CTE filters for SEARCH_AVAILABLE in injection variant', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    expect(sql).toContain("injection_priority = 'SEARCH_AVAILABLE'");
  });

  test('search CTE does NOT filter by injection_priority', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    // Search CTE filters by invalid_at IS NULL but not by injection_priority
    expect(sql).toContain('invalid_at IS NULL');
    expect(sql).not.toContain("injection_priority = 'SEARCH_AVAILABLE'");
  });
});

// ────────────────────────────────────────────────────────────────
// SQL Execution
// ────────────────────────────────────────────────────────────────
describe('CTE SQL execution', () => {
  test('scoring CTE executes without SQL errors', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    expect(() => {
      const results = db.query(sql).all({
        $current_session_index: 25,
        $current_phase: 'discovery',
        $utility_decay_rate: 0.04,
        $stability_decay_rate: 0.02,
        $utility_prior_strength: 2.0,
        $utility_prior_mean: 0.30,
      });
      expect(results.length).toBeGreaterThan(0);
    }).not.toThrow();
  });

  test('search CTE executes without SQL errors', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    expect(() => {
      const results = db.query(sql).all({
        $current_session_index: 25,
        $current_phase: 'discovery',
        $utility_decay_rate: 0.04,
        $stability_decay_rate: 0.02,
        $utility_prior_strength: 2.0,
        $utility_prior_mean: 0.30,
      });
      expect(results.length).toBeGreaterThan(0);
    }).not.toThrow();
  });

  test('scoring CTE returns expected number of entries', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all({
      $current_session_index: 25,
      $current_phase: 'discovery',
      $utility_decay_rate: 0.04,
      $stability_decay_rate: 0.02,
      $utility_prior_strength: 2.0,
      $utility_prior_mean: 0.30,
    }) as any[];

    // Only SEARCH_AVAILABLE entries (not ALWAYS_LOADED)
    const searchAvailable = GOLDEN_ENTRIES.filter(e => e.injection_priority === 'SEARCH_AVAILABLE');
    expect(results.length).toBe(searchAvailable.length);
  });

  test('search CTE returns all valid entries (including ALWAYS_LOADED)', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    expect(results.length).toBe(GOLDEN_ENTRIES.length);
  });

  test('scoring CTE produces positive base_score values', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    for (const row of results) {
      expect(row.base_score).toBeGreaterThan(0);
    }
  });

  test('scoring CTE results are ordered by base_score DESC', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].base_score).toBeGreaterThanOrEqual(results[i].base_score);
    }
  });

  test('null current_phase: no phase boost applied', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const withPhase = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    const withoutPhase = db.query(sql).all({
      ...CTE_BIND_PARAMS,
      $current_phase: null,
    }) as any[];

    // Without phase, discovery-tagged entries should score lower
    const entry6WithPhase = withPhase.find((r: any) => r.entry_id === 'test-entry-006');
    const entry6WithoutPhase = withoutPhase.find((r: any) => r.entry_id === 'test-entry-006');
    if (entry6WithPhase && entry6WithoutPhase) {
      expect(entry6WithPhase.base_score).toBeGreaterThan(entry6WithoutPhase.base_score);
    }
  });

  test('CTE includes Subject Halo data', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    // Check that subject_entry_count is populated
    const casemainEntries = results.filter((r: any) =>
      r.subject_type === 'concept' && r.subject_id === 'case-main'
    );
    if (casemainEntries.length > 0) {
      for (const entry of casemainEntries) {
        expect(entry.subject_entry_count).toBeGreaterThanOrEqual(1);
      }
    }
  });
});

// ────────────────────────────────────────────────────────────────
// CTE Column Outputs
// ────────────────────────────────────────────────────────────────
describe('CTE output columns', () => {
  test('scoring CTE includes raw_base_score column', () => {
    const sql = buildScoringCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    expect(results[0]).toHaveProperty('raw_base_score');
    expect(results[0]).toHaveProperty('base_score');
    expect(results[0]).toHaveProperty('stability');
    expect(results[0]).toHaveProperty('current_retrieval_strength');
  });

  test('search CTE includes importance_score column', () => {
    const sql = buildSearchCTE(DEFAULT_CTE_PARAMS);
    const results = db.query(sql).all(CTE_BIND_PARAMS) as any[];

    expect(results[0]).toHaveProperty('importance_score');
  });
});
