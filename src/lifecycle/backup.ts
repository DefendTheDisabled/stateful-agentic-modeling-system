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
 * ⚠ Job id in temp filenames prevents concurrent-backup races (CP-stm-086 D8; the process id
 *   remains the default job id for direct callers)
 * ⚠ Change-gated: no backup created when nothing changed (D7)
 * ⚠ Duplicate guard: at most one backup per global session_index
 * ⚠ Primary session counting: only user-initiated sessions, not subagent sessions
 *
 * CP-stm-086 D8: the plugin no longer runs a backup on the main thread. `runStartupBackup`
 * evaluates the triggers below from cheap metadata reads (`evaluateProjectBackupTriggers`,
 * `evaluateFederationBackupDue`) and `backup-launcher.ts` starts a Worker (`backup-worker.ts`)
 * that runs `performBackup` / `runFederationBackup` on its own connections. The
 * completed-result APIs here (`performBackup`, `checkAndRunBackup`, `checkCalendarCeiling`,
 * `checkFederationBackup`) keep their contracts for direct callers and tests.
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, unlinkSync, statSync, statfsSync, renameSync, readFileSync, writeFileSync,
  openSync, writeSync, fsyncSync, closeSync, linkSync, copyFileSync, readSync, fstatSync, lstatSync,
  constants as fsConstants } from 'node:fs';
import { projectSchemaProblem } from '../core/stamp-check.js';
import { canonicalStoragePath } from '../host/v2/project-roots.js';
import { basename, dirname, join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { samsDebug } from '../core/debug.js';
import {
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  BACKUP_TIMEOUT_MS,
  BACKUP_BROTLI_QUALITY,
  BACKUP_BROTLI_MAX_SIZE,
  BACKUP_MARKER_MAX_AGE_MS,
  BACKUP_TEMP_MAX_AGE_MS,
} from '../constants.js';
import { tryBeginImmediate } from '../core/short-busy.js';
import { resetSearchCoverageForCopy } from '../core/search-coverage-schema.js';
import { markLegacySourcesPending, normalizeBackupSpaceFamilies } from './space-switch.js';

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
  /** A pre-migration backup's SHA-256 of the bytes it checked and published (release item D, round 5). */
  sha256?: string;
  /** A pre-migration backup's SHA-256 of the database image it holds: for a .db.br, decompressed (round 6). */
  contentSha256?: string;
  /** A pre-migration backup's published file (round 6): the sequence holds and re-reads exactly this file. */
  identity?: FileIdentity;
  /** The folder it was published in, as admitted (round 6): its approval goes there, under the same check. */
  destination?: AdmittedBackupDestination;
}

/**
 * CP-stm-086 D8: named steps of a backup job, for interruption tests. `after_backup_verified` and `after_migrations`
 * are the backup-and-upgrade sequence's steps just before and just after it migrates (premigration-upgrade.ts).
 */
export type BackupStep = 'after_vacuum_into' | 'after_clean' | 'after_validate' | 'after_compress' | 'after_publish'
  | 'after_metadata' | 'after_backup_verified' | 'after_migrations';

/**
 * Release item D (round 5, review R4-04): a backup folder the host admitted under its storage policy (release item M,
 * host/v2/project-roots.ts), as given and as it resolved then (junctions followed, existing ancestors resolved). The
 * job writes, creates and prunes only there, and checks before each that the folder still resolves to the same place.
 */
export interface AdmittedBackupDestination {
  dir: string;
  resolved: string;
}

/** The admitted destination for `dir` as it resolves now. */
export function admittedBackupDestination(dir: string): AdmittedBackupDestination {
  return { dir: resolve(dir), resolved: canonicalStoragePath(dir) };
}

/**
 * Throws unless `dir` is the admitted destination and still resolves where it did when it was admitted: a folder
 * swapped for a junction or link to somewhere else since is refused before anything is created, written or removed.
 */
export function assertBackupDestination(destination: AdmittedBackupDestination, dir: string, when: string): void {
  if (!sameFile(dir, destination.dir)) {
    throw new Error(`the backup folder ${dir} is not the folder that was checked (${destination.dir}); nothing was ${when}`);
  }
  let now: string;
  try { now = canonicalStoragePath(dir); } catch (err) {
    throw new Error(`the backup folder ${dir} could not be resolved (${err instanceof Error ? err.message : String(err)}); nothing was ${when}`);
  }
  if (now !== destination.resolved) {
    throw new Error(`the backup folder ${dir} now leads to ${now}, not to ${destination.resolved} where it led when it was `
      + `checked; nothing was ${when}`);
  }
}

/** CP-stm-086 D8: per-job options. All optional; direct callers pass none. */
export interface BackupJobOptions {
  /** Job id used in temp names and the `backup_started_at` marker (default: the process id). */
  jobId?: string;
  /** Job ids known to be active elsewhere in this process; their temps are never swept. */
  protectedJobIds?: readonly string[];
  /** Test seam: called after each named step. A Worker test exits there to model a kill. */
  onStep?: (step: BackupStep) => void;
  /** Clock for the aged-temp sweep and marker reads (tests). */
  now?: () => number;
  /** CP-stm-106 fault seam: runs inside the copy's per-table drop savepoint. */
  onVectorTableDropped?: (table: string) => void;
  /**
   * The backup taken immediately before migrations change an existing database (premigration-backup.ts). It has its
   * own file name, so the periodic rotation never removes it; it skips the change gate and duplicate guard, leaves the
   * periodic metadata alone, and is published create-only. It is not yet a recovery point: the backup-and-upgrade
   * sequence approves and records it only once it has confirmed the published bytes (round 6, review R5-01).
   */
  premigration?: PremigrationStep;
  /** The folder the host admitted for this backup (release item D, round 5); checked before every write there. */
  destination?: AdmittedBackupDestination | null;
  /**
   * Where the database was as the caller opened it (openBound; round 9, review R8-03). A periodic backup records its
   * folder in the project only with it: a direct call without it writes no record.
   */
  source?: SourceLocation | null;
}

/** The schema versions a pre-migration backup protects: the stamped version and this build's last migration. */
export interface PremigrationStep {
  fromVersion: number;
  toVersion: number;
}

/** File-name prefixes: periodic backups, and the backups taken before a migration. */
export const BACKUP_FILE_PREFIX = 'sams-backup-';
export const PREMIGRATION_BACKUP_PREFIX = 'sams-premigration-';

/**
 * `sams-premigration-<UTC time to the millisecond>-v<from>-v<to>-<random>.db`: the time first, so names sort in the
 * order they were taken; the versions, so a user can see which upgrade the file precedes; a random part, so two jobs
 * never publish to one name.
 */
export function premigrationBackupFileName(step: PremigrationStep, at: number): string {
  return `${PREMIGRATION_BACKUP_PREFIX}${fileTime(at)}-v${step.fromVersion}-v${step.toVersion}-${nonce()}.db`;
}

