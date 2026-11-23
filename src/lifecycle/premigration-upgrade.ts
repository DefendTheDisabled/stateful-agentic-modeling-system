/**
 * The backup-and-upgrade sequence (release item D, round 5): the only code that upgrades an existing SAMS project
 * database. It runs in the backup Worker for the v2 host (premigration-backup.ts launches it) and in-process for the
 * operator CLI (scripts/apply-migrations.ts).
 *
 * One connection does everything, in this order, holding SQLite's exclusive lock from before its first read until it
 * closes after the last migration:
 * 1. open the existing file only (never created), with no write-affecting pragma, and require that it is the file the
 *    caller admitted (`request.source`, round 10, review R9-01: the v2 host's binding from where it admitted the
 *    project's storage, carried to the Worker; the CLI's from its own preflighted open);
 * 2. take the exclusive lock (`locking_mode = EXCLUSIVE`, then `BEGIN EXCLUSIVE; COMMIT`), waiting a bounded time
 *    for other connections to close; from here no other connection can read or write the file; the admitted file must
 *    still be at its admitted place before anything is written;
 * 3. classify the file against this build's manifest on that connection (core/migration-gate.ts); anything other
 *    than an older database with a sound stamp prefix ends the sequence unchanged;
 * 4. run the caller's preflight (the CLI's identity checks), still before any write; then make sure the database has
 *    a project UUID, giving it one if it has none (round 9, review R8-02): the one write before the backup, so the
 *    backup and its approval are tied to a positive identity (a missing UUID never matches another);
 * 5. back it up (backup.ts performBackup, pre-migration mode): a VACUUM INTO copy through this connection, cleaned,
 *    then digested, validated (integrity, stamps, this source's project UUID) and digested again, the two digests
 *    equal (round 7, review R6-01), and published create-only into the admitted folder;
 * 6. open the published file and hold that descriptor; just before the first migration, require that the published
 *    name still names that file and re-read all of it through the descriptor for the digest (round 6, review R5-01);
 * 7. only then approve it (a `.approval.json` beside it, create-only, backup.ts writePremigrationApproval, naming this
 *    database's project UUID: a restore offers it to that project only, round 8, review R7-01), write
 *    `last_premigration_backup` into the database and record the backup folder in the project, in the database's
 *    own folder as found before the open and again under the lock (round 8, review R7-02): before this, the file is
 *    no recovery point;
 * 8. set the connection's pragmas and run the migrations (core/project-migration.ts), the same routine activation
 *    runs;
 * 9. re-read the backup through the same descriptor once more, and re-read its approval: if either is not as approved,
 *    withdraw the approval and record and report the upgrade as having no backup (round 7, review S1). Round 13
 *    (review R12-03): each re-read of the backup is bracketed by a check that its name still leads to the held file;
 *    the approval is read through the binding of the file this sequence wrote, and the backup's size through the
 *    published file's; and the name is checked once more after those reads, before the backup is reported.
 *
 * Round 13 (review R12-04): with no destination from the caller (the CLI), a backup folder inside the database's own
 * folder is found through that folder's binding (backup.ts backupDestinationWithin), not by resolving its path again.
 *
 * Item D Linux follow-up (session 2's public-clone Linux gate): on POSIX a database file renamed while this connection
 * holds it keeps the connection, but SQLite opened its WAL by the database's path, so this sequence's changes went into
 * a WAL left beside whatever was put at the path, and SQLite skips its own checkpoint at close once the file has moved.
 * The held file was then reported upgraded while it stayed at its old schema, and the next opener of the file at the
 * path would read the changes as its own. Now the path must still lead to the held file before the approval, before the
 * first migration and after the last (sourceMoved); every change is checkpointed into the held file before the
 * connection closes (checkpointHeld); and a database moved or replaced at its path is reported as `moved`, with what
 * was done, never as `upgraded`.
 *
 * Round 2 of that follow-up (the review of 1e7f8a05: M1 to M3, S1), under session 1's frame: replacing a database or
 * its WAL while a connection holds them is SQLite's own corruption hazard, so inside it the sequence owes no outcome,
 * only to say what it sees, to do no worse than SQLite alone, never to touch by name a file it does not hold, and to
 * keep the approved backup restorable:
 * - changes already in the WAL when the lock is taken are folded into the held file before the backup (M2);
 * - a checkpoint runs only while the WAL at the held file's name is still the one this sequence last left there, seen
 *   right after each of its own writes (walState), or has left that name (its handle is then on a file no other
 *   database reads): one overwritten in place by another program is never folded (M1); no automatic checkpoint runs
 *   meanwhile;
 * - SQLite's close never deletes `-wal` by name (SQLITE_FCNTL_PERSIST_WAL), which on Windows would go through a
 *   re-pointed `.state` link (M3);
 * - the last path and WAL checks follow the backup's own final checks (S1).
 *
 * Round 3 (the re-check of 7eb86612: R2-M1, R2-S1, R2-S2), with session 1's refinement of the third duty: never remove,
 * empty or write by name a file in a place that no longer leads to the held database. The `-wal` at the held
 * database's own name in its own folder is that database's under SQLite's naming, so while the path still leads to the
 * held file SQLite's close clears that name as it does without SAMS; the file control and the removal after close apply
 * only when the path leads elsewhere. Once the sequence has seen its own WAL, no other file at that name is recorded as
 * its own, so a WAL renamed in is seen as a replacement. A WAL that cannot be checked (its folder renamed) is reported
 * as holding the migrations beside the held file, not as overwritten.
 *
 * A recovery point is therefore a file this sequence published, whose approved digest is of the bytes it validated,
 * and which it found unchanged, with its approval in place, both before the first migration and after the last; the
 * restore script then installs it only if the bytes it stages have the approved digest (scripts/restore-backup.ts).
 * The remaining window: a change to the file after the last re-read is not seen here, and that restore check refuses
 * it then (the backup is lost, never wrongly installed).
 *
 * SAMS never deletes a pre-migration backup (round 7, reviews R6-02/R6-03): one is made only when a database's schema
 * is upgraded, so a project gains one per upgrading release. Removing old ones is the user's, by hand, with the
 * approval beside each (INSTALL). The periodic backups' own rotation (backup.ts enforceRotation) is separate.
 *
 * What this makes true by construction: the backup is of the file that is then migrated (the same open connection, so
 * the same file whatever is put at its path meanwhile; SQLite's WAL, opened by path, is the exception the checks and
 * the checkpoint above cover), at the stamps that are then migrated (nothing else can write
 * it between the copy and the migration), and is the exact image the migration starts from (no other writer: the
 * earlier same-file point-in-time cutoff no longer applies; a database that had no project UUID is imaged with the one
 * step 4 gave it). Nothing has to be carried to another thread or checked
 * later against a path. The host's main thread never migrates an existing database (initializePlugin's gate refuses
 * one below this build's schema): one put at the path after this sequence ran is refused, not upgraded.
 *
 * Costs: the file is unavailable to every other connection for the copy and the migrations (the host's waiting
 * Location already answers 503 for that time); a database another program keeps open is not upgraded (the sequence
 * waits `lockWaitMs`, then refuses with that cause). The sequence never throws.
 */

