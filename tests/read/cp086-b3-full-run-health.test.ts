/**
 * CP-stm-086 B3 (CP v0.8.1 section 8.1) - a cleanup-only run keeps the last full run's health.
 *
 * Full runs wrote their summary to `session_index_last_run` AND `session_index_last_full_run`;
 * cleanup-only runs wrote only the first. `sams_status` reports the last full run's own outcome,
 * so a failure survives a later cleanup-only run - in this window or another.
 *
 * E1-B: the v1 session-index runner that wrote these records is retired (native indexing keeps its
 * own progress record: tests/host/v2/p7-index.test.ts), but upgraded stores still carry the
 * persisted pair and status still reads it. The cases below therefore plant the records exactly as
 * that runner persisted them (typed by the `SessionIndexRunSummary` contract) and assert what the
 * retained status reader and the B1 index-table re-creation do with them.
 *
 * Positive control (implementation log): against canonical 2534dd2 source the first test fails:
 * after the cleanup-only run nothing reports the failed full run.
 *
 * Author: Partner-Opus 2026-10-19 (CP-stm-086 stage B, B3).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getStatus } from '../../src/read/status.js';
import {
  SESSION_INDEX_LAST_RUN_KEY,
  SESSION_INDEX_LAST_FULL_RUN_KEY,
  type SessionIndexRunSummary,
} from '../../src/session/session-index-contract.js';
import { applySchema, ensureIndexTables, SESSION_INDEX_TABLES } from '../../src/core/schema.js';
import { applyConnectionPragmas } from '../../src/core/database.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import type { ProjectStatusReport } from '../../src/types.js';
import { ensureSessionFTS } from '../session/session-test-helpers.js';

const opened: Database[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* locked on Windows */ } }
});

/** A project `sams.db` on disk, so two "windows" can open it. */
function projectDb(): { path: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), 'cp086-b3-'));
  dirs.push(dir);
  const path = join(dir, 'sams.db');
  const db = open(path);
  applySchema(db);
  seedProjectMeta(db, 'cp086-b3');
  db.run("INSERT INTO project_meta(key, value) VALUES ('project_name', 'cp086-b3') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  db.run("INSERT INTO project_meta(key, value) VALUES ('project_uuid', 'b3b3b3b3-0000-4000-8000-000000000086') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  ensureSessionFTS(db);
  return { path, db };
}

function open(path: string): Database {
  const db = new Database(path);
  applyConnectionPragmas(db);
  opened.push(db);
  return db;
}

/**
 * A run summary as the retired v1 runner persisted it, for a run without an embedding provider (so no
 * drain). `finished_at` is the planting time: after any index-table re-creation earlier in the same case.
 */
function runRecord(steps: SessionIndexRunSummary['steps'], outcome: SessionIndexRunSummary['outcome']): SessionIndexRunSummary {
  const at = new Date().toISOString();
  const full = steps === 'full';
  return {
    stage: 'A', trigger: full ? 'startup' : 'maintenance', steps,
    started_at: at, finished_at: at, duration_ms: 1, outcome,
    ...(outcome === 'error' ? { error: 'no such table: message' } : {}),
    cleanup: { ran: !full, orphan_sessions: 0, deleted_rows: 0, deleted_sessions: 0 },
    classification: { ran: full, examined: 0, admitted: 0, withheld: 0, source_absent: 0, reexamined: 0, pending_sessions: null, state: null },
    batch: {
      slices: 0, fetches: 0, fetch_ms_max: 0, fetch_ms_total: 0, fetched: 0, consumed: 0, processed: 0, fts_rows_written: 0,
      skipped: 0, withheld: 0, refused: 0, other_roles: 0, already_indexed: 0,
      oversized_reads: [], oversized_count: 0, oversized_ms_max: 0, oversized_ms_total: 0,
    },
    drain: { ran: false, passes: 0, embedded: 0, pending_remaining: null, write_failed: false, claims_stranded: 0 },
    busy: { deferrals: 0, waited_ms: 0 },
    slices: { count: 0, longest_ms: 0, over_50ms: 0, work_ms: 0, rest_ms: 0 },
  };
}

