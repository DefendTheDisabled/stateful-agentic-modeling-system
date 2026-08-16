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
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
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

  test('CP-070: an unresolvable returned endpoint produces no transition write', () => {
    // Supersedes the pre-CP-070 "matched via second pass" expectation. Previously a returned
    // canonical ID was written verbatim; CP-070 B-04f requires every endpoint to resolve to
    // exactly one ACTIVE local or federated row before any write. With no federation registry
    // supplied, "remote-uuid:42" resolves nowhere and is therefore never written or cached.
    recordTransition(db, 'session-1', 'test-uuid:1');

    const requestedIds = ['other-project:42'];
    const returnedEntries = [{ entry_id: 'remote-uuid:42' }];

    recordTransitionsForGetState(db, 'session-1', requestedIds, returnedEntries);

    expect(getTransitionCount(db)).toBe(0);

    // The invalid endpoint was not cached either: the still-valid predecessor remains the anchor.
    recordTransition(db, 'session-1', 'test-uuid:2');
    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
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

// ─── CP-070 B-04f: endpoint validation at the write function ──

/** Retire a row in place — the DDL CHECK still accepts the value (B-07 preserved). */
function retireEntry(target: Database, entryId: string): void {
  target.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?`).run(entryId);
}

describe('CP-070: cached predecessor and current endpoint validation', () => {
  test('a cached predecessor that became inactive produces no write; current becomes the anchor', () => {
    // Cache an ACTIVE predecessor.
    recordTransition(db, 'session-1', 'test-uuid:1');
    expect(getTransitionCount(db)).toBe(0);

    // It is retired out-of-band between calls — exactly the case a successful current result
    // cannot detect, which is why recordTransition revalidates the predecessor at write time.
    retireEntry(db, 'test-uuid:1');

    recordTransition(db, 'session-1', 'test-uuid:2');
    expect(getTransitionCount(db)).toBe(0);

    // The active current endpoint still becomes the new cache anchor.
    recordTransition(db, 'session-1', 'test-uuid:3');
    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:2');
    expect(transitions[0].to_entry_id).toBe('test-uuid:3');
  });

  test('an inactive current endpoint is neither written nor cached', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    retireEntry(db, 'test-uuid:2');

    recordTransition(db, 'session-1', 'test-uuid:2');
    expect(getTransitionCount(db)).toBe(0);

    // The anchor is still test-uuid:1 — the invalid current endpoint was not cached.
    recordTransition(db, 'session-1', 'test-uuid:3');
    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:3');
  });

  test('a missing endpoint produces no write (guard lives at the write function)', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    // Direct call with an id that exists nowhere — callers cannot bypass the guard by skipping
    // recordTransitionsForGetState.
    recordTransition(db, 'session-1', 'no-such-entry:999');
    expect(getTransitionCount(db)).toBe(0);
  });

  test('a malformed but physically present local endpoint is neither written nor cached', () => {
    db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type, confidence,
        epistemic_status, injection_priority, storage_strength, retrieval_strength
      ) VALUES (?, 'decision', 'Malformed', 'Malformed', 'decisions', 'agent', 0.8,
                'asserted', 'SEARCH_AVAILABLE', 1.0, 1.0)
    `).run('malformed-local-endpoint');

    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'malformed-local-endpoint');
    expect(getTransitionCount(db)).toBe(0);

    recordTransition(db, 'session-1', 'test-uuid:2');
    expect(getTransitions(db)).toEqual([
      expect.objectContaining({ from_entry_id: 'test-uuid:1', to_entry_id: 'test-uuid:2' }),
    ]);
  });

  test('both endpoints active and different still writes normally (positive control)', () => {
    recordTransition(db, 'session-1', 'test-uuid:1');
    recordTransition(db, 'session-1', 'test-uuid:2');
    const transitions = getTransitions(db);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].from_entry_id).toBe('test-uuid:1');
    expect(transitions[0].to_entry_id).toBe('test-uuid:2');
  });
});

// ─── CP-070 B-04f: cross-project request-order preservation ──

