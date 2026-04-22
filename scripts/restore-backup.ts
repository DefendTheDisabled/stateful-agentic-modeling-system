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
 *   --backup <filename>  Backup file to restore (in .state/backups/ or .sams/backups/)
 *   --list               List available backups with metadata
 *   --verify <filename>  Verify backup integrity without restoring
 *   --no-safety-copy     Skip creating pre-restore safety copy (not recommended)
 *   --help               Show this help
 */

import { Database } from 'bun:sqlite';
import {
  existsSync, readdirSync, statSync, copyFileSync, renameSync, unlinkSync,
} from 'node:fs';
import { join, resolve, basename } from 'node:path';

// ─── Argument Parsing ───────────────────────────────────────

interface Args {
  projectPath: string;
  federation: boolean;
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
    federation: false,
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
        break;
      case '--federation':
        result.federation = true;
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
  --backup <filename>  Backup file to restore (in .state/backups/ or .sams/backups/)
  --list               List available backups with metadata
  --verify <filename>  Verify backup integrity without restoring
  --no-safety-copy     Skip creating pre-restore safety copy (not recommended)
  --help               Show this help

Examples:
  bun run sams/scripts/restore-backup.ts --list
  bun run sams/scripts/restore-backup.ts --backup sams-backup-000142-20260418.db
  bun run sams/scripts/restore-backup.ts --verify sams-backup-000142-20260418.db
  bun run sams/scripts/restore-backup.ts --federation --backup federation-backup-20260418.db
  bun run sams/scripts/restore-backup.ts --federation --list
`);
}

// ─── Path Resolution ────────────────────────────────────────

function resolveBackupDir(projectPath: string, federation: boolean): string {
  if (federation) {
    // Walk up from project to find .sams/ directory
    let current = projectPath;
    while (true) {
      const samsDir = join(current, '.sams');
      if (existsSync(samsDir)) {
        return join(samsDir, 'backups');
      }
      const parent = resolve(current, '..');
      if (parent === current) break;
      current = parent;
    }
    // Fallback: try directly
    return join(projectPath, '.sams', 'backups');
  }
  return join(projectPath, '.state', 'backups');
}

function resolveDbPath(projectPath: string, federation: boolean): string {
  if (federation) {
    let current = projectPath;
    while (true) {
      const fedDb = join(current, '.sams', 'federation.db');
      if (existsSync(fedDb)) return fedDb;
      const parent = resolve(current, '..');
      if (parent === current) break;
      current = parent;
    }
    return join(projectPath, '.sams', 'federation.db');
  }
  return join(projectPath, '.state', 'sams.db');
}

// ─── List Backups ───────────────────────────────────────────

function listBackups(backupDir: string, federation: boolean): void {
  if (!existsSync(backupDir)) {
    console.log('No backup directory found.');
    return;
  }

  const prefix = federation ? 'federation-backup-' : 'sams-backup-';
  const files = readdirSync(backupDir)
    .filter(f => f.startsWith(prefix) && f.endsWith('.db'))
    .sort();

  if (files.length === 0) {
    console.log('No backup files found.');
    return;
  }

  console.log(`\nAvailable backups (${files.length} files):`);
  console.log('─'.repeat(70));
  console.log(`${'Filename'.padEnd(45)} ${'Size'.padStart(10)} ${'Modified'.padStart(12)}`);
  console.log('─'.repeat(70));

  for (const file of files) {
    const fullPath = join(backupDir, file);
    const stat = statSync(fullPath);
    const sizeKB = (stat.size / 1024).toFixed(1) + ' KB';
    const modified = stat.mtime.toISOString().slice(0, 10);
    console.log(`${file.padEnd(45)} ${sizeKB.padStart(10)} ${modified.padStart(12)}`);
  }

  console.log('─'.repeat(70));
}

// ─── Verify Backup ──────────────────────────────────────────

function verifyBackup(backupDir: string, filename: string): boolean {
  const fullPath = join(backupDir, filename);
  if (!existsSync(fullPath)) {
    console.error(`Backup file not found: ${fullPath}`);
    return false;
  }

  console.log(`Verifying: ${filename}`);

  try {
    const db = new Database(fullPath, { readonly: true });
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
      console.log(`  File size: ${(stat.size / 1024).toFixed(1)} KB`);
      console.log(`  Last modified: ${stat.mtime.toISOString()}`);

      return true;
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`  ✗ Failed to open backup: ${(err as Error).message}`);
    return false;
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

  // 1. Verify backup exists and is valid
  if (!existsSync(backupPath)) {
    console.error(`Backup file not found: ${backupPath}`);
    return false;
  }

  console.log(`\nRestore plan:`);
  console.log(`  Backup: ${filename}`);
  console.log(`  Target: ${dbPath}`);
  console.log('');

  // 2. Verify backup integrity
  console.log('Step 1: Verifying backup integrity...');
  try {
    const db = new Database(backupPath, { readonly: true });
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
      const timestamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
      const safetyFilename = `sams-pre-restore-${timestamp}.db`;
      const safetyPath = join(backupDir, safetyFilename);

      // Use VACUUM INTO for WAL-safe copy
      const srcDb = new Database(dbPath);
      // CP-027 audit F6: Load sqlite-vec for vec0-enabled DBs
      try {
        const sqliteVec = require('sqlite-vec');
        srcDb.loadExtension(sqliteVec.getLoadablePath());
      } catch { /* vec0 may not be in use */ }
      try {
        const escapedPath = safetyPath.replace(/'/g, "''");
        srcDb.exec(`VACUUM INTO '${escapedPath}'`);
        console.log(`  ✓ Safety copy created: ${safetyFilename}`);
      } finally {
        srcDb.close();
      }
    } catch (err) {
      console.error(`  ⚠ Safety copy failed: ${(err as Error).message}`);
      console.error('  Use --no-safety-copy to skip (not recommended)');
      return false;
    }
  } else if (noSafetyCopy) {
    console.log('Step 3: Skipping safety copy (--no-safety-copy)');
  }

  // 5. Atomic replacement: copy → .tmp → rename
  console.log('Step 4: Restoring database...');
  const tmpPath = `${dbPath}.restore-tmp`;
  try {
    // Copy backup to temp location
    copyFileSync(backupPath, tmpPath);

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
  console.log('  • State entry embeddings will be regenerated');
  console.log('  • State entry keyword search (FTS5) works immediately');

  return true;
}

// ─── Main ───────────────────────────────────────────────────

const args = parseArgs();

if (args.help) {
  printHelp();
  process.exit(0);
}

const backupDir = resolveBackupDir(args.projectPath, args.federation);
const dbPath = resolveDbPath(args.projectPath, args.federation);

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
