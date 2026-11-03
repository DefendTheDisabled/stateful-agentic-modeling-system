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

  // ─── CP-027 Rev 5.3: Session Resume Detection ──────────

  describe('session resume detection (CP-027 Rev 5.3)', () => {
    test('resumed session does not increment session_counter', () => {
      // Create a genuinely new session — increments counter from 25 to 26
      const { context: original } = manager.getOrCreateSession(db, 'ses_resume_1', '/path');
      expect(original.session_index).toBe(26);

      // Read session_counter after first session
      const counterAfterFirst = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(counterAfterFirst!.value).toBe('26');

      // Simulate restart: create a new SessionManager (empty Map)
      const manager2 = new SessionManager();

      // Resume the same session — should NOT increment counter
      const { context: resumed } = manager2.getOrCreateSession(db, 'ses_resume_1', '/path');
      expect(resumed.session_index).toBe(26); // Same index as original

      // Verify session_counter is still 26 (not 27)
      const counterAfterResume = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(counterAfterResume!.value).toBe('26');
    });

    test('resumed session reuses session_index from DB', () => {
      // Create original session
      const { context: original } = manager.getOrCreateSession(db, 'ses_idx_reuse', '/path');
      const originalIndex = original.session_index;

      // Simulate restart
      const manager2 = new SessionManager();
      const { context: resumed } = manager2.getOrCreateSession(db, 'ses_idx_reuse', '/path');

      expect(resumed.session_index).toBe(originalIndex);
    });

    test('resumed session restores agent_name from DB', () => {
      // Create session with explicit agent name
      manager.getOrCreateSession(db, 'ses_agent_restore', '/path', 'test-agent');

      // Verify DB has the agent name
      const dbRow = db.query<{ primary_agent: string | null }, []>(
        `SELECT primary_agent FROM sessions WHERE id = 'ses_agent_restore'`
      ).get();
      expect(dbRow!.primary_agent).toBe('test-agent');

      // Simulate restart — no agentName provided
      const manager2 = new SessionManager();
      const { context: resumed } = manager2.getOrCreateSession(db, 'ses_agent_restore', '/path');

      // Agent name should be restored from DB
      expect(resumed.agent_name).toBe('test-agent');
    });

    test('resumed session returns isNew: false', () => {
      // Create original session
      const { isNew: firstIsNew } = manager.getOrCreateSession(db, 'ses_isnew_check', '/path');
      expect(firstIsNew).toBe(true);

      // Simulate restart
      const manager2 = new SessionManager();
      const { isNew: resumedIsNew } = manager2.getOrCreateSession(db, 'ses_isnew_check', '/path');
      expect(resumedIsNew).toBe(false);
    });

    test('resumed session sets isResumed: true on context', () => {
      // Create original session
      const { context: original } = manager.getOrCreateSession(db, 'ses_resumed_flag', '/path');
      expect(original.isResumed).toBe(false);

      // Simulate restart
      const manager2 = new SessionManager();
      const { context: resumed } = manager2.getOrCreateSession(db, 'ses_resumed_flag', '/path');
      expect(resumed.isResumed).toBe(true);
    });

    test('resumed session updates last_activity_at in DB', () => {
      // Create original session with a known old timestamp
      manager.getOrCreateSession(db, 'ses_activity_update', '/path');

      // Set last_activity_at to a known old time
      db.query(
        `UPDATE sessions SET last_activity_at = datetime('now', '-5 hours') WHERE id = 'ses_activity_update'`
      ).run();

      const beforeResume = db.query<{ last_activity_at: string }, []>(
        `SELECT last_activity_at FROM sessions WHERE id = 'ses_activity_update'`
      ).get();

      // Simulate restart
      const manager2 = new SessionManager();
      manager2.getOrCreateSession(db, 'ses_activity_update', '/path');

      const afterResume = db.query<{ last_activity_at: string }, []>(
        `SELECT last_activity_at FROM sessions WHERE id = 'ses_activity_update'`
      ).get();

      // last_activity_at should be updated (more recent than the -5 hours we set)
      expect(afterResume!.last_activity_at).not.toBe(beforeResume!.last_activity_at);
    });

    test('fresh install with empty sessions table treats as new session', () => {
      // On a real fresh install, schema is always applied first (sessions table exists but is empty).
      // This tests that an empty sessions table correctly produces isResumed=false.
      const { context, isNew } = manager.getOrCreateSession(db, 'ses_fresh_install', '/path');

      expect(isNew).toBe(true);
      expect(context.isResumed).toBe(false);
      expect(context.session_index).toBeGreaterThan(0);
    });

    test('DB query for resume detection handles missing sessions table gracefully', () => {
      // Isolated test: the SELECT for resume detection is wrapped in try/catch.
      // On a DB without sessions table, the try/catch prevents the SELECT from throwing.
      // (In production, writeSessionRecord would also fail — but that's a separate concern.
      //  The resume detection SELECT is independently safe.)
      const bareDb = new Database(':memory:');
      bareDb.exec('PRAGMA journal_mode = WAL');
      bareDb.exec(`CREATE TABLE project_meta (
        key TEXT PRIMARY KEY,
        value TEXT,
        modified_at TEXT DEFAULT (datetime('now'))
      )`);
      bareDb.exec(`INSERT INTO project_meta (key, value) VALUES ('session_counter', '0')`);

      // The resume detection SELECT should not throw (it's wrapped in try/catch).
      // writeSessionRecord WILL throw (sessions table missing) — that's expected
      // because in production the schema is always applied first.
      const freshManager = new SessionManager();
      try {
        freshManager.getOrCreateSession(bareDb, 'ses_no_table', '/path');
      } catch (err: any) {
        // If it throws, it should be from writeSessionRecord (INSERT), not the SELECT
        expect(err.message).toContain('no such table: sessions');
      }

      bareDb.close();
    });

    test('genuinely new session still works correctly after resume feature added', () => {
      // Verify normal new-session behavior is unchanged
      const { context, isNew } = manager.getOrCreateSession(db, 'ses_genuinely_new', '/path');

      expect(isNew).toBe(true);
      expect(context.isResumed).toBe(false);
      expect(context.session_id).toBe('ses_genuinely_new');
      expect(context.session_index).toBe(26); // 25 + 1
      expect(context.agent_name).toBe('primary');
      expect(context.session_injected).toBe(false);
      expect(context.entries_created).toBe(0);
      expect(context.message_count).toBe(0);

      // Verify DB record was written
      const row = db.query<{ id: string; session_index: number }, []>(
        `SELECT id, session_index FROM sessions WHERE id = 'ses_genuinely_new'`
      ).get();
      expect(row).toBeTruthy();
      expect(row!.session_index).toBe(26);
    });

    test('resumed session backfills NULL session_index', () => {
      // Manually insert a session row with NULL session_index (edge case)
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index, primary_agent)
         VALUES ('ses_null_idx', datetime('now'), datetime('now'), NULL, 'primary')`
      ).run();

      const counterBefore = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();

      // Resume session with NULL session_index — should backfill
      const { context } = manager.getOrCreateSession(db, 'ses_null_idx', '/path');
      expect(context.isResumed).toBe(true);
      expect(context.session_index).toBeGreaterThan(0);

      // Counter should have been incremented for the backfill
      const counterAfter = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(Number(counterAfter!.value)).toBe(Number(counterBefore!.value) + 1);

      // Verify backfill was persisted to DB
      const row = db.query<{ session_index: number | null }, []>(
        `SELECT session_index FROM sessions WHERE id = 'ses_null_idx'`
      ).get();
      expect(row!.session_index).toBe(context.session_index);
    });

    test('multiple sessions: new + resumed coexist correctly', () => {
      // Create two sessions
      manager.getOrCreateSession(db, 'ses_multi_a', '/path');
      manager.getOrCreateSession(db, 'ses_multi_b', '/path');

      const counterAfterNew = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(counterAfterNew!.value).toBe('27'); // 25 + 2

      // Simulate restart
      const manager2 = new SessionManager();

      // Resume session A
      const { context: resumedA, isNew: aIsNew } = manager2.getOrCreateSession(db, 'ses_multi_a', '/path');
      expect(aIsNew).toBe(false);
      expect(resumedA.isResumed).toBe(true);

      // Create genuinely new session C
      const { context: newC, isNew: cIsNew } = manager2.getOrCreateSession(db, 'ses_multi_c', '/path');
      expect(cIsNew).toBe(true);
      expect(newC.isResumed).toBe(false);

      // Counter should have incremented only once (for C, not for resumed A)
      const counterFinal = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(counterFinal!.value).toBe('28'); // 27 + 1 (only for C)

      // Resume session B
      const { context: resumedB, isNew: bIsNew } = manager2.getOrCreateSession(db, 'ses_multi_b', '/path');
      expect(bIsNew).toBe(false);
      expect(resumedB.isResumed).toBe(true);

      // Counter should STILL be 28 (B resume didn't increment)
      const counterStill = db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'session_counter'`
      ).get();
      expect(counterStill!.value).toBe('28');
    });

    test('explicit agentName on resume overrides DB primary_agent', () => {
      // Create with agent name
      manager.getOrCreateSession(db, 'ses_agent_override', '/path', 'original-agent');

      // Simulate restart — provide a different agentName explicitly
      const manager2 = new SessionManager();
      const { context } = manager2.getOrCreateSession(db, 'ses_agent_override', '/path', 'new-agent');

      // Explicit agentName should take precedence over DB-restored value
      expect(context.agent_name).toBe('new-agent');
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

    test('compares ISO-T and space-form activity as times, not text (state-model:1968)', () => {
      // updateLastActivity/flushActivity store 'YYYY-MM-DDTHH:MM:SS'; datetime('now') stores a space.
      // Raw text comparison never treated a same-UTC-date 'T' value as older than the space-form
      // threshold. Discriminates whenever now - 5 h falls on today's UTC date (from 05:00 UTC).
      const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 19);
      const h = 3_600_000;
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
         VALUES ('ses_iso_old', datetime('now', '-6 hours'), ?, 1),
                ('ses_iso_recent', datetime('now', '-2 hours'), ?, 2)`
      ).run(iso(5 * h), iso(1 * h));

      const closed = manager.closeOrphanSessions(db);
      expect(closed).toBe(1);
      const rows = db.query<{ id: string; ended_at: string | null }, []>(
        `SELECT id, ended_at FROM sessions WHERE id IN ('ses_iso_old', 'ses_iso_recent') ORDER BY id`
      ).all();
      expect(rows).toEqual([
        { id: 'ses_iso_old', ended_at: expect.any(String) },
        { id: 'ses_iso_recent', ended_at: null },
      ]);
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

  // ─── CP-051 C2.2: setResolvedAgentName ─────────────────

  describe('setResolvedAgentName (CP-051 C2.2)', () => {
    test('sets in-memory context.agent_name and DB primary_agent', () => {
      manager.getOrCreateSession(db, 'ses_sran_1', '/path'); // primary_agent defaults to 'primary'
      manager.setResolvedAgentName('ses_sran_1', 'associate-opus', db);

      expect(manager.getSession('ses_sran_1')!.agent_name).toBe('associate-opus');
      const row = db.query<{ primary_agent: string | null }, []>(
        `SELECT primary_agent FROM sessions WHERE id = 'ses_sran_1'`
      ).get();
      expect(row!.primary_agent).toBe('associate-opus');
    });

    test('guarded DB update does NOT clobber an already-resolved real name (first write wins)', () => {
      manager.getOrCreateSession(db, 'ses_sran_2', '/path');
      manager.setResolvedAgentName('ses_sran_2', 'associate-fresh', db); // primary → fresh
      manager.setResolvedAgentName('ses_sran_2', 'associate-opus', db);  // guard blocks overwrite

      const row = db.query<{ primary_agent: string | null }, []>(
        `SELECT primary_agent FROM sessions WHERE id = 'ses_sran_2'`
      ).get();
      expect(row!.primary_agent).toBe('associate-fresh'); // unchanged
    });

    test('updates the tree node agentName, preserving parentSessionId / model / children', () => {
      // Node seeded as 'unknown' (session.created) with a non-empty children array.
      manager.addToSessionTree('ses_parent', 'ses_sran_3', 'unknown', 'model-x', db);
      manager.addToSessionTree('ses_sran_3', 'ses_grandchild', 'gc', 'gc-model', db);

      manager.setResolvedAgentName('ses_sran_3', 'associate-opus', db);

      const node = manager.getSessionTree().get('ses_sran_3')!;
      expect(node.agentName).toBe('associate-opus'); // labeled
      expect(node.parentSessionId).toBe('ses_parent'); // preserved
      expect(node.model).toBe('model-x'); // preserved
      expect(node.children).toContain('ses_grandchild'); // preserved
    });

    test('does NOT create a parentless tree node when none exists (Opus SHOULD-FIX-2)', () => {
      manager.getOrCreateSession(db, 'ses_sran_4', '/path'); // context + DB row, NO tree node
      manager.setResolvedAgentName('ses_sran_4', 'associate-opus', db);

      expect(manager.getSessionTree().has('ses_sran_4')).toBe(false); // no parentless node
      // DB row still labeled
      const row = db.query<{ primary_agent: string | null }, []>(
        `SELECT primary_agent FROM sessions WHERE id = 'ses_sran_4'`
      ).get();
      expect(row!.primary_agent).toBe('associate-opus');
    });

    test('is idempotent (repeat calls do not throw or diverge)', () => {
      manager.getOrCreateSession(db, 'ses_sran_5', '/path');
      manager.setResolvedAgentName('ses_sran_5', 'associate-opus', db);
      manager.setResolvedAgentName('ses_sran_5', 'associate-opus', db);
      expect(manager.getSession('ses_sran_5')!.agent_name).toBe('associate-opus');
    });
  });

  // ─── CP-051 C2.3: addToSessionTree non-clobbering ──────

  describe('addToSessionTree non-clobbering (CP-051 C2.3)', () => {
    test('preserves a real agentName/model when re-called with the "unknown" placeholder', () => {
      manager.addToSessionTree('ses_p', 'ses_c', 'associate-opus', 'opus-model');
      // A late/duplicate session.created seed must not overwrite the real identity.
      manager.addToSessionTree('ses_p', 'ses_c', 'unknown', 'unknown');

      const node = manager.getSessionTree().get('ses_c')!;
      expect(node.agentName).toBe('associate-opus');
      expect(node.model).toBe('opus-model');
    });

    test('preserves a non-empty children array on re-add', () => {
      manager.addToSessionTree('ses_p2', 'ses_c2', 'opus', 'm');
      manager.addToSessionTree('ses_c2', 'ses_gc2', 'gc', 'm'); // ses_c2.children = [ses_gc2]
      manager.addToSessionTree('ses_p2', 'ses_c2', 'unknown', 'unknown'); // re-add must not wipe children

      const node = manager.getSessionTree().get('ses_c2')!;
      expect(node.children).toContain('ses_gc2');
      expect(node.agentName).toBe('opus'); // also preserved
    });

    test('a real name set by setResolvedAgentName survives a later "unknown" addToSessionTree', () => {
      // Production ordering: session.created seeds 'unknown' → messages.transform labels real
      // name via setResolvedAgentName → a late addToSessionTree('unknown') must not clobber.
      manager.addToSessionTree('ses_p3', 'ses_c3', 'unknown', 'unknown', db);
      manager.setResolvedAgentName('ses_c3', 'associate-fresh', db);
      manager.addToSessionTree('ses_p3', 'ses_c3', 'unknown', 'unknown', db);

      expect(manager.getSessionTree().get('ses_c3')!.agentName).toBe('associate-fresh');
    });

    test('still applies the passed agentName/model for a brand-new node', () => {
      manager.addToSessionTree('ses_p4', 'ses_c4', 'associate-gemini', 'gemini-model');
      const node = manager.getSessionTree().get('ses_c4')!;
      expect(node.agentName).toBe('associate-gemini');
      expect(node.model).toBe('gemini-model');
    });
  });

  // ─── CP-051 C1.4: isSubagentSession ────────────────────

  describe('isSubagentSession (CP-051 C1.4)', () => {
    test('true when the tree node has a non-null parentSessionId', () => {
      manager.addToSessionTree('ses_parent_x', 'ses_child_x', 'opus', 'm');
      expect(manager.isSubagentSession('ses_child_x', db)).toBe(true);
    });

    test('false for a placeholder parent node (parentSessionId null, no DB parent)', () => {
      manager.addToSessionTree('ses_parent_y', 'ses_child_y', 'opus', 'm');
      // ses_parent_y is a placeholder with parentSessionId null and no sessions row.
      expect(manager.isSubagentSession('ses_parent_y', db)).toBe(false);
    });

    test('true via DB fallback (sessions.parent_session_id) when no tree node exists', () => {
      db.query(
        `INSERT INTO sessions (id, started_at, last_activity_at, session_index, parent_session_id)
         VALUES ('ses_db_sub', datetime('now'), datetime('now'), 1, 'ses_db_parent')`
      ).run();
      expect(manager.getSessionTree().has('ses_db_sub')).toBe(false); // no tree node
      expect(manager.isSubagentSession('ses_db_sub', db)).toBe(true);
    });

    test('false for a primary session (DB row with NULL parent_session_id, no tree node)', () => {
      manager.getOrCreateSession(db, 'ses_primary_z', '/path'); // parent_session_id NULL
      expect(manager.isSubagentSession('ses_primary_z', db)).toBe(false);
    });

    test('false when neither a tree node nor a db argument is available', () => {
      expect(manager.isSubagentSession('ses_nothing')).toBe(false);
    });
  });
});
