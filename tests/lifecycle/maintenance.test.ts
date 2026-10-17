/**
 * Tests for Module 7 — Two-Tier Maintenance Architecture (§7.6)
 *
 * Tests:
 * - shouldRunMaintenance deterministic modulo behavior
 * - Tier 1: TTL pruning, edge dormancy, WAL checkpoint, spacing recalc, co-activation cleanup
 * - 200ms budget enforcement — skips remaining tasks if exceeded
 * - Tier 2: candidate identification (stale, fragments, merge-eligible, promotion, demotion)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  shouldRunMaintenance,
  runProgrammaticMaintenance,
  getMaintenanceCandidates,
} from '../../src/lifecycle/maintenance.js';
import {
  MAINTENANCE_INTERVAL,
  COACTIVATION_TTL_DAYS,
  STALE_ENTRY_SESSION_THRESHOLD,
  FRAGMENT_ENTRY_COUNT_THRESHOLD,
  FRAGMENT_AVG_TOKEN_THRESHOLD,
  DEMOTION_TIMEOUT_DAYS,
} from '../../src/constants.js';
import { createOpenCodeTestDb, PROJECT_IDS, seedOpenCodeData } from '../session/session-test-helpers.js';
import { createSessionIndexRunner } from '../../src/session/session-index-run.js';
import { createOwnerToken } from '../../src/core/single-flight-registry.js';

/** CP-stm-086 D7: a session-index run bound to this test's databases (no provider, no vec0). */
function makeSessionIndexRun(db: Database, sessionDb: Database) {
  const runner = createSessionIndexRunner({
    samsDb: db,
    sessionDb,
    dbPath: `memory-maintenance-${crypto.randomUUID()}`,
    projectId: PROJECT_IDS.MAIN,
    vecAvailable: false,
    embeddingProvider: null,
    owner: createOwnerToken('maintenance-test'),
    signal: new AbortController().signal,
  });
  return { start: runner.start, whenIdle: runner.whenIdle };
}

let db: Database;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
});

afterEach(() => {
  cleanupDb(db);
});

// ─── shouldRunMaintenance ───────────────────────────────────

describe('shouldRunMaintenance', () => {
  test('returns true at session 0 (initial session)', () => {
    expect(shouldRunMaintenance(0)).toBe(true);
  });

  test('returns true at session 20', () => {
    expect(shouldRunMaintenance(20)).toBe(true);
  });

  test('returns true at session 40', () => {
    expect(shouldRunMaintenance(40)).toBe(true);
  });

  test('returns true at session 60', () => {
    expect(shouldRunMaintenance(60)).toBe(true);
  });

  test('returns true at session 100', () => {
    expect(shouldRunMaintenance(100)).toBe(true);
  });

  test('returns false at session 1', () => {
    expect(shouldRunMaintenance(1)).toBe(false);
  });

  test('returns false at session 19', () => {
    expect(shouldRunMaintenance(19)).toBe(false);
  });

  test('returns false at session 21', () => {
    expect(shouldRunMaintenance(21)).toBe(false);
  });

  test('returns false at session 5', () => {
    expect(shouldRunMaintenance(5)).toBe(false);
  });

  test('returns false for negative session index', () => {
    expect(shouldRunMaintenance(-1)).toBe(false);
  });

  test('is deterministic — same input always gives same output', () => {
    for (let i = 0; i < 100; i++) {
      const expected = i % MAINTENANCE_INTERVAL === 0;
      expect(shouldRunMaintenance(i)).toBe(expected);
    }
  });

  test('MAINTENANCE_INTERVAL is 20', () => {
    expect(MAINTENANCE_INTERVAL).toBe(20);
  });
});

// ─── runProgrammaticMaintenance ─────────────────────────────

