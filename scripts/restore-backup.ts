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
  existsSync, readdirSync, statSync, lstatSync, realpathSync,
  readFileSync, writeFileSync, openSync, writeSync, closeSync, fstatSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { bindFolder, prepareRestore, publishRestore, reserveRestoreStage, type BoundFolder, type RestoreStage } from './restore-steps.js';
import { projectSchemaProblem, storedKind, storedStamps } from '../src/core/stamp-check.js';
import { admitDatabase } from '../src/host/v2/admission.js';
import { canonicalStoragePath } from '../src/host/v2/project-roots.js';
import {
  BACKUP_LOCATION_FILE, PREMIGRATION_BACKUP_PREFIX, premigrationApprovalFor, projectIdentityOf, readBackupLocation,
  recoveryIdentity, sha256OfDescriptor, sha256OfFile, sortBackupNames, type PremigrationApproval, type RecoveryIdentity,
} from '../src/lifecycle/backup.js';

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

A backup SAMS took before an upgrade (sams-premigration-...) is listed, verified and
restored only with the .approval.json SAMS wrote beside it, only for the project it was
taken of (by project UUID), and only if its bytes are the ones SAMS approved. When you
move such a backup, move its .approval.json with it and keep both file names. The
folder SAMS recorded for this project's backups is not followed once it leads somewhere
else than where SAMS wrote them; pass --backup-dir then. --list reads names and
approvals only; --verify reads the bytes.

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

/** A restore's reservation of its target, held from before the restore is decided (round 10); released on every exit. */
let heldStage: RestoreStage | null = null;

