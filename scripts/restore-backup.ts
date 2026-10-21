#!/usr/bin/env bun
/**
 * SAMS Database Restore Script (CP-027, §9.9)
 *
 * Standalone Bun script for restoring SAMS databases from backup files.
 * Kept outside the agent tool surface — cognitive load for a rare operation.
 *
 * Usage:
 *   bun run sams/scripts/restore-backup.ts [options]
 *
 * Options:
 *   --project <path>     Project root directory (default: cwd)
 *   --federation         Restore federation.db instead of project sams.db
 *   --federation-root <existing-workspace>
 *                        Required with --federation for list, verify and restore: the one
 *                        workspace whose .sams/federation.db and .sams/backups are used
 *                        (CP-stm-094 C; no walk, no fallback to --project, cwd or config)
 *   --backup <filename>  Backup file to restore (in .state/backups/ or .sams/backups/)
 *   --list               List available backups with metadata
 *   --verify <filename>  Verify backup integrity without restoring
 *   --no-safety-copy     Skip creating pre-restore safety copy (not recommended)
 *   --help               Show this help
 */

import { Database } from 'bun:sqlite';
import {
  existsSync, readdirSync, statSync, copyFileSync, renameSync, unlinkSync,
  readFileSync, writeFileSync,
} from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';

// ─── Argument Parsing ───────────────────────────────────────

interface Args {
  projectPath: string;
  /** CP-stm-094 C: whether --project was given (incompatible with --federation). */
  projectGiven: boolean;
  federation: boolean;
  /** CP-stm-094 C: the explicit federation workspace (raw argument), or null. */
  federationRoot: string | null;
  backupFilename: string | null;
  list: boolean;
  verifyFilename: string | null;
  noSafetyCopy: boolean;
  help: boolean;
}

function parseArgs(): Args {
  const args = process.argv.slice(2);
  const result: Args = {
    projectPath: process.cwd(),
    projectGiven: false,
    federation: false,
    federationRoot: null,
    backupFilename: null,
    list: false,
    verifyFilename: null,
    noSafetyCopy: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--project':
        result.projectPath = resolve(args[++i] ?? '.');
        result.projectGiven = true;
        break;
      case '--federation':
        result.federation = true;
        break;
      case '--federation-root':
        result.federationRoot = args[++i] ?? '';
        break;
      case '--backup':
        result.backupFilename = args[++i] ?? null;
        break;
      case '--list':
        result.list = true;
        break;
      case '--verify':
        result.verifyFilename = args[++i] ?? null;
        break;
      case '--no-safety-copy':
        result.noSafetyCopy = true;
        break;
      case '--help':
      case '-h':
        result.help = true;
        break;
      default:
        console.error(`Unknown option: ${args[i]}`);
        process.exit(1);
    }
  }

  return result;
}

function printHelp(): void {
  console.log(`
SAMS Database Restore Script (CP-027)

Usage: bun run sams/scripts/restore-backup.ts [options]

Options:
  --project <path>     Project root directory (default: cwd)
  --federation         Restore federation.db instead of project sams.db
  --federation-root <existing-workspace>
                       Required with --federation for --list, --verify and --backup: the one
                       workspace whose .sams/federation.db is the target and whose
                       .sams/backups holds the backups. No walk; no fallback to --project,
                       the current directory, installation config or another marker.
  --backup <filename>  Backup file to restore (in .state/backups/ or .sams/backups/)
  --list               List available backups with metadata
  --verify <filename>  Verify backup integrity without restoring
  --no-safety-copy     Skip creating pre-restore safety copy (not recommended)
  --help               Show this help

Examples:
  bun run sams/scripts/restore-backup.ts --list
  bun run sams/scripts/restore-backup.ts --backup sams-backup-000142-20260418.db.br
  bun run sams/scripts/restore-backup.ts --verify sams-backup-000142-20260418.db.br
  bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --backup federation-backup-20260418.db.br
  bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --list
  bun run sams/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --verify federation-backup-20260418.db.br

Federation restore replaces an EXISTING federation database only; close every OpenCode
window that uses that workspace first.
`);
}

