/**
 * CP-041 Change 5 — Marginal band RS isolation tests.
 *
 * Verifies:
 *   - Marginal ratings (0.1-0.39) do NOT update last_useful_accessed_at
 *   - Marginal ratings do NOT update last_useful_accessed_session_index
 *   - Marginal ratings do NOT update avg_session_gap
 *   - Marginal ratings do NOT update avg_useful_spacing_days
 *   - Marginal ratings do NOT create co-activation pairs
 *   - CP-stm-090 B-L1: no rating writes access_utility_sum or any timing/spacing field
 *   - Moderate ratings (≥0.4) DO create co-activation pairs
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

  test('marginal (0.2) leaves access_utility_sum unchanged (CP-stm-090 B-L1)', () => {
    const before = db.query<{ s: number }, [string]>('SELECT access_utility_sum AS s FROM state_entries WHERE entry_id = ?').get('test-entry-001')!.s;
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.2,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.rating_zone).toBe('marginal_utility');
    expect(db.query<{ s: number }, [string]>('SELECT access_utility_sum AS s FROM state_entries WHERE entry_id = ?').get('test-entry-001')!.s).toBe(before);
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

// ─── CP-stm-090 B-L1: ratings of 0.4 or more no longer write RS timing; co-activation remains ───

describe('Ratings of 0.4 or more write no RS timing or spacing (CP-stm-090), and still pair co-activation', () => {
  const TIMING = 'last_useful_accessed_at, last_useful_accessed_session_index, avg_session_gap, avg_useful_spacing_days, access_utility_sum, access_count, last_accessed_at';
  const timing = (entryId: string) => db.query<Record<string, unknown>, [string]>(`SELECT ${TIMING} FROM state_entries WHERE entry_id = ?`).get(entryId)!;

  for (const score of [0.4, 0.5, 0.8]) {
    test(`a ${score} rating leaves every timing and spacing column unchanged`, () => {
      const before = timing('test-entry-001');
      const result = rateRetrieval(db, { entry_id: 'test-entry-001', useful_score: score, retrieval_mode: 'search' }, mockSession);
      expect(result.rating_zone).toBe(score >= 0.7 ? 'high_utility' : 'moderate_utility');
      expect(timing('test-entry-001')).toEqual(before);
    });
  }

  test('two 0.8 ratings in one session create a co-activation pair', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-high-coact' };
    rateRetrieval(db, { entry_id: 'test-entry-001', useful_score: 0.8, retrieval_mode: 'search' }, session);
    rateRetrieval(db, { entry_id: 'test-entry-003', useful_score: 0.8, retrieval_mode: 'search' }, session);

    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-001', 'test-entry-003');
    expect(pair).toBeDefined();
    expect(pair!.coactivation_count).toBeGreaterThanOrEqual(1);
  });

  test('exactly 0.4 still pairs; 0.3999 does not', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-threshold-coact' };
    rateRetrieval(db, { entry_id: 'test-entry-001', useful_score: 0.8, retrieval_mode: 'search' }, session);
    rateRetrieval(db, { entry_id: 'test-entry-003', useful_score: 0.4, retrieval_mode: 'search' }, session);
    rateRetrieval(db, { entry_id: 'test-entry-005', useful_score: 0.3999, retrieval_mode: 'search' }, session);
    const pairs = db.query<{ a: string; b: string }, []>('SELECT a_entry_id AS a, b_entry_id AS b FROM coactivation_pairs ORDER BY a, b').all();
    expect(pairs).toEqual([{ a: 'test-entry-001', b: 'test-entry-003' }]);
  });
});
