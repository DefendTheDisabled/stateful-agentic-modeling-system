/**
 * CP-029: Cross-Project State Entry Search and Retrieval Tests
 *
 * Tests: cross-project sams_search fan-out, sams_get_state with remote entry IDs,
 * project_ids/project_group scoping, sams_rate_retrieval cross-project routing,
 * logMode3Retrievals cross-project routing, project_groups SQL write allowlist.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import { getState, executeSamsSQL } from '../../src/read/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { writeEffectiveConfigSnapshot, CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { logMode3Retrievals } from '../../src/plugin/tools.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext, SearchInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── Test infrastructure ─────────────────────────────────────

let localDb: Database;
let remoteDb: Database;
let fedDb: Database;
let localDir: string;
let remoteDir: string;
let fedDir: string;
let remoteDbPath: string;

const LOCAL_PROJECT_ID = 'local-uuid-001';
const REMOTE_PROJECT_ID = 'remote-uuid-002';

function seedProjectMeta(db: Database, projectId: string, projectName: string) {
  const meta = [
    ['project_id', projectName],
    ['project_uuid', projectId],
    ['project_name', projectName],
    ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'],
    ['embedding_dimensions', '768'],
    ['entry_sequence', '100'],
    ['session_counter', '25'],
    ['hook_enabled', 'true'],
  ];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of meta) {
    stmt.run(key, value);
  }
}

function seedEntry(db: Database, entryId: string, opts: {
  type?: string; title?: string; content: string; section?: string;
  confidence?: number; tags?: string[];
}) {
  db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      confidence, epistemic_status, foundational, actor_type,
      storage_strength, tags, injection_priority, access_count,
      created_at, modified_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'asserted', 0, 'agent', 1.0, ?, 'SEARCH_AVAILABLE', 0, datetime('now'), datetime('now'))
  `).run(
    entryId,
    opts.type ?? 'observation',
    opts.title ?? `Title: ${entryId}`,
    opts.content,
    opts.section ?? null,
    opts.confidence ?? 0.8,
    opts.tags ? JSON.stringify(opts.tags) : null,
  );
}

beforeEach(() => {
  localDir = createIsolatedTestDir('read-local-');
  remoteDir = createIsolatedTestDir('read-remote-');
  fedDir = createIsolatedTestDir('read-fed-');

  mkdirSync(join(localDir, '.state'), { recursive: true });
  mkdirSync(join(remoteDir, '.state'), { recursive: true });
  mkdirSync(join(fedDir, '.sams'), { recursive: true });

  // Create local DB
  localDb = new Database(':memory:');
  localDb.exec('PRAGMA journal_mode = WAL');
  localDb.exec('PRAGMA foreign_keys = ON');
  applySchema(localDb);
  seedProjectMeta(localDb, LOCAL_PROJECT_ID, 'local-project');

  // Create remote DB on disk (federation needs file access)
  remoteDbPath = join(remoteDir, '.state', 'sams.db');
  remoteDb = new Database(remoteDbPath, { create: true });
  remoteDb.exec('PRAGMA journal_mode = WAL');
  remoteDb.exec('PRAGMA foreign_keys = ON');
  applySchema(remoteDb);
  seedProjectMeta(remoteDb, REMOTE_PROJECT_ID, 'remote-project');

  // Create federation DB
  fedDb = openFederation(fedDir);
  registerProject(fedDb, LOCAL_PROJECT_ID, localDir, 'local-project');
  registerProject(fedDb, REMOTE_PROJECT_ID, remoteDir, 'remote-project');
});

afterEach(() => {
  try { remoteDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
  try { fedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
  localDb.close();
  remoteDb.close();
  fedDb.close();
  Bun.sleepSync(50);
  try { if (existsSync(localDir)) rmSync(localDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { if (existsSync(remoteDir)) rmSync(remoteDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { if (existsSync(fedDir)) rmSync(fedDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─── CP-029.01: sams_search cross-project fan-out ────────────

describe('CP-029.01: sams_search cross-project fan-out', () => {
  test('cross_project=true includes remote project results (with query)', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local scoring pipeline design', title: 'Local scoring' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote scoring pipeline design', title: 'Remote scoring' });

    const result = await hybridSearch(
      localDb, { query: 'scoring pipeline', cross_project: true, max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(true);
    expect(projectIds.has(REMOTE_PROJECT_ID)).toBe(true);
  });

  test('cross_project=false returns local-only results', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local architecture data' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote architecture data' });

    const result = await hybridSearch(
      localDb, { query: 'architecture', cross_project: false, max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });

  test('remote results have 0.75 score multiplier', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Identical content about algorithms' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Identical content about algorithms' });

    const result = await hybridSearch(
      localDb, { query: 'algorithms', cross_project: true, max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const localResult = result.results.find(r => r.project_id === 'local-project');
    const remoteResult = result.results.find(r => r.project_id === REMOTE_PROJECT_ID);

    expect(localResult).toBeDefined();
    expect(remoteResult).toBeDefined();
    if (localResult && remoteResult) {
      expect(remoteResult.score!).toBeLessThan(localResult.score!);
    }
  });

  test('cross-project metadata-only search (no query)', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local constraint', type: 'constraint' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote constraint', type: 'constraint' });

    const result = await hybridSearch(
      localDb, { cross_project: true, type: 'constraint', max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    expect(result.results.length).toBe(2);
    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.size).toBe(2);
  });

  test('graceful degradation: remote DB missing', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local data' });
    // Register a ghost project
    registerProject(fedDb, 'ghost-uuid', '/nonexistent/path', 'ghost-project');

    const result = await hybridSearch(
      localDb, { query: 'data', cross_project: true, max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    // Should still return local results without error
    expect(result.results.length).toBeGreaterThan(0);
    const ghostResults = result.results.filter(r => r.project_id === 'ghost-uuid');
    expect(ghostResults).toHaveLength(0);
  });

  test('cross_project=true without federationDb returns local only', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local content' });

    const result = await hybridSearch(
      localDb, { query: 'content', cross_project: true, max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, null,
    );

    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });
});

// ─── CP-029.02: project_ids targeted search ──────────────────

describe('CP-029.02: project_ids targeted search', () => {
  test('project_ids limits fan-out to named project', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local data' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote data' });

    const result = await hybridSearch(
      localDb, { query: 'data', cross_project: true, project_ids: [REMOTE_PROJECT_ID], max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    // Should include local + the named remote project
    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(true);
    expect(projectIds.has(REMOTE_PROJECT_ID)).toBe(true);
  });

  test('project_ids auto-infers cross_project=true', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local entry content' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote entry content' });

    // cross_project not explicitly set, but project_ids provided
    const result = await hybridSearch(
      localDb, { query: 'entry content', project_ids: ['remote-project'], max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has(REMOTE_PROJECT_ID)).toBe(true);
  });

  test('explicit cross_project=false overrides project_ids', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Data for override test' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Data for override test' });

    const result = await hybridSearch(
      localDb, { query: 'override test', cross_project: false, project_ids: [REMOTE_PROJECT_ID], max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    // cross_project=false forces local-only
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });

  test('project_ids with name resolution', async () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Named project data' });

    const result = await hybridSearch(
      localDb, { query: 'named project', project_ids: ['remote-project'], max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const remoteResults = result.results.filter(r => r.project_id === REMOTE_PROJECT_ID);
    expect(remoteResults.length).toBeGreaterThan(0);
  });
});

// ─── CP-029.03: project_group implementation ─────────────────

describe('CP-029.03: project_group implementation', () => {
  test('project_group resolves group members for fan-out', async () => {
    // Create a group in federation.db
    fedDb.prepare('INSERT INTO project_groups (name, description) VALUES (?, ?)').run('test-group', 'Test group');
    const groupId = fedDb.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get()!.id;
    fedDb.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(groupId, REMOTE_PROJECT_ID);

    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local group data' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote group data' });

    const result = await hybridSearch(
      localDb, { query: 'group data', project_group: 'test-group', max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(true);
    expect(projectIds.has(REMOTE_PROJECT_ID)).toBe(true);
  });

  test('nonexistent project_group returns local-only', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Some content' });

    const result = await hybridSearch(
      localDb, { query: 'content', project_group: 'nonexistent-group', max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    // No group members found, so only local results
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });
});

// ─── CP-029.04: sams_get_state cross-project retrieval ───────

describe('CP-029.04: sams_get_state cross-project retrieval', () => {
  test('retrieves entries from remote project by name-prefix', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:42`, { content: 'Remote state entry' });

    const result = getState(localDb, {
      entry_ids: ['remote-project:42'],
    }, fedDb);

    expect(result.entries.length).toBe(1);
    expect(result.entries[0].content).toBe('Remote state entry');
    expect(result.entries[0].project_id).toBe('remote-project');
  });

  test('retrieves entries from remote project by UUID-prefix', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:99`, { content: 'UUID-accessed entry' });

    const result = getState(localDb, {
      entry_ids: [`${REMOTE_PROJECT_ID}:99`],
    }, fedDb);

    expect(result.entries.length).toBe(1);
    expect(result.entries[0].content).toBe('UUID-accessed entry');
  });

  test('mixed local + remote entry IDs', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local state entry' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:1`, { content: 'Remote state entry' });

    const result = getState(localDb, {
      entry_ids: [`${LOCAL_PROJECT_ID}:1`, 'remote-project:1'],
    }, fedDb);

    expect(result.entries.length).toBe(2);
    const contents = result.entries.map((e: any) => e.content);
    expect(contents).toContain('Local state entry');
    expect(contents).toContain('Remote state entry');
  });

  test('per-entry error for missing remote project', () => {
    const result = getState(localDb, {
      entry_ids: ['nonexistent-project:42'],
    }, fedDb);

    expect(result.entries.length).toBe(1);
    expect(result.entries[0].error).toBeDefined();
    expect(result.entries[0].error).toContain('not found');
  });

  test('partial success: local works even if remote fails', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Local data' });

    const result = getState(localDb, {
      entry_ids: [`${LOCAL_PROJECT_ID}:1`, 'nonexistent-project:99'],
    }, fedDb);

    const successful = result.entries.filter((e: any) => !e.error);
    const failed = result.entries.filter((e: any) => e.error);
    expect(successful.length).toBe(1);
    expect(failed.length).toBe(1);
  });

  test('include_history works for remote entries', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:50`, { content: 'Entry with history' });
    // Add a history record in remote DB
    const entryRow = remoteDb.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:50`);
    remoteDb.prepare(
      `INSERT INTO state_history (state_entry_id, sequence_number, field_changed, old_value, new_value, actor_type)
       VALUES (?, 1, 'content', 'old', 'new', 'agent')`
    ).run(entryRow!.id);

    const result = getState(localDb, {
      entry_ids: ['remote-project:50'],
      include_history: true,
    }, fedDb);

    expect(result.entries[0].history).toBeDefined();
    expect(result.entries[0].history.length).toBe(1);
  });
});

// ─── CP-029.06: sams_rate_retrieval cross-project ────────────

describe('CP-029.06: sams_rate_retrieval cross-project', () => {
  const mockSession: SessionContext = {
    session_id: 'test-session', project_path: '/test',
    session_index: 25, session_injected: true,
    entries_created: 0, entries_modified: 0, entries_accessed: 0,
    queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-04-21T12:00:00', recent_term_windows: new Map(),
    recentTurns: [], lastMessageFingerprint: null,
    last_critical_check_at: null, message_count: 0,
  };

  test('rates remote entry in remote DB', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:10`, { content: 'Entry to rate' });

    const beforeSS = remoteDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:10`)!.storage_strength;

    const result = rateRetrieval(localDb, {
      entry_id: `${REMOTE_PROJECT_ID}:10`,
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession, fedDb);

    expect(result.rating_zone).toBe('high_utility');

    // Verify the update happened in the remote DB
    const afterSS = remoteDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:10`)!.storage_strength;
    expect(afterSS).toBeGreaterThan(beforeSS);
  });

  test('rating remote entry with name prefix', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:11`, { content: 'Name-prefix rated entry' });

    const result = rateRetrieval(localDb, {
      entry_id: `remote-project:11`,
      useful_score: 0.5,
      retrieval_mode: 'direct_get',
    }, mockSession, fedDb);

    expect(result.rating_zone).toBe('moderate_utility');
  });

  test('local entry rated normally despite federationDb presence', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:5`, { content: 'Local rated entry' });

    const result = rateRetrieval(localDb, {
      entry_id: `${LOCAL_PROJECT_ID}:5`,
      useful_score: 0.9,
      retrieval_mode: 'context',
    }, mockSession, fedDb);

    expect(result.rating_zone).toBe('high_utility');
  });
});

// ─── CP-050 (F9 / audit H-03): remote rating uses the REMOTE DB's decay, not local config ──
//
// The single legitimate DB-sourced config path. A local rateRetrieval on a remote entry must
// decay TWU/TWEM using the REMOTE project's effective_config_snapshot (or legacy project_meta),
// NOT the local caller's resolvedConfig — and must write retrieval_feedback in the REMOTE DB.

describe('CP-050: remote rating decays with remote DB config (not local)', () => {
  // session_index 25; entry last_twu_session_index 15 → deltaS = 10.
  const mockSession: SessionContext = {
    session_id: 'test-session', project_path: '/test',
    session_index: 25, session_injected: true,
    entries_created: 0, entries_modified: 0, entries_accessed: 0,
    queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-06-02T12:00:00', recent_term_windows: new Map(),
    recentTurns: [], lastMessageFingerprint: null,
    last_critical_check_at: null, message_count: 0,
  };

  // Seed a remote entry with prior TWU and a session index 10 sessions back.
  function seedRemoteEntryWithTwu(entryId: string): void {
    seedEntry(remoteDb, entryId, { content: 'Remote entry with prior utility' });
    remoteDb.prepare(
      'UPDATE state_entries SET twu = 10.0, twem = 10.0, last_twu_session_index = 15 WHERE entry_id = ?',
    ).run(entryId);
  }

  test('uses REMOTE effective_config_snapshot decay (0.19), not local config (0.04)', () => {
    const entryId = `${REMOTE_PROJECT_ID}:50`;
    seedRemoteEntryWithTwu(entryId);
    // Remote snapshot diverges sharply from local config.
    writeEffectiveConfigSnapshot(remoteDb, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.19, stability_decay_rate: 0.18 });

    const result = rateRetrieval(
      localDb,
      { entry_id: 'remote-project:50', useful_score: 0.8, retrieval_mode: 'search' }, // name-prefixed
      mockSession,
      fedDb,
      { ...CONFIG_DEFAULTS, utility_decay_rate: 0.04, stability_decay_rate: 0.02 }, // LOCAL config (divergent)
    );

    // decayedTwu = 10 * exp(-0.19 * 10) ≈ 1.496 → twu_after ≈ 1.496 + 0.8 = 2.296 (REMOTE decay).
    // If local 0.04 were wrongly used: 10 * exp(-0.4) + 0.8 ≈ 7.50. Assert remote math.
    expect(result.twu_after).toBeCloseTo(2.296, 1);
    expect(result.twu_after).toBeLessThan(4); // rules out the local-decay value (~7.5)

    // retrieval_feedback lands in the REMOTE DB, not local.
    const remoteFb = remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get();
    expect(remoteFb!.c).toBe(1);
    const localFb = localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get();
    expect(localFb!.c).toBe(0);

    // And the TWU update persisted in the REMOTE entry.
    const remoteTwu = remoteDb.query<{ twu: number }, [string]>(
      'SELECT twu FROM state_entries WHERE entry_id = ?',
    ).get(entryId)!.twu;
    expect(remoteTwu).toBeCloseTo(2.296, 1);
  });

  test('falls back to REMOTE legacy project_meta decay (0.15) when snapshot absent', () => {
    const entryId = `${REMOTE_PROJECT_ID}:51`;
    seedRemoteEntryWithTwu(entryId);
    // No snapshot rows; legacy project_meta supplies the remote decay (pre-CP-050 remote DB).
    remoteDb.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('utility_decay_rate', '0.15', datetime('now'))",
    ).run();

    const result = rateRetrieval(
      localDb,
      { entry_id: entryId, useful_score: 0.8, retrieval_mode: 'search' },
      mockSession,
      fedDb,
      { ...CONFIG_DEFAULTS, utility_decay_rate: 0.04 },
    );

    // decayedTwu = 10 * exp(-0.15 * 10) ≈ 2.231 → twu_after ≈ 3.031 (REMOTE legacy decay).
    expect(result.twu_after).toBeCloseTo(3.031, 1);
    expect(result.twu_after).toBeLessThan(4); // not the local-decay value (~7.5)
  });
});

// ─── CP-029.07: logMode3Retrievals cross-project routing ─────

describe('CP-029.07: logMode3Retrievals cross-project routing', () => {
  test('updates access_count on remote entries', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:20`, { content: 'Remote accessed entry' });

    const before = remoteDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:20`)!.access_count;

    logMode3Retrievals(localDb, [
      { entry_id: `${REMOTE_PROJECT_ID}:20`, content: 'Remote accessed entry' },
    ], 'test-session-001', fedDb);

    const after = remoteDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:20`)!.access_count;

    expect(after).toBe(before + 1);
  });

  test('handles mix of local and remote entries', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:30`, { content: 'Local content' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:30`, { content: 'Remote content' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:30`, content: 'Local content' },
      { entry_id: `${REMOTE_PROJECT_ID}:30`, content: 'Remote content' },
    ], 'test-session-002', fedDb);

    // Both should have been updated
    const localAccess = localDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${LOCAL_PROJECT_ID}:30`)!.access_count;
    const remoteAccess = remoteDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:30`)!.access_count;

    expect(localAccess).toBe(1);
    expect(remoteAccess).toBe(1);
  });

  test('graceful degradation: remote DB missing does not crash', () => {
    registerProject(fedDb, 'ghost-uuid', '/nonexistent/path', 'ghost-project');

    // Should not throw
    logMode3Retrievals(localDb, [
      { entry_id: 'ghost-uuid:1', content: 'Ghost content' },
    ], 'test-session-003', fedDb);
  });
});

// ─── CP-029.09: project_groups SQL write allowlist ────────────

describe('CP-029.09: project_groups SQL write allowlist', () => {
  test('INSERT into project_groups succeeds via sams_sql', () => {
    const result = executeSamsSQL(localDb, localDb, {
      query: `INSERT INTO project_groups (name, description) VALUES (?, ?)`,
      params: ['test-group', 'A test group'],
      mode: 'write',
      write_tables: ['project_groups'],
      target: 'federation',
      reason: 'CP-029.09 test',
    }, null, fedDb);

    expect(result.row_count).toBe(1);
  });

  test('INSERT into project_group_members succeeds via sams_sql', () => {
    // First create a group
    fedDb.prepare('INSERT INTO project_groups (name) VALUES (?)').run('member-test-group');
    const groupId = fedDb.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get()!.id;

    const result = executeSamsSQL(localDb, localDb, {
      query: `INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)`,
      params: [groupId, REMOTE_PROJECT_ID],
      mode: 'write',
      write_tables: ['project_group_members'],
      target: 'federation',
      reason: 'CP-029.09 test',
    }, null, fedDb);

    expect(result.row_count).toBe(1);
  });

  test('DELETE from project_group_members succeeds', () => {
    fedDb.prepare('INSERT INTO project_groups (name) VALUES (?)').run('delete-test-group');
    const groupId = fedDb.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get()!.id;
    fedDb.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(groupId, REMOTE_PROJECT_ID);

    const result = executeSamsSQL(localDb, localDb, {
      query: `DELETE FROM project_group_members WHERE group_id = ? AND project_id = ?`,
      params: [groupId, REMOTE_PROJECT_ID],
      mode: 'write',
      write_tables: ['project_group_members'],
      target: 'federation',
      reason: 'CP-029.09 delete test',
    }, null, fedDb);

    expect(result.row_count).toBe(1);
  });

  test('UPDATE on project_groups succeeds', () => {
    fedDb.prepare('INSERT INTO project_groups (name) VALUES (?)').run('update-test-group');
    const groupId = fedDb.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get()!.id;

    const result = executeSamsSQL(localDb, localDb, {
      query: `UPDATE project_groups SET description = ? WHERE id = ?`,
      params: ['Updated description', groupId],
      mode: 'write',
      write_tables: ['project_groups'],
      target: 'federation',
      reason: 'CP-029.09 update test',
    }, null, fedDb);

    expect(result.row_count).toBe(1);
  });

  test('UPDATE on project_group_members is rejected (junction table)', () => {
    expect(() =>
      executeSamsSQL(localDb, localDb, {
        query: `UPDATE project_group_members SET project_id = ? WHERE group_id = ?`,
        params: ['new-id', 1],
        mode: 'write',
        write_tables: ['project_group_members'],
        target: 'federation',
        reason: 'Should fail — junction table UPDATE',
      }, null, fedDb)
    ).toThrow(SqlSecurityError);
  });
});
