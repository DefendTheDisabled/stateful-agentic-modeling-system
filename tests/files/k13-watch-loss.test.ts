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
import * as sourceState from '../../src/files/source-state.js';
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

// Review L-13.1: confusable orders. An error that arrives before its directory's removal event is a removal; an armed
// directory that is still there but cannot be inspected, or a failed rename rescan, leaves a subtree unwatched.
test('K-13 v2 watch: an uninspectable armed child and a failed rename rescan are losses; an error before its removal event is not', async () => {
  const directory = createIsolatedTestDir('k13-order-');
  for (const name of ['docs', 'gone', 'moved']) fs.mkdirSync(join(directory, name));
  const scope = new FileScope({ file_include_patterns: ['**/*.md'] });
  const handles = countHandles(), lost: string[] = [];
  const watcherAt = (path: string) => handles.opened.find(item => item.path === normalize(path))!.watcher;
  let owned: ReturnType<typeof watchProjectFiles> | undefined;
  try {
    owned = watchProjectFiles(directory, scope, { changed() {}, removedDirectory() {}, lost: reason => lost.push(reason) });
    const gone = watcherAt(join(directory, 'gone'));
    fs.rmSync(join(directory, 'gone'), { recursive: true });
    gone.emit('error', new Error('synthetic: the handle of a directory just removed')); // before the root event arrives
    expect(lost).toEqual([]);
    const realLstat = fs.lstatSync;
    const lstat = spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (normalize(String(path)) === normalize(join(directory, 'docs'))) throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      return (realLstat as (...values: unknown[]) => fs.Stats)(path, ...rest);
    }) as typeof fs.lstatSync);
    // A real root event for 'docs' (its times change) makes the root re-inspect it; Bun's listener is not an emitter event.
    try {
      fs.utimesSync(join(directory, 'docs'), new Date(), new Date(Date.now() - 60_000));
      await until(() => lost.length > 0);
    } finally { lstat.mockRestore(); }
    expect(lost).toEqual(['child_inspect_failed']);
    const realReaddir = fs.readdirSync;
    const readdir = spyOn(fs, 'readdirSync').mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (normalize(String(path)) === normalize(directory)) throw Object.assign(new Error('synthetic EMFILE'), { code: 'EMFILE' });
      return (realReaddir as (...values: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readdirSync);
    try {
      fs.rmSync(join(directory, 'moved'), { recursive: true }); // a known directory disappears: the rename rescan runs
      await until(() => lost.length > 1);
    } finally { readdir.mockRestore(); }
    expect(lost).toEqual(['child_inspect_failed', 'rename_rescan_failed']);
  } finally { owned?.close(); handles.restore(); }
});

// Re-review MUST 2: the child's error closes it before the root's old-name-only rename event, which then no longer
// sees a known child. The error edge itself must arm the destination (or report the loss).
test('K-13 v2 watch: a child error on a renamed directory arms its destination at once; a removal arms nothing and loses nothing', async () => {
  const directory = createIsolatedTestDir('k13-rename-');
  for (const name of ['docs', 'other']) fs.mkdirSync(join(directory, name));
  fs.writeFileSync(join(directory, 'docs/a.md'), '# A\n');
  const scope = new FileScope({ file_include_patterns: ['**/*.md'] });
  const handles = countHandles(), lost: string[] = [];
  const armed = (name: string) => handles.opened.some(item => item.path === normalize(join(directory, name)));
  let owned: ReturnType<typeof watchProjectFiles> | undefined;
  try {
    owned = watchProjectFiles(directory, scope, { changed() {}, removedDirectory() {}, lost: reason => lost.push(reason) });
    const other = handles.opened.find(item => item.path === normalize(join(directory, 'other')))!.watcher;
    const before = handles.opened.length;
    fs.rmSync(join(directory, 'other'), { recursive: true });
    other.emit('error', new Error('synthetic: the handle of a removed directory')); // confusable negative: a removal
    expect(handles.opened.length).toBe(before);
    expect(lost).toEqual([]);
    const docs = handles.opened.find(item => item.path === normalize(join(directory, 'docs')))!.watcher;
    fs.renameSync(join(directory, 'docs'), join(directory, 'docs-renamed'));
    docs.emit('error', new Error('synthetic: the handle of a renamed directory')); // before any root event
    expect(armed('docs-renamed')).toBeTrue(); // synchronously, by the error edge's rescan
    expect(lost).toEqual([]);
  } finally { owned?.close(); handles.restore(); }
});