import { constants, type Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { fstatSync, readSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { BUSY_TIMEOUT } from '../constants.js';
import { BoundDir, BoundFile, type FsIdentity, type HeldFile } from '../core/bound-fs.js';
import { applyConnectionPragmas } from '../core/database.js';
import { samsDebug } from '../core/debug.js';
import { migrationPlan, PREMIGRATION_RECORD_KEY, type MigrationStep } from '../core/migration-gate.js';
import { ProjectMigrationError, runProjectMigrations } from '../core/project-migration.js';
import { isSqliteBusy } from '../core/short-busy.js';
import { SAMSError } from '../errors.js';
import {
  backupDestinationWithin, openBound, performBackup, premigrationApprovalFor, premigrationApprovalPath, projectIdentityOf,
  recordProjectBackupLocation, resolveBackupDir, sourceMoved, sourceProblem, withdrawPremigrationApproval, writePremigrationApproval,
  type AdmittedBackupDestination, type BackupConfig, type BackupStep, type FileIdentity, type SourceLocation,
} from './backup.js';
import type { FileBinding } from '../core/bound-fs.js';

/** How long the sequence waits for other connections to the database to close before it refuses. */
export const UPGRADE_LOCK_WAIT_MS = 30_000;

export interface UpgradeRequest {
  dbPath: string;
  /**
   * The database as its caller admitted it (round 10, review R9-01): where its folder resolved and which file it was
   * (backup.ts sourceLocation), taken by the v2 host where it admitted the project's storage and read the plan, or by
   * the operator CLI where it opened and preflighted the file. The sequence migrates, identifies, backs up and records
   * only that file: the one it opens must be it, and still be it under the lock, or it refuses before any write.
   */
  source: SourceLocation;
  projectRoot: string;
  /** The backup folder setting (premigration-backup.ts premigrationBackupConfig). */
  config: BackupConfig;
  /** The folder the host admitted for the backup (backup.ts AdmittedBackupDestination); null for the operator CLI. */
  destination?: AdmittedBackupDestination | null;
  /** Load sqlite-vec on the connection (the backup drops vector tables; migrations may need vec0). */
  vecAvailable: boolean;
  /** Runs on the locked connection after classification and before any write; throw to refuse. */
  preflight?: (db: Database, plan: { kind: 'upgrade'; step: MigrationStep }) => void;
  /**
   * The project UUID to give the database if it has none (round 9): the one the host named the admitted backup folder
   * by. Absent: a new one.
   */
  newProjectUuid?: string;
  lockWaitMs?: number;
  jobId?: string;
  protectedJobIds?: readonly string[];
}

export interface UpgradeHooks {
  /** Test seam: after each named step (backup.ts BackupStep). */
  onStep?: (step: BackupStep) => void;
}

/**
 * An approved pre-migration backup: published by this sequence, its bytes confirmed, its approval written. `path` is
 * its bound physical address (round 14, review R13-S1): the backup folder's real path when bound, links and junctions
 * followed, so a link on the way that is later removed or re-pointed (an alias of .state) does not leave it naming
 * nowhere. The approval file is beside it under the same name.
 */
export interface VerifiedBackup { path: string; sizeBytes: number; sha256: string; contentSha256: string }

/**
 * `assignedProjectUuid`, on the outcomes after the identity step: the project UUID this sequence gave a database that
 * had none (round 9, review R8-02), which its backup and approval carry.
 */
export type UpgradeOutcome =
  | { status: 'upgraded'; step: MigrationStep; backup: VerifiedBackup; applied: number[]; version: number;
    foreignKeys: boolean; assignedProjectUuid?: string }
  /**
   * Upgraded, but the backup or its approval changed during the migrations (rounds 6 and 7, reviews R5-01, S1): the
   * approval and record were withdrawn, so it is not offered for restore.
   */
  | { status: 'upgraded_without_backup'; step: MigrationStep; reason: string; applied: number[]; version: number;
    foreignKeys: boolean; assignedProjectUuid?: string }
  /** Nothing to upgrade under the lock: a new database, or one already at this build's schema. */
  | { status: 'not_needed'; plan: 'create' | 'current' }
  /**
   * Refused before any write: the file could not be opened or locked, the classifier or preflight refused it, or no
   * project UUID could be read or given (`identity`).
   */
  | { status: 'refused'; stage: 'open' | 'source' | 'lock' | 'classify' | 'preflight' | 'wal' | 'identity'; reason: string; code?: string }
  /** No backup was made (or its check failed); nothing was migrated. */
  | { status: 'backup_failed'; step: MigrationStep; reason: string; assignedProjectUuid?: string }
  /**
   * The backup was made; the migrations then failed (committed ones stay committed, one transaction each). `backup` is
   * null when it, too, was found changed afterwards and withdrawn (`backupProblem` says how).
   */
  | { status: 'migration_failed'; step: MigrationStep; backup: VerifiedBackup | null; backupProblem?: string;
    reason: string; applied: number[]; version: number; assignedProjectUuid?: string }
  /**
   * The database was moved or replaced at its path after the lock, or its WAL was replaced (item D Linux follow-up):
   * the file this sequence holds is no longer the one at the path, or no longer paired with its own WAL. Nothing more is
   * written once that is seen; what was done is reported. With `applied` empty nothing reached the held file: before
   * the migrations the backup is not approved (`backup` null); after them (their WAL was replaced) its approved backup
   * is kept. Otherwise the migrations reached the held file, wherever it now is, or (round 3: a WAL SAMS could not
   * check, as after its folder was renamed) they are committed in the WAL it held, beside that file, as the reason says;
   * `backup` is its approved rollback (null if that, too, changed). The file now at the path is never upgraded or
   * written by the sequence, and none of its changes is left in a WAL at the path that it can see is its own
   * (checkpointed into the held file before the connection closes).
   */
  | { status: 'moved'; step: MigrationStep; reason: string; applied: number[]; version: number;
    backup: VerifiedBackup | null; assignedProjectUuid?: string };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Take and keep the file's exclusive lock, waiting for other connections to close until the deadline. */
function lockExclusively(db: Database, waitMs: number): void {
  db.exec('PRAGMA locking_mode = EXCLUSIVE');
  const deadline = Date.now() + waitMs;
  for (let delay = 25; ; delay = Math.min(delay * 2, 500)) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('COMMIT');
      return;
    } catch (err) {
      if (!isSqliteBusy(err) || Date.now() >= deadline) throw err;
      Bun.sleepSync(delay);
    }
  }
}

