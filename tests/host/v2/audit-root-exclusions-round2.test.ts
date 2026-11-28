/**
 * Design audit SAMS-03, review round 2 (2026-11-27). Two spellings the round-1 fix still compared as text:
 * - a row stored under another spelling of an excluded folder (an 8.3 short name) before this home reconciles: no read
 *   serves it, no filter matches it, and status does not name it (Windows; the review's round2-stale-alias probe);
 * - an exclusion configured through another spelling of the project's own folder on a case-insensitive volume, and a
 *   stored row, folder or quote-check path in another case (Linux on WSL's /mnt/c; the review's round2-wsl-case probe).
 *   That test checks something only where the test's temporary folder is on such a volume.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { setup } from '../../../src/host/v2/server.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { projectRootsPolicy } from '../../../src/host/v2/project-roots.js';
import { closeCachedTargetDbs } from '../../../src/core/federation.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { readFileSourceReceipt } from '../../../src/files/source-state.js';
import { hasMatchingManifest, manifestFilterSql, searchFileProject } from '../../../src/files/search-snapshot.js';
import { initializeProjectDatabase } from '../../../src/core/migrations.js';
import { planFileSourceReconciliation, processFileSourcePlan } from '../../../src/files/reconcile.js';
import { fileCheckSession, nodeLocatorFs } from '../../../src/files/locator-check.js';
// A namespace import, so that on a build without these changes each test fails by itself.
import * as scope from '../../../src/files/scope.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';

const windows = process.platform === 'win32';
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeCachedTargetDbs(); setRemoteDatabaseAdmission(); resetEmbeddingHealthForTests();
});
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
function home(label: string) {
  const f = fixture(label), xdg = join(f.root, 'config');
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  const environment = { ...f.environment, XDG_CONFIG_HOME: xdg, SAMS_WORKSPACE_ROOT: f.root };
  json(join(xdg, 'opencode/sams.json'), { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, file_include_patterns: ['**/*.md'] });
  json(join(f.config, 'sams.json'), { backup_enabled: false });
  return { ...f, environment };
}
async function start(f: ReturnType<typeof home>, directory: string, options: object) {
  const h = fakeHost(directory); h.options = options as Record<string, unknown>;
  h.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }];
  let state: SAMSPluginState | undefined;
  const cleanup = await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, value) { state = value; } });
  cleanups.push(cleanup);
  return { h, state: state!, cleanup };
}
let serial = 0;
async function call(h: ReturnType<typeof fakeHost>, tool: string, args: object): Promise<any> {
  const sessionID = `ses_audit_a03_r2_${++serial}`;
  const result: any = await h.tools.get(tool)!.execute(args, { id: `call-${sessionID}`, sessionID, messageID: `msg-${sessionID}`,
    agent: 'state-manager', signal: new AbortController().signal, progress: async () => {} } as any);
  return JSON.parse(result.content[0].text as string);
}
async function waitFor(check: () => boolean, ms = 15_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return check();
}
const manifest = (state: SAMSPluginState) => state.db!.query<{ file_path: string }, []>(
  'SELECT file_path FROM project_file_manifest ORDER BY file_path').all().map(row => row.file_path);
const ready = (state: SAMSPluginState) => readFileSourceReceipt(state.db!)?.state === 'ready';
const served = (out: { results: Array<{ file_path: string }> }) => out.results.map(row => row.file_path).sort();
/** The 8.3 short name of `folder`, or null when the volume makes none. */
function shortName(folder: string): string | null {
  const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${folder.replaceAll("'", "''")}').ShortPath`],
    { encoding: 'utf8', windowsHide: true }).stdout.trim();
  const leaf = out.split('\\').at(-1) ?? '';
  return leaf && leaf.toLowerCase() !== folder.split(/[\\/]/).at(-1)!.toLowerCase() ? leaf : null;
}