// Re-review round 3, MUST 2: when the recovery rescan cannot inspect a selected directory it found (the rename's
// destination), that directory is unwatched: a loss. An excluded directory it cannot inspect is not.
test('K-13 v2 watch: a recovery rescan that cannot inspect the rename destination reports a loss; an excluded directory does not', async () => {
  const directory = createIsolatedTestDir('k13-dest-');
  for (const name of ['docs', 'node_modules']) fs.mkdirSync(join(directory, name));
  const scope = new FileScope({ file_include_patterns: ['**/*.md'] });
  const handles = countHandles(), lost: string[] = [];
  let owned: ReturnType<typeof watchProjectFiles> | undefined;
  try {
    owned = watchProjectFiles(directory, scope, { changed() {}, removedDirectory() {}, lost: reason => lost.push(reason) });
    const docs = handles.opened.find(item => item.path === normalize(join(directory, 'docs')))!.watcher;
    fs.renameSync(join(directory, 'docs'), join(directory, 'docs-renamed'));
    const denied = new Set([normalize(join(directory, 'docs-renamed')), normalize(join(directory, 'node_modules'))]);
    const realLstat = fs.lstatSync;
    const lstat = spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
      if (denied.has(normalize(String(path)))) throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      return (realLstat as (...values: unknown[]) => fs.Stats)(path, ...rest);
    }) as typeof fs.lstatSync);
    try { docs.emit('error', new Error('synthetic: the handle of a renamed directory')); } finally { lstat.mockRestore(); }
    expect(lost).toEqual(['child_inspect_failed']); // the destination only; node_modules is excluded
    expect(handles.opened.some(item => item.path === normalize(join(directory, 'docs-renamed')))).toBeFalse();
  } finally { owned?.close(); handles.restore(); }
});

function startup(db: ReturnType<typeof createTestDb>['db'], project: string, watchFiles?: FileWatchFactory,
  extra: Partial<Parameters<typeof runFileIndexStartup>[0]> = {}) {
  const abort = new AbortController(), owner = createOwnerToken('k13');
  let watcher: FileWatcher | null = null;
  const done = runFileIndexStartup({ db, projectPath: project, config: { ...CONFIG_DEFAULTS, file_include_patterns: ['**/*.md'] },
    embeddingProvider: null, vecAvailable: false, signal: abort.signal, owner, watchFiles, setWatcher: value => { watcher = value; }, ...extra });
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

// Review L-13.2: a live handle does not prove the start caught up. The earlier loss stays disclosed until startup's
// queued work is processed and published; a loss during startup is kept; a newer loss record is never cleared.
test('K-13: an earlier loss stays disclosed until the start has caught up, and only that loss is cleared', async () => {
  const project = createIsolatedTestDir('k13-settle-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\nfirst\n');
  let events!: Parameters<FileWatchFactory>[2];
  const capture: FileWatchFactory = (_p, _s, callbacks) => { events = callbacks; return fakeRoot(); };
  const first = startup(db, project, capture);
  try { expect(await first.done).toBe('completed'); events.lost!('root_watch_error'); } finally { first.stop(); }
  const loss = readFileSourceReceipt(db)!.watch;
  fs.writeFileSync(join(project, 'a.md'), '# A\nsecond, edited while unwatched\n'); // offline edit, queued by the plan
  let atStart: unknown;
  const second = startup(db, project, () => fakeRoot(), { yieldTurn: async point => {
    if (point === 'after_watcher_start') atStart = { watch: readFileSourceReceipt(db)?.watch, incomplete: fileSourceReadContext(db).qualification.incomplete_source };
  } });
  try {
    expect(await second.done).toBe('completed');
    expect(atStart).toEqual({ watch: loss, incomplete: true }); // the edit is not indexed yet: still disclosed
    expect(readFileSourceReceipt(db)!.watch).toBeUndefined(); // settled: cleared
  } finally { second.stop(); }
  // A loss recorded during startup is this run's own: kept.
  const third = startup(db, project, capture, { yieldTurn: async point => { if (point === 'after_watcher_start') events.lost!('child_watch_error'); } });
  try {
    expect(await third.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ state: 'lost', reason: 'child_watch_error' });
  } finally { third.stop(); }
  // A start that catches up one loss leaves a different (newer) record alone.
  const fourth = startup(db, project, () => fakeRoot(), { yieldTurn: async point => {
    if (point === 'after_flush') db.query(`UPDATE project_meta SET value=json_set(value,'$.watch.since','2099-01-01T00:00:00.000Z')
      WHERE key='file_index_source_state'`).run();
  } });
  try {
    expect(await fourth.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ state: 'lost', since: '2099-01-01T00:00:00.000Z' });
  } finally { fourth.stop(); }
  db.close();
});

