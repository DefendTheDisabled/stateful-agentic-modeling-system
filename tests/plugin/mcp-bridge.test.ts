/**
 * MCP definition-scaffold tests.
 *
 * These tests exercise in-process definitions and handlers only. SAMS does not
 * currently start an MCP transport; startMCPBridge() returns definitions.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  createMCPTools,
  startMCPBridge,
  type MCPBridgeDeps,
} from '../../src/plugin/mcp-bridge.js';
import { createTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { AttributedMockEmbeddingProvider } from '../fixtures/cp106-vectors.js';
import { runMigrations } from '../../src/core/migrations.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_PATHS,
} from '../session/session-test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SearchOutput } from '../../src/types.js';

describe('MCP definition scaffold — CP-069', () => {
  let samsDb: Database;
  let sessionDb: Database;
  let deps: MCPBridgeDeps;

  beforeAll(() => {
    const sams = createTestDb();
    samsDb = sams.db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);

    sessionDb = createOpenCodeTestDb();
    seedOpenCodeData(sessionDb);

    deps = {
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
    };
  });

  afterAll(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('advertises session_read filters and withdraws session_search context_window', () => {
    const tools = createMCPTools(deps);
    const readTool = tools.find(tool => tool.name === 'session_read')!;
    const readSchema = readTool.inputSchema as any;

    expect(readSchema.required).toEqual(['session_id']);
    expect(readSchema.properties.role).toEqual({
      type: 'string',
      enum: ['user', 'assistant'],
      description: 'Restrict the source-message window to one stored role. Offset counts role-matched source rows before part filtering; filtered result positions are not session_search message_index.',
    });
    expect(readSchema.properties.exclude_textless_messages.description)
      .toContain('returned content has no text after applicable filtering');
    expect(readSchema.properties.exclude_synthetic.description)
      .toContain('stored `synthetic` value is exactly true');
    expect(readSchema.properties.exclude_synthetic.description)
      .toContain('the flag, not the examples, controls');

    const searchTool = tools.find(tool => tool.name === 'session_search')!;
    const searchSchema = searchTool.inputSchema as any;
    expect(searchSchema.required).toEqual(['query']);
    expect(searchSchema.properties.query).toBeDefined();
    expect(searchSchema.properties.session_id).toBeDefined();
    expect(searchSchema.properties.limit).toBeDefined();
    expect(searchSchema.properties.project).toBeDefined();
    expect(searchSchema.properties.context_window).toBeUndefined();
  });

  test('T-8: raw definition handler bypass fails closed in core', async () => {
    const readTool = createMCPTools(deps).find(tool => tool.name === 'session_read')!;
    for (const role of [null, 'invalid-role', "' OR 1=1 --", 3, ['user'], { role: 'user' }]) {
      const result = await readTool.handler({ session_id: SESSION_IDS.S1, role });
      expect(result).toEqual([]);
    }

    const positive = await readTool.handler({
      session_id: SESSION_IDS.S1,
      role: 'user',
    }) as any[];
    expect(positive.length).toBeGreaterThan(0);
    expect(positive.every(message => message.role === 'user')).toBe(true);
  });

  test('T-10: raw definition handler accepts and ignores stale context_window', async () => {
    const searchTool = createMCPTools(deps).find(tool => tool.name === 'session_search')!;
    const baseline = await searchTool.handler({ query: '' });
    const staleExtra = await searchTool.handler({ query: '', context_window: 6 });
    expect(staleExtra).toEqual(baseline);
  });

  test('startMCPBridge remains an in-process definition scaffold, not a transport', () => {
    const definitions = startMCPBridge(deps);
    const directDefinitions = createMCPTools(deps);
    expect(Array.isArray(definitions)).toBe(true);
    expect(definitions.map(definition => definition.name))
      .toEqual(directDefinitions.map(definition => definition.name));
    expect(definitions.every(definition => typeof definition.handler === 'function')).toBe(true);
    expect(definitions.map(definition => definition.name)).toContain('session_read');
  });
});

// ─── CP-070 B-02 / C-01: handler validation and scaffold status ──────────────

describe('CP-070: definition-handler type validation and scaffold preservation', () => {
  let wDb: Database;
  let wDeps: MCPBridgeDeps;

  const ACTIVE_TYPES = [
    'project_state', 'working_model', 'decision', 'constraint',
    'agent_state', 'todo', 'observation', 'guide',
  ];

  beforeAll(() => {
    const created = createTestDb();
    wDb = created.db;
    seedProjectMeta(wDb);
    wDb.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'mcp-uuid-001')");
    wDeps = {
      db: wDb,
      readDb: wDb,
      embeddingProvider: new MockEmbeddingProvider(),
    };
  });

  afterAll(() => {
    cleanupDb(wDb);
  });

  function tool(name: string) {
    return createMCPTools(wDeps).find(definition => definition.name === name)!;
  }

  /** Invoke a handler and return the thrown error (or undefined). */
  async function capture(name: string, params: Record<string, unknown>): Promise<unknown> {
    try {
      await tool(name).handler(params);
      return undefined;
    } catch (err) {
      return err;
    }
  }

  test('published JSON Schemas expose exactly the eight active write types', () => {
    for (const name of ['sams_write', 'sams_update', 'sams_supersede', 'sams_merge']) {
      const schema = tool(name).inputSchema as any;
      expect(schema.properties.type.enum).toEqual(ACTIVE_TYPES);
      expect(schema.properties.type.enum).not.toContain('context_consolidated');
    }
  });

  test('sams_write handler rejects the retired type at RUNTIME, not merely in schema', async () => {
    // A direct handler call bypasses the published JSON Schema entirely — this is the exact gap
    // CP-070 B-02 closes.
    const err = await capture('sams_write', {
      type: 'context_consolidated',
      content: 'Should never be written',
      title: 'Retired type attempt',
    });
    expect(String(err)).toMatch(/Unsupported or inactive entry type/);
    expect(wDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM state_entries').get()!.c).toBe(0);
  });

  test('sams_write handler rejects an arbitrary invalid type', async () => {
    const err = await capture('sams_write', {
      type: 'not_a_real_type',
      content: 'Should never be written',
      title: 'Invalid type attempt',
    });
    expect(String(err)).toMatch(/Unsupported or inactive entry type/);
  });

  test('sams_write handler accepts an active type (positive control — a real write lands)', async () => {
    const err = await capture('sams_write', {
      type: 'observation',
      content: 'CP-070 positive control content for the definition scaffold handler.',
      title: 'Active type accepted',
    });
    expect(err).toBeUndefined();
    expect(wDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM state_entries').get()!.c).toBe(1);
  });

  test('update/supersede/merge handlers reject an EXPLICIT retired type', async () => {
    for (const name of ['sams_update', 'sams_supersede', 'sams_merge']) {
      const err = await capture(name, { type: 'context_consolidated', entry_id: 'whatever' });
      expect(String(err)).toMatch(/Unsupported or inactive entry type/);
    }
  });

  test('update/supersede/merge handlers do not fire the guard when type is ABSENT', async () => {
    // Type is optional on these three; omitting it must not trip the active-type assertion.
    // Core still rejects the call on its own invariants — that is the point of the distinction.
    for (const name of ['sams_update', 'sams_supersede', 'sams_merge']) {
      const err = await capture(name, { entry_id: 'no-such-entry' });
      expect(String(err)).not.toMatch(/Unsupported or inactive entry type/);
    }
  });

  test('C-05: sams_get_context is modeled by the scaffold even though OpenCode cannot call it', () => {
    const names = createMCPTools(wDeps).map(definition => definition.name);
    expect(names).toContain('sams_get_context');
  });

  test('CP-stm-085 P20: sams_get_context descriptions state the snapshot assembly and its separate allotments', () => {
    const definition = tool('sams_get_context');
    const properties = (definition.inputSchema as any).properties;
    expect(definition.description).toBe(
      'Assemble the session-start snapshot JSON: held model, recent changes and a separate ranked index. Does not register a new agent tool.',
    );
    expect(properties.max_tokens.description).toBe(
      'Per-call override of the advisory held-model/recent-changes allotment; the index keeps its separate configured allotment. Not a hard whole-block maximum.',
    );
    expect(properties.user_prompt.description).toBe("Message used for the ranked index's opening-match signal");
    expect(properties.session_id.description).toBe('Session ID for start delivery accounting and compatibility boundary metadata');
    expect(properties.include_archived.description).toBe(
      'Compatibility input; does not admit ARCHIVE entries to current-entry start selection',
    );
  });

  test('C-01: startMCPBridge is a definitions-only compatibility alias', () => {
    const viaAlias = startMCPBridge(wDeps);
    const direct = createMCPTools(wDeps);
    expect(viaAlias.map(d => d.name)).toEqual(direct.map(d => d.name));
    expect(viaAlias.length).toBe(direct.length);
  });
});

