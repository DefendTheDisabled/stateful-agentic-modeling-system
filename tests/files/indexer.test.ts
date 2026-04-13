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
import { MockEmbeddingProvider } from '../../src/write/embedding.js';

let db: Database;
let testDir: string;

const catSuffix = DEFAULT_FILE_CATEGORY_SUFFIXES;
const authPat = DEFAULT_FILE_AUTHORITY_PATTERNS;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = join(process.cwd(), '.test-files-indexer-' + Date.now());
  mkdirSync(testDir, { recursive: true });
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
    expect(chunks.some((c: any) => c.section_key === 'Section A')).toBe(true);
    expect(chunks.some((c: any) => c.section_key === 'Section B')).toBe(true);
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
    const stableChunkBefore = chunksBefore.find((c: any) => c.section_key === 'Stable');
    const dynamicChunkBefore = chunksBefore.find((c: any) => c.section_key === 'Dynamic');

    // Change only the Dynamic section
    writeFileSync(join(testDir, 'incr.md'), '# Stable\nUnchanged\n\n# Dynamic\nVersion 2');
    processFile(db, testDir, 'incr.md', catSuffix, authPat, [], null);

    const chunksAfter = db.prepare('SELECT * FROM project_files WHERE file_id = ?').all(manifest.id) as any[];
    const stableChunkAfter = chunksAfter.find((c: any) => c.section_key === 'Stable');
    const dynamicChunkAfter = chunksAfter.find((c: any) => c.section_key === 'Dynamic');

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
      "SELECT section_hash FROM project_files WHERE file_id = ? AND section_key = 'Gamma'"
    ).get(manifest.id) as any)?.section_hash;

    // Insert a new section between Alpha and Gamma
    writeFileSync(join(testDir, 'stable.md'), '# Alpha\nContent A\n\n# Beta\nContent B\n\n# Gamma\nContent C');
    processFile(db, testDir, 'stable.md', catSuffix, authPat, [], null);

    const gammaHashAfter = (db.prepare(
      "SELECT section_hash FROM project_files WHERE file_id = ? AND section_key = 'Gamma'"
    ).get(manifest.id) as any)?.section_hash;

    // Gamma should be unchanged (stable section_key)
    expect(gammaHashAfter).toBe(gammaHashBefore);
    // Beta should now exist
    const betaChunk = db.prepare(
      "SELECT * FROM project_files WHERE file_id = ? AND section_key = 'Beta'"
    ).get(manifest.id);
    expect(betaChunk).toBeTruthy();
  });

  test('section deletion removes orphaned chunks', () => {
    writeFileSync(join(testDir, 'orphan.md'), '# Keep\nContent\n\n# Remove\nTemp');
    processFile(db, testDir, 'orphan.md', catSuffix, authPat, [], null);

    const manifest = db.prepare('SELECT id FROM project_file_manifest WHERE file_path = ?').get('orphan.md') as any;
    expect(db.prepare(
      "SELECT COUNT(*) as cnt FROM project_files WHERE file_id = ? AND section_key = 'Remove'"
    ).get(manifest.id)).toEqual({ cnt: 1 });

    // Remove the section
    writeFileSync(join(testDir, 'orphan.md'), '# Keep\nContent');
    processFile(db, testDir, 'orphan.md', catSuffix, authPat, [], null);

    expect(db.prepare(
      "SELECT COUNT(*) as cnt FROM project_files WHERE file_id = ? AND section_key = 'Remove'"
    ).get(manifest.id)).toEqual({ cnt: 0 });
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
