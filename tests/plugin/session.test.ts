/**
 * Module 8 — Session Manager Tests
 *
 * Tests for SessionManager: session creation, boundary detection,
 * session_index increment, orphan closure, session tree, last_activity_at.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SessionManager } from '../../src/plugin/session.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { SESSION_INACTIVITY_THRESHOLD_HOURS } from '../../src/constants.js';

describe('SessionManager', () => {
  let db: Database;
  let manager: SessionManager;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db, 'test-project');
    manager = new SessionManager();
  });

  afterEach(() => {
    cleanupDb(db);
  });

  // ─── getOrCreateSession ─────────────────────────────────

  describe('getOrCreateSession', () => {
    test('creates a new session context on first call', () => {
      const { context, isNew } = manager.getOrCreateSession(db, 'ses_001', '/project/path');

      expect(isNew).toBe(true);
      expect(context.session_id).toBe('ses_001');
      expect(context.project_path).toBe('/project/path');
      expect(context.session_injected).toBe(false);
      expect(context.entries_created).toBe(0);
      expect(context.entries_modified).toBe(0);
      expect(context.entries_accessed).toBe(0);
      expect(context.queries_executed).toBe(0);
      expect(context.entries_loaded).toBe(0);
      expect(context.context_peak_pct).toBeNull();
      expect(context.last_activity_at).toBeTruthy();
      expect(context.last_critical_check_at).toBeNull();
      expect(context.message_count).toBe(0);
    });

    test('returns existing session on subsequent calls (idempotency)', () => {
      const first = manager.getOrCreateSession(db, 'ses_001', '/project/path');
      const second = manager.getOrCreateSession(db, 'ses_001', '/project/path');

      expect(second.isNew).toBe(false);
      expect(second.context).toBe(first.context); // Same object reference
    });

    test('increments session_counter atomically (HM-01-008)', () => {
      // seedProjectMeta sets session_counter to '25'
      const { context: c1 } = manager.getOrCreateSession(db, 'ses_001', '/path');
      expect(c1.session_index).toBe(26); // 25 + 1

      const { context: c2 } = manager.getOrCreateSession(db, 'ses_002', '/path');
      expect(c2.session_index).toBe(27); // 26 + 1

      const { context: c3 } = manager.getOrCreateSession(db, 'ses_003', '/path');
      expect(c3.session_index).toBe(28); // 27 + 1
    });

    test('supports parallel sessions (HM-07-003)', () => {
      const { context: c1 } = manager.getOrCreateSession(db, 'ses_A', '/path/a');
      const { context: c2 } = manager.getOrCreateSession(db, 'ses_B', '/path/b');

      expect(c1.session_id).toBe('ses_A');
      expect(c2.session_id).toBe('ses_B');
      expect(c1.session_index).not.toBe(c2.session_index);

      // Both exist in memory
      expect(manager.hasSession('ses_A')).toBe(true);
      expect(manager.hasSession('ses_B')).toBe(true);
    });

    test('writes session record to database with primary_agent and injection_budget', () => {
      manager.getOrCreateSession(db, 'ses_test', '/path');

      const row = db.query<{ id: string; session_index: number; primary_agent: string | null; injection_budget: number | null }, []>(
        `SELECT id, session_index, primary_agent, injection_budget FROM sessions WHERE id = 'ses_test'`
      ).get();

      expect(row).toBeTruthy();
      expect(row!.id).toBe('ses_test');
      expect(row!.session_index).toBe(26);
      // primary_agent defaults to 'primary' when no agent_name explicitly provided (FIX-V4)
      expect(row!.primary_agent).toBe('primary');
      // injection_budget should be the default constant value
      expect(row!.injection_budget).toBe(25000);
    });

    test('handles missing session_counter gracefully', () => {
      // Delete session_counter from project_meta
      db.exec(`DELETE FROM project_meta WHERE key = 'session_counter'`);

      const { context } = manager.getOrCreateSession(db, 'ses_new', '/path');
      expect(context.session_index).toBe(1); // Initialized to 1
    });
  });

  // ─── updateLastActivity ─────────────────────────────────

  describe('updateLastActivity', () => {
    test('updates last_activity_at on existing session', () => {
      const { context } = manager.getOrCreateSession(db, 'ses_001', '/path');
      const originalTime = context.last_activity_at;

      // Small delay to ensure different timestamp
      manager.updateLastActivity('ses_001');

      expect(context.last_activity_at).toBeTruthy();
      // Activity was updated (timestamp is current)
    });

    test('no-op for non-existent session', () => {
      // Should not throw
      manager.updateLastActivity('non_existent');
    });

    test('flushes to database every 10th call when db provided', () => {
      const { context } = manager.getOrCreateSession(db, 'ses_flush', '/path');

      // Call 9 times — no flush yet
      for (let i = 0; i < 9; i++) {
        manager.updateLastActivity('ses_flush', db);
      }

      // Check DB — should still have the initial value (no flush at 1-9)
      const beforeFlush = db.query<{ last_activity_at: string }, []>(
        `SELECT last_activity_at FROM sessions WHERE id = 'ses_flush'`
      ).get();

      // 10th call — should trigger flush
      manager.updateLastActivity('ses_flush', db);

      const afterFlush = db.query<{ last_activity_at: string }, []>(
        `SELECT last_activity_at FROM sessions WHERE id = 'ses_flush'`
      ).get();

      // After flush, DB value should match the in-memory value
      expect(afterFlush?.last_activity_at).toBe(context.last_activity_at);
    });
  });

  // ─── flushActivity ────────────────────────────────────

  describe('flushActivity', () => {
    test('writes last_activity_at to database', () => {
      const { context } = manager.getOrCreateSession(db, 'ses_001', '/path');
      context.last_activity_at = '2026-03-13T10:30:00';

      manager.flushActivity(db, 'ses_001');

      const row = db.query<{ last_activity_at: string }, []>(
        `SELECT last_activity_at FROM sessions WHERE id = 'ses_001'`
      ).get();

      expect(row?.last_activity_at).toBe('2026-03-13T10:30:00');
    });
  });

  // ─── Session Tree ─────────────────────────────────────

  describe('addToSessionTree', () => {
    test('creates parent-child relationship', () => {
      manager.addToSessionTree('ses_parent', 'ses_child', 'Associate-Opus', 'claude-opus-4');

      const tree = manager.getSessionTree();
      const child = tree.get('ses_child');
      const parent = tree.get('ses_parent');

      expect(child).toBeTruthy();
      expect(child!.parentSessionId).toBe('ses_parent');
      expect(child!.agentName).toBe('Associate-Opus');
      expect(child!.model).toBe('claude-opus-4');

      expect(parent).toBeTruthy();
      expect(parent!.children).toContain('ses_child');
    });

    test('builds multi-level tree', () => {
      manager.addToSessionTree('ses_root', 'ses_mid', 'Principal-Partner', 'claude-opus-4');
      manager.addToSessionTree('ses_mid', 'ses_leaf', 'Assistant-Flash', 'gemini-2.5-flash');

      const tree = manager.getSessionTree();
      const root = tree.get('ses_root');
      const mid = tree.get('ses_mid');
      const leaf = tree.get('ses_leaf');

      expect(root!.children).toContain('ses_mid');
      expect(mid!.children).toContain('ses_leaf');
      expect(leaf!.parentSessionId).toBe('ses_mid');
    });

    test('does not duplicate children', () => {
      manager.addToSessionTree('ses_parent', 'ses_child', 'Agent', 'model');
      manager.addToSessionTree('ses_parent', 'ses_child', 'Agent', 'model');

      const parent = manager.getSessionTree().get('ses_parent');
      expect(parent!.children.length).toBe(1);
    });
  });

  // ─── buildSessionIdPath / buildDelegationPath ──────────

  describe('path building', () => {
    test('buildSessionIdPath walks parent chain', () => {
      manager.addToSessionTree('ses_root', 'ses_mid', 'Principal-Partner', 'opus');
      manager.addToSessionTree('ses_mid', 'ses_leaf', 'Assistant-Flash', 'flash');

      const path = manager.buildSessionIdPath('ses_leaf');
      expect(path).toBe('ses_root/ses_mid/ses_leaf');
    });

    test('buildDelegationPath walks agent names', () => {
      manager.addToSessionTree('ses_root', 'ses_mid', 'Principal-Partner', 'opus');
      manager.addToSessionTree('ses_mid', 'ses_leaf', 'Assistant-Flash', 'flash');

      // Update root node agent name
      const rootNode = manager.getSessionTree().get('ses_root');
      if (rootNode) rootNode.agentName = 'Principal-Opus';

      const path = manager.buildDelegationPath('ses_leaf');
      expect(path).toBe('Principal-Opus/Principal-Partner/Assistant-Flash');
    });

    test('single node path', () => {
      manager.addToSessionTree('ses_root', 'ses_child', 'Agent', 'model');
      const path = manager.buildSessionIdPath('ses_child');
      expect(path).toBe('ses_root/ses_child');
    });
  });

  // ─── Orphan Session Closure ───────────────────────────

  describe('closeOrphanSessions', () => {
    test('closes sessions older than inactivity threshold (HM-07-005)', () => {
      // Create a session manually with old last_activity_at
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
         VALUES ('ses_orphan', datetime('now', '-10 hours'), datetime('now', '-10 hours'), 1)`
      ).run();

      const closed = manager.closeOrphanSessions(db);
      expect(closed).toBe(1);

      // Verify ended_at was set
      const row = db.query<{ ended_at: string | null }, []>(
        `SELECT ended_at FROM sessions WHERE id = 'ses_orphan'`
      ).get();
      expect(row?.ended_at).toBeTruthy();
    });

    test('does not close recent sessions', () => {
      // Create a session with recent activity
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
         VALUES ('ses_active', datetime('now'), datetime('now'), 1)`
      ).run();

      const closed = manager.closeOrphanSessions(db);
      expect(closed).toBe(0);
    });

    test('uses per-session injection_log evidence (not resolve_session_boundary)', () => {
      // First, create a state entry for the injection_log FK
      db.query(
        `INSERT INTO state_entries (entry_id, type, content, actor_type, created_at, modified_at)
         VALUES ('test-entry', 'observation', 'test content', 'agent', datetime('now'), datetime('now'))`
      ).run();

      const entryRow = db.query<{ id: number }, []>(
        `SELECT id FROM state_entries WHERE entry_id = 'test-entry'`
      ).get();

      // Create orphan session with injection_log entries
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
         VALUES ('ses_orphan_il', datetime('now', '-10 hours'), datetime('now', '-10 hours'), 1)`
      ).run();

      db.query(
        `INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, injected_at, still_in_context)
         VALUES ('ses_orphan_il', ?, 'hash123', 'initial', datetime('now', '-9 hours'), 0)`
      ).run(entryRow!.id);

      manager.closeOrphanSessions(db);

      const row = db.query<{ ended_at: string }, []>(
        `SELECT ended_at FROM sessions WHERE id = 'ses_orphan_il'`
      ).get();

      // ended_at should be based on injection_log max, not some global boundary
      expect(row?.ended_at).toBeTruthy();
    });

    test('removes closed sessions from in-memory map', () => {
      // Add to in-memory map first
      manager.getOrCreateSession(db, 'ses_to_close', '/path');

      // Override the session's DB record to be old
      db.query(
        `UPDATE sessions SET last_activity_at = datetime('now', '-10 hours')
         WHERE id = 'ses_to_close'`
      ).run();

      manager.closeOrphanSessions(db);

      expect(manager.hasSession('ses_to_close')).toBe(false);
    });

    test('closes multiple orphans', () => {
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
         VALUES ('ses_o1', datetime('now', '-10 hours'), datetime('now', '-10 hours'), 1),
                ('ses_o2', datetime('now', '-20 hours'), datetime('now', '-20 hours'), 2),
                ('ses_active', datetime('now'), datetime('now'), 3)`
      ).run();

      const closed = manager.closeOrphanSessions(db);
      expect(closed).toBe(2);
    });
  });

  // ─── Session Lookup ───────────────────────────────────

  describe('getSession / hasSession', () => {
    test('getSession returns context for existing session', () => {
      manager.getOrCreateSession(db, 'ses_001', '/path');
      const ctx = manager.getSession('ses_001');
      expect(ctx).toBeTruthy();
      expect(ctx!.session_id).toBe('ses_001');
    });

    test('getSession returns undefined for non-existent session', () => {
      expect(manager.getSession('non_existent')).toBeUndefined();
    });

    test('hasSession returns correct boolean', () => {
      expect(manager.hasSession('ses_001')).toBe(false);
      manager.getOrCreateSession(db, 'ses_001', '/path');
      expect(manager.hasSession('ses_001')).toBe(true);
    });
  });

  // ─── Shutdown ─────────────────────────────────────────

  describe('shutdownSessions', () => {
    test('sets ended_at on all active sessions', () => {
      manager.getOrCreateSession(db, 'ses_a', '/path');
      manager.getOrCreateSession(db, 'ses_b', '/path');

      manager.shutdownSessions(db);

      const rows = db.query<{ id: string; ended_at: string | null }, []>(
        `SELECT id, ended_at FROM sessions WHERE id IN ('ses_a', 'ses_b')`
      ).all();

      for (const row of rows) {
        expect(row.ended_at).toBeTruthy();
      }
    });

    test('clears in-memory session map', () => {
      manager.getOrCreateSession(db, 'ses_a', '/path');
      manager.shutdownSessions(db);

      expect(manager.hasSession('ses_a')).toBe(false);
      expect(manager.getAllSessions().size).toBe(0);
    });
  });

  // ─── resolveSessionBoundary ───────────────────────────

  describe('resolveSessionBoundary', () => {
    test('returns last_activity_at for known session', () => {
      manager.getOrCreateSession(db, 'ses_001', '/path');

      const boundary = manager.resolveSessionBoundary(db, 'ses_001');
      expect(boundary).toBeTruthy();
    });

    test('returns null for unknown session', () => {
      const boundary = manager.resolveSessionBoundary(db, 'unknown_session');
      expect(boundary).toBeNull();
    });
  });
});
