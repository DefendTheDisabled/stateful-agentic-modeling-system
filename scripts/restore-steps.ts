/**
 * Restore steps for scripts/restore-backup.ts (CP-stm-092 P1).
 *
 * The operator script keeps argument parsing, decompression, backup verification, the success
 * text and process exit. The steps that touch the live database live here so that tests run the
 * same code the script runs: `prepareRestore` (gate, safety copy, fold and sidecar disposal, the
 * prepared replacement, the final pre-rename checks) and `publishRestore` (the one rename, the
 * post-replacement sidecar check and the integrity check). The boundary between the two is the
 * publication point; nothing else is injectable. Importing this module has no side effects.
 *
 * What a restore guarantees (CP-stm-092 1.2, 6.2 D1):
 * - It refuses while any connection holds the live database in WAL mode, idle or active: an
 *   EXCLUSIVE-mode read fails with SQLITE_BUSY while such a connection exists. Every SAMS opener
 *   sets WAL. A non-WAL target is refused unless the operator confirms every window is closed,
 *   because an idle DELETE-mode connection holds no lock and cannot be seen.
 * - The database's -wal, -shm and -journal files are part of the database. The old ones are
 *   removed before the replacement, never touched after it, and a missing database whose sidecars
 *   remain is refused.
 * - The live file is replaced by one rename and never deleted.
 * - One restore of a database at a time (release item D, review round 4): each restore first reserves its own working
 *   folder beside the database (`reserveRestoreStage`); a second restore of the same database refuses while it exists.
 *   The backup is staged, checked and installed from that folder only, and a restore removes only that folder and
 *   what it put there, never another invocation's files. So the file installed is the one this restore checked, and
 *   its safety copy is of the database it replaced. A restore that stops without finishing leaves the folder, and the
 *   next restore says to remove it.
 * - What it replaces is what it was decided for (round 10, review R9-02): the reservation records the live database as
 *   it is once reserved (absent, or that file), the caller decides (which project it is) only after that, and the gate,
 *   the safety copy, the fold and the replacement each act only while the path still leads to that entry and the
 *   working folder is still the one reserved; the gate connection is also checked by the caller (`confirmGate`). An
 *   absent database's path is filled create-only. Each check precedes its change; a change made by another process
 *   between a check and the very next call is not covered (an ordinary local tool, not a guard against a hostile
 *   process of the same user).
 * - Every file it writes is in a folder bound when it was chosen (round 11, review R10-02/R10-03): the stage in its
 *   reservation's physical place, resolved once just after the reservation was made, created only through the stage and
 *   used only while that folder and the staged file are still the ones it made; the safety copy in the backup folder's
 *   physical place as bound when the folder was chosen (`BoundFolder`), only while that is still the folder bound. A
 *   junction re-pointed afterwards does not lead either write elsewhere. The database's own -shm and inactive -journal
 *   are removed only just after the reservation is confirmed again.
 * - A sidecar present right after the rename shows that another process used the database during
 *   the restore; the restore then fails loudly. A clean result does not prove that no window opened:
 *   a window that writes only after the check is not seen. Starting no window while the restore
 *   runs remains the operator's precondition. Nothing here compares the result with the backup.
 */

