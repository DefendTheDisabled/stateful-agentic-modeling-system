/**
 * CP-stm-086 D8 - the backup leaves the first reply and the main thread.
 *
 * §7.3 items 18 (backup), 23 (Worker terminal events, GPT recheck A2) and 24 (temps and
 * markers, GPT recheck A3). Real Workers run `src/lifecycle/backup-worker.ts`; fake Workers
 * drive the launcher's once-only settle through each terminal event.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, existsSync, readdirSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
import { applySchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { openFederation } from '../../src/core/federation.js';
import {
  performBackup,
  getDefaultBackupConfig,
  claimBackupMarker,
  evaluateBackupAdmission,
  readBackupMarker,
  removeAgedBackupTemps,
  sourceLocation,
  type BackupConfig,
} from '../../src/lifecycle/backup.js';
import {
  launchBackupJob,
  type BackupWorkerLike,
  type BackupLaunchRequest,
  type BackupJobOutcome,
} from '../../src/lifecycle/backup-launcher.js';
import type { BackupJobInput, BackupJobResult } from '../../src/lifecycle/backup-job.js';
import {
  __resetSingleFlightRegistryForTests,
  createOwnerToken,
  singleFlightHolder,
  tryAcquireSingleFlight,
} from '../../src/core/single-flight-registry.js';
import { MessageHandler } from '../../src/plugin/message.js';
import type { OpenCodeMessage } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { seedProjectMeta, seedEntries } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

const MIN = 60 * 1000;

// ─── Fixtures ───────────────────────────────────────────────

let roots: string[] = [];
let open: Database[] = [];

function tempRoot(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sams-cp086-${label}-`));
  roots.push(dir);
  return dir;
}

function setMeta(db: Database, key: string, value: string): void {
  db.query(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

function meta(db: Database, key: string): string | null {
  return db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
}

interface ProjectFixture { root: string; dbPath: string; db: Database; vec: boolean }

/** An on-disk SAMS database with one entry and a pending change; optional incompressible padding. */
function makeProject(root: string, padMb = 0): ProjectFixture {
  mkdirSync(join(root, '.state'), { recursive: true });
  const dbPath = join(root, '.state', 'sams.db');
  const db = new Database(dbPath);
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  let vec = false;
  try { vec = loadExtensions(db).vecLoaded; } catch { /* vec0 unavailable */ }
  seedProjectMeta(db, 'test-project');
  seedEntries(db, GOLDEN_ENTRIES.slice(0, 1));
  setMeta(db, 'backup_change_counter', '1');
  setMeta(db, 'last_backup_change_counter', '0');
  db.exec('CREATE TABLE cp086_writes (id INTEGER PRIMARY KEY, t INTEGER)');
  if (padMb > 0) {
    db.exec('CREATE TABLE cp086_pad (id INTEGER PRIMARY KEY, b BLOB)');
    const insert = db.prepare('INSERT INTO cp086_pad (b) VALUES (?)');
    db.transaction(() => {
      for (let i = 0; i < padMb * 4; i++) insert.run(randomBytes(256 * 1024));
    })();
  }
  return { root, dbPath, db, vec };
}

function backupConfig(overrides: Partial<BackupConfig> = {}): BackupConfig {
  return { ...getDefaultBackupConfig(), ...overrides };
}

function backupFiles(root: string): string[] {
  const dir = join(root, '.state', 'backups');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Decompress a `.db.br` backup and open it read-only. */
function openBackup(path: string, scratch: string): Database {
  const raw = path.endsWith('.br') ? zlib.brotliDecompressSync(readFileSync(path)) : readFileSync(path);
  const out = join(scratch, `restored-${Math.random().toString(36).slice(2)}.db`);
  writeFileSync(out, raw);
  const db = new Database(out, { readonly: true });
  open.push(db);
  return db;
}

function tableNames(db: Database): string[] {
  return db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
}

/** Interval-timer gap monitor: the longest stretch the main thread could not run a 5 ms timer. */
function startTickMonitor(onTick?: () => void) {
  let last = performance.now();
  let maxGap = 0;
  let ticks = 0;
  const handle = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
    onTick?.();
  }, 5);
  return {
    stop() {
      clearInterval(handle);
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      return { maxGap, ticks };
    },
  };
}

