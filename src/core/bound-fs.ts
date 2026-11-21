/**
 * Bound folders and files (release item D, round 12): the one module through which SAMS's upgrade, backup and restore
 * paths touch the filesystem.
 *
 * Six review rounds each found a name used after an earlier check of what it named: a folder re-pointed or replaced
 * between a check and a later operation, so the operation reached another project's files. The cause was the same each
 * time: a path is a name, and a name can come to mean another object. So here an operation never trusts a name alone.
 *
 * - A {@link BoundDir} is a folder bound once, when it was admitted or chosen: its real path (links and junctions
 *   followed then) and its identity on its volume (device and file id). A `pinned` folder is also held to its name: the
 *   name must still lead to that same folder (a project's own `.state`, whose name is what makes it the project's; an
 *   admitted backup destination). An unpinned one is held to its object only, and is used at its real path whatever its
 *   name later leads to (a backup folder chosen as a restore's source, and its undo copy's destination).
 * - A {@link BoundFile} is a regular file in a bound folder with its identity, taken when this process created or chose
 *   it.
 * - Every method checks the folder, and the file where one is bound, immediately before its system call, and refuses
 *   with {@link BoundFsError} when either is no longer the one bound. Nothing is ever created, written, renamed, linked,
 *   copied, removed, listed or opened as a database through a folder that has drifted.
 * - Bindings travel as data ({@link DirBinding}, {@link FileBinding}: plain objects with bigints, which a Worker's
 *   structured clone keeps) and are rebuilt with {@link BoundDir.of} / {@link BoundFile.of}: from the host's admission to
 *   the startup connections and Workers, from a restore's planning to its source, stage, undo copy and target, from the
 *   admitted backup folder to rotation. They are never re-derived from a name after they were taken.
 *
 * Not covered, by design (accepted under the review boundary): a change made between the last check and the system call
 * it guards (a check-to-next-call window), and a swap undone before the next check (A, then B, then A again). These
 * guard ordinary local storage scopes of one user, not a hostile process of the same user. Windows cannot flush a
 * folder's entries.
 *
 * tests/static/release-d-bound-fs.test.ts keeps D's files from touching the filesystem except through this module.
 */

import { Database } from 'bun:sqlite';
import {
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  FinalizingDatabase, openDatabaseUnconfigured, openExistingDatabase, openInternalUnconfigured, openReadonlyUnconfigured,
} from './database.js';

/** A file's or folder's identity on its volume. */
export interface FsIdentity { dev: bigint; ino: bigint }

/** A bound folder, as data: what {@link BoundDir.of} rebuilds it from. */
export interface DirBinding {
  kind: 'sams-bound-dir';
  /** The name it was bound by, absolute. */
  path: string;
  /** Its real path when bound (links and junctions followed). */
  real: string;
  dev: bigint;
  ino: bigint;
  /** The name must still lead to this folder (a project's own folder); else the folder object alone is held. */
  pinned: boolean;
}

/** A bound file, as data. */
export interface FileBinding {
  kind: 'sams-bound-file';
  dir: DirBinding;
  name: string;
  dev: bigint;
  ino: bigint;
}

/** Refusal: a bound folder or file is no longer the one bound, or a name is not a plain file name. */
export class BoundFsError extends Error {
  readonly code = 'BOUND_FS_REFUSED';
}

/** How {@link BoundDir.openDatabase} opens a database (the only constructors of D's connections). */
export type DatabaseOpener =
  /** core/database.ts openDatabaseUnconfigured: the project's write connection, created only when `create`. */
  | { kind: 'project-write'; create: boolean }
  /** core/database.ts openReadonlyUnconfigured. */
  | { kind: 'project-read' }
  /** core/database.ts openInternalUnconfigured (an existing file). */
  | { kind: 'project-internal' }
  /** core/database.ts openExistingDatabase (an existing file, read-write). */
  | { kind: 'existing' }
  /** core/database.ts FinalizingDatabase on an existing file, read-write. */
  | { kind: 'finalizing' }
  /** A plain connection on an existing file, read-write (a backup copy, a restore's gate). */
  | { kind: 'sqlite-write' }
  /** A plain read-only connection. */
  | { kind: 'sqlite-read' };

