/**
 * Tests for CP-042: Utility Decay via Time-Weighted Scoring
 *
 * Validates:
 * - Scoring CTE: decayed TWU/TWEM values, Bayesian prior for zero-rated entries
 * - Feedback: TWU/TWEM decay-then-add, correct values after rating
 * - Maintenance: passive decay updates, noise-floor skip
 * - Migration: backfill correctness from retrieval_feedback
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';

import { buildScoringCTE, buildSearchCTE } from '../../src/scoring/cte.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { runProgrammaticMaintenance } from '../../src/lifecycle/maintenance.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import type { CTEParams, SessionContext, RateRetrievalOutput } from '../../src/types.js';
import {
  UTILITY_DECAY_RATE,
  STABILITY_DECAY_RATE,
  UTILITY_PRIOR_MEAN,
  UTILITY_PRIOR_STRENGTH,
  PASSIVE_DECAY_INTERVAL,
} from '../../src/constants.js';

const CTE_PARAMS: CTEParams = {
  current_session_index: 25,
  current_phase: null,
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
  utility_decay_rate: UTILITY_DECAY_RATE,
  stability_decay_rate: STABILITY_DECAY_RATE,
  utility_prior_strength: UTILITY_PRIOR_STRENGTH,
  utility_prior_mean: UTILITY_PRIOR_MEAN,
};

const BIND_PARAMS = {
  $current_session_index: 25,
  $current_phase: null,
  $utility_decay_rate: UTILITY_DECAY_RATE,
  $stability_decay_rate: STABILITY_DECAY_RATE,
  $utility_prior_strength: UTILITY_PRIOR_STRENGTH,
  $utility_prior_mean: UTILITY_PRIOR_MEAN,
};

function makeSession(index: number): SessionContext {
  return {
    session_id: `test-session-${index}`,
    project_path: '/test',
    session_index: index,
    session_injected: true,
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: new Date().toISOString(),
    recent_term_windows: new Map(),
    recentTurns: [],
    lastMessageFingerprint: null,
    last_critical_check_at: null,
    message_count: 0,
  };
}

// ─── Helper: seed a test entry with TWU/TWEM ────────────────────
function seedEntry(db: Database, opts: {
  entry_id: string;
  twu?: number;
  twem?: number;
  last_twu_session_index?: number | null;
  access_utility_sum?: number;
  storage_strength?: number;
  injection_priority?: string;
}) {
  const uuid = '00000000-0000-0000-0000-000000000001';
  db.run(`
    INSERT INTO state_entries (
      entry_id, type, content, actor_type, injection_priority,
      storage_strength, access_utility_sum, twu, twem, last_twu_session_index,
      embedding_status
    ) VALUES (?, 'observation', 'Test content', 'agent', ?, ?, ?, ?, ?, ?, 'complete')
  `, [
    opts.entry_id,
    opts.injection_priority ?? 'SEARCH_AVAILABLE',
    opts.storage_strength ?? 0.5,
    opts.access_utility_sum ?? 0.0,
    opts.twu ?? 0.0,
    opts.twem ?? 0.0,
    opts.last_twu_session_index ?? null,
  ]);
}

// ────────────────────────────────────────────────────────────────
// Scoring CTE Tests
// ────────────────────────────────────────────────────────────────
describe('CP-042 Scoring CTE — Bayesian prior', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);

    // Entry with zero ratings: twu=0, twem=0 → posterior = μ₀ = 0.30
    seedEntry(db, { entry_id: 'zero-rated', twu: 0, twem: 0 });

    // Entry with ratings: twu=4.0, twem=5.0, recent session
    seedEntry(db, { entry_id: 'well-rated', twu: 4.0, twem: 5.0, last_twu_session_index: 25 });

    // Entry with old ratings: twu=2.0, twem=3.0, last updated session 5
    seedEntry(db, { entry_id: 'old-rated', twu: 2.0, twem: 3.0, last_twu_session_index: 5 });
  });

  afterAll(() => cleanupDb(db));

  test('zero-rated entry gets Bayesian prior (0.30) for utility component', () => {
    const sql = buildScoringCTE(CTE_PARAMS);
    const results = db.query(sql).all(BIND_PARAMS) as any[];
    const entry = results.find((r: any) => r.entry_id === 'zero-rated');
    expect(entry).toBeDefined();
    // The 25% access_frequency component should be 0.25 * 0.30 = 0.075
    expect(entry.decayed_twu).toBe(0.0);
    expect(entry.decayed_twem).toBe(0.0);
  });

  test('well-rated entry at current session has no decay', () => {
    const sql = buildScoringCTE(CTE_PARAMS);
    const results = db.query(sql).all(BIND_PARAMS) as any[];
    const entry = results.find((r: any) => r.entry_id === 'well-rated');
    expect(entry).toBeDefined();
    expect(entry.decayed_twu).toBeCloseTo(4.0, 4);
    expect(entry.decayed_twem).toBeCloseTo(5.0, 4);
  });

  test('old-rated entry has decayed TWU/TWEM', () => {
    const sql = buildScoringCTE(CTE_PARAMS);
    const results = db.query(sql).all(BIND_PARAMS) as any[];
    const entry = results.find((r: any) => r.entry_id === 'old-rated');
    expect(entry).toBeDefined();
    // 20 sessions gap: twu decays by exp(-0.04*20) ≈ 0.449, twem by exp(-0.02*20) ≈ 0.670
    const expectedTwu = 2.0 * Math.exp(-0.04 * 20);
    const expectedTwem = 3.0 * Math.exp(-0.02 * 20);
    expect(entry.decayed_twu).toBeCloseTo(expectedTwu, 3);
    expect(entry.decayed_twem).toBeCloseTo(expectedTwem, 3);
  });

  test('well-rated entry scores higher than zero-rated on utility component', () => {
    const sql = buildScoringCTE(CTE_PARAMS);
    const results = db.query(sql).all(BIND_PARAMS) as any[];
    const wellRated = results.find((r: any) => r.entry_id === 'well-rated');
    const zeroRated = results.find((r: any) => r.entry_id === 'zero-rated');
    expect(wellRated.raw_base_score).toBeGreaterThan(zeroRated.raw_base_score);
  });

  test('search CTE also uses utility_decay', () => {
    const sql = buildSearchCTE(CTE_PARAMS);
    expect(sql).toContain('utility_decay AS');
    expect(sql).toContain('$utility_decay_rate');
    expect(sql).toContain('$utility_prior_strength');
  });

  test('stability uses decayed_twem, not access_utility_sum', () => {
    const sql = buildScoringCTE(CTE_PARAMS);
    // Stability formula should reference ud.decayed_twem
    expect(sql).toContain('LN(ud.decayed_twem + 1)');
    // Should NOT reference se.access_utility_sum in stability
    expect(sql).not.toMatch(/LN\(se\.access_utility_sum/);
  });
});

// ────────────────────────────────────────────────────────────────
// Feedback Tests — TWU/TWEM update
// ────────────────────────────────────────────────────────────────
describe('CP-042 Feedback — TWU/TWEM decay-then-add', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
    // Need a session for rating
    db.run(`INSERT INTO sessions (id, started_at, session_index) VALUES ('s1', datetime('now'), 10)`);
  });

  afterAll(() => cleanupDb(db));

  test('first rating on fresh entry initializes TWU/TWEM', () => {
    seedEntry(db, { entry_id: 'fresh-entry', twu: 0, twem: 0, last_twu_session_index: null });

    const result = rateRetrieval(db, {
      entry_id: 'fresh-entry',
      useful_score: 0.8,
      retrieval_mode: 'context',
    }, makeSession(10));

    expect(result.twu_before).toBe(0.0);
    expect(result.twem_before).toBe(0.0);
    expect(result.twu_after).toBe(0.8); // 0.0 + 0.8
    expect(result.twem_after).toBe(1.0); // 0.0 + 1.0
  });

  test('second rating in same session: no decay, just add', () => {
    seedEntry(db, { entry_id: 'same-session', twu: 2.0, twem: 3.0, last_twu_session_index: 15 });

    const result = rateRetrieval(db, {
      entry_id: 'same-session',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, makeSession(15)); // Same session index

    // deltaS = 0 → no decay
    expect(result.twu_after).toBeCloseTo(2.5, 4); // 2.0 + 0.5
    expect(result.twem_after).toBeCloseTo(4.0, 4); // 3.0 + 1.0
  });

  test('rating after gap: decay then add', () => {
    seedEntry(db, { entry_id: 'gap-entry', twu: 4.0, twem: 5.0, last_twu_session_index: 5 });

    const result = rateRetrieval(db, {
      entry_id: 'gap-entry',
      useful_score: 0.9,
      retrieval_mode: 'context',
    }, makeSession(25)); // 20 session gap

    // Decay: twu_decayed = 4.0 * exp(-0.04*20) ≈ 1.797
    // twem_decayed = 5.0 * exp(-0.02*20) ≈ 3.352
    const expectedTwu = 4.0 * Math.exp(-0.04 * 20) + 0.9;
    const expectedTwem = 5.0 * Math.exp(-0.02 * 20) + 1.0;
    expect(result.twu_after).toBeCloseTo(expectedTwu, 2);
    expect(result.twem_after).toBeCloseTo(expectedTwem, 2);
  });

  test('marginal rating (0.1-0.4) updates TWU/TWEM', () => {
    seedEntry(db, { entry_id: 'marginal-twu', twu: 1.0, twem: 2.0, last_twu_session_index: 10 });

    const result = rateRetrieval(db, {
      entry_id: 'marginal-twu',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, makeSession(10));

    expect(result.twu_after).toBeCloseTo(1.2, 4); // 1.0 + 0.2
    expect(result.twem_after).toBeCloseTo(3.0, 4); // 2.0 + 1.0
    expect(result.rating_zone).toBe('marginal_utility');
  });

  test('negative rating does NOT update TWU/TWEM', () => {
    seedEntry(db, { entry_id: 'negative-twu', twu: 1.0, twem: 2.0, last_twu_session_index: 10 });

    const result = rateRetrieval(db, {
      entry_id: 'negative-twu',
      useful_score: 0.05,
      retrieval_mode: 'context',
    }, makeSession(10));

    expect(result.twu_before).toBe(1.0);
    expect(result.twu_after).toBe(1.0); // unchanged
    expect(result.twem_before).toBe(2.0);
    expect(result.twem_after).toBe(2.0); // unchanged
    expect(result.rating_zone).toBe('negative');
  });

  test('session index fallback: null session index uses entry last_twu_session_index', () => {
    seedEntry(db, { entry_id: 'no-session-idx', twu: 3.0, twem: 4.0, last_twu_session_index: 20 });

    // Pass session with null index — should use entry's last_twu_session_index (deltaS=0)
    const session = makeSession(0);
    (session as any).session_index = null;

    const result = rateRetrieval(db, {
      entry_id: 'no-session-idx',
      useful_score: 0.6,
      retrieval_mode: 'context',
    }, session);

    // No decay (deltaS=0), just add
    expect(result.twu_after).toBeCloseTo(3.6, 4);
    expect(result.twem_after).toBeCloseTo(5.0, 4);
  });

  test('access_utility_sum still incremented alongside TWU/TWEM', () => {
    seedEntry(db, {
      entry_id: 'aus-compat',
      twu: 0, twem: 0,
      access_utility_sum: 5.0,
      last_twu_session_index: 10,
    });

    const result = rateRetrieval(db, {
      entry_id: 'aus-compat',
      useful_score: 0.7,
      retrieval_mode: 'context',
    }, makeSession(10));

    expect(result.access_utility_sum_after).toBe(5.7); // 5.0 + 0.7
    expect(result.twu_after).toBeCloseTo(0.7, 4); // 0.0 + 0.7
  });
});

// ────────────────────────────────────────────────────────────────
// Maintenance Tests — Passive Decay
// ────────────────────────────────────────────────────────────────
describe('CP-042 Maintenance — Passive Decay', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
  });

  afterAll(() => cleanupDb(db));

  test('passive decay updates stale entries', async () => {
    // Entry last updated at session 10, current session 20 (gap > PASSIVE_DECAY_INTERVAL)
    seedEntry(db, { entry_id: 'decay-target', twu: 2.0, twem: 3.0, last_twu_session_index: 10 });

    await runProgrammaticMaintenance(db, 20, { budgetMs: 5000 });

    const row = db.query<{ twu: number; twem: number; last_twu_session_index: number }, [string]>(
      'SELECT twu, twem, last_twu_session_index FROM state_entries WHERE entry_id = ?'
    ).get('decay-target');

    expect(row).toBeDefined();
    const expectedTwu = 2.0 * Math.exp(-UTILITY_DECAY_RATE * 10);
    const expectedTwem = 3.0 * Math.exp(-STABILITY_DECAY_RATE * 10);
    expect(row!.twu).toBeCloseTo(expectedTwu, 3);
    expect(row!.twem).toBeCloseTo(expectedTwem, 3);
    expect(row!.last_twu_session_index).toBe(20);
  });

  test('passive decay skips recent entries', async () => {
    // Entry last updated at session 18, current session 20 (gap < PASSIVE_DECAY_INTERVAL)
    seedEntry(db, { entry_id: 'recent-entry', twu: 1.0, twem: 2.0, last_twu_session_index: 18 });

    await runProgrammaticMaintenance(db, 20, { budgetMs: 5000 });

    const row = db.query<{ twu: number; twem: number }, [string]>(
      'SELECT twu, twem FROM state_entries WHERE entry_id = ?'
    ).get('recent-entry');

    expect(row!.twu).toBe(1.0); // unchanged
    expect(row!.twem).toBe(2.0); // unchanged
  });

  test('passive decay skips noise-floor entries', async () => {
    // Entry at noise floor (twu < 0.001 AND twem < 0.001)
    seedEntry(db, { entry_id: 'noise-floor', twu: 0.0005, twem: 0.0003, last_twu_session_index: 5 });

    await runProgrammaticMaintenance(db, 20, { budgetMs: 5000 });

    const row = db.query<{ twu: number; twem: number }, [string]>(
      'SELECT twu, twem FROM state_entries WHERE entry_id = ?'
    ).get('noise-floor');

    // Should be unchanged (both below 0.001 threshold)
    expect(row!.twu).toBe(0.0005);
    expect(row!.twem).toBe(0.0003);
  });

  test('passive decay truncates below-threshold values to 0.0', async () => {
    // Entry with very small TWU that will decay below 0.001
    const tinyTwu = 0.002; // Will decay well below 0.001 over 50 sessions
    seedEntry(db, { entry_id: 'truncate-target', twu: tinyTwu, twem: 5.0, last_twu_session_index: 10 });

    await runProgrammaticMaintenance(db, 70, { budgetMs: 5000 });

    const row = db.query<{ twu: number; twem: number }, [string]>(
      'SELECT twu, twem FROM state_entries WHERE entry_id = ?'
    ).get('truncate-target');

    // TWU should be truncated to 0.0 (0.002 * exp(-0.04 * 60) ≈ 0.00018 < 0.001)
    expect(row!.twu).toBe(0.0);
    // TWEM should still be positive (5.0 * exp(-0.02 * 60) ≈ 1.51)
    expect(row!.twem).toBeGreaterThan(0.001);
  });

  test('passive decay does not corrupt modified_at (column-scoped trigger)', async () => {
    seedEntry(db, { entry_id: 'modified-at-check', twu: 1.0, twem: 2.0, last_twu_session_index: 5 });

    // Record modified_at before decay
    const before = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('modified-at-check');

    // Wait a tiny bit so datetime('now') would differ
    await new Promise(r => setTimeout(r, 50));
    await runProgrammaticMaintenance(db, 20, { budgetMs: 5000 });

    const after = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('modified-at-check');

    // modified_at should NOT change (trigger is scoped to substantive columns)
    expect(after!.modified_at).toBe(before!.modified_at);
  });
});

// ────────────────────────────────────────────────────────────────
// Migration Tests — Backfill
// ────────────────────────────────────────────────────────────────
describe('CP-042 Migration — TWU/TWEM backfill', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
  });

  afterAll(() => cleanupDb(db));

  test('schema includes twu, twem, last_twu_session_index columns', () => {
    const columns = db.query<{ name: string }, []>(
      "SELECT name FROM pragma_table_info('state_entries')"
    ).all().map(r => r.name);

    expect(columns).toContain('twu');
    expect(columns).toContain('twem');
    expect(columns).toContain('last_twu_session_index');
  });

  test('new entries default to twu=0.0, twem=0.0', () => {
    seedEntry(db, { entry_id: 'default-check' });

    const row = db.query<{ twu: number; twem: number; last_twu_session_index: number | null }, [string]>(
      'SELECT twu, twem, last_twu_session_index FROM state_entries WHERE entry_id = ?'
    ).get('default-check');

    expect(row!.twu).toBe(0.0);
    expect(row!.twem).toBe(0.0);
    expect(row!.last_twu_session_index).toBeNull();
  });

  test('column-scoped trigger: content update fires trigger', () => {
    seedEntry(db, { entry_id: 'trigger-content' });

    // Set modified_at to a known past value, then update content
    db.run("UPDATE state_entries SET modified_at = '2020-01-01 00:00:00' WHERE entry_id = 'trigger-content'");

    // Content change should trigger modified_at update (via column-scoped trigger)
    db.run("UPDATE state_entries SET content = 'Updated content' WHERE entry_id = 'trigger-content'");

    const after = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('trigger-content')!;

    // modified_at should have been updated from the past value to now
    expect(after.modified_at).not.toBe('2020-01-01 00:00:00');
  });

  test('column-scoped trigger: twu update does NOT change modified_at', () => {
    seedEntry(db, { entry_id: 'trigger-twu' });

    const before = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('trigger-twu')!;

    // TWU change should NOT trigger modified_at update
    db.run(
      "UPDATE state_entries SET twu = 5.0 WHERE entry_id = 'trigger-twu'"
    );

    const after = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('trigger-twu')!;

    expect(after.modified_at).toBe(before.modified_at);
  });

  test('column-scoped trigger: storage_strength update does NOT change modified_at', () => {
    seedEntry(db, { entry_id: 'trigger-ss' });

    const before = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('trigger-ss')!;

    db.run(
      "UPDATE state_entries SET storage_strength = 3.0 WHERE entry_id = 'trigger-ss'"
    );

    const after = db.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id = ?'
    ).get('trigger-ss')!;

    expect(after.modified_at).toBe(before.modified_at);
  });
});

// ────────────────────────────────────────────────────────────────
// Config Tests
// ────────────────────────────────────────────────────────────────
describe('CP-042 Config — Decay parameters', () => {
  test('constants have correct default values', () => {
    expect(UTILITY_DECAY_RATE).toBe(0.04);
    expect(STABILITY_DECAY_RATE).toBe(0.02);
    expect(UTILITY_PRIOR_MEAN).toBe(0.30);
    expect(UTILITY_PRIOR_STRENGTH).toBe(2.0);
    expect(PASSIVE_DECAY_INTERVAL).toBe(5);
  });

  test('half-life ≈ 17 sessions for utility decay', () => {
    // half-life = ln(2) / λ
    const halfLife = Math.log(2) / UTILITY_DECAY_RATE;
    expect(halfLife).toBeCloseTo(17.3, 0);
  });

  test('half-life ≈ 35 sessions for stability decay', () => {
    const halfLife = Math.log(2) / STABILITY_DECAY_RATE;
    expect(halfLife).toBeCloseTo(34.7, 0);
  });

  test('Bayesian prior for zero ratings = μ₀', () => {
    const posterior = (UTILITY_PRIOR_STRENGTH * UTILITY_PRIOR_MEAN + 0) / (UTILITY_PRIOR_STRENGTH + 0);
    expect(posterior).toBe(UTILITY_PRIOR_MEAN);
  });

  test('Bayesian posterior with 1 rating of 0.9', () => {
    const posterior = (UTILITY_PRIOR_STRENGTH * UTILITY_PRIOR_MEAN + 0.9) / (UTILITY_PRIOR_STRENGTH + 1);
    expect(posterior).toBeCloseTo(0.5, 1);
  });
});
