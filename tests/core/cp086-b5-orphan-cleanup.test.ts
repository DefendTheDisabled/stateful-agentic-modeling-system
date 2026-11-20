/**
 * CP-stm-086 B5 (CP v0.8.1 section 8.1) - the one-time orphan cleanup script,
 * `scripts/cleanup-session-index-orphans.ts`.
 *
 * Positive control: GPT's v0.8 review probe (3 orphan vectors among 604) - before the cleanup an
 * unscoped `session_search` returns nothing, because the orphans fill its over-fetch; after it,
 * the valid document. Report-only is checked against a logical snapshot of every index table.
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B5).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { applyConnectionPragmas, loadExtensions } from '../../src/core/database.js';
import { sessionSearch } from '../../src/session/session-access.js';
import { SESSION_SCOPE_OVERFETCH } from '../../src/session/session-search-snapshot.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import {
  cleanupSessionIndexOrphans,
  ORPHAN_CLEANUP_MAX_ROWS_PER_TX,
} from '../../scripts/cleanup-session-index-orphans.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { TEST_VECTOR_ATTRIBUTION, attestTestVectors } from '../fixtures/cp106-vectors.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/cleanup-session-index-orphans.ts');
const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

const E0 = new Float32Array(768); E0[0] = 1;
const E1 = new Float32Array(768); E1[1] = 1;
const NEAR = new Float32Array(768); NEAR[0] = 0.95; NEAR[1] = Math.sqrt(1 - 0.95 ** 2);

let dir: string;
let path: string;
let db: Database;
const extra: Database[] = [];

function openFile(p: string): Database {
  const conn = new Database(p);
  applyConnectionPragmas(conn);
  loadExtensions(conn);
  return conn;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cp086-b5-'));
  path = join(dir, 'sams.db');
  db = openFile(path);
  applySchema(db);
  applyVecSchema(db);
  db.run("INSERT INTO project_meta(key, value) VALUES ('project_name', 'cp086-b5') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
});

afterEach(() => {
  for (const conn of extra.splice(0)) { try { conn.exec('ROLLBACK'); } catch { /* none */ } try { conn.close(); } catch { /* closed */ } }
  try { db.close(); } catch { /* closed */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may keep the file locked */ }
});

/** A complete index row: metadata, keyword row, vector and its attribution. */
function valid(conn: Database, id: number, text: string, vector: Float32Array = E1): void {
  conn.prepare("INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status) VALUES (?, 'ses_valid', ?, 0, 'user', ?, ?, 'complete')")
    .run(id, id, `h-${id}`, text);
  conn.prepare("INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_valid', ?, 0, ?)").run(id, `msg_${id}`, text);
  conn.prepare('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)').run(id, vector);
  conn.prepare("INSERT INTO vector_attribution(vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_session_messages', ?, 'cpu/q8', 'batch')").run(id);
}

function orphanFts(conn: Database, id: number): void {
  conn.prepare("INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_gone', ?, 0, 'orphan keyword row')").run(id, `msg_${id}`);
}
function orphanVector(conn: Database, id: number, withAttribution = true): void {
  conn.prepare('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)').run(id, E0);
  if (withAttribution) conn.prepare("INSERT INTO vector_attribution(vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_session_messages', ?, 'cpu/q8', 'batch')").run(id);
}

/** Every index row by id: the logical content report-only must leave unchanged. */
function snapshot(conn: Database): string {
  return JSON.stringify({
    sme: conn.query('SELECT id, session_id, message_index, content_hash FROM session_message_embeddings ORDER BY id').all(),
    fts: conn.query('SELECT rowid, session_id, content FROM session_content_fts ORDER BY rowid').all(),
    vec: conn.query('SELECT rowid FROM vec_session_messages_rowids ORDER BY rowid').all(),
    attribution: conn.query('SELECT vec_table, vec_rowid FROM vector_attribution ORDER BY vec_table, vec_rowid').all(),
    other_attribution: conn.query("SELECT COUNT(*) AS c FROM vector_attribution WHERE vec_table <> 'vec_session_messages'").get(),
    meta: conn.query('SELECT key, value FROM project_meta ORDER BY key').all(),
  });
}

