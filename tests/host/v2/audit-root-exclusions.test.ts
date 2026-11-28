/**
 * Design audit SAMS-03 (2026-11-27): a folder the home's `projectRootsExclude` names inside an admitted project is a
 * hard exclusion for that project's file index. Opening the parent never walks, watches or indexes the excluded folder;
 * rows indexed there earlier are withheld from every read, the project's own and a peer's, and the parent's next start
 * removes them; a file quote check there reads nothing.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setup } from '../../../src/host/v2/server.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { projectRootsPolicy } from '../../../src/host/v2/project-roots.js';
import { closeCachedTargetDbs } from '../../../src/core/federation.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { readFileSourceReceipt } from '../../../src/files/source-state.js';
// A namespace import, so that on a build without SAMS-03 each test fails by itself rather than the file failing to load.
import * as scope from '../../../src/files/scope.js';
import { fileCheckSession, nodeLocatorFs, type LocatorFs } from '../../../src/files/locator-check.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';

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
const call = (sessionID = 'ses_audit_a03'): any => ({ id: `call-${sessionID}`, sessionID, messageID: `msg-${sessionID}`,
  agent: 'state-manager', signal: new AbortController().signal, progress: async () => {} });
async function fileSearch(h: ReturnType<typeof fakeHost>, args: object) {
  const result: any = await h.tools.get('file_search')!.execute(args, call());
  return JSON.parse(result.content[0].text as string) as { results: Array<{ file_path: string }> };
}
async function waitFor(check: () => boolean, ms = 15_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return check();
}
const manifest = (state: SAMSPluginState) => state.db!.query<{ file_path: string }, []>(
  'SELECT file_path FROM project_file_manifest ORDER BY file_path').all().map(row => row.file_path);
const ready = (state: SAMSPluginState) => readFileSourceReceipt(state.db!)?.state === 'ready';
const MARK = 'quillon excluded-folder marker';

test('SAMS-03: an admitted parent never indexes, serves or keeps its excluded child folder; a peer is not served it either', async () => {
  const f = home('audit-a03-parent'), parent = f.directory, peer = join(f.root, 'peer');
  // Two excluded folders: one at the top of the project, whose watch is never armed, and one inside a watched folder,
  // whose events still arrive and are dropped.
  const scratch = join(parent, 'scratch'), nested = join(parent, 'kept', 'private');
  for (const folder of [join(scratch, 'deep'), nested, join(parent, 'scratchpad'), peer]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(scratch, 'secret.md'), `# Scratch\n\nThe ${MARK} in the excluded folder.\n`);
  writeFileSync(join(scratch, 'deep', 'deeper.md'), `# Deeper\n\nThe ${MARK} further down.\n`);
  writeFileSync(join(nested, 'early.md'), `# Private\n\nThe ${MARK} in the nested excluded folder.\n`);
  writeFileSync(join(parent, 'kept', 'notes.md'), `# Kept\n\nThe ${MARK} in an ordinary folder.\n`);
  // A sibling whose name only begins with the excluded folder's name stays in.
  writeFileSync(join(parent, 'scratchpad', 'pad.md'), `# Pad\n\nThe ${MARK} beside it.\n`);
  writeFileSync(join(peer, 'peer.md'), '# Peer\n\nNothing here.\n');
  const served = (rows: Array<{ file_path: string }>) => rows.map(row => row.file_path).filter(path => path.includes('/')).sort();
  const kept = ['kept/notes.md', 'scratchpad/pad.md'];
  const before = ['kept/notes.md', 'kept/private/early.md', 'scratch/deep/deeper.md', 'scratch/secret.md', 'scratchpad/pad.md'];

  // 1. The parent indexed with no exclusion: the children's files are in its index (the earlier rows).
  const open = { projectRoots: [f.root], federationRoot: f.root };
  const first = await start(f, parent, open);
  expect(await waitFor(() => ready(first.state) && manifest(first.state).length === before.length)).toBe(true);
  expect(manifest(first.state)).toEqual(before);
  const parentId = first.state.db!.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get()!.value;
  await first.cleanup();

  // 2. The children are excluded later, and the parent is not reopened. A peer's cross-project search reads the
  //    parent's index as it stands, and is not served the children's rows.
  const closed = { ...open, projectRootsExclude: [scratch, nested] };
  const other = await start(f, peer, closed);
  expect(await waitFor(() => ready(other.state))).toBe(true);
  const fromPeer = await fileSearch(other.h, { query: MARK, cross_project: true, max_results: 20 });
  expect(served(fromPeer.results)).toEqual(kept);
  // Review round 1 (MUST 5): the peer's status of the parent reads this home's exclusions for it; its own does not.
  const statusText = async (args: object) => {
    const result: any = await other.h.tools.get('sams_status')!.execute(args, call('ses_audit_a03_status'));
    return result.content[0].text as string;
  };
  expect(await statusText({ projects: [parentId] })).toContain('excluded_folders');
  expect(await statusText({})).not.toContain('excluded_folders');
  await other.cleanup();

  // 3. The parent reopened under the exclusion: its next start removes the child's rows, its own reads never serve them,
  //    and a later file in the child is not indexed while one beside it is.
  const again = await start(f, parent, closed);
  expect(await waitFor(() => ready(again.state) && manifest(again.state).length === 2)).toBe(true);
  expect(manifest(again.state)).toEqual(kept);
  expect(served((await fileSearch(again.h, { query: MARK, max_results: 20 })).results)).toEqual(kept);
  expect(served((await fileSearch(again.h, { query: MARK, cross_project: true, max_results: 20 })).results)).toEqual(kept);
  // Review round 1: the removal is physical, not only withheld at read: no chunk outlives its manifest row, and the
  // keyword index holds the two kept files' chunks only.
  const one = (sql: string) => again.state.db!.query<{ n: number }, []>(sql).get()!.n;
  expect(one('SELECT COUNT(*) AS n FROM project_files WHERE file_id NOT IN (SELECT id FROM project_file_manifest)')).toBe(0);
  expect(one("SELECT COUNT(*) AS n FROM project_files_fts WHERE project_files_fts MATCH 'quillon'")).toBe(2);
  expect(await waitFor(() => !!again.state.fileWatcher)).toBe(true);
  // The watcher queues a change and processes it after a 30 s quiet period; read its queue, then flush it, as
  // tests/files/v2-watcher.test.ts does. The pause separates the start's own events from the writes.
  const watcher = again.state.fileWatcher as unknown as { dirtyFiles: Map<string, object>; flushPendingFiles(): number };
  await new Promise(resolve => setTimeout(resolve, 1200));
  writeFileSync(join(scratch, 'later.md'), `# Later\n\nThe ${MARK} written after the start.\n`);
  writeFileSync(join(scratch, 'deep', 'later.md'), `# Later deep\n\nThe ${MARK} written after the start.\n`);
  writeFileSync(join(nested, 'later.md'), `# Later private\n\nThe ${MARK} written after the start.\n`);
  writeFileSync(join(parent, 'kept', 'later.md'), `# Later kept\n\nThe ${MARK} written after the start.\n`);
  expect(await waitFor(() => watcher.dirtyFiles.has('kept/later.md'))).toBe(true);
  // Events written in the same turn have arrived by now.
  await new Promise(resolve => setTimeout(resolve, 500));
  expect([...watcher.dirtyFiles.keys()].sort()).toEqual(['kept/later.md']);
  watcher.flushPendingFiles();
  expect(manifest(again.state)).toEqual(['kept/later.md', ...kept].sort());
}, 60_000);

test('SAMS-03: the policy lists only the excluded folders inside a project, relative and in its comparison form', () => {
  const f = fixture('audit-a03-policy');
  const inside = join(f.directory, 'Scratch'), nested = join(f.directory, 'a', 'b'), elsewhere = join(f.root, 'elsewhere');
  const policy = projectRootsPolicy({ projectRoots: [f.root], projectRootsExclude: [inside, nested, elsewhere] });
  const windows = process.platform === 'win32';
  // A folder elsewhere is not listed for the project.
  expect(policy.excludedWithin(f.directory).sort()).toEqual([windows ? 'scratch' : 'Scratch', 'a/b'].sort());
  expect(policy.excludedWithin(join(f.root, 'peer'))).toEqual([]);
  expect(policy.excludedWithin(f.root).sort()).toEqual(
    [windows ? 'project/scratch' : 'project/Scratch', 'project/a/b', 'elsewhere'].sort());
  expect(projectRootsPolicy({ projectRoots: [f.root] }).excludedWithin(f.directory)).toEqual([]);
  // Review round 1 (MUST 2): a folder the home refuses is never read with an empty list. Excluded itself, below an
  // exclusion, outside the roots, roots unset or options invalid: each throws, so the caller refuses that source.
  const refusing = projectRootsPolicy({ projectRoots: [f.root], projectRootsExclude: [f.directory] });
  expect(() => refusing.excludedWithin(f.directory)).toThrow(/does not admit \(excluded\)/);
  expect(() => refusing.excludedWithin(join(f.directory, 'deeper'))).toThrow(/excluded/);
  expect(() => policy.excludedWithin(join(f.root, '..'))).toThrow(/outside/);
  expect(() => projectRootsPolicy({}).excludedWithin(f.directory)).toThrow(/unset/);
  expect(() => projectRootsPolicy({ projectRoots: ['relative'] }).excludedWithin(f.directory)).toThrow(/invalid/);
});

test('SAMS-03: under a bound policy an unknown project folder refuses; with none bound there are no exclusions', async () => {
  // Imported here, so that on a build without SAMS-03 this test fails by itself.
  const roots = await import('../../../src/core/root-exclusions.js');
  const { Database } = await import('bun:sqlite');
  const bound = new Database(':memory:'), unbound = new Database(':memory:');
  cleanups.push(() => bound.close(), () => unbound.close());
  roots.bindRootExclusions(bound, () => ['scratch']);
  expect(roots.rootExclusionsFrom(bound, 'C:/any')).toEqual(['scratch']);
  for (const root of [undefined, null, '']) expect(() => roots.rootExclusionsFrom(bound, root)).toThrow(/without knowing its folder/);
  expect(roots.rootExclusionsFrom(unbound, undefined)).toEqual([]);
  expect(roots.rootExclusionsFrom(null, 'C:/any')).toEqual([]);
});

test('SAMS-03: FileScope treats the excluded folders as hard exclusions, by folder boundary, without changing the fingerprint', () => {
  const plain = new scope.FileScope({ file_include_patterns: ['**/*.md'] });
  const closed = new scope.FileScope({ file_include_patterns: ['**/*.md'], file_root_exclusions: ['scratch/', 'a/b'] });
  expect(closed.classify('scratch', true)).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  expect(closed.classify('scratch/x.md')).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  expect(closed.classify('a/b/c/x.md')).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  expect(closed.classify('a', true)).toMatchObject({ selected: true });
  expect(closed.classify('scratchpad/x.md')).toMatchObject({ selected: true });
  expect(closed.classify('a/bc/x.md')).toMatchObject({ selected: true });
  expect(closed.hardNameAllowed('scratch/x.md')).toBe(false);
  expect(closed.hardNameAllowed('kept/x.md')).toBe(true);
  expect(closed.fingerprint).toBe(plain.fingerprint);
  expect(scope.underRootExclusion('Scratch/x.md', ['scratch'], true)).toBe(true);
  expect(scope.underRootExclusion('Scratch/x.md', ['scratch'], false)).toBe(false);
});

