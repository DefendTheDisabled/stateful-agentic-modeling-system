/**
 * Release item D, round 5: the backup-and-upgrade sequence (src/lifecycle/premigration-upgrade.ts) and the gate every
 * other writer passes (src/core/migration-gate.ts). Each case states a property from the round-4 review and pairs a
 * refusal with a confusable case that must go through:
 * - P2: the backup belongs to the database migrated — the same connection under SQLite's exclusive lock; a published
 *   backup changed or replaced before the migration is refused; a file put at the database's path is not the one
 *   upgraded, and is refused where it is opened;
 * - P1: a database SAMS must not migrate or write is refused on the very connection that would write, before any
 *   write-affecting pragma: activation, the `_dev-registry` provisioning, a cross-project target
 *   and the operator CLI;
 * - the exclusive fence (no other connection reads or writes during the copy and the migrations), its bounded wait,
 *   and a failed migration's outcome;
 * - a failed folder flush fails the backup (round 3, kept);
 * - the static check that every source caller of the runner classifies first, and that the check can fail.
 * The v2 host's composition (setup), the storage boundary and the round-4 witnesses on both tips: tests/upgrade.
 *
 * Author: Partner-Opus 2026-11-20, SAMS release item D.
 * Edited by: Partner-Opus 2026-11-20 — round 5: the sequence replaces round 3's receipts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { Glob } from 'bun';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { FEDERATION_DDL, ensureFederationProjectsShape, openTargetDb } from '../../src/core/federation.js';
import { assertNoUnbackedUpgrade } from '../../src/core/migration-gate.js';
import { initializePlugin, registerDevRegistryPseudoProject, shutdownPlugin } from '../../src/plugin/index.js';
import { admittedBackupDestination, performBackup, premigrationApprovalFor, readBackupLocation, recoveryIdentity, setDirectorySyncForTests, type BackupStep } from '../../src/lifecycle/backup.js';
import { premigrationBackupConfig } from '../../src/lifecycle/premigration-backup.js';
import { upgradeWithBackup, type UpgradeRequest } from '../../src/lifecycle/premigration-upgrade.js';
import { canonicalStoragePath } from '../../src/host/v2/project-roots.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { admittedSourceForTests } from '../fixtures/migration-receipt.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const tip = getMigrationManifest().at(-1)!.version;
const S22 = resolve(import.meta.dir, '../upgrade/fixtures/pre-3.0.0-s22.db.br');
const STEP = { fromVersion: 22, toVersion: tip };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* keep the test's own failure */ } } });

/** What a refusal must leave as it was: stamps, schema and every row of the unique tables. */
function contents(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const all = (sql: string) => db.query(sql).all();
    const tables = (all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name") as Array<{ name: string }>)
      .map(row => row.name);
    return JSON.stringify({
      schema: all("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"),
      rows: Object.fromEntries(['schema_migrations', 'state_entries', 'state_history', 'project_meta', 'retrieval_feedback']
        .filter(name => tables.includes(name)).map(name => [name, all(`SELECT * FROM ${name} ORDER BY rowid`)])),
    });
  } finally { db.close(); }
}
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function one<T = any>(path: string, sql: string): T {
  const db = new Database(path, { readonly: true });
  try { return db.query(sql).get() as T; } finally { db.close(); }
}
const highest = (path: string) => one<{ v: number }>(path, 'SELECT MAX(version) AS v FROM schema_migrations').v;
const entryOf = (path: string, id = 'gate:1') => one<{ content: string } | null>(path, `SELECT content FROM state_entries WHERE entry_id = '${id}'`)?.content;
const journalMode = (path: string) => one<{ journal_mode: string }>(path, 'PRAGMA journal_mode').journal_mode;

