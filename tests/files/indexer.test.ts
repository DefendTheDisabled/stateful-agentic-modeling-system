/**
 * Tests for Incremental Re-Indexing Engine (§3.22)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { processFile, backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from '../../src/files/indexer.js';
import { DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS } from '../../src/constants.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildSectionKey } from '../../src/files/chunkers.js';

let db: Database;
let testDir: string;

const catSuffix = DEFAULT_FILE_CATEGORY_SUFFIXES;
const authPat = DEFAULT_FILE_AUTHORITY_PATTERNS;
// CP-stm-111 3.1: a section key is the tagged hash of the full heading line ('# Gamma'), not the bare heading text.
const headingKey = (headingLine: string) => buildSectionKey('heading', headingLine, 1);

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = createIsolatedTestDir('files-indexer-');
});

afterEach(() => {
  db.close();
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true, force: true });
  }
});

// ─── processFile ──────────────────────────────────────────────

describe('processFile', () => {
  test('new file → manifest + chunks created', () => {
    writeFileSync(join(testDir, 'test.md'), '# Section A\nContent A\n\n# Section B\nContent B');
    processFile(db, testDir, 'test.md', catSuffix, authPat, [], null);

    const manifest = db.prepare('SELECT * FROM project_file_manifest WHERE file_path = ?').get('test.md') as any;
    expect(manifest).toBeTruthy();
    expect(manifest.index_status).toBe('indexed');
    expect(manifest.parser_type).toBe('markdown');

    const chunks = db.prepare('SELECT * FROM project_files WHERE file_id = ?').all(manifest.id) as any[];
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c: any) => c.section_key === headingKey('# Section A'))).toBe(true);
    expect(chunks.some((c: any) => c.section_key === headingKey('# Section B'))).toBe(true);
  });

  test('FTS5 populated via triggers', () => {
    writeFileSync(join(testDir, 'search.md'), '# Unique Keyword\nThis is searchable content.');
    processFile(db, testDir, 'search.md', catSuffix, authPat, [], null);

    const ftsResult = db.prepare(
      "SELECT * FROM project_files_fts WHERE project_files_fts MATCH 'searchable'"
    ).all();
    expect(ftsResult.length).toBeGreaterThan(0);
  });

  test('incremental: changed section → only that section rebuilt', () => {
    // First index
    writeFileSync(join(testDir, 'incr.md'), '# Stable\nUnchanged\n\n# Dynamic\nVersion 1');
    processFile(db, testDir, 'incr.md', catSuffix, authPat, [], null);

    const manifest = db.prepare('SELECT id FROM project_file_manifest WHERE file_path = ?').get('incr.md') as any;
    const chunksBefore = db.prepare('SELECT * FROM project_files WHERE file_id = ?').all(manifest.id) as any[];
    const stableChunkBefore = chunksBefore.find((c: any) => c.section_key === headingKey('# Stable'));
    const dynamicChunkBefore = chunksBefore.find((c: any) => c.section_key === headingKey('# Dynamic'));

    // Change only the Dynamic section
    writeFileSync(join(testDir, 'incr.md'), '# Stable\nUnchanged\n\n# Dynamic\nVersion 2');
    processFile(db, testDir, 'incr.md', catSuffix, authPat, [], null);

    const chunksAfter = db.prepare('SELECT * FROM project_files WHERE file_id = ?').all(manifest.id) as any[];
    const stableChunkAfter = chunksAfter.find((c: any) => c.section_key === headingKey('# Stable'));
    const dynamicChunkAfter = chunksAfter.find((c: any) => c.section_key === headingKey('# Dynamic'));

    // Stable section should keep the same hash (and same row id)
    expect(stableChunkAfter!.section_hash).toBe(stableChunkBefore!.section_hash);
    // Dynamic section should have a different hash
    expect(dynamicChunkAfter!.section_hash).not.toBe(dynamicChunkBefore!.section_hash);
    expect(dynamicChunkAfter!.chunk_content).toContain('Version 2');
  });

  test('deleted file → manifest + chunks removed', () => {
    writeFileSync(join(testDir, 'del.md'), '# To Delete\nContent');
    processFile(db, testDir, 'del.md', catSuffix, authPat, [], null);
    expect((db.prepare('SELECT COUNT(*) as cnt FROM project_file_manifest').get() as any).cnt).toBe(1);

    // Delete the file, then re-process
    unlinkSync(join(testDir, 'del.md'));
    processFile(db, testDir, 'del.md', catSuffix, authPat, [], null);
    expect((db.prepare('SELECT COUNT(*) as cnt FROM project_file_manifest').get() as any).cnt).toBe(0);
    expect((db.prepare('SELECT COUNT(*) as cnt FROM project_files').get() as any).cnt).toBe(0);
  });

  test('section insertion does not break other sections (section_key stability)', () => {
    writeFileSync(join(testDir, 'stable.md'), '# Alpha\nContent A\n\n# Gamma\nContent C');
    processFile(db, testDir, 'stable.md', catSuffix, authPat, [], null);

    const manifest = db.prepare('SELECT id FROM project_file_manifest WHERE file_path = ?').get('stable.md') as any;
    const gammaHashBefore = (db.prepare(
      "SELECT section_hash FROM project_files WHERE file_id = ? AND section_key = ?"
    ).get(manifest.id, headingKey('# Gamma')) as any)?.section_hash;
    expect(gammaHashBefore).toBeTruthy(); // guards the comparison below against passing on two undefineds

    // Insert a new section between Alpha and Gamma
    writeFileSync(join(testDir, 'stable.md'), '# Alpha\nContent A\n\n# Beta\nContent B\n\n# Gamma\nContent C');
    processFile(db, testDir, 'stable.md', catSuffix, authPat, [], null);

    const gammaHashAfter = (db.prepare(
      "SELECT section_hash FROM project_files WHERE file_id = ? AND section_key = ?"
    ).get(manifest.id, headingKey('# Gamma')) as any)?.section_hash;

    // Gamma should be unchanged (stable section_key)
    expect(gammaHashAfter).toBe(gammaHashBefore);
    // Beta should now exist
    const betaChunk = db.prepare(
      "SELECT * FROM project_files WHERE file_id = ? AND section_key = ?"
    ).get(manifest.id, headingKey('# Beta'));
    expect(betaChunk).toBeTruthy();
  });

  test('section deletion removes orphaned chunks', () => {
    writeFileSync(join(testDir, 'orphan.md'), '# Keep\nContent\n\n# Remove\nTemp');
    processFile(db, testDir, 'orphan.md', catSuffix, authPat, [], null);

    const manifest = db.prepare('SELECT id FROM project_file_manifest WHERE file_path = ?').get('orphan.md') as any;
    expect(db.prepare(
      "SELECT COUNT(*) as cnt FROM project_files WHERE file_id = ? AND section_key = ?"
    ).get(manifest.id, headingKey('# Remove'))).toEqual({ cnt: 1 });

    // Remove the section
    writeFileSync(join(testDir, 'orphan.md'), '# Keep\nContent');
    processFile(db, testDir, 'orphan.md', catSuffix, authPat, [], null);

    expect(db.prepare(
      "SELECT COUNT(*) as cnt FROM project_files WHERE file_id = ? AND section_key = ?"
    ).get(manifest.id, headingKey('# Remove'))).toEqual({ cnt: 0 });
  });

  test('all chunks have embedding_status = pending', () => {
    writeFileSync(join(testDir, 'embed.md'), '# Heading\nSome content here');
    processFile(db, testDir, 'embed.md', catSuffix, authPat, [], null);

    const chunks = db.prepare('SELECT embedding_status FROM project_files').all() as any[];
    for (const c of chunks) {
      expect(c.embedding_status).toBe('pending');
    }
  });
});

// ─── backfillFileEmbeddings ───────────────────────────────────

describe('backfillFileEmbeddings', () => {
  test('processes pending chunks with embedding provider', async () => {
    writeFileSync(join(testDir, 'emb.md'), '# Test\nContent for embedding');
    processFile(db, testDir, 'emb.md', catSuffix, authPat, [], null);

    // Since vec_project_files may not exist in test env, verify the function handles gracefully
    const mockProvider: EmbeddingProvider = {
      embedDocument: async () => null, // Simulate failed embedding
      embedQuery: async () => null,
      dimensions: 768,
      modelId: 'test-model',
    };

    const embedded = await backfillFileEmbeddings(db, mockProvider, 10);
    // Even with null embeddings, function should complete
    expect(embedded).toBe(0);

    // CP-025: When ALL embeddings fail (transient batch failure), rows are reset
    // to 'pending' for auto-retry — NOT marked 'failed'. This is the key retry
    // semantic change: transient failures auto-retry on the next cycle.
    const pending = db.prepare("SELECT embedding_status FROM project_files WHERE embedding_status = 'pending'").all();
    expect(pending.length).toBeGreaterThan(0);
  });

  test('claims shortest chunks first within a backfill batch', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    db.exec(`
      INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size)
      VALUES (1, 'claim-order.md', 'hash', 1, 1)
    `);
    db.exec(`
      INSERT INTO project_files
        (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status)
      VALUES
        (1, 1, 'a', 'hash-a', 0, 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 'pending'),
        (2, 1, 'b', 'hash-b', 0, 'tiny', 'pending'),
        (3, 1, 'c', 'hash-c', 0, 'medium text', 'pending')
    `);

    const mockProvider = new MockEmbeddingProvider();

    const embedded = await backfillFileEmbeddings(db, mockProvider, 2);

    expect(embedded).toBe(2);
    expect(mockProvider.embedDocumentBatchCalls).toHaveLength(1);
    expect(mockProvider.embedDocumentBatchCalls[0]).toEqual(['tiny', 'medium text']);
  });
});

// ─── cleanupFileEmbeddingOrphans ──────────────────────────────

describe('cleanupFileEmbeddingOrphans', () => {
  test('handles missing vec table gracefully', () => {
    // In test env without sqlite-vec, this should not crash
    const result = cleanupFileEmbeddingOrphans(db);
    expect(result).toBe(0);
  });
});

// ─── CP-049 C-05: concurrent backfill claim is idempotent ──────

describe('CP-049 C-05 — backfillFileEmbeddings concurrent claim is idempotent', () => {
  test('two concurrent backfill calls embed each pending chunk exactly once', async () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    db.exec(`INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1,'c.md','h',1,1)`);
    const ins = db.prepare(`INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (?,1,?,?,0,?,'pending')`);
    for (let i = 1; i <= 4; i++) ins.run(i, 'k' + i, 'h' + i, 'chunk ' + i);

    const provider = new MockEmbeddingProvider();
    const [a, b] = await Promise.all([
      backfillFileEmbeddings(db, provider, 64),
      backfillFileEmbeddings(db, provider, 64),
    ]);

    expect(a + b).toBe(4);                 // each chunk embedded once across both calls (atomic claim)
    const complete = db.prepare("SELECT COUNT(*) AS c FROM project_files WHERE embedding_status='complete'").get() as { c: number };
    const vec = db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as { c: number };
    expect(complete.c).toBe(4);
    expect(vec.c).toBe(4);                 // no duplicate vec rows
  });
});

// ─── CP-049 C-06: cleanupFileEmbeddingOrphans removes orphaned vec rows ──

describe('CP-049 C-06 — cleanupFileEmbeddingOrphans removes orphaned vec rows', () => {
  const emb = new Float32Array([0.1, 0.2, 0.3]);

  test('removes vec rows with no matching project_files.id; keeps live rows', () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    db.exec(`INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1,'f.md','h',1,1)`);
    db.exec(`INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (10,1,'a','ha',0,'live','complete')`);
    db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(10, emb);   // live
    db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(999, emb);  // orphan
    db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(1000, emb); // orphan

    const removed = cleanupFileEmbeddingOrphans(db);
    expect(removed).toBe(2);
    expect((db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as any).c).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS c FROM vec_project_files WHERE rowid=10').get() as any).c).toBe(1); // live kept
  });

  test('drains edit-generated orphans (section removed → project_files row deleted → vec orphan)', () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    writeFileSync(join(testDir, 'edit.md'), '# Keep\nContent\n\n# Drop\nTemp');
    processFile(db, testDir, 'edit.md', catSuffix, authPat, [], null);
    // Simulate embeddings for every current chunk.
    for (const c of db.prepare('SELECT id FROM project_files').all() as Array<{ id: number }>) {
      db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(c.id, emb);
    }
    // Edit: drop the "Drop" section → its project_files row is deleted → vec row orphaned.
    writeFileSync(join(testDir, 'edit.md'), '# Keep\nContent');
    processFile(db, testDir, 'edit.md', catSuffix, authPat, [], null);

    const liveIds = (db.prepare('SELECT id FROM project_files').all() as Array<{ id: number }>).map(r => r.id);
    const vecBefore = (db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as any).c;
    expect(vecBefore).toBeGreaterThan(liveIds.length); // at least one orphan now exists

    const removed = cleanupFileEmbeddingOrphans(db);
    expect(removed).toBeGreaterThanOrEqual(1);
    // Every remaining vec row maps to a live project_files row.
    for (const r of db.prepare('SELECT rowid FROM vec_project_files').all() as Array<{ rowid: number }>) {
      expect(liveIds).toContain(r.rowid);
    }
  });

  test('safe when there are no orphans (returns 0)', () => {
    db.exec('CREATE TABLE vec_project_files (rowid INTEGER PRIMARY KEY, chunk_embedding BLOB)');
    db.exec(`INSERT INTO project_file_manifest (id, file_path, file_hash, file_mtime, file_size) VALUES (1,'f.md','h',1,1)`);
    db.exec(`INSERT INTO project_files (id, file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status) VALUES (5,1,'a','ha',0,'c','complete')`);
    db.prepare('INSERT INTO vec_project_files (rowid, chunk_embedding) VALUES (?, ?)').run(5, emb);
    expect(cleanupFileEmbeddingOrphans(db)).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM vec_project_files').get() as any).c).toBe(1);
  });
});
