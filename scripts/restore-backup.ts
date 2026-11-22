#!/usr/bin/env bun
/**
 * SAMS Database Restore Script (CP-027, §9.9)
 *
 * Standalone Bun script for restoring SAMS databases from backup files.
 * Kept outside the agent tool surface — cognitive load for a rare operation.
 *
 * Usage:
 *   bun run <sams>/scripts/restore-backup.ts [options]
 *   (run from the project's folder, the default --project; <sams> is the SAMS folder)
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

import type { Database } from 'bun:sqlite';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { bindFolder, prepareRestore, publishRestore, reserveRestoreStage, type RestoreStage } from './restore-steps.js';
import { projectSchemaProblem, storedKind, storedStamps } from '../src/core/stamp-check.js';
import { admitDatabase } from '../src/host/v2/admission.js';
import { canonicalStoragePath } from '../src/host/v2/project-roots.js';
import { BoundDir, BoundFile, samePath } from '../src/core/bound-fs.js';
import {
  BACKUP_LOCATION_FILE, PREMIGRATION_BACKUP_PREFIX, premigrationApprovalFor, projectIdentityOf,
  recoveryIdentity, sha256OfDescriptor, sortBackupNames, type PremigrationApproval, type RecoveryIdentity,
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

Usage: bun run <sams>/scripts/restore-backup.ts [options]
Run it from the project's folder (the default --project); <sams> is the folder SAMS is in.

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
  --confirm-closed     I have stopped everything that can have this database open.
                       Needed only for a database not in WAL mode (SAMS always uses
                       WAL), where the script cannot see a window left open but idle.
  --help               Show this help

Before restoring, stop everything that can have the database open, and start none of it
until the restore finishes. On OpenCode v2, closing windows is not enough: the shared
service keeps the database open after its windows close, so stop the service. For
--federation that is every OpenCode using any project of the workspace.

A backup SAMS took before an upgrade (sams-premigration-...) is listed, verified and
restored only with the .approval.json SAMS wrote beside it, only for the project it was
taken of (by project UUID), and only if its bytes are the ones SAMS approved. When you
move such a backup, move its .approval.json with it and keep both file names. The
folder SAMS recorded for this project's backups is not followed once it leads somewhere
else than where SAMS wrote them; pass --backup-dir then. --list reads names and
approvals only; --verify reads the bytes.

Without --backup-dir, a restore installs only a backup whose database carries this
project's own project UUID: one without a UUID (an old backup) or of another project is
refused. Naming its folder with --backup-dir makes an ordinary backup an explicit
import, checked for integrity and schema only. A pre-migration backup named that way
still needs its approval.

Examples:
  bun run <sams>/scripts/restore-backup.ts --list
  bun run <sams>/scripts/restore-backup.ts --backup sams-backup-20260418T153012345Z-s142-k3x9qa.db.br
  bun run <sams>/scripts/restore-backup.ts --verify sams-backup-20260418T153012345Z-s142-k3x9qa.db.br
  bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --backup federation-backup-20260418.db.br
  bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --list
  bun run <sams>/scripts/restore-backup.ts --federation --federation-root /path/to/workspace --verify federation-backup-20260418.db.br

Federation restore replaces the workspace's federation database, or creates it if it is
missing (no safety copy is needed then; the workspace's .sams folder must already exist).
Stop every OpenCode that uses that workspace first.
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

/** A backup must be a plain file name inside the backup folder. */
function assertBackupFileName(name: string, backupDir: string): void {
  if (!name || name !== basename(name) || /[\\/]/.test(name) || name === '.' || name === '..') {
    fail(`Backup must be a file name inside ${backupDir}, not a path: ${name}`);
  }
}

/**
 * The folder SAMS writes this project's backups to (release item D, design review K-12): `--backup-dir` when given;
 * else the folder SAMS recorded in `.state/backup-location.json` when it last made a backup (it records it every
 * time, so a configured `backup_path` and this project's subfolder under it are found without reading the
 * configuration again, and without the database); else `<project>/.state/backups`. `recordedFolder` is set when the
 * recorded folder was chosen: its physical place is then checked, once it is bound, against where SAMS wrote it.
 */