/** A project folder holding the saved schema-22 database (made by SAMS at bf2cd8d1), and an isolated environment. */
function projectAt22(label: string, content = 'value-a', journal: 'WAL' | 'DELETE' = 'WAL') {
  const root = createIsolatedTestDir(label);
  const project = join(root, 'project');
  mkdirSync(join(project, '.state'), { recursive: true });
  writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false, file_include_patterns: [], debug: false }));
  const dbPath = join(project, '.state', 'sams.db');
  writeFileSync(dbPath, brotliDecompressSync(readFileSync(S22)));
  const db = new Database(dbPath);
  try {
    db.exec(`PRAGMA journal_mode = ${journal}`);
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('gate:1', 'observation', '${content}', 'agent')`);
  } finally { db.close(); }
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: join(root, 'home') };
  return { root, project, dbPath, environment, backups: join(project, '.state', 'backups') };
}
type Project = ReturnType<typeof projectAt22>;
// Sorted: readdir's order is the filesystem's (alphabetical on NTFS, not on ext4; item D Linux follow-up).
const premigrationFiles = (p: Project) => existsSync(p.backups) ? readdirSync(p.backups).filter(name => name.startsWith('sams-premigration-')).sort() : [];

function sequence(p: Project, extra: Partial<UpgradeRequest> = {}, onStep?: (step: BackupStep) => void) {
  return upgradeWithBackup({ dbPath: p.dbPath, projectRoot: p.project, config: premigrationBackupConfig(null),
    vecAvailable: false, lockWaitMs: 500, ...extra, source: extra.source ?? admittedSourceForTests(p.dbPath) }, { onStep });
}

async function initialize(p: Project): Promise<{ error?: unknown }> {
  try {
    const state = initializePlugin({ projectPath: p.project, environment: p.environment, embeddingProvider: null });
    await shutdownPlugin(state);
    return {};
  } catch (error) { return { error }; }
}

/** The database inside a backup file, as bytes on disk (decompressed when it is a .db.br). */
function backupDatabase(p: Project, path: string): string {
  const plain = join(p.root, `inspect-${Math.random().toString(36).slice(2)}.db`);
  writeFileSync(plain, path.endsWith('.br') ? brotliDecompressSync(readFileSync(path)) : readFileSync(path));
  return plain;
}

describe('P2: the backup-and-upgrade sequence backs up and migrates the same file, on one locked connection', () => {
  test('the control: one verified backup of this database at 22, recorded with its digest; then the upgrade; a second run needs nothing', async () => {
    const p = projectAt22('seq-control');
    const outcome = await sequence(p);
    expect(outcome.status).toBe('upgraded');
    if (outcome.status !== 'upgraded') return;
    expect(outcome.step).toEqual(STEP);
    // The backup and, beside it, its approval (round 6): the one recovery point this upgrade offers.
    const name = outcome.backup.path.slice(p.backups.length + 1);
    expect(premigrationFiles(p)).toEqual([name, name + '.approval.json']);
    expect(digest(outcome.backup.path)).toBe(outcome.backup.sha256);
    // The project's record of its backup folder, written once the backup is approved (round 7, review S2).
    // Round 8 (review R7-01): with where the folder resolved and the project's UUID.
    expect(readBackupLocation(p.project)).toEqual({ folder: resolve(p.backups), current: true, resolved: canonicalStoragePath(p.backups), projectUuid: one<{ value: string }>(p.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value });
    const record = JSON.parse(one<{ value: string }>(p.dbPath, "SELECT value FROM project_meta WHERE key = 'last_premigration_backup'").value);
    expect(record).toMatchObject({ path: outcome.backup.path, from_version: 22, to_version: tip, sha256: outcome.backup.sha256 });
    const copy = backupDatabase(p, outcome.backup.path);
    expect(highest(copy)).toBe(22);
    expect(entryOf(copy)).toBe('value-a');
    expect(highest(p.dbPath)).toBe(tip);
    expect(entryOf(p.dbPath)).toBe('value-a');
    expect(outcome.foreignKeys).toBe(true);
    expect(await sequence(p)).toEqual({ status: 'not_needed', plan: 'current' });
    expect(premigrationFiles(p)).toHaveLength(2);
    // Then the ordinary start finds it current and opens it.
    expect((await initialize(p)).error).toBeUndefined();
  });

  test('no other connection reads or writes the database while the sequence copies and migrates it', async () => {
    const p = projectAt22('seq-fence');
    const seen: Record<string, string> = {};
    const probe = (step: BackupStep) => {
      const other = new Database(p.dbPath);
      try {
        other.exec('PRAGMA busy_timeout = 0');
        try { other.query('SELECT COUNT(*) FROM state_entries').get(); seen[`${step}:read`] = 'ok'; } catch (e) { seen[`${step}:read`] = String((e as { code?: string }).code); }
        try { other.exec("INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('late:1', 'observation', 'late', 'agent')"); seen[`${step}:write`] = 'ok'; }
        catch (e) { seen[`${step}:write`] = String((e as { code?: string }).code); }
      } finally { other.close(); }
    };
    const outcome = await sequence(p, {}, step => { if (step === 'after_vacuum_into' || step === 'after_backup_verified') probe(step); });
    expect(outcome.status).toBe('upgraded');
    for (const key of ['after_vacuum_into:read', 'after_vacuum_into:write', 'after_backup_verified:read', 'after_backup_verified:write']) {
      expect(seen[key]).toStartWith('SQLITE_BUSY');
    }
    // So the backup is the exact image the migration started from: nothing was written in between.
    expect(one<unknown>(p.dbPath, "SELECT COUNT(*) AS n FROM state_entries WHERE entry_id = 'late:1'")).toEqual({ n: 0 });
  });

  test('a database another connection keeps open is not backed up or upgraded: the sequence waits, then refuses unchanged', async () => {
    const p = projectAt22('seq-held');
    const peer = new Database(p.dbPath); cleanups.push(() => peer.close());
    peer.query('SELECT COUNT(*) FROM state_entries').get(); // WAL: holds the file until closed
    const before = digest(p.dbPath);
    const outcome = await sequence(p, { lockWaitMs: 300 });
    expect(outcome).toMatchObject({ status: 'refused', stage: 'lock', reason: expect.stringContaining('another program kept') });
    expect(premigrationFiles(p)).toEqual([]);
    peer.close();
    expect(digest(p.dbPath)).toBe(before);
    expect(highest(p.dbPath)).toBe(22);
    // Confusable negative: once it is closed, the same database is backed up and upgraded.
    expect((await sequence(p)).status).toBe('upgraded');
  });

  test('a same-size backup of another project written over the published file before the check: refused, not upgraded', async () => {
    const p = projectAt22('seq-foreign-a', 'value-a');
    const other = projectAt22('seq-foreign-b', 'value-b');
    const raw = { config: { ...premigrationBackupConfig(null), brotliMaxSize: 0 } };
    const wrongDb = new Database(other.dbPath);
    const wrong = await performBackup(wrongDb, 0, raw.config, other.project, false, true, { premigration: STEP }).finally(() => wrongDb.close());
    let published = '';
    const outcome = await sequence(p, raw, step => {
      if (step !== 'after_publish') return;
      published = join(p.backups, premigrationFiles(p)[0]!);
      expect(statSync(published).size).toBe(wrong!.sizeBytes); // the reviewer's case: same byte count
      copyFileSync(wrong!.path, published);
    });
    expect(outcome).toMatchObject({ status: 'backup_failed', reason: expect.stringContaining('does not hold the bytes that were checked') });
    expect(highest(p.dbPath)).toBe(22);
    expect(entryOf(p.dbPath)).toBe('value-a');
  });

  test('a file renamed over the published backup after its check: impossible while held (Windows) or refused (POSIX)', async () => {
    const p = projectAt22('seq-rename-over', 'value-a');
    const other = projectAt22('seq-rename-over-b', 'value-b');
    const raw = { ...premigrationBackupConfig(null), brotliMaxSize: 0 };
    const otherDb = new Database(other.dbPath);
    const wrong = await performBackup(otherDb, 0, raw, other.project, false, true, { premigration: STEP }).finally(() => otherDb.close());
    let renamed: boolean | undefined;
    const outcome = await sequence(p, { config: raw }, step => {
      if (step !== 'after_backup_verified') return;
      const published = join(p.backups, premigrationFiles(p)[0]!);
      try { renameSync(wrong!.path, published); renamed = true; } catch { renamed = false; }
    });
    if (renamed) {
      // POSIX: refused before any approval or migration. The held backup's checks (premigration-upgrade.ts HeldBackup)
      // say either that its name no longer leads to the held file ("was moved, removed or replaced before the upgrade
      // began", the name check, which runs first) or that its bytes are not the checked ones ("does not hold the bytes
      // that were checked before the upgrade began", the digest check). Item D Linux follow-up, round 2 (review S4):
      // only those two messages, both of which the source says.
      expect(outcome.status).toBe('backup_failed');
      if (outcome.status === 'backup_failed') {
        expect(outcome.reason).toMatch(/(was moved, removed or replaced|does not hold the bytes that were checked) before the upgrade began/);
      }
      expect(highest(p.dbPath)).toBe(22);
      expect(entryOf(p.dbPath)).toBe('value-a');
      expect(premigrationFiles(p).filter(name => name.endsWith('.approval.json'))).toEqual([]);
    } else {
      expect(process.platform).toBe('win32'); // the held descriptor blocks the replacement
      expect(outcome.status).toBe('upgraded');
      if (outcome.status === 'upgraded') expect(entryOf(backupDatabase(p, outcome.backup.path))).toBe('value-a');
    }
  });

  // Item D Linux follow-up (session 2's public-clone Linux gate, at ddf0cdfe): on POSIX the sequence's file can be
  // renamed while it is held and another put at its path. SQLite opened the WAL by that path, so before the fix the
  // sequence's writes went into a WAL left beside the newcomer and SQLite skipped its own checkpoint at close: the held
  // file stayed at 22 while "upgraded" was reported, and the newcomer, once opened, read those frames as its own.
  /** The bytes of the WAL and rollback journal at a database's path (0 when absent), read before anything opens it. */
  const sidecarBytes = (path: string) => ['-wal', '-journal'].map(suffix => existsSync(path + suffix) ? statSync(path + suffix).size : 0);

  test('a file put at the database\'s path during the backup is not upgraded or written, and nothing is approved', async () => {
    const p = projectAt22('seq-source-swap', 'value-a');
    const other = projectAt22('seq-source-swap-b', 'value-b');
    const aside = join(p.root, 'original-aside.db');
    const newcomer = digest(other.dbPath);
    let swapped: boolean | undefined;
    const outcome = await sequence(p, {}, step => {
      if (step !== 'after_vacuum_into') return;
      try { renameSync(p.dbPath, aside); copyFileSync(other.dbPath, p.dbPath); swapped = true; } catch { swapped = false; }
    });
    if (!swapped) {
      expect(process.platform).toBe('win32'); // an open database file cannot be renamed there
      expect(outcome.status).toBe('upgraded');
      if (outcome.status === 'upgraded') expect(entryOf(backupDatabase(p, outcome.backup.path))).toBe('value-a');
      return;
    }
    // POSIX: stopped before anything was approved or written; said as such, not "upgraded".
    expect(outcome).toMatchObject({ status: 'moved', applied: [], version: 22, backup: null });
    if (outcome.status === 'moved') expect(outcome.reason).toContain('was moved or replaced during its backup');
    // Nothing of the sequence is left at the path for the newcomer to read, and its bytes are its own.
    expect(sidecarBytes(p.dbPath)).toEqual([0, 0]);
    expect(digest(p.dbPath)).toBe(newcomer);
    expect(highest(p.dbPath)).toBe(22);
    expect(entryOf(p.dbPath)).toBe('value-b');
    // The file it held, now aside: still at 22 with its own data; the backup made of it is not approved.
    expect(highest(aside)).toBe(22);
    expect(entryOf(aside)).toBe('value-a');
    expect(premigrationFiles(p).filter(name => name.endsWith('.approval.json'))).toEqual([]);
    // The ordinary start refuses the newcomer (below this build's schema, no backed-up upgrade) and leaves it as it is.
    const before = digest(p.dbPath);
    expect(String((await initialize(p)).error)).toContain('MIGRATION_NOT_BACKED_UP');
    expect(digest(p.dbPath)).toBe(before);
  });

  test('a file put at the database\'s path after the migrations: the held file is upgraded and reported as moved; the newcomer is untouched', async () => {
    const p = projectAt22('seq-source-swap-late', 'value-a');
    const other = projectAt22('seq-source-swap-late-b', 'value-b');
    const aside = join(p.root, 'original-aside.db');
    const newcomer = digest(other.dbPath);
    let swapped: boolean | undefined;
    const outcome = await sequence(p, {}, step => {
      if (step !== 'after_migrations') return;
      try { renameSync(p.dbPath, aside); copyFileSync(other.dbPath, p.dbPath); swapped = true; } catch { swapped = false; }
    });
    if (!swapped) {
      expect(process.platform).toBe('win32');
      expect(outcome.status).toBe('upgraded');
      return;
    }
    expect(outcome.status).toBe('moved');
    if (outcome.status !== 'moved') return;
    expect(outcome.applied.length).toBeGreaterThan(0);
    expect(outcome.version).toBe(tip);
    expect(outcome.reason).toContain('was moved or replaced during its upgrade');
    // Its rollback stays approved: a backup of the held file at 22.
    expect(outcome.backup).not.toBeNull();
    expect(existsSync(outcome.backup!.path + '.approval.json')).toBe(true);
    expect(highest(backupDatabase(p, outcome.backup!.path))).toBe(22);
    // The migrations' changes were moved into the held file, wherever it now is, not left at the path.
    expect(sidecarBytes(p.dbPath)).toEqual([0, 0]);
    expect(digest(p.dbPath)).toBe(newcomer);
    expect(highest(p.dbPath)).toBe(22);
    expect(entryOf(p.dbPath)).toBe('value-b');
    expect(highest(aside)).toBe(tip);
    expect(entryOf(aside)).toBe('value-a');
    const before = digest(p.dbPath);
    expect(String((await initialize(p)).error)).toContain('MIGRATION_NOT_BACKED_UP');
    expect(digest(p.dbPath)).toBe(before);
  });

  test('a migration that fails after the backup: the outcome names the backup, which still holds the database as it was', async () => {
    const p = projectAt22('seq-migration-fails');
    // Migration 23 adds state_entries.links; a column of that name already there makes it fail.
    const db = new Database(p.dbPath); db.exec('ALTER TABLE state_entries ADD COLUMN links TEXT'); db.close();
    const outcome = await sequence(p);
    expect(outcome).toMatchObject({ status: 'migration_failed', step: STEP, applied: [], version: 22 });
    if (outcome.status !== 'migration_failed' || !outcome.backup) throw new Error('expected an approved backup');
    expect(outcome.reason).toContain('MIGRATION_FAILED');
    expect(digest(outcome.backup.path)).toBe(outcome.backup.sha256);
    expect(existsSync(outcome.backup.path + '.approval.json')).toBe(true); // a migration failure keeps the rollback
    expect(highest(backupDatabase(p, outcome.backup.path))).toBe(22);
    expect(highest(p.dbPath)).toBe(22);
  });

  test('a database already current, or new, is left to the ordinary start: no backup', async () => {
    const root = createIsolatedTestDir('seq-current');
    mkdirSync(join(root, '.state'));
    const path = join(root, '.state', 'sams.db');
    const fresh = new Database(path); initializeProjectDatabase(fresh); fresh.close();
    const outcome = await upgradeWithBackup({ dbPath: path, source: admittedSourceForTests(path), projectRoot: root, config: premigrationBackupConfig(null), vecAvailable: false });
    expect(outcome).toEqual({ status: 'not_needed', plan: 'current' });
    expect(existsSync(join(root, '.state', 'backups'))).toBe(false);
    const missing = await upgradeWithBackup({ dbPath: join(root, '.state', 'absent.db'), source: admittedSourceForTests(join(root, '.state', 'absent.db')), projectRoot: root, config: premigrationBackupConfig(null), vecAvailable: false });
    expect(missing).toMatchObject({ status: 'refused', stage: 'open' });
    expect(existsSync(join(root, '.state', 'absent.db'))).toBe(false);
  });

  test('a backup folder that no longer leads where it was admitted gets nothing written (review R4-04)', async () => {
    const p = projectAt22('seq-destination');
    const admitted = admittedBackupDestination(p.backups);
    const outcome = await sequence(p, { destination: { ...admitted, resolved: join(p.root, 'elsewhere').toLowerCase() } });
    expect(outcome).toMatchObject({ status: 'backup_failed', reason: expect.stringContaining('now leads to') });
    expect(existsSync(p.backups)).toBe(false);
    expect(highest(p.dbPath)).toBe(22);
    // Confusable negative: the folder as admitted.
    expect((await sequence(p, { destination: admitted })).status).toBe('upgraded');
  });
});

describe('P1: every other writer classifies the file on its own connection before any write-affecting pragma', () => {
  test('activation refuses an older database the sequence did not upgrade; not a byte changes, not even .state/.gitignore', async () => {
    const p = projectAt22('gate-older');
    const before = digest(p.dbPath);
    const { error } = await initialize(p);
    expect(String(error)).toMatch(/MIGRATION_NOT_BACKED_UP: SAMS did not upgrade .* from schema 22 to \d+\. SAMS upgrades a database only in the same step that backs it up/);
    expect(digest(p.dbPath)).toBe(before);
    expect(journalMode(p.dbPath)).toBe('wal');
    expect(existsSync(join(p.project, '.state', '.gitignore'))).toBe(false);
  });

  test('a newer database (a stamp beyond this build) is refused with the newer-database error, byte for byte unchanged', async () => {
    const p = projectAt22('gate-newer', 'value-a', 'DELETE');
    const up = new Database(p.dbPath);
    expect(initializeProjectDatabase(up).migrationResult.success).toBe(true);
    up.exec(`ALTER TABLE state_entries ADD COLUMN future_field TEXT; INSERT INTO schema_migrations (version, name) VALUES (${tip + 1}, 'fixture-newer');
      UPDATE state_entries SET embedding_status = 'in_progress' WHERE entry_id = 'gate:1'`);
    up.exec('PRAGMA journal_mode = DELETE'); up.close();
    const before = digest(p.dbPath);
    expect(String((await initialize(p)).error)).toContain('NEWER_SAMS_DATABASE');
    expect(digest(p.dbPath)).toBe(before);
    expect(journalMode(p.dbPath)).toBe('delete');
    expect(one<unknown>(p.dbPath, "SELECT embedding_status FROM state_entries WHERE entry_id = 'gate:1'")).toEqual({ embedding_status: 'in_progress' });
    expect(await sequence(p)).toMatchObject({ status: 'refused', stage: 'classify', code: 'NEWER_SAMS_DATABASE' });
  });

  test('a skipped slot or a foreign name is refused with the runner\'s slot diagnostic, unchanged; an unbroken prefix upgrades', async () => {
    const skipped = projectAt22('gate-skipped');
    const db = new Database(skipped.dbPath); db.exec('DELETE FROM schema_migrations WHERE version = 11'); db.close();
    const before = digest(skipped.dbPath);
    expect(String((await initialize(skipped)).error)).toMatch(/SAMS_SCHEMA_CONFLICT: .*11.*missing below version 22|SAMS_SCHEMA_CONFLICT: .*11/);
    expect(await sequence(skipped)).toMatchObject({ status: 'refused', stage: 'classify', code: 'SAMS_SCHEMA_CONFLICT' });
    expect(digest(skipped.dbPath)).toBe(before);

    const foreign = projectAt22('gate-foreign');
    const f = new Database(foreign.dbPath); f.exec("UPDATE schema_migrations SET name = 'cp093_c1_embedding_profiles' WHERE version = 16"); f.close();
    const message = String((await initialize(foreign)).error);
    expect(message).toContain('SAMS_SCHEMA_CONFLICT');
    expect(message).toContain('MIGRATION_SLOT_CONFLICT: schema version 16');
    expect(highest(foreign.dbPath)).toBe(22);
  });

  test('a cross-project target below this build is refused with its file untouched: journal mode and statistics too (R4-02)', () => {
    const p = projectAt22('gate-target-bytes', 'value-a', 'DELETE');
    const db = new Database(p.dbPath);
    db.exec("CREATE TABLE query_sample(id INTEGER PRIMARY KEY, k TEXT); CREATE INDEX query_sample_idx ON query_sample(k); INSERT INTO query_sample(k) VALUES ('one'),('two'),('two');");
    db.close();
    const before = digest(p.dbPath);
    expect(() => openTargetDb(p.dbPath)).toThrow(/TARGET_UPGRADE_PENDING/);
    expect(digest(p.dbPath)).toBe(before);
    expect(journalMode(p.dbPath)).toBe('delete');
    expect(one<unknown>(p.dbPath, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'")).toEqual({ n: 0 });
  });

  test('a cross-project target that is missing or empty is refused and never created; a current one opens', () => {
    const root = createIsolatedTestDir('gate-target-missing');
    mkdirSync(join(root, '.state'));
    const missing = join(root, '.state', 'sams.db');
    expect(() => openTargetDb(missing)).toThrow(/TARGET_DATABASE_MISSING/);
    expect(existsSync(missing)).toBe(false);
    writeFileSync(missing, '');
    expect(() => openTargetDb(missing)).toThrow(/TARGET_DATABASE_MISSING/);
    expect(statSync(missing).size).toBe(0);
    const newer = projectAt22('gate-target-newer');
    const n = new Database(newer.dbPath); n.exec(`INSERT INTO schema_migrations (version, name) VALUES (${tip + 1}, 'fixture-newer')`); n.close();
    expect(() => openTargetDb(newer.dbPath)).toThrow(/NEWER_SAMS_DATABASE/);
    const current = join(createIsolatedTestDir('gate-target-current'), 'sams.db');
    const fresh = new Database(current); initializeProjectDatabase(fresh); fresh.close();
    openTargetDb(current).close();
  });

  test('the _dev-registry provisioning: an existing one without identity is not upgraded unbacked; a new one is made', () => {
    const fed = new Database(':memory:'); cleanups.push(() => fed.close());
    fed.exec(FEDERATION_DDL); ensureFederationProjectsShape(fed);
    const workspace = createIsolatedTestDir('gate-registry');
    const registryDb = join(workspace, '_dev-registry', '.state', 'sams.db');
    mkdirSync(dirname(registryDb), { recursive: true });
    writeFileSync(registryDb, brotliDecompressSync(readFileSync(S22)));
    const db = new Database(registryDb);
    db.exec("DELETE FROM project_meta WHERE key IN ('project_uuid', 'project_id')"); db.close();
    const before = digest(registryDb);
    registerDevRegistryPseudoProject(fed, workspace);
    expect(digest(registryDb)).toBe(before);
    expect(fed.query('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 0 });
    // Confusable negative: a workspace with no registry database gets a new one, at this build's schema.
    const fresh = createIsolatedTestDir('gate-registry-new');
    mkdirSync(join(fresh, '_dev-registry'));
    registerDevRegistryPseudoProject(fed, fresh);
    expect(highest(join(fresh, '_dev-registry', '.state', 'sams.db'))).toBe(tip);
  });

  test('assertNoUnbackedUpgrade on an in-memory database lets it through (nothing on disk to protect)', () => {
    const db = new Database(':memory:'); cleanups.push(() => db.close());
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE state_entries (x)');
    db.query('INSERT INTO schema_migrations VALUES (1, ?)').run(getMigrationManifest()[0]!.name);
    expect(assertNoUnbackedUpgrade(db, ':memory:')).toMatchObject({ kind: 'upgrade' });
  });
});

describe('tables without stamps are refused before any change, and never backed up (round 3, kept)', () => {
  function unstamped(label: string): Project {
    const p = projectAt22(label);
    const db = new Database(p.dbPath); db.exec('DROP TABLE schema_migrations'); db.close();
    return p;
  }

  test('activation and the sequence refuse it, byte for byte unchanged', async () => {
    const p = unstamped('gate-unstamped-init');
    const before = digest(p.dbPath);
    expect(String((await initialize(p)).error)).toContain('UNSTAMPED_SAMS_DATABASE');
    expect(await sequence(p)).toMatchObject({ status: 'refused', stage: 'classify', code: 'UNSTAMPED_SAMS_DATABASE' });
    expect(digest(p.dbPath)).toBe(before);
    expect(premigrationFiles(p)).toEqual([]);
  });

  test('a backup of it is not approved: the copy is one restore would refuse', async () => {
    const p = unstamped('gate-unstamped-backup');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    await expect(performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true, { premigration: STEP }))
      .rejects.toThrow(/not one SAMS could restore \(this project database has no migration stamps/);
    expect(premigrationFiles(p)).toEqual([]);
  });

  test('a cross-project write refuses a target that lost its stamps, unchanged', () => {
    const target = unstamped('gate-unstamped-target');
    const before = digest(target.dbPath);
    expect(() => openTargetDb(target.dbPath)).toThrow(/UNSTAMPED_SAMS_DATABASE/);
    expect(digest(target.dbPath)).toBe(before);
  });

  test('the operator CLI refuses an emptied stamp table its preflight would pass (expected version 0), before any pragma', () => {
    const p = projectAt22('gate-unstamped-cli', 'value-a', 'DELETE');
    const db = new Database(p.dbPath);
    db.exec('DELETE FROM schema_migrations');
    const meta = (key: string) => (db.query('SELECT value FROM project_meta WHERE key = ?').get(key) as { value: string }).value;
    const id = meta('project_id'), uuid = meta('project_uuid');
    db.close();
    const before = digest(p.dbPath);
    const cli = Bun.spawnSync([process.execPath, '--no-env-file', 'run', resolve(import.meta.dir, '../../scripts/apply-migrations.ts'),
      '--database', p.dbPath, '--expected-project-id', id, '--expected-project-uuid', uuid, '--expected-before-version', '0'],
    { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr.toString()).toContain('UNSTAMPED_SAMS_DATABASE');
    expect(digest(p.dbPath)).toBe(before);
    expect(journalMode(p.dbPath)).toBe('delete');
    expect(premigrationFiles(p)).toEqual([]);
  });
});

describe('a backup whose folder entries may not survive a crash is not one an upgrade can use (round 3, kept)', () => {
  test('a failed folder flush fails the backup, and the sequence upgrades nothing', async () => {
    const p = projectAt22('gate-flush-fail');
    setDirectorySyncForTests(() => { throw new Error('EIO'); });
    cleanups.push(() => setDirectorySyncForTests(null));
    expect(await sequence(p)).toMatchObject({ status: 'backup_failed', reason: expect.stringMatching(/could not be flushed to disk \(EIO\)/) });
    expect(highest(p.dbPath)).toBe(22);
    // Round 6 (review R5-01): the published file got no approval and no record, so nothing offers it for restore.
    expect(premigrationFiles(p).filter(name => name.endsWith('.approval.json'))).toEqual([]);
    expect(one<{ n: number }>(p.dbPath, "SELECT COUNT(*) AS n FROM project_meta WHERE key = 'last_premigration_backup'").n).toBe(0);
  });

  test('round 6: when only the approval\'s folder flush fails, its approval is removed and nothing is recorded or upgraded', async () => {
    const p = projectAt22('gate-flush-approval');
    let failed = 0;
    // The backup's own flushes pass; the one made once its approval is in the folder fails.
    setDirectorySyncForTests(dir => {
      if (existsSync(dir) && readdirSync(dir).some(name => name.endsWith('.approval.json'))) { failed++; throw new Error('EIO'); }
    });
    cleanups.push(() => setDirectorySyncForTests(null));
    expect(await sequence(p)).toMatchObject({ status: 'backup_failed', reason: expect.stringMatching(/approval .*could not be written/) });
    expect(failed).toBe(1);
    expect(premigrationFiles(p).filter(name => name.endsWith('.approval.json'))).toEqual([]);
    expect(one<{ n: number }>(p.dbPath, "SELECT COUNT(*) AS n FROM project_meta WHERE key = 'last_premigration_backup'").n).toBe(0);
    expect(highest(p.dbPath)).toBe(22);
  });

  test('confusable negative: a backup into new folders flushes the backup\'s folder and each new folder\'s parent', async () => {
    const p = projectAt22('gate-flush-parents');
    const flushed: string[] = [];
    setDirectorySyncForTests(dir => { flushed.push(resolve(dir)); });
    cleanups.push(() => setDirectorySyncForTests(null));
    const target = join(p.root, 'new-a', 'new-b');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    const backup = await performBackup(db, 0, premigrationBackupConfig(target), p.project, false, true, { premigration: STEP });
    const folder = dirname(backup!.path);
    expect(flushed).toEqual(expect.arrayContaining([folder, resolve(target), resolve(p.root, 'new-a'), resolve(p.root)]));
  });
});

describe('every source caller of the migration runner classifies the file first', () => {
  const ROOT = resolve(import.meta.dir, '../..');
  const RUNNER = /\b(runMigrations|initializeProjectDatabase|runProjectMigrations)\(/g;
  const GATES = ['assertNoUnbackedUpgrade(', 'migrationPlan('];
  /** The shared routine itself (its callers are checked) and the runner's own module. */
  const ROUTINES = new Set(['src/core/migrations.ts', 'src/core/project-migration.ts']);
  /**
   * Each runner call outside those, whose own top-level function (or script top level) has not classified the file
   * (`assertNoUnbackedUpgrade(` or `migrationPlan(`) before it. A top-level declaration starts a line with `function`,
   * `export function` or their async forms.
   */
  function ungated(source: string, file: string): string[] {
    const found: string[] = [];
    for (const match of source.matchAll(RUNNER)) {
      const before = source.slice(0, match.index);
      const start = Math.max(...['\nfunction ', '\nexport function ', '\nasync function ', '\nexport async function ']
        .map(token => before.lastIndexOf(token)), 0);
      const line = before.split('\n').length;
      if (/^\s*(\/\/|\*)/.test(source.slice(before.lastIndexOf('\n') + 1, match.index))) continue; // a comment
      if (/\bfunction\s+$/.test(before) || /import\s*\{[^}]*$/.test(before)) continue; // its definition or import
      if (!GATES.some(gate => before.slice(start).includes(gate))) found.push(`${file}:${line}`);
    }
    return found;
  }

  test('src and scripts: no ungated call', () => {
    const problems: string[] = [];
    for (const dir of ['src', 'scripts']) {
      for (const file of new Glob('**/*.ts').scanSync({ cwd: join(ROOT, dir) })) {
        const path = join(ROOT, dir, file);
        if (ROUTINES.has(relative(ROOT, path).replace(/\\/g, '/'))) continue;
        problems.push(...ungated(readFileSync(path, 'utf8'), relative(ROOT, path)));
      }
    }
    expect(problems).toEqual([]);
  });

  test('the check finds an ungated call, and passes a gated one (calibration)', () => {
    expect(ungated('\nexport function open(db) {\n  runMigrations(db);\n}\n', 'x.ts')).toEqual(['x.ts:3']);
    expect(ungated('\nexport function open(db) {\n  assertNoUnbackedUpgrade(db, p);\n  runMigrations(db);\n}\n', 'x.ts')).toEqual([]);
    expect(ungated('\nexport function open(db) {\n  runProjectMigrations(db, o);\n}\n', 'x.ts')).toEqual(['x.ts:3']);
    // A gate in an earlier function does not cover a later one.
    expect(ungated('\nfunction a(db) { migrationPlan(db); }\nfunction b(db) {\n  initializeProjectDatabase(db);\n}\n', 'x.ts'))
      .toEqual(['x.ts:4']);
  });
});

describe('one recovery-identity resolver (round 9, reviews R8-01, R8-02)', () => {
  const setUuid = (path: string, value: string | null) => {
    const db = new Database(path);
    try {
      db.exec("DELETE FROM project_meta WHERE key = 'project_uuid'");
      if (value !== null) db.query("INSERT INTO project_meta (key, value) VALUES ('project_uuid', ?)").run(value);
    } finally { db.close(); }
  };

  test('a live database governs; the record is used only when no database is at the path (round 10)', async () => {
    const p = projectAt22('identity-live');
    const outcome = await sequence(p);
    expect(outcome.status).toBe('upgraded');
    const own = one<{ value: string }>(p.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value;
    expect(recoveryIdentity(p.project, p.dbPath)).toMatchObject({ uuid: own, basis: p.dbPath, conflict: null,
      live: { state: 'readable', uuid: own }, recorded: { current: true, projectUuid: own } });
    // Another project's database in its place: its own UUID governs, and the disagreement is named.
    setUuid(p.dbPath, 'another-project-uuid');
    const replaced = recoveryIdentity(p.project, p.dbPath);
    expect(replaced.uuid).toBe('another-project-uuid');
    expect(replaced.conflict).toContain(own);
    // A readable database without a UUID is no identity, and the record is not adopted over it.
    setUuid(p.dbPath, null);
    const none = recoveryIdentity(p.project, p.dbPath);
    expect(none.uuid).toBeNull();
    expect(none.conflict).toContain(own);
    // Round 10 (review R9-03): readable without a project_meta table, and unreadable, are no identity either; the
    // record is not used in their place, and the disagreement is named. Only a path with nothing at it uses the record.
    const bare = new Database(p.dbPath);
    try { bare.exec('DROP TABLE project_meta'); } finally { bare.close(); }
    const noMeta = recoveryIdentity(p.project, p.dbPath);
    expect(noMeta).toMatchObject({ uuid: null, live: { state: 'readable', uuid: null, noMetadata: true } });
    expect(noMeta.conflict).toContain(own);
    writeFileSync(p.dbPath, 'not a database');
    const unreadable = recoveryIdentity(p.project, p.dbPath);
    expect(unreadable).toMatchObject({ uuid: null, live: { state: 'unreadable' } });
    expect(unreadable.conflict).toContain(own);
    renameSync(p.dbPath, p.dbPath + '.parked');
    expect(recoveryIdentity(p.project, p.dbPath)).toMatchObject({ uuid: own, conflict: null, live: { state: 'absent' } });
  });

  test('missing never equals missing: an approval without a UUID matches no project, and no project matches without one', async () => {
    const p = projectAt22('identity-null');
    const outcome = await sequence(p);
    if (outcome.status !== 'upgraded') throw new Error(JSON.stringify(outcome));
    const own = one<{ value: string }>(p.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value;
    expect(premigrationApprovalFor(outcome.backup.path, own)).toHaveProperty('approval');
    expect(premigrationApprovalFor(outcome.backup.path, null)).toHaveProperty('problem');
    expect(premigrationApprovalFor(outcome.backup.path, '')).toHaveProperty('problem');
    const approvalPath = outcome.backup.path + '.approval.json';
    const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
    writeFileSync(approvalPath, JSON.stringify({ ...approval, project_uuid: null }));
    expect(premigrationApprovalFor(outcome.backup.path, null)).toHaveProperty('problem');
    expect(premigrationApprovalFor(outcome.backup.path, own)).toHaveProperty('problem');
  });

  test('the sequence gives a database without a UUID one before its backup; the backup, approval and record carry it', async () => {
    const p = projectAt22('identity-assign');
    setUuid(p.dbPath, null);
    const outcome = await sequence(p, { newProjectUuid: 'chosen-by-the-host' });
    expect(outcome).toMatchObject({ status: 'upgraded', assignedProjectUuid: 'chosen-by-the-host' });
    if (outcome.status !== 'upgraded') return;
    expect(one<{ value: string }>(p.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value).toBe('chosen-by-the-host');
    expect(JSON.parse(readFileSync(outcome.backup.path + '.approval.json', 'utf8')).project_uuid).toBe('chosen-by-the-host');
    const copy = backupDatabase(p, outcome.backup.path);
    expect(one<{ value: string }>(copy, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value).toBe('chosen-by-the-host');
    expect(highest(copy)).toBe(22);
    expect(readBackupLocation(p.project)).toMatchObject({ projectUuid: 'chosen-by-the-host' });
    // Control: a database with its UUID keeps it, and nothing is reported as given.
    const kept = projectAt22('identity-kept');
    const before = one<{ value: string }>(kept.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value;
    const plain = await sequence(kept, { newProjectUuid: 'not-used' });
    expect(plain.status).toBe('upgraded');
    expect(plain).not.toHaveProperty('assignedProjectUuid');
    expect(one<{ value: string }>(kept.dbPath, "SELECT value FROM project_meta WHERE key = 'project_uuid'").value).toBe(before);
  });
});
