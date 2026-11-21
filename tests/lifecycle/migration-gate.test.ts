/**
 * Release item D, review round 3: the one migration gate (src/core/migration-gate.ts) and the fixes it carries.
 * Each case reproduces a reviewer finding against c259f876, with a confusable negative that must pass:
 * - blocker 1: a database with tables but no stamps is refused before any change, on every path, and no backup of it
 *   is approved (restore would refuse it);
 * - blocker 2: a migration needs the receipt of a backup of THIS file for THIS step, re-checked on the connection
 *   that migrates (a replaced database, one that arrived after admission, a vanished or altered backup are refused),
 *   and the `_dev-registry` provisioning passes the gate;
 * - blocker 3: a failed folder flush fails the backup, and folders created for it are flushed;
 * - the static check that every source caller of the runner passes the gate, and that the check can fail.
 * Restore's fixes (blocker 4): restore-schema-check.test.ts. Queue keying and prune protection:
 * premigration-backup.test.ts.
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { Glob } from 'bun';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { FEDERATION_DDL, ensureFederationProjectsShape, openTargetDb } from '../../src/core/federation.js';
import { assertMigrationAllowed, grantMigration } from '../../src/core/migration-gate.js';
import { initializePlugin, registerDevRegistryPseudoProject, shutdownPlugin } from '../../src/plugin/index.js';
import { performBackup, setDirectorySyncForTests } from '../../src/lifecycle/backup.js';
import { premigrationBackupConfig, receiptFor } from '../../src/lifecycle/premigration-backup.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const tip = getMigrationManifest().at(-1)!.version;
const S22 = resolve(import.meta.dir, '../upgrade/fixtures/pre-3.0.0-s22.db.br');
const STEP = { fromVersion: 22, toVersion: tip };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* keep the test's own failure */ } } });

/**
 * What a refusal must leave as it was: stamps, schema and every row of the unique tables. Not the file's bytes: SAMS's
 * ordinary connection setup (`PRAGMA optimize`, src/core/database.ts) refreshes SQLite's statistics on every open,
 * before any gate can run; that writes sqlite_stat* only, so those are left out.
 */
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

const highest = (path: string) => {
  const db = new Database(path, { readonly: true });
  try { return (db.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v; } finally { db.close(); }
};

/** A project folder holding the saved schema-22 database (made by SAMS at c5cb9206), and an isolated environment. */
function projectAt22(label: string, entry = 'gate:1') {
  const root = createIsolatedTestDir(label);
  const project = join(root, 'project');
  mkdirSync(join(project, '.state'), { recursive: true });
  writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false, file_include_patterns: [], debug: false }));
  const dbPath = join(project, '.state', 'sams.db');
  writeFileSync(dbPath, brotliDecompressSync(readFileSync(S22)));
  const db = new Database(dbPath);
  try {
    // In WAL mode, as every database SAMS has opened is: opening one changes no byte of it until something writes.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('${entry}', 'observation', 'A made-up entry.', 'agent')`);
  } finally { db.close(); }
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: join(root, 'home') };
  return { root, project, dbPath, environment, backups: join(project, '.state', 'backups') };
}
type Project = ReturnType<typeof projectAt22>;

/** The host's part, as setup does it: the pre-migration backup, then its receipt. Returns the backup's path. */
async function backUp(p: Project): Promise<string> {
  const db = new Database(p.dbPath);
  let backup;
  try { backup = await performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true, { premigration: STEP }); }
  finally { db.close(); }
  cleanups.push(grantMigration(receiptFor({ dbPath: p.dbPath, step: STEP }, backup!)));
  return backup!.path;
}

async function initialize(p: Project): Promise<{ error?: unknown }> {
  try {
    const state = initializePlugin({ projectPath: p.project, environment: p.environment, embeddingProvider: null });
    await shutdownPlugin(state);
    return {};
  } catch (error) { return { error }; }
}

