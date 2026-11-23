/**
 * Release item D: upgrade tests (README.md in this folder). A fresh install at the tip; every saved fixture upgraded
 * to the tip through the v2 host's own setup, with its state, the tip schema and a verified pre-migration backup;
 * the refusals; and negative controls showing the checks fail when they should.
 *
 * Author: Partner-Opus 2026-11-20, SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { setup } from '../fixtures/native-setup.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { fakeHost } from '../host/v2/fake-host.js';
import { outageToast, type Outage } from '../../src/host/v2/rpc.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { AttributedMockEmbeddingProvider } from '../fixtures/cp106-vectors.js';
import { seedUpgradeFixture } from './seed.js';
import { hasEmptySqliteFreelist, preservationProblems, preservedState, privacyFindings, rawPrivacyFindings, schemaOf, stampsOf, type PreservedState } from './fixture-tools.js';

const FIXTURES = join(import.meta.dir, 'fixtures');
const manifest = getMigrationManifest().map(m => ({ version: m.version, name: m.name }));
const tip = manifest.at(-1)!.version;

interface FixtureMeta { label: string; schema: number; stamps: Array<{ version: number; name: string }>; file: string; sha256: string; database_sha256: string }
const fixtures: FixtureMeta[] = readdirSync(FIXTURES).filter(name => name.endsWith('.json')).sort()
  .map(name => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as FixtureMeta);

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* keep the test's own failure */ } } });

function open(path: string, readonly = true): Database {
  const db = new Database(path, readonly ? { readonly: true } : undefined);
  cleanups.push(() => db.close());
  return db;
}

/**
 * A project folder and an environment that keep SAMS away from any real home. The settings go to the project's
 * sams.json and to this world's own home sams.json (its XDG_CONFIG_HOME): when the test host limits SAMS to project
 * roots (release item M's fixture default), only the home's file sets path keys such as backup_path.
 */
function world(label: string, samsJson: Record<string, unknown> = {}) {
  const root = createIsolatedTestDir(label);
  const project = join(root, 'project');
  const config = join(root, 'selected-home');
  const xdg = join(root, 'xdg-config');
  mkdirSync(join(project, '.state'), { recursive: true });
  mkdirSync(config, { recursive: true });
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config, XDG_CONFIG_HOME: xdg };
  const w = { root, project, environment, dbPath: join(project, '.state', 'sams.db'), backups: join(project, '.state', 'backups'),
    homeSamsJson: join(xdg, 'opencode', 'sams.json'), projectSamsJson: join(project, 'sams.json') };
  configure(w, samsJson);
  return w;
}
type World = ReturnType<typeof world>;
function configure(w: { homeSamsJson: string; projectSamsJson: string }, samsJson: Record<string, unknown>): void {
  const settings = JSON.stringify({ federation_root: false, file_include_patterns: [], debug: false, ...samsJson });
  writeFileSync(w.projectSamsJson, settings);
  writeFileSync(w.homeSamsJson, settings);
}
/** Whether the test host limits SAMS to project roots (then the home's sams.json is the one whose path keys count). */
const containedHost = (w: World) => Object.hasOwn(fakeHost(w.project).options as Record<string, unknown>, 'projectRoots');

/** OpenCode v2's own path: the host mounts SAMS's setup in this project, then evicts it. */
async function startAndStop(w: World): Promise<{ state: SAMSPluginState | undefined; error?: unknown; warnings: Outage[] }> {
  let state: SAMSPluginState | undefined;
  const host = fakeHost(w.project);
  try {
    const cleanup = await setup(host, { environment: w.environment, embeddingProvider: new AttributedMockEmbeddingProvider(),
      observe: (_activation, s) => { state = s; } });
    await cleanup();
    return { state, warnings: host.rpcEvents };
  } catch (error) {
    return { state, error, warnings: host.rpcEvents };
  }
}

function placeFixture(w: World, meta: FixtureMeta): void {
  const compressed = readFileSync(join(FIXTURES, meta.file));
  const database = brotliDecompressSync(compressed);
  // A saved fixture never changes (README.md): both digests recorded when it was made must still hold.
  expect(createHash('sha256').update(compressed).digest('hex')).toBe(meta.sha256);
  expect(createHash('sha256').update(database).digest('hex')).toBe(meta.database_sha256);
  expect(hasEmptySqliteFreelist(database)).toBe(true);
  expect(rawPrivacyFindings(database)).toEqual([]);
  writeFileSync(w.dbPath, database);
}

