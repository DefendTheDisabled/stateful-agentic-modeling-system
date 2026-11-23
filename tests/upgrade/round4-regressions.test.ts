/**
 * Release item D, round 5: the round-4 review's reproduced defects as regression tests (review
 * `2026-11-20T22-30_review_sams-release-d-round4.md`; its witnesses, `audit-release-d-round4.test.ts`, are the source).
 * Each regression fails on the round-4 member (13422f36) and passes on round 5; each confusable control passes on
 * both. The file uses only surfaces both builds have (v2 setup through the test host, the restore and migration
 * scripts, openTargetDb, performBackup), so it runs unchanged against either.
 *
 * - R4-01: no upgrade runs after the recorded backup has been replaced by a same-size one of another project, and a
 *   replacement database carrying a copied record is not upgraded;
 * - R4-02: a newer database put at the path during setup is refused with the newer-database warning, its bytes
 *   unchanged; a cross-project target below this build is refused with its bytes, journal mode and statistics as
 *   they were;
 * - R4-03: a raw backup with a hot rollback journal is refused by --verify and --backup alike; two overlapping
 *   restores cannot install a different invocation's file;
 * - R4-04: a pre-migration backup is never written into a junction that leads outside the opted-in project roots.
 * The interruption control (process exit at template registration) is kept as an invariant both builds satisfy.
 *
 * Round 6 adds the round-5 review's witnesses (`2026-11-21T00-48_review_sams-release-d-round5.md`; source
 * `audit-release-d-round5.test.ts`, lines 96, 434, 402 and 299) at the end: each regression fails on the round-5 member
 * (51ceb054) and passes on round 6, each control on both. From round 6 the file also imports the backup-and-upgrade
 * sequence directly, so it runs against round 5 or later, no longer against 13422f36.
 *
 * Round 7 adds the round-6 review's witnesses (`2026-11-21T01-57_review_sams-release-d-round6.md`; source
 * `audit-release-d-round6.test.ts`, lines 226, 182, 276 and 257): each regression fails on the round-6 member
 * (7acd410b) and passes on round 7, each control on both.
 *
 * Round 8 adds the round-7 review's witnesses (`2026-11-21T02-30_review_sams-release-d-round7.md`; source
 * `audit-release-d-round7.test.ts`, lines 220 and 248) and a project-binding case: each regression fails on the
 * round-7 member (d3bdc8dd) and passes on round 8, each control on both.
 *
 * Round 9 adds the round-8 review's witnesses (`2026-11-21T03-05_review_sams-release-d-round8.md`; source
 * `audit-release-d-round8.test.ts`, lines 142, 165 and 212) and the v2-start case of R8-02: each regression fails on
 * the round-8 member (406cdb9c) and passes on round 9, each control on both.
 *
 * Round 10 adds the round-9 review's witnesses (`2026-11-21T03-45_review_sams-release-d-round9.md`; source
 * `audit-release-d-round9.test.ts`, lines 337, 385 and 422) and the other paths of the same class (a check on one file,
 * a change to another): the main connections and the periodic Worker (R9-01), a target replaced in place or put at an
 * absent path after the restore was decided (R9-02). Each regression fails on the round-9 member (9d564c7c) and passes
 * on round 10, each control on both. Direct calls of the sequence and the Worker body pass a source binding
 * (`bindSource`), which older members ignore.
 *
 * Round 11 adds the round-10 review's witnesses (`2026-11-21T04-40_review_sams-release-d-round10.md`; source
 * `audit-release-d-round10.test.ts`, lines 229, 268 and 295) and the journal-removal SHOULD: each regression fails on
 * the round-10 member (f602d590) and passes on round 11, each control on both.
 *
 * Round 12 adds the round-11 review's witnesses (`2026-11-21T05-55_review_sams-release-d-round11.md`; source
 * `audit-release-d-round11.test.ts`, lines 194, 234 and 265) and the undo-location SHOULD: each regression fails on the
 * round-11 member (270686d1) and passes on round 12, each control on both. The enumeration itself is enforced by
 * tests/static/release-d-bound-fs.test.ts.
 *
 * Round 13 adds the round-12 review's findings (`2026-11-21T07-00_review_sams-release-d-round12.md`; source-traced there,
 * reproduced here) and three of its SHOULDs: each regression fails on the round-12 member (ac627835) and passes on round
 * 13, each control on both. Tests restoring another project's file now name its folder with --backup-dir (an explicit
 * import): a default restore installs only this project's own backups (R12-01).
 *
 * Round 14 adds the round-13 verification's notes (review relay above, "Round 13 verification"; witness
 * `audit-release-d-round13-location.test.ts`, lines 11-48): R13-S1 (the backup reported and recorded where it is
 * after a .state alias is retired) and the R13-S2 wording. Each regression fails on the round-13 member (eada8869) and
 * passes on round 14, each control on both.
 *
 * Author: Partner-Opus 2026-11-20, SAMS release item D round 5; round 6 2026-11-21.
 */
import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { BoundDir, BoundFile, BoundFsError, samePath } from '../../src/core/bound-fs.js';
import { FinalizingDatabase } from '../../src/core/database.js';
import { openTargetDb } from '../../src/core/federation.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { setup } from '../fixtures/native-setup.js';
import { admittedBackupDestination, backupNamespace, performBackup, readBackupLocation, resolveBackupDir, sourceLocation,
  type SourceLocation } from '../../src/lifecycle/backup.js';
import { runBackupJob } from '../../src/lifecycle/backup-job.js';
import { premigrationBackupConfig } from '../../src/lifecycle/premigration-backup.js';
import * as premigrationBackupModule from '../../src/lifecycle/premigration-backup.js';
import { upgradeWithBackup } from '../../src/lifecycle/premigration-upgrade.js';
import { initializePlugin, shutdownPlugin } from '../../src/plugin/index.js';
import { checkBeforePublication } from '../../scripts/restore-steps.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { fakeHost } from '../host/v2/fake-host.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const checkout = resolve(import.meta.dir, '..', '..');
const restoreScript = join(checkout, 'scripts', 'restore-backup.ts');
const s22 = brotliDecompressSync(readFileSync(join(import.meta.dir, 'fixtures', 'pre-3.0.0-s22.db.br')));
const tip = getMigrationManifest().at(-1)!.version;
const step = { fromVersion: 22, toVersion: tip };

function sql(path: string, statement: string) {
  const db = new Database(path);
  try { db.exec(statement); } finally { db.close(); }
}
function row<T>(path: string, statement: string): T {
  const db = new Database(path, { readonly: true });
  try {
    const q = db.prepare(statement);
    try { return q.get() as T; } finally { q.finalize(); }
  } finally { db.close(); }
}
const version = (path: string) => row<{ v: number }>(path, 'SELECT MAX(version) AS v FROM schema_migrations').v;
const entry = (path: string) => row<{ content: string }>(path, "SELECT content FROM state_entries WHERE entry_id='audit:1'").content;
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const uuid = (id: string) => `3456abcd-33aa-44aa-55aa-66667777888${id}`;
/**
 * Round 10: the binding a caller admits a database by, read now (a direct call of the sequence or the Worker body
 * passes one, as the host and the CLI do); older members ignore the field.
 */
const bindSource = (path: string): SourceLocation => sourceLocation(path)!;
/**
 * Removes a directory link (a Windows junction, a POSIX symlink) or an empty folder. Item D Linux follow-up: on POSIX a
 * directory symlink is removed with unlink; rmdir fails on it with ENOTDIR (session 2's public-clone Linux gate).
 */
function removeLinkOrDir(path: string): void {
  if (process.platform !== 'win32' && lstatSync(path).isSymbolicLink()) unlinkSync(path);
  else rmdirSync(path);
}
const insert = (id: string, value: string) => `INSERT INTO state_entries(entry_id, type, title, content, actor_type) VALUES('${id}', 'observation', 'audit', '${value}', 'agent');`;

/** The round-4 witnesses' project: the saved schema-22 database in WAL mode, its own UUID and one entry. */
function project(label: string, id = 'a') {
  const root = createIsolatedTestDir(`r5-${label}-`);
  const directory = join(root, 'project');
  const stateDir = join(directory, '.state');
  const path = join(stateDir, 'sams.db');
  const backups = join(stateDir, 'backups');
  const xdg = join(root, 'xdg');
  const homeConfig = join(xdg, 'opencode', 'sams.json');
  const projectConfig = join(directory, 'sams.json');
  mkdirSync(backups, { recursive: true });
  mkdirSync(dirname(homeConfig), { recursive: true });
  const config = (extra: Record<string, unknown> = {}) => {
    const content = JSON.stringify({ federation_root: false, file_include_patterns: [], debug: false, backup_enabled: false, ...extra });
    writeFileSync(homeConfig, content);
    writeFileSync(projectConfig, content);
  };
  config();
  writeFileSync(path, s22);
  sql(path, `PRAGMA journal_mode=WAL; UPDATE project_meta SET value='${uuid(id)}' WHERE key='project_uuid'; ${insert('audit:1', `value-${id}`)}`);
  return { root, directory, stateDir, path, backups, config, environment: {
    ...buildCurrentIsolatedChildEnvironment(), HOME: root, XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: dirname(homeConfig),
  } };
}
type Project = ReturnType<typeof project>;

// The backups themselves; round 6 puts an approval beside each confirmed one, which this does not count.
const premigrationFiles = (dir: string) => existsSync(dir)
  ? readdirSync(dir).filter(name => name.startsWith('sams-premigration-') && !name.endsWith('.approval.json')) : [];

/** v2 setup through the test host; `atTemplates` runs where setup awaits template registration. */
async function start(p: Project, atTemplates?: () => void) {
  const h = fakeHost(p.directory);
  if (atTemplates) {
    const original = h.skill.transform;
    h.skill.transform = async editor => { atTemplates(); return original(editor); };
  }
  let opened = false;
  const cleanup = await setup(h, { environment: p.environment, embeddingProvider: null, observe() { opened = true; } });
  await cleanup();
  return { opened, selectors: h.rpcEvents.map(event => event.selector) };
}

