/**
 * CP-037 Session Tool Enhancements — Tests
 *
 * Tests: resolveProjectFilter, session_list enhancements (project/origin/parent_id),
 *        session_search project routing, session_info project metadata,
 *        MCP definition-scaffold session tools, sams_sql session_agents governance.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  resolveOpenCodeProjectId,
  resolveProjectFilter,
  buildProjectNameMap,
  sessionList,
  sessionRead,
  sessionSearch,
  sessionSearchWithProject,
  sessionInfo,
} from '../../src/session/session-access.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { executeSamsSQL } from '../../src/read/tools.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  PROJECT_PATHS,
  JAN_18_11AM,
  MIN,
  PROJECT_DIRS,
  testOwnership,
} from './session-test-helpers.js';

// ─── Shared Test State ─────────────────────────────────────────

/** CP-stm-094 E4: current scope = MAIN's directory plus its own-certified ids (none needed here). */
const MAIN_SCOPE = { ownership: testOwnership(), ownIds: [] as string[] };

let sessionDb: Database;
let samsDb: Database;
let federationDb: Database;
let vecAvailable: boolean;

const TEST_PROJECT_UUID = 'uuid-test-main-project';
const TEST_PROJECT_NAME = 'test-main-project';

/** Create a minimal federation DB for testing */
function createFederationDb(): Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      db_relative TEXT NOT NULL DEFAULT '.state/sams.db',
      git_remote TEXT,
      git_common_dir TEXT,
      schema_version INTEGER DEFAULT 1,
      entry_count INTEGER DEFAULT 0,
      last_accessed TEXT,
      last_synced TEXT,
      state_summary TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE project_groups (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE project_group_members (
      group_id INTEGER NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      PRIMARY KEY (group_id, project_id)
    );
    CREATE TABLE path_history (
      id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      old_path TEXT NOT NULL,
      new_path TEXT NOT NULL,
      detected_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Register test projects
  db.prepare(
    'INSERT INTO projects (id, name, path) VALUES (?, ?, ?)'
  ).run(TEST_PROJECT_UUID, TEST_PROJECT_NAME, PROJECT_PATHS.MAIN);
  db.prepare(
    'INSERT INTO projects (id, name, path) VALUES (?, ?, ?)'
  ).run('uuid-other-project', 'other-project', PROJECT_PATHS.OTHER);

  return db;
}

beforeAll(() => {
  // OpenCode DB: session, message, part, todo tables with test data
  sessionDb = createOpenCodeTestDb();
  seedOpenCodeData(sessionDb);

  // SAMS DB: full schema
  const sams = createTestDb();
  samsDb = sams.db;
  vecAvailable = sams.vecAvailable;
  seedProjectMeta(samsDb, 'test-project');
  // Add project_uuid and project_name for resolveProjectFilter
  samsDb.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', ?)").run(TEST_PROJECT_UUID);
  samsDb.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_name', ?)").run(TEST_PROJECT_NAME);
  ensureSessionFTS(samsDb);

  // Federation DB
  federationDb = createFederationDb();
});

afterAll(() => {
  sessionDb.close();
  cleanupDb(samsDb);
  federationDb.close();
});

// ─── resolveProjectFilter (C-15) ──────────────────────────────

describe('resolveProjectFilter', () => {
  const currentProject = {
    projectPath: PROJECT_PATHS.MAIN,
    projectName: TEST_PROJECT_NAME,
    samsProjectUuid: TEST_PROJECT_UUID,
  };

  test('undefined → current project with OpenCode ID', () => {
    const result = resolveProjectFilter(undefined, currentProject, federationDb, sessionDb);
    expect('scope' in result && result.scope === 'current').toBe(true);
    if ('scope' in result && result.scope !== 'all') {
      expect(result.projectName).toBe(TEST_PROJECT_NAME);
      expect(result.samsProjectUuid).toBe(TEST_PROJECT_UUID);
      expect(result.opencodeProjectId).toBe(PROJECT_IDS.MAIN);
    }
  });

  test("'all' → scope: all", () => {
    const result = resolveProjectFilter('all', currentProject, federationDb, sessionDb);
    expect(result).toEqual({ scope: 'all' });
  });

  test('resolves by project name', () => {
    const result = resolveProjectFilter('other-project', currentProject, federationDb, sessionDb);
    expect('scope' in result && result.scope === 'single').toBe(true);
    if ('scope' in result && result.scope !== 'all') {
      expect(result.projectName).toBe('other-project');
      expect(result.samsProjectUuid).toBe('uuid-other-project');
      expect(result.opencodeProjectId).toBe(PROJECT_IDS.OTHER);
    }
  });

  test('resolves by project path', () => {
    const result = resolveProjectFilter(PROJECT_PATHS.OTHER, currentProject, federationDb, sessionDb);
    expect('scope' in result && result.scope === 'single').toBe(true);
    if ('scope' in result && result.scope !== 'all') {
      expect(result.projectName).toBe('other-project');
    }
  });

  test('resolves by project UUID', () => {
    const result = resolveProjectFilter('uuid-other-project', currentProject, federationDb, sessionDb);
    expect('scope' in result && result.scope === 'single').toBe(true);
    if ('scope' in result && result.scope !== 'all') {
      expect(result.projectName).toBe('other-project');
      expect(result.samsProjectUuid).toBe('uuid-other-project');
    }
  });

  test('returns error for unknown project', () => {
    const result = resolveProjectFilter('nonexistent', currentProject, federationDb, sessionDb);
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error).toContain('not found in federation');
    }
  });

  test('returns error when federation DB not available', () => {
    const result = resolveProjectFilter('other-project', currentProject, null, sessionDb);
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error).toContain('Federation database not available');
    }
  });

  test('returns ambiguity error for duplicate names', () => {
    // Insert a second project with the same name
    federationDb.prepare(
      'INSERT INTO projects (id, name, path) VALUES (?, ?, ?)'
    ).run('uuid-ambiguous', TEST_PROJECT_NAME, '/ambiguous/path');

    const result = resolveProjectFilter(TEST_PROJECT_NAME, currentProject, federationDb, sessionDb);
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error).toContain('Ambiguous');
      expect(result.error).toContain('2 matches');
    }

    // Clean up
    federationDb.prepare('DELETE FROM projects WHERE id = ?').run('uuid-ambiguous');
  });

  test('null sessionDb → opencodeProjectId is null', () => {
    const result = resolveProjectFilter(undefined, currentProject, federationDb, null);
    expect('scope' in result && result.scope === 'current').toBe(true);
    if ('scope' in result && result.scope !== 'all') {
      expect(result.opencodeProjectId).toBeNull();
    }
  });
});

