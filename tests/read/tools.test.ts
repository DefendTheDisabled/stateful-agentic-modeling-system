/**
 * Module 4 — Read Tools Tests
 *
 * Tests: getState, executeSamsSQL
 * CP-012: queryEntries and getDelta removed (absorbed into sams_search / sams_sql)
 * Includes sams_sql security: readonly success, write rejection, governed write, EXPLAIN
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getState, executeSamsSQL } from '../../src/read/tools.js';
import { openReadonly } from '../../src/core/database.js';
import { SqlSecurityError } from '../../src/errors.js';

let db: Database;
let readonlyDb: Database;

beforeAll(() => {
  const result = createTestDb();
  db = result.db;

  seedProjectMeta(db);
  seedEntries(db, GOLDEN_ENTRIES);

  // Create a second in-memory DB that shares the same data for readonly testing
  // Since in-memory DBs are isolated, we use the same db with a readonly simulation
  // For testing, we'll use the same db for both read and write (in-memory limitation)
  readonlyDb = db; // In real production, this would be openReadonly(dbPath)
});

afterAll(() => {
  cleanupDb(db);
});

// ─── getState tests ──────────────────────────────────────────

describe('getState', () => {
  test('retrieves entries by entry_ids', () => {
    const result = getState(db, {
      entry_ids: ['test-entry-001', 'test-entry-003'],
    });

    expect(result.entries.length).toBe(2);
    const ids = result.entries.map((e: any) => e.entry_id);
    expect(ids).toContain('test-entry-001');
    expect(ids).toContain('test-entry-003');
  });

  test('returns full entry fields', () => {
    const result = getState(db, {
      entry_ids: ['test-entry-001'],
    });

    const entry = result.entries[0];
    expect(entry.entry_id).toBe('test-entry-001');
    expect(entry.type).toBe('decision');
    expect(entry.title).toBe('Motion strategy: file for summary judgment');
    expect(entry.content).toContain('Decision to file motion');
    expect(entry.confidence).toBe(0.9);
    expect(entry.epistemic_status).toBe('verified');
    expect(entry.section).toBe('decisions');
  });

  test('returns empty for non-existent entry_ids', () => {
    const result = getState(db, {
      entry_ids: ['nonexistent-entry-999'],
    });

    expect(result.entries.length).toBe(0);
  });

  test('returns empty for empty entry_ids array', () => {
    const result = getState(db, {
      entry_ids: [],
    });

    expect(result.entries.length).toBe(0);
  });

  test('parses JSON tags field', () => {
    const result = getState(db, {
      entry_ids: ['test-entry-001'],
    });

    const entry = result.entries[0];
    expect(Array.isArray(entry.tags)).toBe(true);
    expect(entry.tags).toContain('strategy');
  });

  test('include_history returns history records', () => {
    // First add a history record
    const entryRow = db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001');

    db.query<null, [number, number, string, string, string, string]>(
      `INSERT INTO state_history (state_entry_id, sequence_number, field_changed, old_value, new_value, actor_type)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(entryRow!.id, 1, 'content', 'old content', 'new content', 'agent');

    const result = getState(db, {
      entry_ids: ['test-entry-001'],
      include_history: true,
    });

    const entry = result.entries[0];
    expect(entry.history).toBeDefined();
    expect(entry.history.length).toBeGreaterThan(0);
    expect(entry.history[0].field_changed).toBe('content');
  });

  test('include_lineage returns lineage records', () => {
    const entryRow = db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-004');
    const sourceRow = db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001');

    db.query<null, [number, number, string]>(
      `INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, contribution_type)
       VALUES (?, ?, ?)`
    ).run(entryRow!.id, sourceRow!.id, 'primary');

    const result = getState(db, {
      entry_ids: ['test-entry-004'],
      include_lineage: true,
    });

    const entry = result.entries[0];
    expect(entry.lineage).toBeDefined();
    expect(entry.lineage.length).toBeGreaterThan(0);
    expect(entry.lineage[0].source_entry_id).toBe('test-entry-001');
  });

  test('include_related returns coactivation pairs', () => {
    // Add coactivation pair
    db.query<null, [string, string]>(
      `INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count)
       VALUES (?, ?, 5)`
    ).run('test-entry-001', 'test-entry-003');

    const result = getState(db, {
      entry_ids: ['test-entry-001'],
      include_related: true,
    });

    const entry = result.entries[0];
    expect(entry.related_entries).toBeDefined();
    expect(entry.related_entries.length).toBeGreaterThan(0);
    expect(entry.related_entries[0].relationship_type).toBe('coactivation');
    expect(entry.related_entries[0].coactivation_count).toBe(5);
  });

  test('bypasses injection tier filtering — retrieves all entries by ID', () => {
    // ALWAYS_LOADED entries (test-entry-002, 010) should be retrievable
    const result = getState(db, {
      entry_ids: ['test-entry-002', 'test-entry-010'],
    });

    expect(result.entries.length).toBe(2);
  });
});

// ─── executeSamsSQL tests ────────────────────────────────────

describe('executeSamsSQL', () => {
  describe('read mode', () => {
    test('SELECT query succeeds', () => {
      const result = executeSamsSQL(db, readonlyDb, {
        query: 'SELECT entry_id, type, title FROM state_entries WHERE type = ? LIMIT 5',
        params: ['decision'],
      });

      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.columns).toContain('entry_id');
      expect(result.columns).toContain('type');
      expect(result.columns).toContain('title');
    });

    test('WITH CTE query succeeds', () => {
      const result = executeSamsSQL(db, readonlyDb, {
        query: `WITH recent AS (
          SELECT entry_id, type FROM state_entries ORDER BY modified_at DESC LIMIT 5
        ) SELECT * FROM recent`,
      });

      expect(result.rows.length).toBeGreaterThan(0);
    });

    test('PRAGMA query succeeds', () => {
      const result = executeSamsSQL(db, readonlyDb, {
        query: 'PRAGMA table_info(state_entries)',
      });

      expect(result.rows.length).toBeGreaterThan(0);
    });

    test('write attempt in read mode rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'INSERT INTO state_entries (entry_id, content, actor_type) VALUES (?, ?, ?)',
          params: ['hacked', 'hacked content', 'agent'],
        })
      ).toThrow(SqlSecurityError);
    });

    test('UPDATE in read mode rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'UPDATE state_entries SET content = ? WHERE entry_id = ?',
          params: ['hacked', 'test-entry-001'],
        })
      ).toThrow(SqlSecurityError);
    });

    test('DELETE in read mode rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'DELETE FROM state_entries WHERE entry_id = ?',
          params: ['test-entry-001'],
        })
      ).toThrow(SqlSecurityError);
    });

    test('row count returned correctly', () => {
      const result = executeSamsSQL(db, readonlyDb, {
        query: 'SELECT entry_id FROM state_entries',
      });

      expect(result.row_count).toBe(result.rows.length);
    });
  });

  describe('security - forbidden statements', () => {
    test('DROP TABLE rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'DROP TABLE state_entries',
        })
      ).toThrow(SqlSecurityError);
    });

    test('ALTER TABLE rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'ALTER TABLE state_entries ADD COLUMN evil TEXT',
        })
      ).toThrow(SqlSecurityError);
    });

    test('CREATE TABLE rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'CREATE TABLE evil (id INTEGER PRIMARY KEY)',
        })
      ).toThrow(SqlSecurityError);
    });

    test('ATTACH rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'ATTACH DATABASE ":memory:" AS evil',
        })
      ).toThrow(SqlSecurityError);
    });

    test('load_extension rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: "SELECT load_extension('/path/to/evil')",
        })
      ).toThrow(SqlSecurityError);
    });

    test('multi-statement (semicolon) rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'SELECT 1; DROP TABLE state_entries',
        })
      ).toThrow(SqlSecurityError);
    });

    test('terminal semicolon on a single SELECT is rejected as multi_statement', () => {
      try {
        executeSamsSQL(db, readonlyDb, { query: 'SELECT 1;' });
        throw new Error('Expected terminal semicolon rejection');
      } catch (error) {
        expect(error).toBeInstanceOf(SqlSecurityError);
        expect((error as SqlSecurityError).violation).toBe('multi_statement');
      }
    });

    test('semicolon inside a single-quoted literal is accepted', () => {
      const result = executeSamsSQL(db, readonlyDb, { query: "SELECT ';' AS literal_value" });
      expect(result.rows).toEqual([{ literal_value: ';' }]);
    });

    test('semicolon-free SELECT is accepted', () => {
      const result = executeSamsSQL(db, readonlyDb, { query: 'SELECT 1 AS value' });
      expect(result.rows).toEqual([{ value: 1 }]);
    });
  });

  describe('write mode - governed writes', () => {
    test('rejects malformed write params with an indexed error and zero effects', () => {
      let toJSONCalls = 0;
      const lyingObject = {
        toJSON: () => {
          toJSONCalls += 1;
          return 'not-the-bound-value';
        },
      };
      const invalidValues: Array<{ value: unknown; label: string }> = [
        { value: {}, label: 'object' },
        { value: [['nested']], label: 'array' },
        { value: lyingObject, label: 'object' },
        { value: new Number(7), label: 'object' },
        { value: new Uint8Array([1, 2, 3]), label: 'Uint8Array' },
        { value: undefined, label: 'undefined' },
        { value: Symbol('bad'), label: 'symbol' },
        { value: () => 1, label: 'function' },
        { value: Number.NaN, label: 'number' },
        { value: Number.POSITIVE_INFINITY, label: 'number' },
        { value: 1n << 63n, label: 'bigint' },
      ];

      const beforeRows = db.query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM session_agents',
      ).get()!.count;
      const beforeAudits = db.query<{ count: number }, []>(
        'SELECT COUNT(*) AS count FROM tool_write_log',
      ).get()!.count;

      for (const { value, label } of invalidValues) {
        let caught: unknown;
        try {
          executeSamsSQL(db, readonlyDb, {
            query: 'DELETE FROM session_agents WHERE id = ? AND agent_id = ?',
            params: [-999, value] as any,
            mode: 'write',
            write_tables: ['session_agents'],
            reason: 'CP-067 malformed project param regression',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(SqlSecurityError);
        expect((caught as SqlSecurityError).violation).toBe('invalid_sql_param');
        expect((caught as Error).message).toContain('params[1]');
        expect((caught as Error).message).toContain(`received ${label}`);
        expect(db.query<{ count: number }, []>(
          'SELECT COUNT(*) AS count FROM session_agents',
        ).get()!.count).toBe(beforeRows);
        expect(db.query<{ count: number }, []>(
          'SELECT COUNT(*) AS count FROM tool_write_log',
        ).get()!.count).toBe(beforeAudits);
      }
      expect(toJSONCalls).toBe(0);
    });

    test('writes every supported scalar from one validated snapshot and audits bigint deterministically', () => {
      const sessionId = 'cp067-scalar-session';
      const largeId = 9223372036854775806n;
      db.prepare(
        'INSERT OR IGNORE INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)',
      ).run(sessionId, '2026-07-19T23:29:30-06:00', '2026-07-19T23:29:30-06:00');

      const inserted = executeSamsSQL(db, readonlyDb, {
        query: 'INSERT INTO session_agents (id, session_id, agent_id, task_type) VALUES (?, ?, ?, ?)',
        params: [largeId, sessionId, 'CP-067-GPT', null],
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'CP-067 scalar insert',
      });
      expect(inserted.row_count).toBe(1);
      expect(db.query<{ id_text: string }, [string]>(
        'SELECT CAST(id AS TEXT) AS id_text FROM session_agents WHERE CAST(id AS TEXT) = ?',
      ).get(largeId.toString())!.id_text).toBe(largeId.toString());

      const updated = executeSamsSQL(db, readonlyDb, {
        query: 'UPDATE session_agents SET notes = ? WHERE id = ? AND ? = 1 AND ? IS NULL AND ? = 42',
        params: ['scalar-roundtrip', largeId, true, null, 42],
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'CP-067 scalar update',
      });
      expect(updated.row_count).toBe(1);
      expect(db.query<{ notes: string }, [string]>(
        'SELECT notes FROM session_agents WHERE CAST(id AS TEXT) = ?',
      ).get(largeId.toString())!.notes).toBe('scalar-roundtrip');

      const audit = db.query<{ params_json: string }, []>(
        'SELECT params_json FROM tool_write_log ORDER BY id DESC LIMIT 1',
      ).get()!;
      expect(JSON.parse(audit.params_json)).toEqual([
        'scalar-roundtrip',
        { $sams_sql_param: 'bigint', decimal: largeId.toString() },
        true,
        null,
        42,
      ]);
      expect(audit.params_json).toBe(
        `["scalar-roundtrip",{"$sams_sql_param":"bigint","decimal":"${largeId.toString()}"},true,null,42]`,
      );
    });

    test('INSERT into session_agents succeeds', () => {
      // First ensure a session exists
      try {
        db.query<null, [string, string, string]>(
          `INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)`
        ).run('test-sql-session', '2026-03-06T10:00:00', '2026-03-06T10:00:00');
      } catch { /* may already exist */ }

      const result = executeSamsSQL(db, readonlyDb, {
        query: `INSERT INTO session_agents (session_id, agent_id, agent_role, task_type)
                VALUES (?, ?, ?, ?)`,
        params: ['test-sql-session', 'Associate-Opus', 'associate', 'review'],
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'Testing governed write',
      });

      expect(result.row_count).toBe(1);
      expect(result.write_audit_id).toBeDefined();
      expect(result.write_audit_id).toMatch(/^wlog:/);
    });

    test('session_agents FK failure returns specific diagnostic', () => {
      expect(() => executeSamsSQL(db, readonlyDb, {
        query: `INSERT INTO session_agents (session_id, agent_id, agent_role, task_type)
                VALUES (?, ?, ?, ?)`,
        params: ['missing-session-for-fk', 'Associate-Opus', 'associate', 'review'],
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'Testing FK diagnostic',
      })).toThrow(/session_id does not exist in sessions/);
    });

    test('INSERT into validation_findings_api succeeds', () => {
      const result = executeSamsSQL(db, readonlyDb, {
        query: `INSERT INTO validation_findings_api (
                  finding_id, entry_id, session_id, finding_type,
                  severity, disposition, detected_by_agent
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: ['VF-TEST-001', 'test-entry-001', 'test-sql-session',
                 'factual_error', 'medium', 'open', 'Associate-GPT'],
        mode: 'write',
        write_tables: ['validation_findings_api'],
        reason: 'Testing governed write to API view',
      });

      expect(result.row_count).toBe(1);
      expect(result.write_audit_id).toBeDefined();
    });

    test('INSERT into state_entries rejected (not in allowed tables)', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: `INSERT INTO state_entries (entry_id, content, actor_type, type)
                  VALUES (?, ?, ?, ?)`,
          params: ['hacked-entry', 'hacked content', 'agent', 'observation'],
          mode: 'write',
          write_tables: ['state_entries'],
          reason: 'Attempted state write',
        })
      ).toThrow(SqlSecurityError);
    });

    test('write mode without write_tables rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: `INSERT INTO session_agents (session_id, agent_id) VALUES (?, ?)`,
          params: ['ses', 'agent'],
          mode: 'write',
          reason: 'Missing write_tables',
        })
      ).toThrow(SqlSecurityError);
    });

    test('write to undeclared table rejected', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: `INSERT INTO session_agents (session_id, agent_id) VALUES (?, ?)`,
          params: ['ses', 'agent'],
          mode: 'write',
          write_tables: ['delegation_events'], // Declared != target
          reason: 'Wrong table declared',
        })
      ).toThrow(SqlSecurityError);
    });

    test('DELETE rejected on INSERT-only tables', () => {
      // validation_findings_api only allows INSERT — DELETE should be rejected
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'DELETE FROM validation_findings_api WHERE id = ?',
          params: [1],
          mode: 'write',
          write_tables: ['validation_findings_api'],
          reason: 'Attempted delete on INSERT-only table',
        })
      ).toThrow(SqlSecurityError);
    });

    test('DELETE succeeds on session_agents (CP-037 governance)', () => {
      // session_agents allows INSERT, UPDATE, DELETE
      const result = executeSamsSQL(db, readonlyDb, {
        query: 'DELETE FROM session_agents WHERE id = ?',
        params: [-1],  // Non-existent row — safe
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'CP-037 governance test',
      });
      expect(result.row_count).toBe(0);
    });

    test('write audit log records the operation', () => {
      try {
        db.query<null, [string, string, string]>(
          `INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)`
        ).run('test-audit-session', '2026-03-06T10:00:00', '2026-03-06T10:00:00');
      } catch { /* may already exist */ }

      executeSamsSQL(db, readonlyDb, {
        query: `INSERT INTO session_agents (session_id, agent_id, agent_role)
                VALUES (?, ?, ?)`,
        params: ['test-audit-session', 'Test-Agent', 'assistant'],
        mode: 'write',
        write_tables: ['session_agents'],
        reason: 'Audit test',
      });

      const auditLog = db.query<{ target_table: string; reason: string }, []>(
        `SELECT target_table, reason FROM tool_write_log
         ORDER BY id DESC LIMIT 1`
      ).get();

      expect(auditLog).toBeDefined();
      expect(auditLog!.target_table).toBe('session_agents');
      expect(auditLog!.reason).toBe('Audit test');
    });
  });
});
