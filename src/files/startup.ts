/**
 * File-index startup work (§3.22, CP-018, Fix-3, CP-022.13), run once per plugin instance
 * behind a 0 ms timer so it never delays plugin initialization.
 *
 * CP-stm-086 D15: the three synchronous steps - the filesystem scan, the initial flush and
 * the file-vector orphan cleanup - are separated by yields (setTimeout(0)). After each yield,
 * and before the watcher is created or started, the instance's disposal signal is checked. A
 * watcher created here is stopped on any interrupted or error exit, so shutdown can never be
 * followed by a watcher created against a closed database. The deferred embedding backfill
 * also stops once the instance is disposed.
 *
 * CP-stm-086 recheck N5: the work runs under the D14 registry (kind 'file-index', keyed by the
 * project path), so a process with two plugin instances for one project (a `--port` start)
 * scans and watches once. The other instance subscribes to the entry's release and takes the
 * work over if the holder is disposed first.
 */

import type { Database } from 'bun:sqlite';
import { samsDebug } from '../core/debug.js';
import { EMBEDDING_BATCH_SIZE } from '../constants.js';
import type { EmbeddingProvider } from '../types.js';
import { onSingleFlightRelease, tryAcquireSingleFlight } from '../core/single-flight-registry.js';
import { scanFilesystem, deleteFromManifest } from './manifest.js';
import { FileWatcher } from './watcher.js';
import { backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from './indexer.js';
import type { OwnedRun } from '../host/v2/activation.js';

export type FileIndexYieldPoint = 'after_scan' | 'after_watcher_start' | 'after_flush';

export type FileIndexStartupOutcome = 'completed' | 'held_elsewhere' | 'disposed' | 'failed';

export interface FileIndexStartupConfig {
  file_include_patterns: string[];
  file_exclude_patterns: string[];
  file_category_suffixes: Record<string, string>;
  file_authority_patterns: Record<string, string[]>;
  file_index_code_extensions: string[];
}

export interface FileIndexStartupDeps {
  db: Database;
  projectPath: string;
  config: FileIndexStartupConfig;
  /** §7.2c: the watcher drain and the startup backfill are background work. */
  embeddingProvider: EmbeddingProvider | null;
  vecAvailable: boolean;
  /** D14 owner token of this plugin instance. */
  owner: string;
  /** The instance's disposal signal. */
  signal: AbortSignal;
  /** Publishes the running watcher (state.fileWatcher), or null when one created here stops. */
  setWatcher: (watcher: FileWatcher | null) => void;
  /** Yield between steps (default: setTimeout(0)). Test seam. */
  yieldTurn?: (point: FileIndexYieldPoint) => Promise<void>;
  /** Delay before the embedding backfill starts (default 500 ms). */
  backfillDelayMs?: number;
  /** CP107: optional host lifetime; defaults preserve the standalone/v1 path. */
  runOwned?: OwnedRun;
  embeddingLifetime?: import('../host/v2/settlement.js').EmbeddingLifetime;
  schedule?: (kind: string, delay: number, work: () => void | Promise<unknown>) => unknown;
  /** CP-stm-106: plugin recovery owns continuation when supplied; no parallel startup drain. */
  onPendingEmbeddings?: () => void | Promise<unknown>;
}

const defaultYield = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Run the file-index startup work once for this instance (or arrange a takeover). Never throws. */
export async function runFileIndexStartup(deps: FileIndexStartupDeps): Promise<FileIndexStartupOutcome> {
  const { db, projectPath, config, signal } = deps;
  if (signal.aborted) return 'disposed';

  const lease = tryAcquireSingleFlight('file-index', projectPath, deps.owner);
  if (!lease) {
    // N5: another instance in this process already indexes this project. Take over if it is
    // disposed first; stop listening when this instance is disposed.
    const unsubscribe = onSingleFlightRelease('file-index', projectPath, () => {
      unsubscribe();
      signal.removeEventListener('abort', unsubscribe);
      if (signal.aborted) return;
      if (deps.schedule) deps.schedule('file-takeover', 0, () => runFileIndexStartup(deps));
      else setTimeout(() => { void runFileIndexStartup(deps); }, 0);
    });
    signal.addEventListener('abort', unsubscribe, { once: true });
    samsDebug.info('files', 'File indexing already runs in another plugin instance of this process', { projectPath });
    return 'held_elsewhere';
  }

  const yieldTurn = deps.yieldTurn ?? defaultYield;
  let watcher: FileWatcher | null = null;
  let completed = false;
  try {
    // Run initial filesystem scan to populate manifest
    const scanResult = scanFilesystem(
      db, projectPath, config.file_include_patterns, config.file_exclude_patterns, config.file_index_code_extensions,
    );
    samsDebug.info('files', 'Initial file scan complete', {
      newFiles: scanResult.newFiles.length,
      changedFiles: scanResult.changedFiles.length,
      deletedFiles: scanResult.deletedFiles.length,
    });

    await yieldTurn('after_scan');
    if (signal.aborted) return 'disposed';

    // Create and start file watcher
    watcher = new FileWatcher({
      db,
      projectPath,
      excludePatterns: config.file_exclude_patterns,
      includePatterns: config.file_include_patterns,
      codeExtensions: config.file_index_code_extensions,
      // §7.2c: the WATCHER drain → background. Fire-and-forget on a 5 s interval with no
      // turn waiting on it, so it takes the background class rather than competing for the
      // foreground reservation §4.7 holds for interactive work.
      embeddingProvider: deps.embeddingProvider,
      categorySuffixes: config.file_category_suffixes,
      authorityPatterns: config.file_authority_patterns,
      vecAvailable: deps.vecAvailable,           // CP-049 C-05 — gate the embed drain
      runOwned: deps.runOwned,
      embeddingLifetime: deps.embeddingLifetime,
      signal,
    });

    // Remove deleted files from manifest (stale rows from offline deletions)
    for (const f of scanResult.deletedFiles) {
      deleteFromManifest(db, f);
    }

    // Queue dirty/new files for indexing
    for (const f of scanResult.newFiles) {
      watcher.queueFile(f);
    }
    for (const f of scanResult.changedFiles) {
      watcher.queueFile(f);
    }

    // Start watching for future changes, and publish the watcher (CP-022.13)
    watcher.start();
    deps.setWatcher(watcher);

    await yieldTurn('after_watcher_start');
    if (signal.aborted) return 'disposed';

    // Process the startup scan batch immediately so project_files chunks exist
    // before the deferred embedding backfill starts. Ongoing filesystem changes
    // still use the normal watcher debounce/interval pipeline.
    const initialFlushCount = watcher.flushPendingFiles();
    if (initialFlushCount > 0) {
      samsDebug.info('files', 'Initial file indexing flush complete', {
        processedFiles: initialFlushCount,
      });
    }

    await yieldTurn('after_flush');
    if (signal.aborted) return 'disposed';

    // CP-049 C-06: drain ALL startup vec0 orphans in one pass — offline deletions
    // (purged above), section re-chunks/removals from edited files, and re-chunks from
    // the startup flushPendingFiles() itself all orphan virtual vec_project_files rows
    // (no FK cascade). Unconditional: one cheap SELECT…NOT IN, returns 0 when clean.
    const removedOrphans = cleanupFileEmbeddingOrphans(db);
    if (removedOrphans > 0) {
      samsDebug.info('files', 'Startup vec0 orphan drain', { removed: removedOrphans });
    }

    completed = true;

    // ─── Startup file embedding backfill (Decision 72 priority) ───
    if (deps.embeddingProvider && deps.vecAvailable) {
      const backfillEmbed = deps.embeddingProvider;
      const owned = !!deps.schedule;
      const lifetime = owned ? deps.embeddingLifetime : undefined;
      const schedule = deps.schedule ?? ((_kind: string, delay: number, work: () => void | Promise<unknown>) =>
        setTimeout(() => { void work(); }, delay));
      schedule('file-backfill', deps.backfillDelayMs ?? 500, () => {
        if (signal.aborted) return;
        if (deps.onPendingEmbeddings) {
          const task = Promise.resolve(deps.onPendingEmbeddings()).catch(error => {
            if (!signal.aborted) samsDebug.warn('files', 'Pending embedding continuation failed', { error: String(error) });
          });
          if (owned) return task;
        } else {
          const task = runStartupFileBackfill(db, backfillEmbed, signal, owned, lifetime);
          if (owned) return task;
        }
      });
    }
    return 'completed';
  } catch (err) {
    samsDebug.warn('plugin', 'File indexing init failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    // File indexing is supplementary — continue without it
    return 'failed';
  } finally {
    if (!completed) {
      // Interrupted or failed: a watcher created here must not outlive this attempt.
      if (watcher) {
        try { watcher.stop(); } catch { /* ignore */ }
        deps.setWatcher(null);
      }
      lease.release();
    }
  }
}

/** Startup file embedding backfill (Decision 72 priority); stops once the instance is disposed. */
async function runStartupFileBackfill(db: Database, embed: EmbeddingProvider, signal: AbortSignal, cancellableWait = false,
  lifetime?: import('../host/v2/settlement.js').EmbeddingLifetime): Promise<void> {
  try {
    let totalEmbedded = 0;
    let batchCount = 0;
    let consecutiveEmpty = 0;
    const BATCH_SIZE = EMBEDDING_BATCH_SIZE;
    const MAX_BATCHES = 500; // Safety cap: 64 × 500 = 32K chunks max
    const MAX_EMPTY_RETRIES = 3; // Stop after 3 consecutive zero-success batches
    const RETRY_DELAY_MS = 5000; // Wait 5s between retries (circuit breaker cooldown)

    // Process in batches until no more pending or cap reached
    while (batchCount < MAX_BATCHES) {
      if (signal.aborted) return;
      const embedded = await backfillFileEmbeddings(db, embed, BATCH_SIZE, { signal, ...(lifetime?.claim ? { claim: lifetime.claim } : {}) });
      if (signal.aborted) return;

      if (embedded === 0) {
        // Check if there are actually pending items left
        const pendingCount = db.prepare(
          "SELECT COUNT(*) as c FROM project_files WHERE embedding_status = 'pending'"
        ).get() as { c: number };

        if (pendingCount.c === 0) {
          // Genuinely done — no more pending items
          break;
        }

        // Items remain but batch failed (circuit breaker, timeout, etc.)
        consecutiveEmpty++;
        if (consecutiveEmpty >= MAX_EMPTY_RETRIES) {
          samsDebug.warn('files', 'Startup backfill stopping — too many consecutive failures', {
            totalEmbedded,
            pendingRemaining: pendingCount.c,
            consecutiveEmpty,
          });
          break;
        }

        // Wait for circuit breaker cooldown before retrying
        samsDebug.info('files', 'Batch returned 0 — waiting before retry', {
          pendingRemaining: pendingCount.c,
          retryIn: RETRY_DELAY_MS,
          attempt: consecutiveEmpty,
        });
        if (cancellableWait) await pause(RETRY_DELAY_MS, signal);
        else await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }

      // Successful batch — reset empty counter
      consecutiveEmpty = 0;
      totalEmbedded += embedded;
      batchCount++;

      // Log progress every 5 batches
      if (batchCount % 5 === 0) {
        samsDebug.info('files', 'Embedding backfill progress', {
          totalEmbedded,
          batchesCompleted: batchCount,
        });
      }

      // Yield event loop between batches — let message handlers and hooks
      // run without competing with the backfill. Without this, the backfill
      // monopolizes the event loop and causes noticeable latency on prompts.
      if (cancellableWait) await pause(50, signal);
      else await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (signal.aborted) return;

    // Always log final status
    const finalPending = db.prepare(
      "SELECT COUNT(*) as c FROM project_files WHERE embedding_status = 'pending'"
    ).get() as { c: number };
    samsDebug.info('files', 'Startup embedding backfill complete', {
      totalEmbedded,
      batchesCompleted: batchCount,
      pendingRemaining: finalPending.c,
    });
  } catch (err) {
    if (signal.aborted) return; // the database closed under a disposed instance
    samsDebug.warn('files', 'Startup embedding backfill failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
