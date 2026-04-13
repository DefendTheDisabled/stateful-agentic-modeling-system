/**
 * Incremental Re-Indexing Engine (§3.22)
 *
 * When a file's file_hash changes:
 * 1. Parse file into sections → compute section_key + section_hash for each
 * 2. Compare against stored section_key/section_hash
 * 3. Unchanged sections → skip (no work)
 * 4. Changed sections → delete old chunks, re-chunk, insert new chunks
 * 5. New sections → chunk and insert
 * 6. Orphaned sections (in DB but not in parsed file) → delete
 * 7. Update manifest: file_hash, file_mtime, chunk_count, index_status
 *
 * ⚠ FTS5 sync is IMMEDIATE via SQLite triggers (INSERT/DELETE on project_files)
 * ⚠ vec0 embedding is BACKGROUND — chunks inserted with embedding_status='pending'
 * ⚠ Embedding uses search_document: prefix (same as state entries, §4.5)
 * ⚠ vec_project_files rowids match project_files.id (1:1 invariant)
 */

import { Database } from 'bun:sqlite';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbeddingProvider, ParserType } from '../types.js';
import { computeFileHash, upsertManifest, deleteFromManifest } from './manifest.js';
import { getChunker } from './chunkers.js';
import { samsDebug } from '../core/debug.js';

// ─── Section Hash ─────────────────────────────────────────────

function computeSectionHash(content: string): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(content);
  return hasher.digest('hex');
}

// ─── Row types ────────────────────────────────────────────────

interface StoredSection {
  section_key: string;
  section_hash: string;
}

interface ManifestRow {
  id: number;
  file_hash: string;
  parser_type: ParserType;
}

// ─── Core Processing ──────────────────────────────────────────

/**
 * Process a single file: scan → hash → parse → incremental re-index.
 * Called by the watcher (post-debounce) and by the startup scan.
 */
export function processFile(
  db: Database,
  projectPath: string,
  relPath: string,
  categorySuffixes: Record<string, string>,
  authorityPatterns: Record<string, string[]>,
  codeExtensions: string[],
  embeddingProvider: EmbeddingProvider | null,
): void {
  const absPath = join(projectPath, relPath);

  // Handle deleted files
  if (!existsSync(absPath)) {
    deleteFromManifest(db, relPath);
    return;
  }

  const stat = statSync(absPath);
  const content = readFileSync(absPath, 'utf-8');

  // Upsert manifest (computes hash, assigns category/authority/parser)
  const manifestId = upsertManifest(db, relPath, content, stat,
    categorySuffixes, authorityPatterns, codeExtensions);

  // Get current manifest row
  const manifest = db.prepare(
    'SELECT id, file_hash, parser_type FROM project_file_manifest WHERE id = ?'
  ).get(manifestId) as ManifestRow;

  // Get the chunker for this file type
  const chunker = getChunker(manifest.parser_type);

  // Parse into sections
  const parsedSections = chunker.parseSections(content);
  const parsedSectionMap = new Map<string, {
    hash: string; content: string; lineStart: number;
    lineEnd: number; heading: string;
  }>();

  for (const section of parsedSections) {
    const sHash = computeSectionHash(section.content);
    parsedSectionMap.set(section.sectionKey, {
      hash: sHash,
      content: section.content,
      lineStart: section.lineStart,
      lineEnd: section.lineEnd,
      heading: section.sectionHeading,
    });
  }

  // Get stored sections
  const storedSections = db.prepare(
    'SELECT DISTINCT section_key, section_hash FROM project_files WHERE file_id = ?'
  ).all(manifestId) as StoredSection[];
  const storedMap = new Map<string, string>();
  for (const s of storedSections) {
    storedMap.set(s.section_key, s.section_hash);
  }

  // Begin transaction for atomic section updates
  const transaction = db.transaction(() => {
    let totalChunks = 0;

    // Process each parsed section
    for (const [sectionKey, parsed] of parsedSectionMap) {
      const storedHash = storedMap.get(sectionKey);

      if (storedHash === parsed.hash) {
        // Section unchanged — skip re-chunking
        // But count existing chunks for manifest update
        const countRow = db.prepare(
          'SELECT COUNT(*) as cnt FROM project_files WHERE file_id = ? AND section_key = ?'
        ).get(manifestId, sectionKey) as { cnt: number };
        totalChunks += countRow.cnt;
        continue;
      }

      // Section changed or new — delete old chunks, insert new
      db.prepare(
        'DELETE FROM project_files WHERE file_id = ? AND section_key = ?'
      ).run(manifestId, sectionKey);

      // Chunk the section
      const section = {
        sectionKey,
        sectionHeading: parsed.heading,
        content: parsed.content,
        lineStart: parsed.lineStart,
        lineEnd: parsed.lineEnd,
      };
      const chunks = chunker.chunkSection(section);

      // Insert new chunks
      const insertStmt = db.prepare(`
        INSERT INTO project_files
          (file_id, section_key, section_hash, chunk_index,
           chunk_content, line_start, line_end, section_heading,
           embedding_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `);

      for (const chunk of chunks) {
        insertStmt.run(
          manifestId, sectionKey, parsed.hash, chunk.chunkIndex,
          chunk.chunkContent, chunk.lineStart, chunk.lineEnd,
          parsed.heading,
        );
        totalChunks++;
      }
    }

    // Delete orphaned sections (in DB but not in parsed file)
    for (const [storedKey] of storedMap) {
      if (!parsedSectionMap.has(storedKey)) {
        db.prepare(
          'DELETE FROM project_files WHERE file_id = ? AND section_key = ?'
        ).run(manifestId, storedKey);
      }
    }

    // Update manifest
    db.prepare(`
      UPDATE project_file_manifest
      SET chunk_count = ?, index_status = 'indexed',
          last_indexed_at = datetime('now'), error_message = NULL
      WHERE id = ?
    `).run(totalChunks, manifestId);
  });

  transaction();
}

