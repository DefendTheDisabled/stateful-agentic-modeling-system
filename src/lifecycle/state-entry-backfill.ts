/**
 * State Entry Embedding Backfill (§7.6.1 Task 4)
 *
 * Batched, claim-based backfill for state entries missing embeddings.
 * Follows the same pattern as files/indexer.ts backfillFileEmbeddings:
 * - Claim rows atomically via UPDATE...RETURNING
 * - Batch embed via embedDocumentBatch for GPU throughput
 * - Reset to 'pending' on a service failure for auto-retry (CP-106 recovery)
 * - Mark 'failed' only when refused before inference as input_too_long (CP-stm-111 v0.5.1);
 *   any other per-item null goes back to 'pending'
 *
 * ⚠ Uses Float32Array copy for vec0 INSERTs (batch output shares ArrayBuffer)
 * ⚠ Row claiming prevents concurrent double-processing
 * ⚠ State entries have highest backfill priority per Decision 72
 */

import { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import { embedDrainBatch, markUnembeddable } from '../embedding/drain-batch.js';
import { canStoreInto, storeVector } from '../embedding/vector-space.js';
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
  options: { signal?: AbortSignal; claim?: import('../host/v2/settlement.js').ClaimTracker } = {},
): Promise<number> {
  if (options.signal?.aborted) return 0;
  const batchSize = Math.min(maxBatch, EMBEDDING_MAX_BATCH_SIZE);
  const admission = canStoreInto(db, 'vec_state_entries', embeddingProvider.embeddingMode ?? 'gpu');
  if (!admission.allowed) {
    samsDebug.info('lifecycle', 'State entry embedding backfill not claimed', { reason: admission.reason });
    return 0;
  }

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
  const releaseClaim = options.claim?.(db.filename, 'state_entries', activeClaims.map(row => row.id));
  try {

  samsDebug.info('lifecycle', 'State entry embedding backfill batch starting', { claimedCount: activeClaims.length });

  // Batch embed all texts in single GPU dispatch
  const texts = activeClaims.map(row => row.content);
  // Per-item producing attribution is index-aligned with vectors, including when a batch
  // spans calls. Never replace it with mutable provider state observed after the await.
  // CP-stm-111 v0.5.1: over-long inputs refused before inference; a model failure is retried item by item.
  const { vectors: embeddings, attributions, refused, serviceFailure } =
    await embedDrainBatch(embeddingProvider, texts, { signal: options.signal });
  // Synchronous shutdown may already have closed this connection. Leave claims in_progress
  // for the next startup reset; even a best-effort release would be a late database access.
  if (options.signal?.aborted) {
    // v2 retains its owned handle through settlement; v1 must not touch a closed handle.
    if (options.claim) for (const row of activeClaims) db.prepare(
      "UPDATE state_entries SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND content = ?"
    ).run(row.id, row.content);
    return 0;
  }

  // A service failure after item-by-item vectors or refusals writes those below; the rest return to pending.
  if (serviceFailure && !refused.some(Boolean) && embeddings.every(vector => vector === null)) {
    // Service condition (timeout, unavailable, circuit breaker): CP-106 recovery —
    // reset to 'pending' so next cycle auto-retries.
    // CP-stm-080 Part C (audit C-1): only a claim still 'in_progress'. A foreground writer may
    // have completed the row during the provider await; that row is not ours to re-queue.
    db.transaction(() => {
      for (const row of activeClaims) {
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
              AND embedding_status = 'in_progress' AND content = ? AND invalid_at IS NULL`
        ).run(row.id, row.content);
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
        const stored = storeVector(db, {
          table: 'vec_state_entries', rowid: row.id, sourceText: row.content,
          vector: new Float32Array(embedding), attribution: attributions?.[i], path: 'batch', replace: true,
          mode: embeddingProvider.embeddingMode ?? 'gpu', dimensions: embeddingProvider.dimensions,
          modelId: embeddingProvider.modelId,
        });
        if (stored.stored) embedded++;
        else if (stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
          db.prepare("UPDATE state_entries SET embedding_status = 'pending' WHERE id = ?").run(row.id);
        }
      } else if (refused[i]) {
        // Refused before inference: unembeddable for this text; still found by words. Startup's
        // failed→pending reset re-checks it, before inference, at no model cost.
        db.prepare(
          `UPDATE state_entries SET embedding_status = 'failed'
           WHERE id = ? AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
        ).run(row.id);
        markUnembeddable(db, 'vec_state_entries', row.id, refused[i]!);
      } else {
        // No vector and no confirmed cause (CP-106 recovery): back to the pool, never marked.
        db.prepare("UPDATE state_entries SET embedding_status = 'pending' WHERE id = ?").run(row.id);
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
              AND embedding_status = 'in_progress' AND content = ? AND invalid_at IS NULL`
        ).run(row.id, row.content);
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