// Edited by: Assistant-Sonnet 2026-10-09T23:36-05:00 - CP-stm-080 integration-preservation arms, authored for Partner-GPT.
describe('CP-stm-080 Phase 1: sams_search definition and handler', () => {
  const PUBLISHED_PROPERTIES: Record<string, string> = {
    query: 'string', type: 'string', section: 'string', subject_type: 'string', subject_id: 'string',
    epistemic_status: 'array', include_archived: 'boolean', since: 'string', max_results: 'integer', offset: 'integer',
    cross_project: 'boolean', project_group: 'string', project_ids: 'array', include_scoring: 'boolean',
    actor_type: 'string', actor_id: 'string', confidence_min: 'number', tags: 'array',
  };
  let db: Database;
  beforeAll(() => {
    db = createTestDb().db;
    expect(runMigrations(db).success).toBe(true);
    seedProjectMeta(db);
    seedEntries(db, GOLDEN_ENTRIES);
  });
  afterAll(() => { cleanupDb(db); });
  function searchDefinition(overrides: Partial<MCPBridgeDeps> = {}) {
    // Healthy means an attributed query on the migrated schema, not a rejected legacy mock.
    const provider = new AttributedMockEmbeddingProvider();
    const definition = createMCPTools({
      db, readDb: db, embeddingProvider: provider, vecAvailable: true, ...overrides,
    }).find(tool => tool.name === 'sams_search')!;
    return { provider, definition };
  }
  // CP-stm-099 (Partner-Opus 2026-10-24): sams_search gains the `offset` argument, and every page carries page,
  // next_offset and search_ref beside results and total_matches (CP §3.5, §4.5); rows, order and counts are unchanged.
  test('the published schema keeps the same 17 properties and types plus offset, none required', () => {
    const schema = searchDefinition().definition.inputSchema as unknown as {
      type: string; properties: Record<string, { type: string }>; required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(Object.keys(PUBLISHED_PROPERTIES));
    expect(Object.fromEntries(Object.entries(schema.properties).map(([name, property]) => [name, property.type])))
      .toEqual(PUBLISHED_PROPERTIES);
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual([]);
    expect('additionalProperties' in schema).toBe(false);
  });
  test('the handler embeds the query as written and returns exactly results and total_matches', async () => {
    const { provider, definition } = searchDefinition();
    const query = 'depositions schedule';
    const found = await definition.handler({ query, max_results: 5 }) as SearchOutput;
    expect(provider.embedQueryCalls).toEqual([query]);
    expect(found.results.length).toBeGreaterThan(0);
    expect(Object.keys(found).sort()).toEqual(['next_offset', 'page', 'results', 'search_ref', 'total_matches']);
    const metadata = await definition.handler({ type: 'constraint', max_results: 5 }) as SearchOutput;
    expect(provider.embedQueryCalls).toEqual([query]);
    expect(metadata.results.length).toBeGreaterThan(0);
    expect(Object.keys(metadata).sort()).toEqual(['next_offset', 'page', 'results', 'search_ref', 'total_matches']);
  });
  test('the handler still threads resolvedConfig, the seventh hybridSearch argument', async () => {
    const { definition } = searchDefinition({ resolvedConfig: { ...CONFIG_DEFAULTS, sams_search_max_results: 1 } });
    const found = await definition.handler({ query: 'depositions' }) as SearchOutput;
    expect(found.results).toHaveLength(1);
    expect(found.total_matches).toBeGreaterThan(1);
  });
});
