import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { join, normalize } from 'node:path';
import { EventEmitter } from 'node:events';
import { Activation } from '../../src/host/v2/activation.js';
import { capabilities } from '../../src/host/v2/capabilities.js';
import { watchProjectFiles } from '../../src/host/v2/file-watcher.js';
import { initializePlugin, shutdownPlugin } from '../../src/plugin/index.js';
import { FileScope } from '../../src/files/scope.js';
import { readFileSourceReceipt } from '../../src/files/source-state.js';
import { runFileIndexStartup } from '../../src/files/startup.js';
import type { FileWatcher, FileWatchFactory } from '../../src/files/watcher.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createOwnerToken, releaseSingleFlightOwner } from '../../src/core/single-flight-registry.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { fixture } from '../host/v2/p1-fixtures.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

async function until(check: () => boolean, bound = 5000) {
  const end = Date.now() + bound;
  while (!check()) { if (Date.now() >= end) throw new Error('file watcher condition did not settle'); await Bun.sleep(20); }
}

function countHandles() {
  const opened: Array<{ path: string; closed: number; watcher: fs.FSWatcher }> = [];
  const realWatch = fs.watch;
  const spy = spyOn(fs, 'watch').mockImplementation(((...args: unknown[]) => {
    const watcher = (realWatch as (...values: unknown[]) => fs.FSWatcher)(...args);
    const item = { path: normalize(String(args[0])), closed: 0, watcher }; opened.push(item);
    const close = watcher.close.bind(watcher);
    watcher.close = () => { item.closed++; return close(); };
    return watcher;
  }) as typeof fs.watch);
  return { opened, restore: () => spy.mockRestore() };
}

test('v2 pipeline: Core-style root watch does not hide nested edits, copied-in directories, or removed subtrees', async () => {
  const f = fixture('cp107-watcher-pipeline');
  for (const name of ['docs', 'removed']) fs.mkdirSync(join(f.directory, name));
  fs.writeFileSync(join(f.directory, 'sams.json'), JSON.stringify({ federation_root: false, backup_enabled: false,
    file_include_patterns: ['**/*.md'] }));
  fs.writeFileSync(join(f.directory, 'docs/existing.md'), '# Existing\nBefore activation.\n');
  fs.writeFileSync(join(f.directory, 'removed/before.md'), '# Removed\nBefore activation.\n');
  // Native Core acquires this nonrecursive subscription before the SAMS activation.
  const core = fs.watch(f.directory, { recursive: false }, () => {});
  const handles = countHandles();
  const activation = new Activation(f.directory);
  const host = capabilities(activation, () => {}); host.modelWork = false;
  const state = initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null, host });
  activation.own('runtime', () => shutdownPlugin(state));
  activation.register(() => state.fileWatcher?.stop());
  try {
    const db = state.db!;
    await until(() => !!state.fileWatcher && readFileSourceReceipt(db)?.state === 'ready');
    await Bun.sleep(1200); // Separate old Bun's initial timestamp/event coalescing from the edit.
    const before = db.query<{ file_hash: string }, []>("SELECT file_hash FROM project_file_manifest WHERE file_path='docs/existing.md'").get()!;
    fs.writeFileSync(join(f.directory, 'docs/existing.md'), '# Existing\nChanged after activation.\n');
    fs.writeFileSync(join(f.directory, 'docs/created.md'), '# Created\nCreated after activation.\n');
    fs.writeFileSync(join(f.directory, 'root.md'), '# Root\nRoot-file forwarding control.\n');
    fs.mkdirSync(join(f.directory, 'late/deep'), { recursive: true });
    fs.writeFileSync(join(f.directory, 'late/deep/copied.md'), '# Copied\nSame-turn directory and file.\n');
    fs.rmSync(join(f.directory, 'removed'), { recursive: true });
    const began = Date.now();
    await until(() => {
      const rows = db.query<{ file_path: string; file_hash: string }, []>('SELECT file_path,file_hash FROM project_file_manifest').all();
      return rows.some(r => r.file_path === 'docs/created.md') && rows.some(r => r.file_path === 'late/deep/copied.md')
        && rows.some(r => r.file_path === 'root.md')
        && rows.some(r => r.file_path === 'docs/existing.md' && r.file_hash !== before.file_hash)
        && !rows.some(r => r.file_path.startsWith('removed/'));
    }, 40_000);
    expect(Date.now() - began).toBeLessThan(40_000); // 30 s debounce + 5 s tick, with runner scheduling margin.
    await activation.cleanup();
    expect(handles.opened).toHaveLength(4); // root, docs, removed, then late
    expect(handles.opened.map(item => item.closed)).toEqual([1, 1, 1, 1]);
    console.log('CP107-WATCHER-CLEANUP ' + JSON.stringify({ acquired: 4, closed: 4 }));
  } finally { await activation.cleanup(); handles.restore(); core.close(); }
}, 50_000);

