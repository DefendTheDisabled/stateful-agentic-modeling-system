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
  openSync, writeSync, fsyncSync, closeSync, linkSync, copyFileSync, readSync, constants as fsConstants } from 'node:fs';
import { projectSchemaProblem } from '../core/stamp-check.js';
import { PREMIGRATION_RECORD_KEY } from '../core/migration-gate.js';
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
}

/**
 * CP-stm-086 D8: named steps of a backup job, for interruption tests. `after_backup_verified` is the
 * backup-and-upgrade sequence's last step before it migrates (lifecycle/premigration-upgrade.ts).
 */
export type BackupStep = 'after_vacuum_into' | 'after_clean' | 'after_compress' | 'after_publish' | 'after_metadata'
  | 'after_backup_verified';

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
   * own file name, so the periodic rotation never removes it; it skips the change gate and duplicate guard, records
   * itself in `last_premigration_backup` rather than the periodic metadata, and its published file is read back.
   */
  premigration?: PremigrationStep;
  /** The folder the host admitted for this backup (release item D, round 5); checked before every write there. */
  destination?: AdmittedBackupDestination | null;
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
 * Record `backupDir` as this project's backup folder, with the project folder it was written for (a copied project
 * carries the file along; the reader checks it). Best effort: the backup itself is what matters.
 */