describe('runProgrammaticMaintenance', () => {
  test('completes within budget and returns result', async () => {
    const result = await runProgrammaticMaintenance(db, 20);

    expect(result.tasks_run.length).toBeGreaterThan(0);
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
    expect(typeof result.budget_exceeded).toBe('boolean');
    expect(Array.isArray(result.tasks_skipped)).toBe(true);
  });

  // ─── S3: V1/V2 session-pipeline divergence (FIX 2b) ───────
  test('S3: v2-suspected skips ONLY the session-indexing task', async () => {
    const result = await runProgrammaticMaintenance(db, 20, {
      sessionPipelineStatus: 'v2-suspected',
    });
    // Session-indexing task recorded as skipped due to V1/V2 divergence.
    expect(result.tasks_run).toContain('session_indexing_backfill:skipped_v2_suspected');
    // The normal no-session-db marker must NOT appear (the v2 guard short-circuits first).
    expect(result.tasks_run).not.toContain('session_indexing_backfill:skipped_no_session_db');
    // Other Tier-1 tasks are unaffected by the pipeline status.
    expect(result.tasks_run).toContain('wal_checkpoint');
    expect(result.tasks_run).toContain('coactivation_ttl_pruning');
  });

  test('S3: v1-live does NOT emit the divergence skip marker', async () => {
    const result = await runProgrammaticMaintenance(db, 20, {
      sessionPipelineStatus: 'v1-live',
    });
    expect(result.tasks_run).not.toContain('session_indexing_backfill:skipped_v2_suspected');
    // With no sessionDb provided, the task records the normal no-session-db skip.
    expect(result.tasks_run).toContain('session_indexing_backfill:skipped_no_session_db');
  });

  test('runs co-activation TTL pruning', async () => {
    // Insert an old co-activation pair
    const oldDate = new Date();
    oldDate.setDate(oldDate.getDate() - (COACTIVATION_TTL_DAYS + 10));
    const oldDateStr = oldDate.toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');

    db.run(
      `INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
       VALUES ('old-a', 'old-b', 5, ?)`,
      [oldDateStr]
    );

    // Insert a recent pair
    db.run(
      `INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
       VALUES ('new-a', 'new-b', 3, datetime('now'))`
    );

    const result = await runProgrammaticMaintenance(db, 20);

    // Old pair should be pruned
    const remaining = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM coactivation_pairs'
    ).get();

    expect(remaining!.cnt).toBe(1); // Only the recent pair remains
    expect(result.tasks_run).toContain('coactivation_ttl_pruning');
  });

  test('runs edge dormancy cleanup for emergent edges', async () => {
    // Insert a state_node first (required for foreign key)
    db.run(`
      INSERT INTO state_nodes (id, name, node_type, content, created_at, modified_at)
      VALUES (1, 'Node A', 'concept', 'Content', datetime('now'), datetime('now'))
    `);
    db.run(`
      INSERT INTO state_nodes (id, name, node_type, content, created_at, modified_at)
      VALUES (2, 'Node B', 'concept', 'Content', datetime('now'), datetime('now'))
    `);

    // Insert an old emergent edge
    const oldDate = new Date();
    oldDate.setDate(oldDate.getDate() - (COACTIVATION_TTL_DAYS + 10));
    const oldDateStr = oldDate.toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');

    db.run(`
      INSERT INTO state_edges (source_id, target_id, edge_type, is_dormant, last_activated_at, created_at)
      VALUES (1, 2, 'semantic', 0, ?, datetime('now'))
    `, [oldDateStr]);

    // Insert a recent edge
    db.run(`
      INSERT INTO state_edges (source_id, target_id, edge_type, is_dormant, last_activated_at, created_at)
      VALUES (2, 1, 'temporal', 0, datetime('now'), datetime('now'))
    `);

    // Insert an asserted edge (should NOT be marked dormant)
    db.run(`
      INSERT INTO state_edges (source_id, target_id, edge_type, is_dormant, last_activated_at, created_at)
      VALUES (1, 2, 'supports', 0, ?, datetime('now'))
    `, [oldDateStr]);

    const result = await runProgrammaticMaintenance(db, 20);

    // Old emergent edge should be dormant
    const dormantEdge = db.query<{ is_dormant: number }, [string]>(
      `SELECT is_dormant FROM state_edges WHERE edge_type = 'semantic' AND last_activated_at = ?`
    ).get(oldDateStr);
    expect(dormantEdge!.is_dormant).toBe(1);

    // Recent edge should still be active
    const recentEdge = db.query<{ is_dormant: number }, []>(
      `SELECT is_dormant FROM state_edges WHERE edge_type = 'temporal'`
    ).get();
    expect(recentEdge!.is_dormant).toBe(0);

    // Asserted edge should NOT be marked dormant
    const assertedEdge = db.query<{ is_dormant: number }, []>(
      `SELECT is_dormant FROM state_edges WHERE edge_type = 'supports'`
    ).get();
    expect(assertedEdge!.is_dormant).toBe(0);

    expect(result.tasks_run).toContain('edge_dormancy_cleanup');
  });

  test('runs WAL checkpoint', async () => {
    const result = await runProgrammaticMaintenance(db, 20);

    expect(result.tasks_run).toContain('wal_checkpoint');
  });

  test('skips spacing recalculation when flag is not set', async () => {
    const result = await runProgrammaticMaintenance(db, 20);

    const spacingTask = result.tasks_run.find(t => t.startsWith('spacing_recalculation'));
    expect(spacingTask).toBe('spacing_recalculation:skipped_not_needed');
  });

  test('runs spacing recalculation when flag is set', async () => {
    db.run(
      `INSERT INTO project_meta (key, value, modified_at)
       VALUES ('spacing_recalc_needed', 'true', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = 'true'`
    );

    const result = await runProgrammaticMaintenance(db, 20);

    const spacingTask = result.tasks_run.find(t => t === 'spacing_recalculation');
    expect(spacingTask).toBe('spacing_recalculation');

    // Flag should be cleared after recalculation
    const flag = db.query<{ value: string }, [string]>(
      `SELECT value FROM project_meta WHERE key = ?`
    ).get('spacing_recalc_needed');
    expect(flag!.value).toBe('false');
  });

  test('logs maintenance result to project_meta', async () => {
    await runProgrammaticMaintenance(db, 40);

    const sessionIdx = db.query<{ value: string }, [string]>(
      `SELECT value FROM project_meta WHERE key = ?`
    ).get('last_maintenance_session_index');
    expect(sessionIdx!.value).toBe('40');

    const resultStr = db.query<{ value: string }, [string]>(
      `SELECT value FROM project_meta WHERE key = ?`
    ).get('last_maintenance_result');
    expect(resultStr).toBeTruthy();

    const parsed = JSON.parse(resultStr!.value);
    expect(parsed.tasks_run).toBeDefined();
    expect(parsed.duration_ms).toBeDefined();
  });

  test('respects budget — skips tasks when budget exceeded', async () => {
    // Use a very small budget (1ms) to force budget exhaustion
    const result = await runProgrammaticMaintenance(db, 20, { budgetMs: 0 });

    // With 0ms budget, most/all tasks should be skipped
    expect(result.budget_exceeded).toBe(true);
    expect(result.tasks_skipped.length).toBeGreaterThan(0);
  });

  test('handles empty database gracefully', async () => {
    // No entries, no pairs, no edges
    const result = await runProgrammaticMaintenance(db, 20);

    expect(result.tasks_run.length).toBeGreaterThan(0);
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
  });

  test('result fields are correct types', async () => {
    const result = await runProgrammaticMaintenance(db, 20);

    expect(Array.isArray(result.tasks_run)).toBe(true);
    expect(Array.isArray(result.tasks_skipped)).toBe(true);
    expect(typeof result.duration_ms).toBe('number');
    expect(typeof result.budget_exceeded).toBe('boolean');
  });

  test('runs stale session closure when sessionOrphanCloser provided (CP-044)', async () => {
    // Create a stale session in the DB (older than inactivity threshold)
    db.run(
      `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
       VALUES ('ses_stale_maint', datetime('now', '-10 hours'), datetime('now', '-10 hours'), 1)`
    );

    // Provide a mock SessionOrphanCloser that tracks calls
    let closeCallCount = 0;
    const mockCloser = {
      closeOrphanSessions(_db: Database): number {
        closeCallCount++;
        // Simulate closing the stale session
        _db.run(`UPDATE sessions SET ended_at = datetime('now') WHERE id = 'ses_stale_maint' AND ended_at IS NULL`);
        return 1;
      },
    };

    const result = await runProgrammaticMaintenance(db, 20, {
      sessionOrphanCloser: mockCloser,
    });

    expect(closeCallCount).toBe(1);
    const staleTask = result.tasks_run.find(t => t.startsWith('stale_session_closure'));
    expect(staleTask).toBe('stale_session_closure:1');

    // Verify the session was actually closed
    const row = db.query<{ ended_at: string | null }, []>(
      `SELECT ended_at FROM sessions WHERE id = 'ses_stale_maint'`
    ).get();
    expect(row?.ended_at).toBeTruthy();
  });

  test('skips stale session closure when no sessionOrphanCloser (CP-044)', async () => {
    const result = await runProgrammaticMaintenance(db, 20);

    const staleTask = result.tasks_run.find(t => t.startsWith('stale_session_closure'));
    expect(staleTask).toBe('stale_session_closure:skipped_no_manager');
  });

  test('inactive embedding residue cannot defer lower-priority session indexing', async () => {
    const vecTable = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'"
    ).get();
    if (!vecTable) {
      db.exec('CREATE TABLE vec_state_entries (rowid INTEGER PRIMARY KEY, content_embedding BLOB)');
    }
    db.exec(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
      VALUES ('maintenance-retired-backlog', 'context_consolidated', 'Retired backlog',
              'retired backlog content', 'agent', 'pending')
    `);
    const sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);
    try {
      const result = await runProgrammaticMaintenance(db, 20, {
        sessionDb,
        opencodeProjectId: PROJECT_IDS.MAIN,
        vecAvailable: false,
        budgetMs: 10_000,
      });
      expect(result.tasks_run).not.toContain('session_indexing_backfill:deferred_state_queue');
      expect(result.tasks_run.some(task => task.startsWith('session_indexing_backfill:'))).toBe(true);
    } finally {
      sessionDb.close();
    }
  });

  // CP-stm-082 T4: observe real indexed-message growth, not only a task's label.
  for (const fixture of [
    { name: 'failed-only', statuses: ['failed'], deferred: false },
    { name: 'pending', statuses: ['pending'], deferred: true },
    { name: 'in-progress', statuses: ['in_progress'], deferred: true },
    { name: 'false-complete', statuses: ['complete'], deferred: true },
    { name: 'mixed failed and pending', statuses: ['failed', 'pending'], deferred: true },
  ]) {
    test(`CP-stm-082 T4: ${fixture.name} backlog ${fixture.deferred ? 'defers' : 'allows'} real session catch-up`, async () => {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).not.toBeNull();
      fixture.statuses.forEach((status, i) => db.prepare(`INSERT INTO state_entries (entry_id, type, content, actor_type, embedding_status)
        VALUES (?, 'observation', 'pending state content', 'agent', ?)`).run(`cp082-backlog-${i}`, status));
      const sessionDb = createOpenCodeTestDb();
      seedOpenCodeData(sessionDb);
      try {
        expect(db.prepare('SELECT COUNT(*) AS n FROM session_message_embeddings').get()).toEqual({ n: 0 });
        const run = makeSessionIndexRun(db, sessionDb);
        const result = await runProgrammaticMaintenance(db, 20, { sessionDb, opencodeProjectId: PROJECT_IDS.MAIN, vecAvailable: false, budgetMs: 10_000, startSessionIndexRun: run.start });
        // CP-stm-086 D7: Task 5 starts the background run and returns; observe its work.
        await run.whenIdle();
        expect(result.tasks_run.includes('session_indexing_backfill:deferred_state_queue')).toBe(fixture.deferred);
        const indexed = db.prepare('SELECT COUNT(*) AS n FROM session_message_embeddings').get() as { n: number };
        if (fixture.deferred) expect(indexed.n).toBe(0);
        else expect(indexed.n).toBeGreaterThan(0);
        if (fixture.statuses.includes('failed')) {
          expect(db.prepare("SELECT embedding_status FROM state_entries WHERE entry_id = 'cp082-backlog-0'").get()).toEqual({ embedding_status: 'failed' });
          expect(db.prepare('SELECT COUNT(*) AS n FROM vec_state_entries').get()).toEqual({ n: 0 });
        }
      } finally { sessionDb.close(); }
    });
  }

  test('CP-stm-082 T4: invalidated, retired and physically embedded rows cannot hold session catch-up', async () => {
    const vector = new Float32Array(768); vector[0] = 1;
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type, embedding_status, invalid_at) VALUES
      ('cp082-invalid', 'observation', 'invalid content', 'agent', 'pending', datetime('now')),
      ('cp082-retired', 'context_consolidated', 'retired content', 'agent', 'pending', NULL),
      ('cp082-embedded', 'observation', 'embedded content', 'agent', 'pending', NULL)`);
    const id = (db.prepare("SELECT id FROM state_entries WHERE entry_id = 'cp082-embedded'").get() as { id: number }).id;
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(id, vector);
    const sessionDb = createOpenCodeTestDb(); seedOpenCodeData(sessionDb);
    try {
      const run = makeSessionIndexRun(db, sessionDb);
        const result = await runProgrammaticMaintenance(db, 20, { sessionDb, opencodeProjectId: PROJECT_IDS.MAIN, vecAvailable: false, budgetMs: 10_000, startSessionIndexRun: run.start });
        // CP-stm-086 D7: Task 5 starts the background run and returns; observe its work.
        await run.whenIdle();
      expect(result.tasks_run).not.toContain('session_indexing_backfill:deferred_state_queue');
      expect((db.prepare('SELECT COUNT(*) AS n FROM session_message_embeddings').get() as { n: number }).n).toBeGreaterThan(0);
    } finally { sessionDb.close(); }
  });

  test('CP-stm-082 T4: unreadable vector table retains the empty-backlog fallback', async () => {
    db.exec("INSERT INTO state_entries (entry_id, type, content, actor_type, embedding_status) VALUES ('cp082-unreadable', 'observation', 'state content', 'agent', 'pending')");
    db.exec('DROP TABLE vec_state_entries');
    const sessionDb = createOpenCodeTestDb(); seedOpenCodeData(sessionDb);
    try {
      const run = makeSessionIndexRun(db, sessionDb);
        const result = await runProgrammaticMaintenance(db, 20, { sessionDb, opencodeProjectId: PROJECT_IDS.MAIN, vecAvailable: false, budgetMs: 10_000, startSessionIndexRun: run.start });
        // CP-stm-086 D7: Task 5 starts the background run and returns; observe its work.
        await run.whenIdle();
      expect(result.tasks_run).not.toContain('session_indexing_backfill:deferred_state_queue');
      expect((db.prepare('SELECT COUNT(*) AS n FROM session_message_embeddings').get() as { n: number }).n).toBeGreaterThan(0);
    } finally { sessionDb.close(); }
  });

  test('spacing and passive decay mutate active controls only', async () => {
    db.exec(`
      INSERT INTO state_entries (
        entry_id, type, title, content, actor_type, access_count, last_accessed_at,
        avg_session_gap, avg_useful_spacing_days, twu, twem, last_twu_session_index
      ) VALUES
        ('maintenance-active-decay', 'observation', 'Active decay', 'active decay content',
         'agent', 2, datetime('now'), 123.0, 123.0, 1.0, 1.0, 1),
        ('maintenance-retired-decay', 'context_consolidated', 'Retired decay', 'retired decay content',
         'agent', 2, datetime('now'), 123.0, 123.0, 1.0, 1.0, 1)
    `);
    db.exec(`
      INSERT INTO project_meta (key, value) VALUES ('spacing_recalc_needed', 'true')
      ON CONFLICT(key) DO UPDATE SET value = 'true'
    `);

    await runProgrammaticMaintenance(db, 20, { budgetMs: 10_000 });
    const active = db.query<{
      avg_session_gap: number | null;
      avg_useful_spacing_days: number | null;
      twu: number;
      twem: number;
    }, []>(`
      SELECT avg_session_gap, avg_useful_spacing_days, twu, twem
      FROM state_entries WHERE entry_id = 'maintenance-active-decay'
    `).get()!;
    const retired = db.query<typeof active, []>(`
      SELECT avg_session_gap, avg_useful_spacing_days, twu, twem
      FROM state_entries WHERE entry_id = 'maintenance-retired-decay'
    `).get()!;
    expect(active.avg_session_gap).toBeNull();
    expect(active.avg_useful_spacing_days).toBeNull();
    expect(active.twu).toBeLessThan(1);
    expect(active.twem).toBeLessThan(1);
    expect(retired).toEqual({
      avg_session_gap: 123,
      avg_useful_spacing_days: 123,
      twu: 1,
      twem: 1,
    });
  });
});

