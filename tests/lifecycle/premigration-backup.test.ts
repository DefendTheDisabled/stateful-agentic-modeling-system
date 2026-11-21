/**
 * Release item D: the pre-migration backup's own behaviour (the end-to-end upgrade checks are tests/upgrade), the
 * cross-project and operator-CLI migration paths. Restore's schema check: restore-schema-check.test.ts.
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { migrationPlan, storedMigrationPlan } from '../../src/core/migration-gate.js';
import { openTargetDb } from '../../src/core/federation.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { attachOutageRoute } from '../../src/host/v2/outage.js';
import type { Outage } from '../../src/host/v2/rpc.js';
import { admittedBackupDestination, enforceRotation, performBackup, readBackupLocation, setFreeSpaceProbeForTests } from '../../src/lifecycle/backup.js';
import type { BackupWorkerLike } from '../../src/lifecycle/backup-launcher.js';
import { backupAndUpgrade, premigrationBackupConfig, prunePremigrationBackups, upgradeSettled }
  from '../../src/lifecycle/premigration-backup.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const manifest = getMigrationManifest().map(m => ({ version: m.version, name: m.name }));
const tip = manifest.at(-1)!.version;
const UUID = 'd0000000-0000-4000-8000-00000000000d';

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* keep the test's own failure */ } } });

const stamps = (db: Database) => db.query<{ version: number; name: string }, []>('SELECT version, name FROM schema_migrations ORDER BY version').all();
const premigrationFiles = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith('sams-premigration-')) : [];

/** The real schema-22 database the upgrade tests use (tests/upgrade/fixtures; made by SAMS at c5cb9206). */
const S22_FIXTURE = resolve(import.meta.dir, '../upgrade/fixtures/pre-3.0.0-s22.db.br');

/**
 * A project database as SAMS at schema 22 left it (the saved fixture, not a tip database with 23 taken off, which
 * stops being 22 once a later migration exists), named for these tests and holding one more entry. Closed.
 */
