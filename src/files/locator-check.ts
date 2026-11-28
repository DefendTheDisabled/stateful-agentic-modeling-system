/**
 * CP-stm-128 C6, file side (§3.2 File targets, §3.7 Limits): what SAMS sees at a link's file target, through an injected
 * filesystem facade and clock, so every step is testable without a real filesystem. An observation reports what was
 * seen at the time of the call; it never says that a link was reviewed or that words support an entry.
 * Author: Partner-Opus 2026-11-16.
 *
 * The steps, for one file link (a link without `quote` stops after step 3 and is never read):
 *  1. name refusal with no filesystem call: a secret-style name, a database name, a `.sams-export` segment;
 *  2. `lstat` each component from the project folder: a link is refused, a non-directory before the last component or
 *     a last component that is not a regular file is refused; ENOENT or ENOTDIR is `file_not_found`;
 *  3. `realpath`: outside the folder's real path is `outside_project`; a refused name on the real path is refused;
 *     without `quote`: `found`;
 *  4. over the size limit by the final `lstat`: `too_large`, not read;
 *  5. `read` at most the limit plus one byte; more is `too_large`; a read that throws is `not_checked: read_error`;
 *  6. decode (`decodeFileSource`): a thrown decode error is `not_text`; a lossy decode is flagged;
 *  7. fold both sides and count non-overlapping occurrences of the quote.
 *
 * Limits (§3.7, injected): a time budget checked before each target (`not_checked: time` for the rest); a cap on the
 * distinct paths actually read (`not_checked: file_cap` for later file links with `quote`, with no filesystem call; a
 * path already read in the call is served from that read; `too_large` is not counted). A link without `quote` takes
 * nothing from the cap and is observed after it is met.
 */
import { posix } from 'node:path';
import { decodeFileSource } from './source-text.js';
import { fileDatabaseName, fileSecretName, normaliseFilePath, normaliseRootExclusions, underRootExclusion } from './scope.js';

/** What the checks need from the filesystem: three calls, nothing else. */
export interface LocatorFs {
  lstat(path: string): Promise<LocatorStat>;
  realpath(path: string): Promise<string>;
  /** At most `maxBytes` bytes from the start of the file. */
  read(path: string, maxBytes: number): Promise<Uint8Array>;
}
/** `dev` and `ino`, when the facade gives them, identify a folder for SAMS-03's alias check (bigint: inode numbers on
 * Windows exceed 2^53). */
export interface LocatorStat { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean; size: number; dev?: bigint; ino?: bigint }

export type RefusedWhy = 'secret_style_name' | 'database_file' | 'link' | 'not_regular_file' | 'sams_export';
export type NotCheckedReason = 'carried' | 'not_requested' | 'time' | 'file_cap' | 'read_error' | 'changed_again' | 'fault';

/** §3.2's closed outcome list for a file target; `not_checked` when it was not observed. */
export type FileObservation =
  | { file: 'present_once' | 'present_more_than_once' | 'not_present'; lossy_decode?: true }
  | { file: 'found' | 'file_not_found' | 'outside_project' | 'not_text' | 'too_large' }
  | { file: 'refused'; why: RefusedWhy }
  | { not_checked: NotCheckedReason };

export interface FileCheckLimits {
  /** 4 MiB: the final `lstat` or a read returning more is `too_large`. */
  maxFileBytes: number;
  /** Distinct normalised paths actually read: 16 per write, 64 per `sams_links` call. */
  maxFilesRead: number;
  /** Milliseconds: 500 per write, 3,000 per `sams_links` call. */
  timeBudgetMs: number;
}
export const WRITE_FILE_CHECK_LIMITS: FileCheckLimits = { maxFileBytes: 4 * 1024 * 1024, maxFilesRead: 16, timeBudgetMs: 500 };
export const NAVIGATION_FILE_CHECK_LIMITS: FileCheckLimits = { maxFileBytes: 4 * 1024 * 1024, maxFilesRead: 64, timeBudgetMs: 3_000 };

export interface FileLinkToCheck { path: string; quote?: string }

/** The state one call shares across its links: the clock's start, the paths read and what each read gave. */
export interface FileCheckSession {
  check(link: FileLinkToCheck): Promise<FileObservation>;
  /** Whether the time budget is spent; also used as `findReplacements`' `shouldStop` for entry links. */
  timeSpent(): boolean;
  readonly filesRead: number;
}

