/**
 * Tests for OpenCode tool registration (§2.5).
 * Verifies that createOpenCodeTools returns proper tool definitions
 * matching OpenCode's ToolDefinition shape.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import type { ToolRegistrationDeps } from '../../src/plugin/tools.js';
import { initializePlugin, shutdownPlugin } from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { SessionManager } from '../../src/plugin/session.js';

// ─── Helpers ────────────────────────────────────────────────

function createTempDir(suffix: string): string {
  const dir = join(tmpdir(), `sams-tools-test-${suffix}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function removeTempDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ─── Tool Registration Tests ────────────────────────────────

describe('createOpenCodeTools', () => {
  let tempDir: string;
  let state: SAMSPluginState | null = null;

  beforeEach(() => {
    tempDir = createTempDir('tools');
    state = initializePlugin({
      projectPath: tempDir,
      embeddingProvider: new MockEmbeddingProvider(),
    });
  });

  afterEach(() => {
    if (state) shutdownPlugin(state);
    state = null;
    if (tempDir) removeTempDir(tempDir);
  });

  function getDeps(): ToolRegistrationDeps {
    return {
      db: state!.db!,
      readDb: state!.readDb!,
      embeddingProvider: state!.embeddingProvider,
      sessionManager: state!.sessionManager,
      federationDb: state!.federationDb,
      projectPath: state!.projectPath,
      sessionDb: state!.sessionDb,
    };
  }

  test('returns all 13 expected tools', () => {
    const tools = createOpenCodeTools(getDeps());
    const toolNames = Object.keys(tools).sort();

    expect(toolNames).toEqual([
      'file_search',
      'sams_get_state',
      'sams_merge',
      'sams_rate_retrieval',
      'sams_search',
      'sams_sql',
      'sams_supersede',
      'sams_update',
      'sams_write',
      'session_info',
      'session_list',
      'session_read',
      'session_search',
    ]);
  });

  test('does NOT include sams_get_context (MCP Bridge only)', () => {
    const tools = createOpenCodeTools(getDeps());
    expect(tools.sams_get_context).toBeUndefined();
  });

  test('each tool has description, args, and execute', () => {
    const tools = createOpenCodeTools(getDeps());

    for (const [name, tool] of Object.entries(tools)) {
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.args).toBeDefined();
      expect(typeof tool.args).toBe('object');
      expect(typeof tool.execute).toBe('function');
    }
  });

  test('tool execute returns string (JSON)', async () => {
    const tools = createOpenCodeTools(getDeps());

    // Test sams_get_state with a non-existent ID (should still return valid JSON)
    const mockCtx = {
      sessionID: 'test-session-001',
      messageID: 'msg-001',
      agent: 'test-agent',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    };

    const result = await tools.sams_get_state.execute(
      { entry_ids: ['nonexistent'] },
      mockCtx as any,
    );

    expect(typeof result).toBe('string');
    const parsed = JSON.parse(result);
    expect(parsed).toBeDefined();
  });

  // ─── Write Tool Args ──────────────────────────────────────

  test('sams_write has required type and content args', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_write.args;

    expect(args.type).toBeDefined();
    expect(args.content).toBeDefined();
    // Optional args
    expect(args.title).toBeDefined();
    expect(args.tags).toBeDefined();
    expect(args.confidence).toBeDefined();
    expect(args.on_behalf_of_session_id).toBeDefined();
  });

  test('sams_update has required entry_id and version args', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_update.args;

    expect(args.entry_id).toBeDefined();
    expect(args.version).toBeDefined();
  });

  test('sams_supersede has required entry_id, new_content, reason args', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_supersede.args;

    expect(args.entry_id).toBeDefined();
    expect(args.new_content).toBeDefined();
    expect(args.reason).toBeDefined();
  });

  // ─── Read Tool Args ───────────────────────────────────────

  test('sams_search has optional query (query-optional mode)', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_search.args;

    expect(args.query).toBeDefined();
    // All other filters are also optional
    expect(args.type).toBeDefined();
    expect(args.section).toBeDefined();
    expect(args.tags).toBeDefined();
  });

  test('file_search has required query', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.file_search.args;

    expect(args.query).toBeDefined();
  });

  // ─── Session Tool Args ────────────────────────────────────

  test('session_list has optional limit/from_date/to_date', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_list.args;

    expect(args.limit).toBeDefined();
    expect(args.from_date).toBeDefined();
    expect(args.to_date).toBeDefined();
  });

  test('session_read has required session_id', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_read.args;

    expect(args.session_id).toBeDefined();
  });

  test('session_search has required query', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_search.args;

    expect(args.query).toBeDefined();
  });

  test('session_info has required session_id', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_info.args;

    expect(args.session_id).toBeDefined();
  });

  // ─── Session tools degrade gracefully without sessionDb ───

  test('session tools return error when sessionDb is null', async () => {
    const deps = getDeps();
    deps.sessionDb = null;
    const tools = createOpenCodeTools(deps);

    const mockCtx = {
      sessionID: 'test-session-001',
      messageID: 'msg-001',
      agent: 'test-agent',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    };

    const listResult = await tools.session_list.execute({}, mockCtx as any);
    expect(JSON.parse(listResult)).toEqual({ error: 'Session database not found' });

    const readResult = await tools.session_read.execute(
      { session_id: 'test' },
      mockCtx as any,
    );
    expect(JSON.parse(readResult)).toEqual({ error: 'Session database not found' });

    const searchResult = await tools.session_search.execute(
      { query: 'test' },
      mockCtx as any,
    );
    expect(JSON.parse(searchResult)).toEqual({ error: 'Session database not found' });

    const infoResult = await tools.session_info.execute(
      { session_id: 'test' },
      mockCtx as any,
    );
    expect(JSON.parse(infoResult)).toEqual({ error: 'Session database not found' });
  });
});

// ─── samsPlugin Integration Tests ───────────────────────────

describe('samsPlugin', () => {
  let tempDir: string;

  afterEach(() => {
    shutdownPlugin();
    if (tempDir) removeTempDir(tempDir);
  });

  test('samsPlugin returns hooks with tool map', async () => {
    tempDir = createTempDir('plugin-fn');
    const { samsPlugin } = await import('../../src/plugin/index.js');

    const hooks = await samsPlugin({
      client: null as unknown,
      project: null as unknown,
      directory: tempDir,
      worktree: tempDir,
      serverUrl: new URL('http://localhost:3000'),
      $: null as unknown,
    });

    expect(hooks.tool).toBeDefined();
    const toolMap = hooks.tool as Record<string, unknown>;
    expect(Object.keys(toolMap).length).toBe(13);
    expect(toolMap.sams_write).toBeDefined();
    expect(toolMap.sams_search).toBeDefined();
    expect(toolMap.session_list).toBeDefined();
    expect(toolMap.file_search).toBeDefined();
  });

  test('samsPlugin returns lifecycle hooks', async () => {
    tempDir = createTempDir('plugin-hooks');
    const { samsPlugin } = await import('../../src/plugin/index.js');

    const hooks = await samsPlugin({
      client: null as unknown,
      project: null as unknown,
      directory: tempDir,
      worktree: tempDir,
      serverUrl: new URL('http://localhost:3000'),
      $: null as unknown,
    });

    expect(hooks['experimental.chat.system.transform']).toBeDefined();
    expect(hooks['experimental.chat.messages.transform']).toBeDefined();
    expect(hooks['event']).toBeDefined();
    expect(hooks['tool.execute.after']).toBeDefined();
  });
});