function resolveBackupDir(projectPath: string, explicit: string | null, identity: RecoveryIdentity):
  { dir: string; note: string; recordedResolved: string | null } {
  if (explicit) return { dir: resolve(explicit), note: 'from --backup-dir', recordedResolved: null };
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
      return { dir: join(projectPath, '.state', 'backups'), recordedResolved: null, note: `the project's own backup `
        + `folder. .state/${BACKUP_LOCATION_FILE} names ${recorded.folder} without naming this project; to use it, pass --backup-dir` };
    }
    return { dir: recorded.folder, recordedResolved: recorded.resolved ?? null, note: `recorded in .state/`
      + `${BACKUP_LOCATION_FILE} by SAMS's last backup; if backup_path changed since, older backups are in the earlier `
      + 'folder (pass --backup-dir)' };
  }
  const fallback = join(projectPath, '.state', 'backups');
  if (recorded) {
    // A copied or moved project brought this record along (review R2-03): its folder may hold another project's
    // backups, so it is named, never used unasked.
    return { dir: fallback, recordedResolved: null, note: `the project's own backup folder. .state/${BACKUP_LOCATION_FILE} names `
      + `${recorded.folder}, written for ${recorded.writtenFor}, not this folder; to use it, pass --backup-dir` };
  }
  return { dir: fallback, recordedResolved: null, note: "the project's own backup folder; if SAMS was set to back up elsewhere, pass --backup-dir" };
}

/**
 * Why a raw backup is not a standalone file this script can check and install as it is, or null (review round 4,
 * R4-03): a `-wal` (committed changes outside the main file) or a `-journal` (a rollback journal: without it the main
 * file can hold an unfinished transaction's pages, which can still pass an integrity check) beside it, or a sidecar
 * whose presence cannot be told. SAMS's own backups never have either; a `.db.br` is self-contained. `--verify` and
 * `--backup` apply this one rule. Round 12: read in the backup folder as bound.
 */