/** The fold of §3.2 step 7: NFC, lower case, typographic quotes to straight, dashes and minus to `-`, whitespace runs to one space. */
export function foldForQuote(text: string): string {
  return text.normalize('NFC').toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036\u00AB\u00BB]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/\s+/gu, ' ');
}

/** Non-overlapping occurrences of `needle` in `haystack` (both already folded); an empty needle counts none. */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

function nameRefusal(path: string): RefusedWhy | null {
  if (fileSecretName(path)) return 'secret_style_name';
  if (fileDatabaseName(path)) return 'database_file';
  if (path.split('/').some(part => part.includes('.sams-export'))) return 'sams_export';
  return null;
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;
const missing = (error: unknown) => errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR';
const posixOf = (path: string) => path.replaceAll('\\', '/');

/** Whether `target` lies inside `root` (both real paths). */
function inside(root: string, target: string): boolean {
  const rel = posix.relative(posixOf(root), posixOf(target));
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel);
}

/** What steps 1 to 6 found at one path: an outcome, or the decoded text a quote is looked for in. */
type PathResult = { done: FileObservation } | { text: string; lossy: boolean };

/**
 * What sessions of one call share when it checks files in several project folders (`sams_links`, §3.7: 64 files and
 * 3 s per call, across levels and projects): the clock's start and the count of files read.
 */
export interface SharedFileBudget { started: number; filesRead: number }

export interface FileCheckOptions {
  /** The call's clock start and file count, so that sessions over several folders spend one budget. */
  shared?: SharedFileBudget;
  /** Windows path rules: a path component holding a colon (an alternate data stream, `name:stream` or `name::$DATA`) is
   * refused unlooked-at. Default: this process's platform. No Windows file name contains a colon. */
  windows?: boolean;
  /** Design audit SAMS-03: the home's excluded folders inside `root` (core/root-exclusions.ts). A path at or below one
   * is `outside_project` with no filesystem call, as for the file index: SAMS stays off there. Another spelling of one
   * is `outside_project` before any read: by its real path's name, and off Windows by folder identity (files/scope.ts
   * FileScopeOptions). */
  rootExclusions?: readonly string[];
  /** Compare the folders on the way with the excluded folders by identity. Default: off Windows, as in FileScope. */
  identityCheck?: boolean;
}

/**
 * One call's checks over `root` (the project folder: the writing project's, or the target project's on a
 * `target_project` write). `now` is the injected clock in milliseconds.
 */