// ─── buildProjectNameMap ───────────────────────────────────────

describe('buildProjectNameMap', () => {
  test('builds map from federation projects', () => {
    const map = buildProjectNameMap(federationDb, sessionDb);
    expect(map.get(PROJECT_IDS.MAIN)).toBe(TEST_PROJECT_NAME);
    expect(map.get(PROJECT_IDS.OTHER)).toBe('other-project');
  });

  test('returns empty map when federation DB is null', () => {
    const map = buildProjectNameMap(null, sessionDb);
    expect(map.size).toBe(0);
  });
});

// ─── session_list enhancements (C-12) ─────────────────────────

describe('session_list enhancements', () => {
  test('includes origin field for all sessions', () => {
    const results = sessionList(sessionDb, {}, MAIN_SCOPE);
    expect(results.length).toBe(4); // 3 direct + 1 delegated
    for (const r of results) {
      expect(['direct', 'delegated']).toContain(r.origin);
    }
  });

  test('delegated session has origin=delegated and parent_id', () => {
    const results = sessionList(sessionDb, {}, MAIN_SCOPE);
    const s4 = results.find(r => r.session_id === SESSION_IDS.S4)!;
    expect(s4).toBeDefined();
    expect(s4.origin).toBe('delegated');
    expect(s4.parent_id).toBe(SESSION_IDS.S1);
  });

  test('direct sessions have origin=direct and no parent_id', () => {
    const results = sessionList(sessionDb, {}, MAIN_SCOPE);
    const s1 = results.find(r => r.session_id === SESSION_IDS.S1)!;
    expect(s1.origin).toBe('direct');
    expect(s1.parent_id).toBeUndefined();
  });

  test('origin=direct filters to non-delegated sessions', () => {
    const results = sessionList(sessionDb, { origin: 'direct' }, MAIN_SCOPE);
    expect(results.length).toBe(3);
    for (const r of results) {
      expect(r.origin).toBe('direct');
      expect(r.parent_id).toBeUndefined();
    }
  });

  test('origin=delegated filters to delegated sessions only', () => {
    const results = sessionList(sessionDb, { origin: 'delegated' }, MAIN_SCOPE);
    expect(results.length).toBe(1);
    expect(results[0].session_id).toBe(SESSION_IDS.S4);
    expect(results[0].origin).toBe('delegated');
    expect(results[0].parent_id).toBe(SESSION_IDS.S1);
  });

  test('project_name set from options.projectName', () => {
    const results = sessionList(sessionDb, {}, MAIN_SCOPE, { projectName: 'my-project' });
    for (const r of results) {
      expect(r.project_name).toBe('my-project');
    }
  });

  test('project_name set from options.projectNameMap', () => {
    const map = new Map<string, string>();
    map.set(PROJECT_IDS.MAIN, 'mapped-project');
    const results = sessionList(sessionDb, {}, null, { projectNameMap: map });
    const mainSessions = results.filter(r => r.project_name === 'mapped-project');
    expect(mainSessions.length).toBeGreaterThan(0);
  });

  test('project_name defaults to empty string without options', () => {
    const results = sessionList(sessionDb, {}, MAIN_SCOPE);
    for (const r of results) {
      expect(r.project_name).toBe('');
    }
  });

  test('origin filter combines with date filter', () => {
    const results = sessionList(
      sessionDb,
      { origin: 'direct', from_date: '2026-01-17' },
      MAIN_SCOPE,
    );
    expect(results.length).toBe(1);
    expect(results[0].session_id).toBe(SESSION_IDS.S3);
    expect(results[0].origin).toBe('direct');
  });

  test('all-mode (no projectId) returns sessions from all projects', () => {
    const results = sessionList(sessionDb, {});
    // All 4 sessions (3 direct + 1 delegated from proj_test, 0 from proj_other)
    expect(results.length).toBe(4);
  });
});

