/**
 * CP-stm-086 D15 and recheck N5 - the file-index startup work yields between its steps,
 * checks disposal after each yield, never leaves a watcher behind a disposed instance, and
 * runs once per project per process (D14 kind 'file-index'). §7.3 items 28 and the D15
 * preservation row ("dispose at each yield").
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runFileIndexStartup, type FileIndexStartupDeps, type FileIndexYieldPoint } from '../../src/files/startup.js';
import type { FileWatcher } from '../../src/files/watcher.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import {
  __resetSingleFlightRegistryForTests,
  createOwnerToken,
  releaseSingleFlightOwner,
  singleFlightHolder,
} from '../../src/core/single-flight-registry.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

let project: string;
let dbs: Database[] = [];
let watchers: FileWatcher[] = [];

function makeDb(): Database {
  const { db } = createTestDb();
  seedProjectMeta(db, 'test-project');
  dbs.push(db);
  return db;
}

interface Run {
  deps: FileIndexStartupDeps;
  abort: AbortController;
  published: Array<FileWatcher | null>;
  yields: FileIndexYieldPoint[];
}

function makeRun(db: Database, owner: string, abortAt?: FileIndexYieldPoint): Run {
  const abort = new AbortController();
  const published: Array<FileWatcher | null> = [];
  const yields: FileIndexYieldPoint[] = [];
  const deps: FileIndexStartupDeps = {
    db,
    projectPath: project,
    config: {
      file_include_patterns: CONFIG_DEFAULTS.file_include_patterns,
      file_exclude_patterns: CONFIG_DEFAULTS.file_exclude_patterns,
      file_category_suffixes: CONFIG_DEFAULTS.file_category_suffixes,
      file_authority_patterns: CONFIG_DEFAULTS.file_authority_patterns,
      file_index_code_extensions: CONFIG_DEFAULTS.file_index_code_extensions,
    },
    embeddingProvider: null,
    vecAvailable: false,
    owner,
    signal: abort.signal,
    setWatcher: (w) => { published.push(w); if (w) watchers.push(w); },
    yieldTurn: async (point) => {
      yields.push(point);
      if (point === abortAt) abort.abort();
      await Bun.sleep(0);
    },
  };
  return { deps, abort, published, yields };
}

function manifestCount(db: Database): number {
  return db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM project_file_manifest').get()!.c;
}

beforeEach(() => {
  __resetSingleFlightRegistryForTests();
  project = mkdtempSync(join(tmpdir(), 'sams-cp086-files-'));
  mkdirSync(join(project, 'docs'), { recursive: true });
  writeFileSync(join(project, 'docs', 'alpha.md'), '# Alpha\n\nAlpha notes about the design.\n');
  writeFileSync(join(project, 'docs', 'beta.md'), '# Beta\n\nBeta notes about the build.\n');
  dbs = [];
  watchers = [];
});

afterEach(() => {
  for (const w of watchers) { try { w.stop(); } catch { /* ignore */ } }
  for (const db of dbs) { try { db.close(); } catch { /* ignore */ } }
  try { rmSync(project, { recursive: true, force: true }); } catch { /* ignore */ }
  __resetSingleFlightRegistryForTests();
});

describe('CP-stm-086 D15 - file-index startup yields and honours disposal', () => {
  test('a full run scans, starts and publishes one watcher, yields at each step and holds the entry', async () => {
    const db = makeDb();
    const owner = createOwnerToken('a');
    const run = makeRun(db, owner);
    expect(await runFileIndexStartup(run.deps)).toBe('completed');
    expect(run.yields).toEqual(['after_scan', 'after_watcher_start', 'after_flush']);
    expect(run.published).toHaveLength(1);
    expect(run.published[0]).not.toBeNull();
    expect(manifestCount(db)).toBe(2);
    expect(singleFlightHolder('file-index', project)).toBe(owner);
  });

  for (const point of ['after_scan', 'after_watcher_start', 'after_flush'] as const) {
    test(`disposed at ${point}: stops there, no watcher survives, the entry is released, no later database use`, async () => {
      const db = makeDb();
      const run = makeRun(db, createOwnerToken('a'), point);
      expect(await runFileIndexStartup(run.deps)).toBe('disposed');
      expect(run.yields[run.yields.length - 1]).toBe(point);
      if (point === 'after_scan') {
        expect(run.published).toEqual([]); // the watcher was never created
      } else {
        expect(run.published).toHaveLength(2);
        const created = run.published[0] as unknown as { stopped: boolean };
        expect(created.stopped).toBe(true);
        expect(run.published[1]).toBeNull();
      }
      expect(singleFlightHolder('file-index', project)).toBeNull();
      // Shutdown closes the database next: nothing of this run may touch it afterwards.
      db.close();
      writeFileSync(join(project, 'docs', 'gamma.md'), '# Gamma\n');
      await Bun.sleep(100);
      expect(run.published.filter(w => w !== null)).toHaveLength(point === 'after_scan' ? 0 : 1);
    });
  }

  test('an instance disposed before the timer fires does nothing', async () => {
    const db = makeDb();
    const run = makeRun(db, createOwnerToken('a'));
    run.abort.abort();
    expect(await runFileIndexStartup(run.deps)).toBe('disposed');
    expect(run.yields).toEqual([]);
    expect(manifestCount(db)).toBe(0);
  });
});

describe('CP-stm-086 recheck N5 - file-index startup work once per project per process', () => {
  test('two instances: one scan and one watcher; the survivor takes over when the holder is disposed', async () => {
    const dbA = makeDb();
    const dbB = makeDb();
    const ownerA = createOwnerToken('a');
    const ownerB = createOwnerToken('b');
    const a = makeRun(dbA, ownerA);
    const b = makeRun(dbB, ownerB);
    expect(await runFileIndexStartup(a.deps)).toBe('completed');
    expect(await runFileIndexStartup(b.deps)).toBe('held_elsewhere');
    expect(b.yields).toEqual([]);
    expect(manifestCount(dbB)).toBe(0); // B scanned nothing
    expect(b.published).toEqual([]);

    // A is disposed (shutdown: abort, stop its watcher, release its entries).
    a.abort.abort();
    (a.published[0] as FileWatcher).stop();
    releaseSingleFlightOwner(ownerA);
    try {
      // B publishes before its initial flush; after_flush is recorded only once the flush returned.
      for (let i = 0; i < 200 && !b.yields.includes('after_flush'); i++) await Bun.sleep(10);
      expect(b.yields).toEqual(['after_scan', 'after_watcher_start', 'after_flush']);
      expect(b.published).toHaveLength(1);
      expect(b.published[0]).not.toBeNull();
      expect(manifestCount(dbB)).toBe(2);
      expect(singleFlightHolder('file-index', project)).toBe(ownerB);
    } finally {
      // Pass or fail, dispose B before afterEach closes dbB: its takeover stops at its next check.
      b.abort.abort();
    }
  });

  test('a disposed waiting instance does not take over', async () => {
    const dbA = makeDb();
    const dbB = makeDb();
    const ownerA = createOwnerToken('a');
    const a = makeRun(dbA, ownerA);
    const b = makeRun(dbB, createOwnerToken('b'));
    expect(await runFileIndexStartup(a.deps)).toBe('completed');
    expect(await runFileIndexStartup(b.deps)).toBe('held_elsewhere');
    b.abort.abort();
    releaseSingleFlightOwner(ownerA);
    await Bun.sleep(100);
    expect(b.published).toEqual([]);
    expect(singleFlightHolder('file-index', project)).toBeNull();
  });
});