// ─── Path Resolution ────────────────────────────────────────

/** CP-stm-094 C: the one federation endpoint named by --federation-root, resolved once. */
interface FederationEndpoint {
  root: string;
  dbPath: string;
  backupDir: string;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Resolve the explicit federation endpoint, or exit before any target access. Rejects
 * incompatible flags; the root must be an existing directory. Nothing is created here.
 */
function resolveFederationEndpoint(args: Args): FederationEndpoint {
  if (args.projectGiven) {
    fail('--project cannot be combined with --federation: name the workspace with --federation-root <existing-workspace>.');
  }
  if (!args.federationRoot) {
    fail('--federation requires --federation-root <existing-workspace> for --list, --verify and --backup; no workspace is inferred from the current directory, --project or configuration.');
  }
  const root = resolve(args.federationRoot);
  let isDirectory = false;
  try { isDirectory = statSync(root).isDirectory(); } catch { /* reported below */ }
  if (!isDirectory) fail(`Federation workspace not found or not a directory: ${root}`);
  return { root, dbPath: join(root, '.sams', 'federation.db'), backupDir: join(root, '.sams', 'backups') };
}

/** A federation backup must be a plain file name inside the endpoint's backup folder. */
function assertBackupFileName(name: string, backupDir: string): void {
  if (!name || name !== basename(name) || /[\\/]/.test(name) || name === '.' || name === '..') {
    fail(`Backup must be a file name inside ${backupDir}, not a path: ${name}`);
  }
}

function resolveBackupDir(projectPath: string): string {
  return join(projectPath, '.state', 'backups');
}

function resolveDbPath(projectPath: string): string {
  return join(projectPath, '.state', 'sams.db');
}

// ─── Brotli Decompression Helper ────────────────────────────

/**
 * Decompress a .db.br file to a temporary .db file for SQLite access.
 * Returns the path to the decompressed DB and the temp file path (for cleanup).
 * If the file is not .db.br, returns the original path with no temp.
 */
function decompressIfNeeded(filePath: string): { dbPath: string; tempFile: string | null } {
  if (filePath.endsWith('.db.br')) {
    const compressed = readFileSync(filePath);
    // Decoder options only. BROTLI_PARAM_* (e.g. SIZE_HINT) are encoder parameters; passed to
    // the decoder they make Bun fail initialization, which rejected every .db.br backup.
    const decompressed = zlib.brotliDecompressSync(compressed, {
      maxOutputLength: 500 * 1024 * 1024, // 500MB decompression bomb guard
    });
    const tempPath = join(tmpdir(), `sams-restore-${process.pid}-${Date.now()}.db`);
    writeFileSync(tempPath, decompressed);
    return { dbPath: tempPath, tempFile: tempPath };
  }
  return { dbPath: filePath, tempFile: null };
}

// ─── List Backups ───────────────────────────────────────────

function listBackups(backupDir: string, federation: boolean): void {
  if (!existsSync(backupDir)) {
    console.log('No backup directory found.');
    return;
  }

  const prefix = federation ? 'federation-backup-' : 'sams-backup-';
  const files = readdirSync(backupDir)
    .filter(f => f.startsWith(prefix) && (f.endsWith('.db.br') || f.endsWith('.db')))
    .sort();

  if (files.length === 0) {
    console.log('No backup files found.');
    return;
  }

  console.log(`\nAvailable backups (${files.length} files):`);
  console.log('─'.repeat(80));
  console.log(`${'Filename'.padEnd(48)} ${'Format'.padStart(8)} ${'Size'.padStart(10)} ${'Modified'.padStart(12)}`);
  console.log('─'.repeat(80));

  for (const file of files) {
    const fullPath = join(backupDir, file);
    try {
      const stat = statSync(fullPath);
      const sizeKB = (stat.size / 1024).toFixed(1) + ' KB';
      const modified = stat.mtime.toISOString().slice(0, 10);
      const format = file.endsWith('.db.br') ? '[brotli]' : '[raw]';
      console.log(`${file.padEnd(48)} ${format.padStart(8)} ${sizeKB.padStart(10)} ${modified.padStart(12)}`);
    } catch {
      console.log(`${file.padEnd(48)} ${'[error]'.padStart(8)} ${'N/A'.padStart(10)} ${'N/A'.padStart(12)}`);
    }
  }

  console.log('─'.repeat(80));
}

// ─── Verify Backup ──────────────────────────────────────────

function verifyBackup(backupDir: string, filename: string): boolean {
  const fullPath = join(backupDir, filename);
  if (!existsSync(fullPath)) {
    console.error(`Backup file not found: ${fullPath}`);
    return false;
  }

  console.log(`Verifying: ${filename}`);

  // CP-027 Rev 5: Decompress .db.br files before verification
  let decompTempFile: string | null = null;
  try {
    let dbPath = fullPath;
    if (filename.endsWith('.db.br')) {
      try {
        const result = decompressIfNeeded(fullPath);
        dbPath = result.dbPath;
        decompTempFile = result.tempFile;
        console.log('  Decompressed .db.br for verification');
      } catch (err) {
        console.error(`  ✗ Decompression failed: ${(err as Error).message}`);
        return false;
      }
    }

    const db = new Database(dbPath, { readonly: true });
    try {
      const check = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
      if (check?.integrity_check === 'ok') {
        console.log('  ✓ Integrity check PASSED');
      } else {
        console.error(`  ✗ Integrity check FAILED: ${check?.integrity_check}`);
        return false;
      }

      // Show some metadata
      try {
        const entries = db.query<{ c: number }, []>(
          'SELECT COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL'
        ).get();
        console.log(`  Active state entries: ${entries?.c ?? 'N/A'}`);
      } catch { /* table may not exist */ }

      try {
        const schemaRow = db.query<{ value: string }, []>(
          "SELECT value FROM project_meta WHERE key = 'schema_version'"
        ).get();
        console.log(`  Schema version: ${schemaRow?.value ?? 'N/A'}`);
      } catch { /* table may not exist */ }

      const stat = statSync(fullPath);
      const format = filename.endsWith('.db.br') ? 'Brotli compressed' : 'uncompressed';
      console.log(`  File size: ${(stat.size / 1024).toFixed(1)} KB (${format})`);
      console.log(`  Last modified: ${stat.mtime.toISOString()}`);

      return true;
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`  ✗ Failed to open backup: ${(err as Error).message}`);
    return false;
  } finally {
    if (decompTempFile) {
      try { unlinkSync(decompTempFile); } catch { /* ignore */ }
    }
  }
}

// ─── Restore Backup ─────────────────────────────────────────

function restoreBackup(
  dbPath: string,
  backupDir: string,
  filename: string,
  noSafetyCopy: boolean,
): boolean {
  const backupPath = join(backupDir, filename);

  // 1. Verify backup exists
  if (!existsSync(backupPath)) {
    console.error(`Backup file not found: ${backupPath}`);
    return false;
  }

  console.log(`\nRestore plan:`);
  console.log(`  Backup: ${filename}`);
  console.log(`  Target: ${dbPath}`);
  if (filename.endsWith('.db.br')) {
    console.log('  Format: Brotli compressed');
  }
  console.log('');

  // CP-027 Rev 5: Decompress .db.br files to temp before restore
  let sourcePath = backupPath;
  let decompTempFile: string | null = null;

  try {
    if (filename.endsWith('.db.br')) {
      console.log('Step 0: Decompressing Brotli backup...');
      try {
        const result = decompressIfNeeded(backupPath);
        sourcePath = result.dbPath;
        decompTempFile = result.tempFile;
        console.log('  ✓ Decompressed to temporary file');
      } catch (err) {
        console.error(`  ✗ Decompression failed: ${(err as Error).message}`);
        return false;
      }
    }

    // 2. Verify backup integrity (on decompressed file if .db.br)
    console.log('Step 1: Verifying backup integrity...');
    try {
      const db = new Database(sourcePath, { readonly: true });
      try {
        const check = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
        if (check?.integrity_check !== 'ok') {
          console.error(`  ✗ Backup integrity check FAILED: ${check?.integrity_check}`);
          return false;
        }
        console.log('  ✓ Backup integrity verified');
      } finally {
        db.close();
      }
    } catch (err) {
      console.error(`  ✗ Cannot open backup: ${(err as Error).message}`);
      return false;
    }

    // 3. Check for active connections
    if (existsSync(dbPath)) {
      console.log('Step 2: Checking for active connections...');
      try {
        // Attempt exclusive lock
        const testDb = new Database(dbPath);
        try {
          testDb.exec('BEGIN EXCLUSIVE');
          testDb.exec('ROLLBACK');
          console.log('  ✓ No active connections detected');
        } finally {
          testDb.close();
        }
      } catch (err) {
        console.error('  ✗ Database is locked — close all OpenCode sessions before restoring.');
        return false;
      }

      // Warn about WAL file
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) {
        const walStat = statSync(walPath);
        if (walStat.size > 0) {
          console.warn('  ⚠ WAL file exists — may indicate recent activity or unclean shutdown.');
        }
      }
    }

    // 4. Create pre-restore safety copy
    if (!noSafetyCopy && existsSync(dbPath)) {
      console.log('Step 3: Creating pre-restore safety copy...');
      try {
        const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
        const safetyFilename = `sams-pre-restore-${ts}.db`;
        const safetyPath = join(backupDir, safetyFilename);

        // Try VACUUM INTO first (WAL-safe compacted copy)
        try {
          const srcDb = new Database(dbPath);
          try {
            // CP-027 audit F6: Load sqlite-vec for vec0-enabled DBs
            try {
              const sqliteVec = require('sqlite-vec');
              srcDb.loadExtension(sqliteVec.getLoadablePath());
            } catch { /* vec0 may not be in use */ }
            const escapedPath = safetyPath.replace(/'/g, "''");
            srcDb.exec(`VACUUM INTO '${escapedPath}'`);
            console.log(`  ✓ Safety copy created: ${safetyFilename}`);
          } finally {
            srcDb.close();
          }
        } catch (vacErr) {
          // CP-027 Rev 5: Fall back to raw file copy if VACUUM INTO fails (e.g., corrupt DB)
          console.warn(`  ⚠ VACUUM INTO failed (DB may be corrupt): ${(vacErr as Error).message}`);
          console.warn('  Falling back to raw file copy for safety...');
          copyFileSync(dbPath, safetyPath);
          // Also copy WAL/SHM if present
          for (const suffix of ['-wal', '-shm']) {
            const walSrc = `${dbPath}${suffix}`;
            if (existsSync(walSrc)) {
              copyFileSync(walSrc, `${safetyPath}${suffix}`);
            }
          }
          console.log(`  ✓ Safety copy created (raw copy): ${safetyFilename}`);
        }
      } catch (err) {
        console.error(`  ⚠ Safety copy failed: ${(err as Error).message}`);
        console.error('  Use --no-safety-copy to skip (not recommended)');
        return false;
      }
    } else if (noSafetyCopy) {
      console.log('Step 3: Skipping safety copy (--no-safety-copy)');
    }

    // 5. Atomic replacement: copy decompressed source → .tmp → rename
    console.log('Step 4: Restoring database...');
    const tmpPath = `${dbPath}.restore-tmp`;
    try {
      // Copy source (decompressed .db, not original .db.br) to temp location
      copyFileSync(sourcePath, tmpPath);

      // CP-027 audit F5: Platform-safe replacement (Windows can't rename over existing files)
      if (existsSync(dbPath)) {
        unlinkSync(dbPath);
      }
      // Rename temp to final
      renameSync(tmpPath, dbPath);
      console.log('  ✓ Database restored');
    } catch (err) {
      console.error(`  ✗ Restore failed: ${(err as Error).message}`);
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      return false;
    }

    // 6. Remove stale WAL/SHM files
    console.log('Step 5: Cleaning up WAL/SHM files...');
    for (const suffix of ['-wal', '-shm']) {
      const walPath = `${dbPath}${suffix}`;
      if (existsSync(walPath)) {
        try {
          unlinkSync(walPath);
          console.log(`  ✓ Removed ${basename(walPath)}`);
        } catch (err) {
          console.warn(`  ⚠ Could not remove ${basename(walPath)}: ${(err as Error).message}`);
        }
      }
    }

    // 7. Verify restored DB
    console.log('Step 6: Verifying restored database...');
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const check = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
        if (check?.integrity_check === 'ok') {
          console.log('  ✓ Restored database integrity verified');
        } else {
          console.error(`  ✗ Restored database integrity FAILED: ${check?.integrity_check}`);
          return false;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      console.error(`  ✗ Cannot verify restored database: ${(err as Error).message}`);
      return false;
    }

    // 8. Success
    console.log('\n✓ Restore complete!');
    console.log('\nOn next SAMS startup:');
    console.log('  • Schema migrations will be applied if needed');
    console.log('  • Session messages will be re-indexed from OpenCode session DB');
    console.log('  • Project files will be re-scanned and re-indexed');
    console.log('  • State embedding backfill targets current entries of active types; invalidated-entry vectors are not automatically restored');
    console.log('  • State entry keyword search (FTS5) works immediately');

    return true;
  } finally {
    // Clean up decompressed temp file
    if (decompTempFile) {
      try { unlinkSync(decompTempFile); } catch { /* ignore */ }
    }
  }
}

// ─── Main ───────────────────────────────────────────────────

const args = parseArgs();

if (args.help) {
  printHelp();
  process.exit(0);
}

if (args.federationRoot !== null && !args.federation) {
  fail('--federation-root is only valid with --federation.');
}

// CP-stm-094 C: one resolution, before any target access. A federation operation uses only the
// explicit endpoint; project operations keep their existing routing.
let backupDir: string;
let dbPath: string;
if (args.federation) {
  const endpoint = resolveFederationEndpoint(args);
  backupDir = endpoint.backupDir;
  dbPath = endpoint.dbPath;
  console.log(`Federation target: ${dbPath}`);
  console.log(`Backup folder: ${backupDir}`);
  for (const name of [args.backupFilename, args.verifyFilename]) {
    if (name !== null) assertBackupFileName(name, backupDir);
  }
  // Without CP-stm-092 P1's guarded absent-target path, a federation restore requires an existing
  // target; this binding fixes redirection, not the known physical-restore hazards.
  if (args.backupFilename && !args.list && !args.verifyFilename && !existsSync(dbPath)) {
    fail(`Federation target does not exist: ${dbPath}. Restoring into an absent federation database is not available in this build; nothing was created.`);
  }
} else {
  backupDir = resolveBackupDir(args.projectPath);
  dbPath = resolveDbPath(args.projectPath);
}

if (args.list) {
  listBackups(backupDir, args.federation);
  process.exit(0);
}

if (args.verifyFilename) {
  const ok = verifyBackup(backupDir, args.verifyFilename);
  process.exit(ok ? 0 : 1);
}

if (args.backupFilename) {
  const ok = restoreBackup(dbPath, backupDir, args.backupFilename, args.noSafetyCopy);
  process.exit(ok ? 0 : 1);
}

// No action specified
printHelp();
process.exit(1);
