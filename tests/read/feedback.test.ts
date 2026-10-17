/**
 * Module 4 — Retrieval Feedback Tests
 *
 * Tests: rateRetrieval with utility tiers, storage_strength update,
 *        negative feedback, co-activation, session spacing
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import type { SessionContext } from '../../src/types.js';
import {
  STORAGE_STRENGTH_CAP,
  UTILITY_BOOSTS,
  NEGATIVE_FEEDBACK_THRESHOLD,
  NEGATIVE_DAMPENING_FACTORS,
} from '../../src/constants.js';

let db: Database;

const mockSession: SessionContext = {
  session_id: 'test-session-001',
  project_path: '/test/project',
  session_index: 25,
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
  db.exec('DROP TRIGGER IF EXISTS fail_retrieval_feedback_insert');
  db.exec('DROP TRIGGER IF EXISTS fail_coactivation_insert');
  // Clean and reseed entries for each test to avoid cross-contamination
  db.exec('DELETE FROM state_entries');
  db.exec('DELETE FROM retrieval_feedback');
  db.exec('DELETE FROM coactivation_pairs');
  seedEntries(db, GOLDEN_ENTRIES);
});

afterAll(() => {
  cleanupDb(db);
});

// ─── Utility tier tests ──────────────────────────────────────

describe('Utility tiers', () => {
  test('high utility (≥0.7) adds +0.1 to storage_strength', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.rating_zone).toBe('high_utility');
    expect(result.storage_strength_after).toBe(
      Math.min(STORAGE_STRENGTH_CAP, result.storage_strength_before + 0.1)
    );
  });

  test('moderate utility (≥0.4, <0.7) adds +0.05 to storage_strength', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.5,
      retrieval_mode: 'context',
    }, mockSession);

    expect(result.rating_zone).toBe('moderate_utility');
    expect(result.storage_strength_after).toBe(
      Math.min(STORAGE_STRENGTH_CAP, result.storage_strength_before + 0.05)
    );
  });

  test('marginal utility (≥0.1, <0.4) has no storage_strength change', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-005',
      useful_score: 0.2,
      retrieval_mode: 'direct_get',
    }, mockSession);

    expect(result.rating_zone).toBe('marginal_utility');
    expect(result.storage_strength_after).toBe(result.storage_strength_before);
  });

  test('critical utility (1.0) gets +0.1 storage_strength', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-006',
      useful_score: 1.0,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.rating_zone).toBe('high_utility');
    expect(result.storage_strength_after).toBe(
      Math.min(STORAGE_STRENGTH_CAP, result.storage_strength_before + 0.1)
    );
  });
});

// ─── access_utility_sum tests ────────────────────────────────

describe('access_utility_sum', () => {
  test('incremented by useful_score (raw, not tiered) for useful retrieval', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.75,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.access_utility_sum_after).toBeCloseTo(
      result.access_utility_sum_before + 0.75, 4
    );
  });

  test('NOT incremented for explicitly useless retrieval (<0.1)', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.0,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.access_utility_sum_after).toBe(result.access_utility_sum_before);
  });
});

// ─── storage_strength cap tests ──────────────────────────────

describe('storage_strength cap', () => {
  test('storage_strength capped at STORAGE_STRENGTH_CAP (5.0)', () => {
    // test-entry-004 already has storage_strength = 5.0
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-004',
      useful_score: 0.9,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.storage_strength_after).toBeLessThanOrEqual(STORAGE_STRENGTH_CAP);
  });
});

// ─── Negative feedback tests ─────────────────────────────────

describe('Negative feedback', () => {
  test('score < 0.1 triggers negative path', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.0,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.rating_zone).toBe('negative');
    // Storage strength should be dampened
    expect(result.storage_strength_after).toBeLessThan(result.storage_strength_before);
  });

  test('negative feedback dampens storage_strength by factor 0.80 (count < 3)', () => {
    // test-entry-001 starts with negative_feedback_count = 0
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.0,
      retrieval_mode: 'search',
    }, mockSession);

    // After increment, negative_feedback_count = 1, factor = 0.80
    expect(result.storage_strength_after).toBeCloseTo(
      result.storage_strength_before * NEGATIVE_DAMPENING_FACTORS[0], 4
    );
  });

  test('score < 0.1 increments negative_feedback_count', () => {
    rateRetrieval(db, {
      entry_id: 'test-entry-005',
      useful_score: 0.05,
      retrieval_mode: 'search',
    }, mockSession);

    const entry = db.query<{ negative_feedback_count: number }, [string]>(
      'SELECT negative_feedback_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-005');

    // Originally 0, should be 1 after rating below NEGATIVE_FEEDBACK_THRESHOLD (0.1)
    expect(entry!.negative_feedback_count).toBe(1);
  });

  test('score >= 0.1 does NOT increment negative_feedback_count', () => {
    const beforeCount = db.query<{ negative_feedback_count: number }, [string]>(
      'SELECT negative_feedback_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-005')!.negative_feedback_count;

    rateRetrieval(db, {
      entry_id: 'test-entry-005',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    const afterCount = db.query<{ negative_feedback_count: number }, [string]>(
      'SELECT negative_feedback_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-005')!.negative_feedback_count;

    expect(afterCount).toBe(beforeCount);
  });
});

// ─── Retrieval feedback record tests ─────────────────────────

describe('Retrieval feedback record', () => {
  test('writes to retrieval_feedback table', () => {
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
      reason: 'Very relevant to task',
    }, mockSession);

    const feedback = db.query<{
      useful_score: number;
      retrieval_mode: string;
      feedback_reason: string | null;
      session_id: string;
    }, [string]>(
      `SELECT rf.useful_score, rf.retrieval_mode, rf.feedback_reason, rf.session_id
       FROM retrieval_feedback rf
       JOIN state_entries se ON rf.state_entry_id = se.id
       WHERE se.entry_id = ?
       ORDER BY rf.id DESC LIMIT 1`
    ).get('test-entry-001');

    expect(feedback).toBeDefined();
    expect(feedback!.useful_score).toBe(0.8);
    expect(feedback!.retrieval_mode).toBe('search');
    expect(feedback!.feedback_reason).toBe('Very relevant to task');
    expect(feedback!.session_id).toBe('test-session-001');
  });

  test('returns feedback_id for the inserted retrieval_feedback row', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
      reason: 'Round-trip feedback id',
    }, mockSession);

    const feedback = db.query<{
      entry_id: string;
      useful_score: number;
      feedback_reason: string | null;
    }, [number]>(
      `SELECT se.entry_id, rf.useful_score, rf.feedback_reason
       FROM retrieval_feedback rf
       JOIN state_entries se ON rf.state_entry_id = se.id
       WHERE rf.id = ?`
    ).get(result.feedback_id);

    expect(result.feedback_id).toBeGreaterThan(0);
    expect(feedback).toEqual({
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      feedback_reason: 'Round-trip feedback id',
    });
  });

  test('reason_logged flag set correctly', () => {
    const withReason = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.5,
      retrieval_mode: 'search',
      reason: 'Some reason',
    }, mockSession);

    const withoutReason = rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.5,
      retrieval_mode: 'search',
    }, mockSession);

    expect(withReason.reason_logged).toBe(true);
    expect(withoutReason.reason_logged).toBe(false);
  });

  test('all retrieval_mode values accepted', () => {
    const modes = ['search', 'context', 'activation', 'direct_get'] as const;

    for (const mode of modes) {
      const entryId = `test-entry-00${modes.indexOf(mode) + 1}`;
      expect(() =>
        rateRetrieval(db, {
          entry_id: entryId,
          useful_score: 0.5,
          retrieval_mode: mode,
        }, mockSession)
      ).not.toThrow();
    }
  });
});

// ─── Atomicity tests ─────────────────────────────────────────

describe('rateRetrieval atomicity', () => {
  function entrySnapshot(entryId: string) {
    return db.query<{
      storage_strength: number;
      twu: number;
      twem: number;
      access_count: number;
      access_utility_sum: number;
      last_accessed_at: string | null;
      last_useful_accessed_at: string | null;
      last_useful_accessed_session_index: number | null;
      avg_session_gap: number | null;
      avg_useful_spacing_days: number | null;
      negative_feedback_count: number;
      last_twu_session_index: number | null;
    }, [string]>(
      `SELECT storage_strength, twu, twem, access_count, access_utility_sum,
              last_accessed_at, last_useful_accessed_at, last_useful_accessed_session_index,
              avg_session_gap, avg_useful_spacing_days, negative_feedback_count,
              last_twu_session_index
       FROM state_entries WHERE entry_id = ?`
    ).get(entryId)!;
  }

  function feedbackCount(entryId: string): number {
    return db.query<{ cnt: number }, [string]>(
      `SELECT COUNT(*) AS cnt
       FROM retrieval_feedback rf
       JOIN state_entries se ON se.id = rf.state_entry_id
       WHERE se.entry_id = ?`
    ).get(entryId)!.cnt;
  }

  function backupCounter(): number {
    const row = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`
    ).get()!;
    return Number.parseInt(row.value, 10);
  }

  test('rolls back scoring and backup counter when feedback insert fails', () => {
    const entryId = 'test-entry-001';
    const beforeEntry = entrySnapshot(entryId);
    const beforeFeedback = feedbackCount(entryId);
    const beforeCounter = backupCounter();

    db.exec(`
      CREATE TRIGGER fail_retrieval_feedback_insert
      BEFORE INSERT ON retrieval_feedback
      BEGIN
        SELECT RAISE(ABORT, 'fail feedback insert');
      END;
    `);

    expect(() => rateRetrieval(db, {
      entry_id: entryId,
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession)).toThrow(/fail feedback insert/);

    expect(entrySnapshot(entryId)).toEqual(beforeEntry);
    expect(feedbackCount(entryId)).toBe(beforeFeedback);
    expect(backupCounter()).toBe(beforeCounter);
  });

  test('commits scoring feedback row and backup counter together on success', () => {
    const entryId = 'test-entry-001';
    const beforeEntry = entrySnapshot(entryId);
    const beforeFeedback = feedbackCount(entryId);
    const beforeCounter = backupCounter();

    rateRetrieval(db, {
      entry_id: entryId,
      useful_score: 0.8,
      retrieval_mode: 'search',
      reason: 'atomicity success path',
    }, mockSession);

    const afterEntry = entrySnapshot(entryId);
    expect(afterEntry.access_count).toBe(beforeEntry.access_count + 1);
    expect(afterEntry.access_utility_sum).toBeCloseTo(beforeEntry.access_utility_sum + 0.8, 6);
    expect(afterEntry.storage_strength).toBeCloseTo(
      Math.min(STORAGE_STRENGTH_CAP, beforeEntry.storage_strength + UTILITY_BOOSTS.high.increment),
      6,
    );
    expect(feedbackCount(entryId)).toBe(beforeFeedback + 1);
    expect(backupCounter()).toBe(beforeCounter + 1);

    const feedback = db.query<{ useful_score: number; feedback_reason: string | null }, [string]>(
      `SELECT rf.useful_score, rf.feedback_reason
       FROM retrieval_feedback rf
       JOIN state_entries se ON se.id = rf.state_entry_id
       WHERE se.entry_id = ?
       ORDER BY rf.id DESC LIMIT 1`
    ).get(entryId)!;
    expect(feedback.useful_score).toBe(0.8);
    expect(feedback.feedback_reason).toBe('atomicity success path');
  });

  test('preserves scoring behavior across utility zones', () => {
    const cases = [
      { entryId: 'test-entry-001', score: 0.8, zone: 'high_utility', storageDelta: UTILITY_BOOSTS.high.increment, ausDelta: 0.8, feedbackDelta: 0 },
      { entryId: 'test-entry-003', score: 0.5, zone: 'moderate_utility', storageDelta: UTILITY_BOOSTS.moderate.increment, ausDelta: 0.5, feedbackDelta: 0 },
      { entryId: 'test-entry-005', score: 0.2, zone: 'marginal_utility', storageDelta: 0, ausDelta: 0.2, feedbackDelta: 0 },
      { entryId: 'test-entry-006', score: 0.0, zone: 'negative', storageDelta: null, ausDelta: 0, feedbackDelta: 1 },
    ] as const;

    for (const c of cases) {
      const before = entrySnapshot(c.entryId);
      const result = rateRetrieval(db, {
        entry_id: c.entryId,
        useful_score: c.score,
        retrieval_mode: 'search',
      }, mockSession);
      const after = entrySnapshot(c.entryId);

      expect(result.rating_zone).toBe(c.zone);
      expect(after.access_count).toBe(before.access_count + 1);
      expect(after.access_utility_sum).toBeCloseTo(before.access_utility_sum + c.ausDelta, 6);
      expect(after.negative_feedback_count).toBe(before.negative_feedback_count + c.feedbackDelta);
      if (c.storageDelta !== null) {
        expect(after.storage_strength).toBeCloseTo(Math.min(STORAGE_STRENGTH_CAP, before.storage_strength + c.storageDelta), 6);
      } else {
        expect(after.storage_strength).toBeCloseTo(before.storage_strength * NEGATIVE_DAMPENING_FACTORS[0], 6);
      }
    }
  });

  test('co-activation statement errors remain best-effort inside transaction', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-coact-best-effort' };
    rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    db.exec(`
      CREATE TRIGGER fail_coactivation_insert
      BEFORE INSERT ON coactivation_pairs
      BEGIN
        SELECT RAISE(ABORT, 'fail coactivation insert');
      END;
    `);

    const beforeEntry = entrySnapshot('test-entry-001');
    const beforeFeedback = feedbackCount('test-entry-001');
    const beforeCounter = backupCounter();

    expect(() => rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session)).not.toThrow();

    const afterEntry = entrySnapshot('test-entry-001');
    expect(afterEntry.access_count).toBe(beforeEntry.access_count + 1);
    expect(feedbackCount('test-entry-001')).toBe(beforeFeedback + 1);
    expect(backupCounter()).toBe(beforeCounter + 1);
  });
});

// ─── Session spacing tests ───────────────────────────────────

describe('Session-based spacing', () => {
  test('first useful access sets last_useful_accessed_session_index', () => {
    // test-entry-008 has last_useful_accessed_session_index = null
    const session: SessionContext = { ...mockSession, session_index: 26 };

    rateRetrieval(db, {
      entry_id: 'test-entry-008',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    const entry = db.query<{ last_useful_accessed_session_index: number | null }, [string]>(
      'SELECT last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-008');

    expect(entry!.last_useful_accessed_session_index).toBe(26);
  });

  test('intra-session guard: spacing NOT updated for same session', () => {
    // test-entry-001 has last_useful_accessed_session_index = 24
    // Session index = 24 (same session) — should NOT update spacing
    const session: SessionContext = { ...mockSession, session_index: 24 };

    const avgBefore = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!.avg_session_gap;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    const avgAfter = db.query<{ avg_session_gap: number | null }, [string]>(
      'SELECT avg_session_gap FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!.avg_session_gap;

    // avg_session_gap should not change (intra-session guard, HM-03-008)
    expect(avgAfter).toBe(avgBefore);
  });

  test('different session updates avg_session_gap', () => {
    // test-entry-001: last_useful_accessed_session_index = 24, avg_session_gap = 2.5
    // New session_index = 27 → gap = 3
    const session: SessionContext = { ...mockSession, session_index: 27 };

    const before = db.query<{
      avg_session_gap: number | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT avg_session_gap, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    const after = db.query<{
      avg_session_gap: number | null;
      last_useful_accessed_session_index: number | null;
    }, [string]>(
      'SELECT avg_session_gap, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    expect(after.last_useful_accessed_session_index).toBe(27);
    expect(after.avg_session_gap).not.toBe(before.avg_session_gap);
    // New avg should reflect the gap of 3 sessions
    expect(after.avg_session_gap).toBeDefined();
  });
});

// ─── Co-activation tests ────────────────────────────────────

describe('Co-activation', () => {
  test('co-activation pairs created for entries rated in same session', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-coact-session' };

    // Rate two entries in the same session
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    rateRetrieval(db, {
      entry_id: 'test-entry-003',
      useful_score: 0.7,
      retrieval_mode: 'search',
    }, session);

    // Check co-activation pair exists (ordered canonically)
    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-001', 'test-entry-003');

    expect(pair).toBeDefined();
    expect(pair!.coactivation_count).toBeGreaterThanOrEqual(1);
  });

  test('co-activation NOT created for useless ratings', () => {
    const session: SessionContext = { ...mockSession, session_id: 'test-coact-neg-session' };

    // Rate one useful, one useless
    rateRetrieval(db, {
      entry_id: 'test-entry-006',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, session);

    rateRetrieval(db, {
      entry_id: 'test-entry-007',
      useful_score: 0.0,
      retrieval_mode: 'search',
    }, session);

    // Should NOT have a co-activation pair for the useless entry
    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      `SELECT coactivation_count FROM coactivation_pairs
       WHERE a_entry_id = ? AND b_entry_id = ?`
    ).get('test-entry-006', 'test-entry-007');

    expect(pair).toBeNull();
  });
});

// ─── Return value tests ─────────────────────────────────────

describe('Return value', () => {
  test('returns correct before/after values', () => {
    const beforeEntry = db.query<{
      storage_strength: number;
      access_utility_sum: number;
    }, [string]>(
      'SELECT storage_strength, access_utility_sum FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-011')!;

    const result = rateRetrieval(db, {
      entry_id: 'test-entry-011',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.storage_strength_before).toBe(beforeEntry.storage_strength);
    expect(result.access_utility_sum_before).toBe(beforeEntry.access_utility_sum);
    expect(result.access_utility_sum_after).toBeCloseTo(
      beforeEntry.access_utility_sum + 0.8, 4
    );
  });

  test('returns entry_id and useful_score', () => {
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.6,
      retrieval_mode: 'context',
    }, mockSession);

    expect(result.entry_id).toBe('test-entry-001');
    expect(result.useful_score).toBe(0.6);
  });
});

// ─── Delegation attribution tests ────────────────────────────

describe('Delegation attribution', () => {
  test('on_behalf_of parameters used for attribution', () => {
    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.7,
      retrieval_mode: 'search',
      on_behalf_of_session_id: 'principal-session-123',
      on_behalf_of_actor_type: 'principal',
      on_behalf_of_actor_id: 'Principal-Opus',
    }, mockSession);

    const feedback = db.query<{
      session_id: string;
      feedback_actor_id: string | null;
    }, [string]>(
      `SELECT rf.session_id, rf.feedback_actor_id
       FROM retrieval_feedback rf
       JOIN state_entries se ON rf.state_entry_id = se.id
       WHERE se.entry_id = ?
       ORDER BY rf.id DESC LIMIT 1`
    ).get('test-entry-001');

    expect(feedback!.session_id).toBe('principal-session-123');
    expect(feedback!.feedback_actor_id).toBe('Principal-Opus');
  });
});

// ─── Input validation tests ──────────────────────────────────

describe('Input validation', () => {
  test('rejects useful_score > 1.0', () => {
    expect(() =>
      rateRetrieval(db, {
        entry_id: 'test-entry-001',
        useful_score: 1.5,
        retrieval_mode: 'search',
      }, mockSession)
    ).toThrow();
  });

  test('rejects useful_score < 0.0', () => {
    expect(() =>
      rateRetrieval(db, {
        entry_id: 'test-entry-001',
        useful_score: -0.1,
        retrieval_mode: 'search',
      }, mockSession)
    ).toThrow();
  });

  test('rejects non-existent entry_id', () => {
    expect(() =>
      rateRetrieval(db, {
        entry_id: 'nonexistent-entry-999',
        useful_score: 0.5,
        retrieval_mode: 'search',
      }, mockSession)
    ).toThrow();
  });
});

// ─── CP-068 T-18: read/feedback.ts actor-type branches ───────

/**
 * CP-068 C-10 removes the genuinely no-op `x ? 'agent' : 'agent'` ternaries in
 * write/tools.ts and write/pipeline.ts. `read/feedback.ts:279-281` is DELIBERATELY
 * EXCLUDED from that sweep because its `'system'` branch is real and reachable
 * (§5, DD-16). T-18 converts that exclusion from a comment into an assertion: all four
 * combinations are pinned, so a future sweep that flattened this expression would fail.
 */
