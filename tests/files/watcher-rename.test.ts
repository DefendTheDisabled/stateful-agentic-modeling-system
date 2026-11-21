/**
 * CP-stm-092 P3 (G3): atomic saves and renames reach the file index on non-Windows platforms.
 *
 * Bun 1.3.14 on Linux reports an atomic save (write a temporary file, rename it over the document)
 * only by the temporary file's name, which the watcher's filters drop; a plain rename can miss the
 * new name (stream A A-03). On a 'rename' event the watcher now also marks the event's parent
 * directory, and each tick reconciles quiet directories against the manifest within a time budget.
 *
 * The real-event arms drive a started watcher with real fs.watch events and call the tick directly.
 * Assertions about indexed content come first, so on a build without the reconcile they fail there.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { scanFilesystem } from '../../src/files/manifest.js';
import { processFile } from '../../src/files/indexer.js';
import * as watcherModule from '../../src/files/watcher.js';
import { FileWatcher } from '../../src/files/watcher.js';
import { DEFAULT_FILE_EXCLUDE_PATTERNS, DEFAULT_FILE_INCLUDE_PATTERNS } from '../../src/constants.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

let db: Database;
let project: string;
const watchers: FileWatcher[] = [];
const DEBOUNCE_MS = 50;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  project = createIsolatedTestDir('files-watcher-rename-');
});

afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  db.close();
  rmSync(project, { recursive: true, force: true });
});

function makeWatcher(renameReconcile?: boolean): FileWatcher {
  const watcher = new FileWatcher({
    db, projectPath: project, excludePatterns: DEFAULT_FILE_EXCLUDE_PATTERNS,
    includePatterns: DEFAULT_FILE_INCLUDE_PATTERNS, codeExtensions: [], debounceMs: DEBOUNCE_MS,
    embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {},
    ...(renameReconcile === undefined ? {} : { renameReconcile }),
  });
  watchers.push(watcher);
  return watcher;
}

/** Index the project as the startup scan does. */
function indexAll(): void {
  const scan = scanFilesystem(db, project, DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
  for (const f of [...scan.newFiles, ...scan.changedFiles]) processFile(db, project, f, {}, {}, [], null);
}

const indexedText = (relPath: string): string => {
  const row = db.prepare(`SELECT group_concat(pf.chunk_content, ' ') AS t FROM project_files pf
    JOIN project_file_manifest m ON pf.file_id = m.id WHERE m.file_path = ?`).get(relPath) as { t: string | null };
  return row.t ?? '';
};
const manifestPaths = () =>
  (db.prepare('SELECT file_path FROM project_file_manifest ORDER BY file_path').all() as { file_path: string }[])
    .map(r => r.file_path);
const settle = (ms = 400) => Bun.sleep(ms);

/** Run ticks (as the 5-second interval would) until nothing is pending, or `max` ticks. */
async function tick(watcher: FileWatcher, max = 5): Promise<number> {
  let ticks = 0;
  while (ticks < max) {
    await Bun.sleep(DEBOUNCE_MS + 10);
    watcher.processQuietFiles();
    ticks++;
    if (watcher.pendingCount === 0 && (watcher.pendingDirectoryCount ?? 0) === 0) break;
  }
  return ticks;
}

const posix = process.platform !== 'win32';

describe('CP-stm-092 P3: rename events on Linux/macOS (real fs.watch)', () => {
  test.skipIf(!posix)('an atomic save is re-indexed with its new content', async () => {
    mkdirSync(join(project, 'notes'), { recursive: true });
    writeFileSync(join(project, 'notes', 'doc.md'), '# Doc\nold content alpha\n');
    indexAll();
    expect(indexedText('notes/doc.md')).toContain('old content alpha');
    const watcher = makeWatcher();
    watcher.start();
    await settle();

    writeFileSync(join(project, 'notes', '.doc.md.tmp-1234'), '# Doc\nnew content bravo, longer than before\n');
    renameSync(join(project, 'notes', '.doc.md.tmp-1234'), join(project, 'notes', 'doc.md'));
    await settle();
    await tick(watcher);

    expect(indexedText('notes/doc.md')).toContain('new content bravo');
    expect(indexedText('notes/doc.md')).not.toContain('old content alpha');
  });

  test.skipIf(!posix)('a plain rename indexes the new name and drops the old', async () => {
    writeFileSync(join(project, 'a.md'), '# A\nrenamed document charlie\n');
    indexAll();
    expect(manifestPaths()).toEqual(['a.md']);
    const watcher = makeWatcher();
    watcher.start();
    await settle();

    renameSync(join(project, 'a.md'), join(project, 'b.md'));
    await settle();
    await tick(watcher);

    expect(manifestPaths()).toEqual(['b.md']);
    expect(indexedText('b.md')).toContain('renamed document charlie');
  });

  test.skipIf(!posix)('an in-place write is handled per file, without a directory reconcile', async () => {
    writeFileSync(join(project, 'c.md'), '# C\nfirst delta\n');
    indexAll();
    const watcher = makeWatcher();
    watcher.start();
    await settle();

    writeFileSync(join(project, 'c.md'), '# C\nsecond echo, rewritten in place\n');
    await settle();
    expect(watcher.pendingDirectoryCount ?? 0).toBe(0); // `?? 0`: a build without the accessor still reaches the content check
    expect(watcher.pendingCount).toBe(1);
    await tick(watcher);
    expect(indexedText('c.md')).toContain('second echo');
  });

  test.skipIf(!posix)('a rename inside an excluded directory schedules nothing', async () => {
    mkdirSync(join(project, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'pkg', 'x.md'), 'x');
    const watcher = makeWatcher();
    watcher.start();
    await settle();
    renameSync(join(project, 'node_modules', 'pkg', 'x.md'), join(project, 'node_modules', 'pkg', 'y.md'));
    await settle();
    expect(watcher.pendingDirectoryCount).toBe(0);
    expect(watcher.pendingCount).toBe(0);
  });

  test.skipIf(!posix)('a burst of 300 directories stays within the per-tick budget and completes', async () => {
    for (let i = 0; i < 300; i++) {
      mkdirSync(join(project, `d${i}`), { recursive: true });
      writeFileSync(join(project, `d${i}`, 'f.md'), `# F${i}\nburst item ${i}\n`);
    }
    indexAll();
    const watcher = makeWatcher();
    watcher.start();
    await settle(600);
    for (let i = 0; i < 300; i++) {
      writeFileSync(join(project, `d${i}`, '.f.md.swp'), `# F${i}\nburst item ${i} saved again, now longer\n`);
      renameSync(join(project, `d${i}`, '.f.md.swp'), join(project, `d${i}`, 'f.md'));
    }
    await settle(1000);
    expect(watcher.pendingDirectoryCount).toBe(300);

    const budget = watcherModule.RENAME_RECONCILE_BUDGET_MS;
    let ticks = 0;
    const perTick: { directories: number; elapsedMs: number; maxDirectoryMs: number }[] = [];
    await Bun.sleep(DEBOUNCE_MS + 10);
    while (watcher.pendingDirectoryCount > 0 && ticks < 50) {
      watcher.processQuietFiles();
      perTick.push(watcher.lastReconcileTick);
      ticks++;
    }
    expect(watcher.pendingDirectoryCount).toBe(0);
    for (const t of perTick) expect(t.elapsedMs).toBeLessThanOrEqual(budget + t.maxDirectoryMs + 1);
    await tick(watcher, 50);
    for (const i of [0, 149, 299]) expect(indexedText(`d${i}/f.md`)).toContain('saved again');
    console.log(`CP-stm-092 P3 burst: ${ticks} tick(s); per tick ${JSON.stringify(perTick)}`);
  });
});

describe('CP-stm-092 P3: the reconcile itself (any platform)', () => {
  test('Windows default: a rename event schedules no reconcile', () => {
    if (process.platform !== 'win32') return; // the default is platform-dependent; see the forced arms below
    const watcher = makeWatcher();
    (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('notes/.doc.md.tmp', 'rename');
    expect(watcher.pendingDirectoryCount).toBe(0);
  });

  test('a forced reconcile queues a changed file, purges a vanished one and ignores an unchanged one', async () => {
    mkdirSync(join(project, 'notes'), { recursive: true });
    writeFileSync(join(project, 'notes', 'changed.md'), '# One\nbefore\n');
    writeFileSync(join(project, 'notes', 'gone.md'), '# Gone\n');
    writeFileSync(join(project, 'notes', 'same.md'), '# Same\n');
    indexAll();
    writeFileSync(join(project, 'notes', 'changed.md'), '# One\nafter, a longer text\n');
    rmSync(join(project, 'notes', 'gone.md'));
    writeFileSync(join(project, 'notes', 'new.md'), '# New\n');
    const watcher = makeWatcher(true);
    const handle = (n: string, t?: string) => (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent(n, t);
    handle('notes/.changed.md.tmp', 'rename');
    handle('notes/sub/deeper.tmp', 'change');                    // not a rename: no directory
    handle('node_modules/pkg/.x.tmp', 'rename');                 // excluded directory
    expect(watcher.pendingDirectoryCount).toBe(1);
    expect(watcher.pendingCount).toBe(0);

    await Bun.sleep(DEBOUNCE_MS + 10);
    watcher.processQuietFiles();
    expect(watcher.lastReconcileTick.directories).toBe(1);
    expect(watcher.pendingDirectoryCount).toBe(0);
    expect(manifestPaths()).toEqual(['notes/changed.md', 'notes/same.md']);
    expect(watcher.pendingCount).toBe(2);                         // changed.md and new.md, not same.md
    await tick(watcher);
    expect(indexedText('notes/changed.md')).toContain('after, a longer text');
    expect(manifestPaths()).toEqual(['notes/changed.md', 'notes/new.md', 'notes/same.md']);
  });

  test('the budget defers directories past 25 ms to later ticks; a started directory completes', async () => {
    // 60 directories of 40 unindexed files: well over the budget where a reconcile is slow (NTFS).
    const watcher = makeWatcher(true);
    const handle = (n: string) => (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent(n, 'rename');
    for (let d = 0; d < 60; d++) {
      mkdirSync(join(project, `b${d}`), { recursive: true });
      for (let i = 0; i < 40; i++) writeFileSync(join(project, `b${d}`, `n${i}.md`), 'x');
      handle(`b${d}/.n0.md.tmp`);
    }
    expect(watcher.pendingDirectoryCount).toBe(60);
    await Bun.sleep(DEBOUNCE_MS + 10);
    const budget = watcherModule.RENAME_RECONCILE_BUDGET_MS;
    const perTick = [];
    while (watcher.pendingDirectoryCount > 0 && perTick.length < 200) {
      watcher.processQuietFiles();
      perTick.push(watcher.lastReconcileTick);
    }
    expect(watcher.pendingDirectoryCount).toBe(0);
    expect(perTick.reduce((n, t) => n + t.directories, 0)).toBe(60);
    for (const t of perTick) expect(t.elapsedMs).toBeLessThanOrEqual(budget + t.maxDirectoryMs + 1);
    // Every tick that left directories for later had spent its budget.
    for (const t of perTick) if (t.deferred > 0) expect(t.elapsedMs).toBeGreaterThanOrEqual(budget);
    if (process.platform === 'win32') expect(perTick.length).toBeGreaterThan(1);
    // Each queued file is indexed by a later tick or still pending: none is lost.
    expect(manifestPaths().length + watcher.pendingCount).toBe(2400);
    console.log(`CP-stm-092 P3 budget: ${perTick.length} tick(s); max tick ${Math.max(...perTick.map(t => t.elapsedMs)).toFixed(1)} ms`);
  });
  test('a directory quiet for less than the debounce waits; stop() clears pending directories', () => {
    const watcher = makeWatcher(true);
    (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.a.md.tmp', 'rename');
    watcher.processQuietFiles();
    expect(watcher.pendingDirectoryCount).toBe(1);
    watcher.stop();
    expect(watcher.pendingDirectoryCount).toBe(0);
  });

  // Audit S1 (2026-10-21): the reconcile's two statements were left to GC; on Windows the closed
  // database file then stayed open (rename EBUSY) until a collection. Both are finalized now.
  // Minimal file-backed manifest, as the audit's probe: only the reconcile's own statements run.
  test('a reconcile leaves no statement open: its file-backed database renames at once after close, without GC (discriminates on Windows)', async () => {
    const dir = createIsolatedTestDir('files-watcher-release-');
    const dbPath = join(dir, 'manifest.db');
    const fileDb = new Database(dbPath);
    try {
      fileDb.exec(`PRAGMA journal_mode = WAL; CREATE TABLE project_file_manifest (file_path TEXT PRIMARY KEY, file_mtime REAL, file_size INTEGER,
        index_status TEXT DEFAULT 'indexed', error_message TEXT, layout_version INTEGER DEFAULT 2, source_revision INTEGER DEFAULT 0)`);
      writeFileSync(join(project, 'same.md'), 'unchanged');
      const st = statSync(join(project, 'same.md'));
      fileDb.exec(`INSERT INTO project_file_manifest(file_path,file_mtime,file_size) VALUES ('same.md', ${st.mtimeMs / 1000}, ${st.size})`);
      const watcher = new FileWatcher({
        db: fileDb, projectPath: project, excludePatterns: [], includePatterns: ['**/*.md'], codeExtensions: [],
        debounceMs: 1, embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {}, renameReconcile: true,
      });
      (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.same.md.tmp', 'rename');
      await Bun.sleep(5);
      watcher.processQuietFiles();
      expect(watcher.lastReconcileTick.directories).toBe(1);
      expect(watcher.pendingCount).toBe(0); // unchanged: both statements ran (row lookup and directory rows)
      watcher.stop();
    } finally {
      fileDb.close();
    }
    renameSync(dbPath, `${dbPath}.moved`);
    expect(existsSync(`${dbPath}.moved`)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test('a size/mtime-preserving replacement is not seen by the reconcile (declared residual)', async () => {
    const seconds = 1_760_000_000; // whole seconds round-trip exactly on every filesystem here
    writeFileSync(join(project, 'r.md'), '# R\nAAAA\n');
    utimesSync(join(project, 'r.md'), seconds, seconds);
    indexAll();
    writeFileSync(join(project, 'r.md'), '# R\nBBBB\n');
    utimesSync(join(project, 'r.md'), seconds, seconds);
    expect(statSync(join(project, 'r.md')).mtimeMs).toBe(seconds * 1000);
    const watcher = makeWatcher(true);
    (watcher as unknown as { handleEvent(n: string, t?: string): void }).handleEvent('.r.md.tmp', 'rename');
    await Bun.sleep(DEBOUNCE_MS + 10);
    watcher.processQuietFiles();
    expect(watcher.pendingCount).toBe(0);
    expect(indexedText('r.md')).toContain('AAAA');
  });
});