describe('blocker 2: a migration needs a receipt for this file and this step, checked where it migrates', () => {
  test('the control: backed up, with its receipt, the database upgrades', async () => {
    const p = projectAt22('gate-control');
    await backUp(p);
    expect((await initialize(p)).error).toBeUndefined();
    expect(highest(p.dbPath)).toBe(tip);
  });

  test('a database put at the path with no backup taken for it (absent or current at admission) is refused, unchanged', async () => {
    const p = projectAt22('gate-no-receipt');
    const before = contents(p.dbPath);
    const { error } = await initialize(p);
    expect(String(error)).toMatch(/MIGRATION_NOT_BACKED_UP: SAMS did not upgrade .* from schema 22 to \d+: it was not backed up/);
    expect(contents(p.dbPath)).toBe(before);
  });

  test('a same-stamped database put in its place after the backup is refused, and left unchanged', async () => {
    const p = projectAt22('gate-replaced');
    await backUp(p);
    // Another schema-22 database, of the same project even, replaces the one backed up (the reviewer's repro: during
    // template registration). It does not carry the record the backup wrote into the original.
    const other = projectAt22('gate-replacement', 'other:1');
    writeFileSync(p.dbPath, readFileSync(other.dbPath));
    const before = contents(p.dbPath);
    const { error } = await initialize(p);
    expect(String(error)).toContain('the database at this path is not the one that was backed up');
    expect(contents(p.dbPath)).toBe(before);
  });

  test('a backup that is gone, or changed after it was verified, allows nothing', async () => {
    const gone = projectAt22('gate-backup-gone');
    unlinkSync(await backUp(gone));
    expect(String((await initialize(gone)).error)).toMatch(/its backup .* is gone/);
    expect(highest(gone.dbPath)).toBe(22);

    const changed = projectAt22('gate-backup-changed');
    appendFileSync(await backUp(changed), 'x');
    expect(String((await initialize(changed)).error)).toMatch(/its backup .* changed after it was verified/);
    expect(highest(changed.dbPath)).toBe(22);
  });

  test('a receipt for another step allows nothing', async () => {
    const p = projectAt22('gate-other-step');
    const path = await backUp(p);
    cleanups.push(grantMigration({ dbPath: p.dbPath, fromVersion: 21, toVersion: tip, backupPath: path, sizeBytes: 0 }));
    expect(String((await initialize(p)).error)).toContain('its backup is of schema 21, and it is now at schema 22');
    expect(highest(p.dbPath)).toBe(22);
  });

  test('the _dev-registry provisioning passes the gate: an existing one without identity is not upgraded unbacked', () => {
    const fed = new Database(':memory:'); cleanups.push(() => fed.close());
    fed.exec(FEDERATION_DDL); ensureFederationProjectsShape(fed);
    const workspace = createIsolatedTestDir('gate-registry');
    const registryDb = join(workspace, '_dev-registry', '.state', 'sams.db');
    mkdirSync(dirname(registryDb), { recursive: true });
    writeFileSync(registryDb, brotliDecompressSync(readFileSync(S22)));
    const db = new Database(registryDb);
    db.exec("DELETE FROM project_meta WHERE key IN ('project_uuid', 'project_id')"); db.close();
    registerDevRegistryPseudoProject(fed, workspace);
    expect(highest(registryDb)).toBe(22);
    expect(fed.query('SELECT COUNT(*) AS n FROM projects').get()).toEqual({ n: 0 });
    // Confusable negative: a workspace with no registry database gets a new one, at this build's schema.
    const fresh = createIsolatedTestDir('gate-registry-new');
    mkdirSync(join(fresh, '_dev-registry'));
    registerDevRegistryPseudoProject(fed, fresh);
    expect(highest(join(fresh, '_dev-registry', '.state', 'sams.db'))).toBe(tip);
  });
});