const isWindows = process.platform === 'win32';
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const errorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : '';

/** Two resolved paths name the same place (case-folded on Windows). */
export function samePath(a: string, b: string): boolean {
  return isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameId(a: FsIdentity, b: FsIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** A plain file name: no folder part, not `.` or `..`. */
function plainName(name: string): string {
  if (!name || name === '.' || name === '..' || basename(name) !== name || /[\\/]/.test(name)) {
    throw new BoundFsError(`${name} is not a plain file name`);
  }
  return name;
}

/** What a name is now, links not followed: absent, or its kind and identity. */
export interface Entry {
  identity: FsIdentity;
  file: boolean;
  directory: boolean;
  link: boolean;
  size: number;
  mtimeMs: number;
}

function entryOf(path: string): Entry | null {
  let s;
  try { s = lstatSync(path, { bigint: true }); } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  return { identity: { dev: s.dev, ino: s.ino }, file: s.isFile(), directory: s.isDirectory(), link: s.isSymbolicLink(),
    size: Number(s.size), mtimeMs: Number(s.mtimeMs) };
}

/**
 * Windows reports a file another process (an indexer, an antivirus scanner) has open as EBUSY or EPERM: a rename or
 * removal is retried a few times. The caller's check runs before every attempt, so a wait never ends in an operation
 * that has not just been checked.
 */
function withRetry(check: () => void, action: () => void): void {
  const delays = [25, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
    check();
    try { action(); return; } catch (error) {
      const code = errorCode(error);
      if ((code !== 'EBUSY' && code !== 'EPERM') || attempt >= delays.length) throw error;
      Bun.sleepSync(delays[attempt]);
    }
  }
}

function writeAll(fd: number, data: Uint8Array): void {
  let written = 0;
  while (written < data.length) written += writeSync(fd, data, written, data.length - written);
}

function readAllFrom(fd: number): Buffer {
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

/** The file systems that refuse a hard link: a create-only exclusive copy is made instead. */
const NO_LINK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM', 'EINVAL']);

/**
 * Flush a folder's entries (a just-published name) where the platform allows: POSIX only; Windows cannot open a
 * folder to flush it, so there this is no barrier. Throws on failure.
 */
export function flushFolderEntries(path: string): void {
  if (isWindows) return;
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class BoundDir {
  private constructor(readonly binding: DirBinding) {}

  /** Bind the folder at `path` as it is now. Throws BoundFsError when there is none or it cannot be resolved. */
  static bind(path: string, options: { pinned: boolean }): BoundDir {
    const found = BoundDir.tryBind(path, options);
    if (typeof found === 'string') throw new BoundFsError(found);
    return found;
  }

  /** {@link bind}, or why it cannot be bound (absent, not a folder, unresolvable). */
  static tryBind(path: string, options: { pinned: boolean }): BoundDir | string {
    const named = resolve(path);
    let real: string;
    try { real = realpathSync.native(named); } catch (error) {
      return errorCode(error) === 'ENOENT' ? `${named} does not exist` : `${named} cannot be resolved (${message(error)})`;
    }
    let s;
    try { s = lstatSync(real, { bigint: true }); } catch (error) { return `${named} cannot be read (${message(error)})`; }
    if (!s.isDirectory()) return `${named} is not a folder`;
    return new BoundDir({ kind: 'sams-bound-dir', path: named, real, dev: s.dev, ino: s.ino, pinned: options.pinned });
  }

  /** Rebuild a binding carried as data (never re-derived from its name). */
  static of(binding: DirBinding): BoundDir {
    if (binding?.kind !== 'sams-bound-dir') throw new BoundFsError('not a bound folder');
    return new BoundDir(binding);
  }

  /** A new private folder in the system's temporary folder, bound. */
  static temp(prefix: string): BoundDir {
    return BoundDir.bind(mkdtempSync(join(tmpdir(), plainName(prefix))), { pinned: false });
  }

  get path(): string { return this.binding.path; }
  get real(): string { return this.binding.real; }
  get pinned(): boolean { return this.binding.pinned; }

  /**
   * The same folder, by identity and real path (and name, for pinned ones). Round 13 (review R12-S4): two unpinned
   * bindings of one folder object at one real path are the same whatever names they were bound by.
   */
  same(other: BoundDir): boolean {
    if (!sameId(this.binding, other.binding) || !samePath(this.real, other.real)) return false;
    return (!this.pinned && !other.pinned) || samePath(this.path, other.path);
  }

  /** Why this folder is no longer the one bound, or null. */
  problem(): string | null {
    let now: Entry | null;
    try { now = entryOf(this.real); } catch (error) { return `${this.path} cannot be read (${message(error)})`; }
    if (now === null || !now.directory || !sameId(now.identity, this.binding)) {
      return `${this.path} is no longer the folder SAMS bound (${this.real} was moved, removed or replaced)`;
    }
    if (this.pinned) {
      let named: string | null = null;
      try { named = realpathSync.native(this.path); } catch { /* reported below */ }
      if (named === null || !samePath(named, this.real)) {
        return `${this.path} now leads to ${named ?? 'a place that cannot be resolved'}, not to ${this.real}, the folder SAMS bound`;
      }
    }
    return null;
  }

  /** Throws BoundFsError when this folder is no longer the one bound; `when` completes "nothing was …". */
  verify(when: string): void {
    const problem = this.problem();
    if (problem) throw new BoundFsError(`${problem}; nothing was ${when}`);
  }

  /** The path an operation on `name` uses: through the held name for a pinned folder, else at the real path. */
  at(name: string): string {
    return join(this.pinned ? this.path : this.real, plainName(name));
  }

  /** The names in the folder. */
  list(): string[] {
    this.verify('listed');
    return readdirSync(this.real);
  }

  /** What `name` is now (links not followed), or null when nothing is there. */
  entry(name: string): Entry | null {
    this.verify('read');
    return entryOf(this.at(name));
  }

  /** The regular file at `name`, bound now. */
  file(name: string): BoundFile {
    const found = this.fileIfPresent(name);
    if (!found) throw new BoundFsError(`${this.at(name)} does not exist`);
    return found;
  }

  /** The regular file at `name`, bound now, or null when nothing is there. Throws for a link or folder. */
  fileIfPresent(name: string): BoundFile | null {
    const now = this.entry(name);
    if (now === null) return null;
    if (!now.file) throw new BoundFsError(`${this.at(name)} is not a regular file`);
    return new BoundFile(this, name, now.identity);
  }

  /** The bytes of the regular file at `name`, or null when nothing is there. */
  readIfPresent(name: string): Buffer | null {
    return this.fileIfPresent(name)?.read() ?? null;
  }

  /** The folder at `name` inside this one, bound now (links followed). */
  child(name: string, options: { pinned: boolean }): BoundDir {
    this.verify('read');
    return BoundDir.bind(this.at(name), options);
  }

  /** Create the folder `name` here, create-only, and bind it. Throws with code EEXIST when something is there. */
  mkdir(name: string, options: { pinned: boolean }): BoundDir {
    this.verify('created');
    mkdirSync(this.at(name));
    return BoundDir.bind(this.at(name), options);
  }

  /** The folder `name` here: created when absent, else the one already there. */
  ensureDir(name: string, options: { pinned: boolean }): { dir: BoundDir; created: boolean } {
    try { return { dir: this.mkdir(name, options), created: true }; } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    return { dir: this.child(name, options), created: false };
  }

  /** Remove `child`, an empty folder, while it is still the folder bound. Returns false when it was left. */
  removeDir(child: BoundDir): boolean {
    if (child.problem() !== null) return false;
    try { rmdirSync(child.real); return true; } catch { return false; }
  }

  /**
   * Create `name` here, create-only (an existing name is refused with code EEXIST): empty, or with `data` (bytes, or
   * written through the descriptor), flushed.
   */
  create(name: string, data?: Uint8Array | ((fd: number) => void)): BoundFile {
    this.verify('created');
    const fd = openSync(this.at(name), 'wx');
    try {
      const s = fstatSync(fd, { bigint: true });
      if (typeof data === 'function') data(fd); else if (data) writeAll(fd, data);
      if (data) fsyncSync(fd);
      return new BoundFile(this, name, { dev: s.dev, ino: s.ino });
    } finally { closeSync(fd); }
  }

  /** Create `name` here, create-only, with `source`'s bytes, read through its own checked descriptor; flushed. */
  copyInto(name: string, source: BoundFile): BoundFile {
    return source.use('r', from => this.create(name, to => copyDescriptor(from, to)), 'copied');
  }

  /**
   * Rename `file` (in this folder) to `toName` here, replacing what is there; retried on Windows sharing errors.
   * `check`, when given, is the caller's own condition, run with the binding checks before every attempt.
   */
  rename(file: BoundFile, toName: string, check?: () => void): BoundFile {
    return this.moveInto(file, toName, check);
  }

  /** Move `file` (in this or another bound folder on the same volume) to `toName` here, replacing what is there. */
  moveInto(file: BoundFile, toName: string, check?: () => void): BoundFile {
    const to = this.at(toName);
    withRetry(() => { this.verify('renamed'); file.verify('renamed'); check?.(); }, () => renameSync(file.path, to));
    return new BoundFile(this, toName, file.identity);
  }

  /**
   * Put `file` at `toName` here create-only: a hard link, or where the file system has none, an exclusive copy through
   * the file's own descriptor, flushed. An existing name is refused (code EEXIST) and never replaced. Returns the file
   * now at `toName`.
   */
  linkInto(file: BoundFile, toName: string): BoundFile {
    this.verify('published');
    file.verify('published');
    try {
      linkSync(file.path, this.at(toName));
      return new BoundFile(this, toName, file.identity);
    } catch (error) {
      if (errorCode(error) === 'EEXIST' || !NO_LINK_CODES.has(errorCode(error))) throw error;
    }
    return this.copyInto(toName, file);
  }

  /** Remove `file` while this folder and that file are still the ones bound; retried on Windows sharing errors. */
  unlink(file: BoundFile, check?: () => void): void {
    if (file.dir !== this && !file.dir.same(this)) throw new BoundFsError(`${file.path} is not in ${this.path}`);
    withRetry(() => { this.verify('removed'); file.verify('removed'); check?.(); }, () => unlinkSync(file.path));
  }

  /** Remove `file` if it is still there; nothing when it is gone. */
  unlinkIfPresent(file: BoundFile): void {
    if (this.entry(file.name) === null) return;
    this.unlink(file);
  }

  /**
   * Open the database `name` here, checking the folder (and `expected`, the file it must be, when given) before the
   * open and again after it; refused, the connection is closed and BoundFsError thrown. The opened connection's own
   * file is not readable from bun:sqlite, so the two checks around the open bind it.
   */
  openDatabase(name: string, opener: DatabaseOpener, expected?: BoundFile | null): Database {
    // Round 13 (review R12-S4): `expected` must be the file this open names, in this folder, not some other bound file.
    if (expected && (expected.name !== plainName(name) || (expected.dir !== this && !expected.dir.same(this)))) {
      throw new BoundFsError(`${this.at(name)} is not the file expected (${expected.path}); nothing was opened`);
    }
    this.verify('opened');
    expected?.verify('opened');
    const path = this.at(name);
    let db: Database;
    switch (opener.kind) {
      case 'project-write': db = openDatabaseUnconfigured(path, opener.create); break;
      case 'project-read': db = openReadonlyUnconfigured(path); break;
      case 'project-internal': db = openInternalUnconfigured(path); break;
      case 'existing': db = openExistingDatabase(path); break;
      case 'finalizing': db = new FinalizingDatabase(path, { create: false, readwrite: true }); break;
      case 'sqlite-write': db = new Database(path, { create: false, readwrite: true }); break;
      case 'sqlite-read': db = new Database(path, { readonly: true }); break;
    }
    try {
      this.verify('opened');
      expected?.verify('opened');
    } catch (error) {
      try { db.close(); } catch { /* keep the refusal */ }
      throw error;
    }
    return db;
  }

  /** SQLite's VACUUM INTO from `source` into `file`, this folder's (an empty file just created), checked first and after. */
  vacuumInto(source: Database, file: BoundFile): void {
    if (file.dir !== this && !file.dir.same(this)) throw new BoundFsError(`${file.path} is not in ${this.path}`);
    this.verify('written');
    file.verify('written');
    source.exec(`VACUUM INTO '${file.path.replace(/'/g, "''")}'`);
    file.verify('written');
  }

  /** Flush this folder's entries (POSIX; no barrier on Windows). */
  flushEntries(): void {
    this.verify('flushed');
    flushFolderEntries(this.real);
  }
}

/** A descriptor held open on a bound file, re-checkable. */
export interface HeldFile {
  readonly fd: number;
  /** Why the file is no longer the one held (its name leads elsewhere, or its folder moved), or null. */
  problem(): string | null;
  hash(): { sha256: string; bytes: number };
  close(): void;
}

export class BoundFile {
  constructor(readonly dir: BoundDir, readonly name: string, readonly identity: FsIdentity) {}

  /** Rebuild a file binding carried as data. */
  static of(binding: FileBinding): BoundFile {
    if (binding?.kind !== 'sams-bound-file') throw new BoundFsError('not a bound file');
    return new BoundFile(BoundDir.of(binding.dir), binding.name, { dev: binding.dev, ino: binding.ino });
  }

  get binding(): FileBinding {
    return { kind: 'sams-bound-file', dir: this.dir.binding, name: this.name, dev: this.identity.dev, ino: this.identity.ino };
  }

  get path(): string { return this.dir.at(this.name); }

  /** Why this is no longer the file bound (or its folder moved), or null. */
  problem(): string | null {
    const folder = this.dir.problem();
    if (folder) return folder;
    let now: Entry | null;
    try { now = entryOf(this.path); } catch (error) { return `${this.path} cannot be read (${message(error)})`; }
    if (now === null) return `${this.path} is gone`;
    if (!now.file || !sameId(now.identity, this.identity)) return `${this.path} is no longer the file SAMS bound`;
    return null;
  }

  verify(when: string): void {
    const problem = this.problem();
    if (problem) throw new BoundFsError(`${problem}; nothing was ${when}`);
  }

  /** Use the file through one descriptor, checked before the open and by the descriptor's own identity. */
  use<T>(flags: 'r' | 'r+', fn: (fd: number) => T, when = flags === 'r' ? 'read' : 'written'): T {
    this.verify(when);
    const fd = openSync(this.path, flags);
    try {
      const s = fstatSync(fd, { bigint: true });
      if (!sameId({ dev: s.dev, ino: s.ino }, this.identity)) {
        throw new BoundFsError(`${this.path} is no longer the file SAMS bound; nothing was ${when}`);
      }
      return fn(fd);
    } finally { closeSync(fd); }
  }

  read(): Buffer { return this.use('r', readAllFrom); }
  hash(): { sha256: string; bytes: number } { return this.use('r', sha256OfDescriptor); }
  size(): number { return this.use('r', fd => Number(fstatSync(fd).size)); }
  flush(): void { this.use('r+', fsyncSync, 'flushed'); }

  /** Hold a descriptor open on this file (checked as {@link use} does) until closed. */
  hold(): HeldFile {
    this.verify('read');
    const fd = openSync(this.path, 'r');
    const s = fstatSync(fd, { bigint: true });
    if (!sameId({ dev: s.dev, ino: s.ino }, this.identity)) {
      closeSync(fd);
      throw new BoundFsError(`${this.path} is no longer the file SAMS bound; nothing was read`);
    }
    let open = true;
    return {
      fd,
      problem: () => {
        const name = this.problem();
        if (name) return name;
        const held = fstatSync(fd, { bigint: true });
        return sameId({ dev: held.dev, ino: held.ino }, this.identity) ? null : `${this.path} is no longer the file held`;
      },
      hash: () => sha256OfDescriptor(fd),
      close: () => { if (open) { open = false; closeSync(fd); } },
    };
  }
}
