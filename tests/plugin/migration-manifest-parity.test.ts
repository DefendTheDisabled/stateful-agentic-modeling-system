import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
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

// The MCP scaffold's second route (and the parity checks against it) was retired with src/plugin/mcp-bridge.ts in E1-B. Its invalid-route
// discriminant, null-discriminant and stray-maintenance checks were direct calls to executeSamsSQL and are pinned there:
// tests/read/migration-manifest-sql.test.ts and tests/read/maintenance.test.ts (T-04).
describe('CP-066 OpenCode sams_sql manifest insert and shared-core errors', () => {
  let openDb: Database;

  beforeEach(() => {
    openDb = prepareDb('cp066-opencode');
  });

  afterEach(() => {
    cleanupDb(openDb);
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
    return { open, ctx };
  }

  test('public property set retains manifest keys plus CP084 selectors/attribution while the description names the narrow exception', () => {
    const { open } = surfaces();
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
    expect(open.description).toContain('closed single-key value UPDATE grammar');
    expect(open.description).toContain('one exact insert-once migration_manifest exception');
    expect(open.description).toContain('generic project_meta INSERT remains forbidden');
    expect(open.description).toContain('rejects malformed non-scalar bind values');
  });

  test('the native route preserves the indexed shared-core malformed-param error', async () => {
    const { open, ctx } = surfaces();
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

    expect(openDb.query<{ count: number }, []>(
      'SELECT COUNT(*) AS count FROM tool_write_log',
    ).get()!.count).toBe(0);
  });

  test('the native route reaches the shared core and accepts the exact insert with audit semantics', async () => {
    const { open, ctx } = surfaces();
    const openResult = JSON.parse(await open.execute(insertInput() as any, ctx as any));
    expect(openResult.row_count).toBe(1);
    expect(openResult.write_audit_id).toMatch(/^wlog:/);

    expect(openDb.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'migration_manifest'",
    ).get()!.value).toBe(CANONICAL_MANIFEST);
    expect(openDb.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM tool_write_log WHERE statement_kind = 'INSERT' AND target_table = 'project_meta'",
    ).get()!.count).toBe(1);
  });

  test('the native route rejects the sampled near-misses with zero database effects', async () => {
    const { open, ctx } = surfaces();
    const nearMisses = [
      { query: 'insert into project_meta (key, value) values (?, ?)' },
      { params: ['other_key', CANONICAL_MANIFEST] },
      { params: ['migration_manifest', ` ${CANONICAL_MANIFEST}`] },
    ];

    for (const override of nearMisses) {
      const openResult = JSON.parse(await open.execute(insertInput(override) as any, ctx as any));
      expect(openResult.error).toBeDefined();
    }
    expect(openDb.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'",
    ).get()!.count).toBe(0);
    expect(openDb.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta'",
    ).get()!.count).toBe(0);
  });

  test('the native route rejects a manifest insert once the project is adopted (lifecycle conflict)', async () => {
    openDb.exec("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'");
    const { open, ctx } = surfaces();

    const openResult = JSON.parse(await open.execute(insertInput() as any, ctx as any));
    expect(openResult.error).toContain('migration_status');
  });
});
