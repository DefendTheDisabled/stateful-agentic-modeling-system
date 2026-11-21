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
 *   --confirm-closed     I have closed every OpenCode window that uses this database
 *                        (needed only for a database not in WAL mode)
 *   --help               Show this help
 *
 * The steps that touch the live database are in restore-steps.ts (CP-stm-092 P1).
 */

import { Database } from 'bun:sqlite';
import {
  existsSync, readdirSync, statSync, unlinkSync,
  readFileSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync, copyFileSync, constants as fsConstants,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { prepareRestore, publishRestore, reserveRestoreStage, type RestoreStage } from './restore-steps.js';
import { projectSchemaProblem, storedKind, storedStamps } from '../src/core/stamp-check.js';
import { admitDatabase } from '../src/host/v2/admission.js';
import { BACKUP_LOCATION_FILE, readBackupLocation, sortBackupNames } from '../src/lifecycle/backup.js';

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
  confirmClosed: boolean;
  /** Release item D (K-12): the folder holding this project's backups, when it is not where SAMS would look. */
  backupDir: string | null;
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
    confirmClosed: false,
    backupDir: null,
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
      case '--confirm-closed':
        result.confirmClosed = true;
        break;
      case '--backup-dir':
        result.backupDir = args[++i] ?? '';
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
  --backup <filename>  Backup file to restore (in the project's backup folder, or .sams/backups/)
  --backup-dir <folder>
                       The folder holding this project's backups, when it is not the one SAMS uses
                       (.state/backups, or this project's folder under a configured backup_path)
  --list               List available backups with metadata
  --verify <filename>  Verify backup integrity without restoring
  --no-safety-copy     Skip creating pre-restore safety copy (not recommended)
  --confirm-closed     I have closed every OpenCode window that uses this database.
                       Needed only for a database not in WAL mode (SAMS always uses
                       WAL), where the script cannot see a window left open but idle.
  --help               Show this help

Before restoring, close every OpenCode window that uses the database, and start none
until the restore finishes. For --federation that is every window in every project
of the workspace.

Examples:
  bun run sams/scripts/restore-backup.ts --list
  bun run sams/scripts/restore-backup.ts --backup sams-backup-20260418T153012345Z-s142-k3x9qa.db.br
  bun run sams/scripts/restore-backup.ts --verify sams-backup-20260418T153012345Z-s142-k3x9qa.db.br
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

/**
 * The folder SAMS writes this project's backups to (release item D, design review K-12): `--backup-dir` when given;
 * else the folder SAMS recorded in `.state/backup-location.json` when it last made a backup (it records it every
 * time, so a configured `backup_path` and this project's subfolder under it are found without reading the
 * configuration again, and without the database); else `<project>/.state/backups`.
 */
function resolveBackupDir(projectPath: string, explicit: string | null): { dir: string; note: string } {
  if (explicit) return { dir: resolve(explicit), note: 'from --backup-dir' };
  const recorded = readBackupLocation(projectPath);
  if (recorded?.current) {
    return { dir: recorded.folder, note: `recorded in .state/${BACKUP_LOCATION_FILE} by SAMS's last backup; if `
      + 'backup_path changed since, older backups are in the earlier folder (pass --backup-dir)' };
  }
  const fallback = join(projectPath, '.state', 'backups');
  if (recorded) {
    // A copied or moved project brought this record along (review R2-03): its folder may hold another project's
    // backups, so it is named, never used unasked.
    return { dir: fallback, note: `the project's own backup folder. .state/${BACKUP_LOCATION_FILE} names `
      + `${recorded.folder}, written for ${recorded.writtenFor}, not this folder; to use it, pass --backup-dir` };
  }
  return { dir: fallback, note: "the project's own backup folder; if SAMS was set to back up elsewhere, pass --backup-dir" };
}

/**
 * Why a raw backup is not a standalone file this script can check and install as it is, or null (review round 4,
 * R4-03): a `-wal` (committed changes outside the main file) or a `-journal` (a rollback journal: without it the main
 * file can hold an unfinished transaction's pages, which can still pass an integrity check) beside it, or a sidecar
 * whose presence cannot be told. SAMS's own backups never have either; a `.db.br` is self-contained. `--verify` and
 * `--backup` apply this one rule.
 */
function rawSourceProblem(backupPath: string): string | null {
  if (backupPath.endsWith('.br')) return null;
  for (const suffix of ['-wal', '-journal'] as const) {
    try {
      // An empty one holds nothing (opening a WAL-mode file read-only, as --verify does, can leave an empty -wal).
      if (statSync(backupPath + suffix).size === 0) continue;
      return `a ${suffix} file is beside it, which SAMS's own backups never have: the main file alone may lack committed `
        + `changes${suffix === '-journal' ? ' or hold an unfinished transaction' : ''} that this script would neither check `
        + 'nor copy. Open and close that database once with SQLite (which folds or rolls back the file beside it), or '
        + 'choose another backup';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return `whether a ${suffix} file is beside it cannot be told (${(err as Error).message})`;
      }
    }
  }
  return null;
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
    // A folder this invocation creates and alone uses (release item D, round 5), removed with what SQLite puts there.
    const tempDir = mkdtempSync(join(tmpdir(), 'sams-verify-'));
    const tempPath = join(tempDir, 'backup.db');
    writeFileSync(tempPath, decompressBackup(filePath), { flag: 'wx' });
    return { dbPath: tempPath, tempFile: tempDir };
  }
  return { dbPath: filePath, tempFile: null };
}

/** A .db.br backup's database bytes; the one decompression in this script, with its guard. */
function decompressBackup(filePath: string): Buffer {
  // Decoder options only. BROTLI_PARAM_* (e.g. SIZE_HINT) are encoder parameters; passed to
  // the decoder they make Bun fail initialization, which rejected every .db.br backup.
  return zlib.brotliDecompressSync(readFileSync(filePath), {
    maxOutputLength: 500 * 1024 * 1024, // 500MB decompression bomb guard
  });
}

// ─── List Backups ───────────────────────────────────────────

function listBackups(backupDir: string, federation: boolean): void {
  if (!existsSync(backupDir)) {
    console.log('No backup directory found.');
    return;
  }

  // Project backups: the periodic ones and those taken before a migration (sams-premigration-<time>-v<from>-v<to>).
  const prefixes = federation ? ['federation-backup-'] : ['sams-backup-', 'sams-premigration-'];
  const names = readdirSync(backupDir)
    .filter(f => prefixes.some(prefix => f.startsWith(prefix)) && (f.endsWith('.db.br') || f.endsWith('.db')));
  // Oldest first, by when each was made (K-01): a project's names do not sort that way as text. Names this build
  // cannot date follow, by name.
  const dated = federation ? [] : sortBackupNames(names);
  const files = [...dated, ...names.filter(name => !dated.includes(name)).sort()];

  if (files.length === 0) {
    console.log('No backup files found.');
    return;
  }

  console.log(`\nAvailable backups (${files.length} files):`);
  console.log('─'.repeat(88));
  console.log(`${'Filename'.padEnd(56)} ${'Format'.padStart(8)} ${'Size'.padStart(10)} ${'Modified'.padStart(12)}`);
  console.log('─'.repeat(88));

  for (const file of files) {
    const fullPath = join(backupDir, file);
    try {
      const stat = statSync(fullPath);
      const sizeKB = (stat.size / 1024).toFixed(1) + ' KB';
      const modified = stat.mtime.toISOString().slice(0, 10);
      const format = file.endsWith('.db.br') ? '[brotli]' : '[raw]';
      console.log(`${file.padEnd(56)} ${format.padStart(8)} ${sizeKB.padStart(10)} ${modified.padStart(12)}`);
    } catch {
      console.log(`${file.padEnd(56)} ${'[error]'.padStart(8)} ${'N/A'.padStart(10)} ${'N/A'.padStart(12)}`);
    }
  }

  console.log('─'.repeat(88));
}

// ─── Schema Check ───────────────────────────────────────────

/**
 * Whether this SAMS build can open the backup once restored (release item D): a project backup's migration stamps
 * must be an unbroken run of this build's manifest from version 1, names included. An older run is fine (SAMS backs
 * it up and migrates it at its next start); a newer, foreign or skipped stamp would leave SAMS refusing the restored
 * database, after the live one was already replaced. A federation database carries no stamps, as SAMS admits it.
 * Returns null when the backup fits, or the problem.
 */
function schemaProblem(db: Database, path: string, federation: boolean): { problem: string | null; version: string } {
  // A project backup: the rule the pre-migration backup approves its copy by (core/stamp-check.ts), so no backup SAMS
  // approved is refused here. The right kind first (review D-06), then stamps: none (not one SAMS made), or not an
  // unbroken run of this build's manifest from 1 (newer, foreign, skipped).
  if (!federation) {
    const { problem, version } = projectSchemaProblem(db);
    return { problem, version };
  }
  // A federation backup: then startup admission's own check of a federation database (host/v2/admission.ts; review
  // round 3), so a federation a restore accepts is one SAMS then opens.
  const kind = storedKind(db);
  if (kind !== 'federation') {
    return { problem: `this is not a SAMS federation database (${kind === 'other' ? 'it has neither kind\'s tables' : 'it is a project database'})`,
      version: 'N/A' };
  }
  const stamps = storedStamps(db);
  if (stamps.length) return { problem: `a federation database carries no migration stamps, and this one has ${stamps.length}`, version: 'N/A' };
  try { admitDatabase(path, true); } catch (err) {
    return { problem: 'its tables, columns or indexes are not the ones this SAMS build makes, so SAMS would refuse it at '
      + `startup (${(err as Error).message})`, version: 'N/A' };
  }
  return { problem: null, version: 'none (federation)' };
}

// ─── Verify Backup ──────────────────────────────────────────

function verifyBackup(backupDir: string, filename: string, federation: boolean): boolean {
  const fullPath = join(backupDir, filename);
  if (!existsSync(fullPath)) {
    console.error(`Backup file not found: ${fullPath}`);
    return false;
  }

  console.log(`Verifying: ${filename}`);
  const raw = rawSourceProblem(fullPath);
  if (raw) {
    console.error(`  ✗ Not a standalone backup: ${raw}. A restore refuses it too.`);
    return false;
  }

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

      const schema = schemaProblem(db, dbPath, federation);
      console.log(`  Schema version: ${schema.version}`);
      if (schema.problem) {
        console.error(`  ✗ This SAMS build could not open this backup once restored: ${schema.problem}`);
        return false;
      }
      console.log('  ✓ Schema fits this SAMS build');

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
      try { rmSync(decompTempFile, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// ─── Restore Backup ─────────────────────────────────────────

function restoreBackup(
  dbPath: string,
  backupDir: string,
  filename: string,
  options: { noSafetyCopy: boolean; confirmClosed: boolean; federation: boolean },
): boolean {
  const backupPath = join(backupDir, filename);

  // 1. Verify backup exists
  if (!existsSync(backupPath)) {
    console.error(`Backup file not found: ${backupPath}`);
    return false;
  }

  // SAMS's backups are closed single files. One with a write-ahead log or a rollback journal beside it may hold
  // changes, or an unfinished transaction, this script would not check (review D-06, R4-03); --verify says the same.
  const raw = rawSourceProblem(backupPath);
  if (raw) {
    console.error(`Refused: ${backupPath} is not a standalone backup: ${raw}. Nothing was changed.`);
    return false;
  }

  console.log(`\nRestore plan:`);
  console.log(`  Backup: ${filename}`);
  console.log(`  Target: ${dbPath}`);
  if (filename.endsWith('.db.br')) {
    console.log('  Format: Brotli compressed');
  }
  console.log('');

  // Release item D (review rounds 3 and 4): this restore first reserves its own working folder beside the live
  // database (restore-steps.ts reserveRestoreStage), so no other restore of this database runs meanwhile, and stages
  // the selected backup's exact bytes (decompressed, for a .db.br) there. That staged file is what is checked and
  // what is installed, by one rename; nothing else writes or removes it. Whatever happens to the selected backup
  // meanwhile (a safety copy, another process) cannot change what is installed.
  let stage: RestoreStage;
  try { stage = reserveRestoreStage(dbPath); } catch (err) {
    console.error(`  ✗ Refused: ${(err as Error).message}`);
    return false;
  }
  const sourcePath = stage.path;

  try {
    console.log(filename.endsWith('.db.br') ? 'Step 0: Decompressing the backup beside the database...'
      : 'Step 0: Copying the backup beside the database...');
    try {
      stageBackup(backupPath, sourcePath);
      console.log(`  ✓ Staged in ${basename(stage.dir)}`);
    } catch (err) {
      console.error(`  ✗ Could not stage the backup: ${(err as Error).message}. Nothing was changed.`);
      return false;
    }

    // 2. Verify the staged backup: integrity, then whether this build can open it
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
        // Before anything touches the live database: a backup this build cannot open is refused here, not after
        // the live database has been replaced.
        const schema = schemaProblem(db, sourcePath, options.federation);
        if (schema.problem) {
          console.error(`  ✗ Refused: this SAMS build could not open this backup once restored: ${schema.problem}. `
            + 'Nothing was changed. Restore it with the SAMS build that made it, or choose another backup.');
          return false;
        }
        console.log(`  ✓ Schema fits this SAMS build (version ${schema.version})`);
      } finally {
        db.close();
      }
    } catch (err) {
      console.error(`  ✗ Cannot open backup: ${(err as Error).message}`);
      return false;
    }

    // 3-7. Gate, safety copy, fold and sidecar disposal, one rename, sidecar and integrity checks
    // (CP-stm-092 P1; restore-steps.ts).
    const prepared = prepareRestore({
      dbPath, sourcePath, stage, backupDir, federation: options.federation,
      noSafetyCopy: options.noSafetyCopy, confirmClosed: options.confirmClosed,
    });
    if (prepared === null || !publishRestore(prepared)) return false;

    // A diagnostic, not the protection (that is the reserved stage above): the installed file is the kind and
    // schema that were checked.
    try {
      const installedDb = new Database(dbPath, { readonly: true });
      try {
        const schema = schemaProblem(installedDb, dbPath, options.federation);
        if (schema.problem) {
          console.error(`  ✗ The installed database is not the checked backup (${schema.problem}). Restore again with every window closed.`);
          return false;
        }
      } finally { installedDb.close(); }
    } catch (err) {
      console.error(`  ✗ Cannot check the installed database: ${(err as Error).message}`);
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
    // This restore's own folder and what it put there; an installed copy was renamed into place already.
    stage.release();
  }
}

/**
 * Write the backup's exact bytes at `staged` (in this restore's own folder), create-only, and flush them: a raw backup
 * copied, a .db.br decompressed (with the 500 MB decompression guard).
 */
function stageBackup(backupPath: string, staged: string): void {
  if (backupPath.endsWith('.db.br')) {
    const bytes = decompressBackup(backupPath);
    const fd = openSync(staged, 'wx');
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return;
  }
  copyFileSync(backupPath, staged, fsConstants.COPYFILE_EXCL);
  const fd = openSync(staged, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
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
if (args.backupDir !== null && (args.federation || args.backupDir.length === 0)) {
  fail(args.federation ? '--backup-dir is not valid with --federation.' : '--backup-dir needs a folder.');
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
} else {
  const resolved = resolveBackupDir(args.projectPath, args.backupDir);
  backupDir = resolved.dir;
  console.log(`Backup folder: ${backupDir} (${resolved.note})`);
  dbPath = resolveDbPath(args.projectPath);
}

if (args.list) {
  listBackups(backupDir, args.federation);
  process.exit(0);
}

if (args.verifyFilename) {
  const ok = verifyBackup(backupDir, args.verifyFilename, args.federation);
  process.exit(ok ? 0 : 1);
}

if (args.backupFilename) {
  const ok = restoreBackup(dbPath, backupDir, args.backupFilename, {
    noSafetyCopy: args.noSafetyCopy, confirmClosed: args.confirmClosed, federation: args.federation,
  });
  process.exit(ok ? 0 : 1);
}

// No action specified
printHelp();
process.exit(1);
