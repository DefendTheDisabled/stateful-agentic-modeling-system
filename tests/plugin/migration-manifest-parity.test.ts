import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { SessionManager } from '../../src/plugin/session.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { MIGRATION_MANIFEST_INSERT_SQL } from '../../src/read/tools.js';
import {
  STATE_MIGRATION_SEGMENTATION_CONTRACT,
  canonicalizeMigrationManifestV1,
} from '../../src/write/migration-source.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

const CANONICAL_MANIFEST = canonicalizeMigrationManifestV1({
  version: 1,
  migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
  started_at: '2026-07-19T18:29:00-06:00',
  source_kind: 'markdown_state_files',
  segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
  source_files: [{
    file_path: 'project-state.md',
    sha256: 'a'.repeat(64),
    expected_segments: 2,
  }],
}).canonical_json;

function insertInput(overrides: Record<string, unknown> = {}) {
  return {
    query: MIGRATION_MANIFEST_INSERT_SQL,
    params: ['migration_manifest', CANONICAL_MANIFEST],
    mode: 'write',
    target: 'project',
    write_tables: ['project_meta'],
    reason: 'CP-066 provider parity fixture',
    ...overrides,
  };
}

function prepareDb(projectId: string): Database {
  const db = createTestDb().db;
  seedProjectMeta(db, projectId);
  db.exec("UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'");
  db.exec("INSERT OR IGNORE INTO project_meta (key, value) VALUES ('current_phase', 'initial')");
  return db;
}