export function fileCheckSession(root: string, fs: LocatorFs, now: () => number, limits: FileCheckLimits = WRITE_FILE_CHECK_LIMITS,
  options: FileCheckOptions = {}): FileCheckSession {
  const budget: SharedFileBudget = options.shared ?? { started: now(), filesRead: 0 };
  const windows = options.windows ?? process.platform === 'win32';
  const exclusions = normaliseRootExclusions(options.rootExclusions);
  const excluded = (path: string) => underRootExclusion(path, exclusions);
  const identityCheck = exclusions.length > 0 && (options.identityCheck ?? process.platform !== 'win32');
  const results = new Map<string, Promise<PathResult>>();
  let realRoot: Promise<string> | null = null;
  // The excluded folders' identities, read again for each file checked: one that is missing now may exist by the next file
  // (review round 2), and a missing one has none to match.
  const identityOf = (stat: LocatorStat) => stat.dev !== undefined && stat.ino !== undefined && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null;
  const excludedIdentities = () => Promise.all(exclusions.map(folder =>
    fs.lstat(posix.join(posixOf(root), folder)).then(identityOf, () => null)))
    .then(found => new Set(found.filter((id): id is string => id !== null)));
  const timeSpent = () => now() - budget.started >= limits.timeBudgetMs;

  async function located(path: string, wantText: boolean): Promise<{ done: FileObservation } | { text: string; lossy: boolean } | 'place_found'> {
    const refusedName = nameRefusal(path);
    if (refusedName) return { done: { file: 'refused', why: refusedName } };
    const parts = path.split('/');
    // A colon names a stream on Windows (`.env:x` reads a stream of `.env`), so the name tests above could be passed by a
    // spelling that reaches a refused file. Such a path is not looked at (audit S1; the proposal owner's rule).
    if (windows && parts.some(part => part.includes(':'))) return { done: { file: 'refused', why: 'not_regular_file' } };
    let last: LocatorStat | null = null;
    try {
      const aliases = identityCheck ? await excludedIdentities() : null;
      for (let i = 0; i < parts.length; i++) {
        const stat = await fs.lstat(posix.join(posixOf(root), ...parts.slice(0, i + 1)));
        if (stat.isSymbolicLink()) return { done: { file: 'refused', why: 'link' } };
        const final = i === parts.length - 1;
        if (final ? !stat.isFile() : !stat.isDirectory()) return { done: { file: 'refused', why: 'not_regular_file' } };
        // SAMS-03 review round 1: another spelling of an excluded folder.
        const id = aliases?.size ? identityOf(stat) : null;
        if (id !== null && aliases!.has(id)) return { done: { file: 'outside_project' } };
        last = stat;
      }
    } catch (error) {
      return missing(error) ? { done: { file: 'file_not_found' } } : { done: { not_checked: 'read_error' } };
    }
    const full = posix.join(posixOf(root), path);
    let real: string;
    try {
      realRoot ??= fs.realpath(root);
      const [rootReal, targetReal] = await Promise.all([realRoot, fs.realpath(full)]);
      real = targetReal;
      if (!inside(rootReal, targetReal)) return { done: { file: 'outside_project' } };
      const relativeReal = posix.relative(posixOf(rootReal), posixOf(targetReal));
      if (excluded(relativeReal)) return { done: { file: 'outside_project' } };
      const refusedReal = nameRefusal(relativeReal);
      if (refusedReal) return { done: { file: 'refused', why: refusedReal } };
    } catch (error) {
      return missing(error) ? { done: { file: 'file_not_found' } } : { done: { not_checked: 'read_error' } };
    }
    if (!wantText) return 'place_found';
    if (last!.size > limits.maxFileBytes) return { done: { file: 'too_large' } };
    // Steps 5 and 6: one read per path in this call; it counts toward the cap unless the file proves too large.
    let bytes: Uint8Array;
    try { bytes = await fs.read(real, limits.maxFileBytes + 1); } catch { return { done: { not_checked: 'read_error' } }; }
    if (bytes.length > limits.maxFileBytes) return { done: { file: 'too_large' } };
    budget.filesRead++;
    try {
      const decoded = decodeFileSource(bytes);
      return { text: foldForQuote(decoded.text), lossy: decoded.decodeLossy };
    } catch {
      return { done: { file: 'not_text' } };
    }
  }

  async function check(link: FileLinkToCheck): Promise<FileObservation> {
    if (timeSpent()) return { not_checked: 'time' };
    const path = normaliseFilePath(link.path);
    if (path === null || excluded(path)) return { file: 'outside_project' };
    if (link.quote === undefined) {
      const placed = await located(path, false);
      if (placed === 'place_found') return { file: 'found' };
      // Without a quote, `located` stops before any read, so it can only have an outcome here.
      return 'done' in placed ? placed.done : { not_checked: 'fault' };
    }
    let pending = results.get(path);
    if (!pending) {
      if (budget.filesRead >= limits.maxFilesRead) return { not_checked: 'file_cap' };
      pending = located(path, true) as Promise<PathResult>;
      results.set(path, pending);
    }
    const found = await pending;
    if ('done' in found) return found.done;
    const count = countOccurrences(found.text, foldForQuote(link.quote));
    const outcome = count === 0 ? 'not_present' : count === 1 ? 'present_once' : 'present_more_than_once';
    return found.lossy ? { file: outcome, lossy_decode: true } : { file: outcome };
  }

  return { check, timeSpent, get filesRead() { return budget.filesRead; } };
}

/** The facade over the real filesystem (`node:fs/promises`), reading at most `maxBytes` bytes. */
export async function nodeLocatorFs(): Promise<LocatorFs> {
  const fsp = await import('node:fs/promises');
  return {
    async lstat(path) {
      const stat = await fsp.lstat(path, { bigint: true });
      return { isSymbolicLink: () => stat.isSymbolicLink(), isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(),
        size: Number(stat.size), dev: stat.dev, ino: stat.ino };
    },
    realpath: path => fsp.realpath(path),
    async read(path, maxBytes) {
      const handle = await fsp.open(path, 'r');
      try {
        const buffer = new Uint8Array(maxBytes);
        let filled = 0;
        while (filled < maxBytes) {
          const { bytesRead } = await handle.read(buffer, filled, maxBytes - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buffer.subarray(0, filled);
      } finally { await handle.close(); }
    },
  };
}