// ─── session_search with project (C-13) ────────────────────────

describe('session_search with project scoping', () => {
  test('current scope uses local sams.db', async () => {
    const resolved = resolveProjectFilter(undefined, {
      projectPath: PROJECT_PATHS.MAIN,
      projectName: TEST_PROJECT_NAME,
      samsProjectUuid: TEST_PROJECT_UUID,
    }, federationDb, sessionDb);

    // Should not throw — just returns empty (no indexed data in test sams.db)
    const results = await sessionSearchWithProject(
      sessionDb, samsDb, null, { query: 'authentication' }, resolved, federationDb,
    );
    expect(Array.isArray(results)).toBe(true);
  });

  test('all scope includes local results', async () => {
    const results = await sessionSearchWithProject(
      sessionDb, samsDb, null, { query: 'test' }, { scope: 'all' }, federationDb,
    );
    expect(Array.isArray(results)).toBe(false);
    expect(results).toHaveProperty('results');
    expect(results).toHaveProperty('partial_failures');
  });
});

// ─── session_info enhancements (C-14) ─────────────────────────

describe('session_info enhancements', () => {
  test('includes project metadata when federationDb provided', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 }, federationDb);
    expect(info).not.toBeNull();
    expect(info!.project_name).toBe(TEST_PROJECT_NAME);
    expect(info!.project_path).toBe(PROJECT_PATHS.MAIN);
    expect(info!.sams_project_uuid).toBe(TEST_PROJECT_UUID);
    expect(info!.opencode_project_id).toBe(PROJECT_IDS.MAIN);
  });

  test('direct session has origin=direct', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 }, federationDb);
    expect(info).not.toBeNull();
    expect(info!.origin).toBe('direct');
    expect(info!.parent_id).toBeUndefined();
  });

  test('delegated session has origin=delegated with parent_id', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S4 }, federationDb);
    expect(info).not.toBeNull();
    expect(info!.origin).toBe('delegated');
    expect(info!.parent_id).toBe(SESSION_IDS.S1);
    expect(info!.project_name).toBe(TEST_PROJECT_NAME);
  });

  test('without federationDb the project is unknown; the path is the session\'s own directory (CP-stm-094 E4)', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S1 });
    expect(info).not.toBeNull();
    expect(info!.project_name).toBe('');
    expect(info!.project_path).toBe(PROJECT_DIRS.MAIN);
    expect(info!.sams_project_uuid).toBe('');
    expect(info!.opencode_project_id).toBe(PROJECT_IDS.MAIN);
  });

  test('still returns existing fields correctly', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S3 }, federationDb);
    expect(info).not.toBeNull();
    expect(info!.title).toBe('Session tools redesign');
    expect(info!.message_count).toBe(5);
    expect(info!.has_todos).toBe(true);
    expect(info!.agents_used.sort()).toEqual(['build', 'oracle']);
  });

  test('delegated session message count and agents correct', () => {
    const info = sessionInfo(sessionDb, { session_id: SESSION_IDS.S4 }, federationDb);
    expect(info).not.toBeNull();
    expect(info!.message_count).toBe(2);
    expect(info!.agents_used).toEqual(['oracle']);
    expect(info!.has_todos).toBe(false);
  });

  test('returns null for non-existent session', () => {
    const info = sessionInfo(sessionDb, { session_id: 'ses_nonexistent' }, federationDb);
    expect(info).toBeNull();
  });
});