/**
 * Item D Linux follow-up: move the frames in this connection's WAL into the file it holds, and empty that WAL. In WAL
 * mode SQLite opened the `-wal` file by the database's path when the lock was taken; on POSIX a database file renamed
 * while open keeps its descriptor, but the WAL stays at the old path, so a file put there would read the frames as its
 * own when next opened. SQLite skips its own checkpoint at close once the database has moved (unix
 * SQLITE_FCNTL_HAS_MOVED), which would leave them there. A checkpoint writes through the connection's own handles,
 * whatever is at the path now. Without WAL mode it does nothing. Called only when the WAL is this connection's (walState):
 * a checkpoint does not check its frames, so one over another program's bytes would fold them into the held file.
 */
function checkpointHeld(db: Database): string | null {
  try {
    const q = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
    try {
      const row = q.get() as { busy?: number } | null;
      return row?.busy ? 'the checkpoint was busy' : null;
    } finally { q.finalize(); }
  } catch (err) { return message(err); }
}

/**
 * Item D Linux follow-up, round 2 (the review of 1e7f8a05, M1): the WAL file at the held database's own name, in its
 * folder as admitted (by real path, so a link re-pointed since does not move it): its identity, first 32 bytes (SQLite's
 * WAL header, whose salts change whenever SQLite restarts the log) and size. Null when nothing is there; a string when it
 * cannot be read (its folder moved, a link or folder at the name).
 */
interface WalSeen { identity: FsIdentity; header: string; size: number }
function walAt(walDir: BoundDir, name: string): WalSeen | null | string {
  try {
    const file = walDir.fileIfPresent(name);
    if (!file) return null;
    return file.use('r', fd => {
      const head = Buffer.alloc(32);
      const read = readSync(fd, head, 0, 32, 0);
      return { identity: file.identity, header: head.subarray(0, read).toString('hex'), size: Number(fstatSync(fd).size) };
    });
  } catch (err) { return message(err); }
}

/**
 * Whether the WAL this connection holds is still as this sequence last left it at its name (`seen`, taken right after
 * each of its own writes): `ours` (the same file, its header unchanged and nothing cut from it), `detached` (another file
 * or none at the name: the connection's handle is on a file that left the name, which no other database is reading
 * through it), `changed` (the same file overwritten or cut by another program) or `unchecked` (it cannot be looked at:
 * the folder it was in moved, or a link or folder is at its name; round 3, review R2-S2). A checkpoint is safe only for
 * `ours` and `detached`.
 */
