/**
 * CP-stm-086 B3 (CP v0.8.1 section 8.1) - a cleanup-only run keeps the last full run's health.
 *
 * Full runs write their summary to `session_index_last_run` AND `session_index_last_full_run`
 * in one statement; cleanup-only runs write only the first. `sams_status` reports the last full
 * run's own outcome, so a failure survives a later cleanup-only run - in this window or another.
 *
 * Positive control (implementation log): against canonical 06dbba6 source the first test fails:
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
  createSessionIndexRunner,
  SESSION_INDEX_LAST_RUN_KEY,
  SESSION_INDEX_LAST_FULL_RUN_KEY,
  type SessionIndexRunner,
} from '../../src/session/session-index-run.js';
import { createOwnerToken } from '../../src/core/single-flight-registry.js';
import { applySchema, ensureIndexTables, SESSION_INDEX_TABLES } from '../../src/core/schema.js';
import { applyConnectionPragmas } from '../../src/core/database.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import type { ProjectStatusReport } from '../../src/types.js';
import { createOpenCodeTestDb, ensureSessionFTS, PROJECT_IDS, seedOpenCodeData, testOwnership } from '../session/session-test-helpers.js';

const opened: Database[] = [];
const aborts: AbortController[] = [];
const runners: SessionIndexRunner[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const a of aborts.splice(0)) a.abort();
  for (const r of runners.splice(0)) await r.whenIdle();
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

/** An OpenCode database; `broken` drops its message table, so a full run's batch catch-up throws. */
function openCodeDb(broken: boolean): Database {
  const sessionDb = createOpenCodeTestDb();
  opened.push(sessionDb);
  seedOpenCodeData(sessionDb);
  if (broken) sessionDb.exec('DROP TABLE part; DROP TABLE message;');
  return sessionDb;
}

/** One window's runner on its own connection (a distinct registry key: another process). */
function windowRunner(db: Database, sessionDb: Database, label: string): SessionIndexRunner {
  const abort = new AbortController();
  aborts.push(abort);
  const runner = createSessionIndexRunner({
    samsDb: db, sessionDb,
    dbPath: join(tmpdir(), `cp086-b3-${label}-${crypto.randomUUID()}`, '.state', 'sams.db'),
    ownership: testOwnership(), vecAvailable: false, embeddingProvider: null,
    owner: createOwnerToken(`cp086-b3-${label}`), signal: abort.signal,
  });
  runners.push(runner);
  return runner;
}

async function run(runner: SessionIndexRunner, kind: 'full' | 'cleanup'): Promise<void> {
  expect(kind === 'full' ? runner.start('startup') : runner.start('maintenance', { cleanupOnly: true })).toBe('background_started');
  await runner.whenIdle();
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
    await run(windowRunner(db, openCodeDb(true), 'full'), 'full');
    const failed = JSON.parse(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)!);
    expect(failed.steps).toBe('full');
    expect(failed.outcome).toBe('error');
    expect(metaValue(db, SESSION_INDEX_LAST_RUN_KEY)).toBe(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY));
    // One run, reported once.
    expect(sessionIndexNotes(await report(db))).toEqual(['Last session-index run outcome: error']);

    await run(windowRunner(db, openCodeDb(false), 'cleanup'), 'cleanup');
    expect(JSON.parse(metaValue(db, SESSION_INDEX_LAST_RUN_KEY)!).steps).toBe('cleanup_only');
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
    await run(windowRunner(db, openCodeDb(true), 'failing'), 'full');
    await run(windowRunner(db, openCodeDb(false), 'cleanup'), 'cleanup');
    expect(sessionIndexNotes(await report(db))).toEqual(['Last full session-index run outcome: error']);
    await run(windowRunner(db, openCodeDb(false), 'healthy'), 'full');
    const after = await report(db);
    expect(sessionIndexNotes(after)).toEqual([]);
    const full = after.session_index.last_full_run;
    if (full === 'unknown') throw new Error('last_full_run unknown');
    expect(full.outcome).toBe('complete');
  }, 30_000);

  for (const order of ['full first', 'cleanup first'] as const) {
    test(`a cleanup-only run in a second window while a full run publishes a failure: the failure survives (${order})`, async () => {
      const { path, db } = projectDb();
      const second = open(path); // the other window's connection to the same sams.db
      const failing = windowRunner(db, openCodeDb(true), 'window-a');
      const cleanup = windowRunner(second, openCodeDb(false), 'window-b');
      const starts = order === 'full first'
        ? [failing.start('startup'), cleanup.start('maintenance', { cleanupOnly: true })]
        : [cleanup.start('maintenance', { cleanupOnly: true }), failing.start('startup')];
      expect(starts).toEqual(['background_started', 'background_started']);
      await Promise.all([failing.whenIdle(), cleanup.whenIdle()]);
      const full = JSON.parse(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)!);
      expect(full.steps).toBe('full');
      expect(full.outcome).toBe('error');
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
    await run(windowRunner(db, openCodeDb(false), 'no-drain'), 'full');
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
    await run(windowRunner(db, openCodeDb(false), 'healthy'), 'full');
    db.run('UPDATE project_meta SET value = ? WHERE key = ?', ['{', SESSION_INDEX_LAST_FULL_RUN_KEY]);
    const r = await report(db);
    expect(r.session_index.last_full_run).toBe('unknown');
    expect(r.anomalies).toContain('Session-index last full run unknown: unreadable record');
  }, 30_000);

  test('B1 re-creation of the session table removes the full-run record; the next full run completes the rebuild', async () => {
    const { db } = projectDb();
    await run(windowRunner(db, openCodeDb(true), 'failing'), 'full');
    expect(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)).not.toBeNull();
    for (const table of SESSION_INDEX_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    expect(ensureIndexTables(db, { vecLoaded: false }).outcome).toBe('recreated');
    expect(metaValue(db, SESSION_INDEX_LAST_FULL_RUN_KEY)).toBeNull();
    const rebuilding = await report(db);
    expect(rebuilding.session_index.last_full_run).toBe('unknown');
    expect((rebuilding.index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('in_progress');
    // A cleanup-only run does not complete the rebuild ...
    await run(windowRunner(db, openCodeDb(false), 'cleanup'), 'cleanup');
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('in_progress');
    // ... a completed full run does.
    await run(windowRunner(db, openCodeDb(false), 'healthy'), 'full');
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('completed');
    // ... and a later cleanup-only run does not undo that.
    await run(windowRunner(db, openCodeDb(false), 'cleanup-after'), 'cleanup');
    expect(((await report(db)).index_tables_recreated as { session_rebuild: string }).session_rebuild).toBe('completed');
  }, 30_000);
});