test('v2 directory watches are scoped, follow root create/remove events, and close every acquired handle', async () => {
  const directory = createIsolatedTestDir('cp107-watcher-handles');
  for (const name of ['docs', '.state', '.git', 'node_modules', 'soft']) fs.mkdirSync(join(directory, name));
  fs.writeFileSync(join(directory, 'docs/existing.md'), 'before');
  const core = fs.watch(directory, { recursive: false }, () => {});
  const scope = new FileScope({ file_include_patterns: ['**/*.md'], file_scope_exclude_patterns: ['soft/**'] });
  const handles = countHandles(), { opened } = handles;
  const changed: string[] = [], removed: string[] = [], failures: unknown[] = [];
  let owned: ReturnType<typeof watchProjectFiles> | undefined;
  try {
    owned = watchProjectFiles(directory, scope, { changed: name => changed.push(name.replaceAll('\\', '/')),
      removedDirectory: name => removed.push(name) }, (event, data) => failures.push({ event, data }));
    expect(typeof owned.on).toBe('function'); // H4 observes the original root EventEmitter.
    expect(opened.map(item => item.path).sort()).toEqual([normalize(directory), normalize(join(directory, 'docs'))].sort());
    fs.mkdirSync(join(directory, 'late/deep'), { recursive: true });
    fs.writeFileSync(join(directory, 'late/deep/copied.md'), 'same-turn copied file');
    await until(() => changed.includes('late/deep/copied.md'));
    expect(opened.map(item => item.path).sort()).toEqual([directory, join(directory, 'docs'), join(directory, 'late')].map(normalize).sort());
    fs.rmSync(join(directory, 'late'), { recursive: true });
    await until(() => removed.includes('late'));
    expect(opened.find(item => item.path === normalize(join(directory, 'late')))?.closed).toBe(1);
    // A whole-directory rename supplies no leaf creation/deletion events.
    fs.renameSync(join(directory, 'docs'), join(directory, 'renamed'));
    await until(() => removed.includes('docs') && changed.includes('renamed/existing.md'));
    expect(opened.find(item => item.path === normalize(join(directory, 'docs')))?.closed).toBe(1);
    const renamed = opened.find(item => item.path === normalize(join(directory, 'renamed')))!;
    renamed.watcher.emit('error', new Error('owned error-path control'));
    expect(removed.filter(name => name === 'renamed')).toHaveLength(1);
    expect(renamed.closed).toBe(1);
    expect(failures).toHaveLength(1);
    renamed.watcher.emit('error', new Error('same closed handle'));
    expect(removed.filter(name => name === 'renamed')).toHaveLength(1);
    expect(renamed.closed).toBe(1);
    owned.close(); owned.close();
    expect(opened).toHaveLength(4);
    expect(opened.map(item => item.closed)).toEqual([1, 1, 1, 1]);
    const count = changed.length;
    fs.writeFileSync(join(directory, 'renamed/after-stop.md'), 'not admitted');
    await Bun.sleep(100);
    expect(changed).toHaveLength(count);
    console.log('CP107-WATCHER-HANDLES ' + JSON.stringify({ acquired: opened.length, closed: opened.filter(item => item.closed === 1).length }));
  } finally { owned?.close(); handles.restore(); core.close(); }
});

test('v2 removed-directory expansion selects only its manifest prefix and preserves an already queued event', async () => {
  const project = createIsolatedTestDir('cp107-watcher-prefix'), { db } = createTestDb();
  const paths = ['late/a.md', 'late/deep/b.md', 'late-x/c.md', 'late.md', 'later/d.md'];
  for (const path of paths) {
    fs.mkdirSync(join(project, path, '..'), { recursive: true });
    fs.writeFileSync(join(project, path), '# Source\nPrefix boundary fixture.\n');
  }
  const abort = new AbortController(), owner = createOwnerToken('cp107-prefix');
  let watcher: FileWatcher | null = null, events!: Parameters<FileWatchFactory>[2];
  const root = Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher;
  try {
    expect(await runFileIndexStartup({ db, projectPath: project, config: { ...CONFIG_DEFAULTS, file_include_patterns: ['**/*.md'] },
      embeddingProvider: null, vecAvailable: false, signal: abort.signal, owner,
      watchFiles: (_project, _scope, callbacks) => { events = callbacks; return root; }, setWatcher: value => { watcher = value; } })).toBe('completed');
    const active = watcher as unknown as FileWatcher;
    const dirty = (active as unknown as { dirtyFiles: Map<string, object> }).dirtyFiles;
    fs.rmSync(join(project, 'late'), { recursive: true });
    events.changed('late/a.md', 'change');
    const alreadyQueued = dirty.get('late/a.md');
    events.removedDirectory('late');
    active.processQuietFiles();
    expect([...dirty.keys()].sort()).toEqual(['late/a.md', 'late/deep/b.md']);
    expect(dirty.get('late/a.md')).toBe(alreadyQueued);
    active.flushPendingFiles(); // Normal per-file processor, without waiting for the test's 30 s quiet period.
    expect(db.query<{ file_path: string }, []>('SELECT file_path FROM project_file_manifest ORDER BY file_path').all().map(row => row.file_path))
      .toEqual(['late-x/c.md', 'late.md', 'later/d.md']);
  } finally { abort.abort(); (watcher as FileWatcher | null)?.stop(); releaseSingleFlightOwner(owner); db.close(); }
});