import { Database } from 'bun:sqlite';
import {
  closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

/** The files SQLite keeps beside a database, which belong to it. */
export const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
export type SidecarSuffix = typeof SIDECAR_SUFFIXES[number];

/** Where the steps write their progress lines; the script passes the console. */
export interface RestoreReporter {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

export const consoleReporter: RestoreReporter = {
  info: line => console.log(line),
  warn: line => console.warn(line),
  error: line => console.error(line),
};

export interface RestorePlan {
  /** The live database path (it may not exist). */
  dbPath: string;
  /**
   * The backup to install, already checked by the caller. The script reserves its stage (`reserveRestoreStage`),
   * stages the backup at `stage.path` and checks that file, which is then installed as it is; a source elsewhere is
   * copied into the stage first.
   */
  sourcePath: string;
  /** The caller's reservation; without one, `prepareRestore` makes its own (and releases it on refusal). */
  stage?: RestoreStage;
  /** Where the pre-restore safety copy is written. */
  backupDir: string;
  /**
   * Round 11 (review R10-02): `backupDir` as the caller bound it when it chose it (the script: once the folder was
   * selected), or why it could not be bound. Without it, `prepareRestore` binds `backupDir` as it resolves at its start.
   * The safety copy is written in the bound folder's physical place, and only while that is still the folder bound.
   */
  backupFolder?: BoundFolder | string;
  /** Restoring federation.db: every window of every project in the workspace holds it. */
  federation: boolean;
  noSafetyCopy: boolean;
  /** The operator confirms every window using the database is closed (needed for a non-WAL target). */
  confirmClosed: boolean;
  /**
   * Release item D, round 10 (review R9-02): run on the live database's gate connection (holding its exclusive lock),
   * each time one is opened, before the safety copy, the fold and the replacement: why this database is not the one
   * the restore was decided for (the script: not the project it identified), or null. A refusal leaves it unchanged.
   */
  confirmGate?: (gate: Database) => string | null;
}

/** The result of `prepareRestore` that `publishRestore` consumes. */
export interface PreparedRestore {
  dbPath: string;
  tmpPath: string;
  /** File name of the pre-restore safety copy, or null when none was made. */
  safetyCopy: string | null;
  /** This restore's reservation; `publishRestore` releases it. */
  stage: RestoreStage;
  /**
   * No database was at the path when this restore reserved it: the replacement is put there create-only (round 10), so
   * a database that appeared meanwhile is never replaced.
   */
  createOnly: boolean;
}

/** The sidecar suffixes present beside `dbPath`, in SIDECAR_SUFFIXES order. */
export function presentSidecars(dbPath: string): SidecarSuffix[] {
  return SIDECAR_SUFFIXES.filter(suffix => existsSync(dbPath + suffix));
}

const sqliteCode = (error: unknown): string => String((error as { code?: unknown })?.code ?? '');
const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);

function closeQuietly(db: Database | null): void {
  try { db?.close(); } catch { /* already closed */ }
}

function safetySentence(safetyCopy: string | null): string {
  return safetyCopy === null
    ? 'No safety copy was made (--no-safety-copy).'
    : `The safety copy is ${safetyCopy}.`;
}

function safetyPhrase(safetyCopy: string | null): string {
  return safetyCopy === null
    ? 'no safety copy was made (--no-safety-copy)'
    : `the safety copy is ${safetyCopy}`;
}

function busyRefusal(plan: RestorePlan, tail: string): string {
  return plan.federation
    ? `✗ ${plan.dbPath} is open in another OpenCode window. Every window in every project of this workspace keeps the federation open; close them all, then retry. ${tail}`
    : `✗ ${plan.dbPath} is open in another OpenCode window. Close every window using this project, then retry. ${tail}`;
}

type GateResult =
  | { ok: true; gate: Database }
  | { ok: false; message: string };

/**
 * Open the live database in EXCLUSIVE locking mode and read from it (step 2a), then check its
 * journal mode (step 3). Every statement is run with `exec`, or `prepare` then `finalize`, so that
 * closing the gate releases the file at once: on Windows an unfinalized statement keeps it open
 * and the rename would fail. The read also rolls back a hot rollback journal.
 */
function openGate(plan: RestorePlan, tail: string, out: RestoreReporter): GateResult {
  let gate: Database | null = null;
  try {
    // { create: false } alone is SQLITE_MISUSE in bun:sqlite; both options keep a vanished file from being created.
    gate = new Database(plan.dbPath, { create: false, readwrite: true });
    try {
      const sqliteVec = require('sqlite-vec');
      gate.loadExtension(sqliteVec.getLoadablePath());
    } catch { /* vec0 may not be in use */ }
    gate.exec('PRAGMA busy_timeout = 1000');
    gate.exec('PRAGMA locking_mode = EXCLUSIVE');
    const read = gate.prepare('SELECT count(*) AS n FROM sqlite_master');
    try { read.get(); } finally { read.finalize(); }
    const modeQuery = gate.prepare('PRAGMA journal_mode');
    let mode: string;
    try {
      mode = String((modeQuery.get() as { journal_mode?: unknown } | null)?.journal_mode ?? '').toLowerCase();
    } finally {
      modeQuery.finalize();
    }
    if (mode !== 'wal' && !plan.confirmClosed) {
      closeQuietly(gate);
      return {
        ok: false,
        message: `✗ ${plan.dbPath} is not in WAL mode, so this check cannot see a window that has it open but idle. Make sure every window using it is closed, then re-run with --confirm-closed. ${tail}`,
      };
    }
    out.info(mode === 'wal'
      ? '  ✓ No window has the database open (exclusive lock held)'
      : '  ✓ Exclusive lock held (non-WAL; relying on --confirm-closed)');
    return { ok: true, gate };
  } catch (error) {
    closeQuietly(gate);
    const code = sqliteCode(error);
    if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) {
      return { ok: false, message: busyRefusal(plan, tail) };
    }
    if (code.startsWith('SQLITE_NOTADB') || code.startsWith('SQLITE_CORRUPT')) {
      return {
        ok: false,
        message: `✗ ${plan.dbPath} cannot be read as a database, so this script cannot check it or copy it safely. With every window closed, move it together with its -wal, -shm and -journal files out of this folder, then run the restore again: it restores into the empty path. ${tail}`,
      };
    }
    return { ok: false, message: `✗ Cannot check ${plan.dbPath}: ${messageOf(error)}. ${tail}` };
  }
}

