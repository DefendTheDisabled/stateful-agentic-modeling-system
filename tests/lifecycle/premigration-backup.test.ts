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
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { ENTRY_LINKS_MIGRATION_VERSION } from '../../src/core/entry-links-schema.js';
import { openTargetDb } from '../../src/core/federation.js';
import { enforceRotation, performBackup, setFreeSpaceProbeForTests } from '../../src/lifecycle/backup.js';
import type { BackupWorkerLike } from '../../src/lifecycle/backup-launcher.js';
import { backupBeforeMigration, migrationStepFrom, premigrationBackupConfig, prunePremigrationBackups }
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

/** A project database as a build without migration 23 leaves it, holding one entry. Returns its path, closed. */
function projectAt22(label: string): { project: string; dbPath: string; backups: string } {
  const project = createIsolatedTestDir(label);
  mkdirSync(join(project, '.state'), { recursive: true });
  const dbPath = join(project, '.state', 'sams.db');
  const db = new Database(dbPath);
  try {
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    for (const [key, value] of Object.entries({ project_id: 'item-d', project_name: 'item-d', project_uuid: UUID, entry_sequence: '1' })) {
      db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(key, value);
    }
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('item-d:1', 'observation', 'A made-up entry.', 'agent')`);
    db.exec(`DROP INDEX idx_entries_links_current; ALTER TABLE state_entries DROP COLUMN links;
      DELETE FROM schema_migrations WHERE version = ${ENTRY_LINKS_MIGRATION_VERSION};`);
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
    expect(name).toMatch(new RegExp(`^sams-premigration-\\d{8}T\\d{6}Z-v22-v${tip}\\.db\\.br$`));
    expect(result!.path).toBe(join(p.backups, name!));

    const plain = join(p.project, 'inspect.db');
    writeFileSync(plain, brotliDecompressSync(readFileSync(result!.path)));
    const copy = new Database(plain, { readonly: true }); cleanups.push(() => copy.close());
    expect(copy.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check).toBe('ok');
    expect(stamps(copy).at(-1)!.version).toBe(22);
    expect(copy.query("SELECT content FROM state_entries WHERE entry_id = 'item-d:1'").get()).toEqual({ content: 'A made-up entry.' });

    const meta = (key: string) => (db.query('SELECT value FROM project_meta WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
    expect(JSON.parse(meta('last_premigration_backup')!)).toMatchObject({ path: result!.path, from_version: 22, to_version: tip });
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
});

describe('backupBeforeMigration', () => {
  /** A Worker stand-in that finishes only when the test says so. */
  function controlledWorkers() {
    const started: Array<{ input: any; finish(): void }> = [];
    const factory = (): BackupWorkerLike => {
      const listeners: Record<string, Array<(event: any) => void>> = {};
      return {
        addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
        postMessage(input: any) {
          started.push({ input, finish() {
            for (const listener of listeners.message ?? []) listener({ data: { jobId: input.jobId, ok: true,
              project: { status: 'created', path: `${input.project.dbPath}.backup`, sizeBytes: 1 } } });
            for (const listener of listeners.close ?? []) listener({});
          } });
        },
        terminate() {}, unref() {},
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
    const first = backupBeforeMigration(request(a, factory));
    const joined = backupBeforeMigration(request(a, factory));
    const second = backupBeforeMigration(request(b, factory));
    expect(joined).toBe(first);
    await tick();
    expect(started.map(job => job.input.project.dbPath)).toEqual([a]); // b waits its turn
    expect(started[0]!.input.project.premigration).toEqual({ fromVersion: 22, toVersion: tip });
    started[0]!.finish();
    expect(await first).toEqual({ ok: true, path: `${a}.backup`, sizeBytes: 1 });
    await tick();
    expect(started.map(job => job.input.project.dbPath)).toEqual([a, b]);
    started[1]!.finish();
    expect(await second).toMatchObject({ ok: true });
  });

  test('a disposal while waiting ends the request without starting a job', async () => {
    const { started, factory } = controlledWorkers();
    const root = createIsolatedTestDir('pmb-dispose');
    const first = backupBeforeMigration(request(join(root, 'a', '.state', 'sams.db'), factory));
    const abort = new AbortController();
    const waiting = backupBeforeMigration({ ...request(join(root, 'b', '.state', 'sams.db'), factory), signal: abort.signal });
    abort.abort();
    await tick();
    started[0]!.finish();
    await first;
    expect(await waiting).toMatchObject({ ok: false, reason: expect.stringContaining('shutting down') });
    expect(started).toHaveLength(1);
  });
});

test('prunePremigrationBackups keeps the newest three and touches nothing else', async () => {
  const dir = createIsolatedTestDir('pmb-prune');
  const names = ['20260101T000000Z-v20-v21', '20260201T000000Z-v21-v22', '20260301T000000Z-v22-v23', '20260401T000000Z-v23-v24',
    '20260501T000000Z-v24-v25'].map(stem => `sams-premigration-${stem}.db.br`);
  for (const name of [...names, 'sams-backup-000001-20260101.db', 'notes.txt']) writeFileSync(join(dir, name), '');
  expect(await prunePremigrationBackups(dir)).toEqual(names.slice(0, 2));
  expect(readdirSync(dir).sort()).toEqual([...names.slice(2), 'notes.txt', 'sams-backup-000001-20260101.db'].sort());
});

test('migrationStepFrom: only a stamped database below this build is due', () => {
  expect(migrationStepFrom(undefined)).toBeNull();
  expect(migrationStepFrom(0)).toBeNull();
  expect(migrationStepFrom(tip)).toBeNull();
  expect(migrationStepFrom(22)).toEqual({ fromVersion: 22, toVersion: tip });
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

