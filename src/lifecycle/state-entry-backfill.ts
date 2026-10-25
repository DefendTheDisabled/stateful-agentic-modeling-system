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
import { recordVectorAttribution, deleteVectorAttribution } from '../core/schema.js';
import { EMBEDDING_BATCH_SIZE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
import { samsDebug } from '../core/debug.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/**
 * Current, active-type state entries with no physical vector row.
 *
 * Shared by maintenance Task 5 and {@link reconcileStateEntryEmbeddingStatus}. Task 5 adds its
 * own failed-status exclusion: failed rows cannot be drained during maintenance. Reconcile adds
 * its complete-status condition; the shared physical/current/active eligibility stays the same.
 */
export const STATE_ENTRY_MISSING_VECTOR_SQL =
  `invalid_at IS NULL
     AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
     AND id NOT IN (SELECT rowid FROM vec_state_entries)`;

/**
 * Re-queue state entries whose status claims an embedding that does not physically exist
 * (CP-stm-080 Part C).
 *
 * The drain below claims only `pending` rows, while maintenance Task 5 counts every current
 * active row lacking a vector as backlog except failed rows. A row marked `complete` with no
 * `vec_state_entries` row is therefore never repaired and defers session catch-up
 * indefinitely. This moves exactly those rows — `embedding_status = 'complete'` AND
 * {@link STATE_ENTRY_MISSING_VECTOR_SQL} — back to `pending` so the ordinary drain re-embeds
 * them. Pending, in-progress, failed, invalidated and retired-type rows, and rows that do have
 * a vector, are never touched.
 *
 * One statement, so it marks all or nothing. If the vector table cannot be read — absent in an
 * FTS5-only database, or vec0 not loaded on this connection — the statement fails before any
 * row changes, and this returns 0: an unreadable vector set is not evidence that vectors are
 * missing. Never throws.
 *
 * @param trigger Caller label for the debug log only (e.g. 'startup', 'maintenance').
 * @returns Number of entries re-queued.
 */
export function reconcileStateEntryEmbeddingStatus(db: Database, trigger: string): number {
  let marked: number;
  try {
    marked = db.prepare(
      `UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status = 'complete'
         AND ${STATE_ENTRY_MISSING_VECTOR_SQL}`
    ).run().changes;
  } catch (err) {
    samsDebug.info('lifecycle', 'State entry embedding reconcile skipped — vector table unavailable', {
      trigger,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
  samsDebug.info('lifecycle', 'State entry embedding reconcile complete', { trigger, marked });
  return marked;
}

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
  signal?: AbortSignal,
  claim?: import('../host/v2/settlement.js').ClaimTracker,
): Promise<number> {
  if (signal?.aborted) return 0;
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
  const releaseClaim = claim?.(db.filename, 'state_entries', activeClaims.map(row => row.id));
  try {

  samsDebug.info('lifecycle', 'State entry embedding backfill batch starting', { claimedCount: activeClaims.length });

  // Batch embed all texts in single GPU dispatch
  const texts = activeClaims.map(row => row.content);
  // CP-063 §13.1a (I): per-ITEM bindings, not one for the call. A batch is partitioned by
  // MAX_BATCH_ITEMS and a GPU→CPU latch can land between partitions, so a single binding for
  // the whole drain would have to misattribute one side of it.
  const { vectors: embeddings, bindings } = await embedDocumentBatchAttributed(embeddingProvider, texts);
  if (signal?.aborted) {
    // The operation still owns its handle until this settlement edge. Release only claims;
    // cancelled work must not publish vectors or begin another batch.
    for (const row of activeClaims) db.prepare(
      "UPDATE state_entries SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND content = ?"
    ).run(row.id, row.content);
    return 0;
  }

  // Detect batch-level failure vs per-item failure.
  // Pipeline either succeeds for all or fails for all — allFailed means transient error.
  const allFailed = embeddings.every(e => e === null);

  if (allFailed) {
    // Transient batch failure (timeout, pipeline unavailable, circuit breaker) —
    // reset to 'pending' so next cycle auto-retries.
    // CP-stm-080 Part C (audit C-1): only a claim still 'in_progress'. A foreground writer may
    // have completed the row during the provider await; that row is not ours to re-queue.
    db.transaction(() => {
      for (const row of activeClaims) {
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
             AND embedding_status = 'in_progress'`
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

      const current = db.prepare<
        { type: string; content: string; embedding_status: string; invalid_at: string | null },
        [number]
      >(
        'SELECT type, content, embedding_status, invalid_at FROM state_entries WHERE id = ?'
      ).get(row.id);
      if (!current || !isActiveEntryType(current.type)) continue;
      // CP-stm-080 Part C (R1 freshness): write only a row THIS claim still owns. The provider
      // await above has no exclusion barrier, so a foreground writer may have committed newer
      // content, vector, status or lifecycle meanwhile — and the vector DELETE below would
      // destroy it. Anything other than the claimed 'in_progress' row, with the claimed
      // content, still current, is skipped untouched (no status change, no vector write).
      if (current.embedding_status !== 'in_progress') continue;
      if (current.content !== row.content) continue;
      if (current.invalid_at !== null) continue;

      if (embedding) {
        const status = db.prepare(
          `UPDATE state_entries SET embedding_status = 'complete'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
        if (status.changes !== 1) continue;
        // CP-stm-080 Part C (R1): vec0 (sqlite-vec 0.1.9) rejects INSERT OR REPLACE on an
        // existing rowid, so a pending row that still holds a stale vector used to abort this
        // whole transaction on every retry. Delete it first; if any later write in the batch
        // fails, the transaction rollback restores it.
        db.prepare('DELETE FROM vec_state_entries WHERE rowid = ?').run(row.id);
        db.prepare(
          'INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)'
        ).run(row.id, new Float32Array(embedding));  // Copy: batch output shares ArrayBuffer
        // CP-063 §13.1a (I): batch path, with THIS item's binding — `bindings` is index-aligned
        // with `embeddings` by contract in embedDocumentBatchAttributed.
        recordVectorAttribution(db, 'vec_state_entries', row.id, bindings[i], 'batch');
        // An unknown binding writes no attribution, so a row left by the replaced vector would
        // now describe a vector that no longer exists.
        if (bindings[i] === null) deleteVectorAttribution(db, 'vec_state_entries', row.id);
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
    // As above (audit C-1), only claims still 'in_progress': the rollback leaves the rows the
    // freshness check skipped exactly as their foreground writer committed them.
    for (const row of activeClaims) {
      try {
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
             AND embedding_status = 'in_progress'`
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
  } finally { releaseClaim?.(); }
}