/**
 * Fold the old WAL into the database and remove the old -shm, under the gate (step 5). TRUNCATE
 * checkpoint, then journal_mode=DELETE, which removes the -wal while the lock is held.
 */
function foldAndDispose(gate: Database, dbPath: string, confirm: () => string | null): void {
  const checkpoint = gate.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
  let busy: unknown;
  try {
    busy = (checkpoint.get() as { busy?: unknown } | null)?.busy;
  } finally {
    checkpoint.finalize();
  }
  if (busy !== 0) throw new Error(`the WAL checkpoint did not complete (busy=${String(busy)})`);
  const journal = gate.prepare('PRAGMA journal_mode = DELETE');
  let mode: string;
  try {
    mode = String((journal.get() as { journal_mode?: unknown } | null)?.journal_mode ?? '').toLowerCase();
  } finally {
    journal.finalize();
  }
  if (mode !== 'delete') throw new Error(`the journal mode stayed '${mode}'`);
  // Round 11 (review R10 SHOULD): the -shm removed is the reserved database's, checked just before.
  const moved = confirm();
  if (moved) throw new Error(`${moved}; its -shm was left as it is`);
  try {
    unlinkSync(dbPath + '-shm');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** First eight bytes of a rollback journal; SQLite treats a journal whose first byte is zero as not hot. */
function journalPrefixIsZero(journalPath: string): boolean {
  const fd = openSync(journalPath, 'r');
  try {
    const prefix = Buffer.alloc(8);
    const read = readSync(fd, prefix, 0, 8, 0);
    return prefix.subarray(0, read).every(byte => byte === 0);
  } finally {
    closeSync(fd);
  }
}

/**
 * The final checks before the rename (step 5's journal/WAL check, run after the gate is closed).
 * No sidecar of the old database may remain: a -wal or -shm here means another process opened the
 * database after the gate closed; a -journal is removed only when its first eight bytes are zero
 * (inactive by this rule, which is stricter than SQLite's first-byte test). Reading a few bytes is
 * safe here: this process holds no lock on the database. Exported for the journal-classification tests.
 */
export function checkBeforePublication(dbPath: string, confirm?: () => string | null): { ok: true } | { ok: false; message: string } {
  for (const suffix of ['-wal', '-shm'] as const) {
    if (existsSync(dbPath + suffix)) {
      return {
        ok: false,
        message: `✗ ${dbPath}${suffix} appeared after the database was checked, so another process has probably opened it; the restore cannot continue safely. Close every window, start none, then retry. Nothing was replaced.`,
      };
    }
  }
  const journalPath = dbPath + '-journal';
  if (existsSync(journalPath)) {
    let inactive: boolean;
    try {
      inactive = journalPrefixIsZero(journalPath);
    } catch (error) {
      return { ok: false, message: `✗ ${journalPath} cannot be read (${messageOf(error)}); the restore cannot continue safely. Nothing was replaced.` };
    }
    if (!inactive) {
      return {
        ok: false,
        message: `✗ ${journalPath} is not confirmed inactive (its first 8 bytes are not zero) after the database was opened; the restore cannot continue safely. Nothing was replaced.`,
      };
    }
    // Round 11 (review R10 SHOULD): the journal removed is the reserved database's, checked just before.
    const moved = confirm?.() ?? null;
    if (moved) return { ok: false, message: `✗ Refused: ${moved}; ${journalPath} was left as it is. Nothing was replaced.` };
    try {
      unlinkSync(journalPath);
    } catch (error) {
      return { ok: false, message: `✗ ${journalPath} could not be removed (${messageOf(error)}); the restore cannot continue safely. Nothing was replaced.` };
    }
  }
  return { ok: true };
}

/**
 * One restore's own working folder beside the live database (release item D, review round 4): `<database>.restore`,
 * created with a plain (non-recursive) mkdir, so it exists for one invocation at a time. It is both the restore's
 * reservation of that database — a second restore of the same database refuses while it exists, so restores of one
 * database never overlap and each safety copy is of the database its own restore replaces — and the only place this
 * restore stages the backup it checks and installs. A restore removes only this folder and the files it put there.
 */
export interface RestoreStage {
  /** The reserved folder, as named beside the database. */
  dir: string;
  /**
   * The staged database inside it: what is checked is this file, and this file is what is installed. Round 11 (review
   * R10-03): it is in the reserved folder's physical place, resolved once just after the folder was created (`real`),
   * so the stage is written there whatever `.state` later leads to; and it is written only through {@link create} or
   * {@link copyFrom}, which check that folder first and keep the file's identity.
   */
  path: string;
  /** The reserved folder's physical path, resolved once when it was reserved (round 11). */
  real: string;
  /** Create the staged file (create-only) in the reserved folder, write it through `write` and flush it. */
  create(write: (fd: number) => void): void;
  /** Stage a copy of `sourcePath`'s bytes, as {@link create} does. */
  copyFrom(sourcePath: string): void;
  /** Use the staged file through one descriptor, checked to be the file this restore staged; `r+` flushes allowed. */
  use<T>(flags: 'r' | 'r+', fn: (fd: number) => T): T;
  /** Throws unless the reserved folder is still this restore's and the staged file is still the one it made. */
  checkStaged(when: string): void;
  /**
   * Release item D, round 10 (review R9-02): the live database as this reservation found it, just after it was made
   * (absent, or the file at the path then). A restore of one database is decided after its reservation, and it copies,
   * folds and replaces only that same file; a database that appeared at an absent path is never replaced.
   */
  target: TargetEntry;
  /**
   * Why this restore may no longer change the target, or null: its working folder must still be the one it reserved
   * (a re-pointed `.state` leads elsewhere), and the live database's path must still lead to {@link target}.
   */
  problem(): string | null;
  /**
   * Remove what this restore put in its folder (the staged file unless installed, its sidecars) and the folder, only
   * while the folder is still the one it reserved; otherwise nothing is removed.
   */
  release(): void;
}

/** What a path is (links not followed): nothing, or the entry with this identity on its volume. */
export type TargetEntry = { present: false } | { present: true; dev: bigint; ino: bigint };

/** The entry at `path`, or a description of why it cannot be told. */
function entryAt(path: string): TargetEntry | string {
  try {
    const s = lstatSync(path, { bigint: true });
    return { present: true, dev: s.dev, ino: s.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { present: false };
    return `whether ${path} exists cannot be told (${messageOf(error)})`;
  }
}

function sameEntry(a: TargetEntry, b: TargetEntry): boolean {
  if (!a.present || !b.present) return a.present === b.present;
  return a.dev === b.dev && a.ino === b.ino;
}

/** The working folder a restore of `dbPath` reserves (`reserveRestoreStage`). */
export function restoreStageDir(dbPath: string): string {
  return `${dbPath}.restore`;
}

const STAGE_FILE = 'staged.db';
const STAGE_OWNER = 'restore.json';

/** Thrown when another restore of the same database holds its reservation (or an earlier one did not finish). */
export class RestoreReservedError extends Error {}

/** Reserve this restore's working folder; throws RestoreReservedError when another restore holds it. */
export function reserveRestoreStage(dbPath: string): RestoreStage {
  const dir = restoreStageDir(dbPath);
  try {
    mkdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let holder = '';
    try {
      const owner = JSON.parse(readFileSync(join(dir, STAGE_OWNER), 'utf8')) as { pid?: unknown; started_at?: unknown };
      holder = ` (process ${String(owner.pid)}, started ${String(owner.started_at)})`;
    } catch { /* unreadable: named without its owner */ }
    throw new RestoreReservedError(`another restore of ${dbPath} is running${holder}, or one stopped before it finished: its `
      + `working folder ${dir} exists. A restore of one database runs alone. If no restore is running, delete that folder `
      + '(it holds only that restore\'s staged copy, never the live database), then retry. Nothing was changed.');
  }
  // Round 11 (review R10-03): the folder just made, at its physical place, resolved once; from here the stage is that
  // place, not whatever `.state/<db>.restore` later leads to. A folder that is not empty is not the one just made (a
  // re-pointed .state led the name to another restore's leftover folder): it is refused and left as it is.
  let real: string;
  let reserved: TargetEntry | string;
  try {
    real = realpathSync.native(dir);
    reserved = entryAt(real);
    if (typeof reserved !== 'string' && readdirSync(real).length > 0) {
      reserved = `${dir} is not the empty folder this restore just made (.state was moved or re-pointed)`;
    }
  } catch (error) {
    throw new Error(`this restore's working folder ${dir} cannot be resolved (${messageOf(error)}); it was left as it is. Nothing was changed.`);
  }
  if (typeof reserved === 'string') throw new Error(`${reserved}; it was left as it is. Nothing was changed.`);
  const folder = reserved;
  const ours = (): boolean => { const now = entryAt(real); return typeof now !== 'string' && sameEntry(now, folder); };
  const path = join(real, STAGE_FILE);
  const ownerPath = join(real, STAGE_OWNER);
  // The files this restore made in its folder, by identity: only these are removed when it is released.
  let staged: TargetEntry | null = null;
  let owner: TargetEntry | null = null;
  const removeOwn = (file: string, identity: TargetEntry | null): void => {
    if (identity === null || !ours()) return;
    const now = entryAt(file);
    if (typeof now !== 'string' && now.present && sameEntry(now, identity)) removeQuietly(file);
  };
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    // Only this reservation's own folder and the files it made there; anything else is left alone.
    removeOwn(path, staged);
    // SQLite's own files beside the staged copy (a read of it may create them) are in this restore's folder only.
    for (const suffix of SIDECAR_SUFFIXES) { if (ours()) removeQuietly(path + suffix); }
    removeOwn(ownerPath, owner);
    if (!ours()) return;
    try { rmdirSync(real); } catch { /* something else was put there: left in place, never deleted blindly */ }
  };
  const checkStaged = (when: string): void => {
    if (!ours()) throw new Error(`this restore's working folder ${dir} is no longer the one it reserved, so nothing was ${when}`);
    const now = entryAt(path);
    if (staged === null || typeof now === 'string' || !now.present || !sameEntry(now, staged)) {
      throw new Error(`${path} is not the file this restore staged, so nothing was ${when}`);
    }
  };
  const create = (write: (fd: number) => void): void => {
    if (!ours()) throw new Error(`this restore's working folder ${dir} is no longer the one it reserved; nothing was staged`);
    if (staged !== null) throw new Error(`${path} was staged already`);
    const fd = openSync(path, 'wx');
    try {
      const s = fstatSync(fd, { bigint: true });
      staged = { present: true, dev: s.dev, ino: s.ino };
      write(fd);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  };
  try {
    const fd = openSync(ownerPath, 'wx');
    try {
      const s = fstatSync(fd, { bigint: true });
      owner = { present: true, dev: s.dev, ino: s.ino };
      writeAll(fd, Buffer.from(JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n'));
    } finally { closeSync(fd); }
  } catch (error) {
    release();
    throw new Error(`this restore's working folder ${dir} could not be marked as its own (${messageOf(error)}). Nothing was changed.`);
  }
  // Round 10 (review R9-02): the target as it is now that this restore holds the reservation; everything this restore
  // decides about the target (which project it is) is read after this, and every change is made only to this entry.
  const target = entryAt(dbPath);
  if (typeof target === 'string') {
    release();
    throw new Error(`${target}. Nothing was changed.`);
  }
  return {
    dir, path, real, target, release, create, checkStaged,
    copyFrom(sourcePath: string): void {
      create(fd => {
        const from = openSync(sourcePath, 'r');
        try { copyDescriptor(from, fd); } finally { closeSync(from); }
      });
    },
    use<T>(flags: 'r' | 'r+', fn: (fd: number) => T): T {
      checkStaged(flags === 'r' ? 'read' : 'flushed');
      const fd = openSync(path, flags);
      try {
        const s = fstatSync(fd, { bigint: true });
        if (!sameEntry({ present: true, dev: s.dev, ino: s.ino }, staged!)) {
          throw new Error(`${path} is not the file this restore staged`);
        }
        return fn(fd);
      } finally { closeSync(fd); }
    },
    problem(): string | null {
      if (!ours()) return `this restore's working folder ${dir} is no longer the one it reserved (.state was moved or re-pointed)`;
      // Round 11: the database's folder still leads where it did when the reservation was made beside it.
      let alias: string | null = null;
      try { alias = realpathSync.native(dir); } catch { /* reported below */ }
      if (alias === null || !samePath(alias, real)) {
        return `${dir} now leads to ${alias ?? 'a place that cannot be resolved'}, not to this restore's working folder ${real} (.state was moved or re-pointed)`;
      }
      const now = entryAt(dbPath);
      if (typeof now === 'string') return now;
      if (sameEntry(now, target)) return null;
      if (!target.present) return `${dbPath} appeared after this restore began, when no database was there`;
      return now.present ? `${dbPath} is now another file than the database this restore began with`
        : `${dbPath} was removed after this restore began`;
    },
  };
}

/** Two resolved paths name the same place (case-folded on Windows). */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Write all of `data` through `fd`. */
function writeAll(fd: number, data: Uint8Array): void {
  let written = 0;
  while (written < data.length) written += writeSync(fd, data, written, data.length - written);
}

/** Copy everything readable through `from` into `to`, in chunks. */
function copyDescriptor(from: number, to: number): void {
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    const read = readSync(from, chunk, 0, chunk.length, position);
    if (read === 0) break;
    writeAll(to, read === chunk.length ? chunk : chunk.subarray(0, read));
    position += read;
  }
}

/**
 * A folder as it was chosen (release item D, round 11, review R10-02): its physical path, resolved once (junctions
 * followed then), and that folder's identity. What is written into it is written at `real`, so a junction re-pointed
 * afterwards does not lead the write elsewhere; and only while `real` is still that folder.
 */
export interface BoundFolder { dir: string; real: string; dev: bigint; ino: bigint }

/** Bind `dir` as it resolves now, or say why it cannot be. */
export function bindFolder(dir: string): BoundFolder | string {
  try {
    const real = realpathSync.native(dir);
    const s = lstatSync(real, { bigint: true });
    if (!s.isDirectory()) return `${dir} is not a folder`;
    return { dir, real, dev: s.dev, ino: s.ino };
  } catch (error) {
    return `${dir} cannot be resolved (${messageOf(error)})`;
  }
}

/** Why a bound folder is no longer the one it was bound to, or null. */
export function boundFolderProblem(folder: BoundFolder): string | null {
  const now = entryAt(folder.real);
  if (typeof now === 'string') return now;
  if (!now.present || now.dev !== folder.dev || now.ino !== folder.ino) {
    return `the folder ${folder.dir} was chosen as (${folder.real}) was moved or replaced since`;
  }
  return null;
}

/**
 * The replacement in this restore's own folder, flushed to disk (step 6). A source already staged there (the script's)
 * is installed as it is; any other is copied there first, create-only, through the stage (round 11).
 */
function prepareReplacement(sourcePath: string, stage: RestoreStage): void {
  if (!samePath(resolve(sourcePath), resolve(stage.path))) stage.copyFrom(sourcePath);
  else stage.use('r+', fsyncSync);
}

/**
 * A pre-restore safety copy's name: to the millisecond, with a random part, so it never names an existing file — the
 * backup being restored included (a same-second undo restores the previous restore's safety copy).
 */
function safetyCopyName(): string {
  return `sams-pre-restore-${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}.db`;
}

function removeQuietly(path: string): void {
  try { unlinkSync(path); } catch { /* absent */ }
}

/**
 * Everything up to the publication point: the reservation (unless the caller holds one), the absent-target check or
 * the gate, the safety copy, the fold and sidecar disposal, the prepared replacement, closing the gate and the final
 * pre-rename checks. Returns null on refusal, after reporting it; the live database is then unreplaced, and a
 * reservation made here is released.
 */
export function prepareRestore(plan: RestorePlan, out: RestoreReporter = consoleReporter): PreparedRestore | null {
  const { dbPath } = plan;
  let stage: RestoreStage;
  if (plan.stage) {
    stage = plan.stage;
  } else {
    try { stage = reserveRestoreStage(dbPath); } catch (error) {
      out.error(`✗ ${messageOf(error)}`);
      return null;
    }
  }
  const refuse = (): null => { if (!plan.stage) stage.release(); return null; };
  const tmpPath = stage.path;
  let safetyCopy: string | null = null;
  // Round 10 (review R9-02): every change below is to the database this restore reserved and was decided for. A
  // different one (another restore or program put it there, or .state now leads elsewhere) is refused unchanged.
  const changed = (tail: string): boolean => {
    const problem = stage.problem();
    if (problem) out.error(`✗ Refused: ${problem}. The restore was decided for the database that was there; run it again to decide it for this one. ${tail}`);
    return problem !== null;
  };
  const notTheTarget = (gate: Database, tail: string): boolean => {
    if (changed(tail)) return true;
    const problem = plan.confirmGate?.(gate) ?? null;
    if (problem) out.error(`✗ Refused: ${problem}. ${tail}`);
    return problem !== null;
  };

  if (!stage.target.present) {
    if (changed('Nothing was changed.')) return refuse();
    // No database to hold, so no gate; but its sidecars must not end up beside the restored file:
    // SQLite would roll a hot journal (or a WAL) into it on the next open.
    const left = presentSidecars(dbPath);
    if (left.length > 0) {
      out.error(`✗ ${dbPath} is missing but its ${left.join(', ')} file(s) remain. They belong to the database that was moved or deleted; move them to the same place, then retry. Nothing was changed.`);
      return refuse();
    }
    out.info('Step 5: Restoring database...');
    try {
      prepareReplacement(plan.sourcePath, stage);
    } catch (error) {
      out.error(`  ✗ Restore failed: ${messageOf(error)}`);
      return refuse();
    }
    return { dbPath, tmpPath, safetyCopy, stage, createOnly: true };
  }

  // Round 11 (review R10-02): the safety copy's folder as chosen, bound now unless the caller bound it at its choice.
  const undoFolder = plan.noSafetyCopy ? null : plan.backupFolder ?? bindFolder(plan.backupDir);

  out.info('Step 2: Checking that no window has the database open...');
  // Round 11: checked just before each gate opens (its first read can roll back a hot journal, a write).
  if (changed('Nothing was changed.')) return refuse();
  let opened = openGate(plan, 'Nothing was changed.', out);
  if (!opened.ok) {
    out.error(opened.message);
    return refuse();
  }
  let gate: Database | null = opened.gate;

  try {
    if (notTheTarget(gate, 'Nothing was changed.')) return refuse();
    // Unchanged warning; statSync does not open the file, so it leaves the gate's locks alone.
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath) && statSync(walPath).size > 0) {
      out.warn('  ⚠ WAL file exists — may indicate recent activity or unclean shutdown.');
    }

    if (!plan.noSafetyCopy) {
      out.info('Step 3: Creating pre-restore safety copy...');
      // Create-only (review rounds 3 and 4): the name is reserved first, by an exclusive create of an empty file this
      // restore then owns. VACUUM INTO writes into that empty file; if it fails, only that reservation is removed, and
      // the raw fallback copies create-only too. A safety copy never overwrites anything, the backup being restored
      // included, and a failure never removes another program's file.
      // Round 11 (review R10-02): written at the chosen folder's physical place (not through a junction that may have
      // been re-pointed since it was chosen), and only while that is still the folder chosen; checked before each write.
      if (typeof undoFolder === 'string' || undoFolder === null) {
        out.error(`  ⚠ Safety copy failed: its folder cannot be used (${undoFolder ?? 'none'}). Nothing was changed.`);
        out.error('  Use --no-safety-copy to skip (not recommended)');
        return refuse();
      }
      const folder = undoFolder;
      const folderMoved = (): string | null => boundFolderProblem(folder);
      const safetyFilename = safetyCopyName();
      const safetyPath = join(folder.real, safetyFilename);
      if (presentSidecars(safetyPath).length > 0) {
        out.error(`  ⚠ Safety copy failed: files named ${safetyPath}-wal/-shm/-journal already exist. Nothing was changed.`);
        return refuse();
      }
      const unbound = folderMoved();
      if (unbound) {
        out.error(`  ⚠ Safety copy failed: ${unbound}. Nothing was changed.`);
        return refuse();
      }
      let reservedCopy: TargetEntry;
      try {
        const fd = openSync(safetyPath, 'wx');
        try { const s = fstatSync(fd, { bigint: true }); reservedCopy = { present: true, dev: s.dev, ino: s.ino }; }
        finally { closeSync(fd); }
      } catch (error) {
        out.error(`  ⚠ Safety copy failed: ${safetyPath} could not be reserved (${messageOf(error)}). Nothing was changed.`);
        return refuse();
      }
      // Round 10: the reservation is removed only while its name still leads to the file this restore created.
      const ownCopy = (): boolean => folderMoved() === null && (() => { const now = entryAt(safetyPath); return typeof now !== 'string' && sameEntry(now, reservedCopy); })();
      try {
        // Through the gate: a second connection would be blocked by the gate's lock, and on POSIX
        // closing one would drop the gate's own lock. Into this restore's own reserved file, in the bound folder.
        if (!ownCopy()) throw new Error(`${safetyPath} is no longer the file this restore reserved in ${folder.real}`);
        gate!.exec(`VACUUM INTO '${safetyPath.replace(/'/g, "''")}'`);
        safetyCopy = safetyFilename;
        out.info(`  ✓ Safety copy created: ${safetyFilename}`);
      } catch (vacuumError) {
        // Supported damage class: the schema reads but data pages are damaged. Close the gate,
        // copy the whole unit, then take the gate again.
        closeQuietly(gate);
        gate = null;
        out.warn(`  ⚠ VACUUM INTO failed (DB may be corrupt): ${messageOf(vacuumError)}`);
        out.warn('  Falling back to raw file copy for safety...');
        try {
          // The file at the name is this restore's own reservation (a failed VACUUM INTO may have written part of it);
          // it is removed only while it still is (round 10). The raw copy is of the database this restore reserved.
          if (!ownCopy()) throw new Error(`${safetyPath} is no longer the file this restore reserved, so it was left as it is`);
          removeQuietly(safetyPath);
          // Round 11: the database copied is the reserved one and the folder written is the bound one, checked before
          // each copy.
          const before = (): void => {
            const moved = stage.problem() ?? folderMoved();
            if (moved) throw new Error(moved);
          };
          before();
          copyFileSync(dbPath, safetyPath, fsConstants.COPYFILE_EXCL);
          for (const suffix of SIDECAR_SUFFIXES) {
            if (!existsSync(dbPath + suffix)) continue;
            before();
            copyFileSync(dbPath + suffix, safetyPath + suffix, fsConstants.COPYFILE_EXCL);
          }
        } catch (copyError) {
          out.error(`  ⚠ Safety copy failed: ${messageOf(copyError)}`);
          out.error('  Use --no-safety-copy to skip (not recommended)');
          return refuse();
        }
        safetyCopy = safetyFilename;
        out.info(`  ✓ Safety copy created (raw copy): ${safetyFilename}`);
        // Round 11: checked again before the gate is taken again (its first read can write).
        if (changed(`The safety copy ${safetyFilename} was made; nothing else was changed.`)) return refuse();
        opened = openGate(plan, `The safety copy ${safetyFilename} was made; nothing else was changed.`, out);
        if (!opened.ok) {
          out.error(opened.message);
          return refuse();
        }
        gate = opened.gate;
        if (notTheTarget(gate, `The safety copy ${safetyFilename} was made; nothing else was changed.`)) return refuse();
      }
    } else {
      out.info('Step 3: Skipping safety copy (--no-safety-copy)');
    }

    out.info('Step 4: Folding the WAL and removing the old database files beside it...');
    if (changed(`Nothing was replaced; ${safetyPhrase(safetyCopy)}.`)) return refuse();
    try {
      foldAndDispose(gate!, dbPath, () => stage.problem());
      out.info('  ✓ WAL folded into the database; -wal and -shm removed');
    } catch (error) {
      out.error(`✗ Could not fold the live database's WAL into it: ${messageOf(error)}. The live database is intact (it may be left in DELETE mode, which SAMS's next open sets back to WAL). Nothing was replaced; ${safetyPhrase(safetyCopy)}.`);
      return refuse();
    }

    out.info('Step 5: Restoring database...');
    try {
      prepareReplacement(plan.sourcePath, stage);
    } catch (error) {
      out.error(`  ✗ Restore failed: ${messageOf(error)}. The live database was not replaced; ${safetyPhrase(safetyCopy)}.`);
      return refuse();
    }
  } finally {
    // Every gate statement is finalized, so this releases the file at once.
    closeQuietly(gate);
  }

  const checked = checkBeforePublication(dbPath, () => stage.problem());
  if (!checked.ok) {
    out.error(checked.message);
    return refuse();
  }
  return { dbPath, tmpPath, safetyCopy, stage, createOnly: false };
}

/**
 * Put the replacement at an absent database's path, create-only (round 10, review R9-02): a hard link, or where the
 * folder's filesystem has none, an exclusive copy, flushed. A database that appeared at the path is never replaced.
 */
function installCreateOnly(tmpPath: string, dbPath: string): void {
  try {
    linkSync(tmpPath, dbPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') throw new Error(`${dbPath} appeared during the restore, when no database was there before; it was not replaced`);
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM', 'EINVAL'].includes(code)) throw error;
  }
  copyFileSync(tmpPath, dbPath, fsConstants.COPYFILE_EXCL);
  const fd = openSync(dbPath, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Publish the prepared replacement with one rename from this restore's own folder, then verify: the sidecar check
 * first, before any connection of this script opens the restored file, then the integrity check. Releases the
 * reservation either way. Returns false on failure, after reporting it. Never removes a sidecar of the live database.
 */
export function publishRestore(prepared: PreparedRestore, out: RestoreReporter = consoleReporter): boolean {
  const { dbPath, tmpPath, safetyCopy, stage, createOnly } = prepared;
  try {
    // Round 10 (review R9-02): at the publication point, the target is still the database this restore was decided
    // for (or still absent); otherwise nothing is replaced.
    let problem = stage.problem();
    // Round 11 (review R10-03): and the file installed is the one this restore staged and checked.
    if (!problem) { try { stage.checkStaged('installed'); } catch (error) { problem = messageOf(error); } }
    if (problem) {
      out.error(`  ✗ Refused: ${problem}. The live database was not replaced; ${safetyPhrase(safetyCopy)}.`);
      return false;
    }
    try {
      if (createOnly) installCreateOnly(tmpPath, dbPath);
      else renameSync(tmpPath, dbPath);
    } catch (error) {
      out.error(`  ✗ Restore failed: ${messageOf(error)}. Another window probably opened the database during the restore. The live database was not replaced; ${safetyPhrase(safetyCopy)}.`);
      return false;
    }
    if (process.platform !== 'win32') {
      try {
        const fd = openSync(dirname(dbPath), 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      } catch (error) {
        out.warn(`  ⚠ Could not flush the directory of ${basename(dbPath)}: ${messageOf(error)}`);
      }
    }
    out.info('  ✓ Database restored');

    out.info('Step 6: Verifying restored database...');
    const present = presentSidecars(dbPath);
    if (present.length > 0) {
      out.error(`✗ Another process used ${dbPath} during the restore (its ${present.join(', ')} file(s) are present beside the restored database), so the restored data may have been overlaid. Close every window, start none, then run the restore again. ${safetySentence(safetyCopy)}`);
      return false;
    }
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const check = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
        if (check?.integrity_check === 'ok') {
          out.info('  ✓ Restored database integrity verified');
        } else {
          out.error(`  ✗ Restored database integrity FAILED: ${check?.integrity_check}`);
          return false;
        }
      } finally {
        db.close();
      }
    } catch (error) {
      out.error(`  ✗ Cannot verify restored database: ${messageOf(error)}`);
      return false;
    }
    return true;
  } finally {
    stage.release();
  }
}
