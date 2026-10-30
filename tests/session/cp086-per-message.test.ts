/**
 * CP-stm-086 stage A, step 1 — shared per-message fixes (D1, D2, D3).
 *
 * Author: Partner-Opus 2026-10-14 (CP-stm-086 §7.1, §7.3 items 1-3).
 *
 * - R2 plan tests: the production statements (`SESSION_INDEX_SQL`) never plan a key scan of
 *   `session_content_fts`; text parts use `part(message_id, id)`; positions use OpenCode's
 *   covering `message(session_id, time_created, id)` index. Calibrated: the 19d18de statements
 *   fail the same checks, on a fixture with OpenCode's indexes and no `sqlite_stat1`.
 * - Position equivalence: batch map, real-time range count and the historical role-filtered
 *   ROW_NUMBER agree, including same-millisecond ties and stored notices.
 * - Trimmed batch text: batch and real time store one form; real time finds nothing to change.
 * - Row-id reuse regression (C E1) on both schema forms: an FTS row, vector or attribution
 *   already occupying a fresh row id is replaced, never inherited.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SESSION_INDEX_SQL,
  processSessionBatch,
  indexSessionPart,
} from '../../src/session/session-embeddings.js';
import { createTestDb, createMigratedSchemaTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { plantLegacyProvenance, provenanceCount } from '../fixtures/cp106-vectors.js';
import { EMBEDDING_DIMENSIONS } from '../../src/constants.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
  SESSION_IDS,
  PROJECT_IDS,
  JAN_16_14PM,
  MIN,
  testOwnership,
} from './session-test-helpers.js';

const SRC_FILE = join(fileURLToPath(new URL('../..', import.meta.url)), 'src', 'session', 'session-embeddings.ts');

/** OpenCode's own indexes on message/part (opencode migration snapshot 20260511173437). */
function addOpenCodeIndexes(db: Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS message_session_time_created_id_idx ON message(session_id, time_created, id);
    CREATE INDEX IF NOT EXISTS part_message_id_id_idx ON part(message_id, id);
    CREATE INDEX IF NOT EXISTS part_session_idx ON part(session_id);
  `);
}

function plan(db: Database, sql: string): string[] {
  return db.query<{ detail: string }, any[]>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...new Array((sql.match(/\?/g) ?? []).length).fill(null))
    .map(r => r.detail);
}

/** FTS5 reports a full scan as `INDEX <n>:` with an empty constraint string. */
function isFtsFullScan(details: string[]): boolean {
  return details.some(d => /SCAN session_content_fts VIRTUAL TABLE INDEX \d+:$/.test(d));
}

// The statements at sams 19d18de, verbatim in shape — calibration controls.
const OLD_FTS_KEY_COUNT = `SELECT COUNT(*) AS cnt FROM session_content_fts WHERE session_id = ? AND message_id = ?`;
const OLD_FTS_KEY_SELECT = `SELECT rowid FROM session_content_fts WHERE session_id = ? AND message_id = ?`;
const OLD_FTS_KEY_DELETE = `DELETE FROM session_content_fts WHERE session_id = ? AND message_id = ?`;
const OLD_TEXT_PARTS = `
    SELECT p.data AS part_data
    FROM part p
    WHERE p.message_id = ?
      AND p.session_id = ?
      AND json_extract(p.data, '$.type') = 'text'
      AND COALESCE(json_extract(p.data, '$.text'), '') <> ''
    ORDER BY p.time_created ASC, p.id ASC`;
const OLD_POSITION_ORDER = `
      SELECT m.id
      FROM message m
      WHERE m.session_id = ?
        AND json_extract(m.data, '$.role') IN ('user', 'assistant')
      ORDER BY m.time_created ASC, m.id ASC`;

describe('CP-stm-086 R2 — plan tests', () => {
  let samsDb: Database;
  let sessionDb: Database;

  beforeEach(() => {
    samsDb = createTestDb().db;
    ensureSessionFTS(samsDb);
    sessionDb = createOpenCodeTestDb();
    addOpenCodeIndexes(sessionDb);
    seedOpenCodeData(sessionDb);
  });
  afterEach(() => {
    cleanupDb(samsDb);
    sessionDb.close();
  });

  test('CALIBRATION — no sqlite_stat1 on either fixture, and the old statements fail every check', () => {
    for (const db of [samsDb, sessionDb]) {
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").get()).toBeNull();
    }
    expect(isFtsFullScan(plan(samsDb, OLD_FTS_KEY_COUNT))).toBe(true);
    expect(isFtsFullScan(plan(samsDb, OLD_FTS_KEY_SELECT))).toBe(true);
    expect(isFtsFullScan(plan(samsDb, OLD_FTS_KEY_DELETE))).toBe(true);
    expect(plan(sessionDb, OLD_TEXT_PARTS).join(' ')).not.toContain('part_message_id_id_idx');
    expect(plan(sessionDb, OLD_TEXT_PARTS).join(' ')).toContain('part_session_idx');
    expect(plan(sessionDb, OLD_POSITION_ORDER).join(' ')).not.toContain('COVERING INDEX');
  });

  test('every production statement on session_content_fts is a row-id lookup, never a scan', () => {
    const ftsStatements = Object.entries(SESSION_INDEX_SQL).filter(([, sql]) => sql.includes('session_content_fts'));
    // Anti-vacuity: the read, the delete and the insert are all present.
    expect(ftsStatements.map(([name]) => name).sort()).toEqual(['ftsDeleteById', 'ftsInsert', 'ftsRowById']);
    for (const [name, sql] of ftsStatements) {
      if (name === 'ftsInsert') continue; // an INSERT has no read plan
      const details = plan(samsDb, sql);
      expect({ name, fullScan: isFtsFullScan(details) }).toEqual({ name, fullScan: false });
      expect({ name, details: details.join(' ') }).toEqual({ name, details: expect.stringContaining('VIRTUAL TABLE INDEX 0:=') });
    }
  });

  /**
   * Audit C6: every SQL literal in the source that names session_content_fts, whatever its
   * alias or column order. A statement is key-based when its WHERE clause names `session_id`
   * or `message_id` (UNINDEXED in the FTS table); the SELECT/INSERT column lists may.
   */
  function ftsLiterals(source: string): string[] {
    const literals = source.match(/`[^`]*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g) ?? [];
    return literals.map(l => l.slice(1, -1)).filter(l => /\bsession_content_fts\b/.test(l));
  }
  function isKeyed(sql: string): boolean {
    const where = sql.split(/\bWHERE\b/i).slice(1).join(' WHERE ');
    return /\b(?:\w+\.)?(session_id|message_id)\b/.test(where);
  }

  test('no key-based statement on session_content_fts remains in session-embeddings.ts', () => {
    // Calibration: the 19d18de texts, an aliased form and a reordered form all count as keyed.
    for (const old of [
      OLD_FTS_KEY_COUNT,
      OLD_FTS_KEY_DELETE,
      'SELECT f.rowid FROM session_content_fts f WHERE f.session_id = ?',
      'DELETE FROM session_content_fts WHERE message_id = ? AND session_id = ?',
    ]) expect({ old, keyed: isKeyed(old) }).toEqual({ old, keyed: true });
    // ... and the row-id statements do not (their SELECT lists name the key columns).
    expect(isKeyed(SESSION_INDEX_SQL.ftsRowById)).toBe(false);
    expect(isKeyed(SESSION_INDEX_SQL.ftsInsert)).toBe(false);

    const literals = ftsLiterals(readFileSync(SRC_FILE, 'utf8'));
    expect(literals.length).toBeGreaterThan(5); // anti-vacuity: the extractor finds the statements
    expect(literals.filter(isKeyed)).toEqual([]);
  });

  test('every inline FTS read or delete in session-embeddings.ts plans as a row-id lookup', () => {
    const statements = ftsLiterals(readFileSync(SRC_FILE, 'utf8'))
      .map(s => s.trim())
      .filter(s => /^(SELECT|DELETE)\b/i.test(s) && !s.includes('${'));
    expect(statements.length).toBeGreaterThan(3);
    for (const sql of statements) {
      expect({ sql, fullScan: isFtsFullScan(plan(samsDb, sql)) }).toEqual({ sql, fullScan: false });
    }
  });

  test('text parts are read through part(message_id, id) in both modes', () => {
    for (const sql of [SESSION_INDEX_SQL.textPartsBatch, SESSION_INDEX_SQL.textPartsRoleAwareAssistant]) {
      const details = plan(sessionDb, sql).join(' ');
      expect(details).toContain('part_message_id_id_idx');
      expect(details).not.toContain('part_session_idx');
    }
  });

  test('position and enumeration statements use the covering message index', () => {
    for (const sql of [SESSION_INDEX_SQL.messagePosition, SESSION_INDEX_SQL.sessionMessageOrder]) {
      expect(plan(sessionDb, sql).join(' ')).toContain('USING COVERING INDEX message_session_time_created_id_idx');
    }
  });
});

// ─── Position equivalence ───────────────────────────────────────

const POS_SESSION = 'ses_cp086_positions';

interface SeededMessage { id: string; role: 'user' | 'assistant'; time: number; notice?: boolean }

/**
 * Inserted deliberately out of position order: a same-millisecond pair whose id order is the
 * reverse of insertion order, a second tie triple, and two stored notices.
 */
const POSITION_MESSAGES: SeededMessage[] = [
  { id: 'msg_p_m', role: 'user', time: 1_000 },
  { id: 'msg_p_z', role: 'assistant', time: 2_000 },
  { id: 'msg_p_a', role: 'user', time: 2_000 },
  { id: 'msg_p_n1', role: 'user', time: 2_500, notice: true },
  { id: 'msg_p_q', role: 'assistant', time: 3_000 },
  { id: 'msg_p_c', role: 'user', time: 4_000 },
  { id: 'msg_p_b', role: 'assistant', time: 4_000 },
  { id: 'msg_p_d', role: 'user', time: 4_000 },
  { id: 'msg_p_n2', role: 'user', time: 4_500, notice: true },
  { id: 'msg_p_e', role: 'assistant', time: 5_000 },
];

function seedPositionSession(db: Database): void {
  db.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, ?, ?)')
    .run(POS_SESSION, PROJECT_IDS.MAIN, 'positions', 1_000, 5_000);
  for (const m of POSITION_MESSAGES) {
    const data: Record<string, unknown> = { role: m.role };
    if (m.notice) data.notice = { producer: 'icm', key: m.id, kind: 'event' };
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(m.id, POS_SESSION, m.time, m.time, JSON.stringify(data));
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`part_${m.id}`, m.id, POS_SESSION, m.time, m.time, JSON.stringify({
        type: 'text', text: `position text ${m.id}`, time: { start: m.time, end: m.time + 1 },
      }));
  }
}

/** The historical definition: position among user/assistant rows by time_created, id. */
function referencePositions(db: Database): Map<string, number> {
  const rows = db.query<{ id: string; pos: number }, [string]>(`
    SELECT id, ROW_NUMBER() OVER (ORDER BY time_created ASC, id ASC) - 1 AS pos
    FROM message WHERE session_id = ? AND json_extract(data, '$.role') IN ('user', 'assistant')
  `).all(POS_SESSION);
  return new Map(rows.map(r => [r.id, r.pos]));
}

/** Indexed position of each message, recovered from its unique FTS text. */
function indexedPositions(samsDb: Database): Map<string, number> {
  const rows = samsDb.query<{ content: string; message_index: number }, [string]>(`
    SELECT f.content, e.message_index FROM session_message_embeddings e
    JOIN session_content_fts f ON f.rowid = e.id WHERE e.session_id = ?
  `).all(POS_SESSION);
  return new Map(rows.map(r => [r.content.replace('position text ', ''), r.message_index]));
}

describe('CP-stm-086 D2 — index-only positions equal the historical positions', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    addOpenCodeIndexes(sessionDb);
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    seedPositionSession(sessionDb);
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('fixture sanity — ties exist with id order reversed from insertion, and notices count', () => {
    const ref = referencePositions(sessionDb);
    expect(ref.get('msg_p_a')).toBe(1);
    expect(ref.get('msg_p_z')).toBe(2);
    expect(ref.get('msg_p_n1')).toBe(3);
    expect(ref.get('msg_p_b')).toBe(5);
    expect(ref.get('msg_p_c')).toBe(6);
    expect(ref.get('msg_p_d')).toBe(7);
    expect(ref.get('msg_p_e')).toBe(9);
  });

  test('batch map positions equal the reference; notices are not indexed but keep their place', async () => {
    // One batch covers the session, so this measures positions only. A batch boundary inside
    // a same-millisecond group is the separate cursor defect (Fresh recheck N4), tested with
    // the tie-safe cursor in the batch catch-up tests.
    let fetched = 1;
    while (fetched > 0) {
      fetched = (await processSessionBatch({
        sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), batchSize: 50,
      })).fetched;
    }
    const ref = referencePositions(sessionDb);
    const got = indexedPositions(samsDb);
    const expected = new Map([...ref].filter(([id]) => !id.startsWith('msg_p_n')));
    expect(Object.fromEntries(got)).toEqual(Object.fromEntries(expected));
  });

  test('real-time range-count positions equal the reference, in any event order', async () => {
    const order = [...POSITION_MESSAGES].reverse();
    for (const m of order) {
      await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
        part: {
          id: `part_${m.id}`, sessionID: POS_SESSION, messageID: m.id, type: 'text',
          text: 'trigger', time: { start: m.time, end: m.time + 1 },
        },
      });
    }
    const ref = referencePositions(sessionDb);
    const expected = new Map([...ref].filter(([id]) => !id.startsWith('msg_p_n')));
    expect(Object.fromEntries(indexedPositions(samsDb))).toEqual(Object.fromEntries(expected));
  });

  test('range count equals the materialized map position for every message', () => {
    const order = sessionDb.query<{ id: string }, [string]>(SESSION_INDEX_SQL.sessionMessageOrder).all(POS_SESSION);
    order.forEach((row, idx) => {
      const msg = sessionDb.query<{ time_created: number }, [string]>('SELECT time_created FROM message WHERE id = ?').get(row.id)!;
      const n = sessionDb.query<{ n: number }, [string, number, string]>(SESSION_INDEX_SQL.messagePosition)
        .get(POS_SESSION, msg.time_created, row.id)!.n;
      expect({ id: row.id, n }).toEqual({ id: row.id, n: idx });
    });
  });
});

// ─── Trimmed batch text (D3) ────────────────────────────────────

describe('CP-stm-086 D3 — the batch path stores trimmed text', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    addOpenCodeIndexes(sessionDb);
    seedOpenCodeData(sessionDb, { includeSystemMessage: false });
    sessionDb.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run('msg_ws', SESSION_IDS.S2, JAN_16_14PM + 30 * MIN, JAN_16_14PM + 30 * MIN, JSON.stringify({ role: 'user' }));
    sessionDb.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run('part_ws', 'msg_ws', SESSION_IDS.S2, JAN_16_14PM + 30 * MIN, JAN_16_14PM + 30 * MIN,
        JSON.stringify({ type: 'text', text: '  \n padded whitespace text for CP086  \n\n ' }));
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('batch then real time on the same message: one text form, no churn', async () => {
    await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership() });
    const before = samsDb.query<{ id: number; content: string }, [string, number]>(
      'SELECT e.id, f.content FROM session_message_embeddings e JOIN session_content_fts f ON f.rowid = e.id WHERE e.session_id = ? AND e.message_index = ?'
    ).get(SESSION_IDS.S2, 3)!;
    expect(before.content).toBe('padded whitespace text for CP086');

    const changed = await indexSessionPart({ ownership: testOwnership(), 
      samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
      part: { id: 'part_ws', sessionID: SESSION_IDS.S2, messageID: 'msg_ws', type: 'text', text: 'trigger' },
    });
    expect(changed).toBe(0);
    const after = samsDb.query<{ id: number }, [string, number]>(
      'SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
    ).get(SESSION_IDS.S2, 3)!;
    expect(after.id).toBe(before.id);
  });
});

// ─── Row-id reuse regression (C E1), both schema forms ─────────

const SCHEMAS = [
  { name: 'applySchema fixture (no AUTOINCREMENT)', create: createTestDb, autoincrement: false },
  { name: 'migrated schema (AUTOINCREMENT)', create: createMigratedSchemaTestDb, autoincrement: true },
] as const;

for (const schema of SCHEMAS) {
  describe(`CP-stm-086 D1 — a fresh row id never inherits an occupant (${schema.name})`, () => {
    let sessionDb: Database;
    let samsDb: Database;
    let vecAvailable: boolean;

    beforeEach(() => {
      sessionDb = createOpenCodeTestDb();
      addOpenCodeIndexes(sessionDb);
      seedOpenCodeData(sessionDb, { includeSystemMessage: false });
      const created = schema.create();
      samsDb = created.db;
      vecAvailable = created.vecAvailable;
      seedProjectMeta(samsDb);
      ensureSessionFTS(samsDb);
    });
    afterEach(() => {
      sessionDb.close();
      cleanupDb(samsDb);
    });

    function isAutoincrement(): boolean {
      const sql = samsDb.query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE name = 'session_message_embeddings'"
      ).get()!.sql;
      return /AUTOINCREMENT/i.test(sql);
    }

    /** The id the next embeddings insert will receive on this schema form. */
    function nextEmbeddingId(): number {
      if (isAutoincrement()) {
        const seq = samsDb.query<{ seq: number }, []>(
          "SELECT seq FROM sqlite_sequence WHERE name = 'session_message_embeddings'"
        ).get()?.seq ?? 0;
        const max = samsDb.query<{ m: number | null }, []>('SELECT MAX(id) AS m FROM session_message_embeddings').get()?.m ?? 0;
        return Math.max(seq, max) + 1;
      }
      return (samsDb.query<{ m: number | null }, []>('SELECT MAX(id) AS m FROM session_message_embeddings').get()?.m ?? 0) + 1;
    }

    function plantOccupant(rowid: number): void {
      samsDb.prepare('INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, ?, ?, ?, ?)')
        .run(rowid, 'ses_foreign_project', 7, 0, 'foreign orphan text');
      if (vecAvailable) {
        samsDb.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)')
          .run(rowid, new Float32Array(EMBEDDING_DIMENSIONS));
      }
      // CP-stm-106 §2.4.2/§2.8 (G1): the occupant's usable-vector record is now its provenance;
      // CP-106 code never writes (or clears) vector_attribution, which the one-time job empties.
      plantLegacyProvenance(samsDb, 'vec_session_messages', rowid);
    }

    function expectCleanRow(rowid: number, sessionId: string, messageIndex: number, text: string): void {
      const fts = samsDb.query<{ session_id: string; message_id: number; content: string }, [number]>(
        'SELECT session_id, message_id, content FROM session_content_fts WHERE rowid = ?'
      ).all(rowid);
      expect(fts).toEqual([{ session_id: sessionId, message_id: messageIndex, content: text }]);
      if (vecAvailable) {
        expect(samsDb.query('SELECT rowid FROM vec_session_messages WHERE rowid = ?').get(rowid)).toBeNull();
      }
      expect(provenanceCount(samsDb, 'vec_session_messages', rowid)).toBe(0);
    }

    test('schema form is what this block claims', () => {
      expect(isAutoincrement()).toBe(schema.autoincrement);
    });

    test('real time: an occupant at the next row id is replaced', async () => {
      const nextId = nextEmbeddingId();
      plantOccupant(nextId);
      await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable,
        part: { id: 'part_005', sessionID: SESSION_IDS.S2, messageID: 'msg_005', type: 'text', text: 'trigger' },
      });
      const row = samsDb.query<{ id: number }, [string, number]>(
        'SELECT id FROM session_message_embeddings WHERE session_id = ? AND message_index = ?'
      ).get(SESSION_IDS.S2, 0)!;
      expect(row.id).toBe(nextId); // the scenario really collided
      expectCleanRow(row.id, SESSION_IDS.S2, 0,
        'The auth endpoint returns 401 for valid tokens. I checked the token and it seems correct.');
    });

    test('batch: an occupant at the next row id is replaced', async () => {
      const nextId = nextEmbeddingId();
      plantOccupant(nextId);
      await processSessionBatch({ sessionDb, samsDb, embeddingProvider: null, vecAvailable, ownership: testOwnership(), batchSize: 1 });
      const row = samsDb.query<{ id: number; session_id: string; message_index: number }, []>(
        'SELECT id, session_id, message_index FROM session_message_embeddings ORDER BY id LIMIT 1'
      ).get()!;
      expect(row.id).toBe(nextId);
      expectCleanRow(row.id, SESSION_IDS.S1, 0, 'How do I implement authentication with JWT tokens?');
    });

    test('a deleted row leaves its FTS row behind; the next message never shows its text', async () => {
      // The April 2026 cleanup shape: embeddings rows deleted, FTS rows left.
      await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable,
        part: { id: 'part_005', sessionID: SESSION_IDS.S2, messageID: 'msg_005', type: 'text', text: 'trigger' },
      });
      const oldId = samsDb.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').get()!.id;
      samsDb.prepare('DELETE FROM session_message_embeddings WHERE id = ?').run(oldId);

      await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable,
        part: { id: 'part_007', sessionID: SESSION_IDS.S2, messageID: 'msg_007', type: 'text', text: 'trigger' },
      });
      const newId = samsDb.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').get()!.id;
      if (schema.autoincrement) {
        expect(newId).not.toBe(oldId);
      } else {
        expect(newId).toBe(oldId); // reused
      }
      expectCleanRow(newId, SESSION_IDS.S2, 2, 'That fixed it, thanks!');
    });
  });
}