/** Bytes as a reader would say them. */
export function describeSize(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.ceil(bytes / 1024 ** 2))} MB`;
}

/**
 * Free space a backup needs in its folder before it starts (design review K-05): the first step, VACUUM INTO, copies
 * every live page of the database and its write-ahead log, so their size plus a small margin. The later steps check
 * again for what they need (performBackup): the cleaned copy's own VACUUM and the compressed file are skipped, not
 * started, when the folder is short of room for them. Not counted: SQLite's temporary files in the system temporary
 * folder, and growth of the live write-ahead log while the copy holds its read snapshot.
 */
export function backupSpaceNeeded(dbPath: string): number {
  let bytes = 0;
  for (const path of [dbPath, `${dbPath}-wal`]) { try { bytes += statSync(path).size; } catch { /* absent */ } }
  return backupSpaceNeededFor(bytes);
}

/** {@link backupSpaceNeeded} for a database and log of this many bytes together. */
export function backupSpaceNeededFor(bytes: number): number {
  return bytes + spaceMargin(bytes);
}

function spaceMargin(bytes: number): number {
  return Math.max(32 * 1024 ** 2, Math.ceil(bytes * 0.05));
}

/** Free bytes in `dir`, or null when they cannot be read (the step then goes ahead and fails on its own if full). */
function readFree(dir: string): number | null {
  try { return freeBytes(dir); } catch (err) {
    samsDebug.warn('backup', 'Free space could not be read', { dir, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Test seam: the free bytes a folder reports. */
let freeBytes = (dir: string): number => { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); };
export function setFreeSpaceProbeForTests(probe: ((dir: string) => number) | null): void {
  freeBytes = probe ?? ((dir: string) => { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); });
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

/**
 * The folder a project's backups go to (release item D, design review K-12). By default the project's own
 * `.state/backups`. A configured `backup_path` may be shared by several projects, so each project gets its own
 * folder under it, named by its project UUID (or, lacking one, a digest of its root path): one project's backups can
 * never replace or rotate away another's. `scripts/restore-backup.ts` resolves the same folder.
 */
export function resolveBackupDir(config: BackupConfig, projectRoot: string, projectUuid?: string | null): string {
  if (!config.backupPath) return join(projectRoot, '.state', 'backups');
  return join(config.backupPath, backupNamespace(projectRoot, projectUuid));
}

/**
 * The per-project folder name under a configured `backup_path`: the project UUID and a digest of the project's
 * folder path. The UUID alone is not enough (review D-04): a project folder copied with its `.state` keeps the UUID,
 * and the two copies would then rotate away each other's backups. A moved project starts a new folder; its earlier
 * one is kept as it was (`restore-backup.ts --backup-dir` lists it).
 */
export function backupNamespace(projectRoot: string, projectUuid?: string | null): string {
  const key = resolve(projectRoot).replace(/[\\/]+/g, '/');
  const digest = createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex');
  if (projectUuid && /^[A-Za-z0-9-]{8,64}$/.test(projectUuid)) return `${projectUuid}-${digest.slice(0, 8)}`;
  return `project-${digest.slice(0, 16)}`;
}

/** Inside `.state`: the folder this project's backups were last written to (restore-backup.ts reads it). */
export const BACKUP_LOCATION_FILE = 'backup-location.json';

/**
 * Round 8 (review R7-02): the folder a project database was opened in (`<project>/.state`), where that folder resolved
 * then (junctions followed), and the database file's identity then. The backup-folder record is written into that
 * folder, and only while it still resolves to the same place and its database name still leads to that same file:
 * never into another project's `.state` that a re-pointed junction now leads to.
 *
 * Round 10 (review R9-01): it is also the binding of a project database to the authority that admitted it. The v2 host
 * takes it where it admits the project's storage and reads the database's plan, and carries it with the work: the
 * backup-and-upgrade sequence, the main connections and the periodic backup Worker each compare it with the file they
 * opened ({@link sourceProblem}) before their first write, and refuse a different one.
 *
 * Round 11 (review R10 SHOULD on file links): `file` is where the database file itself resolves (a link at the
 * database's name followed, as SQLite follows it). SAMS treats a link there as the database it points to: the binding
 * is of that file and its physical place, and the restore script restores that file (scripts/restore-backup.ts).
 */
export interface SourceLocation {
  dbPath: string;
  stateDir: string;
  resolved: string;
  /** The database file's own canonical path, links followed (round 11). */
  file: string;
  identity: FileIdentity;
}

/** Where `dir` resolves now (junctions followed; a missing tail kept), or null when that cannot be told. */
export function folderResolution(dir: string): string | null {
  try { return canonicalStoragePath(dir); } catch { return null; }
}

/** The canonical path a database file named `name` has when it sits in the canonical folder `resolved` itself. */
export function canonicalFileIn(resolved: string, name: string): string {
  const path = join(resolved, name);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/**
 * The identity of the file `path` leads to (a link to the database followed, as SQLite follows it), or null when it is
 * not a file that can be told.
 */
function databaseIdentityAt(path: string): FileIdentity | null {
  let s;
  try { s = statSync(path, { bigint: true }); } catch { return null; }
  return s.isFile() ? { dev: s.dev, ino: s.ino } : null;
}

/** Where the database at `dbPath` is now, or null when that cannot be told (no such file, not a file, unresolvable). */
export function sourceLocation(dbPath: string): SourceLocation | null {
  try {
    const path = resolve(dbPath);
    const identity = databaseIdentityAt(path);
    if (identity === null) return null;
    const stateDir = dirname(path);
    return { dbPath: path, stateDir, resolved: canonicalStoragePath(stateDir), file: canonicalStoragePath(path), identity };
  } catch { return null; }
}

/** The same database, in the same place: two readings of {@link sourceLocation} agree. */
export function sameSourceLocation(a: SourceLocation, b: SourceLocation): boolean {
  return a.dbPath === b.dbPath && a.resolved === b.resolved && a.file === b.file && sameIdentity(b.identity, a.identity);
}

/**
 * Why `found` (the database as a connection opened it, or as its path leads now) is not the database `expected` names,
 * or null when it is (round 10, review R9-01). `found` null: the file could not be located the same way twice around
 * the open, so which file was opened cannot be told.
 */
export function sourceProblem(expected: SourceLocation, found: SourceLocation | null): string | null {
  if (!found) return `${expected.dbPath} was moved or re-pointed while it was opened, so which file was opened cannot be told`;
  if (found.dbPath !== expected.dbPath) return `${found.dbPath} is not ${expected.dbPath}`;
  if (found.resolved !== expected.resolved) {
    return `${expected.stateDir} now leads to ${found.resolved}, not to ${expected.resolved} where SAMS admitted the database`;
  }
  if (found.file !== expected.file) {
    return `${expected.dbPath} now leads to ${found.file}, not to ${expected.file}, the file SAMS admitted`;
  }
  if (!sameIdentity(found.identity, expected.identity)) {
    return `${expected.dbPath} is now another file than the database SAMS admitted`;
  }
  return null;
}

/**
 * Round 9 (review R8-03): open the database at `dbPath` through `open`, reading where it is just before and just after
 * the open. The location is returned only when both readings agree, so it names the file the connection opened (a
 * path re-pointed around the open gives none). The one binding the backup-folder record is written by: the
 * backup-and-upgrade sequence and the periodic backup Worker both open through it.
 */
export function openBound<T>(dbPath: string, open: () => T): { opened: T; source: SourceLocation | null } {
  const before = sourceLocation(dbPath);
  const opened = open();
  const after = sourceLocation(dbPath);
  return { opened, source: before && after && sameSourceLocation(before, after) ? after : null };
}

// ─── Project identity (round 9, reviews R8-01, R8-02) ───────

/** A project UUID as an identity: a non-empty string, else null. A missing UUID is never an identity. */
export function positiveProjectUuid(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * A database's project identity: its `project_meta.project_uuid` when that is a non-empty string, else null. Throws
 * when `project_meta` cannot be read (not a SAMS project database, or damaged). The one reader of a database's
 * identity for recovery: the backup-and-upgrade sequence on its locked connection, the pre-migration copy's check,
 * the restore script's live database and the image it stages.
 */
export function projectIdentityOf(db: Database): string | null {
  const q = db.prepare("SELECT value FROM project_meta WHERE key = 'project_uuid'");
  try { return positiveProjectUuid((q.get() as { value?: unknown } | null)?.value); } finally { q.finalize(); }
}

/**
 * What the live database itself says about its project (round 10, review R9-03): there is none at the path (`absent`);
 * it is a readable SQLite database, with its positive project UUID or none (`uuid` null; `noMetadata` when it has no
 * `project_meta` table at all); or something is there that cannot be read as one (`unreadable`: damaged, not a
 * database, locked, not permitted).
 */
export type LiveIdentity =
  | { state: 'absent' }
  | { state: 'readable'; uuid: string | null; noMetadata: boolean }
  | { state: 'unreadable'; reason: string };

/** Read {@link LiveIdentity} from `dbPath`, read-only. Only a path with nothing at it is `absent`. */
export function liveIdentity(dbPath: string): LiveIdentity {
  try { lstatSync(dbPath); } catch (err) {
    if (errorCode(err) === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const table = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'");
      let found: unknown;
      try { found = table.get(); } finally { table.finalize(); }
      if (!found) return { state: 'readable', uuid: null, noMetadata: true };
      return { state: 'readable', uuid: projectIdentityOf(db), noMetadata: false };
    } finally { db.close(); }
  } catch (err) { return { state: 'unreadable', reason: err instanceof Error ? err.message : String(err) }; }
}

/** The project being recovered, as {@link recoveryIdentity} decides it. */
export interface RecoveryIdentity {
  /** Its project UUID, or null when no positive identity exists: no pre-migration backup is then offered. */
  uuid: string | null;
  /** Where the identity came from, or why there is none. */
  basis: string;
  /** Set when the live database and SAMS's record of this project disagree: the recorded folder is then not used. */
  conflict: string | null;
  /** The live database as read for this decision; a restore confirms it again on the database it replaces. */
  live: LiveIdentity;
  /** SAMS's record as read for this decision (read once; the restore script's folder choice uses this reading). */
  recorded: RecordedBackupLocation | null;
}

/**
 * The one decision of which project a restore recovers (rounds 9 and 10). A live database at the path governs: its
 * positive project UUID, or none. SAMS's record (`.state/backup-location.json`, written for this project folder)
 * supplies the UUID only when there is no database at the path at all (round 10, review R9-03): a readable database
 * without a project UUID or without a `project_meta` table, and one that cannot be read (damaged, locked, not a
 * database), have no identity, and the record is not used in their place. When the record names a project and the
 * live database is another one or has none, `conflict` says so. With no positive identity nothing is matched: two
 * databases without a UUID are not one project.
 */
export function recoveryIdentity(projectRoot: string, dbPath: string): RecoveryIdentity {
  const recorded = readBackupLocation(projectRoot);
  const recordUuid = recorded?.current ? recorded.projectUuid ?? null : null;
  const live = liveIdentity(dbPath);
  const record = `SAMS's record of this project's backup folder (.state/${BACKUP_LOCATION_FILE}) was written for project`;
  if (live.state === 'absent') {
    return recordUuid
      ? { uuid: recordUuid, basis: `.state/${BACKUP_LOCATION_FILE}, as ${dbPath} does not exist`, conflict: null, live, recorded }
      : { uuid: null, basis: `${dbPath} does not exist, and SAMS has no record naming this project`, conflict: null, live, recorded };
  }
  if (live.state === 'readable' && live.uuid !== null) {
    return { uuid: live.uuid, basis: dbPath, live, recorded, conflict: recordUuid && recordUuid !== live.uuid
      ? `the live database ${dbPath} is project ${live.uuid}, but ${record} ${recordUuid}` : null };
  }
  const none = live.state === 'readable'
    ? `the live database ${dbPath} has no project UUID${live.noMetadata ? ' (it has no project_meta table)' : ''}`
    : `the live database ${dbPath} cannot be read (${live.reason})`;
  return { uuid: null, basis: none, live, recorded, conflict: recordUuid
    ? `${none}, but ${record} ${recordUuid}; SAMS uses that record only when no database is at ${dbPath}` : null };
}

/** Why the database is no longer where `source` found it, or null when it still is. */
export function sourceMoved(source: SourceLocation): string | null {
  const now = sourceLocation(source.dbPath);
  return now ? sourceProblem(source, now) : `${source.dbPath} no longer leads to a database file whose identity can be told`;
}

/**
 * Record `backupDir` for the project whose own database (`<project>/.state/sams.db`) was backed up: inside the
 * project, so the restore script finds the backups without repeating the configuration lookup, and still finds them if
 * the database itself is lost. With it, where the folder resolved (the restore script refuses to follow it once it
 * leads elsewhere) and the project's UUID (the only project whose pre-migration backups it offers; round 8, review
 * R7-01). Written only while the backup folder is the admitted one, and only into the database's own folder as it was
 * when the database was opened (`source`, from {@link openBound}; reviews R7-02, R8-03), through a temp this call
 * creates and alone removes. Only for a project with a positive identity (round 9). A backup of some other file (the
 * operator CLI's) must not repoint it (R2-03). Best effort: the backup itself is what matters. The only code that
 * writes `backup-location.json`; the backup-and-upgrade sequence and the periodic backup call it.
 */
export function recordProjectBackupLocation(source: SourceLocation | null, projectRoot: string, backupDir: string,
  destination: AdmittedBackupDestination, projectUuid: string | null): void {
  if (!source || !sameFile(source.dbPath, join(projectRoot, '.state', 'sams.db'))) return;
  const target = join(source.stateDir, BACKUP_LOCATION_FILE);
  const notWritten = (reason: string) => samsDebug.warn('backup', 'Backup folder record not written', { file: target, reason });
  if (!positiveProjectUuid(projectUuid)) { notWritten('the database has no project UUID'); return; }
  try { assertBackupDestination(destination, backupDir, 'recorded'); } catch (err) {
    notWritten(err instanceof Error ? err.message : String(err));
    return;
  }
  const moved = sourceMoved(source);
  if (moved) { notWritten(moved); return; }
  const temp = `${target}.${process.pid}-${nonce()}.tmp`;
  let identity: FileIdentity | null = null;
  try {
    const fd = openSync(temp, 'wx');
    try {
      identity = identityOfDescriptor(fd);
      writeAllDurably(fd, Buffer.from(JSON.stringify({ folder: resolve(backupDir), resolved: destination.resolved,
        project: resolve(projectRoot), project_uuid: projectUuid, written_at: new Date().toISOString() }, null, 2) + '\n'));
    } finally { closeSync(fd); }
    // Round 11: checked again before every attempt of the rename, retries included.
    const own = identity!;
    renameWithRetry(temp, target, () => {
      const before = sourceMoved(source);
      if (before) throw new Error(before);
      if (!sameIdentity(identityAt(temp), own)) throw new Error(`${temp} is no longer the file this backup wrote`);
    });
  } catch (err) {
    // Its own temp only, removed only while the folder is still the database's; else left and named.
    const removable = identity !== null && sourceMoved(source) === null && sameIdentity(identityAt(temp), identity);
    if (removable) unlinkQuiet(temp);
    notWritten(`${err instanceof Error ? err.message : String(err)}${identity && !removable ? `; ${temp} was left as it is` : ''}`);
  }
}

/** The record {@link recordProjectBackupLocation} wrote, read back. */
export type RecordedBackupLocation =
  /** Written for this project folder: where its backups went, where that folder then resolved, and its project UUID. */
  | { folder: string; current: true; resolved?: string; projectUuid?: string }
  /** Written for another folder (it came with a copied or moved project): only a candidate. */
  | { folder: string; current: false; writtenFor: string };

/**
 * The folder SAMS last recorded for this project: `current` when it was written for this project folder (with where
 * that folder resolved and the project's UUID, when recorded); `other` (with the folder it was written for) when it
 * came with a copied or moved project; null when there is none.
 */
export function readBackupLocation(projectRoot: string): RecordedBackupLocation | null {
  try {
    const value = JSON.parse(readFileSync(join(projectRoot, '.state', BACKUP_LOCATION_FILE), 'utf8')) as
      { folder?: unknown; project?: unknown; resolved?: unknown; project_uuid?: unknown };
    if (typeof value.folder !== 'string' || value.folder.length === 0) return null;
    const writtenFor = typeof value.project === 'string' ? value.project : '';
    if (!sameFile(writtenFor, projectRoot)) {
      return { folder: value.folder, current: false, writtenFor: writtenFor || 'an unrecorded folder' };
    }
    return {
      folder: value.folder, current: true,
      ...(typeof value.resolved === 'string' && value.resolved ? { resolved: value.resolved } : {}),
      ...(positiveProjectUuid(value.project_uuid) ? { projectUuid: value.project_uuid as string } : {}),
    };
  } catch { return null; }
}

/** Two paths name the same file or folder (resolved; case-folded on Windows). */
function sameFile(a: string, b: string): boolean {
  if (!a || !b) return false;
  const norm = (path: string) => { const full = resolve(path); return process.platform === 'win32' ? full.toLowerCase() : full; };
  return norm(a) === norm(b);
}

/**
 * Flush a folder's entries (a just-published file's name) on platforms that support it. A failure fails the backup
 * (review round 3): a backup whose name may not survive a crash is not one an upgrade can rely on. Windows cannot
 * open a folder to flush it, so there this is no barrier at all: the name's survival of a power loss rests on NTFS's
 * own metadata journaling, which is not proved here (review round 4; the file's bytes are flushed on every platform).
 * The POSIX flush is exercised through the test seam, not yet on a real Linux filesystem.
 */
function syncDirectory(dir: string): void {
  try {
    if (directorySyncForTests) { directorySyncForTests(dir); return; }
    if (process.platform === 'win32') return;
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (err) {
    throw new Error(`the backup folder ${dir} could not be flushed to disk (${err instanceof Error ? err.message : String(err)})`);
  }
}

let directorySyncForTests: ((dir: string) => void) | null = null;
/** Tests only: stand in for the folder flush (which Windows skips), to make it fail or record what it flushes. */
export function setDirectorySyncForTests(sync: ((dir: string) => void) | null): void {
  directorySyncForTests = sync;
}

/**
 * Create the backup folder and any missing parents. Returns the folders whose entries must be flushed for the new
 * ones to survive a crash: each created folder's parent, oldest first (empty when nothing was created).
 */
function makeBackupDir(dir: string): string[] {
  const first = mkdirSync(dir, { recursive: true });
  if (!first) return [];
  const created: string[] = [];
  for (let at = resolve(dir); ; at = dirname(at)) {
    created.unshift(at);
    if (sameFile(at, first) || dirname(at) === at) break;
  }
  return created.map(path => dirname(path));
}

/** Write all of `data` through `fd` and flush it to the disk. */
function writeAllDurably(fd: number, data: Uint8Array): void {
  let written = 0;
  while (written < data.length) written += writeSync(fd, data, written, data.length - written);
  fsyncSync(fd);
}

/** Everything readable through `fd` from its start. */
function readAll(fd: number): Buffer {
  const size = Number(fstatSync(fd).size);
  const buffer = Buffer.allocUnsafe(size);
  let position = 0;
  while (position < size) {
    const read = readSync(fd, buffer, position, size - position, position);
    if (read === 0) break;
    position += read;
  }
  return position === size ? buffer : buffer.subarray(0, position);
}

/** SHA-256 of a file's bytes, read through one descriptor (the restore script checks a staged copy with it). */
export function sha256OfFile(path: string): { sha256: string; bytes: number } {
  const fd = openSync(path, 'r');
  try { return sha256OfDescriptor(fd); } finally { closeSync(fd); }
}

/** SHA-256 of everything readable through `fd` from its start. */
export function sha256OfDescriptor(fd: number): { sha256: string; bytes: number } {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    const read = readSync(fd, chunk, 0, chunk.length, position);
    if (read === 0) break;
    hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    position += read;
  }
  return { sha256: hash.digest('hex'), bytes: position };
}

// ─── Files a backup job owns (release item D round 6, review R5-02) ───

/** A file's identity on its volume: what a name must still lead to before a job touches that file again. */
export interface FileIdentity { dev: bigint; ino: bigint }

function identityOfDescriptor(fd: number): FileIdentity {
  const s = fstatSync(fd, { bigint: true });
  return { dev: s.dev, ino: s.ino };
}

/** What `path` itself is now (links not followed): a file's identity, `'other'` (a folder, a link), or null. */
function identityAt(path: string): FileIdentity | 'other' | null {
  let s;
  try { s = lstatSync(path, { bigint: true }); } catch { return null; }
  return s.isFile() ? { dev: s.dev, ino: s.ino } : 'other';
}

function sameIdentity(a: FileIdentity | 'other' | null, b: FileIdentity): boolean {
  return a !== null && a !== 'other' && a.dev === b.dev && a.ino === b.ino;
}

/**
 * The files one backup job makes in its folder, and only those (review R5-02). Each is created by the job, create-only,
 * and its identity kept. Before the job opens, reads, publishes or removes one again, the folder must still resolve
 * where it was admitted and the name must still lead to that same file. Failure cleanup removes only such files: one
 * whose folder has moved, or whose name now leads elsewhere, is left where it is and named in the error, so nothing is
 * ever read, changed or deleted through a redirected folder. (A redirect between a check and the very next call is not
 * covered: these guard two ordinary local storage scopes, not against a hostile process of the same user.)
 */
class JobFiles {
  private readonly owned = new Map<string, FileIdentity>();
  constructor(private readonly dir: string, readonly destination: AdmittedBackupDestination) {}

  /** Throws unless the folder is still the admitted one and `path` still leads to the file this job made there. */
  check(path: string, when: string): void {
    assertBackupDestination(this.destination, this.dir, when);
    const expected = this.owned.get(path);
    if (!expected) throw new Error(`${path} is not a file this backup made; nothing was ${when}`);
    if (!sameIdentity(identityAt(path), expected)) {
      throw new Error(`${path} is no longer the file this backup made; nothing was ${when}`);
    }
  }

  /** Create `path`, refusing an existing file: empty (SQLite's VACUUM INTO then writes it), or `data`, flushed. */
  create(path: string, data?: Uint8Array): void {
    assertBackupDestination(this.destination, this.dir, 'created');
    const fd = openSync(path, 'wx');
    try {
      this.owned.set(path, identityOfDescriptor(fd));
      if (data) writeAllDurably(fd, data);
    } finally { closeSync(fd); }
  }

  /** Use this job's file through one descriptor, checked to be that file. */
  private through<T>(path: string, when: string, flags: string, use: (fd: number) => T): T {
    this.check(path, when);
    const fd = openSync(path, flags);
    try {
      if (!sameIdentity(identityOfDescriptor(fd), this.owned.get(path)!)) {
        throw new Error(`${path} is no longer the file this backup made; nothing was ${when}`);
      }
      return use(fd);
    } finally { closeSync(fd); }
  }

  read(path: string): Buffer { return this.through(path, 'read', 'r', readAll); }
  hash(path: string): { sha256: string; bytes: number } { return this.through(path, 'read', 'r', sha256OfDescriptor); }
  size(path: string): number { return this.through(path, 'read', 'r', fd => Number(fstatSync(fd).size)); }
  flush(path: string): void { this.through(path, 'flushed', 'r+', fsyncSync); }

  /**
   * Publish this job's temp at `to`. Create-only (review R4-01) for a pre-migration backup: a hard link, then the temp
   * name removed, or, where the folder's filesystem has no hard links, an exclusive copy, flushed; an existing file at
   * `to` is never replaced. A periodic backup is renamed into place, as before. Returns the published file's identity.
   */
  publish(from: string, to: string, createOnly: boolean): FileIdentity {
    this.flush(from); // its bytes on disk first (a raw copy has not been flushed otherwise)
    this.check(from, 'published');
    let published = this.owned.get(from)!;
    if (!createOnly) {
      renameWithRetry(from, to, () => this.check(from, 'published'));
      this.owned.delete(from);
    } else {
      try {
        linkSync(from, to);
      } catch (err) {
        const code = errorCode(err);
        if (code === 'EEXIST') throw new Error(`${to} already exists; a backup never replaces a file`);
        if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EXDEV' && code !== 'EPERM' && code !== 'EINVAL') throw err;
        copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
        const fd = openSync(to, 'r+');
        try { fsyncSync(fd); published = identityOfDescriptor(fd); } finally { closeSync(fd); }
      }
      this.remove(from);
    }
    if (!sameIdentity(identityAt(to), published)) throw new Error(`${to} is not the file this backup just published`);
    return published;
  }

  remove(path: string): void {
    unlinkWithRetry(path, () => this.check(path, 'removed'));
    this.owned.delete(path);
  }

  /** Remove every temp this job still owns, as {@link check} allows; returns those left in place, with why. */
  cleanup(): string[] {
    const left: string[] = [];
    for (const [path, identity] of [...this.owned]) {
      try {
        assertBackupDestination(this.destination, this.dir, 'removed');
        const now = identityAt(path);
        if (now === null) { this.owned.delete(path); continue; }
        if (!sameIdentity(now, identity)) throw new Error('its name now leads to another file');
        // Round 11: the folder and the file are checked again before every attempt.
        unlinkWithRetry(path, () => {
          assertBackupDestination(this.destination, this.dir, 'removed');
          if (!sameIdentity(identityAt(path), identity)) throw new Error('its name now leads to another file');
        });
        this.owned.delete(path);
      } catch (err) {
        left.push(`${path} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return left;
  }
}

