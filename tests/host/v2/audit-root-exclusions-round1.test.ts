/**
 * Design audit SAMS-03, review round 1 (2026-11-27). The cases the first round's tests did not separate:
 * - a registered project inside an excluded folder whose storage passes admission through a link, read from a peer;
 * - another spelling of an excluded folder (an 8.3 short name on Windows), through the real watcher and reconcile;
 * - which top-level folders the watcher arms, and that a nested event inside an armed folder arrives and is dropped;
 * - FileScope and the quote check comparing folders by identity, where realpath keeps a name as spelled.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setup } from '../../../src/host/v2/server.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { projectRootsPolicy } from '../../../src/host/v2/project-roots.js';
import { closeCachedTargetDbs } from '../../../src/core/federation.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { readFileSourceReceipt } from '../../../src/files/source-state.js';
import { watchProjectFiles } from '../../../src/host/v2/file-watcher.js';
// Namespace imports, so that on a build without these changes each test fails by itself.
import * as scope from '../../../src/files/scope.js';
import * as locator from '../../../src/files/locator-check.js';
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
  const sessionID = `ses_audit_a03_r1_${++serial}`;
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
/** The 8.3 short name of `folder`, or null when the volume makes none. */
function shortName(folder: string): string | null {
  const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${folder.replaceAll("'", "''")}').ShortPath`],
    { encoding: 'utf8', windowsHide: true }).stdout.trim();
  const leaf = out.split('\\').at(-1) ?? '';
  return leaf && leaf.toLowerCase() !== folder.split(/[\\/]/).at(-1)!.toLowerCase() ? leaf : null;
}

test('SAMS-03 round 1: a project registered inside an excluded folder is not read from a peer, even with its storage linked elsewhere', async () => {
  const f = home('audit-a03-r1-refused'), parent = f.directory, dropped = join(parent, 'scratch');
  const peer = join(f.root, 'peer'), storage = join(f.root, 'bound-storage');
  for (const folder of [dropped, peer, storage]) mkdirSync(folder, { recursive: true });
  // The excluded project's .state is a link to an admitted folder, so its database passes storage admission.
  symlinkSync(storage, join(dropped, '.state'), windows ? 'junction' : 'dir');
  writeFileSync(join(dropped, 'hidden.md'), '# Observe\n\ndeltaquillon fixture only\n');
  const open = { projectRoots: [f.root], federationRoot: f.root };
  const closed = { ...open, projectRootsExclude: [dropped] };
  const policy = projectRootsPolicy(closed);
  expect(policy.refusal(dropped)).toBe('excluded');
  expect(policy.refusal(join(dropped, '.state', 'sams.db'))).toBeNull();
  expect(() => policy.excludedWithin(dropped)).toThrow(/does not admit \(excluded\)/);

  // Registered and indexed while it was admitted.
  const excluded = await start(f, dropped, open);
  expect(await waitFor(() => ready(excluded.state) && manifest(excluded.state).length === 1)).toBe(true);
  const query = { query: 'deltaquillon', max_results: 20 };
  expect((await call(excluded.h, 'file_search', query)).results.map((row: any) => row.file_path)).toEqual(['hidden.md']);
  await excluded.cleanup();

  const other = await start(f, peer, closed);
  expect(await waitFor(() => ready(other.state))).toBe(true);
  const searched = await call(other.h, 'file_search', { ...query, project_ids: ['scratch'] });
  expect(searched.results).toEqual([]);
  expect(searched.total_matches).toBe(0);
  expect(searched.sources.not_searched).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'error' })]));
  // The write still reaches the linked database (storage admission is a separate rule), but its file link is not checked.
  const write = await call(other.h, 'sams_write', { type: 'observation', content: 'Synthetic link to the linked-storage fixture.',
    skip_audn: true, target_project: 'scratch', links: [{ rel: 'relies_on', file: 'hidden.md', quote: 'deltaquillon fixture only' }] });
  expect(write.links?.added?.[0]?.observed).toEqual({ not_checked: 'fault' });
  const links = await call(other.h, 'sams_links', { entry_id: `scratch:${String(write.entry_id).split(':').at(-1)}`, check_files: true });
  expect(links.rows?.[0]?.observed).toEqual({ not_checked: 'fault' });
}, 60_000);