/**
 * Background embedding backfill for file chunks.
 * Processes pending embeddings using the same circuit-breaker pattern as §4.5.
 * Called during Tier 1 maintenance.
 *
 * ⚠ Lower priority than state entry and session embedding (Decision 72)
 * ⚠ Uses search_document: prefix (consistent with state entry embedding)
 * ⚠ vec_project_files rowids correspond 1:1 with project_files.id
 */
export async function backfillFileEmbeddings(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  maxBatch: number = 32,
): Promise<number> {
  const pending = db.prepare(`
    SELECT id, chunk_content FROM project_files
    WHERE embedding_status = 'pending'
    ORDER BY last_indexed_at ASC
    LIMIT ?
  `).all(maxBatch) as Array<{ id: number; chunk_content: string }>;

  if (pending.length === 0) return 0;

  samsDebug.info('files', 'Embedding backfill batch starting', { pendingCount: pending.length });

  let embedded = 0;
  let failed = 0;
  for (const row of pending) {
    try {
      const embedding = await embeddingProvider.embedDocument(row.chunk_content);
      if (embedding) {
        db.prepare(
          'INSERT OR REPLACE INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)'
        ).run(row.id, embedding);
        db.prepare(
          "UPDATE project_files SET embedding_status = 'complete' WHERE id = ?"
        ).run(row.id);
        embedded++;
      } else {
        db.prepare(
          "UPDATE project_files SET embedding_status = 'failed' WHERE id = ?"
        ).run(row.id);
        failed++;
      }
    } catch (err) {
      db.prepare(
        "UPDATE project_files SET embedding_status = 'failed' WHERE id = ?"
      ).run(row.id);
      failed++;
      samsDebug.warn('files', 'Embedding backfill chunk error', {
        chunkId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  samsDebug.info('files', 'Embedding backfill batch complete', { embedded, failed, total: pending.length });
  return embedded;
}

/**
 * Orphan cleanup for vec_project_files.
 * Detects vec0 rows whose rowid has no matching project_files.id.
 */
export function cleanupFileEmbeddingOrphans(db: Database): number {
  // vec0 tables don't support standard DELETE with subquery
  // Read orphan rowids first, then delete individually
  try {
    const orphans = db.prepare(`
      SELECT vpf.rowid AS rid FROM vec_project_files vpf
      WHERE vpf.rowid NOT IN (SELECT id FROM project_files)
    `).all() as Array<{ rid: number }>;

    for (const o of orphans) {
      db.prepare('DELETE FROM vec_project_files WHERE rowid = ?').run(o.rid);
    }
    return orphans.length;
  } catch {
    // vec_project_files may not exist
    return 0;
  }
}
