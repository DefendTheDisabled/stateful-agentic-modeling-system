/**
 * CP-stm-092 P2 (G2): the file indexer never opens a database-named file.
 *
 * On POSIX, opening and closing a live SQLite file by ordinary file I/O releases every SQLite lock
 * this process holds on it (POSIX record locks). Stream A (A-02) showed the consequence under a broad
 * include pattern: the indexer read the live federation.db and its -shm; another window then closed
 * believing it was the last, removed the WAL and SHM, and later acknowledged writes of this window
 * vanished. The two-window arm below runs that sequence through the real scanner and indexer.
 *
 * The name-rule tests use a namespace import, so on a build without the rule only they fail.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation } from '../../src/core/federation.js';
import * as manifest from '../../src/files/manifest.js';
import { scanFilesystem } from '../../src/files/manifest.js';
import { processFile } from '../../src/files/indexer.js';
import { FileWatcher } from '../../src/files/watcher.js';
import {
  DEFAULT_FILE_EXCLUDE_PATTERNS, DEFAULT_FILE_INCLUDE_PATTERNS,
} from '../../src/constants.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { spawnHolder, type Holder } from '../fixtures/restore-test-helpers.js';

let index: Database;
let workspace: string;
const holders: Holder[] = [];

const canSymlink = (() => {
  const dir = createIsolatedTestDir('live-db-symlink-probe-');
  try {
    writeFileSync(join(dir, 'target.txt'), 'x');
    symlinkSync(join(dir, 'target.txt'), join(dir, 'link.txt'));
    return true;
  } catch {
    return false; // Windows without the symlink privilege
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

beforeEach(() => {
  index = new Database(':memory:');
  index.exec('PRAGMA foreign_keys = ON');
  applySchema(index);
  workspace = createIsolatedTestDir('live-db-exclusion-');
  mkdirSync(join(workspace, '.sams'), { recursive: true });
  writeFileSync(join(workspace, 'control.md'), '# Control\nAn ordinary document.\n');
  writeFileSync(join(workspace, '.sams', 'README.md'), '# Workspace\nThis folder holds the federation.\n');
});

afterEach(async () => {
  for (const h of holders.splice(0)) await h.kill();
  index.close();
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* Windows: a closed handle may linger briefly */ }
});

const manifestPaths = () =>
  (index.prepare('SELECT file_path FROM project_file_manifest ORDER BY file_path').all() as { file_path: string }[])
    .map(r => r.file_path);

/** This process's POSIX lock records on the given inodes (Linux only), without the table index column. */
function ownLocks(paths: string[]): string[] {
  const inodes = new Set(paths.filter(existsSync).map(p => String(statSync(p).ino)));
  return readFileSync('/proc/locks', 'utf8').split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(f => f.length >= 8 && f[4] === String(process.pid) && inodes.has(f[5]!.split(':')[2]!))
    .map(f => f.slice(1).join(' '))
    .sort();
}

