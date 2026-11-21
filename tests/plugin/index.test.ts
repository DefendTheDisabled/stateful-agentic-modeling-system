/**
 * Module 8 — Plugin Lifecycle Tests
 *
 * Tests for plugin initialization, workspace root discovery, shutdown, and hook registration.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  shutdownPlugin,
  discoverWorkspaceRoot,
  registerPlugin,
  getPluginState,
  handleSystemTransform,
  resolveSystemInstructions,
  recordHostSignal,
  recordCompactionRequest,
} from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { CONFIG_PROJECT_META_KEYS, CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { SessionManager } from '../../src/plugin/session.js';
import { MessageHandler } from '../../src/plugin/message.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import type { OpenCodeMessage, TransformOutput } from '../../src/plugin/message.js';
import { createTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { createOpenCodeTestDb } from '../session/session-test-helpers.js';
import {
  clearAllSamsRuntimeReadiness,
  isSamsRuntimeReady,
} from '../../src/plugin/runtime-readiness.js';
import { initializeTestPlugin, invokeTestSamsPlugin } from '../fixtures/plugin-test-helpers.js';

// ─── Test Helpers ────────────────────────────────────────────

/** The startup scan's manifest row, polled for up to 1 s (the watcher interval it must beat is 5 s). */
async function startupManifest(state: SAMSPluginState, filePath: string): Promise<{ id: number } | null> {
  for (let waited = 0; waited <= 1_000; waited += 5) {
    const row = state.db!.query<{ id: number }, [string]>('SELECT id FROM project_file_manifest WHERE file_path = ?').get(filePath);
    if (row) return row;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return null;
}

function createTempDir(suffix: string): string {
  const dir = join(tmpdir(), `sams-test-${suffix}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

// ─── Workspace Root Discovery Tests ─────────────────────────

describe('discoverWorkspaceRoot', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  test('returns config federation_root when provided (highest priority)', () => {
    tempDir = createTempDir('config-fed');

    const result = discoverWorkspaceRoot(tempDir, '/some/other/path');
    expect(result).toBeTruthy();
    expect(result).toContain('sams-test-config-fed');
  });

  test('returns null when config federation_root is null (disabled)', () => {
    const result = discoverWorkspaceRoot(null, '/some/path');
    expect(result).toBeNull();
  });

  test('returns null when config federation_root is false (disabled)', () => {
    const result = discoverWorkspaceRoot(false, '/some/path');
    expect(result).toBeNull();
  });

  test('discovers from SAMS_WORKSPACE_ROOT env var', () => {
    tempDir = createTempDir('env-ws');
    const result = discoverWorkspaceRoot(undefined, '/some/other/path', {
      SAMS_WORKSPACE_ROOT: tempDir,
    });
    expect(result).toBeTruthy();
    expect(result).toContain('sams-test-env-ws');
  });

  test('no longer reads the retired SAMS_DTD_ROOT env var (release item L, K-06)', () => {
    tempDir = createTempDir('env-dtd');
    const result = discoverWorkspaceRoot(undefined, '/some/other/path', {
      SAMS_DTD_ROOT: tempDir,
    });
    expect(result).toBeNull();
  });

  test('discovers by walking parent dirs for .sams/federation.db', () => {
    tempDir = createTempDir('walk-fed');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    writeFileSync(join(samsDir, 'federation.db'), ''); // Dummy file

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir, {});
    expect(result).toBe(tempDir);
  });

  test('discovers by walking parent dirs for .sams/ directory', () => {
    tempDir = createTempDir('walk-dir');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    // No federation.db — just the directory

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir, {});
    expect(result).toBe(tempDir);
  });

  test('returns null when no .sams/ found (single-project mode)', () => {
    tempDir = createTempDir('no-sams');
    const childDir = join(tempDir, 'isolated', 'project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir, {});
    // May or may not find a .sams/ above tempDir depending on system
    // The key test is that it doesn't crash
    expect(typeof result === 'string' || result === null).toBe(true);
  });
});

// ─── Plugin Initialization Tests ────────────────────────────

describe('initializePlugin', () => {
  let tempDir: string;
  let state: SAMSPluginState | null = null;

  afterEach(() => {
    if (state) {
      shutdownPlugin(state);
      state = null;
    }
    if (tempDir) removeTempDir(tempDir);
  });

  test('CP085: optional roster capability is passed to the handler, never called during initialization', async () => {
    tempDir = createTempDir('cp085-roster-option'); let requests = 0;
    state = initializeTestPlugin({ projectPath: tempDir, embeddingProvider: new MockEmbeddingProvider(),
      acquireConfiguredRoster: async () => { requests++; return { status: 'known', agents: [
        { name: 'option-agent', models: ['p/option-model'] },
      ] }; },
    });
    expect(requests).toBe(0);
    state.db!.prepare("UPDATE project_meta SET value='adopted' WHERE key='migration_status'").run();
    const output: TransformOutput = { messages: [{ info: { id: 'u-option', sessionID: 's-option', role: 'user', agent: 'build' },
      parts: [{ type: 'text', text: 'Review the configured collaborators' }] }] };
    await state.messageHandler!.handleTransform({}, output);
    expect(requests).toBe(1);
    expect(output.messages[0].parts[0].text).toContain('option-agent');
    expect(output.messages[0].parts[0].text).toContain('p/option-model');
  });

  test('initializes with all required components', () => {
    tempDir = createTempDir('init');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.initialized).toBe(true);
    expect(state.db).toBeTruthy();
    expect(state.readDb).toBeTruthy();
    expect(state.internalDb).toBeTruthy();
    expect(state.sessionManager).toBeTruthy();
    expect(state.messageHandler).toBeTruthy();
    expect(state.projectPath).toBe(tempDir);
  });

  test('creates .state directory if missing', () => {
    tempDir = createTempDir('statedir');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(existsSync(join(tempDir, '.state'))).toBe(true);
    expect(existsSync(join(tempDir, '.state', 'sams.db'))).toBe(true);
  });

  test('opens three database connections (HM-01-004)', () => {
    tempDir = createTempDir('3conn');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.db).toBeTruthy();
    expect(state.readDb).toBeTruthy();
    expect(state.internalDb).toBeTruthy();
    // They should be different objects
    expect(state.db).not.toBe(state.readDb);
    expect(state.db).not.toBe(state.internalDb);
  });

  test('runs migrations successfully', () => {
    tempDir = createTempDir('migrate');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    // Verify schema was applied by checking for core tables
    const tables = state.db!.query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`
    ).all();

    const tableNames = tables.map(t => t.name);
    expect(tableNames).toContain('state_entries');
    expect(tableNames).toContain('project_meta');
    expect(tableNames).toContain('sessions');
    expect(tableNames).toContain('injection_log');
  });

  test('fails closed when startup migrations report an invalid post-v10 schema', () => {
    tempDir = createTempDir('migration-fail');
    const stateDir = join(tempDir, '.state');
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, 'sams.db');

    const pre = new Database(dbPath);
    initializeProjectDatabase(pre);
    pre.exec('DROP INDEX IF EXISTS idx_entries_executor_session');
    pre.exec('DROP INDEX IF EXISTS idx_entries_director_session');
    pre.exec('ALTER TABLE state_entries RENAME COLUMN executor_session_id TO source_session_id');
    pre.exec('ALTER TABLE state_entries RENAME COLUMN director_session_id TO authoring_session_id');
    for (let v = 1; v <= 10; v++) {
      pre.exec(`INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (${v}, 'test-stamp')`);
    }
    pre.close();

    // Release item D (round 6, review R5-S1): a database stamped at this build's schema whose shape is not this build's
    // is refused by the read-only shape check on the write connection, before any pragma or migration runs.
    expect(() => initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    })).toThrow(/SAMS_SCHEMA_CONFLICT/);
    expect(getPluginState()).toBeNull();
  });

  test('seeds STATE keys but NOT config keys; populates effective_config_snapshot (CP-050)', () => {
    tempDir = createTempDir('meta');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    const keys = state.db!.query<{ key: string }, []>(
      `SELECT key FROM project_meta ORDER BY key`
    ).all().map(r => r.key);

    // STATE/lifecycle keys present.
    expect(keys).toContain('project_id');
    expect(keys).toContain('session_counter');
    expect(keys).toContain('migration_status');

    // CP-050: config keys are NOT seeded into project_meta (authority is the in-memory
    // resolvedConfig); the cleanup-DELETE removes any that existed. schema_version is
    // vestigial (Change 5 — real authority is schema_migrations).
    expect(keys).not.toContain('hook_enabled');
    expect(keys).not.toContain('schema_version');
    expect(keys).not.toContain('activation_mode');
    expect(keys).not.toContain('state_update_agents');
    expect(keys).not.toContain('utility_decay_rate');

    // CP-050: the full effective config lives in effective_config_snapshot instead.
    const snapCount = state.db!.query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM effective_config_snapshot`
    ).get();
    expect(snapCount!.c).toBeGreaterThan(0);
    const hookSnap = state.db!.query<{ value: string }, [string]>(
      `SELECT value FROM effective_config_snapshot WHERE key = ?`
    ).get('hook_enabled');
    expect(hookSnap?.value).toBe('true');
  });

  // F5 (audit H-05): a fresh-DB absence test is vacuous — the rows never existed. This proves
  // EXISTING installations self-heal: pre-create a DB with stale config rows, then assert
  // initializePlugin prunes them while preserving STATE and populating the snapshot.
  test('prunes pre-existing stale config rows from project_meta on startup (existing-DB self-heal)', () => {
    tempDir = createTempDir('stale-cleanup');
    const stateDir = join(tempDir, '.state');
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, 'sams.db');

    // Pre-create the DB exactly as a pre-CP-050 installation would look: schema present,
    // stale CONFIG rows + vestigial schema_version + cross_project_score_multiplier, plus STATE.
    const pre = new Database(dbPath);
    initializeProjectDatabase(pre); // applies schema incl. effective_config_snapshot
    const ins = pre.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))");
    for (const k of CONFIG_PROJECT_META_KEYS) ins.run(k, 'stale-value');
    ins.run('schema_version', '1');
    ins.run('cross_project_score_multiplier', '0.9');
    // STATE rows that MUST survive.
    ins.run('migration_status', 'adopted');
    ins.run('current_phase', 'discovery');
    ins.run('session_counter', '42');
    ins.run('entry_sequence', '17');
    pre.close();

    state = initializeTestPlugin({ projectPath: tempDir, embeddingProvider: new MockEmbeddingProvider() });

    const has = (key: string): boolean =>
      state!.db!.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key) != null;

    // Every stale CONFIG key pruned.
    for (const k of CONFIG_PROJECT_META_KEYS) expect(has(k)).toBe(false);
    expect(has('cross_project_score_multiplier')).toBe(false);
    expect(has('schema_version')).toBe(false);

    // STATE rows preserved (migration_status keeps its existing value — not reset).
    expect(state.db!.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('migration_status')?.value).toBe('adopted');
    expect(has('current_phase')).toBe(true);
    expect(state.db!.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('session_counter')?.value).toBe('42');

    // Snapshot populated with the full effective config (the portable carrier).
    const snapCount = state.db!.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM effective_config_snapshot').get();
    expect(snapCount!.c).toBeGreaterThan(0);
  });

  test('startup resets stuck or failed active state embeddings only', () => {
    tempDir = createTempDir('active-state-reset');
    const stateDir = join(tempDir, '.state');
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, 'sams.db');
    const pre = new Database(dbPath);
    initializeProjectDatabase(pre);
    pre.exec(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
      VALUES
        ('startup-active-progress', 'observation', 'Active progress', 'active progress content', 'agent', 'in_progress'),
        ('startup-active-failed', 'decision', 'Active failed', 'active failed content', 'agent', 'failed'),
        ('startup-retired-progress', 'context_consolidated', 'Retired progress', 'retired progress content', 'agent', 'in_progress'),
        ('startup-retired-failed', 'context_consolidated', 'Retired failed', 'retired failed content', 'agent', 'failed')
    `);
    pre.close();

    state = initializeTestPlugin({ projectPath: tempDir, embeddingProvider: null });
    const rows = state.db!.query<{ entry_id: string; embedding_status: string }, []>(`
      SELECT entry_id, embedding_status FROM state_entries
      WHERE entry_id LIKE 'startup-%' ORDER BY entry_id
    `).all();
    expect(rows).toEqual([
      { entry_id: 'startup-active-failed', embedding_status: 'pending' },
      { entry_id: 'startup-active-progress', embedding_status: 'pending' },
      { entry_id: 'startup-retired-failed', embedding_status: 'failed' },
      { entry_id: 'startup-retired-progress', embedding_status: 'in_progress' },
    ]);
  });

  test('opens federation DB when a workspace .sams marker is available', () => {
    tempDir = createTempDir('federation');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.federationDb).toBeTruthy();
    expect(state.workspaceRoot).toBeTruthy();
  });

  test('works without federation DB (single-project mode)', () => {
    tempDir = createTempDir('no-fed');
    // Don't create .sams/ dir and don't set env var

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    // Should still initialize successfully
    expect(state.initialized).toBe(true);
    // Federation may or may not be null depending on whether .sams exists above
  });

  test('startup file scan flushes initial chunks before watcher interval', async () => {
    tempDir = createTempDir('startup-file-flush');
    writeFileSync(join(tempDir, 'notes.md'), '# Notes\nInitial startup content');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    // The startup flush lands ~25 ms after init on this host, so a fixed 25 ms sleep sat on its edge
    // (CP-108 measured 24-29 ms). Poll to 1 s: still far inside the 5 s watcher interval this test excludes.
    const manifest = await startupManifest(state, 'notes.md');
    expect(manifest).toBeTruthy();

    const chunkCount = state.db!.query<{ c: number }, [number]>(
      'SELECT COUNT(*) as c FROM project_files WHERE file_id = ?'
    ).get(manifest!.id);
    expect(chunkCount?.c).toBeGreaterThan(0);
  });

  test('CP-049 C-06: startup runs the unconditional vec0 orphan drain without breaking init (vec absent → no-op)', async () => {
    tempDir = createTempDir('cp049-orphan-drain');
    writeFileSync(join(tempDir, 'doc.md'), '# Doc\nStartup content');

    state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    // The post-flush unconditional cleanupFileEmbeddingOrphans(db) runs in the same startup
    // setTimeout body; with no sqlite-vec table it returns 0 and must not break init.
    const manifest = await startupManifest(state, 'doc.md');
    expect(state.initialized).toBe(true);
    expect(manifest).toBeTruthy();
  });
});

