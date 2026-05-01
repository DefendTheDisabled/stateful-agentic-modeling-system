/**
 * CP-041 Change 5 — Marginal band RS isolation tests.
 *
 * Verifies:
 *   - Marginal ratings (0.1-0.39) do NOT update last_useful_accessed_at
 *   - Marginal ratings do NOT update last_useful_accessed_session_index
 *   - Marginal ratings do NOT update avg_session_gap
 *   - Marginal ratings do NOT update avg_useful_spacing_days
 *   - Marginal ratings do NOT create co-activation pairs
 *   - Marginal ratings still increment access_utility_sum
 *   - Moderate ratings (≥0.4) DO update all timing/spacing fields
 *   - Moderate ratings DO create co-activation pairs
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import type { SessionContext } from '../../src/types.js';
import { MARGINAL_THRESHOLD } from '../../src/constants.js';

let db: Database;

const mockSession: SessionContext = {
  session_id: 'test-session-marginal',
  project_path: '/test/project',
  session_index: 30,
  session_injected: true,
  entries_created: 0,
  entries_modified: 0,
  entries_accessed: 0,
  queries_executed: 0,
  entries_loaded: 0,
  context_peak_pct: null,
  last_activity_at: '2026-03-06T12:00:00',
  recent_term_windows: new Map(),
  recentTurns: [],
  lastMessageFingerprint: null,
  last_critical_check_at: null,
  message_count: 0,
};

beforeAll(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
});

beforeEach(() => {
  // Clean and reseed entries for each test
  db.exec('DELETE FROM state_entries');
  db.exec('DELETE FROM retrieval_feedback');
  db.exec('DELETE FROM coactivation_pairs');
  seedEntries(db, GOLDEN_ENTRIES);
});

afterAll(() => {
  cleanupDb(db);
});

// ─── Constant verification ───────────────────────────────────

describe('MARGINAL_THRESHOLD constant', () => {
  test('MARGINAL_THRESHOLD is 0.4', () => {
    expect(MARGINAL_THRESHOLD).toBe(0.4);
  });
});

// ─── Marginal ratings (0.1-0.39) isolation ───────────────────

describe('Marginal ratings do NOT refresh RS timing', () => {
  test('marginal (0.2) does NOT update last_useful_accessed_at', () => {
    // test-entry-001 has last_useful_accessed_session_index = 24
    const before = db.query<{ last_useful_accessed_at: string | null }, [string]>(
      'SELECT last_useful_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ last_useful_accessed_at: string | null }, [string]>(
      'SELECT last_useful_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.last_useful_accessed_at).toBe(before.last_useful_accessed_at);
  });

  test('marginal (0.3) does NOT update last_useful_accessed_session_index', () => {
    const before = db.query<{ last_useful_accessed_session_index: number | null }, [string]>(
      'SELECT last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.3,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ last_useful_accessed_session_index: number | null }, [string]>(
      'SELECT last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Should still be 24 (original value), not updated to 30 (mockSession.session_index)
    expect(after.last_useful_accessed_session_index).toBe(before.last_useful_accessed_session_index);
  });

  test('marginal (0.15) does NOT update avg_session_gap', () => {
    const before = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.15,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.avg_session_gap).toBe(before.avg_session_gap);
  });

  test('marginal (0.2) does NOT update avg_useful_spacing_days', () => {
    const before = db.query<{ avg_useful_spacing_days: number | null }, [string]>(
      'SELECT avg_useful_spacing_days FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ avg_useful_spacing_days: number | null }, [string]>(
      'SELECT avg_useful_spacing_days FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.avg_useful_spacing_days).toBe(before.avg_useful_spacing_days);
  });

  test('marginal (0.2) STILL increments access_utility_sum', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.access_utility_sum_after).toBeCloseTo(
      result.access_utility_sum_before + 0.2, 4
    );
  });

  test('marginal (0.39) — just below threshold — does NOT refresh timing', () => {
    const before = db.query<{
      last_useful_accessed_at: string | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT last_useful_accessed_at, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.39,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{
      last_useful_accessed_at: string | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT last_useful_accessed_at, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.last_useful_accessed_at).toBe(before.last_useful_accessed_at);
    expect(after.last_useful_accessed_session_index).toBe(before.last_useful_accessed_session_index);
  });
});

// ─── Marginal ratings do NOT create co-activation ─────────────

describe('Marginal ratings do NOT create co-activation pairs', () => {
  test('two marginal ratings in same session produce NO co-activation', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-marginal-coact' };

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, session);

    rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.3,
      retrieval_mode: 'search',
    }, session);

    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-001', 'test-entry-003');

    expect(pair).toBeNull();
  });

  test('one moderate + one marginal: no co-activation for marginal entry', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-mixed-coact' };

    // Moderate rating — will create co-activation
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, session);

    // Marginal rating — should NOT create co-activation
    rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, session);

    // The moderate rating for test-entry-001 was first, so it wouldn't have
    // found test-entry-003 yet. But test-entry-003's marginal rating should
    // NOT trigger co-activation lookup.
    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-001', 'test-entry-003');

    expect(pair).toBeNull();
  });
});

// ─── Moderate ratings (≥0.4) DO refresh timing ────────────────

describe('Moderate ratings (≥0.4) DO refresh RS timing', () => {
  test('moderate (0.5) DOES update last_useful_accessed_at', () => {
    const before = db.query<{ last_useful_accessed_at: string | null }, [string]>(
      'SELECT last_useful_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ last_useful_accessed_at: string | null }, [string]>(
      'SELECT last_useful_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Should be updated (different from before)
    expect(after.last_useful_accessed_at).not.toBe(before.last_useful_accessed_at);
  });

  test('moderate (0.5) DOES update last_useful_accessed_session_index', () => {
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ last_useful_accessed_session_index: number | null }, [string]>(
      'SELECT last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Should be updated to mockSession.session_index = 30
    expect(after.last_useful_accessed_session_index).toBe(30);
  });

  test('moderate (0.5) DOES update avg_session_gap', () => {
    const before = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // test-entry-001 has last_useful_accessed_session_index = 24, session_index = 30
    // gap = 6, rolling average should change
    expect(after.avg_session_gap).not.toBe(before.avg_session_gap);
  });

  test('exactly at threshold (0.4) DOES refresh timing', () => {
    const before = db.query<{
      last_useful_accessed_at: string | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT last_useful_accessed_at, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.4,
      retrieval_mode: 'search',
    }, mockSession);

    const after = db.query<{
      last_useful_accessed_at: string | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT last_useful_accessed_at, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.last_useful_accessed_at).not.toBe(before.last_useful_accessed_at);
    expect(after.last_useful_accessed_session_index).toBe(30);
  });

  test('high (0.8) DOES update all timing fields and co-activation', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-high-coact' };

    // Rate two entries with high scores
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    // Verify timing updated for entry-001
    const after = db.query<{ last_useful_accessed_session_index: number | null }, [string]>(
      'SELECT last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;
    expect(after.last_useful_accessed_session_index).toBe(30);

    // Verify co-activation pair created
    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-001', 'test-entry-003');

    expect(pair).toBeDefined();
    expect(pair!.coactivation_count).toBeGreaterThanOrEqual(1);
  });
});

// ─── Edge case: access_utility_sum always incremented ─────────

describe('access_utility_sum always incremented for useful ratings', () => {
  test('marginal rating (0.1) still adds to access_utility_sum', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-005',
      useful_score: 0.1,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.access_utility_sum_after).toBeCloseTo(
      result.access_utility_sum_before + 0.1, 4
    );
    expect(result.rating_zone).toBe('marginal_utility');
  });

  test('moderate rating (0.5) adds to access_utility_sum', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-005',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.access_utility_sum_after).toBeCloseTo(
      result.access_utility_sum_before + 0.5, 4
    );
    expect(result.rating_zone).toBe('moderate_utility');
  });
});