// ─── MCP Definition-Scaffold Session Tools (C-11) ─────────────

describe('MCP definition-scaffold session tools', () => {
  test('CP-065 MCP definition-handler sams_write schema is generic and executable with exact CREATE provenance', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
      federationDb,
    });
    const writeTool = tools.find(t => t.name === 'sams_write')!;
    const schema = writeTool.inputSchema as any;
    expect(schema.required).toEqual(['type', 'content']);
    expect(schema.properties.migration_source).toEqual({
      type: 'object',
      additionalProperties: true,
      description: 'Optional Markdown migration source. Load `/state-migration` for the closed contract.',
    });
    expect(schema.properties.migration_source.properties).toBeUndefined();

    const migrationSource = {
      file_path: 'legacy/project-state.md',
      heading_path: ['Project History', 'MCP'],
      line_range: [8, 14],
      migrated_at: '2026-07-18T13:00:00-06:00',
      migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
    };
    const result = await writeTool.handler({
      type: 'observation',
      content: 'CP-065 executable MCP migration provenance fixture.',
      migration_source: migrationSource,
      skip_audn: true,
    }) as any;
    expect(result.action).toBe('CREATE');
    const row = samsDb.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(result.entry_id)!;
    expect(JSON.parse(row.metadata).migration_source).toEqual(migrationSource);
  });

  test('CP-065 MCP definition-handler malformed input fails at writeEntry before database work', async () => {
    let databaseTouched = false;
    const poisonDb = new Proxy({} as Database, {
      get() {
        databaseTouched = true;
        throw new Error('database touched');
      },
    });
    const tools = createMCPTools({
      db: poisonDb,
      readDb: poisonDb,
      embeddingProvider: null,
      projectPath: PROJECT_PATHS.MAIN,
    });
    const writeTool = tools.find(t => t.name === 'sams_write')!;

    await expect(writeTool.handler({
      type: 'observation',
      content: 'Malformed MCP provenance must fail before database work.',
      target_project: 'unreachable-target',
      migration_source: { file_path: 'missing-fields.md' },
    })).rejects.toThrow(/migration_source\.heading_path/);
    expect(databaseTouched).toBe(false);
  });

  test('includes 4 session tools in tool list', () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
      federationDb,
    });

    const toolNames = tools.map(t => t.name);
    expect(toolNames).toContain('session_list');
    expect(toolNames).toContain('session_read');
    expect(toolNames).toContain('session_search');
    expect(toolNames).toContain('session_info');
  });

  test('session tools return error when sessionDb is null', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb: null,
      projectPath: PROJECT_PATHS.MAIN,
    });

    const sessionListTool = tools.find(t => t.name === 'session_list')!;
    const result = await sessionListTool.handler({});
    expect(result).toHaveProperty('error');
    expect((result as any).error).toContain('not available');

    const sessionReadTool = tools.find(t => t.name === 'session_read')!;
    const readResult = await sessionReadTool.handler({ session_id: 'test' });
    expect(readResult).toHaveProperty('error');

    const sessionSearchTool = tools.find(t => t.name === 'session_search')!;
    const searchResult = await sessionSearchTool.handler({ query: 'test' });
    expect(searchResult).toHaveProperty('error');

    const sessionInfoTool = tools.find(t => t.name === 'session_info')!;
    const infoResult = await sessionInfoTool.handler({ session_id: 'test' });
    expect(infoResult).toHaveProperty('error');
  });

  test('session_list via the MCP definition-handler route returns results', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
      federationDb,
    });

    const sessionListTool = tools.find(t => t.name === 'session_list')!;
    const result = await sessionListTool.handler({ limit: 10 }) as any[];
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(4);
    // Each result should have the new CP-037 fields
    for (const r of result) {
      expect(r).toHaveProperty('origin');
      expect(r).toHaveProperty('project_name');
    }
  });

  test('session_read via the MCP definition-handler route returns messages', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
    });

    const tool = tools.find(t => t.name === 'session_read')!;
    const result = await tool.handler({ session_id: SESSION_IDS.S1 }) as any[];
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(4); // 4 user/assistant messages (system excluded)
  });

  test('session_info via the MCP definition-handler route returns enriched metadata', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
      federationDb,
    });

    const tool = tools.find(t => t.name === 'session_info')!;
    const result = await tool.handler({ session_id: SESSION_IDS.S4 }) as any;
    expect(result).not.toBeNull();
    expect(result.origin).toBe('delegated');
    expect(result.parent_id).toBe(SESSION_IDS.S1);
    expect(result.project_name).toBe(TEST_PROJECT_NAME);
  });

  test('session_list via the MCP definition-handler route with project=all returns all sessions', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      projectPath: PROJECT_PATHS.MAIN,
      federationDb,
    });

    const tool = tools.find(t => t.name === 'session_list')!;
    const result = await tool.handler({ project: 'all' }) as any[];
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(4);
  });

  test('session tools return error when projectPath is missing', async () => {
    const tools = createMCPTools({
      db: samsDb,
      readDb: samsDb,
      embeddingProvider: null,
      sessionDb,
      // projectPath deliberately omitted
    });

    const tool = tools.find(t => t.name === 'session_list')!;
    const result = await tool.handler({});
    expect(result).toHaveProperty('error');
  });
});

