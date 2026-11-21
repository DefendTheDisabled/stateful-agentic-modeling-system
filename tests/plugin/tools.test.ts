/**
 * Tests for OpenCode tool registration (§2.5) and execute() handler integration.
 *
 * Two test groups:
 *   1. createOpenCodeTools — registration shape, args presence, null-safety
 *   2. Tool Execute Integration — exercises actual execute() handlers to catch
 *      wiring bugs (the session_list bug class: wrong args to underlying functions)
 */

import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createOpenCodeTools, logMode3Retrievals } from '../../src/plugin/tools.js';
import type { ToolRegistrationDeps } from '../../src/plugin/tools.js';
import { shutdownPlugin } from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4, §2.3.5): healthy tool fixtures produce attributed vectors in one synthetic GPU space;
// planted vectors carry provenance (attestTestVectors). An unattributed vector is neither stored nor compared.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { ProvenanceMockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { SessionManager } from '../../src/plugin/session.js';
import { createTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  PROJECT_PATHS,
} from '../session/session-test-helpers.js';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { initializeTestPlugin, invokeTestSamsPlugin } from '../fixtures/plugin-test-helpers.js';
import type { SessionSearchParams } from '../../src/index.js';
import { hybridSearch } from '../../src/read/search.js';
import { SEARCH_RANKING_FAMILY } from '../../src/constants.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';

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
    state = initializeTestPlugin({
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
      resolvedConfig: state!.resolvedConfig, // CP-050 F1: resolvedConfig required
    };
  }

  test('T-01: sams_sql always registered; no separate sams_maintenance_sql tool (CP-052 fold)', () => {
    const tools = createOpenCodeTools(getDeps());
    const toolNames = Object.keys(tools).sort();

    expect(toolNames).toEqual([
      'file_search',
      'sams_adopt', // release item M (K-11)
      'sams_assessment', // CP-stm-126 C3
      'sams_citers',
      'sams_finding',
      'sams_get_state',
      'sams_links', // CP-stm-128 C9
      'sams_merge',
      'sams_rate_retrieval',
      'sams_search',
      'sams_sql',
      'sams_status',
      'sams_supersede',
      'sams_update',
      'sams_write',
      'session_info',
      'session_list',
      'session_read',
      'session_search',
    ]);
    expect(tools.sams_maintenance_sql).toBeUndefined();
  });

  test('T-01: sams_sql exposes maintenance args (mode incl. maintenance, max_rows, affected_entry_ids)', () => {
    const tools = createOpenCodeTools(getDeps());
    expect(tools.sams_sql).toBeDefined();
    expect(tools.sams_sql.args.mode).toBeDefined();
    expect(tools.sams_sql.args.max_rows).toBeDefined();
    expect(tools.sams_sql.args.affected_entry_ids).toBeDefined();
    expect(tools.sams_sql.args.reason).toBeDefined();
    expect(tools.sams_sql.args.write_tables).toBeDefined();
    expect(tools.sams_sql.description).toContain('rejects malformed non-scalar bind values');
    expect((tools.sams_sql.args.params as any).description).toContain('signed 64-bit bigint');
  });

  // CP-stm-075 C10 (T3): the tool-level description no longer restates the row cap or the
  // approval rule; those facts stay model-visible as literal text in the fields that govern them.
  test('CP-stm-075 C10: sams_sql description is exact and its fields keep the SQL limits', () => {
    const tools = createOpenCodeTools(getDeps());
    // Neutral register is checked first, so a second-person edit fails as a register defect
    // and the check stays live if the exact value below is later changed.
    expect(tools.sams_sql.description).not.toMatch(/\byou(?:r|rs)?\b/iu);
    expect(tools.sams_sql.description).toBe(
      "Execute governed SQL against SAMS databases. mode:'read' (default) runs one statement on a read-only connection to this project's database, another registered project's (project), or the federation database (target:'federation'); at most 1,000 rows are returned. There is no enforced time limit: a query over five seconds is noted afterwards only when debug logging is enabled. mode:'write' uses the primary connection with a table allowlist and rejects malformed non-scalar bind values before SQL. Ordinary project_meta writes use a closed single-key value UPDATE grammar, plus one exact insert-once migration_manifest exception; generic project_meta INSERT remains forbidden. Assessment rows (session_agents) are written with sams_assessment, not ordinary writes. mode:'maintenance' is the state-manager-only privileged recovery/correction path for this project: Class A content/derived/metadata edits are refused and redirected to sams_update/sams_supersede; Class B safe columns + recoverable tables are permitted (audited, before-images captured); Class C audit/identity/schema/FTS floors are refused.",
    );

    const args = tools.sams_sql.args as Record<string, { description?: string }>;
    expect(args.mode!.description).toBe(
      "Query mode: 'read' (default), 'write', or 'maintenance' (privileged recovery/correction — requires reason + write_tables)",
    );
    expect(args.write_tables!.description).toBe('Tables to allow writes (required for write AND maintenance modes)');
    expect(args.reason!.description).toBe('Audit reason (recommended for write mode; REQUIRED for maintenance mode)');
    expect(args.max_rows!.description).toBe('Maintenance mode only: maximum logical rows allowed; defaults to 1, hard-capped at 50');
    expect(args.target!.description).toBe("Query target: 'project' (default) or 'federation' (maintenance mode is project-only)");
  });

  // CP-stm-083: both selectors state exact project scope; the input field set stays unchanged.
  test('CP-stm-083: state/file project_ids descriptions state exact scope and the empty-list exception', () => {
    const tools = createOpenCodeTools(getDeps());
    const search = tools.sams_search.args as Record<string, { description?: string }>;
    expect(search.project_ids!.description).not.toMatch(/\byou(?:r|rs)?\b/iu);
    expect(search.project_ids!.description).toBe(
      'Search exactly these projects (names or UUIDs); this project only if named. An empty list searches this project only; ignored when cross_project is false.',
    );
    expect(Object.keys(tools.sams_search.args)).toEqual([
      'query', 'type', 'section', 'subject_type', 'subject_id', 'epistemic_status', 'include_archived',
      'since', 'max_results', 'offset', 'cross_project', 'project_group', 'project_ids', 'include_scoring', // CP-stm-099: offset
      'actor_type', 'actor_id', 'confidence_min', 'tags',
    ]);

    // Both tools use the same scope precedence.
    const files = tools.file_search.args as Record<string, { description?: string }>;
    expect(files.project_ids!.description).toBe(search.project_ids!.description);
  });

  test('does NOT include sams_get_context (its only representation is the MCP definition scaffold)', () => {
    // CP-070 C-05: sams_get_context is absent from OpenCode's callable tools. It exists solely in
    // the retained in-process definition scaffold; no MCP transport is implemented or deployed.
    const tools = createOpenCodeTools(getDeps());
    expect(tools.sams_get_context).toBeUndefined();
  });

  test('CP-070 B-02: the four write-tool type enums accept exactly the 8 active values', () => {
    const tools = createOpenCodeTools(getDeps());
    const ACTIVE = [
      'project_state', 'working_model', 'decision', 'constraint',
      'agent_state', 'todo', 'observation', 'guide',
    ];

    for (const name of ['sams_write', 'sams_update', 'sams_supersede', 'sams_merge']) {
      const schema = tools[name].args.type as z.ZodTypeAny;
      for (const value of ACTIVE) {
        expect(schema.safeParse(value).success).toBe(true);
      }
      // The retired physical compatibility value is not a supported write input.
      expect(schema.safeParse('context_consolidated').success).toBe(false);
      expect(schema.safeParse('not_a_type').success).toBe(false);
    }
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

  test("T-03/T-11: sams_sql mode:'maintenance' asks with session-scoped pattern + metadata before executing", async () => {
    const tools = createOpenCodeTools(getDeps());
    const askCalls: any[] = [];
    const mockCtx = {
      sessionID: 'test-maintenance-session',
      messageID: 'msg-maintenance',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async (input: any) => { askCalls.push(input); },
    };

    const result = await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['maintenance summary', 'test-maintenance-session'],
      write_tables: ['sessions'],
      reason: 'Verify interactive maintenance gate payload',
      max_rows: 1,
    }, mockCtx as any);

    expect(askCalls).toHaveLength(1);
    expect(askCalls[0].permission).toBe('sams_sql:maintenance');
    // T-11: session-scoped pattern in BOTH patterns and always (DD-2b)
    const expectedPattern = 'sams_sql:maintenance:test-maintenance-session';
    expect(askCalls[0].patterns).toEqual([expectedPattern]);
    expect(askCalls[0].always).toEqual([expectedPattern]);
    expect(askCalls[0].metadata.target_table).toBe('sessions');
    expect(askCalls[0].metadata.operation).toBe('UPDATE');
    expect(askCalls[0].metadata.expected_rows).toBe('1');
    expect(askCalls[0].metadata.reason).toBe('Verify interactive maintenance gate payload');
    expect(JSON.parse(result).row_count).toBe(1);
  });

  test("T-03: maintenance permission metadata serializes signed-int64 bigint without losing identity", async () => {
    const tools = createOpenCodeTools(getDeps());
    const askCalls: any[] = [];
    const mockCtx = {
      sessionID: 'test-maintenance-bigint',
      messageID: 'msg-maintenance-bigint',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async (input: any) => { askCalls.push(input); },
    };

    const result = await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: [9007199254740993n, 'test-maintenance-bigint'],
      write_tables: ['sessions'],
      reason: 'Verify bigint-safe permission metadata',
      max_rows: 1,
    }, mockCtx as any);

    expect(askCalls).toHaveLength(1);
    expect(JSON.parse(askCalls[0].metadata.params)).toEqual([
      { $sams_sql_param: 'bigint', decimal: '9007199254740993' },
      'test-maintenance-bigint',
    ]);
    expect(JSON.parse(result).row_count).toBe(1);
  });

  test('T-11: empty sessionID falls back to a per-op unique pattern (no cross-session over-grant)', async () => {
    const tools = createOpenCodeTools(getDeps());
    const askCalls: any[] = [];
    const mockCtx = {
      sessionID: '',
      messageID: 'msg-nosession',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async (input: any) => { askCalls.push(input); },
    };
    await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['x', 'no-such-session'],
      write_tables: ['sessions'],
      reason: 'empty session fallback',
      max_rows: 1,
    }, mockCtx as any);
    expect(askCalls).toHaveLength(1);
    // Fallback carries a per-op unique nonce (randomUUID) — NOT the bare session-scoped form
    expect(askCalls[0].patterns[0]).toMatch(/^sams_sql:maintenance:nosession:[0-9a-f-]{36}$/);
    expect(askCalls[0].always).toEqual(askCalls[0].patterns);

    // A second identical no-session op gets a DISTINCT fallback pattern (per-op unique → a TUI
    // "Always allow" cannot over-grant across operations when no session id is available).
    await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['x', 'no-such-session'],
      write_tables: ['sessions'],
      reason: 'empty session fallback 2',
      max_rows: 1,
    }, mockCtx as any);
    expect(askCalls).toHaveLength(2);
    expect(askCalls[1].patterns[0]).not.toBe(askCalls[0].patterns[0]);
  });

  test("T-03: sams_sql mode:'maintenance' rejection from ctx.ask prevents execution (no write/audit)", async () => {
    const deps = getDeps();
    const tools = createOpenCodeTools(deps);
    const mockCtx = {
      sessionID: 'test-maintenance-reject',
      messageID: 'msg-maintenance-reject',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => { throw new Error('permission rejected'); },
    };

    await expect(tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['should not write', 'test-maintenance-reject'],
      write_tables: ['sessions'],
      reason: 'Reject maintenance gate',
      max_rows: 1,
    }, mockCtx as any)).rejects.toThrow('permission rejected');

    // executeMaintenanceSQL never ran (ctx.ask threw first) → zero tool_write_log rows
    const auditRows = deps.db.query<{ c: number }, []>(
      `SELECT count(*) AS c FROM tool_write_log`,
    ).get()!.c;
    expect(auditRows).toBe(0);
  });

  test("T-03: sams_sql mode:'maintenance' missing reason / write_tables / federation refused before asking", async () => {
    const tools = createOpenCodeTools(getDeps());
    let askCalled = false;
    const mockCtx = {
      sessionID: 'test-maintenance-missing',
      messageID: 'msg-maintenance-missing',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => { askCalled = true; },
    };

    const r1 = await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['x', 'test-maintenance-missing'],
      write_tables: ['sessions'],
    }, mockCtx as any);
    expect(JSON.parse(r1).error).toContain('reason is required');

    const r2 = await tools.sams_sql.execute({
      mode: 'maintenance',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['x', 'test-maintenance-missing'],
      reason: 'no write_tables provided',
    }, mockCtx as any);
    expect(JSON.parse(r2).error).toContain('write_tables is required');

    const r3 = await tools.sams_sql.execute({
      mode: 'maintenance',
      target: 'federation',
      query: 'UPDATE sessions SET summary = ? WHERE id = ?',
      params: ['x', 'test-maintenance-missing'],
      write_tables: ['sessions'],
      reason: 'federation attempt',
    }, mockCtx as any);
    expect(JSON.parse(r3).error).toContain('federation');

    expect(askCalled).toBe(false); // none of the refusals reached ctx.ask
  });

  test("T-04: sams_sql mode:'read'/'write' do NOT call ctx.ask", async () => {
    const tools = createOpenCodeTools(getDeps());
    let askCalled = false;
    const mockCtx = {
      sessionID: 'test-ordinary-modes',
      messageID: 'msg-ordinary',
      agent: 'state-manager',
      directory: tempDir,
      worktree: tempDir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => { askCalled = true; },
    };
    await tools.sams_sql.execute({ mode: 'read', query: 'SELECT 1 AS one' }, mockCtx as any);
    await tools.sams_sql.execute({
      mode: 'write',
      query: "UPDATE project_meta SET value = 'x' WHERE key = 'no_such_key_cp052'",
      write_tables: ['project_meta'],
      reason: 'ordinary write must not prompt',
    }, mockCtx as any);
    expect(askCalled).toBe(false);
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
    expect(args.source_entry_id).toBeDefined();
    expect(args.migration_source).toBeDefined();
  });

  test('CP-065: host Zod-to-JSON-Schema path keeps migration_source generic and preserves nested keys', () => {
    const tools = createOpenCodeTools(getDeps());
    const schema = z.object(tools.sams_write.args as z.ZodRawShape);
    const jsonSchema = z.toJSONSchema(schema) as any;
    const migrationSchema = jsonSchema.properties.migration_source;

    expect(jsonSchema.required.sort()).toEqual(['content', 'type']);
    expect(migrationSchema.type).toBe('object');
    expect(migrationSchema.additionalProperties).not.toBe(false);
    expect(Object.keys(migrationSchema.properties ?? {})).toEqual([]);
    expect(migrationSchema.description).toContain('/state-migration');

    const nested = {
      file_path: 'project-state.md',
      heading_path: ['Heading'],
      line_range: [1, 2],
      migrated_at: '2026-07-18T12:00:00-06:00',
      migration_run_id: '11111111-1111-4111-8111-111111111111',
    };
    const parsed = schema.parse({ type: 'observation', content: 'schema survival', migration_source: nested });
    expect(parsed.migration_source).toEqual(nested);
  });

  test('CP-065: malformed OpenCode preflight performs zero session or database work', async () => {
    let touched = false;
    const poison = new Proxy({}, {
      get() {
        touched = true;
        throw new Error('database touched');
      },
    }) as Database;
    const sessionManager = {
      getOrCreateSession() {
        touched = true;
        throw new Error('session touched');
      },
    } as unknown as SessionManager;
    const tools = createOpenCodeTools({
      db: poison,
      readDb: poison,
      embeddingProvider: null,
      sessionManager,
      federationDb: null,
      projectPath: 'unused',
      sessionDb: null,
      resolvedConfig: CONFIG_DEFAULTS,
    });

    const result = await tools.sams_write.execute({
      type: 'observation',
      content: 'must not reach route work',
      migration_source: { file_path: 'missing-four-fields.md' },
    }, {
      sessionID: 'never-created',
      messageID: 'never-used',
      agent: 'state-manager',
      directory: 'unused',
      worktree: 'unused',
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    } as any);

    expect(JSON.parse(result).error).toContain("migration_source.heading_path");
    expect(touched).toBe(false);
  });

  test('sams_update has required entry_id and version args', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_update.args;

    expect(args.entry_id).toBeDefined();
    expect(args.version).toBeDefined();
    expect(args.type).toBeDefined();
  });

  test('sams_supersede has required entry_id, new_content, reason args', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.sams_supersede.args;

    expect(args.entry_id).toBeDefined();
    expect(args.new_content).toBeDefined();
    expect(args.reason).toBeDefined();
    expect(args.type).toBeDefined();
    expect(args.injection_priority).toBeDefined();
    expect(args.preserve_until).toBeDefined();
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

  test('session_read advertises required id and CP-069 filters with exact boundaries', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_read.args;

    expect(args.session_id).toBeDefined();
    expect(args.role).toBeDefined();
    expect(args.exclude_synthetic).toBeDefined();
    expect(args.exclude_textless_messages).toBeDefined();
    expect((args.role as any).safeParse('user').success).toBe(true);
    expect((args.role as any).safeParse('assistant').success).toBe(true);
    expect((args.role as any).safeParse(undefined).success).toBe(true);
    for (const invalid of [null, 'invalid', 1, ['user'], { role: 'user' }]) {
      expect((args.role as any).safeParse(invalid).success).toBe(false);
    }
    expect((args.exclude_textless_messages as any).description)
      .toContain('returned content has no text after applicable filtering');
    expect((args.exclude_synthetic as any).description).toContain('stored `synthetic` value is exactly true');
    expect((args.exclude_synthetic as any).description).toContain('the flag, not the examples, controls');
  });

  test('T-10: package-root type and host safeParse de-advertise context_window', () => {
    const tools = createOpenCodeTools(getDeps());
    const args = tools.session_search.args;

    expect(args.query).toBeDefined();
    expect(args.context_window).toBeUndefined();

    const retained: SessionSearchParams = {
      query: 'retained fields',
      session_id: SESSION_IDS.S1,
      limit: 3,
      project: 'all',
    };
    expect(retained).toEqual({
      query: 'retained fields',
      session_id: SESSION_IDS.S1,
      limit: 3,
      project: 'all',
    });

    // @ts-expect-error CP-069 deliberately removes this public TypeScript field.
    const staleTyped: SessionSearchParams = { query: 'stale field', context_window: 4 };
    expect((staleTyped as unknown as Record<string, unknown>).context_window).toBe(4);

    const hostSchema = z.object(args);
    const raw = { query: 'stale host extra', context_window: 4 };
    const parsed = hostSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw parsed.error;
    expect(parsed.data).toEqual({ query: 'stale host extra' });
    expect(Object.hasOwn(parsed.data, 'context_window')).toBe(false);
    // Current OpenCode passes this original raw object to execute, not parsed.data.
    expect(raw.context_window).toBe(4);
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
    const hooks = await invokeTestSamsPlugin({
      client: null as unknown,
      project: null as unknown,
      directory: tempDir,
      worktree: tempDir,
      serverUrl: new URL('http://localhost:3000'),
      $: null as unknown,
    });

    expect(hooks.tool).toBeDefined();
    const toolMap = hooks.tool as Record<string, unknown>;
    expect(Object.keys(toolMap).length).toBe(19); // release item M adds sams_adopt; CP-stm-104 adds sams_finding; CP-stm-109 C2 adds sams_citers; CP-stm-126 adds sams_assessment; CP-stm-128 C9 adds sams_links
    expect(toolMap.sams_write).toBeDefined();
    expect(toolMap.sams_search).toBeDefined();
    expect(toolMap.session_list).toBeDefined();
    expect(toolMap.file_search).toBeDefined();
  });

  test('samsPlugin returns lifecycle hooks', async () => {
    tempDir = createTempDir('plugin-hooks');
    const hooks = await invokeTestSamsPlugin({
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

// ─── Tool Execute Integration Tests ─────────────────────────
//
// These tests exercise the execute() handler path for each tool category.
// The session_list bug (passing SAMS project name instead of OpenCode project ID)
// would have been caught by these tests — the wrapper passed wrong arguments
// to the underlying function, but the underlying function itself was well-tested.
//
// Setup: direct DB construction (no initializePlugin overhead).
// - SAMS DB: in-memory with full schema + golden dataset entries
// - OpenCode session DB: in-memory with 3 sessions, messages, parts
// - SessionManager: fresh instance
// - ToolRegistrationDeps: manually assembled from the above

describe('Tool Execute Integration Tests', () => {
  let samsDb: Database;
  let sessionDb: Database;
  let sessionManager: SessionManager;
  let tools: ReturnType<typeof createOpenCodeTools>;

  /** Standard mock ToolContext — all execute() handlers receive this */
  const mockCtx = {
    sessionID: 'ses_integration_test',
    messageID: 'msg-int-001',
    agent: 'test-agent',
    directory: PROJECT_PATHS.MAIN,
    worktree: PROJECT_PATHS.MAIN,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  } as any;

  beforeAll(() => {
    // ── SAMS Database ──
    const result = createTestDb();
    samsDb = result.db;
    seedProjectMeta(samsDb, 'test-project');
    // Add project_uuid (needed by writeEntry/supersedeEntry)
    samsDb.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
    // Seed golden dataset for read/search tests
    seedEntries(samsDb, GOLDEN_ENTRIES);
    // Ensure session FTS table exists (for session_search)
    ensureSessionFTS(samsDb);

    // ── OpenCode Session Database ──
    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    // ── Construct deps and tools ──
    sessionManager = new SessionManager();
    const deps: ToolRegistrationDeps = {
      db: samsDb,
      readDb: samsDb,  // In-memory: same connection for read (no separate readonly for :memory:)
      // CP-stm-106 G1: document vectors carry full GPU attribution, so writes store vectors and AUDN uses meaning
      // (an unattributed vector is neither stored nor compared, §2.3.5/§2.4.3; words-only AUDN then flags 'Fresh
      // merge source A./B.' as identical, MERGE_SUGGESTED, and the merge test received no second entry ID).
      embeddingProvider: new ProvenanceMockEmbeddingProvider(),
      sessionManager,
      federationDb: null,
      projectPath: PROJECT_PATHS.MAIN,  // Must match seedOpenCodeData project worktree
      sessionDb,
      resolvedConfig: CONFIG_DEFAULTS, // CP-050 F1: resolvedConfig required
    };
    tools = createOpenCodeTools(deps);
  });

  afterAll(() => {
    cleanupDb(samsDb);
    sessionDb.close();
  });

  // ─── Session Tool Execute Tests (HIGHEST PRIORITY) ────────
  //
  // This is where the session_list bug lived: the wrapper called
  // sessionList() with readProjectMeta().projectId (SAMS name)
  // instead of resolveOpenCodeProjectId() (OpenCode's internal ID).

  describe('session_list execute', () => {
    test('returns non-empty session list', async () => {
      const result = await tools.session_list.execute({}, mockCtx);
      const parsed = JSON.parse(result);

      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBe(4); // 3 direct + 1 delegated (CP-037)
    });

    test('sessions contain expected metadata fields', async () => {
      const result = await tools.session_list.execute({}, mockCtx);
      const sessions = JSON.parse(result);
      const s1 = sessions.find((s: any) => s.session_id === SESSION_IDS.S1);

      expect(s1).toBeDefined();
      expect(s1.title).toBe('Auth System Exploration');
      expect(s1.message_count).toBe(5);
      expect(s1.agents).toBeDefined();
      expect(s1.first_date).toBeDefined();
      expect(s1.last_date).toBeDefined();
    });

    test('from_date filter narrows results', async () => {
      const result = await tools.session_list.execute(
        { from_date: '2026-01-16' },
        mockCtx,
      );
      const sessions = JSON.parse(result);
      expect(sessions.length).toBe(3); // S2, S3, S4 (excludes S1 before Jan 16)
      const ids = sessions.map((s: any) => s.session_id);
      expect(ids).toContain(SESSION_IDS.S2);
      expect(ids).toContain(SESSION_IDS.S3);
      expect(ids).toContain(SESSION_IDS.S4);
      expect(ids).not.toContain(SESSION_IDS.S1);
    });

    test('to_date filter narrows results', async () => {
      const result = await tools.session_list.execute(
        { to_date: '2026-01-16 15:00:00' },
        mockCtx,
      );
      const sessions = JSON.parse(result);
      expect(sessions.length).toBe(2);
      const ids = sessions.map((s: any) => s.session_id);
      expect(ids).toContain(SESSION_IDS.S1);
      expect(ids).toContain(SESSION_IDS.S2);
    });

    test('limit parameter restricts count', async () => {
      const result = await tools.session_list.execute({ limit: 1 }, mockCtx);
      const sessions = JSON.parse(result);
      expect(sessions.length).toBe(1);
    });

    test('an unparseable to_date returns an error naming the parameter', async () => {
      const result = await tools.session_list.execute({ to_date: 'last week' }, mockCtx);
      expect(JSON.parse(result).error).toContain('to_date');
    });
  });

  describe('session_read execute', () => {
    test('returns messages for valid session', async () => {
      const result = await tools.session_read.execute(
        { session_id: SESSION_IDS.S1 },
        mockCtx,
      );
      const messages = JSON.parse(result);

      expect(Array.isArray(messages)).toBe(true);
      // S1 has 5 messages but system is excluded → 4
      expect(messages.length).toBe(4);
    });

    test('returns correct message content', async () => {
      const result = await tools.session_read.execute(
        { session_id: SESSION_IDS.S1 },
        mockCtx,
      );
      const messages = JSON.parse(result);
      const userMsg = messages.find((m: any) => m.message_id === 'msg_001');

      expect(userMsg).toBeDefined();
      expect(userMsg.content).toBe('How do I implement authentication with JWT tokens?');
      expect(userMsg.role).toBe('user');
    });

    test('respects limit and offset', async () => {
      const result = await tools.session_read.execute(
        { session_id: SESSION_IDS.S2, limit: 1, offset: 1 },
        mockCtx,
      );
      const messages = JSON.parse(result);
      expect(messages.length).toBe(1);
      expect(messages[0].message_id).toBe('msg_006');
    });

    test('returns empty array for non-existent session', async () => {
      const result = await tools.session_read.execute(
        { session_id: 'ses_nonexistent' },
        mockCtx,
      );
      const messages = JSON.parse(result);
      expect(messages).toEqual([]);
    });

    test('T-8: direct raw execute bypass still fails closed in core', async () => {
      for (const role of [null, 'invalid-role', "' OR 1=1 --", 9, ['user'], { role: 'user' }]) {
        const result = await tools.session_read.execute(
          { session_id: SESSION_IDS.S1, role } as any,
          mockCtx,
        );
        expect(JSON.parse(result)).toEqual([]);
      }

      const positive = JSON.parse(await tools.session_read.execute(
        { session_id: SESSION_IDS.S1, role: 'user' },
        mockCtx,
      ));
      expect(positive.length).toBeGreaterThan(0);
      expect(positive.every((message: any) => message.role === 'user')).toBe(true);
    });
  });

  describe('session_info execute', () => {
    test('returns metadata for valid session', async () => {
      const result = await tools.session_info.execute(
        { session_id: SESSION_IDS.S3 },
        mockCtx,
      );
      const info = JSON.parse(result);

      expect(info).not.toBeNull();
      expect(info.session_id).toBe(SESSION_IDS.S3);
      expect(info.title).toBe('Session tools redesign');
      expect(info.message_count).toBe(5);
      expect(info.has_todos).toBe(true);
      expect(info.agents_used).toBeDefined();
      expect(info.agents_used.sort()).toEqual(['build', 'oracle']);
    });

    test('returns an error for non-existent session', async () => {
      const result = await tools.session_info.execute(
        { session_id: 'ses_nonexistent' },
        mockCtx,
      );
      const info = JSON.parse(result);
      expect(info).toEqual({ error: 'Session not found: ses_nonexistent' });
    });
  });

  describe('session_search execute', () => {
    test('does not throw (may return empty without index data)', async () => {
      const result = await tools.session_search.execute(
        { query: 'authentication JWT' },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      // No FTS data populated → empty results, but must not throw (CP-stm-099 Part D: always an object)
      expect(Array.isArray(parsed.results)).toBe(true);
    });

    test('handles empty query gracefully', async () => {
      const result = await tools.session_search.execute(
        { query: '' },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      expect(parsed).toEqual({ page: 'no matching results', next_offset: null, results: [] }); // CP-stm-099 Part D
    });

    test('T-10: direct raw execute refuses undeclared stale context_window', async () => {
      const baseline = await tools.session_search.execute(
        { query: '' },
        mockCtx,
      );
      const staleExtra = await tools.session_search.execute(
        { query: '', context_window: 7 } as any,
        mockCtx,
      );
      expect(JSON.parse(staleExtra).code).toBe('UNKNOWN_PARAMETER');
      expect(JSON.parse(baseline)).toEqual({ page: 'no matching results', next_offset: null, results: [] }); // CP-stm-099 Part D
    });
  });

  // ─── Read Tool Execute Tests ──────────────────────────────

  describe('sams_search execute', () => {
    test('returns results from seeded data', async () => {
      const result = await tools.sams_search.execute(
        { query: 'deposition' },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.results).toBeDefined();
      expect(Array.isArray(parsed.results)).toBe(true);
      // Golden entries have multiple entries mentioning depositions
      expect(parsed.results.length).toBeGreaterThan(0);
    });

    test('metadata filter by type returns matching entries', async () => {
      const result = await tools.sams_search.execute(
        { type: 'decision' },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.results).toBeDefined();
      expect(parsed.results.length).toBeGreaterThan(0);
      for (const entry of parsed.results) {
        expect(entry.type).toBe('decision');
      }
    });

    test('no-query search (metadata filter only) works', async () => {
      const result = await tools.sams_search.execute(
        { type: 'constraint' },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.results).toBeDefined();
      // Golden entries have 3 constraints
      expect(parsed.results.length).toBeGreaterThan(0);
      for (const entry of parsed.results) {
        expect(entry.type).toBe('constraint');
      }
    });

    test('max_results limits output', async () => {
      const result = await tools.sams_search.execute(
        { max_results: 2 },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      expect(parsed.results.length).toBeLessThanOrEqual(2);
    });

    test('an unparseable since returns an error naming the parameter', async () => {
      const result = await tools.sams_search.execute({ since: 'last week' }, mockCtx);
      expect(JSON.parse(result).error).toContain('since');
    });

    test('CP-050: sams_search_max_results from config caps output when per-call limit omitted (F-01)', async () => {
      // Wrapper-behavior: a config-bearing tools instance with limit 2 (and NO per-call
      // max_results) must cap at 2 — proving the sams_search handler threads
      // deps.resolvedConfig to hybridSearch (not the constant default 10 or a project_meta read).
      const cfgTools = createOpenCodeTools({
        db: samsDb,
        readDb: samsDb,
        embeddingProvider: new MockEmbeddingProvider(),
        sessionManager,
        federationDb: null,
        projectPath: PROJECT_PATHS.MAIN,
        sessionDb,
        resolvedConfig: { ...CONFIG_DEFAULTS, sams_search_max_results: 2 },
      });
      const result = await cfgTools.sams_search.execute({ query: 'deposition' }, mockCtx);
      const parsed = JSON.parse(result);
      expect(parsed.results.length).toBeLessThanOrEqual(2);
      expect(parsed.total_matches).toBeGreaterThan(2); // more matched than returned → config cap applied
    });
  });

  describe('sams_get_state execute', () => {
    test('returns entries for valid IDs', async () => {
      const result = await tools.sams_get_state.execute(
        { entry_ids: ['test-entry-001', 'test-entry-002'] },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.entries).toBeDefined();
      expect(parsed.entries.length).toBe(2);

      const ids = parsed.entries.map((e: any) => e.entry_id);
      expect(ids).toContain('test-entry-001');
      expect(ids).toContain('test-entry-002');
    });

    test('returns full content for entries', async () => {
      const result = await tools.sams_get_state.execute(
        { entry_ids: ['test-entry-003'] },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.entries.length).toBe(1);
      const entry = parsed.entries[0];
      expect(entry.title).toBe('Opposing counsel tends to delay depositions');
      expect(entry.content).toContain('opposing counsel Blake');
      expect(entry.type).toBe('observation');
    });

    test('handles non-existent IDs with per-input error rows', async () => {
      const result = await tools.sams_get_state.execute(
        { entry_ids: ['nonexistent-id-999'] },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.entries).toBeDefined();
      expect(parsed.entries.length).toBe(1);
      expect(parsed.entries[0].error).toBeDefined();
    });

    test('mixed valid and invalid IDs returns valid rows and a per-input error', async () => {
      const result = await tools.sams_get_state.execute(
        { entry_ids: ['test-entry-004', 'nonexistent-id', 'test-entry-005'] },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.entries.length).toBe(3);
      expect(parsed.entries[1].error).toBeDefined();
      const ids = parsed.entries.map((e: any) => e.entry_id);
      expect(ids).toContain('test-entry-004');
      expect(ids).toContain('test-entry-005');
    });
  });

  // ─── Write Tool Execute Tests ─────────────────────────────

  describe('sams_write execute', () => {
    test('creates entry and returns entry_id', async () => {
      const result = await tools.sams_write.execute(
        {
          type: 'observation',
          content: 'Integration test observation: write tool works correctly.',
          title: 'Test write observation',
          tags: ['test', 'integration'],
          confidence: 0.85,
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.entry_id).toBeDefined();
      expect(typeof parsed.entry_id).toBe('string');
      expect(parsed.entry_id.length).toBeGreaterThan(0);
    });

    test('written entry is retrievable via sams_get_state', async () => {
      // Write
      const writeResult = await tools.sams_write.execute(
        {
          type: 'decision',
          content: 'Integration test decision: roundtrip verification.',
          title: 'Roundtrip test decision',
        },
        mockCtx,
      );
      const { entry_id } = JSON.parse(writeResult);

      // Read back
      const getResult = await tools.sams_get_state.execute(
        { entry_ids: [entry_id] },
        mockCtx,
      );
      const parsed = JSON.parse(getResult);

      expect(parsed.entries.length).toBe(1);
      expect(parsed.entries[0].title).toBe('Roundtrip test decision');
      expect(parsed.entries[0].content).toContain('roundtrip verification');
      expect(parsed.entries[0].type).toBe('decision');
    });

    test('persists validated migration provenance with ordinary delegated attribution', async () => {
      const migrationSource = {
        file_path: 'Artifacts_Agents/project-state.md',
        heading_path: ['Project History', 'Phase 1'],
        line_range: [40, 52],
        migrated_at: '2026-07-18T12:00:00-06:00',
        migration_run_id: '22222222-2222-4222-8222-222222222222',
      };
      const result = JSON.parse(await tools.sams_write.execute({
        type: 'observation',
        content: 'Unique OpenCode migration provenance integration content.',
        migration_source: migrationSource,
        on_behalf_of_session_id: 'ses_director_cp065',
        on_behalf_of_actor_type: 'principal-partner',
        on_behalf_of_actor_id: 'Partner-GPT',
        skip_audn: true,
      }, mockCtx));

      expect(result.action).toBe('CREATE');
      const row = samsDb.query<{
        metadata: string;
        actor_type: string;
        actor_id: string;
        director_session_id: string;
        executor_session_id: string;
      }, [string]>(
        `SELECT metadata, actor_type, actor_id, director_session_id, executor_session_id
         FROM state_entries WHERE entry_id = ?`,
      ).get(result.entry_id)!;
      expect(JSON.parse(row.metadata).migration_source).toEqual(migrationSource);
      expect(row.actor_type).toBe('agent');
      expect(row.actor_id).toBe('Partner-GPT');
      expect(row.director_session_id).toBe('ses_director_cp065');
      expect(row.executor_session_id).toBe(mockCtx.sessionID);
    });
  });

  describe('sams_update execute', () => {
    test('updates an entry successfully', async () => {
      // Write an entry first
      const writeResult = await tools.sams_write.execute(
        {
          type: 'observation',
          content: 'Original content for update test.',
          title: 'Update target',
        },
        mockCtx,
      );
      const { entry_id } = JSON.parse(writeResult);

      // Update it (version 1 → 2)
      const updateResult = await tools.sams_update.execute(
        {
          entry_id,
          version: 1,
          title: 'Updated title',
          confidence: 0.95,
        },
        mockCtx,
      );
      const parsed = JSON.parse(updateResult);
      expect(parsed.error).toBeUndefined();
      expect(parsed.entry_id).toBe(entry_id);

      // Verify update took effect
      const getResult = await tools.sams_get_state.execute(
        { entry_ids: [entry_id] },
        mockCtx,
      );
      const entry = JSON.parse(getResult).entries[0];
      expect(entry.title).toBe('Updated title');
    });

    test('version conflict returns business error (not throw)', async () => {
      // Write an entry
      const writeResult = await tools.sams_write.execute(
        {
          type: 'observation',
          content: 'Version conflict test entry.',
          title: 'Conflict target',
        },
        mockCtx,
      );
      const { entry_id } = JSON.parse(writeResult);

      // Try to update with wrong version (99 instead of 1)
      const updateResult = await tools.sams_update.execute(
        {
          entry_id,
          version: 99,
          title: 'Should fail',
        },
        mockCtx,
      );
      const parsed = JSON.parse(updateResult);

      // Business error returned as JSON, not thrown
      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain('VERSION_CONFLICT');
    });
  });

  describe('sams_supersede execute', () => {
    test('supersedes an entry and returns new entry_id', async () => {
      // Write an entry
      const writeResult = await tools.sams_write.execute(
        {
          type: 'observation',
          content: 'Supersession target content.',
          title: 'Will be superseded',
        },
        mockCtx,
      );
      const { entry_id: oldId } = JSON.parse(writeResult);

      // Supersede it
      const supersedeResult = await tools.sams_supersede.execute(
        {
          entry_id: oldId,
          new_content: 'Superseding content replaces the original.',
          reason: 'Integration test supersession',
        },
        mockCtx,
      );
      const parsed = JSON.parse(supersedeResult);

      expect(parsed.new_entry_id).toBeDefined();
      expect(parsed.new_entry_id).not.toBe(oldId);

      // Verify new entry exists
      const getResult = await tools.sams_get_state.execute(
        { entry_ids: [parsed.new_entry_id] },
        mockCtx,
      );
      const newEntry = JSON.parse(getResult).entries[0];
      expect(newEntry.content).toContain('Superseding content');
    });

    test('superseding non-existent entry returns error', async () => {
      const result = await tools.sams_supersede.execute(
        {
          entry_id: 'nonexistent-entry-id',
          new_content: 'This should fail.',
          reason: 'Testing error path',
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      // Should be a business error (EntrySupersededError or validation error)
      expect(parsed.error).toBeDefined();
    });
  });

  describe('sams_sql execute', () => {
    test('read mode returns data from state_entries', async () => {
      const result = await tools.sams_sql.execute(
        {
          query: "SELECT entry_id, title, type FROM state_entries WHERE type = 'decision' LIMIT 5",
          mode: 'read',
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.rows).toBeDefined();
      expect(Array.isArray(parsed.rows)).toBe(true);
      expect(parsed.rows.length).toBeGreaterThan(0);
      expect(parsed.columns).toContain('entry_id');
      expect(parsed.columns).toContain('title');
      expect(parsed.columns).toContain('type');
      expect(parsed.row_count).toBe(parsed.rows.length);
    });

    test('read mode with bind params', async () => {
      const result = await tools.sams_sql.execute(
        {
          query: 'SELECT COUNT(*) as cnt FROM state_entries WHERE type = ?',
          mode: 'read',
          params: ['constraint'],
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      expect(parsed.rows.length).toBe(1);
      // Golden dataset has 3 constraints
      expect(parsed.rows[0].cnt).toBeGreaterThanOrEqual(3);
    });

    test('write mode on disallowed table returns security error', async () => {
      const result = await tools.sams_sql.execute(
        {
          query: 'DELETE FROM state_entries WHERE 1=0',
          mode: 'write',
          write_tables: ['state_entries'],
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      // state_entries is NOT in the allowed write tables for sams_sql
      expect(parsed.error).toBeDefined();
    });
  });

  describe('sams_rate_retrieval execute', () => {
    test('rates an entry without error', async () => {
      const result = await tools.sams_rate_retrieval.execute(
        {
          entry_id: 'test-entry-001',
          useful_score: 0.8,
          retrieval_mode: 'search',
          reason: 'Integration test rating',
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      // Should succeed (no error key)
      expect(parsed.error).toBeUndefined();
    });
  });

  describe('sams_merge execute', () => {
    test('merges two entries into one', async () => {
      // Create merge candidates directly with old timestamps (bypass 48h protection window)
      // The merge protection prevents merging entries created within the last 48 hours.
      const insertMerge = samsDb.prepare(`
        INSERT INTO state_entries (
          entry_id, type, title, content, section, epistemic_status, confidence,
          injection_priority, actor_type, actor_id, storage_strength, access_count,
          retrieval_strength, created_at, modified_at, content_hash
        ) VALUES (?, 'observation', ?, ?, 'test', 'asserted', 0.8,
          'SEARCH_AVAILABLE', 'agent', 'test', 1.0, 0, 1.0,
          datetime('now', '-5 days'), datetime('now', '-5 days'), ?)
      `);
      insertMerge.run('merge-test-a', 'Merge Source A', 'Content of merge source A.', 'hash-merge-a');
      insertMerge.run('merge-test-b', 'Merge Source B', 'Content of merge source B.', 'hash-merge-b');

      const result = await tools.sams_merge.execute(
        {
          content: 'Merged content combining A and B.',
          source_entry_ids: ['merge-test-a', 'merge-test-b'],
          title: 'Merged entry',
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      // MergeOutput uses new_entry_id and source_entries_invalidated
      expect(parsed.new_entry_id).toBeDefined();
      expect(parsed.source_entries_invalidated).toBeDefined();
      expect(parsed.source_entries_invalidated.length).toBe(2);
      expect(parsed.merge_generation).toBeGreaterThanOrEqual(1);
    });

    test('merge of newly-created entries succeeds without an age lock', async () => {
      // Write two fresh entries (within 48-hour protection window)
      const w1 = await tools.sams_write.execute(
        { type: 'observation', content: 'Fresh merge source A.', title: 'Fresh A' },
        mockCtx,
      );
      const w2 = await tools.sams_write.execute(
        { type: 'observation', content: 'Fresh merge source B.', title: 'Fresh B' },
        mockCtx,
      );
      const id1 = JSON.parse(w1).entry_id;
      const id2 = JSON.parse(w2).entry_id;

      // Merge should fail — entries are within 48h protection window
      const result = await tools.sams_merge.execute(
        {
          content: 'Should fail due to protection.',
          source_entry_ids: [id1, id2],
        },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      expect(parsed.error).toBeUndefined();
      expect(parsed.source_entries_invalidated).toEqual([id1, id2]);
    });
  });

  // ─── file_search execute ──────────────────────────────────

  describe('file_search execute', () => {
    test('returns result structure (may be empty without indexed files)', async () => {
      const result = await tools.file_search.execute(
        { query: 'authentication' },
        mockCtx,
      );
      const parsed = JSON.parse(result);

      // No files indexed → empty results, but structure must be valid
      expect(parsed).toBeDefined();
      // file_search returns either {results:[]} or {error:...}
      if (!parsed.error) {
        expect(parsed.results).toBeDefined();
        expect(Array.isArray(parsed.results)).toBe(true);
      }
    });
  });

  // ─── Error Handling Tests ─────────────────────────────────

  describe('Error handling', () => {
    test('sams_update with superseded entry returns business error JSON', async () => {
      // Write, supersede, then try to update the old entry
      const w = await tools.sams_write.execute(
        { type: 'observation', content: 'Will be superseded then updated.', title: 'Supersede+Update' },
        mockCtx,
      );
      const { entry_id } = JSON.parse(w);

      // Supersede
      await tools.sams_supersede.execute(
        { entry_id, new_content: 'New version.', reason: 'Test' },
        mockCtx,
      );

      // Try to update the old (now superseded) entry
      const updateResult = await tools.sams_update.execute(
        { entry_id, version: 1, title: 'Should fail — superseded' },
        mockCtx,
      );
      const parsed = JSON.parse(updateResult);
      expect(parsed.error).toBeDefined();
    });

    test('sams_sql with DROP TABLE returns security error', async () => {
      const result = await tools.sams_sql.execute(
        { query: 'DROP TABLE state_entries', mode: 'write', write_tables: ['state_entries'] },
        mockCtx,
      );
      const parsed = JSON.parse(result);
      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain('security');
    });

    test('read tools return JSON on error (not throw)', async () => {
      // sams_search with invalid params should return error JSON
      const result = await tools.sams_search.execute(
        { query: 'test', max_results: -1 },
        mockCtx,
      );
      // Should be valid JSON regardless
      expect(() => JSON.parse(result)).not.toThrow();
    });

    test('session tools with null sessionDb return error JSON', async () => {
      // Create tools with null sessionDb
      const depsNoSession: ToolRegistrationDeps = {
        db: samsDb,
        readDb: samsDb,
        embeddingProvider: new MockEmbeddingProvider(),
        sessionManager: new SessionManager(),
        resolvedConfig: CONFIG_DEFAULTS, // CP-050 F1: resolvedConfig required
        federationDb: null,
        projectPath: PROJECT_PATHS.MAIN,
        sessionDb: null,
      };
      const nullTools = createOpenCodeTools(depsNoSession);

      const listResult = await nullTools.session_list.execute({}, mockCtx);
      expect(JSON.parse(listResult)).toEqual({ error: 'Session database not found' });

      const infoResult = await nullTools.session_info.execute({ session_id: 'x' }, mockCtx);
      expect(JSON.parse(infoResult)).toEqual({ error: 'Session database not found' });
    });
  });
});

// ─── CP-070 B-04b: whole-call Mode-3 preflight ───────────────────────────────

describe('CP-070: logMode3Retrievals whole-call preflight', () => {
  let mDb: Database;

  function seedRaw(entryId: string, type: string): void {
    mDb.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type,
        confidence, epistemic_status, injection_priority, storage_strength,
        retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (?, ?, ?, ?, 'decisions', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE',
                1.0, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
    `).run(entryId, type, `Title ${entryId}`, `Content ${entryId}`);
  }

  function accessCount(entryId: string): number {
    return mDb.query<{ access_count: number }, [string]>(
      'SELECT access_count FROM state_entries WHERE entry_id = ?',
    ).get(entryId)!.access_count;
  }

  function logCount(): number {
    return mDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c;
  }

  beforeEach(() => {
    mDb = createTestDb().db;
    seedProjectMeta(mDb, 'mode3-project');
    mDb.prepare('INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)')
      .run('mode3-session', '2026-08-11T12:00:00', '2026-08-11T12:00:00');
    seedRaw('m3:active-1', 'decision');
    seedRaw('m3:active-2', 'observation');
    seedRaw('m3:retired-1', 'context_consolidated');
    seedRaw('m3-malformed-local', 'decision');
  });

  afterEach(() => {
    cleanupDb(mDb);
  });

  test('an all-active call applies its log effects and no accessibility effect (positive control; CP-stm-090 A-W1)', () => {
    logMode3Retrievals(mDb, [
      { entry_id: 'm3:active-1', content: 'Content m3:active-1' },
      { entry_id: 'm3:active-2', content: 'Content m3:active-2' },
    ], 'mode3-session');

    expect(logCount()).toBe(2);
    expect(accessCount('m3:active-1')).toBe(0);
    expect(accessCount('m3:active-2')).toBe(0);
  });

  test('a single inactive target produces zero effect and does not throw', () => {
    logMode3Retrievals(mDb, [
      { entry_id: 'm3:retired-1', content: 'Content m3:retired-1' },
    ], 'mode3-session');

    expect(logCount()).toBe(0);
    expect(accessCount('m3:retired-1')).toBe(0);
  });

  test('an inactive target aborts the WHOLE call, including active entries earlier in input order', () => {
    logMode3Retrievals(mDb, [
      { entry_id: 'm3:active-1', content: 'Content m3:active-1' },   // FIRST in input order
      { entry_id: 'm3:retired-1', content: 'Content m3:retired-1' },
      { entry_id: 'm3:active-2', content: 'Content m3:active-2' },
    ], 'mode3-session');

    // "No partial effect": the preflight completes before ANY write, so the active entries that
    // preceded the inactive one in input order receive no log, access, or storage effect either.
    expect(logCount()).toBe(0);
    expect(accessCount('m3:active-1')).toBe(0);
    expect(accessCount('m3:active-2')).toBe(0);
  });

  test('an unresolvable target with no federation registry produces zero effect, non-fatally', () => {
    logMode3Retrievals(mDb, [
      { entry_id: 'm3:active-1', content: 'Content m3:active-1' },
      { entry_id: 'other-project:99', content: 'Unroutable' },
    ], 'mode3-session');

    expect(logCount()).toBe(0);
    expect(accessCount('m3:active-1')).toBe(0);
  });

  test('storage_strength is reinforced only on a clean whole-call pass', () => {
    const before = mDb.query<{ s: number }, [string]>(
      'SELECT storage_strength AS s FROM state_entries WHERE entry_id = ?',
    ).get('m3:active-1')!.s;

    logMode3Retrievals(mDb, [
      { entry_id: 'm3:active-1', content: 'Content m3:active-1' },
      { entry_id: 'm3:retired-1', content: 'Content m3:retired-1' },
    ], 'mode3-session');
    expect(mDb.query<{ s: number }, [string]>(
      'SELECT storage_strength AS s FROM state_entries WHERE entry_id = ?',
    ).get('m3:active-1')!.s).toBe(before);

    logMode3Retrievals(mDb, [
      { entry_id: 'm3:active-1', content: 'Content m3:active-1' },
    ], 'mode3-session');
    expect(mDb.query<{ s: number }, [string]>(
      'SELECT storage_strength AS s FROM state_entries WHERE entry_id = ?',
    ).get('m3:active-1')!.s).toBe(SEARCH_RANKING_FAMILY === 'r0f' ? Math.min(before + 0.1, 5) : before); // CP-stm-087 L2
  });

  test('a malformed but physically present local ID is rejected before Mode-3 effects', () => {
    logMode3Retrievals(mDb, [
      { entry_id: 'm3-malformed-local', content: 'Content m3-malformed-local' },
    ], 'mode3-session');

    expect(logCount()).toBe(0);
    expect(accessCount('m3-malformed-local')).toBe(0);
  });

  test('post-preflight local race is caught before any batch effect', () => {
    logMode3Retrievals(
      mDb,
      [{ entry_id: 'm3:active-1', content: 'Content m3:active-1' }],
      'mode3-session',
      null,
      {
        afterPreflight: () => {
          mDb.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?`)
            .run('m3:active-1');
        },
      },
    );

    expect(logCount()).toBe(0);
    expect(accessCount('m3:active-1')).toBe(0);
  });

  test('inside-transaction race is revalidated and rolled back with zero effect', () => {
    logMode3Retrievals(
      mDb,
      [{ entry_id: 'm3:active-1', content: 'Content m3:active-1' }],
      'mode3-session',
      null,
      {
        afterBatchBegin: (_label, target) => {
          target.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?`)
            .run('m3:active-1');
        },
      },
    );

    expect(logCount()).toBe(0);
    expect(accessCount('m3:active-1')).toBe(0);
    // The hook's mutation occurred inside the rejected batch transaction and rolled back too.
    expect(mDb.query<{ type: string }, [string]>(
      'SELECT type FROM state_entries WHERE entry_id = ?',
    ).get('m3:active-1')!.type).toBe('decision');
  });
});

// Edited by: Assistant-Sonnet 2026-10-09T23:36-05:00 - CP-stm-080 integration-preservation arms, authored for Partner-GPT.
// The parameter key set is already pinned exactly by the CP-stm-075 C12 arm above.
describe('CP-stm-080 Phase 1: sams_search tool wrapper', () => {
  let db: Database;
  let provider: MockEmbeddingProvider;
  let wrapped: ReturnType<typeof createOpenCodeTools>;
  const ctx = {
    sessionID: 'ses_cp080_phase1_tool', messageID: 'msg_cp080_phase1_tool', agent: 'test-agent',
    directory: PROJECT_PATHS.MAIN, worktree: PROJECT_PATHS.MAIN, abort: new AbortController().signal,
    metadata: () => {}, ask: async () => {},
  } as any;
  beforeAll(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
    seedEntries(db, GOLDEN_ENTRIES);
    provider = new MockEmbeddingProvider();
    wrapped = createOpenCodeTools({
      db, readDb: db, embeddingProvider: provider, vecAvailable: true, sessionManager: new SessionManager(),
      federationDb: null, projectPath: PROJECT_PATHS.MAIN, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    });
  });
  afterAll(() => { cleanupDb(db); });
  async function search(args: Record<string, unknown>): Promise<any> {
    return JSON.parse(await wrapped.sams_search.execute(args as never, ctx));
  }
  const shapeOf = (payload: object): string[] => Object.keys(payload).filter(key => key !== 'semantic_unavailable').sort();
  // CP-stm-099 (Partner-Opus 2026-10-24): sams_search gains the `offset` argument, and every page carries page,
  // next_offset and search_ref beside results and total_matches (CP §3.5, §4.5); rows, order and counts are unchanged.
  test('the tool embeds the query as written and returns exactly results and total_matches', async () => {
    const query = 'depositions schedule';
    const before = provider.embedQueryCalls.length;
    const found = await search({ query, max_results: 5 });
    expect(provider.embedQueryCalls.slice(before)).toEqual([query]);
    expect(found.results.length).toBeGreaterThan(0);
    expect(shapeOf(found)).toEqual(['next_offset', 'page', 'results', 'search_ref', 'total_matches']);
    const metadata = await search({ type: 'constraint', max_results: 5 });
    expect(provider.embedQueryCalls.length).toBe(before + 1);
    expect(metadata.results.length).toBeGreaterThan(0);
    expect(shapeOf(metadata)).toEqual(['next_offset', 'page', 'results', 'search_ref', 'total_matches']);
  });
  test('with include_scoring the filter inputs reach the JSON as null / boolean / boolean; without it there is no breakdown', async () => {
    const scored = await search({ query: 'depositions', include_scoring: true, max_results: 5 });
    expect(scored.results.length).toBeGreaterThan(0);
    for (const row of scored.results) {
      expect(row.scoring_breakdown.semantic_similarity).toBeNull();
      expect(row.scoring_breakdown.keyword_match).toBe(true);
      expect(row.scoring_breakdown.trigger_match).toBe(false);
    }
    const plain = await search({ query: 'depositions', max_results: 5 });
    expect(plain.results.length).toBeGreaterThan(0);
    for (const row of plain.results) expect(Object.keys(row)).not.toContain('scoring_breakdown');
  });
  test('the package root still exports the same hybridSearch', async () => {
    const root = await import('../../src/index.js');
    expect(root.hybridSearch).toBe(hybridSearch);
  });
});

// ─── CP-stm-080 Part B: scoped vector routes through the real tool wrappers ───
// Default budgets (file 8, session 20, state 10) give old physical vector budgets of 48, 60
// and 30. Each fixture puts more nearer rows outside the scope than that, plus one farther,
// vector-only named target inside it whose text shares no word with the query.

const toolVecProbe = createTestDb();
const toolVectorTest = test.skipIf(!toolVecProbe.vecAvailable);
if (!toolVecProbe.vecAvailable) console.warn('CP-stm-080 Part B tool vector tests skipped: sqlite-vec could not load');
cleanupDb(toolVecProbe.db);

describe('CP-stm-080 Part B: scoped file, session and state searches through the tools', () => {
  let db: Database;
  let openCodeDb: Database;
  const QUERY = 'unshared vocabulary';
  const ctx = {
    sessionID: 'ses_cp080_partb_tool', messageID: 'msg_cp080_partb_tool', agent: 'test-agent',
    directory: PROJECT_PATHS.MAIN, worktree: PROJECT_PATHS.MAIN, abort: new AbortController().signal,
    metadata: () => {}, ask: async () => {},
  } as any;

  function unitVector(cosine: number): Float32Array {
    const vector = new Float32Array(768);
    vector[0] = cosine;
    vector[1] = Math.sqrt(1 - cosine * cosine);
    expect(Array.from(vector).reduce((sum, x) => sum + x * x, 0)).toBeCloseTo(1, 6);
    return vector;
  }

  function assertVector(table: string, rowid: number): void {
    expect(db.query(`SELECT rowid FROM ${table} WHERE rowid = ?`).get(rowid)).toEqual({ rowid });
  }

  function addFile(path: string): number {
    return db.query<{ id: number }, [string, string]>(`
      INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size, parser_type,
        file_category, write_authority, index_status)
      VALUES (?, ?, 0, 0, 'markdown', 'project_file', 'project', 'indexed') RETURNING id
    `).get(path, `hash:${path}`)!.id;
  }

  function addFileChunk(fileId: number, name: string, cosine: number): void {
    const id = db.query<{ id: number }, [number, string, string, string, string]>(`
      INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content,
        line_start, line_end, section_heading, embedding_status)
      VALUES (?, ?, ?, 0, ?, 1, 2, ?, 'complete') RETURNING id
    `).get(fileId, name, `h:${name}`, `${name} aubergine specimen`, name)!.id;
    db.query('INSERT INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)').run(id, unitVector(cosine));
    assertVector('vec_project_files', id);
    attestTestVectors(db, 'vec_project_files', [id]);
  }

  let sessionRowId = 1;
  function addSessionMessage(sessionId: string, messageIndex: number, cosine: number): void {
    const id = sessionRowId++;
    db.query(`
      INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role,
        content_hash, content_preview, embedding_status)
      VALUES (?, ?, ?, 0, 'user', ?, ?, 'complete')
    `).run(id, sessionId, messageIndex, `hash:${id}`, `${sessionId}:${messageIndex}`);
    db.query(`INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
      VALUES (?, ?, ?, 0, 'aubergine specimen')`).run(id, sessionId, messageIndex);
    db.query('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)').run(id, unitVector(cosine));
    assertVector('vec_session_messages', id);
    attestTestVectors(db, 'vec_session_messages', [id]);
    certifyTestSessions(db, [sessionId]); // CP-stm-094 E: an own session
  }

  function addEntry(entryId: string, section: string, cosine: number): void {
    const id = db.query<{ id: number }, [string, string, string]>(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type, confidence,
        epistemic_status, injection_priority, storage_strength, retrieval_strength,
        foundational, created_at, modified_at
      ) VALUES (?, 'observation', ?, 'aubergine specimen', ?, 'agent', 0.8, 'verified', 'SEARCH_AVAILABLE',
                1, 1, 0, datetime('now'), datetime('now')) RETURNING id
    `).get(entryId, entryId, section)!.id;
    db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(id, unitVector(cosine));
    assertVector('vec_state_entries', id);
    attestTestVectors(db, 'vec_state_entries', [id]);
  }

  function toolsWith(provider: MockEmbeddingProvider) {
    return createOpenCodeTools({
      db, readDb: db, embeddingProvider: provider, vecAvailable: true, sessionManager: new SessionManager(),
      federationDb: null, projectPath: PROJECT_PATHS.MAIN, sessionDb: openCodeDb, resolvedConfig: CONFIG_DEFAULTS,
    });
  }

  function healthyTools() {
    const provider = new MockEmbeddingProvider();
    provider.registerQueryEmbedding(QUERY, unitVector(1));
    return toolsWith(provider);
  }

  const shapeOf = (payload: object): string[] => Object.keys(payload).filter(key => key !== 'semantic_unavailable').sort();

  beforeAll(() => {
    if (!toolVecProbe.vecAvailable) return;
    const created = createTestDb();
    db = created.db;
    expect(created.vecAvailable).toBe(true);
    seedProjectMeta(db, 'test-project');
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
    openCodeDb = createOpenCodeTestDb();
    seedOpenCodeData(openCodeDb);

    const outside = addFile('outside/near.md');
    for (let i = 0; i < 50; i++) addFileChunk(outside, `outside-${i}`, 0.99 - i / 1000);
    addFileChunk(addFile('inside/target.md'), 'file-target', 0.5);

    for (let i = 0; i < 62; i++) addSessionMessage('ses_cp080_other', i, 0.99 - i / 1000);
    addSessionMessage('ses_cp080_target', 0, 0.5);

    for (let i = 0; i < 32; i++) addEntry(`cp080-outside-${i}`, 'fixtures', 0.99 - i / 1000);
    addEntry('cp080-section-target', 'cp080-target', 0.9);
  });

  afterAll(() => {
    if (!toolVecProbe.vecAvailable) return;
    cleanupDb(db);
    openCodeDb.close();
  });

  toolVectorTest('file_search: a path-filtered call returns its in-scope semantic target in the unchanged output shape', async () => {
    expect(db.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    const parsed = JSON.parse(await healthyTools().file_search.execute({ query: QUERY, file_path_pattern: 'inside/*' } as never, ctx));
    // CP-stm-111: the fixture's SQL-written file rows were never published ready, so the page discloses the source.
    expect(shapeOf(parsed)).toEqual(['file_index', 'results', 'total_matches', 'truncated']);
    expect(parsed.file_index).toMatchObject({ phase: 'pending', legacy_layout: true });
    expect(parsed.results.map((row: any) => row.section_heading)).toEqual(['file-target']);
    expect(parsed.results[0]).toMatchObject({
      project_id: 'test-project', file_path: 'inside/target.md', match_type: 'semantic',
      file_category: 'project_file', write_authority: 'project',
    });
    const unscoped = JSON.parse(await healthyTools().file_search.execute({ query: QUERY } as never, ctx));
    expect(unscoped.results.map((row: any) => row.section_heading)).not.toContain('file-target');
  });

  toolVectorTest('session_search: a session-scoped call returns its in-session semantic target in the unchanged output shape', async () => {
    const parsed = JSON.parse(await healthyTools().session_search.execute({ query: QUERY, session_id: 'ses_cp080_target' } as never, ctx));
    const rows = Array.isArray(parsed) ? parsed : parsed.results;
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(['content_excerpt', 'match_type', 'message_index', 'role', 'score', 'session_id']);
    expect(rows[0]).toMatchObject({ session_id: 'ses_cp080_target', message_index: 0, match_type: 'semantic' });
    const unscoped = JSON.parse(await healthyTools().session_search.execute({ query: QUERY } as never, ctx));
    const unscopedRows = Array.isArray(unscoped) ? unscoped : unscoped.results;
    expect(unscopedRows.map((row: any) => row.session_id)).not.toContain('ses_cp080_target');
  });

  toolVectorTest('sams_search: a section-filtered call returns its in-section semantic target in the unchanged output shape', async () => {
    const parsed = JSON.parse(await healthyTools().sams_search.execute({ query: QUERY, section: 'cp080-target' } as never, ctx));
    expect(shapeOf(parsed)).toEqual(['next_offset', 'page', 'results', 'search_ref', 'total_matches']); // CP-stm-099 page members
    expect(parsed.results.map((row: any) => row.entry_id)).toEqual(['cp080-section-target']);
    expect(parsed.results[0]).toMatchObject({ project_id: 'test-project', section: 'cp080-target' });
    const unscoped = JSON.parse(await healthyTools().sams_search.execute({ query: QUERY } as never, ctx));
    expect(unscoped.results.map((row: any) => row.entry_id)).not.toContain('cp080-section-target');
  });

  toolVectorTest('annotations: scoped calls under a local composition refusal still carry semantic_unavailable and the empty-session notice', async () => {
    const refusing = Object.assign(new MockEmbeddingProvider(), {
      localUnavailable: { reason: 'broker_composition_refused', detail: 'realm_composition_conflict' } as const,
    });
    refusing.shouldReturnNull = true;
    const tools = toolsWith(refusing);
    const file = JSON.parse(await tools.file_search.execute({ query: QUERY, file_path_pattern: 'inside/*' } as never, ctx));
    expect(file.semantic_unavailable).toMatchObject({ scope: 'local_project' });
    expect(file.results).toEqual([]);
    const session = JSON.parse(await tools.session_search.execute({ query: QUERY, session_id: 'ses_cp080_target' } as never, ctx));
    expect(session.semantic_unavailable).toMatchObject({ scope: 'local_project' });
    expect(session.results).toEqual([]);
    expect(session.notice).toContain('ses_cp080_target');
    const state = JSON.parse(await tools.sams_search.execute({ query: QUERY, section: 'cp080-target' } as never, ctx));
    expect(state.semantic_unavailable).toMatchObject({ scope: 'local_project' });
    expect(state.results).toEqual([]);
  });
});