export function recordBackupLocation(projectRoot: string, backupDir: string): void {
  const stateDir = join(projectRoot, '.state');
  if (!existsSync(stateDir)) return;
  const target = join(stateDir, BACKUP_LOCATION_FILE);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ folder: resolve(backupDir), project: resolve(projectRoot),
      written_at: new Date().toISOString() }, null, 2) + '\n');
    renameWithRetry(temp, target);
  } catch (err) {
    unlinkQuiet(temp);
    samsDebug.warn('backup', 'Backup folder record could not be written', {
      file: target, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * The folder `recordBackupLocation` last recorded for this project: `current` when it was written for this project
 * folder; `other` (with the folder it was written for) when it came with a copied or moved project, which is only a
 * candidate; null when there is none.
 */
export function readBackupLocation(projectRoot: string):
  { folder: string; current: true } | { folder: string; current: false; writtenFor: string } | null {
  try {
    const value = JSON.parse(readFileSync(join(projectRoot, '.state', BACKUP_LOCATION_FILE), 'utf8')) as
      { folder?: unknown; project?: unknown };
    if (typeof value.folder !== 'string' || value.folder.length === 0) return null;
    const writtenFor = typeof value.project === 'string' ? value.project : '';
    return sameFile(writtenFor, projectRoot) ? { folder: value.folder, current: true }
      : { folder: value.folder, current: false, writtenFor: writtenFor || 'an unrecorded folder' };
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

/** Write a file and flush it to the disk before returning, so a published backup survives a crash after it. */
function writeDurably(path: string, data: Uint8Array): void {
  const fd = openSync(path, 'w');
  try {
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written, data.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** SHA-256 of a file's bytes, read through one descriptor (exported for the backup-and-upgrade sequence). */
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

/**
 * Publish `from` at `to` without replacing anything (review R4-01): a hard link, then the temp name removed; where the
 * folder's filesystem has no hard links, an exclusive copy, flushed. Either way an existing file at `to` is never
 * overwritten (the publish fails instead), and `from` is gone afterwards.
 */
function publishCreateOnly(from: string, to: string): void {
  // Its bytes on disk first (a raw copy has not been flushed by this code otherwise).
  const flush = openSync(from, 'r+');
  try { fsyncSync(flush); } finally { closeSync(flush); }
  try {
    linkSync(from, to);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'EEXIST') throw new Error(`${to} already exists; a backup never replaces a file`);
    if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EXDEV' && code !== 'EPERM' && code !== 'EINVAL') throw err;
    copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
    const fd = openSync(to, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  unlinkWithRetry(from);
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
 */
function withFsRetry(action: () => void): void {
  const delays = [25, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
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

function renameWithRetry(from: string, to: string): void {
  withFsRetry(() => renameSync(from, to));
}

function unlinkWithRetry(path: string): void {
  withFsRetry(() => unlinkSync(path));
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
 * Returns the removed file names.
 */
export function removeAgedBackupTemps(
  dir: string,
  prefix: string,
  protectedJobIds: ReadonlySet<string>,
  now: number = Date.now(),
  maxAgeMs: number = BACKUP_TEMP_MAX_AGE_MS,
): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const jobId = backupTempJobId(name);
    if (jobId !== null && protectedJobIds.has(jobId)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs <= maxAgeMs) continue;
      unlinkWithRetry(path);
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

  // K-12: under a configured backup_path, this project's own folder.
  let projectUuid: string | null = null;
  try { projectUuid = getMetaValue(db, 'project_uuid'); } catch { /* no project_meta: the root-path digest names it */ }
  const backupDir = resolveBackupDir(config, projectRoot, projectUuid);
  // Release item D (round 5, review R4-04): only into the folder the host admitted under its storage policy, and only
  // while it still resolves where it did then; checked before the folder is created, and again below.
  const destination = options.destination ?? null;
  if (destination) assertBackupDestination(destination, backupDir, 'created or written');

  // Ensure backup directory exists. The folders a new one was created in are flushed with the backup's own entry.
  const createdIn = existsSync(backupDir) ? [] : makeBackupDir(backupDir);
  if (destination) assertBackupDestination(destination, backupDir, 'written');

  const jobId = options.jobId ?? String(process.pid);
  const now = options.now?.() ?? Date.now();
  const step = (name: BackupStep): void => { options.onStep?.(name); };

  // CP-stm-086 D8 step 1: temps older than 24 h, except those of a known-active job. Both kinds: a pre-migration
  // job interrupted mid-copy leaves a temp as large as the database, and the periodic job runs far more often.
  const protectedIds = protectedJobIdsFor(db, jobId, options, now);
  removeAgedBackupTemps(backupDir, BACKUP_FILE_PREFIX, protectedIds, now);
  removeAgedBackupTemps(backupDir, PREMIGRATION_BACKUP_PREFIX, protectedIds, now);

  const filename = premigration ? premigrationBackupFileName(premigration, now) : periodicBackupFileName(sessionIndex, now);
  const backupPath = join(backupDir, filename);

  // Job id in the temp name prevents concurrent-backup races
  const tmpPath = `${backupPath}.${jobId}.tmp`;
  const brTmpPath = `${backupPath}.br.${jobId}.tmp`;

  // Pre-flight cleanup: clean up BOTH potential temp files from prior failed attempts (CP-027 Rev 5)
  unlinkQuiet(tmpPath);
  unlinkQuiet(brTmpPath);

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

    // 1. VACUUM INTO to temp file
    const escapedPath = tmpPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);
    step('after_vacuum_into');

    // 2. Clean backup copy: drop generated tables, reset embedding_status
    const backupDb = new Database(tmpPath);
    try {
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

      // Verify backup integrity
      const check = backupDb.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') {
        throw new Error(`Backup integrity check failed: ${check?.quick_check}`);
      }
    } finally {
      backupDb.close();
    }
    step('after_clean');

    // 3. CP-027 Rev 5: Brotli compression
    const rawStats = statSync(tmpPath);
    let finalPath: string;
    // Release item D (round 5): a pre-migration backup's digest of exactly the bytes checked here, and published.
    let sha256: string | undefined;
    // The compressed file sits beside the raw copy until it is complete: without room for it, keep the raw copy.
    const roomForCompressed = readFree(backupDir);
    const compress = rawStats.size <= config.brotliMaxSize
      && (roomForCompressed === null || roomForCompressed >= rawStats.size + spaceMargin(rawStats.size));
    if (compress) {
      const rawData = readFileSync(tmpPath);
      const compressed = zlib.brotliCompressSync(rawData, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BACKUP_BROTLI_QUALITY },
      });
      writeDurably(brTmpPath, compressed);
      // A pre-migration backup is the one copy an upgrade relies on: before it is published, prove that the file on
      // disk decompresses to the checked bytes (a write or codec fault would otherwise surface only at restore).
      if (premigration) {
        const onDisk = readFileSync(brTmpPath);
        if (!zlib.brotliDecompressSync(onDisk).equals(rawData)) {
          throw new Error('Pre-migration backup read-back failed: the compressed file does not reproduce the checked copy');
        }
        sha256 = createHash('sha256').update(onDisk).digest('hex');
      }
      unlinkWithRetry(tmpPath); // Delete raw only after compressed is fully written
      step('after_compress');
      if (destination) assertBackupDestination(destination, backupDir, 'published');
      // Create-only for a pre-migration backup (review R4-01): it never replaces a file at its name.
      if (premigration) publishCreateOnly(brTmpPath, backupPath + '.br');
      else renameWithRetry(brTmpPath, backupPath + '.br');
      finalPath = backupPath + '.br';
    } else {
      samsDebug.warn('backup', 'Backup stored uncompressed: larger than brotliMaxSize, or no room to compress it', {
        size: rawStats.size, threshold: config.brotliMaxSize, free: roomForCompressed,
      });
      if (premigration) sha256 = sha256OfFile(tmpPath).sha256;
      step('after_compress');
      if (destination) assertBackupDestination(destination, backupDir, 'published');
      if (premigration) publishCreateOnly(tmpPath, backupPath);
      else renameWithRetry(tmpPath, backupPath);
      finalPath = backupPath;
    }
    step('after_publish');

    // 4. Get backup file size
    const stat = statSync(finalPath);
    const sizeBytes = stat.size;
    // The new name must survive a crash too: flush its folder entry where the platform allows (review R2-05), and the
    // entries of any folder created for it (review round 3). A failed flush fails the backup.
    syncDirectory(backupDir);
    for (const parent of createdIn) syncDirectory(parent);
    // Release item D (K-12): say where this project's backups are, inside the project, so the restore script finds
    // them without repeating the configuration lookup, and still finds them if the database itself is lost. Only for
    // the project's own database: a backup of some other file (the operator CLI's) must not repoint it (R2-03).
    if (sameFile(db.filename, join(projectRoot, '.state', 'sams.db'))) recordBackupLocation(projectRoot, backupDir);

    if (premigration) {
      // The record says, inside the database, which backup precedes its upgrade (with the backup's digest), so it can be
      // found without a debug log. It binds nothing: the backup-and-upgrade sequence backs up and migrates the same
      // open file under one lock (lifecycle/premigration-upgrade.ts). A database that cannot take this write could
      // not take the migration either, so a failed write fails the job (the file stays, and is listed for a restore).
      // The periodic metadata, its change counter and rotation are left as they were: this copy is not part of
      // that schedule.
      try {
        setMetaValue(db, PREMIGRATION_RECORD_KEY, JSON.stringify({
          path: finalPath, from_version: premigration.fromVersion, to_version: premigration.toVersion,
          created_at: new Date(now).toISOString(), size_bytes: sizeBytes, sha256,
        }));
      } catch (err) {
        throw new Error(`the backup ${finalPath} was made, but its record could not be written into the database `
          + `(${err instanceof Error ? err.message : String(err)})`);
      }
      samsDebug.info('backup', 'Pre-migration backup created', {
        path: finalPath, fromVersion: premigration.fromVersion, toVersion: premigration.toVersion, sizeBytes, sha256,
      });
      return { path: finalPath, sessionIndex, sizeBytes, sha256 };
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

    // 6. Enforce rotation (in the admitted folder only, release item D round 5)
    if (destination) assertBackupDestination(destination, backupDir, 'removed');
    const deleted = await enforceRotation(backupDir, config.maxCount, basename(finalPath));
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
    unlinkQuiet(tmpPath);
    unlinkQuiet(brTmpPath);
    throw err;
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
 * Pre-migration backups are not counted (prunePremigrationBackups keeps those). Returns list of deleted filenames.
 */
export async function enforceRotation(backupDir: string, maxCount: number, justWritten?: string): Promise<string[]> {
  // CP-027 audit F10: Clamp invalid maxCount
  if (maxCount <= 0) return [];
  if (!existsSync(backupDir)) return [];

  const backupFiles = sortBackupNames(readdirSync(backupDir)
    .filter(f => f.startsWith(BACKUP_FILE_PREFIX) && (f.endsWith('.db.br') || f.endsWith('.db'))));

  if (backupFiles.length <= maxCount) return [];

  const toDelete = backupFiles.slice(0, backupFiles.length - maxCount).filter(f => f !== justWritten);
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
