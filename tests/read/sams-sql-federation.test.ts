/**
 * sams_sql Federation Target Tests (CP-019)
 *
 * Tests the target='federation' parameter for executing governed SQL
 * against federation.db with registry-specific write permissions.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { openFederation, openFederationReadonly } from '../../src/core/federation.js';
import { executeSamsSQL } from '../../src/read/tools.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext } from '../../src/types.js';

let db: Database;
let readonlyDb: Database;
let federationDb: Database;
let federationReadDb: Database;
let testDtdRoot: string;

const mockSessionContext: SessionContext = {
  session_id: 'test-session-fed-001',
  project_path: '/test/project',
  session_index: 1,
  session_injected: false,
  agent_name: 'test-agent',
  entries_created: 0,
  entries_modified: 0,
  entries_accessed: 0,
  queries_executed: 0,
  entries_loaded: 0,
  context_peak_pct: null,
  last_activity_at: new Date().toISOString(),
  recent_term_windows: new Map(),
  recentTurns: [],
  last_critical_check_at: null,
  message_count: 0,
};

beforeAll(() => {
  // Project DB
  const result = createTestDb();
  db = result.db;
  readonlyDb = db; // In-memory testing
  seedProjectMeta(db);

  // Federation DB
  testDtdRoot = join(tmpdir(), `sams-fed-sql-test-${Date.now()}`);
  mkdirSync(testDtdRoot, { recursive: true });
  federationDb = openFederation(testDtdRoot);
  federationDb.exec('PRAGMA foreign_keys = ON');
  federationReadDb = openFederationReadonly(testDtdRoot);
});

afterAll(() => {
  cleanupDb(db);
  try { federationDb.close(); } catch { /* ignore */ }
  try { federationReadDb.close(); } catch { /* ignore */ }
  try { rmSync(testDtdRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─── Read Mode Tests ────────────────────────────────────────

describe('sams_sql federation read', () => {
  test('read mode queries federation.db', () => {
    const result = executeSamsSQL(db, readonlyDb, {
      query: "SELECT COUNT(*) as c FROM registry_entries",
      target: 'federation',
      mode: 'read',
    }, null, federationDb, federationReadDb);
    expect(result.rows).toBeDefined();
    expect(result.row_count).toBeGreaterThanOrEqual(0);
    expect(result.columns).toContain('c');
  });

  test('read from federation tables succeeds', () => {
    const result = executeSamsSQL(db, readonlyDb, {
      query: "SELECT COUNT(*) as c FROM projects",
      target: 'federation',
      mode: 'read',
    }, null, federationDb, federationReadDb);
    expect(result.rows).toBeDefined();
  });

  test('federation unavailable throws error', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "SELECT 1 FROM registry_entries",
      target: 'federation',
      mode: 'read',
    }, null, null)).toThrow(/not available/i);
  });

  test('federation unavailable with undefined also throws', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "SELECT 1 FROM registry_entries",
      target: 'federation',
      mode: 'read',
    }, null, undefined as any)).toThrow(/not available/i);
  });
});

// ─── Write Mode — registry_entries ──────────────────────────

describe('sams_sql federation write — registry_entries', () => {
  test('INSERT on registry_entries succeeds', () => {
    const result = executeSamsSQL(db, readonlyDb, {
      query: "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type, created_by_agent) VALUES ('todo', 999, 'test todo', 'test content', 'user_directed', 'test-agent')",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'Test INSERT',
    }, mockSessionContext, federationDb);
    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:/);
  });

  test('UPDATE on registry_entries succeeds', () => {
    const result = executeSamsSQL(db, readonlyDb, {
      query: "UPDATE registry_entries SET status = 'done', completed_at = datetime('now'), modified_at = datetime('now') WHERE type_seq = 999 AND entry_type = 'todo'",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'Test UPDATE',
    }, mockSessionContext, federationDb);
    expect(result.row_count).toBe(1);
  });

  test('DELETE on registry_entries succeeds', () => {
    // Insert one to delete
    federationDb.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 998, 'to delete', 'c', 'user_directed')"
    ).run();

    const result = executeSamsSQL(db, readonlyDb, {
      query: "DELETE FROM registry_entries WHERE type_seq = 998 AND entry_type = 'todo'",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'Test DELETE',
    }, mockSessionContext, federationDb);
    expect(result.row_count).toBe(1);
  });
});

// ─── Write Mode — Junction Tables ───────────────────────────