type WalState = { state: 'ours' } | { state: 'detached'; atName: boolean } | { state: 'changed' | 'unchecked'; why: string };
function walState(walDir: BoundDir, name: string, seen: WalSeen | null): WalState {
  const now = walAt(walDir, name);
  if (typeof now === 'string') return { state: 'unchecked', why: `its WAL ${walDir.at(name)} could not be checked (${now})` };
  if (seen === null) {
    return now === null ? { state: 'ours' } : { state: 'changed', why: `a WAL ${walDir.at(name)} appeared that SAMS did not write` };
  }
  if (now === null) return { state: 'detached', atName: false };
  if (now.identity.dev !== seen.identity.dev || now.identity.ino !== seen.identity.ino) return { state: 'detached', atName: true };
  // An empty WAL gains a new header from the next write: one this sequence made is always seen again right after it.
  if (now.header !== seen.header || now.size < seen.size) {
    return { state: 'changed', why: `its WAL ${walDir.at(name)} was overwritten by another program` };
  }
  return { state: 'ours' };
}

function loadVec(db: Database): boolean {
  try {
    const sqliteVec = require('sqlite-vec');
    db.loadExtension(sqliteVec.getLoadablePath());
    return true;
  } catch { return false; }
}

/** The published file, held open by the sequence from just after publication until it closes. */
interface HeldBackup {
  held: HeldFile;
  /** The published file, bound (round 13): the approval's eligibility test reads its size by this identity. */
  file: BoundFile;
  /** Throws unless the published name still names the held file in its bound folder (an identity check, no read). */
  named(when: string): void;
  /**
   * Throws unless the published name still names the held file in its bound folder (a file renamed over it, or put in
   * its place, or the folder moved, fails) and all of that file, re-read through the descriptor, has the digest and
   * size that were checked (round 6, review R5-01: an in-place rewrite keeping size and times fails too; identity and
   * times are no evidence of bytes).
   */
  confirm(when: string): void;
}

/**
 * Round 12: held through the binding of the file performBackup published (core/bound-fs.ts). Round 13 (review R12-03):
 * the name is checked on both sides of the full re-read, so a long read through the descriptor is never taken as a
 * fresh look at the name: the bytes read are those of the file the name still leads to when the check ends.
 */
function holdPublished(backup: VerifiedBackup, published: FileBinding): HeldBackup {
  const file = BoundFile.of(published);
  const held = file.hold();
  const named = (when: string): void => {
    const problem = held.problem();
    if (problem) throw new Error(`the backup ${backup.path} was moved, removed or replaced ${when} (${problem})`);
  };
  return {
    held,
    file,
    named,
    confirm(when: string): void {
      named(when);
      const { sha256, bytes } = held.hash();
      if (sha256 !== backup.sha256 || bytes !== backup.sizeBytes) {
        throw new Error(`the backup ${backup.path} does not hold the bytes that were checked ${when}`);
      }
      named(when);
    },
  };
}

/**
 * An approval this sequence wrote, for the locked database's project UUID, and how to take it back. `backupPath` is
 * the backup's path through the admitted destination's name, the one the approval was written and is withdrawn by
 * (its folder binding is checked at each step); the backup is reported at its physical address.
 */
interface Approved {
  identity: FileIdentity; destination: AdmittedBackupDestination; projectUuid: string | null; backupPath: string;
}

/**
 * Round 7 (review S1): why the approval this sequence wrote no longer makes its backup a recovery point, or null. The
 * name must still lead to the approval file written (not one put in its place), and it must pass the restore
 * script's own eligibility test (backup.ts premigrationApprovalFor), for this database's project (round 8), with this
 * backup's digests.
 */
function approvalProblem(backup: VerifiedBackup, approved: Approved, published: BoundFile): string | null {
  const path = premigrationApprovalPath(backup.path);
  const admitted = premigrationApprovalPath(approved.backupPath);
  // Round 12: read through the admitted folder's binding, the approval by the identity written.
  let folder: BoundDir;
  try { folder = BoundDir.of(approved.destination.folder!); } catch (err) { return `its folder is not bound (${message(err)})`; }
  const written = new BoundFile(folder, basename(admitted), approved.identity);
  const problem = written.problem();
  if (problem) return `its approval ${path} was removed, moved or replaced (${problem})`;
  // Round 13 (review R12-03): the same eligibility test, reading the approval through the binding of the file this
  // sequence wrote and the backup's size through the published file's own binding, not by name.
  const eligible = premigrationApprovalFor(approved.backupPath, approved.projectUuid, folder,
    { approval: written, backup: published });
  if ('problem' in eligible) return `its approval no longer makes it a recovery point: ${eligible.problem}`;
  const a = eligible.approval;
  if (a.sha256 !== backup.sha256 || a.content_sha256 !== backup.contentSha256 || a.size_bytes !== backup.sizeBytes) {
    return `its approval ${path} no longer names this backup's bytes`;
  }
  return null;
}

/** Withdraw this sequence's approval and its record; returns what could not be withdrawn, if anything. */
function withdraw(db: Database, backup: VerifiedBackup, approved: Approved): string | null {
  const left = withdrawPremigrationApproval(approved.backupPath, approved.identity, approved.destination);
  let record: string | null = null;
  try {
    const q = db.prepare(`DELETE FROM project_meta WHERE key = ? AND json_extract(value, '$.path') = ?`);
    try { q.run(PREMIGRATION_RECORD_KEY, backup.path); } finally { q.finalize(); }
  } catch (err) { record = `its record in the database could not be removed (${message(err)})`; }
  return [left, record].filter(Boolean).join('; ') || null;
}

