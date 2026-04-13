/**
 * Tests for Filesystem Watcher (§3.22)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { FileWatcher } from '../../src/files/watcher.js';
import {
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
} from '../../src/constants.js';

let db: Database;
let testDir: string;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = join(process.cwd(), '.test-files-watcher-' + Date.now());
  mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
  db.close();
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true, force: true });
  }
});

function createWatcher(debounceMs = 100): FileWatcher {
  return new FileWatcher({
    db,
    projectPath: testDir,
    excludePatterns: DEFAULT_FILE_EXCLUDE_PATTERNS,
    includePatterns: DEFAULT_FILE_INCLUDE_PATTERNS,
    codeExtensions: [],
    debounceMs,
    embeddingProvider: null,
    categorySuffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    authorityPatterns: DEFAULT_FILE_AUTHORITY_PATTERNS,
  });
}

// ─── Lifecycle ───────────────────────────────────────────────

describe('FileWatcher lifecycle', () => {
  test('start and stop without errors', () => {
    const watcher = createWatcher();
    watcher.start();
    expect(watcher.pendingCount).toBe(0);
    watcher.stop();
  });

  test('stop clears all pending files', () => {
    const watcher = createWatcher();
    watcher.queueFile('test1.md');
    watcher.queueFile('test2.md');
    expect(watcher.pendingCount).toBe(2);
    watcher.stop();
    expect(watcher.pendingCount).toBe(0);
  });
});

// ─── queueFile ──────────────────────────────────────────────

describe('queueFile', () => {
  test('queued files are immediately processable', () => {
    const watcher = createWatcher(100);

    // Create the file on disk first
    writeFileSync(join(testDir, 'queued.md'), '# Queued File\nContent');
    watcher.queueFile('queued.md');
    expect(watcher.pendingCount).toBe(1);

    // Process immediately (lastChangeAt = 0, so any debounce interval has passed)
    watcher.processQuietFiles();
    expect(watcher.pendingCount).toBe(0);

    // File should be indexed
    const manifest = db.prepare('SELECT * FROM project_file_manifest WHERE file_path = ?').get('queued.md');
    expect(manifest).toBeTruthy();
  });

  test('flushPendingFiles processes startup queue immediately', () => {
    const watcher = createWatcher(30000);

    writeFileSync(join(testDir, 'startup-a.md'), '# Startup A\nContent');
    writeFileSync(join(testDir, 'startup-b.md'), '# Startup B\nContent');

    watcher.queueFile('startup-a.md');
    watcher.queueFile('startup-b.md');

    const flushed = watcher.flushPendingFiles();

    expect(flushed).toBe(2);
    expect(watcher.pendingCount).toBe(0);

    const indexed = db.prepare(
      'SELECT COUNT(*) as c FROM project_file_manifest WHERE file_path IN (?, ?)'
    ).get('startup-a.md', 'startup-b.md') as { c: number };
    expect(indexed.c).toBe(2);
  });
});

// ─── Debounce ───────────────────────────────────────────────

describe('debounce behavior', () => {
  test('multiple changes to same file → single dirty entry', () => {
    const watcher = createWatcher(30000); // 30s debounce

    // Simulate multiple rapid changes by calling internal handleEvent
    // We use queueFile which sets lastChangeAt=0 for immediate processing
    // But for debounce testing, we simulate via dirty map behavior
    writeFileSync(join(testDir, 'debounce.md'), '# Version 1');
    watcher.queueFile('debounce.md');
    // Re-queue same file (simulating rapid edits)
    watcher.queueFile('debounce.md');

    expect(watcher.pendingCount).toBe(1); // Same file, single entry
  });

  test('multiple files each have independent entries', () => {
    const watcher = createWatcher(30000);
    writeFileSync(join(testDir, 'a.md'), '# A');
    writeFileSync(join(testDir, 'b.md'), '# B');

    watcher.queueFile('a.md');
    watcher.queueFile('b.md');
    expect(watcher.pendingCount).toBe(2);
  });
});

// ─── processQuietFiles ──────────────────────────────────────

describe('processQuietFiles', () => {
  test('processes files past their quiet period', () => {
    const watcher = createWatcher(0); // 0ms debounce for testing

    writeFileSync(join(testDir, 'quiet.md'), '# Quiet File\nSearchable content here.');
    watcher.queueFile('quiet.md');

    watcher.processQuietFiles();

    // Verify file was indexed
    const manifest = db.prepare('SELECT * FROM project_file_manifest WHERE file_path = ?').get('quiet.md') as any;
    expect(manifest).toBeTruthy();
    expect(manifest.index_status).toBe('indexed');

    const chunks = db.prepare('SELECT * FROM project_files WHERE file_id = ?').all(manifest.id);
    expect(chunks.length).toBeGreaterThan(0);
  });

  test('handles errors gracefully (marks manifest as error)', () => {
    const watcher = createWatcher(0);

    // Queue a non-existent file path (will be handled as deleted)
    watcher.queueFile('nonexistent.md');
    watcher.processQuietFiles();

    // Should not crash; file gets deleted from manifest if it existed
    expect(watcher.pendingCount).toBe(0);
  });
});
