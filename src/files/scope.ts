/** CP-stm-111: one model-free path policy for scanning, direct processing and watchers. */
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import {
  DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, DEFAULT_FILE_SCOPE_ALLOW_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS,
  FILE_INDEX_LAYOUT_VERSION, FILE_INDEX_RECIPE,
  DEFAULT_FILE_INDEX_MAX_BYTES, FILE_INDEX_MAX_BYTES_MIN, FILE_INDEX_MAX_BYTES_MAX,
} from '../constants.js';

export interface FileScopeConfig {
  file_include_patterns: string[];
  file_exclude_patterns: string[];
  file_scope_exclude_patterns?: string[];
  file_scope_allow_patterns?: string[];
  file_index_code_extensions: string[];
  file_category_suffixes: Record<string, string>;
  file_authority_patterns: Record<string, string[]>;
  /** Release item L (K-02): per-file admission bound, applied by the planner and processFile; never in the fingerprint. */
  file_index_max_bytes?: number;
  /**
   * Design audit SAMS-03: the folders inside this project that the home's `projectRootsExclude` names, as
   * project-relative paths (host/v2/project-roots.ts excludedWithin). Not a sams.json setting. Nothing at or below them
   * is walked, watched, indexed or served, as a hard exclusion. Never in the fingerprint: a change removes or re-admits
   * one subtree, as the size limit does a single file, and reads withhold the subtree's rows at once.
   */
  file_root_exclusions?: string[];
}

export type FileExclusionReason = 'unsafe_path' | 'secret_name' | 'database_name' | 'hard_exclusion'
  | 'format' | 'soft_scope' | 'link' | 'outside_root' | 'non_regular';
export type FilePathDecision = { selected: true; path: string } | { selected: false; path: string; reason: FileExclusionReason };

const union = (...sets: readonly string[][]) => [...new Set(sets.flat())];
export const fileGlobMatches = (path: string, patterns: readonly string[]): boolean => patterns.some(pattern => new Bun.Glob(pattern).match(path));
export const fileDatabaseName = (path: string): boolean => /\.(?:db|sqlite|sqlite3|db3)$|-(?:wal|shm|journal)$/i.test(path.split('/').at(-1) ?? path);
export const fileSecretName = (path: string): boolean => path.split('/').some(part => /^\.env(?:\..*)?$|\.env$/i.test(part));

/** Relative lexical coordinate only. Never turns an escaping name into an allowed one. */
export function normaliseFilePath(value: string): string | null {
  const slash = value.replaceAll('\\', '/');
  if (!slash || slash.includes('\0') || isAbsolute(value) || /^[A-Za-z]:/.test(slash) || slash.startsWith('/')) return null;
  const normal = posix.normalize(slash);
  return normal === '..' || normal.startsWith('../') || normal === '.' ? null : normal;
}

/**
 * Release item M (K-03 c): the file-indexing off switch. An empty `file_include_patterns` selects no
 * file, whatever `file_index_code_extensions` says: SAMS neither walks nor watches the tree, local
 * file_search reads no local rows, and the existing index empties through the ordinary per-file removal.
 * (Before release M an empty list meant the defaults, so no earlier configuration used it to index code only.)
 */
export function fileIndexingOff(config: Pick<FileScopeConfig, 'file_include_patterns'>): boolean {
  return config.file_include_patterns.length === 0;
}
export const FILE_INDEXING_OFF_NOTE = "File indexing is off in this project: SAMS's file_include_patterns setting is empty, so its files are neither indexed nor searched here.";

/**
 * Design audit SAMS-03: whether the project-relative `path` is one of the project's excluded folders or lies below one.
 * The folders come from the home's project-roots policy, resolved and in lower case on Windows, so the comparison is
 * case-insensitive there. The file index never follows a link, so a walked path's resolved form is the resolved project
 * folder joined with it, and this name comparison gives the policy's own answer without a filesystem call.
 */
export function underRootExclusion(path: string, exclusions: readonly string[], windows = process.platform === 'win32'): boolean {
  if (exclusions.length === 0) return false;
  const name = windows ? path.toLowerCase() : path;
  return exclusions.some(folder => name === folder || name.startsWith(`${folder}/`));
}
/** The comparison form underRootExclusion expects: relative, '/'-separated, no trailing '/', lower case on Windows.
 * A value that names no path inside the project (absolute, `..`, empty) is dropped. */
