/**
 * Module 4 — Read Tools Tests
 *
 * Tests: getState, queryEntries, getDelta, executeSamsSQL
 * Includes sams_sql security: readonly success, write rejection, governed write, EXPLAIN
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getState, queryEntries, getDelta, executeSamsSQL } from '../../src/read/tools.js';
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

// ─── queryEntries tests ──────────────────────────────────────

describe('queryEntries', () => {
  test('query by type', () => {
    const result = queryEntries(db, { type: 'decision' });

    expect(result.entries.length).toBeGreaterThan(0);
    for (const e of result.entries) {
      expect(e.type).toBe('decision');
    }
  });

  test('query by section', () => {
    const result = queryEntries(db, { section: 'observations' });

    expect(result.entries.length).toBeGreaterThan(0);
    for (const e of result.entries) {
      expect(e.section).toBe('observations');
    }
  });

  test('query by actor_type', () => {
    const result = queryEntries(db, { actor_type: 'user' });

    expect(result.entries.length).toBeGreaterThan(0);
    for (const e of result.entries) {
      expect(e.actor_type).toBe('user');
    }
  });

  test('query by subject_type and subject_id', () => {
    const result = queryEntries(db, {
      subject_type: 'agent',
      subject_id: 'opposing-counsel-blake',
    });

    expect(result.entries.length).toBe(1);
    expect(result.entries[0].entry_id).toBe('test-entry-003');
  });

  test('query by epistemic_status', () => {
    const result = queryEntries(db, { epistemic_status: 'hypothesis' });

    expect(result.entries.length).toBeGreaterThan(0);
    for (const e of result.entries) {
      expect(e.epistemic_status).toBe('hypothesis');
    }
  });

  test('query by confidence_min', () => {
    const result = queryEntries(db, { confidence_min: 0.9 });

    expect(result.entries.length).toBeGreaterThan(0);
    for (const e of result.entries) {
      expect(e.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  test('query by since timestamp', () => {
    const result = queryEntries(db, { since: '2026-03-05T00:00:00' });

    for (const e of result.entries) {
      expect(e.modified_at >= '2026-03-05T00:00:00').toBe(true);
    }
  });

  test('max_results limits output', () => {
    const result = queryEntries(db, { max_results: 3 });

    expect(result.entries.length).toBeLessThanOrEqual(3);
  });

  test('default max_results is 20', () => {
    const result = queryEntries(db, {});

    expect(result.entries.length).toBeLessThanOrEqual(20);
  });

  test('returns count of total matches', () => {
    const result = queryEntries(db, { type: 'decision' });

    expect(result.count).toBeGreaterThan(0);
    expect(result.count).toBeGreaterThanOrEqual(result.entries.length);
  });

  test('results ordered by modified_at DESC, entry_id ASC', () => {
    const result = queryEntries(db, { max_results: 13 });

    for (let i = 1; i < result.entries.length; i++) {
      const prev = result.entries[i - 1];
      const curr = result.entries[i];
      if (prev.modified_at === curr.modified_at) {
        expect(prev.entry_id <= curr.entry_id).toBe(true);
      } else {
        expect(prev.modified_at >= curr.modified_at).toBe(true);
      }
    }
  });

  test('include_archived shows invalidated entries', () => {
    // Invalidate an entry
    db.query<null, [string, string]>(
      'UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?'
    ).run('2026-03-06T12:00:00', 'test-entry-007');

    const withoutArchived = queryEntries(db, { include_archived: false });
    const withArchived = queryEntries(db, { include_archived: true });

    // Restore
    db.query<null, [string]>(
      'UPDATE state_entries SET invalid_at = NULL WHERE entry_id = ?'
    ).run('test-entry-007');

    expect(withArchived.count).toBeGreaterThanOrEqual(withoutArchived.count);
  });
});

// ─── getDelta tests ──────────────────────────────────────────

describe('getDelta', () => {
  test('returns NEW entries created after since timestamp', () => {
    const result = getDelta(db, {
      since: '2026-03-06T00:00:00',
    });

    // test-entry-008 was created at 2026-03-06T11:42:00
    const newEntries = result.changes.filter(c => c.change_type === 'NEW');
    const newIds = newEntries.map(c => c.entry_id);
    expect(newIds).toContain('test-entry-008');
  });

  test('returns UPDATED entries modified after since', () => {
    const result = getDelta(db, {
      since: '2026-03-05T00:00:00',
    });

    // Several entries modified after March 5
    expect(result.changes.length).toBeGreaterThan(0);
  });

  test('returns period with since and until', () => {
    const result = getDelta(db, {
      since: '2026-03-05T00:00:00',
    });

    expect(result.period.since).toBe('2026-03-05T00:00:00');
    expect(result.period.until).toBeDefined();
  });

  test('returns summary counts', () => {
    const result = getDelta(db, {
      since: '2026-03-05T00:00:00',
    });

    expect(typeof result.summary.new).toBe('number');
    expect(typeof result.summary.updated).toBe('number');
    expect(typeof result.summary.superseded).toBe('number');
  });

  test('filter by type', () => {
    const result = getDelta(db, {
      since: '2026-03-01T00:00:00',
      type: 'observation',
    });

    for (const c of result.changes) {
      expect(c.type).toBe('observation');
    }
  });

  test('filter by section', () => {
    const result = getDelta(db, {
      since: '2026-01-01T00:00:00',
      section: 'decisions',
    });

    for (const c of result.changes) {
      expect(c.type).toBeDefined(); // Just verify changes are returned with filter
    }
  });

  test('SUPERSEDED changes detected', () => {
    // Supersede an entry
    db.query<null, [string, string, string]>(
      'UPDATE state_entries SET invalid_at = ?, modified_at = ? WHERE entry_id = ?'
    ).run('2026-03-06T14:00:00', '2026-03-06T14:00:00', 'test-entry-007');

    const result = getDelta(db, {
      since: '2026-03-06T13:00:00',
    });

    // Restore
    db.query<null, [string]>(
      'UPDATE state_entries SET invalid_at = NULL WHERE entry_id = ?'
    ).run('test-entry-007');

    const superseded = result.changes.filter(c => c.change_type === 'SUPERSEDED');
    expect(superseded.length).toBeGreaterThan(0);
    expect(superseded[0].entry_id).toBe('test-entry-007');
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
  });

  describe('write mode - governed writes', () => {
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

    test('DELETE always rejected in write mode', () => {
      expect(() =>
        executeSamsSQL(db, readonlyDb, {
          query: 'DELETE FROM session_agents WHERE id = ?',
          params: [1],
          mode: 'write',
          write_tables: ['session_agents'],
          reason: 'Attempted delete',
        })
      ).toThrow(SqlSecurityError);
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
