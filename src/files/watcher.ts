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
 * ⚠ Non-Windows (CP-stm-092 P3): Bun reports an atomic save (write temp, rename over the file) only
 *   by the temporary name, and a plain rename can miss the new name. A 'rename' event therefore also
 *   marks its parent directory; each tick reconciles quiet directories against the manifest within
 *   RENAME_RECONCILE_BUDGET_MS. Windows reports atomic-save targets and is unchanged.
 */

import { existsSync, readdirSync, statSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { Database } from 'bun:sqlite';
import type { DirtyFileEntry, EmbeddingProvider } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { isSqliteBusy } from '../core/short-busy.js';
import {
  FILE_INDEX_DEBOUNCE_MS,
  FILE_INDEX_LAYOUT_VERSION,
  FILE_WATCHER_CHECK_INTERVAL_MS,
  FILE_WATCHER_EMBED_DRAIN_MAX_BATCHES,
  FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES,
} from '../constants.js';
import type { OwnedRun } from '../host/v2/activation.js';
import { listDirectoryCandidates } from './manifest.js';
import { processFile, backfillFileEmbeddings, removeIndexedFile, fileSizeOmission, type FileSourceFamilyOps, type FileManifestSnapshot } from './indexer.js';
import { FileScope } from './scope.js';
import { readFileSourceReceipt, attachFileProducer, markFileWatchLost, clearFileWatchLost, type FileProducerToken } from './source-state.js';
import { claimablePendingFileCount } from '../core/file-layout-schema.js';

/** Optional host watcher; the default remains the standalone/v1 recursive fs.watch. */
export type FileWatchFactory = (projectPath: string, scope: FileScope, events: {
  changed(filename: string, eventType?: string): void;
  removedDirectory(prefix: string): void;
  /** Release item L (K-13): part or all of the watch stopped on an error; edits there go unseen until restart. */
  lost?(reason: string): void;
}) => FSWatcher;

/** K-13: bounded retries of the small receipt write when the database is busy at the moment of loss. */
const WATCH_RECEIPT_RETRY_MS = 1000;
const WATCH_RECEIPT_RETRIES = 30;

/**
 * Whether a manifest row still describes this file's stat, so a directory reconcile can skip it. Only a certified
 * indexed row is judged by its indexed stat; a size omission by the stat it recorded (and only while still over the
 * limit); an error by the stat its attempt saw. Any other row (uncertified, pending, no recorded stat) is reprocessed:
 * its file_mtime/file_size may be the last successful index of different content.
 */
function unchangedSince(row: { file_mtime: number; file_size: number; index_status: string; error_message: string | null;
  layout_version: number | null }, stat: { mtimeMs: number; size: number }, limit: number): boolean {
  const omission = fileSizeOmission(row);
  if (omission) return omission.stat[0] === stat.mtimeMs && omission.stat[1] === stat.size && stat.size > limit;
  if (row.index_status === 'indexed') return row.layout_version === FILE_INDEX_LAYOUT_VERSION
    && row.file_mtime === stat.mtimeMs / 1000 && row.file_size === stat.size;
  if (row.index_status !== 'error' || !row.error_message) return false;
  try {
    const error = JSON.parse(row.error_message);
    return Array.isArray(error?.stat) && error.stat[0] === stat.mtimeMs && error.stat[1] === stat.size;
  } catch { return false; }
}

/** Per-tick time budget for starting directory reconciles (CP-stm-092 P3); a started directory completes. */
export const RENAME_RECONCILE_BUDGET_MS = 25;

/** What the last tick's directory reconciles did (test observability). */
export interface ReconcileTickStats {
  directories: number;
  elapsedMs: number;
  maxDirectoryMs: number;
  deferred: number;
}

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private readonly removedDirectories = new Map<string, number>();
  private dirtyFiles: Map<string, DirtyFileEntry> = new Map();
  /** CP-stm-092 P3: project-relative directories marked by a 'rename' event, with its time. */
  private dirtyDirs: Map<string, number> = new Map();
  private reconcileStats: ReconcileTickStats = { directories: 0, elapsedMs: 0, maxDirectoryMs: 0, deferred: 0 };
  private readonly renameReconcile: boolean;
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private draining = false;   // CP-049 C-05 — re-entrancy guard for the embed drain
  private drainRun: Promise<number> | null = null;
  private readonly abort = new AbortController();
  private detachAbort: (() => void) | null = null;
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
  private readonly watchFiles?: FileWatchFactory;
  private readonly embeddingLifetime?: import('../host/v2/settlement.js').EmbeddingLifetime;
  private readonly scope: FileScope;
  private readonly familyOps?: FileSourceFamilyOps;
  private readonly onSourceSettled?: () => void;
  private processing = false;
  private stalePolicy = false;
  /** K-13: why live updates stopped, once they have; null while the watch is live. */
  private lostReason: string | null = null;
  private lostSince: string | null = null;
  /** K-13: the loss recorded before this start, cleared once startup work has settled with this watch live. */
  private startupClear: { producer: FileProducerToken; loss: { since: string; reason: string } } | null = null;
  private clearAttempts = 0;
  private receiptRetry: ReturnType<typeof setTimeout> | null = null;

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
    watchFiles?: FileWatchFactory;
    embeddingLifetime?: import('../host/v2/settlement.js').EmbeddingLifetime;
    /** CP-stm-092 P3: reconcile the parent directory of 'rename' events. Default: every platform but Windows. */
    renameReconcile?: boolean;
    /** Plugin disposal stops both watcher ticks and any in-flight embedding result sink. */
    signal?: AbortSignal;
    scope?: FileScope;
    familyOps?: FileSourceFamilyOps;
    onSourceSettled?: () => void;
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
    this.watchFiles = opts.watchFiles;
    this.embeddingLifetime = opts.embeddingLifetime;
    this.scope = opts.scope ?? new FileScope({ file_include_patterns: opts.includePatterns, file_exclude_patterns: opts.excludePatterns,
      file_index_code_extensions: opts.codeExtensions, file_category_suffixes: opts.categorySuffixes, file_authority_patterns: opts.authorityPatterns });
    this.familyOps = opts.familyOps;
    this.onSourceSettled = opts.onSourceSettled;
    this.renameReconcile = opts.renameReconcile ?? process.platform !== 'win32';
    if (opts.signal?.aborted) this.stop();
    else if (opts.signal) {
      const stop = () => this.stop();
      opts.signal.addEventListener('abort', stop, { once: true });
      this.detachAbort = () => opts.signal?.removeEventListener('abort', stop);
    }
  }

  /** Start watching the project directory */
  start(): void {
    if (this.stopped) return;
    try {
      this.watcher = this.watchFiles ? this.watchFiles(this.projectPath, this.scope, {
        changed: (filename, eventType) => this.handleEvent(filename, eventType),
        removedDirectory: prefix => this.removedDirectories.set(prefix, Date.now()),
        lost: reason => this.watchLost(reason),
      }) : watch(this.projectPath, { recursive: true },
        (eventType, filename) => {
          if (!filename) return;
          this.handleEvent(filename, eventType);
        });
      // K-13: a standalone recursive watch that errors delivers no further events.
      if (!this.watchFiles) this.watcher.on('error', () => this.watchLost('watch_error'));

      // Periodic check: process files past their quiet period
      this.checkInterval = setInterval(
        () => this.processQuietFiles(),
        FILE_WATCHER_CHECK_INTERVAL_MS,
      );
    } catch (err) {
      samsDebug.warn('watcher', 'File watcher failed to start', { error: err instanceof Error ? err.message : String(err) });
      // Watcher is supplementary — startup scan + maintenance are correctness anchors. K-13: but coverage must say so.
      this.watchLost('watch_start_failed');
      return;
    }
  }

  /**
   * K-13: called by startup once its queued work is flushed and published. An earlier run's recorded loss is cleared
   * only while this watch is still live with no loss of its own, and only after every queued startup file has been
   * processed (a busy retry keeps it queued; the 5 s tick clears afterwards).
   */
  settleStartupWatch(producer: FileProducerToken, loss: { since: string; reason: string } | null | undefined): void {
    if (this.stopped || this.lostReason || !loss) return;
    this.startupClear = { producer, loss: { since: loss.since, reason: loss.reason } };
    this.clearIfSettled();
  }

  /**
   * K-13: the recovery scan. Startup plans before this watch is armed, so a change made between the plan's walk and
   * the arm is seen by neither. After a recorded loss, startup calls this once the watch is live: it walks every
   * selected directory again and queues what differs from the manifest (the rename reconcile's rule). False when the
   * walk could not be completed; the warning then stays until the next start.
   */
  async reconcileAfterArm(pause: () => Promise<void>): Promise<boolean> {
    const dirs = [''];
    let visited = 0;
    while (dirs.length) {
      if (this.stopped) return false;
      const dir = dirs.pop()!;
      let entries: Dirent[];
      try { entries = readdirSync(dir ? join(this.projectPath, dir) : this.projectPath, { withFileTypes: true }); }
      catch { return false; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (this.scope.classify(path, true).selected) dirs.push(path);
      }
      try { this.reconcileDirectory(dir); } catch { return false; }
      if (++visited % 32 === 0) await pause();
    }
    return true;
  }

  /** K-13: the one gate for every clear attempt, a busy retry included: a live watch, no loss of its own, nothing queued. */
  private settledForClear(): boolean {
    return !!this.startupClear && !this.stopped && !this.lostReason && this.dirtyFiles.size === 0 && !this.processing;
  }

  private clearIfSettled(): void {
    if (this.settledForClear()) this.writeWatchReceipt('clear');
  }

  /**
   * K-13: live updates stopped. Coverage is disclosed through the file-source receipt (file_search's
   * incomplete_source and watch_lost); readiness is unchanged and nothing re-arms until the next start.
   * The receipt write retries briefly on a busy database (30 × 1 s), then only logs: persistence is bounded,
   * best-effort, and carries the time the loss was seen.
   */
  private watchLost(reason: string): void {
    if (this.stopped || this.lostReason) return;
    this.lostReason = reason; this.lostSince = new Date().toISOString();
    this.startupClear = null;
    samsDebug.warn('watcher', 'File watch lost; edits are not indexed until the next start', { reason });
    this.writeWatchReceipt('lost');
  }

  private writeWatchReceipt(kind: 'lost' | 'clear', attempt = 0): void {
    if (this.receiptRetry) { clearTimeout(this.receiptRetry); this.receiptRetry = null; }
    if (this.stopped) return;
    if (kind === 'clear') {
      // A busy retry passes the same gate as the first attempt; one that finds work queued waits for the tick.
      if (!this.settledForClear()) return;
      // Bounded: after this many busy attempts the warning stays until the next start (the safe direction).
      if (++this.clearAttempts > WATCH_RECEIPT_RETRIES) {
        this.startupClear = null;
        samsDebug.warn('watcher', 'File watch recovery not recorded; the warning stays until the next start', { code: 'SQLITE_BUSY' });
        return;
      }
    }
    try {
      if (kind === 'lost') markFileWatchLost(this.db, this.lostReason ?? 'unknown', this.lostSince ?? undefined);
      else { clearFileWatchLost(this.db, this.startupClear!.producer, this.startupClear!.loss); this.startupClear = null; }
    } catch (error) {
      if (!isSqliteBusy(error) || attempt >= WATCH_RECEIPT_RETRIES) {
        samsDebug.warn('watcher', 'File watch receipt not written', { kind, code: isSqliteBusy(error) ? 'SQLITE_BUSY' : 'source_receipt_error' });
        return;
      }
      this.receiptRetry = setTimeout(() => { this.receiptRetry = null; this.writeWatchReceipt(kind, attempt + 1); }, WATCH_RECEIPT_RETRY_MS);
      (this.receiptRetry as { unref?: () => void }).unref?.();
    }
  }

  /** Stop the watcher and clear timers */
  stop(): void {
    this.stopped = true;   // CP-049 Phase 5 — block any in-flight/future drain from touching the DB
    if (this.receiptRetry) { clearTimeout(this.receiptRetry); this.receiptRetry = null; }
    this.abort.abort();
    this.detachAbort?.(); this.detachAbort = null;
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
    this.dirtyDirs.clear();
    this.removedDirectories.clear();
  }

  /** Handle a filesystem event — mark file dirty, reset timer */
  private handleEvent(filename: string, eventType?: string): void {
    if (this.stopped) return;
    const relPath = filename.replace(/\\/g, '/');

    // CP-stm-092 P3: the reported name may be an atomic save's temporary file, which the filters
    // below drop; the directory reconcile finds the saved file. Per-file handling is unchanged.
    if (this.renameReconcile && eventType === 'rename') this.markDirectoryDirty(relPath);

    // Filter: exclude patterns, sams-export, database-named files (CP-stm-092 P2)
    if (!this.scope.classify(relPath).selected) return;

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
    if (this.stopped || this.stalePolicy) return;
    if (this.policyMismatch) { this.stalePolicy = true; return; }
    this.clearIfSettled(); // K-13: a startup clear that waited for a busy retry
    // Native directory handles can close before the removed subtree emits its leaf events.
    // Expand only those event-named prefixes, never a periodic filesystem scan.
    for (const [prefix, changedAt] of this.removedDirectories) {
      try {
        const statement = this.db.prepare('SELECT file_path FROM project_file_manifest WHERE file_path >= ? AND file_path < ?');
        try {
          for (const { file_path: path } of statement.all(prefix + '/', prefix + '0') as Array<{ file_path: string }>) {
            if (!this.dirtyFiles.has(path)) this.dirtyFiles.set(path, { filePath: path, lastChangeAt: changedAt, timerHandle: null });
          }
        } finally { statement.finalize(); }
        this.removedDirectories.delete(prefix);
      } catch (error) {
        samsDebug.warn('watcher', 'Removed directory reconciliation deferred', { code: isSqliteBusy(error) ? 'SQLITE_BUSY' : 'source_reconcile_error' });
      }
    }
    const now = Date.now();
    const toProcess: string[] = [];

    for (const [path, entry] of this.dirtyFiles) {
      if (now - entry.lastChangeAt >= this.debounceMs) {
        toProcess.push(path);
      }
    }

    if (!this.processing) void this.processPathsAsync(toProcess).then(() => this.pumpEmbeddings(toProcess.length))
      .catch(error => samsDebug.warn('watcher', 'Background source batch deferred', { code: isSqliteBusy(error) ? 'SQLITE_BUSY' : 'source_batch_error' }));
    this.reconcileQuietDirectories(now);

  }

  private pumpEmbeddings(processed: number): void {

    // CP-049 C-05 (DD-6) + Phase 5: embed freshly-indexed content. Gate the WHOLE block on
    // embedding availability (Fix 2) so FTS5-only mode / shutdown does no COUNT and no drain.
    if (this.embeddingProvider && this.vecAvailable && !this.stopped) {
      // A real edit deserves a fresh attempt — clear any prior failure backoff (Fix 1).
      if (processed > 0) this.drainFailureStreak = 0;
      // Pending-count pump: keep draining leftovers on quiet ticks while work remains, BUT
      // stop auto-triggering once the failure streak hits the breaker — backed-off chunks
      // recover via the next real edit, maintenance Task 6b, or restart (mirrors the startup
      // backfill's give-up-and-recover-later breaker; the 5s tick cadence is its cooldown).
      if (this.drainFailureStreak < FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES
          && (processed > 0 || this.pendingFileEmbeddings() > 0)) {
        if (this.runOwned) void this.runOwned('file-watch-drain', () => this.drainPendingEmbeddings()).catch(() => {});
        else void this.drainPendingEmbeddings(); // fire-and-forget; re-entrancy guarded
      }
    }
  }

  /** Manually queue a file for processing (used by startup scan) */
  queueFile(relPath: string): void {
    if (this.stopped) return;
    this.dirtyFiles.set(relPath, {
      filePath: relPath,
      lastChangeAt: 0,  // Immediately processable
      timerHandle: null,
    });
  }

  /** Process all currently queued files immediately (startup scan bypass). */
  flushPendingFiles(): number {
    if (this.stopped) return 0;
    const toProcess = Array.from(this.dirtyFiles.keys());
    this.processPaths(toProcess);
    return toProcess.length;
  }

  private processPaths(paths: string[], notify = true): void {
    for (const path of paths) {
      if (this.stopped || this.stalePolicy) return;
      const queued = this.dirtyFiles.get(path);
      if (!queued) continue;
      try {
        const output = processFile(this.db, this.projectPath, path,
          this.categorySuffixes, this.authorityPatterns,
          this.codeExtensions, this.embeddingProvider, { scope: this.scope, familyOps: this.familyOps });
        if (output.outcome === 'stale_policy') { this.stalePolicy = true; return; }
        if (output.outcome === 'retry') { queued.lastChangeAt = Date.now(); continue; }
        if (output.outcome === 'error') {
          const failure = this.db.prepare('SELECT error_message FROM project_file_manifest WHERE file_path=?');
          let transient = false;
          try { const row = failure.get(path) as { error_message: string | null } | null;
            try { const error = JSON.parse(row?.error_message ?? ''); transient = error.kind === 'access'
              && ['EBUSY', 'ETXTBSY', 'EIO', 'EMFILE', 'ENFILE'].includes(error.code); } catch { /* not a transient source error */ }
          } finally { failure.finalize(); }
          const retry = queued as typeof queued & { sourceFailures?: number };
          if (transient && (retry.sourceFailures ?? 0) < 3 && this.dirtyFiles.get(path) === queued) {
            retry.sourceFailures = (retry.sourceFailures ?? 0) + 1;
            queued.lastChangeAt = Date.now() - this.debounceMs + Math.min(5000, 1000 * 2 ** retry.sourceFailures);
            continue;
          }
        }
        // Object identity is the local event token, even when two events have one clock tick.
        if (this.dirtyFiles.get(path) === queued) this.dirtyFiles.delete(path);
      } catch (err) {
        samsDebug.warn('watcher', `File indexing error for ${path}`, { error: err instanceof Error ? err.message : String(err) });
        // Never overwrite the producer's versioned error/certificate with an unfenced status write.
        if (isSqliteBusy(err)) { queued.lastChangeAt = Date.now(); continue; }
        if (this.dirtyFiles.get(path) === queued) this.dirtyFiles.delete(path);
      }
    }
    if (notify && !this.stopped && !this.stalePolicy) this.onSourceSettled?.();
  }

  private async processPathsAsync(paths: string[]): Promise<void> {
    if (this.processing || this.stopped) return;
    this.processing = true;
    try { for (const path of paths) { if (this.stopped) return; this.processPaths([path], false); await new Promise(resolve => setTimeout(resolve, 0)); } }
    finally { this.processing = false; if (!this.stopped && !this.stalePolicy) this.onSourceSettled?.(); }
  }

  /** Actual startup uses bounded turns; the old synchronous helper remains for programmatic compatibility. */
  async flushPendingFilesAsync(): Promise<number> {
    if (this.stopped) return 0;
    const paths = [...this.dirtyFiles.keys()]; await this.processPathsAsync(paths); return paths.length;
  }

  get policyMismatch(): boolean {
    if (this.stalePolicy) return true;
    try { const receipt = readFileSourceReceipt(this.db); return !!receipt && receipt.policy_fingerprint !== this.scope.fingerprint; }
    catch { return true; }
  }

  /** Count chunks awaiting embedding that a drain can claim (CP-049 C-05, DD-6; release item L, K-02). */
  private pendingFileEmbeddings(): number {
    return claimablePendingFileCount(this.db);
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
  /** Recovery/maintenance re-opens the existing breaker, not a second file-index pump. */
  resumePendingEmbeddings(): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    this.drainFailureStreak = 0;
    return this.drainPendingEmbeddings();
  }

  private drainPendingEmbeddings(): Promise<number> {
    if (this.drainRun) return this.drainRun;
    if (this.stopped) return Promise.resolve(0);
    const provider = this.embeddingProvider;
    if (!provider || !this.vecAvailable) return Promise.resolve(0);
    this.draining = true;
    const active = Promise.resolve().then(async () => {
    let total = 0;
    try {
      const MAX_DRAIN_BATCHES = FILE_WATCHER_EMBED_DRAIN_MAX_BATCHES;
      let progressed = false;
      for (let i = 0; i < MAX_DRAIN_BATCHES; i++) {
        if (this.stopped) break;
        const embedded = await backfillFileEmbeddings(this.db, provider, undefined, {
          signal: this.abort.signal, ...(this.embeddingLifetime?.claim ? { claim: this.embeddingLifetime.claim } : {}),
        });
        if (this.stopped) break;
        total += embedded;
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
    return total;
    }).finally(() => { if (this.drainRun === active) this.drainRun = null; });
    this.drainRun = active;
    return active;
  }

  /** Get count of files waiting for processing */
  get pendingCount(): number {
    return this.dirtyFiles.size;
  }

  /** CP-stm-092 P3: directories waiting for a reconcile. */
  get pendingDirectoryCount(): number {
    return this.dirtyDirs.size;
  }

  /** CP-stm-092 P3: what the last tick's directory reconciles did. */
  get lastReconcileTick(): ReconcileTickStats {
    return { ...this.reconcileStats };
  }

  /** Mark the parent directory of a 'rename' event, unless that directory is excluded. */
  private markDirectoryDirty(relPath: string): void {
    const slash = relPath.lastIndexOf('/');
    let parent = slash < 0 ? '' : posix.normalize(relPath.slice(0, slash));
    if (parent === '.') parent = '';
    if (parent === '..' || parent.startsWith('../') || parent.startsWith('/')) return;
    if (parent !== '' && !this.scope.classify(parent, true).selected) return;
    this.dirtyDirs.set(parent, Date.now());
  }

  /**
   * Reconcile directories quiet for debounceMs. Reconciles start only while less than
   * RENAME_RECONCILE_BUDGET_MS has been spent on them in this tick; the rest keep their entry for
   * the next tick. A started directory always completes.
   */
  private reconcileQuietDirectories(now: number): void {
    if (this.dirtyDirs.size === 0) return;
    const started = performance.now();
    let directories = 0;
    let deferred = 0;
    let maxDirectoryMs = 0;
    for (const [dir, lastChangeAt] of this.dirtyDirs) {
      if (now - lastChangeAt < this.debounceMs) continue;
      if (performance.now() - started >= RENAME_RECONCILE_BUDGET_MS) { deferred++; continue; }
      this.dirtyDirs.delete(dir);
      const t0 = performance.now();
      try { this.reconcileDirectory(dir); }
      catch (error) {
        if (isSqliteBusy(error)) this.dirtyDirs.set(dir, now);
        else { samsDebug.warn('watcher', 'Directory source reconciliation deferred', { code: 'source_reconcile_error' }); this.dirtyDirs.set(dir, now); }
      }
      maxDirectoryMs = Math.max(maxDirectoryMs, performance.now() - t0);
      directories++;
    }
    this.reconcileStats = { directories, elapsedMs: performance.now() - started, maxDirectoryMs, deferred };
  }

  /**
   * Read one directory non-recursively with the scan's filters; queue files that are new or whose
   * mtime/size differ from the manifest, and drop manifest rows of files in it that are gone.
   * An I/O error skips the directory.
   */
  private reconcileDirectory(dir: string): void {
    let candidates: string[];
    try {
      candidates = listDirectoryCandidates(this.projectPath, dir, this.includePatterns,
        this.excludePatterns, this.codeExtensions, this.scope);
    } catch {
      return;
    }
    const present = new Set(candidates);
    // Both statements are finalized here, error paths included: an unfinalized bun:sqlite
    // statement keeps its native resources (and, on Windows, the database file) until GC.
    const rowFor = this.db.prepare('SELECT file_mtime, file_size, index_status, error_message, layout_version FROM project_file_manifest WHERE file_path = ?');
    const limit = this.scope.config.file_index_max_bytes;
    try {
      for (const relPath of candidates) {
        let stat: { mtimeMs: number; size: number };
        try { stat = statSync(join(this.projectPath, relPath)); } catch { continue; }
        const row = rowFor.get(relPath) as { file_mtime: number; file_size: number; index_status: string;
          error_message: string | null; layout_version: number | null } | null;
        if (row && unchangedSince(row, stat, limit)) continue;
        if (!this.dirtyFiles.has(relPath)) this.queueFile(relPath);
      }
    } finally {
      rowFor.finalize();
    }
    // Manifest rows directly inside `dir`: a '/'-free remainder after the 'dir/' prefix.
    const inDir = dir === ''
      ? this.db.prepare("SELECT * FROM project_file_manifest WHERE instr(file_path, '/') = 0")
      : this.db.prepare('SELECT * FROM project_file_manifest WHERE file_path >= ? AND file_path < ?');
    let rows: (FileManifestSnapshot & { file_path: string })[];
    try {
      rows = (dir === '' ? inDir.all() : inDir.all(dir + '/', dir + '0')) as typeof rows;
    } finally {
      inDir.finalize();
    }
    for (const expected of rows) {
      const relPath = expected.file_path;
      if (dir !== '' && relPath.slice(dir.length + 1).includes('/')) continue;
      if (present.has(relPath) || existsSync(join(this.projectPath, relPath))) continue;
      removeIndexedFile(this.db, relPath, attachFileProducer(this.db, this.scope), this.familyOps, expected);
    }
  }
}
