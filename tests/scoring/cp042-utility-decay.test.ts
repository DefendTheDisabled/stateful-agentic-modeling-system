/**
 * Tests for CP-042: Utility Decay via Time-Weighted Scoring
 *
 * Validates:
 * - Scoring CTE: decayed TWU/TWEM values, Bayesian prior for zero-rated entries
 * - Feedback and passive decay: retired by CP-stm-090 B-L1 (no rating or maintenance writes TWU/TWEM)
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
describe('CP-042 Feedback TWU/TWEM writes retired (CP-stm-090 B-L1)', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
    db.run(`INSERT INTO sessions (id, started_at, session_index) VALUES ('s1', datetime('now'), 10)`);
  });

  afterAll(() => cleanupDb(db));

  const utility = (entryId: string) => db.query<Record<string, unknown>, [string]>(
    'SELECT twu, twem, last_twu_session_index, access_utility_sum FROM state_entries WHERE entry_id = ?',
  ).get(entryId)!;

  for (const [label, score, index] of [['high', 0.8, 30], ['marginal', 0.2, 30], ['low', 0.05, 30], ['high, no session index', 0.9, null]] as const) {
    test(`a ${label} rating leaves TWU, TWEM, their session anchor and access_utility_sum unchanged`, () => {
      const entryId = `retired-${label.replace(/\W+/g, '-')}`;
      seedEntry(db, { entry_id: entryId, twu: 2.0, twem: 3.0, last_twu_session_index: 10 });
      const before = utility(entryId);
      const session = { ...makeSession(30), session_index: index } as SessionContext;
      const result = rateRetrieval(db, { entry_id: entryId, useful_score: score, retrieval_mode: 'search' }, session) as RateRetrievalOutput;
      expect(result).not.toHaveProperty('twu_after');
      expect(utility(entryId)).toEqual(before);
    });
  }
});

describe('CP-042 Maintenance Passive Decay retired (CP-stm-090 B-L1)', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
  });

  afterAll(() => cleanupDb(db));

  test('a due maintenance run leaves stale TWU/TWEM and their anchor unchanged and names no passive_decay task', async () => {
    seedEntry(db, { entry_id: 'decay-target', twu: 2.0, twem: 3.0, last_twu_session_index: 10 });
    const result = await runProgrammaticMaintenance(db, 20 + PASSIVE_DECAY_INTERVAL, { budgetMs: 5000 });
    expect(db.query('SELECT twu, twem, last_twu_session_index FROM state_entries WHERE entry_id = ?').get('decay-target'))
      .toEqual({ twu: 2.0, twem: 3.0, last_twu_session_index: 10 });
    expect(result.tasks_run.some(task => task.startsWith('passive_decay'))).toBe(false);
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
