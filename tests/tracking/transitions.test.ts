/**
 * Tests for CP-044 — Transition Tracking (§3.13)
 *
 * Tests:
 * - First access: no transition recorded (only map update)
 * - Second access: creates from→to pair with count=1
 * - Same entry twice: no self-transition
 * - Repeated transition: count increments
 * - Multi-entry request: transitions follow request order
 * - Session isolation: different sessions don't cross-contaminate
 * - Session cleanup: clearSession removes map state
 * - recordTransitionsForGetState: convenience wrapper
 * - Guardrail: only sams_get_state produces transitions
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  recordTransition,
  clearSession,
  clearAllSessions,
  recordTransitionsForGetState,
} from '../../src/tracking/transitions.js';

// ─── Helpers ─────────────────────────────────────────────────

interface TransitionRow {
  from_entry_id: string;
  to_entry_id: string;
  count: number;
  last_seen_at: string;
}

let db: Database;

function seedTestEntries(db: Database) {
  const entries = [
    { entry_id: 'test-uuid:1', type: 'decision', title: 'Entry 1', content: 'Content 1', section: 'decisions' },
    { entry_id: 'test-uuid:2', type: 'constraint', title: 'Entry 2', content: 'Content 2', section: 'constraints' },
    { entry_id: 'test-uuid:3', type: 'observation', title: 'Entry 3', content: 'Content 3', section: 'observations' },
    { entry_id: 'test-uuid:4', type: 'guide', title: 'Entry 4', content: 'Content 4', section: 'guides' },
    { entry_id: 'test-uuid:5', type: 'todo', title: 'Entry 5', content: 'Content 5', section: 'todos' },
  ];

  const stmt = db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      actor_type, confidence, epistemic_status,
      injection_priority, storage_strength, retrieval_strength,
      access_count, access_utility_sum, negative_feedback_count,
      created_at, modified_at
    ) VALUES (?, ?, ?, ?, ?, 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 0.5, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
  `);

  for (const e of entries) {
    stmt.run(e.entry_id, e.type, e.title, e.content, e.section);
  }
}

function getTransitions(db: Database): TransitionRow[] {
  return db.query<TransitionRow, []>(
    'SELECT from_entry_id, to_entry_id, count, last_seen_at FROM transition_counts ORDER BY from_entry_id, to_entry_id'
  ).all();
}

function getTransitionCount(db: Database): number {
  const row = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM transition_counts'
  ).get();
  return row?.cnt ?? 0;
}

// ─── Setup / Teardown ────────────────────────────────────────

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
  seedTestEntries(db);
  clearAllSessions(); // Reset in-memory map between tests
});

afterEach(() => {
  clearAllSessions();
  cleanupDb(db);
});

// ─── Unit Tests: recordTransition ────────────────────────────

describe('recordTransition', () => {
  test('first access: no transition recorded, only map update', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');

    expect(getTransitionCount(db)).toBe(0);
  });

  test('second access: creates from→to pair with count=1', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
    expect(transitions[0].count).toBe(1);
    expect(transitions[0].last_seen_at).toBeTruthy();
  });

  test('same entry twice: no self-transition', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:1');

    expect(getTransitionCount(db)).toBe(0);
  });

  test('repeated transition: count increments', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');
    // Go back to 1, then to 2 again
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    const transitions = getTransitions(db);
    // Should have two pairs: 1→2 (count=2) and 2→1 (count=1)
    const oneToTwo = transitions.find(t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:2');
    const twoToOne = transitions.find(t => t.from_entry_id === 'test-uuid:2' && t.to_entry_id === 'test-uuid:1');

    expect(oneToTwo).toBeDefined();
    expect(oneToTwo!.count).toBe(2);
    expect(twoToOne).toBeDefined();
    expect(twoToOne!.count).toBe(1);
  });

  test('third access creates chained transitions', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');
    recordTransition(db, 'session-1', 'test-uuid:3');

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(2);

    const oneToTwo = transitions.find(t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:2');
    const twoToThree = transitions.find(t => t.from_entry_id === 'test-uuid:2' && t.to_entry_id === 'test-uuid:3');

    expect(oneToTwo).toBeDefined();
    expect(oneToTwo!.count).toBe(1);
    expect(twoToThree).toBeDefined();
    expect(twoToThree!.count).toBe(1);
  });

  test('last_seen_at is updated on increment', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    const first = getTransitions(db)[0];
    expect(first.last_seen_at).toBeTruthy();

    // Do it again
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    const second = getTransitions(db).find(
      t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:2'
    );
    expect(second!.count).toBe(2);
    expect(second!.last_seen_at).toBeTruthy();
  });
});

// ─── Session Isolation ───────────────────────────────────────

describe('session isolation', () => {
  test('different sessions have independent transition tracking', () => {
    // Session 1: 1→2
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    // Session 2: 3→4
    recordTransition(db, 'session-2', 'test-uuid:3');
    recordTransition(db, 'session-2', 'test-uuid:4');

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(2);

    const oneToTwo = transitions.find(t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:2');
    const threeToFour = transitions.find(t => t.from_entry_id === 'test-uuid:3' && t.to_entry_id === 'test-uuid:4');

    expect(oneToTwo).toBeDefined();
    expect(threeToFour).toBeDefined();
  });

  test('sessions do not cross-contaminate: no transition between session boundaries', () => {
    // Session 1 last access: entry 1
    recordTransition(db, 'session-1', 'test-uuid:1');

    // Session 2 first access: entry 2 — should NOT create 1→2 transition
    recordTransition(db, 'session-2', 'test-uuid:2');

    expect(getTransitionCount(db)).toBe(0);
  });

  test('same transition in two sessions increments the same row', () => {
    // Both sessions do 1→2
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    recordTransition(db, 'session-2', 'test-uuid:1');
    recordTransition(db, 'session-2', 'test-uuid:2');

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].count).toBe(2); // Same pair, incremented by both sessions
  });
});

// ─── Session Cleanup ─────────────────────────────────────────

describe('clearSession', () => {
  test('removes session from tracking map', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    clearSession('session-1');

    // Next access should be treated as first access (no transition)
    recordTransition(db, 'session-1', 'test-uuid:2');

    expect(getTransitionCount(db)).toBe(0);
  });

  test('does not affect other sessions', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-2', 'test-uuid:3');

    clearSession('session-1');

    // Session 2 should still track normally
    recordTransition(db, 'session-2', 'test-uuid:4');

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:3');
    expect(transitions[0].to_entry_id).toBe('test-uuid:4');
  });

  test('clearing non-existent session is a no-op', () => {
    clearSession('nonexistent');
    // No error, no effect
    expect(getTransitionCount(db)).toBe(0);
  });
});

describe('clearAllSessions', () => {
  test('removes all sessions from tracking map', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-2', 'test-uuid:3');

    clearAllSessions();

    // Both sessions should be treated as first access
    recordTransition(db, 'session-1', 'test-uuid:2');
    recordTransition(db, 'session-2', 'test-uuid:4');

    expect(getTransitionCount(db)).toBe(0);
  });
});

// ─── recordTransitionsForGetState ────────────────────────────

describe('recordTransitionsForGetState', () => {
  test('records transitions for returned entries in request order', () => {
    // Simulate a previous access
    recordTransition(db, 'session-1', 'test-uuid:5');

    // Simulate sams_get_state(["test-uuid:1", "test-uuid:2", "test-uuid:3"])
    const requestedIds = ['test-uuid:1', 'test-uuid:2', 'test-uuid:3'];
    const returnedEntries = [
      { entry_id: 'test-uuid:1' },
      { entry_id: 'test-uuid:2' },
      { entry_id: 'test-uuid:3' },
    ];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    const transitions = getTransitions(db);
    // Should have: 5→1, 1→2, 2→3
    expect(transitions).toHaveLength(3);

    const fiveToOne = transitions.find(t => t.from_entry_id === 'test-uuid:5' && t.to_entry_id === 'test-uuid:1');
    const oneToTwo = transitions.find(t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:2');
    const twoToThree = transitions.find(t => t.from_entry_id === 'test-uuid:2' && t.to_entry_id === 'test-uuid:3');

    expect(fiveToOne).toBeDefined();
    expect(oneToTwo).toBeDefined();
    expect(twoToThree).toBeDefined();
  });

  test('skips entries not found in returned results', () => {
    const requestedIds = ['test-uuid:1', 'nonexistent:99', 'test-uuid:3'];
    const returnedEntries = [
      { entry_id: 'test-uuid:1' },
      { entry_id: 'test-uuid:3' },
    ];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    const transitions = getTransitions(db);
    // Should have: 1→3 (nonexistent skipped)
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:3');
  });

  test('does nothing with empty requested IDs', () => {
    recordTransitionsForGetState(db, 'session-1', [], [{ entry_id: 'test-uuid:1' }]);
    expect(getTransitionCount(db)).toBe(0);
  });

  test('does nothing with empty returned entries', () => {
    recordTransitionsForGetState(db, 'session-1', ['test-uuid:1'], []);
    expect(getTransitionCount(db)).toBe(0);
  });

  test('does nothing with empty session ID', () => {
    recordTransitionsForGetState(db, '', ['test-uuid:1'], [{ entry_id: 'test-uuid:1' }]);
    expect(getTransitionCount(db)).toBe(0);
  });

  test('single entry request: only updates map, no transition', () => {
    recordTransitionsForGetState(db, 'session-1', ['test-uuid:1'], [{ entry_id: 'test-uuid:1' }]);
    expect(getTransitionCount(db)).toBe(0);

    // But a subsequent single-entry request creates a transition
    recordTransitionsForGetState(db, 'session-1', ['test-uuid:2'], [{ entry_id: 'test-uuid:2' }]);
    expect(getTransitionCount(db)).toBe(1);

    const transitions = getTransitions(db);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
  });

  test('handles name-prefixed entry IDs with resolution', () => {
    // Seed a project UUID so resolveEntryIds can work
    db.run(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid')`);

    // Request with name prefix, returned with UUID prefix
    const requestedIds = ['test-project:1'];
    const returnedEntries = [{ entry_id: 'test-uuid:1' }];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    // Should have updated the map (no transition yet, first access)
    // Now request another entry
    recordTransitionsForGetState(db, 'session-1', ['test-uuid:2'], [{ entry_id: 'test-uuid:2' }]);

    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
  });

  test('error entries from getState do NOT produce transitions', () => {
    // Simulate a previous access
    recordTransition(db, 'session-1', 'test-uuid:5');

    // Simulate getState returning a mix of successful and error entries
    const requestedIds = ['test-uuid:1', 'nonexistent:99', 'test-uuid:3'];
    const returnedEntries = [
      { entry_id: 'test-uuid:1' },
      { entry_id: 'nonexistent:99', error: 'Entry not found in project: other-project' },
      { entry_id: 'test-uuid:3' },
    ];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    const transitions = getTransitions(db);
    // Should have: 5→1, 1→3 (error entry skipped entirely)
    expect(transitions).toHaveLength(2);

    const fiveToOne = transitions.find(t => t.from_entry_id === 'test-uuid:5' && t.to_entry_id === 'test-uuid:1');
    const oneToThree = transitions.find(t => t.from_entry_id === 'test-uuid:1' && t.to_entry_id === 'test-uuid:3');

    expect(fiveToOne).toBeDefined();
    expect(oneToThree).toBeDefined();

    // Verify no transition involves the error entry
    const errorTransition = transitions.find(
      t => t.from_entry_id === 'nonexistent:99' || t.to_entry_id === 'nonexistent:99'
    );
    expect(errorTransition).toBeUndefined();
  });

  test('all-error entries produce no transitions', () => {
    recordTransition(db, 'session-1', 'test-uuid:5');

    const requestedIds = ['bad:1', 'bad:2'];
    const returnedEntries = [
      { entry_id: 'bad:1', error: 'Project not found in federation: bad' },
      { entry_id: 'bad:2', error: 'Project not found in federation: bad' },
    ];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    // No transitions should be recorded (all entries are errors)
    expect(getTransitionCount(db)).toBe(0);
  });

  test('cross-project entries matched via second pass (canonical ID mismatch)', () => {
    // Simulate: agent requests "other-project:42", resolveEntryIds can't resolve
    // locally (returns "other-project:42" unchanged), but getState returns the
    // entry with canonical UUID-prefixed entry_id "remote-uuid:42".
    // The second pass should pick up the remote entry.
    recordTransition(db, 'session-1', 'test-uuid:1');

    const requestedIds = ['other-project:42'];
    const returnedEntries = [{ entry_id: 'remote-uuid:42' }];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    const transitions = getTransitions(db);
    // Should have: test-uuid:1 → remote-uuid:42 (picked up by second pass)
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('remote-uuid:42');
  });

  test('no duplicate transitions when local resolution matches returned canonical ID', () => {
    // Simulate: agent requests "test-uuid:1" which resolves locally to "test-uuid:1"
    // and getState returns { entry_id: "test-uuid:1" }. Both passes would match,
    // but the recordedIds set prevents double-recording.
    const requestedIds = ['test-uuid:1', 'test-uuid:2'];
    const returnedEntries = [
      { entry_id: 'test-uuid:1' },
      { entry_id: 'test-uuid:2' },
    ];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    // Should have exactly 1 transition: 1→2 (no duplicates)
    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
    expect(transitions[0].count).toBe(1); // Not 2 — no double counting
  });
});

// ─── Guardrail Tests ─────────────────────────────────────────

describe('guardrails', () => {
  test('transition_counts table starts empty', () => {
    expect(getTransitionCount(db)).toBe(0);
  });

  test('only sams_get_state should produce transitions (design intent)', () => {
    // This test documents the design: sams_search, Mode 1 injection,
    // and Mode 2 activation do NOT call recordTransition.
    // We verify that the transition_counts table is only populated
    // when recordTransition is explicitly called.

    // Simulate Mode 1 injection (no recordTransition call)
    // Simulate sams_search (no recordTransition call)
    // Simulate Mode 2 activation (no recordTransition call)
    // None of these call recordTransition — table stays empty
    expect(getTransitionCount(db)).toBe(0);

    // Only explicit recordTransition produces rows
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');
    expect(getTransitionCount(db)).toBe(1);
  });

  test('transition data is directional (A→B ≠ B→A)', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');

    const oneToTwo = db.query<TransitionRow, [string, string]>(
      'SELECT * FROM transition_counts WHERE from_entry_id = ? AND to_entry_id = ?'
    ).get('test-uuid:1', 'test-uuid:2');

    const twoToOne = db.query<TransitionRow, [string, string]>(
      'SELECT * FROM transition_counts WHERE from_entry_id = ? AND to_entry_id = ?'
    ).get('test-uuid:2', 'test-uuid:1');

    expect(oneToTwo).toBeDefined();
    expect(twoToOne).toBeNull(); // Reverse direction not created
  });

  test('ON CONFLICT increments correctly for high-frequency transitions', () => {
    // Simulate a frequently-repeated transition pattern
    for (let i = 0; i < 10; i++) {
      recordTransition(db, 'session-1', 'test-uuid:1');
      recordTransition(db, 'session-1', 'test-uuid:2');
    }

    const transition = db.query<TransitionRow, [string, string]>(
      'SELECT * FROM transition_counts WHERE from_entry_id = ? AND to_entry_id = ?'
    ).get('test-uuid:1', 'test-uuid:2');

    expect(transition).toBeDefined();
    expect(transition!.count).toBe(10);
  });
});
