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
 *   physical place as bound when the folder was chosen (`bindFolder`), only while that is still the folder bound. A
 *   junction re-pointed afterwards does not lead either write elsewhere. The database's own -shm and inactive -journal
 *   are removed only just after the reservation is confirmed again.
 * - A sidecar present right after the rename shows that another process used the database during
 *   the restore; the restore then fails loudly. A clean result does not prove that no window opened:
 *   a window that writes only after the check is not seen. Starting no window while the restore
 *   runs remains the operator's precondition. Nothing here compares the result with the backup.
 *
 * Round 12 (review R11): every file and folder operation here goes through core/bound-fs.ts. The database's folder is
 * bound when the restore reserves its target (held to its name: a `.state` re-pointed or replaced afterwards is
 * refused), the stage when it is made, the backup folder when the caller chose it (its undo copy goes there), and the
 * backup file the caller selected; each is checked by identity immediately before each operation.
 *
 * Round 13 (review R12-02): the safety copy's files, as made, are carried to the replacement: it goes ahead only while
 * each is still there as made (checked before every attempt), so a restore never retires the live database after its
 * only copy went missing. The file installed is then checked by its identity (review R12-S2).
 */

import type { Database } from 'bun:sqlite';
import { readSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { BoundDir, BoundFile, BoundFsError, samePath } from '../src/core/bound-fs.js';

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
   * selected), or why it could not be bound. Without it, `prepareRestore` binds `backupDir` as it is at its start.
   * Round 12: a core/bound-fs.ts folder, held to its object: the safety copy is written at its real path, and only
   * while that is still the folder bound, whatever its name leads to later.
   */
  backupFolder?: BoundDir | string;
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
  /**
   * Round 13 (review R12-02): the safety copy as made, bound (its main file and, for a raw copy, the sidecars copied
   * with it). The replacement goes ahead only while every one is still there as made: checked before each attempt.
   */
  undo: BoundFile[];
  /** Round 13 (review R12-S2): set by `publishRestore`: the file installed, bound, for the checks after it. */
  installed?: BoundFile;
  /** This restore's reservation; `publishRestore` releases it. */
  stage: RestoreStage;
  /**
   * No database was at the path when this restore reserved it: the replacement is put there create-only (round 10), so
   * a database that appeared meanwhile is never replaced.
   */
  createOnly: boolean;
}

/** The sidecar suffixes present beside `dbPath`, in SIDECAR_SUFFIXES order (read through its folder's binding). */
export function presentSidecars(dbPath: string, folder?: BoundDir): SidecarSuffix[] {
  const dir = folder ?? BoundDir.tryBind(dirname(resolve(dbPath)), { pinned: true });
  if (typeof dir === 'string') return [];
  const name = basename(dbPath);
  return SIDECAR_SUFFIXES.filter(suffix => dir.entry(name + suffix) !== null);
}

const sqliteCode = (error: unknown): string => String((error as { code?: unknown })?.code ?? '');
const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);
const errorCode = (error: unknown): string => String((error as { code?: unknown })?.code ?? '');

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

/**
 * Round 13 (review R12-02): why the safety copy made is no longer there as it was made (a file of it removed, moved or
 * replaced, or its folder moved), or null. With none made (--no-safety-copy, or no database to copy), null.
 */