/** Persist the way that runner did: a full run's record under both keys, any other run's under the first only (B3). */
function record(db: Database, run: SessionIndexRunSummary): void {
  const json = JSON.stringify(run);
  const put = (key: string) => db.run(
    'INSERT INTO project_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, json]);
  put(SESSION_INDEX_LAST_RUN_KEY);
  if (run.steps === 'full') put(SESSION_INDEX_LAST_FULL_RUN_KEY);
}

async function report(db: Database): Promise<ProjectStatusReport> {
  const result = (await getStatus({ readDb: db, federationDb: null, projectPath: 'C:/cp086-b3-fixture', embeddingProvider: null }, {})).projects[0];
  if (!result || !('identity' in result)) throw new Error(`No project report: ${JSON.stringify(result)}`);
  return result as ProjectStatusReport;
}

const metaValue = (db: Database, key: string) =>
  db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;

const sessionIndexNotes = (r: ProjectStatusReport) => r.anomalies.filter(note => /session-index run/.test(note));

describe('CP-stm-086 B3 - the last full run keeps its own health record', () => {
  test('a failed full run followed by a cleanup-only run: status still reports the failure', async () => {
    const { db } = projectDb();
    const failed = runRecord('full', 'error');
    record(db, failed);
    // One run, reported once.
    expect(sessionIndexNotes(await report(db))).toEqual(['Last session-index run outcome: error']);

    record(db, runRecord('cleanup_only', 'complete'));
    const after = await report(db);
    expect(sessionIndexNotes(after)).toEqual(['Last full session-index run outcome: error']);
    const full = after.session_index.last_full_run;
    if (full === 'unknown') throw new Error('last_full_run unknown');
    expect(full.steps).toBe('full');
    expect(full.outcome).toBe('error');
    expect(full.finished_at).toBe(new Date(failed.finished_at).toISOString());
    const last = after.session_index.last_run;
    if (last === 'unknown') throw new Error('last_run unknown');
    expect(last.steps).toBe('cleanup_only');
    expect(last.observation).toBe('Cleanup-only run; indexing health not established.');
  }, 30_000);

  test('a successful full run clears it', async () => {
    const { db } = projectDb();
    record(db, runRecord('full', 'error'));
    record(db, runRecord('cleanup_only', 'complete'));
    expect(sessionIndexNotes(await report(db))).toEqual(['Last full session-index run outcome: error']);
    record(db, runRecord('full', 'complete'));
    const after = await report(db);
    expect(sessionIndexNotes(after)).toEqual([]);
    const full = after.session_index.last_full_run;
    if (full === 'unknown') throw new Error('last_full_run unknown');
    expect(full.outcome).toBe('complete');
  }, 30_000);

  for (const order of ['full first', 'cleanup first'] as const) {
    test(`a cleanup-only record from a second window and a full run's failure: the failure survives (${order})`, async () => {
      const { path, db } = projectDb();
      const second = open(path); // the other window's connection to the same sams.db
      const failing = runRecord('full', 'error');
      const cleanup = runRecord('cleanup_only', 'complete');
      if (order === 'full first') { record(db, failing); record(second, cleanup); }
      else { record(second, cleanup); record(db, failing); }
      const r = await report(second);
      const recorded = r.session_index.last_full_run;
      if (recorded === 'unknown') throw new Error('last_full_run unknown');
      expect(recorded.outcome).toBe('error');
      // Whichever finished last owns last_run; the failure is reported either way.
      expect(sessionIndexNotes(r).some(note => /^Last (full )?session-index run outcome: error$/.test(note))).toBe(true);
    }, 30_000);
  }

  test('a full run with no drain is reported as not established, not as healthy', async () => {
    const { db } = projectDb();
    record(db, runRecord('full', 'complete'));
    const r = await report(db);
    const full = r.session_index.last_full_run;
    if (full === 'unknown') throw new Error('last_full_run unknown');
    expect(full.outcome).toBe('complete');
    expect(full.drain).toEqual({ ran: false, write_failed: 'not run', claims_stranded: 'not run' });
    expect(full.observation).toBe('Embedding drain not run; indexing health not established.');
    expect(sessionIndexNotes(r)).toEqual([]);
  }, 30_000);

  test('an unreadable full-run record is unknown and flagged, never a healthy zero', async () => {
    const { db } = projectDb();
    record(db, runRecord('full', 'complete'));
    db.run('UPDATE project_meta SET value = ? WHERE key = ?', ['{', SESSION_INDEX_LAST_FULL_RUN_KEY]);
    const r = await report(db);
    expect(r.session_index.last_full_run).toBe('unknown');
    expect(r.anomalies).toContain('Session-index last full run unknown: unreadable record');
  }, 30_000);

  test('B1 re-creation of the session table removes the full-run record; the next full run completes the rebuild', async () => {
    const { db } = projectDb();
    record(db, runRecord('full', 'error'));
    expect(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)).not.toBeNull();
    for (const table of SESSION_INDEX_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    expect(ensureIndexTables(db, { vecLoaded: false }).outcome).toBe('recreated');
    expect(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)).toBeNull();
    const rebuilding = await report(db);
    expect(rebuilding.session_index.last_full_run).toBe('unknown');
    expect((rebuilding.index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('in_progress');
    // A cleanup-only run does not complete the rebuild ...
    record(db, runRecord('cleanup_only', 'complete'));
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('in_progress');
    // ... a completed full run does.
    record(db, runRecord('full', 'complete'));
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('completed');
    // ... and a later cleanup-only run does not undo that.
    record(db, runRecord('cleanup_only', 'complete'));
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('completed');
  }, 30_000);
});
