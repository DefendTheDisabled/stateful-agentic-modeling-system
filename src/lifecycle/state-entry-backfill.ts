/**
 * State Entry Embedding Backfill (§7.6.1 Task 4)
 *
 * Batched, claim-based backfill for state entries missing embeddings.
 * Follows the same pattern as files/indexer.ts backfillFileEmbeddings:
 * - Claim rows atomically via UPDATE...RETURNING
 * - Batch embed via embedDocumentBatch for GPU throughput
 * - Reset to 'pending' on transient failure for auto-retry
 * - Mark 'failed' on per-item deterministic failure
 *
 * ⚠ Uses Float32Array copy for vec0 INSERTs (batch output shares ArrayBuffer)
 * ⚠ Row claiming prevents concurrent double-processing
 * ⚠ State entries have highest backfill priority per Decision 72
 */

import { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import { embedDocumentBatchAttributed } from '../write/embedding.js';
import { recordVectorAttribution } from '../core/schema.js';
import { EMBEDDING_BATCH_SIZE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
import { samsDebug } from '../core/debug.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/**
 * Backfill embeddings for state entries with embedding_status = 'pending'.
 *
 * Returns the number of entries successfully embedded.
 * Returns 0 if no pending entries or if the entire batch fails (transient error).
 */
export async function backfillStateEntryEmbeddings(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  maxBatch: number = EMBEDDING_BATCH_SIZE,
): Promise<number> {
  const batchSize = Math.min(maxBatch, EMBEDDING_MAX_BATCH_SIZE);

  // Claim rows atomically — prevents concurrent workers from picking the same rows.
  // Uses UPDATE...RETURNING to select and claim in one statement.
  // Order by injection_priority first (ALWAYS_LOADED before SEARCH_AVAILABLE),
  // then by created_at DESC (newest first) per SPEC §7.6.1 Task 4 (CP-031.07).
  const claimed = db.prepare(`
    UPDATE state_entries SET embedding_status = 'in_progress'
    WHERE id IN (
      SELECT id FROM state_entries
      WHERE embedding_status = 'pending'
        AND invalid_at IS NULL
        AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      ORDER BY CASE injection_priority
        WHEN 'ALWAYS_LOADED' THEN 0
        WHEN 'SEARCH_AVAILABLE' THEN 1
        ELSE 2
      END ASC, created_at DESC
      LIMIT ?
    )
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    RETURNING id, content, type
  `).all(batchSize) as Array<{ id: number; content: string; type: string }>;

  const activeClaims = claimed.filter(row => isActiveEntryType(row.type));

  if (activeClaims.length === 0) return 0;

  samsDebug.info('lifecycle', 'State entry embedding backfill batch starting', { claimedCount: activeClaims.length });

  // Batch embed all texts in single GPU dispatch
  const texts = activeClaims.map(row => row.content);
  // CP-063 §13.1a (I): per-ITEM bindings, not one for the call. A batch is partitioned by
  // MAX_BATCH_ITEMS and a GPU→CPU latch can land between partitions, so a single binding for
  // the whole drain would have to misattribute one side of it.
  const { vectors: embeddings, bindings } = await embedDocumentBatchAttributed(embeddingProvider, texts);

  // Detect batch-level failure vs per-item failure.
  // Pipeline either succeeds for all or fails for all — allFailed means transient error.
  const allFailed = embeddings.every(e => e === null);

  if (allFailed) {
    // Transient batch failure (timeout, pipeline unavailable, circuit breaker) —
    // reset to 'pending' so next cycle auto-retries.
    db.transaction(() => {
      for (const row of activeClaims) {
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
      }
    })();
    samsDebug.warn('lifecycle', 'State entry batch embedding failed — rows reset to pending for retry', {
      count: activeClaims.length,
    });
    return 0;
  }

  // Write results in a single transaction
  let embedded = 0;

  const transaction = db.transaction(() => {
    for (let i = 0; i < activeClaims.length; i++) {
      const row = activeClaims[i];
      const embedding = embeddings[i];

      const current = db.prepare<{ type: string }, [number]>(
        'SELECT type FROM state_entries WHERE id = ?'
      ).get(row.id);
      if (!current || !isActiveEntryType(current.type)) continue;

      if (embedding) {
        const status = db.prepare(
          `UPDATE state_entries SET embedding_status = 'complete'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
        if (status.changes !== 1) continue;
        db.prepare(
          'INSERT OR REPLACE INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)'
        ).run(row.id, new Float32Array(embedding));  // Copy: batch output shares ArrayBuffer
        // CP-063 §13.1a (I): batch path, with THIS item's binding — `bindings` is index-aligned
        // with `embeddings` by contract in embedDocumentBatchAttributed.
        recordVectorAttribution(db, 'vec_state_entries', row.id, bindings[i], 'batch');
        embedded++;
      } else {
        // Per-item failure — provider-confirmed null (deterministic); mark as failed.
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'failed'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
      }
    }
  });

  try {
    transaction();
  } catch (txErr) {
    // Transaction failed after embeddings succeeded — reset to pending for retry.
    // The embeddings are lost (GC'd) but rows will be re-embedded next cycle.
    for (const row of activeClaims) {
      try {
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
      } catch { /* best effort */ }
    }
    samsDebug.warn('lifecycle', 'State entry batch write transaction failed — rows reset to pending', {
      error: txErr instanceof Error ? txErr.message : String(txErr),
    });
    return 0;
  }

  samsDebug.info('lifecycle', 'State entry embedding backfill batch complete', { embedded, total: activeClaims.length });
  return embedded;
}