// ─── Pre-migration backup approval (release item D round 6, review R5-01) ───

/**
 * A pre-migration backup becomes a recovery point only with its approval beside it: `<backup file>.approval.json`,
 * written create-only by the backup-and-upgrade sequence once it has re-read the published file and found the bytes it
 * checked. A file that failed that check never gets one; one the sequence later finds changed has it withdrawn. The
 * restore script lists and restores a pre-migration backup only with an approval, and only when the bytes it stages
 * have the approved digest.
 */
export const PREMIGRATION_APPROVAL_SUFFIX = '.approval.json';

export interface PremigrationApproval {
  kind: 'sams-premigration-approval';
  format: 1;
  /** The backup's file name in the same folder. */
  file: string;
  /** The published file, as it was approved. */
  size_bytes: number;
  sha256: string;
  /** The database image it holds (a .db.br decompressed): what a restore stages and must find. */
  content_sha256: string;
  from_version: number;
  to_version: number;
  project_uuid: string | null;
  approved_at: string;
}

export function premigrationApprovalPath(backupPath: string): string {
  return backupPath + PREMIGRATION_APPROVAL_SUFFIX;
}

/** Write a confirmed backup's approval, create-only and flushed, in its admitted folder. Returns its identity. */
export function writePremigrationApproval(backupPath: string, approval: PremigrationApproval,
  destination: AdmittedBackupDestination): FileIdentity {
  const dir = dirname(backupPath);
  assertBackupDestination(destination, dir, 'approved');
  const path = premigrationApprovalPath(backupPath);
  const fd = openSync(path, 'wx');
  let identity: FileIdentity | null = null;
  let failure: unknown = null;
  try {
    identity = identityOfDescriptor(fd);
    writeAllDurably(fd, Buffer.from(JSON.stringify(approval, null, 2) + '\n'));
  } catch (err) { failure = err; } finally { closeSync(fd); }
  if (failure === null && identity !== null) {
    try { syncDirectory(dir); } catch (err) { failure = err; }
  }
  if (failure !== null || identity === null) {
    // Its own file only (a failed job leaves no approval): removed while the folder and name still lead to it.
    if (identity && withdrawPremigrationApproval(backupPath, identity, destination) !== null) {
      samsDebug.warn('backup', 'A failed approval could not be removed', { path });
    }
    throw new Error(`the approval for ${backupPath} could not be written (${failure instanceof Error ? failure.message : String(failure)})`);
  }
  return identity;
}

