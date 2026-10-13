/**
 * Module 7 — Database Backup & Recovery (§9.9, CP-027)
 *
 * Automated rotating full-snapshot backup of SAMS-unique data.
 * Backups contain only irreplaceable state (entries, metadata, scores, lineage).
 * All generated/indexed data (session indexes, file indexes, embeddings) is excluded —
 * SAMS re-indexes automatically; state backfill targets current entries of active types,
 * not invalidated entries whose archived vectors were dropped.
 *
 * ⚠ VACUUM INTO for atomic backup creation (WAL-safe, concurrent-read-safe)
 * ⚠ Backup DB cleanup: drop generated tables, reset embedding_status
 * ⚠ PID in temp filename prevents concurrent-backup races
 * ⚠ Change-gated: no backup created when nothing changed (D7)
 * ⚠ Duplicate guard: at most one backup per global session_index
 * ⚠ Primary session counting: only user-initiated sessions, not subagent sessions
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, unlinkSync, statSync, renameSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { samsDebug } from '../core/debug.js';
import {
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  BACKUP_TIMEOUT_MS,
  BACKUP_BROTLI_QUALITY,
  BACKUP_BROTLI_MAX_SIZE,
} from '../constants.js';

// ─── Types ──────────────────────────────────────────────────

export interface BackupConfig {
  enabled: boolean;
  sessionInterval: number;
  maxAgeDays: number;
  maxCount: number;
  backupPath: string | null;
  timeoutMs: number;
  brotliMaxSize: number;
}

export interface BackupResult {
  path: string;
  sessionIndex: number;
  sizeBytes: number;
}

// ─── Configuration ──────────────────────────────────────────

/** Get default backup configuration from constants */
export function getDefaultBackupConfig(): BackupConfig {
  return {
    enabled: true,
    sessionInterval: BACKUP_SESSION_INTERVAL,
    maxAgeDays: BACKUP_MAX_AGE_DAYS,
    maxCount: BACKUP_MAX_COUNT,
    backupPath: null,
    timeoutMs: BACKUP_TIMEOUT_MS,
    brotliMaxSize: BACKUP_BROTLI_MAX_SIZE,
  };
}

// ─── Helpers ────────────────────────────────────────────────

/** Read a project_meta value, returning null if absent */
function getMetaValue(db: Database, key: string): string | null {
  const row = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?'
  ).get(key);
  return row?.value ?? null;
}

/** Write a project_meta value (upsert) */
function setMetaValue(db: Database, key: string, value: string): void {
  db.query(
    `INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`
  ).run(key, value);
}