test.skipIf(!windows)('SAMS-03 round 2: a row stored under a short name of an excluded folder is not served, matched or named before reconciliation (Windows)', async () => {
  const f = home('audit-a03-r2-stale'), parent = f.directory, peer = join(f.root, 'peer');
  const hidden = join(parent, 'Private Long Folder'), kept = join(parent, 'kept');
  for (const folder of [hidden, kept, peer]) mkdirSync(folder, { recursive: true });
  const alias = shortName(hidden);
  if (!alias) { console.warn('SAMS-03 round 2: this volume makes no 8.3 names; nothing to check'); return; }
  writeFileSync(join(kept, 'control.md'), '# Seen\n\nemberquillon admitted\n');
  const open = { projectRoots: [f.root], federationRoot: f.root };
  const closed = { ...open, projectRootsExclude: [hidden] };
  const excluded = projectRootsPolicy(closed).excludedWithin(parent);
  expect(excluded).toEqual(['private long folder']);

  // An open producer stores both files under the short spelling, through its real watcher; no row is hand-edited.
  const old = await start(f, parent, open);
  expect(await waitFor(() => ready(old.state) && !!old.state.fileWatcher && manifest(old.state).length === 1)).toBe(true);
  writeFileSync(join(hidden, 'hidden.md'), '# Seen\n\nemberquillon boundary marker\n');
  writeFileSync(join(hidden, 'fault.md'), 'binary\0fixture');
  const watcher = old.state.fileWatcher as unknown as { handleEvent(name: string, event: string): void; flushPendingFiles(): number };
  watcher.handleEvent(`${alias}/hidden.md`, 'change'); watcher.handleEvent(`${alias}/fault.md`, 'change');
  watcher.flushPendingFiles();
  expect(manifest(old.state)).toEqual([`${alias}/fault.md`, `${alias}/hidden.md`, 'kept/control.md']);
  const parentId = old.state.db!.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get()!.value;
  const query = { query: 'emberquillon', max_results: 20 };

  // A peer under the exclusion: neither its search nor its status of the parent shows the short-spelling rows.
  const other = await start(f, peer, closed);
  expect(await waitFor(() => ready(other.state))).toBe(true);
  const fromPeer = await call(other.h, 'file_search', { ...query, project_ids: [parentId] });
  expect(served(fromPeer)).toEqual(['kept/control.md']);
  expect(fromPeer.total_matches).toBe(1);
  const [status] = (await call(other.h, 'sams_status', { projects: [parentId] })).projects;
  expect(status.file_index.excluded_folders).toContain('are not named here');
  expect(JSON.stringify(status)).not.toContain(alias);

  // The parent reopened under the exclusion while the open producer still holds its index: no reconciliation runs yet.
  const restricted = await start(f, parent, closed);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(!!restricted.state.fileWatcher).toBe(false);
  expect(manifest(restricted.state)).toContain(`${alias}/hidden.md`);
  expect(served(await call(restricted.h, 'file_search', query))).toEqual(['kept/control.md']);
  // A filter matching only the short-spelling rows is no match, so it could not start query inference.
  const filter = (pattern: string) => manifestFilterSql({ query: 'emberquillon', file_path_pattern: pattern } as any);
  expect(hasMatchingManifest(restricted.state.db!, filter(`${alias}/*`), excluded, parent)).toBe(false);
  expect(hasMatchingManifest(restricted.state.db!, filter('kept/*'), excluded, parent)).toBe(true);
  // With no project folder to look the name up in, the short spelling is withheld rather than admitted.
  expect(hasMatchingManifest(restricted.state.db!, filter(`${alias}/*`), excluded)).toBe(false);
  // Control: with no exclusion, the same filter matches.
  expect(hasMatchingManifest(restricted.state.db!, filter(`${alias}/*`), [], parent)).toBe(true);

  // Once the open producer lets go, this home reconciles under its policy and the rows leave the index.
  await old.cleanup();
  expect(await waitFor(() => ready(restricted.state) && manifest(restricted.state).length === 1)).toBe(true);
  expect(manifest(restricted.state)).toEqual(['kept/control.md']);
}, 60_000);