test('K-13: a startup clear waits for queued files, then the watcher tick clears it', async () => {
  const project = createIsolatedTestDir('k13-wait-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\n');
  let events!: Parameters<FileWatchFactory>[2];
  const first = startup(db, project, (_p, _s, callbacks) => { events = callbacks; return fakeRoot(); });
  try { expect(await first.done).toBe('completed'); events.lost!('root_watch_error'); } finally { first.stop(); }
  // A file still queued when startup settles, as a busy retry would leave it.
  const second: ReturnType<typeof startup> = startup(db, project, () => fakeRoot(), { yieldTurn: async point => {
    if (point === 'after_flush') second.watcher()!.queueFile('a.md');
  } });
  try {
    expect(await second.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ reason: 'root_watch_error' });
    await until(() => { second.watcher()!.processQuietFiles(); return !readFileSourceReceipt(db)!.watch; }, 10_000);
  } finally { second.stop(); db.close(); }
});

// Re-review MUST 3a: a busy clear's retry passes the same settlement gate as the first attempt.
test('K-13: a busy clear retried while a file is queued does not clear; once settled it does', async () => {
  const project = createIsolatedTestDir('k13-busy-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\n');
  let events!: Parameters<FileWatchFactory>[2];
  const first = startup(db, project, (_p, _s, callbacks) => { events = callbacks; return fakeRoot(); });
  try { expect(await first.done).toBe('completed'); events.lost!('root_watch_error'); } finally { first.stop(); }
  const busy = spyOn(sourceState, 'clearFileWatchLost').mockImplementationOnce(() => { throw new Error('database is locked'); });
  const second = startup(db, project, () => fakeRoot());
  try {
    expect(await second.done).toBe('completed');
    expect(busy).toHaveBeenCalledTimes(1); // the first clear met a busy database; its retry is due in 1 s
    second.watcher()!.queueFile('a.md'); // work arrives before the retry
    await Bun.sleep(1300);
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ reason: 'root_watch_error' }); // the retry did not clear
    await until(() => { second.watcher()!.processQuietFiles(); return !readFileSourceReceipt(db)!.watch; }, 10_000);
  } finally { busy.mockRestore(); second.stop(); db.close(); }
});

/**
 * A fake watch that behaves like a real one in the one way these tests need: it reports a change only if it was armed
 * when the change happened. `armed()` is true from the factory call (the arm) on.
 */
function armedWatch() {
  let events: Parameters<FileWatchFactory>[2] | null = null;
  const factory: FileWatchFactory = (_p, _s, callbacks) => { events = callbacks; return fakeRoot(); };
  return { factory, armed: () => events !== null,
    changed(path: string) { events?.changed(path, 'change'); },
    removedDirectory(prefix: string) { events?.removedDirectory(prefix); },
    lost(reason: string) { events?.lost?.(reason); } };
}
async function recordLoss(db: ReturnType<typeof createTestDb>['db'], project: string) {
  const watch = armedWatch(), first = startup(db, project, watch.factory);
  try { expect(await first.done).toBe('completed'); watch.lost('root_watch_error'); } finally { first.stop(); }
  expect(readFileSourceReceipt(db)!.watch).toMatchObject({ reason: 'root_watch_error' });
}