describe('blocker 1: tables without stamps are refused before any change, and never backed up', () => {
  function unstamped(label: string): Project {
    const p = projectAt22(label);
    const db = new Database(p.dbPath); db.exec('DROP TABLE schema_migrations'); db.close();
    return p;
  }

  test('activation refuses it, unchanged, even holding a receipt (the gate reads the database, not only the receipt)', async () => {
    const p = unstamped('gate-unstamped-init');
    const before = contents(p.dbPath);
    expect(String((await initialize(p)).error)).toContain('UNSTAMPED_SAMS_DATABASE');
    expect(contents(p.dbPath)).toBe(before);
  });

  test('a backup of it is not approved: the copy is one restore would refuse', async () => {
    const p = unstamped('gate-unstamped-backup');
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    await expect(performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true, { premigration: STEP }))
      .rejects.toThrow(/not one SAMS could restore \(this project database has no migration stamps/);
    expect(existsSync(p.backups) ? readdirSync(p.backups).filter(name => name.startsWith('sams-premigration-')) : []).toEqual([]);
  });

  test('a cross-project write refuses a target that lost its stamps, unchanged', () => {
    const target = unstamped('gate-unstamped-target');
    const before = contents(target.dbPath);
    expect(() => openTargetDb(target.dbPath)).toThrow(/UNSTAMPED_SAMS_DATABASE/);
    expect(contents(target.dbPath)).toBe(before);
  });

  test('the operator CLI refuses an emptied stamp table its preflight would pass (expected version 0), unchanged', () => {
    const p = projectAt22('gate-unstamped-cli');
    const db = new Database(p.dbPath);
    db.exec('DELETE FROM schema_migrations');
    const meta = (key: string) => (db.query('SELECT value FROM project_meta WHERE key = ?').get(key) as { value: string }).value;
    const id = meta('project_id'), uuid = meta('project_uuid');
    db.close();
    const before = contents(p.dbPath);
    const cli = Bun.spawnSync([process.execPath, '--no-env-file', 'run', resolve(import.meta.dir, '../../scripts/apply-migrations.ts'),
      '--database', p.dbPath, '--expected-project-id', id, '--expected-project-uuid', uuid, '--expected-before-version', '0'],
    { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr.toString()).toContain('UNSTAMPED_SAMS_DATABASE');
    expect(contents(p.dbPath)).toBe(before);
    expect(existsSync(p.backups) ? readdirSync(p.backups) : []).toEqual([]);
  });
});

describe('blocker 3: a backup whose folder entries may not survive a crash is not one an upgrade can use', () => {
  test('a failed folder flush fails the backup', async () => {
    const p = projectAt22('gate-flush-fail');
    setDirectorySyncForTests(() => { throw new Error('EIO'); });
    cleanups.push(() => setDirectorySyncForTests(null));
    const db = new Database(p.dbPath); cleanups.push(() => db.close());
    await expect(performBackup(db, 0, premigrationBackupConfig(null), p.project, false, true, { premigration: STEP }))
      .rejects.toThrow(/could not be flushed to disk \(EIO\)/);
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

describe('every source caller of the migration runner passes the gate', () => {
  const ROOT = resolve(import.meta.dir, '../..');
  const RUNNER = /\b(runMigrations|initializeProjectDatabase)\(/g;
  /**
   * Each runner call outside core/migrations.ts, whose own top-level function (or script top level) has not called
   * assertMigrationAllowed( before it. A top-level declaration starts a line with `function`, `export function` or
   * their async forms.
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
      if (!before.slice(start).includes('assertMigrationAllowed(')) found.push(`${file}:${line}`);
    }
    return found;
  }

  test('src and scripts: no ungated call', () => {
    const problems: string[] = [];
    for (const dir of ['src', 'scripts']) {
      for (const file of new Glob('**/*.ts').scanSync({ cwd: join(ROOT, dir) })) {
        const path = join(ROOT, dir, file);
        if (relative(ROOT, path).replace(/\\/g, '/') === 'src/core/migrations.ts') continue;
        problems.push(...ungated(readFileSync(path, 'utf8'), relative(ROOT, path)));
      }
    }
    expect(problems).toEqual([]);
  });

  test('the check finds an ungated call, and passes a gated one (calibration)', () => {
    expect(ungated('\nexport function open(db) {\n  runMigrations(db);\n}\n', 'x.ts')).toEqual(['x.ts:3']);
    expect(ungated('\nexport function open(db) {\n  assertMigrationAllowed(db, p);\n  runMigrations(db);\n}\n', 'x.ts')).toEqual([]);
    // A gate in an earlier function does not cover a later one.
    expect(ungated('\nfunction a(db) { assertMigrationAllowed(db, p); }\nfunction b(db) {\n  initializeProjectDatabase(db);\n}\n', 'x.ts'))
      .toEqual(['x.ts:4']);
  });

  test('assertMigrationAllowed on an in-memory database does not ask for a receipt (nothing on disk to protect)', () => {
    const db = new Database(':memory:'); cleanups.push(() => db.close());
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE state_entries (x)');
    db.query('INSERT INTO schema_migrations VALUES (1, ?)').run(getMigrationManifest()[0]!.name);
    expect(assertMigrationAllowed(db, ':memory:')).toMatchObject({ kind: 'upgrade' });
  });
});
