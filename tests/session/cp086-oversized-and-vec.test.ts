/**
 * CP-stm-086 stage A, audit round — oversized message rows and vector presence.
 *
 * - Oversized rows (CP v0.6 content pass): OpenCode keeps a user message's `summary.diffs` in
 *   its row (up to 146 MB). The role and stored-notice marker are read with `json_extract` in
 *   SQL, so the row's JSON never enters JS; an oversized read happens before a slice takes the
 *   SAMS write lock, and the page function reports each one to its observer (E1-B: the retired
 *   v1 run summary used to list them as `oversized_reads`).
 * - Vector presence: `analyzeIndexState` reads sqlite-vec 0.1.9's rowids shadow table, not the
 *   vec0 table (a ~1.5 MB read per id), and falls back to vec0 when the shadow table is absent.
 *   A pin test fails if an sqlite-vec upgrade changes the shadow table's behavior.
 *
 * Author: Partner-Opus 2026-10-14 (Principal adjudication of the CP v0.6 content pass).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as embeddings from '../../src/session/session-embeddings.js';
import {
  fetchSessionBatchPage,
  indexSessionPageSync,
  indexSessionPart,
  SESSION_INDEX_SQL,
  type OversizedMessageRead,
} from '../../src/session/session-embeddings.js';
import { isStoredNotice } from '../../src/session/notice-marker.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS } from '../../src/constants.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_IDS, testOwnership } from './session-test-helpers.js';

const MIB = 1_048_576;
const SESSION = 'ses_big';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

function insertSession(db: Database, id: string, projectId: string = PROJECT_IDS.MAIN): void {
  db.prepare('INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, 0, 0)')
    .run(id, projectId, id);
}

/** A message row with raw `data` text, plus one text part when `text` is given. */
function insertRawMessage(db: Database, id: string, time: number, data: string, text?: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, SESSION, time, time, data);
  if (text !== undefined) {
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`part_${id}`, id, SESSION, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
  }
}

/** A user message the way OpenCode stores one after a turn: `summary.diffs` in the row. */
function oversizedData(role: string, bytes: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    role,
    time: { created: 1 },
    agent: 'build',
    ...extra,
    summary: { diffs: [{ file: 'Artifacts_Agents/SPEC-SAMS.md', patch: 'x'.repeat(Math.round(bytes)) }] },
  });
}

/** Run `fn` while recording the largest string JSON.parse is given. */
async function largestJsonParse(fn: () => Promise<void> | void): Promise<number> {
  const real = JSON.parse;
  let largest = 0;
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    if (typeof text === 'string') largest = Math.max(largest, text.length);
    return real(text, reviver);
  }) as typeof JSON.parse;
  try {
    await fn();
  } finally {
    JSON.parse = real;
  }
  return largest;
}

function ftsContents(samsDb: Database): string[] {
  return samsDb.query<{ content: string }, []>('SELECT content FROM session_content_fts ORDER BY rowid').all().map(r => r.content);
}

/**
 * The shared catch-up core, driven page by page to the end of the history: the counters the retired v1 run summary
 * carried (consumed, already indexed, other roles) and each oversized read, from the shared page functions
 * themselves. Slicing, yielding, back-off and the run record were the retired runner's and are not reproduced.
 */
function indexAllPages(sessionDb: Database, samsDb: Database): {
  consumed: number; alreadyIndexed: number; otherRoles: number; oversized: OversizedMessageRead[];
} {
  const total = { consumed: 0, alreadyIndexed: 0, otherRoles: 0, oversized: [] as OversizedMessageRead[] };
  const onOversizedRead = (read: OversizedMessageRead): void => { total.oversized.push(read); };
  for (;;) {
    const page = fetchSessionBatchPage({ sessionDb, samsDb, ownership: testOwnership(), limit: 512 });
    if (page.candidates.length === 0) return total;
    while (page.next < page.candidates.length) {
      const slice = indexSessionPageSync({
        sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), page, onOversizedRead,
      });
      if (slice.consumed === 0) throw new Error('the page did not advance');
      total.consumed += slice.consumed;
      total.alreadyIndexed += slice.alreadyIndexed;
      total.otherRoles += slice.otherRoles;
    }
  }
}