test.skipIf(!windows)('SAMS-03 round 2: the stored-name filter looks up a possible alias and admits a real folder named like one (Windows)', () => {
  const f = fixture('audit-a03-r2-filter'), root = f.directory;
  const hidden = join(root, 'Private Long Folder'), tilde = join(root, 'notes~1');
  for (const folder of [hidden, tilde]) mkdirSync(folder, { recursive: true });
  for (const file of [join(hidden, 'near.md'), join(tilde, 'real.md')]) writeFileSync(file, '# x\n');
  const alias = shortName(hidden);
  const withheld = scope.rootExclusionFilter(root, ['private long folder'])!;
  expect(withheld('Private Long Folder/near.md')).toBe(true);
  expect(withheld('Private Long Folder./near.md')).toBe(true);
  if (alias) expect(withheld(`${alias}/near.md`)).toBe(true);
  expect(withheld('notes~1/real.md')).toBe(false);
  expect(withheld('GONE~1/missing.md')).toBe(true);
  expect(withheld('kept/plain.md')).toBe(false);
  expect(scope.rootExclusionFilter(root, [])).toBeNull();
  const unrooted = scope.rootExclusionFilter(undefined, ['private long folder'])!;
  expect(unrooted('notes~1/real.md')).toBe(true);
  expect(unrooted('kept/plain.md')).toBe(false);
});

test('SAMS-03 round 2: which stored names could be another spelling of an excluded folder', () => {
  const candidate = scope.rootExclusionAliasCandidate;
  expect(candidate('kept/x.md', [], false)).toBe(false);
  expect(candidate('PRIVAT~1/x.md', ['private long folder'], true)).toBe(true);
  expect(candidate('PRIVAT~1/x.md', ['private long folder'], false)).toBe(true);
  expect(candidate('scratch./x.md', ['scratch'], true)).toBe(true);
  expect(candidate('scratch /x.md', ['scratch'], true)).toBe(true);
  expect(candidate('Scratch/x.md', ['scratch'], false)).toBe(true);
  expect(candidate('scratch/x.md', ['Scratch'], false)).toBe(true);
  expect(candidate('Scratchpad/x.md', ['scratch'], false)).toBe(false);
  expect(candidate('kept/x.md', ['scratch'], false)).toBe(false);
  expect(candidate('kept/x.md', ['scratch'], true)).toBe(false);
  // Round 3: names a filesystem folds together though JavaScript lower-cases them apart, and Unicode normalisation.
  expect(candidate('Review Aσ/x.md', ['review aς'], true)).toBe(true);
  expect(candidate('items/x.md', ['ıtems'], true)).toBe(true);
  expect(candidate('scratch/x.md', ['ſcratch'], true)).toBe(true);
  expect(candidate('cafe\u0301/x.md', ['caf\u00e9'], false)).toBe(true);
  expect(candidate('kept/x.md', ['ſcratch'], true)).toBe(false);
  expect(candidate('Review Ab/x.md', ['review aς'], true)).toBe(false);
});

test.skipIf(!windows)('SAMS-03 round 3: a stored name NTFS folds to an excluded folder, though JavaScript lower-cases it apart, is withheld (Windows)', async () => {
  const f = fixture('audit-a03-r3-fold'), project = f.directory;
  const first = 'Review Aσ', renamed = 'Review AΣ';
  for (const folder of [first, 'kept']) mkdirSync(join(project, folder), { recursive: true });
  writeFileSync(join(project, first, 'hidden.md'), '# Test\n\nemberquillon in the folder\n');
  writeFileSync(join(project, 'kept', 'kept.md'), '# Test\n\nemberquillon kept\n');
  const db = new Database(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    const include = { file_include_patterns: ['**/*.md'] };
    // Indexed by the ordinary walk under the first spelling; then the folder is renamed in case only, and excluded.
    await processFileSourcePlan(db, project, await planFileSourceReconciliation(db, project, new scope.FileScope(include)));
    const stored = () => db.query<{ file_path: string }, []>('SELECT file_path FROM project_file_manifest ORDER BY file_path').all()
      .map(row => row.file_path);
    expect(stored()).toEqual([`${first}/hidden.md`, 'kept/kept.md']);
    renameSync(join(project, first), join(project, renamed));
    expect(readdirSync(project)).toContain(renamed);
    const excluded = projectRootsPolicy({ projectRoots: [f.root], projectRootsExclude: [join(project, renamed)] }).excludedWithin(project);
    expect(excluded).toEqual(['review aς']);
    // The gap: in JavaScript's lower case the stored spelling is not under the excluded folder's.
    expect(`${first}/hidden.md`.toLowerCase().startsWith(`${excluded[0]}/`)).toBe(false);
    const read = (config: object) => served(searchFileProject(db, { query: 'emberquillon', max_results: 20 }, 'p', null,
      config as any, { sourceRoot: project }));
    expect(read(include)).toEqual([`${first}/hidden.md`, 'kept/kept.md']);
    const config = { ...include, file_root_exclusions: excluded };
    expect(read(config)).toEqual(['kept/kept.md']);
    expect(scope.rootExclusionFilter(project, excluded)!(`${first}/hidden.md`)).toBe(true);
    // This home's reconciliation removes the row.
    await processFileSourcePlan(db, project, await planFileSourceReconciliation(db, project, new scope.FileScope(config)));
    expect(stored()).toEqual(['kept/kept.md']);
  } finally { db.close(true); }
}, 60_000);