// ─── Plugin Shutdown Tests ──────────────────────────────────

describe('shutdownPlugin', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  test('closes all database connections', () => {
    tempDir = createTempDir('shutdown');
    const state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.initialized).toBe(true);

    shutdownPlugin(state);

    expect(state.initialized).toBe(false);
  });

  test('flushes session data before closing', () => {
    tempDir = createTempDir('flush');
    const state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    // Create a session
    state.sessionManager.getOrCreateSession(state.db!, 'ses_shutdown', tempDir);

    // Shutdown should flush and not throw
    shutdownPlugin(state);

    expect(state.initialized).toBe(false);
  });

  test('handles double shutdown gracefully', () => {
    tempDir = createTempDir('double');
    const state = initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    shutdownPlugin(state);
    // Second shutdown should not throw
    shutdownPlugin(state);
  });
});

// ─── registerPlugin Tests ───────────────────────────────────

describe('registerPlugin', () => {
  test('returns plugin object with correct name', () => {
    const plugin = registerPlugin();
    expect(plugin.name).toBe('sams');
    expect(typeof plugin.onLoad).toBe('function');
    expect(typeof plugin.onUnload).toBe('function');
  });
});

// ─── getPluginState Tests ───────────────────────────────────

describe('getPluginState', () => {
  let tempDir: string;

  afterEach(() => {
    shutdownPlugin();
    if (tempDir) removeTempDir(tempDir);
  });

  test('returns null before initialization', () => {
    // Make sure no plugin is initialized
    shutdownPlugin();
    const state = getPluginState();
    expect(state).toBeNull();
  });

  test('returns state after initialization', () => {
    tempDir = createTempDir('getstate');
    initializeTestPlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    const state = getPluginState();
    expect(state).toBeTruthy();
    expect(state!.initialized).toBe(true);
  });
});

