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
 * Author: Partner-Opus 2026-11-20 (ses_e0390f4a9ffe), SAMS release item D round 5.
 */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { openTargetDb } from '../../src/core/federation.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { setup } from '../../src/host/v2/server.js';
import { backupNamespace, performBackup } from '../../src/lifecycle/backup.js';
import { premigrationBackupConfig } from '../../src/lifecycle/premigration-backup.js';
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

const premigrationFiles = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith('sams-premigration-')) : [];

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

function cli(p: Project, name: string, mode = '--backup') {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', restoreScript, '--project', p.directory, '--confirm-closed', mode, name],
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
  expect(cli(p, filename, '--verify').exit).toBe(0);
  expect(cli(p, filename).exit).toBe(0);
  expect(row<unknown>(p.path, "SELECT count(*) AS n FROM journal_sample WHERE content LIKE 'committed%'")).toEqual({ n: 100 });
});

test('R4-03 regression: of two overlapping restores, neither installs the other\'s file', async () => {
  const p = project('w7-parallel'), a = project('w7-source-a', 'b'), b = project('w7-source-b', 'c');
  const aName = 'restore-a.db', bName = 'restore-b.db';
  copyFileSync(a.path, join(p.backups, aName));
  sql(b.path, `INSERT INTO schema_migrations(version,name) VALUES(${tip + 1},'fixture-newer');`);
  copyFileSync(b.path, join(p.backups, bName));
  expect(cli(p, aName, '--verify').exit).toBe(0);
  expect(cli(p, bName, '--verify').exit).not.toBe(0);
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
    const child = Bun.spawn([process.execPath, '--no-env-file', runner, restoreScript, '--project', p.directory, '--confirm-closed', '--backup', name],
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
  expect(cli(p, 'restore-a.db').exit).toBe(0);
  expect(cli(p, 'restore-a.db').exit).toBe(0);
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
  } finally { rmdirSync(link); }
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
  } finally { rmdirSync(link); }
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
