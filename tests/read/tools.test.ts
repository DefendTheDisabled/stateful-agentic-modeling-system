/**
 * Module 4 — Read Tools Tests
 *
 * Tests: getState, executeSamsSQL
 * CP-012: queryEntries and getDelta removed (absorbed into sams_search / sams_sql)
 * Includes sams_sql security: readonly success, write rejection, governed write, EXPLAIN
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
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

  test('returns an error row for non-existent entry_ids', () => {
    const result = getState(db, {
      entry_ids: ['nonexistent-entry-999'],
    });

    expect(result.entries.length).toBe(1);
    expect(result.entries[0].error).toBeDefined();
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
      // CP-stm-126: session_agents left ordinary write mode, so this binds through delegation_events UPDATE.
      // A bigint bound inexactly would round and match no row, so row_count 1 proves exact binding.
      const largeId = 9223372036854775806n;
      db.prepare(
        "INSERT INTO delegation_events (id, delegation_id, session_id, caller_agent_id, outcome_status) VALUES (?, 'cp067-scalar', 'cp067-scalar-session', 'CP-067-GPT', 'completed')",
      ).run(largeId);

      const updated = executeSamsSQL(db, readonlyDb, {
        query: 'UPDATE delegation_events SET quality_label = ? WHERE id = ? AND ? = 1 AND ? IS NULL AND ? = 42',
        params: ['scalar-roundtrip', largeId, true, null, 42],
        mode: 'write',
        write_tables: ['delegation_events'],
        reason: 'CP-067 scalar update',
      });
      expect(updated.row_count).toBe(1);
      expect(db.query<{ quality_label: string }, [string]>(
        'SELECT quality_label FROM delegation_events WHERE CAST(id AS TEXT) = ?',
      ).get(largeId.toString())!.quality_label).toBe('scalar-roundtrip');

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

    test('ordinary INSERT, UPDATE and DELETE on session_agents are refused with the sams_assessment pointer (CP-stm-126)', () => {
      try {
        db.query<null, [string, string, string]>(
          `INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)`
        ).run('test-sql-session', '2026-03-06T10:00:00', '2026-03-06T10:00:00');
      } catch { /* may already exist */ }
      const beforeRows = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM session_agents').get()!.count;
      const beforeAudits = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM tool_write_log').get()!.count;
      const writes: Array<{ query: string; params: unknown[] }> = [
        { query: 'INSERT INTO session_agents (session_id, agent_id, agent_role, task_type) VALUES (?, ?, ?, ?)',
          params: ['test-sql-session', 'Associate-Opus', 'associate', 'review'] },
        { query: 'UPDATE session_agents SET notes = ? WHERE id = ?', params: ['x', 1] },
        { query: 'DELETE FROM session_agents WHERE id = ?', params: [-1] },
      ];
      for (const write of writes) {
        let caught: unknown;
        try {
          executeSamsSQL(db, readonlyDb, {
            query: write.query,
            params: write.params as any,
            mode: 'write',
            write_tables: ['session_agents'],
            reason: 'CP-stm-126 refusal',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(SqlSecurityError);
        expect((caught as Error).message).toContain('Assessments are recorded, corrected and deleted with sams_assessment.');
      }
      expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM session_agents').get()!.count).toBe(beforeRows);
      expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM tool_write_log').get()!.count).toBe(beforeAudits);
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
      expect(result.write_audit_id).toMatch(/^wlog:/);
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

    test('ordinary SQL cannot write retrieval feedback through the retained view', () => {
      const feedback = () => db.query('SELECT * FROM retrieval_feedback').all();
      const audits = () => db.query('SELECT count(*) AS n FROM tool_write_log').get();
      const before = [feedback(), audits()];
      expect(() => executeSamsSQL(db, readonlyDb, {
        query: 'INSERT INTO retrieval_feedback_api (entry_id, session_id, useful_score, retrieval_mode) VALUES (?, ?, ?, ?)',
        params: ['test-entry-001', 'test-sql-session', 0.8, 'mode3'],
        mode: 'write', write_tables: ['retrieval_feedback_api'], reason: 'Ratings use the governed rating route',
      })).toThrow(/\(forbidden_table\)/);
      expect([feedback(), audits()]).toEqual(before);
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

    test('write audit log records the operation', () => {
      executeSamsSQL(db, readonlyDb, {
        query: `INSERT INTO validation_findings_api (
                  finding_id, entry_id, session_id, finding_type,
                  severity, disposition, detected_by_agent
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: ['VF-TEST-AUDIT', 'test-entry-001', 'test-audit-session',
                 'factual_error', 'low', 'open', 'Test-Agent'],
        mode: 'write',
        write_tables: ['validation_findings_api'],
        reason: 'Audit test',
      });

      const auditLog = db.query<{ target_table: string; reason: string }, []>(
        `SELECT target_table, reason FROM tool_write_log
         ORDER BY id DESC LIMIT 1`
      ).get();

      expect(auditLog).toBeDefined();
      expect(auditLog!.target_table).toBe('validation_findings_api');
      expect(auditLog!.reason).toBe('Audit test');
    });
  });
});

// ─── CP-070: semantic read quarantine + typed validation-view write ──────────

describe('CP-070: getState quarantine and the validation_findings_api plan', () => {
  let qDb: Database;

  function seedRaw(target: Database, entryId: string, type: string): void {
    target.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type,
        confidence, epistemic_status, injection_priority, storage_strength,
        retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (?, ?, ?, ?, 'decisions', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE',
                1.0, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
    `).run(entryId, type, `Title ${entryId}`, `Content ${entryId}`);
  }

  beforeEach(() => {
    qDb = createTestDb().db;
    seedProjectMeta(qDb);
    qDb.prepare('INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)')
      .run('ses-cp070', '2026-08-11T12:00:00', '2026-08-11T12:00:00');
    seedRaw(qDb, 'active-1', 'decision');
    seedRaw(qDb, 'active-2', 'observation');
    seedRaw(qDb, 'retired-1', 'context_consolidated');
  });

  afterEach(() => {
    cleanupDb(qDb);
  });

  // ── getState ──

  test('getState omits a physically-retained inactive row and still returns active ones', () => {
    const result = getState(qDb, { entry_ids: ['active-1', 'retired-1', 'active-2'] });
    const ids = result.entries.filter((e: any) => !e.error).map((e: any) => e.entry_id);
    expect(ids).toContain('active-1');
    expect(ids).toContain('active-2');
    expect(ids).not.toContain('retired-1');
    expect(result.entries.length).toBe(3);
    expect(result.entries.find((e: any) => e.entry_id === 'retired-1').error).toBeDefined();
  });

  test('governed raw read remains the diagnostic path for the retired row', () => {
    // Positive control: the row IS physically present, so the omission above is not vacuous.
    const raw = executeSamsSQL(qDb, qDb, {
      query: `SELECT entry_id, type FROM state_entries WHERE entry_id = 'retired-1'`,
    });
    expect(raw.rows).toEqual([{ entry_id: 'retired-1', type: 'context_consolidated' }]);
  });

  test('include_related excludes an inactive coactivation target and keeps active ones', () => {
    qDb.prepare('INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)')
      .run('active-1', 'retired-1', 9);
    qDb.prepare('INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)')
      .run('active-1', 'active-2', 3);

    const result = getState(qDb, { entry_ids: ['active-1'], include_related: true });
    const related = result.entries[0].related_entries.map((r: any) => r.entry_id);
    expect(related).toContain('active-2');
    expect(related).not.toContain('retired-1');
  });

  // ── validation_findings_api typed plan ──

  /** rows_affected of the audit row a write returned (its write_audit_id is `wlog:<id>`). */
  function auditedRows(writeAuditId: string | undefined): number | null {
    const id = Number(String(writeAuditId).replace(/^wlog:/, ''));
    return qDb.query<{ n: number | null }, [number]>('SELECT rows_affected AS n FROM tool_write_log WHERE id = ?').get(id)?.n ?? null;
  }

  function insertFinding(entryIdSql: string, params: any[], findingId = 'VF-CP070-1') {
    return executeSamsSQL(qDb, qDb, {
      query: `INSERT INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition)
              VALUES (?, ${entryIdSql}, ?, ?, ?, ?)`,
      params,
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'CP-070 validation-view test',
    });
  }

  test('an INACTIVE target is refused before any base-table, trigger, or audit effect', () => {
    const before = qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-1'`,
    ).get()!;
    const auditsBefore = qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c;

    expect(() => insertFinding('?', ['VF-X', 'retired-1', 'ses-cp070', 'factual_error', 'high', 'open']))
      .toThrow(/retired \(inactive\) state entry/);

    expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(0);
    expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c).toBe(auditsBefore);
    const after = qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-1'`,
    ).get()!;
    expect(after.confidence).toBe(before.confidence);
    expect(after.version).toBe(before.version);
  });

  test('an ACTIVE high-severity target inserts one finding and fires the trigger EXACTLY once', () => {
    const before = qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'active-1'`,
    ).get()!;

    const result = insertFinding('?', ['VF-OK', 'active-1', 'ses-cp070', 'factual_error', 'high', 'open']);
    // row_count is the logical count: one finding, on every Bun. The confidence reduction's write into
    // state_entries is not counted (Bun 1.3.14 and 1.4.2's driver count included it; Bun 1.4.4's gives 0
    // for a view insert). The exactly-once contract is asserted structurally below.
    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:/);
    expect(auditedRows(result.write_audit_id)).toBe(1);

    expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(1);
    const after = qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'active-1'`,
    ).get()!;
    // trg_validation_confidence_reduce halves confidence and bumps version — exactly once.
    expect(after.confidence).toBeCloseTo(before.confidence * 0.5, 6);
    expect(after.version).toBe(before.version + 1);
  });

  test('a low-severity finding counts one row in the result and the audit', () => {
    const result = insertFinding('?', ['VF-LOW', 'active-1', 'ses-cp070', 'factual_error', 'low', 'open']);
    expect(result.row_count).toBe(1);
    expect(auditedRows(result.write_audit_id)).toBe(1);
  });

  test('an ignored duplicate finding counts zero rows', () => {
    insertFinding('?', ['VF-DUP', 'active-1', 'ses-cp070', 'factual_error', 'low', 'open']);
    const again = executeSamsSQL(qDb, qDb, {
      query: `INSERT OR IGNORE INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition)
              VALUES (?, ?, ?, ?, ?, ?)`,
      params: ['VF-DUP', 'active-1', 'ses-cp070', 'factual_error', 'low', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'CP-070 validation-view test',
    });
    expect(again.row_count).toBe(0);
    expect(auditedRows(again.write_audit_id)).toBe(0);
    expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(1);
  });

  test('a replacing finding counts one row', () => {
    insertFinding('?', ['VF-REP', 'active-1', 'ses-cp070', 'factual_error', 'low', 'open']);
    const again = executeSamsSQL(qDb, qDb, {
      query: `INSERT OR REPLACE INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition)
              VALUES (?, ?, ?, ?, ?, ?)`,
      params: ['VF-REP', 'active-1', 'ses-cp070', 'logic_gap', 'low', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'CP-070 validation-view test',
    });
    expect(again.row_count).toBe(1);
    expect(auditedRows(again.write_audit_id)).toBe(1);
    expect(qDb.query<{ t: string }, []>("SELECT group_concat(finding_type) AS t FROM validation_findings").get()!.t).toBe('logic_gap');
  });

  // A finding ID can exceed JavaScript's exact integers (it is a signed 64-bit rowid), and at the largest
  // rowid SQLite picks an unused one below it: counting rows by ID would miss the new finding in both cases.
  for (const existing of ['9007199254740995', '9223372036854775807']) {
    test(`a finding counts one row when an existing finding has ID ${existing}`, () => {
      qDb.exec(`INSERT INTO validation_findings (id, finding_id, finding_type, severity, disposition)
                VALUES (${existing}, 'VF-BIG', 'other', 'low', 'open')`);
      const result = insertFinding('?', ['VF-AFTER-BIG', 'active-1', 'ses-cp070', 'factual_error', 'low', 'open']);
      expect(result.row_count).toBe(1);
      expect(auditedRows(result.write_audit_id)).toBe(1);
      expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(2);
    });
  }

  test('a NULL entry_id is refused', () => {
    expect(() => insertFinding('NULL', ['VF-N', 'ses-cp070', 'factual_error', 'low', 'open']))
      .toThrow(/state-entry reference|entry_id/);
    expect(qDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(0);
  });

  test('an unresolved entry_id is refused', () => {
    expect(() => insertFinding('?', ['VF-U', 'no-such-entry', 'ses-cp070', 'factual_error', 'low', 'open']))
      .toThrow(/not an existing state entry/);
  });

  test('direct state_entry_id assignment through the view is refused', () => {
    expect(() => executeSamsSQL(qDb, qDb, {
      query: `INSERT INTO validation_findings_api (finding_id, state_entry_id, finding_type, severity, disposition)
              VALUES (?, ?, ?, ?, ?)`,
      params: ['VF-D', 1, 'factual_error', 'low', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'direct state_entry_id',
    })).toThrow(/Direct assignment of `state_entry_id`/);
  });

  test('a missing entry_id column is refused', () => {
    expect(() => executeSamsSQL(qDb, qDb, {
      query: `INSERT INTO validation_findings_api (finding_id, finding_type, severity, disposition)
              VALUES (?, ?, ?, ?)`,
      params: ['VF-M', 'factual_error', 'low', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'missing entry_id',
    })).toThrow(/omits the entry_id column/);
  });

  test('a subquery entry_id is refused', () => {
    expect(() => insertFinding(
      `(SELECT entry_id FROM state_entries WHERE entry_id = 'active-1')`,
      ['VF-S', 'ses-cp070', 'factual_error', 'low', 'open'],
    )).toThrow(/state-entry reference/);
  });

  test('numbered placeholders are refused (parameter alignment cannot be proven)', () => {
    expect(() => executeSamsSQL(qDb, qDb, {
      query: `INSERT INTO validation_findings_api (finding_id, entry_id, finding_type, severity, disposition)
              VALUES (?1, ?2, ?3, ?4, ?5)`,
      params: ['VF-P', 'active-1', 'factual_error', 'low', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'numbered placeholders',
    })).toThrow(/state-entry reference/);
  });

  test('a placeholder-bearing value before entry_id cannot shift the validated parameter', () => {
    const before = qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-1'`,
    ).get()!;
    const findingsBefore = qDb.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM validation_findings',
    ).get()!.c;
    const auditsBefore = qDb.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM tool_write_log',
    ).get()!.c;

    // Param 0 names an ACTIVE entry and would be mis-read as entry_id by the old cursor.
    // SQLite actually binds param 1 (the inactive row) to entry_id.
    expect(() => executeSamsSQL(qDb, qDb, {
      query: `INSERT INTO validation_findings_api
                (finding_id, entry_id, session_id, finding_type, severity, disposition)
              VALUES (? || '', ?, ?, ?, ?, ?)`,
      params: ['active-1', 'retired-1', 'ses-cp070', 'factual_error', 'high', 'open'],
      mode: 'write',
      write_tables: ['validation_findings_api'],
      reason: 'CP-070 shifted positional parameter exploit',
    })).toThrow(/placeholder-bearing|state-entry reference/);

    expect(qDb.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM validation_findings',
    ).get()!.c).toBe(findingsBefore);
    expect(qDb.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM tool_write_log',
    ).get()!.c).toBe(auditsBefore);
    expect(qDb.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-1'`,
    ).get()!).toEqual(before);
  });
});