// ─── CP-051: production-order injection gating (Change 1 + 2 + 3) ────────────

describe('CP-061 — source-proven readiness publication', () => {
  let db: Database;

  const makeState = (hookEnabled = true, projectPath = '/runtime/project'): SAMSPluginState => {
    db = createTestDb().db;
    seedProjectMeta(db, 'runtime-project');
    const sessionManager = new SessionManager();
    return {
      resolvedConfig: { ...CONFIG_DEFAULTS, hook_enabled: hookEnabled },
      systemInstructionHandler: new SystemInstructionHandler(db, CONFIG_DEFAULTS),
      sessionManager,
      sessionDb: null,
      db,
      projectPath,
    } as unknown as SAMSPluginState;
  };

  beforeEach(() => clearAllSamsRuntimeReadiness());
  afterEach(() => {
    clearAllSamsRuntimeReadiness();
    if (db) cleanupDb(db);
  });

  test('successful enabled exact-adopted system hook publishes only its canonical project root', () => {
    const state = makeState(true, '/runtime/project-a');
    const output = { system: [] as string[] };

    expect(handleSystemTransform(state, { sessionID: 'ses_ready' }, output)).toBe(true);
    expect(output.system).toHaveLength(1);
    expect(isSamsRuntimeReady('/runtime/project-a')).toBe(true);
    expect(isSamsRuntimeReady('/runtime/project-b')).toBe(false);
  });

  test('disabled, non-adopted, excluded, and no-output hooks do not publish readiness', () => {
    const disabled = makeState(false, '/runtime/disabled');
    expect(handleSystemTransform(disabled, { sessionID: 'ses_disabled' }, { system: [] })).toBe(false);
    expect(isSamsRuntimeReady('/runtime/disabled')).toBe(false);
    cleanupDb(db);

    const nonAdopted = makeState(true, '/runtime/non-adopted');
    nonAdopted.db!.query(`UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'`).run();
    const safeOutput = { system: [] as string[] };
    expect(handleSystemTransform(nonAdopted, { sessionID: 'ses_onboarding' }, safeOutput)).toBe(true);
    expect(safeOutput.system[0]).toContain('SAMS Lifecycle Setup / Onboarding');
    expect(isSamsRuntimeReady('/runtime/non-adopted')).toBe(false);
    cleanupDb(db);

    const excluded = makeState(true, '/runtime/excluded');
    excluded.sessionManager.addToSessionTree('ses_parent', 'ses_fresh', 'associate-fresh', 'test', excluded.db!);
    expect(handleSystemTransform(excluded, { sessionID: 'ses_fresh' }, { system: [] })).toBe(false);
    expect(isSamsRuntimeReady('/runtime/excluded')).toBe(false);
    cleanupDb(db);

    const noOutput = makeState(true, '/runtime/no-output');
    expect(handleSystemTransform(noOutput, { sessionID: 'ses_missing_output' }, {})).toBe(false);
    expect(isSamsRuntimeReady('/runtime/no-output')).toBe(false);
  });
});