describe('sams_sql federation write — junction tables', () => {
  test('INSERT on registry_project_associations succeeds', () => {
    // Ensure entry exists
    federationDb.prepare(
      "INSERT OR IGNORE INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('idea', 888, 'junction test', 'content', 'user_directed')"
    ).run();
    const entry = federationDb.prepare("SELECT id FROM registry_entries WHERE type_seq = 888 AND entry_type = 'idea'").get() as any;

    const result = executeSamsSQL(db, readonlyDb, {
      query: `INSERT OR IGNORE INTO registry_project_associations (registry_id, project_id) VALUES (${entry.id}, 'test-project')`,
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_project_associations'],
      reason: 'Test association INSERT',
    }, mockSessionContext, federationDb);
    expect(result.row_count).toBeGreaterThanOrEqual(0); // May be 0 if already exists
  });

  test('DELETE on registry_project_associations succeeds', () => {
    const result = executeSamsSQL(db, readonlyDb, {
      query: "DELETE FROM registry_project_associations WHERE project_id = 'test-project'",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_project_associations'],
      reason: 'Test association DELETE',
    }, mockSessionContext, federationDb);
    // May be 0 changes if nothing matches
    expect(result.row_count).toBeGreaterThanOrEqual(0);
  });

  test('UPDATE on registry_project_associations rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "UPDATE registry_project_associations SET project_id = 'new-project' WHERE registry_id = 1",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_project_associations'],
      reason: 'Should fail',
    }, mockSessionContext, federationDb)).toThrow(/not allowed/i);
  });

  test('INSERT on registry_cross_refs succeeds', () => {
    // Ensure two entries exist
    federationDb.prepare(
      "INSERT OR IGNORE INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 891, 'src', 'c', 'user_directed')"
    ).run();
    federationDb.prepare(
      "INSERT OR IGNORE INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 892, 'tgt', 'c', 'user_directed')"
    ).run();
    const src = federationDb.prepare("SELECT id FROM registry_entries WHERE type_seq = 891").get() as any;
    const tgt = federationDb.prepare("SELECT id FROM registry_entries WHERE type_seq = 892").get() as any;

    const result = executeSamsSQL(db, readonlyDb, {
      query: `INSERT OR IGNORE INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (${src.id}, ${tgt.id}, 'related')`,
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_cross_refs'],
      reason: 'Test cross-ref INSERT',
    }, mockSessionContext, federationDb);
    expect(result.row_count).toBeGreaterThanOrEqual(0);
  });

  test('UPDATE on registry_cross_refs rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "UPDATE registry_cross_refs SET ref_type = 'blocks' WHERE source_id = 1",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_cross_refs'],
      reason: 'Should fail',
    }, mockSessionContext, federationDb)).toThrow(/not allowed/i);
  });
});

// ─── Write Governance — Rejection Tests ─────────────────────

