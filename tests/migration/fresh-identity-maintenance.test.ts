/**
 * CP-068 §7 — the one-row identity anomaly correction, driven through the REAL
 * `sams_sql` maintenance validator and transaction path (§11 step 6, G-01's test surface).
 *
 * ⚠ THIS TEST NEVER TOUCHES REAL DATA. Every case runs on a disposable in-memory database
 * seeded with a replica of the anomalous row. Executing the correction for real is §11
 * step 10 (G-01), which carries its own attended `context-management`-local State-Manager
 * approval and is NOT authorized by CP implementation approval.
 *
 * The statement, its ordered bind vector, and its post-read are COPIED VERBATIM from
 * CP-068 §7 — this surface does not paraphrase them and does not construct an equivalent
 * statement. If the literal statement proves invalid, implementation stops and the CP is
 * amended; it is not silently adapted here (§7).
 *
 * Why the fixture uses the PRE-CP-068 `session_agents`: the correction precedes the
 * cutover (§7), so the row still carries `agent_role='principal-partner'` — a value the
 * post-CP-068 CHECK rejects. SQLite re-validates CHECK constraints on UPDATE, so running
 * this against the new schema would fail for a reason that has nothing to do with §7.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { substituteHistoricalSessionAgents } from '../fixtures/historical-schema.js';
import { executeMaintenanceSQL } from '../../src/read/tools.js';
import { SqlSecurityError } from '../../src/errors.js';
import type { SessionContext } from '../../src/types.js';

// ─── The frozen §7 bytes ────────────────────────────────────
// Verbatim from CP-068 §7 "The exact statement — this block is its single normative home".
// NO TRAILING SEMICOLON: validateSql strips single-quoted strings and rejects any
// remaining `;` as a multi-statement query, so a terminator fails before the maintenance
// policy ever sees the statement.

const FROZEN_UPDATE = `UPDATE session_agents
SET agent_id = ?
WHERE id IS ?
  AND session_id IS ?
  AND agent_id IS ?
  AND agent_role IS ?
  AND task_type IS ?
  AND task_description IS ?
  AND quality_rating IS ?
  AND notes IS ?
  AND created_at IS ?
  AND (
    SELECT COUNT(*)
    FROM session_agents
    WHERE agent_id COLLATE BINARY = ?
  ) = 1
  AND (
    SELECT COUNT(*)
    FROM session_agents
    WHERE agent_id COLLATE NOCASE = ?
  ) = 1
  AND NOT EXISTS (
    SELECT 1
    FROM session_agents
    WHERE session_id IS ?
      AND agent_id IS ?
      AND task_type IS ?
      AND id <> ?
  )`;

const FROZEN_POST_READ = `SELECT id, session_id, agent_id, agent_role, task_type,
       task_description, quality_rating, notes, created_at
FROM session_agents
WHERE id IS ?`;

/** The exact preimage (CP-068 §7 field table). */
const PREIMAGE = {
  id: 176,
  session_id: 'ses_10a006292ffeWAt7llWOSyT5jl',
  agent_id: 'principal-partner-fresh',
  agent_role: 'principal-partner',
  task_type: 'critical_review_and_integration',
  task_description:
    'Fresh critical review + integration of co-authored insights into the ACF prompt-craft philosophy doc',
  quality_rating: 'excellent',
  notes:
    'Verified every worked example against source; rejected process-not-principle item; correct git hygiene.',
  created_at: '2026-06-24 06:35:25',
} as const;

const TARGET_IDENTITY = 'partner-opus';

/**
 * Ordered bind vector — 16 values, unnumbered positional, in exactly this order.
 * Positions 2 and 16 bind as the INTEGER 176 to match `id`'s declared column type and
 * keep this frozen vector's value-and-type expectation exact (CP-068 §7, D-1).
 */
const FROZEN_BINDS: (string | number)[] = [
  /*  1 */ TARGET_IDENTITY,
  /*  2 */ 176,
  /*  3 */ PREIMAGE.session_id,
  /*  4 */ PREIMAGE.agent_id,
  /*  5 */ PREIMAGE.agent_role,
  /*  6 */ PREIMAGE.task_type,
  /*  7 */ PREIMAGE.task_description,
  /*  8 */ PREIMAGE.quality_rating,
  /*  9 */ PREIMAGE.notes,
  /* 10 */ PREIMAGE.created_at,
  /* 11 */ PREIMAGE.agent_id,
  /* 12 */ PREIMAGE.agent_id,
  /* 13 */ PREIMAGE.session_id,
  /* 14 */ TARGET_IDENTITY,
  /* 15 */ PREIMAGE.task_type,
  /* 16 */ 176,
];

const REASON = 'CP-068 §7: correct the evidenced one-row identity anomaly (test harness)';