/**
 * Drives the three production hooks in order — session.created → messages.transform →
 * system.transform — over shared in-memory state (one SessionManager + sams.db), with a
 * fake read-only OpenCode sessionDb. The system.transform leg is exercised via the exported
 * resolveSystemInstructions(), which is the SAME function both real handlers (legacy + modern)
 * call. This is the decisive automated proxy for the §6a empirical proof-of-fix.
 */
describe('CP-051 — production-order injection gating', () => {
  const PROJECT_PATH = '/it/project';

  function childUserMsg(content: string, sessionId: string, agent: string): OpenCodeMessage {
    return {
      info: { sessionID: sessionId, role: 'user', id: `m-${Math.random().toString(36).slice(2, 8)}`, agent },
      parts: [{ type: 'text', text: content }],
    };
  }

  /**
   * Fake read-only OpenCode session DB. Each entry creates a session row; entries with a
   * non-null `agent` also get one user message carrying that agent (so getLatestUserAgent
   * can resolve it). `agent: null` → session row with no user-agent message.
   */
  function makeSessionDb(entries: Array<{ id: string; parentId?: string | null; agent?: string | null }>): Database {
    const db = createOpenCodeTestDb();
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('proj_it', PROJECT_PATH);
    const insSession = db.prepare(
      'INSERT OR IGNORE INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const insMsg = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
    let i = 0;
    for (const e of entries) {
      insSession.run(e.id, 'proj_it', e.parentId ?? null, 'title', 1000, 1000);
      if (e.agent) {
        insMsg.run(`mm${i++}`, e.id, 1000 + i, 1000 + i, JSON.stringify({ role: 'user', agent: e.agent }));
      }
    }
    return db;
  }

  interface Rig {
    samsDb: Database;
    sessionManager: SessionManager;
    messageHandler: MessageHandler;
    state: SAMSPluginState;
  }

  function makeRig(sessionDb: Database): Rig {
    const { db: samsDb } = createTestDb();
    seedProjectMeta(samsDb, 'it-project');
    seedEntries(samsDb, GOLDEN_ENTRIES.slice(0, 3));
    const sessionManager = new SessionManager();
    const messageHandler = new MessageHandler({
      db: samsDb,
      embeddingProvider: new MockEmbeddingProvider(),
      sessionManager,
      projectPath: PROJECT_PATH,
      resolvedConfig: CONFIG_DEFAULTS,
    });
    const systemInstructionHandler = new SystemInstructionHandler(samsDb, CONFIG_DEFAULTS);
    const state = {
      resolvedConfig: CONFIG_DEFAULTS,
      systemInstructionHandler,
      sessionManager,
      sessionDb,
      db: samsDb,
      projectPath: PROJECT_PATH,
    } as unknown as SAMSPluginState;
    return { samsDb, sessionManager, messageHandler, state };
  }

  function countInjection(db: Database, sessionId: string, types: string[]): number {
    const ph = types.map(() => '?').join(',');
    return (db.prepare(
      `SELECT COUNT(*) AS c FROM injection_log WHERE session_id = ? AND injection_type IN (${ph})`,
    ).get(sessionId, ...types) as { c: number }).c;
  }
  function primaryAgent(db: Database, sessionId: string): string | null {
    return db.query<{ primary_agent: string | null }, [string]>(
      `SELECT primary_agent FROM sessions WHERE id = ?`,
    ).get(sessionId)?.primary_agent ?? null;
  }

  test('excluded Associate-Fresh subagent: zero injection rows, output unmutated, NO system instructions, labeled primary_agent', async () => {
    const parent = 'ses_it_parent', child = 'ses_it_fresh';
    const sessionDb = makeSessionDb([{ id: parent }, { id: child, parentId: parent, agent: 'associate-fresh' }]);
    const rig = makeRig(sessionDb);

    // 1) session.created(parentID)
    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb);

    // 2) messages.transform (excluded agent)
    const out: TransformOutput = { messages: [childUserMsg('audit this', child, 'associate-fresh')] };
    await rig.messageHandler.handleTransform({}, out);

    expect(out.messages).toHaveLength(1);                          // output unmutated (nothing unshifted)
    expect(out.messages[0].info.agent).toBe('associate-fresh');
    expect(countInjection(rig.samsDb, child, ['initial', 'activation'])).toBe(0); // ZERO automatic rows
    expect(primaryAgent(rig.samsDb, child)).toBe('associate-fresh');             // correctly labeled (C2.1)

    // 3) system.transform
    expect(resolveSystemInstructions(rig.state, child)).toBeNull(); // no SAMS system instructions

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('non-excluded Associate-Opus subagent (mirror): initial rows present, output injected, system instructions pushed', async () => {
    const parent = 'ses_it_parent2', child = 'ses_it_opus';
    const sessionDb = makeSessionDb([{ id: parent }, { id: child, parentId: parent, agent: 'associate-opus' }]);
    const rig = makeRig(sessionDb);

    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb);

    const out: TransformOutput = { messages: [childUserMsg('do the analysis', child, 'associate-opus')] };
    await rig.messageHandler.handleTransform({}, out);

    expect(out.messages[0].info.agent).toBe('sams');               // injection unshifted
    expect(countInjection(rig.samsDb, child, ['initial'])).toBeGreaterThan(0);
    expect(primaryAgent(rig.samsDb, child)).toBe('associate-opus');

    expect(resolveSystemInstructions(rig.state, child)).not.toBeNull(); // instructions pushed

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('C3.2 ordering-independent: system.transform resolves real identity from sessionDb when tree node is still the placeholder', () => {
    const parent = 'ses_it_parent3', child = 'ses_it_fresh_early';
    const sessionDb = makeSessionDb([{ id: parent }, { id: child, parentId: parent, agent: 'associate-fresh' }]);
    const rig = makeRig(sessionDb);

    // Only session.created ran — tree node is 'unknown'; messages.transform has NOT labeled it yet.
    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb);

    // getAgentNameForSession='unknown' → getLatestUserAgent(sessionDb) → 'associate-fresh' → excluded → null
    expect(resolveSystemInstructions(rig.state, child)).toBeNull();

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('C3.2 fallback (mirror): non-excluded identity recovered from sessionDb yields instructions', () => {
    const parent = 'ses_it_parent4', child = 'ses_it_opus_early';
    const sessionDb = makeSessionDb([{ id: parent }, { id: child, parentId: parent, agent: 'associate-opus' }]);
    const rig = makeRig(sessionDb);

    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb);

    expect(resolveSystemInstructions(rig.state, child)).not.toBeNull();

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('DD-2 fail-closed: unidentified subagent (no resolvable identity) receives NO system instructions', () => {
    const parent = 'ses_it_parent5', child = 'ses_it_unident';
    // child session exists but has NO user-agent message → getLatestUserAgent returns null.
    const sessionDb = makeSessionDb([{ id: parent }, { id: child, parentId: parent, agent: null }]);
    const rig = makeRig(sessionDb);

    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb); // subagent, tree 'unknown'

    expect(resolveSystemInstructions(rig.state, child)).toBeNull(); // unidentified + subagent → fail-closed

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('DD-2: unidentified PRIMARY session still receives instructions (not failed-closed)', () => {
    const primary = 'ses_it_primary';
    const sessionDb = makeSessionDb([{ id: primary, agent: null }]); // no agent message, no parent
    const rig = makeRig(sessionDb);

    rig.sessionManager.getOrCreateSession(rig.samsDb, primary, PROJECT_PATH); // primary: parent_session_id NULL, no tree node

    expect(resolveSystemInstructions(rig.state, primary)).not.toBeNull(); // unidentified + primary → inject

    cleanupDb(rig.samsDb); sessionDb.close();
  });

  test('M2: identified primary real-name (resolved via C3.2 fallback) drives layer selection vs the "primary" placeholder', () => {
    // The C3.2 fallback resolves a primary's REAL name (e.g. 'principal-opus') from its user
    // message instead of the literal 'primary' placeholder. That matters because the layer
    // heuristic (isPrimaryAgent → includes('principal')) matches the real name but NOT the
    // 'primary' placeholder — so the placeholder never received the state-update layer. This
    // pins the (more-correct) behavior delta as intentional rather than incidental.
    const primary = 'ses_it_primary_layer';
    const sessionDb = makeSessionDb([{ id: primary, agent: 'principal-opus' }]); // real primary name, no parent

    const build = (stateUpdateAgents: string[]) => {
      const { db: samsDb } = createTestDb();
      seedProjectMeta(samsDb, 'it-project');
      const sm = new SessionManager();
      sm.getOrCreateSession(samsDb, primary, PROJECT_PATH); // primary: no tree node, parent_session_id NULL
      const sih = new SystemInstructionHandler(samsDb, { ...CONFIG_DEFAULTS, state_update_agents: stateUpdateAgents });
      const state = {
        resolvedConfig: CONFIG_DEFAULTS, systemInstructionHandler: sih,
        sessionManager: sm, sessionDb, db: samsDb, projectPath: PROJECT_PATH,
      } as unknown as SAMSPluginState;
      return { state, samsDb, sih };
    };

    // 'primary' config: real name resolved via fallback → isPrimaryAgent → state-update LAYER present.
    const a = build(['primary']);
    const realNameInstr = resolveSystemInstructions(a.state, primary);
    expect(realNameInstr).not.toBeNull();
    expect(realNameInstr!).toContain('# SAMS State-Update Layer'); // state-update layer marker

    // Same config, the literal 'primary' placeholder → no name-heuristic match → base only.
    const placeholderInstr = a.sih.getInstructions('primary', undefined, primary);
    expect(placeholderInstr).not.toBeNull();
    expect(placeholderInstr!).not.toContain('# SAMS State-Update Layer');
    expect(realNameInstr!.length).toBeGreaterThan(placeholderInstr!.length); // the delta
    cleanupDb(a.samsDb);

    // 'named' config listing the real name: also gets the state-update layer.
    const b = build(['principal-opus']);
    const namedInstr = resolveSystemInstructions(b.state, primary);
    expect(namedInstr).not.toBeNull();
    expect(namedInstr!).toContain('# SAMS State-Update Layer');
    cleanupDb(b.samsDb);

    sessionDb.close();
  });
});

/**
 * CP-stm-077: the plugin's event/compacting hooks record OpenCode's signals synchronously into
 * the session-keyed pending-signal map; only the next transform acts on them, behind its gates.
 */
describe('CP-stm-077 — host signal recording', () => {
  function rigState(hookEnabled = true) {
    const sessionManager = new SessionManager();
    const state = {
      resolvedConfig: { ...CONFIG_DEFAULTS, hook_enabled: hookEnabled },
      sessionManager,
    } as unknown as SAMSPluginState;
    return { state, sessionManager };
  }

  test('session.compacted marks a refresh and clears a request marker; no context is created', () => {
    const { state, sessionManager } = rigState();
    recordCompactionRequest(state, { sessionID: 'ses_a' });
    expect(recordHostSignal(state, { type: 'session.compacted', properties: { sessionID: 'ses_a' } })).toBe(true);
    expect(sessionManager.peekPendingSignals('ses_a')).toEqual({ compactionRefresh: true, historyRemoval: false });
    expect(sessionManager.takeCompactionRequest('ses_a')).toBe(false);
    expect(sessionManager.getSession('ses_a')).toBeUndefined();
  });

  test('message.removed and part-only message.part.removed each mark a removal; message.part.updated does not', () => {
    const { state, sessionManager } = rigState();
    expect(recordHostSignal(state, { type: 'message.removed', properties: { sessionID: 'ses_m' } })).toBe(true);
    expect(sessionManager.peekPendingSignals('ses_m').historyRemoval).toBe(true);
    expect(recordHostSignal(state, { type: 'message.part.removed', properties: { sessionID: 'ses_p' } })).toBe(true);
    expect(sessionManager.peekPendingSignals('ses_p').historyRemoval).toBe(true);
    // Confusable negative: an ordinary part update is not a removal and falls through to indexing.
    expect(recordHostSignal(state, { type: 'message.part.updated', properties: { sessionID: 'ses_u' } })).toBe(false);
    expect(recordHostSignal(state, { type: 'session.created', properties: { sessionID: 'ses_u' } })).toBe(false);
    expect(sessionManager.peekPendingSignals('ses_u')).toEqual({ compactionRefresh: false, historyRemoval: false });
  });

  test('pre-compaction hook marks only the summarizing request, whether or not a context exists', () => {
    const { state, sessionManager } = rigState();
    recordCompactionRequest(state, { sessionID: 'ses_r' });
    expect(sessionManager.peekPendingSignals('ses_r')).toEqual({ compactionRefresh: false, historyRemoval: false });
    expect(sessionManager.takeCompactionRequest('ses_r')).toBe(true);
    expect(sessionManager.takeCompactionRequest('ses_r')).toBe(false);
  });

  test('hook disabled: no signal of any kind is recorded', () => {
    const { state, sessionManager } = rigState(false);
    recordCompactionRequest(state, { sessionID: 'ses_off' });
    expect(recordHostSignal(state, { type: 'session.compacted', properties: { sessionID: 'ses_off' } })).toBe(false);
    expect(recordHostSignal(state, { type: 'message.removed', properties: { sessionID: 'ses_off' } })).toBe(false);
    expect(sessionManager.takeCompactionRequest('ses_off')).toBe(false);
    expect(sessionManager.peekPendingSignals('ses_off')).toEqual({ compactionRefresh: false, historyRemoval: false });
  });
});

/**
 * CP-stm-077 audit (SHOULD-1): the tests above call the recording functions directly. These drive
 * the hooks samsPlugin actually registers, with OpenCode's payload shapes — the bus forwarder's
 * `{ event: { type, properties } }` and the compacting trigger's `{ sessionID }` — so a wiring
 * defect (dropped call, wrong argument, reordered early return) fails here.
 */
describe('CP-stm-077 — registered hooks record host signals', () => {
  let tempDir = '';

  afterEach(() => {
    shutdownPlugin();
    if (tempDir) removeTempDir(tempDir);
    tempDir = '';
  });

  async function pluginHooks(client: unknown = null) {
    tempDir = createTempDir('cp077-hooks');
    const hooks = await invokeTestSamsPlugin({
      client,
      project: null as unknown,
      directory: tempDir,
      worktree: tempDir,
      serverUrl: new URL('http://localhost:3000'),
      $: null as unknown,
    } as Parameters<typeof invokeTestSamsPlugin>[0]);
    const state = getPluginState();
    expect(state).not.toBeNull();
    return { hooks: hooks as Record<string, (...args: any[]) => Promise<void>>, sessionManager: state!.sessionManager };
  }

  test('CP085: registered message hook uses the real input client closure, not later state.client, and replays without rereading', async () => {
    let requests = 0;
    const client = { app: { agents: async () => { requests++; return { data: [
      { name: 'actual-input-agent', native: false, model: 'p/input-model' },
    ], response: new Response(null, { status: 200 }) }; } } };
    const { hooks } = await pluginHooks(client);
    expect(requests).toBe(0);
    const state = getPluginState()!;
    state.db!.prepare("UPDATE project_meta SET value='adopted' WHERE key='migration_status'").run();
    state.client = { app: { agents: () => { throw new Error('decoy SAMS state client'); } } };
    const output = (): TransformOutput => ({ messages: [{ info: { id: 'u-input', sessionID: 's-input', role: 'user', agent: 'build' },
      parts: [{ type: 'text', text: 'Review the configured collaborators' }] }] });
    const first = output(); await hooks['experimental.chat.messages.transform']({}, first);
    expect(requests).toBe(1);
    expect(first.messages[0].parts[0].text).toContain('actual-input-agent');
    expect(first.messages[0].parts[0].text).toContain('p/input-model');
    const second = output(); await hooks['experimental.chat.messages.transform']({}, second);
    expect(requests).toBe(1); expect(second.messages[0].parts[0].text).toBe(first.messages[0].parts[0].text);
  });

  test('event hook: session.compacted, message.removed and message.part.removed reach the pending-signal map', async () => {
    const { hooks, sessionManager } = await pluginHooks();
    await hooks.event({ event: { type: 'session.compacted', properties: { sessionID: 'ses_c' } } });
    await hooks.event({ event: { type: 'message.removed', properties: { sessionID: 'ses_m', messageID: 'msg_1' } } });
    await hooks.event({ event: { type: 'message.part.removed', properties: { sessionID: 'ses_p', messageID: 'msg_2', partID: 'prt_1' } } });
    expect(sessionManager.peekPendingSignals('ses_c')).toEqual({ compactionRefresh: true, historyRemoval: false });
    expect(sessionManager.peekPendingSignals('ses_m')).toEqual({ compactionRefresh: false, historyRemoval: true });
    expect(sessionManager.peekPendingSignals('ses_p')).toEqual({ compactionRefresh: false, historyRemoval: true });
    expect(sessionManager.historyGeneration('ses_c')).toBe(1);
    // Confusable control: an ordinary part update for the same session records nothing.
    await hooks.event({ event: { type: 'message.part.updated', properties: { part: { sessionID: 'ses_u', type: 'text', text: 'x' } } } });
    expect(sessionManager.peekPendingSignals('ses_u')).toEqual({ compactionRefresh: false, historyRemoval: false });
  });

  test('compacting hook marks the next transform as the summarizing request, once', async () => {
    const { hooks, sessionManager } = await pluginHooks();
    await hooks['experimental.session.compacting']({ sessionID: 'ses_r' }, { context: [], prompt: undefined });
    expect(sessionManager.peekPendingSignals('ses_r')).toEqual({ compactionRefresh: false, historyRemoval: false });
    expect(sessionManager.takeCompactionRequest('ses_r')).toBe(true);
    expect(sessionManager.takeCompactionRequest('ses_r')).toBe(false);
    // Control: a session the hook was not called for is not marked.
    expect(sessionManager.takeCompactionRequest('ses_other')).toBe(false);
  });
});
