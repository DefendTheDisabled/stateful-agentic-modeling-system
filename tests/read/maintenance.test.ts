/**
 * CP-052 — sams_sql maintenance-mode executor tests (executeMaintenanceSQL).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { executeMaintenanceSQL, executeSamsSQL } from '../../src/read/tools.js';
import { MAX_MAINTENANCE_ROWS } from '../../src/constants.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext } from '../../src/types.js';

function makeSessionContext(): SessionContext {
  return {
    session_id: 'ses-maintenance-test',
    project_path: '/tmp/sams-maintenance-test',
    session_index: 1,
    session_injected: false,
    agent_name: 'state-manager',
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-06-18T12:00:00',
    recent_term_windows: new Map(),
    recentTurns: [],
    last_critical_check_at: null,
    message_count: 0,
  };
}

describe('executeMaintenanceSQL (CP-052)', () => {
  let db: Database;
  let ctx: SessionContext;

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    seedEntries(db, GOLDEN_ENTRIES);
    db.prepare(
      `INSERT INTO sessions (id, started_at, last_activity_at)
       VALUES (?, ?, ?)`,
    ).run('ses-maintenance-test', '2026-06-18T12:00:00', '2026-06-18T12:00:00');
    ctx = makeSessionContext();
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('Class A content/derived/metadata state_entries edits refuse and redirect', () => {
    const forbiddenColumns = ['content', 'title', 'section', 'tags', 'triggers', 'content_hash', 'estimated_tokens', 'compact_summary', 'embedding_status', 'metadata'];
    for (const col of forbiddenColumns) {
      expect(() => executeMaintenanceSQL(db, {
        query: `UPDATE state_entries SET ${col} = ? WHERE entry_id = ?`,
        params: ['unsafe', 'test-entry-001'],
        write_tables: ['state_entries'],
        reason: `try ${col}`,
      }, ctx)).toThrow(/sams_update or sams_supersede/);
    }
  });

  test('CP-056: state_entries type edit refuses with reclassification redirect while tier overrides remain safe', () => {
    try {
      executeMaintenanceSQL(db, {
        query: `UPDATE state_entries SET type = ? WHERE entry_id = ?`,
        params: ['constraint', 'test-entry-001'],
        write_tables: ['state_entries'],
        reason: 'Attempt raw type reclassification',
      }, ctx);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err).toBeInstanceOf(SqlSecurityError);
      expect(err.violation).toBe('type_reclassify_redirect');
      expect(err.message).toContain('sams_update or sams_supersede');
    }

    const priority = executeMaintenanceSQL(db, {
      query: `UPDATE state_entries SET injection_priority = ? WHERE entry_id = ?`,
      params: ['SEARCH_AVAILABLE', 'test-entry-002'],
      write_tables: ['state_entries'],
      reason: 'Explicitly adjust safe tier override',
      max_rows: 1,
    }, ctx);
    expect(priority.row_count).toBe(1);

    const foundational = executeMaintenanceSQL(db, {
      query: `UPDATE state_entries SET foundational = ? WHERE entry_id = ?`,
      params: [0, 'test-entry-002'],
      write_tables: ['state_entries'],
      reason: 'Explicitly adjust safe foundational override',
      max_rows: 1,
    }, ctx);
    expect(foundational.row_count).toBe(1);
  });

  test('Class B state_entries director_session_id edit succeeds with audit/history/before-image', () => {
    const before = db.query<{ id: number; version: number; modified_at: string | null; director_session_id: string | null }, []>(
      `SELECT id, version, modified_at, director_session_id FROM state_entries WHERE entry_id = 'test-entry-001'`,
    ).get()!;

    const result = executeMaintenanceSQL(db, {
      query: 'UPDATE state_entries SET director_session_id = ? WHERE entry_id = ?',
      params: ['ses-correct-director', 'test-entry-001'],
      write_tables: ['state_entries'],
      reason: 'Correct director attribution after session-id handoff bug',
      max_rows: 1,
      affected_entry_ids: ['test-entry-001'],
    }, ctx);

    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:/);

    const after = db.query<{ version: number; modified_at: string | null; director_session_id: string | null }, []>(
      `SELECT version, modified_at, director_session_id FROM state_entries WHERE entry_id = 'test-entry-001'`,
    ).get()!;
    expect(after.director_session_id).toBe('ses-correct-director');
    expect(after.version).toBe(before.version + 1);
    expect(after.modified_at).not.toBe(before.modified_at);

    const history = db.query<{ field_changed: string; old_value: string | null; new_value: string; change_reason: string }, [number]>(
      `SELECT field_changed, old_value, new_value, change_reason
       FROM state_history WHERE state_entry_id = ? ORDER BY sequence_number DESC LIMIT 1`,
    ).get(before.id)!;
    expect(history.field_changed).toBe('director_session_id');
    expect(history.old_value).toBeNull();
    expect(history.new_value).toBe('ses-correct-director');
    expect(history.change_reason).toContain('[MAINTENANCE_EDIT]');

    const audit = db.query<{ action: string; decision_reason: string }, [number]>(
      `SELECT action, decision_reason FROM write_audit_log WHERE target_state_entry_id = ? ORDER BY id DESC LIMIT 1`,
    ).get(before.id)!;
    expect(audit.action).toBe('UPDATE');
    expect(audit.decision_reason).toContain('[MAINTENANCE_EDIT]');

    const wlog = db.query<{ tool_name: string; rows_affected: number; side_effects: string }, []>(
      `SELECT tool_name, rows_affected, side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1`,
    ).get()!;
    expect(wlog.tool_name).toBe('sams_sql');
    expect(wlog.rows_affected).toBe(1);
    const side = JSON.parse(wlog.side_effects);
    expect(side.gate).toBe('sams_sql:maintenance');
    expect(side.before_image.rows[0].entry_id).toBe('test-entry-001');
    expect(side.before_image.rows[0].director_session_id).toBeNull();
    expect(side.affected_entry_ids).toEqual(['test-entry-001']);
  });

  test('state_entries identity columns are refused as Class-C hard floors', () => {
    for (const col of ['id', 'entry_id']) {
      try {
        executeMaintenanceSQL(db, {
          query: `UPDATE state_entries SET ${col} = ? WHERE entry_id = ?`,
          params: [col === 'id' ? 999 : 'changed', 'test-entry-001'],
          write_tables: ['state_entries'],
          reason: `try ${col}`,
        }, ctx);
        expect(true).toBe(false);
      } catch (err: any) {
        expect(err).toBeInstanceOf(SqlSecurityError);
        expect(err.violation).toBe('identity_column');
      }
    }
  });

  test('CP-057: frozen state_entries columns get tailored refusal messages', () => {
    const cases = [
      { col: 'created_at', value: '2026-01-01 00:00:00', message: 'immutable creation-audit timestamp' },
      { col: 'modified_at', value: '2026-01-01 00:00:00', message: 'maintained automatically by the update path' },
      { col: 'executor_session_id', value: 'ses-changed', message: 'use `director_session_id` for attribution corrections' },
      { col: 'merge_generation', value: 3, message: 'derived lineage counter set by `sams_merge`' },
      { col: 'version', value: 99, message: 'optimistic-lock counter managed by `sams_update`' },
    ];

    for (const c of cases) {
      try {
        executeMaintenanceSQL(db, {
          query: `UPDATE state_entries SET ${c.col} = ? WHERE entry_id = ?`,
          params: [c.value, 'test-entry-001'],
          write_tables: ['state_entries'],
          reason: `try ${c.col}`,
        }, ctx);
        expect(true).toBe(false);
      } catch (err: any) {
        expect(err).toBeInstanceOf(SqlSecurityError);
        expect(err.violation).toBe('frozen_column');
        expect(err.message).toContain(c.message);
      }
    }
  });

  test('CP-057: safe tier edit still succeeds and unmapped fall-through remains generic', () => {
    const priority = executeMaintenanceSQL(db, {
      query: `UPDATE state_entries SET injection_priority = ? WHERE entry_id = ?`,
      params: ['SEARCH_AVAILABLE', 'test-entry-001'],
      write_tables: ['state_entries'],
      reason: 'Explicitly adjust safe tier override',
      max_rows: 1,
    }, ctx);
    expect(priority.row_count).toBe(1);

    try {
      executeMaintenanceSQL(db, {
        query: `UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?`,
        params: [1, 'test-entry-001'],
        write_tables: ['state_entries'],
        reason: 'try unmapped forbidden column',
      }, ctx);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err).toBeInstanceOf(SqlSecurityError);
      expect(err.violation).toBe('forbidden_column');
      expect(err.message).toContain('not in the state_entries maintenance safe-column allowlist');
    }
  });

  test('CP-057: prototype-chain column names fall through to generic forbidden_column', () => {
    // Regression guard: the FROZEN_COLUMN_MESSAGES lookup must use an own-property check,
    // not a prototype-chain-traversing bracket access. `constructor`/`__proto__` are valid
    // lowercased identifiers that resolve to Object.prototype members on a plain object
    // literal — they must NOT be misclassified as frozen columns (which would throw a
    // non-string message under the wrong violation code).
    for (const col of ['constructor', '__proto__']) {
      try {
        executeMaintenanceSQL(db, {
          query: `UPDATE state_entries SET ${col} = ? WHERE entry_id = ?`,
          params: ['x', 'test-entry-001'],
          write_tables: ['state_entries'],
          reason: `try ${col}`,
        }, ctx);
        expect(true).toBe(false);
      } catch (err: any) {
        expect(err).toBeInstanceOf(SqlSecurityError);
        expect(err.violation).toBe('forbidden_column');
        expect(typeof err.message).toBe('string');
      }
    }
  });

  test('Class B non-state_entries table edits succeed under cap and are audited', () => {
    db.prepare(`INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)`).run('test-entry-001', 'test-entry-002', 1);
    db.prepare(
      `INSERT INTO retrieval_feedback (state_entry_id, session_id, retrieval_mode, useful_score, feedback_actor_type)
       VALUES ((SELECT id FROM state_entries WHERE entry_id = 'test-entry-001'), ?, 'search', 0.4, 'agent')`,
    ).run('ses-maintenance-test');
    const feedbackId = db.query<{ id: number }, []>('SELECT id FROM retrieval_feedback LIMIT 1').get()!.id;

    const updateResult = executeMaintenanceSQL(db, {
      query: 'UPDATE retrieval_feedback SET useful_score = ? WHERE id = ?',
      params: [0.9, feedbackId],
      write_tables: ['retrieval_feedback'],
      reason: 'Correct mis-entered utility rating',
      max_rows: 1,
    }, ctx);
    expect(updateResult.row_count).toBe(1);
    expect(db.query<{ useful_score: number }, [number]>('SELECT useful_score FROM retrieval_feedback WHERE id = ?').get(feedbackId)!.useful_score).toBe(0.9);

    const deleteResult = executeMaintenanceSQL(db, {
      query: 'DELETE FROM coactivation_pairs WHERE a_entry_id = ?',
      params: ['test-entry-001'],
      write_tables: ['coactivation_pairs'],
      reason: 'Remove bad coactivation pair',
      max_rows: 1,
    }, ctx);
    expect(deleteResult.row_count).toBe(1);
    expect(db.query<{ c: number }, []>('SELECT count(*) AS c FROM coactivation_pairs').get()!.c).toBe(0);
  });

  test('blast radius guard rolls back when rows_affected exceeds max_rows', () => {
    const before = db.query<{ c: number }, []>(
      `SELECT count(*) AS c FROM state_entries WHERE director_session_id = 'ses-too-wide'`,
    ).get()!.c;
    expect(before).toBe(0);

    expect(() => executeMaintenanceSQL(db, {
      query: `UPDATE state_entries SET director_session_id = ? WHERE entry_id IN (?, ?)`,
      params: ['ses-too-wide', 'test-entry-001', 'test-entry-002'],
      write_tables: ['state_entries'],
      reason: 'Accidental broad update',
      max_rows: 1,
    }, ctx)).toThrow(/rolled back/);

    const after = db.query<{ c: number }, []>(
      `SELECT count(*) AS c FROM state_entries WHERE director_session_id = 'ses-too-wide'`,
    ).get()!.c;
    expect(after).toBe(0);

    const wlog = db.query<{ rows_affected: number; side_effects: string }, []>(
      `SELECT rows_affected, side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1`,
    ).get()!;
    expect(wlog.rows_affected).toBe(0);
    expect(JSON.parse(wlog.side_effects).status).toBe('rolled_back');
  });

  test('max_rows above hard cap is refused before execution', () => {
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE retrieval_feedback SET useful_score = useful_score WHERE id = -1',
      write_tables: ['retrieval_feedback'],
      reason: 'Oversized ad-hoc maintenance',
      max_rows: MAX_MAINTENANCE_ROWS + 1,
    }, ctx)).toThrow(/hard maintenance cap/);
  });

  test('Class C hard floors are refused', () => {
    const cases = [
      { query: 'DROP TABLE state_entries', tables: ['state_entries'] },
      { query: "SELECT load_extension('/tmp/nope')", tables: ['state_entries'] },
      { query: 'UPDATE sessions SET summary = ? WHERE id = ?; UPDATE sessions SET summary = ? WHERE id = ?', params: ['x', 'a', 'y', 'b'], tables: ['sessions'] },
      { query: 'UPDATE write_audit_log SET decision_reason = ? WHERE id = ?', params: ['x', 1], tables: ['write_audit_log'] },
      { query: 'UPDATE tool_write_log SET reason = ? WHERE id = ?', params: ['x', 1], tables: ['tool_write_log'] },
      { query: 'UPDATE state_history SET new_value = ? WHERE id = ?', params: ['x', 1], tables: ['state_history'] },
      { query: 'UPDATE schema_migrations SET name = ? WHERE version = ?', params: ['x', 1], tables: ['schema_migrations'] },
      { query: 'UPDATE state_entries_fts SET content = ? WHERE rowid = ?', params: ['x', 1], tables: ['state_entries_fts'] },
      { query: 'DELETE FROM state_entries WHERE entry_id = ?', params: ['test-entry-001'], tables: ['state_entries'] },
    ];

    for (const c of cases) {
      expect(() => executeMaintenanceSQL(db, {
        query: c.query,
        params: c.params as any,
        write_tables: c.tables,
        reason: 'Class C refusal test',
      }, ctx)).toThrow(SqlSecurityError);
    }
  });

  test('INSERT INTO state_entries requires explicit columns and still refuses content path', () => {
    expect(() => executeMaintenanceSQL(db, {
      query: `INSERT INTO state_entries VALUES (999, 'e-new', 'decision', NULL, NULL, 'content')`,
      write_tables: ['state_entries'],
      reason: 'Implicit insert shape',
    }, ctx)).toThrow(/explicit column list/);

    expect(() => executeMaintenanceSQL(db, {
      query: `INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES (?, ?, ?, ?)`,
      params: ['e-new', 'decision', 'content', 'agent'],
      write_tables: ['state_entries'],
      reason: 'Explicit but Class A content insert',
    }, ctx)).toThrow(/sams_update or sams_supersede/);
  });

  test('conflict-resolution DML forms are refused before execution', () => {
    const cases = [
      `INSERT OR REPLACE INTO retrieval_feedback (id, useful_score) VALUES (1, 0.9)`,
      `INSERT INTO project_meta (key, value) VALUES ('x', 'y') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      `INSERT INTO project_meta (key, value) VALUES ('x', 'y') ON CONFLICT(key) DO NOTHING`,
    ];

    for (const query of cases) {
      expect(() => executeMaintenanceSQL(db, {
        query,
        write_tables: ['retrieval_feedback', 'project_meta'],
        reason: 'Conflict DML refusal test',
      }, ctx)).toThrow(/conflict-resolution DML/i);
    }
  });

  test('row-cap rollback preserves the primary error when rollback audit insert fails', () => {
    db.exec('DROP TABLE tool_write_log');

    expect(() => executeMaintenanceSQL(db, {
      query: `UPDATE state_entries SET director_session_id = ? WHERE entry_id IN (?, ?)`,
      params: ['ses-too-wide', 'test-entry-001', 'test-entry-002'],
      write_tables: ['state_entries'],
      reason: 'Accidental broad update with broken audit table',
      max_rows: 1,
    }, ctx)).toThrow(/row_cap_exceeded|rolled back/);

    const after = db.query<{ c: number }, []>(
      `SELECT count(*) AS c FROM state_entries WHERE director_session_id = 'ses-too-wide'`,
    ).get()!.c;
    expect(after).toBe(0);
  });

  test('T-08: single-row UPDATE on a trigger-covered column (confidence) commits at max_rows:1 (logical cap)', () => {
    // confidence is covered by state_entries_update_modified → bun:sqlite .changes can report 2 for a
    // single logical row. The logical cap (beforeRows.length) must still commit at max_rows:1 (Finding E).
    const before = db.query<{ id: number }, []>(
      `SELECT id FROM state_entries WHERE entry_id = 'test-entry-001'`,
    ).get()!;

    const result = executeMaintenanceSQL(db, {
      query: 'UPDATE state_entries SET confidence = ? WHERE entry_id = ?',
      params: [0.42, 'test-entry-001'],
      write_tables: ['state_entries'],
      reason: 'Correct mis-scored confidence',
      max_rows: 1,
    }, ctx);

    expect(result.row_count).toBe(1);
    expect(db.query<{ confidence: number }, []>(`SELECT confidence FROM state_entries WHERE entry_id = 'test-entry-001'`).get()!.confidence).toBe(0.42);

    const wlog = db.query<{ rows_affected: number; side_effects: string }, []>(
      `SELECT rows_affected, side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1`,
    ).get()!;
    expect(wlog.rows_affected).toBe(1);
    const side = JSON.parse(wlog.side_effects);
    expect(side.driver_changes).toBeGreaterThanOrEqual(1); // trigger may inflate to 2; logical stays 1
    const histCount = db.query<{ c: number }, [number]>(
      `SELECT count(*) AS c FROM state_history WHERE state_entry_id = ? AND field_changed = 'confidence'`,
    ).get(before.id)!.c;
    expect(histCount).toBe(1);

    // multi-row WHERE over the cap still rolls back
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE state_entries SET confidence = ? WHERE entry_id IN (?, ?)',
      params: [0.1, 'test-entry-001', 'test-entry-002'],
      write_tables: ['state_entries'],
      reason: 'Over-cap confidence edit',
      max_rows: 1,
    }, ctx)).toThrow(/rolled back/);
  });

  test('T-08b: single-row INSERT into validation_findings (fires AFTER-INSERT trigger) commits at max_rows:1 via COUNT-delta', () => {
    const before = db.query<{ id: number; confidence: number; version: number }, []>(
      `SELECT id, confidence, version FROM state_entries WHERE entry_id = 'test-entry-001'`,
    ).get()!;

    const result = executeMaintenanceSQL(db, {
      query: 'INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?)',
      params: ['find-t08b-1', before.id, 'factual_error', 'high', 'open'],
      write_tables: ['validation_findings'],
      reason: 'Record a high-severity finding (trigger writes to state_entries)',
      max_rows: 1,
    }, ctx);

    // Target COUNT delta = 1 even though trg_validation_confidence_reduce's state_entries write
    // inflates the driver .changes for an INSERT INTO validation_findings.
    expect(result.row_count).toBe(1);
    const wlog = db.query<{ rows_affected: number; side_effects: string }, []>(
      `SELECT rows_affected, side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1`,
    ).get()!;
    expect(wlog.rows_affected).toBe(1);
    expect(JSON.parse(wlog.side_effects).driver_changes).toBeGreaterThanOrEqual(1);
    expect(db.query<{ c: number }, []>(`SELECT count(*) AS c FROM validation_findings`).get()!.c).toBe(1);
    // Prove the AFTER-INSERT trigger actually fired — so the COUNT-delta genuinely excluded a REAL
    // state_entries side-effect, not a no-op. trg_validation_confidence_reduce halves confidence and
    // bumps version on the linked entry for a high-severity finding (schema.ts:503).
    const after = db.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'test-entry-001'`,
    ).get()!;
    expect(after.confidence).toBeCloseTo(before.confidence * 0.5, 6);
    expect(after.version).toBe(before.version + 1);
  });

  test('T-14: param-alignment fail-closed — numbered placeholders and a literal "?" in SET are refused', () => {
    // (a) numbered placeholders (?N)
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE retrieval_feedback SET useful_score = ?1 WHERE id = ?2',
      params: [0.5, 1],
      write_tables: ['retrieval_feedback'],
      reason: 'numbered placeholders',
      max_rows: 1,
    }, ctx)).toThrow(/positional|param/i);

    // (b) literal "?" inside a string literal in the SET clause
    expect(() => executeMaintenanceSQL(db, {
      query: "UPDATE sessions SET summary = 'has ? mark' WHERE id = ?",
      params: ['ses-maintenance-test'],
      write_tables: ['sessions'],
      reason: 'literal question mark in SET',
      max_rows: 1,
    }, ctx)).toThrow(/string literal|param/i);

    // (c) named/bound parameters (:name) — bun:sqlite silently binds positional args to named markers,
    // so the before-image would misalign; refused fail-closed.
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE retrieval_feedback SET useful_score = :score WHERE id = :id',
      params: [0.5, 1],
      write_tables: ['retrieval_feedback'],
      reason: 'named parameters',
      max_rows: 1,
    }, ctx)).toThrow(/named|param/i);
  });

  test('T-14/DD-5: a volatile/nondeterministic predicate in a maintenance WHERE clause is refused', () => {
    // 'now'-style argument form
    expect(() => executeMaintenanceSQL(db, {
      query: "DELETE FROM coactivation_pairs WHERE a_entry_id = 'x' AND coactivation_count > random()",
      write_tables: ['coactivation_pairs'],
      reason: 'volatile predicate',
      max_rows: 1,
    }, ctx)).toThrow(/volatile|nondeterministic/i);

    // No-argument date/time form — SQLite evaluates datetime() as current time (verified in bun:sqlite),
    // so it is volatile despite having no 'now' literal.
    expect(() => executeMaintenanceSQL(db, {
      query: "DELETE FROM coactivation_pairs WHERE a_entry_id = 'x' AND created_at < datetime()",
      write_tables: ['coactivation_pairs'],
      reason: 'no-arg datetime volatile predicate',
      max_rows: 1,
    }, ctx)).toThrow(/volatile|nondeterministic/i);
  });

  test('T-04: executeSamsSQL refuses a stray mode:maintenance (routing guard; also protects the MCP bridge)', () => {
    expect(() => executeSamsSQL(db, db, {
      query: 'UPDATE retrieval_feedback SET useful_score = 0.5 WHERE id = 1',
      mode: 'maintenance' as any,
      write_tables: ['retrieval_feedback'],
    }, ctx)).toThrow(/must route through the sams_sql plugin handler/);
  });
});

// ─── CP-070 B-04f / B-05: state-reference validation + retired column ─────────

describe('CP-070: maintenance state references and the retired physical column', () => {
  let db: Database;
  let ctx: SessionContext;

  /** Physically retained retired row — the DDL CHECK still accepts it (B-07 preserved). */
  function seedRetiredEntry(): number {
    db.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type,
        confidence, epistemic_status, injection_priority, storage_strength,
        retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES ('retired-entry-1', 'context_consolidated', 'Retired', 'Retired content', 'misc',
                'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 1.0, 1.0, 0, 0.0, 0,
                datetime('now'), datetime('now'))
    `).run();
    return db.query<{ id: number }, []>(
      `SELECT id FROM state_entries WHERE entry_id = 'retired-entry-1'`,
    ).get()!.id;
  }

  function idOf(entryId: string): number {
    return db.query<{ id: number }, [string]>(
      'SELECT id FROM state_entries WHERE entry_id = ?',
    ).get(entryId)!.id;
  }

  function maintenance(query: string, params: any[], tables: string[], maxRows = 1) {
    return executeMaintenanceSQL(db, {
      query, params, write_tables: tables, reason: 'CP-070 reference test', max_rows: maxRows,
    }, ctx);
  }

  const INT64_ACTIVE = 9007199254740992n;
  const INT64_INACTIVE = 9007199254740993n;
  // Direct state_entries audit regression uses the opposite orientation required by the final
  // release audit: numeric projection aliases inactive E onto active target O.
  const DIRECT_INT64_INACTIVE = 9007199254740992n;
  const DIRECT_INT64_ACTIVE = 9007199254740993n;
  const SQLITE_INT64_MAX = 9223372036854775807n;

  function seedAdjacentInt64Entries(): void {
    const insert = db.prepare(
      `INSERT INTO state_entries (id, entry_id, type, title, content, section, actor_type)
       VALUES (?, ?, ?, ?, ?, 'misc', 'agent')`,
    );
    insert.run(INT64_ACTIVE, 'int64-active', 'observation', 'Active int64', 'active exact identity');
    insert.run(INT64_INACTIVE, 'int64-inactive', 'context_consolidated', 'Inactive int64', 'inactive exact identity');
  }

  function seedActiveExactId(id: bigint, entryId: string): void {
    db.prepare(
      `INSERT INTO state_entries (id, entry_id, type, title, content, section, actor_type)
       VALUES (?, ?, 'observation', ?, ?, 'misc', 'agent')`,
    ).run(id, entryId, entryId, `content for ${entryId}`);
  }

  function seedDirectAuditAdjacentInt64Entries(): void {
    const insert = db.prepare(
      `INSERT INTO state_entries (
         id, entry_id, type, title, content, section, actor_type, access_count
       ) VALUES (?, ?, ?, ?, ?, 'misc', 'agent', ?)`,
    );
    insert.run(
      DIRECT_INT64_INACTIVE,
      'direct-int64-inactive',
      'context_consolidated',
      'Inactive direct int64',
      'inactive direct audit neighbor',
      17,
    );
    insert.run(
      DIRECT_INT64_ACTIVE,
      'direct-int64-active',
      'observation',
      'Active direct int64',
      'active direct audit target',
      DIRECT_INT64_INACTIVE,
    );
  }

  function assertDirectAuditUsesExactIdentity(targetParam: string | bigint): void {
    seedDirectAuditAdjacentInt64Entries();
    const projected = db.query<{ id: number; exact_id: string; type: string }, []>(
      `SELECT id, CAST(id AS TEXT) AS exact_id, type
       FROM state_entries
       WHERE entry_id IN ('direct-int64-inactive', 'direct-int64-active')
       ORDER BY exact_id`,
    ).all();
    expect(projected.map(row => row.id)).toEqual([
      Number(DIRECT_INT64_INACTIVE),
      Number(DIRECT_INT64_INACTIVE),
    ]);
    expect(projected.map(row => [row.exact_id, row.type])).toEqual([
      [DIRECT_INT64_INACTIVE.toString(), 'context_consolidated'],
      [DIRECT_INT64_ACTIVE.toString(), 'observation'],
    ]);

    const beforeInactive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_INACTIVE)!;
    const beforeActive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_ACTIVE)!;

    const result = maintenance(
      'UPDATE state_entries SET access_count = ? WHERE id = ?',
      [DIRECT_INT64_ACTIVE, targetParam],
      ['state_entries'],
    );
    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:\d+$/);

    const afterInactive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_INACTIVE)!;
    const afterActive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_ACTIVE)!;
    expect(afterInactive).toEqual(beforeInactive);
    expect(afterActive.access_count).toBe(DIRECT_INT64_ACTIVE.toString());
    expect(afterActive.version).toBe(beforeActive.version + 1);

    const history = db.query<{
      target_id: string;
      sequence_number: string;
      field_changed: string;
      old_value: string;
      new_value: string;
    }, []>(
      `SELECT CAST(state_entry_id AS TEXT) AS target_id,
              CAST(sequence_number AS TEXT) AS sequence_number,
              field_changed, old_value, new_value
       FROM state_history
       WHERE field_changed = 'access_count'`,
    ).all();
    expect(history).toEqual([{
      target_id: DIRECT_INT64_ACTIVE.toString(),
      sequence_number: '1',
      field_changed: 'access_count',
      old_value: DIRECT_INT64_INACTIVE.toString(),
      new_value: DIRECT_INT64_ACTIVE.toString(),
    }]);

    const audits = db.query<{ target_id: string }, []>(
      `SELECT CAST(target_state_entry_id AS TEXT) AS target_id
       FROM write_audit_log WHERE action = 'UPDATE'`,
    ).all();
    expect(audits).toEqual([{ target_id: DIRECT_INT64_ACTIVE.toString() }]);

    const toolLog = db.query<{ side_effects: string }, []>(
      'SELECT side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1',
    ).get()!;
    const beforeRow = JSON.parse(toolLog.side_effects).before_image.rows[0];
    expect(beforeRow.id).toEqual({
      $sams_sql_param: 'bigint',
      decimal: DIRECT_INT64_ACTIVE.toString(),
    });
    expect(beforeRow.access_count).toEqual({
      $sams_sql_param: 'bigint',
      decimal: DIRECT_INT64_INACTIVE.toString(),
    });

    expect(db.query<{ c: number }, [bigint]>(
      'SELECT COUNT(*) AS c FROM state_history WHERE state_entry_id = ?',
    ).get(DIRECT_INT64_INACTIVE)!.c).toBe(0);
    expect(db.query<{ c: number }, [bigint]>(
      'SELECT COUNT(*) AS c FROM write_audit_log WHERE target_state_entry_id = ?',
    ).get(DIRECT_INT64_INACTIVE)!.c).toBe(0);
  }

  function exactMaintenanceEffects() {
    return {
      injection_log: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c,
      tool_write_log: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c,
      state_history: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM state_history').get()!.c,
      write_audit_log: db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM write_audit_log').get()!.c,
      backup_change_counter: db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
      ).get()?.value ?? null,
    };
  }

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    seedEntries(db, GOLDEN_ENTRIES);
    db.prepare(
      `INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)`,
    ).run('ses-maintenance-test', '2026-06-18T12:00:00', '2026-06-18T12:00:00');
    ctx = makeSessionContext();
  });

  afterEach(() => {
    cleanupDb(db);
  });

  // ── B-05: retired physical column ──

  test('B-05: maintenance INSERT writing injection_log.icm_transformation is refused', () => {
    const active = idOf('test-entry-001');
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, icm_transformation)
       VALUES (?, ?, 'mode3_retrieval', ?, ?)`,
      ['ses-maintenance-test', active, 'hash-b05', 'distilled'],
      ['injection_log'],
    )).toThrow(/retired physical compatibility column/);
  });

  test('B-05: maintenance UPDATE writing injection_log.icm_transformation is refused', () => {
    const active = idOf('test-entry-001');
    db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    ).run('ses-maintenance-test', active, 'hash-x');
    const logId = db.query<{ id: number }, []>('SELECT id FROM injection_log ORDER BY id DESC LIMIT 1').get()!.id;

    expect(() => maintenance(
      'UPDATE injection_log SET icm_transformation = ? WHERE id = ?',
      ['compressed', logId],
      ['injection_log'],
    )).toThrow(/retired physical compatibility column/);
  });

  test('B-05: an unrelated allowed injection_log maintenance operation still succeeds', () => {
    const active = idOf('test-entry-001');
    db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    ).run('ses-maintenance-test', active, 'hash-y');
    const logId = db.query<{ id: number }, []>('SELECT id FROM injection_log ORDER BY id DESC LIMIT 1').get()!.id;

    const result = maintenance(
      'UPDATE injection_log SET still_in_context = ? WHERE id = ?',
      [0, logId],
      ['injection_log'],
    );
    expect(result.row_count).toBe(1);
  });

  test('B-05: governed raw read still diagnoses the retired column and value', () => {
    const retired = seedRetiredEntry();
    db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, icm_transformation)
       VALUES (?, ?, 'mode3_retrieval', ?, ?)`,
    ).run('ses-maintenance-test', retired, 'hash-diag', 'pruned');

    const read = executeSamsSQL(db, db, {
      query: `SELECT icm_transformation FROM injection_log WHERE content_hash = 'hash-diag'`,
    });
    expect(read.rows).toEqual([{ icm_transformation: 'pruned' }]);

    const typeRead = executeSamsSQL(db, db, {
      query: `SELECT type FROM state_entries WHERE entry_id = 'retired-entry-1'`,
    });
    expect(typeRead.rows).toEqual([{ type: 'context_consolidated' }]);
  });

  // ── Per-table state-reference validation ──

  test('injection_log INSERT referencing a retired entry is refused (FK alone is not enough)', () => {
    const retired = seedRetiredEntry();
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', retired, 'hash-inactive'],
      ['injection_log'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);
  });

  test('injection_log INSERT referencing an active entry succeeds (positive control)', () => {
    const active = idOf('test-entry-002');
    const result = maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', active, 'hash-active'],
      ['injection_log'],
    );
    expect(result.row_count).toBe(1);
  });

  test('signed-int64 bare literals validate the exact identity SQLite executes', () => {
    seedAdjacentInt64Entries();
    // bun:sqlite's default numeric projection aliases these adjacent IDs, while CAST-to-TEXT and
    // bigint predicates discriminate them. This proves the fixture exercises the real precision edge.
    const projected = db.query<{ id: number; exact_id: string; type: string }, []>(
      `SELECT id, CAST(id AS TEXT) AS exact_id, type
       FROM state_entries WHERE entry_id IN ('int64-active', 'int64-inactive') ORDER BY exact_id`,
    ).all();
    expect(projected.map(row => row.id)).toEqual([Number(INT64_ACTIVE), Number(INT64_ACTIVE)]);
    expect(projected.map(row => [row.exact_id, row.type])).toEqual([
      [INT64_ACTIVE.toString(), 'observation'],
      [INT64_INACTIVE.toString(), 'context_consolidated'],
    ]);

    const before = exactMaintenanceEffects();
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES ('ses-maintenance-test', ${INT64_INACTIVE}, 'mode3_retrieval', 'int64-bare-inactive')`,
      [],
      ['injection_log'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(exactMaintenanceEffects()).toEqual(before);

    expect(maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES ('ses-maintenance-test', ${INT64_ACTIVE}, 'mode3_retrieval', 'int64-bare-active')`,
      [],
      ['injection_log'],
    ).row_count).toBe(1);
    expect(db.query<{ exact_ref: string }, []>(
      `SELECT CAST(state_entry_id AS TEXT) AS exact_ref FROM injection_log
       WHERE content_hash = 'int64-bare-active'`,
    ).get()!.exact_ref).toBe(INT64_ACTIVE.toString());
  });

  test('canonical string and bigint references preserve signed-int64 identity and audit safely', () => {
    seedAdjacentInt64Entries();

    for (const [label, value] of [
      ['string', INT64_INACTIVE.toString()],
      ['bigint', INT64_INACTIVE],
    ] as const) {
      const before = exactMaintenanceEffects();
      expect(() => maintenance(
        `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
         VALUES (?, ?, 'mode3_retrieval', ?)`,
        ['ses-maintenance-test', value, `int64-${label}-inactive`],
        ['injection_log'],
      )).toThrow(/retired \(inactive\) state entry/);
      expect(exactMaintenanceEffects()).toEqual(before);
    }

    expect(maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', INT64_ACTIVE, 'int64-bigint-active'],
      ['injection_log'],
    ).row_count).toBe(1);
    const paramsJson = db.query<{ params_json: string }, []>(
      'SELECT params_json FROM tool_write_log ORDER BY id DESC LIMIT 1',
    ).get()!.params_json;
    expect(JSON.parse(paramsJson)).toEqual([
      'ses-maintenance-test',
      { $sams_sql_param: 'bigint', decimal: INT64_ACTIVE.toString() },
      'int64-bigint-active',
    ]);
  });

  test('unsafe numbers and noncanonical/out-of-range int64 references fail before every side effect', () => {
    seedAdjacentInt64Entries();
    const rejected = [
      Number(INT64_INACTIVE), // aliases the active adjacent ID in JS and must never be trusted
      '09007199254740992',
      '-0',
      '+9007199254740992',
      9223372036854775808n,
      -9223372036854775809n,
    ];
    for (const [index, value] of rejected.entries()) {
      const before = exactMaintenanceEffects();
      expect(() => maintenance(
        `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
         VALUES (?, ?, 'mode3_retrieval', ?)`,
        ['ses-maintenance-test', value, `int64-reject-${index}`],
        ['injection_log'],
      )).toThrow(/unsafe JavaScript integer|canonical signed decimal|signed 64-bit|SQLite signed 64-bit/i);
      expect(exactMaintenanceEffects()).toEqual(before);
    }
  });

  test('safe JS integer boundaries remain valid positive controls', () => {
    const safeMax = BigInt(Number.MAX_SAFE_INTEGER);
    const safeMin = BigInt(Number.MIN_SAFE_INTEGER);
    seedActiveExactId(safeMax, 'safe-max');
    seedActiveExactId(safeMin, 'safe-min');

    expect(maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', Number.MAX_SAFE_INTEGER, 'safe-max-ref'],
      ['injection_log'],
    ).row_count).toBe(1);
    expect(maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', Number.MIN_SAFE_INTEGER, 'safe-min-ref'],
      ['injection_log'],
    ).row_count).toBe(1);
    expect(db.query<{ exact_ref: string }, []>(
      `SELECT CAST(state_entry_id AS TEXT) AS exact_ref FROM injection_log
       WHERE content_hash = 'safe-max-ref'`,
    ).get()!.exact_ref).toBe(safeMax.toString());
    expect(db.query<{ exact_ref: string }, []>(
      `SELECT CAST(state_entry_id AS TEXT) AS exact_ref FROM injection_log
       WHERE content_hash = 'safe-min-ref'`,
    ).get()!.exact_ref).toBe(safeMin.toString());
  });

  test('retained before-image references use exact CAST-to-TEXT identity', () => {
    seedAdjacentInt64Entries();
    const insert = db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    );
    insert.run('ses-maintenance-test', INT64_INACTIVE, 'int64-retained-inactive');
    insert.run('ses-maintenance-test', INT64_ACTIVE, 'int64-retained-active');
    const inactiveLog = db.query<{ id: number }, []>(
      `SELECT id FROM injection_log WHERE content_hash = 'int64-retained-inactive'`,
    ).get()!.id;
    const activeLog = db.query<{ id: number }, []>(
      `SELECT id FROM injection_log WHERE content_hash = 'int64-retained-active'`,
    ).get()!.id;

    const before = exactMaintenanceEffects();
    expect(() => maintenance(
      'UPDATE injection_log SET still_in_context = ? WHERE id = ?',
      [0, inactiveLog],
      ['injection_log'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(exactMaintenanceEffects()).toEqual(before);
    expect(db.query<{ still_in_context: number }, [number]>(
      'SELECT still_in_context FROM injection_log WHERE id = ?',
    ).get(inactiveLog)!.still_in_context).toBe(1);

    expect(maintenance(
      'UPDATE injection_log SET still_in_context = ? WHERE id = ?',
      [0, activeLog],
      ['injection_log'],
    ).row_count).toBe(1);
  });

  test('direct state_entries maintenance selected by canonical string audits only exact active O', () => {
    assertDirectAuditUsesExactIdentity(DIRECT_INT64_ACTIVE.toString());
  });

  test('direct state_entries maintenance selected by bigint audits only exact active O', () => {
    assertDirectAuditUsesExactIdentity(DIRECT_INT64_ACTIVE);
  });

  test('state_history sequence arithmetic accepts the exact signed-int64 maximum', () => {
    seedDirectAuditAdjacentInt64Entries();
    db.prepare(
      `INSERT INTO state_history (
         state_entry_id, sequence_number, field_changed, new_value, actor_type
       ) VALUES (?, ?, 'seed-boundary', 'seed', 'system')`,
    ).run(DIRECT_INT64_ACTIVE, SQLITE_INT64_MAX - 1n);

    expect(maintenance(
      'UPDATE state_entries SET access_count = ? WHERE id = ?',
      [DIRECT_INT64_ACTIVE, DIRECT_INT64_ACTIVE],
      ['state_entries'],
    ).row_count).toBe(1);
    const sequence = db.query<{ seq: string }, [bigint]>(
      `SELECT CAST(sequence_number AS TEXT) AS seq
       FROM state_history
       WHERE state_entry_id = ? AND field_changed = 'access_count'`,
    ).get(DIRECT_INT64_ACTIVE)!.seq;
    expect(sequence).toBe(SQLITE_INT64_MAX.toString());
  });

  test('state_history sequence overflow fails closed and rolls back every effect', () => {
    seedDirectAuditAdjacentInt64Entries();
    db.prepare(
      `INSERT INTO state_history (
         state_entry_id, sequence_number, field_changed, new_value, actor_type
       ) VALUES (?, ?, 'seed-maximum', 'seed', 'system')`,
    ).run(DIRECT_INT64_ACTIVE, SQLITE_INT64_MAX);
    const beforeEffects = exactMaintenanceEffects();
    const beforeActive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_ACTIVE)!;
    const beforeInactive = db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_INACTIVE)!;

    expect(() => maintenance(
      'UPDATE state_entries SET access_count = ? WHERE id = ?',
      [DIRECT_INT64_ACTIVE, DIRECT_INT64_ACTIVE.toString()],
      ['state_entries'],
    )).toThrow(/history_sequence_overflow|signed 64-bit maximum/i);

    expect(exactMaintenanceEffects()).toEqual(beforeEffects);
    expect(db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_ACTIVE)).toEqual(beforeActive);
    expect(db.query<{ access_count: string; version: number }, [bigint]>(
      'SELECT CAST(access_count AS TEXT) AS access_count, version FROM state_entries WHERE id = ?',
    ).get(DIRECT_INT64_INACTIVE)).toEqual(beforeInactive);
    expect(db.query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM write_audit_log WHERE action = 'UPDATE'`,
    ).get()!.c).toBe(0);
  });

  test('a NON-reference UPDATE still rejects when the row retains an inactive reference', () => {
    const retired = seedRetiredEntry();
    db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    ).run('ses-maintenance-test', retired, 'hash-retained');
    const logId = db.query<{ id: number }, []>('SELECT id FROM injection_log ORDER BY id DESC LIMIT 1').get()!.id;

    expect(() => maintenance(
      'UPDATE injection_log SET still_in_context = ? WHERE id = ?',
      [0, logId],
      ['injection_log'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ v: number }, [number]>(
      'SELECT still_in_context AS v FROM injection_log WHERE id = ?',
    ).get(logId)!.v).toBe(1); // unchanged — no partial write
  });

  test('retrieval_feedback DML validates its required state reference', () => {
    const retired = seedRetiredEntry();
    expect(() => maintenance(
      `INSERT INTO retrieval_feedback (state_entry_id, session_id, retrieval_mode, useful_score, feedback_actor_type)
       VALUES (?, ?, 'search', ?, 'agent')`,
      [retired, 'ses-maintenance-test', 0.5],
      ['retrieval_feedback'],
    )).toThrow(/retired \(inactive\) state entry/);

    const active = idOf('test-entry-001');
    const ok = maintenance(
      `INSERT INTO retrieval_feedback (state_entry_id, session_id, retrieval_mode, useful_score, feedback_actor_type)
       VALUES (?, ?, 'search', ?, 'agent')`,
      [active, 'ses-maintenance-test', 0.5],
      ['retrieval_feedback'],
    );
    expect(ok.row_count).toBe(1);
  });

  test('coactivation_pairs INSERT validates BOTH canonical endpoints', () => {
    seedRetiredEntry();
    expect(() => maintenance(
      'INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)',
      ['test-entry-001', 'retired-entry-1', 1],
      ['coactivation_pairs'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM coactivation_pairs').get()!.c).toBe(0);

    const ok = maintenance(
      'INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)',
      ['test-entry-001', 'test-entry-002', 1],
      ['coactivation_pairs'],
    );
    expect(ok.row_count).toBe(1);
  });

  test('state_lineage validates every non-NULL reference and allows a NULL optional one', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');

    expect(() => maintenance(
      'INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, contribution_type) VALUES (?, ?, ?)',
      [active, retired, 'primary'],
      ['state_lineage'],
    )).toThrow(/retired \(inactive\) state entry/);

    // Nullable reference may be NULL; the required one must still be active.
    const ok = maintenance(
      'INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, contribution_type) VALUES (?, ?, ?)',
      [active, null, 'primary'],
      ['state_lineage'],
    );
    expect(ok.row_count).toBe(1);
  });

  test('validation_findings base-table INSERT validates its nullable reference', () => {
    const retired = seedRetiredEntry();
    expect(() => maintenance(
      'INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?)',
      ['find-cp070-1', retired, 'factual_error', 'low', 'open'],
      ['validation_findings'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM validation_findings').get()!.c).toBe(0);
  });

  test('state_nodes validates its nullable reference; state_edges stays FK-governed', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');

    expect(() => maintenance(
      'INSERT INTO state_nodes (state_entry_id, name, node_type) VALUES (?, ?, ?)',
      [retired, 'retired-node', 'entity'],
      ['state_nodes'],
    )).toThrow(/retired \(inactive\) state entry/);

    // Two FK-governed nodes over ACTIVE entries…
    maintenance('INSERT INTO state_nodes (state_entry_id, name, node_type) VALUES (?, ?, ?)', [active, 'n1', 'entity'], ['state_nodes']);
    maintenance('INSERT INTO state_nodes (state_entry_id, name, node_type) VALUES (?, ?, ?)', [active, 'n2', 'entity'], ['state_nodes']);
    const nodes = db.query<{ id: number }, []>('SELECT id FROM state_nodes ORDER BY id').all();
    expect(nodes.length).toBe(2);

    // …and an edge between them: state_edges references state_nodes, never state_entries, so it
    // carries no direct reference validation (PHYSICAL-ONLY EXCLUSION).
    const edge = maintenance(
      'INSERT INTO state_edges (source_id, target_id, edge_type) VALUES (?, ?, ?)',
      [nodes[0].id, nodes[1].id, 'semantic'],
      ['state_edges'],
    );
    expect(edge.row_count).toBe(1);
  });

  test('the graph reference exclusion still has no live population or query', () => {
    const src = join(import.meta.dir, '../../src');
    const graphUse = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|FROM|JOIN)\s+["`\[]?(?:state_nodes|state_edges)\b/i;
    // A new live graph route requires re-evaluating the physical-only exclusion.
    expect(graphUse.test('INSERT INTO state_nodes (name) VALUES (?)')).toBe(true);
    expect(graphUse.test('UPDATE state_edges SET is_dormant = 1')).toBe(false);
    expect(readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.ts')
      && graphUse.test(readFileSync(join(src, path), 'utf8')))).toEqual([]);
  });

  test('state_entries UPDATE refuses an inactive direct target while the active control succeeds', () => {
    seedRetiredEntry();
    const retiredBefore = db.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-entry-1'`,
    ).get()!;
    const auditsBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c;

    expect(() => maintenance(
      'UPDATE state_entries SET confidence = ? WHERE entry_id = ?',
      [0.1, 'retired-entry-1'],
      ['state_entries'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ confidence: number; version: number }, []>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = 'retired-entry-1'`,
    ).get()!).toEqual(retiredBefore);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c).toBe(auditsBefore);

    expect(maintenance(
      'UPDATE state_entries SET confidence = ? WHERE entry_id = ?',
      [0.73, 'test-entry-001'],
      ['state_entries'],
    ).row_count).toBe(1);
  });

  test('injection_log DELETE validates retained references; active DELETE remains available', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');
    const insert = db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    );
    insert.run('ses-maintenance-test', retired, 'hash-delete-retired');
    insert.run('ses-maintenance-test', active, 'hash-delete-active');
    const retiredLog = db.query<{ id: number }, []>(
      `SELECT id FROM injection_log WHERE content_hash = 'hash-delete-retired'`,
    ).get()!.id;
    const activeLog = db.query<{ id: number }, []>(
      `SELECT id FROM injection_log WHERE content_hash = 'hash-delete-active'`,
    ).get()!.id;

    expect(() => maintenance('DELETE FROM injection_log WHERE id = ?', [retiredLog], ['injection_log']))
      .toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ c: number }, [number]>('SELECT COUNT(*) AS c FROM injection_log WHERE id = ?').get(retiredLog)!.c).toBe(1);

    expect(maintenance('DELETE FROM injection_log WHERE id = ?', [activeLog], ['injection_log']).row_count).toBe(1);
  });

  test('retrieval_feedback inactive UPDATE/DELETE fail closed; active controls succeed', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');
    const insert = db.prepare(
      `INSERT INTO retrieval_feedback
         (state_entry_id, session_id, retrieval_mode, useful_score, feedback_actor_type)
       VALUES (?, ?, 'search', ?, 'agent')`,
    );
    insert.run(retired, 'ses-maintenance-test', 0.2);
    insert.run(active, 'ses-maintenance-test', 0.3);
    const rows = db.query<{ id: number; state_entry_id: number }, []>(
      'SELECT id, state_entry_id FROM retrieval_feedback ORDER BY id',
    ).all();
    const retiredRow = rows.find(row => row.state_entry_id === retired)!;
    const activeRow = rows.find(row => row.state_entry_id === active)!;
    const auditsBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c;

    expect(() => maintenance(
      'UPDATE retrieval_feedback SET useful_score = ? WHERE id = ?',
      [0.9, retiredRow.id],
      ['retrieval_feedback'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(() => maintenance(
      'DELETE FROM retrieval_feedback WHERE id = ?',
      [retiredRow.id],
      ['retrieval_feedback'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c).toBe(auditsBefore);

    expect(maintenance(
      'UPDATE retrieval_feedback SET useful_score = ? WHERE id = ?',
      [0.8, activeRow.id],
      ['retrieval_feedback'],
    ).row_count).toBe(1);
    expect(maintenance(
      'DELETE FROM retrieval_feedback WHERE id = ?',
      [activeRow.id],
      ['retrieval_feedback'],
    ).row_count).toBe(1);
  });

  test('coactivation_pairs inactive UPDATE/DELETE fail closed; active controls succeed', () => {
    seedRetiredEntry();
    db.prepare(
      'INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)',
    ).run('retired-entry-1', 'test-entry-001', 1);
    db.prepare(
      'INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count) VALUES (?, ?, ?)',
    ).run('test-entry-001', 'test-entry-002', 1);

    expect(() => maintenance(
      'UPDATE coactivation_pairs SET coactivation_count = ? WHERE a_entry_id = ? AND b_entry_id = ?',
      [2, 'retired-entry-1', 'test-entry-001'],
      ['coactivation_pairs'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(() => maintenance(
      'DELETE FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?',
      ['retired-entry-1', 'test-entry-001'],
      ['coactivation_pairs'],
    )).toThrow(/retired \(inactive\) state entry/);

    expect(maintenance(
      'UPDATE coactivation_pairs SET coactivation_count = ? WHERE a_entry_id = ? AND b_entry_id = ?',
      [2, 'test-entry-001', 'test-entry-002'],
      ['coactivation_pairs'],
    ).row_count).toBe(1);
    expect(maintenance(
      'DELETE FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?',
      ['test-entry-001', 'test-entry-002'],
      ['coactivation_pairs'],
    ).row_count).toBe(1);
  });

  test('state_lineage inactive UPDATE/DELETE fail closed; active controls succeed', () => {
    const retired = seedRetiredEntry();
    const activeA = idOf('test-entry-001');
    const activeB = idOf('test-entry-002');
    const insert = db.prepare(
      `INSERT INTO state_lineage
         (synthesized_state_entry_id, source_state_entry_id, contribution_type)
       VALUES (?, ?, 'primary')`,
    );
    insert.run(activeA, retired);
    insert.run(activeA, activeB);
    const rows = db.query<{ id: number; source_state_entry_id: number }, []>(
      'SELECT id, source_state_entry_id FROM state_lineage ORDER BY id',
    ).all();
    const retiredRow = rows.find(row => row.source_state_entry_id === retired)!;
    const activeRow = rows.find(row => row.source_state_entry_id === activeB)!;

    expect(() => maintenance(
      'UPDATE state_lineage SET contribution_type = ? WHERE id = ?',
      ['supporting', retiredRow.id],
      ['state_lineage'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(() => maintenance('DELETE FROM state_lineage WHERE id = ?', [retiredRow.id], ['state_lineage']))
      .toThrow(/retired \(inactive\) state entry/);

    expect(maintenance(
      'UPDATE state_lineage SET contribution_type = ? WHERE id = ?',
      ['supporting', activeRow.id],
      ['state_lineage'],
    ).row_count).toBe(1);
    expect(maintenance('DELETE FROM state_lineage WHERE id = ?', [activeRow.id], ['state_lineage']).row_count).toBe(1);
  });

  test('validation_findings inactive UPDATE/DELETE fail closed; active controls succeed', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');
    const insert = db.prepare(
      `INSERT INTO validation_findings
         (finding_id, state_entry_id, finding_type, severity, disposition)
       VALUES (?, ?, 'other', 'low', 'open')`,
    );
    insert.run('vf-retired-dml', retired);
    insert.run('vf-active-dml', active);

    expect(() => maintenance(
      'UPDATE validation_findings SET disposition = ? WHERE finding_id = ?',
      ['deferred', 'vf-retired-dml'],
      ['validation_findings'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(() => maintenance(
      'DELETE FROM validation_findings WHERE finding_id = ?',
      ['vf-retired-dml'],
      ['validation_findings'],
    )).toThrow(/retired \(inactive\) state entry/);

    expect(maintenance(
      'UPDATE validation_findings SET disposition = ? WHERE finding_id = ?',
      ['accepted', 'vf-active-dml'],
      ['validation_findings'],
    ).row_count).toBe(1);
    expect(maintenance(
      'DELETE FROM validation_findings WHERE finding_id = ?',
      ['vf-active-dml'],
      ['validation_findings'],
    ).row_count).toBe(1);
  });

  test('state_nodes inactive UPDATE/DELETE fail closed; active controls succeed', () => {
    const retired = seedRetiredEntry();
    const active = idOf('test-entry-001');
    const insert = db.prepare(
      'INSERT INTO state_nodes (state_entry_id, name, node_type) VALUES (?, ?, ?)',
    );
    insert.run(retired, 'retired-node-dml', 'entity');
    insert.run(active, 'active-node-dml', 'entity');
    const retiredNode = db.query<{ id: number }, []>(
      `SELECT id FROM state_nodes WHERE name = 'retired-node-dml'`,
    ).get()!.id;
    const activeNode = db.query<{ id: number }, []>(
      `SELECT id FROM state_nodes WHERE name = 'active-node-dml'`,
    ).get()!.id;

    expect(() => maintenance(
      'UPDATE state_nodes SET name = ? WHERE id = ?',
      ['blocked-node', retiredNode],
      ['state_nodes'],
    )).toThrow(/retired \(inactive\) state entry/);
    expect(() => maintenance('DELETE FROM state_nodes WHERE id = ?', [retiredNode], ['state_nodes']))
      .toThrow(/retired \(inactive\) state entry/);

    expect(maintenance(
      'UPDATE state_nodes SET name = ? WHERE id = ?',
      ['active-node-updated', activeNode],
      ['state_nodes'],
    ).row_count).toBe(1);
    expect(maintenance('DELETE FROM state_nodes WHERE id = ?', [activeNode], ['state_nodes']).row_count).toBe(1);
  });

  test('no-state-reference tables are unaffected by reference validation', () => {
    const result = maintenance(
      'INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES (?, ?, ?)',
      ['ses-maintenance-test', 'Associate-Opus', 'associate'],
      ['session_agents'],
    );
    expect(result.row_count).toBe(1);
  });

  // ── transition_counts: observation-time telemetry contract ──

  test('transition_counts INSERT resolves endpoints and refuses an inactive one', () => {
    seedRetiredEntry();
    // The endpoint resolver intentionally rejects malformed-but-present IDs. Re-key these raw
    // fixtures to routable forms so this test discriminates inactive-vs-active endpoint behavior.
    db.prepare('UPDATE state_entries SET entry_id = ? WHERE entry_id = ?')
      .run('test-entry:001', 'test-entry-001');
    db.prepare('UPDATE state_entries SET entry_id = ? WHERE entry_id = ?')
      .run('test-entry:002', 'test-entry-002');
    db.prepare('UPDATE state_entries SET entry_id = ? WHERE entry_id = ?')
      .run('retired-entry:1', 'retired-entry-1');
    expect(() => maintenance(
      'INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)',
      ['test-entry:001', 'retired-entry:1', 1],
      ['transition_counts'],
    )).toThrow(/active local or federated state entry/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM transition_counts').get()!.c).toBe(0);

    const ok = maintenance(
      'INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)',
      ['test-entry:001', 'test-entry:002', 1],
      ['transition_counts'],
    );
    expect(ok.row_count).toBe(1);
  });

  test('transition_counts non-endpoint UPDATE/DELETE governs the recorded row without asserting endpoint activity', () => {
    // Record a transition between two ACTIVE entries, then retire one endpoint out-of-band.
    db.prepare('INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)')
      .run('test-entry-001', 'test-entry-003', 5);
    db.prepare(`UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = 'test-entry-003'`).run();

    // Non-endpoint UPDATE still governs the already-observed telemetry row by exact pair identity.
    const updated = maintenance(
      'UPDATE transition_counts SET count = ? WHERE from_entry_id = ? AND to_entry_id = ?',
      [6, 'test-entry-001', 'test-entry-003'],
      ['transition_counts'],
    );
    expect(updated.row_count).toBe(1);

    // DELETE likewise makes no claim about current endpoint activity.
    const deleted = maintenance(
      'DELETE FROM transition_counts WHERE from_entry_id = ? AND to_entry_id = ?',
      ['test-entry-001', 'test-entry-003'],
      ['transition_counts'],
    );
    expect(deleted.row_count).toBe(1);
  });

  test('transition_counts ENDPOINT-CHANGING UPDATE revalidates the resulting endpoint set', () => {
    db.prepare('INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)')
      .run('test-entry-001', 'test-entry-002', 1);
    seedRetiredEntry();

    expect(() => maintenance(
      'UPDATE transition_counts SET to_entry_id = ? WHERE from_entry_id = ? AND to_entry_id = ?',
      ['retired-entry-1', 'test-entry-001', 'test-entry-002'],
      ['transition_counts'],
    )).toThrow(/active local or federated state entry/);
  });

  test('transition_counts historical exemption rejects broad/count-only/extra predicates', () => {
    db.prepare('INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)')
      .run('test-entry-001', 'test-entry-002', 5);

    for (const [query, params] of [
      ['UPDATE transition_counts SET count = ? WHERE count = ?', [6, 5]],
      ['DELETE FROM transition_counts WHERE from_entry_id = ?', ['test-entry-001']],
      [
        'UPDATE transition_counts SET count = ? WHERE from_entry_id = ? AND to_entry_id = ? AND count = ?',
        [6, 'test-entry-001', 'test-entry-002', 5],
      ],
    ] as const) {
      expect(() => maintenance(query, [...params], ['transition_counts']))
        .toThrow(/exact.*pair|pair predicate|two-column/i);
    }

    expect(db.query<{ count: number }, []>(
      `SELECT count FROM transition_counts
       WHERE from_entry_id = 'test-entry-001' AND to_entry_id = 'test-entry-002'`,
    ).get()!.count).toBe(5);
  });

  test('transition_counts exact pair accepts reversed key order for active telemetry', () => {
    db.prepare('INSERT INTO transition_counts (from_entry_id, to_entry_id, count) VALUES (?, ?, ?)')
      .run('test-entry-001', 'test-entry-002', 1);

    const updated = maintenance(
      'UPDATE transition_counts SET count = ? WHERE to_entry_id = ? AND from_entry_id = ?',
      [2, 'test-entry-002', 'test-entry-001'],
      ['transition_counts'],
    );
    expect(updated.row_count).toBe(1);

    const deleted = maintenance(
      'DELETE FROM transition_counts WHERE to_entry_id = ? AND from_entry_id = ?',
      ['test-entry-002', 'test-entry-001'],
      ['transition_counts'],
    );
    expect(deleted.row_count).toBe(1);
  });

  // ── Ambiguity fails closed ──

  test('maintenance INSERT rejects a placeholder expression that shifts a later state reference', () => {
    const active = idOf('test-entry-001');
    const retired = seedRetiredEntry();
    const logsBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c;
    const auditsBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c;
    const backupBefore = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
    ).get()?.value ?? null;

    // Param 0 is an active PK and was formerly validated as state_entry_id. SQLite binds param 1
    // (the retired PK) to the actual state_entry_id after evaluating the preceding expression.
    expect(() => maintenance(
      `INSERT INTO injection_log
         (still_in_context, state_entry_id, session_id, injection_type, content_hash)
       VALUES (? * 0 + 1, ?, ?, 'mode3_retrieval', ?)`,
      [active, retired, 'ses-maintenance-test', 'hash-shift-insert'],
      ['injection_log'],
    )).toThrow(/placeholder-bearing|state-entry reference/);

    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(logsBefore);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c).toBe(auditsBefore);
    expect(db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
    ).get()?.value ?? null).toBe(backupBefore);
  });

  test('maintenance UPDATE rejects a placeholder expression that shifts a later state reference', () => {
    const active = idOf('test-entry-001');
    const retired = seedRetiredEntry();
    db.prepare(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ?, 'mode3_retrieval', ?)`,
    ).run('ses-maintenance-test', active, 'hash-shift-update');
    const log = db.query<{ id: number; state_entry_id: number; still_in_context: number }, []>(
      `SELECT id, state_entry_id, still_in_context FROM injection_log
       WHERE content_hash = 'hash-shift-update'`,
    ).get()!;
    const auditsBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c;
    const backupBefore = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
    ).get()?.value ?? null;

    expect(() => maintenance(
      'UPDATE injection_log SET still_in_context = ? * 0 + 1, state_entry_id = ? WHERE id = ?',
      [active, retired, log.id],
      ['injection_log'],
    )).toThrow(/placeholder-bearing|state-entry reference/);

    expect(db.query<{ state_entry_id: number; still_in_context: number }, [number]>(
      'SELECT state_entry_id, still_in_context FROM injection_log WHERE id = ?',
    ).get(log.id)!).toEqual({ state_entry_id: log.state_entry_id, still_in_context: log.still_in_context });
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM tool_write_log').get()!.c).toBe(auditsBefore);
    expect(db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'backup_change_counter'`,
    ).get()?.value ?? null).toBe(backupBefore);
  });

  test('a subquery in a reference position fails closed', () => {
    // No LIMIT/ORDER BY here — otherwise the pre-existing CP-052 guard rejects first and this
    // would not exercise the CP-070 reference planner at all.
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, (SELECT id FROM state_entries WHERE entry_id = 'test-entry-001'), 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', 'hash-expr'],
      ['injection_log'],
    )).toThrow(/state-entry reference/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);
  });

  test('a computed expression in a reference position fails closed', () => {
    const active = idOf('test-entry-001');
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash)
       VALUES (?, ${active} + 0, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', 'hash-computed'],
      ['injection_log'],
    )).toThrow(/state-entry reference/);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(0);
  });

  test('an INSERT omitting a required reference column fails closed', () => {
    expect(() => maintenance(
      `INSERT INTO injection_log (session_id, injection_type, content_hash)
       VALUES (?, 'mode3_retrieval', ?)`,
      ['ses-maintenance-test', 'hash-missing'],
      ['injection_log'],
    )).toThrow(/state-entry reference/);
  });
});
// CP-stm-091 C6/C6b: maintenance edits journal what their triggers change (T8b extends T-08b; T9).
describe('CP-stm-091 maintenance journaling of trigger-made state changes (T8b, T9)', () => {
  let db: Database;
  let ctx: SessionContext;
  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    seedEntries(db, GOLDEN_ENTRIES);
    db.prepare('INSERT INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)')
      .run('ses-maintenance-test', '2026-06-18T12:00:00', '2026-06-18T12:00:00');
    ctx = makeSessionContext();
  });
  afterEach(() => { cleanupDb(db); });

  const target = () => db.query<{ id: number; confidence: number; confidence_source: string }, []>(
    "SELECT id, confidence, confidence_source FROM state_entries WHERE entry_id = 'test-entry-001'").get()!;
  type H = { field_changed: string; old_value: string | null; new_value: string; change_reason: string; actor_type: string; actor_id: string; created_at: string };
  const history = (id: number | bigint, after = 0) => db.query<H, [number | bigint, number]>(
    `SELECT field_changed, old_value, new_value, change_reason, actor_type, actor_id, created_at FROM state_history
     WHERE state_entry_id = ? AND id > ? ORDER BY id`).all(id, after);
  const maxHistory = () => db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM state_history').get()!.id;
  const finding = (findingId: string, entry: unknown, severity: string, reason = 'T8b finding') => executeMaintenanceSQL(db, {
    query: 'INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?)',
    params: [findingId, entry as number, 'factual_error', severity, 'open'], write_tables: ['validation_findings'], reason, max_rows: 1,
  }, ctx);
  const counts = () => JSON.stringify({
    findings: db.query('SELECT COUNT(*) AS n FROM validation_findings').get(),
    entries: db.query('SELECT * FROM state_entries ORDER BY id').all(),
    history: db.query('SELECT COUNT(*) AS n FROM state_history').get(),
    audit: db.query('SELECT COUNT(*) AS n FROM write_audit_log').get(),
    toolLog: db.query('SELECT COUNT(*) AS n FROM tool_write_log').get(),
    counter: db.query("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get(),
  });

  test('T8b high severity: exact confidence and source rows with the maintenance reason and attribution', () => {
    db.query("UPDATE state_entries SET confidence_source = 'explicit' WHERE entry_id = 'test-entry-001'").run();
    const before = target(); const b = maxHistory();
    finding('f-high', before.id, 'high');
    const rows = history(before.id, b);
    expect(rows.map(r => [r.field_changed, r.old_value, r.new_value])).toEqual([
      ['confidence', String(before.confidence), String(before.confidence * 0.5)],
      ['confidence_source', 'explicit', 'bayesian'],
    ]);
    expect(new Set(rows.map(r => `${r.change_reason}|${r.actor_type}|${r.actor_id}`))).toEqual(new Set(['[MAINTENANCE_EDIT] T8b finding|agent|state-manager']));
    expect(new Set(rows.map(r => r.created_at)).size).toBe(1);
    const sideEffects = JSON.parse(db.query<{ side_effects: string }, []>('SELECT side_effects FROM tool_write_log ORDER BY id DESC LIMIT 1').get()!.side_effects);
    expect(sideEffects.state_history_rows).toBe(2);
  });

  test('T8b two successive supported INSERTs each record their own change, with a continuous chain', () => {
    db.query("UPDATE state_entries SET confidence_source = 'explicit' WHERE entry_id = 'test-entry-001'").run();
    const before = target(); const b = maxHistory();
    finding('f-one', before.id, 'high');
    const middle = maxHistory();
    finding('f-two', before.id, 'critical');
    const first = history(before.id, b).filter((_, i, all) => i < all.length - 1);
    const second = history(before.id, middle);
    expect(first.map(r => r.field_changed)).toEqual(['confidence', 'confidence_source']);
    expect(second.map(r => r.field_changed)).toEqual(['confidence']);
    expect(second[0].old_value).toBe(first[0].new_value);
    expect(second[0].new_value).toBe(String(before.confidence * 0.5 * 0.5));
  });

  test('T8b negative: a multi-tuple INSERT naming the target twice is refused before DML and changes nothing', () => {
    const id = target().id; const before = counts();
    expect(() => executeMaintenanceSQL(db, {
      query: 'INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
      params: ['f-a', id, 'factual_error', 'high', 'open', 'f-b', id, 'factual_error', 'high', 'open'],
      write_tables: ['validation_findings'], reason: 'batch', max_rows: 2,
    }, ctx)).toThrow();
    expect(counts()).toBe(before);
  });

  test('T8b negative: low severity and a NULL reference write no history row and leave the target unchanged', () => {
    const before = target(); const preimage = db.query('SELECT * FROM state_entries WHERE id = ?').get(before.id); const b = maxHistory();
    finding('f-low', before.id, 'low');
    finding('f-null', null, 'critical');
    expect(maxHistory()).toBe(b);
    expect(db.query('SELECT * FROM state_entries WHERE id = ?').get(before.id)).toEqual(preimage);
  });

  test('T8b negative: a forced history-insert failure rolls back the finding, the state change and tool_write_log', () => {
    const id = target().id; const before = counts();
    db.exec(`CREATE TEMP TRIGGER cp091_abort_history BEFORE INSERT ON main.state_history WHEN NEW.state_entry_id = ${id}
      BEGIN SELECT RAISE(ABORT, 'forced history failure'); END`);
    expect(() => finding('f-fail', id, 'high')).toThrow(/forced history failure/);
    expect(counts()).toBe(before);
  });

  test('T8b exact int64 target: journaled on the exact row above MAX_SAFE_INTEGER, never on its rounded neighbour', () => {
    const exact = 9007199254740993n; const neighbour = 9007199254740992n; // Number(exact) === Number(neighbour)
    const insert = db.prepare(`INSERT INTO state_entries (id, entry_id, type, title, content, section, actor_type, confidence)
      VALUES (?, ?, 'observation', ?, ?, 'misc', 'agent', 0.8)`);
    insert.run(neighbour, 'int64-neighbour', 'Neighbour', 'neighbour content');
    insert.run(exact, 'int64-exact', 'Exact', 'exact content');
    db.prepare("INSERT INTO state_history (state_entry_id, sequence_number, field_changed, new_value, actor_type) VALUES (?, ?, 'content', 'exact content', 'agent')")
      .run(exact, 9007199254740995n);
    finding('f-int64', exact, 'high');
    const rows = db.query<{ entry: string; seq: string; field_changed: string }, [string]>(
      `SELECT CAST(state_entry_id AS TEXT) AS entry, CAST(sequence_number AS TEXT) AS seq, field_changed FROM state_history
       WHERE CAST(state_entry_id AS TEXT) = ? AND field_changed != 'content' ORDER BY sequence_number`).all('9007199254740993');
    expect(rows).toEqual([
      { entry: '9007199254740993', seq: '9007199254740996', field_changed: 'confidence' },
      { entry: '9007199254740993', seq: '9007199254740997', field_changed: 'confidence_source' },
    ]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM state_history WHERE CAST(state_entry_id AS TEXT) = '9007199254740992'").get()!.n).toBe(0);
    expect(db.query<{ c: number }, []>("SELECT confidence AS c FROM state_entries WHERE entry_id = 'int64-neighbour'").get()!.c).toBe(0.8);
  });

  test('T9 setting invalid_at on a SEARCH_AVAILABLE row journals the trigger-made priority change', () => {
    const id = target().id;
    db.query("UPDATE state_entries SET injection_priority = 'SEARCH_AVAILABLE' WHERE id = ?").run(id);
    const b = maxHistory();
    executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?', params: ['2026-10-19 12:00:00', 'test-entry-001'],
      write_tables: ['state_entries'], reason: 'T9 retire', max_rows: 1 }, ctx);
    const rows = history(id, b);
    expect(rows.map(r => [r.field_changed, r.new_value === 'ARCHIVE' ? 'ARCHIVE' : 'time'])).toEqual([['invalid_at', 'time'], ['injection_priority', 'ARCHIVE']]);
    expect(rows[1].old_value).toBe('SEARCH_AVAILABLE');
    expect(new Set(rows.map(r => r.created_at)).size).toBe(1);
  });

  test('T9 negative: on an ARCHIVE row no priority row; writing invalid_at and injection_priority journals priority once', () => {
    const id = target().id;
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE id = ?").run(id);
    let b = maxHistory();
    executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?', params: ['2026-10-19 12:00:00', 'test-entry-001'],
      write_tables: ['state_entries'], reason: 'T9 archive', max_rows: 1 }, ctx);
    expect(history(id, b).map(r => r.field_changed)).toEqual(['invalid_at']);
    const other = db.query<{ id: number }, []>("SELECT id FROM state_entries WHERE entry_id = 'test-entry-002'").get()!.id;
    db.query("UPDATE state_entries SET injection_priority = 'ALWAYS_LOADED' WHERE id = ?").run(other);
    b = maxHistory();
    executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET invalid_at = ?, injection_priority = ? WHERE entry_id = ?',
      params: ['2026-10-19 12:00:00', 'SEARCH_AVAILABLE', 'test-entry-002'], write_tables: ['state_entries'], reason: 'T9 both', max_rows: 1 }, ctx);
    expect(history(other, b).map(r => r.field_changed).filter(f => f === 'injection_priority')).toHaveLength(1);
  });
});
