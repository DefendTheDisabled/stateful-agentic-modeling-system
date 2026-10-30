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
import { hybridSearch, type DeliveredEntryState } from '../../src/read/search.js';
import { computeChangeList } from '../../src/activation/change-monitor.js';
import { getState, executeSamsSQL, executeMaintenanceSQL } from '../../src/read/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { writeEffectiveConfigSnapshot, CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { logMode3Retrievals, createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext, SearchInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { createTestDb } from '../fixtures/test-helpers.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { RELEVANCE_GATEKEEPER_THRESHOLD } from '../../src/constants.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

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

  test('CP-stm-083: remote results use their own full score without a multiplier', async () => {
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
      const own = await hybridSearch(remoteDb, { query: 'algorithms' }, null,
        { session_index: 25, current_phase: null, project_id: REMOTE_PROJECT_ID }, false);
      expect(remoteResult.score).toBe(own.results[0].score);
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

    // CP-stm-083 U1: exactly the named project, not an implicit local supplement.
    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(false);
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
    expect(projectIds.has('local-project')).toBe(false);
    expect(projectIds.has(REMOTE_PROJECT_ID)).toBe(true);
  });

  test('CP-stm-083: nonexistent project_group returns empty with unresolved source', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:1`, { content: 'Some content' });

    const result = await hybridSearch(
      localDb, { query: 'content', project_group: 'nonexistent-group', max_results: 10 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    expect(result.results).toEqual([]);
    expect(result.sources!.not_searched).toEqual([{ given: 'nonexistent-group', reason: 'unresolved' }]);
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
    recentTurns: [],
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

    // CP-stm-090 B-N1: the rating is a remote feedback row; the remote entry's storage_strength is unchanged
    const afterSS = remoteDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:10`)!.storage_strength;
    expect(afterSS).toBe(beforeSS);
    expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(1);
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

  test('name-prefixed remote rating cannot fall onto a same-sequence local row', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:12`, { content: 'Wrong local rating target' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:12`, { content: 'Intended remote rating target' });
    const localBefore = localDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:12`)!.storage_strength;
    const remoteBefore = remoteDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${REMOTE_PROJECT_ID}:12`)!.storage_strength;

    rateRetrieval(localDb, {
      entry_id: 'remote-project:12',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession, fedDb);

    expect(localDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:12`)!.storage_strength).toBe(localBefore);
    expect(remoteDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${REMOTE_PROJECT_ID}:12`)!.storage_strength).toBe(remoteBefore); // CP-stm-090: no counter changes
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
    expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(1);
  });

  test('inactive remote is rejected even when a same-sequence local row is active', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:13`, { content: 'Unrelated active local row' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:13`, {
      content: 'Intended inactive remote row',
      type: 'context_consolidated',
    });
    const localBefore = localDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:13`)!.storage_strength;

    expect(() => rateRetrieval(localDb, {
      entry_id: 'remote-project:13',
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession, fedDb)).toThrow(/retired \(inactive\)|uniquely active/);

    expect(localDb.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:13`)!.storage_strength).toBe(localBefore);
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
    expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
  });

  test('id/name registry ambiguity rejects rating before any project mutation', () => {
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:14`, { content: 'Ambiguous routing target' });
    const extraDir = createIsolatedTestDir('rating-ambiguous-');
    try {
      // Prefix REMOTE_PROJECT_ID now matches the real project's id and this competing name.
      registerProject(fedDb, 'rating-other-project', extraDir, REMOTE_PROJECT_ID);
      expect(() => rateRetrieval(localDb, {
        entry_id: `${REMOTE_PROJECT_ID}:14`,
        useful_score: 0.8,
        retrieval_mode: 'search',
      }, mockSession, fedDb)).toThrow(/ambiguous|uniquely active/);

      expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
      expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
    } finally {
      try { if (existsSync(extraDir)) rmSync(extraDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});

// ─── CP-stm-090 B-N1/T-B16: a remote rating routes to the REMOTE DB and changes no entry column ──
//
// CP-050 made a remote rating decay TWU/TWEM with the remote project's configuration. CP-stm-090 retires
// those writes: the routed rating writes one retrieval_feedback row in the REMOTE DB, none locally, and
// leaves the remote entry's legacy counters unchanged whatever either side's decay configuration says.

describe('CP-stm-090: a remote rating writes its feedback row remotely and no counter anywhere', () => {
  const mockSession: SessionContext = {
    session_id: 'test-session', project_path: '/test',
    session_index: 25, session_injected: true,
    entries_created: 0, entries_modified: 0, entries_accessed: 0,
    queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-06-02T12:00:00', recent_term_windows: new Map(),
    recentTurns: [],
    last_critical_check_at: null, message_count: 0,
  };

  function seedRemoteEntryWithTwu(entryId: string): void {
    seedEntry(remoteDb, entryId, { content: 'Remote entry with prior utility' });
    remoteDb.prepare(
      'UPDATE state_entries SET twu = 10.0, twem = 10.0, last_twu_session_index = 15 WHERE entry_id = ?',
    ).run(entryId);
  }
  const counters = (entryId: string) => remoteDb.query<Record<string, unknown>, [string]>(
    `SELECT twu, twem, last_twu_session_index, storage_strength, access_count, access_utility_sum,
            negative_feedback_count, last_useful_accessed_session_index FROM state_entries WHERE entry_id = ?`,
  ).get(entryId)!;

  test('a name-prefixed routed rating lands in the REMOTE DB only; remote counters unchanged despite divergent configs', () => {
    const entryId = `${REMOTE_PROJECT_ID}:50`;
    seedRemoteEntryWithTwu(entryId);
    writeEffectiveConfigSnapshot(remoteDb, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.19, stability_decay_rate: 0.18 });
    const before = counters(entryId);

    const result = rateRetrieval(
      localDb,
      { entry_id: 'remote-project:50', useful_score: 0.8, retrieval_mode: 'search' }, // name-prefixed
      mockSession,
      fedDb,
      { ...CONFIG_DEFAULTS, utility_decay_rate: 0.04, stability_decay_rate: 0.02 }, // LOCAL config (divergent)
    );

    expect(result.rating_zone).toBe('high_utility');
    expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(1);
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c).toBe(0);
    expect(counters(entryId)).toEqual(before);
  });

  test('a low routed rating is recorded remotely as low_utility, with no negative count', () => {
    const entryId = `${REMOTE_PROJECT_ID}:51`;
    seedRemoteEntryWithTwu(entryId);
    const before = counters(entryId);
    const result = rateRetrieval(localDb, { entry_id: entryId, useful_score: 0.05, retrieval_mode: 'search', reason: 'misled' },
      mockSession, fedDb, CONFIG_DEFAULTS);
    expect(result.rating_zone).toBe('low_utility');
    expect(counters(entryId)).toEqual(before);
    expect(remoteDb.query<{ s: number; r: string }, []>('SELECT useful_score AS s, feedback_reason AS r FROM retrieval_feedback').get())
      .toEqual({ s: 0.05, r: 'misled' });
  });
});

// ─── CP-029.07: logMode3Retrievals cross-project routing ─────

describe('CP-029.07: logMode3Retrievals cross-project routing', () => {
  test('routes the injection_log row to the remote home and leaves its access_count unchanged (CP-stm-090 A-W1)', () => {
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

    expect(after).toBe(before);
    expect(remoteDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM injection_log WHERE session_id = 'test-session-001'").get()!.c).toBe(1);
    expect(localDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM injection_log WHERE session_id = 'test-session-001'").get()!.c).toBe(0);
  });

  test('handles mix of local and remote entries', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:30`, { content: 'Local content' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:30`, { content: 'Remote content' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:30`, content: 'Local content' },
      { entry_id: `${REMOTE_PROJECT_ID}:30`, content: 'Remote content' },
    ], 'test-session-002', fedDb);

    // Each home records its own delivery; neither entry's access_count moves (CP-stm-090 A-W1).
    expect(localDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM injection_log WHERE session_id = 'test-session-002'").get()!.c).toBe(1);
    expect(remoteDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM injection_log WHERE session_id = 'test-session-002'").get()!.c).toBe(1);
    expect(localDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${LOCAL_PROJECT_ID}:30`)!.access_count).toBe(0);
    expect(remoteDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?'
    ).get(`${REMOTE_PROJECT_ID}:30`)!.access_count).toBe(0);
  });

  test('local + remote claim for the same canonical endpoint rejects the whole Mode-3 call', () => {
    seedEntry(localDb, `${REMOTE_PROJECT_ID}:21`, { content: 'Competing local claim' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:21`, { content: 'Competing remote claim' });

    logMode3Retrievals(localDb, [
      { entry_id: `${REMOTE_PROJECT_ID}:21`, content: 'Ambiguous endpoint' },
    ], 'test-session-ambiguous', fedDb);

    expect(localDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(`${REMOTE_PROJECT_ID}:21`)!.access_count).toBe(0);
    expect(remoteDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(`${REMOTE_PROJECT_ID}:21`)!.access_count).toBe(0);
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);
    expect(remoteDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);
  });

  test('graceful degradation: remote DB missing does not crash', () => {
    registerProject(fedDb, 'ghost-uuid', '/nonexistent/path', 'ghost-project');

    // Should not throw
    logMode3Retrievals(localDb, [
      { entry_id: 'ghost-uuid:1', content: 'Ghost content' },
    ], 'test-session-003', fedDb);
  });
});

