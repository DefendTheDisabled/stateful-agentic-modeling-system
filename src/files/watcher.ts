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
} from '../constants.js';
import { matchesAny } from './manifest.js';
import { processFile } from './indexer.js';

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private dirtyFiles: Map<string, DirtyFileEntry> = new Map();
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private readonly db: Database;
  private readonly projectPath: string;
  private readonly excludePatterns: string[];
  private readonly includePatterns: string[];
  private readonly codeExtensions: string[];
  private readonly debounceMs: number;
  private readonly embeddingProvider: EmbeddingProvider | null;
  private readonly categorySuffixes: Record<string, string>;
  private readonly authorityPatterns: Record<string, string[]>;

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

  /** Get count of files waiting for processing */
  get pendingCount(): number {
    return this.dirtyFiles.size;
  }
}