// Off Windows only: there canonical() already folds case. It checks something only where the test's temporary folder is
// on a case-insensitive volume (macOS's default; on WSL, run the supervisor with SAMS_TEST_SYSTEM_TEMP_ROOT under /mnt/c).
test.skipIf(windows)('SAMS-03 round 2: another case of the project folder or of an excluded folder keeps the exclusion (case-insensitive volume)', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sams-a03-r2-'));
  try {
    const project = join(sandbox, 'Project'), aliasRoot = join(sandbox, 'pROJECT');
    for (const folder of ['Private/deep', 'PrivateNearby']) mkdirSync(join(project, folder), { recursive: true });
    const hidden = 'Private/deep/probe.md', kept = 'PrivateNearby/kept.md';
    for (const name of [hidden, kept]) writeFileSync(join(project, name), '# Test\n\nemberquillon fixture words\n');
    const id = (path: string) => { try { const { dev, ino } = statSync(path, { bigint: true }); return `${dev}:${ino}`; } catch { return null; } };
    if (id(aliasRoot) === null || id(project) !== id(aliasRoot)) {
      console.warn(`SAMS-03 round 2: ${sandbox} is case-sensitive; nothing to check`); return;
    }
    const policy = (excluded: string) => projectRootsPolicy({ projectRoots: [sandbox], projectRootsExclude: [excluded] });
    // Round 5: a sibling link to the folder, listed before it, is not the folder's directory entry.
    symlinkSync(join(project, 'Private'), join(project, '00-link-to-private'), 'dir');

    // MUST 2: an exclusion spelled through another case of the project's folder is still the project's.
    expect(policy(join(aliasRoot, 'Private')).excludedWithin(project)).toEqual(['Private']);
    expect(policy(join(aliasRoot, 'Private')).refusal(join(project, 'Private', 'deep'))).toBe('excluded');
    expect(() => policy(aliasRoot).excludedWithin(project)).toThrow(/excluded/);

    /** Optionally index with no exclusion first, then `between`, then list the exclusions, read, reconcile and read. */
    const run = async (exclusionsOf: () => string[], storeFirst = false, between?: () => void) => {
      const db = new Database(':memory:');
      const walked: string[] = [];
      try {
        db.exec('PRAGMA foreign_keys=ON');
        expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
        if (storeFirst) await processFileSourcePlan(db, project,
          await planFileSourceReconciliation(db, project, new scope.FileScope({ file_include_patterns: ['**/*.md'] })));
        const stored = db.query<{ file_path: string }, []>('SELECT file_path FROM project_file_manifest ORDER BY file_path').all()
          .map(row => row.file_path);
        between?.();
        const listed = exclusionsOf();
        const config = { file_include_patterns: ['**/*.md'], file_root_exclusions: listed };
        const before = searchFileProject(db, { query: 'emberquillon', max_results: 20 }, 'p', null, config, { sourceRoot: project });
        const plan = await planFileSourceReconciliation(db, project, new scope.FileScope(config), {
          readDirectory: (dir: string) => { walked.push(dir.slice(project.length)); return readdirSync(dir, { withFileTypes: true }); },
        });
        await processFileSourcePlan(db, project, plan);
        const after = searchFileProject(db, { query: 'emberquillon', max_results: 20 }, 'p', null, config, { sourceRoot: project });
        return { listed, stored, walked, before: served(before), after: served(after) };
      } finally { db.close(true); }
    };
    const enters = (walked: string[], folder: string) => walked.some(dir => dir.toLowerCase() === `/${folder}` || dir.toLowerCase().startsWith(`/${folder}/`));
    // The policy's list for the alias spelling, through the walk and both reads.
    const fresh = await run(() => policy(join(aliasRoot, 'Private')).excludedWithin(project));
    expect(fresh.after).toEqual([kept]);
    expect(enters(fresh.walked, 'private')).toBe(false);
    // Round 4: an exclusion typed in another case than the folder on disk is listed as the folder's own entry.
    expect(policy(join(project, 'private')).excludedWithin(project)).toEqual(['Private']);
    // A folder renamed in case only after its rows were stored, then excluded: the list names the entry as it is now, the
    // rows stored under the old case are withheld before reconciliation (by identity), the walk does not enter the folder,
    // and the reconciliation removes them.
    const renamed = await run(() => policy(join(project, 'PRIVATE')).excludedWithin(project), true,
      () => renameSync(join(project, 'Private'), join(project, 'PRIVATE')));
    expect(renamed.stored).toEqual([hidden, kept]);
    expect(renamed.listed).toEqual(['PRIVATE']);
    expect(renamed.before).toEqual([kept]);
    expect(renamed.after).toEqual([kept]);
    expect(enters(renamed.walked, 'private')).toBe(false);

    // Round 4: an exclusion configured by an 8.3 short name (WSL's /mnt/c exposes them) is listed under the long name, so
    // rows stored under the long name are withheld. The short name comes from Windows, when interop is available.
    const long = 'Private Long Folder';
    mkdirSync(join(project, long));
    writeFileSync(join(project, long, 'long.md'), '# Test\n\nemberquillon in the long folder\n');
    symlinkSync(join(project, long), join(project, '00-link-to-long'), 'dir');
    const windowsPath = spawnSync('wslpath', ['-w', join(project, long)], { encoding: 'utf8' }).stdout?.trim();
    const shortPath = windowsPath ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${windowsPath.replaceAll("'", "''")}').ShortPath`],
      { encoding: 'utf8', windowsHide: true }).stdout?.trim() : '';
    const short = shortPath?.split('\\').at(-1) ?? '';
    if (short && short !== long && id(join(project, short)) === id(join(project, long))) {
      const shortly = await run(() => policy(join(project, short)).excludedWithin(project), true);
      expect(shortly.listed).toEqual([long]);
      expect(shortly.stored).toContain(`${long}/long.md`);
      expect(shortly.before).not.toContain(`${long}/long.md`);
      expect(shortly.after).not.toContain(`${long}/long.md`);
    } else console.warn('SAMS-03 round 4: no 8.3 name reachable from here; the short-name exclusion is not checked');

    // The quote check: an excluded folder that appears during a call, in another case than the one configured.
    const fs = await nodeLocatorFs();
    const unborn = policy(join(project, 'futureprivate')).excludedWithin(project);
    const session = fileCheckSession(project, fs, () => 0, undefined, { rootExclusions: unborn });
    expect(await session.check({ path: kept, quote: 'emberquillon' })).toEqual({ file: 'present_once' });
    mkdirSync(join(project, 'FuturePrivate'));
    writeFileSync(join(project, 'FuturePrivate', 'new.md'), '# Test\n\nemberquillon appeared later\n');
    expect(await session.check({ path: 'FuturePrivate/new.md', quote: 'emberquillon' })).toEqual({ file: 'outside_project' });
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
}, 60_000);