export function normaliseRootExclusions(values: readonly string[] | undefined, windows = process.platform === 'win32'): string[] {
  return [...new Set((values ?? [])
    .map(value => normaliseFilePath(value)?.replace(/\/+$/, '') || null).filter((value): value is string => value !== null)
    .map(value => windows ? value.toLowerCase() : value))];
}

const within = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
};

/** SAMS-03 review round 1: how inspect() recognizes another spelling of an excluded folder. */
export interface FileScopeOptions {
  /**
   * Compare each folder on the way with the excluded folders by identity (bigint device and inode). Default: off
   * Windows, where realpath keeps a name as spelled (another case on a case-insensitive volume such as macOS's or WSL's
   * /mnt/c). On Windows realpath returns the on-disk name, expanding an 8.3 short name and fixing the case (Bun 1.4.2
   * and 1.4.4), so the real path's name settles both there.
   */
  identityCheck?: boolean;
}

/** The identities of the excluded folders that exist now. A missing or unreadable one has none to match. */
function excludedFolderIdentities(projectRoot: string, exclusions: readonly string[]): Set<string> | null {
  const found = new Set<string>();
  for (const folder of exclusions) {
    try {
      const stat = statSync(join(projectRoot, ...folder.split('/')), { bigint: true });
      if (stat.ino !== 0n) found.add(`${stat.dev}:${stat.ino}`);
    } catch { /* nothing there to alias */ }
  }
  return found.size ? found : null;
}

const nonAscii = /[^\x00-\x7f]/;
/**
 * A key under which names that some filesystem treats as one compare equal: compatibility-normalised, then upper-cased.
 * NTFS compares names through its own upper-case table, so `Aσ` and `AΣ`, or `items` and `ıtems`, are one folder there
 * though JavaScript lower-cases them apart; macOS also ignores Unicode normalisation. The key merges more names than any
 * filesystem does (ß and SS, ligatures, full-width forms); a merged name only costs a metadata lookup.
 */
const foldName = (value: string) => value.normalize('NFKC').toUpperCase();
function aliasCandidates(exclusions: readonly string[], windows: boolean): (path: string) => boolean {
  if (exclusions.length === 0) return () => false;
  const lower = exclusions.map(folder => folder.toLowerCase()), folded = exclusions.map(foldName);
  const unicode = exclusions.some(folder => nonAscii.test(folder));
  return path => {
    if (path.split('/').some(part => /~\d/.test(part) || windows && /[. ]$/.test(part))) return true;
    if (unicode || nonAscii.test(path)) return underRootExclusion(foldName(path), folded, false);
    // ASCII names: Windows already compares them in lower case, which is NTFS's rule for ASCII.
    return !windows && underRootExclusion(path.toLowerCase(), lower, false);
  };
}
/**
 * SAMS-03 review rounds 2 and 3: whether a stored name could be another spelling of a folder at or above which an excluded
 * folder lies, so that a name comparison alone cannot clear it: an 8.3 short name (`PRIVAT~1`); on Windows a name ending
 * in a dot or space, which Windows drops; a name equal to an excluded one under foldName (Unicode case and normalisation,
 * on any platform); off Windows, another ASCII case of it. Names only; the filesystem decides (rootExclusionFilter).
 */
export function rootExclusionAliasCandidate(path: string, exclusions: readonly string[], windows = process.platform === 'win32'): boolean {
  return aliasCandidates(exclusions, windows)(path);
}

/**
 * SAMS-03 review round 2: the home's view of stored file names under `projectRoot`, for every read that serves, counts as a
 * match or names a stored file. Returns null when there is no excluded folder, so a caller keeps its unfiltered path.
 * Otherwise `withheld(path)` is true at or below an excluded folder's name, with no filesystem call. A name that could be
 * another spelling of one (rootExclusionAliasCandidate) is looked up: withheld when a folder on its way is an excluded
 * folder by identity, when its real path lies in one or outside the project, or when it cannot be looked up (gone, a link,
 * unreadable, or no project folder given). A stored row's text is never served under a spelling the policy refuses, even
 * before reconciliation renames or removes it. Each answer is kept for the filter's life, one read.
 */