/** Round 13: `explicit` names the backup folder with --backup-dir (an explicit import; a default restore installs only this project's own backups). */
function cli(p: Project, name: string, mode = '--backup', explicit = false) {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', restoreScript, '--project', p.directory, '--confirm-closed',
    ...(explicit ? ['--backup-dir', p.backups] : []), mode, name],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
  return { exit: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const recordedBackup = (p: Project) =>
  JSON.parse(row<{ value: string }>(p.path, "SELECT value FROM project_meta WHERE key='last_premigration_backup'").value).path as string;

// ─── R4-01 ──────────────────────────────────────────────────

test('R4-01 regression: no upgrade runs after the recorded backup is overwritten with a same-size one of another project', async () => {
  const a = project('w1-a'), b = project('w1-b', 'b');
  const raw = { ...premigrationBackupConfig(null), brotliMaxSize: 0 };
  const other = new Database(b.path);
  const foreign = await performBackup(other, 0, raw, b.directory, false, true, { premigration: step }).finally(() => other.close());
  let atSubstitution = -1;
  await start(a, () => {
    atSubstitution = version(a.path);
    const target = recordedBackup(a);
    const bytes = readFileSync(foreign!.path);
    const size = statSync(target).size;
    writeFileSync(target, size <= bytes.length ? bytes.subarray(0, size) : Buffer.concat([bytes, Buffer.alloc(size - bytes.length)]));
    expect(statSync(target).size).toBe(size);
  });
  expect(atSubstitution).not.toBe(-1);
  // Whatever was at the recorded backup's name when the upgrade ran held this project's database: the upgrade had
  // either already run (round 5: in the step that made and checked the backup) or does not run at all.
  expect(version(a.path)).toBe(atSubstitution);
});

test('R4-01 control: the ordinary upgrade keeps one verifiable backup of this project at 22', async () => {
  const a = project('w1-control');
  const { opened } = await start(a);
  expect(opened).toBe(true);
  expect(version(a.path)).toBe(tip);
  const [name] = premigrationFiles(a.backups);
  expect(name).toBeDefined();
  expect(cli(a, name!, '--verify').exit).toBe(0);
  expect(entry(a.path)).toBe('value-a');
});

test('R4-01 regression: a database put at the path carrying a copy of the backup record is not upgraded', async () => {
  const a = project('w2-a'), b = project('w2-b', 'b');
  const replacement = join(a.root, 'replacement.db');
  let swapped = '';
  await start(a, () => {
    const record = row<{ value: string }>(a.path, "SELECT value FROM project_meta WHERE key='last_premigration_backup'").value;
    copyFileSync(b.path, replacement);
    sql(replacement, `INSERT OR REPLACE INTO project_meta(key, value) VALUES('last_premigration_backup', '${record.replace(/'/g, "''")}')`);
    writeFileSync(a.path, readFileSync(replacement));
    swapped = digest(a.path);
  });
  expect(swapped).not.toBe('');
  expect(version(a.path)).toBe(22);
  expect(entry(a.path)).toBe('value-b');
  expect(digest(a.path)).toBe(swapped);
});

test('R4-01 control: a current database put at the path is opened, not refused', async () => {
  const a = project('w2-control'), b = project('w2-control-b', 'b');
  const current = join(a.root, 'current.db');
  copyFileSync(b.path, current);
  const db = new Database(current);
  try { expect(initializeProjectDatabase(db).migrationResult.success).toBe(true); } finally { db.close(); }
  const { opened } = await start(a, () => { writeFileSync(a.path, readFileSync(current)); });
  expect(opened).toBe(true);
  expect(entry(a.path)).toBe('value-b');
});

// ─── R4-02 ──────────────────────────────────────────────────

function newerCopy(p: Project): string {
  const newer = join(p.root, 'newer.db');
  copyFileSync(p.path, newer);
  const db = new Database(newer);
  try { expect(initializeProjectDatabase(db).migrationResult.success).toBe(true); } finally { db.close(); }
  sql(newer, `ALTER TABLE state_entries ADD COLUMN future_field TEXT; INSERT INTO schema_migrations(version,name) VALUES(${tip + 1},'fixture-newer');
    UPDATE state_entries SET embedding_status='in_progress' WHERE entry_id='audit:1';`);
  expect(() => admitDatabase(newer)).toThrow('newer SAMS version');
  return newer;
}

test('R4-02 regression: a newer database put at the path during setup is refused with the newer-database warning, unchanged', async () => {
  const p = project('w4-late-newer');
  const newer = newerCopy(p);
  const before = readFileSync(newer);
  const { opened, selectors } = await start(p, () => { writeFileSync(p.path, readFileSync(newer)); });
  expect(opened).toBe(false);
  expect(selectors).toContain('disabled:newer_database');
  expect(readFileSync(p.path).equals(before)).toBe(true);
  expect(version(p.path)).toBe(tip + 1);
  expect(row<unknown>(p.path, "SELECT embedding_status FROM state_entries WHERE entry_id='audit:1'")).toEqual({ embedding_status: 'in_progress' });
});

test('R4-02 control: a newer database already at the path when setup starts is refused by admission on both builds', async () => {
  const p = project('w4-control');
  writeFileSync(p.path, readFileSync(newerCopy(p)));
  const before = readFileSync(p.path);
  const { opened, selectors } = await start(p);
  expect(opened).toBe(false);
  expect(selectors).toContain('disabled:newer_database');
  expect(readFileSync(p.path).equals(before)).toBe(true);
});

test('R4-02 regression: a cross-project target below this build is refused with its file untouched (journal mode, statistics)', () => {
  const p = project('w5-target');
  sql(p.path, "PRAGMA journal_mode=DELETE; CREATE TABLE query_sample(id INTEGER PRIMARY KEY, k TEXT); CREATE INDEX query_sample_idx ON query_sample(k); INSERT INTO query_sample(k) VALUES ('one'),('two'),('two');");
  const before = readFileSync(p.path);
  expect(() => openTargetDb(p.path)).toThrow('TARGET_UPGRADE_PENDING');
  expect(readFileSync(p.path).equals(before)).toBe(true);
  expect(row<unknown>(p.path, 'PRAGMA journal_mode')).toEqual({ journal_mode: 'delete' });
  expect(row<unknown>(p.path, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='sqlite_stat1'")).toEqual({ n: 0 });
});

test('R4-02 control: a current cross-project target opens', () => {
  const p = project('w5-control');
  const db = new Database(p.path);
  try { expect(initializeProjectDatabase(db).migrationResult.success).toBe(true); } finally { db.close(); }
  openTargetDb(p.path).close();
});

// ─── R4-03 ──────────────────────────────────────────────────

function journalSource(label: string) {
  const src = project(label, 'b');
  sql(src.path, `PRAGMA journal_mode=DELETE; CREATE TABLE journal_sample(id INTEGER PRIMARY KEY, content TEXT);
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100)
    INSERT INTO journal_sample SELECT i, 'committed----' || hex(zeroblob(4000)) FROM seq;`);
  return src;
}

test('R4-03 regression: a raw backup with a hot rollback journal is refused by --verify and --backup alike', () => {
  const p = project('w6-target'), src = journalSource('w6-source');
  const filename = 'raw-with-journal.db';
  const raw = join(p.backups, filename);
  const writer = new Database(src.path);
  try {
    writer.exec("PRAGMA cache_size=3; PRAGMA cache_spill=ON; BEGIN IMMEDIATE; UPDATE journal_sample SET content='uncommitted--' || substr(content,14);");
    copyFileSync(src.path, raw);
    copyFileSync(`${src.path}-journal`, `${raw}-journal`);
  } finally { writer.exec('ROLLBACK'); writer.close(); }
  const before = readFileSync(p.path);
  expect(cli(p, filename, '--verify').exit).not.toBe(0);
  expect(cli(p, filename).exit).not.toBe(0);
  expect(readFileSync(p.path).equals(before)).toBe(true);
  expect(row<unknown>(src.path, "SELECT count(*) AS n FROM journal_sample WHERE content LIKE 'uncommitted%'")).toEqual({ n: 0 });
});

test('R4-03 control: the same database copied while closed (no journal) verifies and restores on both builds', () => {
  const p = project('w6-control'), src = journalSource('w6-control-source');
  const filename = 'raw-standalone.db';
  copyFileSync(src.path, join(p.backups, filename));
  // Round 13: another project's file, so an explicit import (--backup-dir); a default restore refuses it (R12-01).
  expect(cli(p, filename, '--verify', true).exit).toBe(0);
  expect(cli(p, filename, '--backup', true).exit).toBe(0);
  expect(row<unknown>(p.path, "SELECT count(*) AS n FROM journal_sample WHERE content LIKE 'committed%'")).toEqual({ n: 100 });
});

test('R4-03 regression: of two overlapping restores, neither installs the other\'s file', async () => {
  const p = project('w7-parallel'), a = project('w7-source-a', 'b'), b = project('w7-source-b', 'c');
  const aName = 'restore-a.db', bName = 'restore-b.db';
  copyFileSync(a.path, join(p.backups, aName));
  sql(b.path, `INSERT INTO schema_migrations(version,name) VALUES(${tip + 1},'fixture-newer');`);
  copyFileSync(b.path, join(p.backups, bName));
  // Round 13: other projects' files, so explicit imports (--backup-dir); a default restore refuses them (R12-01).
  expect(cli(p, aName, '--verify', true).exit).toBe(0);
  expect(cli(p, bName, '--verify', true).exit).not.toBe(0);
  const runner = join(p.root, 'pause-restore.ts');
  writeFileSync(runner, `import { existsSync, writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const log = console.log.bind(console);
    console.log = (...args) => {
      log(...args);
      if (String(args[0]).startsWith(process.env.AUDIT_PAUSE)) {
        writeFileSync(process.env.AUDIT_READY, 'ready');
        const deadline = Date.now() + 10000;
        while (!existsSync(process.env.AUDIT_GO)) {
          if (Date.now() > deadline) throw new Error('audit child rendezvous expired');
          Bun.sleepSync(10);
        }
      }
    };
    const [script] = process.argv.splice(2, 1);
    await import(pathToFileURL(script).href);`);
  const spawn = (name: string, pause: string) => {
    const ready = join(p.root, `${name}.ready`), go = join(p.root, `${name}.go`);
    const child = Bun.spawn([process.execPath, '--no-env-file', runner, restoreScript, '--project', p.directory, '--confirm-closed',
      '--backup-dir', p.backups, '--backup', name],
      { env: { ...p.environment, AUDIT_PAUSE: pause, AUDIT_READY: ready, AUDIT_GO: go }, cwd: checkout, stdout: 'pipe', stderr: 'pipe' });
    return { child, ready, go, out: new Response(child.stdout).text(), err: new Response(child.stderr).text() };
  };
  /** Until the child reaches its pause point, or ends before it (a restore refused at once never reaches it). */
  const settle = async (r: ReturnType<typeof spawn>) => {
    for (let n = 0; !existsSync(r.ready) && n < 1000 && r.child.exitCode === null; n++) await Bun.sleep(10);
    return existsSync(r.ready) ? 'paused' : r.child.exitCode !== null ? 'ended' : 'stuck';
  };
  const first = spawn(aName, 'Step 2:');
  let second: ReturnType<typeof spawn> | undefined;
  try {
    expect(await settle(first)).toBe('paused'); // A has verified its staged file; it has not touched the live database.
    second = spawn(bName, 'Step 1:');
    expect(await settle(second)).not.toBe('stuck'); // B staged and paused (round 4), or was refused (round 5)
    writeFileSync(first.go, 'go');
    expect(await first.child.exited).toBe(0);
    // A installed the image it verified: A's database at 22, which this build opens.
    expect(entry(p.path)).toBe('value-b');
    expect(version(p.path)).toBe(22);
    expect(() => admitDatabase(p.path)).not.toThrow();
    writeFileSync(second.go, 'go');
    expect(await second.child.exited).not.toBe(0);
  } finally {
    writeFileSync(first.go, 'go');
    if (second) writeFileSync(second.go, 'go');
    await Promise.all([first.child.exited, second?.child.exited]);
  }
}, 30_000);

test('R4-03 control: the same restore run twice, one after the other, installs the chosen backup each time', () => {
  const p = project('w7-control'), a = project('w7-control-source', 'b');
  copyFileSync(a.path, join(p.backups, 'restore-a.db'));
  // Round 13: another project's file, so an explicit import (--backup-dir).
  expect(cli(p, 'restore-a.db', '--backup', true).exit).toBe(0);
  expect(cli(p, 'restore-a.db', '--backup', true).exit).toBe(0);
  expect(entry(p.path)).toBe('value-b');
});

// ─── R4-04 ──────────────────────────────────────────────────

function junctionedBackupFolder(p: Project, target: string) {
  const configured = join(p.directory, 'admitted-backups');
  mkdirSync(target, { recursive: true });
  mkdirSync(configured);
  const link = join(configured, backupNamespace(p.directory, uuid('a')));
  symlinkSync(target, link, 'junction');
  p.config({ backup_path: configured });
  return link;
}

test('R4-04 regression: no pre-migration backup is written through a junction to a folder outside the project roots', async () => {
  const p = project('w8-outside');
  const offRoot = join(p.root, 'excluded-sibling');
  const link = junctionedBackupFolder(p, offRoot);
  try {
    const { opened } = await start(p);
    expect(premigrationFiles(offRoot)).toEqual([]);
    expect(opened).toBe(false);
    expect(version(p.path)).toBe(22);
  } finally { removeLinkOrDir(link); }
});

test('R4-04 control: the same junction to a folder inside the project roots takes the backup and upgrades', async () => {
  const p = project('w8-inside');
  const inside = join(p.directory, 'inside-target');
  const link = junctionedBackupFolder(p, inside);
  try {
    const { opened } = await start(p);
    expect(opened).toBe(true);
    expect(premigrationFiles(inside)).toHaveLength(1);
    expect(version(p.path)).toBe(tip);
  } finally { removeLinkOrDir(link); }
});

// ─── Interruption (round 4's control, as an invariant) ──────

test('control: a process exit at template registration leaves a verifiable backup, the entry intact, and a restart completes', async () => {
  const p = project('w9-exit');
  const childPath = join(p.root, 'exits-at-templates.ts');
  const importUrl = (path: string) => JSON.stringify(pathToFileURL(join(checkout, path)).href);
  writeFileSync(childPath, `
    import { setup } from ${importUrl('src/host/v2/server.ts')};
    import { fakeHost } from ${importUrl('tests/host/v2/fake-host.ts')};
    const host = fakeHost(${JSON.stringify(p.directory)});
    host.skill.transform = async () => process.exit(17);
    await setup(host, { environment: process.env, embeddingProvider: null });
    process.exit(18);`);
  const first = Bun.spawnSync([process.execPath, '--no-env-file', childPath],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
  expect(first.exitCode).toBe(17);
  // Round 4 had not migrated yet (22); round 5 had (the upgrade runs in the step that makes the backup).
  expect([22, tip]).toContain(version(p.path));
  expect(entry(p.path)).toBe('value-a');
  const [name] = premigrationFiles(p.backups);
  expect(name).toBeDefined();
  expect(cli(p, name!, '--verify').exit).toBe(0);
  const { opened } = await start(p);
  expect(opened).toBe(true);
  expect(version(p.path)).toBe(tip);
  expect(entry(p.path)).toBe('value-a');
});

// ─── Round 6: the round-5 review's witnesses ───────────────

const rawConfig = () => ({ ...premigrationBackupConfig(null), brotliMaxSize: 0 });

/** A pre-migration backup of another project (raw), for its bytes: same schema, same size, other UUID and entry. */
async function foreignBackup(label: string): Promise<{ path: string; sizeBytes: number }> {
  const b = project(label, 'b');
  const db = new Database(b.path);
  try { return (await performBackup(db, 0, rawConfig(), b.directory, false, true, { premigration: step }))!; }
  finally { db.close(); }
}

function list(p: Project) {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', restoreScript, '--project', p.directory, '--list'],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
  const out = result.stdout.toString();
  // The table of backups offered for restore; round 6 names refused files after it, under "Not offered".
  return { exit: result.exitCode, offered: out.split('Not offered for restore')[0]!, out };
}

const record = (p: Project) =>
  row<{ value: string } | null>(p.path, "SELECT value FROM project_meta WHERE key='last_premigration_backup'");

test('R5-01 regression: a backup that fails the upgrade\'s check is neither recorded nor offered, verified or installed', async () => {
  const a = project('r6-a1');
  const wrong = await foreignBackup('r6-a1-b');
  let published = '';
  const outcome = await upgradeWithBackup({ dbPath: a.path, source: bindSource(a.path), projectRoot: a.directory, config: rawConfig(), vecAvailable: false }, {
    onStep(s) {
      if (s !== 'after_publish') return;
      published = join(a.backups, premigrationFiles(a.backups)[0]!);
      expect(statSync(published).size).toBe(wrong.sizeBytes);
      copyFileSync(wrong.path, published);
    },
  });
  expect(outcome.status).toBe('backup_failed');
  expect(version(a.path)).toBe(22);
  expect(entry(a.path)).toBe('value-a');
  expect(record(a)).toBeNull();
  const listing = list(a);
  expect(listing.exit).toBe(0);
  expect(listing.offered).not.toContain(basename(published));
  expect(cli(a, basename(published), '--verify').exit).not.toBe(0);
  expect(cli(a, basename(published)).exit).not.toBe(0);
  expect(entry(a.path)).toBe('value-a');
  expect(version(a.path)).toBe(22);
});

test('R5-01 regression: bytes rewritten in place after the check, size and times kept, stop the upgrade', async () => {
  const p = project('r6-mtime');
  const wrong = await foreignBackup('r6-mtime-b');
  const time = new Date('2026-11-19T07:20:00Z');
  let path = '', overwrote = false, failure = '';
  const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, config: rawConfig(), vecAvailable: false }, {
    onStep(s) {
      if (s === 'after_publish') {
        path = join(p.backups, premigrationFiles(p.backups)[0]!);
        expect(statSync(path).size).toBe(wrong.sizeBytes);
        utimesSync(path, time, time);
      }
      if (s === 'after_backup_verified') {
        try { writeFileSync(path, readFileSync(wrong.path), { flag: 'r+' }); utimesSync(path, time, time); overwrote = true; }
        catch (e) { failure = String((e as NodeJS.ErrnoException).code); }
      }
    },
  });
  if (!overwrote) {
    // A platform that refuses the write while the sequence holds the file: the checked bytes stay, and so may the upgrade.
    expect(failure).toMatch(/^(EPERM|EACCES|EBUSY)$/);
    expect(entry(path)).toBe('value-a');
    return;
  }
  expect(entry(path)).toBe('value-b');
  expect(outcome.status).toBe('backup_failed');
  expect(version(p.path)).toBe(22);
  expect(record(p)).toBeNull();
  expect(cli(p, basename(path)).exit).not.toBe(0);
  expect(entry(p.path)).toBe('value-a');
});

test('R5-01 regression: an approved backup changed later is refused by --verify and --backup; the live database is kept', async () => {
  const p = project('r6-later');
  const wrong = await foreignBackup('r6-later-b');
  const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, config: rawConfig(), vecAvailable: false });
  expect(outcome.status).toBe('upgraded');
  const path = join(p.backups, premigrationFiles(p.backups)[0]!);
  const { mtime } = statSync(path);
  writeFileSync(path, readFileSync(wrong.path), { flag: 'r+' });
  utimesSync(path, mtime, mtime);
  expect(entry(path)).toBe('value-b');
  expect(cli(p, basename(path), '--verify').exit).not.toBe(0);
  expect(cli(p, basename(path)).exit).not.toBe(0);
  expect(entry(p.path)).toBe('value-a');
  expect(version(p.path)).toBe(tip);
});

test('R5-01 regression (round 6 step): a backup changed during the migrations is withdrawn, not reported or restorable', async () => {
  const p = project('r6-during');
  const wrong = await foreignBackup('r6-during-b');
  let path = '';
  const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, config: rawConfig(), vecAvailable: false }, {
    onStep(s) {
      if (s === 'after_publish') path = join(p.backups, premigrationFiles(p.backups)[0]!);
      // A step round 6 adds; without it (round 5) nothing is changed here and the upgrade reports this backup.
      if ((s as string) === 'after_migrations') writeFileSync(path, readFileSync(wrong.path), { flag: 'r+' });
    },
  });
  expect(outcome.status as string).toBe('upgraded_without_backup');
  expect(version(p.path)).toBe(tip);
  expect(existsSync(path + '.approval.json')).toBe(false);
  expect(record(p)).toBeNull();
  expect(list(p).offered).not.toContain(basename(path));
  expect(cli(p, basename(path)).exit).not.toBe(0);
  expect(entry(p.path)).toBe('value-a');
});

test('R5-01 control: an untouched backup is listed, verifies and restores this project at 22 on both builds', async () => {
  const p = project('r6-control');
  const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, config: premigrationBackupConfig(null), vecAvailable: false });
  expect(outcome.status).toBe('upgraded');
  const [name] = premigrationFiles(p.backups);
  expect(name).toBeDefined();
  expect(list(p).offered).toContain(name!);
  expect(cli(p, name!, '--verify').exit).toBe(0);
  const restored = cli(p, name!);
  expect(restored.exit).toBe(0);
  expect(version(p.path)).toBe(22);
  expect(entry(p.path)).toBe('value-a');
});

test('R5-02 regression: a folder redirected after the copy is refused, and nothing in the new place is removed', async () => {
  const p = project('r6-drift');
  const outside = join(p.root, 'excluded');
  const parked = join(p.directory, 'admitted-original');
  mkdirSync(outside);
  const destination = admittedBackupDestination(p.backups);
  let outsideFile = '', moved = false;
  try {
    const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, vecAvailable: false,
      config: rawConfig(), destination }, {
      onStep(s) {
        if (s !== 'after_vacuum_into') return;
        const [name] = readdirSync(p.backups).filter(n => n.endsWith('.tmp'));
        expect(name).toBeDefined();
        renameSync(p.backups, parked);
        outsideFile = join(outside, name!);
        copyFileSync(join(parked, name!), outsideFile); // a folder rehome that copied the temp; the job never made this
        symlinkSync(outside, p.backups, 'junction');
        moved = true;
      },
    });
    expect(moved).toBe(true);
    expect(outcome.status).toBe('backup_failed');
    expect(existsSync(outsideFile)).toBe(true);
    expect(readdirSync(outside)).toEqual([basename(outsideFile)]);
    expect(readdirSync(parked).some(n => n.endsWith('.tmp'))).toBe(true);
    expect(version(p.path)).toBe(22);
  } finally { if (moved) removeLinkOrDir(p.backups); }
});