function rawSourceProblem(folder: BoundDir, filename: string): string | null {
  if (filename.endsWith('.br')) return null;
  for (const suffix of ['-wal', '-journal'] as const) {
    let entry;
    try { entry = folder.entry(filename + suffix); } catch (err) {
      return `whether a ${suffix} file is beside it cannot be told (${(err as Error).message})`;
    }
    // An empty one holds nothing (opening a WAL-mode file read-only, as --verify does, can leave an empty -wal).
    if (entry === null || entry.size === 0) continue;
    return `a ${suffix} file is beside it, which SAMS's own backups never have: the main file alone may lack committed `
      + `changes${suffix === '-journal' ? ' or hold an unfinished transaction' : ''} that this script would neither check `
      + 'nor copy. Open and close that database once with SQLite (which folds or rolls back the file beside it), or '
      + 'choose another backup';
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
 * one eligibility test (round 7), for this project's identity, read in the backup folder as bound (round 12). The
 * bytes are checked against it where they are used: what --backup stages, what --verify reads, including the project
 * UUID inside them.
 */
function premigrationApproval(folder: BoundDir, filename: string): ReturnType<typeof premigrationApprovalFor> {
  return premigrationApprovalFor(join(folder.path, filename), identity.uuid, folder);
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

/**
 * Round 13 (review R12-01): in a default restore (the backup folder chosen by this script, not named with --backup-dir)
 * every backup, not only a pre-migration one, is installed only if the database inside it, as checked, carries this
 * project's own positive project UUID. One without a UUID (an old backup), of another project, or for a project whose
 * identity cannot be read, is refused, with the deliberate way past it: naming its folder with --backup-dir, an explicit
 * import checked for integrity and schema only. Returns null when it is this project's, else why not.
 */
function defaultOwnershipProblem(db: Database): string | null {
  let uuid: string | null = null;
  try { uuid = projectIdentityOf(db); } catch { /* no project_meta: no identity */ }
  if (identity.uuid === null) {
    // A database at the path that cannot be read, or has no project UUID: moved aside, SAMS's record of this project
    // (if a backup since this release wrote one) then identifies it.
    const aside = identity.live.state === 'absent' ? ''
      : ' (with every window closed, moving that database, with its -wal, -shm and -journal files, out of .state lets SAMS\'s '
        + 'record of this project identify it, if a backup recorded it)';
    return `SAMS cannot tell which project this restore is for (${identity.basis}), so it cannot show that this backup is `
      + `this project's${aside}`;
  }
  if (uuid === null) return "the database inside it has no project UUID, so SAMS cannot show that it is this project's backup";
  if (uuid !== identity.uuid) return `the database inside it is of project ${uuid}, not of this one (${identity.uuid})`;
  return null;
}

/** The refusal of a default restore's backup that cannot be shown to be this project's, with the deliberate way past it. */
function notShownOwnMessage(filename: string, problem: string): string {
  return `${filename}: ${problem}. A default restore installs only a backup it can show is this project's. If you are `
    + 'sure this file is the copy you want, name its folder with --backup-dir <folder>: an explicit import, checked for '
    + 'integrity and schema only';
}

/**
 * An explicit import's note: whose database the image is, when it is not shown to be this project's. `doing` is what
 * the command does with it (round 14, review R13-S2: `--verify` says "verifying").
 */
function importNote(db: Database, doing: 'verifying' | 'restoring'): string | null {
  const problem = defaultOwnershipProblem(db);
  return problem === null ? null : `  Note: an explicit import (--backup-dir): ${problem}; ${doing} it as named`;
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

function digestMatches(sha256: string, approval: PremigrationApproval): string | null {
  return sha256 === approval.content_sha256 ? null
    : 'its bytes are not the ones SAMS approved (the file was changed or replaced after SAMS checked it)';
}

// ─── Brotli Decompression Helper ────────────────────────────

/** A .db.br backup's database bytes, read through its bound file; the one decompression in this script, with its guard. */
function decompressBackup(file: BoundFile): Buffer {
  // Decoder options only. BROTLI_PARAM_* (e.g. SIZE_HINT) are encoder parameters; passed to
  // the decoder they make Bun fail initialization, which rejected every .db.br backup.
  return zlib.brotliDecompressSync(file.read(), {
    maxOutputLength: 500 * 1024 * 1024, // 500MB decompression bomb guard
  });
}

/**
 * A folder of its own in the system's temporary folder for --verify's decompressed copy (release item D, rounds 5, 11
 * and 12): bound when made; the copy is created there create-only after the decompression, through that binding, and
 * removal takes only the files this check put there (the copy and SQLite's own files beside it), then the empty folder.
 * Anything else found there is left, and said.
 */
interface VerifyTemp { folder: BoundDir; file: BoundFile; cleanup(): void }

function decompressToTemp(image: BoundFile): VerifyTemp {
  const bytes = decompressBackup(image);
  const folder = BoundDir.temp('sams-verify-');
  let file: BoundFile;
  try { file = folder.create('backup.db', bytes); } catch (err) { folder.removeDir(folder); throw err; }
  return {
    folder, file,
    cleanup(): void {
      try {
        folder.unlinkIfPresent(file);
        for (const suffix of ['-wal', '-shm', '-journal']) {
          const side = folder.fileIfPresent('backup.db' + suffix);
          if (side) folder.unlink(side);
        }
      } catch { /* reported below */ }
      if (!folder.removeDir(folder)) {
        console.warn(`  ⚠ ${folder.real} is no longer the temporary folder this check made, or holds other files; it was left as it is.`);
      }
    },
  };
}

// ─── List Backups ───────────────────────────────────────────

function listBackups(folder: BoundDir | null, federation: boolean): void {
  if (!folder) {
    console.log('No backup directory found.');
    return;
  }

  // Project backups: the periodic ones and those taken before a migration (sams-premigration-<time>-v<from>-v<to>).
  // Round 12: listed, and their approvals and sizes read, in the folder as bound when it was chosen.
  const prefixes = federation ? ['federation-backup-'] : ['sams-backup-', 'sams-premigration-'];
  const found = folder.list()
    .filter(f => prefixes.some(prefix => f.startsWith(prefix)) && (f.endsWith('.db.br') || f.endsWith('.db')));
  // Round 6 (review R5-01): a pre-migration backup is offered only with its approval (a file whose check failed, or
  // whose approval was withdrawn, never has one); the others are named below as not offered. Its bytes are checked
  // when it is verified or restored.
  const notOffered: string[] = [];
  const names = found.filter(name => {
    if (federation || !isPremigrationBackup(name)) return true;
    const approval = premigrationApproval(folder, name);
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
    try {
      const entry = folder.entry(file);
      if (!entry) throw new Error('gone');
      const sizeKB = (entry.size / 1024).toFixed(1) + ' KB';
      const modified = new Date(entry.mtimeMs).toISOString().slice(0, 10);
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

/** Round 12: the selected file, bound in the backup folder as bound (or why there is none). */
function selectImage(folder: BoundDir | null, filename: string): BoundFile | string {
  if (!folder) return `Backup file not found: ${filename} (no backup folder)`;
  try {
    const file = folder.fileIfPresent(filename);
    return file ?? `Backup file not found: ${folder.at(filename)}`;
  } catch (err) {
    return `Backup file cannot be used: ${(err as Error).message}`;
  }
}

function verifyBackup(folder: BoundDir | null, filename: string, federation: boolean, explicit: boolean): boolean {
  const image = selectImage(folder, filename);
  if (typeof image === 'string') {
    console.error(image);
    return false;
  }
  const archive = folder!;

  console.log(`Verifying: ${filename}`);
  const raw = rawSourceProblem(archive, filename);
  if (raw) {
    console.error(`  ✗ Not a standalone backup: ${raw}. A restore refuses it too.`);
    return false;
  }
  // Round 6 (review R5-01): a pre-migration backup needs its approval, and the bytes checked below its digest.
  let approval: PremigrationApproval | null = null;
  if (!federation && isPremigrationBackup(filename)) {
    const found = premigrationApproval(archive, filename);
    if ('problem' in found) {
      console.error(`  ✗ ${unapprovedMessage(filename, found.problem)}. A restore refuses it too.`);
      return false;
    }
    approval = found.approval;
  }

  // CP-027 Rev 5: Decompress .db.br files before verification
  let temp: VerifyTemp | null = null;
  // A raw pre-migration backup is checked in place, through a descriptor held from before SQLite reads it until after:
  // its digest before and after, and its name still naming that file (no copy of a large file into the temp folder).
  let held: ReturnType<BoundFile['hold']> | null = null;
  try {
    let db: Database;
    let dbPath: string;
    if (filename.endsWith('.db.br')) {
      try {
        temp = decompressToTemp(image);
        console.log('  Decompressed .db.br for verification');
      } catch (err) {
        console.error(`  ✗ Decompression failed: ${(err as Error).message}`);
        return false;
      }
      if (approval) {
        const problem = digestMatches(temp.file.hash().sha256, approval);
        if (problem) { console.error(`  ✗ Refused: ${problem}. A restore refuses it too.`); return false; }
        console.log('  ✓ Bytes are the ones SAMS approved');
      }
      dbPath = temp.file.path;
      db = temp.folder.openDatabase('backup.db', { kind: 'sqlite-read' }, temp.file);
    } else {
      if (approval) {
        held = image.hold();
        if (held.hash().sha256 !== approval.content_sha256) {
          console.error('  ✗ Refused: its bytes are not the ones SAMS approved (the file was changed or replaced after '
            + 'SAMS checked it). A restore refuses it too.');
          return false;
        }
      }
      dbPath = image.path;
      db = archive.openDatabase(filename, { kind: 'sqlite-read' }, image);
    }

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
      if (!approval && !federation) {
        // Round 13 (review R12-01): the rule a restore applies, said here too.
        if (explicit) {
          const note = importNote(db, 'verifying');
          if (note) console.log(note);
        } else {
          const problem = defaultOwnershipProblem(db);
          if (problem) { console.error(`  ✗ Refused: ${notShownOwnMessage(filename, problem)}. A restore refuses it too.`); return false; }
          console.log("  ✓ The database inside it is this project's");
        }
      }

      const entry = archive.entry(filename);
      const format = filename.endsWith('.db.br') ? 'Brotli compressed' : 'uncompressed';
      if (entry) {
        console.log(`  File size: ${(entry.size / 1024).toFixed(1)} KB (${format})`);
        console.log(`  Last modified: ${new Date(entry.mtimeMs).toISOString()}`);
      }
    } finally {
      db.close();
    }
    if (held && approval) {
      // What SQLite read was the held file, unchanged: same name, same file, same digest after as before.
      if (held.problem() !== null || held.hash().sha256 !== approval.content_sha256) {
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
    held?.close();
    temp?.cleanup();
  }
}

// ─── Restore Backup ─────────────────────────────────────────

interface RestoreOptions {
  noSafetyCopy: boolean;
  confirmClosed: boolean;
  federation: boolean;
  /**
   * Round 11 (review R10-02): the backup folder as bound when it was chosen; the safety copy is written there. Round
   * 12 (review R11-01): the backup restored is read there too, as the file selected then.
   */
  backupFolder: BoundDir | string;
  /** Round 13 (review R12-01): the backup folder was named with --backup-dir (an explicit import), not chosen here. */
  explicit: boolean;
}

function restoreBackup(
  dbPath: string,
  filename: string,
  image: BoundFile,
  stage: RestoreStage,
  options: RestoreOptions,
): boolean {
  try { return restoreReserved(dbPath, filename, image, stage, options); }
  finally {
    // This restore's own folder and what it put there; an installed copy was renamed into place already.
    stage.release();
  }
}

function restoreReserved(
  dbPath: string,
  filename: string,
  image: BoundFile,
  stage: RestoreStage,
  options: RestoreOptions,
): boolean {
  const archive = image.dir;
  // 1. The selected backup, as bound when it was selected (round 12, review R11-01): still that file, in that folder.
  const selected = image.problem();
  if (selected) {
    console.error(`Refused: the backup selected is no longer the file that was selected (${selected}). Nothing was changed.`);
    return false;
  }

  // SAMS's backups are closed single files. One with a write-ahead log or a rollback journal beside it may hold
  // changes, or an unfinished transaction, this script would not check (review D-06, R4-03); --verify says the same.
  const raw = rawSourceProblem(archive, filename);
  if (raw) {
    console.error(`Refused: ${image.path} is not a standalone backup: ${raw}. Nothing was changed.`);
    return false;
  }
  // Round 6 (review R5-01): a pre-migration backup is installed only with its approval, and only if the bytes staged
  // below have the approved digest (whatever happened to the file since SAMS checked it).
  let approval: PremigrationApproval | null = null;
  if (!options.federation && isPremigrationBackup(filename)) {
    const found = premigrationApproval(archive, filename);
    if ('problem' in found) {
      console.error(`Refused: ${unapprovedMessage(filename, found.problem)}. Nothing was changed.`);
      return false;
    }
    approval = found.approval;
  }

  console.log(`\nRestore plan:`);
  console.log(`  Backup: ${filename}`);
  console.log(`  From: ${archive.real}`);
  console.log(`  Target: ${dbPath}`);
  if (filename.endsWith('.db.br')) {
    console.log('  Format: Brotli compressed');
  }
  console.log('');

  // Release item D (review rounds 3, 4, 10 and 12): this restore reserved its own working folder beside the live
  // database (restore-steps.ts reserveRestoreStage) before anything about it was decided (main, below), so no other
  // restore of this database runs meanwhile, and stages the selected backup's exact bytes (decompressed, for a .db.br)
  // there, read through the file selected (its own descriptor, checked to be that file in the folder bound). That
  // staged file is what is checked and what is installed; nothing else writes or removes it. Whatever happens to the
  // backup folder's name meanwhile (a junction re-pointed) cannot change what is installed, and it replaces only the
  // database the reservation found (restore-steps.ts RestoreStage.problem).
  const sourcePath = stage.path;

  {
    console.log(filename.endsWith('.db.br') ? 'Step 0: Decompressing the backup beside the database...'
      : 'Step 0: Copying the backup beside the database...');
    try {
      stageBackup(image, stage);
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
      const db = stage.openStaged(); // round 11: the staged file, in the reserved folder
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
        if (!approval && !options.federation) {
          // Round 13 (review R12-01): read from the staged image, as checked (after its kind and schema, whose refusals
          // say more): a default restore installs only this project's own backup; an explicit import (--backup-dir)
          // says whose it is and goes on.
          if (options.explicit) {
            const note = importNote(db, 'restoring');
            if (note) console.log(note);
          } else {
            const problem = defaultOwnershipProblem(db);
            if (problem) {
              console.error(`  ✗ Refused: ${notShownOwnMessage(filename, problem)}. Nothing was changed.`);
              return false;
            }
            console.log("  ✓ The backup is this project's (its project UUID)");
          }
        }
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
      dbPath, sourcePath, stage, backupDir: archive.path, backupFolder: options.backupFolder, federation: options.federation,
      noSafetyCopy: options.noSafetyCopy, confirmClosed: options.confirmClosed,
      // Round 10 (review R9-02): the project database being replaced is the one this restore was decided for.
      ...(options.federation ? {} : { confirmGate: gateProjectProblem }),
    });
    if (prepared === null || !publishRestore(prepared)) return false;

    // A diagnostic, not the protection (that is the reserved stage above): the installed file is the kind and
    // schema that were checked.
    try {
      // Round 13 (review R12-S2): the file this restore installed, by its identity.
      const installedDb = stage.folder.openDatabase(stage.name, { kind: 'sqlite-read' }, prepared.installed ?? null);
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
 * Write the backup's exact bytes into this restore's own stage, create-only, and flush them: a raw backup copied, a
 * .db.br decompressed (with the 500 MB decompression guard). Round 12 (review R11-01): read through the selected file's
 * own checked descriptor, in the backup folder as bound when it was chosen.
 */
function stageBackup(image: BoundFile, stage: RestoreStage): void {
  // Round 11 (review R10-03): written only through the stage, which checks its reserved folder just before it creates
  // the file (after the decompression, which can take a while) and keeps that file's identity.
  if (image.name.endsWith('.db.br')) {
    stage.create(decompressBackup(image));
    return;
  }
  stage.copyFrom(image);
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
/** Round 12: the backup folder as bound when it was chosen (null: there is none); everything read there is read through it. */
let archive: BoundDir | null = null;
let backupFolder: BoundDir | string = 'not chosen';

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

/** The database's folder, bound (held to its name), or null when it does not exist. */
function bindTargetFolder(path: string): BoundDir | null {
  const bound = BoundDir.tryBind(dirname(path), { pinned: true });
  return typeof bound === 'string' ? null : bound;
}

// Round 10 (review R9-02): a restore (--backup) reserves its target before anything about the target is read or
// decided, so what it decides (which project, which folder, whether the backup is this project's) is about the database
// it then replaces; restore-steps.ts confirms that again on the live connection before each change. --list and
// --verify change nothing and read a snapshot. Round 12: reserved through the database's folder as bound here.
function reserveTarget(path: string, folder: BoundDir | null): RestoreStage | null {
  if (!args.backupFilename || args.list || args.verifyFilename) return null;
  if (!folder) fail(`  ✗ Refused: the folder of ${path} does not exist. Nothing was changed.`);
  try { return reserveRestoreStage(path, folder); } catch (err) {
    console.error(`  ✗ Refused: ${(err as Error).message}`);
    process.exit(1);
  }
}

/** Bind the chosen backup folder, held to its object (round 12): read and written at its real path from here on. */
function bindArchive(dir: string): BoundDir | null {
  const bound = BoundDir.tryBind(dir, { pinned: false });
  return typeof bound === 'string' ? null : bound;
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
  heldStage = reserveTarget(dbPath, bindTargetFolder(dbPath));
  archive = bindArchive(backupDir);
  backupFolder = archive ?? bindFolder(backupDir);
} else {
  dbPath = resolveDbPath(args.projectPath);
  // Round 11 (review R10 SHOULD on file links): SAMS treats a link at .state/sams.db as the database it points to (its
  // startup opens and binds that file); so does a restore: it reserves, checks, copies and replaces that file, and the
  // link keeps pointing at the restored database.
  dbPath = followDatabaseLink(dbPath);
  // Round 12: the project's .state and the database's own folder, bound once here (held to their names); the record,
  // the live database's identity and the reservation are read and made through them.
  const stateDir = join(args.projectPath, '.state');
  const targetFolder = bindTargetFolder(dbPath);
  const stateBound = BoundDir.tryBind(stateDir, { pinned: true });
  const stateFolder = targetFolder && samePath(targetFolder.path, resolve(stateDir)) ? targetFolder
    : typeof stateBound === 'string' ? null : stateBound;
  heldStage = reserveTarget(dbPath, targetFolder);
  // Which project this is, decided once (backup.ts recoveryIdentity), before the folder: a disagreement between the
  // live database and SAMS's record stops the default folder too. For a restore, after the reservation, and read from
  // the database it reserved.
  identity = recoveryIdentity(args.projectPath, dbPath, { ...(stateFolder ? { state: stateFolder } : {}),
    ...(targetFolder ? { target: targetFolder } : {}) });
  const unreserved = heldStage?.problem();
  if (unreserved) fail(`Refused: ${unreserved}. Nothing was changed.`);
  const resolved = resolveBackupDir(args.projectPath, args.backupDir, identity);
  backupDir = resolved.dir;
  console.log(`Backup folder: ${backupDir} (${resolved.note})`);
  // Round 11 (review R10-02) and round 12 (review R11-01): the folder chosen, bound now (its physical place and
  // identity). The backups are listed, verified and staged from there, and a restore's safety copy goes there, not
  // wherever the folder's name leads later. A recorded folder must, as bound, still be where SAMS wrote the backups.
  archive = bindArchive(backupDir);
  backupFolder = archive ?? bindFolder(backupDir);
  if (resolved.recordedResolved) {
    let now: string | null = null;
    try { now = archive ? canonicalStoragePath(archive.real) : canonicalStoragePath(backupDir); } catch { /* reported below */ }
    if (now !== resolved.recordedResolved) {
      fail(`SAMS recorded this project's backup folder as ${backupDir} (in .state/${BACKUP_LOCATION_FILE}). `
        + `When SAMS wrote the backups it led to ${resolved.recordedResolved}; it now leads to `
        + `${now ?? 'a place that cannot be resolved'}. It was moved or re-pointed since, so this script does not `
        + "follow it. Pass --backup-dir <folder> naming the folder that holds this project's backups.");
    }
  }
  // Round 13 (review R12-01): a default restore installs only this project's own backups (by the project UUID inside
  // them); --backup-dir names a folder for an explicit import.
  console.log(identity.uuid !== null
    ? `Project: ${identity.uuid} (from ${identity.basis}); ${args.backupDir === null
      ? "only this project's own backups are restored (pass --backup-dir to import another)"
      : 'pre-migration backups of other projects are not offered'}`
    : `Project not identified: ${identity.basis}; no pre-migration backup is offered${args.backupDir === null
      ? ', and a default restore installs no backup (pass --backup-dir to import one)' : ''}`);
}

for (const name of [args.backupFilename, args.verifyFilename]) {
  if (name !== null && !args.federation) assertBackupFileName(name, backupDir);
}

if (args.list) {
  listBackups(archive, args.federation);
  process.exit(0);
}

if (args.verifyFilename) {
  const ok = verifyBackup(archive, args.verifyFilename, args.federation, args.backupDir !== null);
  process.exit(ok ? 0 : 1);
}

if (args.backupFilename && heldStage) {
  // Round 12 (review R11-01): the backup selected, bound now in the folder as bound; it is what is staged.
  const image = selectImage(archive, args.backupFilename);
  if (typeof image === 'string') fail(image);
  const ok = restoreBackup(dbPath, args.backupFilename, image, heldStage, {
    noSafetyCopy: args.noSafetyCopy, confirmClosed: args.confirmClosed, federation: args.federation, backupFolder,
    explicit: args.backupDir !== null,
  });
  process.exit(ok ? 0 : 1);
}

// No action specified
printHelp();
process.exit(1);
