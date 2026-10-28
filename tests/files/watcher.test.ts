/**
 * Tests for Filesystem Watcher (§3.22)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { FileWatcher } from '../../src/files/watcher.js';
import { FileScope } from '../../src/files/scope.js';
import { processFile } from '../../src/files/indexer.js';
import { attachFileProducer, publishFileSourceScan, publishFileSourceReady } from '../../src/files/source-state.js';
import {
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
} from '../../src/constants.js';
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

let db: Database;
let testDir: string;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = createIsolatedTestDir('files-watcher-');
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

// ─── CP-049 C-05: watcher embed-drain + pending-count pump ───

// CP-stm-111: the producer that seeds a source and the watcher under test share one policy (its fingerprint
// decides which window may write), so both take this scope.
const watcherScope = new FileScope({
  file_include_patterns: DEFAULT_FILE_INCLUDE_PATTERNS,
  file_exclude_patterns: DEFAULT_FILE_EXCLUDE_PATTERNS,
  file_index_code_extensions: [],
  file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
  file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS,
});

/**
 * CP-stm-111: the embed drain (backfillFileEmbeddings) claims only chunks of a READY source: manifest certified
 * at the current layout and scope generation, valid spans. A standalone FileWatcher never publishes readiness
 * (startup owns it), so a drain test starts from the steady state startup leaves: build it from real files the
 * way startup does (attach a producer, index through the real processFile, publish the scan, then readiness).
 * Chunks stay 'pending' (processFile never embeds); a chunk's text is its file's text when the file has no
 * headings. Nothing here writes a layout, a migration stamp or a readiness receipt by SQL.
 */
function indexReadySource(files: Record<string, string> = {}): void {
  const producer = attachFileProducer(db, watcherScope, { startup: true });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(testDir, path), text);
    expect(processFile(db, testDir, path, DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null,
      { scope: watcherScope, producer }).outcome).toBe('indexed');
  }
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  expect(publishFileSourceReady(db, producer)).toBe(true);
}

function createEmbeddingWatcher(provider: MockEmbeddingProvider, vecAvailable: boolean, debounceMs = 0): FileWatcher {
  return new FileWatcher({
    db,
    projectPath: testDir,
    excludePatterns: DEFAULT_FILE_EXCLUDE_PATTERNS,
    includePatterns: DEFAULT_FILE_INCLUDE_PATTERNS,
    codeExtensions: [],
    debounceMs,
    embeddingProvider: provider,
    categorySuffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    authorityPatterns: DEFAULT_FILE_AUTHORITY_PATTERNS,
    vecAvailable,
    scope: watcherScope,
  });
}