describe('CP-068 T-18 — read/feedback.ts actor-type branches are NOT flattened', () => {
  function lastActorType(entryId: string): string {
    const row = db.query<{ feedback_actor_type: string }, [string]>(
      `SELECT rf.feedback_actor_type
         FROM retrieval_feedback rf
         JOIN state_entries se ON rf.state_entry_id = se.id
        WHERE se.entry_id = ?
        ORDER BY rf.id DESC LIMIT 1`,
    ).get(entryId)!;
    return row.feedback_actor_type;
  }

  const input = {
    entry_id: 'test-entry-001',
    useful_score: 0.6,
    retrieval_mode: 'search' as const,
  };

  test('branch 1: on_behalf_of_actor_type supplied WITH a session context → agent', () => {
    rateRetrieval(db, { ...input, on_behalf_of_actor_type: 'partner' }, mockSession);
    expect(lastActorType('test-entry-001')).toBe('agent');
  });

  test('branch 2: on_behalf_of_actor_type supplied WITHOUT a session context → agent', () => {
    rateRetrieval(db, { ...input, on_behalf_of_actor_type: 'partner' }, null);
    expect(lastActorType('test-entry-001')).toBe('agent');
  });

  test('branch 3: no on_behalf_of_actor_type but a session context IS present → agent', () => {
    rateRetrieval(db, { ...input }, mockSession);
    expect(lastActorType('test-entry-001')).toBe('agent');
  });

  test("branch 4: neither supplied → 'system' — the REAL branch C-10 must not flatten", () => {
    rateRetrieval(db, { ...input }, null);
    expect(lastActorType('test-entry-001')).toBe('system');
  });

  test('an arbitrary non-ACF role string is accepted and still normalizes to agent', () => {
    // C-07 widening (FrameworkRole) plus DD-16: no new runtime rejection, and the role
    // string is never persisted as a role.
    rateRetrieval(db, { ...input, on_behalf_of_actor_type: 'orchestrator-7' }, mockSession);
    expect(lastActorType('test-entry-001')).toBe('agent');
  });
});

