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
import { computeFileHash, upsertManifest, deleteFromManifest, isDatabaseNamedTarget } from './manifest.js';
import { getChunker } from './chunkers.js';
import { embedDocumentBatchAttributed } from '../write/embedding.js';
import { canStoreInto, storeVector } from '../embedding/vector-space.js';
import { EMBEDDING_BATCH_SIZE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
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

  // Never read a database-named file or a symlink to one (CP-stm-092 P2): on POSIX the read
  // would release this process's SQLite locks on a live database.
  if (isDatabaseNamedTarget(absPath)) {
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
 * Background embedding backfill for file chunks (CP-025 batched version).
 * Processes pending embeddings using batch GPU dispatch for throughput.
 * Called during startup backfill and Tier 1 maintenance.
 *
 * ⚠ Lower priority than state entry and session embedding (Decision 72)
 * ⚠ Uses search_document: prefix (consistent with state entry embedding)
 * ⚠ vec_project_files rowids correspond 1:1 with project_files.id
 * ⚠ Row claiming via UPDATE...RETURNING prevents concurrent double-processing
 * ⚠ Vector copy required — batch output shares ArrayBuffer (CP-025 §11)
 */
export async function backfillFileEmbeddings(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  maxBatch: number = EMBEDDING_BATCH_SIZE,
  options: { signal?: AbortSignal; claim?: import('../host/v2/settlement.js').ClaimTracker } = {},
): Promise<number> {
  if (options.signal?.aborted) return 0;
  const batchSize = Math.min(maxBatch, EMBEDDING_MAX_BATCH_SIZE);
  const admission = canStoreInto(db, 'vec_project_files', embeddingProvider.embeddingMode ?? 'gpu');
  if (!admission.allowed) {
    samsDebug.info('files', 'File embedding backfill not claimed', { reason: admission.reason });
    return 0;
  }

  // Claim rows atomically — prevents concurrent workers from picking the same rows.
  // Uses UPDATE...RETURNING to select and claim in one statement.
  const claimed = db.prepare(`
    UPDATE project_files SET embedding_status = 'in_progress'
    WHERE id IN (
      SELECT id FROM project_files
      WHERE embedding_status = 'pending'
      ORDER BY length(chunk_content) ASC, id ASC
      LIMIT ?
    )
    RETURNING id, chunk_content
  `).all(batchSize) as Array<{ id: number; chunk_content: string }>;

  if (claimed.length === 0) return 0;
  const releaseClaim = options.claim?.(db.filename, 'project_files', claimed.map(row => row.id));
  try {

  samsDebug.info('files', 'Embedding backfill batch starting', { claimedCount: claimed.length });

  // Batch embed all texts in single GPU dispatch
  const texts = claimed.map(row => row.chunk_content);
  // Per-item producing attribution is index-aligned with vectors, including when a batch
  // spans calls. Never replace it with mutable provider state observed after the await.
  const { vectors: embeddings, attributions } = await embedDocumentBatchAttributed(embeddingProvider, texts);
  // Disposal owns the connection now. Intentionally defer claims to the next startup reset.
  if (options.signal?.aborted) {
    // Only a host-owned claim guarantees the handle survives until this settlement edge.
    // v1 retains Build N's no-late-access path after its synchronous shutdown.
    if (options.claim) for (const row of claimed) db.prepare(
      "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
    ).run(row.id, row.chunk_content);
    return 0;
  }

  // Detect batch-level failure vs per-item failure.
  // Pipeline either succeeds for all or fails for all — allFailed means transient error.
  const allFailed = embeddings.every(e => e === null);

  if (allFailed) {
    // Transient batch failure (timeout, pipeline unavailable, circuit breaker) —
    // reset to 'pending' so next cycle auto-retries.
    db.transaction(() => {
      for (const row of claimed) {
        db.prepare(
          "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
        ).run(row.id, row.chunk_content);
      }
    })();
    samsDebug.warn('files', 'Batch embedding failed — rows reset to pending for retry', {
      count: claimed.length,
    });
    return 0;
  }

  // Write results in a single transaction
  let embedded = 0;

  const transaction = db.transaction(() => {
    for (let i = 0; i < claimed.length; i++) {
      const row = claimed[i];
      const embedding = embeddings[i];
      const current = db.query<{ chunk_content: string; embedding_status: string }, [number]>(
        'SELECT chunk_content, embedding_status FROM project_files WHERE id = ?',
      ).get(row.id);
      if (!current || current.embedding_status !== 'in_progress' || current.chunk_content !== row.chunk_content) continue;

      if (embedding) {
        const stored = storeVector(db, {
          table: 'vec_project_files', rowid: row.id, sourceText: row.chunk_content,
          vector: new Float32Array(embedding), attribution: attributions?.[i], path: 'batch', replace: true,
          mode: embeddingProvider.embeddingMode ?? 'gpu', dimensions: embeddingProvider.dimensions,
          modelId: embeddingProvider.modelId,
        });
        if (stored.stored) embedded++;
        else if (stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
          db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE id = ?").run(row.id);
        }
      } else {
        // Per-item failure — provider-confirmed null (deterministic); mark as failed.
        db.prepare(
          "UPDATE project_files SET embedding_status = 'failed' WHERE id = ?"
        ).run(row.id);
      }
    }
  });

  try {
    transaction();
  } catch (txErr) {
    // Transaction failed after embeddings succeeded — reset to pending for retry.
    // The embeddings are lost (GC'd) but rows will be re-embedded next cycle.
    for (const row of claimed) {
      try {
        db.prepare(
          "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
        ).run(row.id, row.chunk_content);
      } catch { /* best effort */ }
    }
    samsDebug.warn('files', 'Batch write transaction failed — rows reset to pending', {
      error: txErr instanceof Error ? txErr.message : String(txErr),
    });
    return 0;
  }

  samsDebug.info('files', 'Embedding backfill batch complete', { embedded, total: claimed.length });
  return embedded;
  } finally { releaseClaim?.(); }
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
      db.query("DELETE FROM vector_provenance WHERE vec_table = 'vec_project_files' AND vec_rowid = ?").run(o.rid);
    }
    return orphans.length;
  } catch {
    // vec_project_files may not exist
    return 0;
  }
}