describe('CP-049 C-05 — watcher embed-drain + pending-count pump', () => {
  test('drain after a batch embeds pending chunks to complete with vec rows', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    indexReadySource(); // steady state: startup has finished; the watcher indexes the edit below into a ready source
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, true, 0);
    writeFileSync(join(testDir, 'embed.md'), '# Heading\nSearchable content for embedding.');
    watcher.queueFile('embed.md');

    watcher.processQuietFiles(); // index file → pending chunks → triggers async drain
    await new Promise(r => setTimeout(r, 200));

    const pending = db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='pending'").get() as { c: number };
    const complete = db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='complete'").get() as { c: number };
    const vec = db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as { c: number };
    expect(pending.c).toBe(0);
    expect(complete.c).toBeGreaterThan(0);
    expect(vec.c).toBe(complete.c);
    watcher.stop();
  });

  test('pending-count pump: leftover pending chunks drain on a QUIET tick (no dirty files)', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, true, 0);
    // Simulate leftovers from a prior capped drain — NO dirty files queued.
    indexReadySource({ 'left.md': 'leftover chunk' });
    expect(watcher.pendingCount).toBe(0); // no dirty files queued

    watcher.processQuietFiles(); // toProcess=0, but pendingFileEmbeddings()>0 → drain fires
    await new Promise(r => setTimeout(r, 200));

    const status = db.prepare('SELECT embedding_status FROM project_files').all();
    expect(status).toEqual([{ embedding_status: 'complete' }]); // the one leftover chunk drained on a quiet tick
    watcher.stop();
  });

  test('vecAvailable=false → no drain (FTS5-only); chunks stay pending', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, false, 0); // vec NOT available
    db.exec(`INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1,'x.md','h',1,1)`);
    db.exec(`INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (1,1,'a','ha',0,'c','pending')`);

    watcher.processQuietFiles();
    await new Promise(r => setTimeout(r, 150));

    const status = db.prepare('SELECT embedding_status FROM project_files WHERE id=1').get() as { embedding_status: string };
    expect(status.embedding_status).toBe('pending'); // not drained
    expect(provider.embedDocumentBatchCalls.length).toBe(0);
    watcher.stop();
  });

  test('flushPendingFiles (startup path) does NOT trigger the watcher drain', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, true, 30000);
    writeFileSync(join(testDir, 'flush.md'), '# H\nContent');
    watcher.queueFile('flush.md');

    const flushed = watcher.flushPendingFiles(); // startup path — indexes but must NOT drain
    expect(flushed).toBe(1);
    await new Promise(r => setTimeout(r, 150));

    const pending = db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='pending'").get() as { c: number };
    expect(pending.c).toBeGreaterThan(0);            // left for the startup backfill loop, not the watcher drain
    expect(provider.embedDocumentBatchCalls.length).toBe(0);
    watcher.stop();
  });

  test('re-entrancy + atomic claim: overlapping triggers embed each chunk exactly once', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, true, 0);
    indexReadySource({ 'r1.md': 'chunk 1', 'r2.md': 'chunk 2', 'r3.md': 'chunk 3' });

    // Two synchronous triggers — guard + atomic claim must prevent double-embed.
    watcher.processQuietFiles();
    watcher.processQuietFiles();
    await new Promise(r => setTimeout(r, 250));

    const complete = db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='complete'").get() as { c: number };
    const vec = db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as { c: number };
    expect(complete.c).toBe(3);
    expect(vec.c).toBe(3); // exactly 3 — no duplicate vec rows
    watcher.stop();
  });

  test('backoff: pump stops auto-triggering after MAX consecutive failed drains; a real edit resets the streak', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    // Failing provider: embedDocumentBatch returns all-null → backfill resets rows to 'pending'
    // and returns 0 (sustained failure). Without the breaker, the 5s pump would spin forever.
    let batchCalls = 0;
    const failing: EmbeddingProvider = {
      embedDocument: async () => null,
      embedQuery: async () => null,
      embedDocumentBatch: async (texts: string[]) => { batchCalls++; return texts.map(() => null); },
      dimensions: 768,
      modelId: 'failing',
    };
    const watcher = new FileWatcher({
      db, projectPath: testDir,
      excludePatterns: DEFAULT_FILE_EXCLUDE_PATTERNS,
      includePatterns: DEFAULT_FILE_INCLUDE_PATTERNS,
      codeExtensions: [],
      debounceMs: 0,
      embeddingProvider: failing,
      categorySuffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
      authorityPatterns: DEFAULT_FILE_AUTHORITY_PATTERNS,
      vecAvailable: true,
      scope: watcherScope,
    });
    indexReadySource({ 'fail.md': 'c' });

    // Each quiet tick triggers a drain that fails; the streak increments and the pump backs off.
    for (let i = 0; i < 6; i++) {
      watcher.processQuietFiles();
      await new Promise(r => setTimeout(r, 40)); // let the async drain settle the streak
    }
    const callsAtBackoff = batchCalls;
    expect(callsAtBackoff).toBe(3); // FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES — no attempts after backoff
    // The chunk is still pending (never embedded) but the pump no longer spins.
    expect((db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='pending'").get() as { c: number }).c).toBe(1);

    // Further quiet ticks: backed off → no new attempts.
    watcher.processQuietFiles();
    await new Promise(r => setTimeout(r, 40));
    expect(batchCalls).toBe(callsAtBackoff);

    // A real edit (toProcess > 0) clears the streak → the drain re-attempts.
    writeFileSync(join(testDir, 'real.md'), '# Real\nnew content');
    watcher.queueFile('real.md');
    watcher.processQuietFiles();
    await new Promise(r => setTimeout(r, 40));
    expect(batchCalls).toBeGreaterThan(callsAtBackoff);
    watcher.stop();
  });

  test('shutdown guard: stop() blocks subsequent drains (no embed, no throw)', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    const provider = new MockEmbeddingProvider();
    const watcher = createEmbeddingWatcher(provider, true, 0);
    db.exec(`INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1,'s.md','h',1,1)`);
    db.exec(`INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (1,1,'a','ha',0,'c','pending')`);

    watcher.stop(); // sets stopped = true
    expect(() => watcher.processQuietFiles()).not.toThrow(); // post-stop tick is inert (no COUNT, no drain)
    await new Promise(r => setTimeout(r, 40));

    expect(provider.embedDocumentBatchCalls.length).toBe(0); // no drain ran
    expect((db.prepare("SELECT embedding_status FROM project_files WHERE id=1").get() as { embedding_status: string }).embedding_status).toBe('pending');
  });
});
