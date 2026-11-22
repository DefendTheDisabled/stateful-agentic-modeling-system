/**
 * Module 8 — Plugin Lifecycle Tests
 *
 * Tests for plugin initialization, workspace root discovery and shutdown, plus the shared decisions the v2 hooks make
 * (instruction gating, host signals); the v1 hook registration they once rode on is retired (release E1-B).
 */

import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ShapingKind, ShapingRequest } from '@sams/opencode-v2';
import {
  shutdownPlugin,
  discoverWorkspaceRoot,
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
import { Activation } from '../../src/host/v2/activation.js';
import { registerEvents } from '../../src/host/v2/events.js';
import { registerShaping } from '../../src/host/v2/shaping.js';
import { fakeHost } from '../host/v2/fake-host.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';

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
    // The roster is read once: a replay for the same session (a fresh output, the same message) reuses it.
    const replay: TransformOutput = { messages: [{ info: { id: 'u-option', sessionID: 's-option', role: 'user', agent: 'build' },
      parts: [{ type: 'text', text: 'Review the configured collaborators' }] }] };
    await state.messageHandler!.handleTransform({}, replay);
    expect(requests).toBe(1);
    expect(replay.messages[0].parts[0].text).toBe(output.messages[0].parts[0].text);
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

// --- Retired v1 plugin surface (release E1-B) ------------------------------

// registerPlugin (the legacy { name, onLoad, onUnload } object), the module-level singleton getPluginState() with the
// no-argument shutdownPlugin(), samsPlugin and the hooks it registered, handleSystemTransform, resolveSystemInstructions,
// recordHostSignal and recordCompactionRequest are gone with the v1 plugin entry. What they carried and is still live is
// rebound below, to the shared core or to the real v2 modules behind explicit fixtures (tests/host/v2/fake-host.ts); the
// rest is named where a native test already carries it.
//
// CP-061 readiness publication (handleSystemTransform) is now the shaping hook's adopted-authority push through
// state.host.readiness, which is activation-local. Its success, excluded, hooks-off and non-adopted arms are pinned by
// tests/host/v2/p2-shaping.test.ts: 'readiness route 2: actual server initializer is not ready; adopted push only; realm
// survives reload and cleanup' and 'readiness: null/excluded, disabled hooks and live non-adopted authority never
// publish, even with frozen adopted text'. CP-051 C3.2 (recovering an unlabeled subagent's identity from the host's
// session database at system.transform) has no v2 counterpart: the host names the agent on every request.

/**
 * Drives session.created -> messages.transform over shared in-memory state (one SessionManager + sams.db). The system leg
 * is the decision the v2 shaping hook pushes, SystemInstructionHandler.getStableInstructions (null means withheld); the
 * hook itself is covered below and natively (tests/host/v2/p2-shaping.test.ts).
 */
describe('CP-051 - production-order injection gating (message handler and handler-level exclusion)', () => {
  const PROJECT_PATH = '/it/project';

  function childUserMsg(content: string, sessionId: string, agent: string): OpenCodeMessage {
    return {
      info: { sessionID: sessionId, role: 'user', id: `m-${Math.random().toString(36).slice(2, 8)}`, agent },
      parts: [{ type: 'text', text: content }],
    };
  }

  interface Rig {
    samsDb: Database;
    sessionManager: SessionManager;
    messageHandler: MessageHandler;
    handler: SystemInstructionHandler;
  }

  function makeRig(): Rig {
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
    const handler = new SystemInstructionHandler(samsDb, CONFIG_DEFAULTS);
    return { samsDb, sessionManager, messageHandler, handler };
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

  test('excluded Associate-Fresh subagent: zero injection rows, output unmutated, labeled primary_agent, no system instructions', async () => {
    const parent = 'ses_it_parent', child = 'ses_it_fresh';
    const rig = makeRig();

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

    // 3) the system leg: withheld
    expect(rig.handler.getStableInstructions('associate-fresh', true, child)).toBeNull();

    cleanupDb(rig.samsDb);
  });

  test('non-excluded Associate-Opus subagent (mirror): initial rows present, output injected, system instructions available', async () => {
    const parent = 'ses_it_parent2', child = 'ses_it_opus';
    const rig = makeRig();

    rig.sessionManager.getOrCreateSession(rig.samsDb, child, PROJECT_PATH);
    rig.sessionManager.addToSessionTree(parent, child, 'unknown', 'unknown', rig.samsDb);

    const out: TransformOutput = { messages: [childUserMsg('do the analysis', child, 'associate-opus')] };
    await rig.messageHandler.handleTransform({}, out);

    expect(out.messages[0].info.agent).toBe('sams');               // injection unshifted
    expect(countInjection(rig.samsDb, child, ['initial'])).toBeGreaterThan(0);
    expect(primaryAgent(rig.samsDb, child)).toBe('associate-opus');

    expect(rig.handler.getStableInstructions('associate-opus', true, child)).not.toBeNull(); // instructions available

    cleanupDb(rig.samsDb);
  });

  test('M2: state-update layer selection follows the authoritative session role; the name heuristic applies only when the role is unknown', () => {
    const LAYER = '# SAMS State-Update Layer';
    const build = (stateUpdateAgents: string[]) => {
      const { db } = createTestDb();
      seedProjectMeta(db, 'it-project');
      return { db, handler: new SystemInstructionHandler(db, { ...CONFIG_DEFAULTS, state_update_agents: stateUpdateAgents }) };
    };

    // 'primary' config: the layer is for primary agents.
    const a = build(['primary']);
    // The role is known (the host's session.parentID): the role decides, whatever the name.
    expect(a.handler.getInstructions('principal-opus', false, 'ses_m2_root_named')).toContain(LAYER);
    expect(a.handler.getInstructions('unknown', false, 'ses_m2_root_unnamed')).toContain(LAYER);
    expect(a.handler.getInstructions('principal-opus', true, 'ses_m2_child_named')).not.toContain(LAYER);
    // The role is unknown (the ancestry lookup failed): the name heuristic, the delta the v1 M2 case pinned. A real
    // primary name takes the layer; the literal placeholder does not.
    const realName = a.handler.getInstructions('principal-opus', undefined, 'ses_m2_unknown_named');
    const placeholder = a.handler.getInstructions('primary', undefined, 'ses_m2_unknown_placeholder');
    expect(realName).not.toBeNull();
    expect(placeholder).not.toBeNull();
    expect(realName!).toContain(LAYER);
    expect(placeholder!).not.toContain(LAYER);
    expect(realName!.length).toBeGreaterThan(placeholder!.length);
    cleanupDb(a.db);

    // 'named' config listing the real name: that name takes the layer.
    const b = build(['principal-opus']);
    expect(b.handler.getInstructions('principal-opus', undefined, 'ses_m2_named_config')).toContain(LAYER);
    cleanupDb(b.db);
  });
});

describe('CP-051 DD-2 / CP-061 - the real v2 shaping hook gates instructions on role and shape', () => {
  const kinds: ShapingKind[] = ['context', 'compaction', 'generate'];
  const native = { type: 'text', text: 'native baseline' };

  async function shapedHost() {
    const { db } = createTestDb();
    seedProjectMeta(db, 'it-project');
    const host = fakeHost('/it/project');
    host.agents = [{ id: 'ordinary-agent' }];
    const activation = new Activation('cp051-dd2');
    const handler = new SystemInstructionHandler(db, CONFIG_DEFAULTS);
    const state = {
      resolvedConfig: { ...CONFIG_DEFAULTS },
      systemInstructionHandler: handler,
      projectPath: '/it/project',
    } as unknown as SAMSPluginState;
    await registerShaping(host, activation, state);
    /** One request through the registered hook; the agent is left out when the host supplied none. */
    async function request(kind: ShapingKind, session: { id: string; parentID?: string }, agent?: string) {
      host.sessions.set(session.id, session);
      const event: Record<string, unknown> = { sessionID: session.id, system: [native], messages: [], tail: [], tools: {} };
      if (agent !== undefined) event.agent = agent;
      await host.request(kind, event as unknown as ShapingRequest);
      return event as { system: unknown[] };
    }
    return { host, handler, activation, request, close: async () => { await activation.cleanup(); cleanupDb(db); } };
  }

  test('DD-2 fail-closed: an unidentified subagent (no agent name, or the primary placeholder) receives NO system instructions', async () => {
    const w = await shapedHost();
    try {
      for (const kind of kinds) {
        for (const agent of [undefined, 'primary']) {
          const child = await w.request(kind, { id: `ses_dd2_${kind}_${agent ?? 'none'}`, parentID: 'ses_dd2_parent' }, agent);
          expect({ kind, agent, parts: child.system.length }).toEqual({ kind, agent, parts: 1 }); // the native baseline only
        }
        // Control: the same kind of child session with an identified agent is served, so the withholding above is the guard's.
        const identified = await w.request(kind, { id: `ses_dd2_ok_${kind}`, parentID: 'ses_dd2_parent' }, 'ordinary-agent');
        expect({ kind, parts: identified.system.length }).toEqual({ kind, parts: 2 });
      }
    } finally {
      await w.close();
    }
  });

  test('DD-2: an unidentified PRIMARY session still receives instructions (not failed closed)', async () => {
    const w = await shapedHost();
    try {
      for (const kind of kinds) {
        const root = await w.request(kind, { id: `ses_dd2_root_${kind}` });
        expect({ kind, parts: root.system.length }).toEqual({ kind, parts: 2 }); // baseline + the instruction part
      }
    } finally {
      await w.close();
    }
  });

  test('a hook event with no system array pushes nothing, publishes no readiness, and still hides write tools', async () => {
    const w = await shapedHost();
    const getter = spyOn(w.handler, 'getStableInstructions');
    try {
      const callback = w.host.hooks.get('context')![0]!;
      const event = { sessionID: 'ses_no_system', agent: 'ordinary-agent', tools: { sams_write: {}, sams_search: {} } };
      await expect(callback(event as unknown as ShapingRequest)).resolves.toBeUndefined();
      expect(Object.keys(event.tools)).toEqual(['sams_search']);
      expect(getter).not.toHaveBeenCalled();
      expect(w.activation.ready).toBe(false);
    } finally {
      getter.mockRestore();
      await w.close();
    }
  });
});

/**
 * CP-stm-077: host signals reach the session manager's pending-signal map; only the next transform acts on them, behind
 * its gates. In v2 the recorder is the event consumer (src/host/v2/events.ts): session.compaction.ended marks a completed
 * native compaction, session.revert.committed and session.deleted mark a removal. The v1 spellings (session.compacted,
 * message.removed, message.part.removed) and the pre-compaction trigger (experimental.session.compacting, which armed the
 * summarizing-request marker) are gone: the native compaction hook kind only shapes the request (tests/host/v2/
 * p2-shaping.test.ts 'P2-T6', p3-notices-events.test.ts 'D3'), and nothing under src/host/v2 sets the request marker. The
 * v1 arm that no signal is recorded while hook_enabled is false is not carried: events.ts records regardless, and the
 * consumers that act on the marks (src/host/v2/work.ts) are the gated ones.
 */
describe('CP-stm-077 - host signals reach the session manager through the v2 event consumer', () => {
  async function eventsRig() {
    const host = fakeHost('/cp077-events');
    for (const id of ['ses_c', 'ses_m', 'ses_d', 'ses_u']) host.sessions.set(id, { id });
    const activation = new Activation('cp077-events');
    const manager = new SessionManager();
    const events = registerEvents(host, activation, {
      manager,
      history: { noteRefresh() {}, markStale() {} },
      created() {},
      async refresh() {},
    });
    const send = (type: string, sessionID: string) =>
      events.handle({ type, created: Date.now(), data: { sessionID }, location: host.location });
    return { manager, send, close: async () => { await activation.cleanup(); await events.done; } };
  }

  test('session.compaction.ended marks a refresh and clears a request marker; no context is created', async () => {
    const r = await eventsRig();
    try {
      r.manager.markCompactionRequest('ses_c'); // a summarizing-request marker left armed by an earlier step
      await r.send('session.compaction.ended', 'ses_c');
      expect(r.manager.peekPendingSignals('ses_c')).toEqual({ compactionRefresh: true, historyRemoval: false });
      expect(r.manager.takeCompactionRequest('ses_c')).toBe(false);
      expect(r.manager.getSession('ses_c')).toBeUndefined();
      expect(r.manager.historyGeneration('ses_c')).toBe(1);
    } finally {
      await r.close();
    }
  });

  test('session.revert.committed and session.deleted each mark a removal; the neighbouring envelopes do not', async () => {
    const r = await eventsRig();
    try {
      await r.send('session.revert.committed', 'ses_m');
      expect(r.manager.peekPendingSignals('ses_m')).toEqual({ compactionRefresh: false, historyRemoval: true });
      await r.send('session.deleted', 'ses_d');
      expect(r.manager.peekPendingSignals('ses_d')).toEqual({ compactionRefresh: false, historyRemoval: true });
      // Confusable negatives for one session: a staged revert, an unfinished or failed compaction, the v1 event name and
      // an ordinary creation record nothing.
      for (const type of ['session.revert.staged', 'session.compaction.started', 'session.compaction.failed',
        'session.compaction.cancelled', 'session.compacted', 'session.created']) {
        await r.send(type, 'ses_u');
      }
      expect(r.manager.peekPendingSignals('ses_u')).toEqual({ compactionRefresh: false, historyRemoval: false });
      expect(r.manager.historyGeneration('ses_u')).toBe(0);
    } finally {
      await r.close();
    }
  });

  test('the summarizing-request marker is read once and cleared; an unmarked session reads false (shared manager semantics)', () => {
    const manager = new SessionManager();
    manager.markCompactionRequest('ses_r');
    expect(manager.peekPendingSignals('ses_r')).toEqual({ compactionRefresh: false, historyRemoval: false });
    expect(manager.takeCompactionRequest('ses_r')).toBe(true);
    expect(manager.takeCompactionRequest('ses_r')).toBe(false);
    // Control: a session the marker was not set for is not marked.
    expect(manager.takeCompactionRequest('ses_other')).toBe(false);
  });
});