export function rootExclusionFilter(projectRoot: string | undefined, values: readonly string[] | undefined,
  windows = process.platform === 'win32'): ((path: string) => boolean) | null {
  const exclusions = normaliseRootExclusions(values, windows);
  if (exclusions.length === 0) return null;
  const candidate = aliasCandidates(exclusions, windows);
  const answers = new Map<string, boolean>();
  let identities: Set<string> | null | undefined, realRoot: string | null | undefined;
  const looksExcluded = (path: string): boolean => {
    if (!projectRoot) return true;
    const base = resolve(projectRoot);
    if (realRoot === undefined) { try { realRoot = realpathSync.native(base); } catch { realRoot = null; } }
    if (realRoot === null) return true;
    if (identities === undefined) identities = excludedFolderIdentities(base, exclusions);
    try {
      let at = base;
      for (const part of path.split('/')) {
        at = join(at, part);
        const stat = lstatSync(at, { bigint: true });
        if (stat.isSymbolicLink()) return true;
        if (stat.ino !== 0n && identities?.has(`${stat.dev}:${stat.ino}`)) return true;
      }
      const real = realpathSync.native(at);
      return !within(realRoot, real) || underRootExclusion(relative(realRoot, real).replaceAll('\\', '/'), exclusions, windows);
    } catch { return true; }
  };
  return (value: string): boolean => {
    const path = normaliseFilePath(value);
    if (path === null) return true;
    if (underRootExclusion(path, exclusions, windows)) return true;
    if (!candidate(path)) return false;
    let answer = answers.get(path);
    if (answer === undefined) answers.set(path, answer = looksExcluded(path));
    return answer;
  };
}

export class FileScope {
  readonly config: Required<FileScopeConfig>;
  readonly fingerprint: string;
  private readonly compiled: Record<'include' | 'hard' | 'soft' | 'allow', Bun.Glob[]>;
  private readonly options: Required<FileScopeOptions>;

  constructor(config: Partial<FileScopeConfig> = {}, options: FileScopeOptions = {}) {
    this.options = { identityCheck: options.identityCheck ?? process.platform !== 'win32' };
    this.config = {
      file_include_patterns: [...(config.file_include_patterns ?? DEFAULT_FILE_INCLUDE_PATTERNS)],
      file_exclude_patterns: union(DEFAULT_FILE_EXCLUDE_PATTERNS, config.file_exclude_patterns ?? []),
      file_scope_exclude_patterns: union(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, config.file_scope_exclude_patterns ?? []),
      file_scope_allow_patterns: [...(config.file_scope_allow_patterns ?? DEFAULT_FILE_SCOPE_ALLOW_PATTERNS)],
      file_index_code_extensions: [...(config.file_index_code_extensions ?? [])],
      file_category_suffixes: { ...(config.file_category_suffixes ?? DEFAULT_FILE_CATEGORY_SUFFIXES) },
      file_authority_patterns: Object.fromEntries(Object.entries(config.file_authority_patterns ?? DEFAULT_FILE_AUTHORITY_PATTERNS)
        .map(([key, values]) => [key, [...values]])),
      file_index_max_bytes: typeof config.file_index_max_bytes === 'number' && Number.isFinite(config.file_index_max_bytes)
        ? Math.min(FILE_INDEX_MAX_BYTES_MAX, Math.max(FILE_INDEX_MAX_BYTES_MIN, Math.floor(config.file_index_max_bytes)))
        : DEFAULT_FILE_INDEX_MAX_BYTES,
      file_root_exclusions: normaliseRootExclusions(config.file_root_exclusions),
    };
    for (const values of Object.values(this.config.file_authority_patterns)) Object.freeze(values);
    Object.freeze(this.config.file_category_suffixes);
    Object.freeze(this.config.file_authority_patterns);
    for (const value of Object.values(this.config)) if (Array.isArray(value)) Object.freeze(value);
    Object.freeze(this.config);
    this.compiled = {
      include: this.config.file_include_patterns.map(pattern => new Bun.Glob(pattern)),
      hard: this.config.file_exclude_patterns.map(pattern => new Bun.Glob(pattern)),
      soft: this.config.file_scope_exclude_patterns.map(pattern => new Bun.Glob(pattern)),
      allow: this.config.file_scope_allow_patterns.map(pattern => new Bun.Glob(pattern)),
    };
    // Sets have no priority; ordered maps DO (the first category/authority match wins).
    // file_index_max_bytes is deliberately absent: a limit change re-admits or omits single files, not the whole scope.
    // So is file_root_exclusions (SAMS-03): it removes or re-admits one subtree, and a changed fingerprint would hide
    // every row of the project until the next reconciliation restamped it.
    const sets = ['file_include_patterns', 'file_exclude_patterns', 'file_scope_exclude_patterns',
      'file_scope_allow_patterns', 'file_index_code_extensions'] as const;
    this.fingerprint = createHash('sha256').update(JSON.stringify({
      layout: FILE_INDEX_LAYOUT_VERSION, recipe: FILE_INDEX_RECIPE,
      sets: sets.map(key => [key, [...new Set(this.config[key])].sort()]),
      category: Object.entries(this.config.file_category_suffixes),
      authority: Object.entries(this.config.file_authority_patterns).map(([key, patterns]) => [key, [...new Set(patterns)].sort()]),
    })).digest('hex');
  }