function fail(message: string): never {
  console.error(message);
  heldStage?.release();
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
function resolveBackupDir(projectPath: string, explicit: string | null, identity: RecoveryIdentity):
  { dir: string; note: string } {
  if (explicit) return { dir: resolve(explicit), note: 'from --backup-dir' };
  // Round 10 (review R9 SHOULD): the record as the identity decision read it, not a second reading.
  const recorded = identity.recorded;
  if (recorded?.current) {
    // Round 9 (review R8-01): the recorded folder is this project's only when the record names the project being
    // restored (backup.ts recoveryIdentity). When the live database is another project, or one without a UUID, the
    // record's folder is not used, and nothing is guessed in its place.
    if (identity.conflict) {
      fail(`Refused: ${identity.conflict}. The database was replaced, or the record came with another project, since `
        + 'SAMS wrote it, so this script does not choose between them. To restore the live database\'s own project, pass '
        + "--backup-dir <folder> naming that project's backup folder. To restore the recorded project, first move the "
        + 'live database (with any -wal and -shm beside it) out of .state; the record then identifies the project.');
    }
    if (!recorded.projectUuid || recorded.projectUuid !== identity.uuid) {
      return { dir: join(projectPath, '.state', 'backups'), note: `the project's own backup folder. .state/`
        + `${BACKUP_LOCATION_FILE} names ${recorded.folder} without naming this project; to use it, pass --backup-dir` };
    }
    // Round 8 (review R7-01): the recorded folder is used only while it still leads where SAMS wrote the backups. One
    // moved or re-pointed since (a junction changed to another project's folder) is not followed, and nothing else is
    // guessed in its place: the user names the folder.
    if (recorded.resolved) {
      let now: string | null = null;
      try { now = canonicalStoragePath(recorded.folder); } catch { /* reported below */ }
      if (now !== recorded.resolved) {
        fail(`SAMS recorded this project's backup folder as ${recorded.folder} (in .state/${BACKUP_LOCATION_FILE}). `
          + `When SAMS wrote the backups it led to ${recorded.resolved}; it now leads to `
          + `${now ?? 'a place that cannot be resolved'}. It was moved or re-pointed since, so this script does not `
          + "follow it. Pass --backup-dir <folder> naming the folder that holds this project's backups.");
      }
    }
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

// ─── Pre-migration backup approval (release item D, round 6, review R5-01) ───

/** A backup SAMS took before an upgrade: offered and installed only with its approval (backup.ts). */
function isPremigrationBackup(filename: string): boolean {
  return basename(filename).startsWith(PREMIGRATION_BACKUP_PREFIX);
}

/**
 * The project being restored (rounds 8 and 9, reviews R7-01, R8-01, R8-02): decided once, before anything else, by
 * backup.ts recoveryIdentity, the one resolver (a readable live database governs; SAMS's record of this project only
 * when no database is at the path at all, round 10; a database without an identity, or one that cannot be read, has
 * none; a disagreement is refused; no positive identity matches nothing). Set in main, below, after a restore has
 * reserved its target; federation operations never consult it.
 */
let identity: RecoveryIdentity = { uuid: null, basis: 'not determined', conflict: null, live: { state: 'absent' }, recorded: null };

/**
 * Round 10 (review R9-02): the live database, as the gate connection that will be copied, folded and replaced reads it,
 * is still the one this restore's identity was read from: the same project UUID (or still none). A database put there
 * after that decision is refused, never restored over.
 */
function gateProjectProblem(gate: Database): string | null {
  let now: string | null = null;
  try { now = projectIdentityOf(gate); } catch { /* no project_meta: no identity */ }
  const then = identity.live.state === 'readable' ? identity.live.uuid : null;
  if (now === then) return null;
  const name = (uuid: string | null) => uuid === null ? 'a database without a project UUID' : `project ${uuid}`;
  return `the live database is now ${name(now)}, not ${name(then)} as it was when this restore was decided`;
}

/**
 * The approval a pre-migration backup must have to be listed, verified or restored, or why it has none: backup.ts's
 * one eligibility test (round 7), for this project's identity. The bytes are checked against it where they are used:
 * what --backup stages, what --verify reads, including the project UUID inside them.
 */
function premigrationApproval(backupPath: string): ReturnType<typeof premigrationApprovalFor> {
  return premigrationApprovalFor(backupPath, identity.uuid);
}

/**
 * Whether the database image read or staged is of the project being restored: its own project UUID, read by the same
 * reader (backup.ts projectIdentityOf), positive and equal to the identity the approval was matched against.
 */
function imageProjectProblem(db: Database): string | null {
  let uuid: string | null = null;
  try { uuid = projectIdentityOf(db); } catch { /* no project_meta: no identity */ }
  return uuid !== null && uuid === identity.uuid ? null
    : `the database inside it is of ${uuid === null ? 'a project without a project UUID' : `project ${uuid}`}, not of `
      + `this one (${identity.uuid ?? 'none identified'})`;
}

/** The refusal for a pre-migration backup without a usable approval, with the deliberate way past it. */
function unapprovedMessage(filename: string, problem: string): string {
  return `${filename} is not a pre-migration backup SAMS approved for this project: ${problem}. SAMS installs only the exact bytes it `
    + 'checked before an upgrade. If you are sure this file is the copy you want, copy it to a name that does not start '
    + `with ${PREMIGRATION_BACKUP_PREFIX} and restore that copy; it is then checked as any other backup file is`;
}

/** Whether the bytes staged have the approved image's digest (read through the stage's own checked descriptor). */
function stagedMatches(stage: RestoreStage, approval: PremigrationApproval): string | null {
  return digestMatches(stage.use('r', sha256OfDescriptor).sha256, approval);
}

/** Whether the bytes --verify decompressed (into its own temporary folder) have the approved image's digest. */
function fileMatches(path: string, approval: PremigrationApproval): string | null {
  return digestMatches(sha256OfFile(path).sha256, approval);
}

function digestMatches(sha256: string, approval: PremigrationApproval): string | null {
  return sha256 === approval.content_sha256 ? null
    : 'its bytes are not the ones SAMS approved (the file was changed or replaced after SAMS checked it)';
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
    const made = lstatSync(tempDir, { bigint: true });
    tempFolders.set(tempDir, { dev: made.dev, ino: made.ino });
    const tempPath = join(tempDir, 'backup.db');
    writeFileSync(tempPath, decompressBackup(filePath), { flag: 'wx' });
    return { dbPath: tempPath, tempFile: tempDir };
  }
  return { dbPath: filePath, tempFile: null };
}

/** The temporary folders this invocation made, by identity (round 11): only those are removed. */
const tempFolders = new Map<string, { dev: bigint; ino: bigint }>();

function sameTempFolder(dir: string): boolean {
  const made = tempFolders.get(dir);
  if (!made) return false;
  try {
    const now = lstatSync(dir, { bigint: true });
    return now.isDirectory() && now.dev === made.dev && now.ino === made.ino;
  } catch { return false; }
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
  const found = readdirSync(backupDir)
    .filter(f => prefixes.some(prefix => f.startsWith(prefix)) && (f.endsWith('.db.br') || f.endsWith('.db')));
  // Round 6 (review R5-01): a pre-migration backup is offered only with its approval (a file whose check failed, or
  // whose approval was withdrawn, never has one); the others are named below as not offered. Its bytes are checked
  // when it is verified or restored.
  const notOffered: string[] = [];
  const names = found.filter(name => {
    if (federation || !isPremigrationBackup(name)) return true;
    const approval = premigrationApproval(join(backupDir, name));
    if ('approval' in approval) return true;
    notOffered.push(`${name}: ${approval.problem}`);
    return false;
  });
  // Oldest first, by when each was made (K-01): a project's names do not sort that way as text. Names this build
  // cannot date follow, by name.
  const dated = federation ? [] : sortBackupNames(names);
  const files = [...dated, ...names.filter(name => !dated.includes(name)).sort()];
  const sayNotOffered = () => {
    if (notOffered.length === 0) return;
    console.log(`\nNot offered for restore (${notOffered.length}; SAMS did not approve them; remove them once you have looked):`);
    for (const line of notOffered) console.log(`  ${line}`);
  };

  if (files.length === 0) {
    console.log('No backup files found.');
    sayNotOffered();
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
  sayNotOffered();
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
  // Round 6 (review R5-01): a pre-migration backup needs its approval, and the bytes checked below its digest.
  let approval: PremigrationApproval | null = null;
  if (!federation && isPremigrationBackup(filename)) {
    const found = premigrationApproval(fullPath);
    if ('problem' in found) {
      console.error(`  ✗ ${unapprovedMessage(filename, found.problem)}. A restore refuses it too.`);
      return false;
    }
    approval = found.approval;
  }

  // CP-027 Rev 5: Decompress .db.br files before verification
  let decompTempFile: string | null = null;
  // A raw pre-migration backup is checked in place, through a descriptor held from before SQLite reads it until after:
  // its digest before and after, and its name still naming that file (no copy of a large file into the temp folder).
  let heldRaw: { fd: number; ino: bigint; dev: bigint } | null = null;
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
      if (approval) {
        const problem = fileMatches(dbPath, approval);
        if (problem) { console.error(`  ✗ Refused: ${problem}. A restore refuses it too.`); return false; }
        console.log('  ✓ Bytes are the ones SAMS approved');
      }
    } else if (approval) {
      const fd = openSync(fullPath, 'r');
      const s = fstatSync(fd, { bigint: true });
      heldRaw = { fd, ino: s.ino, dev: s.dev };
      if (sha256OfDescriptor(fd).sha256 !== approval.content_sha256) {
        console.error('  ✗ Refused: its bytes are not the ones SAMS approved (the file was changed or replaced after '
          + 'SAMS checked it). A restore refuses it too.');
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
      if (approval) {
        const problem = imageProjectProblem(db);
        if (problem) { console.error(`  ✗ Refused: ${problem}. A restore refuses it too.`); return false; }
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
    } finally {
      db.close();
    }
    if (heldRaw && approval) {
      // What SQLite read was the held file, unchanged: same name, same file, same digest after as before.
      let named;
      try { named = statSync(fullPath, { bigint: true }); } catch { named = null; }
      if (!named || named.ino !== heldRaw.ino || named.dev !== heldRaw.dev
        || sha256OfDescriptor(heldRaw.fd).sha256 !== approval.content_sha256) {
        console.error('  ✗ Refused: the file changed while it was being verified. A restore refuses it too.');
        return false;
      }
      console.log('  ✓ Bytes are the ones SAMS approved');
    }
    return true;
  } catch (err) {
    console.error(`  ✗ Failed to open backup: ${(err as Error).message}`);
    return false;
  } finally {
    if (heldRaw) { try { closeSync(heldRaw.fd); } catch { /* ignore */ } }
    if (decompTempFile) {
      // Round 11: removed only while the name still leads to the folder this invocation created (never through a
      // link put in its place).
      if (sameTempFolder(decompTempFile)) {
        try { rmSync(decompTempFile, { recursive: true, force: true }); } catch { /* ignore */ }
      } else {
        console.warn(`  ⚠ ${decompTempFile} is no longer the temporary folder this check made; it was left as it is.`);
      }
    }
  }
}

// ─── Restore Backup ─────────────────────────────────────────

interface RestoreOptions {
  noSafetyCopy: boolean;
  confirmClosed: boolean;
  federation: boolean;
  /** Round 11 (review R10-02): the backup folder as bound when it was chosen; the safety copy is written there. */
  backupFolder: BoundFolder | string;
}

function restoreBackup(
  dbPath: string,
  backupDir: string,
  filename: string,
  stage: RestoreStage,
  options: RestoreOptions,
): boolean {
  try { return restoreReserved(dbPath, backupDir, filename, stage, options); }
  finally {
    // This restore's own folder and what it put there; an installed copy was renamed into place already.
    stage.release();
  }
}

function restoreReserved(
  dbPath: string,
  backupDir: string,
  filename: string,
  stage: RestoreStage,
  options: RestoreOptions,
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
  // Round 6 (review R5-01): a pre-migration backup is installed only with its approval, and only if the bytes staged
  // below have the approved digest (whatever happened to the file since SAMS checked it).
  let approval: PremigrationApproval | null = null;
  if (!options.federation && isPremigrationBackup(filename)) {
    const found = premigrationApproval(backupPath);
    if ('problem' in found) {
      console.error(`Refused: ${unapprovedMessage(filename, found.problem)}. Nothing was changed.`);
      return false;
    }
    approval = found.approval;
  }

  console.log(`\nRestore plan:`);
  console.log(`  Backup: ${filename}`);
  console.log(`  Target: ${dbPath}`);
  if (filename.endsWith('.db.br')) {
    console.log('  Format: Brotli compressed');
  }
  console.log('');

  // Release item D (review rounds 3, 4 and 10): this restore reserved its own working folder beside the live database
  // (restore-steps.ts reserveRestoreStage) before anything about it was decided (main, below), so no other restore of
  // this database runs meanwhile, and stages the selected backup's exact bytes (decompressed, for a .db.br) there.
  // That staged file is what is checked and what is installed, by one rename; nothing else writes or removes it.
  // Whatever happens to the selected backup meanwhile (a safety copy, another process) cannot change what is
  // installed, and it replaces only the database the reservation found (restore-steps.ts RestoreStage.problem).
  const sourcePath = stage.path;

  {
    console.log(filename.endsWith('.db.br') ? 'Step 0: Decompressing the backup beside the database...'
      : 'Step 0: Copying the backup beside the database...');
    try {
      stageBackup(backupPath, stage);
      console.log(`  ✓ Staged in ${basename(stage.dir)}`);
    } catch (err) {
      console.error(`  ✗ Could not stage the backup: ${(err as Error).message}. Nothing was changed.`);
      return false;
    }
    if (approval) {
      let problem: string | null;
      try { problem = stagedMatches(stage, approval); } catch (err) { problem = (err as Error).message; }
      if (problem) {
        console.error(`  ✗ Refused: ${filename}: ${problem}. Nothing was changed.`);
        return false;
      }
      console.log('  ✓ The staged bytes are the ones SAMS approved');
    }

    // 2. Verify the staged backup: integrity, then whether this build can open it
    console.log('Step 1: Verifying backup integrity...');
    try {
      stage.checkStaged('read'); // round 11: the staged file, in the reserved folder
      const db = new Database(sourcePath, { readonly: true });
      try {
        const check = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
        if (check?.integrity_check !== 'ok') {
          console.error(`  ✗ Backup integrity check FAILED: ${check?.integrity_check}`);
          return false;
        }
        console.log('  ✓ Backup integrity verified');
        if (approval) {
          const problem = imageProjectProblem(db);
          if (problem) {
            console.error(`  ✗ Refused: ${filename}: ${problem}. Nothing was changed.`);
            return false;
          }
        }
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
      dbPath, sourcePath, stage, backupDir, backupFolder: options.backupFolder, federation: options.federation,
      noSafetyCopy: options.noSafetyCopy, confirmClosed: options.confirmClosed,
      // Round 10 (review R9-02): the project database being replaced is the one this restore was decided for.
      ...(options.federation ? {} : { confirmGate: gateProjectProblem }),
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
  }
}

/**
 * Write the backup's exact bytes at `staged` (in this restore's own folder), create-only, and flush them: a raw backup
 * copied, a .db.br decompressed (with the 500 MB decompression guard).
 */
function stageBackup(backupPath: string, stage: RestoreStage): void {
  // Round 11 (review R10-03): written only through the stage, which checks its reserved folder just before it creates
  // the file (after the decompression, which can take a while) and keeps that file's identity.
  if (backupPath.endsWith('.db.br')) {
    const bytes = decompressBackup(backupPath);
    stage.create(fd => {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    });
    return;
  }
  stage.copyFrom(backupPath);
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
let backupFolder: BoundFolder | string = 'not chosen';

/**
 * The database a link at `path` points to, followed (round 11), or `path` itself when it is not a link. A link whose
 * target cannot be resolved is refused here, before anything is reserved.
 */
function followDatabaseLink(path: string): string {
  let link = false;
  try { link = lstatSync(path).isSymbolicLink(); } catch { return path; }
  if (!link) return path;
  let target: string;
  try { target = realpathSync.native(path); } catch (err) {
    fail(`Refused: ${path} is a link whose target cannot be resolved (${(err as Error).message}). Point it at the `
      + 'database, or replace it with the database file, then retry. Nothing was changed.');
  }
  console.log(`${path} is a link: restoring the database it points to, ${target}`);
  return target;
}
// Round 10 (review R9-02): a restore (--backup) reserves its target before anything about the target is read or
// decided, so what it decides (which project, which folder, whether the backup is this project's) is about the database
// it then replaces; restore-steps.ts confirms that again on the live connection before each change. --list and
// --verify change nothing and read a snapshot.
function reserveTarget(path: string): RestoreStage | null {
  if (!args.backupFilename || args.list || args.verifyFilename) return null;
  try { return reserveRestoreStage(path); } catch (err) {
    console.error(`  ✗ Refused: ${(err as Error).message}`);
    process.exit(1);
  }
}
if (args.federation) {
  const endpoint = resolveFederationEndpoint(args);
  backupDir = endpoint.backupDir;
  dbPath = endpoint.dbPath;
  console.log(`Federation target: ${dbPath}`);
  console.log(`Backup folder: ${backupDir}`);
  for (const name of [args.backupFilename, args.verifyFilename]) {
    if (name !== null) assertBackupFileName(name, backupDir);
  }
  heldStage = reserveTarget(dbPath);
  backupFolder = bindFolder(backupDir);
} else {
  dbPath = resolveDbPath(args.projectPath);
  // Round 11 (review R10 SHOULD on file links): SAMS treats a link at .state/sams.db as the database it points to (its
  // startup opens and binds that file); so does a restore: it reserves, checks, copies and replaces that file, and the
  // link keeps pointing at the restored database.
  dbPath = followDatabaseLink(dbPath);
  heldStage = reserveTarget(dbPath);
  // Which project this is, decided once (backup.ts recoveryIdentity), before the folder: a disagreement between the
  // live database and SAMS's record stops the default folder too. For a restore, after the reservation, and read from
  // the database it reserved.
  identity = recoveryIdentity(args.projectPath, dbPath);
  const unreserved = heldStage?.problem();
  if (unreserved) fail(`Refused: ${unreserved}. Nothing was changed.`);
  const resolved = resolveBackupDir(args.projectPath, args.backupDir, identity);
  backupDir = resolved.dir;
  console.log(`Backup folder: ${backupDir} (${resolved.note})`);
  // Round 11 (review R10-02): the folder chosen, bound now (its physical place and identity); a restore's safety copy
  // goes there, not wherever the folder's name leads later. A recorded folder was checked above to still lead where
  // SAMS wrote the backups.
  backupFolder = bindFolder(backupDir);
  console.log(identity.uuid !== null
    ? `Project: ${identity.uuid} (from ${identity.basis}); pre-migration backups of other projects are not offered`
    : `Project not identified: ${identity.basis}; no pre-migration backup is offered`);
}

if (args.list) {
  listBackups(backupDir, args.federation);
  process.exit(0);
}

if (args.verifyFilename) {
  const ok = verifyBackup(backupDir, args.verifyFilename, args.federation);
  process.exit(ok ? 0 : 1);
}

if (args.backupFilename && heldStage) {
  const ok = restoreBackup(dbPath, backupDir, args.backupFilename, heldStage, {
    noSafetyCopy: args.noSafetyCopy, confirmClosed: args.confirmClosed, federation: args.federation, backupFolder,
  });
  process.exit(ok ? 0 : 1);
}

// No action specified
printHelp();
process.exit(1);