test('fixture raw screen sees private paths hidden in unallocated table-leaf bytes', () => {
  const w = world('upgrade-privacy-pages');
  const db = new Database(w.dbPath);
  let rootpage: number;
  try {
    db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, description TEXT); INSERT INTO sample VALUES (1, '<fixture-root>/watering')");
    rootpage = db.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_schema WHERE name='sample'").get()!.rootpage;
    expect(privacyFindings(db)).toEqual([]);
  } finally { db.close(true); }
  const clean = readFileSync(w.dbPath);
  expect(rootpage).toBeGreaterThan(1);
  const pageSize = clean.readUInt16BE(16) || 65_536;
  const page = (rootpage - 1) * pageSize;
  expect(clean[page]).toBe(0x0d); // Table b-tree leaf; the cell pointer array precedes the unallocated region.
  const gapStart = page + 8 + 2 * clean.readUInt16BE(page + 3);
  const gapEnd = page + (clean.readUInt16BE(page + 5) || 65_536);
  const syntheticPath = 'Q:\\fixture-privacy-control\\private-location';
  for (const [encoding, odd, expectedEncoding] of [['utf8', false, 'utf8'], ['utf16le', false, 'utf16le'],
    ['utf16le', true, 'utf16le-odd']] as const) {
    expect(rawPrivacyFindings(clean, [syntheticPath])).toEqual([]);
    const discarded = Buffer.from(syntheticPath, encoding);
    const base = gapStart + gapStart % 2;
    const at = base + Number(odd);
    expect(at + discarded.length).toBeLessThanOrEqual(gapEnd);
    expect(clean.subarray(at, at + discarded.length).every(byte => byte === 0)).toBe(true);
    const mutated = Buffer.from(clean);
    discarded.copy(mutated, at);
    const path = join(w.root, `discarded-${expectedEncoding}.db`);
    writeFileSync(path, mutated, { flag: 'wx' });
    const copy = new Database(path, { readonly: true });
    try {
      expect(copy.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
      expect(copy.query('SELECT description FROM sample').get()).toEqual({ description: '<fixture-root>/watering' });
      expect(privacyFindings(copy)).toEqual([]);
    } finally { copy.close(true); }
    expect(rawPrivacyFindings(readFileSync(path), [syntheticPath])).toEqual([
      { encoding: expectedEncoding, pattern: 'windows path' }, { encoding: expectedEncoding, pattern: 'generation path' },
    ]);
  }
});

// The backups themselves (round 6 puts an approval beside each confirmed one; see premigrationBackupProblems).
const premigrationFiles = (w: World) => existsSync(w.backups)
  ? readdirSync(w.backups).filter(name => name.startsWith('sams-premigration-') && !name.endsWith('.approval.json')) : [];

/**
 * The pre-migration backup check, as a list of problems (empty when it holds): exactly one backup for this step, a
 * sound database, the fixture's own stamps, and the fixture's state unchanged.
 */
function premigrationBackupProblems(w: World, meta: FixtureMeta, before: PreservedState): string[] {
  const files = premigrationFiles(w);
  const expected = new RegExp(`^sams-premigration-\\d{8}T\\d{9}Z-v${meta.schema}-v${tip}-[a-z0-9]{6}\\.db(\\.br)?$`);
  if (files.length !== 1 || !expected.test(files[0]!)) return [`expected one pre-migration backup for ${meta.schema} -> ${tip}, found [${files.join(', ')}]`];
  const file = join(w.backups, files[0]!);
  // Round 6: a recovery point only with its approval beside it, which names the file and its digest.
  if (!existsSync(file + '.approval.json')) return [`no approval beside ${files[0]}`];
  const approval = JSON.parse(readFileSync(file + '.approval.json', 'utf8')) as { file?: string; sha256?: string };
  if (approval.file !== files[0] || approval.sha256 !== createHash('sha256').update(readFileSync(file)).digest('hex')) {
    return [`the approval beside ${files[0]} does not name it and its bytes`];
  }
  const plain = join(w.root, 'premigration-inspect.db');
  writeFileSync(plain, file.endsWith('.br') ? brotliDecompressSync(readFileSync(file)) : readFileSync(file));
  const copy = open(plain);
  const problems: string[] = [];
  const check = copy.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
  if (check?.integrity_check !== 'ok') problems.push(`backup integrity_check: ${check?.integrity_check}`);
  if (JSON.stringify(stampsOf(copy)) !== JSON.stringify(meta.stamps)) problems.push('backup stamps differ from the fixture');
  problems.push(...preservationProblems(before, preservedState(copy, before)).map(p => `backup ${p}`));
  return problems;
}