/** Wrap a connection so every statement text it prepares is recorded. */
function recording(db: Database, log: string[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if ((prop === 'query' || prop === 'prepare') && typeof value === 'function') {
        return (sql: string) => {
          log.push(sql);
          return (value as (s: string) => unknown).call(target, sql);
        };
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

// ─── Oversized message rows ───────────────────────────────────

describe('CP-stm-086 audit round - oversized message rows', () => {
  let sessionDb: Database;
  let samsDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    insertSession(sessionDb, SESSION);
    samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
  });
  afterEach(() => {
    if (samsDb.inTransaction) samsDb.exec('ROLLBACK');
    sessionDb.close();
    cleanupDb(samsDb);
  });

  test('the head and role/marker reads are primary-key lookups; no statement returns the raw row', () => {
    for (const sql of [SESSION_INDEX_SQL.messageHead, SESSION_INDEX_SQL.messageRoleNotice]) {
      const plan = sessionDb.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`).all('x').map(r => r.detail).join(' | ');
      expect(plan).toMatch(/SEARCH message USING (INDEX sqlite_autoindex_message_1|PRIMARY KEY) \(id=\?\)/);
    }
    // No per-message statement selects `data` itself (af5dfce: `SELECT session_id, time_created, data`).
    for (const sql of Object.values(SESSION_INDEX_SQL)) {
      expect(/SELECT[^;]*\bdata\b\s*(,|FROM)/i.test(sql.replace(/json_extract\([^)]*\)|octet_length\([^)]*\)/g, ''))).toBe(false);
    }
  });

  test('the batch catch-up reads role and marker in SQL, never parses an oversized row in JS, and reports each oversized read', async () => {
    const notice = { producer: 'sams', key: 'start', kind: 'start' };
    insertRawMessage(sessionDb, 'msg_small_1', 1_000, JSON.stringify({ role: 'user' }), 'small user text');
    insertRawMessage(sessionDb, 'msg_big_user', 1_001, oversizedData('user', 1.5 * MIB), 'oversized user text');
    insertRawMessage(sessionDb, 'msg_big_notice', 1_002, oversizedData('user', 1.2 * MIB, { notice }), 'oversized notice text');
    insertRawMessage(sessionDb, 'msg_small_2', 1_003, JSON.stringify({ role: 'assistant' }), 'small assistant text');

    let driven!: ReturnType<typeof indexAllPages>;
    const largest = await largestJsonParse(() => { driven = indexAllPages(sessionDb, samsDb); });

    // af5dfce parsed each row in JS: 1.5 MiB here (146 MB live).
    expect(largest).toBeLessThan(MIB);
    // A stored notice stays unindexed when its marker is read in SQL.
    expect(ftsContents(samsDb)).toEqual(['small user text', 'oversized user text', 'small assistant text']);

    expect(driven.consumed).toBe(4);
    expect(driven.oversized.map(r => r.message_id)).toEqual(['msg_big_user', 'msg_big_notice']);
    for (const read of driven.oversized) {
      expect(read.bytes).toBeGreaterThan(MIB);
      expect(read.ms).toBeGreaterThanOrEqual(0);
    }
  });

  test('an oversized row is read before its slice takes the SAMS write lock, as the first candidate of its slice', () => {
    insertRawMessage(sessionDb, 'msg_a', 1_000, JSON.stringify({ role: 'user' }), 'text a');
    insertRawMessage(sessionDb, 'msg_b', 1_001, oversizedData('user', 1.5 * MIB), 'text b');
    insertRawMessage(sessionDb, 'msg_c', 1_002, JSON.stringify({ role: 'assistant' }), 'text c');

    const seen: Array<{ id: string; inTransaction: boolean }> = [];
    const onOversizedRead = (read: { message_id: string }) => seen.push({ id: read.message_id, inTransaction: samsDb.inTransaction });
    const page = fetchSessionBatchPage({ sessionDb, samsDb, ownership: testOwnership(), limit: 10 });
    expect(page.candidates.length).toBe(3);

    const options = { sessionDb, samsDb, embeddingProvider: null, vecAvailable: false, ownership: testOwnership(), page, onOversizedRead };
    const first = indexSessionPageSync(options);
    // af5dfce read msg_b inside the first transaction (consumed 3).
    expect(first.consumed).toBe(1);
    expect(seen).toEqual([]);

    const second = indexSessionPageSync(options);
    expect(second.consumed).toBe(2);
    expect(seen).toEqual([{ id: 'msg_b', inTransaction: false }]);
    expect(ftsContents(samsDb)).toEqual(['text a', 'text b', 'text c']);
  });

  test('V1: a message already indexed when its row grew is skipped without reading its row or parts (CONTROL: unindexed, it is read)', async () => {
    insertRawMessage(sessionDb, 'msg_grow', 1_000, JSON.stringify({ role: 'user' }), 'indexed before it grew');
    // Real time indexes the user message while its row is small...
    expect(await indexSessionPart({ ownership: testOwnership(), 
      samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
      part: { id: 'part_msg_grow', sessionID: SESSION, messageID: 'msg_grow', type: 'text', text: 'indexed before it grew', time: { start: 1_000 } },
    })).toBe(1);
    // ...then OpenCode writes the turn's summary.diffs into the row.
    sessionDb.prepare('UPDATE message SET data = ? WHERE id = ?').run(oversizedData('user', 1.5 * MIB), 'msg_grow');

    const run = async () => {
      const log: string[] = [];
      let driven!: ReturnType<typeof indexAllPages>;
      const largest = await largestJsonParse(() => { driven = indexAllPages(recording(sessionDb, log), samsDb); });
      return { log, largest, driven };
    };
    const reads = (log: string[]) => log.filter(sql => sql === SESSION_INDEX_SQL.messageRoleNotice || sql === SESSION_INDEX_SQL.textPartsBatch);

    const skipped = await run();
    expect(skipped.driven.consumed).toBe(1);
    expect(skipped.driven.alreadyIndexed).toBe(1);
    expect(skipped.driven.oversized).toEqual([]);
    expect(skipped.largest).toBeLessThan(MIB);
    expect(reads(skipped.log)).toEqual([]); // neither the role/marker read nor the parts read ran

    // CONTROL: the same grown message, not yet indexed, is read - once, as an oversized read.
    samsDb.exec('DELETE FROM session_content_fts');
    samsDb.exec('DELETE FROM session_message_embeddings');
    samsDb.exec("DELETE FROM project_meta WHERE key IN ('session_embedding_cursor', 'session_embedding_cursor_id')");
    const read = await run();
    expect(read.driven.alreadyIndexed).toBe(0);
    expect(read.driven.oversized.length).toBe(1);
    expect(reads(read.log)).toEqual([SESSION_INDEX_SQL.messageRoleNotice, SESSION_INDEX_SQL.textPartsBatch]);
    expect(read.largest).toBeLessThan(MIB);
    expect(ftsContents(samsDb)).toEqual(['indexed before it grew']);
  });

  test('real time indexes an oversized user message without parsing its row in JS', async () => {
    insertRawMessage(sessionDb, 'msg_rt_big', 2_000, oversizedData('user', 1.5 * MIB), 'real-time oversized text');
    let indexed = 0;
    const largest = await largestJsonParse(async () => {
      indexed = await indexSessionPart({ ownership: testOwnership(), 
        samsDb, sessionDb, embeddingProvider: null, vecAvailable: false,
        part: { id: 'part_msg_rt_big', sessionID: SESSION, messageID: 'msg_rt_big', type: 'text', text: 'real-time oversized text', time: { start: 2_000 } },
      });
    });
    expect(indexed).toBe(1);
    expect(largest).toBeLessThan(MIB);
    expect(ftsContents(samsDb)).toEqual(['real-time oversized text']);
  });

  test('role and marker read in SQL classify exactly as isStoredNotice and the role filter did (preservation)', async () => {
    const cases: Array<{ id: string; data: string; text: string }> = [
      { id: 'm_user', data: JSON.stringify({ role: 'user' }), text: 'plain user' },
      { id: 'm_user_null_notice', data: JSON.stringify({ role: 'user', notice: null }), text: 'user with null notice' },
      { id: 'm_assistant_notice', data: JSON.stringify({ role: 'assistant', notice: { producer: 'x' } }), text: 'assistant with a notice field' },
      { id: 'm_user_notice', data: JSON.stringify({ role: 'user', notice: { producer: 'x', key: 'k', kind: 'change' } }), text: 'a stored notice' },
      { id: 'm_system', data: JSON.stringify({ role: 'system' }), text: 'system text' },
      { id: 'm_malformed', data: '{"role":"user", not json', text: 'malformed row text' },
    ];
    cases.forEach((c, i) => insertRawMessage(sessionDb, c.id, 3_000 + i, c.data, c.text));

    // The JS rule these rows were classified by before the audit round.
    const expected = cases.filter(c => {
      let info: { role?: unknown; notice?: unknown };
      try { info = JSON.parse(c.data); } catch { return false; }
      return (info.role === 'user' || info.role === 'assistant') && !isStoredNotice(info);
    }).map(c => c.text);

    const driven = indexAllPages(sessionDb, samsDb);

    expect(ftsContents(samsDb)).toEqual(expected);
    expect(driven.consumed).toBe(cases.length);
    expect(driven.otherRoles).toBe(1);
    expect(driven.oversized).toEqual([]);
  });
});

// ─── Vector presence from the rowids shadow table ─────────────

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 audit round - vector presence from the vec0 rowids shadow table', () => {
  function vector(seed: number): Float32Array {
    const v = new Float32Array(EMBEDDING_DIMENSIONS);
    v[seed % EMBEDDING_DIMENSIONS] = 1;
    return v;
  }

  test('pin: the installed sqlite-vec keeps vec_session_messages_rowids in step with the vec0 table', () => {
    const { db } = createTestDb();
    try {
      // An upgrade fails here on purpose: re-establish the shadow-table assumption first.
      expect(db.query<{ v: string }, []>('SELECT vec_version() AS v').get()!.v).toBe('v0.1.9');
      expect(db.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'vec_session_messages_rowids'"
      ).get()!.n).toBe(1);

      const insert = db.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)');
      const shadow = (id: number) => db.query(SESSION_INDEX_SQL.vecPresentById).get(id) !== null;
      const virtual = (id: number) => db.query(SESSION_INDEX_SQL.vecRowById).get(id) !== null;
      for (const id of [1, 2, 77]) insert.run(id, vector(id));
      expect([1, 2, 3, 77].map(id => [shadow(id), virtual(id)])).toEqual([[true, true], [true, true], [false, false], [true, true]]);

      db.prepare('DELETE FROM vec_session_messages WHERE rowid = ?').run(2);
      expect([shadow(2), virtual(2)]).toEqual([false, false]);
      insert.run(2, vector(9));
      expect([shadow(2), virtual(2)]).toEqual([true, true]);

      db.exec('BEGIN');
      insert.run(5, vector(5));
      db.exec('ROLLBACK');
      expect([shadow(5), virtual(5)]).toEqual([false, false]);

      for (const id of [1, 2, 3, 5, 77]) expect(embeddings.sessionVectorPresent(db, id)).toBe(virtual(id));
      const plan = db.query<{ detail: string }, [number]>(`EXPLAIN QUERY PLAN ${SESSION_INDEX_SQL.vecPresentById}`).all(1).map(r => r.detail);
      expect(plan.join(' | ')).toContain('SEARCH vec_session_messages_rowids USING INTEGER PRIMARY KEY (rowid=?)');
    } finally {
      cleanupDb(db);
    }
  });

  test('a message index check reads presence from the shadow table, and still finds a missing vector', async () => {
    const sessionDb = createOpenCodeTestDb();
    sessionDb.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(PROJECT_IDS.MAIN, '/p');
    insertSession(sessionDb, SESSION);
    insertRawMessage(sessionDb, 'msg_v', 1_000, JSON.stringify({ role: 'user' }), 'vector presence text');
    const samsDb = createTestDb().db;
    seedProjectMeta(samsDb);
    ensureSessionFTS(samsDb);
    const part = { id: 'part_msg_v', sessionID: SESSION, messageID: 'msg_v', type: 'text', text: 'vector presence text', time: { start: 1_000 } };
    try {
      expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, embeddingProvider: null, vecAvailable: true, part })).toBe(1);
      const id = samsDb.query<{ id: number }, []>('SELECT id FROM session_message_embeddings').get()!.id;
      samsDb.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)').run(id, vector(3));
      samsDb.prepare("UPDATE session_message_embeddings SET embedding_status = 'complete' WHERE id = ?").run(id);

      const log: string[] = [];
      expect(await indexSessionPart({ ownership: testOwnership(), samsDb: recording(samsDb, log), sessionDb, embeddingProvider: null, vecAvailable: true, part })).toBe(0);
      // af5dfce read the vec0 table itself here.
      expect(log.some(sql => sql.includes('vec_session_messages_rowids'))).toBe(true);
      expect(log.some(sql => /FROM vec_session_messages WHERE rowid/.test(sql))).toBe(false);

      // A missing vector is still found: the message is re-queued.
      samsDb.prepare('DELETE FROM vec_session_messages WHERE rowid = ?').run(id);
      expect(await indexSessionPart({ ownership: testOwnership(), samsDb, sessionDb, embeddingProvider: null, vecAvailable: true, part })).toBe(1);
    } finally {
      sessionDb.close();
      cleanupDb(samsDb);
    }
  });
});

describe('CP-stm-086 audit round - vector presence falls back when the shadow table is absent', () => {
  test('no shadow table: the vec0 lookup decides; with one: the shadow table decides', () => {
    const plain = new Database(':memory:');
    const shadowed = new Database(':memory:');
    try {
      for (const db of [plain, shadowed]) {
        // An ordinary stand-in for the vec0 table (the fallback only reads rowid).
        db.exec('CREATE TABLE vec_session_messages (rowid INTEGER PRIMARY KEY, content_embedding BLOB)');
        db.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)').run(3, new Uint8Array(4));
      }
      shadowed.exec('CREATE TABLE vec_session_messages_rowids (rowid INTEGER PRIMARY KEY, id, chunk_id INTEGER, chunk_offset INTEGER)');

      const plainLog: string[] = [];
      expect(embeddings.sessionVectorPresent(recording(plain, plainLog), 3)).toBe(true);
      expect(embeddings.sessionVectorPresent(plain, 4)).toBe(false);
      expect(plainLog.some(sql => /FROM vec_session_messages WHERE rowid/.test(sql))).toBe(true);

      // The (empty) shadow table is what is read when it exists.
      const shadowLog: string[] = [];
      expect(embeddings.sessionVectorPresent(recording(shadowed, shadowLog), 3)).toBe(false);
      expect(shadowLog.some(sql => sql.includes('FROM vec_session_messages_rowids WHERE rowid'))).toBe(true);
    } finally {
      plain.close();
      shadowed.close();
    }
  });
});