describe('CP-stm-092 P2: two windows, a broad include pattern, the real scanner and indexer', () => {
  test('every acknowledged federation write survives; database files are not read; documents are indexed', async () => {
    const federationDb = join(workspace, '.sams', 'federation.db');
    const fed = openFederation(workspace);   // this window
    fed.exec('CREATE TABLE g2_probe(v TEXT)');
    fed.exec("INSERT INTO g2_probe VALUES ('before-indexing')");
    const lockPaths = [federationDb, federationDb + '-shm'];
    // A second window already has the federation open (stream A's order).
    const second = spawnHolder(workspace);
    holders.push(second);
    expect((await second.send(`open-federation ${workspace}`)).ok).toBe(true);
    const locksBefore = process.platform === 'linux' ? ownLocks(lockPaths) : [];

    // The indexer, in this window's process, under **/*.
    const scan = scanFilesystem(index, workspace, ['**/*'], DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    for (const file of [...scan.newFiles, ...scan.changedFiles]) processFile(index, workspace, file, {}, {}, [], null);
    // A route that bypasses the scan's name filter: the processFile guard must hold on its own.
    processFile(index, workspace, '.sams/federation.db', {}, {}, [], null);
    const locksAfter = process.platform === 'linux' ? ownLocks(lockPaths) : [];

    // The second window closes; if this window's locks were gone it would believe it was the last
    // connection and remove the WAL and SHM. A new window opens; both write; both close.
    expect((await second.send('close')).ok).toBe(true);
    const third = spawnHolder(workspace);
    holders.push(third);
    expect((await third.send(`open-federation ${workspace}`)).ok).toBe(true);
    fed.exec("INSERT INTO g2_probe VALUES ('acknowledged-by-original-window')");
    expect((await third.send('write acknowledged-by-new-window')).ok).toBe(true);
    fed.close();
    expect((await third.send('close')).ok).toBe(true);

    const reader = new Database(federationDb, { readonly: true });
    let rows: string[];
    try {
      const probe = reader.prepare('SELECT v FROM g2_probe ORDER BY rowid');
      rows = (probe.all() as { v: string }[]).map(r => r.v);
      probe.finalize();
      const holderRows = reader.prepare('SELECT x FROM g1_probe ORDER BY rowid');
      rows.push(...(holderRows.all() as { x: string }[]).map(r => r.x));
      holderRows.finalize();
    } finally {
      reader.close();
    }
    expect(rows).toEqual(['before-indexing', 'acknowledged-by-original-window', 'acknowledged-by-new-window']);
    if (process.platform === 'linux') {
      expect(locksBefore.length).toBeGreaterThan(0);
      expect(locksAfter).toEqual(locksBefore);
    }
    expect(scan.newFiles.filter(f => /federation\.db/.test(f))).toEqual([]);
    expect(manifestPaths()).toEqual(['.sams/README.md', 'control.md']);
  });
});

describe('CP-stm-092 P2: the database-name rule', () => {
  test('database and sidecar names match, case-insensitively, on either separator', () => {
    const rule = manifest.isSqliteDatabaseName;
    expect(typeof rule).toBe('function');
    for (const name of ['sams.db', '.sams/federation.db', 'a/b/opencode.db', 'opencode-dev.db', 'x.sqlite',
      'x.SQLITE3', 'y.db3', 'FEDERATION.DB', 'sams.db-wal', 'sams.db-shm', 'sams.db-journal', 'a\\b\\sams.db',
      '.state/backups/sams-pre-restore-20261020T120000.db']) {
      expect(rule(name)).toBe(true);
    }
    // Confusable names that are not databases or sidecars.
    for (const name of ['notes.md', 'db.md', 'sams.db.md', 'journal.md', 'my-journal.txt', 'x.dbx', 'x.db.br',
      'db/notes.md', 'sams.db/notes.md', 'readme.txt']) {
      expect(rule(name)).toBe(false);
    }
  });

  test.skipIf(!canSymlink)('a symlink to a database is a database-named target; its read is skipped', () => {
    const fed = openFederation(workspace);
    fed.close();
    symlinkSync(join(workspace, '.sams', 'federation.db'), join(workspace, 'notes.md'));
    expect(manifest.isDatabaseNamedTarget(join(workspace, 'notes.md'))).toBe(true);
    expect(manifest.isDatabaseNamedTarget(join(workspace, 'control.md'))).toBe(false);
    processFile(index, workspace, 'notes.md', {}, {}, [], null);
    expect(manifestPaths()).toEqual([]);
  });

  test('the watcher drops database-named events before its include check', () => {
    const watcher = new FileWatcher({
      db: index, projectPath: workspace, excludePatterns: DEFAULT_FILE_EXCLUDE_PATTERNS, includePatterns: ['**/*'],
      codeExtensions: [], embeddingProvider: null, categorySuffixes: {}, authorityPatterns: {},
    });
    const handle = (name: string) => (watcher as unknown as { handleEvent(n: string): void }).handleEvent(name);
    for (const name of ['.sams/federation.db', '.sams/federation.db-wal', '.sams/federation.db-shm', 'x.sqlite']) handle(name);
    expect(watcher.pendingCount).toBe(0);
    handle('notes.md');
    expect(watcher.pendingCount).toBe(1);
    watcher.stop();
  });

  test('a manifest row left by an older build for a database file is purged by the next scan', () => {
    index.prepare(`INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size, parser_type,
      file_category, write_authority, index_status) VALUES ('.sams/federation.db', 'x', 0, 0, 'plaintext',
      'project_file', 'project', 'indexed')`).run();
    openFederation(workspace).close();
    const scan = scanFilesystem(index, workspace, ['**/*'], DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(scan.deletedFiles).toEqual(['.sams/federation.db']);
  });

  test('default patterns still index .sams/README.md-style documents', () => {
    openFederation(workspace).close();
    const scan = scanFilesystem(index, workspace, DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(scan.newFiles.sort()).toEqual(['.sams/README.md', 'control.md']);
  });
});