let reference: ReturnType<typeof schemaOf> | undefined;
/** The tip schema, as a fresh install leaves it. */
async function freshSchema(): Promise<ReturnType<typeof schemaOf>> {
  if (reference) return reference;
  const w = world('upgrade-reference');
  const { error } = await startAndStop(w);
  expect(error).toBeUndefined();
  reference = schemaOf(open(w.dbPath));
  return reference;
}

describe('fresh install at the tip', () => {
  test('stamps match the manifest, no pre-migration backup, and a fixture made now would pass the privacy screen', async () => {
    const w = world('upgrade-fresh');
    const { state, error } = await startAndStop(w);
    expect(error).toBeUndefined();
    expect(state).toBeDefined();
    const db = open(w.dbPath);
    expect(stampsOf(db)).toEqual(manifest);
    expect(premigrationFiles(w)).toEqual([]);
    expect(schemaOf(db)).toEqual(await freshSchema());
    // Straight after the first start, not only once a second start has repaired them (commit 64eaad28).
    const indexes = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_files'")
      .all().map(row => row.name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_files_file_id', 'idx_files_section', 'idx_files_embedding_status']));

    // The seed a release fixture uses still runs at the tip, links included, and leaves nothing private.
    const writer = new Database(w.dbPath);
    cleanups.push(() => writer.close());
    loadExtensions(writer);
    const projectId = (writer.query("SELECT value FROM project_meta WHERE key = 'project_id'").get() as { value: string }).value;
    const seed = await seedUpgradeFixture(writer, projectId, w.project, new AttributedMockEmbeddingProvider());
    expect(seed.links).toBe(true);
    expect(writer.query('SELECT count(*) AS n FROM state_entries WHERE links IS NOT NULL').get()).toEqual({ n: 1 });
    expect(privacyFindings(writer).filter(f => f.table !== 'effective_config_snapshot')).toEqual([]);
  });
});

describe('every saved fixture upgrades to the tip', () => {
  test('at least one saved fixture is older than this build, so a real migration step runs', () => {
    expect(fixtures.length).toBeGreaterThan(0);
    expect(fixtures.some(meta => meta.schema < tip)).toBe(true);
  });

  for (const meta of fixtures) {
    test(`${meta.label} (schema ${meta.schema}): tip schema, state preserved, verified pre-migration backup`, async () => {
      const w = world(`upgrade-${meta.label}`);
      placeFixture(w, meta);
      const fixtureDb = open(w.dbPath);
      expect(privacyFindings(fixtureDb)).toEqual([]);
      expect(stampsOf(fixtureDb)).toEqual(meta.stamps);
      const before = preservedState(fixtureDb);
      fixtureDb.close();
      expect(before.state_entries!.rows.length).toBeGreaterThan(0);
      expect(before.state_history!.rows.length).toBeGreaterThan(0);
      expect(before.retrieval_feedback!.rows.length).toBeGreaterThan(0);

      const { state, error } = await startAndStop(w);
      expect(error).toBeUndefined();
      expect(state).toBeDefined();

      const upgraded = open(w.dbPath);
      expect(stampsOf(upgraded)).toEqual(manifest);
      expect(schemaOf(upgraded)).toEqual(await freshSchema());
      expect(preservationProblems(before, preservedState(upgraded, before))).toEqual([]);
      if (meta.schema < tip) {
        expect(premigrationBackupProblems(w, meta, before)).toEqual([]);
        const record = JSON.parse((upgraded.query("SELECT value FROM project_meta WHERE key = 'last_premigration_backup'")
          .get() as { value: string }).value);
        expect(record).toMatchObject({ from_version: meta.schema, to_version: tip });
        expect(existsSync(record.path)).toBe(true);
      } else {
        expect(premigrationFiles(w)).toEqual([]);
      }

      // A second start has nothing to migrate: no further backup.
      const again = await startAndStop(w);
      expect(again.error).toBeUndefined();
      expect(premigrationFiles(w)).toHaveLength(meta.schema < tip ? 1 : 0);
    });
  }
});

const oldest = fixtures.filter(meta => meta.schema < tip).sort((a, b) => a.schema - b.schema)[0];

describe('the pre-migration backup is a working recovery point', () => {
  test('restored with restore-backup.ts over another database, it upgrades again to the same state', async () => {
    const first = world('upgrade-recover-source');
    placeFixture(first, oldest!);
    const fixtureDb = open(first.dbPath);
    const before = preservedState(fixtureDb);
    fixtureDb.close();
    expect((await startAndStop(first)).error).toBeUndefined();
    const [backup] = premigrationFiles(first);
    expect(backup).toBeDefined();

    // The same project in a second folder, whose (closed, otherwise unrelated) database the restore replaces. It
    // carries the project's UUID: a pre-migration backup is restored only into the project it was taken of (round 8,
    // review R7-01).
    const second = world('upgrade-recover-target');
    const sourceDb = open(first.dbPath);
    const projectUuid = (sourceDb.query("SELECT value FROM project_meta WHERE key = 'project_uuid'").get() as { value: string }).value;
    sourceDb.close();
    const stale = new Database(second.dbPath);
    stale.exec('CREATE TABLE replaced_by_restore (x INTEGER)');
    stale.close();
    mkdirSync(second.backups, { recursive: true });
    copyFileSync(join(first.backups, backup!), join(second.backups, backup!));
    // With its approval (round 6): a pre-migration backup moved without one is not restored.
    copyFileSync(join(first.backups, backup! + '.approval.json'), join(second.backups, backup! + '.approval.json'));
    const restoreIt = () => Bun.spawnSync([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../scripts/restore-backup.ts'),
      '--project', second.project, '--backup-dir', second.backups, '--backup', backup!, '--confirm-closed', '--no-safety-copy'],
    { env: second.environment, stdout: 'pipe', stderr: 'pipe' });
    // While the target cannot be identified as this project, it is refused and left as it was.
    const unidentified = restoreIt();
    expect(unidentified.exitCode).toBe(1);
    expect(unidentified.stderr.toString()).toContain('cannot tell which project');
    const marked = new Database(second.dbPath);
    expect(marked.query("SELECT name FROM sqlite_master WHERE name = 'replaced_by_restore'").get()).not.toBeNull();
    marked.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
    marked.query("INSERT INTO project_meta (key, value) VALUES ('project_uuid', ?)").run(projectUuid);
    marked.close();
    const restore = restoreIt();
    expect(restore.stderr.toString()).toBe('');
    expect(restore.exitCode).toBe(0);
    expect(stampsOf(open(second.dbPath))).toEqual(oldest!.stamps);

    const { state, error } = await startAndStop(second);
    expect(error).toBeUndefined();
    expect(state).toBeDefined();
    const recovered = open(second.dbPath);
    expect(stampsOf(recovered)).toEqual(manifest);
    // Backups leave out the session and file indexes; startup's restore repair (ensureIndexTables) re-creates those
    // tables from its own DDL, which differs from the migrations' in index names and text. The unique-state schema
    // must match a fresh install exactly; the re-created index tables are compared by name only.
    const regenerable = new Set(['session_message_embeddings', 'project_files', 'project_file_manifest']);
    const split = (rows: ReturnType<typeof schemaOf>) => ({
      unique: rows.filter(row => !regenerable.has(row.tbl_name) && !/^(session_content_fts|project_files_fts)/.test(row.tbl_name)),
      tables: rows.filter(row => row.type === 'table' && regenerable.has(row.name)).map(row => row.name),
    });
    const got = split(schemaOf(recovered)), want = split(await freshSchema());
    expect(got.unique).toEqual(want.unique);
    expect(got.tables).toEqual(want.tables);
    expect(preservationProblems(before, preservedState(recovered, before))).toEqual([]);
  });
});

describe('refusals', () => {
  test('a database stamped newer than this build is refused and left byte-for-byte unchanged', async () => {
    const w = world('upgrade-newer');
    placeFixture(w, oldest!);
    const writer = new Database(w.dbPath);
    for (const m of manifest.filter(m => m.version > oldest!.schema)) writer.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
    writer.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(tip + 1, 'later');
    writer.close();
    const bytes = readFileSync(w.dbPath);
    const { state, error } = await startAndStop(w);
    expect(error).toBeUndefined(); // setup keeps only its warning carrier
    expect(state).toBeUndefined();
    expect(readFileSync(w.dbPath).equals(bytes)).toBe(true);
    expect(premigrationFiles(w)).toEqual([]);
  });

  test('a database with tables but no stamps is refused before any backup or change (review round 3)', async () => {
    const w = world('upgrade-unstamped');
    placeFixture(w, oldest!);
    const writer = new Database(w.dbPath); writer.exec('DROP TABLE schema_migrations'); writer.close();
    const bytes = readFileSync(w.dbPath);
    const { state, error, warnings } = await startAndStop(w);
    expect(error).toBeUndefined();
    expect(state).toBeUndefined();
    expect(warnings.map(event => event.selector)).toEqual(['disabled:backup_failed']);
    expect(outageToast(warnings[0]!).message).toContain('no record of the SAMS version that made them');
    // c259f876 backed it up as a step from 0, then committed migrations 1-10 before failing at 11.
    expect(readFileSync(w.dbPath).equals(bytes)).toBe(true);
    expect(premigrationFiles(w)).toEqual([]);
  });

  test('when the pre-migration backup cannot be written, the upgrade is refused with its cause and remedy, unmigrated', async () => {
    // backup_path names a file, so the backup folder cannot be created: as a read-only or missing drive would. Inside
    // the project, where a host limited to project roots admits it.
    const w = world('upgrade-blocked');
    const blocker = join(w.project, 'not-a-folder');
    writeFileSync(blocker, 'x');
    configure(w, { backup_path: blocker });
    placeFixture(w, oldest!);
    const { state, error, warnings } = await startAndStop(w);
    // SAMS stays off in this project and says why, as for a newer database; other plugins are not disturbed.
    expect(error).toBeUndefined();
    expect(state).toBeUndefined();
    expect(warnings.map(event => event.selector)).toEqual(['disabled:backup_failed']);
    const message = outageToast(warnings[0]!).message;
    expect(message).toContain(`from schema ${oldest!.schema} to ${tip}`);
    expect(message).toContain('The database was not upgraded');
    expect(message).toMatch(/needs about \d+(\.\d)? (MB|GB) free/);
    expect(message).toContain('"backup_path"');
    // Review R2-10: the exact file this start reads it from: the home's own when SAMS is limited to project roots.
    expect(message).toContain(`set "backup_path" in ${containedHost(w) ? w.homeSamsJson : w.projectSamsJson} to a folder with room`);
    expect(stampsOf(open(w.dbPath))).toEqual(oldest!.stamps);
  });
});

describe('negative controls: the checks fail when they should', () => {
  test('lost links and a lost history row are reported', async () => {
    const w = world('upgrade-control-links');
    expect((await startAndStop(w)).error).toBeUndefined();
    const db = new Database(w.dbPath);
    cleanups.push(() => db.close());
    loadExtensions(db);
    const projectId = (db.query("SELECT value FROM project_meta WHERE key = 'project_id'").get() as { value: string }).value;
    await seedUpgradeFixture(db, projectId, w.project, new AttributedMockEmbeddingProvider());
    const before = preservedState(db);
    expect(preservationProblems(before, preservedState(db, before))).toEqual([]);
    db.exec('UPDATE state_entries SET links = NULL');
    db.exec('DELETE FROM state_history WHERE id = (SELECT max(id) FROM state_history)');
    const problems = preservationProblems(before, preservedState(db, before));
    expect(problems.some(p => p.startsWith('state_entries:') && p.includes('column links changed'))).toBe(true);
    expect(problems.some(p => p.startsWith('state_history:') && p.includes('gone after the upgrade'))).toBe(true);
  });

  test('an upgrade without the pre-migration backup (initializePlugin alone) is refused, and the check reports it', async () => {
    const w = world('upgrade-control-nobackup');
    placeFixture(w, oldest!);
    const before = preservedState(open(w.dbPath));
    // Review round 3: the migration gate refuses it where it would migrate (core/migration-gate.ts)...
    expect(() => initializePlugin({ projectPath: w.project, environment: w.environment, embeddingProvider: null }))
      .toThrow(/MIGRATION_NOT_BACKED_UP/);
    expect(stampsOf(open(w.dbPath))).toEqual(oldest!.stamps);
    // ...and the harness's own backup check, which would have caught an unprotected upgrade, reports the absence.
    expect(premigrationBackupProblems(w, oldest!, before)).toEqual([
      `expected one pre-migration backup for ${oldest!.schema} -> ${tip}, found []`]);
  });
});