function makeSessionContext(): SessionContext {
  return {
    session_id: 'ses-cp068-fresh-identity',
    project_path: '/tmp/sams-cp068-fresh-identity',
    session_index: 1,
    session_injected: false,
    agent_name: 'state-manager',
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-06-24T06:35:25',
    recent_term_windows: new Map(),
    recentTurns: [],
    lastMessageFingerprint: null,
    last_critical_check_at: null,
    message_count: 0,
  };
}

function insertSession(db: Database, id: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO sessions (id, started_at, last_activity_at) VALUES (?, ?, ?)',
  ).run(id, '2026-06-24T06:00:00', '2026-06-24T07:00:00');
}

/**
 * Seed the exact anomalous row into a disposable pre-CP-068 `session_agents`.
 *
 * `overrides` is deliberately widened away from `Partial<typeof PREIMAGE>`: PREIMAGE is
 * `as const`, so its field types are the literal frozen values — which is what keeps the
 * preimage exact, but would forbid seeding a DRIFTED row.
 */
function seedAnomalousRow(
  db: Database,
  overrides: Partial<Record<keyof typeof PREIMAGE, string | number>> = {},
): void {
  const row = { ...PREIMAGE, ...overrides };
  insertSession(db, String(row.session_id));
  db.prepare(
    `INSERT INTO session_agents
       (id, session_id, agent_id, agent_role, task_type,
        task_description, quality_rating, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    Number(row.id), String(row.session_id), String(row.agent_id), String(row.agent_role),
    String(row.task_type), String(row.task_description), String(row.quality_rating),
    String(row.notes), String(row.created_at),
  );
}

function readNineFields(db: Database, id: number) {
  return db
    .query<Record<string, unknown>, [number]>(FROZEN_POST_READ)
    .get(id);
}

describe('CP-068 §7 — frozen one-row identity maintenance (disposable copies only)', () => {
  let db: Database;
  let ctx: SessionContext;

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    // Pre-CP-068 session_agents: the correction runs BEFORE the cutover.
    substituteHistoricalSessionAgents(db);
    ctx = makeSessionContext();
  });

  afterEach(() => {
    cleanupDb(db);
  });

  // ─── The statement itself ─────────────────────────────────

  test('the frozen statement carries no trailing semicolon and no forbidden clause', () => {
    expect(FROZEN_UPDATE.trimEnd().endsWith(';')).toBe(false);
    expect(FROZEN_POST_READ.trimEnd().endsWith(';')).toBe(false);
    expect(FROZEN_UPDATE).not.toMatch(/\bRETURNING\b/i);
    expect(FROZEN_UPDATE).not.toMatch(/\bORDER\s+BY\b/i);
    expect(FROZEN_UPDATE).not.toMatch(/\bLIMIT\b/i);
    // Placeholder alignment: 16 total = 1 in SET + 15 in WHERE.
    expect((FROZEN_UPDATE.match(/\?/g) ?? []).length).toBe(16);
    expect(FROZEN_BINDS).toHaveLength(16);
    // Unnumbered positional only — no ?N and no named markers.
    expect(FROZEN_UPDATE).not.toMatch(/\?\d/);
    expect(FROZEN_UPDATE).not.toMatch(/[:@$][A-Za-z_]/);
  });

  test('positions 2 and 16 bind as integers, every other value as text', () => {
    expect(typeof FROZEN_BINDS[1]).toBe('number');
    expect(typeof FROZEN_BINDS[15]).toBe('number');
    for (let i = 0; i < FROZEN_BINDS.length; i++) {
      if (i === 1 || i === 15) continue;
      expect(typeof FROZEN_BINDS[i]).toBe('string');
    }
  });

  // ─── PENDING row: logical row count exactly 1 ─────────────

  test('G-01 PENDING: the frozen statement affects exactly 1 logical row and corrects only agent_id', () => {
    seedAnomalousRow(db);

    const result = executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE,
      params: FROZEN_BINDS,
      write_tables: ['session_agents'],
      max_rows: 1,
      reason: REASON,
    }, ctx);

    // Success requires the returned logical row count to be exactly 1.
    expect(result.row_count).toBe(1);

    // Exact nine-field post-read, run as a SEPARATE read statement (RETURNING is forbidden).
    const after = readNineFields(db, 176)!;
    expect(after).toEqual({
      id: PREIMAGE.id,
      session_id: PREIMAGE.session_id,
      agent_id: TARGET_IDENTITY, // the ONLY permitted difference
      agent_role: PREIMAGE.agent_role, // stays 'principal-partner' for the identity-blind migration
      task_type: PREIMAGE.task_type,
      task_description: PREIMAGE.task_description,
      quality_rating: PREIMAGE.quality_rating,
      notes: PREIMAGE.notes,
      created_at: PREIMAGE.created_at,
    });
  });

  test('the correction changes agent_id ONLY — agent_role is left for the migration to map', () => {
    seedAnomalousRow(db);
    executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx);
    const role = db.query<{ agent_role: string | null }, []>(
      'SELECT agent_role FROM session_agents WHERE id = 176',
    ).get();
    expect(role?.agent_role).toBe('principal-partner');
  });

  // ─── CONFLICT cases: logical row count 0 is NOT success ───

  test('CONFLICT: a drifted row yields logical row count 0, not success', () => {
    // One field differs from the frozen preimage — the bound predicate no longer matches.
    seedAnomalousRow(db, { notes: 'Drifted after the preimage was captured.' });

    const result = executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx);

    // A 0-row result means the row drifted. It is a CONFLICT the operator must act on,
    // never a silently-accepted success.
    expect(result.row_count).toBe(0);

    const after = readNineFields(db, 176)!;
    expect(after.agent_id).toBe(PREIMAGE.agent_id); // untouched
  });

  test('CONFLICT: an added NOCASE case variant yields 0 rows', () => {
    seedAnomalousRow(db);
    insertSession(db, 'ses_variant');
    db.prepare(
      `INSERT INTO session_agents (id, session_id, agent_id, agent_role, task_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(9001, 'ses_variant', 'PRINCIPAL-PARTNER-FRESH', 'associate', 'other', '2026-06-25 00:00:00');

    const result = executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx);

    // BINARY count is still 1, but NOCASE count is 2 — the completeness guard refuses.
    expect(result.row_count).toBe(0);
    expect(readNineFields(db, 176)!.agent_id).toBe(PREIMAGE.agent_id);
  });

  test('CONFLICT: a dedup collision at the target identity yields 0 rows', () => {
    seedAnomalousRow(db);
    db.prepare(
      `INSERT INTO session_agents (id, session_id, agent_id, agent_role, task_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(9002, PREIMAGE.session_id, TARGET_IDENTITY, 'associate', PREIMAGE.task_type, '2026-06-25 00:00:00');

    const result = executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx);

    // NOT EXISTS on (session_id, agent_id, task_type) at the target, excluding id 176.
    expect(result.row_count).toBe(0);
    expect(readNineFields(db, 176)!.agent_id).toBe(PREIMAGE.agent_id);
  });

  test('the guards are atomic with the statement, not a preflight the row could drift behind', () => {
    // Every condition lives inside the single statement's WHERE, so a row that drifts
    // after any human-readable preflight simply fails to match.
    const whereClause = FROZEN_UPDATE.slice(FROZEN_UPDATE.indexOf('WHERE'));
    expect(whereClause).toContain('COLLATE BINARY');
    expect(whereClause).toContain('COLLATE NOCASE');
    expect(whereClause).toContain('NOT EXISTS');
    for (const col of [
      'id', 'session_id', 'agent_id', 'agent_role', 'task_type',
      'task_description', 'quality_rating', 'notes', 'created_at',
    ]) {
      expect(whereClause).toContain(`${col} IS ?`);
    }
  });

  // ─── Validator contract ───────────────────────────────────

  test('unnumbered ? is accepted while ?N is rejected by the real validator', () => {
    seedAnomalousRow(db);

    // Accepted: the frozen statement is all unnumbered positional markers.
    expect(() => executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx)).not.toThrow();

    // Rejected: numbered markers cannot be positionally sliced for the before-image.
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE session_agents SET agent_id = ?1 WHERE id IS ?2',
      params: [TARGET_IDENTITY, 176],
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx)).toThrow(SqlSecurityError);
  });

  test('RETURNING is rejected, which is why confirmation is a separate post-read', () => {
    seedAnomalousRow(db);
    expect(() => executeMaintenanceSQL(db, {
      query: 'UPDATE session_agents SET agent_id = ? WHERE id IS ? RETURNING id, agent_id',
      params: [TARGET_IDENTITY, 176],
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx)).toThrow(SqlSecurityError);
  });

  test('a trailing semicolon fails before the maintenance policy is reached', () => {
    seedAnomalousRow(db);
    expect(() => executeMaintenanceSQL(db, {
      query: `${FROZEN_UPDATE};`, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: REASON,
    }, ctx)).toThrow(SqlSecurityError);
  });

  test('invocation requires write_tables session_agents and a reason', () => {
    seedAnomalousRow(db);
    expect(() => executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['state_entries'], max_rows: 1, reason: REASON,
    }, ctx)).toThrow(SqlSecurityError);

    expect(() => executeMaintenanceSQL(db, {
      query: FROZEN_UPDATE, params: FROZEN_BINDS,
      write_tables: ['session_agents'], max_rows: 1, reason: '',
    } as any, ctx)).toThrow(SqlSecurityError);
  });
});