describe('CP-070: cross-project transition directions', () => {
  let localDb: Database;
  let remoteADb: Database;
  let remoteBDb: Database;
  let fedDb: Database;
  let localDir: string;
  let remoteADir: string;
  let remoteBDir: string;
  let fedDir: string;

  const LOCAL_UUID = 'local-uuid-tr';
  const REMOTE_A = 'remote-a-uuid-tr';
  const REMOTE_B = 'remote-b-uuid-tr';

  function seedMeta(target: Database, uuid: string, name: string): void {
    const stmt = target.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
    for (const [key, value] of [
      ['project_id', name], ['project_uuid', uuid], ['project_name', name],
    ]) stmt.run(key, value);
  }

  function seedRow(target: Database, entryId: string, type = 'decision'): void {
    target.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (?, ?, ?, ?, 'decisions', 'agent', 0.8, 'asserted',
                'SEARCH_AVAILABLE', 1.0, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
    `).run(entryId, type, `Title ${entryId}`, `Content ${entryId}`);
  }

  function openRemote(dir: string, uuid: string, name: string): Database {
    mkdirSync(join(dir, '.state'), { recursive: true });
    const target = new Database(join(dir, '.state', 'sams.db'), { create: true });
    target.exec('PRAGMA journal_mode = WAL');
    applySchema(target);
    seedMeta(target, uuid, name);
    return target;
  }

  beforeEach(() => {
    clearAllSessions();
    localDir = createIsolatedTestDir('tr-local-');
    remoteADir = createIsolatedTestDir('tr-remote-a-');
    remoteBDir = createIsolatedTestDir('tr-remote-b-');
    fedDir = createIsolatedTestDir('tr-fed-');
    mkdirSync(join(fedDir, '.sams'), { recursive: true });

    localDb = new Database(':memory:');
    localDb.exec('PRAGMA journal_mode = WAL');
    applySchema(localDb);
    seedMeta(localDb, LOCAL_UUID, 'local-project');
    seedRow(localDb, `${LOCAL_UUID}:1`);

    remoteADb = openRemote(remoteADir, REMOTE_A, 'remote-a');
    seedRow(remoteADb, `${REMOTE_A}:1`);
    remoteBDb = openRemote(remoteBDir, REMOTE_B, 'remote-b');
    seedRow(remoteBDb, `${REMOTE_B}:1`);

    fedDb = openFederation(fedDir);
    registerProject(fedDb, LOCAL_UUID, localDir, 'local-project');
    registerProject(fedDb, REMOTE_A, remoteADir, 'remote-a');
    registerProject(fedDb, REMOTE_B, remoteBDir, 'remote-b');
  });

  afterEach(() => {
    clearAllSessions();
    for (const target of [remoteADb, remoteBDb, fedDb]) {
      try { target.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    }
    for (const target of [localDb, remoteADb, remoteBDb, fedDb]) {
      try { target.close(); } catch { /* ignore */ }
    }
    Bun.sleepSync(50);
    for (const dir of [localDir, remoteADir, remoteBDir, fedDir]) {
      try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function transitionsOf(target: Database): TransitionRow[] {
    return target.query<TransitionRow, []>(
      'SELECT from_entry_id, to_entry_id, count, last_seen_at FROM transition_counts',
    ).all();
  }

  test('local→remote follows REQUEST order, not returned order', () => {
    // Returned entries are deliberately in the OPPOSITE order to prove request order governs.
    recordTransitionsForGetState(
      localDb, 'sess-x',
      ['local-project:1', 'remote-a:1'],
      [{ entry_id: `${REMOTE_A}:1` }, { entry_id: `${LOCAL_UUID}:1` }],
      fedDb,
    );

    const rows = transitionsOf(localDb);
    expect(rows).toHaveLength(1);
    expect(rows[0].from_entry_id).toBe(`${LOCAL_UUID}:1`);
    expect(rows[0].to_entry_id).toBe(`${REMOTE_A}:1`);
  });

  test('remote→local follows REQUEST order (the pre-CP-070 inversion case)', () => {
    recordTransitionsForGetState(
      localDb, 'sess-y',
      ['remote-a:1', 'local-project:1'],
      [{ entry_id: `${LOCAL_UUID}:1` }, { entry_id: `${REMOTE_A}:1` }],
      fedDb,
    );

    const rows = transitionsOf(localDb);
    expect(rows).toHaveLength(1);
    expect(rows[0].from_entry_id).toBe(`${REMOTE_A}:1`);
    expect(rows[0].to_entry_id).toBe(`${LOCAL_UUID}:1`);
  });

  test('remote→remote across two federated projects', () => {
    recordTransitionsForGetState(
      localDb, 'sess-z',
      ['remote-a:1', 'remote-b:1'],
      [{ entry_id: `${REMOTE_A}:1` }, { entry_id: `${REMOTE_B}:1` }],
      fedDb,
    );

    const rows = transitionsOf(localDb);
    expect(rows).toHaveLength(1);
    expect(rows[0].from_entry_id).toBe(`${REMOTE_A}:1`);
    expect(rows[0].to_entry_id).toBe(`${REMOTE_B}:1`);
  });

  test('an inactive REMOTE endpoint produces no write', () => {
    retireEntry(remoteADb, `${REMOTE_A}:1`);

    recordTransitionsForGetState(
      localDb, 'sess-i',
      ['local-project:1', 'remote-a:1'],
      [{ entry_id: `${LOCAL_UUID}:1` }, { entry_id: `${REMOTE_A}:1` }],
      fedDb,
    );

    expect(transitionsOf(localDb)).toHaveLength(0);
  });

  test('an unavailable federated project produces no write', () => {
    registerProject(fedDb, 'ghost-uuid-tr', join(fedDir, 'nonexistent'), 'ghost-tr');

    recordTransition(localDb, 'sess-g', `${LOCAL_UUID}:1`, fedDb);
    recordTransition(localDb, 'sess-g', 'ghost-uuid-tr:1', fedDb);

    expect(transitionsOf(localDb)).toHaveLength(0);
  });

  test('an ambiguous prefix matching two active projects fails closed', () => {
    // One row matches by id, another by name → the resolver requires exactly one.
    // Distinct paths are required: federation enforces UNIQUE(projects.path).
    const ambigDirA = createIsolatedTestDir('tr-ambig-a-');
    const ambigDirB = createIsolatedTestDir('tr-ambig-b-');
    try {
      registerProject(fedDb, 'ambig-tr', ambigDirA, 'other-name-tr');
      registerProject(fedDb, 'other-id-tr', ambigDirB, 'ambig-tr');

      recordTransition(localDb, 'sess-a', `${LOCAL_UUID}:1`, fedDb);
      recordTransition(localDb, 'sess-a', 'ambig-tr:1', fedDb);

      expect(transitionsOf(localDb)).toHaveLength(0);
    } finally {
      for (const dir of [ambigDirA, ambigDirB]) {
        try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  test('a local exact row plus a competing remote claim fails closed', () => {
    seedRow(localDb, `${REMOTE_A}:99`);
    seedRow(remoteADb, `${REMOTE_A}:99`);

    recordTransition(localDb, 'sess-local-remote-ambiguity', `${LOCAL_UUID}:1`, fedDb);
    recordTransition(localDb, 'sess-local-remote-ambiguity', `${REMOTE_A}:99`, fedDb);

    expect(transitionsOf(localDb)).toHaveLength(0);
  });
});
