/**
 * Release item L, K-13 (design review 66ec0f37f): a lost file watcher must not leave file coverage marked complete.
 * The loss is recorded in the file-source receipt and disclosed as incomplete_source + watch_lost until the next
 * successful start; readiness is unchanged and nothing re-arms (automatic recovery is 3.0.x).
 */
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { join, normalize } from 'node:path';
import { watchProjectFiles } from '../../src/host/v2/file-watcher.js';
import { FileScope } from '../../src/files/scope.js';
import { readFileSourceReceipt } from '../../src/files/source-state.js';
import { fileSourceReadContext } from '../../src/files/source-read.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';
import { runFileIndexStartup } from '../../src/files/startup.js';
import type { FileWatcher, FileWatchFactory } from '../../src/files/watcher.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createOwnerToken, releaseSingleFlightOwner } from '../../src/core/single-flight-registry.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

async function until(check: () => boolean, bound = 5000) {
  const end = Date.now() + bound;
  while (!check()) { if (Date.now() >= end) throw new Error('watch condition did not settle'); await Bun.sleep(20); }
}
function countHandles() {
  const opened: Array<{ path: string; watcher: fs.FSWatcher }> = [];
  const control = { failNext: false };
  const realWatch = fs.watch;
  const spy = spyOn(fs, 'watch').mockImplementation(((...args: unknown[]) => {
    if (control.failNext) { control.failNext = false; throw Object.assign(new Error('synthetic arm failure'), { code: 'EMFILE' }); }
    const watcher = (realWatch as (...values: unknown[]) => fs.FSWatcher)(...args);
    opened.push({ path: normalize(String(args[0])), watcher });
    return watcher;
  }) as typeof fs.watch);
  return { opened, control, restore: () => spy.mockRestore() };
}

test('K-13 v2 watch: a root error, a child error and a failed child arm report a loss; a removed directory and a normal close do not', async () => {
  const directory = createIsolatedTestDir('k13-factory-');
  for (const name of ['docs', 'other']) fs.mkdirSync(join(directory, name));
  fs.writeFileSync(join(directory, 'docs/a.md'), '# A\n');
  const scope = new FileScope({ file_include_patterns: ['**/*.md'] });
  const handles = countHandles(), lost: string[] = [], removed: string[] = [];
  const events = { changed() {}, removedDirectory: (name: string) => removed.push(name), lost: (reason: string) => lost.push(reason) };
  let owned: ReturnType<typeof watchProjectFiles> | undefined, control: ReturnType<typeof watchProjectFiles> | undefined;
  try {
    owned = watchProjectFiles(directory, scope, events);
    fs.rmSync(join(directory, 'other'), { recursive: true }); // confusable control: removal, not loss
    await until(() => removed.includes('other'));
    expect(lost).toEqual([]);
    handles.opened.find(item => item.path === normalize(join(directory, 'docs')))!.watcher.emit('error', new Error('synthetic child'));
    expect(lost).toEqual(['child_watch_error']);
    handles.control.failNext = true;
    fs.mkdirSync(join(directory, 'late'));
    await until(() => lost.includes('child_watch_failed'));
    handles.opened.find(item => item.path === normalize(directory))!.watcher.emit('error', new Error('synthetic root'));
    expect(lost).toEqual(['child_watch_error', 'child_watch_failed', 'root_watch_error']);
    // A second watch closed in the ordinary way reports nothing.
    const quiet: string[] = [];
    control = watchProjectFiles(directory, scope, { changed() {}, removedDirectory() {}, lost: reason => quiet.push(reason) });
    control.close(); control.close();
    expect(quiet).toEqual([]);
  } finally { owned?.close(); control?.close(); handles.restore(); }
});

function startup(db: ReturnType<typeof createTestDb>['db'], project: string, watchFiles?: FileWatchFactory) {
  const abort = new AbortController(), owner = createOwnerToken('k13');
  let watcher: FileWatcher | null = null;
  const done = runFileIndexStartup({ db, projectPath: project, config: { ...CONFIG_DEFAULTS, file_include_patterns: ['**/*.md'] },
    embeddingProvider: null, vecAvailable: false, signal: abort.signal, owner, watchFiles, setWatcher: value => { watcher = value; } });
  return { done, watcher: () => watcher as FileWatcher | null,
    stop() { abort.abort(); (watcher as FileWatcher | null)?.stop(); releaseSingleFlightOwner(owner); } };
}
const fakeRoot = () => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher;

test('K-13 receipt: a lost watch makes file_search coverage incomplete until the next successful start; stopping is not a loss', async () => {
  const project = createIsolatedTestDir('k13-receipt-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\nwatched\n');
  let events!: Parameters<FileWatchFactory>[2];
  const first = startup(db, project, (_p, _s, callbacks) => { events = callbacks; return fakeRoot(); });
  try {
    expect(await first.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.state).toBe('ready');
    const healthy = fileSourceReadContext(db).qualification;
    expect(healthy.incomplete_source).toBeUndefined(); expect(healthy.watch_lost).toBeUndefined();
    expect(typeof events.lost).toBe('function');
    events.lost!('root_watch_error');
    expect(readFileSourceReceipt(db)!.watch).toEqual({ state: 'lost', since: expect.any(String), reason: 'root_watch_error' });
    const degraded = fileSourceReadContext(db).qualification;
    expect(degraded).toMatchObject({ phase: 'ready', incomplete_source: true, watch_lost: { reason: 'root_watch_error' },
      note: expect.stringContaining('File watching stopped') });
    expect(fileIndexStatus(db).watch).toMatchObject({ state: 'lost', reason: 'root_watch_error' });
    const since = readFileSourceReceipt(db)!.watch!.since;
    events.lost!('child_watch_error'); // the first loss's time is kept
    expect(readFileSourceReceipt(db)!.watch!.since).toBe(since);
  } finally { first.stop(); }
  expect(readFileSourceReceipt(db)!.watch).toBeDefined(); // stop leaves the recorded loss for the next start
  const second = startup(db, project, () => fakeRoot());
  try {
    expect(await second.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toBeUndefined();
    expect(fileSourceReadContext(db).qualification.incomplete_source).toBeUndefined();
  } finally { second.stop(); }
  expect(readFileSourceReceipt(db)!.watch).toBeUndefined(); // an ordinary stop records no loss
  db.close();
});

test('K-13: a watcher that fails to start, or a standalone recursive watch that errors, records the loss', async () => {
  const project = createIsolatedTestDir('k13-start-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\n');
  const failing = startup(db, project, () => { throw Object.assign(new Error('synthetic start failure'), { code: 'EMFILE' }); });
  try {
    expect(await failing.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ state: 'lost', reason: 'watch_start_failed' });
    expect(fileSourceReadContext(db).qualification.incomplete_source).toBeTrue();
  } finally { failing.stop(); }
  const handles = countHandles();
  const standalone = startup(db, project);
  try {
    expect(await standalone.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toBeUndefined(); // the standalone start cleared the earlier loss
    const recursive = handles.opened.find(item => item.path === normalize(project))!;
    expect(() => recursive.watcher.emit('error', new Error('synthetic standalone'))).not.toThrow();
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ state: 'lost', reason: 'watch_error' });
  } finally { standalone.stop(); handles.restore(); db.close(); }
});