  private matches(path: string, kind: keyof FileScope['compiled']): boolean {
    return this.compiled[kind].some(pattern => pattern.match(path));
  }

  /** SAMS-03: at or below a folder the home's projectRootsExclude names inside this project. */
  private rootExcluded(path: string): boolean {
    return underRootExclusion(path, this.config.file_root_exclusions);
  }

  /** Names/selection only; no filesystem or content reads. */
  classify(value: string, directory = false): FilePathDecision {
    const path = normaliseFilePath(value);
    const no = (reason: FileExclusionReason): FilePathDecision => ({ selected: false, path: path ?? value, reason });
    if (!path) return no('unsafe_path');
    if (fileSecretName(path)) return no('secret_name');
    if (!directory && fileDatabaseName(path)) return no('database_name');
    if (path.split('/').some(part => part.includes('.sams-export')) || this.rootExcluded(path)
      || this.matches(directory ? `${path}/` : path, 'hard')) return no('hard_exclusion');
    if (directory) {
      // Any allow may name a descendant: conservative traversal is cheap and cannot hide it.
      if (this.config.file_scope_allow_patterns.length === 0
        && this.matches(`${path}/`, 'soft')) return no('soft_scope');
      return { selected: true, path };
    }
    // Release item M: an empty include list is the off switch, so code extensions select nothing either.
    if (fileIndexingOff(this.config) || (!this.matches(path, 'include')
      && !this.config.file_index_code_extensions.includes(extname(path).toLowerCase()))) return no('format');
    if (this.matches(path, 'soft') && !this.matches(path, 'allow')) return no('soft_scope');
    return { selected: true, path };
  }

  /** Hard names only, for legacy indexed payloads before any row body is loaded; also every read's admission of a row. */
  hardNameAllowed(value: string): boolean {
    const path = normaliseFilePath(value);
    return path !== null && !fileSecretName(path) && !fileDatabaseName(path)
      && !path.split('/').some(part => part.includes('.sams-export'))
      && !this.rootExcluded(path) && !this.matches(path, 'hard');
  }

  /** Regular/no-child-link/root-contained target; metadata only. Missing/error is the caller's work state. */
  inspect(projectRoot: string, value: string, directory = false): FilePathDecision {
    const decision = this.classify(value, directory);
    if (!decision.selected) return decision;
    const { path } = decision;
    const no = (reason: FileExclusionReason): FilePathDecision => ({ selected: false, path, reason });
    const root = realpathSync.native(resolve(projectRoot));
    const exclusions = this.config.file_root_exclusions;
    // SAMS-03 review round 1: another spelling of an excluded folder (an 8.3 short name, another case on a
    // case-insensitive volume) passes classify(). Where realpath does not settle the spelling, each folder on the way is
    // compared with the excluded folders by identity; the real path's name is compared everywhere, below.
    const identities = exclusions.length && this.options.identityCheck ? excludedFolderIdentities(projectRoot, exclusions) : null;
    let at = resolve(projectRoot);
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      at = join(at, parts[i]!);
      const stat = identities ? lstatSync(at, { bigint: true }) : lstatSync(at);
      if (stat.isSymbolicLink()) return no('link');
      if (i < parts.length - 1 && !stat.isDirectory()) return no('non_regular');
      if (i === parts.length - 1 && !(directory ? stat.isDirectory() : stat.isFile())) return no('non_regular');
      if (identities?.has(`${stat.dev}:${stat.ino}`)) return no('hard_exclusion');
    }
    const real = realpathSync.native(at);
    if (!within(root, real)) return no('outside_root');
    if (exclusions.length && underRootExclusion(relative(root, real).replaceAll('\\', '/'), exclusions)) return no('hard_exclusion');
    if (fileDatabaseName(real.replaceAll('\\', '/'))) return no('database_name');
    if (fileSecretName(relative(root, real).replaceAll('\\', '/'))) return no('secret_name');
    return decision;
  }
}
