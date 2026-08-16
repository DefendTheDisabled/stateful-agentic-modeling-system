/**
 * S3 — V1/V2 Session-Pipeline Liveness Tripwire tests.
 *
 * Covers:
 *   1. evaluateDivergence — the pure message-layer detector (no DB), every branch.
 *   2. probeSessionPipeline — the boot/first-session DB probe (T1–T6 + latch),
 *      reusing the synthetic opencode.db fixture (session/message/part) plus a
 *      V2 `session_message` table.
 *   3. annotateStale — shape-preserving degradation annotation.
 *
 * CONTROLLING INVARIANT under test: DORMANT AT THE PIN. T1 (message advancing,
 * session_message empty/older) must never trip.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import {
  createLivenessState,
  evaluateDivergence,
  probeSessionPipeline,
  annotateStale,
  PIPELINE_DIVERGENCE_MARGIN_MS,
  STALE_SESSION_WARNING,
} from '../../src/plugin/liveness.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  addV2MessageTable,
  seedV2Message,
  SESSION_IDS,
  PROJECT_IDS,
  MIN,
} from '../session/session-test-helpers.js';

const MARGIN = PIPELINE_DIVERGENCE_MARGIN_MS;

function messageMax(db: Database): number {
  return (db.query("SELECT MAX(time_created) AS m FROM message").get() as { m: number }).m;
}

// ─── 1. Pure detector ──────────────────────────────────────

describe('evaluateDivergence (pure message-layer detector)', () => {
  test('v1 table missing → v2-suspected (V1-compat message projection removed)', () => {
    expect(evaluateDivergence({
      v1MaxTs: null, v2MaxTs: 1000, v1TableMissing: true, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v2-suspected');
  });

  test('v1 table missing dominates even when v2 also missing', () => {
    expect(evaluateDivergence({
      v1MaxTs: null, v2MaxTs: null, v1TableMissing: true, v2TableMissing: true, marginMs: MARGIN,
    })).toBe('v2-suspected');
  });

  test('v2 table missing → v1-live (pre-V2 world)', () => {
    expect(evaluateDivergence({
      v1MaxTs: 1000, v2MaxTs: null, v1TableMissing: false, v2TableMissing: true, marginMs: MARGIN,
    })).toBe('v1-live');
  });

  test('v2 present but empty (null max) → v1-live', () => {
    expect(evaluateDivergence({
      v1MaxTs: 1000, v2MaxTs: null, v1TableMissing: false, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v1-live');
  });

  test('v1 present but empty (null max) → v1-live (ambiguous, stay dormant)', () => {
    expect(evaluateDivergence({
      v1MaxTs: null, v2MaxTs: 5000, v1TableMissing: false, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v1-live');
  });

  test('both present, v2 older than v1 → v1-live', () => {
    expect(evaluateDivergence({
      v1MaxTs: 2_000_000, v2MaxTs: 1_000_000, v1TableMissing: false, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v1-live');
  });

  test('both present, v2 newer but EXACTLY at margin → v1-live (strict >)', () => {
    expect(evaluateDivergence({
      v1MaxTs: 1_000_000, v2MaxTs: 1_000_000 + MARGIN, v1TableMissing: false, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v1-live');
  });

  test('both present, v2 materially newer (> margin) → v2-suspected', () => {
    expect(evaluateDivergence({
      v1MaxTs: 1_000_000, v2MaxTs: 1_000_000 + MARGIN + 1, v1TableMissing: false, v2TableMissing: false, marginMs: MARGIN,
    })).toBe('v2-suspected');
  });
});

// ─── 2. DB probe (boot + first-session) ────────────────────

describe('probeSessionPipeline (boot/first-session DB probe)', () => {
  let db: Database;
  beforeEach(() => { db = createOpenCodeTestDb(); seedOpenCodeData(db); });
  afterEach(() => { db.close(); });

  // T1 — CRITICAL DORMANCY
  test('T1a dormant: message present, no session_message table → v1-live', () => {
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
    expect(s.tripped).toBe(false);
  });

  test('T1b dormant: session_message present but OLDER than message → v1-live', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S1, messageMax(db) - 10 * MIN);
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });

  test('T1c dormant: session_message table present but EMPTY → v1-live', () => {
    addV2MessageTable(db);
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });

  // T2 — FLIP
  test('T2 flip: session_message materially newer → v2-suspected + annotated', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S1, messageMax(db) + MARGIN + MIN);
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v2-suspected');
    expect(s.tripped).toBe(true);
    // Degradation annotation is now active on session-tool payloads.
    const annotated = annotateStale(s, [{ session_id: 'x' }]) as {
      warning: string; stale_session_pipeline: true; data: unknown;
    };
    expect(annotated.warning).toBe(STALE_SESSION_WARNING);
    expect(annotated.stale_session_pipeline).toBe(true);
    expect(annotated.data).toEqual([{ session_id: 'x' }]);
  });

  // T3 — CO-ADVANCE / SKEW
  test('T3 co-advance: both advancing within margin → v1-live (no trip)', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S1, messageMax(db) + 1 * MIN); // within 5-min margin
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });

  // T4 — STRUCTURAL (startup probe)
  test('T4 structural: session_message newer at the startup probe → trip', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S2, messageMax(db) + 30 * MIN);
    const s = createLivenessState();
    probeSessionPipeline(s, db); // this call IS the startup probe (I2)
    expect(s.status).toBe('v2-suspected');
  });

  // T5 — SCHEMA-DROP
  test('T5 schema-drop: message table dropped → coherent v2-suspected (not silent)', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S1, messageMax(db)); // session_message readable
    db.exec('DROP TABLE message');
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v2-suspected');
    expect(s.tripped).toBe(true);
  });

  // T6 — CROSS-PROJECT SAFETY
  test('T6 cross-project safety: foreign recent V1 message does NOT trip', () => {
    const foreignTs = new Date('2026-06-01T00:00:00Z').getTime(); // newer than Jan seed data
    db.prepare(
      'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('ses_foreign', PROJECT_IDS.OTHER, null, 'Foreign', foreignTs, foreignTs);
    db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    ).run('msg_foreign', 'ses_foreign', foreignTs, foreignTs, JSON.stringify({ role: 'user' }));
    addV2MessageTable(db); // empty V2 → no divergence
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    // Global MAX(time_created) comparison is project-agnostic: foreign V1 activity
    // raises v1Max, never trips.
    expect(s.status).toBe('v1-live');
  });

  // LATCH
  test('latch: once v2-suspected, a subsequent dormant probe does NOT revert', () => {
    addV2MessageTable(db);
    seedV2Message(db, SESSION_IDS.S1, messageMax(db) + 60 * MIN);
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v2-suspected');
    // Remove the divergence and re-probe — must stay latched.
    db.exec('DELETE FROM session_message');
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v2-suspected');
  });
});

// ─── 3. Annotation ─────────────────────────────────────────

describe('annotateStale (shape-preserving degradation)', () => {
  test('v1-live → payload returned UNCHANGED (same array reference)', () => {
    const s = createLivenessState();
    const arr = [1, 2, 3];
    expect(annotateStale(s, arr)).toBe(arr);
  });

  test('undefined pipeline (test-builder path) → payload unchanged', () => {
    const obj = { x: 1 };
    expect(annotateStale(undefined, obj)).toBe(obj);
  });

  test('v2-suspected → wraps array in envelope', () => {
    const s = createLivenessState();
    s.status = 'v2-suspected';
    const arr = [1, 2, 3];
    const out = annotateStale(s, arr) as { warning: string; stale_session_pipeline: true; data: unknown };
    expect(out.warning).toBe(STALE_SESSION_WARNING);
    expect(out.stale_session_pipeline).toBe(true);
    expect(out.data).toBe(arr);
  });

  test('v2-suspected → wraps EMPTY array (silent-empty rescue)', () => {
    const s = createLivenessState();
    s.status = 'v2-suspected';
    const out = annotateStale(s, [] as unknown[]) as { stale_session_pipeline: true; data: unknown[] };
    expect(out.stale_session_pipeline).toBe(true);
    expect(out.data).toEqual([]);
  });

  test('v2-suspected → wraps object|null result (session_info shape)', () => {
    const s = createLivenessState();
    s.status = 'v2-suspected';
    expect((annotateStale(s, null) as { data: unknown }).data).toBeNull();
  });
});

// ─── 4. Factory ────────────────────────────────────────────

describe('createLivenessState', () => {
  test('fail-safe defaults', () => {
    const s = createLivenessState();
    expect(s.status).toBe('v1-live');
    expect(s.tripped).toBe(false);
    expect(s.firstSessionChecked).toBe(false);
    expect(s.indexingSkipLogged).toBe(false);
  });
});

// ─── 5. FIX 1: a definitive schema signal is never masked by a transient error ──

describe('probeSessionPipeline — missing-table dominates transient error (FIX 1)', () => {
  /**
   * Mock Database whose `.query(sql).get()` throws/returns per table based on the SQL
   * text (queryMaxTs issues `... FROM message` and `... FROM session_message`).
   */
  function mockDb(opts: {
    message?: number | null; messageThrow?: string;
    sessionMessage?: number | null; sessionMessageThrow?: string;
  }): Database {
    return {
      query(sql: string) {
        return {
          get() {
            if (sql.includes('session_message')) {
              if (opts.sessionMessageThrow) throw new Error(opts.sessionMessageThrow);
              return { maxTs: opts.sessionMessage ?? null };
            }
            if (opts.messageThrow) throw new Error(opts.messageThrow);
            return { maxTs: opts.message ?? null };
          },
        };
      },
    } as unknown as Database;
  }

  test('message MISSING + session_message BUSY → v2-suspected (missing not masked)', () => {
    // Previously stuck v1-live: the transient BUSY on session_message swallowed the
    // definitive `message`-missing trip. FIX 1 lets the schema signal dominate.
    const db = mockDb({ messageThrow: 'no such table: message', sessionMessageThrow: 'database is locked' });
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v2-suspected');
    expect(s.tripped).toBe(true);
  });

  test('inverse: message BUSY + session_message MISSING → v1-live', () => {
    const db = mockDb({ messageThrow: 'database is locked', sessionMessageThrow: 'no such table: session_message' });
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });

  test('dormancy: message present + session_message BUSY → v1-live (no signal)', () => {
    const db = mockDb({ message: 1000, sessionMessageThrow: 'database is locked' });
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });

  test('both BUSY (neither missing) → v1-live (no signal)', () => {
    const db = mockDb({ messageThrow: 'database is locked', sessionMessageThrow: 'database is locked' });
    const s = createLivenessState();
    probeSessionPipeline(s, db);
    expect(s.status).toBe('v1-live');
  });
});