test.skipIf(!windows)('SAMS-03 round 1: a short-name spelling of an excluded folder is neither indexed nor kept (Windows)', async () => {
  const f = home('audit-a03-r1-alias'), parent = f.directory;
  const hidden = join(parent, 'Private Long Folder'), kept = join(parent, 'kept');
  for (const folder of [hidden, kept]) mkdirSync(folder, { recursive: true });
  const alias = shortName(hidden);
  if (!alias) { console.warn('SAMS-03 alias test: this volume makes no 8.3 names; nothing to check'); return; }
  writeFileSync(join(kept, 'notes.md'), '# Kept\n\nmarrowquill in an ordinary folder.\n');
  const open = { projectRoots: [f.root], federationRoot: f.root };
  const closed = { ...open, projectRootsExclude: [hidden] };

  // 1. With no exclusion, an event spelled with the short name indexes the file under that spelling, as the review saw.
  const first = await start(f, parent, open);
  expect(await waitFor(() => ready(first.state) && !!first.state.fileWatcher && manifest(first.state).length === 1)).toBe(true);
  writeFileSync(join(hidden, 'inside.md'), '# Inside\n\nmarrowquill in the excluded folder.\n');
  const watcher1 = first.state.fileWatcher as unknown as { handleEvent(name: string, event: string): void;
    dirtyFiles: Map<string, object>; flushPendingFiles(): number };
  watcher1.handleEvent(`${alias}/inside.md`, 'change');
  watcher1.flushPendingFiles();
  expect(manifest(first.state)).toContain(`${alias}/inside.md`);
  await first.cleanup();

  // 2. Reopened under the exclusion: the reconcile removes the short-spelling row. A later event spelled that way passes
  //    the name check and is queued, but processing inspects its real path and indexes nothing; the ordinary one is indexed.
  const again = await start(f, parent, closed);
  expect(await waitFor(() => ready(again.state) && !!again.state.fileWatcher && manifest(again.state).length === 1)).toBe(true);
  expect(manifest(again.state)).toEqual(['kept/notes.md']);
  const watcher2 = again.state.fileWatcher as unknown as typeof watcher1;
  writeFileSync(join(kept, 'later.md'), '# Later\n\nmarrowquill later.\n');
  watcher2.handleEvent(`${alias}/inside.md`, 'change');
  watcher2.handleEvent('kept/later.md', 'change');
  expect(await waitFor(() => watcher2.dirtyFiles.has('kept/later.md'))).toBe(true);
  watcher2.flushPendingFiles();
  expect(manifest(again.state)).toEqual(['kept/later.md', 'kept/notes.md']);
  const served = await call(again.h, 'file_search', { query: 'marrowquill', max_results: 20 });
  expect(served.results.map((row: any) => row.file_path).sort()).toEqual(['kept/later.md', 'kept/notes.md']);
}, 60_000);

test('SAMS-03 round 1: the watcher arms no excluded top-level folder; a nested excluded event arrives and the scope drops it', async () => {
  const f = fixture('audit-a03-r1-watch'), project = f.directory;
  for (const folder of ['scratch', 'kept/private', 'other']) mkdirSync(join(project, folder), { recursive: true });
  const traced = new scope.FileScope({ file_include_patterns: ['**/*.md'], file_root_exclusions: ['scratch', 'kept/private'] });
  const inspected: Array<[string, boolean]> = [];
  const inspect = traced.inspect.bind(traced);
  traced.inspect = (root: string, name: string, directory?: boolean) => {
    const decision = inspect(root, name, directory); inspected.push([name, decision.selected]); return decision;
  };
  const changed: string[] = [];
  const handle = watchProjectFiles(project, traced, { changed: name => changed.push(name.replaceAll('\\', '/')), removedDirectory: () => {} });
  cleanups.push(() => handle.close());
  // Every top-level folder is inspected once; only the excluded one is refused, so it gets no recursive watch.
  expect(inspected.sort()).toEqual([['kept', true], ['other', true], ['scratch', false]]);
  await new Promise(resolve => setTimeout(resolve, 300));
  writeFileSync(join(project, 'scratch', 'top.md'), 'x\n');
  writeFileSync(join(project, 'kept', 'private', 'nested.md'), 'x\n');
  writeFileSync(join(project, 'kept', 'control.md'), 'x\n');
  expect(await waitFor(() => changed.includes('kept/control.md') && changed.includes('kept/private/nested.md'), 5_000)).toBe(true);
  // The nested event arrived through the armed folder's watch; the scope the file watcher applies to it drops it.
  expect(traced.classify('kept/private/nested.md')).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  expect(traced.classify('kept/control.md')).toMatchObject({ selected: true });
  // The excluded top-level folder reports at most its own name (the root watch is not recursive), never a file in it.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(changed.filter(name => name.startsWith('scratch/'))).toEqual([]);
});

test.skipIf(!windows)('SAMS-03 round 1: by folder identity, an excluded folder named another way is refused by inspect and the quote check', async () => {
  const f = fixture('audit-a03-r1-identity'), project = f.directory, folder = join(project, 'Private Long Folder');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'inside.md'), 'the needle\n');
  const alias = shortName(folder);
  if (!alias) { console.warn('SAMS-03 identity test: this volume makes no 8.3 names; nothing to check'); return; }
  // The exclusion is spelled with the short name and the path with the long one, so only identity can match them.
  const config = { file_include_patterns: ['**/*.md'], file_root_exclusions: [alias] };
  const named = new scope.FileScope(config, { identityCheck: false });
  const identity = new scope.FileScope(config, { identityCheck: true });
  expect(named.inspect(project, 'Private Long Folder/inside.md')).toMatchObject({ selected: true });
  expect(identity.inspect(project, 'Private Long Folder/inside.md')).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  expect(identity.inspect(project, 'Private Long Folder', true)).toMatchObject({ selected: false, reason: 'hard_exclusion' });
  // The long name as the exclusion and the short name as the path: the real path's name settles it, with no identity check.
  const longExcluded = new scope.FileScope({ ...config, file_root_exclusions: ['private long folder'] }, { identityCheck: false });
  expect(longExcluded.inspect(project, `${alias}/inside.md`)).toMatchObject({ selected: false, reason: 'hard_exclusion' });

  const fs = await locator.nodeLocatorFs();
  const check = (options: object) => locator.fileCheckSession(project, fs, () => 0, undefined, options)
    .check({ path: 'Private Long Folder/inside.md', quote: 'needle' });
  expect(await check({ rootExclusions: [alias], identityCheck: false })).toEqual({ file: 'present_once' });
  expect(await check({ rootExclusions: [alias], identityCheck: true })).toEqual({ file: 'outside_project' });
  expect(await locator.fileCheckSession(project, fs, () => 0, undefined, { rootExclusions: ['private long folder'], identityCheck: false })
    .check({ path: `${alias}/inside.md`, quote: 'needle' })).toEqual({ file: 'outside_project' });
});