function undoProblem(undo: readonly BoundFile[]): string | null {
  for (const file of undo) {
    const problem = file.problem();
    if (problem) return `the safety copy ${file.path} is no longer the copy this restore made (${problem})`;
  }
  return null;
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
 * and the rename would fail. The read also rolls back a hot rollback journal. Round 12: opened through the
 * database's folder as the reservation bound it, and only on the file the reservation found there.
 */
function openGate(plan: RestorePlan, stage: RestoreStage, tail: string, out: RestoreReporter): GateResult {
  let gate: Database | null = null;
  try {
    // Existing only (create: false with readwrite: a vanished file is never created).
    gate = stage.folder.openDatabase(stage.name, { kind: 'sqlite-write' }, stage.targetFile());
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
    if (error instanceof BoundFsError) {
      return { ok: false, message: `✗ Refused: ${error.message}. The restore was decided for the database that was there; run it again to decide it for this one. ${tail}` };
    }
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
 * checkpoint, then journal_mode=DELETE, which removes the -wal while the lock is held. Round 12: the -shm removed is
 * the file found at the reserved database's -shm name just after the reservation is confirmed again, removed by that
 * identity through the bound folder.
 */
function foldAndDispose(gate: Database, stage: RestoreStage, confirm: () => string | null): void {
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
  const shm = stage.folder.fileIfPresent(stage.name + '-shm');
  if (shm) stage.folder.unlink(shm, () => { const now = confirm(); if (now) throw new Error(`${now}; its -shm was left as it is`); });
}

/** First eight bytes of a rollback journal; SQLite treats a journal whose first byte is zero as not hot. */
function journalPrefixIsZero(journal: BoundFile): boolean {
  return journal.use('r', fd => {
    const prefix = Buffer.alloc(8);
    const read = readSync(fd, prefix, 0, 8, 0);
    return prefix.subarray(0, read).every(byte => byte === 0);
  });
}

/**
 * The final checks before the rename (step 5's journal/WAL check, run after the gate is closed).
 * No sidecar of the old database may remain: a -wal or -shm here means another process opened the
 * database after the gate closed; a -journal is removed only when its first eight bytes are zero
 * (inactive by this rule, which is stricter than SQLite's first-byte test). Reading a few bytes is
 * safe here: this process holds no lock on the database. Exported for the journal-classification tests.
 * Round 12: through the database's folder as bound (`folder`; bound here when not given); the journal judged inactive
 * is the one removed, by its identity.
 */
export function checkBeforePublication(dbPath: string, confirm?: () => string | null, folder?: BoundDir):
  { ok: true } | { ok: false; message: string } {
  let dir: BoundDir;
  try { dir = folder ?? BoundDir.bind(dirname(resolve(dbPath)), { pinned: true }); } catch (error) {
    return { ok: false, message: `✗ ${dbPath}'s folder cannot be used (${messageOf(error)}); the restore cannot continue safely. Nothing was replaced.` };
  }
  const name = basename(dbPath);
  for (const suffix of ['-wal', '-shm'] as const) {
    let present: boolean;
    try { present = dir.entry(name + suffix) !== null; } catch (error) {
      return { ok: false, message: `✗ Refused: ${messageOf(error)}. Nothing was replaced.` };
    }
    if (present) {
      return {
        ok: false,
        message: `✗ ${dbPath}${suffix} appeared after the database was checked, so another process has probably opened it; the restore cannot continue safely. Close every window, start none, then retry. Nothing was replaced.`,
      };
    }
  }
  const journalPath = dbPath + '-journal';
  let journal: BoundFile | null;
  try { journal = dir.fileIfPresent(name + '-journal'); } catch (error) {
    return { ok: false, message: `✗ ${journalPath} cannot be read (${messageOf(error)}); the restore cannot continue safely. Nothing was replaced.` };
  }
  if (journal) {
    let inactive: boolean;
    try {
      inactive = journalPrefixIsZero(journal);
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
      dir.unlink(journal, () => { const now = confirm?.() ?? null; if (now) throw new Error(now); });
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
  /** Round 12: the live database's folder, bound when the reservation was made (held to its name). */
  folder: BoundDir;
  /** The live database's file name in {@link folder}. */
  name: string;
  /** Create the staged file (create-only) in the reserved folder with `data` (bytes, or written through the descriptor), flushed. */
  create(data: Uint8Array | ((fd: number) => void)): void;
  /** Stage a copy of `source`'s bytes (a bound file, or a path bound now), read through its own checked descriptor. */
  copyFrom(source: BoundFile | string): void;
  /** Use the staged file through one descriptor, checked to be the file this restore staged; `r+` flushes allowed. */
  use<T>(flags: 'r' | 'r+', fn: (fd: number) => T): T;
  /** Open the staged file read-only (round 12), checked on both sides of the open. */
  openStaged(): Database;
  /** Throws unless the reserved folder is still this restore's and the staged file is still the one it made. */
  checkStaged(when: string): void;
  /**
   * Release item D, round 10 (review R9-02): the live database as this reservation found it, just after it was made
   * (absent, or the file at the path then). A restore of one database is decided after its reservation, and it copies,
   * folds and replaces only that same file; a database that appeared at an absent path is never replaced.
   */
  target: TargetEntry;
  /** The live database as the reservation found it, bound (null when there was none). */
  targetFile(): BoundFile | null;
  /** The staged file, bound (null before it is staged). */
  staged(): BoundFile | null;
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

function sameEntry(a: TargetEntry, b: TargetEntry): boolean {
  if (!a.present || !b.present) return a.present === b.present;
  return a.dev === b.dev && a.ino === b.ino;
}

/** The entry `name` in `folder`, or a description of why it cannot be told. */
function entryIn(folder: BoundDir, name: string): TargetEntry | string {
  try {
    const entry = folder.entry(name);
    return entry === null ? { present: false } : { present: true, dev: entry.identity.dev, ino: entry.identity.ino };
  } catch (error) {
    return `whether ${folder.at(name)} exists cannot be told (${messageOf(error)})`;
  }
}

/** The working folder a restore of `dbPath` reserves (`reserveRestoreStage`). */
export function restoreStageDir(dbPath: string): string {
  return `${dbPath}.restore`;
}

const STAGE_FILE = 'staged.db';
const STAGE_OWNER = 'restore.json';

/** Thrown when another restore of the same database holds its reservation (or an earlier one did not finish). */
export class RestoreReservedError extends Error {}

const MOVED = '.state was moved or re-pointed';

/**
 * Reserve this restore's working folder; throws RestoreReservedError when another restore holds it. Round 12: made
 * through `folder`, the live database's folder as the caller bound it (held to its name; bound here when not given),
 * and everything after goes through that binding and the new folder's own.
 */
export function reserveRestoreStage(dbPath: string, folder?: BoundDir): RestoreStage {
  const dir = restoreStageDir(dbPath);
  const name = basename(dbPath);
  const stageName = basename(dir);
  let targetFolder: BoundDir;
  try { targetFolder = folder ?? BoundDir.bind(dirname(resolve(dbPath)), { pinned: true }); } catch (error) {
    throw new Error(`the folder of ${dbPath} cannot be used (${messageOf(error)}). Nothing was changed.`);
  }
  let stageDir: BoundDir;
  try {
    stageDir = targetFolder.mkdir(stageName, { pinned: false });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw new Error(`this restore's working folder ${dir} could not be made (${messageOf(error)}). Nothing was changed.`);
    }
    let holder = '';
    try {
      const owner = JSON.parse(targetFolder.child(stageName, { pinned: false }).readIfPresent(STAGE_OWNER)?.toString('utf8') ?? '{}') as
        { pid?: unknown; started_at?: unknown };
      if (owner.pid !== undefined) holder = ` (process ${String(owner.pid)}, started ${String(owner.started_at)})`;
    } catch { /* unreadable: named without its owner */ }
    throw new RestoreReservedError(`another restore of ${dbPath} is running${holder}, or one stopped before it finished: its `
      + `working folder ${dir} exists. A restore of one database runs alone. If no restore is running, delete that folder `
      + '(it holds only that restore\'s staged copy, never the live database), then retry. Nothing was changed.');
  }
  // Round 11 (review R10-03): the folder just made, at its physical place; from here the stage is that folder object,
  // not whatever `.state/<db>.restore` later leads to. A folder that is not empty, or not in the database's folder, is
  // not the one just made (a re-pointed .state led the name elsewhere): it is refused and left as it is.
  let refusal: string | null = null;
  try {
    if (!samePath(stageDir.real, resolve(targetFolder.real, stageName))) refusal = `${dir} is not a folder made in ${targetFolder.real} (${MOVED})`;
    else if (stageDir.list().length > 0) refusal = `${dir} is not the empty folder this restore just made (${MOVED})`;
  } catch (error) { refusal = `this restore's working folder ${dir} cannot be read (${messageOf(error)})`; }
  if (refusal) throw new Error(`${refusal}; it was left as it is. Nothing was changed.`);

  // The files this restore made in its folder, by identity: only these are removed when it is released.
  let staged: BoundFile | null = null;
  let owner: BoundFile | null = null;
  const ours = (): boolean => stageDir.problem() === null;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    // Only this reservation's own folder and the files it made there; anything else is left alone.
    if (!ours()) return;
    try { if (staged) stageDir.unlinkIfPresent(staged); } catch { /* left */ }
    // SQLite's own files beside the staged copy (a read of it may create them) are in this restore's folder only.
    for (const suffix of SIDECAR_SUFFIXES) {
      try { const side = stageDir.fileIfPresent(STAGE_FILE + suffix); if (side) stageDir.unlink(side); } catch { /* left */ }
    }
    try { if (owner) stageDir.unlinkIfPresent(owner); } catch { /* left */ }
    // Something else was put there: left in place, never deleted blindly.
    targetFolder.removeDir(stageDir);
  };
  const folderMoved = (): string | null => {
    const folderProblem = targetFolder.problem();
    if (folderProblem) return `this restore's working folder ${dir} is no longer the one it reserved (${MOVED}: ${folderProblem})`;
    if (!ours()) return `this restore's working folder ${dir} is no longer the one it reserved (${MOVED})`;
    return null;
  };
  const checkStaged = (when: string): void => {
    const moved = folderMoved();
    if (moved) throw new Error(`${moved}, so nothing was ${when}`);
    if (staged === null) throw new Error(`${stageDir.at(STAGE_FILE)} is not the file this restore staged, so nothing was ${when}`);
    const problem = staged.problem();
    if (problem) throw new Error(`${problem}: it is not the file this restore staged, so nothing was ${when}`);
  };
  const create = (data: Uint8Array | ((fd: number) => void)): void => {
    const moved = folderMoved();
    if (moved) throw new Error(`${moved}; nothing was staged`);
    if (staged !== null) throw new Error(`${stageDir.at(STAGE_FILE)} was staged already`);
    staged = stageDir.create(STAGE_FILE, data);
  };
  try {
    owner = stageDir.create(STAGE_OWNER, Buffer.from(JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n'));
  } catch (error) {
    release();
    throw new Error(`this restore's working folder ${dir} could not be marked as its own (${messageOf(error)}). Nothing was changed.`);
  }
  // Round 10 (review R9-02): the target as it is now that this restore holds the reservation; everything this restore
  // decides about the target (which project it is) is read after this, and every change is made only to this entry.
  const target = entryIn(targetFolder, name);
  if (typeof target === 'string') {
    release();
    throw new Error(`${target}. Nothing was changed.`);
  }
  const targetFile = target.present ? new BoundFile(targetFolder, name, { dev: target.dev, ino: target.ino }) : null;
  return {
    dir, path: stageDir.at(STAGE_FILE), real: stageDir.real, folder: targetFolder, name, target, release, create, checkStaged,
    targetFile: () => targetFile,
    staged: () => staged,
    copyFrom(source: BoundFile | string): void {
      const file = typeof source === 'string'
        ? BoundDir.bind(dirname(resolve(source)), { pinned: false }).file(basename(source)) : source;
      const moved = folderMoved();
      if (moved) throw new Error(`${moved}; nothing was staged`);
      if (staged !== null) throw new Error(`${stageDir.at(STAGE_FILE)} was staged already`);
      staged = stageDir.copyInto(STAGE_FILE, file);
    },
    use<T>(flags: 'r' | 'r+', fn: (fd: number) => T): T {
      checkStaged(flags === 'r' ? 'read' : 'flushed');
      return staged!.use(flags, fn);
    },
    openStaged(): Database {
      checkStaged('read');
      return stageDir.openDatabase(STAGE_FILE, { kind: 'sqlite-read' }, staged);
    },
    problem(): string | null {
      const moved = folderMoved();
      if (moved) return moved;
      const now = entryIn(targetFolder, name);
      if (typeof now === 'string') return now;
      if (sameEntry(now, target)) return null;
      if (!target.present) return `${dbPath} appeared after this restore began, when no database was there`;
      return now.present ? `${dbPath} is now another file than the database this restore began with`
        : `${dbPath} was removed after this restore began`;
    },
  };
}

/**
 * Bind `dir` as it is now (release item D, round 11, review R10-02; round 12: a core/bound-fs.ts folder held to its
 * object), or say why it cannot be. What is written into it is written at its real path, so a junction re-pointed
 * afterwards does not lead the write elsewhere; and only while that is still the folder bound.
 */
export function bindFolder(dir: string): BoundDir | string {
  const bound = BoundDir.tryBind(dir, { pinned: false });
  return typeof bound === 'string' ? `${dir} cannot be used (${bound})` : bound;
}

/**
 * The replacement in this restore's own folder, flushed to disk (step 6). A source already staged there (the script's)
 * is installed as it is; any other is copied there first, create-only, through the stage (round 11).
 */
function prepareReplacement(sourcePath: string, stage: RestoreStage): void {
  if (!samePath(resolve(sourcePath), resolve(stage.path))) stage.copyFrom(sourcePath);
  else { stage.checkStaged('flushed'); stage.staged()!.flush(); }
}

/**
 * A pre-restore safety copy's name: to the millisecond, with a random part, so it never names an existing file — the
 * backup being restored included (a same-second undo restores the previous restore's safety copy).
 */
function safetyCopyName(): string {
  return `sams-pre-restore-${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}.db`;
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
  // Round 13 (review R12-02): the safety copy's files as made, carried to the replacement and checked there.
  let undo: BoundFile[] = [];
  const undoGone = (): boolean => {
    const problem = undoProblem(undo);
    if (problem) out.error(`✗ Refused: ${problem}. The live database was not replaced; run the restore again to make a new safety copy.`);
    return problem !== null;
  };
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
    const left = presentSidecars(dbPath, stage.folder);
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
    return { dbPath, tmpPath, safetyCopy, undo, stage, createOnly: true };
  }

  // Round 11 (review R10-02): the safety copy's folder as chosen, bound now unless the caller bound it at its choice.
  const undoFolder = plan.noSafetyCopy ? null : plan.backupFolder ?? bindFolder(plan.backupDir);

  out.info('Step 2: Checking that no window has the database open...');
  // Round 11: checked just before each gate opens (its first read can roll back a hot journal, a write).
  if (changed('Nothing was changed.')) return refuse();
  let opened = openGate(plan, stage, 'Nothing was changed.', out);
  if (!opened.ok) {
    out.error(opened.message);
    return refuse();
  }
  let gate: Database | null = opened.gate;

  try {
    if (notTheTarget(gate, 'Nothing was changed.')) return refuse();
    // Unchanged warning; a metadata read does not open the file, so it leaves the gate's locks alone.
    const wal = stage.folder.entry(`${stage.name}-wal`);
    if (wal && wal.size > 0) {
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
      const safetyFilename = safetyCopyName();
      const safetyPath = folder.at(safetyFilename);
      let reservedCopy: BoundFile;
      try {
        if (presentSidecars(safetyPath, folder).length > 0) {
          out.error(`  ⚠ Safety copy failed: files named ${safetyPath}-wal/-shm/-journal already exist. Nothing was changed.`);
          return refuse();
        }
        reservedCopy = folder.create(safetyFilename);
      } catch (error) {
        out.error(`  ⚠ Safety copy failed: ${safetyPath} could not be reserved (${messageOf(error)}). Nothing was changed.`);
        return refuse();
      }
      // Round 12 (review R11 SHOULD): the physical place of the copy is said, not only its name.
      const where = `    in ${folder.real}`;
      try {
        // Through the gate: a second connection would be blocked by the gate's lock, and on POSIX
        // closing one would drop the gate's own lock. Into this restore's own reserved file, in the bound folder.
        folder.vacuumInto(gate!, reservedCopy);
        safetyCopy = safetyFilename;
        undo = [reservedCopy];
        out.info(`  ✓ Safety copy created: ${safetyFilename}`);
        out.info(where);
      } catch (vacuumError) {
        // Supported damage class: the schema reads but data pages are damaged. Close the gate,
        // copy the whole unit, then take the gate again.
        closeQuietly(gate);
        gate = null;
        out.warn(`  ⚠ VACUUM INTO failed (DB may be corrupt): ${messageOf(vacuumError)}`);
        out.warn('  Falling back to raw file copy for safety...');
        try {
          // The file at the name is this restore's own reservation (a failed VACUUM INTO may have written part of it);
          // it is removed only while it still is (round 10). The raw copy is of the database this restore reserved,
          // read through that file's own checked descriptor (round 12), and its sidecars as found at its names.
          folder.unlink(reservedCopy);
          const before = (): void => {
            const moved = stage.problem() ?? folder.problem();
            if (moved) throw new Error(moved);
          };
          before();
          const copied = [folder.copyInto(safetyFilename, stage.targetFile()!)];
          for (const suffix of SIDECAR_SUFFIXES) {
            const side = stage.folder.fileIfPresent(stage.name + suffix);
            if (!side) continue;
            before();
            copied.push(folder.copyInto(safetyFilename + suffix, side));
          }
          undo = copied;
        } catch (copyError) {
          out.error(`  ⚠ Safety copy failed: ${messageOf(copyError)}`);
          out.error('  Use --no-safety-copy to skip (not recommended)');
          return refuse();
        }
        safetyCopy = safetyFilename;
        out.info(`  ✓ Safety copy created (raw copy): ${safetyFilename}`);
        out.info(where);
        // Round 11: checked again before the gate is taken again (its first read can write).
        if (changed(`The safety copy ${safetyFilename} was made; nothing else was changed.`)) return refuse();
        opened = openGate(plan, stage, `The safety copy ${safetyFilename} was made; nothing else was changed.`, out);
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
    if (changed(`Nothing was replaced; ${safetyPhrase(safetyCopy)}.`) || undoGone()) return refuse();
    try {
      foldAndDispose(gate!, stage, () => stage.problem());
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

  const checked = checkBeforePublication(dbPath, () => stage.problem(), stage.folder);
  if (!checked.ok) {
    out.error(checked.message);
    return refuse();
  }
  if (undoGone()) return refuse();
  return { dbPath, tmpPath, safetyCopy, undo, stage, createOnly: false };
}

/**
 * Publish the prepared replacement with one rename from this restore's own folder, then verify: the sidecar check
 * first, before any connection of this script opens the restored file, then the integrity check. Releases the
 * reservation either way. Returns false on failure, after reporting it. Never removes a sidecar of the live database.
 * Round 12: the staged file is moved, or for an absent database linked create-only, into the database's folder as
 * reserved, by the bindings of both folders and the staged file; the target is checked again before each attempt.
 */
export function publishRestore(prepared: PreparedRestore, out: RestoreReporter = consoleReporter): boolean {
  const { dbPath, safetyCopy, stage, createOnly } = prepared;
  const undo = prepared.undo ?? [];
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
    // Round 13 (review R12-02): and the safety copy made is still there as made; else the only copy of the outgoing
    // database would be the one about to be replaced.
    const gone = undoProblem(undo);
    if (gone) {
      out.error(`  ✗ Refused: ${gone}. The live database was not replaced; run the restore again to make a new safety copy.`);
      return false;
    }
    const staged = stage.staged()!;
    let installed: BoundFile;
    try {
      if (createOnly) {
        // Create-only (round 10): a hard link, or where the folder's filesystem has none, an exclusive copy, flushed. A
        // database that appeared at the path is never replaced.
        try { installed = stage.folder.linkInto(staged, stage.name); } catch (error) {
          if (errorCode(error) === 'EEXIST') throw new Error(`${dbPath} appeared during the restore, when no database was there before; it was not replaced`);
          throw error;
        }
      } else {
        // Checked before every attempt, retries included: the target, and the safety copy (round 13).
        installed = stage.folder.moveInto(staged, stage.name, () => {
          const now = stage.problem() ?? undoProblem(undo);
          if (now) throw new Error(now);
        });
      }
    } catch (error) {
      out.error(`  ✗ Restore failed: ${messageOf(error)}. Another window probably opened the database during the restore. The live database was not replaced; ${safetyPhrase(safetyCopy)}.`);
      return false;
    }
    if (process.platform !== 'win32') {
      try {
        stage.folder.flushEntries();
      } catch (error) {
        out.warn(`  ⚠ Could not flush the directory of ${basename(dbPath)}: ${messageOf(error)}`);
      }
    }
    out.info('  ✓ Database restored');
    prepared.installed = installed;

    out.info('Step 6: Verifying restored database...');
    const present = presentSidecars(dbPath, stage.folder);
    if (present.length > 0) {
      out.error(`✗ Another process used ${dbPath} during the restore (its ${present.join(', ')} file(s) are present beside the restored database), so the restored data may have been overlaid. Close every window, start none, then run the restore again. ${safetySentence(safetyCopy)}`);
      return false;
    }
    try {
      // Round 13 (review R12-S2): the file installed, by its identity, not whatever is at the name now.
      const db = stage.folder.openDatabase(stage.name, { kind: 'sqlite-read' }, installed);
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
