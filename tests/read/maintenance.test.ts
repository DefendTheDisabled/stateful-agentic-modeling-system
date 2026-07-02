/**
 * CP-052 — sams_sql maintenance-mode executor tests (executeMaintenanceSQL).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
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
    lastMessageFingerprint: null,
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