/**
 * Withdraw an approval written by {@link writePremigrationApproval}: removed only while its folder is the admitted one
 * and its name still leads to that file. Returns null when removed (or already gone), else why it was left.
 */
export function withdrawPremigrationApproval(backupPath: string, identity: FileIdentity,
  destination: AdmittedBackupDestination): string | null {
  const path = premigrationApprovalPath(backupPath);
  try {
    assertBackupDestination(destination, dirname(backupPath), 'removed');
    const now = identityAt(path);
    if (now === null) return null;
    if (!sameIdentity(now, identity)) return `${path} now leads to another file, which was left as it is`;
    // Round 11: checked again before every attempt, retries included.
    unlinkWithRetry(path, () => {
      assertBackupDestination(destination, dirname(backupPath), 'removed');
      if (!sameIdentity(identityAt(path), identity)) throw new Error(`${path} now leads to another file, which was left as it is`);
    });
    return null;
  } catch (err) {
    return `${path} could not be removed (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** The approval beside a pre-migration backup, or why there is none a restore accepts. */
export function readPremigrationApproval(backupPath: string): { approval: PremigrationApproval } | { problem: string } {
  const path = premigrationApprovalPath(backupPath);
  let value: Partial<PremigrationApproval>;
  try { value = JSON.parse(readFileSync(path, 'utf8')) as Partial<PremigrationApproval>; } catch (err) {
    return { problem: (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? `SAMS never approved it: it has no ${basename(path)} beside it (its check failed, the upgrade withdrew it, or `
        + 'the file was copied or renamed without it)'
      : `its approval ${basename(path)} could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  const hex = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  if (value?.kind !== 'sams-premigration-approval' || value.format !== 1 || value.file !== basename(backupPath)
    || typeof value.size_bytes !== 'number' || !hex(value.sha256) || !hex(value.content_sha256)
    || (value.project_uuid !== null && typeof value.project_uuid !== 'string')) {
    return { problem: `its approval ${basename(path)} is not one SAMS wrote for this file` };
  }
  return { approval: value as PremigrationApproval };
}

/**
 * The one eligibility test for a pre-migration backup as a recovery point (round 7, review R6-02): its approval reads
 * as one SAMS wrote for this file name, it was approved for the project being recovered (round 8, review R7-01: the
 * same project UUID, from {@link recoveryIdentity} or the upgrade's locked database; round 9, review R8-02: a positive
 * one on both sides, so a missing UUID matches nothing), and the file has the approved size. The restore script's
 * listing, verify and restore use it, as does the backup-and-upgrade sequence's final check; verify and restore then
 * also require the approved digest of the bytes they read and that UUID inside them. A metadata screen: it reads no
 * file content.
 */
export function premigrationApprovalFor(backupPath: string, projectUuid: string | null):
  { approval: PremigrationApproval } | { problem: string } {
  const found = readPremigrationApproval(backupPath);
  if ('problem' in found) return found;
  const project = positiveProjectUuid(projectUuid);
  if (project === null) {
    return { problem: 'SAMS cannot tell which project it must belong to: the project being restored has no project UUID '
      + 'SAMS can read' };
  }
  if (found.approval.project_uuid !== project) {
    return { problem: `it is a backup of ${found.approval.project_uuid === null ? 'a project without a project UUID'
      : `another project (${found.approval.project_uuid})`}, not of this one (${project})` };
  }
  let size: number;
  try { size = statSync(backupPath).size; } catch (err) {
    return { problem: `it cannot be read (${err instanceof Error ? err.message : String(err)})` };
  }
  if (size !== found.approval.size_bytes) {
    return { problem: `it is not the file SAMS approved: ${size} bytes now, ${found.approval.size_bytes} when approved` };
  }
  return found;
}

/**
 * A pre-migration backup's copy must be one the restore command accepts (core/stamp-check.ts projectSchemaProblem,
 * the rule both apply; review round 3), at exactly the schema the migration starts from.
 */
function assertPremigrationStamps(copy: Database, step: PremigrationStep): void {
  const { problem, highest } = projectSchemaProblem(copy);
  if (problem) throw new Error(`the copy is not one SAMS could restore (${problem})`);
  if (highest !== step.fromVersion) {
    throw new Error(`the database changed while it was being backed up: expected schema ${step.fromVersion}, the copy `
      + `holds schema ${highest}`);
  }
}

/**
 * Round 7 (review R6-01): validate a cleaned pre-migration copy as it now is on disk, read-only: SQLite's integrity
 * check, the stamps a restore accepts at the step's starting schema, and the project UUID of the locked source (a
 * cheap refusal of another project's copy; two copies of one project share it, which the digests around this call
 * bind instead).
 */
function validatePremigrationCopy(files: JobFiles, path: string, step: PremigrationStep, sourceUuid: string | null): void {
  // Round 9 (review R8-02): only a source with a positive identity is backed up for an upgrade (the sequence gives one
  // that lacks it before the backup); a missing UUID never matches another.
  if (positiveProjectUuid(sourceUuid) === null) {
    throw new Error('the database has no project UUID, so its backup could not be tied to it');
  }
  files.check(path, 'checked');
  const copy = new Database(path, { readonly: true });
  try {
    const check = copy.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
    if (check?.quick_check !== 'ok') throw new Error(`Backup integrity check failed: ${check?.quick_check}`);
    assertPremigrationStamps(copy, step);
    let copyUuid: string | null = null;
    try { copyUuid = projectIdentityOf(copy); } catch { /* no project_meta: no identity */ }
    if (copyUuid !== sourceUuid) {
      throw new Error(`the backup copy is not of this database (project ${copyUuid ?? 'none'}, not ${sourceUuid ?? 'none'})`);
    }
  } finally { copy.close(); }
}

/** UTC time for a file name: `YYYYMMDDTHHMMSSmmmZ` (milliseconds kept, so names taken the same second differ). */
function fileTime(at: number): string {
  return new Date(at).toISOString().replace(/[-:.]/g, '');
}

/** Six random base-36 characters for a file name (test seam: setBackupNonceForTests). */
let nonce = (): string => Math.random().toString(36).slice(2, 8).padEnd(6, '0');
export function setBackupNonceForTests(next: (() => string) | null): void {
  nonce = next ?? (() => Math.random().toString(36).slice(2, 8).padEnd(6, '0'));
}

/**
 * `sams-backup-<UTC time>-s<session index>-<random>.db` (design review K-01). The publication time leads, so the
 * name orders backups by when they were made; the earlier `sams-backup-<session index>-<date>` form ordered them by a
 * session index that a resumed session keeps low. The random part keeps two jobs of the same millisecond apart.
 */
export function periodicBackupFileName(sessionIndex: number, at: number): string {
  return `${BACKUP_FILE_PREFIX}${fileTime(at)}-s${sessionIndex}-${nonce()}.db`;
}

/**
 * Sort key of a backup file name by when it was made, or null for a name this build cannot date (never rotated).
 * Current names carry their UTC time. The earlier periodic form carries only a day, ordered here by that day and then
 * by session index, before any current name of the same day: imperfect for same-day files of a resumed session,
 * and the best those names allow.
 */
export function backupOrderKey(name: string): string | null {
  if (!/\.db(\.br)?$/.test(name)) return null; // only finished backups (review R2-05): no temp or other file
  const stem = name.replace(/\.db(\.br)?$/, '');
  let match = /^sams-backup-(\d{8})T(\d{9})Z-s\d+-[a-z0-9]+$/.exec(stem);
  if (match) return `${match[1]}T${match[2]}`;
  match = /^sams-premigration-(\d{8})T(\d{9})Z-v\d+-v\d+-[a-z0-9]+$/.exec(stem);
  if (match) return `${match[1]}T${match[2]}`;
  // Legacy periodic names: the index was padded to six digits and can grow past them; order it as a number.
  match = /^sams-backup-(\d{6,})-(\d{8})$/.exec(stem);
  if (match) return `${match[2]}L${match[1].padStart(15, '0')}`;
  return null;
}

/** Backup file names in the order they were made, oldest first; names this build cannot date are left out. */
export function sortBackupNames(names: readonly string[]): string[] {
  return names
    .map(name => ({ name, key: backupOrderKey(name) }))
    .filter((item): item is { name: string; key: string } => item.key !== null)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.name < b.name ? -1 : 1))
    .map(item => item.name);
}