function seedMixed(conn: Database): void {
  conn.exec('BEGIN');
  for (const id of [10, 11, 12]) valid(conn, id, `valid document ${id}`);
  for (const id of [1, 2, 3]) orphanFts(conn, id);       // keyword rows only
  orphanVector(conn, 4); orphanVector(conn, 5, false);   // vectors, one without attribution
  orphanFts(conn, 6); orphanVector(conn, 6);             // all three kinds
  conn.prepare("INSERT INTO vector_attribution(vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_session_messages', 7, 'cpu/q8', 'batch')").run(); // attribution only
  conn.prepare("INSERT INTO vector_attribution(vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_project_files', 4, 'cpu/q8', 'batch')").run(); // another table: not ours
  conn.exec('COMMIT');
}

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 B5 - cleanup-session-index-orphans', () => {
  test('report-only counts the orphans and writes nothing; --apply deletes only them; a second run finds none', async () => {
    seedMixed(db);
    const before = snapshot(db);
    const report = await cleanupSessionIndexOrphans(db, { apply: false, vecLoaded: true });
    expect(report.outcome).toBe('reported');
    expect(report.vector_reader).toBe('shadow_table');
    expect(report.before).toEqual({ fts: 4, vectors: 3, attribution: 3 });
    expect(snapshot(db)).toBe(before);

    const applied = await cleanupSessionIndexOrphans(db, { apply: true, vecLoaded: true });
    expect(applied.outcome).toBe('complete');
    expect(applied.deleted).toEqual({ fts: 4, vectors: 3, attribution: 3 });
    expect(applied.after).toEqual({ fts: 0, vectors: 0, attribution: 0 });
    // Only the orphans went: valid rows and the other table's attribution are untouched.
    expect(db.query('SELECT rowid FROM session_content_fts ORDER BY rowid').all()).toEqual([{ rowid: 10 }, { rowid: 11 }, { rowid: 12 }]);
    expect(db.query('SELECT rowid FROM vec_session_messages_rowids ORDER BY rowid').all()).toEqual([{ rowid: 10 }, { rowid: 11 }, { rowid: 12 }]);
    expect(db.query("SELECT vec_rowid FROM vector_attribution WHERE vec_table = 'vec_session_messages' ORDER BY vec_rowid").all())
      .toEqual([{ vec_rowid: 10 }, { vec_rowid: 11 }, { vec_rowid: 12 }]);
    expect(db.query("SELECT COUNT(*) AS c FROM vector_attribution WHERE vec_table = 'vec_project_files'").get()).toEqual({ c: 1 });
    // The valid rows still search: keyword and vector.
    expect(db.query("SELECT rowid FROM session_content_fts WHERE session_content_fts MATCH 'valid'").all()).toHaveLength(3);

    const again = await cleanupSessionIndexOrphans(db, { apply: false, vecLoaded: true });
    expect(again.before).toEqual({ fts: 0, vectors: 0, attribution: 0 });
    const reapplied = await cleanupSessionIndexOrphans(db, { apply: true, vecLoaded: true });
    expect(reapplied.outcome).toBe('complete');
    expect(reapplied.transactions).toBe(0);
  });

  test('transactions delete at most 64 rows each', async () => {
    db.exec('BEGIN');
    for (let id = 1; id <= 150; id++) orphanFts(db, id);
    for (let id = 151; id <= 190; id++) { orphanFts(db, id); orphanVector(db, id); } // three rows each
    valid(db, 500, 'the one valid document');
    db.exec('COMMIT');
    const report = await cleanupSessionIndexOrphans(db, { apply: true, vecLoaded: true });
    expect(report.outcome).toBe('complete');
    expect(report.deleted).toEqual({ fts: 190, vectors: 40, attribution: 40 });
    expect(report.max_rows_in_transaction).toBeLessThanOrEqual(ORPHAN_CLEANUP_MAX_ROWS_PER_TX);
    expect(report.transactions).toBeGreaterThanOrEqual(Math.ceil(270 / ORPHAN_CLEANUP_MAX_ROWS_PER_TX));
    expect(db.query('SELECT rowid FROM session_content_fts').all()).toEqual([{ rowid: 500 }]);
  });

  test('a row that becomes valid between discovery and its transaction survives (the in-transaction re-test)', async () => {
    seedMixed(db);
    let injected = false;
    const report = await cleanupSessionIndexOrphans(db, {
      apply: true, vecLoaded: true,
      beforeTransaction: ids => {
        if (injected || !ids.includes(6)) return;
        injected = true;
        // Another window's write gives id 6 its metadata row (its keyword row and vector exist).
        db.prepare("INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status) VALUES (6, 'ses_new', 0, 0, 'user', 'h-6', 'now valid', 'complete')").run();
      },
    });
    expect(injected).toBe(true);
    expect(report.outcome).toBe('complete');
    expect(report.skipped_now_valid).toBe(1);
    expect(db.query('SELECT rowid FROM session_content_fts WHERE rowid = 6').get()).toEqual({ rowid: 6 });
    expect(db.query('SELECT rowid FROM vec_session_messages_rowids WHERE rowid = 6').get()).toEqual({ rowid: 6 });
    expect(db.query("SELECT vec_rowid FROM vector_attribution WHERE vec_table = 'vec_session_messages' AND vec_rowid = 6").get()).toEqual({ vec_rowid: 6 });
    expect(report.deleted).toEqual({ fts: 3, vectors: 2, attribution: 2 });
  });

  test('without sqlite-vec, --apply refuses and deletes nothing; report-only still counts through the shadow table', async () => {
    seedMixed(db);
    const before = snapshot(db);
    const refused = await cleanupSessionIndexOrphans(db, { apply: true, vecLoaded: false });
    expect(refused.outcome).toBe('refused');
    expect(refused.reason).toContain('sqlite-vec');
    expect(snapshot(db)).toBe(before);
    const reported = await cleanupSessionIndexOrphans(db, { apply: false, vecLoaded: false });
    expect(reported.outcome).toBe('reported');
    expect(reported.before).toEqual({ fts: 4, vectors: 3, attribution: 3 });
  });

  test('a database without session_message_embeddings is refused (every index row would look orphaned)', async () => {
    seedMixed(db);
    db.exec('DROP TABLE session_message_embeddings');
    const before = JSON.stringify(db.query('SELECT rowid FROM session_content_fts ORDER BY rowid').all());
    for (const apply of [false, true]) {
      const report = await cleanupSessionIndexOrphans(db, { apply, vecLoaded: true });
      expect(report.outcome).toBe('refused');
      expect(report.reason).toContain('session_message_embeddings');
    }
    expect(JSON.stringify(db.query('SELECT rowid FROM session_content_fts ORDER BY rowid').all())).toBe(before);
  });

  test('a busy write lock defers after its retries without deleting; a later run completes', async () => {
    seedMixed(db);
    const before = snapshot(db);
    const other = openFile(path);
    extra.push(other);
    other.exec('BEGIN IMMEDIATE');
    const sleeps: number[] = [];
    const started = performance.now();
    const deferred = await cleanupSessionIndexOrphans(db, {
      apply: true, vecLoaded: true, maxBusyRetries: 2, sleep: async ms => { sleeps.push(ms); },
    });
    expect(performance.now() - started).toBeLessThan(2_000); // 50 ms waits, not the 5 s timeout
    expect(deferred.outcome).toBe('deferred_busy');
    expect(deferred.busy_retries).toBe(2);
    expect(sleeps).toEqual([100, 200]);
    other.exec('ROLLBACK');
    expect(snapshot(db)).toBe(before);
    const completed = await cleanupSessionIndexOrphans(db, { apply: true, vecLoaded: true });
    expect(completed.outcome).toBe('complete');
    expect(completed.after).toEqual({ fts: 0, vectors: 0, attribution: 0 });
  });

  test('search control: orphan vectors past the no-boundary arm\'s margin are the raw nearest neighbours, but CP-106 eligibility keeps them out of every arm', async () => {
    // CP-stm-106 G1: before CP-106 the no-boundary arm returned [] here until the cleanup. CP-106's
    // eligibility cut (§2.4.4: provenance in the query space, one rowid-IN subquery per vec0 cut) applies
    // before k, and an orphan has no provenance, so the orphans are asserted physically instead.
    // GPT's v0.8 review probe (relay 2026-10-19T14-30, appendix): an in-memory database.
    // CP-stm-094 E4: the metadata-boundary and mixed-scope arms exclude physical orphans before k;
    // the no-boundary arm reads SESSION_SCOPE_OVERFETCH extra rows and then drops orphans, so it is
    // displaced only by more orphans than that margin. The control uses that arm explicitly.
    const orphans = 3 + SESSION_SCOPE_OVERFETCH;
    const mem = new Database(':memory:');
    applySchema(mem);
    expect(loadExtensions(mem).vecLoaded).toBe(true);
    applyVecSchema(mem);
    const oc = new Database(':memory:');
    try {
      const ins = mem.prepare("INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status) VALUES (?, 'ses_valid', ?, 0, 'user', 'fixture', ?, 'complete')");
      const fts = mem.prepare("INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses_valid', ?, 0, ?)");
      const v = mem.prepare('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)');
      mem.exec('BEGIN');
      for (let id = 1; id <= orphans; id++) v.run(id, E0); // no metadata: genuine orphans, the nearest neighbours
      for (let id = orphans + 1; id <= orphans + 600; id++) { ins.run(id, id, 'far valid document'); fts.run(id, id, 'far valid document'); v.run(id, E1); }
      ins.run(1000, 1000, 'good valid document'); fts.run(1000, 1000, 'good valid document'); v.run(1000, NEAR);
      mem.exec('COMMIT');
      certifyTestSessions(mem, ['ses_valid']);
      // CP-stm-106 G1 (§2.4.2-2.4.4): the valid documents were produced with provenance; the orphans, having
      // no source row, carry none. The question vector is attributed to the same synthetic space.
      attestTestVectors(mem, 'vec_session_messages');
      const provider = { dimensions: 768, modelId: EMBEDDING_MODEL_ID, embedQuery: async () => E0,
        embedQueryAttributed: async () => ({ vector: E0, binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION }) } as never;
      const noBoundary = { allOwnVariant: 'overfetch' as const };

      const rawNearest = () => mem.query<{ rowid: number }, [Float32Array]>(
        'SELECT rowid FROM vec_session_messages WHERE content_embedding MATCH ? AND k = 1').get(E0)!.rowid;
      expect(rawNearest()).toBeLessThanOrEqual(orphans);
      const before = await sessionSearch(oc, mem, provider, { query: 'qzx_unmatched', limit: 1 }, undefined, noBoundary);
      expect(before[0]?.content_excerpt).toBe('good valid document');
      // The metadata-boundary arm is not displaced by the same orphans (an elected recall property).
      const bounded = await sessionSearch(oc, mem, provider, { query: 'qzx_unmatched', limit: 1 }, undefined, { allOwnVariant: 'boundary' });
      expect(bounded[0]?.content_excerpt).toBe('good valid document');
      const report = await cleanupSessionIndexOrphans(mem, { apply: true, vecLoaded: true });
      expect(report.outcome).toBe('complete');
      expect(report.deleted.vectors).toBe(orphans);
      expect(rawNearest()).toBe(1000);
      const after = await sessionSearch(oc, mem, provider, { query: 'qzx_unmatched', limit: 1 }, undefined, noBoundary);
      expect(after[0]?.content_excerpt).toBe('good valid document');
    } finally {
      oc.close();
      mem.close();
    }
  });
});