// ─── CP-070 B-04: retrieval feedback is a semantic mutation boundary ──────────

describe('CP-070: rating quarantine and coactivation filtering', () => {
  /** Physically retained retired row — the DDL CHECK still accepts it (B-07 preserved). */
  function seedRetired(entryId: string): number {
    db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type,
        confidence, epistemic_status, injection_priority, storage_strength,
        retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (?, 'context_consolidated', 'Retired', 'Retired content', 'misc', 'agent',
                0.8, 'asserted', 'SEARCH_AVAILABLE', 1.0, 1.0, 0, 0.0, 0,
                datetime('now'), datetime('now'))
    `).run(entryId);
    return db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?',
    ).get(entryId)!.id;
  }

  function counters() {
    return {
      feedback: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c,
      pairs: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM coactivation_pairs').get()!.c,
      backup: db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
      ).get()?.value ?? null,
    };
  }

  test('rating an inactive local target is refused before ANY side effect', () => {
    seedRetired('retired-fb-1');
    const before = counters();
    const entryBefore = db.query<{ access_count: number; access_utility_sum: number; storage_strength: number; twu: number; twem: number }, [string]>(
      'SELECT access_count, access_utility_sum, storage_strength, twu, twem FROM state_entries WHERE entry_id = ?',
    ).get('retired-fb-1')!;

    expect(() => rateRetrieval(db, {
      entry_id: 'retired-fb-1',
      useful_score: 0.8,
      retrieval_mode: 'search',
    // CP-stm-084 A1 makes a quarantined physical row semantically not-found.
    // The unchanged counter/entry assertions below still establish the no-side-effect floor.
    }, mockSession)).toThrow(/Entry not found/);

    // Target utility/access fields, retrieval_feedback, coactivation_pairs, and the backup
    // change counter all remain untouched — the rejection precedes the transaction.
    const entryAfter = db.query<{ access_count: number; access_utility_sum: number; storage_strength: number; twu: number; twem: number }, [string]>(
      'SELECT access_count, access_utility_sum, storage_strength, twu, twem FROM state_entries WHERE entry_id = ?',
    ).get('retired-fb-1')!;
    expect(entryAfter).toEqual(entryBefore);
    expect(counters()).toEqual(before);
  });

  test('an active target still rates normally (positive control)', () => {
    const before = counters();
    const result = rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession);

    expect(result.rating_zone).toBe('high_utility');
    expect(counters().feedback).toBe(before.feedback + 1);
  });

  test('inactive coactivation candidates are skipped while active ones still pair', () => {
    const retiredId = seedRetired('retired-fb-2');
    const activeId = db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?',
    ).get('test-entry-003')!.id;

    // Both a RETIRED and an ACTIVE entry were rated in this session moments ago.
    const seedFeedback = db.prepare(
      `INSERT INTO retrieval_feedback (state_entry_id, session_id, retrieval_mode, useful_score, feedback_actor_type)
       VALUES (?, ?, 'search', 0.8, 'agent')`,
    );
    seedFeedback.run(retiredId, mockSession.session_id);
    seedFeedback.run(activeId, mockSession.session_id);

    rateRetrieval(db, {
      entry_id: 'test-entry-001',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession);

    const pairs = db.query<{ a_entry_id: string; b_entry_id: string }, []>(
      'SELECT a_entry_id, b_entry_id FROM coactivation_pairs',
    ).all();

    // The active candidate still forms a pair…
    expect(pairs).toContainEqual({ a_entry_id: 'test-entry-001', b_entry_id: 'test-entry-003' });
    // …while the retired candidate never does, in either canonical position.
    expect(pairs.some(p => p.a_entry_id === 'retired-fb-2' || p.b_entry_id === 'retired-fb-2')).toBe(false);
  });
});