test('R5-02 control: with the folder left where it was admitted, the upgrade completes and leaves no temp behind', async () => {
  const p = project('r6-drift-control');
  const outcome = await upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, vecAvailable: false,
    config: rawConfig(), destination: admittedBackupDestination(p.backups) });
  expect(outcome.status).toBe('upgraded');
  expect(readdirSync(p.backups).filter(n => n.endsWith('.tmp'))).toEqual([]);
  expect(version(p.path)).toBe(tip);
});

function malformedCurrent(label: string): Project {
  const p = project(label);
  const db = new Database(p.path);
  try { expect(initializeProjectDatabase(db).migrationResult.success).toBe(true); } finally { db.close(); }
  sql(p.path, 'ALTER TABLE state_entries RENAME COLUMN executor_session_id TO source_session_id; PRAGMA journal_mode=DELETE;');
  expect(version(p.path)).toBe(tip);
  return p;
}

test('R5-S1 regression: a file stamped current but malformed is refused by local startup before its journal mode changes', async () => {
  const p = malformedCurrent('r6-shape');
  const before = readFileSync(p.path);
  let message = '';
  try {
    const state = initializePlugin({ projectPath: p.directory, environment: p.environment, embeddingProvider: null });
    await shutdownPlugin(state);
  } catch (err) { message = err instanceof Error ? err.message : String(err); }
  expect(message).toContain('Post-v10 state_entries schema invariant failed');
  expect(row<{ journal_mode: string }>(p.path, 'PRAGMA journal_mode').journal_mode).toBe('delete');
  expect(readFileSync(p.path).equals(before)).toBe(true);
  expect(entry(p.path)).toBe('value-a');
});

test('R5-S1 control: the cross-project opener refuses the same file unchanged on both builds', () => {
  const p = malformedCurrent('r6-shape-control');
  const before = readFileSync(p.path);
  expect(() => openTargetDb(p.path)).toThrow('TARGET_MIGRATION_FAILED');
  expect(readFileSync(p.path).equals(before)).toBe(true);
});
// ─── Round 7: the round-6 review's witnesses ───────────────

const DAY = 86_400_000;
const sidecar = (path: string) => path + '.approval.json';
const pm = (p: Project, onStep?: (s: string) => void, extra: Record<string, unknown> = {}) =>
  upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path), projectRoot: p.directory, config: rawConfig(), vecAvailable: false, ...extra },
    { onStep });

test('R6-01 regression: another project\'s image written into the checked temp is refused, never approved', async () => {
  const p = project('r7-temp');
  const wrong = await foreignBackup('r7-temp-b');
  let temp = '';
  const outcome = await pm(p, s => {
    if (s !== 'after_clean') return;
    temp = join(p.backups, readdirSync(p.backups).find(n => n.endsWith('.tmp'))!);
    expect(statSync(temp).size).toBe(wrong.sizeBytes);
    writeFileSync(temp, readFileSync(wrong.path), { flag: 'r+' }); // same file, same size, another image
  });
  expect(temp).not.toBe('');
  expect(outcome.status).toBe('backup_failed');
  expect(version(p.path)).toBe(22);
  expect(entry(p.path)).toBe('value-a');
  expect(readdirSync(p.backups).filter(n => n.endsWith('.approval.json'))).toEqual([]);
  expect(record(p)).toBeNull();
});

test('R6-01 regression (round 7 step): bytes changed between the copy\'s check and its second digest are refused', async () => {
  const p = project('r7-validate');
  const outcome = await pm(p, s => {
    // A step round 7 adds; without it (round 6) nothing is changed here and the upgrade approves the copy.
    if (s !== 'after_validate') return;
    const temp = join(p.backups, readdirSync(p.backups).find(n => n.endsWith('.tmp'))!);
    const bytes = readFileSync(temp);
    bytes[bytes.length - 1] ^= 0xff; // one byte of this same project's copy
    writeFileSync(temp, bytes, { flag: 'r+' });
  });
  expect(outcome.status).toBe('backup_failed');
  expect(version(p.path)).toBe(22);
  expect(readdirSync(p.backups).filter(n => n.endsWith('.approval.json'))).toEqual([]);
});

test('R6-01 control: an untouched copy is approved with the digest of the published image, which verifies', async () => {
  const p = project('r7-temp-control');
  const outcome = await pm(p);
  expect(outcome.status).toBe('upgraded');
  if (outcome.status !== 'upgraded') return;
  const approval = JSON.parse(readFileSync(sidecar(outcome.backup.path), 'utf8')) as { content_sha256: string; project_uuid: string };
  expect(approval.content_sha256).toBe(digest(outcome.backup.path));
  expect(approval.project_uuid).toBe(uuid('a'));
  expect(cli(p, basename(outcome.backup.path), '--verify').exit).toBe(0);
});

/** A genuine earlier recovery point, made five days ago, plus three pairs whose approval write was cut short. */
async function crowdedFolder(label: string, interrupted: boolean) {
  const p = project(label);
  const source = readFileSync(p.path);
  const today = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => today - 5 * DAY);
  let first;
  try { first = await pm(p); } finally { clock.mockRestore(); }
  if (first.status !== 'upgraded') throw new Error(JSON.stringify(first));
  const old = new Date(today - 2 * DAY);
  utimesSync(first.backup.path, old, old);
  const pairs: string[] = [];
  if (interrupted) for (const daysAgo of [4, 3, 2]) {
    const time = new Date(today - daysAgo * DAY).toISOString().replace(/[-:.]/g, '');
    const path = join(p.backups, `sams-premigration-${time}-v22-v${tip}-abcdef.db`);
    copyFileSync(first.backup.path, path);
    writeFileSync(sidecar(path), '', { flag: 'wx' }); // stopped after the approval was created, before its JSON
    utimesSync(path, old, old);
    pairs.push(path);
  }
  writeFileSync(p.path, source); // the same project's older database again, closed
  sql(p.path, "UPDATE state_entries SET content='value-new' WHERE entry_id='audit:1'");
  return { p, first: first.backup.path, pairs };
}

test('R6-02 regression: incomplete approvals do not cost a genuine earlier recovery point', async () => {
  const { p, first, pairs } = await crowdedFolder('r7-prune', true);
  const second = await pm(p);
  expect(second.status).toBe('upgraded');
  expect(existsSync(first)).toBe(true);
  expect(existsSync(sidecar(first))).toBe(true);
  for (const path of pairs) expect(existsSync(path)).toBe(true);
  expect(cli(p, basename(first), '--verify').exit).toBe(0);
  expect(list(p).out).toContain('Available backups (2 files)');
});

test('R6-02 control: with no incomplete approvals, an upgrade keeps the earlier recovery point on both builds', async () => {
  const { p, first } = await crowdedFolder('r7-prune-control', false);
  expect((await pm(p)).status).toBe('upgraded');
  expect(existsSync(first)).toBe(true);
  expect(cli(p, basename(first), '--verify').exit).toBe(0);
});

/** The operator CLI's call (no destination) into a junction to `inside`; returns the other project's four backups. */
async function archiveAndAlias(label: string) {
  const p = project(label), q = project(`${label}-archive`, 'b');
  const inside = join(p.directory, 'bound-backups');
  mkdirSync(inside);
  removeLinkOrDir(p.backups);
  symlinkSync(inside, p.backups, 'junction');
  const fixture = readFileSync(q.path);
  const originals: string[] = [];
  for (let n = 0; n < 4; n++) {
    if (n > 0) writeFileSync(q.path, fixture);
    const saved = await pm(q);
    if (saved.status !== 'upgraded') throw new Error(JSON.stringify(saved));
    originals.push(saved.backup.path);
  }
  const age = new Date(Date.now() - 2 * DAY);
  for (const path of originals) utimesSync(path, age, age);
  return { p, q, inside, originals };
}

test('R6-03 regression: an alias redirected after the last backup check never leads SAMS to delete another archive\'s backup', async () => {
  const { p, q, inside, originals } = await archiveAndAlias('r7-alias');
  let redirected = false, after = false;
  const original = FinalizingDatabase.prototype.prepare;
  const spy = spyOn(FinalizingDatabase.prototype, 'prepare').mockImplementation(function (this: FinalizingDatabase, text: string, ...rest: unknown[]) {
    if (this.filename === p.path && after && text === 'PRAGMA foreign_keys' && !redirected) {
      removeLinkOrDir(p.backups);
      symlinkSync(q.backups, p.backups, 'junction');
      redirected = true;
    }
    return (original as (...args: unknown[]) => ReturnType<typeof original>).call(this, text, ...rest);
  } as typeof original);
  try {
    const outcome = await pm(p, s => { if (s === 'after_migrations') after = true; });
    expect(redirected).toBe(true);
    expect(outcome.status).toBe('upgraded');
    for (const path of originals) { expect(existsSync(path)).toBe(true); expect(existsSync(sidecar(path))).toBe(true); }
    expect(premigrationFiles(inside)).toHaveLength(1);
  } finally { spy.mockRestore(); removeLinkOrDir(p.backups); }
}, 20_000);

test('R6-03 control: the same call with the alias left in place upgrades and touches no other archive on both builds', async () => {
  const { p, inside, originals } = await archiveAndAlias('r7-alias-control');
  try {
    expect((await pm(p)).status).toBe('upgraded');
    for (const path of originals) expect(existsSync(path)).toBe(true);
    expect(premigrationFiles(inside)).toHaveLength(1);
  } finally { removeLinkOrDir(p.backups); }
}, 20_000);

test('R6-S1 regression: an approval gone by the end of the upgrade is reported, and its record withdrawn', async () => {
  const p = project('r7-approval');
  let path = '';
  const parked = join(p.root, 'parked-approval.json');
  const outcome = await pm(p, s => {
    if ((s as string) !== 'after_migrations') return;
    path = join(p.backups, premigrationFiles(p.backups)[0]!);
    renameSync(sidecar(path), parked);
  });
  expect(path).not.toBe('');
  expect(outcome.status as string).toBe('upgraded_without_backup');
  expect(version(p.path)).toBe(tip);
  expect(record(p)).toBeNull();
  expect(list(p).offered).not.toContain(basename(path));
  expect(entry(p.path)).toBe('value-a');
});

test('R6-S1 control: with its approval in place the upgrade reports the backup and keeps its record on both builds', async () => {
  const p = project('r7-approval-control');
  const outcome = await pm(p);
  expect(outcome.status).toBe('upgraded');
  if (outcome.status !== 'upgraded') return;
  expect(existsSync(sidecar(outcome.backup.path))).toBe(true);
  expect(JSON.parse(record(p)!.value).path).toBe(outcome.backup.path);
});

// ─── Round 8: the round-7 review's witnesses ───────────────