/** Format current date as YYYYMMDD */
function formatDateCompact(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

/** Resolve backup directory from config and project root */
function resolveBackupDir(config: BackupConfig, projectRoot: string): string {
  return config.backupPath ?? join(projectRoot, '.state', 'backups');
}

// ─── Primary Session Counter ────────────────────────────────

/**
 * Increment primary_session_counter in project_meta.
 * Returns the new counter value.
 * Only called for primary sessions (no parent in session tree).
 */
export function incrementPrimarySessionCounter(db: Database): number {
  const row = db.query<{ value: number }, []>(
    `UPDATE project_meta
     SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
         modified_at = datetime('now')
     WHERE key = 'primary_session_counter'
     RETURNING CAST(value AS INTEGER) as value`
  ).get();

  if (!row) {
    // Key missing — seed it
    db.query(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('primary_session_counter', '1', datetime('now'))"
    ).run();
    return 1;
  }

  return row.value;
}

// ─── Bootstrap Check ────────────────────────────────────────

/**
 * Check if a bootstrap backup is needed (§2.7 Bootstrap rule).
 * Returns true if no backup has ever been recorded AND the database
 * contains active state entries.
 */
export function shouldBootstrapBackup(db: Database): boolean {
  const lastBackupAt = getMetaValue(db, 'last_backup_at');
  if (lastBackupAt) return false; // Backup exists

  try {
    const row = db.query<{ c: number }, []>(
      "SELECT COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL"
    ).get();
    return (row?.c ?? 0) > 0;
  } catch (err) {
    samsDebug.warn('backup', 'Bootstrap check query failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

// ─── Change Detection ───────────────────────────────────────

/** Check if state changes exist since the last backup */
function hasChangesSinceLastBackup(db: Database): boolean {
  const changeCounter = parseInt(getMetaValue(db, 'backup_change_counter') ?? '0', 10);
  const lastCounter = parseInt(getMetaValue(db, 'last_backup_change_counter') ?? '0', 10);
  return changeCounter > lastCounter;
}

/** Check duplicate guard — already backed up this session? */
function alreadyBackedUpThisSession(db: Database, sessionIndex: number): boolean {
  const lastBackupSession = getMetaValue(db, 'last_backup_session_index');
  return lastBackupSession === String(sessionIndex);
}

// ─── Core Backup ────────────────────────────────────────────

/**
 * Perform a database backup (§9.9).
 * 1. VACUUM INTO temp file
 * 2. Clean backup: drop generated tables, reset embedding_status
 * 3. VACUUM backup (non-fatal if fails)
 * 4. PRAGMA quick_check
 * 5. Rename temp → final
 * 6. Update metadata in source DB
 * 7. Enforce rotation
 *
 * Returns BackupResult on success, null if skipped (no changes / duplicate guard).
 */
export async function performBackup(
  db: Database,
  sessionIndex: number,
  config: BackupConfig,
  projectRoot: string,
  vecAvailable: boolean,
  force: boolean = false,
): Promise<BackupResult | null> {
  // CP-027 audit F9: Defensive config.enabled check
  if (!config.enabled) return null;

  // Duplicate guard: skip if already backed up this session (uses global session_index)
  if (alreadyBackedUpThisSession(db, sessionIndex)) {
    samsDebug.debug('backup', 'Skipping backup — already backed up this session', { sessionIndex });
    return null;
  }

  // Change detection: skip if no state changes since last backup (unless force for bootstrap)
  if (!force && !hasChangesSinceLastBackup(db)) {
    samsDebug.debug('backup', 'Skipping backup — no changes since last backup', { sessionIndex });
    return null;
  }

  const backupDir = resolveBackupDir(config, projectRoot);

  // Ensure backup directory exists
  if (!existsSync(backupDir)) {
    mkdirSync(backupDir, { recursive: true });
  }

  const paddedIndex = String(sessionIndex).padStart(6, '0');
  const dateStr = formatDateCompact();
  const filename = `sams-backup-${paddedIndex}-${dateStr}.db`;
  const backupPath = join(backupDir, filename);

  // Use PID in temp name to prevent concurrent-backup races
  const tmpPath = `${backupPath}.${process.pid}.tmp`;
  const brTmpPath = `${backupPath}.br.${process.pid}.tmp`;

  // Pre-flight cleanup: clean up BOTH potential temp files from prior failed attempts (CP-027 Rev 5)
  try { unlinkSync(tmpPath); } catch { /* ignore */ }
  try { unlinkSync(brTmpPath); } catch { /* ignore */ }

  try {
    // CP-027 audit F4: Capture change counter BEFORE snapshot to prevent drift
    const snapshotChangeCounter = getMetaValue(db, 'backup_change_counter') ?? '0';

    // 1. VACUUM INTO to temp file
    const escapedPath = tmpPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);

    // 2. Clean backup copy: drop generated tables, reset embedding_status
    const backupDb = new Database(tmpPath);
    try {
      // Load sqlite-vec on backup connection if available — required for vec0 DROP TABLE (xDestroy)
      if (vecAvailable) {
        try {
          const sqliteVec = require('sqlite-vec');
          backupDb.loadExtension(sqliteVec.getLoadablePath());
          backupDb.exec('DROP TABLE IF EXISTS vec_state_entries');
          backupDb.exec('DROP TABLE IF EXISTS vec_project_files');
          backupDb.exec('DROP TABLE IF EXISTS vec_session_messages');
        } catch (err) {
          samsDebug.warn('backup', 'Failed to load sqlite-vec on backup connection (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
          // A load/drop failure can retain vec0 tables. The copy-only status reset below
          // still marks every row pending; retained vectors never justify false completion.
        }
      }

      // CP-063 §13.1a (I): clear per-vector attribution from the BACKUP copy.
      //
      // This backup deliberately discards regenerable vectors — the three vec0 tables above,
      // and `project_files` / `session_message_embeddings` below — and resets every state
      // entry to `pending`. Only current active-type entries and regenerated indexes
      // can be RE-EMBEDDED after restore by the serving binding; archived entry vectors are
      // not automatically restored. File and session rowids are reallocated
      // from scratch. Attribution rows carried into the backup would survive that and be read
      // as describing the NEW vectors: a false provenance claim, which is worse than the
      // honest `unknown` that row-absence means.
      //
      // The rows are DELETEd rather than the table DROPped so a restored database still
      // satisfies `verifySchema`'s expected-table set without waiting for migration 12.
      //
      // Unconditional, and outside the `vecAvailable` branch above, deliberately: the file and
      // session tables are dropped on every path, so their attribution is invalid on every
      // path. In the rare case where sqlite-vec fails to load here, state-entry vectors do
      // survive in the backup — and their attribution is discarded with the rest. That loses a
      // true fact rather than preserving a false one, which is the right direction to err.
      backupDb.exec('DELETE FROM vector_attribution');

      // Drop session and file index tables (regenerated from external sources on startup)
      backupDb.exec('DROP TABLE IF EXISTS session_message_embeddings');
      backupDb.exec('DROP TABLE IF EXISTS session_content_fts');
      backupDb.exec('DROP TABLE IF EXISTS project_file_manifest');
      backupDb.exec('DROP TABLE IF EXISTS project_files');
      backupDb.exec('DROP TABLE IF EXISTS project_files_fts');

      // Vector tables are dropped wholesale on the normal path: no retained entry may claim
      // completion without its vector. Reset every non-pending row in the copy, regardless of
      // type or validity. Drain, reconcile and Task 5 still select only current active types.
      // If vec0 cleanup failed, pending rows with surviving vectors err in the benign direction.
      backupDb.exec(`UPDATE state_entries SET embedding_status = 'pending'
        WHERE embedding_status != 'pending'`);

      // VACUUM the backup to reclaim space from dropped tables (non-fatal if fails)
      try {
        backupDb.exec('VACUUM');
      } catch (err) {
        samsDebug.warn('backup', 'Backup VACUUM failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Verify backup integrity
      const check = backupDb.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') {
        throw new Error(`Backup integrity check failed: ${check?.quick_check}`);
      }
    } finally {
      backupDb.close();
    }

    // 3. CP-027 Rev 5: Brotli compression
    const rawStats = statSync(tmpPath);
    let finalPath: string;
    if (rawStats.size <= config.brotliMaxSize) {
      const rawData = readFileSync(tmpPath);
      const compressed = zlib.brotliCompressSync(rawData, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BACKUP_BROTLI_QUALITY },
      });
      writeFileSync(brTmpPath, compressed);
      unlinkSync(tmpPath); // Delete raw only after compressed is fully written
      renameSync(brTmpPath, backupPath + '.br');
      finalPath = backupPath + '.br';
    } else {
      samsDebug.warn('backup', 'Backup exceeds brotliMaxSize — storing uncompressed', {
        size: rawStats.size, threshold: config.brotliMaxSize,
      });
      renameSync(tmpPath, backupPath);
      finalPath = backupPath;
    }

    // 4. Get backup file size
    const stat = statSync(finalPath);
    const sizeBytes = stat.size;

    // 5. Update metadata in source DB (transactional — CP-027 audit F4)
    const backupCount = parseInt(getMetaValue(db, 'backup_count') ?? '0', 10) + 1;
    db.exec('BEGIN');
    try {
      setMetaValue(db, 'last_backup_at', new Date().toISOString());
      setMetaValue(db, 'last_backup_session_index', String(sessionIndex));
      setMetaValue(db, 'last_backup_change_counter', snapshotChangeCounter);
      setMetaValue(db, 'backup_count', String(backupCount));
      db.exec('COMMIT');
    } catch (metaErr) {
      db.exec('ROLLBACK');
      throw metaErr;
    }

    // 6. Enforce rotation
    const deleted = await enforceRotation(backupDir, config.maxCount);
    if (deleted.length > 0) {
      samsDebug.info('backup', 'Rotation enforcement — old backups deleted', { count: deleted.length, files: deleted });
    }

    samsDebug.info('backup', 'Backup created successfully', {
      path: finalPath,
      sessionIndex,
      sizeBytes,
      backupCount,
    });

    return { path: finalPath, sessionIndex, sizeBytes };
  } catch (err) {
    // Clean up both temp files on failure (CP-027 Rev 5)
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    try { unlinkSync(brTmpPath); } catch { /* ignore */ }
    throw err;
  }
}

// ─── Modulo-Triggered Backup ────────────────────────────────

/**
 * Check if a modulo-triggered backup should run, and execute if so (§9.9).
 * Called from handleFirstCall for primary sessions.
 */
export async function checkAndRunBackup(
  db: Database,
  sessionIndex: number,
  primarySessionCounter: number,
  config: BackupConfig,
  projectRoot: string,
  vecAvailable: boolean,
): Promise<BackupResult | null> {
  if (primarySessionCounter % config.sessionInterval !== 0) {
    return null; // Not a modulo trigger
  }

  return performBackup(db, sessionIndex, config, projectRoot, vecAvailable);
}

// ─── Calendar Ceiling Backup ────────────────────────────────

/**
 * Check if a calendar-ceiling backup should run (§9.9, §2.7).
 * Triggers when the last backup is older than maxAgeDays AND changes exist.
 */
export async function checkCalendarCeiling(
  db: Database,
  sessionIndex: number,
  config: BackupConfig,
  projectRoot: string,
  vecAvailable: boolean,
): Promise<BackupResult | null> {
  const lastBackupAt = getMetaValue(db, 'last_backup_at');

  // If no backup ever taken, the ceiling fires (handled by bootstrap check elsewhere)
  // But also handle the case where bootstrap already ran this session
  if (!lastBackupAt) {
    return null; // Let bootstrap handle the first backup
  }

  // Check age
  const lastBackupDate = new Date(lastBackupAt);
  // CP-027 audit F8: Guard against NaN from malformed date strings
  if (isNaN(lastBackupDate.getTime())) {
    samsDebug.warn('backup', 'Invalid last_backup_at date — skipping ceiling check', { lastBackupAt });
    return null;
  }
  const now = new Date();
  const daysSinceBackup = (now.getTime() - lastBackupDate.getTime()) / (1000 * 60 * 60 * 24);

  if (daysSinceBackup <= config.maxAgeDays) {
    return null; // Not old enough
  }

  // Age exceeded — delegate to performBackup (which checks change detection + duplicate guard)
  return performBackup(db, sessionIndex, config, projectRoot, vecAvailable);
}

// ─── Rotation ───────────────────────────────────────────────

/**
 * Enforce rotation limit: delete oldest backup files exceeding maxCount.
 * Returns list of deleted filenames.
 */
export async function enforceRotation(backupDir: string, maxCount: number): Promise<string[]> {
  // CP-027 audit F10: Clamp invalid maxCount
  if (maxCount <= 0) return [];
  if (!existsSync(backupDir)) return [];

  const files = readdirSync(backupDir);
  const backupFiles = files
    .filter(f => f.startsWith('sams-backup-') && (f.endsWith('.db.br') || f.endsWith('.db')))
    .sort(); // Lexicographic = chronological (6-digit zero-padded session index)

  if (backupFiles.length <= maxCount) return [];

  const toDelete = backupFiles.slice(0, backupFiles.length - maxCount);
  const deleted: string[] = [];

  for (const f of toDelete) {
    try {
      unlinkSync(join(backupDir, f));
      deleted.push(f);
    } catch (err) {
      samsDebug.warn('backup', 'Failed to delete old backup during rotation', {
        file: f,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return deleted;
}

// ─── Federation Backup ──────────────────────────────────────

/**
 * Check and run federation.db backup (§9.9).
 * Federation.db has no vec0 tables — straight VACUUM INTO, no cleanup needed.
 * Metadata tracked via user_preferences table.
 * Piggybacks on project backup checks.
 */
export async function checkFederationBackup(
  federationDb: Database,
  config: BackupConfig,
  federationRoot: string,
): Promise<BackupResult | null> {
  const backupDir = join(federationRoot, '.sams', 'backups');

  // Check calendar ceiling for federation
  let lastBackupAt: string | null = null;
  try {
    const row = federationDb.query<{ value: string }, [string]>(
      "SELECT value FROM user_preferences WHERE key = ?"
    ).get('federation_last_backup_at');
    lastBackupAt = row?.value ?? null;
  } catch (err) {
    samsDebug.warn('backup', 'Federation backup metadata read failed', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }

  // Check change detection for federation
  let changeCounter = 0;
  let lastCounter = 0;
  try {
    const ccRow = federationDb.query<{ value: string }, [string]>(
      "SELECT value FROM user_preferences WHERE key = ?"
    ).get('federation_backup_change_counter');
    changeCounter = parseInt(ccRow?.value ?? '0', 10);

    const lcRow = federationDb.query<{ value: string }, [string]>(
      "SELECT value FROM user_preferences WHERE key = ?"
    ).get('federation_last_backup_change_counter');
    lastCounter = parseInt(lcRow?.value ?? '0', 10);
  } catch (err) {
    samsDebug.warn('backup', 'Federation backup counter read failed', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }

  if (changeCounter <= lastCounter) {
    return null; // No changes
  }

  // Check age — only back up if no backup exists or age exceeds ceiling
  if (lastBackupAt) {
    const lastDate = new Date(lastBackupAt);
    if (isNaN(lastDate.getTime())) {
      samsDebug.warn('backup', 'Invalid federation last_backup_at — treating as no backup', { lastBackupAt });
      // Fall through to create backup
    } else {
      const daysSince = (Date.now() - lastDate.getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince <= config.maxAgeDays) {
        return null;
      }
    }
  }

  // Perform federation backup
  if (!existsSync(backupDir)) {
    mkdirSync(backupDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const filename = `federation-backup-${timestamp}.db`;
  const backupPath = join(backupDir, filename);
  const tmpPath = `${backupPath}.${process.pid}.tmp`;
  const brTmpPath = `${backupPath}.br.${process.pid}.tmp`;

  try {
    // Pre-flight cleanup: clean up BOTH potential temp files (CP-027 Rev 5)
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    try { unlinkSync(brTmpPath); } catch { /* ignore */ }

    const escapedPath = tmpPath.replace(/'/g, "''");
    federationDb.exec(`VACUUM INTO '${escapedPath}'`);

    // Verify integrity
    const verifyDb = new Database(tmpPath, { readonly: true });
    try {
      const check = verifyDb.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') {
        throw new Error(`Federation backup integrity check failed: ${check?.quick_check}`);
      }
    } finally {
      verifyDb.close();
    }

    // CP-027 Rev 5: Brotli compression
    let finalPath: string;
    const rawStats = statSync(tmpPath);
    if (rawStats.size <= config.brotliMaxSize) {
      const rawData = readFileSync(tmpPath);
      const compressed = zlib.brotliCompressSync(rawData, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BACKUP_BROTLI_QUALITY },
      });
      writeFileSync(brTmpPath, compressed);
      unlinkSync(tmpPath);
      renameSync(brTmpPath, backupPath + '.br');
      finalPath = backupPath + '.br';
    } else {
      samsDebug.warn('backup', 'Federation backup exceeds brotliMaxSize — storing uncompressed', {
        size: rawStats.size, threshold: config.brotliMaxSize,
      });
      renameSync(tmpPath, backupPath);
      finalPath = backupPath;
    }

    const stat = statSync(finalPath);

    // Update federation metadata (CP-027 audit F3: parameterized queries, transactional)
    try {
      const countRow = federationDb.query<{ value: string }, [string]>(
        "SELECT value FROM user_preferences WHERE key = ?"
      ).get('federation_backup_count');
      const newCount = parseInt(countRow?.value ?? '0', 10) + 1;

      federationDb.exec('BEGIN');
      try {
        federationDb.query(
          `INSERT INTO user_preferences (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run('federation_last_backup_at', new Date().toISOString());
        federationDb.query(
          `INSERT INTO user_preferences (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run('federation_last_backup_change_counter', String(changeCounter));
        federationDb.query(
          `INSERT INTO user_preferences (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run('federation_backup_count', String(newCount));
        federationDb.exec('COMMIT');
      } catch (txErr) {
        federationDb.exec('ROLLBACK');
        throw txErr;
      }
    } catch (err) {
      samsDebug.warn('backup', 'Federation backup metadata update failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Enforce rotation for federation backups
    const files = readdirSync(backupDir)
      .filter(f => f.startsWith('federation-backup-') && (f.endsWith('.db.br') || f.endsWith('.db')))
      .sort();
    if (files.length > config.maxCount) {
      const toDelete = files.slice(0, files.length - config.maxCount);
      for (const f of toDelete) {
        try { unlinkSync(join(backupDir, f)); } catch { /* ignore */ }
      }
    }

    samsDebug.info('backup', 'Federation backup created', { path: finalPath, sizeBytes: stat.size });
    return { path: finalPath, sessionIndex: 0, sizeBytes: stat.size };
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    try { unlinkSync(brTmpPath); } catch { /* ignore */ }
    samsDebug.warn('backup', 'Federation backup failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