describe('CP-066 OpenCode/scaffold-definition sams_sql parity', () => {
  let openDb: Database;
  let mcpDb: Database;

  beforeEach(() => {
    openDb = prepareDb('cp066-opencode');
    mcpDb = prepareDb('cp066-mcp');
  });

  afterEach(() => {
    cleanupDb(openDb);
    cleanupDb(mcpDb);
  });

  function surfaces() {
    const open = createOpenCodeTools({
      db: openDb,
      readDb: openDb,
      embeddingProvider: null,
      sessionManager: new SessionManager(),
      federationDb: null,
      projectPath: 'C:\\cp066-opencode-test',
      sessionDb: null,
      resolvedConfig: CONFIG_DEFAULTS,
    }).sams_sql;
    const mcp = createMCPTools({
      db: mcpDb,
      readDb: mcpDb,
      embeddingProvider: null,
      projectPath: 'C:\\cp066-mcp-test',
    }).find(tool => tool.name === 'sams_sql')!;
    const ctx = {
      sessionID: 'ses-cp066-provider-parity',
      messageID: 'msg-cp066-provider-parity',
      agent: 'state-manager',
      directory: 'C:\\cp066-opencode-test',
      worktree: 'C:\\cp066-opencode-test',
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => { throw new Error('ordinary sams_sql must not request maintenance permission'); },
    };
    return { open, mcp, ctx };
  }

  test('public property sets retain manifest keys plus CP084 selectors/attribution while descriptions name the narrow exception', () => {
    const { open, mcp } = surfaces();
    expect(Object.keys(open.args).sort()).toEqual([
      'affected_entry_ids',
      'max_rows',
      'mode',
      'on_behalf_of_actor_id',
      'on_behalf_of_actor_type',
      'on_behalf_of_session_id',
      'params',
      'project',
      'query',
      'reason',
      'target',
      'write_tables',
    ]);
    const schema = mcp.inputSchema as any;
    expect(Object.keys(schema.properties).sort()).toEqual([
      'mode',
      'on_behalf_of_actor_id',
      'on_behalf_of_actor_type',
      'on_behalf_of_session_id',
      'params',
      'project',
      'query',
      'reason',
      'target',
      'write_tables',
    ]);
    expect(schema.required).toEqual(['query']);
    expect(schema.properties.mode.enum).toEqual(['read', 'write']);
    expect(schema.properties.params.description).toContain('Signed 64-bit bigint');
    for (const description of [open.description, mcp.description]) {
      expect(description).toContain('closed single-key value UPDATE grammar');
      expect(description).toContain('one exact insert-once migration_manifest exception');
      expect(description).toContain('generic project_meta INSERT remains forbidden');
      expect(description).toContain('rejects malformed non-scalar bind values');
    }
  });

  test('both provider routes preserve the indexed shared-core malformed-param error', async () => {
    const { open, mcp, ctx } = surfaces();
    const malformed = {
      query: 'DELETE FROM session_agents WHERE id = ? AND agent_id = ?',
      params: [-999, { malformed: true }],
      mode: 'write',
      target: 'project',
      write_tables: ['session_agents'],
      reason: 'CP-067 provider malformed-param regression',
    };

    const openResult = JSON.parse(await open.execute(malformed as any, ctx as any));
    expect(openResult.error).toContain('invalid_sql_param');
    expect(openResult.error).toContain('params[1]');
    await expect(mcp.handler(malformed)).rejects.toThrow(/invalid_sql_param.*params\[1\]/);

    for (const providerDb of [openDb, mcpDb]) {
      expect(providerDb.query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM tool_write_log',
      ).get()!.count).toBe(0);
    }
  });

  test('both routes reach the shared core and accept the exact insert with equivalent audit semantics', async () => {
    const { open, mcp, ctx } = surfaces();
    const openResult = JSON.parse(await open.execute(insertInput() as any, ctx as any));
    const mcpResult = await mcp.handler(insertInput()) as any;
    expect(openResult.row_count).toBe(1);
    expect(mcpResult.row_count).toBe(1);
    expect(openResult.write_audit_id).toMatch(/^wlog:/);
    expect(mcpResult.write_audit_id).toMatch(/^wlog:/);

    for (const db of [openDb, mcpDb]) {
      expect(db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'migration_manifest'",
      ).get()!.value).toBe(CANONICAL_MANIFEST);
      expect(db.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM tool_write_log WHERE statement_kind = 'INSERT' AND target_table = 'project_meta'",
      ).get()!.count).toBe(1);
    }
  });

  test('both routes reject the same sampled near-misses with zero database effects', async () => {
    const { open, mcp, ctx } = surfaces();
    const nearMisses = [
      { query: 'insert into project_meta (key, value) values (?, ?)' },
      { params: ['other_key', CANONICAL_MANIFEST] },
      { params: ['migration_manifest', ` ${CANONICAL_MANIFEST}`] },
    ];

    for (const override of nearMisses) {
      const openResult = JSON.parse(await open.execute(insertInput(override) as any, ctx as any));
      expect(openResult.error).toBeDefined();
      await expect(mcp.handler(insertInput(override))).rejects.toThrow();
    }
    for (const db of [openDb, mcpDb]) {
      expect(db.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'",
      ).get()!.count).toBe(0);
      expect(db.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta'",
      ).get()!.count).toBe(0);
    }
  });

  test('both routes reject lifecycle conflicts and the MCP definition handler cannot request maintenance', async () => {
    openDb.exec("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'");
    mcpDb.exec("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'");
    const { open, mcp, ctx } = surfaces();

    const openResult = JSON.parse(await open.execute(insertInput() as any, ctx as any));
    expect(openResult.error).toContain('migration_status');
    await expect(mcp.handler(insertInput())).rejects.toThrow(/migration_status/);
    await expect(mcp.handler({
      query: "UPDATE project_meta SET value = 'x' WHERE key = 'migration_status'",
      mode: 'maintenance',
      write_tables: ['project_meta'],
      reason: 'MCP must not expose maintenance',
    })).rejects.toThrow(/maintenance mode must route through the sams_sql plugin handler/);
  });

  test('the MCP definition handler shares the core and rejects invalid route discriminants before any database effect', async () => {
    const { mcp } = surfaces();
    const ordinary = {
      query: "UPDATE project_meta SET value = 'changed' WHERE key = 'current_phase'",
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'MCP invalid-discriminant regression',
    };
    for (const mode of ['Write', 'bogus', '']) {
      await expect(mcp.handler({ ...ordinary, mode })).rejects.toThrow(/invalid_mode/);
    }

    const forge = {
      query: "UPDATE OR REPLACE project_meta SET value=?, key='migration_manifest' WHERE key='current_phase'",
      params: ['evil'],
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'MCP invalid-target manifest-forge regression',
    };
    for (const target of ['Project', 'bogus', '']) {
      await expect(mcp.handler({ ...forge, target })).rejects.toThrow(/invalid_target/);
    }

    expect(mcpDb.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe('initial');
    expect(mcpDb.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'",
    ).get()!.count).toBe(0);
    expect(mcpDb.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta'",
    ).get()!.count).toBe(0);
  });

  test('the MCP definition handler treats null route discriminants as omitted defaults', async () => {
    const { mcp } = surfaces();
    const readResult = await mcp.handler({
      query: "SELECT value FROM project_meta WHERE key = 'current_phase'",
      mode: null,
      target: null,
    }) as any;
    expect(readResult.rows).toEqual([{ value: 'initial' }]);

    const result = await mcp.handler(insertInput({ target: null })) as any;
    expect(result.row_count).toBe(1);
    expect(mcpDb.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'migration_manifest'",
    ).get()!.value).toBe(CANONICAL_MANIFEST);
  });
});