// CP-stm-078 §4.3 and U1 (answered A): only local retrievals record a carrier and revision.

describe('CP-stm-078: retrieval carriers are local; remote homes keep their columns', () => {
  const CARRIER_COLUMNS = ['notice_key', 'carrier_message_id', 'observed_revision', 'carrier_saved'];

  type CarrierRow = {
    injection_type: string; content_hash: string; still_in_context: number;
    notice_key: string | null; carrier_message_id: string | null;
    observed_revision: string | null; carrier_saved: number | null;
  };
  const CARRIER_SELECT = `SELECT injection_type, content_hash, still_in_context,
    notice_key, carrier_message_id, observed_revision, carrier_saved
    FROM injection_log WHERE session_id = ? ORDER BY id`;

  function columnsOf(db: Database): string[] {
    return db.query<{ name: string }, []>('PRAGMA table_info(injection_log)').all().map((r) => r.name);
  }

  /** Return a home's injection_log to its pre-CP-078 shape, as on a home this plugin never opened. */
  function unmigrate(db: Database): void {
    db.exec('DROP INDEX IF EXISTS idx_injection_session_notice');
    db.exec('DROP INDEX IF EXISTS idx_injection_session_carrier');
    for (const column of CARRIER_COLUMNS) db.exec(`ALTER TABLE injection_log DROP COLUMN ${column}`);
  }

  function accessCount(db: Database, entryId: string): number {
    return db.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(entryId)!.access_count;
  }

  test('a local retrieval with a carrier records the message, the delivery revision and saved', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:40`, { content: 'Local carried entry' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:40`, content: 'Local carried entry', epistemic_status: 'asserted', invalid_at: null },
    ], 'carrier-session', fedDb, undefined, 'msg_assistant_1');

    expect(localDb.query<CarrierRow, [string]>(CARRIER_SELECT).all('carrier-session')).toEqual([{
      injection_type: 'mode3_retrieval',
      content_hash: computeContentHash('Local carried entry'),
      still_in_context: 1,
      notice_key: null,
      carrier_message_id: 'msg_assistant_1',
      observed_revision: computeObservedRevision('Local carried entry', 'asserted', null),
      carrier_saved: 1,
    }]);
  });

  test('without a carrier (the MCP bridge) a local retrieval keeps today\'s row', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:43`, { content: 'Bridge entry' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:43`, content: 'Bridge entry' },
    ], 'bridge-session', fedDb);

    expect(localDb.query<CarrierRow, [string]>(CARRIER_SELECT).all('bridge-session')).toEqual([{
      injection_type: 'mode3_retrieval',
      content_hash: computeContentHash('Bridge entry'),
      still_in_context: 1,
      notice_key: null,
      carrier_message_id: null,
      observed_revision: null,
      carrier_saved: null,
    }]);
  });

  test('a remote home without the CP-078 columns still accepts a retrieval that carries a message ID', () => {
    unmigrate(remoteDb);
    expect(columnsOf(remoteDb)).not.toContain('carrier_message_id');
    // Control: the fixture really lacks the columns, so a carrier insert cannot run there.
    expect(() => remoteDb.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, carrier_message_id)
       VALUES ('x', 1, 'mode3_retrieval', 'h', 'm')`,
    )).toThrow(/carrier_message_id/);

    seedEntry(localDb, `${LOCAL_PROJECT_ID}:41`, { content: 'Local half' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:41`, { content: 'Remote half' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:41`, content: 'Local half' },
      { entry_id: `${REMOTE_PROJECT_ID}:41`, content: 'Remote half' },
    ], 'mixed-carrier-session', fedDb, undefined, 'msg_assistant_2');

    // The remote batch committed with today's columns: one row; no access counted (CP-stm-090 A-W1).
    expect(remoteDb.query<{ injection_type: string; content_hash: string; still_in_context: number }, [string]>(
      'SELECT injection_type, content_hash, still_in_context FROM injection_log WHERE session_id = ?',
    ).all('mixed-carrier-session')).toEqual([
      { injection_type: 'mode3_retrieval', content_hash: computeContentHash('Remote half'), still_in_context: 1 },
    ]);
    expect(accessCount(remoteDb, `${REMOTE_PROJECT_ID}:41`)).toBe(0);
    // A retrieval does not migrate another project's database.
    expect(columnsOf(remoteDb)).not.toContain('carrier_message_id');

    // The local half recorded its carrier.
    const local = localDb.query<CarrierRow, [string]>(CARRIER_SELECT).all('mixed-carrier-session');
    expect(local.map((r) => [r.carrier_message_id, r.carrier_saved])).toEqual([['msg_assistant_2', 1]]);
    expect(accessCount(localDb, `${LOCAL_PROJECT_ID}:41`)).toBe(0); // CP-stm-090 A-W1: logged, not counted
  });

  test('a migrated remote home gets no carrier either: other projects are not monitored', () => {
    expect(columnsOf(remoteDb)).toContain('carrier_message_id');
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:42`, { content: 'Remote migrated' });

    logMode3Retrievals(localDb, [
      { entry_id: `${REMOTE_PROJECT_ID}:42`, content: 'Remote migrated' },
    ], 'remote-only-session', fedDb, undefined, 'msg_assistant_3');

    expect(remoteDb.query<CarrierRow, [string]>(CARRIER_SELECT).all('remote-only-session')).toEqual([{
      injection_type: 'mode3_retrieval',
      content_hash: computeContentHash('Remote migrated'),
      still_in_context: 1,
      notice_key: null,
      carrier_message_id: null,
      observed_revision: null,
      carrier_saved: null,
    }]);
  });

  // M2 (GPT-6.1 review): the revision must describe what the agent was given. A status or
  // validity change made between the read that produced the result and the log write must not
  // be folded into the logged revision, or the monitor would never report it.

  function revisionOf(db: Database, sessionId: string): string | null {
    return db.query<{ observed_revision: string | null }, [string]>(
      'SELECT observed_revision FROM injection_log WHERE session_id = ?',
    ).get(sessionId)!.observed_revision;
  }

  test('a status change inside the logging window: the delivered status is logged and the change is reported', () => {
    const id = `${LOCAL_PROJECT_ID}:50`;
    seedEntry(localDb, id, { content: 'Status window entry' });

    logMode3Retrievals(localDb, [
      { entry_id: id, content: 'Status window entry', epistemic_status: 'asserted', invalid_at: null },
    ], 'status-window', fedDb, {
      afterPreflight: () => {
        localDb.prepare(`UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = ?`).run(id);
      },
    }, 'msg_assistant_50');

    expect(revisionOf(localDb, 'status-window'))
      .toBe(computeObservedRevision('Status window entry', 'asserted', null));
    expect(computeChangeList(localDb, 'status-window', null).map(l => [l.entry.entryId, l.kind]))
      .toEqual([[id, 'updated']]);
  });

  test('a validity change inside the logging window: the delivered validity is logged and the change is reported', () => {
    const id = `${LOCAL_PROJECT_ID}:51`;
    seedEntry(localDb, id, { content: 'Validity window entry' });

    logMode3Retrievals(localDb, [
      { entry_id: id, content: 'Validity window entry', epistemic_status: 'asserted', invalid_at: null },
    ], 'validity-window', fedDb, {
      afterPreflight: () => {
        localDb.prepare(`UPDATE state_entries SET invalid_at = datetime('now') WHERE entry_id = ?`).run(id);
      },
    }, 'msg_assistant_51');

    expect(revisionOf(localDb, 'validity-window'))
      .toBe(computeObservedRevision('Validity window entry', 'asserted', null));
    expect(computeChangeList(localDb, 'validity-window', null).map(l => [l.entry.entryId, l.kind]))
      .toEqual([[id, 'invalidated']]);
  });

  test('control: an unchanged entry logged with its delivered state is not reported', () => {
    const id = `${LOCAL_PROJECT_ID}:52`;
    seedEntry(localDb, id, { content: 'Steady entry' });

    logMode3Retrievals(localDb, [
      { entry_id: id, content: 'Steady entry', epistemic_status: 'asserted', invalid_at: null },
    ], 'steady', fedDb, undefined, 'msg_assistant_52');

    expect(revisionOf(localDb, 'steady')).toBe(computeObservedRevision('Steady entry', 'asserted', null));
    expect(computeChangeList(localDb, 'steady', null)).toEqual([]);
  });

  test('without delivered state the revision is unknown (NULL), never read later', () => {
    const id = `${LOCAL_PROJECT_ID}:53`;
    seedEntry(localDb, id, { content: 'Unknown revision entry' });

    logMode3Retrievals(localDb, [
      { entry_id: id, content: 'Unknown revision entry' },
    ], 'unknown-revision', fedDb, undefined, 'msg_assistant_53');

    const row = localDb.query<CarrierRow, [string]>(CARRIER_SELECT).get('unknown-revision')!;
    expect([row.carrier_message_id, row.observed_revision, row.carrier_saved]).toEqual(['msg_assistant_53', null, 1]);
  });

  test('sams_search delivery map: filled for local results only, on the hybrid and metadata paths', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:54`, { content: 'Ledger reconciliation procedure' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:54`, { content: 'Ledger reconciliation procedure' });
    localDb.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = ?`).run(`${LOCAL_PROJECT_ID}:54`);
    const context = { session_index: 25, current_phase: null, project_id: 'local-project' };

    const hybrid = new Map<string, DeliveredEntryState>();
    const found = await hybridSearch(
      localDb, { query: 'ledger reconciliation', cross_project: true, max_results: 10 },
      null, context, false, fedDb, undefined, hybrid,
    );
    // Both projects returned; only the local one was described.
    expect(new Set(found.results.map(r => r.project_id))).toEqual(new Set(['local-project', REMOTE_PROJECT_ID]));
    expect([...hybrid.entries()]).toEqual([
      [`${LOCAL_PROJECT_ID}:54`, { epistemic_status: 'verified', invalid_at: null }],
    ]);
    // C5 adds the row's status; CP-078's separate delivery map and carrier mechanism are unchanged.
    for (const r of found.results) {
      expect(r.epistemic_status).toBe(r.project_id === 'local-project' ? 'verified' : 'asserted');
      expect(Object.keys(r)).not.toContain('invalid_at');
    }

    const metadata = new Map<string, DeliveredEntryState>();
    await hybridSearch(
      localDb, { cross_project: true, max_results: 10 },
      null, context, false, fedDb, undefined, metadata,
    );
    expect([...metadata.entries()]).toEqual([
      [`${LOCAL_PROJECT_ID}:54`, { epistemic_status: 'verified', invalid_at: null }],
    ]);
  });

  test('sams_get_state entries carry their delivered state into the carrier revision', () => {
    const id = `${LOCAL_PROJECT_ID}:55`;
    seedEntry(localDb, id, { content: 'Fetched entry' });
    localDb.prepare(`UPDATE state_entries SET epistemic_status = 'hypothesis' WHERE entry_id = ?`).run(id);

    const fetched = getState(localDb, { entry_ids: [id] }, fedDb);
    logMode3Retrievals(localDb, fetched.entries, 'get-state-carrier', fedDb, {
      afterPreflight: () => {
        localDb.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = ?`).run(id);
      },
    }, 'msg_assistant_55');

    expect(revisionOf(localDb, 'get-state-carrier'))
      .toBe(computeObservedRevision('Fetched entry', 'hypothesis', null));
    expect(computeChangeList(localDb, 'get-state-carrier', null).map(l => [l.entry.entryId, l.kind]))
      .toEqual([[id, 'updated']]);
  });

  // R2 (GPT-6.1 closure check): the local delivery map is keyed by entry ID; a remote result with
  // the same ID string must never take local status, through the real sams_search wrapper.

  function searchTool() {
    return createOpenCodeTools({
      db: localDb,
      readDb: localDb,
      embeddingProvider: null,
      sessionManager: new SessionManager(),
      federationDb: fedDb,
      projectPath: localDir,
      sessionDb: null,
      resolvedConfig: CONFIG_DEFAULTS,
    }).sams_search;
  }

  function toolCtx(sessionID: string, messageID: string) {
    return {
      sessionID, messageID, agent: 'build', directory: localDir, worktree: localDir,
      abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
    } as any;
  }

  function rowsOf(db: Database, sessionId: string): CarrierRow[] {
    return db.query<CarrierRow, [string]>(CARRIER_SELECT).all(sessionId);
  }

  test('sams_search control: a mixed local and remote call logs the local carrier with local status; the remote row is plain', async () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:56`, { content: 'Escrow reconciliation local body' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:56`, { content: 'Escrow reconciliation remote body' });
    localDb.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = ?`).run(`${LOCAL_PROJECT_ID}:56`);

    const out = JSON.parse(await searchTool().execute(
      { query: 'escrow reconciliation', cross_project: true, max_results: 10 }, toolCtx('wrapper-mixed', 'msg_wrap_1'),
    ));
    expect(out.results).toHaveLength(2);
    expect(rowsOf(localDb, 'wrapper-mixed').map(r => [r.carrier_message_id, r.observed_revision])).toEqual([
      ['msg_wrap_1', computeObservedRevision('Escrow reconciliation local body', 'verified', null)],
    ]);
    expect(remoteDb.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?')
      .get('wrapper-mixed')!.n).toBe(1);
  });

  test('sams_search: the same entry ID in both homes is mismatched provenance — no row records one home\'s body with the other\'s status', async () => {
    seedEntry(localDb, 'shared:7', { content: 'Collision ledger local body' });
    seedEntry(remoteDb, 'shared:7', { content: 'Collision ledger remote body' });
    localDb.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = 'shared:7'`).run();
    remoteDb.prepare(`UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = 'shared:7'`).run();

    const out = JSON.parse(await searchTool().execute(
      { query: 'collision ledger', cross_project: true, max_results: 10 }, toolCtx('wrapper-collision', 'msg_wrap_2'),
    ));
    // The agent still receives both results; only the ledger effect is withheld.
    expect(out.results.map((r: { project_id: string }) => r.project_id).sort()).toEqual(['local-project', REMOTE_PROJECT_ID].sort());
    expect(rowsOf(localDb, 'wrapper-collision')).toEqual([]);
    expect(remoteDb.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?')
      .get('wrapper-collision')!.n).toBe(0);
    const remoteBodyWithLocalStatus = computeObservedRevision('Collision ledger remote body', 'verified', null);
    expect(localDb.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM injection_log WHERE observed_revision = ?')
      .get(remoteBodyWithLocalStatus)!.n).toBe(0);
  });

  test('sams_search: a colliding local candidate dropped by the result limit lends nothing to the remote result', async () => {
    seedEntry(localDb, 'shared:8', { content: 'Dropped local body' });
    seedEntry(remoteDb, 'shared:8', { content: 'Kept remote body' });
    localDb.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = 'shared:8'`).run();
    remoteDb.prepare(`UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = 'shared:8'`).run();
    // Metadata results tie at score 0 and sort by project ID: rename the local identity so the
    // remote result comes first and the local candidate is cut by max_results 1.
    localDb.prepare(`UPDATE project_meta SET value = 'zz-local' WHERE key = 'project_id'`).run();

    const out = JSON.parse(await searchTool().execute(
      { cross_project: true, max_results: 1 }, toolCtx('wrapper-dropped', 'msg_wrap_3'),
    ));
    expect(out.results.map((r: { entry_id: string; project_id: string }) => [r.entry_id, r.project_id]))
      .toEqual([['shared:8', REMOTE_PROJECT_ID]]);
    expect(rowsOf(localDb, 'wrapper-dropped')).toEqual([]);
    expect(remoteDb.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM injection_log WHERE session_id = ?')
      .get('wrapper-dropped')!.n).toBe(0);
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

// ─── CP-070 B-04 / B-04b: federated quarantine preserves remote journal state ──
//
// These use a DELETE-journal remote so the no-side-effect promise is checkable at the filesystem
// level: a read-only preflight must not create -wal/-shm sidecars or switch journal_mode to WAL.

describe('CP-070: federated rating and Mode-3 leave rejected remotes untouched', () => {
  const DJ_PROJECT_ID = 'delete-journal-uuid-003';
  let djDir: string;
  let djDbPath: string;

  const mockSession: SessionContext = {
    session_id: 'cp070-session', project_path: '/test',
    session_index: 25, session_injected: true,
    entries_created: 0, entries_modified: 0, entries_accessed: 0,
    queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-08-11T12:00:00', recent_term_windows: new Map(),
    recentTurns: [],
    last_critical_check_at: null, message_count: 0,
  };

  /** Create a DELETE-journal remote, seed it, then CLOSE it so sidecar checks are unambiguous. */
  function createDeleteJournalRemote(entryType: string): void {
    djDir = createIsolatedTestDir('read-dj-');
    mkdirSync(join(djDir, '.state'), { recursive: true });
    djDbPath = join(djDir, '.state', 'sams.db');

    const target = new Database(djDbPath, { create: true });
    target.exec('PRAGMA journal_mode = DELETE');
    target.exec('PRAGMA foreign_keys = ON');
    applySchema(target);
    seedProjectMeta(target, DJ_PROJECT_ID, 'dj-project');
    seedEntry(target, `${DJ_PROJECT_ID}:1`, { content: 'Remote target row', type: entryType });
    target.close();

    registerProject(fedDb, DJ_PROJECT_ID, djDir, 'dj-project');
  }

  function journalMode(): string {
    const probe = new Database(djDbPath, { readonly: true });
    try {
      return (probe.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()!).journal_mode;
    } finally {
      probe.close();
    }
  }

  function remoteSnapshot() {
    const probe = new Database(djDbPath, { readonly: true });
    try {
      const entry = probe.query<{ type: string; access_count: number; storage_strength: number }, [string]>(
        'SELECT type, access_count, storage_strength FROM state_entries WHERE entry_id = ?',
      ).get(`${DJ_PROJECT_ID}:1`)!;
      const logs = probe.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c;
      const feedback = probe.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM retrieval_feedback').get()!.c;
      return { ...entry, logs, feedback };
    } finally {
      probe.close();
    }
  }

  function assertNoSidecars(): void {
    expect(existsSync(`${djDbPath}-wal`)).toBe(false);
    expect(existsSync(`${djDbPath}-shm`)).toBe(false);
  }

  afterEach(() => {
    try { if (djDir && existsSync(djDir)) rmSync(djDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('rating an INACTIVE remote target leaves journal mode, sidecars, tables, and counters unchanged', () => {
    createDeleteJournalRemote('context_consolidated');
    expect(journalMode()).toBe('delete'); // positive control on the fixture itself
    const before = remoteSnapshot();

    expect(() => rateRetrieval(localDb, {
      entry_id: `${DJ_PROJECT_ID}:1`,
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession, fedDb)).toThrow(/retired \(inactive\) state entry/);

    // The read-only preflight ran BEFORE any writable open or PRAGMA journal_mode=WAL.
    expect(journalMode()).toBe('delete');
    assertNoSidecars();
    expect(remoteSnapshot()).toEqual(before);
  });

  test('rating an ACTIVE remote target still works (positive control)', () => {
    createDeleteJournalRemote('observation');
    const before = remoteSnapshot();

    const result = rateRetrieval(localDb, {
      entry_id: `${DJ_PROJECT_ID}:1`,
      useful_score: 0.8,
      retrieval_mode: 'search',
    }, mockSession, fedDb);

    expect(result.rating_zone).toBe('high_utility');
    const after = remoteSnapshot();
    expect(after.feedback).toBe(before.feedback + 1);
    expect(after.storage_strength).toBe(before.storage_strength); // CP-stm-090 B-N1
  });

  test('Mode-3: an inactive remote target leaves the remote completely untouched', () => {
    createDeleteJournalRemote('context_consolidated');
    const before = remoteSnapshot();

    logMode3Retrievals(localDb, [
      { entry_id: `${DJ_PROJECT_ID}:1`, content: 'Remote target row' },
    ], 'cp070-mode3-remote', fedDb);

    expect(journalMode()).toBe('delete');
    assertNoSidecars();
    expect(remoteSnapshot()).toEqual(before);
  });

  test('Mode-3: a mixed local-active + remote-inactive call produces ZERO effect EVERYWHERE', () => {
    createDeleteJournalRemote('context_consolidated');
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:70`, { content: 'Local active row' });
    const remoteBefore = remoteSnapshot();

    // The LOCAL entry is FIRST in input order — under whole-call preflight it must still receive
    // no effect, because an inactive target anywhere in the original set aborts the entire call.
    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:70`, content: 'Local active row' },
      { entry_id: `${DJ_PROJECT_ID}:1`, content: 'Remote target row' },
    ], 'cp070-mode3-mixed', fedDb);

    const localAfter = localDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:70`)!;
    expect(localAfter.access_count).toBe(0);
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);

    expect(remoteSnapshot()).toEqual(remoteBefore);
    assertNoSidecars();
  });

  test('Mode-3: an all-active mixed call still applies to BOTH projects (positive control)', () => {
    createDeleteJournalRemote('observation');
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:71`, { content: 'Local active row' });

    logMode3Retrievals(localDb, [
      { entry_id: `${LOCAL_PROJECT_ID}:71`, content: 'Local active row' },
      { entry_id: `${DJ_PROJECT_ID}:1`, content: 'Remote target row' },
    ], 'cp070-mode3-ok', fedDb);

    expect(localDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(`${LOCAL_PROJECT_ID}:71`)!.access_count).toBe(0); // CP-stm-090 A-W1: logs only
    expect(remoteSnapshot().access_count).toBe(0);
    expect(localDb.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM injection_log WHERE session_id = 'cp070-mode3-ok'").get()!.c).toBe(1);
  });

  test('Mode-3: a target retired after writable remote open fails before any batch effect', () => {
    createDeleteJournalRemote('observation');
    const before = remoteSnapshot();

    logMode3Retrievals(
      localDb,
      [{ entry_id: `${DJ_PROJECT_ID}:1`, content: 'Remote target row' }],
      'cp070-mode3-after-open-race',
      fedDb,
      {
        afterRemoteWritableOpen: (_projectId, target) => {
          target.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?`)
            .run(`${DJ_PROJECT_ID}:1`);
        },
      },
    );

    const after = remoteSnapshot();
    expect(after.type).toBe('context_consolidated'); // the simulated out-of-band race itself
    expect(after.access_count).toBe(before.access_count);
    expect(after.storage_strength).toBe(before.storage_strength);
    expect(after.logs).toBe(before.logs);
  });

  test('Mode-3: a remote target retired inside the batch transaction rolls back wholly', () => {
    createDeleteJournalRemote('observation');
    const before = remoteSnapshot();

    logMode3Retrievals(
      localDb,
      [{ entry_id: `${DJ_PROJECT_ID}:1`, content: 'Remote target row' }],
      'cp070-mode3-in-transaction-race',
      fedDb,
      {
        afterBatchBegin: (label, target) => {
          if (label.startsWith('remote ')) {
            target.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?`)
              .run(`${DJ_PROJECT_ID}:1`);
          }
        },
      },
    );

    expect(remoteSnapshot()).toEqual(before);
  });

  test('getState reports an inactive remote row as absent rather than surfacing it', () => {
    createDeleteJournalRemote('context_consolidated');

    const result = getState(localDb, { entry_ids: [`${DJ_PROJECT_ID}:1`] }, fedDb);
    expect(result.entries.length).toBe(1);
    expect(result.entries[0].error).toBeDefined();
    expect(result.entries[0].content).toBeUndefined();
  });

  test('cross-project search omits an inactive remote row while local active rows remain', async () => {
    createDeleteJournalRemote('context_consolidated');
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:72`, { content: 'Remote target row' });

    const result = await hybridSearch(
      localDb, { query: 'Remote target row', cross_project: true, max_results: 20 },
      null, { session_index: 25, current_phase: null, project_id: 'local-project' },
      false, fedDb,
    );

    const ids = result.results.map(r => r.entry_id);
    expect(ids).toContain(`${LOCAL_PROJECT_ID}:72`);
    expect(ids).not.toContain(`${DJ_PROJECT_ID}:1`);
  });
});

describe('CP-070: transition maintenance resolves remote endpoints exactly', () => {
  function maintenanceTransition(from: string, to: string) {
    return executeMaintenanceSQL(localDb, {
      query: 'INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)',
      params: [from, to, 1],
      write_tables: ['transition_counts'],
      reason: 'CP-070 federated transition maintenance test',
      max_rows: 1,
    }, null, fedDb);
  }

  function localEffectSnapshot() {
    return {
      transitions: localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM transition_counts').get()!.c,
      audits: localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c,
      backupCounter: localDb.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
      ).get()?.value ?? null,
    };
  }

  test('active local→remote endpoints retain the positive maintenance path', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:90`, { content: 'Active local transition endpoint' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:90`, { content: 'Active remote transition endpoint' });

    expect(maintenanceTransition(`${LOCAL_PROJECT_ID}:90`, `${REMOTE_PROJECT_ID}:90`).row_count).toBe(1);
    expect(localDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM transition_counts').get()!.c).toBe(1);
  });

  test('inactive, unresolved, unavailable, and ambiguous remote endpoints have zero effect', () => {
    seedEntry(localDb, `${LOCAL_PROJECT_ID}:91`, { content: 'Active local transition endpoint' });
    seedEntry(remoteDb, `${REMOTE_PROJECT_ID}:91`, {
      content: 'Inactive remote transition endpoint',
      type: 'context_consolidated',
    });
    const unavailableDir = createIsolatedTestDir('transition-unavailable-');
    const ambiguousDir = createIsolatedTestDir('transition-ambiguous-');
    try {
      const before = localEffectSnapshot();

      for (const endpoint of [`${REMOTE_PROJECT_ID}:91`, 'missing-project:91']) {
        expect(() => maintenanceTransition(`${LOCAL_PROJECT_ID}:91`, endpoint))
          .toThrow(/active local or federated state entry/);
        expect(localEffectSnapshot()).toEqual(before);
      }

      registerProject(fedDb, 'transition-unavailable', unavailableDir, 'transition-unavailable');
      expect(() => maintenanceTransition(`${LOCAL_PROJECT_ID}:91`, 'transition-unavailable:91'))
        .toThrow(/active local or federated state entry/);
      expect(localEffectSnapshot()).toEqual(before);

      registerProject(fedDb, 'transition-other', ambiguousDir, REMOTE_PROJECT_ID);
      expect(() => maintenanceTransition(`${LOCAL_PROJECT_ID}:91`, `${REMOTE_PROJECT_ID}:999`))
        .toThrow(/active local or federated state entry/);
      expect(localEffectSnapshot()).toEqual(before);
    } finally {
      for (const dir of [unavailableDir, ambiguousDir]) {
        try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });
});

// Edited by: Assistant-Sonnet 2026-10-09T23:36-05:00 - CP-stm-080 integration-preservation arms, authored for Partner-GPT.
const CP080_VEC_PROBE = createTestDb();
const CP080_VEC_AVAILABLE = CP080_VEC_PROBE.vecAvailable;
CP080_VEC_PROBE.db.close();
const cp080VectorTest = test.skipIf(!CP080_VEC_AVAILABLE);
if (!CP080_VEC_AVAILABLE) console.warn('[CP-stm-080] REPORTED SKIP: cross-project-read vector arms - sqlite-vec did not load');

describe('CP-stm-080 Phase 1: local meaning results beside remote keyword results', () => {
  const QUERY = 'screen gets darker automatically in the evening';
  const HIGH_CONTENT = 'Night light dimming schedule for the monitor panel.';
  const COSINE = { high: 0.96, mid: 0.8, low: 0.5 };
  const LOCAL = { high: `${LOCAL_PROJECT_ID}:61`, mid: `${LOCAL_PROJECT_ID}:62`, low: `${LOCAL_PROJECT_ID}:63` };
  const REMOTE = {
    first: `${REMOTE_PROJECT_ID}:61`, second: `${REMOTE_PROJECT_ID}:62`,
    fillers: [`${REMOTE_PROJECT_ID}:63`, `${REMOTE_PROJECT_ID}:64`, `${REMOTE_PROJECT_ID}:65`],
  };
  const CONTEXT = { session_index: 25, current_phase: null, project_id: 'local-project', project_uuid: LOCAL_PROJECT_ID };
  const TOOL_CONTEXT = {
    sessionID: 'cp080-credit', messageID: 'msg_cp080_credit', agent: 'build',
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  };
  function unitVector(cosine: number): Float32Array {
    const vector = new Float32Array(768);
    vector[0] = cosine;
    vector[1] = Math.sqrt(1 - cosine * cosine);
    expect(Math.abs(Array.from(vector).reduce((sum, x) => sum + x * x, 0) - 1)).toBeLessThan(1e-6);
    return vector;
  }
  function fixture() {
    const db = createTestDb().db;
    expect(db.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    expect(db.query('SELECT name FROM sqlite_master WHERE name = ?').get('vec_state_entries')).toEqual({ name: 'vec_state_entries' });
    seedProjectMeta(db, LOCAL_PROJECT_ID, 'local-project');
    const queryVector = unitVector(1);
    const provider = new MockEmbeddingProvider();
    provider.registerQueryEmbedding(QUERY, queryVector);
    const seedLocal = (entryId: string, title: string, content: string, confidence: number, cosine: number) => {
      seedEntry(db, entryId, { title, content, confidence });
      const rowid = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
      db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(rowid, unitVector(cosine));
      attestTestVectors(db, 'vec_state_entries', [rowid]);
    };
    expect(COSINE.mid).toBeGreaterThanOrEqual(RELEVANCE_GATEKEEPER_THRESHOLD);
    expect(COSINE.low).toBeLessThan(RELEVANCE_GATEKEEPER_THRESHOLD);
    seedLocal(LOCAL.high, 'Night light dimming', HIGH_CONTENT, 0.8, COSINE.high);
    seedLocal(LOCAL.mid, 'Blue light filter', 'Warm colour temperature profile for late hours.', 0.2, COSINE.mid);
    seedLocal(LOCAL.low, 'Quarterly invoice export', 'Invoice export job for the accounting team.', 0.8, COSINE.low);
    db.prepare("UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = ?").run(LOCAL.high);
    seedEntry(remoteDb, REMOTE.first, { title: 'Evening screen checklist', content: 'Evening screen cleaning checklist.' });
    seedEntry(remoteDb, REMOTE.second, { title: 'Darker theme palette', content: 'Darker theme palette tokens.' });
    REMOTE.fillers.forEach((id, index) => seedEntry(remoteDb, id, {
      title: `Maintenance window ${index}`, content: `Scheduled maintenance window ${index}.`,
    }));
    for (const id of Object.values(LOCAL)) {
      expect(db.query(`SELECT se.entry_id FROM vec_state_entries vse
        JOIN state_entries se ON se.id = vse.rowid WHERE se.entry_id = ?`).get(id)).toEqual({ entry_id: id });
    }
    return { db, provider, queryVector };
  }
  cp080VectorTest('CP-stm-083: restrictive limit keeps full scores and breakdowns on both projects [requires sqlite-vec]', async () => {
    const fx = fixture();
    try {
      const search = (input: SearchInput) => hybridSearch(fx.db, input, fx.provider, CONTEXT, true, fedDb);
      const dot = (vector: Float32Array) => Array.from(vector).reduce((sum, x, i) => sum + x * fx.queryVector[i], 0);
      const wide = await search({ query: QUERY, cross_project: true, max_results: 10, include_scoring: true });
      expect(Object.keys(wide).sort()).toEqual(['results', 'sources', 'total_matches']);
      const wideIds = wide.results.map(row => row.entry_id);
      expect(wideIds).toHaveLength(4);
      expect(wideIds[0]).toBe(LOCAL.high);
      expect(wideIds[3]).toBe(LOCAL.mid);
      expect(new Set(wideIds.slice(1, 3))).toEqual(new Set([REMOTE.first, REMOTE.second]));
      expect(wideIds).not.toContain(LOCAL.low);
      for (const [id, cosine] of [[LOCAL.high, COSINE.high], [LOCAL.mid, COSINE.mid]] as const) {
        const breakdown = wide.results.find(row => row.entry_id === id)!.scoring_breakdown!;
        expect(Math.abs(breakdown.semantic_similarity! - dot(unitVector(cosine)))).toBeLessThan(1e-6);
        expect(breakdown.keyword_match).toBe(false);
        expect(breakdown.trigger_match).toBe(false);
      }
      const remoteRows = wide.results.filter(row => row.project_id === REMOTE_PROJECT_ID);
      expect(remoteRows).toHaveLength(2);
      for (const row of remoteRows) {
        expect(row.scoring_breakdown).toMatchObject({ project_multiplier: 1, keyword_match: true, semantic_similarity: null });
        for (const key of ['semantic_similarity', 'keyword_match', 'trigger_match']) expect(Object.keys(row)).not.toContain(key);
      }
      const ownRemote = await hybridSearch(remoteDb, { query: QUERY, include_scoring: true, max_results: 10 }, null,
        { session_index: 25, current_phase: null, project_id: REMOTE_PROJECT_ID }, false);
      expect(remoteRows).toEqual(ownRemote.results);
      const narrow = await search({ query: QUERY, cross_project: true, max_results: 2, include_scoring: true });
      expect(Object.keys(narrow).sort()).toEqual(['results', 'sources', 'total_matches']);
      expect(narrow.results.map(row => row.project_id)).toEqual(['local-project', REMOTE_PROJECT_ID]);
      expect(narrow.results[0].entry_id).toBe(LOCAL.high);
      expect(narrow.total_matches).toBeGreaterThan(narrow.results.length);
      expect(narrow.results[0].scoring_breakdown!.semantic_similarity).not.toBeNull();
      expect(narrow.results[1].scoring_breakdown).toMatchObject({ project_multiplier: 1 });
      const embedded = fx.provider.embedQueryCalls.length;
      const metadata = await search({ cross_project: true, type: 'observation', max_results: 20, include_scoring: true });
      expect(Object.keys(metadata).sort()).toEqual(['results', 'sources', 'total_matches']);
      expect(new Set(metadata.results.map(row => row.project_id))).toEqual(new Set(['local-project', REMOTE_PROJECT_ID]));
      for (const row of metadata.results) expect(Object.keys(row)).not.toContain('scoring_breakdown');
      expect(fx.provider.embedQueryCalls.length).toBe(embedded);
    } finally { fx.db.close(); }
  });
  cp080VectorTest('through the real tool wrapper only the finally returned entries receive Mode-3 credit; the carrier row keeps its delivered revision [requires sqlite-vec]', async () => {
    const fx = fixture();
    try {
      const wide = await hybridSearch(fx.db, { query: QUERY, cross_project: true, max_results: 10 }, fx.provider, CONTEXT, true, fedDb);
      expect(wide.results.map(row => row.entry_id)).toContain(LOCAL.mid);
      expect(wide.results.map(row => row.entry_id)).toEqual(expect.arrayContaining([REMOTE.first, REMOTE.second]));
      expect(fx.db.query('SELECT COUNT(*) AS n FROM injection_log').get()).toEqual({ n: 0 });
      const tool = createOpenCodeTools({
        db: fx.db, readDb: fx.db, embeddingProvider: fx.provider, vecAvailable: true,
        sessionManager: new SessionManager(), federationDb: fedDb, projectPath: localDir,
        sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
      }).sams_search;
      const out = JSON.parse(await tool.execute(
        { query: QUERY, cross_project: true, max_results: 2 },
        { ...TOOL_CONTEXT, directory: localDir, worktree: localDir } as any,
      ));
      // CP-stm-099: page members join every search page; rows and counts are unchanged.
      // CP-stm-106 G1 (§2.4.4, §2.3.3): this remote fixture has no vector table, so its meaning arm is skipped and
      // disclosed (sources.searched[].meaning plus the composed page note); the rows and counts are unchanged.
      expect(Object.keys(out).filter(key => key !== 'semantic_unavailable' && key !== 'note').sort()).toEqual(['next_offset', 'page', 'results', 'search_ref', 'sources', 'total_matches']);
      expect(out.sources.searched.find((s: { project_id: string }) => s.project_id === REMOTE_PROJECT_ID)).toMatchObject({ search: 'keyword', meaning: { status: 'skipped' } });
      expect(out.note).toContain('remote-project: meaning skipped');
      for (const row of out.results) expect(Object.keys(row)).not.toContain('scoring_breakdown');
      const returnedRemote = out.results.find((row: { project_id: string }) => row.project_id === REMOTE_PROJECT_ID).entry_id as string;
      expect(out.results.map((row: { entry_id: string }) => row.entry_id)).toEqual([LOCAL.high, returnedRemote]);
      const cutRemote = [REMOTE.first, REMOTE.second].find(id => id !== returnedRemote)!;
      const ledger = (db: Database) => db.query<{
        entry_id: string; injection_type: string; carrier_message_id: string | null;
        observed_revision: string | null; carrier_saved: number | null;
      }, [string]>(`SELECT se.entry_id, il.injection_type, il.carrier_message_id, il.observed_revision, il.carrier_saved
        FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
        WHERE il.session_id = ? ORDER BY il.id`).all(TOOL_CONTEXT.sessionID);
      const effect = (db: Database, id: string) => db.query<{ access_count: number; storage_strength: number }, [string]>(
        'SELECT access_count, storage_strength FROM state_entries WHERE entry_id = ?').get(id)!;
      expect(ledger(fx.db)).toEqual([{
        entry_id: LOCAL.high, injection_type: 'mode3_retrieval', carrier_message_id: TOOL_CONTEXT.messageID,
        observed_revision: computeObservedRevision(HIGH_CONTENT, 'verified', null), carrier_saved: 1,
      }]);
      // CP-stm-090 A-W1: the delivery is logged; no family bumps access_count or storage_strength.
      expect(effect(fx.db, LOCAL.high)).toEqual({ access_count: 0, storage_strength: 1 });
      for (const id of [LOCAL.mid, LOCAL.low]) expect(effect(fx.db, id)).toEqual({ access_count: 0, storage_strength: 1 });
      expect(ledger(remoteDb)).toEqual([{
        entry_id: returnedRemote, injection_type: 'mode3_retrieval', carrier_message_id: null,
        observed_revision: null, carrier_saved: null,
      }]);
      // CP-stm-090 A-W1: the remote delivery is logged (ledger above); its counters do not move.
      expect(effect(remoteDb, returnedRemote)).toEqual({ access_count: 0, storage_strength: 1 });
      for (const id of [cutRemote, ...REMOTE.fillers]) expect(effect(remoteDb, id)).toEqual({ access_count: 0, storage_strength: 1 });
    } finally { fx.db.close(); }
  });
});
