/**
 * Filesystem Watcher with Per-File Retriggerable Debounce (§3.22)
 *
 * Architecture:
 * 1. fs.watch (recursive) monitors project directory
 * 2. On change event → update in-memory dirty-file map, reset per-file timer
 * 3. Periodic check (every 5s) processes files past their quiet period
 * 4. Processing: hash-confirm → parse sections → incremental re-index
 *
 * ⚠ FTS5 sync is immediate (via SQLite triggers on INSERT/DELETE)
 * ⚠ vec0 embedding is background (queued, not blocking)
 * ⚠ Each subsequent file edit RESETS the timer — retriggerable debounce
 * ⚠ Watcher is supplementary — startup scan + maintenance reconciliation are correctness anchors
 */

import { watch, type FSWatcher } from 'node:fs';
import { extname } from 'node:path';
import { Database } from 'bun:sqlite';
import type { DirtyFileEntry, EmbeddingProvider } from '../types.js';
import { samsDebug } from '../core/debug.js';
import {
  FILE_INDEX_DEBOUNCE_MS,
  FILE_WATCHER_CHECK_INTERVAL_MS,
  FILE_WATCHER_EMBED_DRAIN_MAX_BATCHES,
  FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES,
} from '../constants.js';
import { matchesAny } from './manifest.js';
import { processFile, backfillFileEmbeddings } from './indexer.js';
import type { OwnedRun } from '../host/v2/activation.js';

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private dirtyFiles: Map<string, DirtyFileEntry> = new Map();
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private draining = false;   // CP-049 C-05 — re-entrancy guard for the embed drain
  private drainFailureStreak = 0;  // CP-049 Phase 5 — consecutive zero-progress drain cycles (backoff breaker)
  private stopped = false;    // CP-049 Phase 5 — set in stop(); suppresses post-shutdown drains
  private readonly db: Database;
  private readonly projectPath: string;
  private readonly excludePatterns: string[];
  private readonly includePatterns: string[];
  private readonly codeExtensions: string[];
  private readonly debounceMs: number;
  private readonly embeddingProvider: EmbeddingProvider | null;
  private readonly categorySuffixes: Record<string, string>;
  private readonly authorityPatterns: Record<string, string[]>;
  private readonly vecAvailable: boolean;   // CP-049 C-05 — gate the embed drain (vec0 availability)
  private readonly runOwned?: OwnedRun;
  private readonly embeddingLifetime?: import('../host/v2/settlement.js').EmbeddingLifetime;

  constructor(opts: {
    db: Database;
    projectPath: string;
    excludePatterns: string[];
    includePatterns: string[];
    codeExtensions: string[];
    debounceMs?: number;
    embeddingProvider: EmbeddingProvider | null;
    categorySuffixes: Record<string, string>;
    authorityPatterns: Record<string, string[]>;
    vecAvailable?: boolean;   // CP-049 C-05 — trailing optional (default false); shared createWatcher() helper needs no change
    runOwned?: OwnedRun;
    embeddingLifetime?: import('../host/v2/settlement.js').EmbeddingLifetime;
  }) {
    this.db = opts.db;
    this.projectPath = opts.projectPath;
    this.excludePatterns = opts.excludePatterns;
    this.includePatterns = opts.includePatterns;
    this.codeExtensions = opts.codeExtensions;
    this.debounceMs = opts.debounceMs ?? FILE_INDEX_DEBOUNCE_MS;
    this.embeddingProvider = opts.embeddingProvider;
    this.categorySuffixes = opts.categorySuffixes;
    this.authorityPatterns = opts.authorityPatterns;
    this.vecAvailable = opts.vecAvailable ?? false;
    this.runOwned = opts.runOwned;
    this.embeddingLifetime = opts.embeddingLifetime;
  }

  /** Start watching the project directory */
  start(): void {
    try {
      this.watcher = watch(this.projectPath, { recursive: true },
        (_eventType, filename) => {
          if (!filename) return;
          this.handleEvent(filename);
        });

      // Periodic check: process files past their quiet period
      this.checkInterval = setInterval(
        () => this.processQuietFiles(),
        FILE_WATCHER_CHECK_INTERVAL_MS,
      );
    } catch (err) {
      samsDebug.warn('watcher', 'File watcher failed to start', { error: err instanceof Error ? err.message : String(err) });
      // Watcher is supplementary — startup scan + maintenance are correctness anchors
    }
  }

  /** Stop the watcher and clear timers */
  stop(): void {
    this.stopped = true;   // CP-049 Phase 5 — block any in-flight/future drain from touching the DB
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    // Clear all pending file timers
    for (const entry of this.dirtyFiles.values()) {
      if (entry.timerHandle) clearTimeout(entry.timerHandle);
    }
    this.dirtyFiles.clear();
  }

  /** Handle a filesystem event — mark file dirty, reset timer */
  private handleEvent(filename: string): void {
    const relPath = filename.replace(/\\/g, '/');

    // Filter: exclude patterns, sams-export
    if (matchesAny(relPath, this.excludePatterns)) return;
    if (relPath.includes('.sams-export')) return;

    // Filter: include patterns or code extensions
    const ext = extname(relPath).toLowerCase();
    const isCodeExt = this.codeExtensions.includes(ext);
    if (!matchesAny(relPath, this.includePatterns) && !isCodeExt) return;

    // Upsert dirty entry — reset timer
    const existing = this.dirtyFiles.get(relPath);
    if (existing?.timerHandle) {
      clearTimeout(existing.timerHandle);
    }

    this.dirtyFiles.set(relPath, {
      filePath: relPath,
      lastChangeAt: Date.now(),
      timerHandle: null,  // Timer managed by periodic check
    });
  }

  /** Check dirty files and process those past their quiet period */
  processQuietFiles(): void {
    const now = Date.now();
    const toProcess: string[] = [];

    for (const [path, entry] of this.dirtyFiles) {
      if (now - entry.lastChangeAt >= this.debounceMs) {
        toProcess.push(path);
      }
    }

    this.processPaths(toProcess);

    // CP-049 C-05 (DD-6) + Phase 5: embed freshly-indexed content. Gate the WHOLE block on
    // embedding availability (Fix 2) so FTS5-only mode / shutdown does no COUNT and no drain.
    if (this.embeddingProvider && this.vecAvailable && !this.stopped) {
      // A real edit deserves a fresh attempt — clear any prior failure backoff (Fix 1).
      if (toProcess.length > 0) this.drainFailureStreak = 0;
      // Pending-count pump: keep draining leftovers on quiet ticks while work remains, BUT
      // stop auto-triggering once the failure streak hits the breaker — backed-off chunks
      // recover via the next real edit, maintenance Task 6b, or restart (mirrors the startup
      // backfill's give-up-and-recover-later breaker; the 5s tick cadence is its cooldown).
      if (this.drainFailureStreak < FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES
          && (toProcess.length > 0 || this.pendingFileEmbeddings() > 0)) {
        if (this.runOwned) void this.runOwned('file-watch-drain', () => this.drainPendingEmbeddings()).catch(() => {});
        else void this.drainPendingEmbeddings(); // fire-and-forget; re-entrancy guarded
      }
    }
  }

  /** Manually queue a file for processing (used by startup scan) */
  queueFile(relPath: string): void {
    this.dirtyFiles.set(relPath, {
      filePath: relPath,
      lastChangeAt: 0,  // Immediately processable
      timerHandle: null,
    });
  }

  /** Process all currently queued files immediately (startup scan bypass). */
  flushPendingFiles(): number {
    const toProcess = Array.from(this.dirtyFiles.keys());
    this.processPaths(toProcess);
    return toProcess.length;
  }

  private processPaths(paths: string[]): void {
    for (const path of paths) {
      this.dirtyFiles.delete(path);
      try {
        processFile(this.db, this.projectPath, path,
          this.categorySuffixes, this.authorityPatterns,
          this.codeExtensions, this.embeddingProvider);
      } catch (err) {
        samsDebug.warn('watcher', `File indexing error for ${path}`, { error: err instanceof Error ? err.message : String(err) });
        // Mark error in manifest
        this.db.prepare(
          `UPDATE project_file_manifest
           SET index_status = 'error', error_message = ?
           WHERE file_path = ?`
        ).run(String(err), path);
      }
    }
  }

  /** Count chunks awaiting embedding (CP-049 C-05, DD-6). Uses idx_files_embedding_status. */
  private pendingFileEmbeddings(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS c FROM project_files WHERE embedding_status = 'pending'"
    ).get() as { c: number };
    return row.c;
  }

  /**
   * Embed chunks the live watcher just indexed (CP-049 C-05, DD-5/DD-6).
   * Reuses backfillFileEmbeddings (atomic row-claiming, circuit breaker, vec copy).
   * Bounded loop with yields; leftover drains on a later tick via the pending-count
   * trigger in processQuietFiles. Re-entrancy guarded; skipped after stop().
   *
   * Failure backoff (CP-049 Phase 5, mirrors the startup backfill MAX_EMPTY_RETRIES breaker):
   * a cycle that embeds nothing while chunks remain pending (sustained embedding failure —
   * backfillFileEmbeddings resets failed rows to 'pending' and returns 0) increments
   * drainFailureStreak; any progress, or a clean drain (nothing left), resets it. The
   * processQuietFiles pump stops auto-triggering once the streak reaches
   * FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES, so a failing provider cannot spin the 5s pump
   * in a perpetual claim→fail→reset→warn loop.
   */
  private async drainPendingEmbeddings(): Promise<void> {
    if (this.draining || this.stopped) return;
    const provider = this.embeddingProvider;
    if (!provider || !this.vecAvailable) return;
    this.draining = true;
    try {
      const MAX_DRAIN_BATCHES = FILE_WATCHER_EMBED_DRAIN_MAX_BATCHES;
      let progressed = false;
      for (let i = 0; i < MAX_DRAIN_BATCHES; i++) {
        if (this.stopped) break;
        const embedded = await backfillFileEmbeddings(this.db, provider, undefined, this.embeddingLifetime);
        if (embedded > 0) {
          progressed = true;
          await new Promise(r => setTimeout(r, 50)); // yield between GPU batches
          continue;
        }
        break; // embedded === 0 → genuinely done OR batch failed; settle the streak below
      }
      if (!this.stopped) {
        // Healthy if we embedded anything this cycle, or nothing remains to do. A failure
        // streak accrues ONLY when zero progress was made AND work still remains (the spin
        // condition: claim → all-fail → reset-to-pending → return 0).
        if (progressed || this.pendingFileEmbeddings() === 0) {
          this.drainFailureStreak = 0;
        } else {
          this.drainFailureStreak++;
        }
      }
    } catch (err) {
      samsDebug.warn('watcher', 'Pending embedding drain failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.draining = false;
    }
  }

  /** Get count of files waiting for processing */
  get pendingCount(): number {
    return this.dirtyFiles.size;
  }
}