test('SAMS-03: a file quote check in an excluded folder is outside the project and reads nothing there', async () => {
  const f = fixture('audit-a03-locator');
  mkdirSync(join(f.directory, 'scratch'), { recursive: true }); mkdirSync(join(f.directory, 'kept'), { recursive: true });
  writeFileSync(join(f.directory, 'scratch', 'secret.md'), 'the needle\n');
  writeFileSync(join(f.directory, 'kept', 'notes.md'), 'the needle\n');
  const real = await nodeLocatorFs(), touched: string[] = [];
  const fs: LocatorFs = {
    lstat: path => { touched.push(path); return real.lstat(path); },
    realpath: path => { touched.push(path); return real.realpath(path); },
    read: (path, max) => { touched.push(path); return real.read(path, max); },
  };
  const session = fileCheckSession(f.directory, fs, () => 0, undefined, { rootExclusions: ['scratch'] });
  expect(await session.check({ path: 'scratch/secret.md', quote: 'needle' })).toEqual({ file: 'outside_project' });
  // Another case: the excluded folder itself on a case-insensitive volume (Windows; macOS; WSL's /mnt/c), where it is
  // refused (off Windows by folder identity, which looks at the folder but reads nothing in it); a missing folder elsewhere.
  const caseInsensitive = process.platform === 'win32' || existsSync(join(f.directory, 'SCRATCH'));
  expect(await session.check({ path: 'Scratch/secret.md' })).toEqual(caseInsensitive
    ? { file: 'outside_project' } : { file: 'file_not_found' });
  // Nothing inside the excluded folder was looked at, under either spelling (relative to the project: a temporary
  // folder's own path may hold a `scratch` folder).
  expect(touched.filter(path => relative(f.directory, path).replaceAll('\\', '/').toLowerCase().startsWith('scratch/'))).toEqual([]);
  expect(await session.check({ path: 'kept/notes.md', quote: 'needle' })).toEqual({ file: 'present_once' });
  const open = fileCheckSession(f.directory, real, () => 0);
  expect(await open.check({ path: 'scratch/secret.md', quote: 'needle' })).toEqual({ file: 'present_once' });
});