class FakeWorker implements BackupWorkerLike {
  readonly listeners = new Map<string, Array<(event: any) => void>>();
  readonly posted: BackupJobInput[] = [];
  terminated = 0;
  unrefs = 0;
  constructor(private readonly onPost?: (worker: FakeWorker, input: BackupJobInput) => void) {}
  postMessage(message: unknown): void {
    this.posted.push(message as BackupJobInput);
    this.onPost?.(this, message as BackupJobInput);
  }
  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  terminate(): void { this.terminated++; }
  unref(): void { this.unrefs++; }
  emit(type: 'message' | 'error' | 'close', event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function okResult(input: BackupJobInput): BackupJobResult {
  return { jobId: input.jobId, ok: true, project: { status: 'created' } };
}

/** Bound on a fake Worker's settlement; real Worker jobs get bounds under their test timeouts. */
const FAKE_SETTLE_MS = 2_000;

/**
 * GPT code audit F06: await a job's settlement with a bound, so a regression in the terminal
 * event (listening for `exit`, which Bun's Worker never emits) fails by name instead of hanging.
 */
async function settle<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the job did not settle within ${ms} ms (terminal event not handled?)`)), ms);
  });
  try {
    return await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<'settled' | 'pending'> {
  return Promise.race([promise.then(() => 'settled' as const), Bun.sleep(ms).then(() => 'pending' as const)]);
}

function request(p: ProjectFixture, owner: string, extra: Partial<BackupLaunchRequest> = {}): BackupLaunchRequest {
  return {
    db: p.db,
    owner,
    config: backupConfig(),
    // Release item D, round 10: the binding the plugin's connections pass (its database as they opened it).
    project: { dbPath: p.dbPath, sessionIndex: 25, force: false, projectRoot: p.root, vecAvailable: p.vec, source: sourceLocation(p.dbPath) },
    ...extra,
  };
}

beforeEach(() => {
  __resetSingleFlightRegistryForTests();
  roots = [];
  open = [];
});

afterEach(() => {
  for (const db of open) { try { db.close(); } catch { /* ignore */ } }
  for (const dir of roots) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  __resetSingleFlightRegistryForTests();
});

// ─── Off the thread ─────────────────────────────────────────

describe('CP-stm-086 D8 - the backup runs in a Worker, off the main thread', () => {
  test('CALIBRATION - the in-thread backup (the pre-D8 path) blocks the thread for the copy', async () => {
    const p = makeProject(tempRoot('calib'), 8);
    const monitor = startTickMonitor();
    const started = performance.now();
    const result = await performBackup(p.db, 25, backupConfig(), p.root, p.vec);
    const duration = performance.now() - started;
    const { maxGap } = monitor.stop();
    expect(result).not.toBeNull();
    // The copy is one synchronous stretch: the timer cannot run for most of it. (The bun
    // timeout cannot fire during the block either; durations vary widely with host I/O.)
    expect(maxGap).toBeGreaterThan(100);
    expect(maxGap).toBeGreaterThan(duration * 0.5);
  }, 180_000);

  test('the launcher returns at once; the Worker copies while the main connection keeps writing', async () => {
    const p = makeProject(tempRoot('worker'), 8);
    const scratch = tempRoot('worker-scratch');
    // Audit S3: the gap monitor does no I/O; the concurrent writer has its own interval and the
    // production `synchronous = NORMAL`, so the gap measures the thread, not this test's fsyncs.
    p.db.exec('PRAGMA synchronous = NORMAL');
    // A commit past 1,000 WAL pages checkpoints synchronously, with an fsync that a loaded
    // disk can stretch past a second - on this thread, unrelated to where the copy runs.
    p.db.exec('PRAGMA wal_autocheckpoint = 0');
    let writes = 0;
    const insert = p.db.prepare('INSERT INTO cp086_writes (t) VALUES (?)');
    const writer = setInterval(() => { insert.run(Date.now()); writes++; }, 50);
    const monitor = startTickMonitor();

    const before = performance.now();
    const launch = launchBackupJob(request(p, createOwnerToken('t')));
    const launchMs = performance.now() - before;
    expect(launch.status).toBe('started');
    expect(launchMs).toBeLessThan(250);

    const outcome = await settle(launch.done, 170_000);
    const duration = performance.now() - before;
    const { maxGap, ticks } = monitor.stop();
    clearInterval(writer);
    expect(outcome?.status).toBe('succeeded');
    expect(outcome?.result?.project?.status).toBe('created');
    expect(writes).toBeGreaterThan(3);
    // Off the thread, as a ratio rather than a wall-clock bound (audit S3): the CALIBRATION
    // above shows the in-thread copy of the same database leaves the timer one gap longer than
    // half the job; here the thread keeps ticking through it.
    expect(ticks).toBeGreaterThan(3);
    expect(maxGap).toBeLessThan(duration * 0.5);

    // Metadata from the Worker's own source connection; marker released on success.
    expect(meta(p.db, 'last_backup_session_index')).toBe('25');
    expect(meta(p.db, 'last_backup_change_counter')).toBe('1');
    expect(readBackupMarker(p.db)).toBeNull();
    expect(meta(p.db, 'backup_attempt_at')).not.toBeNull();
    expect(evaluateBackupAdmission(p.db)).toBe('admitted');
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();

    // Copy contents as today: derived tables dropped, unique state kept, intact.
    const files = backupFiles(p.root);
    expect(files.filter(f => f.endsWith('.tmp'))).toEqual([]);
    expect(files.filter(f => f.endsWith('.db.br'))).toHaveLength(1);
    const copy = openBackup(join(p.root, '.state', 'backups', files.find(f => f.endsWith('.db.br'))!), scratch);
    expect(copy.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check).toBe('ok');
    const tables = tableNames(copy);
    expect(tables).toContain('state_entries');
    for (const derived of ['session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files']) {
      expect(tables).not.toContain(derived);
    }
    expect(copy.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM state_entries').get()?.c).toBe(1);
    expect(copy.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM state_entries WHERE embedding_status != 'pending'").get()?.c).toBe(0);
  }, 180_000);

  test('a source removed before open fails the job and creates no file', async () => {
    const p = makeProject(tempRoot('removed'));
    const missing = join(p.root, '.state', 'gone.db');
    const launch = launchBackupJob({
      ...request(p, createOwnerToken('t')),
      project: { dbPath: missing, sessionIndex: 25, force: true, projectRoot: p.root, vecAvailable: p.vec, source: sourceLocation(p.dbPath) },
    });
    const outcome = await settle(launch.done, 25_000);
    expect(outcome?.status).toBe('failed');
    expect(outcome?.result?.project?.status).toBe('failed');
    expect(existsSync(missing)).toBe(false);
    expect(singleFlightHolder('backup', missing)).toBeNull();
  }, 30_000);
});

// ─── Terminal events (GPT recheck A2) ───────────────────────

describe('CP-stm-086 D8 / GPT A2 - the job settles exactly once', () => {
  test('a Worker that closes quietly without a result: failure, only its own entry released, a later trigger starts', async () => {
    const p = makeProject(tempRoot('quiet'));
    const owner = createOwnerToken('t');
    const control = tryAcquireSingleFlight('backup', join(p.root, 'other.db'), owner);
    expect(control).not.toBeNull();
    const t0 = Date.now();
    const quiet = new FakeWorker((w) => setTimeout(() => w.emit('close', { code: 0 }), 5));
    const launch = launchBackupJob({ ...request(p, owner), workerFactory: () => quiet, now: () => t0 });
    expect(launch.status).toBe('started');
    expect(singleFlightHolder('backup', p.dbPath)).toBe(owner);

    const outcome = await settle(launch.done, FAKE_SETTLE_MS);
    expect(outcome).toMatchObject({ status: 'failed', reason: 'closed_without_result' });
    expect(quiet.terminated).toBe(1);
    expect(quiet.unrefs).toBe(1);
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
    expect(control!.held).toBe(true); // only the job's own entry was released

    // The marker stays (nothing clears it on failure): another trigger now is refused...
    const again = launchBackupJob({ ...request(p, owner), workerFactory: () => new FakeWorker(), now: () => t0 + 1000 });
    expect(again.status).toBe('skipped_marker');
    // ...and starts once the marker and the attempt have aged past ~30 minutes.
    const later = new FakeWorker((w, input) => setTimeout(() => w.emit('message', { data: okResult(input) }), 5));
    const third = launchBackupJob({ ...request(p, owner), workerFactory: () => later, now: () => t0 + 31 * MIN });
    expect(third.status).toBe('started');
    expect((await settle(third.done, FAKE_SETTLE_MS))?.status).toBe('succeeded');
  });

  test('a Worker that throws settles once (error, then close)', async () => {
    const p = makeProject(tempRoot('throws'));
    const outcomes: unknown[] = [];
    const w = new FakeWorker((worker) => setTimeout(() => {
      worker.emit('error', { message: 'boom' });
      worker.emit('close', { code: 1 });
      worker.emit('message', { data: { jobId: 'late', ok: true } });
    }, 5));
    const launch = launchBackupJob({ ...request(p, createOwnerToken('t')), workerFactory: () => w });
    launch.done.then(o => outcomes.push(o));
    const outcome = await settle(launch.done, FAKE_SETTLE_MS);
    await Bun.sleep(20);
    expect(outcome).toMatchObject({ status: 'failed', reason: 'worker_error: boom' });
    expect(outcomes).toHaveLength(1);
    expect(w.terminated).toBe(1);
  });

  test('a result followed by close settles once, as success', async () => {
    const p = makeProject(tempRoot('result'));
    const w = new FakeWorker((worker, input) => setTimeout(() => {
      worker.emit('message', { data: okResult(input) });
      worker.emit('close', { code: 0 });
    }, 5));
    const launch = launchBackupJob({ ...request(p, createOwnerToken('t')), workerFactory: () => w });
    const outcome = await settle(launch.done, FAKE_SETTLE_MS);
    expect(outcome?.status).toBe('succeeded');
    expect(w.terminated).toBe(1);
  });

  test('a real Worker that exits without a result (killed after VACUUM INTO) settles as closed_without_result', async () => {
    const p = makeProject(tempRoot('kill-real'));
    const launch = launchBackupJob({ ...request(p, createOwnerToken('t')), testExitAfterStep: 'after_vacuum_into' });
    const outcome = await settle(launch.done, 25_000);
    expect(outcome).toMatchObject({ status: 'failed', reason: 'closed_without_result' });
    // Pre-publication state: a temp only; no metadata; the marker stays (it expires on its own).
    const files = backupFiles(p.root);
    expect(files.some(f => f.endsWith('.tmp'))).toBe(true);
    expect(files.some(f => f.endsWith('.db.br') || f.endsWith('.db'))).toBe(false);
    expect(meta(p.db, 'last_backup_at')).toBeNull();
    expect(readBackupMarker(p.db)?.jobId).toBe(launch.jobId!);
    expect(evaluateBackupAdmission(p.db)).toBe('in_flight');
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
  }, 30_000);

  test('disposal terminates the Worker and settles the job; its entries are released', async () => {
    const p = makeProject(tempRoot('dispose'));
    const abort = new AbortController();
    const held = new FakeWorker();
    const launch = launchBackupJob({ ...request(p, createOwnerToken('t')), signal: abort.signal, workerFactory: () => held });
    expect(launch.status).toBe('started');
    expect(await settledWithin(launch.done, 30)).toBe('pending');
    abort.abort();
    expect(await settle(launch.done, FAKE_SETTLE_MS)).toMatchObject({ status: 'failed', reason: 'disposed' });
    expect(held.terminated).toBe(1);
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
    // A disposed instance launches nothing.
    expect(launchBackupJob({ ...request(p, createOwnerToken('t')), signal: abort.signal }).status).toBe('skipped_disposed');
  });

  test('a Worker that cannot start: skipped with no main-thread fallback; the attempt counts', () => {
    const p = makeProject(tempRoot('nostart'));
    const launch = launchBackupJob({
      ...request(p, createOwnerToken('t')),
      workerFactory: () => { throw new Error('no workers here'); },
    });
    expect(launch.status).toBe('worker_start_failed');
    expect(meta(p.db, 'last_backup_at')).toBeNull();
    expect(backupFiles(p.root)).toEqual([]);
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
    expect(evaluateBackupAdmission(p.db)).toBe('in_flight');
  });
});

// ─── Interruption states ────────────────────────────────────

describe('CP-stm-086 D8 - a job killed at each step leaves a recoverable state', () => {
  const cases = [
    { step: 'after_clean' as const, temps: true, published: false, recorded: false },
    { step: 'after_compress' as const, temps: true, published: false, recorded: false },
    { step: 'after_publish' as const, temps: false, published: true, recorded: false },
    { step: 'after_metadata' as const, temps: false, published: true, recorded: true },
  ];
  for (const c of cases) {
    test(`killed ${c.step}: temps ${c.temps}, published ${c.published}, recorded ${c.recorded}`, async () => {
      const p = makeProject(tempRoot(`kill-${c.step}`));
      const launch = launchBackupJob({ ...request(p, createOwnerToken('t')), testExitAfterStep: c.step });
      const outcome = await settle(launch.done, 25_000);
      expect(outcome).toMatchObject({ status: 'failed', reason: 'closed_without_result' });
      const files = backupFiles(p.root);
      expect(files.some(f => f.endsWith('.tmp'))).toBe(c.temps);
      expect(files.some(f => f.endsWith('.db.br'))).toBe(c.published);
      expect(meta(p.db, 'last_backup_session_index') === '25').toBe(c.recorded);
      // Success metadata and the marker release are one transaction.
      expect(readBackupMarker(p.db) === null).toBe(c.recorded);
    }, 30_000);
  }
});

// ─── Temps and markers (GPT recheck A3) ─────────────────────

describe('CP-stm-086 D8 / GPT A3 - temps and markers', () => {
  function ageFile(path: string, hours: number): void {
    const t = (Date.now() - hours * 3600 * 1000) / 1000;
    utimesSync(path, t, t);
  }

  function seedTemps(dir: string): Record<string, string> {
    mkdirSync(dir, { recursive: true });
    const names = {
      dead: 'sams-backup-000001-20260101.db.deadjob.tmp',
      live: 'sams-backup-000001-20260101.db.br.livejob.tmp',
      marked: 'sams-backup-000001-20260101.db.markjob.tmp',
      young: 'sams-backup-000002-20260101.db.youngjob.tmp',
      foreign: 'notes.tmp',
    };
    for (const name of Object.values(names)) writeFileSync(join(dir, name), 'x');
    for (const key of ['dead', 'live', 'marked', 'foreign'] as const) ageFile(join(dir, names[key]), 25);
    ageFile(join(dir, names.young), 1);
    return names;
  }

  test('an aged temp of a known-active job is kept (registry or fresh marker); aged temps of dead jobs go', async () => {
    const p = makeProject(tempRoot('temps'));
    const dir = join(p.root, '.state', 'backups');
    const names = seedTemps(dir);
    setMeta(p.db, 'backup_started_at', JSON.stringify({ job_id: 'markjob', started_at: new Date().toISOString() }));

    const result = await performBackup(p.db, 25, backupConfig(), p.root, p.vec, false, {
      jobId: 'thisjob', protectedJobIds: ['livejob'],
    });
    expect(result).not.toBeNull();
    const left = readdirSync(dir);
    expect(left).not.toContain(names.dead);
    for (const kept of [names.live, names.marked, names.young, names.foreign]) expect(left).toContain(kept);
    // Another job's marker is not cleared by this job's success (owner-conditional).
    expect(readBackupMarker(p.db)?.jobId).toBe('markjob');
  });

  test('CONTROL - without the known-active ids the same aged temps are removed', () => {
    const dir = join(tempRoot('temps-control'), 'backups');
    const names = seedTemps(dir);
    const removed = removeAgedBackupTemps(dir, 'sams-backup-', new Set(['thisjob']));
    expect(removed.sort()).toEqual([names.dead, names.live, names.marked].sort());
  });

  test('a marker under 30 minutes blocks a second process; success releases at once', async () => {
    const p = makeProject(tempRoot('markers'));
    const other = new Database(p.dbPath); // a second process's connection
    open.push(other);
    other.exec('PRAGMA busy_timeout = 5000');
    const t0 = Date.now();
    expect(claimBackupMarker(p.db, 'jobA', t0)).toBe('admitted');
    expect(claimBackupMarker(other, 'jobB', t0 + 5 * MIN)).toBe('in_flight');
    expect(readBackupMarker(p.db)?.jobId).toBe('jobA');

    const result = await performBackup(p.db, 25, backupConfig(), p.root, p.vec, false, { jobId: 'jobA' });
    expect(result).not.toBeNull();
    expect(readBackupMarker(p.db)).toBeNull();
    expect(evaluateBackupAdmission(other)).toBe('admitted');
  });

  test('a failed attempt blocks for 30 minutes; a crashed job\'s marker expires', () => {
    const p = makeProject(tempRoot('backoff'));
    const t0 = Date.now();
    // A crash: the marker stays; it blocks while fresh and expires after ~30 minutes.
    expect(claimBackupMarker(p.db, 'crashed', t0)).toBe('admitted');
    expect(evaluateBackupAdmission(p.db, t0 + 29 * MIN)).toBe('in_flight');
    expect(evaluateBackupAdmission(p.db, t0 + 31 * MIN)).toBe('admitted');
    // An attempt with no success since (marker gone): the back-off applies for ~30 minutes.
    p.db.exec("DELETE FROM project_meta WHERE key = 'backup_started_at'");
    setMeta(p.db, 'last_backup_at', new Date(t0 - 60 * MIN).toISOString());
    expect(evaluateBackupAdmission(p.db, t0 + 10 * MIN)).toBe('backoff');
    expect(evaluateBackupAdmission(p.db, t0 + 31 * MIN)).toBe('admitted');
    // A success recorded after the attempt lifts the back-off at once.
    setMeta(p.db, 'last_backup_at', new Date(t0 + 1000).toISOString());
    expect(evaluateBackupAdmission(p.db, t0 + 10 * MIN)).toBe('admitted');
  });
});

// ─── Federation ─────────────────────────────────────────────

describe('CP-stm-086 D8 - federation work is independent and serialized by its path', () => {
  test('two project jobs sharing federation: each project runs, federation runs once', async () => {
    const workspace = tempRoot('fed');
    const fed = openFederation(workspace);
    open.push(fed);
    fed.query("INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const p1 = makeProject(join(workspace, 'p1'));
    const p2 = makeProject(join(workspace, 'p2'));
    const federation = { dbPath: fed.filename, root: workspace };

    const a = launchBackupJob({ ...request(p1, createOwnerToken('a')), federation });
    const b = launchBackupJob({ ...request(p2, createOwnerToken('b')), federation });
    expect(a.parts).toEqual({ project: 'launched', federation: 'launched' });
    expect(b.parts).toEqual({ project: 'launched', federation: 'in_flight' });
    const [oa, ob] = await settle(Promise.all([a.done, b.done]), 55_000);
    // Keep the Worker's captured cause on a project-status mismatch; no wait/matcher change.
    const why = (o: BackupJobOutcome | null): string =>
      `project error: ${o?.result?.project?.error ?? '(none)'}; job: ${o?.status} ${o?.reason ?? ''}`;
    expect(oa?.result?.federation?.status).toBe('created');
    expect(oa?.result?.project?.status, why(oa)).toBe('created');
    expect(ob?.result?.federation).toBeUndefined();
    expect(ob?.result?.project?.status, why(ob)).toBe('created');
    const fedFiles = readdirSync(join(workspace, '.sams', 'backups'));
    expect(fedFiles.filter(f => f.startsWith('federation-backup-') && f.endsWith('.db.br'))).toHaveLength(1);
    expect(fedFiles.some(f => f.endsWith('.tmp'))).toBe(false);
  }, 60_000);
});

// ─── Main thread: runStartupBackup ──────────────────────────

describe('CP-stm-086 D8 - runStartupBackup launches and awaits nothing', () => {
  function userMsg(content: string, sessionId: string): OpenCodeMessage {
    return {
      info: { sessionID: sessionId, role: 'user', id: `msg-${Math.random().toString(36).slice(2)}`, agent: 'build' },
      parts: [{ type: 'text', text: content }],
    };
  }

  function handlerFor(p: ProjectFixture, extra: Record<string, unknown> = {}) {
    const workers: FakeWorker[] = [];
    const sessionManager = new SessionManager();
    const handler = new MessageHandler({
      db: p.db,
      embeddingProvider: null,
      sessionManager,
      projectPath: p.root,
      projectRoot: p.root,
      resolvedConfig: CONFIG_DEFAULTS,
      vecAvailable: p.vec,
      backupConfig: backupConfig({ sessionInterval: 1 }),
      backupOwner: createOwnerToken('handler'),
      backupWorkerFactory: () => { const w = new FakeWorker(); workers.push(w); return w; },
      ...extra,
    });
    return { handler, sessionManager, workers, last: () => (handler as any).lastBackupLaunch };
  }

  test('the first reply resolves before the job ends; bootstrap + modulo yield one job; a second start is skipped', async () => {
    const p = makeProject(tempRoot('reply'));
    const { handler, workers, last } = handlerFor(p);

    const result = await handler.handleTransform({}, { messages: [userMsg('first prompt', 'ses_cp086_a')] });
    expect(result.messages.length).toBeGreaterThan(0);
    // The reply resolved while the job is still in flight: no metadata yet.
    expect(meta(p.db, 'last_backup_at')).toBeNull();
    expect(meta(p.db, 'primary_session_counter')).toBe('1');
    const first = last();
    expect(first?.status).toBe('started');
    expect(workers).toHaveLength(1);
    expect(workers[0].posted[0].project).toMatchObject({ force: true, sessionIndex: expect.any(Number) });
    expect(await settledWithin(first.done, 30)).toBe('pending');

    // A second primary session while the job runs: single flight in this process.
    await handler.handleTransform({}, { messages: [userMsg('second prompt', 'ses_cp086_b')] });
    expect(last()?.status).toBe('skipped_in_flight');
    expect(workers).toHaveLength(1);

    workers[0].emit('message', { data: okResult(workers[0].posted[0]) });
    expect((await settle(first.done as Promise<BackupJobOutcome | null>, FAKE_SETTLE_MS))?.status).toBe('succeeded');
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
  });

  test('a resumed primary keeps federation: a federation-only job, no counter increment', () => {
    const workspace = tempRoot('resume');
    const fed = openFederation(workspace);
    open.push(fed);
    fed.query("INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const p = makeProject(join(workspace, 'proj'));
    // The project part is not due: a recent backup and no changes since.
    setMeta(p.db, 'last_backup_at', new Date().toISOString());
    setMeta(p.db, 'last_backup_change_counter', '1');
    setMeta(p.db, 'primary_session_counter', '7');
    // CP-stm-094 C: the selected handle and root are supplied as one endpoint, not re-walked.
    const { handler, sessionManager, workers, last } = handlerFor(p, { federationDb: fed, federationEndpoint: { root: workspace, dbPath: fed.filename } });

    const ctx = sessionManager.getOrCreateSession(p.db, 'ses_cp086_resumed', p.root).context;
    ctx.isResumed = true;
    (handler as any).runStartupBackup(ctx);
    expect(last()?.parts).toEqual({ project: 'not_requested', federation: 'launched' });
    expect(workers[0].posted[0].project).toBeNull();
    expect(workers[0].posted[0].federation).toEqual({ dbPath: fed.filename, root: workspace });
    expect(meta(p.db, 'primary_session_counter')).toBe('7');
    // No project marker was claimed for a federation-only job.
    expect(readBackupMarker(p.db)).toBeNull();
  });

  test('CP-stm-094 C: the endpoint is posted unchanged under a nearer marker or out of tree; no endpoint, no federation part', () => {
    const workspace = tempRoot('endpoint');
    const fed = openFederation(workspace);
    open.push(fed);
    fed.query("INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const endpoint = { root: workspace, dbPath: fed.filename };
    // Below a nearer bare marker (the removed walk chose it), and a project outside the workspace.
    mkdirSync(join(workspace, 'nested', '.sams'), { recursive: true });
    const layouts = [makeProject(join(workspace, 'nested', 'proj')), makeProject(join(tempRoot('outside'), 'proj'))];
    for (const p of layouts) {
      setMeta(p.db, 'last_backup_at', new Date().toISOString());
      setMeta(p.db, 'last_backup_change_counter', '1');
      const { handler, sessionManager, workers, last } = handlerFor(p, { federationDb: fed, federationEndpoint: endpoint });
      const ctx = sessionManager.getOrCreateSession(p.db, `ses_cp094_${workers.length}_${p.root.length}`, p.root).context;
      ctx.isResumed = true;
      (handler as any).runStartupBackup(ctx);
      expect(last()?.parts).toEqual({ project: 'not_requested', federation: 'launched' });
      expect(workers[0].posted[0].federation).toEqual(endpoint);
      __resetSingleFlightRegistryForTests();
    }
    // Without an endpoint there is no federation part, even with a handle and a marker above.
    const p = makeProject(join(workspace, 'nested', 'proj2'));
    setMeta(p.db, 'last_backup_at', new Date().toISOString());
    setMeta(p.db, 'last_backup_change_counter', '1');
    const { handler, sessionManager, workers } = handlerFor(p, { federationDb: fed });
    const ctx = sessionManager.getOrCreateSession(p.db, 'ses_cp094_none', p.root).context;
    ctx.isResumed = true;
    (handler as any).runStartupBackup(ctx);
    expect(workers).toHaveLength(0);
  });
});

// ─── Audit S2: the launch claim does not wait on a busy lock ──

describe('CP-stm-086 audit S2 - a busy write lock skips the project launch at once', () => {
  test('another connection holds the lock: skipped_busy, no Worker, entry released; the next trigger starts', () => {
    const p = makeProject(tempRoot('busy-claim'));
    const holder = new Database(p.dbPath);
    open.push(holder);
    holder.exec('PRAGMA busy_timeout = 0');
    holder.exec('BEGIN IMMEDIATE');
    let created = 0;
    const factory = () => { created++; return new FakeWorker((w, input) => w.emit('message', { data: okResult(input) })); };
    const t0 = performance.now();
    const busy = launchBackupJob(request(p, createOwnerToken('busy'), { workerFactory: factory }));
    expect(performance.now() - t0).toBeLessThan(1_000); // the old claim waited the 5 s busy timeout
    expect(busy.status).toBe('skipped_busy');
    expect(busy.parts.project).toBe('busy');
    expect(created).toBe(0);
    expect(singleFlightHolder('backup', p.dbPath)).toBeNull();
    expect(meta(p.db, 'backup_attempt_at')).toBeNull(); // nothing claimed: no back-off either
    holder.exec('COMMIT');
    const next = launchBackupJob(request(p, createOwnerToken('next'), { workerFactory: factory }));
    expect(next.status).toBe('started');
    expect(created).toBe(1);
  });
});
