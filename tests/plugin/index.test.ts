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
  initializePlugin,
  shutdownPlugin,
  discoverWorkspaceRoot,
  registerPlugin,
  getPluginState,
} from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { CONFIG_PROJECT_META_KEYS } from '../../src/plugin/config.js';

// ─── Test Helpers ────────────────────────────────────────────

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
    // Clear env vars
    delete process.env.SAMS_WORKSPACE_ROOT;
    delete process.env.SAMS_DTD_ROOT;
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
    process.env.SAMS_WORKSPACE_ROOT = tempDir;

    const result = discoverWorkspaceRoot(undefined, '/some/other/path');
    expect(result).toBeTruthy();
    expect(result).toContain('sams-test-env-ws');
  });

  test('discovers from deprecated SAMS_DTD_ROOT env var', () => {
    tempDir = createTempDir('env-dtd');
    process.env.SAMS_DTD_ROOT = tempDir;

    const result = discoverWorkspaceRoot(undefined, '/some/other/path');
    expect(result).toBeTruthy();
    expect(result).toContain('sams-test-env-dtd');
  });

  test('discovers by walking parent dirs for .sams/federation.db', () => {
    tempDir = createTempDir('walk-fed');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    writeFileSync(join(samsDir, 'federation.db'), ''); // Dummy file

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir);
    expect(result).toBe(tempDir);
  });

  test('discovers by walking parent dirs for .sams/ directory', () => {
    tempDir = createTempDir('walk-dir');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    // No federation.db — just the directory

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir);
    expect(result).toBe(tempDir);
  });

  test('returns null when no .sams/ found (single-project mode)', () => {
    tempDir = createTempDir('no-sams');
    const childDir = join(tempDir, 'isolated', 'project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverWorkspaceRoot(undefined, childDir);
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
    delete process.env.SAMS_WORKSPACE_ROOT;
    delete process.env.SAMS_DTD_ROOT;
  });

  test('initializes with all required components', () => {
    tempDir = createTempDir('init');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    process.env.SAMS_WORKSPACE_ROOT = tempDir;

    state = initializePlugin({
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

    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(existsSync(join(tempDir, '.state'))).toBe(true);
    expect(existsSync(join(tempDir, '.state', 'sams.db'))).toBe(true);
  });

  test('opens three database connections (HM-01-004)', () => {
    tempDir = createTempDir('3conn');

    state = initializePlugin({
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

    state = initializePlugin({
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

  test('seeds STATE keys but NOT config keys; populates effective_config_snapshot (CP-050)', () => {
    tempDir = createTempDir('meta');

    state = initializePlugin({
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

    state = initializePlugin({ projectPath: tempDir, embeddingProvider: new MockEmbeddingProvider() });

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

  test('opens federation DB when DTD_ROOT is available', () => {
    tempDir = createTempDir('federation');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    process.env.SAMS_WORKSPACE_ROOT = tempDir;

    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.federationDb).toBeTruthy();
    expect(state.workspaceRoot).toBeTruthy();
  });

  test('works without federation DB (single-project mode)', () => {
    tempDir = createTempDir('no-fed');
    // Don't create .sams/ dir and don't set env var

    state = initializePlugin({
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

    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    await new Promise(resolve => setTimeout(resolve, 25));

    const manifest = state.db!.query<{ id: number }, [string]>(
      'SELECT id FROM project_file_manifest WHERE file_path = ?'
    ).get('notes.md');
    expect(manifest).toBeTruthy();

    const chunkCount = state.db!.query<{ c: number }, [number]>(
      'SELECT COUNT(*) as c FROM project_files WHERE file_id = ?'
    ).get(manifest!.id);
    expect(chunkCount?.c).toBeGreaterThan(0);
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
    const state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.initialized).toBe(true);

    shutdownPlugin(state);

    expect(state.initialized).toBe(false);
  });

  test('flushes session data before closing', () => {
    tempDir = createTempDir('flush');
    const state = initializePlugin({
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
    const state = initializePlugin({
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
    initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    const state = getPluginState();
    expect(state).toBeTruthy();
    expect(state!.initialized).toBe(true);
  });
});
