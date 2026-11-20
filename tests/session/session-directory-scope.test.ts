/**
 * CP-stm-094 E1/E3/E4 (G-E) - directory ownership through every ingress: batch catch-up,
 * real-time gate and part writes, session_list, session_info labels, scoped search (mixed scope,
 * the three all-own arms, the transient index_scope wrapper) and the classification pass.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E, G-E).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  processSessionBatch,
  createRealtimeIndexGate,
  embedPendingChunks,
  indexSessionPart,
  SESSION_EMBEDDING_CURSOR_KEY,
  SESSION_EMBEDDING_CURSOR_ID_KEY,
} from '../../src/session/session-embeddings.js';
import { sessionList, sessionInfo, sessionSearchDetailed, readOwnSessionIds } from '../../src/session/session-access.js';
import { readIndexScope, type SessionScopeVariant } from '../../src/session/session-search-snapshot.js';
import { classifyIndexedSessionsSliced } from '../../src/session/session-classification.js';
import { readScopeProgress, SESSION_SCOPE_PROGRESS_KEY } from '../../src/session/session-directory.js';
import {
  bindSessionSource,
  directoryKey,
  parseLedgerInstant,
  readCatalogRow,
  SessionOwnership,
} from '../../src/session/session-directory.js';
import { createBusyBackoff, createSliceController } from '../../src/session/background-slice.js';
import { SESSION_INDEX_DIRECTORIES_DDL } from '../../src/session/session-directory.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { gpuAttributedBatch, unitTestVector } from '../fixtures/cp106-vectors.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_DIRS, TEST_SOURCE_KEY, TEST_SOURCE_PATH, testOwnership } from './session-test-helpers.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

function vectorFor(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < text.length; i++) v[i % EMBEDDING_DIMENSIONS] += text.charCodeAt(i) / 1000;
  v[0] += 1;
  // CP-stm-106 G1: storeVector admits only unit-norm vectors.
  return unitTestVector(v);
}

const provider: EmbeddingProvider = {
  dimensions: EMBEDDING_DIMENSIONS,
  modelId: EMBEDDING_MODEL_ID,
  async embedDocument(t: string) { return vectorFor(t); },
  async embedQuery(t: string) { return vectorFor(t); },
  async embedDocumentBatch(texts: string[]) { return texts.map(vectorFor); },
  async embedDocumentBatchAttributed(texts: string[]) {
    const vectors = texts.map(vectorFor);
    return gpuAttributedBatch(vectors);
  },
} as unknown as EmbeddingProvider;

const D = (name: string): string => (process.platform === 'win32' ? `C:\\cp094-scope\\${name}` : `/cp094-scope/${name}`);
const sep = process.platform === 'win32' ? '\\' : '/';
const at = (s: string): number => parseLedgerInstant(s);

function addProject(db: Database, id: string, worktree = '/'): void {
  db.prepare('INSERT OR IGNORE INTO project (id, worktree) VALUES (?, ?)').run(id, worktree);
}

function addSession(db: Database, id: string, directory: string, created = 0, opts: { projectId?: string; parentId?: string | null } = {}): void {
  addProject(db, opts.projectId ?? 'proj_test');
  db.prepare('INSERT INTO session (id, directory, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, directory, opts.projectId ?? 'proj_test', opts.parentId ?? null, id, created, created);
}

function addText(db: Database, sessionId: string, id: string, role: 'user' | 'assistant', time: number, text: string): void {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, time, time, JSON.stringify({ role }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`part_${id}`, id, sessionId, time, time, JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } }));
}

function newSamsDb(): Database {
  const db = createTestDb().db;
  seedProjectMeta(db);
  ensureSessionFTS(db);
  return db;
}

async function catchUp(sessionDb: Database, samsDb: Database, ownership: SessionOwnership, embed = false): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const r = await processSessionBatch({
      sessionDb, samsDb, ownership, batchSize: 50,
      embeddingProvider: embed ? provider : null, vecAvailable: embed && VEC_AVAILABLE,
    });
    if (r.fetched === 0) return;
  }
  throw new Error('catch-up did not finish');
}

function resetCursor(samsDb: Database): void {
  samsDb.prepare('DELETE FROM project_meta WHERE key IN (?, ?)').run(SESSION_EMBEDDING_CURSOR_KEY, SESSION_EMBEDDING_CURSOR_ID_KEY);
}

function indexedSessions(samsDb: Database): string[] {
  return samsDb.query<{ s: string }, []>('SELECT DISTINCT session_id AS s FROM session_message_embeddings ORDER BY s').all().map(r => r.s);
}

function ledger(
  projects: Array<{ id: string; name: string; path: string; active?: number; created_at: string }>,
  moves: Array<{ id: string; from: string; to: string; at: string }> = [],
): Database {
  const fed = new Database(':memory:');
  fed.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
    CREATE TABLE path_history (project_id TEXT, old_path TEXT, new_path TEXT, detected_at TEXT);
  `);
  for (const p of projects) {
    fed.prepare('INSERT INTO projects (id, name, path, active, created_at) VALUES (?, ?, ?, ?, ?)').run(p.id, p.name, p.path, p.active ?? 1, p.created_at);
  }
  for (const m of moves) {
    fed.prepare('INSERT INTO path_history (project_id, old_path, new_path, detected_at) VALUES (?, ?, ?, ?)').run(m.id, m.from, m.to, m.at);
  }
  return fed;
}

// ─── E1: one repository id, many directories ───────────────────

describe('CP-stm-094 E1 - a shared repository id no longer decides scope; the start directory does', () => {
  const ROOT = D('repo');
  const SUB = `${ROOT}${sep}sub`;
  const WT = D('repo-wt');
  const NONGIT = D('notes');
  let sessionDb: Database;

  beforeEach(() => {
    sessionDb = createOpenCodeTestDb();
    addSession(sessionDb, 'ses_root', ROOT);
    addSession(sessionDb, 'ses_child_task', ROOT, 0, { parentId: 'ses_root' }); // Task child inherits the directory
    addSession(sessionDb, 'ses_sub', SUB);
    addSession(sessionDb, 'ses_wt', WT);
    addSession(sessionDb, 'ses_global', NONGIT, 0, { projectId: 'global' });
    let t = 1_000;
    for (const id of ['ses_root', 'ses_child_task', 'ses_sub', 'ses_wt', 'ses_global']) {
      addText(sessionDb, id, `m_${id}_1`, 'user', t++, `question in ${id}`);
      addText(sessionDb, id, `m_${id}_2`, 'assistant', t++, `answer in ${id}`);
    }
  });
  afterEach(() => sessionDb.close());

  test.each([
    ['repository root', ROOT, ['ses_child_task', 'ses_root']],
    ['subfolder start', SUB, ['ses_sub']],
    ['linked worktree', WT, ['ses_wt']],
    ['non-git folder (global repository id)', NONGIT, ['ses_global']],
  ])('%s indexes exactly its own sessions', async (_label, dir, expected) => {
    const samsDb = newSamsDb();
    try {
      await catchUp(sessionDb, samsDb, testOwnership(dir));
      expect(indexedSessions(samsDb)).toEqual(expected);
      for (const id of expected) {
        expect(readCatalogRow(samsDb, id)).toEqual({ session_id: id, directory_key: directoryKey(dir), source_key: TEST_SOURCE_KEY });
      }
      // The list agrees with the index, and a Task child keeps its origin/parent.
      const listed = sessionList(sessionDb, { limit: 50 }, { ownership: testOwnership(dir), ownIds: readOwnSessionIds(samsDb) });
      expect(listed.map(r => r.session_id).sort()).toEqual(expected);
      const child = listed.find(r => r.session_id === 'ses_child_task');
      if (child) expect([child.origin, child.parent_id]).toEqual(['delegated', 'ses_root']);
    } finally {
      cleanupDb(samsDb);
    }
  });

  test('explicit all-host listing still lists every session', () => {
    expect(sessionList(sessionDb, { limit: 50 }).length).toBe(5);
  });
});

// ─── E3: a reused path through every ingress ───────────────────

describe('CP-stm-094 E3 - X moved P -> Q and Y claimed P: every ingress applies the same tenure', () => {
  const P = D('P');
  const Q = D('Q');
  let fed: Database;
  let sessionDb: Database;
  let X: SessionOwnership;
  let Y: SessionOwnership;
  let xDb: Database;
  let yDb: Database;

  beforeEach(async () => {
    fed = ledger(
      [
        { id: 'X', name: 'x-proj', path: Q, created_at: '2026-10-01 00:00:00' },
        { id: 'Y', name: 'y-proj', path: P, created_at: '2026-10-12 00:00:00' },
      ],
      [{ id: 'X', from: P, to: Q, at: '2026-10-10 00:00:00' }],
    );
    sessionDb = createOpenCodeTestDb();
    addSession(sessionDb, 'ses_x_old', P, at('2026-10-05 00:00:00'));
    addSession(sessionDb, 'ses_tie', P, at('2026-10-10 00:00:00') + 400);
    addSession(sessionDb, 'ses_y', P, at('2026-10-15 00:00:00'));
    addSession(sessionDb, 'ses_x_new', Q, at('2026-10-16 00:00:00'));
    let t = 1_000;
    for (const id of ['ses_x_old', 'ses_tie', 'ses_y', 'ses_x_new']) {
      addText(sessionDb, id, `m_${id}`, 'user', t++, `text of ${id}`);
    }
    X = new SessionOwnership({ projectPath: Q, sourceKey: TEST_SOURCE_KEY, projectUuid: () => 'X', federation: () => fed });
    Y = new SessionOwnership({ projectPath: P, sourceKey: TEST_SOURCE_KEY, projectUuid: () => 'Y', federation: () => fed });
    xDb = newSamsDb();
    yDb = newSamsDb();
    await catchUp(sessionDb, xDb, X);
    await catchUp(sessionDb, yDb, Y);
  });
  afterEach(() => {
    cleanupDb(xDb);
    cleanupDb(yDb);
    sessionDb.close();
    fed.close();
  });

  test('batch catch-up: X recovers its proved pre-move P history; Y excludes it; the tie is withheld from both', () => {
    expect(indexedSessions(xDb)).toEqual(['ses_x_new', 'ses_x_old']);
    expect(indexedSessions(yDb)).toEqual(['ses_y']);
    expect(readCatalogRow(xDb, 'ses_x_old')?.directory_key).toBe(directoryKey(P));
  });

  test('real-time gate and part writes apply the same attribution', async () => {
    const gate = (o: SessionOwnership, db: Database, id: string) =>
      createRealtimeIndexGate({ sessionDb, samsDb: db, ownership: o, sessionId: id })();
    expect([gate(Y, yDb, 'ses_x_old'), gate(Y, yDb, 'ses_y'), gate(Y, yDb, 'ses_tie')]).toEqual([false, true, false]);
    expect([gate(X, xDb, 'ses_x_old'), gate(X, xDb, 'ses_y'), gate(X, xDb, 'ses_tie')]).toEqual([true, false, false]);

    addText(sessionDb, 'ses_x_old', 'm_late', 'user', 9_000, 'a late message in the old session');
    const part = { id: 'part_m_late', messageID: 'm_late', sessionID: 'ses_x_old', type: 'text', text: 'a late message in the old session' };
    expect(await indexSessionPart({ samsDb: yDb, sessionDb, part: part as never, embeddingProvider: null, vecAvailable: false, ownership: Y })).toBe(0);
    expect(await indexSessionPart({ samsDb: xDb, sessionDb, part: part as never, embeddingProvider: null, vecAvailable: false, ownership: X })).toBeGreaterThan(0);
    expect(indexedSessions(yDb)).toEqual(['ses_y']);
  });

  test('current/named session_list is tenure-checked directory UNION own-certified ids', () => {
    const ids = (o: SessionOwnership, db: Database) =>
      sessionList(sessionDb, { limit: 50 }, { ownership: o, ownIds: readOwnSessionIds(db) }).map(r => r.session_id).sort();
    expect(ids(Y, yDb)).toEqual(['ses_y']);
    expect(ids(X, xDb)).toEqual(['ses_x_new', 'ses_x_old']);
  });

  test("session_info and all-scope labels name each session by its own directory and tenure", () => {
    const info = (id: string) => sessionInfo(sessionDb, { session_id: id }, fed)!;
    expect([info('ses_x_old').sams_project_uuid, info('ses_x_old').project_name]).toEqual(['X', 'x-proj']);
    expect(info('ses_x_old').project_path).toBe(P); // the session's own directory, not X's current path
    expect([info('ses_y').sams_project_uuid, info('ses_y').project_name]).toEqual(['Y', 'y-proj']);
    expect([info('ses_tie').sams_project_uuid, info('ses_tie').project_name]).toEqual(['', '']); // unknown, not a guess
    expect(info('ses_x_new').sams_project_uuid).toBe('X');
  });
});

// ─── E4/:1377: own history follows a move ──────────────────────

describe('CP-stm-094 E4 - own history follows the project folder (state-model:1377 with :1381)', () => {
  test('after a move: own sessions stay listed, searchable and continue indexing; new sessions at the old path never enter', async () => {
    const OLD = PROJECT_DIRS.MAIN;
    const NEW = D('moved-main');
    const sessionDb = createOpenCodeTestDb();
    const samsDb = newSamsDb();
    try {
      addSession(sessionDb, 'ses_before', OLD, 1);
      addText(sessionDb, 'ses_before', 'm_b1', 'user', 1_000, 'zebra migration notes before the move');
      await catchUp(sessionDb, samsDb, testOwnership(OLD));
      expect(indexedSessions(samsDb)).toEqual(['ses_before']);

      // The folder moved; no federation evidence names OLD as a former path.
      const moved = testOwnership(NEW);
      addText(sessionDb, 'ses_before', 'm_b2', 'assistant', 2_000, 'continued zebra answer after the move');
      addSession(sessionDb, 'ses_stranger', OLD, 3);
      addText(sessionDb, 'ses_stranger', 'm_s1', 'user', 3_000, 'zebra text from whoever uses the old path now');
      await catchUp(sessionDb, samsDb, moved);

      expect(indexedSessions(samsDb)).toEqual(['ses_before']);
      expect(samsDb.query<{ c: number }, []>("SELECT COUNT(DISTINCT message_index) AS c FROM session_message_embeddings WHERE session_id = 'ses_before'").get()!.c).toBe(2);
      const listed = sessionList(sessionDb, { limit: 50 }, { ownership: moved, ownIds: readOwnSessionIds(samsDb) });
      expect(listed.map(r => r.session_id)).toEqual(['ses_before']);
      const { results } = await sessionSearchDetailed(sessionDb, samsDb, null, { query: 'zebra', limit: 10 });
      expect([...new Set(results.map(r => r.session_id))]).toEqual(['ses_before']);
    } finally {
      cleanupDb(samsDb);
      sessionDb.close();
    }
  });
});

// ─── E4: scope before top-k ────────────────────────────────────

describe('CP-stm-094 E4 - search scope is applied before LIMIT / k', () => {
  let sessionDb: Database;
  let samsDb: Database;
  const QUERY = 'quokka lattice quokka lattice quokka';

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    samsDb = newSamsDb();
    addSession(sessionDb, 'ses_own', PROJECT_DIRS.MAIN, 1);
    addSession(sessionDb, 'ses_foreign', PROJECT_DIRS.OTHER, 2);
    addText(sessionDb, 'ses_own', 'm_own', 'user', 1_000, 'a quokka note mentioned once');
    addText(sessionDb, 'ses_foreign', 'm_for', 'user', 2_000, QUERY);
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.MAIN), true);
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.OTHER), true);
  });
  afterEach(() => {
    cleanupDb(samsDb);
    sessionDb.close();
  });

  const top = async (opts: { embed: boolean; session_id?: string; variant?: SessionScopeVariant }) => {
    const seen: Array<{ variant: string; allOwn: boolean }> = [];
    const { results } = await sessionSearchDetailed(
      sessionDb, samsDb, opts.embed ? provider : null,
      { query: QUERY, limit: 1, ...(opts.session_id ? { session_id: opts.session_id } : {}) },
      undefined, { allOwnVariant: opts.variant, onScope: i => seen.push(i) },
    );
    return { ids: results.map(r => r.session_id), scope: seen[0] };
  };

  test('CONTROL: with both sessions own, the foreign-directory session leads at limit 1 (the query discriminates)', async () => {
    expect((await top({ embed: false })).ids).toEqual(['ses_foreign']);
    if (VEC_AVAILABLE) expect((await top({ embed: true })).ids).toEqual(['ses_foreign']);
  });

  test.each([
    ['withheld (classified, no certificate)', "UPDATE session_index_directories SET directory_key = NULL WHERE session_id = 'ses_foreign'"],
    ['unclassified legacy stock (no catalog row)', "DELETE FROM session_index_directories WHERE session_id = 'ses_foreign'"],
  ])('a %s leader cannot displace the own result (keyword and vec), and the filter arm runs', async (_label, sql) => {
    samsDb.exec(sql);
    const kw = await top({ embed: false });
    expect(kw.ids).toEqual(['ses_own']);
    expect(kw.scope).toEqual(expect.objectContaining({ variant: 'filter', allOwn: false }));
    if (VEC_AVAILABLE) expect((await top({ embed: true })).ids).toEqual(['ses_own']);
    // An explicit session id intersects the scope: a non-own id returns nothing.
    expect((await top({ embed: VEC_AVAILABLE, session_id: 'ses_foreign' })).ids).toEqual([]);
    expect((await top({ embed: VEC_AVAILABLE, session_id: 'ses_own' })).ids).toEqual(['ses_own']);
    // Every requested all-own arm falls back to the filter on mixed scope.
    for (const variant of ['boundary', 'overfetch'] as const) {
      const r = await top({ embed: VEC_AVAILABLE, variant });
      expect(r.scope.variant).toBe('filter');
      expect(r.ids).toEqual(['ses_own']);
    }
  });

  test('all-own proved: the three arms agree on a clean index and report themselves', async () => {
    for (const variant of ['filter', 'boundary', 'overfetch'] as const) {
      const r = await top({ embed: VEC_AVAILABLE, variant });
      expect(r.ids).toEqual(['ses_foreign']);
      expect(r.scope).toEqual(expect.objectContaining({ variant, allOwn: variant !== 'filter' }));
    }
  });

  // G-E on state-model's real index: a bare `rowid IN (eligible)` beside MATCH was handed to FTS5 as a
  // rowid constraint (plan `INDEX 32:=M3`), one FTS lookup per eligible row: 7.4 s per keyword search.
  test('keyword scope filters after MATCH; no arm hands FTS5 a rowid constraint', async () => {
    const captured: string[] = [];
    const spy = new Proxy(samsDb, {
      get(target, prop) {
        if (prop === 'query') return (sql: string) => { captured.push(sql); return target.query(sql); };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database;
    for (const variant of ['filter', 'boundary', 'overfetch'] as const) {
      for (const sessionId of [undefined, 'ses_own']) {
        captured.length = 0;
        const { results } = await sessionSearchDetailed(sessionDb, spy, null,
          { query: QUERY, limit: 1, ...(sessionId ? { session_id: sessionId } : {}) }, undefined, { allOwnVariant: variant });
        expect(results.length).toBe(1);
        const fts = captured.filter(sql => sql.includes('FROM session_content_fts') && sql.includes('MATCH'));
        expect(fts).toHaveLength(1);
        const slots = (fts[0]!.match(/\?/g) ?? []).length;
        const plan = samsDb.query(`EXPLAIN QUERY PLAN ${fts[0]}`).all(...Array(slots).fill(null) as never[]) as Array<{ detail: string }>;
        const virtual = plan.map(p => p.detail).filter(d => d.includes('VIRTUAL TABLE'));
        expect(virtual).toHaveLength(1);
        expect(virtual[0]).not.toMatch(/INDEX \d+:=/);
      }
    }
  });
});

// ─── E4: transient wrapper ─────────────────────────────────────

describe('CP-stm-094 E4 - the index_scope wrapper is transient', () => {
  test.each([
    [{ state: 'pending', pending_sessions: 7 }, { state: 'partial', pending_sessions: 7 }],
    [{ state: 'pending', pending_sessions: 0 }, null],
    [{ state: 'complete', pending_sessions: 0 }, null],
    [{ state: 'source_unreadable', pending_sessions: 12 }, null],
    [{ state: 'source_unknown', pending_sessions: 12 }, null],
  ])('progress %p -> %p', async (progress, expected) => {
    const sessionDb = createOpenCodeTestDb();
    const samsDb = newSamsDb();
    try {
      samsDb.prepare("INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))")
        .run(SESSION_SCOPE_PROGRESS_KEY, JSON.stringify({ as_of: 'x', admitted: 0, withheld: 0, source_absent: 0, reexamined: 0, evidence_digest: 'd', federation: 'unavailable', ...progress }));
      expect(readIndexScope(samsDb)).toEqual(expected as never);
      const { indexScope } = await sessionSearchDetailed(sessionDb, samsDb, null, { query: 'anything', limit: 3 });
      expect(indexScope).toEqual(expected as never);
    } finally {
      cleanupDb(samsDb);
      sessionDb.close();
    }
  });

  test('an unreadable progress record is unknown (null count), never zero', () => {
    const samsDb = newSamsDb();
    try {
      samsDb.prepare("INSERT INTO project_meta (key, value, modified_at) VALUES (?, '{not json', datetime('now'))").run(SESSION_SCOPE_PROGRESS_KEY);
      expect(readIndexScope(samsDb)).toEqual({ state: 'partial', pending_sessions: null });
    } finally {
      cleanupDb(samsDb);
    }
  });
});

// ─── E3.1: the classification pass ─────────────────────────────

describe('CP-stm-094 E3.1 - classifying indexed legacy sessions', () => {
  let sessionDb: Database;
  let samsDb: Database;
  const slicer = () => createSliceController({ sleep: async () => {} });

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    samsDb = newSamsDb();
    addSession(sessionDb, 'ses_main', PROJECT_DIRS.MAIN, at('2026-10-15 00:00:00'));
    addSession(sessionDb, 'ses_other', PROJECT_DIRS.OTHER, at('2026-10-05 00:00:00'));
    addSession(sessionDb, 'ses_gone', PROJECT_DIRS.MAIN, at('2026-10-02 00:00:00'));
    let t = 1_000;
    for (const id of ['ses_main', 'ses_other', 'ses_gone']) addText(sessionDb, id, `m_${id}`, 'user', t++, `legacy text ${id}`);
    // Legacy stock: indexed before the catalog existed (index both directories, then drop custody).
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.MAIN));
    resetCursor(samsDb); // one cursor per database: OTHER's earlier message was passed by MAIN's run
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.OTHER));
    samsDb.exec('DELETE FROM session_index_directories');
    sessionDb.exec("DELETE FROM session WHERE id = 'ses_gone'");
  });
  afterEach(() => {
    cleanupDb(samsDb);
    sessionDb.close();
  });

  test('own admitted, foreign withheld with its source, absent recorded source-unknown; progress pending then complete', async () => {
    const s = slicer();
    const observed: Array<ReturnType<typeof readScopeProgress>> = [];
    const watching = createSliceController({ sleep: async () => { observed.push(readScopeProgress(samsDb)); } });
    const r = await classifyIndexedSessionsSliced({
      samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: watching, backoff: createBusyBackoff(s), pageSize: 1,
    });
    expect([r.examined, r.admitted, r.withheld, r.sourceAbsent, r.reexamined, r.busyGaveUp]).toEqual([3, 1, 1, 1, 0, false]);
    expect(observed[0]).toEqual(expect.objectContaining({ state: 'pending', pending_sessions: 3 }));
    expect(readScopeProgress(samsDb)).toEqual(expect.objectContaining({ state: 'complete', pending_sessions: 0 }));
    expect(readCatalogRow(samsDb, 'ses_main')).toEqual({ session_id: 'ses_main', directory_key: directoryKey(PROJECT_DIRS.MAIN), source_key: TEST_SOURCE_KEY });
    expect(readCatalogRow(samsDb, 'ses_other')).toEqual({ session_id: 'ses_other', directory_key: null, source_key: TEST_SOURCE_KEY });
    expect(readCatalogRow(samsDb, 'ses_gone')).toEqual({ session_id: 'ses_gone', directory_key: null, source_key: null });
    // Withheld/source-absent stock is status-only: no wrapper once the pass completed.
    expect(readIndexScope(samsDb)).toBeNull();
    // Classification never deletes or embeds: every chunk is still there.
    expect(indexedSessions(samsDb)).toEqual(['ses_gone', 'ses_main', 'ses_other']);
  });

  test('a second pass with unchanged evidence re-examines nothing', async () => {
    const s = slicer();
    await classifyIndexedSessionsSliced({ samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: s, backoff: createBusyBackoff(s) });
    const again = await classifyIndexedSessionsSliced({ samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: s, backoff: createBusyBackoff(s) });
    expect([again.examined, again.reexamined, again.admitted]).toEqual([0, 0, 0]);
  });

  test('changed tenure evidence re-examines withheld rows: a proved former path is admitted', async () => {
    const s = slicer();
    await classifyIndexedSessionsSliced({ samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: s, backoff: createBusyBackoff(s) });
    // The federation now records that this project (M) lived at OTHER and moved to MAIN on Oct 10.
    const fed = ledger(
      [{ id: 'M', name: 'm', path: PROJECT_DIRS.MAIN, created_at: '2026-10-01 00:00:00' }],
      [{ id: 'M', from: PROJECT_DIRS.OTHER, to: PROJECT_DIRS.MAIN, at: '2026-10-10 00:00:00' }],
    );
    try {
      const withHistory = new SessionOwnership({ projectPath: PROJECT_DIRS.MAIN, sourceKey: TEST_SOURCE_KEY, projectUuid: () => 'M', federation: () => fed });
      const r = await classifyIndexedSessionsSliced({ samsDb, sessionDb, ownership: withHistory, slicer: s, backoff: createBusyBackoff(s) });
      expect([r.examined, r.reexamined, r.admitted]).toEqual([0, 1, 1]);
      expect(readCatalogRow(samsDb, 'ses_other')?.directory_key).toBe(directoryKey(PROJECT_DIRS.OTHER));
      expect(readCatalogRow(samsDb, 'ses_gone')).toEqual({ session_id: 'ses_gone', directory_key: null, source_key: null });
    } finally {
      fed.close();
    }
  });

  test('an unreadable source records source_unreadable and classifies nothing; no wrapper', async () => {
    const closed = new Database(':memory:');
    bindSessionSource(closed, TEST_SOURCE_PATH);
    closed.close();
    const s = slicer();
    const r = await classifyIndexedSessionsSliced({ samsDb, sessionDb: closed, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: s, backoff: createBusyBackoff(s) });
    expect(r.progress?.state).toBe('source_unreadable');
    expect(r.progress?.pending_sessions).toBe(3);
    expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_index_directories').get()!.c).toBe(0);
    expect(readIndexScope(samsDb)).toBeNull();
  });

  test('an unknown source records source_unknown and classifies nothing', async () => {
    const s = slicer();
    const r = await classifyIndexedSessionsSliced({
      samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN, { sourceKey: null }), slicer: s, backoff: createBusyBackoff(s),
    });
    expect(r.progress).toEqual(expect.objectContaining({ state: 'source_unknown', pending_sessions: 3 }));
    expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session_index_directories').get()!.c).toBe(0);
  });
});

// ─── E3.4/E3.5: vector work and a missing catalog ──────────────

describe('CP-stm-094 E3.4/E3.5 - no vector work without a certificate; a missing catalog grants nothing', () => {
  let sessionDb: Database;
  let samsDb: Database;
  const status = (id: string) => samsDb.query<{ s: string; c: number }, [string]>(
    'SELECT embedding_status AS s, COUNT(*) AS c FROM session_message_embeddings WHERE session_id = ? GROUP BY embedding_status').all(id);

  beforeEach(async () => {
    sessionDb = createOpenCodeTestDb();
    samsDb = newSamsDb();
    addSession(sessionDb, 'ses_own', PROJECT_DIRS.MAIN, 1);
    addSession(sessionDb, 'ses_other', PROJECT_DIRS.OTHER, 2);
    addText(sessionDb, 'ses_own', 'm_own', 'user', 1_000, 'numbat own message text');
    addText(sessionDb, 'ses_other', 'm_other', 'user', 2_000, 'numbat other directory text');
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.MAIN)); // rows stay pending (no provider)
    resetCursor(samsDb);
    await catchUp(sessionDb, samsDb, testOwnership(PROJECT_DIRS.OTHER));
    samsDb.exec("UPDATE session_index_directories SET directory_key = NULL WHERE session_id = 'ses_other'"); // withheld
    samsDb.exec("UPDATE session_message_embeddings SET embedding_status = 'pending'"); // indexed while no provider served
  });
  afterEach(() => {
    cleanupDb(samsDb);
    sessionDb.close();
  });

  test.skipIf(!VEC_AVAILABLE)('a withheld session is never embedded or sent to the provider; the own session is', async () => {
    const seen: string[] = [];
    const counting = {
      ...provider,
      async embedDocumentBatchAttributed(texts: string[]) {
        seen.push(...texts);
        const vectors = texts.map(vectorFor);
        return gpuAttributedBatch(vectors);
      },
    } as unknown as EmbeddingProvider;
    const embedded = await embedPendingChunks(samsDb, counting, 100);
    expect(embedded).toBe(1);
    expect(seen.some(text => text.includes('other directory'))).toBe(false); // no provider work for withheld text
    expect(seen.some(text => text.includes('own message'))).toBe(true);
    expect(status('ses_own')).toEqual([{ s: 'complete', c: 1 }]);
    expect(status('ses_other')).toEqual([{ s: 'pending', c: 1 }]);
  });

  test.skipIf(!VEC_AVAILABLE)('losing the certificate during the embedding await blocks publication and releases the claim', async () => {
    let release!: () => void;
    let entered!: () => void;
    const enteredP = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const gated = {
      ...provider,
      async embedDocumentBatchAttributed(texts: string[]) {
        entered();
        await gate;
        const vectors = texts.map(vectorFor);
        return gpuAttributedBatch(vectors);
      },
    } as unknown as EmbeddingProvider;
    const run = embedPendingChunks(samsDb, gated, 100);
    await enteredP;
    samsDb.exec("UPDATE session_index_directories SET directory_key = NULL WHERE session_id = 'ses_own'");
    release();
    expect(await run).toBe(0);
    expect(status('ses_own')).toEqual([{ s: 'pending', c: 1 }]);
    expect(samsDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_session_messages_rowids').get()!.c).toBe(0);
  });

  test('a missing catalog re-created empty grants no search scope; reclassification restores own results', async () => {
    samsDb.exec('DROP TABLE session_index_directories');
    samsDb.exec(SESSION_INDEX_DIRECTORIES_DDL); // what B1 does on a database stamped 16
    expect((await sessionSearchDetailed(sessionDb, samsDb, null, { query: 'numbat', limit: 5 })).results).toEqual([]);
    const s = createSliceController({ sleep: async () => {} });
    await classifyIndexedSessionsSliced({ samsDb, sessionDb, ownership: testOwnership(PROJECT_DIRS.MAIN), slicer: s, backoff: createBusyBackoff(s) });
    const after = (await sessionSearchDetailed(sessionDb, samsDb, null, { query: 'numbat', limit: 5 })).results.map(r => r.session_id);
    expect(after).toEqual(['ses_own']);
  });
});