describe('sams_sql federation write governance', () => {
  test('malformed params reject with indexed errors and zero federation/audit effects', () => {
    let toJSONCalls = 0;
    const invalidValues = [
      {},
      [['nested']],
      { toJSON: () => { toJSONCalls += 1; return 'lie'; } },
      new Uint8Array([1, 2, 3]),
    ];
    const beforeRows = federationDb.query<{ count: number }, []>(
      'SELECT COUNT(*) AS count FROM registry_entries',
    ).get()!.count;
    const beforeAudits = db.query<{ count: number }, []>(
      'SELECT COUNT(*) AS count FROM tool_write_log',
    ).get()!.count;

    for (const value of invalidValues) {
      let caught: unknown;
      try {
        executeSamsSQL(db, readonlyDb, {
          query: 'INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES (?, ?, ?, ?, ?)',
          params: ['todo', 67001, value, 'content', 'user_directed'] as any,
          target: 'federation',
          mode: 'write',
          write_tables: ['registry_entries'],
          reason: 'CP-067 malformed federation param regression',
        }, mockSessionContext, federationDb);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SqlSecurityError);
      expect((caught as SqlSecurityError).violation).toBe('invalid_sql_param');
      expect((caught as Error).message).toContain('params[2]');
      expect(federationDb.query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM registry_entries',
      ).get()!.count).toBe(beforeRows);
      expect(db.query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM tool_write_log',
      ).get()!.count).toBe(beforeAudits);
    }
    expect(toJSONCalls).toBe(0);
  });

  test('supported scalars execute faithfully and federation audit tags bigint deterministically', () => {
    const typeSeq = 9223372036854775000n;
    const inserted = executeSamsSQL(db, readonlyDb, {
      query: 'INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES (?, ?, ?, ?, ?)',
      params: ['plan', typeSeq, 'CP-067 scalar plan', 'initial', 'user_directed'],
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'CP-067 federation scalar insert',
    }, mockSessionContext, federationDb);
    expect(inserted.row_count).toBe(1);
    expect(federationDb.query<{ seq_text: string }, [string]>(
      'SELECT CAST(type_seq AS TEXT) AS seq_text FROM registry_entries WHERE CAST(type_seq AS TEXT) = ?',
    ).get(typeSeq.toString())!.seq_text).toBe(typeSeq.toString());

    const updated = executeSamsSQL(db, readonlyDb, {
      query: 'UPDATE registry_entries SET content = ? WHERE entry_type = ? AND type_seq = ? AND ? = 1 AND ? IS NULL AND ? = 42',
      params: ['scalar-roundtrip', 'plan', typeSeq, true, null, 42],
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'CP-067 federation scalar update',
    }, mockSessionContext, federationDb);
    expect(updated.row_count).toBe(1);
    expect(federationDb.query<{ content: string }, [string]>(
      'SELECT content FROM registry_entries WHERE CAST(type_seq AS TEXT) = ?',
    ).get(typeSeq.toString())!.content).toBe('scalar-roundtrip');

    const audit = db.query<{ params_json: string; side_effects: string }, []>(
      'SELECT params_json, side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1',
    ).get()!;
    expect(JSON.parse(audit.params_json)).toEqual([
      'scalar-roundtrip',
      'plan',
      { $sams_sql_param: 'bigint', decimal: typeSeq.toString() },
      true,
      null,
      42,
    ]);
    expect(audit.params_json).toBe(
      `["scalar-roundtrip","plan",{"$sams_sql_param":"bigint","decimal":"${typeSeq.toString()}"},true,null,42]`,
    );
    expect(audit.side_effects).toBe('target:federation');
  });

  test('write on non-registry federation table rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "INSERT INTO projects (id, name, path) VALUES ('hack', 'hack', '/hack')",
      target: 'federation',
      mode: 'write',
      write_tables: ['projects'],
      reason: 'Should fail',
    }, mockSessionContext, federationDb)).toThrow(/not in the allowed/i);
  });

  test('write on user_preferences rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "INSERT INTO user_preferences (key, value) VALUES ('hack', 'val')",
      target: 'federation',
      mode: 'write',
      write_tables: ['user_preferences'],
      reason: 'Should fail',
    }, mockSessionContext, federationDb)).toThrow(/not in the allowed/i);
  });

  test('DDL on federation rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "DROP TABLE registry_entries",
      target: 'federation',
      mode: 'read',
    }, null, federationDb)).toThrow(/DROP.*not allowed/i);
  });

  test('multi-statement on federation rejected', () => {
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "SELECT 1; SELECT 2",
      target: 'federation',
      mode: 'read',
    }, null, federationDb)).toThrow(/multi-statement/i);
  });
});

// ─── Audit Logging ──────────────────────────────────────────

describe('sams_sql federation audit logging', () => {
  test('federation writes logged to project DB tool_write_log', () => {
    executeSamsSQL(db, readonlyDb, {
      query: "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('plan', 777, 'audit test', 'content', 'user_directed')",
      target: 'federation',
      mode: 'write',
      write_tables: ['registry_entries'],
      reason: 'Audit trail test',
    }, mockSessionContext, federationDb);

    // Check audit log in PROJECT db (not federation)
    const log = db.prepare(
      "SELECT * FROM tool_write_log WHERE target_table = 'registry_entries' ORDER BY id DESC LIMIT 1"
    ).get() as any;
    expect(log).toBeDefined();
    expect(log.tool_name).toBe('sams_sql');
    expect(log.statement_kind).toBe('INSERT');
    expect(log.side_effects).toContain('federation');
    expect(log.actor_id).toBe('test-agent');
    expect(log.reason).toBe('Audit trail test');
  });
});

// ─── Default Target Behavior ────────────────────────────────

describe('sams_sql default target', () => {
  test('omitted target defaults to project', () => {
    // This should query project db, not federation
    const result = executeSamsSQL(db, readonlyDb, {
      query: "SELECT COUNT(*) as c FROM project_meta",
      mode: 'read',
    }, null, federationDb);
    expect(result.rows).toBeDefined();
  });

  test('project target write still uses project governance', () => {
    // DELETE should be rejected on INSERT-only tables (validation_findings_api)
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "DELETE FROM validation_findings_api WHERE id = 1",
      target: 'project',
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'Should fail — INSERT-only table',
    }, mockSessionContext, federationDb)).toThrow(/DELETE is not allowed/);
  });

  test('project target ordinary write on session_agents is refused with the sams_assessment pointer (CP-stm-126)', () => {
    // CP-stm-126 C3 replaces CP-037's ordinary session_agents writes with sams_assessment.
    expect(() => executeSamsSQL(db, readonlyDb, {
      query: "DELETE FROM session_agents WHERE id = -1",
      target: 'project',
      mode: 'write',
      write_tables: ['session_agents'],
      reason: 'CP-stm-126 refusal',
    }, mockSessionContext, federationDb)).toThrow(/Assessments are recorded, corrected and deleted with sams_assessment\./);
  });
});