function projectAt22(label: string): { project: string; dbPath: string; backups: string } {
  const project = createIsolatedTestDir(label);
  mkdirSync(join(project, '.state'), { recursive: true });
  const dbPath = join(project, '.state', 'sams.db');
  writeFileSync(dbPath, brotliDecompressSync(readFileSync(S22_FIXTURE)));
  const db = new Database(dbPath);
  try {
    expect(stamps(db).at(-1)!.version).toBe(22);
    for (const [key, value] of Object.entries({ project_id: 'item-d', project_name: 'item-d', project_uuid: UUID })) {
      db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(key, value);
    }
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('item-d:1', 'observation', 'A made-up entry.', 'agent')`);
  } finally { db.close(); }
  return { project, dbPath, backups: join(project, '.state', 'backups') };
}

describe('performBackup with the premigration option', () => {
  test('its own name in the backup folder, the database as it was, its own record; periodic metadata and rotation untouched', async () => {
    const p = projectAt22('pmb-perform');
    mkdirSync(p.backups, { recursive: true });
    const periodic = Array.from({ length: 11 }, (_, i) => `sams-backup-${String(i + 1).padStart(6, '0')}-20260101.db`);
    for (const name of periodic) writeFileSync(join(p.backups, name), '');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    // No change since the last periodic backup, and this session already backed up: both gates would skip.
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('backup_change_counter', '4'), ('last_backup_change_counter', '4'), ('last_backup_session_index', '0')");

    const result = await performBackup(db, 0, premigrationBackupConfig(null), p.project, false, false,
      { premigration: { fromVersion: 22, toVersion: tip } });
    expect(result).not.toBeNull();
    const [name] = premigrationFiles(p.backups);
    expect(name).toMatch(new RegExp(`^sams-premigration-\\d{8}T\\d{9}Z-v22-v${tip}-[a-z0-9]{6}\\.db\\.br$`));
    expect(result!.path).toBe(join(p.backups, name!));
    // Where the restore script will look (K-12): recorded inside the project.
    expect(readBackupLocation(p.project)).toEqual({ folder: resolve(p.backups), current: true });

    const plain = join(p.project, 'inspect.db');
    writeFileSync(plain, brotliDecompressSync(readFileSync(result!.path)));
    const copy = new Database(plain, { readonly: true }); cleanups.push(() => copy.close());
    expect(copy.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check).toBe('ok');
    expect(stamps(copy).at(-1)!.version).toBe(22);
    expect(copy.query("SELECT content FROM state_entries WHERE entry_id = 'item-d:1'").get()).toEqual({ content: 'A made-up entry.' });

    const meta = (key: string) => (db.query('SELECT value FROM project_meta WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
    // Round 6 (review R5-01): the backup alone is no recovery point. Only the backup-and-upgrade sequence, once it has
    // re-read the published file, approves it and records it; this direct call does neither.
    expect(meta('last_premigration_backup')).toBeNull();
    expect(existsSync(result!.path + '.approval.json')).toBe(false);
    expect(result!.sha256).toBe(createHash('sha256').update(readFileSync(result!.path)).digest('hex'));
    expect(result!.contentSha256).toBe(createHash('sha256').update(readFileSync(plain)).digest('hex'));
    expect(meta('last_backup_at')).toBeNull();
    expect(meta('last_backup_change_counter')).toBe('4');
    // No rotation by this backup; the periodic rotation never removes it.
    for (const file of periodic) expect(existsSync(join(p.backups, file))).toBe(true);
    expect(await enforceRotation(p.backups, 10)).toEqual([periodic[0]]);
    expect(premigrationFiles(p.backups)).toEqual([name]);
  });

  test('refuses in plain words when the folder lacks room, and publishes nothing', async () => {
    const p = projectAt22('pmb-space');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    setFreeSpaceProbeForTests(() => 1024 * 1024);
    cleanups.push(() => setFreeSpaceProbeForTests(null));
    await expect(performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true,
      { premigration: { fromVersion: 22, toVersion: tip } })).rejects.toThrow(/not enough free space in .+: about \d+ MB needed, 1 MB free/);
    expect(readdirSync(p.backups)).toEqual([]);
  });

  test('a copy that does not hold the expected schema is refused, not published (review D-02)', async () => {
    const p = projectAt22('pmb-stamps');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    // The caller expected 21: the database was changed (here: is newer) since its stamps were read.
    await expect(performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true,
      { premigration: { fromVersion: 21, toVersion: tip } })).rejects.toThrow(/changed while it was being backed up: expected schema 21, the copy holds schema 22/);
    expect(premigrationFiles(p.backups)).toEqual([]);
  });

  test('short of room after the first copy: compaction and compression are skipped, and the copy is still published (K-05)', async () => {
    const p = projectAt22('pmb-staged-space');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    let calls = 0;
    // Room for the first full copy only; every later check finds the folder nearly full.
    setFreeSpaceProbeForTests(() => (++calls === 1 ? 64 * 1024 ** 3 : 1024));
    cleanups.push(() => setFreeSpaceProbeForTests(null));
    const result = await performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true,
      { premigration: { fromVersion: 22, toVersion: tip } });
    expect(calls).toBe(3);
    expect(result!.path.endsWith('.db')).toBe(true); // stored uncompressed
    const copy = new Database(result!.path, { readonly: true }); cleanups.push(() => copy.close());
    expect(copy.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check).toBe('ok');
    expect(stamps(copy).at(-1)!.version).toBe(22);
  });
});

describe('a database with content but no stamps is neither new nor upgraded (review D-01, round 3)', () => {
  function unstamped(label: string, withContent: boolean): string {
    const project = createIsolatedTestDir(label);
    mkdirSync(join(project, '.state'), { recursive: true });
    const path = join(project, '.state', 'sams.db');
    const db = new Database(path);
    if (withContent) db.exec("CREATE TABLE state_entries (entry_id TEXT); INSERT INTO state_entries VALUES ('kept:1')");
    else db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT)');
    db.close();
    return path;
  }

  test('admission (which remote reads use too) admits it; the host\'s plan refuses it, so it is never backed up', () => {
    const path = unstamped('pmb-unstamped', true);
    expect(() => admitDatabase(path)).not.toThrow();
    expect(() => storedMigrationPlan(path)).toThrow(/UNSTAMPED_SAMS_DATABASE/);
    expect(storedMigrationPlan(unstamped('pmb-unstamped-empty', false))).toEqual({ kind: 'create' });
  });

  test('the gate\'s plan refuses it; an empty stamp table alone is a creation', () => {
    const db = new Database(unstamped('pmb-unstamped-plan', true)); cleanups.push(() => db.close());
    expect(() => migrationPlan(db)).toThrow(/UNSTAMPED_SAMS_DATABASE: SAMS will not open .*no record of the SAMS version/);
    const empty = new Database(unstamped('pmb-unstamped-empty-plan', false)); cleanups.push(() => empty.close());
    expect(migrationPlan(empty)).toEqual({ kind: 'create' });
  });
});

describe('backupAndUpgrade (the queue in front of the backup-and-upgrade sequence)', () => {
  /** A Worker stand-in that finishes only when the test says so. */
  function controlledWorkers() {
    const started: Array<{ input: any; finish(): void; terminated: number }> = [];
    const factory = (): BackupWorkerLike => {
      let job: { input: any; finish(): void; terminated: number } | undefined;
      const listeners: Record<string, Array<(event: any) => void>> = {};
      return {
        addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
        postMessage(input: any) {
          job = { input, terminated: 0, finish() {
            const path = `${input.project.dbPath}.backup`;
            for (const listener of listeners.message ?? []) listener({ data: { jobId: input.jobId, ok: true,
              project: { status: 'created', path, sizeBytes: 1 },
              upgrade: { status: 'upgraded', step: input.project.premigration, backup: { path, sizeBytes: 1, sha256: 'ab' },
                applied: [tip], version: tip, foreignKeys: true, pruned: [] } } });
            for (const listener of listeners.close ?? []) listener({});
          } };
          started.push(job);
        },
        terminate() { if (job) job.terminated++; }, unref() {},
      };
    };
    return { started, factory };
  }
  const request = (dbPath: string, workerFactory: () => BackupWorkerLike) => ({
    dbPath, projectRoot: resolve(dbPath, '..', '..'), step: { fromVersion: 22, toVersion: tip },
    config: premigrationBackupConfig(null), owner: 'item-d-test', workerFactory });
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));

  test('one at a time in the process; a second request for the same database joins the first', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-queue');
    const a = join(root, 'a', '.state', 'sams.db'), b = join(root, 'b', '.state', 'sams.db');
    const first = backupAndUpgrade(request(a, factory));
    const joined = backupAndUpgrade(request(a, factory));
    const second = backupAndUpgrade(request(b, factory));
    expect(joined).toBe(first);
    await tick();
    expect(started.map(job => job.input.project.dbPath)).toEqual([a]); // b waits its turn
    expect(started[0]!.input.project.premigration).toEqual({ fromVersion: 22, toVersion: tip });
    started[0]!.finish();
    expect(await first).toEqual({ ok: true, upgraded: true, path: `${a}.backup`, sizeBytes: 1, sha256: 'ab',
      step: { fromVersion: 22, toVersion: tip }, applied: [tip], version: tip });
    await tick();
    expect(started.map(job => job.input.project.dbPath)).toEqual([a, b]);
    started[1]!.finish();
    expect(await second).toMatchObject({ ok: true });
  });

  test('a disposal while waiting ends the request without starting a job', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-dispose');
    const first = backupAndUpgrade(request(join(root, 'a', '.state', 'sams.db'), factory));
    const abort = new AbortController();
    const waiting = backupAndUpgrade({ ...request(join(root, 'b', '.state', 'sams.db'), factory), signal: abort.signal });
    abort.abort();
    await tick();
    started[0]!.finish();
    await first;
    expect(await waiting).toMatchObject({ ok: false, reason: expect.stringContaining('shutting down') });
    expect(started).toHaveLength(1);
  });

  test('a caller that goes away ends only its own wait; the job runs on for the caller still waiting (review D-09)', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-leader-gone');
    const a = join(root, 'a', '.state', 'sams.db');
    const leaderAbort = new AbortController();
    const leader = backupAndUpgrade({ ...request(a, factory), signal: leaderAbort.signal });
    const joiner = backupAndUpgrade({ ...request(a, factory), signal: new AbortController().signal });
    await tick();
    expect(started).toHaveLength(1);
    leaderAbort.abort();
    expect(await leader).toMatchObject({ ok: false, reason: expect.stringContaining('shutting down') });
    started[0]!.finish();
    expect(await joiner).toMatchObject({ ok: true, upgraded: true, path: `${a}.backup` });
  });

  test('a caller arriving after every earlier caller left gets a job of its own, not the cancelled one (review R2-08)', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-rejoin');
    const blocker = backupAndUpgrade(request(join(root, 'first', '.state', 'sams.db'), factory));
    const a = join(root, 'a', '.state', 'sams.db');
    const gone = new AbortController();
    const cancelled = backupAndUpgrade({ ...request(a, factory), signal: gone.signal });
    gone.abort();
    expect(await cancelled).toMatchObject({ ok: false, reason: expect.stringContaining('shutting down') });
    const later = backupAndUpgrade(request(a, factory));
    await tick();
    started[0]!.finish();
    await blocker;
    await tick();
    // The cancelled job never started a Worker; the later caller's own job did.
    expect(started.map(job => job.input.project.dbPath)).toEqual([join(root, 'first', '.state', 'sams.db'), a]);
    started[1]!.finish();
    expect(await later).toMatchObject({ ok: true });
  });

  test('a request for another step of the same database queues its own job, not the first one (review round 3)', async () => {
    const { started, factory } = controlledWorkers();
    const a = join(createIsolatedTestDir('pmb-step-key'), 'a', '.state', 'sams.db');
    const from22 = backupAndUpgrade(request(a, factory));
    const from21 = backupAndUpgrade({ ...request(a, factory), step: { fromVersion: 21, toVersion: tip } });
    expect(from21).not.toBe(from22);
    await tick();
    started[0]!.finish();
    await from22;
    await tick();
    expect(started.map(job => job.input.project.premigration.fromVersion)).toEqual([22, 21]);
    started[1]!.finish();
    expect(await from21).toMatchObject({ ok: true });
  });

  test('upgradeSettled waits for a running or queued sequence of the same database only (round 5)', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-settled');
    const a = join(root, 'a', '.state', 'sams.db'), b = join(root, 'b', '.state', 'sams.db');
    const job = backupAndUpgrade(request(a, factory));
    await tick();
    let settled = false;
    const waiting = upgradeSettled(a).then(() => { settled = true; });
    await upgradeSettled(b); // another database: at once
    await tick();
    expect(settled).toBe(false);
    started[0]!.finish();
    await job;
    await waiting;
    expect(settled).toBe(true);
  });

  test('a Worker that cannot start says why', async () => {
    const root = createIsolatedTestDir('pmb-no-worker');
    const outcome = await backupAndUpgrade(request(join(root, 'a', '.state', 'sams.db'), () => { throw new Error('no threads left'); }));
    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('no threads left') });
  });
});

describe('prunePremigrationBackups', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const later = () => Date.now() + 2 * DAY; // every file written now is then two days old
  const names = ['20260101T000000000Z-v20-v21', '20260201T000000000Z-v21-v22', '20260301T000000000Z-v22-v23',
    '20260401T000000000Z-v23-v24', '20260501T000000000Z-v24-v25'].map(stem => `sams-premigration-${stem}-abc123.db.br`);

  // An approved backup: the file and its approval beside it (round 6). Prune looks only for the approval's presence.
  const place = (dir: string, name: string) => {
    writeFileSync(join(dir, name), '');
    writeFileSync(join(dir, name + '.approval.json'), '{}');
  };
  const withApprovals = (list: readonly string[]) => list.flatMap(name => [name, name + '.approval.json']);

  test('keeps the newest three approved ones, each removed with its approval; touches nothing else, nor an undatable or unapproved file', async () => {
    const dir = createIsolatedTestDir('pmb-prune');
    const others = ['sams-backup-000001-20260101.db', 'notes.txt', 'sams-premigration-copied-by-hand.db'];
    // Round 6: files whose check failed have no approval. Older and newer than the rest, they are never removed and
    // never take one of the three places.
    const unapproved = ['sams-premigration-20251201T000000000Z-v19-v20-failed.db', 'sams-premigration-20260601T000000000Z-v25-v26-failed.db'];
    for (const name of names) place(dir, name);
    for (const name of [...others, ...unapproved]) writeFileSync(join(dir, name), '');
    expect(await prunePremigrationBackups(dir, 3, undefined, later())).toEqual(names.slice(0, 2));
    expect(readdirSync(dir).sort()).toEqual([...withApprovals(names.slice(2)), ...others, ...unapproved].sort());
    // The backup this start took is never removed, even when its name sorts oldest (a clock set back; review R2-05).
    const early = 'sams-premigration-20250101T000000000Z-v25-v26-zzzzzz.db';
    place(dir, early);
    expect(await prunePremigrationBackups(dir, 3, join(dir, early), later())).toEqual([]);
    expect(existsSync(join(dir, early))).toBe(true);
  });

  test('removes nothing from an admitted folder that now leads elsewhere (review R4-04); the same folder unchanged prunes', async () => {
    const dir = createIsolatedTestDir('pmb-prune-destination');
    for (const name of names) place(dir, name);
    const admitted = admittedBackupDestination(dir);
    await expect(prunePremigrationBackups(dir, 3, undefined, later(), { ...admitted, resolved: `${admitted.resolved}-elsewhere` }))
      .rejects.toThrow(/now leads to .*nothing was removed/);
    expect(readdirSync(dir)).toHaveLength(2 * names.length);
    // Confusable negative: the folder as admitted.
    expect(await prunePremigrationBackups(dir, 3, undefined, later(), admitted)).toEqual(names.slice(0, 2));
  });

  test('never removes one written in the last day, which another process may rely on; an older one goes', async () => {
    const dir = createIsolatedTestDir('pmb-prune-recent');
    for (const name of names) place(dir, name);
    expect(await prunePremigrationBackups(dir)).toEqual([]);
    expect(readdirSync(dir).filter(name => name.startsWith('sams-premigration-') && !name.endsWith('.approval.json'))).toHaveLength(5);
    expect(await prunePremigrationBackups(dir, 3, undefined, later())).toEqual(names.slice(0, 2));
  });
});

test('a backup refusal with a changed cause is shown again; an identical one is not (review D-11)', async () => {
  const events: Outage[] = [];
  const route = attachOutageRoute(`item-d-${Date.now()}`, { directory: 'project-d' }, async event => { events.push(event); }, false);
  cleanups.push(() => route.detach());
  route.refuseUnbackedMigration('not enough free space');
  route.refuseUnbackedMigration('not enough free space');
  route.refuseUnbackedMigration('permission denied');
  await Promise.resolve();
  expect(events.map(event => event.setupAction)).toEqual(['not enough free space', 'permission denied']);
  expect(events.every(event => event.selector === 'disabled:backup_failed')).toBe(true);
});

test('storedMigrationPlan: a stamped database below this build is an upgrade; none, or one at this build, is not', () => {
  const root = createIsolatedTestDir('pmb-plan');
  expect(storedMigrationPlan(join(root, 'absent.db'))).toBeNull();
  const current = join(root, 'current.db');
  const fresh = new Database(current); initializeProjectDatabase(fresh); fresh.close();
  expect(storedMigrationPlan(current)).toEqual({ kind: 'current' });
  expect(storedMigrationPlan(projectAt22('pmb-plan-22').dbPath)).toEqual({ kind: 'upgrade', step: { fromVersion: 22, toVersion: tip } });
});

test('a cross-project write refuses a target below this build, leaving it unmigrated; a current target opens', () => {
  const p = projectAt22('pmb-target');
  expect(() => openTargetDb(p.dbPath)).toThrow(/TARGET_UPGRADE_PENDING: Nothing was written\..*schema 22.*next time SAMS starts in that project/);
  const after = new Database(p.dbPath, { readonly: true }); cleanups.push(() => after.close());
  expect(stamps(after).at(-1)!.version).toBe(22);
  expect(after.query("SELECT 1 FROM pragma_table_xinfo('state_entries') WHERE name = 'links'").get()).toBeNull();
  expect(premigrationFiles(p.backups)).toEqual([]);

  const current = createIsolatedTestDir('pmb-target-current');
  mkdirSync(join(current, '.state'));
  const path = join(current, '.state', 'sams.db');
  const fresh = new Database(path); initializeProjectDatabase(fresh); fresh.close();
  const opened = openTargetDb(path);
  opened.close();
});

test('the operator CLI backs the database up beside it before migrating', () => {
  const p = projectAt22('pmb-cli');
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', resolve(import.meta.dir, '../../scripts/apply-migrations.ts'),
    '--database', p.dbPath, '--expected-project-id', 'item-d', '--expected-before-version', '22', '--expected-project-uuid', UUID],
  { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
  const out = result.stdout.toString();
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  const [name] = premigrationFiles(p.backups);
  expect(out).toContain(`pre-migration backup: ${join(p.backups, name!)}`);
  expect(out).toContain('result: applied');
  const db = new Database(p.dbPath, { readonly: true }); cleanups.push(() => db.close());
  expect(stamps(db)).toEqual(manifest);
});