/** Federation backups live under `<federationRoot>/.sams/backups`. */
export function resolveFederationBackupDir(federationRoot: string): string {
  return join(federationRoot, '.sams', 'backups');
}

/**
 * CP-stm-094 C: the backup folder of ONE federation endpoint — the selected workspace root and
 * the federation database actually opened there. Throws when the database is not that root's
 * `.sams/federation.db`, so an inconsistent pair is refused before any destination write.
 */
export function federationEndpointBackupDir(federationRoot: string, federationDbPath: string): string {
  const expected = join(federationRoot, '.sams', 'federation.db');
  const key = (path: string) => {
    const normalized = resolve(path).replace(/[\\/]+/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  if (key(expected) !== key(federationDbPath)) {
    throw new Error(`Federation backup endpoint mismatch: database ${federationDbPath} is not ${expected}; nothing was written`);
  }
  return resolveFederationBackupDir(federationRoot);
}

/**
 * Create `.sams/backups` non-recursively (CP-stm-094 C1). Another creator's `EEXIST` is accepted
 * once confirmed to be a directory; a missing `.sams` (the workspace or marker disappeared) fails.
 */
export function ensureFederationBackupDir(backupDir: string): void {
  try {
    mkdirSync(backupDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(`Federation backup destination parent is missing (${dirname(backupDir)}); nothing was created`);
    }
    if (code !== 'EEXIST') throw err;
    let isDirectory = false;
    try { isDirectory = statSync(backupDir).isDirectory(); } catch { /* reported below */ }
    if (!isDirectory) throw new Error(`Federation backup destination is not a directory: ${backupDir}`);
  }
}

/** A fresh backup job id: process id, time and a random suffix; no dots (temp-name parsing). */
export function newBackupJobId(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

/**
 * CP-stm-086 D8 step 5: Windows reports a file another process (an indexer, an antivirus
 * scanner) has open as EBUSY/EPERM; retry a few times before giving up.
 *
 * Release item D, round 11 (review R10 SHOULD): `confirm`, when given, is the caller's check that the operation is still
 * on its own file in its admitted folder; it runs before every attempt, the first and each retry, so a wait never ends
 * in an operation the caller has not just checked. It throws to stop.
 */
function withFsRetry(action: () => void, confirm?: () => void): void {
  const delays = [25, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
    confirm?.();
    try {
      action();
      return;
    } catch (err) {
      const code = errorCode(err);
      if ((code !== 'EBUSY' && code !== 'EPERM') || attempt >= delays.length) throw err;
      Bun.sleepSync(delays[attempt]);
    }
  }
}

function renameWithRetry(from: string, to: string, confirm?: () => void): void {
  withFsRetry(() => renameSync(from, to), confirm);
}

function unlinkWithRetry(path: string, confirm?: () => void): void {
  withFsRetry(() => unlinkSync(path), confirm);
}

function unlinkQuiet(path: string): void {
  try { unlinkSync(path); } catch { /* ignore */ }
}

// ─── Temp files (CP-stm-086 D8 step 1, GPT A3) ──────────────

/** The job id in a backup temp name `<backup>.db[.br].<job>.tmp`, or null. */
export function backupTempJobId(fileName: string): string | null {
  const match = /\.db(?:\.br)?\.([^.]+)\.tmp$/.exec(fileName);
  return match ? match[1] : null;
}

/**
 * Remove backup temps under `dir` whose name starts with `prefix` and that are older than
 * `maxAgeMs`, except temps of a job in `protectedJobIds`. Age is an eligibility heuristic,
 * not proof that a job is dead: a job still alive after 24 h whose job id is no longer known
 * (its marker expired, for example a suspended process) can lose its temp - a named residual.
 * With an admitted `destination` (release item D round 6, review R5-02), nothing is listed or removed unless the folder
 * still resolves where it was admitted, checked again before each removal; only regular files are removed. This sweep
 * is the one deliberate exception to "a job removes only files it made": it removes dead jobs' temps.
 * Returns the removed file names.
 */
export function removeAgedBackupTemps(
  dir: string,
  prefix: string,
  protectedJobIds: ReadonlySet<string>,
  now: number = Date.now(),
  maxAgeMs: number = BACKUP_TEMP_MAX_AGE_MS,
  destination: AdmittedBackupDestination | null = null,
): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  let names: string[];
  try {
    if (destination) assertBackupDestination(destination, dir, 'removed');
    names = readdirSync(dir);
  } catch (err) {
    samsDebug.warn('backup', 'Aged backup temps not swept', { dir, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const jobId = backupTempJobId(name);
    if (jobId !== null && protectedJobIds.has(jobId)) continue;
    const path = join(dir, name);
    try {
      const s = lstatSync(path, { bigint: true });
      if (!s.isFile() || now - Number(s.mtimeMs) <= maxAgeMs) continue;
      // Round 11: the file judged dead is the one removed: before every attempt, the folder is still the admitted one
      // and the name still leads to that file.
      const judged: FileIdentity = { dev: s.dev, ino: s.ino };
      unlinkWithRetry(path, () => {
        if (destination) assertBackupDestination(destination, dir, 'removed');
        if (!sameIdentity(identityAt(path), judged)) throw new Error(`${path} now leads to another file`);
      });
      removed.push(name);
    } catch (err) {
      samsDebug.warn('backup', 'Aged backup temp could not be removed', {
        file: name, error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (removed.length > 0) samsDebug.info('backup', 'Aged backup temps removed', { files: removed });
  return removed;
}

// ─── Admission markers (CP-stm-086 D8 marker lifecycle, GPT A3) ─────
//
// Set:    the launcher writes `backup_started_at` = {"job_id","started_at"} and
//         `backup_attempt_at` = the same time, in one short write transaction, immediately
//         before it starts the Worker (`claimBackupMarker`).
// Clear:  the Worker's success-metadata transaction deletes `backup_started_at` while it
//         still names this job. A job whose re-checked guards find nothing to do clears it
//         the same owner-conditional way. Nothing clears it on failure.
// Crash:  a killed process or Worker leaves `backup_started_at`; it stops counting as in
//         flight once it is BACKUP_MARKER_MAX_AGE_MS old. `backup_attempt_at` is never cleared.
// Honored: no new job while `backup_started_at` names a job and is younger than the marker
//         age, or while `backup_attempt_at` is younger than the marker age and no success
//         (`last_backup_at`) has been recorded since.

export interface BackupMarker {
  jobId: string;
  startedAt: number;
}

/** The current `backup_started_at` marker, or null when absent or malformed. */
export function readBackupMarker(db: Database): BackupMarker | null {
  const raw = getMetaValue(db, 'backup_started_at');
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { job_id?: unknown; started_at?: unknown };
    const startedAt = typeof value.started_at === 'string' ? Date.parse(value.started_at) : NaN;
    if (typeof value.job_id === 'string' && Number.isFinite(startedAt)) {
      return { jobId: value.job_id, startedAt };
    }
  } catch { /* malformed: treated as absent */ }
  return null;
}

function isFresh(at: number, now: number): boolean {
  return Number.isFinite(at) && Math.abs(now - at) < BACKUP_MARKER_MAX_AGE_MS;
}

export type BackupAdmission = 'admitted' | 'in_flight' | 'backoff';

/** Whether a new project backup job may start now (read-only). */
export function evaluateBackupAdmission(db: Database, now: number = Date.now()): BackupAdmission {
  const marker = readBackupMarker(db);
  if (marker && isFresh(marker.startedAt, now)) return 'in_flight';
  const attemptRaw = getMetaValue(db, 'backup_attempt_at');
  const attemptAt = attemptRaw ? Date.parse(attemptRaw) : NaN;
  if (isFresh(attemptAt, now)) {
    const lastRaw = getMetaValue(db, 'last_backup_at');
    const lastAt = lastRaw ? Date.parse(lastRaw) : NaN;
    if (!Number.isFinite(lastAt) || lastAt < attemptAt) return 'backoff';
  }
  return 'admitted';
}

/**
 * Re-check admission and, when admitted, write both markers - all in one short
 * `BEGIN IMMEDIATE` transaction, so two processes cannot both claim.
 */
export function claimBackupMarker(db: Database, jobId: string, now: number = Date.now()): BackupAdmission | 'busy' {
  // CP-stm-086 audit S2: the claim runs on OpenCode's thread at the first reply, so it takes
  // the lock with a short wait. When another connection holds it, nothing is claimed and the
  // project part waits for the next trigger.
  if (!tryBeginImmediate(db)) return 'busy';
  try {
    const admission = evaluateBackupAdmission(db, now);
    if (admission === 'admitted') {
      const at = new Date(now).toISOString();
      setMetaValue(db, 'backup_started_at', JSON.stringify({ job_id: jobId, started_at: at }));
      setMetaValue(db, 'backup_attempt_at', at);
    }
    db.exec('COMMIT');
    return admission;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

/** Delete `backup_started_at` only while it names `jobId` (one statement; owner-conditional). */
export function clearOwnBackupMarker(db: Database, jobId: string): boolean {
  const result = db.query(
    `DELETE FROM project_meta WHERE key = 'backup_started_at'
       AND CASE WHEN json_valid(value) THEN json_extract(value, '$.job_id') END = ?`
  ).run(jobId);
  return result.changes > 0;
}

/** Job ids whose temps a sweep keeps: this job, the caller's known-active ids, a fresh marker's job. */
function protectedJobIdsFor(db: Database | null, jobId: string, options: BackupJobOptions, now: number): Set<string> {
  const ids = new Set<string>([jobId, ...(options.protectedJobIds ?? [])]);
  if (db) {
    try {
      const marker = readBackupMarker(db);
      if (marker && isFresh(marker.startedAt, now)) ids.add(marker.jobId);
    } catch { /* no marker information: keep only the known ids */ }
  }
  return ids;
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

/** Whether the calendar ceiling has passed: a valid last backup older than maxAgeDays. */
function calendarCeilingPassed(db: Database, config: BackupConfig, now: number): boolean {
  const lastBackupAt = getMetaValue(db, 'last_backup_at');
  if (!lastBackupAt) return false; // bootstrap handles the first backup
  const lastBackupDate = new Date(lastBackupAt);
  // CP-027 audit F8: Guard against NaN from malformed date strings
  if (isNaN(lastBackupDate.getTime())) {
    samsDebug.warn('backup', 'Invalid last_backup_at date — skipping ceiling check', { lastBackupAt });
    return false;
  }
  const daysSinceBackup = (now - lastBackupDate.getTime()) / (1000 * 60 * 60 * 24);
  return daysSinceBackup > config.maxAgeDays;
}

// ─── Trigger evaluation (CP-stm-086 D8: main thread, cheap reads) ─────

export interface ProjectBackupDecision {
  due: boolean;
  /** Bootstrap backups skip change detection, as `performBackup(..., force=true)` always did. */
  force: boolean;
  triggers: Array<'bootstrap' | 'modulo' | 'ceiling'>;
  /** Why nothing is due, when nothing is. */
  reason?: 'disabled' | 'duplicate' | 'not_triggered' | 'no_changes';
}

/**
 * The project backup triggers `runStartupBackup` evaluated sequentially before CP-stm-086,
 * as one decision: bootstrap (forced), the modulo trigger (new primaries only: pass
 * `primaryCount` null for a resumed primary) and the calendar ceiling, behind the duplicate
 * guard and - except for bootstrap - change detection. Reads only `project_meta` and one
 * COUNT for bootstrap.
 */
export function evaluateProjectBackupTriggers(
  db: Database,
  sessionIndex: number,
  primaryCount: number | null,
  config: BackupConfig,
  now: number = Date.now(),
): ProjectBackupDecision {
  if (!config.enabled) return { due: false, force: false, triggers: [], reason: 'disabled' };
  if (alreadyBackedUpThisSession(db, sessionIndex)) {
    return { due: false, force: false, triggers: [], reason: 'duplicate' };
  }
  if (shouldBootstrapBackup(db)) return { due: true, force: true, triggers: ['bootstrap'] };
  const triggers: ProjectBackupDecision['triggers'] = [];
  if (primaryCount !== null && primaryCount % config.sessionInterval === 0) triggers.push('modulo');
  if (calendarCeilingPassed(db, config, now)) triggers.push('ceiling');
  if (triggers.length === 0) return { due: false, force: false, triggers, reason: 'not_triggered' };
  if (!hasChangesSinceLastBackup(db)) return { due: false, force: false, triggers, reason: 'no_changes' };
  return { due: true, force: false, triggers };
}

// ─── Core Backup ────────────────────────────────────────────

/**
 * Perform a database backup (§9.9).
 * 1. Remove aged temps of jobs not known to be active (CP-stm-086 D8)
 * 2. Capture the change counter
 * 3. VACUUM INTO a job-id temp file
 * 4. Clean backup: drop generated tables, reset embedding_status
 * 5. VACUUM backup (non-fatal if fails), PRAGMA quick_check, compress, rename
 * 6. Update metadata in source DB (and clear this job's in-flight marker)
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
  options: BackupJobOptions = {},
): Promise<BackupResult | null> {
  const premigration = options.premigration;
  // CP-027 audit F9: Defensive config.enabled check. A pre-migration backup is not part of the periodic schedule
  // that setting turns off: it is what protects the upgrade, so it runs regardless.
  if (!config.enabled && !premigration) return null;
  // Rounds 8 and 9 (reviews R7-02, R8-03): where the database was as its caller opened it (openBound); the backup-folder
  // record is written there only, and not at all without it.
  const source = premigration ? null : options.source ?? null;

  // Duplicate guard: skip if already backed up this session (uses global session_index)
  if (!premigration && alreadyBackedUpThisSession(db, sessionIndex)) {
    samsDebug.debug('backup', 'Skipping backup — already backed up this session', { sessionIndex });
    releaseMarkerOnSkip(db, options);
    return null;
  }

  // Change detection: skip if no state changes since last backup (unless force for bootstrap)
  if (!force && !premigration && !hasChangesSinceLastBackup(db)) {
    samsDebug.debug('backup', 'Skipping backup — no changes since last backup', { sessionIndex });
    releaseMarkerOnSkip(db, options);
    return null;
  }

  // K-12: under a configured backup_path, this project's own folder. Round 10 (review R9 SHOULD): read by the one
  // identity reader, as it also checks the pre-migration copy and names the project in the backup-folder record.
  let projectUuid: string | null = null;
  try { projectUuid = projectIdentityOf(db); } catch { /* no project_meta: the root-path digest names it */ }
  const backupDir = resolveBackupDir(config, projectRoot, projectUuid);
  // Release item D (round 5, review R4-04): only into the folder the host admitted under its storage policy, and only
  // while it still resolves where it did then; checked before the folder is created, and again below.
  const destination = options.destination ?? null;
  // Round 6 (review R5-02): every job, the host's or not, works only in the folder as it resolves now, and only on
  // files it made there (JobFiles): a folder moved or redirected while the job runs stops it; nothing is touched there.
  // Round 11: bound before the folder is created (a caller without an admitted destination: as it resolves now).
  const files = new JobFiles(backupDir, destination ?? admittedBackupDestination(backupDir));
  assertBackupDestination(files.destination, backupDir, 'created or written');

  // Ensure backup directory exists. The folders a new one was created in are flushed with the backup's own entry.
  const createdIn = existsSync(backupDir) ? [] : makeBackupDir(backupDir);
  assertBackupDestination(files.destination, backupDir, 'written');

  const jobId = options.jobId ?? String(process.pid);
  const now = options.now?.() ?? Date.now();
  const step = (name: BackupStep): void => { options.onStep?.(name); };

  // CP-stm-086 D8 step 1: temps older than 24 h, except those of a known-active job. Both kinds: a pre-migration
  // job interrupted mid-copy leaves a temp as large as the database, and the periodic job runs far more often.
  const protectedIds = protectedJobIdsFor(db, jobId, options, now);
  removeAgedBackupTemps(backupDir, BACKUP_FILE_PREFIX, protectedIds, now, undefined, files.destination);
  removeAgedBackupTemps(backupDir, PREMIGRATION_BACKUP_PREFIX, protectedIds, now, undefined, files.destination);

  const filename = premigration ? premigrationBackupFileName(premigration, now) : periodicBackupFileName(sessionIndex, now);
  const backupPath = join(backupDir, filename);

  // Job id in the temp name prevents concurrent-backup races. The names also carry the backup's own time and random
  // part, so no earlier attempt's temp has them; each is created create-only by this job (no pre-flight removal).
  const tmpPath = `${backupPath}.${jobId}.tmp`;
  const brTmpPath = `${backupPath}.br.${jobId}.tmp`;

  try {
    // Refuse in plain words rather than fill the disk (K-05): every backup first copies the whole database. A
    // folder whose free space cannot be read is not refused (readFree): the copy then fails on its own if space runs
    // out, its temp is removed, and a pre-migration backup that fails leaves the database unmigrated.
    const needed = backupSpaceNeeded(db.filename);
    const free = readFree(backupDir);
    if (free !== null && free < needed) {
      throw new Error(`not enough free space in ${backupDir}: about ${describeSize(needed)} needed, ${describeSize(free)} free`);
    }

    // CP-027 audit F4: Capture change counter BEFORE snapshot to prevent drift
    const snapshotChangeCounter = getMetaValue(db, 'backup_change_counter') ?? '0';

    // 1. VACUUM INTO to temp file: one this job created, empty (SQLite writes an empty target in place)
    files.create(tmpPath);
    const escapedPath = tmpPath.replace(/'/g, "''");
    files.check(tmpPath, 'written');
    db.exec(`VACUUM INTO '${escapedPath}'`);
    step('after_vacuum_into');

    // 2. Clean backup copy: drop generated tables, reset embedding_status
    // Round 11: opened only if it exists (never created at a redirected name), and checked on both sides of the open
    // before the cleaning writes to it.
    files.check(tmpPath, 'opened');
    const backupDb = new Database(tmpPath, { create: false, readwrite: true });
    try {
      files.check(tmpPath, 'cleaned');
      // A pre-migration backup must hold the schema the migration starts from (review D-02): a database another
      // process upgraded, or replaced, since the stamps were read is refused rather than published as its backup.
      if (premigration) assertPremigrationStamps(backupDb, premigration);
      // CP-stm-106: a failed individual drop retains both the vector and its provenance.
      // A retained state table must not undergo the pending flip below: its status trigger
      // would destroy precisely the provenance this branch is required to retain.
      const hasProvenance = !!backupDb.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_provenance'").get();
      const droppedVectors = new Set<string>();
      let vectorModuleLoaded = false;
      // Load sqlite-vec on backup connection if available — required for vec0 DROP TABLE (xDestroy)
      if (vecAvailable) {
        try {
          const sqliteVec = require('sqlite-vec');
          backupDb.loadExtension(sqliteVec.getLoadablePath());
          vectorModuleLoaded = true;
        } catch (err) {
          samsDebug.warn('backup', 'Failed to load sqlite-vec on backup connection (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (vectorModuleLoaded) for (const table of ['vec_state_entries', 'vec_project_files', 'vec_session_messages']) {
        backupDb.exec('SAVEPOINT backup_vector_drop');
        try {
          backupDb.exec(`DROP TABLE IF EXISTS ${table}`);
          options.onVectorTableDropped?.(table);
          if (hasProvenance) backupDb.query('DELETE FROM vector_provenance WHERE vec_table=?').run(table);
          backupDb.query('DELETE FROM vector_attribution WHERE vec_table=?').run(table);
          backupDb.exec('RELEASE backup_vector_drop');
          droppedVectors.add(table);
        } catch (err) {
          backupDb.exec('ROLLBACK TO backup_vector_drop');
          backupDb.exec('RELEASE backup_vector_drop');
          samsDebug.warn('backup', 'Vector table retained with its provenance in backup copy', {
            table, error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // CP-stm-108 C16: every per-space family from its descriptor, and the copy's vector_consumers per the restore
      // rules (retention ends; a target's fill restarts; an active family is re-created empty at open).
      normalizeBackupSpaceFamilies(backupDb, { vecLoaded: vectorModuleLoaded, removed: droppedVectors });

      // Drop the session- and file-index tables: regenerable from OpenCode's database and the
      // project files. A restored copy lacks them until startup's ensureIndexTables (schema.ts,
      // CP-stm-086 B1) re-creates them and resets the session cursor; the background session run
      // then re-indexes all history and the file index rescans.
      backupDb.exec('DROP TABLE IF EXISTS session_message_embeddings');
      backupDb.exec('DROP TABLE IF EXISTS session_content_fts');
      backupDb.exec('DROP TABLE IF EXISTS project_file_manifest');
      backupDb.exec('DROP TABLE IF EXISTS project_files');
      backupDb.exec('DROP TABLE IF EXISTS project_files_fts');

      const stateVectorRetained = !droppedVectors.has('vec_state_entries')
        && !!backupDb.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_state_entries'").get();
      // Dropped/absent state vectors cannot justify completion. Retained vectors keep the
      // copy's statuses/provenance; restore's ordinary currency checks still fence bad rows.
      // CP-stm-108: the same flip, with any per-space state family whose drop failed (retained above with its
      // provenance) shielded from its pending trigger, which would otherwise delete that provenance.
      if (!stateVectorRetained) backupDb.transaction(() => markLegacySourcesPending(backupDb, 'state'))();

      // CP-stm-087 BD6: the word-match index is regenerable. A complete compatible store keeps its tables, hooks and
      // intent, loses its postings and marks every row pending, atomically; a partial/incompatible store is left as it
      // is (the read guard keeps it unused) and reported. A failure here throws and the copy is never published.
      backupDb.exec('BEGIN IMMEDIATE');
      let coverage: ReturnType<typeof resetSearchCoverageForCopy>;
      try {
        coverage = resetSearchCoverageForCopy(backupDb);
        backupDb.exec('COMMIT');
      } catch (err) {
        try { backupDb.exec('ROLLBACK'); } catch { /* the thrown error below is the outcome */ }
        throw err;
      }
      if (typeof coverage === 'object') {
        samsDebug.warn('backup', 'Backup copy kept an unusable word-match index unchanged', { reason: coverage.unchanged });
      }

      // VACUUM the backup to reclaim space from dropped tables (non-fatal if fails). It rewrites the copy's live
      // pages through a journal beside it, so it needs about their size free again; without that room the copy is
      // kept as it is (larger, equally valid) rather than the disk filled.
      const live = backupDb.query<{ bytes: number }, []>(
        'SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size').get();
      const roomForVacuum = readFree(backupDir);
      if (live && roomForVacuum !== null && roomForVacuum < live.bytes + spaceMargin(live.bytes)) {
        samsDebug.warn('backup', 'Backup copy kept uncompacted: not enough free space to compact it', {
          dir: backupDir, needed: live.bytes, free: roomForVacuum });
      } else {
        try {
          backupDb.exec('VACUUM');
        } catch (err) {
          samsDebug.warn('backup', 'Backup VACUUM failed (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Verify backup integrity. A pre-migration copy is verified below instead, between its two digests (round 7).
      if (!premigration) {
        const check = backupDb.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
        if (check?.quick_check !== 'ok') {
          throw new Error(`Backup integrity check failed: ${check?.quick_check}`);
        }
      }
    } finally {
      backupDb.close();
    }
    files.check(tmpPath, 'checked'); // still the file that was cleaned
    step('after_clean');

    // 3. CP-027 Rev 5: Brotli compression
    const rawSize = files.size(tmpPath);
    let finalPath: string;
    // Release item D (rounds 5 to 7): a pre-migration backup's digests of exactly the bytes validated here and
    // published, and of the database image they hold.
    let sha256: string | undefined;
    let contentSha256: string | undefined;
    let published: FileIdentity;
    // The compressed file sits beside the raw copy until it is complete: without room for it, keep the raw copy.
    const roomForCompressed = readFree(backupDir);
    const compress = rawSize <= config.brotliMaxSize
      && (roomForCompressed === null || roomForCompressed >= rawSize + spaceMargin(rawSize));
    // Round 7 (review R6-01): the digest a pre-migration backup is approved by is of the bytes that were validated, by
    // construction. The copy is read and digested first (for compression, into the buffer that is then compressed),
    // then validated (integrity, stamps, and the locked source's project UUID), then digested again; the two must be
    // equal. A change before the first digest is validated like any copy (a foreign project's is refused by its
    // UUID); a change between them is refused; a change after the second is caught by the published-file checks.
    let rawData: Buffer | null = null;
    if (premigration) {
      const before = compress ? createHash('sha256').update(rawData = files.read(tmpPath)).digest('hex')
        : files.hash(tmpPath).sha256;
      validatePremigrationCopy(files, tmpPath, premigration, projectUuid);
      step('after_validate');
      if (files.hash(tmpPath).sha256 !== before) {
        throw new Error('the backup copy changed while it was being checked; nothing was published');
      }
      contentSha256 = before;
    }
    if (compress) {
      rawData ??= files.read(tmpPath);
      const compressed = zlib.brotliCompressSync(rawData, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BACKUP_BROTLI_QUALITY },
      });
      files.create(brTmpPath, compressed);
      // A pre-migration backup is the one copy an upgrade relies on: before it is published, prove that the file on
      // disk decompresses to the checked bytes (a write or codec fault would otherwise surface only at restore).
      if (premigration) {
        const onDisk = files.read(brTmpPath);
        if (!zlib.brotliDecompressSync(onDisk).equals(rawData)) {
          throw new Error('Pre-migration backup read-back failed: the compressed file does not reproduce the checked copy');
        }
        sha256 = createHash('sha256').update(onDisk).digest('hex');
      }
      files.remove(tmpPath); // Delete raw only after compressed is fully written
      step('after_compress');
      if (destination) assertBackupDestination(destination, backupDir, 'published');
      // Create-only for a pre-migration backup (review R4-01): it never replaces a file at its name.
      published = files.publish(brTmpPath, backupPath + '.br', !!premigration);
      finalPath = backupPath + '.br';
    } else {
      samsDebug.warn('backup', 'Backup stored uncompressed: larger than brotliMaxSize, or no room to compress it', {
        size: rawSize, threshold: config.brotliMaxSize, free: roomForCompressed,
      });
      if (premigration) sha256 = contentSha256; // the raw file is the image; published by a link, the same bytes
      step('after_compress');
      if (destination) assertBackupDestination(destination, backupDir, 'published');
      published = files.publish(tmpPath, backupPath, !!premigration);
      finalPath = backupPath;
    }
    step('after_publish');

    // 4. Get backup file size: of the file just published, in the folder as admitted (round 7, review S2)
    assertBackupDestination(files.destination, backupDir, 'flushed');
    const stat = statSync(finalPath, { bigint: true });
    if (stat.dev !== published.dev || stat.ino !== published.ino) throw new Error(`${finalPath} is not the file this backup just published`);
    const sizeBytes = Number(stat.size);
    // The new name must survive a crash too: flush its folder entry where the platform allows (review R2-05), and the
    // entries of any folder created for it (review round 3). A failed flush fails the backup.
    syncDirectory(backupDir);
    for (const parent of createdIn) syncDirectory(parent);
    // Release item D (K-12): say where this project's backups are (recordProjectBackupLocation). A pre-migration
    // backup's sequence says it only once the backup is approved (round 7, review S2).
    if (!premigration) recordProjectBackupLocation(source, projectRoot, backupDir, files.destination, projectUuid);

    if (premigration) {
      // Not yet a recovery point, and not recorded (round 6, review R5-01): the backup-and-upgrade sequence re-reads
      // this file and only then approves it and writes `last_premigration_backup` (premigration-upgrade.ts). The
      // periodic metadata, its change counter and rotation are left as they were: this copy is not part of that
      // schedule.
      samsDebug.info('backup', 'Pre-migration backup published', {
        path: finalPath, fromVersion: premigration.fromVersion, toVersion: premigration.toVersion, sizeBytes, sha256,
      });
      return { path: finalPath, sessionIndex, sizeBytes, sha256, contentSha256, identity: published,
        destination: files.destination };
    }

    // 5. Update metadata in source DB (transactional — CP-027 audit F4). CP-stm-086 D8: the
    // same transaction releases this job's in-flight marker (success releases it at once).
    const backupCount = parseInt(getMetaValue(db, 'backup_count') ?? '0', 10) + 1;
    db.exec('BEGIN');
    try {
      setMetaValue(db, 'last_backup_at', new Date().toISOString());
      setMetaValue(db, 'last_backup_session_index', String(sessionIndex));
      setMetaValue(db, 'last_backup_change_counter', snapshotChangeCounter);
      setMetaValue(db, 'backup_count', String(backupCount));
      clearOwnBackupMarker(db, jobId);
      db.exec('COMMIT');
    } catch (metaErr) {
      db.exec('ROLLBACK');
      throw metaErr;
    }
    step('after_metadata');

    // 6. Enforce rotation (in the admitted folder only, release item D rounds 5 and 6)
    const deleted = await enforceRotation(backupDir, config.maxCount, basename(finalPath), files.destination);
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
    // Clean up this job's temps on failure (CP-027 Rev 5), only as JobFiles allows (review R5-02): a temp whose folder
    // moved, or whose name now leads elsewhere, is left in place and said, never removed through the new path.
    const left = files.cleanup();
    if (left.length === 0) throw err;
    throw new Error(`${err instanceof Error ? err.message : String(err)}; left in place, for removal once checked: `
      + left.join('; '));
  }
}

/** A job whose re-checked guards find nothing to do releases its own marker (not a failure). */
function releaseMarkerOnSkip(db: Database, options: BackupJobOptions): void {
  if (!options.jobId) return;
  try {
    clearOwnBackupMarker(db, options.jobId);
  } catch (err) {
    samsDebug.warn('backup', 'Backup marker release failed (it expires on its own)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Modulo-Triggered Backup ────────────────────────────────

/**
 * Check if a modulo-triggered backup should run, and execute if so (§9.9).
 * Completed-result API for direct callers; the plugin evaluates this trigger in
 * `evaluateProjectBackupTriggers` and runs the backup in a Worker (CP-stm-086 D8).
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
 * Completed-result API for direct callers (CP-stm-086 D8).
 */
export async function checkCalendarCeiling(
  db: Database,
  sessionIndex: number,
  config: BackupConfig,
  projectRoot: string,
  vecAvailable: boolean,
): Promise<BackupResult | null> {
  // No backup ever taken: bootstrap handles the first backup. A malformed date skips.
  if (!calendarCeilingPassed(db, config, Date.now())) {
    return null; // Not old enough
  }

  // Age exceeded — delegate to performBackup (which checks change detection + duplicate guard)
  return performBackup(db, sessionIndex, config, projectRoot, vecAvailable);
}

// ─── Rotation ───────────────────────────────────────────────

/**
 * Enforce rotation limit: delete the oldest periodic backups beyond maxCount, oldest by when each was made
 * (sortBackupNames; design review K-01), never `justWritten`, and never a file whose name this build cannot date.
 * Pre-migration backups are never touched (their own prefix; SAMS never removes them, release item D round 7). Returns list of deleted filenames.
 */
export async function enforceRotation(backupDir: string, maxCount: number, justWritten?: string,
  destination: AdmittedBackupDestination | null = null): Promise<string[]> {
  // CP-027 audit F10: Clamp invalid maxCount
  if (maxCount <= 0) return [];
  if (!existsSync(backupDir)) return [];
  // Release item D (rounds 5 and 6): with an admitted folder, only while it still resolves there, checked before the
  // listing and before each removal (review R5-02).
  if (destination) assertBackupDestination(destination, backupDir, 'removed');

  const backupFiles = sortBackupNames(readdirSync(backupDir)
    .filter(f => f.startsWith(BACKUP_FILE_PREFIX) && (f.endsWith('.db.br') || f.endsWith('.db'))));

  if (backupFiles.length <= maxCount) return [];

  const toDelete = backupFiles.slice(0, backupFiles.length - maxCount).filter(f => f !== justWritten);
  const deleted: string[] = [];

  for (const f of toDelete) {
    try {
      if (destination) assertBackupDestination(destination, backupDir, 'removed');
      // Round 11: a regular file only (never a link or folder put at a backup's name).
      if (identityAt(join(backupDir, f)) === 'other') throw new Error('it is not a regular file');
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
 * Whether federation.db is due for a backup (§9.9): changes since its last backup, and no
 * backup yet, an unreadable date, or a last backup older than maxAgeDays. Metadata lives in
 * federation `user_preferences`. Evaluated independently of the project triggers
 * (CP-stm-086 D8). A read failure reports not due.
 */
export function evaluateFederationBackupDue(
  federationDb: Database,
  config: BackupConfig,
  now: number = Date.now(),
): { due: boolean; changeCounter: number } {
  const readPref = (key: string): string | null => federationDb.query<{ value: string }, [string]>(
    "SELECT value FROM user_preferences WHERE key = ?"
  ).get(key)?.value ?? null;

  // Check calendar ceiling for federation
  let lastBackupAt: string | null = null;
  try {
    lastBackupAt = readPref('federation_last_backup_at');
  } catch (err) {
    samsDebug.warn('backup', 'Federation backup metadata read failed', { error: err instanceof Error ? err.message : String(err) });
    return { due: false, changeCounter: 0 };
  }

  // Check change detection for federation
  let changeCounter = 0;
  let lastCounter = 0;
  try {
    changeCounter = parseInt(readPref('federation_backup_change_counter') ?? '0', 10);
    lastCounter = parseInt(readPref('federation_last_backup_change_counter') ?? '0', 10);
  } catch (err) {
    samsDebug.warn('backup', 'Federation backup counter read failed', { error: err instanceof Error ? err.message : String(err) });
    return { due: false, changeCounter: 0 };
  }

  if (changeCounter <= lastCounter) {
    return { due: false, changeCounter }; // No changes
  }

  // Check age — only back up if no backup exists or age exceeds ceiling
  if (lastBackupAt) {
    const lastDate = new Date(lastBackupAt);
    if (isNaN(lastDate.getTime())) {
      samsDebug.warn('backup', 'Invalid federation last_backup_at — treating as no backup', { lastBackupAt });
      // Fall through to create backup
    } else {
      const daysSince = (now - lastDate.getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince <= config.maxAgeDays) {
        return { due: false, changeCounter };
      }
    }
  }

  return { due: true, changeCounter };
}

/**
 * Check and run federation.db backup (§9.9). Completed-result API: returns null when not due
 * or on failure (logged, non-fatal), as always.
 * Federation.db has no vec0 tables — straight VACUUM INTO, no cleanup needed.
 * Metadata tracked via user_preferences table.
 */
export async function checkFederationBackup(
  federationDb: Database,
  config: BackupConfig,
  federationRoot: string,
  options: BackupJobOptions = {},
): Promise<BackupResult | null> {
  try {
    return await runFederationBackup(federationDb, config, federationRoot, options);
  } catch (err) {
    samsDebug.warn('backup', 'Federation backup failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Federation backup body: null when not due; throws on failure (the backup Worker reports
 * it). Temps carry the job id; aged temps of unknown jobs are swept first (CP-stm-086 D8).
 */
export async function runFederationBackup(
  federationDb: Database,
  config: BackupConfig,
  federationRoot: string,
  options: BackupJobOptions = {},
): Promise<BackupResult | null> {
  const now = options.now?.() ?? Date.now();
  const { due, changeCounter } = evaluateFederationBackupDue(federationDb, config, now);
  if (!due) return null;

  // CP-stm-094 C: one endpoint. The destination derives from the database this job actually
  // opened and the selected root together, checked before any destination write, and the
  // `backups` folder is created non-recursively inside the existing `.sams`: a vanished
  // workspace is never recreated through the backup path.
  const backupDir = federationEndpointBackupDir(federationRoot, federationDb.filename);
  ensureFederationBackupDir(backupDir);

  const jobId = options.jobId ?? String(process.pid);
  removeAgedBackupTemps(backupDir, 'federation-backup-', protectedJobIdsFor(null, jobId, options, now), now);

  const timestamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const filename = `federation-backup-${timestamp}.db`;
  const backupPath = join(backupDir, filename);
  const tmpPath = `${backupPath}.${jobId}.tmp`;
  const brTmpPath = `${backupPath}.br.${jobId}.tmp`;

  try {
    // Pre-flight cleanup: clean up BOTH potential temp files (CP-027 Rev 5)
    unlinkQuiet(tmpPath);
    unlinkQuiet(brTmpPath);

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
      unlinkWithRetry(tmpPath);
      renameWithRetry(brTmpPath, backupPath + '.br');
      finalPath = backupPath + '.br';
    } else {
      samsDebug.warn('backup', 'Federation backup exceeds brotliMaxSize — storing uncompressed', {
        size: rawStats.size, threshold: config.brotliMaxSize,
      });
      renameWithRetry(tmpPath, backupPath);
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
        unlinkQuiet(join(backupDir, f));
      }
    }

    samsDebug.info('backup', 'Federation backup created', { path: finalPath, sizeBytes: stat.size });
    return { path: finalPath, sessionIndex: 0, sizeBytes: stat.size };
  } catch (err) {
    unlinkQuiet(tmpPath);
    unlinkQuiet(brTmpPath);
    throw err;
  }
}