describe.skipIf(!VEC_AVAILABLE)('CP-stm-086 B5 - the script as an operator runs it', () => {
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, ['run', SCRIPT, ...args], { encoding: 'utf8' });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  test('report-only, --apply, report-only: exit codes and JSON reports', () => {
    seedMixed(db);
    db.close(); // the operator's run is the only connection here
    const first = run(['--database', path]);
    expect(first.status).toBe(0);
    const firstReport = JSON.parse(first.stdout);
    expect(firstReport).toMatchObject({ mode: 'report', outcome: 'reported', project_name: 'cp086-b5', sqlite_vec: true, before: { fts: 4, vectors: 3, attribution: 3 } });
    const applied = run(['--database', path, '--apply']);
    expect(applied.status).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ mode: 'apply', outcome: 'complete', deleted: { fts: 4, vectors: 3, attribution: 3 }, after: { fts: 0, vectors: 0, attribution: 0 } });
    const last = run(['--database', path]);
    expect(last.status).toBe(0);
    expect(JSON.parse(last.stdout).before).toEqual({ fts: 0, vectors: 0, attribution: 0 });
    db = openFile(path); // for afterEach
  }, 60_000);

  test('a relative or missing path is refused and no file is created', () => {
    const relative = run(['--database', 'sams.db']);
    expect(relative.status).toBe(1);
    expect(relative.stderr).toContain('absolute');
    const missing = join(dir, 'absent', 'sams.db');
    const absent = run(['--database', missing, '--apply']);
    expect(absent.status).toBe(1);
    expect(absent.stderr).toContain('No such database file');
    expect(existsSync(missing)).toBe(false);
    expect(run([]).status).toBe(1);
  }, 60_000);
});