// ─── sams_sql session_agents governance (C-16) ─────────────────

describe('sams_sql session_agents governance', () => {
  const SA_SESSION = 'ses_sa_governance_test';

  // Insert a sessions row to satisfy FK constraint on session_agents
  test('setup: create session for FK', () => {
    samsDb.prepare(
      `INSERT OR IGNORE INTO sessions (id, started_at) VALUES (?, datetime('now'))`
    ).run(SA_SESSION);
  });

  test('allows INSERT to session_agents in write mode', () => {
    const result = executeSamsSQL(samsDb, samsDb, {
      query: `INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes)
              VALUES ('${SA_SESSION}', 'agent_test', 'associate', 'review', 'Test task', 'high', 'Test notes')`,
      mode: 'write',
      write_tables: ['session_agents'],
      reason: 'Test CP-037 session_agents governance',
    });
    expect(result).not.toHaveProperty('error');
  });

  test('allows UPDATE on session_agents in write mode', () => {
    const result = executeSamsSQL(samsDb, samsDb, {
      query: `UPDATE session_agents SET notes = 'Updated notes' WHERE session_id = '${SA_SESSION}' AND agent_id = 'agent_test'`,
      mode: 'write',
      write_tables: ['session_agents'],
      reason: 'Test CP-037 session_agents UPDATE',
    });
    expect(result).not.toHaveProperty('error');
  });

  test('allows DELETE on session_agents in write mode', () => {
    const result = executeSamsSQL(samsDb, samsDb, {
      query: `DELETE FROM session_agents WHERE session_id = '${SA_SESSION}' AND agent_id = 'agent_test'`,
      mode: 'write',
      write_tables: ['session_agents'],
      reason: 'Cleanup test data',
    });
    expect(result).not.toHaveProperty('error');
  });

  test('rejects session_agents write in read mode', () => {
    expect(() => {
      executeSamsSQL(samsDb, samsDb, {
        query: `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('${SA_SESSION}', 'agent_test', 'associate')`,
        mode: 'read',
      });
    }).toThrow();
  });
});