// ─── getMaintenanceCandidates ───────────────────────────────

describe('getMaintenanceCandidates', () => {
  function seedEntryForMaintenance(overrides: {
    entry_id: string;
    type?: string;
    title?: string;
    content?: string;
    section?: string;
    injection_priority?: string;
    epistemic_status?: string;
    access_utility_sum?: number;
    created_session_index?: number;
    last_useful_accessed_session_index?: number | null;
    estimated_tokens?: number;
    subject_type?: string | null;
    subject_id?: string | null;
    last_accessed_at?: string | null;
    content_hash?: string | null;
  }) {
    const defaults = {
      type: 'observation',
      title: 'Test entry',
      content: 'Test content for maintenance candidate.',
      section: 'observations',
      injection_priority: 'SEARCH_AVAILABLE',
      epistemic_status: 'asserted',
      access_utility_sum: 0.0,
      created_session_index: 1,
      last_useful_accessed_session_index: null as number | null,
      estimated_tokens: 100,
      subject_type: null as string | null,
      subject_id: null as string | null,
      last_accessed_at: null as string | null,
      content_hash: null as string | null,
    };

    const e = { ...defaults, ...overrides };

    db.run(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        estimated_tokens, subject_type, subject_id,
        created_session_index, last_useful_accessed_session_index,
        last_accessed_at, content_hash,
        created_at, modified_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        'agent', 0.8, ?,
        ?, 0.5, 1.0,
        0, ?, 0,
        ?, ?, ?,
        ?, ?,
        ${e.last_accessed_at ? `'${e.last_accessed_at}'` : 'NULL'},
        ?,
        datetime('now', '-60 days'), datetime('now', '-60 days')
      )
    `, [
      e.entry_id, e.type, e.title, e.content, e.section,
      e.epistemic_status,
      e.injection_priority, e.access_utility_sum,
      e.estimated_tokens, e.subject_type, e.subject_id,
      e.created_session_index, e.last_useful_accessed_session_index,
      e.content_hash,
    ]);
  }

  describe('stale entries', () => {
    test('identifies entries not accessed in STALE_ENTRY_SESSION_THRESHOLD sessions', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'stale-entry',
        access_utility_sum: 0.2,
        created_session_index: 5,
        last_useful_accessed_session_index: 10, // 40 sessions ago
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const stale = candidates.filter(c => c.type === 'stale_entry');
      expect(stale.length).toBeGreaterThanOrEqual(1);
      expect(stale[0].entry_ids).toContain('stale-entry');
    });

    test('does not flag recently accessed entries', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'recent-entry',
        access_utility_sum: 3.0,
        created_session_index: 5,
        last_useful_accessed_session_index: 48, // 2 sessions ago
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const stale = candidates.filter(c => c.type === 'stale_entry' && c.entry_ids.includes('recent-entry'));
      expect(stale).toHaveLength(0);
    });

    test('does not flag entries with high utility sum', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'useful-entry',
        access_utility_sum: 5.0, // Above 0.5 threshold
        created_session_index: 5,
        last_useful_accessed_session_index: 10,
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const stale = candidates.filter(c => c.type === 'stale_entry' && c.entry_ids.includes('useful-entry'));
      expect(stale).toHaveLength(0);
    });
  });

  describe('fragment clusters', () => {
    test('identifies groups of small entries per subject', async () => {
      const currentSession = 50;

      // Create 6 small entries with same subject (>= FRAGMENT_ENTRY_COUNT_THRESHOLD)
      for (let i = 0; i < 6; i++) {
        seedEntryForMaintenance({
          entry_id: `fragment-${i}`,
          subject_type: 'concept',
          subject_id: 'fragmented-topic',
          estimated_tokens: 50, // < FRAGMENT_AVG_TOKEN_THRESHOLD (150)
          content: 'Short content',
        });
      }

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const fragments = candidates.filter(c => c.type === 'fragment_cluster');
      expect(fragments.length).toBeGreaterThanOrEqual(1);
      expect(fragments[0].entry_ids.length).toBeGreaterThanOrEqual(FRAGMENT_ENTRY_COUNT_THRESHOLD);
      expect(fragments[0].recommended_action).toContain('MERGE');
    });

    test('does not flag subjects with few entries', async () => {
      const currentSession = 50;

      // Create only 3 small entries (< FRAGMENT_ENTRY_COUNT_THRESHOLD)
      for (let i = 0; i < 3; i++) {
        seedEntryForMaintenance({
          entry_id: `few-fragment-${i}`,
          subject_type: 'concept',
          subject_id: 'small-topic',
          estimated_tokens: 50,
          content: 'Short content',
        });
      }

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const fragments = candidates.filter(c =>
        c.type === 'fragment_cluster' &&
        c.details?.subject_id === 'small-topic'
      );
      expect(fragments).toHaveLength(0);
    });

    test('does not flag subjects with large entries', async () => {
      const currentSession = 50;

      for (let i = 0; i < 6; i++) {
        seedEntryForMaintenance({
          entry_id: `large-${i}`,
          subject_type: 'concept',
          subject_id: 'large-topic',
          estimated_tokens: 500, // > FRAGMENT_AVG_TOKEN_THRESHOLD (150)
          content: 'This is a much longer content that has more tokens and substance.',
        });
      }

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const fragments = candidates.filter(c =>
        c.type === 'fragment_cluster' &&
        c.details?.subject_id === 'large-topic'
      );
      expect(fragments).toHaveLength(0);
    });
  });

  describe('merge-eligible pairs', () => {
    test('identifies entries with matching content hashes past protection window', async () => {
      const currentSession = 50;

      // Create two entries with same content hash, old enough to be past 48h
      seedEntryForMaintenance({
        entry_id: 'merge-a',
        content_hash: 'abc123hash',
      });
      seedEntryForMaintenance({
        entry_id: 'merge-b',
        content_hash: 'abc123hash',
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const mergeEligible = candidates.filter(c => c.type === 'merge_eligible');
      expect(mergeEligible.length).toBeGreaterThanOrEqual(1);
      expect(mergeEligible[0].entry_ids).toContain('merge-a');
      expect(mergeEligible[0].entry_ids).toContain('merge-b');
    });
  });

  describe('demotion candidates', () => {
    test('identifies entries not accessed in DEMOTION_TIMEOUT_DAYS', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'demotion-candidate',
        injection_priority: 'ALWAYS_LOADED',
        last_accessed_at: null, // Never accessed
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const demotion = candidates.filter(c =>
        c.type === 'demotion' && c.entry_ids.includes('demotion-candidate')
      );
      expect(demotion.length).toBeGreaterThanOrEqual(1);
      expect(demotion[0].recommended_action).toContain('Demote');
    });

    test('does not flag recently accessed entries for demotion', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'recently-accessed',
        injection_priority: 'ALWAYS_LOADED',
        last_accessed_at: new Date().toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' '),
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const demotion = candidates.filter(c =>
        c.type === 'demotion' && c.entry_ids.includes('recently-accessed')
      );
      expect(demotion).toHaveLength(0);
    });

    test('recommends different demotion for ALWAYS_LOADED vs SEARCH_AVAILABLE', async () => {
      const currentSession = 50;

      seedEntryForMaintenance({
        entry_id: 'always-loaded-old',
        injection_priority: 'ALWAYS_LOADED',
        last_accessed_at: null,
      });

      seedEntryForMaintenance({
        entry_id: 'search-avail-old',
        injection_priority: 'SEARCH_AVAILABLE',
        last_accessed_at: null,
      });

      const candidates = await getMaintenanceCandidates(db, currentSession);

      const alwaysLoaded = candidates.find(c =>
        c.type === 'demotion' && c.entry_ids.includes('always-loaded-old')
      );
      const searchAvail = candidates.find(c =>
        c.type === 'demotion' && c.entry_ids.includes('search-avail-old')
      );

      expect(alwaysLoaded?.recommended_action).toContain('SEARCH_AVAILABLE');
      expect(searchAvail?.recommended_action).toContain('ARCHIVE');
    });
  });

  describe('empty database', () => {
    test('returns empty array with no entries', async () => {
      const candidates = await getMaintenanceCandidates(db, 50);

      expect(candidates).toHaveLength(0);
    });
  });

  describe('CP-070 inactive candidate quarantine', () => {
    test('all outer/inner recommendation scans omit retired rows while active controls remain', async () => {
      for (let i = 0; i < 6; i++) {
        seedEntryForMaintenance({
          entry_id: `retired-candidate-${i}`,
          type: 'context_consolidated',
          subject_type: 'concept',
          subject_id: 'retired-fragment-subject',
          estimated_tokens: 25,
          content_hash: i < 2 ? 'retired-duplicate-hash' : null,
          created_session_index: 1,
          last_useful_accessed_session_index: 1,
          injection_priority: i === 0 ? 'ALWAYS_LOADED' : 'SEARCH_AVAILABLE',
        });
      }
      seedEntryForMaintenance({
        entry_id: 'active-promotion-control',
        type: 'observation',
        access_utility_sum: 5,
        last_accessed_at: new Date().toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' '),
      });
      const activeId = (db.prepare(
        "SELECT id FROM state_entries WHERE entry_id = 'active-promotion-control'"
      ).get() as { id: number }).id;
      const retiredId = (db.prepare(
        "SELECT id FROM state_entries WHERE entry_id = 'retired-candidate-0'"
      ).get() as { id: number }).id;
      for (let i = 0; i < 10; i++) {
        const sessionId = `promotion-session-${i}`;
        db.prepare(`
          INSERT INTO sessions (id, started_at, last_activity_at, session_index)
          VALUES (?, datetime('now'), datetime('now'), ?)
        `).run(sessionId, 100 + i);
        db.prepare(`
          INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type)
          VALUES (?, ?, '', 'initial')
        `).run(sessionId, activeId);
        db.prepare(`
          INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type)
          VALUES (?, ?, '', 'initial')
        `).run(sessionId, retiredId);
      }

      const candidates = await getMaintenanceCandidates(db, 150);
      const allIds = candidates.flatMap(candidate => candidate.entry_ids);
      expect(allIds.some(id => id.startsWith('retired-candidate-'))).toBe(false);
      expect(candidates.some(candidate =>
        candidate.type === 'fragment_cluster' && candidate.details?.subject_id === 'retired-fragment-subject'
      )).toBe(false);
      expect(candidates.some(candidate =>
        candidate.type === 'promotion' && candidate.entry_ids.includes('active-promotion-control')
      )).toBe(true);
    });
  });
});
