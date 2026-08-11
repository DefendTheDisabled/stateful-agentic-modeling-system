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
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_PATHS,
} from '../session/session-test-helpers.js';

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