/** The restore script for `p` with any arguments. */
function restoreCli(p: Project, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', restoreScript, '--project', p.directory, '--confirm-closed', ...args],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
  return { exit: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

async function upgraded(p: Project, extra: Record<string, unknown> = {}) {
  const outcome = await pm(p, undefined, extra);
  if (outcome.status !== 'upgraded') throw new Error(JSON.stringify(outcome));
  return outcome.backup;
}

/** Two upgraded projects; the first's backup folder is a junction to a folder inside it, which SAMS recorded. */
async function aliasedBackups(label: string) {
  const p = project(label), q = project(`${label}-other`, 'b');
  const inside = join(p.directory, 'bound-backups');
  mkdirSync(inside);
  removeLinkOrDir(p.backups);
  symlinkSync(inside, p.backups, 'junction');
  const own = await upgraded(p), other = await upgraded(q);
  expect(list(p).offered).toContain(basename(own.path));
  return { p, q, inside, own, other };
}

test('R7-01 regression: once the recorded backup folder\'s junction leads to another project, default recovery offers, verifies and installs none of its backups', async () => {
  const { p, q, own, other } = await aliasedBackups('r8-discovery');
  try {
    expect(cli(p, basename(own.path), '--verify').exit).toBe(0);
    removeLinkOrDir(p.backups);
    symlinkSync(q.backups, p.backups, 'junction'); // after the upgrade, nothing of SAMS running
    const before = digest(p.path);
    const listing = list(p);
    expect(listing.offered).not.toContain(basename(other.path));
    expect(cli(p, basename(other.path), '--verify').exit).not.toBe(0);
    const restored = cli(p, basename(other.path));
    expect(restored.exit).not.toBe(0);
    expect(restored.err).toContain('--backup-dir');
    expect(digest(p.path)).toBe(before);
    expect(version(p.path)).toBe(tip);
    expect(entry(p.path)).toBe('value-a');
  } finally { removeLinkOrDir(p.backups); }
}, 30_000);

test('R7-01 control: after the same re-point, naming the bound folder with --backup-dir verifies and restores this project\'s own backup on both builds', async () => {
  const { p, q, inside, own } = await aliasedBackups('r8-discovery-control');
  try {
    removeLinkOrDir(p.backups);
    symlinkSync(q.backups, p.backups, 'junction');
    expect(restoreCli(p, '--backup-dir', inside, '--verify', basename(own.path)).exit).toBe(0);
    expect(restoreCli(p, '--backup-dir', inside, '--backup', basename(own.path)).exit).toBe(0);
    expect(version(p.path)).toBe(22);
    expect(entry(p.path)).toBe('value-a');
  } finally { removeLinkOrDir(p.backups); }
}, 30_000);

test('R7-01 regression (project binding): another project\'s approved pair put in this project\'s own folder is not offered, verified or installed', async () => {
  const p = project('r8-pair'), q = project('r8-pair-other', 'b');
  const own = await upgraded(p), other = await upgraded(q);
  const moved = join(p.backups, basename(other.path));
  copyFileSync(other.path, moved);
  copyFileSync(sidecar(other.path), sidecar(moved)); // the pair as INSTALL says to move one: both files, both names
  const before = digest(p.path);
  const listing = list(p);
  expect(listing.offered).toContain(basename(own.path));
  expect(listing.offered).not.toContain(basename(moved));
  expect(cli(p, basename(moved), '--verify').exit).not.toBe(0);
  expect(cli(p, basename(moved)).exit).not.toBe(0);
  expect(digest(p.path)).toBe(before);
  expect(entry(p.path)).toBe('value-a');
}, 30_000);

test('R7-01 control: with the database gone, the project\'s own backup is still found, verified and restored on both builds', async () => {
  const p = project('r8-lost');
  const own = await upgraded(p);
  for (const suffix of ['', '-wal', '-shm']) { try { rmSync(p.path + suffix); } catch { /* absent */ } }
  expect(list(p).offered).toContain(basename(own.path));
  expect(cli(p, basename(own.path), '--verify').exit).toBe(0);
  expect(cli(p, basename(own.path)).exit).toBe(0);
  expect(version(p.path)).toBe(22);
  expect(entry(p.path)).toBe('value-a');
}, 30_000);

/** A project whose `.state` is a junction to a folder inside it, backing up to a configured folder (both admitted). */
function boundState(label: string) {
  const p = project(label);
  const physical = join(p.directory, 'bound-state');
  renameSync(p.stateDir, physical);
  symlinkSync(physical, p.stateDir, 'junction');
  const config = { ...rawConfig(), backupPath: join(p.directory, 'configured') };
  const destination = admittedBackupDestination(resolveBackupDir(config, p.directory, uuid('a')));
  return { p, physical, config, destination };
}

test('R7-02 regression: a backup never rewrites another project\'s backup-folder record through a re-pointed .state junction', async () => {
  const q = project('r8-locator-other', 'b');
  const qBackup = await upgraded(q, { config: { ...rawConfig(), backupPath: join(q.directory, 'configured') } });
  expect(cli(q, basename(qBackup.path), '--verify').exit).toBe(0);
  const qLocator = join(q.stateDir, 'backup-location.json'), qBefore = digest(qLocator);
  const { p, config, destination } = boundState('r8-locator');
  let redirected = false;
  try {
    const outcome = await pm(p, s => {
      if (s !== 'after_backup_verified') return;
      removeLinkOrDir(p.stateDir);
      symlinkSync(q.stateDir, p.stateDir, 'junction');
      redirected = true;
    }, { config, destination });
    expect(redirected).toBe(true);
    // Item D Linux follow-up: the path now leads to the other project's database, so the sequence stops before it
    // approves or migrates anything (it reported "upgraded" for its held file before).
    expect({ status: outcome.status, applied: 'applied' in outcome ? outcome.applied : null })
      .toEqual({ status: 'moved', applied: [] });
    expect(digest(qLocator)).toBe(qBefore);
    expect(readdirSync(q.stateDir).filter(n => n.startsWith('backup-location.json.'))).toEqual([]);
    expect(cli(q, basename(qBackup.path), '--verify').exit).toBe(0);
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R7-02 control (round 8): with .state left where it was, the record is written in this project\'s own folder, the other project\'s untouched, on both builds', async () => {
  const q = project('r8-locator-control-other', 'b');
  await upgraded(q);
  const qLocator = join(q.stateDir, 'backup-location.json'), qBefore = digest(qLocator);
  const { p, physical, config, destination } = boundState('r8-locator-control');
  try {
    const own = await upgraded(p, { config, destination });
    expect(readBackupLocation(p.directory)).toMatchObject({ folder: destination.dir, current: true });
    expect(existsSync(join(physical, 'backup-location.json'))).toBe(true);
    expect(digest(qLocator)).toBe(qBefore);
    expect(cli(p, basename(own.path), '--verify').exit).toBe(0);
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

// ─── Round 9: the round-8 review's witnesses ───────────────

const applyScript = join(checkout, 'scripts', 'apply-migrations.ts');
function applyCli(p: Project, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', applyScript, ...args],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  return { exit: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}
const liveUuid = (path: string) =>
  row<{ value: string } | null>(path, "SELECT value FROM project_meta WHERE key='project_uuid'")?.value ?? null;

/** Default recovery of `name` in all three modes, and whether the live database stayed as it was. */
function defaultRecovery(p: Project, name: string) {
  const before = digest(p.path);
  const listing = list(p);
  const verified = cli(p, name, '--verify');
  const restored = cli(p, name);
  return { offered: listing.offered.includes(name), verifies: verified.exit === 0, restores: restored.exit === 0,
    unchanged: digest(p.path) === before, err: restored.err };
}

test('R8-01 regression: SAMS\'s record of project A does not override a readable live database of project B', async () => {
  const p = project('r9-stale'), q = project('r9-stale-replacement', 'b');
  const own = await upgraded(p);
  await upgraded(q);
  expect(cli(p, basename(own.path), '--verify').exit).toBe(0);
  copyFileSync(q.path, p.path); // a closed database replaced; the record and the backup pair are left as they were
  expect(liveUuid(p.path)).toBe(uuid('b'));
  const outcome = defaultRecovery(p, basename(own.path));
  expect(outcome).toMatchObject({ offered: false, verifies: false, restores: false, unchanged: true });
  expect(outcome.err).toContain(uuid('a'));
  expect(outcome.err).toContain(uuid('b'));
  expect(entry(p.path)).toBe('value-b');
}, 30_000);

test('R8-01 control: with the live database moved aside, the record identifies the project and its own backup restores on both builds', async () => {
  const p = project('r9-stale-control');
  const own = await upgraded(p);
  renameSync(p.path, join(p.root, 'parked.db'));
  expect(list(p).offered).toContain(basename(own.path));
  expect(cli(p, basename(own.path), '--verify').exit).toBe(0);
  expect(cli(p, basename(own.path)).exit).toBe(0);
  expect(version(p.path)).toBe(22);
  expect(entry(p.path)).toBe('value-a');
}, 30_000);

/** A schema-22 project without a project UUID, upgraded through the operator CLI. */
function uuidLess(label: string, id: string) {
  const p = project(label, id);
  const projectId = `r9-no-uuid-${id}`;
  sql(p.path, `DELETE FROM project_meta WHERE key='project_uuid'; UPDATE project_meta SET value='${projectId}' WHERE key='project_id';`);
  const result = applyCli(p, '--database', p.path, '--expected-project-id', projectId, '--expected-before-version', '22',
    '--expect-project-uuid-absent');
  return { p, result };
}

test('R8-02 regression: two projects upgraded without a project UUID are not one project to a restore', async () => {
  const { p, result: a } = uuidLess('r9-no-uuid', 'a');
  const { p: q, result: b } = uuidLess('r9-no-uuid-other', 'b');
  expect(a).toMatchObject({ exit: 0, out: expect.stringContaining('result: applied') });
  expect(b.exit).toBe(0);
  // Each was given its own identity before its backup, which carries it.
  const pUuid = liveUuid(p.path), qUuid = liveUuid(q.path);
  expect(pUuid).not.toBeNull();
  expect(qUuid).not.toBeNull();
  expect(pUuid).not.toBe(qUuid);
  const own = premigrationFiles(p.backups)[0]!, foreign = premigrationFiles(q.backups)[0]!;
  expect(JSON.parse(readFileSync(sidecar(join(p.backups, own)), 'utf8')).project_uuid).toBe(pUuid);
  expect(cli(p, own, '--verify').exit).toBe(0);
  copyFileSync(join(q.backups, foreign), join(p.backups, foreign));
  copyFileSync(sidecar(join(q.backups, foreign)), sidecar(join(p.backups, foreign)));
  expect(defaultRecovery(p, foreign)).toMatchObject({ offered: false, verifies: false, restores: false, unchanged: true });
  expect(entry(p.path)).toBe('value-a');
}, 60_000);

test('R8-02 regression (v2 start): a database without a project UUID is given one before its backup, named in the admitted folder', async () => {
  const p = project('r9-no-uuid-v2');
  sql(p.path, "DELETE FROM project_meta WHERE key='project_uuid'");
  const shared = join(p.directory, 'configured');
  p.config({ backup_path: shared });
  await start(p);
  const given = liveUuid(p.path);
  expect(given).not.toBeNull();
  expect(version(p.path)).toBe(tip);
  const folder = join(shared, backupNamespace(p.directory, given));
  const [name] = premigrationFiles(folder);
  expect(name).toBeDefined();
  expect(JSON.parse(readFileSync(sidecar(join(folder, name!)), 'utf8')).project_uuid).toBe(given);
  expect(cli(p, name!, '--verify').exit).toBe(0);
}, 30_000);

test('R8-02 control: a project with its UUID, upgraded through the operator CLI, keeps it and its backup verifies on both builds', async () => {
  const p = project('r9-uuid-cli');
  const projectId = 'r9-uuid-cli';
  sql(p.path, `UPDATE project_meta SET value='${projectId}' WHERE key='project_id';`);
  const result = applyCli(p, '--database', p.path, '--expected-project-id', projectId, '--expected-before-version', '22',
    '--expected-project-uuid', uuid('a'));
  expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('result: applied') });
  expect(liveUuid(p.path)).toBe(uuid('a'));
  expect(cli(p, premigrationFiles(p.backups)[0]!, '--verify').exit).toBe(0);
}, 30_000);

/** The periodic backup Worker's body for `p`, current, backing up into the admitted configured folder. */
async function periodicBackup(label: string, redirectTo: string | null) {
  const { p, physical, config, destination } = boundState(label);
  await upgraded(p, { config, destination });
  let redirected = false;
  const original = Database.prototype.exec;
  const spy = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, statement: string, ...rest: unknown[]) {
    const result = (original as (...args: unknown[]) => ReturnType<typeof original>).call(this, statement, ...rest);
    if (redirectTo && this.filename === p.path && statement.startsWith('PRAGMA busy_timeout') && !redirected) {
      removeLinkOrDir(p.stateDir); // between the Worker's open and the backup
      symlinkSync(redirectTo, p.stateDir, 'junction');
      redirected = true;
    }
    return result;
  } as typeof original);
  try {
    const job = await runBackupJob({ jobId: `${label}-job`, protectedJobIds: [], config, project: {
      dbPath: p.path, projectRoot: p.directory, sessionIndex: 7, force: true, vecAvailable: false, destination,
      // Round 10: the binding the launching thread passes (its connections' file), taken before the job.
      source: bindSource(p.path),
    } });
    return { p, physical, job, redirected };
  } finally { spy.mockRestore(); }
}

test('R8-03 regression: the periodic Worker does not write another project\'s record when .state moves just after its open', async () => {
  const q = project('r9-periodic-other', 'b');
  const qBackup = await upgraded(q, { config: { ...rawConfig(), backupPath: join(q.directory, 'configured') } });
  const qLocator = join(q.stateDir, 'backup-location.json'), qBefore = digest(qLocator);
  const { p, job, redirected } = await periodicBackup('r9-periodic', q.stateDir);
  try {
    expect(redirected).toBe(true);
    // Round 9 copied A on the open connection and wrote no record; round 10 (review R9-01) writes nothing at all to a
    // file it cannot tell is the bound one. Either way B's record and files are untouched.
    if (job.project?.status === 'created') expect(entry(job.project!.path!)).toBe('value-a');
    else expect(job.project?.error).toContain('not the one this project');
    expect(digest(qLocator)).toBe(qBefore);
    expect(readdirSync(q.stateDir).filter(n => n.startsWith('backup-location.json.'))).toEqual([]);
    expect(cli(q, basename(qBackup.path), '--verify').exit).toBe(0);
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R8-03 control: the same periodic backup with .state left in place records this project\'s folder, on both builds', async () => {
  const q = project('r9-periodic-control-other', 'b');
  await upgraded(q);
  const qLocator = join(q.stateDir, 'backup-location.json'), qBefore = digest(qLocator);
  const { p, physical, job } = await periodicBackup('r9-periodic-control', null);
  try {
    expect(job.project?.status).toBe('created');
    expect(readBackupLocation(p.directory)).toMatchObject({ folder: dirname(job.project!.path!), current: true });
    expect(existsSync(join(physical, 'backup-location.json'))).toBe(true);
    expect(digest(qLocator)).toBe(qBefore);
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);
// ─── Round 10: the round-9 review's witnesses ──────────────

/** Two projects; the first's `.state` is a junction to its own `bound-state`, which `point` re-points. */
function aliasedState(label: string, otherId = 'b') {
  const p = project(label), q = project(`${label}-other`, otherId);
  const physical = join(p.directory, 'bound-state');
  renameSync(p.stateDir, physical);
  symlinkSync(physical, p.stateDir, 'junction');
  const point = (to: string) => { removeLinkOrDir(p.stateDir); symlinkSync(to, p.stateDir, 'junction'); };
  return { p, q, physical, point };
}

const recordsIn = (folder: string) => readdirSync(folder).filter(name => name.startsWith('backup-location.json'));

test('R9-01 regression: the v2 Worker does not identify, back up, migrate or record a database .state was re-pointed to after admission', async () => {
  const { p, q, physical, point } = aliasedState('r10-dispatch');
  // As the witness: neither has a project UUID (the host chooses the one to give), and the backup folder is configured
  // (admitted separately, and unchanged by the re-pointing).
  for (const [x, id] of [[p, 'r10-dispatch-a'], [q, 'r10-dispatch-b']] as const) {
    sql(x.path, `DELETE FROM project_meta WHERE key='project_uuid'; UPDATE project_meta SET value='${id}' WHERE key='project_id';`);
  }
  p.config({ backup_path: join(p.directory, 'configured') });
  const qBytes = digest(q.path);
  const original = Worker.prototype.postMessage;
  let displaced = false;
  const spy = spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message: unknown, ...rest: unknown[]) {
    const job = (message as { project?: { dbPath?: string; premigration?: unknown } } | null)?.project;
    if (job?.premigration && job.dbPath === p.path && !displaced) { point(q.stateDir); displaced = true; }
    return Reflect.apply(original, this, [message, ...rest]);
  });
  try {
    // .state goes back before late activation opens anything: only the Worker boundary is tested.
    const started = await start(p, () => { if (displaced) point(physical); });
    expect(displaced).toBe(true);
    const other = { stamp: version(q.path), uuid: row<{ value: string } | null>(q.path, "SELECT value FROM project_meta WHERE key='project_uuid'")?.value ?? null,
      marker: entry(q.path), records: recordsIn(q.stateDir), unchanged: digest(q.path) === qBytes };
    expect(other).toEqual({ stamp: 22, uuid: null, marker: 'value-b', records: [], unchanged: true });
    expect(started.opened).toBe(false);
  } finally { spy.mockRestore(); point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R9-01 control: the same start with .state left in place upgrades the project, gives it the UUID and records its folder', async () => {
  const { p, physical } = aliasedState('r10-dispatch-control');
  sql(p.path, "DELETE FROM project_meta WHERE key='project_uuid'");
  p.config({ backup_path: join(p.directory, 'configured') });
  try {
    const started = await start(p);
    expect(started.opened).toBe(true);
    expect(version(join(physical, 'sams.db'))).toBe(tip);
    expect(row<{ value: string } | null>(join(physical, 'sams.db'), "SELECT value FROM project_meta WHERE key='project_uuid'")?.value).toBeTruthy();
    expect(recordsIn(physical)).toEqual(['backup-location.json']);
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R9-01 regression (main connections): SAMS does not open a database .state was re-pointed to after admission', async () => {
  const { p, q, physical, point } = aliasedState('r10-main');
  await upgraded(p); await upgraded(q);
  const qBytes = digest(q.path);
  let moved = false;
  try {
    const started = await start(p, () => { point(q.stateDir); moved = true; });
    expect(moved).toBe(true);
    expect({ opened: started.opened, unchanged: digest(q.path) === qBytes, gitignore: existsSync(join(q.stateDir, '.gitignore')) })
      .toEqual({ opened: false, unchanged: true, gitignore: false });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R9-01 regression (periodic Worker): the Worker copies and writes only the database its project opened', async () => {
  // q is a copy of p's project (the same project UUID) in an unadmitted folder, so its backup folder name matches.
  const { p, q, physical, point } = aliasedState('r10-periodic', 'a');
  sql(q.path, "UPDATE state_entries SET content='value-copy' WHERE entry_id='audit:1'");
  const config = { ...rawConfig(), backupPath: join(p.directory, 'configured') };
  await upgraded(p, { config }); await upgraded(q);
  const bound = bindSource(p.path); // as this project's connections found it
  const destination = admittedBackupDestination(resolveBackupDir(config, p.directory, uuid('a')));
  const copiesBefore = readdirSync(destination.dir).filter(name => name.startsWith('sams-backup-'));
  point(q.stateDir);
  const qBytes = digest(q.path), qRecord = digest(join(q.stateDir, 'backup-location.json'));
  try {
    const job = await runBackupJob({ jobId: 'r10-periodic-job', protectedJobIds: [], config, project: {
      dbPath: p.path, projectRoot: p.directory, sessionIndex: 7, force: true, vecAvailable: false, destination, source: bound,
    } });
    const copies = readdirSync(destination.dir).filter(name => name.startsWith('sams-backup-'));
    expect({ status: job.project?.status, copies, unchanged: digest(q.path) === qBytes, records: recordsIn(q.stateDir),
      record: digest(join(q.stateDir, 'backup-location.json')) === qRecord })
      .toEqual({ status: 'failed', copies: copiesBefore, unchanged: true, records: ['backup-location.json'], record: true });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

/** A restore of `name` for `p` that runs `during` (script text) when it prints `boundary` (its restore plan). */
function restoreDuring(p: Project, name: string, during: string, boundary = 'Restore plan:') {
  const wrapper = join(p.root, `restore-during-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(wrapper, `
    const fs = require('node:fs');
    const original = console.log.bind(console);
    let reached = false;
    console.log = (...args) => {
      if (!reached && String(args[0]).includes(${JSON.stringify(boundary)})) { reached = true; ${during} }
      original(...args);
    };
    await import(${JSON.stringify(pathToFileURL(restoreScript).href)});`);
  const r = Bun.spawnSync([process.execPath, '--no-env-file', 'run', wrapper, '--project', p.directory, '--confirm-closed', '--backup', name],
    { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  return { exit: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const liveUuidOf = (path: string) => row<{ value: string } | null>(path, "SELECT value FROM project_meta WHERE key='project_uuid'")?.value ?? null;

test('R9-02 regression: a restore decided before another restore of the same target cannot then replace that restore\'s result', async () => {
  const p = project('r10-competing'), q = project('r10-competing-other', 'b');
  const own = await upgraded(p);
  await upgraded(q);
  const alternate = join(p.root, 'explicit-archive'), otherName = 'sams-backup-000001-20260101.db';
  mkdirSync(alternate);
  copyFileSync(q.path, join(alternate, otherName));
  const second = [process.execPath, '--no-env-file', restoreScript, '--project', p.directory, '--confirm-closed',
    '--backup-dir', alternate, '--backup', otherName];
  const r = restoreDuring(p, basename(own.path), `
    const run = Bun.spawnSync(${JSON.stringify(second)}, { stdout: 'pipe', stderr: 'pipe', timeout: 15000 });
    original('second restore exit=' + run.exitCode + ' ' + JSON.stringify(run.stderr.toString().slice(0, 400)));`);
  const secondLine = r.out.split('\n').find(line => line.startsWith('second restore exit=')) ?? '';
  const undo = readdirSync(p.backups).filter(name => name.startsWith('sams-pre-restore-')).sort().at(-1);
  expect({ secondRefused: !secondLine.startsWith('second restore exit=0'), reservedMessage: secondLine.includes('another restore of'),
    firstExit: r.exit, installed: entry(p.path), uuid: liveUuidOf(p.path), replaced: undo ? entry(join(p.backups, undo)) : null })
    .toEqual({ secondRefused: true, reservedMessage: true, firstExit: 0, installed: 'value-a', uuid: uuid('a'), replaced: 'value-a' });
}, 60_000);

test('R9-02 regression: a target rewritten in place after the restore was decided is refused on its live connection', async () => {
  const p = project('r10-inplace'), q = project('r10-inplace-other', 'b');
  const own = await upgraded(p);
  await upgraded(q);
  const r = restoreDuring(p, basename(own.path), `
    fs.writeFileSync(${JSON.stringify(p.path)}, fs.readFileSync(${JSON.stringify(q.path)}));
    original('rewritten in place');`);
  expect(r.out).toContain('rewritten in place');
  expect({ exit: r.exit, why: r.err.includes(`is now project ${uuid('b')}`), marker: entry(p.path), uuid: liveUuidOf(p.path) })
    .toEqual({ exit: 1, why: true, marker: 'value-b', uuid: uuid('b') });
}, 60_000);

test('R9-02 regression: a database put at an absent target after the restore was decided is never replaced', async () => {
  const p = project('r10-appeared'), q = project('r10-appeared-other', 'b');
  const own = await upgraded(p);
  await upgraded(q);
  const parked = join(p.root, 'parked');
  mkdirSync(parked);
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(p.path + suffix)) renameSync(p.path + suffix, join(parked, 'sams.db' + suffix));
  const r = restoreDuring(p, basename(own.path), `
    fs.copyFileSync(${JSON.stringify(q.path)}, ${JSON.stringify(p.path)});
    original('put in place');`);
  expect(r.out).toContain('put in place');
  expect({ exit: r.exit, marker: entry(p.path), uuid: liveUuidOf(p.path) }).toEqual({ exit: 1, marker: 'value-b', uuid: uuid('b') });
}, 60_000);

test('R9-03 regression: a readable replacement without a project_meta table is not a missing database', async () => {
  const p = project('r10-metadata'), q = project('r10-metadata-other', 'b');
  const own = await upgraded(p);
  const locator = join(p.stateDir, 'backup-location.json'), retained = digest(locator);
  sql(q.path, 'DROP TABLE project_meta; PRAGMA journal_mode=DELETE');
  expect(row<{ quick_check: string }>(q.path, 'PRAGMA quick_check')).toEqual({ quick_check: 'ok' });
  copyFileSync(q.path, p.path);
  const before = digest(p.path);
  expect(digest(locator)).toBe(retained);
  const name = basename(own.path);
  const listed = restoreCli(p, '--list'), verified = restoreCli(p, '--verify', name), installed = restoreCli(p, '--backup', name);
  expect({
    offered: listed.exit === 0 && listed.out.split('Not offered for restore')[0]!.includes(name),
    verified: verified.exit === 0, installed: installed.exit === 0, marker: entry(p.path), unchanged: digest(p.path) === before,
    reservationLeft: existsSync(p.path + '.restore'),
  }).toEqual({ offered: false, verified: false, installed: false, marker: 'value-b', unchanged: true, reservationLeft: false });
}, 30_000);

// ─── Round 11: the round-10 review's witnesses ─────────────

/** v2 setup for `p` with `move` run once, just after the first `PRAGMA optimize` on a `sams.db` (the primary's last). */
async function startMovingAtOptimize(p: Project, move: (() => void) | null) {
  const host = fakeHost(p.directory);
  const original = Database.prototype.exec;
  let moved = false, walAfterMove = 0, opened = false;
  const spy = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, statement: string, ...rest: unknown[]) {
    if (moved && statement === 'PRAGMA journal_mode = WAL') walAfterMove++;
    const result = (original as (...args: unknown[]) => ReturnType<typeof original>).call(this, statement, ...rest);
    if (move && !moved && statement === 'PRAGMA optimize = 0x10002' && basename(this.filename) === 'sams.db') { move(); moved = true; }
    return result;
  } as typeof original);
  try {
    const cleanup = await setup(host, { environment: p.environment, embeddingProvider: null, observe() { opened = true; } });
    await cleanup();
  } finally { spy.mockRestore(); }
  const refusal = host.rpcEvents.find(event => event.selector === 'disabled:backup_failed')?.setupAction ?? '';
  return { moved, walAfterMove, opened, refusal };
}

test('R10-01 regression: no startup connection runs a write-capable pragma on a database .state was re-pointed to while SAMS opened', async () => {
  const { p, q, physical, point } = aliasedState('r11-aux');
  await upgraded(p);
  sql(q.path, 'PRAGMA journal_mode=DELETE');
  const qBytes = digest(q.path);
  try {
    const started = await startMovingAtOptimize(p, () => point(q.stateDir));
    expect(started.moved).toBe(true);
    const other = { mode: row<{ journal_mode: string }>(q.path, 'PRAGMA journal_mode').journal_mode, stamp: version(q.path),
      marker: entry(q.path), unchanged: digest(q.path) === qBytes, gitignore: existsSync(join(q.stateDir, '.gitignore')) };
    expect({ opened: started.opened, refused: started.refusal.includes('with all its connections'), walAfterMove: started.walAfterMove, other })
      .toEqual({ opened: false, refused: true, walAfterMove: 0, other: { mode: 'delete', stamp: 22, marker: 'value-b', unchanged: true, gitignore: false } });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R10-01 control: the same start with .state left in place opens all its connections; the other project is untouched on both builds', async () => {
  const { p, q, physical } = aliasedState('r11-aux-control');
  await upgraded(p);
  sql(q.path, 'PRAGMA journal_mode=DELETE');
  const qBytes = digest(q.path);
  try {
    const started = await startMovingAtOptimize(p, null);
    expect({ opened: started.opened, mode: row<{ journal_mode: string }>(q.path, 'PRAGMA journal_mode').journal_mode,
      unchanged: digest(q.path) === qBytes, own: existsSync(join(physical, '.gitignore')) })
      .toEqual({ opened: true, mode: 'delete', unchanged: true, own: true });
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

/** An upgraded project whose `.state/backups` is a junction to its own `original-backups`, and a second project. */
async function aliasedUndoFolder(label: string) {
  const p = project(label), q = project(`${label}-other`, 'b');
  const physical = join(p.directory, 'original-backups');
  renameSync(p.backups, physical);
  symlinkSync(physical, p.backups, 'junction');
  const own = await upgraded(p);
  expect(restoreCli(p, '--verify', basename(own.path)).exit).toBe(0);
  return { p, q, physical, own, qFiles: readdirSync(q.backups), qBytes: digest(q.path) };
}

test('R10-02 regression: a restore writes its undo copy in the backup folder it chose, not where a re-pointed junction leads', async () => {
  const { p, q, physical, own, qFiles, qBytes } = await aliasedUndoFolder('r11-undo');
  try {
    const r = restoreDuring(p, basename(own.path), `
      (process.platform !== 'win32' && fs.lstatSync(${JSON.stringify(p.backups)}).isSymbolicLink() ? fs.unlinkSync : fs.rmdirSync)(${JSON.stringify(p.backups)});
      fs.symlinkSync(${JSON.stringify(q.backups)}, ${JSON.stringify(p.backups)}, 'junction');
      original('backup folder re-pointed');`, 'Step 2:');
    expect(r.out).toContain('backup folder re-pointed');
    const undo = readdirSync(physical).filter(name => name.startsWith('sams-pre-restore-'));
    expect({ exit: r.exit, installed: entry(p.path), stamp: version(p.path), addedInOther: readdirSync(q.backups).filter(name => !qFiles.includes(name)),
      other: digest(q.path) === qBytes, undo: undo.length, undoHolds: undo.length === 1 ? entry(join(physical, undo[0]!)) : null })
      .toEqual({ exit: 0, installed: 'value-a', stamp: 22, addedInOther: [], other: true, undo: 1, undoHolds: 'value-a' });
  } finally { removeLinkOrDir(p.backups); }
}, 60_000);

test('R10-02 control: with the junction left in place, the restore writes its undo copy in the same folder on both builds', async () => {
  const { p, q, physical, own, qFiles } = await aliasedUndoFolder('r11-undo-control');
  try {
    const r = restoreCli(p, '--backup', basename(own.path));
    expect({ exit: r.exit, installed: entry(p.path), undo: readdirSync(physical).filter(name => name.startsWith('sams-pre-restore-')).length,
      addedInOther: readdirSync(q.backups).filter(name => !qFiles.includes(name)) })
      .toEqual({ exit: 0, installed: 'value-a', undo: 1, addedInOther: [] });
  } finally { removeLinkOrDir(p.backups); }
}, 60_000);

/** An upgraded project (backups in a configured folder) whose `.state` is a junction, and another with a leftover reservation. */
async function stagedNeighbour(label: string) {
  const { p, q, physical, point } = aliasedState(label);
  const own = await upgraded(p, { config: { ...rawConfig(), backupPath: join(p.directory, 'configured') } });
  const qStage = q.path + '.restore';
  mkdirSync(qStage);
  writeFileSync(join(qStage, 'keep.txt'), 'material from an interrupted restore of the other project');
  return { p, q, physical, point, own, qStage, liveA: digest(join(physical, 'sams.db')), liveB: digest(q.path) };
}

test('R10-03 regression: after .state is re-pointed, a restore stages nothing in the other project\'s leftover reservation', async () => {
  const { p, q, physical, point, own, qStage, liveA, liveB } = await stagedNeighbour('r11-stage');
  try {
    const r = restoreDuring(p, basename(own.path), `
      (process.platform !== 'win32' && fs.lstatSync(${JSON.stringify(p.stateDir)}).isSymbolicLink() ? fs.unlinkSync : fs.rmdirSync)(${JSON.stringify(p.stateDir)});
      fs.symlinkSync(${JSON.stringify(q.stateDir)}, ${JSON.stringify(p.stateDir)}, 'junction');
      original('state re-pointed');`);
    expect(r.out).toContain('state re-pointed');
    expect({ exit: r.exit, written: readdirSync(qStage).filter(name => name !== 'keep.txt'), a: digest(join(physical, 'sams.db')) === liveA,
      b: digest(q.path) === liveB, ownLeft: existsSync(join(physical, 'sams.db.restore')) })
      .toEqual({ exit: 1, written: [], a: true, b: true, ownLeft: false });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 60_000);

test('R10-03 control: with .state left in place, the same restore installs its backup and leaves the other reservation alone on both builds', async () => {
  const { p, physical, own, qStage } = await stagedNeighbour('r11-stage-control');
  try {
    const r = restoreCli(p, '--backup', basename(own.path));
    expect({ exit: r.exit, installed: entry(join(physical, 'sams.db')), stamp: version(join(physical, 'sams.db')), other: readdirSync(qStage) })
      .toEqual({ exit: 0, installed: 'value-a', stamp: 22, other: ['keep.txt'] });
  } finally { removeLinkOrDir(p.stateDir); }
}, 60_000);

test('R10 SHOULD regression: an inactive journal is removed only after the reservation is confirmed just before', () => {
  const root = createIsolatedTestDir('r11-journal-');
  const db = join(root, 'sams.db');
  writeFileSync(db, s22);
  writeFileSync(db + '-journal', Buffer.alloc(16)); // inactive: its first 8 bytes are zero
  const refused = checkBeforePublication(db, () => 'the reservation is no longer this restore\'s');
  expect({ ok: refused.ok, kept: existsSync(db + '-journal') }).toEqual({ ok: false, kept: true });
  // Confusable control: the same check confirmed removes the inactive journal (both builds, the old one ignoring it).
  expect({ ok: checkBeforePublication(db, () => null).ok, kept: existsSync(db + '-journal') }).toEqual({ ok: true, kept: false });
});

// ─── Round 12: the round-11 review's witnesses ─────────────

/** The old-style periodic name: a session counter and a date only, so two archives can naturally share it. */
const legacyName = 'sams-backup-000001-20260101.db';

/** An upgraded project whose `.state/backups` is a junction to `original-backups`, holding a closed legacy image of it. */
async function aliasedSource(label: string) {
  const p = project(label), q = project(`${label}-other`, 'b');
  const physical = join(p.directory, 'original-backups');
  renameSync(p.backups, physical);
  symlinkSync(physical, p.backups, 'junction');
  copyFileSync(p.path, join(physical, legacyName));
  copyFileSync(q.path, join(q.backups, legacyName));
  await upgraded(p);
  expect(restoreCli(p, '--verify', legacyName).exit).toBe(0);
  return { p, q, physical, qFiles: readdirSync(q.backups), qBytes: digest(q.path) };
}

test('R11-01 regression: a default restore installs the backup it selected, from the folder it chose, after that folder\'s alias moves', async () => {
  const { p, q, physical, qFiles, qBytes } = await aliasedSource('r12-source');
  try {
    const r = restoreDuring(p, legacyName, `
      (process.platform !== 'win32' && fs.lstatSync(${JSON.stringify(p.backups)}).isSymbolicLink() ? fs.unlinkSync : fs.rmdirSync)(${JSON.stringify(p.backups)});
      fs.symlinkSync(${JSON.stringify(q.backups)}, ${JSON.stringify(p.backups)}, 'junction');
      original('archive re-pointed');`);
    expect(r.out).toContain('archive re-pointed');
    // The safe outcomes the review names: A's own image from the folder chosen (this build), or a refusal leaving A.
    expect({ exit: r.exit, marker: entry(p.path), uuid: liveUuidOf(p.path), stamp: version(p.path), other: digest(q.path) === qBytes,
      addedInOther: readdirSync(q.backups).filter(name => !qFiles.includes(name)),
      undo: readdirSync(physical).filter(name => name.startsWith('sams-pre-restore-')).length })
      .toEqual({ exit: 0, marker: 'value-a', uuid: uuid('a'), stamp: 22, other: true, addedInOther: [], undo: 1 });
  } finally { removeLinkOrDir(p.backups); }
}, 60_000);

test('R11-01 control: with the alias left in place, the same default restore installs the same image on both builds', async () => {
  const { p, physical } = await aliasedSource('r12-source-control');
  try {
    const r = restoreCli(p, '--backup', legacyName);
    expect({ exit: r.exit, marker: entry(p.path), stamp: version(p.path),
      undo: readdirSync(physical).filter(name => name.startsWith('sams-pre-restore-')).length })
      .toEqual({ exit: 0, marker: 'value-a', stamp: 22, undo: 1 });
  } finally { removeLinkOrDir(p.backups); }
}, 60_000);

test('R11 SHOULD regression: a restore prints the physical folder its undo copy went to', async () => {
  const { p, physical } = await aliasedSource('r12-undo-place');
  try {
    const r = restoreCli(p, '--backup', legacyName);
    expect(r.exit).toBe(0);
    expect(r.out.toLowerCase()).toContain(`in ${physical.toLowerCase()}`);
  } finally { removeLinkOrDir(p.backups); }
}, 60_000);

/** A periodic backup job of `p` as the Worker runs it, bound and admitted as the host does. */
function periodicJob(p: Project, index: number, maxCount: number, onStep?: (step: string) => void) {
  return runBackupJob({ jobId: `r12-${index}`, config: { ...rawConfig(), enabled: true, maxCount }, protectedJobIds: [],
    project: { dbPath: p.path, projectRoot: p.directory, sessionIndex: index, force: true, vecAvailable: false,
      source: bindSource(p.path), destination: admittedBackupDestination(p.backups) }, federation: null }, { onStep });
}

test('R11-02 regression: rotation deletes nothing in another project\'s folder put at the admitted folder\'s name', async () => {
  const p = project('r12-rotation'), q = project('r12-rotation-other', 'b');
  await upgraded(p); await upgraded(q);
  const first = (await periodicJob(q, 21, 10)).project, second = (await periodicJob(q, 22, 10)).project;
  expect([first?.status, second?.status]).toEqual(['created', 'created']);
  const originals = readdirSync(q.backups).sort();
  const parked = join(p.directory, 'parked-archive');
  let moved = false;
  // After A published and recorded its success, before rotation lists anything: two ordinary renames.
  await periodicJob(p, 31, 1, step => {
    if (step !== 'after_metadata' || moved) return;
    renameSync(p.backups, parked);
    renameSync(q.backups, p.backups);
    moved = true;
  });
  expect(moved).toBe(true);
  const saved = readdirSync(parked).filter(name => name.startsWith('sams-backup-'));
  expect({ gone: originals.filter(name => !existsSync(join(p.backups, name))), saved: saved.length,
    holds: saved.length === 1 ? entry(join(parked, saved[0]!)) : null })
    .toEqual({ gone: [], saved: 1, holds: 'value-a' });
}, 60_000);

test('R11-02 control: rotation in the folder left in place removes only that project\'s own older periodic backup on both builds', async () => {
  const p = project('r12-rotation-control'), q = project('r12-rotation-control-other', 'b');
  await upgraded(p); await upgraded(q);
  expect((await periodicJob(p, 21, 10)).project?.status).toBe('created');
  const older = readdirSync(p.backups).filter(name => name.startsWith('sams-backup-'));
  const qFiles = readdirSync(q.backups).sort();
  expect((await periodicJob(p, 22, 1)).project?.status).toBe('created');
  const now = readdirSync(p.backups).filter(name => name.startsWith('sams-backup-'));
  expect({ olderGone: older.every(name => !now.includes(name)), kept: now.length, other: readdirSync(q.backups).sort() })
    .toEqual({ olderGone: true, kept: 1, other: qFiles });
}, 60_000);

test('R11-03 regression: a fresh start does not serve another project\'s .state put at the admitted empty folder\'s name', async () => {
  const p = project('r12-fresh'), q = project('r12-fresh-other', 'b');
  await upgraded(q);
  sql(q.path, 'PRAGMA journal_mode=DELETE');
  renameSync(p.stateDir, join(p.directory, 'held-original'));
  mkdirSync(p.stateDir); // a real, empty .state: admitted with no database in it
  const qBytes = digest(q.path);
  let moved = false;
  const started = await start(p, () => {
    if (moved) return;
    renameSync(p.stateDir, join(p.directory, 'empty-state'));
    renameSync(q.stateDir, p.stateDir);
    moved = true;
  });
  expect(moved).toBe(true);
  expect({ opened: started.opened, mode: row<{ journal_mode: string }>(p.path, 'PRAGMA journal_mode').journal_mode,
    stamp: version(p.path), marker: entry(p.path), uuid: liveUuidOf(p.path), unchanged: digest(p.path) === qBytes,
    gitignore: existsSync(join(p.stateDir, '.gitignore')) })
    .toEqual({ opened: false, mode: 'delete', stamp: tip, marker: 'value-b', uuid: uuid('b'), unchanged: true, gitignore: false });
}, 30_000);

test('R11-03 control: a fresh start in an empty .state, or with none, creates and serves the project\'s own database on both builds', async () => {
  for (const mode of ['empty', 'absent'] as const) {
    const p = project(`r12-fresh-control-${mode}`);
    rmSync(p.stateDir, { recursive: true, force: true });
    if (mode === 'empty') mkdirSync(p.stateDir);
    const started = await start(p);
    expect({ mode, opened: started.opened, stamp: version(p.path), gitignore: existsSync(join(p.stateDir, '.gitignore')) })
      .toEqual({ mode, opened: true, stamp: tip, gitignore: true });
  }
}, 60_000);

// ─── Round 13: the round-12 review's findings ──────────────

/** Two upgraded projects, each with a closed legacy-named image of itself in its own default backup folder. */
async function twoArchives(label: string) {
  const p = project(label), q = project(`${label}-other`, 'b');
  await upgraded(p); await upgraded(q);
  copyFileSync(p.path, join(p.backups, legacyName));
  copyFileSync(q.path, join(q.backups, legacyName));
  return { p, q, qBytes: digest(q.path) };
}

test('R12-01 regression: a default restore refuses another project\'s archive put at the recorded archive\'s name', async () => {
  const { p, q, qBytes } = await twoArchives('r13-archive');
  // A routine relocation, finished before the restore starts: A's archive moved aside, B's renamed into its place.
  renameSync(p.backups, join(p.directory, 'parked-archive'));
  renameSync(q.backups, p.backups);
  const before = digest(p.path);
  const r = restoreCli(p, '--backup', legacyName);
  expect({ exit: r.exit, why: r.err.includes(`is of project ${uuid('b')}`), named: r.err.includes('--backup-dir'),
    unchanged: digest(p.path) === before, marker: entry(p.path), uuid: liveUuidOf(p.path), other: digest(q.path) === qBytes })
    .toEqual({ exit: 1, why: true, named: true, unchanged: true, marker: 'value-a', uuid: uuid('a'), other: true });
}, 60_000);

test('R12-01 control: naming another project\'s archive with --backup-dir imports its image on both builds', async () => {
  const { p, q } = await twoArchives('r13-archive-control');
  const r = restoreCli(p, '--backup-dir', q.backups, '--backup', legacyName);
  expect({ exit: r.exit, marker: entry(p.path), uuid: liveUuidOf(p.path) }).toEqual({ exit: 0, marker: 'value-b', uuid: uuid('b') });
}, 60_000);

/** An upgraded project with a legacy image of itself without a project UUID (an old backup) in its default folder. */
async function uuidLessImage(label: string) {
  const p = project(label);
  await upgraded(p);
  const image = join(p.backups, legacyName);
  copyFileSync(p.path, image);
  sql(image, "DELETE FROM project_meta WHERE key='project_uuid'; UPDATE state_entries SET content='value-legacy' WHERE entry_id='audit:1'");
  return p;
}

test('R12-01 regression: a default restore does not install an image without a project UUID; it names --backup-dir', async () => {
  const p = await uuidLessImage('r13-legacy');
  const before = digest(p.path);
  const r = restoreCli(p, '--backup', legacyName);
  expect({ exit: r.exit, named: r.err.includes('--backup-dir'), why: r.err.includes('has no project UUID'), unchanged: digest(p.path) === before })
    .toEqual({ exit: 1, named: true, why: true, unchanged: true });
}, 60_000);

test('R12-01 control: the same image named with --backup-dir is an explicit import, installed on both builds', async () => {
  const p = await uuidLessImage('r13-legacy-control');
  const r = restoreCli(p, '--backup-dir', p.backups, '--backup', legacyName);
  expect({ exit: r.exit, marker: entry(p.path) }).toEqual({ exit: 0, marker: 'value-legacy' });
}, 60_000);

const undoFiles = (dir: string) => readdirSync(dir).filter(name => name.startsWith('sams-pre-restore-'));

test('R12-02 regression: a restore whose safety copy was removed after it was made does not replace the live database', async () => {
  const p = project('r13-undo-gone');
  const own = await upgraded(p);
  const r = restoreDuring(p, basename(own.path), `
    for (const name of fs.readdirSync(${JSON.stringify(p.backups)})) {
      if (name.startsWith('sams-pre-restore-')) fs.renameSync(${JSON.stringify(p.backups)} + '/' + name, ${JSON.stringify(p.root)} + '/moved-' + name);
    }
    original('safety copy moved away');`, 'Step 4:');
  expect(r.out).toContain('safety copy moved away');
  expect({ exit: r.exit, why: r.err.includes('safety copy'), stamp: version(p.path), marker: entry(p.path) })
    .toEqual({ exit: 1, why: true, stamp: tip, marker: 'value-a' });
}, 60_000);

test('R12-02 regression: a restore whose safety copy was replaced at its name before publication does not replace the live database', async () => {
  const p = project('r13-undo-replaced');
  const own = await upgraded(p);
  const r = restoreDuring(p, basename(own.path), `
    for (const name of fs.readdirSync(${JSON.stringify(p.backups)})) {
      if (!name.startsWith('sams-pre-restore-')) continue;
      const at = ${JSON.stringify(p.backups)} + '/' + name;
      fs.renameSync(at, ${JSON.stringify(p.root)} + '/moved-' + name);
      fs.writeFileSync(at, 'not the safety copy');
    }
    original('safety copy replaced');`, 'Step 5:');
  expect(r.out).toContain('safety copy replaced');
  expect({ exit: r.exit, why: r.err.includes('safety copy'), stamp: version(p.path), marker: entry(p.path) })
    .toEqual({ exit: 1, why: true, stamp: tip, marker: 'value-a' });
}, 60_000);

test('R12-02 control: left alone, the safety copy holds the outgoing database and the backup is installed on both builds', async () => {
  const p = project('r13-undo-control');
  const own = await upgraded(p);
  const r = restoreCli(p, '--backup', basename(own.path));
  const undo = undoFiles(p.backups);
  expect({ exit: r.exit, stamp: version(p.path), undo: undo.length, undoStamp: undo.length === 1 ? version(join(p.backups, undo[0]!)) : null })
    .toEqual({ exit: 0, stamp: 22, undo: 1, undoStamp: tip });
}, 60_000);

/**
 * Round 13 (R12-03): `held.hash()` of the published backup, wrapped so that, once `armed`, the first full re-read ends
 * with the backup renamed away and a same-size other file put at its name (the descriptor still reads the original).
 */
function swapAfterHash(armed: () => boolean) {
  const originalHold = BoundFile.prototype.hold;
  let swapped = '';
  const spy = spyOn(BoundFile.prototype, 'hold').mockImplementation(function (this: BoundFile) {
    const held = originalHold.call(this);
    const path = this.path;
    return { fd: held.fd, problem: () => held.problem(), close: () => held.close(), hash: () => {
      const result = held.hash();
      if (armed() && !swapped && path.includes('sams-premigration-')) {
        renameSync(path, `${path}.parked`);
        writeFileSync(path, Buffer.alloc(result.bytes, 0x41));
        swapped = path;
      }
      return result;
    } };
  });
  return { spy, swapped: () => swapped };
}

test('R12-03 regression: a backup renamed and replaced at its name during the last re-read is not reported as the rollback', async () => {
  const p = project('r13-receipt');
  let after = false;
  const swap = swapAfterHash(() => after);
  let outcome!: Awaited<ReturnType<typeof upgradeWithBackup>>;
  try { outcome = await pm(p, s => { if (s === 'after_migrations') after = true; }); } finally { swap.spy.mockRestore(); }
  const at = swap.swapped();
  expect(at).not.toBe('');
  expect({ status: outcome.status, approval: existsSync(sidecar(at)), stamp: version(p.path) })
    .toEqual({ status: 'upgraded_without_backup', approval: false, stamp: tip });
}, 30_000);

test('R12-03 control: with nothing swapped, the same upgrade reports its backup and keeps its approval on both builds', async () => {
  const p = project('r13-receipt-control');
  const swap = swapAfterHash(() => false);
  let outcome!: Awaited<ReturnType<typeof upgradeWithBackup>>;
  try { outcome = await pm(p); } finally { swap.spy.mockRestore(); }
  expect(outcome.status).toBe('upgraded');
  if (outcome.status === 'upgraded') expect(existsSync(sidecar(outcome.backup.path))).toBe(true);
}, 30_000);

/** The operator CLI's request for `p` (no destination; the default project archive), as scripts/apply-migrations.ts makes it. */
const cliUpgrade = (p: Project, preflight?: () => void) => upgradeWithBackup({ dbPath: p.path, source: bindSource(p.path),
  projectRoot: p.directory, config: premigrationBackupConfig(null), vecAvailable: false, ...(preflight ? { preflight } : {}) });

test('R12-04 regression: the CLI\'s upgrade writes no backup into the archive a re-pointed .state leads to', async () => {
  const { p, q, physical, point } = aliasedState('r13-cli');
  const qFiles = readdirSync(q.backups), qBytes = digest(q.path);
  let moved = false;
  try {
    // After the lock and the classification, before the backup: .state now leads to the other project.
    const outcome = await cliUpgrade(p, () => { point(q.stateDir); moved = true; });
    expect(moved).toBe(true);
    point(physical);
    // Item D Linux follow-up: the database's path leading elsewhere is now said as such, with nothing migrated: `moved`
    // with nothing applied (round 1), or, since round 2 checks the path again before it folds the WAL, `refused` with
    // SOURCE_MOVED before anything is written. It was `backup_failed` at the parent. Asserted by those properties: the
    // archive and stamp properties are unchanged.
    const safe = (outcome.status === 'refused' && outcome.code === 'SOURCE_MOVED')
      || (outcome.status === 'moved' && outcome.applied.length === 0);
    expect({ safe, addedInOther: readdirSync(q.backups).filter(name => !qFiles.includes(name)),
      other: digest(q.path) === qBytes, stamp: version(join(physical, 'sams.db')) })
      .toEqual({ safe: true, addedInOther: [], other: true, stamp: 22 });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R12-04 control: the same CLI upgrade with .state left in place backs up into the project\'s own archive on both builds', async () => {
  const { p, physical } = aliasedState('r13-cli-control');
  try {
    const outcome = await cliUpgrade(p);
    expect({ status: outcome.status, backups: premigrationFiles(join(physical, 'backups')).length, stamp: version(join(physical, 'sams.db')) })
      .toEqual({ status: 'upgraded', backups: 1, stamp: tip });
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R12-S3 regression: a periodic backup whose folder moved after publication says so instead of a plain success', async () => {
  const p = project('r13-relocated');
  await upgraded(p);
  const parked = join(p.directory, 'parked-archive');
  let moved = false;
  const job = await periodicJob(p, 41, 10, step => {
    if (step !== 'after_metadata' || moved) return;
    renameSync(p.backups, parked);
    moved = true;
  });
  expect(moved).toBe(true);
  expect({ status: job.project?.status, said: typeof (job.project as { locationProblem?: string } | undefined)?.locationProblem,
    kept: readdirSync(parked).filter(name => name.startsWith('sams-backup-')).length })
    .toEqual({ status: 'created', said: 'string', kept: 1 });
}, 30_000);

test('R12-S4 regression: a bound-folder refusal at the start\'s plan read is a typed refusal, not a setup failure', async () => {
  const p = project('r13-typed');
  const spy = spyOn(BoundDir.prototype, 'openDatabase').mockImplementationOnce(() => {
    throw new BoundFsError('the folder moved while SAMS checked it (test)');
  });
  let result!: { opened: boolean } | { threw: string };
  try { result = await start(p).then(s => ({ opened: s.opened }), error => ({ threw: String(error) })); } finally { spy.mockRestore(); }
  expect(result).toEqual({ opened: false });
  expect(version(p.path)).toBe(22);
}, 30_000);

test('R12-S4 regression: a database open names the file it expects, not another bound file', () => {
  const root = createIsolatedTestDir('r13-expected-');
  writeFileSync(join(root, 'a.db'), s22);
  writeFileSync(join(root, 'b.db'), s22);
  const folder = BoundDir.bind(root, { pinned: true });
  const other = folder.file('b.db');
  expect(() => folder.openDatabase('a.db', { kind: 'sqlite-read' }, other).close()).toThrow();
  // Confusable control: the matching file opens on both builds.
  folder.openDatabase('a.db', { kind: 'sqlite-read' }, folder.file('a.db')).close();
});

test('R12-S2 regression: the installed database is verified by its identity, not whatever is at the name after publication', async () => {
  const { p, q } = await twoArchives('r13-installed');
  const r = restoreDuring(p, legacyName, `
    fs.renameSync(${JSON.stringify(p.path)}, ${JSON.stringify(p.path)} + '.installed');
    fs.copyFileSync(${JSON.stringify(q.path)}, ${JSON.stringify(p.path)});
    original('installed file replaced');`, 'Step 6:');
  expect(r.out).toContain('installed file replaced');
  expect({ exit: r.exit, why: r.err.includes('no longer the file SAMS bound') }).toEqual({ exit: 1, why: true });
}, 60_000);

// ─── Round 14: the round-13 verification's notes (R13-S1, R13-S2) ────────────────────────────────────────────────────

/** The `last_premigration_backup` record in the database at `dbPath`. */
const lastRecord = (dbPath: string) =>
  JSON.parse(row<{ value: string }>(dbPath, "SELECT value FROM project_meta WHERE key='last_premigration_backup'").value) as
    { path: string; approval: string };

/** The operator CLI's upgrade request for `p` (no destination), with a step hook. */
const cliUpgradeWith = (p: Project, onStep: (step: string) => void) => upgradeWithBackup({ dbPath: p.path,
  source: bindSource(p.path), projectRoot: p.directory, config: premigrationBackupConfig(null), vecAvailable: false }, { onStep });

test('R13-S1 regression: an upgrade whose .state alias is retired afterwards reports and records its backup where it is', async () => {
  // The review's witness (audit-release-d-round13-location.test.ts:11-48): .state is a junction to the project's
  // physical folder, retired after the migrations. The backup itself stays intact and verifiable where it was made.
  const { p, physical } = aliasedState('r14-retired');
  let retired = false;
  try {
    const outcome = await cliUpgradeWith(p, step => {
      if (step !== 'after_migrations' || retired) return;
      removeLinkOrDir(p.stateDir);
      retired = true;
    });
    expect(retired).toBe(true);
    // Item D Linux follow-up: with the alias gone the database's path leads nowhere, so the upgrade of the held file
    // is reported as `moved`, with its backup at the same physical address (it was "upgraded" before).
    if (outcome.status !== 'moved' || !outcome.backup || outcome.applied.length === 0) throw new Error(JSON.stringify(outcome));
    const record = lastRecord(join(physical, 'sams.db'));
    expect({ reported: existsSync(outcome.backup.path), recorded: existsSync(record.path), approval: existsSync(record.approval),
      same: samePath(record.path, outcome.backup.path),
      physical: samePath(dirname(outcome.backup.path), realpathSync.native(join(physical, 'backups'))) })
      .toEqual({ reported: true, recorded: true, approval: true, same: true, physical: true });
  } finally { if (existsSync(p.stateDir)) removeLinkOrDir(p.stateDir); }
}, 30_000);

test('R13-S1 control: with the alias kept, and in a project without links, the reported backup is where it always was on both builds', async () => {
  const { p } = aliasedState('r14-alias-kept');
  try {
    const outcome = await cliUpgradeWith(p, () => {});
    if (outcome.status !== 'upgraded') throw new Error(JSON.stringify(outcome));
    expect({ reported: existsSync(outcome.backup.path), recorded: samePath(lastRecord(p.path).path, outcome.backup.path) })
      .toEqual({ reported: true, recorded: true });
  } finally { if (existsSync(p.stateDir)) removeLinkOrDir(p.stateDir); }
  const plain = project('r14-plain');
  const backup = await upgraded(plain);
  expect(samePath(backup.path, join(plain.backups, basename(backup.path)))).toBe(true);
}, 30_000);

test('R13-S2 regression: a periodic backup whose reported path no longer leads to it says that, and names no place it did not see', async () => {
  const p = project('r14-path-gone');
  await upgraded(p);
  const parked = join(p.directory, 'parked-archive');
  let moved = false;
  const job = await periodicJob(p, 51, 10, step => {
    if (step !== 'after_metadata' || moved) return;
    renameSync(p.backups, parked);
    moved = true;
  });
  expect(moved).toBe(true);
  const said = (job.project as { locationProblem?: string } | undefined)?.locationProblem ?? '';
  expect({ status: job.project?.status, said: said.startsWith('the reported path no longer leads to the backup'), located: said.includes('it is at') })
    .toEqual({ status: 'created', said: true, located: false });
}, 30_000);

test('R13-S2 regression: a periodic backup seen at its folder\'s real path after its alias is retired is named there', async () => {
  const p = project('r14-path-seen');
  await upgraded(p);
  const original = join(p.directory, 'original-backups');
  renameSync(p.backups, original);
  symlinkSync(original, p.backups, 'junction');
  let retired = false;
  try {
    const job = await periodicJob(p, 52, 10, step => {
      if (step !== 'after_metadata' || retired) return;
      removeLinkOrDir(p.backups);
      retired = true;
    });
    expect(retired).toBe(true);
    const said = (job.project as { locationProblem?: string } | undefined)?.locationProblem ?? '';
    expect({ status: job.project?.status, said: said.startsWith('the reported path no longer leads to the backup; it is at '),
      there: said.includes('original-backups') })
      .toEqual({ status: 'created', said: true, there: true });
  } finally { if (existsSync(p.backups)) removeLinkOrDir(p.backups); }
}, 30_000);

test('R13-S2 regression: the help text keeps a named pre-migration backup approval-bound, and an explicit --verify says "verifying"', async () => {
  const p = await uuidLessImage('r14-wording');
  const help = restoreCli(p, '--help');
  const verify = restoreCli(p, '--backup-dir', p.backups, '--verify', legacyName);
  expect({ help: (help.out + help.err).includes('still needs its approval'), exit: verify.exit,
    verifying: verify.out.includes('verifying it as named'), restoring: verify.out.includes('restoring it as named') })
    .toEqual({ help: true, exit: 0, verifying: true, restoring: false });
}, 60_000);

test('R13-S2 control: an explicit restore of the same image still says "restoring" on both builds', async () => {
  const p = await uuidLessImage('r14-wording-control');
  const r = restoreCli(p, '--backup-dir', p.backups, '--backup', legacyName);
  expect({ exit: r.exit, restoring: r.out.includes('restoring it as named') }).toEqual({ exit: 0, restoring: true });
}, 60_000);

// Item D Linux follow-up (session 2's public-clone Linux gate, at 000d7c4a): a database whose path stops leading to it
// during the backup-and-upgrade sequence is reported as moved, never as upgraded, and no change of the sequence reaches
// the file now at the path. The POSIX rename cases are in tests/lifecycle/migration-gate.test.ts; this one runs on
// Windows too, through a re-pointed .state junction (a symlink on POSIX).

test('Linux follow-up regression: a .state re-pointed after the migrations is reported as moved, not upgraded; the other project is untouched', async () => {
  const { p, q, physical, point } = aliasedState('dl-moved');
  const qBefore = digest(q.path);
  const qFiles = readdirSync(q.stateDir).sort();
  let repointed = false;
  try {
    const outcome = await pm(p, s => { if (s === 'after_migrations' && !repointed) { point(q.stateDir); repointed = true; } });
    const held = join(physical, 'sams.db');
    expect({ status: outcome.status, applied: 'applied' in outcome && outcome.applied.length > 0,
      backup: 'backup' in outcome && outcome.backup !== null,
      said: 'reason' in outcome && outcome.reason.includes('was moved or replaced during its upgrade') })
      .toEqual({ status: 'moved', applied: true, backup: true, said: true });
    // The held file was upgraded where it is; the other project's folder and database are as they were.
    expect({ qFiles: readdirSync(q.stateDir).sort(), q: digest(q.path), held: version(held), value: entry(held), qVersion: version(q.path) })
      .toEqual({ qFiles, q: qBefore, held: tip, value: 'value-a', qVersion: 22 });
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 30_000);

test('Linux follow-up control: the same upgrade with .state left in place is reported upgraded on both builds', async () => {
  const { p, physical } = aliasedState('dl-moved-control');
  try {
    const outcome = await pm(p);
    expect({ status: outcome.status, held: version(join(physical, 'sams.db')) }).toEqual({ status: 'upgraded', held: tip });
  } finally { removeLinkOrDir(p.stateDir); }
}, 30_000);

// ─── Item D Linux follow-up, round 2: the review of 1e7f8a05 (M1 to M3, S1, S3) ─────────────────────────────────────
// Each scenario is the reviewer's (`2026-11-23T04-45_review_sams-release-d-linux.md`; probes in its scratch
// zz-review-probe.test.ts). Replacing a database or its WAL while SQLite holds them is SQLite's own corruption hazard;
// inside it the sequence owes: never `upgraded` when it sees the path no longer leads to the held file; no outcome
// worse than the parent (39fa5d3f) gives; no file it does not hold removed, emptied or written by name; the approved
// backup kept restorable. The POSIX scenarios rename the held file while it is open, which Windows refuses (EBUSY): there
// they assert the Windows outcome instead.

const posixHost = process.platform !== 'win32';
const walOf = (path: string) => path + '-wal';
const sizeOf = (path: string) => existsSync(path) ? statSync(path).size : 0;
const digestIfAny = (path: string) => existsSync(path) ? digest(path) : null;
const bulkRows = (path: string) => row<{ n: number }>(path, "SELECT COUNT(*) AS n FROM state_entries WHERE entry_id LIKE 'bulk:%'").n;
const uuidAt = (path: string) => row<{ value: string }>(path, "SELECT value FROM project_meta WHERE key='project_uuid'").value;
const checked = (path: string) => row<{ quick_check: string }>(path, 'PRAGMA quick_check').quick_check;

/**
 * Leave `path` as a process that stopped uncleanly leaves it (the reviewer's makeHot): the main file as last
 * checkpointed, and a WAL beside it holding committed changes (the entry's new value and `bulk` more rows), with no
 * process holding either.
 */
function makeHot(path: string, value: string, bulk = 0): void {
  const w = new Database(path);
  w.exec('PRAGMA wal_autocheckpoint = 0');
  w.exec(`UPDATE state_entries SET content = '${value}' WHERE entry_id = 'audit:1'`);
  for (let i = 0; i < bulk; i++) w.exec(insert(`bulk:${i}`, 'x'.repeat(900)));
  copyFileSync(path, path + '.img');
  copyFileSync(walOf(path), path + '.img-wal');
  w.close();
  copyFileSync(path + '.img', path);
  copyFileSync(path + '.img-wal', walOf(path));
  unlinkSync(path + '.img'); unlinkSync(path + '.img-wal');
  if (existsSync(path + '-shm')) unlinkSync(path + '-shm');
}

/** The held file renamed aside and the other project's database copied to its path, with its WAL if `wal` says how. */
function swapIn(p: Project, other: Project, aside: string, wal: 'none' | 'copy-over' | 'cp' | 'rename-in'): boolean {
  try {
    if (wal === 'rename-in') {
      const db = join(p.stateDir, 'incoming.db');
      copyFileSync(other.path, db); copyFileSync(walOf(other.path), walOf(db));
      renameSync(p.path, aside); renameSync(db, p.path); renameSync(walOf(db), walOf(p.path));
      return true;
    }
    renameSync(p.path, aside);
    if (wal === 'cp') {
      const cp = Bun.spawnSync(['cp', other.path, walOf(other.path), p.stateDir + '/']);
      if (cp.exitCode !== 0) throw new Error(cp.stderr.toString());
      return true;
    }
    copyFileSync(other.path, p.path);
    if (wal === 'copy-over') copyFileSync(walOf(other.path), walOf(p.path)); // in place over the sequence's open WAL
    return true;
  } catch { return false; }
}

for (const [variant, bulk, wal] of [['a larger WAL', 60, 'copy-over'], ['a smaller WAL', 0, 'copy-over'], ['a WAL by the system cp', 60, 'cp']] as const) {
  test(`Linux follow-up round 2, M1 regression (${variant}): another project's WAL copied over the held database's during the migrations is never folded into it or emptied`, async () => {
    const p = project(`dl2-m1-${bulk}-${wal}`), other = project(`dl2-m1-${bulk}-${wal}-b`, 'b');
    makeHot(other.path, 'value-b2', bulk);
    const theirWal = digest(walOf(other.path));
    const aside = join(p.root, 'held-aside.db');
    let swapped: boolean | undefined;
    const outcome = await pm(p, s => { if (s === 'after_migrations' && swapped === undefined) swapped = posixHost && swapIn(p, other, aside, wal); });
    if (!posixHost) {
      expect({ swapped, status: outcome.status }).toEqual({ swapped: false, status: 'upgraded' });
      return;
    }
    expect(swapped).toBe(true);
    // First the data. The other project's WAL is left as it was copied (before anything opens it) ...
    expect(digestIfAny(walOf(p.path))).toBe(theirWal);
    // ... so its database reads its own last changes; and the held file is a sound database at 22 with its own data.
    expect({ entry: entry(p.path), rows: bulkRows(p.path), uuid: uuidAt(p.path) }).toEqual({ entry: 'value-b2', rows: bulk, uuid: uuid('b') });
    expect({ check: checked(aside), version: version(aside), entry: entry(aside) }).toEqual({ check: 'ok', version: 22, entry: 'value-a' });
    // Then the report, said as it is: the migrations' changes were in that WAL, so they did not reach the held file;
    // its approved backup stays, and no file is to be removed.
    expect({ status: outcome.status, applied: 'applied' in outcome ? outcome.applied : null,
      kept: 'backup' in outcome && outcome.backup !== null && existsSync(sidecar(outcome.backup.path)),
      advisesRemoval: 'reason' in outcome && outcome.reason.includes('remove that file') })
      .toEqual({ status: 'moved', applied: [], kept: true, advisesRemoval: false });
  }, 60_000);
}

test('Linux follow-up round 2, M1 control: another project\'s WAL renamed into place (a new file) is left alone, and the held file gets its changes', async () => {
  const p = project('dl2-m1-renamed'), other = project('dl2-m1-renamed-b', 'b');
  makeHot(other.path, 'value-b2');
  const theirWal = digest(walOf(other.path));
  const aside = join(p.root, 'held-aside.db');
  let swapped: boolean | undefined;
  const outcome = await pm(p, s => { if (s === 'after_migrations' && swapped === undefined) swapped = posixHost && swapIn(p, other, aside, 'rename-in'); });
  if (!posixHost) { expect({ swapped, status: outcome.status }).toEqual({ swapped: false, status: 'upgraded' }); return; }
  expect({ status: outcome.status, applied: 'applied' in outcome ? outcome.applied.length > 0 : null }).toEqual({ status: 'moved', applied: true });
  expect(digestIfAny(walOf(p.path))).toBe(theirWal);
  expect({ entry: entry(p.path), uuid: uuidAt(p.path) }).toEqual({ entry: 'value-b2', uuid: uuid('b') });
  expect({ version: version(aside), entry: entry(aside) }).toEqual({ version: tip, entry: 'value-a' });
}, 60_000);

for (const at of ['after_vacuum_into', 'after_backup_verified'] as const) {
  test(`Linux follow-up round 2, M2 regression (${at}): changes already in the held database's WAL are folded into it before its backup, and none is left at the path`, async () => {
    const p = project(`dl2-m2-${at}`), other = project(`dl2-m2-${at}-b`, 'b');
    makeHot(p.path, 'value-a2');
    const newcomer = digest(other.path);
    const aside = join(p.root, 'held-aside.db');
    let swapped: boolean | undefined;
    const outcome = await pm(p, s => { if (s === at && swapped === undefined) swapped = posixHost && swapIn(p, other, aside, 'none'); });
    if (!posixHost) {
      expect({ swapped, status: outcome.status, entry: entry(p.path) }).toEqual({ swapped: false, status: 'upgraded', entry: 'value-a2' });
      return;
    }
    // First the data: nothing of the held file's WAL at the path, so the newcomer is itself; the held file holds its
    // own last change.
    expect({ wal: sizeOf(walOf(p.path)), newcomer: digest(p.path) === newcomer }).toEqual({ wal: 0, newcomer: true });
    expect({ entry: entry(p.path), uuid: uuidAt(p.path), version: version(p.path) }).toEqual({ entry: 'value-b', uuid: uuid('b'), version: 22 });
    expect({ entry: entry(aside), version: version(aside) }).toEqual({ entry: 'value-a2', version: 22 });
    expect({ status: outcome.status, applied: 'applied' in outcome ? outcome.applied : null }).toEqual({ status: 'moved', applied: [] });
  }, 60_000);
}

test('Linux follow-up round 2, M2 control: a held database with changes in its WAL, left alone, is backed up and upgraded with them on both builds', async () => {
  const p = project('dl2-m2-control');
  makeHot(p.path, 'value-a2');
  const outcome = await pm(p);
  expect(outcome.status).toBe('upgraded');
  if (outcome.status !== 'upgraded') return;
  const image = join(p.root, 'image.db');
  writeFileSync(image, readFileSync(outcome.backup.path));
  expect({ entry: entry(p.path), version: version(p.path), image: entry(image), imageVersion: version(image) })
    .toEqual({ entry: 'value-a2', version: tip, image: 'value-a2', imageVersion: 22 });
}, 60_000);

for (const at of ['after_vacuum_into', 'after_migrations'] as const) {
  test(`Linux follow-up round 2, M3 regression (${at}): a .state link re-pointed during the upgrade never removes the other project's WAL`, async () => {
    const { p, q, physical, point } = aliasedState(`dl2-m3-${at}`);
    makeHot(q.path, 'value-b2');
    const theirWal = digest(walOf(q.path)), theirDb = digest(q.path);
    let repointed = false;
    try {
      const outcome = await pm(p, s => { if (s === at && !repointed) { point(q.stateDir); repointed = true; } });
      // First, before anything opens the other project's database: its WAL and main file are as they were.
      expect({ repointed, wal: digestIfAny(walOf(q.path)), db: digest(q.path) }).toEqual({ repointed: true, wal: theirWal, db: theirDb });
      expect(entry(q.path)).toBe('value-b2');
      expect({ status: outcome.status, reached: 'applied' in outcome && outcome.applied.length > 0 })
        .toEqual({ status: 'moved', reached: at === 'after_migrations' });
      expect(version(join(physical, 'sams.db'))).toBe(at === 'after_migrations' ? tip : 22);
    } finally { point(physical); removeLinkOrDir(p.stateDir); }
  }, 60_000);
}

test('Linux follow-up round 2, S1 regression: a path changed after the backup\'s own final checks is reported moved, not upgraded', async () => {
  const { p, q, physical, point } = aliasedState('dl2-s1');
  const aside = join(p.root, 'held-aside.db');
  const original = FinalizingDatabase.prototype.prepare;
  let after = false, swapped = false;
  const spy = spyOn(FinalizingDatabase.prototype, 'prepare').mockImplementation(function (this: FinalizingDatabase, text: string, ...rest: unknown[]) {
    if (after && !swapped && text === 'PRAGMA foreign_keys') {
      // POSIX: the held file renamed and another copied in; Windows: the .state link re-pointed.
      if (posixHost) { renameSync(join(physical, 'sams.db'), aside); copyFileSync(q.path, join(physical, 'sams.db')); } else point(q.stateDir);
      swapped = true;
    }
    return Reflect.apply(original, this, [text, ...rest]);
  } as never);
  try {
    const outcome = await pm(p, s => { if (s === 'after_migrations') after = true; });
    expect({ swapped, status: outcome.status, reached: 'applied' in outcome && outcome.applied.length > 0 })
      .toEqual({ swapped: true, status: 'moved', reached: true });
    expect(version(posixHost ? aside : join(physical, 'sams.db'))).toBe(tip);
  } finally { spy.mockRestore(); point(physical); removeLinkOrDir(p.stateDir); }
}, 60_000);

test('Linux follow-up round 2, S3: the host shows a moved upgrade as its own refusal, and SAMS stays off', async () => {
  const p = project('dl2-s3-host');
  const reason = `${p.path} was moved or replaced during its upgrade (the test's reason)`;
  const spy = spyOn(premigrationBackupModule, 'backupAndUpgrade').mockImplementation(async () => (
    { ok: false, kind: 'moved', code: 'SOURCE_MOVED', reason, step, applied: [], version: 22 }) as never);
  try {
    const host = fakeHost(p.directory);
    let opened = false;
    const cleanup = await setup(host, { environment: p.environment, embeddingProvider: null, observe() { opened = true; } });
    await cleanup();
    const refusal = host.rpcEvents.find(event => event.selector === 'disabled:backup_failed')?.setupAction ?? '';
    expect({ called: spy.mock.calls.length, opened, stopped: refusal.includes('SAMS stopped its upgrade of'), reason: refusal.includes(reason),
      space: refusal.includes('free in') }).toEqual({ called: 1, opened: false, stopped: true, reason: true, space: false });
  } finally { spy.mockRestore(); }
}, 60_000);

test('Linux follow-up round 2, S3: the operator script reports a database moved during its upgrade and exits 1', () => {
  const { p, q, physical, point } = aliasedState('dl2-s3-cli');
  const aside = join(p.root, 'held-aside.db');
  const projectId = row<{ value: string }>(p.path, "SELECT value FROM project_meta WHERE key='project_id'").value;
  // POSIX: the held file renamed and another copied in; Windows: the .state link re-pointed. Just before the backup's
  // record is written, after the approval.
  const swap = posixHost
    ? `fs.renameSync(${JSON.stringify(join(physical, 'sams.db'))}, ${JSON.stringify(aside)}); fs.copyFileSync(${JSON.stringify(q.path)}, ${JSON.stringify(join(physical, 'sams.db'))});`
    : `fs.rmdirSync(${JSON.stringify(p.stateDir)}); fs.symlinkSync(${JSON.stringify(q.stateDir)}, ${JSON.stringify(p.stateDir)}, 'junction');`;
  const inject = join(p.root, 'inject.ts');
  writeFileSync(inject, `
    import { FinalizingDatabase } from ${JSON.stringify(pathToFileURL(join(checkout, 'src', 'core', 'database.ts')).href)};
    import * as fs from 'node:fs';
    const original = FinalizingDatabase.prototype.prepare;
    let done = false;
    FinalizingDatabase.prototype.prepare = function (text, ...rest) {
      if (!done && typeof text === 'string' && text.includes(${JSON.stringify("VALUES (?, ?, datetime('now'))")})) { done = true; ${swap} }
      return original.call(this, text, ...rest);
    };
  `);
  try {
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--preload', inject, applyScript, '--database', p.path,
      '--expected-project-id', projectId, '--expected-before-version', '22', '--expected-project-uuid', uuid('a')],
      { env: p.environment, cwd: checkout, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    const out = run.stdout.toString() + run.stderr.toString();
    expect({ exit: run.exitCode, fail: out.includes('result: fail'), none: out.includes('committed this invocation, to the file it had opened: []'),
      moved: out.includes('was moved or replaced') }).toEqual({ exit: 1, fail: true, none: true, moved: true });
    expect(version(posixHost ? aside : join(physical, 'sams.db'))).toBe(22);
  } finally { point(physical); removeLinkOrDir(p.stateDir); }
}, 60_000);

// ─── Item D Linux follow-up, round 3: the re-check of 7eb86612 (R2-M1, R2-S1, R2-S2, R2-S3) ──────────────────────────
// Session 1's refinement of the third duty: never remove, empty or write by name a file in a place that no longer leads
// to the held database. The `-wal` at the held database's own name in its own folder is that database's under SQLite's
// naming, so while the path still leads to the held file SQLite's close clears it as it does without SAMS.

/** The held database opened together with its WAL, from copies, so the pair itself is not opened. */
function pairVersion(path: string, scratch: string): number {
  const copy = join(scratch, `pair-${Math.random().toString(36).slice(2)}.db`);
  copyFileSync(path, copy);
  if (existsSync(walOf(path))) copyFileSync(walOf(path), walOf(copy));
  return version(copy);
}

for (const at of ['after_vacuum_into', 'after_migrations'] as const) {
  test(`Linux follow-up round 3, R2-M1 regression (${at}): another file renamed over only the WAL is never taken as the sequence's own; the database opens sound at the tip`, async () => {
    const p = project(`dl3-m1-${at}`), other = project(`dl3-m1-${at}-b`, 'b');
    makeHot(other.path, 'value-b2');
    const theirWal = digest(walOf(other.path));
    let swapped: boolean | undefined;
    const outcome = await pm(p, s => {
      if (s !== at || swapped !== undefined) return;
      try {
        // As a tool that writes a temporary file and renames it over the name.
        const incoming = join(p.stateDir, 'incoming-wal');
        copyFileSync(walOf(other.path), incoming);
        renameSync(incoming, walOf(p.path));
        swapped = true;
      } catch { swapped = false; }
    });
    if (!posixHost) {
      // Windows refuses a rename over a WAL SQLite holds open.
      expect({ swapped, status: outcome.status, version: version(p.path) }).toEqual({ swapped: false, status: 'upgraded', version: tip });
      return;
    }
    expect(swapped).toBe(true);
    // First the data: nothing of the other file is left at the WAL name, and the database is sound at the tip, its own.
    expect(digestIfAny(walOf(p.path)) === theirWal).toBe(false);
    expect({ check: checked(p.path), version: version(p.path), entry: entry(p.path), uuid: uuidAt(p.path) })
      .toEqual({ check: 'ok', version: tip, entry: 'value-a', uuid: uuid('a') });
    // Then the report: the WAL was replaced, so not `upgraded`; the migrations reached the held file.
    expect({ status: outcome.status, reached: 'applied' in outcome && outcome.applied.length > 0,
      replaced: 'reason' in outcome && outcome.reason.includes('was replaced by another file') })
      .toEqual({ status: 'moved', reached: true, replaced: true });
    // And the next start opens it as current.
    expect((await start(p)).opened).toBe(true);
  }, 60_000);
}

test('Linux follow-up round 3, R2-S1 pin: a refusal before the WAL is folded leaves no WAL at the path, as the parent did', async () => {
  const p = project('dl3-s1');
  makeHot(p.path, 'value-a2');
  const outcome = await pm(p, undefined, { preflight: () => { throw new Error('the test refuses at the preflight'); } });
  expect({ status: outcome.status, stage: 'stage' in outcome ? outcome.stage : null }).toEqual({ status: 'refused', stage: 'preflight' });
  // SQLite's own close folded the held file's changes into it and cleared the WAL name.
  expect({ wal: sizeOf(walOf(p.path)), entry: entry(p.path), version: version(p.path) }).toEqual({ wal: 0, entry: 'value-a2', version: 22 });
}, 60_000);

test('Linux follow-up round 3, R2-S2 regression: after its folder is renamed, the report says the migrations are in the WAL beside the held file', async () => {
  const p = project('dl3-s2');
  const renamed = join(p.directory, 'state-renamed');
  let swapped: boolean | undefined;
  const outcome = await pm(p, s => {
    if (s !== 'after_migrations' || swapped !== undefined) return;
    try { renameSync(p.stateDir, renamed); swapped = true; } catch { swapped = false; }
  });
  if (!posixHost) {
    // Windows refuses to rename a folder holding an open file.
    expect({ swapped, status: outcome.status }).toEqual({ swapped: false, status: 'upgraded' });
    return;
  }
  expect(swapped).toBe(true);
  // The data, as on the parent: the held file and its WAL moved together; opened together they are at the tip.
  expect(pairVersion(join(renamed, 'sams.db'), p.root)).toBe(tip);
  // The report says so: committed, in the WAL SAMS held, not folded and not lost.
  expect({ status: outcome.status, applied: 'applied' in outcome ? outcome.applied.length > 0 : null,
    version: 'version' in outcome ? outcome.version : null,
    says: 'reason' in outcome && outcome.reason.includes(`the migrations committed (to version ${tip}) in the WAL SAMS held`) })
    .toEqual({ status: 'moved', applied: true, version: tip, says: true });
}, 60_000);

/** The sequence's connection, caught at its one statement after the migrations' own checks (`PRAGMA foreign_keys`). */
function atForeignKeys(act: (db: FinalizingDatabase, original: typeof FinalizingDatabase.prototype.prepare) => void) {
  const original = FinalizingDatabase.prototype.prepare;
  let after = false, done = false;
  const spy = spyOn(FinalizingDatabase.prototype, 'prepare').mockImplementation(function (this: FinalizingDatabase, text: string, ...rest: unknown[]) {
    if (after && !done && text === 'PRAGMA foreign_keys') { done = true; act(this, original); }
    return Reflect.apply(original, this, [text, ...rest]);
  } as never);
  return { onStep: (s: string) => { if (s === 'after_migrations') after = true; }, restore: () => spy.mockRestore(), done: () => done };
}

test('Linux follow-up round 3, R2-S3 pin: the sequence runs with no automatic checkpoint', async () => {
  const p = project('dl3-autockpt');
  let threshold = null as number | null;
  const hook = atForeignKeys((db, original) => {
    const q = Reflect.apply(original, db, ['PRAGMA wal_autocheckpoint']) as { get(): unknown; finalize(): void };
    try { threshold = (q.get() as { wal_autocheckpoint: number }).wal_autocheckpoint; } finally { q.finalize(); }
  });
  try {
    const outcome = await pm(p, hook.onStep);
    expect({ status: outcome.status, read: hook.done(), threshold }).toEqual({ status: 'upgraded', read: true, threshold: 0 });
  } finally { hook.restore(); }
}, 60_000);

test('Linux follow-up round 3, R2-S3 pin: a WAL overwritten after the migrations\' own checks is seen by the final check, not reported upgraded', async () => {
  const p = project('dl3-final'), other = project('dl3-final-b', 'b');
  makeHot(other.path, 'value-b2');
  const theirs = readFileSync(walOf(other.path));
  let written = false;
  const hook = atForeignKeys(() => {
    // In place, through the same file (Windows allows this while SQLite holds it open).
    writeFileSync(walOf(p.path), theirs, { flag: 'r+' });
    written = true;
  });
  try {
    const outcome = await pm(p, hook.onStep);
    expect(written).toBe(true);
    // The migrations were folded before; the database is sound at the tip and its own.
    expect({ check: checked(p.path), version: version(p.path), uuid: uuidAt(p.path) }).toEqual({ check: 'ok', version: tip, uuid: uuid('a') });
    expect({ status: outcome.status, reached: 'applied' in outcome && outcome.applied.length > 0,
      says: 'reason' in outcome && outcome.reason.includes('was overwritten by another program') })
      .toEqual({ status: 'moved', reached: true, says: true });
  } finally { hook.restore(); }
}, 60_000);

// ─── Item D Linux follow-up, round 3 confirmation: test gaps (review R3-S2) ──────────────────────────────────────────

test('Linux follow-up, R3-S2 pin: after the database is swapped away during its backup, the sequence\'s own empty WAL is removed by identity, nothing else', async () => {
  const p = project('dl3-own-wal'), other = project('dl3-own-wal-b', 'b');
  const newcomer = digest(other.path);
  const aside = join(p.root, 'held-aside.db');
  let swapped: boolean | undefined;
  const outcome = await pm(p, s => {
    if (s !== 'after_vacuum_into' || swapped !== undefined) return;
    try { renameSync(p.path, aside); copyFileSync(other.path, p.path); swapped = true; } catch { swapped = false; }
  });
  if (!posixHost) {
    // Windows refuses to rename a database SQLite holds open.
    expect({ swapped, status: outcome.status }).toEqual({ swapped: false, status: 'upgraded' });
    return;
  }
  expect(swapped).toBe(true);
  // Before anything opens the newcomer: the empty WAL this sequence held, still at the name beside the newcomer, was
  // removed (the file control kept SQLite's close from removing it by name, since the path led elsewhere).
  expect({ status: outcome.status, wal: existsSync(walOf(p.path)), newcomer: digest(p.path) === newcomer })
    .toEqual({ status: 'moved', wal: false, newcomer: true });
}, 60_000);