// L/M composition: a recorded loss must not turn M's file-index off switch into a hidden watch arm.
test('L/M: an empty include list arms no recovery watch after a loss; re-enabling still catches up and clears it', async () => {
  const project = createIsolatedTestDir('lm-off-after-loss-'), { db } = createTestDb();
  const text = '# A\nretained through the off switch\n';
  fs.writeFileSync(join(project, 'a.md'), text);
  await recordLoss(db, project);
  const manifests = () => (db.query('SELECT COUNT(*) AS n FROM project_file_manifest').get() as { n: number }).n;
  expect(manifests()).toBeGreaterThan(0);
  const loss = readFileSourceReceipt(db)!.watch;
  let offArms = 0;
  const off = startup(db, project, () => { offArms++; return fakeRoot(); },
    { config: { ...CONFIG_DEFAULTS, file_include_patterns: [] } });
  try {
    expect(await off.done).toBe('completed');
    expect(offArms).toBe(0);
    expect(off.watcher()).toBeNull();
    expect(manifests()).toBe(0);
    expect(readFileSourceReceipt(db)!.state).toBe('ready');
    expect(readFileSourceReceipt(db)!.watch).toEqual(loss); // no armed reconciliation claimed to clear it
    expect(fs.readFileSync(join(project, 'a.md'), 'utf8')).toBe(text);
  } finally { off.stop(); }
  const watch = armedWatch();
  let armedAtScan = false;
  const on = startup(db, project, watch.factory, { yieldTurn: async point => {
    if (point === 'after_scan') armedAtScan = watch.armed();
  } });
  try {
    expect(await on.done).toBe('completed');
    expect(armedAtScan).toBeTrue(); // confusable control: enabled recovery still arms before the plan
    expect(manifests()).toBeGreaterThan(0);
    expect(readFileSourceReceipt(db)!.watch).toBeUndefined();
  } finally { on.stop(); db.close(); }
});

// Re-review rounds 2 and 3, MUST 3: on the recovery path the watch is armed BEFORE the one full reconciliation, so a
// change made after the plan's walk (a new file, a deleted subtree) is reported and processed before the warning
// clears. A loss during that reconciliation keeps the warning.
test('K-13: after a loss, a file created or a subtree deleted after the plan is handled before the warning clears', async () => {
  const project = createIsolatedTestDir('k13-gap-'), { db } = createTestDb();
  fs.writeFileSync(join(project, 'a.md'), '# A\n');
  fs.mkdirSync(join(project, 'sub')); fs.writeFileSync(join(project, 'sub/x.md'), '# X\nin a subtree\n');
  await recordLoss(db, project);
  const row = (path: string) => db.query<{ index_status: string }, [string]>('SELECT index_status FROM project_file_manifest WHERE file_path=?').get(path)?.index_status;
  expect(row('sub/x.md')).toBe('indexed');
  const watch = armedWatch();
  let armedAtGap = false;
  const second = startup(db, project, watch.factory, { yieldTurn: async point => {
    if (point !== 'after_scan') return;
    armedAtGap = watch.armed();
    fs.writeFileSync(join(project, 'late.md'), '# Late\ncreated after the plan\n'); watch.changed('late.md');
    fs.rmSync(join(project, 'sub'), { recursive: true }); watch.removedDirectory('sub');
  } });
  try {
    expect(await second.done).toBe('completed');
    expect(row('late.md')).toBe('indexed');
    expect(row('sub/x.md')).toBeUndefined(); // the deleted subtree's rows are gone
    expect(readFileSourceReceipt(db)!.watch).toBeUndefined();
    expect(armedAtGap).toBeTrue();
  } finally { second.stop(); }
  // Confusable negative: the watch is lost during the reconciliation, so the warning stays.
  await recordLoss(db, project);
  const lossy = armedWatch();
  const third = startup(db, project, lossy.factory, { yieldTurn: async point => { if (point === 'after_scan') lossy.lost('child_watch_error'); } });
  try {
    expect(await third.done).toBe('completed');
    expect(readFileSourceReceipt(db)!.watch).toMatchObject({ state: 'lost' });
  } finally { third.stop(); db.close(); }
});