/** Run the sequence for the database at `request.dbPath`. Never throws. */
export async function upgradeWithBackup(request: UpgradeRequest, hooks: UpgradeHooks = {}): Promise<UpgradeOutcome> {
  let db: Database;
  // Rounds 8 to 10 (reviews R7-02, R8-03, R9-01): where the database is, read just before and just after it is opened
  // (backup.ts openBound, which the periodic backup also opens through), must be the database the caller admitted
  // (`request.source`). The backup-folder record is written only into that database's folder.
  const source: SourceLocation = request.source;
  if (!source) {
    return { status: 'refused', stage: 'source', code: 'SOURCE_MOVED',
      reason: `no admitted database was named for ${request.dbPath}; nothing was opened or written` };
  }
  let opened: SourceLocation | null;
  try {
    // Existing only, no pragmas. A connection that finalizes every statement prepared on it when it closes, the
    // migrations' own included: an unfinalized statement would keep the closed connection, and in exclusive locking
    // mode the whole file, held until garbage collection (the CLI and tests run the sequence in their own thread).
    // Round 12 (review R11-03): opened through the database's folder as the caller bound it with the database
    // (`source.folder`, core/bound-fs.ts): a folder renamed or replaced at the same name since is refused before the open.
    const folder = BoundDir.of(source.folder);
    ({ opened: db, source: opened } = openBound(request.dbPath,
      () => folder.openDatabase(basename(request.dbPath), { kind: 'finalizing' })));
  } catch (err) {
    return { status: 'refused', stage: 'open', reason: `${request.dbPath} could not be opened (${message(err)})` };
  }
  const notAdmitted = (problem: string) => ({ status: 'refused' as const, stage: 'source' as const, code: 'SOURCE_MOVED',
    reason: `the database opened is not the one SAMS admitted for this upgrade: ${problem}; nothing was written to it` });
  let held: HeldBackup | null = null;
  // Set before this sequence's first write; the connection then checkpoints into the held file before it closes.
  let wrote = false;
  // Item D Linux follow-up, round 2: the held file's WAL in its folder as admitted, and how this sequence last left it.
  const walDir = BoundDir.of({ ...source.folder, pinned: false });
  const walName = `${basename(request.dbPath)}-wal`;
  let walSeen: WalSeen | null = null;
  // Set once the WAL is found changed by another program, or cannot be checked: from then nothing of it is folded into
  // the held file. `walUnchecked` tells the second case (the WAL SAMS held, not looked at) from the first.
  let walChanged: string | null = null;
  let walUnchecked = false;
  // The record of the WAL as this sequence last left it, taken right after its own writes. Round 3 (review R2-M1): once
  // it has seen its own WAL, another file at that name (one renamed in, as tools that write a temporary file and rename
  // it do) or none is never taken as its own: the record keeps the file the connection holds, so the checks see the
  // replacement (`detached`).
  const seeWal = (): void => {
    if (walChanged) return;
    const now = walAt(walDir, walName);
    if (typeof now === 'string') return;
    const own = walSeen as WalSeen | null;
    if (own !== null && (now === null || now.identity.dev !== own.identity.dev || now.identity.ino !== own.identity.ino)) return;
    walSeen = now;
  };
  try {
    // Round 10 (review R9-01): before anything else on this connection, it must be on the admitted file.
    const different = sourceProblem(source, opened);
    if (different) return notAdmitted(different);
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.min(BUSY_TIMEOUT, 250)}`);
      lockExclusively(db, request.lockWaitMs ?? UPGRADE_LOCK_WAIT_MS);
    } catch (err) {
      return { status: 'refused', stage: 'lock', reason: isSqliteBusy(err)
        ? `another program kept ${request.dbPath} open for ${Math.round((request.lockWaitMs ?? UPGRADE_LOCK_WAIT_MS) / 1000)} s, `
          + 'so it could not be backed up and upgraded alone; close other programs using it (another OpenCode, a '
          + 'database browser), then restart OpenCode'
        : `${request.dbPath} could not be locked for its upgrade (${message(err)})` };
    }
    // And again under the lock, before the first change: the admitted file, still where it was admitted.
    const movedAtLock = sourceMoved(source);
    if (movedAtLock) return notAdmitted(movedAtLock);
    // Item D Linux follow-up, round 2: the WAL SQLite opened with the lock, as it is now.
    const atLock = walAt(walDir, walName);
    if (typeof atLock === 'string') {
      return { status: 'refused', stage: 'wal', reason: `the WAL of ${request.dbPath} could not be read (${atLock}); nothing was written to it` };
    }
    walSeen = atLock;

    // From here no other connection reads or writes the file. Classified on this connection, before any write.
    let plan;
    try { plan = migrationPlan(db); } catch (err) {
      return { status: 'refused', stage: 'classify', reason: message(err), code: err instanceof SAMSError ? err.code : undefined };
    }
    if (plan.kind !== 'upgrade') return { status: 'not_needed', plan: plan.kind };
    const step = plan.step;
    try { request.preflight?.(db, plan); } catch (err) {
      return { status: 'refused', stage: 'preflight', reason: message(err) };
    }

    // Item D Linux follow-up, round 2 (review M2): changes already in the WAL (left by a process that stopped
    // uncleanly) are the held file's own. They are folded into it now, under the lock, with the path checked and the WAL
    // still the one SQLite opened, so none of them is left at the path if the file is moved during the backup.
    const awayAtStart = sourceMoved(source);
    if (awayAtStart) return notAdmitted(awayAtStart);
    const atStart = walState(walDir, walName, walSeen);
    if (atStart.state !== 'ours') {
      return { status: 'refused', stage: 'wal', reason: `${'why' in atStart ? atStart.why : `the WAL of ${request.dbPath} was replaced`} `
        + 'while SAMS held the database; nothing was written to it' };
    }
    const folded = checkpointHeld(db);
    if (folded) {
      return { status: 'refused', stage: 'wal', reason: `the changes in the WAL of ${request.dbPath} could not be moved into it `
        + `(${folded}); nothing was migrated` };
    }
    seeWal();

    // Round 9 (review R8-02): the backup is tied to this project by its project UUID, so the database has a positive
    // one before anything is copied. One that has none is given one here, on this locked connection: the identity SAMS
    // gives every database at its first start (CP-028.07), chosen by the host when it admitted the backup folder (whose
    // name depends on it under a configured backup_path), else new. That row is the one write before the backup, which
    // then holds it; no schema changes before the backup.
    let projectUuid: string | null;
    let assignedProjectUuid: string | undefined;
    try {
      projectUuid = projectIdentityOf(db);
      if (projectUuid === null) {
        const fresh = request.newProjectUuid ?? randomUUID();
        wrote = true;
        const q = db.prepare(`INSERT INTO project_meta (key, value, modified_at) VALUES ('project_uuid', ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`);
        try { q.run(fresh); } finally { q.finalize(); }
        seeWal();
        projectUuid = projectIdentityOf(db);
        if (projectUuid !== fresh) throw new Error('the new project UUID did not read back');
        assignedProjectUuid = fresh;
        samsDebug.info('backup', 'Project UUID given to a database that had none, before its backup', {
          dbPath: request.dbPath, projectUuid: fresh });
      }
    } catch (err) {
      return { status: 'refused', stage: 'identity', reason: `${request.dbPath} has no project UUID SAMS could read or give `
        + `it (${message(err)}), so its backup could not be tied to it; nothing was migrated` };
    }
    const assigned = assignedProjectUuid ? { assignedProjectUuid } : {};
    // Item D Linux follow-up: the file this connection holds must still be the one at the database's path at each
    // stage that writes (sourceMoved: the path's folder and file identity, as admitted). On POSIX a database renamed
    // while open keeps this connection, and another file can then be put at its path; on Windows a re-pointed .state
    // does the same. Once that is seen nothing more is written, and what was done is reported, not "upgraded".
    const moved = (problem: string, when: string, applied: number[], version: number, kept: VerifiedBackup | null,
      made: string | null): UpgradeOutcome => ({
      status: 'moved', step, applied, version, backup: kept, ...assigned,
      reason: `${request.dbPath} was moved or replaced ${when} (${problem}): the file SAMS `
        + (applied.length > 0 ? `backed up and upgraded to version ${version}` : made ? 'backed up' : 'locked')
        + ' is no longer at that path, '
        + 'and SAMS did not upgrade or write the file now there'
        + (applied.length === 0 && made ? `; the backup made of it, ${made}, is not offered for restore` : '')
        + (kept ? `; its approved pre-migration backup is ${kept.path}` : ''),
    });
    // Withdrawing an approval writes to the database too: its WAL is seen again after it.
    const takeBack = (b: VerifiedBackup, a: Approved): string | null => { const left = withdraw(db, b, a); seeWal(); return left; };

    const vecLoaded = request.vecAvailable ? loadVec(db) : false;
    let backup!: VerifiedBackup;
    let approved: Approved | null = null;
    try {
      // Round 13 (review R12-04): without a destination admitted by the caller (the operator CLI), a backup folder
      // inside the database's own folder (the project's .state/backups, or the CLI's backups/ beside the file) is found
      // through that folder's binding, the one the locked file was opened through: never by resolving its full path
      // again, which a re-pointed .state would lead to another project's archive. A folder outside it, named by a
      // caller that admitted none, is bound when the backup reaches it.
      let destination = request.destination ?? null;
      if (!destination) {
        const dir = resolve(resolveBackupDir(request.config, request.projectRoot, projectUuid));
        const inside = relative(resolve(source.folder.path), dir);
        if (inside !== '' && !inside.startsWith('..') && !isAbsolute(inside)) {
          destination = backupDestinationWithin(BoundDir.of(source.folder), dir);
        }
      }
      const made = await performBackup(db, 0, request.config, request.projectRoot, vecLoaded, true, {
        premigration: step, destination, jobId: request.jobId,
        protectedJobIds: request.protectedJobIds, onStep: hooks.onStep,
      });
      if (!made?.sha256 || !made.contentSha256 || !made.identity || !made.destination || !made.published) {
        throw new Error('the backup step returned no verified file');
      }
      // Round 14 (review R13-S1): reported, recorded and printed at its bound physical address, which a link on the way
      // retired after the upgrade leaves valid; written and withdrawn through the admitted name (`named`).
      const named = made.path;
      backup = {
        path: join(made.published.dir.real, made.published.name),
        sizeBytes: made.sizeBytes, sha256: made.sha256, contentSha256: made.contentSha256,
      };
      held = holdPublished(backup, made.published);
      hooks.onStep?.('after_backup_verified');
      // The last point before the first change: the published name still names the held file, and its bytes are the
      // checked ones. A file that fails here was never approved or recorded, so nothing offers it for a restore; it
      // is left where it is (it may no longer be this sequence's bytes to remove).
      held.confirm('before the upgrade began');
      // Item D Linux follow-up: approved and written only while the locked file is still the one at its path.
      const awayBefore = sourceMoved(source);
      if (awayBefore) return moved(awayBefore, 'during its backup', [], step.fromVersion, null, backup.path);
      wrote = true;
      // The connection's pragmas (WAL mode from here, for a database that was in rollback mode too), before the first
      // record, so every later write is in a WAL this sequence has seen. Round 2: no automatic checkpoint, so nothing of
      // the WAL is folded into the held file until this sequence has checked it is still its own.
      applyConnectionPragmas(db);
      db.exec('PRAGMA wal_autocheckpoint = 0');
      seeWal();
      const approvedAt = new Date().toISOString();
      approved = {
        identity: writePremigrationApproval(named, {
          kind: 'sams-premigration-approval', format: 1, file: basename(named), size_bytes: backup.sizeBytes,
          sha256: backup.sha256, content_sha256: backup.contentSha256, from_version: step.fromVersion,
          to_version: step.toVersion, project_uuid: projectUuid, approved_at: approvedAt,
        }, made.destination),
        destination: made.destination,
        projectUuid,
        backupPath: named,
      };
      // Inside the database too, so the backup can be found without a debug log. It binds nothing: the sequence
      // backs up and migrates the same open file under one lock. A database that cannot take this write could not
      // take the migration either, so a failed write fails the job (and withdraws the approval).
      const q = db.prepare(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`);
      try {
        q.run(PREMIGRATION_RECORD_KEY, JSON.stringify({
          path: backup.path, from_version: step.fromVersion, to_version: step.toVersion, created_at: approvedAt,
          size_bytes: backup.sizeBytes, sha256: backup.sha256, content_sha256: backup.contentSha256,
          approval: premigrationApprovalPath(backup.path),
        }));
      } finally { q.finalize(); }
      // Where this project's backups are, inside the project (K-12), said only now the backup is a recovery point,
      // only while the folder is the admitted one (round 7, review S2), and only into the locked database's own
      // folder as it was admitted and opened (rounds 8 and 10, reviews R7-02, R9-01).
      recordProjectBackupLocation(source, request.projectRoot, dirname(named), made.destination, projectUuid);
      // Round 13 (review R12-03): the handoff from approval to migration ends with the name checked once more.
      held.named('before the upgrade began');
      // Item D Linux follow-up: and the database is still at its path before the first migration; if not, nothing is
      // migrated, and the approval and record just written are taken back.
      const awayApproved = sourceMoved(source);
      if (awayApproved) {
        const left = takeBack(backup, approved);
        return moved(awayApproved + (left ? `; ${left}` : ''), 'before its upgrade began', [], step.fromVersion, null,
          backup.path);
      }
      seeWal();
    } catch (err) {
      const left = approved ? takeBack(backup, approved) : null;
      // Item D Linux follow-up: a failure because the database is no longer at its path (on POSIX SQLite itself refuses
      // to open a rollback journal for a moved file) is said as such.
      const away = sourceMoved(source);
      if (away) {
        return moved(`${away}; ${message(err)}${left ? `; ${left}` : ''}`, 'during its backup', [], step.fromVersion, null,
          backup?.path ?? null);
      }
      return { status: 'backup_failed', step, reason: message(err) + (left ? `; ${left}` : ''), ...assigned };
    }

    let applied: number[];
    let version: number;
    let failure: unknown = null;
    try {
      const { migrationResult } = runProjectMigrations(db, { vecLoaded, dbPath: request.dbPath });
      applied = migrationResult.applied;
      version = migrationResult.current_version;
    } catch (err) {
      failure = err;
      const result = err instanceof ProjectMigrationError ? err.migrationResult : null;
      applied = result?.applied ?? [];
      version = result?.current_version ?? step.fromVersion;
    }
    hooks.onStep?.('after_migrations');
    // Item D Linux follow-up: the migrations' changes go into the held file at once, not left in a WAL at the path.
    // Round 2 (review M1): only from a WAL that is still this sequence's. A checkpoint does not check its frames, so over
    // another program's WAL copied in place it would fold that program's pages into the held file and empty its WAL.
    // Then nothing of it is folded, and the migrations' changes, which were in it, did not reach the held file.
    let unflushed: string | null = null;
    const afterMigrations = walState(walDir, walName, walSeen);
    if (afterMigrations.state === 'changed' || afterMigrations.state === 'unchecked') {
      walChanged = afterMigrations.why;
      walUnchecked = afterMigrations.state === 'unchecked';
    } else {
      unflushed = checkpointHeld(db);
      if (!unflushed) seeWal();
    }
    // Rounds 6 and 7 (reviews R5-01, S1): the backup is a valid rollback only if, now, after the last migration
    // committed (or failed), it still has its checked bytes and its approval is still the one this sequence wrote and
    // still makes it eligible. If not, its approval and record are withdrawn and it is not reported.
    let changed: string | null = null;
    try {
      held!.confirm('during the upgrade');
      changed = approvalProblem(backup, approved!, held!.file);
      // Round 13 (review R12-03): last, the name once more: the file reported is the one whose bytes and approval were
      // just checked (an identity check on the same published binding; no further read).
      if (changed === null) held!.named('during the upgrade');
    } catch (err) { changed = message(err); }
    if (changed !== null) {
      const left = takeBack(backup, approved!);
      changed = `${changed}; it is not offered for restore${left ? ` (${left})` : ''}`;
      samsDebug.warn('backup', 'Pre-migration backup changed during the upgrade; approval withdrawn', {
        dbPath: request.dbPath, backup: backup.path, reason: changed });
    }
    let foreignKeys = false;
    try {
      const fk = db.prepare('PRAGMA foreign_keys');
      try { foreignKeys = (fk.get() as { foreign_keys?: number } | null)?.foreign_keys === 1; } finally { fk.finalize(); }
    } catch (err) {
      samsDebug.warn('backup', 'Foreign-key setting not read after the upgrade', { error: message(err) });
    }
    // Round 2 (review S1): last, after the backup's own checks, the path must still lead to the held file and the WAL at
    // its name must still be its own (or none), or the upgrade is not reported as this database's.
    const away = sourceMoved(source);
    const walAtEnd = walChanged ? null : walState(walDir, walName, walSeen);
    const walProblem = walChanged ?? (walAtEnd && 'why' in walAtEnd ? walAtEnd.why
      : walAtEnd?.state === 'detached' && walAtEnd.atName ? `its WAL ${walDir.at(walName)} was replaced by another file` : null);
    if (away || walProblem) {
      // The migrations reached the held file only if their WAL was folded into it; a WAL SAMS could not check (round 3,
      // review R2-S2: after its folder was renamed) still holds them, beside the held file, as SQLite's own pair.
      const reached = walChanged === null && !unflushed;
      const inHeldWal = !reached && walUnchecked;
      samsDebug.warn('backup', 'Database or its WAL moved or replaced during its upgrade', {
        dbPath: request.dbPath, problem: away, wal: walProblem, applied, version, reached, inHeldWal, unflushed });
      const kept = changed === null ? backup : null;
      const what = [away ? `${request.dbPath} was moved or replaced during its upgrade (${away})` : '', walProblem ?? '']
        .filter(Boolean).join('; ');
      const result = reached
        ? `the migrations reached the file SAMS held, now at version ${version}${away ? ', wherever it now is' : ''}`
        : inHeldWal
          ? `the migrations committed (to version ${version}) in the WAL SAMS held, which it could not check and so did not `
            + 'fold into the file it held itself; that file has them when it is opened with that WAL, so keep the two together'
          : walChanged
            ? `the migrations' changes were in that WAL, so SAMS did not move them into the file it held (at schema `
              + `${step.fromVersion} without them)` + (away ? ''
                : `; that file is still at ${request.dbPath}, and SQLite folds the replaced WAL into it when the connection `
                  + 'closes, as it would without SAMS, so it may be damaged')
            : `the migrations' changes could not all be moved into the file SAMS held (${unflushed})`;
      const committed = reached || inHeldWal;
      return {
        status: 'moved', step, applied: committed ? applied : [], version: committed ? version : step.fromVersion, backup: kept,
        ...assigned,
        reason: `${what}: ${result}` + (away ? `; SAMS did not upgrade or write the file now at ${request.dbPath}` : '')
          + (failure !== null ? `; the upgrade also failed: ${message(failure)}` : '')
          + (changed !== null ? `; its backup was changed too: ${changed}` : '')
          + (kept ? `; its approved pre-migration backup is ${kept.path}` : ''),
      };
    }
    if (failure !== null) {
      return { status: 'migration_failed', step, backup: changed === null ? backup : null,
        ...(changed === null ? {} : { backupProblem: changed }), reason: message(failure), applied, version, ...assigned };
    }
    // From here the database is upgraded: nothing below changes that outcome.
    if (changed !== null) {
      return { status: 'upgraded_without_backup', step, reason: changed, applied, version, foreignKeys, ...assigned };
    }
    // No earlier pre-migration backup is removed (round 7): SAMS never deletes one.
    samsDebug.info('backup', 'Database backed up and upgraded', {
      dbPath: request.dbPath, ...step, backup: backup.path, applied, version,
    });
    return { status: 'upgraded', step, backup, applied, version, foreignKeys, ...assigned };
  } catch (err) {
    return { status: 'refused', stage: 'open', reason: message(err) };
  } finally {
    if (held) { try { held.held.close(); } catch { /* the outcome stands */ } }
    // Item D Linux follow-up: every change this sequence made is in the held file before it closes (checkpointHeld),
    // but only from a WAL that is still its own (round 2, review M1).
    if (wrote && !walChanged) {
      const now = walState(walDir, walName, walSeen);
      const left = 'why' in now ? now.why : checkpointHeld(db);
      if (left) samsDebug.warn('backup', 'Changes not checkpointed before the upgrade connection closed', { dbPath: request.dbPath, error: left });
    }
    // Round 2 (review M3): SQLite's close deletes `<database>-wal` by name once it has checkpointed. On Windows that name
    // goes through a `.state` link as it is now, so after a re-point it would delete another project's WAL. With
    // SQLITE_FCNTL_PERSIST_WAL it never deletes by name. Round 3 (review R2-M1, R2-S1; session 1's duty 3): only when the
    // path no longer leads to the held file. While it does, the `-wal` at the held database's own name in its own folder
    // is that database's under SQLite's naming, so SQLite's close clears that name as it does without SAMS: which also
    // removes another file renamed over it (R2-M1), and a WAL left by an early exit before the pragmas (R2-S1).
    const awayAtClose = sourceMoved(source);
    if (awayAtClose) {
      try { db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1); } catch (err) {
        samsDebug.warn('backup', 'Could not keep the upgrade connection from deleting its WAL by name', { dbPath: request.dbPath, error: message(err) });
      }
    }
    try { db.close(); } catch { /* the outcome stands */ }
    // With the path led elsewhere, the empty WAL that close kept is then removed, as SQLite's own close would have done:
    // only the file this connection held (by identity, in the held file's folder as admitted) and only while it is
    // empty. Anything else at that name, or a WAL with frames, is left where it is.
    const last = walSeen as WalSeen | null;
    if (last && awayAtClose) {
      try {
        const file = new BoundFile(walDir, walName, last.identity);
        walDir.unlink(file, () => { if (file.size() !== 0) throw new Error(`${file.path} is not empty`); });
      } catch { /* left where it is: an empty WAL is opened as an empty log */ }
    }
  }
}
