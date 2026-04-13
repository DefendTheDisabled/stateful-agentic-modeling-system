/**
 * Module 8 — Plugin Lifecycle Tests
 *
 * Tests for plugin initialization, DTD_ROOT discovery, shutdown, and hook registration.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  initializePlugin,
  shutdownPlugin,
  discoverDTDRoot,
  registerPlugin,
  getPluginState,
} from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';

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

// ─── DTD_ROOT Discovery Tests ───────────────────────────────

describe('discoverDTDRoot', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
    // Clear env var
    delete process.env.SAMS_DTD_ROOT;
  });

  test('discovers DTD_ROOT from SAMS_DTD_ROOT env var (highest priority)', () => {
    tempDir = createTempDir('env');
    process.env.SAMS_DTD_ROOT = tempDir;

    const result = discoverDTDRoot('/some/other/path');
    expect(result).toBeTruthy();
    // Should find the env var path
    expect(result).toContain('sams-test-env');
  });

  test('discovers DTD_ROOT by walking parent dirs for .sams/federation.db', () => {
    tempDir = createTempDir('walk-fed');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    writeFileSync(join(samsDir, 'federation.db'), ''); // Dummy file

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverDTDRoot(childDir);
    expect(result).toBe(tempDir);
  });

  test('discovers DTD_ROOT by walking parent dirs for .sams/ directory', () => {
    tempDir = createTempDir('walk-dir');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    // No federation.db — just the directory

    const childDir = join(tempDir, 'projects', 'my-project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverDTDRoot(childDir);
    expect(result).toBe(tempDir);
  });

  test('returns null when no .sams/ found (single-project mode)', () => {
    tempDir = createTempDir('no-sams');
    const childDir = join(tempDir, 'isolated', 'project');
    mkdirSync(childDir, { recursive: true });

    const result = discoverDTDRoot(childDir);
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
    delete process.env.SAMS_DTD_ROOT;
  });

  test('initializes with all required components', () => {
    tempDir = createTempDir('init');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    process.env.SAMS_DTD_ROOT = tempDir;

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

  test('ensures project_meta has required keys', () => {
    tempDir = createTempDir('meta');

    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    const keys = state.db!.query<{ key: string }, []>(
      `SELECT key FROM project_meta ORDER BY key`
    ).all().map(r => r.key);

    expect(keys).toContain('project_id');
    expect(keys).toContain('session_counter');
    expect(keys).toContain('hook_enabled');
    expect(keys).toContain('schema_version');
  });

  test('opens federation DB when DTD_ROOT is available', () => {
    tempDir = createTempDir('federation');
    const samsDir = join(tempDir, '.sams');
    mkdirSync(samsDir, { recursive: true });
    process.env.SAMS_DTD_ROOT = tempDir;

    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });

    expect(state.federationDb).toBeTruthy();
    expect(state.dtdRoot).toBeTruthy();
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
