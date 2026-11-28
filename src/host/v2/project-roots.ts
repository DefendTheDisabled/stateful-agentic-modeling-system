import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SAMSError, ValidationError } from '../../errors.js';

const absolute = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && isAbsolute(value) && (process.platform !== 'win32' || !/^[/\\](?![/\\])/.test(value));

/**
 * Resolve existing ancestors too: a not-yet-created DB below a junction must not escape. Release item D (round 5)
 * exports it so a backup folder admitted here can be checked for drift where the backup is written
 * (lifecycle/backup.ts); the rule itself is unchanged.
 */
export function canonicalStoragePath(path: string): string { return canonical(path); }
function canonical(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try { current = join(realpathSync.native(current), ...tail); break; }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      tail.unshift(basename(current)); current = parent;
    }
  }
  return process.platform === 'win32' ? current.toLowerCase() : current;
}

/** Whether canonical `target` equals or lies inside canonical `root`. */
function within(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix === '' || suffix !== '..' && !suffix.startsWith('..\\') && !suffix.startsWith('../') && !isAbsolute(suffix);
}

const identity = (path: string): string | null => {
  try { const stat = statSync(path, { bigint: true }); return stat.ino === 0n ? null : `${stat.dev}:${stat.ino}`; }
  catch { return null; }
};
/** A directory entry's own identity, or null for a link (never the folder it points to) or one that cannot be read. */
const entryIdentity = (path: string): string | null => {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isSymbolicLink() || stat.ino === 0n ? null : `${stat.dev}:${stat.ino}`;
  } catch { return null; }
};
/**
 * SAMS-03 review round 4: `rel` (a '/'-separated path below canonical `root`) with each existing folder named as its own
 * directory entry is. Off Windows realpath keeps a name as configured, so an exclusion configured as an 8.3 short name
 * (WSL's /mnt/c) or in another case would otherwise be compared with stored names in that spelling, which rows stored
 * under the entry's name never match. A part already listed under its configured name costs one directory read; another
 * is found by identity among the entries that are not links; a missing or unreadable part, and everything below it, is
 * kept as configured.
 */
function entrySpelling(root: string, rel: string): string {
  const parts = rel.split('/'), named: string[] = [];
  let at = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!, wanted = identity(join(at, part));
    if (wanted === null) return [...named, ...parts.slice(i)].join('/');
    let name = part;
    try {
      const entries = readdirSync(at);
      // An entry's own identity, not a link's target: a sibling link to the folder is not its directory entry (round 5).
      if (!entries.includes(part)) name = entries.find(entry => entryIdentity(join(at, entry)) === wanted) ?? part;
    } catch { /* keep the configured name */ }
    named.push(name); at = join(at, name);
  }
  return named.join('/');
}
/**
 * SAMS-03 review round 2: canonical `target`'s path below canonical `folder` ('' when they are the same folder), found by
 * folder identity (bigint device and inode), or null. Off Windows realpath keeps a name as spelled, so on a
 * case-insensitive volume (macOS's, WSL's /mnt/c) `pROJECT/Private` and `Project/Private` are one folder that within()
 * cannot see; on Windows canonical() already gives the on-disk name, so this is not used there. A missing tail of
 * `target` is skipped, as canonical() keeps it unresolved; a missing `folder` contains nothing.
 */
function physicallyBelow(folder: string, target: string): string | null {
  const wanted = identity(folder);
  if (wanted === null) return null;
  const tail: string[] = [];
  for (let at = target; ; at = dirname(at)) {
    if (identity(at) === wanted) return tail.join('/');
    if (dirname(at) === at) return null;
    tail.unshift(basename(at));
  }
}

/**
 * Release item M (K-03): SAMS is opt-in. It runs only in folders that equal or lie inside a
 * `projectRoots` entry and are not under a `projectRootsExclude` entry. Without `projectRoots`
 * (absent or empty) it is off everywhere; exclusions alone admit nothing.
 */
export function projectRootsPolicy(options: Record<string, unknown> = {}) {
  const keys = ['projectRoots', 'projectRootsExclude'] as const;
  const contained = keys.some(key => Object.hasOwn(options, key));
  const invalidOptions: Array<(typeof keys)[number]> = [];
  const [roots, exclusions] = keys.map(key => {
    if (!Object.hasOwn(options, key)) return undefined;
    const values = options[key];
    if (!Array.isArray(values) || !values.every(absolute)) { invalidOptions.push(key); return []; }
    try { return (values as string[]).map(canonical); }
    catch { invalidOptions.push(key); return []; }
  });
  // SAMS-03 review round 2: off Windows an exclusion is also recognized under another spelling of its folder.
  const byIdentity = process.platform !== 'win32';
  /** Why `path` is refused, or null when it is admitted. An unresolvable path counts as outside. */
  const refusal = (path: string): 'invalid' | 'unset' | 'excluded' | 'outside' | null => {
    if (invalidOptions.length) return 'invalid';
    if (roots === undefined || roots.length === 0) return 'unset';
    try {
      const target = canonical(path);
      const matches = (root: string) => within(root, target);
      if (!roots.some(matches)) return 'outside';
      return (exclusions ?? []).some(folder => matches(folder) || byIdentity && physicallyBelow(folder, target) !== null)
        ? 'excluded' : null;
    } catch { return 'outside'; }
  };
  const allows = (path: string): boolean => refusal(path) === null;
  // SAMS-02: the roots as written (resolved, not followed) beside their resolved forms, for a check that reads no disk.
  const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const written = !invalidOptions.length && Array.isArray(options.projectRoots)
    ? (options.projectRoots as string[]).map(root => fold(resolve(root))) : [];
  /**
   * Whether `path`, as written, lies inside a root as written or as resolved, or inside one of `also` as written, without
   * touching the filesystem. It is a cheap first test before `refusal`, never a substitute: a folder that reaches a root
   * only through a link fails it.
   */
  const mayContain = (path: string, also: readonly string[] = []): boolean => {
    if (invalidOptions.length || !roots?.length) return false;
    const target = fold(resolve(path));
    return [...written, ...roots, ...also.map(extra => fold(resolve(extra)))].some(root => { const suffix = relative(root, target);
      return suffix === '' || suffix !== '..' && !suffix.startsWith('..\\') && !suffix.startsWith('../') && !isAbsolute(suffix); });
  };
  /**
   * Design audit SAMS-03: the `projectRootsExclude` entries that lie inside the folder `path` (never `path` itself), as
   * paths relative to it with '/' separators, in the form refusal() compares them (resolved, and lower case on Windows).
   * A project's file index walks, watches and serves nothing at or below them (files/scope.ts). An excluded folder
   * reached only through a link inside the project is not listed: the file index never follows a link.
   * Throws when this home does not admit `path` itself (outside the roots, under an exclusion, invalid options) or it
   * cannot be resolved, so a caller refuses that folder rather than reads it with no exclusions: a registered project
   * whose storage passes admission through a link is still not read when its folder is refused (review round 1).
   * Off Windows an exclusion spelled through another spelling of `path`'s folder is listed too, found by folder identity
   * (review round 2); off Windows each listed folder that exists is named as its directory entry is (review round 4), as
   * canonical() names it on Windows. A part that does not exist yet keeps the configured spelling; files/scope.ts checks
   * a stored name that could be another spelling of it by identity.
   */
  const excludedWithin = (path: string): string[] => {
    const why = refusal(path);
    if (why !== null) throw new SAMSError('OUTSIDE_PROJECT_ROOTS', `SAMS will not read files in a folder this OpenCode home does not admit (${why}).`);
    if (!exclusions?.length) return [];
    const root = canonical(path);
    return [...new Set(exclusions.flatMap(excluded => {
      if (excluded === root) return [];
      const below = within(root, excluded) ? relative(root, excluded).split(sep).join('/')
        : byIdentity ? physicallyBelow(root, excluded) : null;
      if (!below) return [];
      return byIdentity ? [entrySpelling(root, below)] : [below];
    }))];
  };
  return { contained, invalid: invalidOptions.length > 0, invalidOptions, allows, refusal, mayContain, excludedWithin, admit(path: string): void {
    if (!allows(path)) throw new SAMSError('OUTSIDE_PROJECT_ROOTS', "SAMS will not access storage outside this OpenCode home's projectRoots or under its projectRootsExclude.");
  } };
}

/**
 * Release item M (K-03): the home folders SAMS protects, as this process sees them: HOME,
 * USERPROFILE, HOMEDRIVE+HOMEPATH and the OS-reported home. A service started with every one of
 * these overridden hides the account's real home from SAMS; that is the bounded limit.
 */
export function accountHomes(environment: NodeJS.ProcessEnv = process.env): string[] {
  const drivePath = environment.HOMEDRIVE && environment.HOMEPATH ? environment.HOMEDRIVE + environment.HOMEPATH : undefined;
  let osHome: string | undefined;
  try { osHome = homedir(); } catch { osHome = undefined; }
  return [...new Set([environment.HOME, environment.USERPROFILE, drivePath, osHome]
    .filter((home): home is string => !!home && isAbsolute(home)))];
}

/**
 * Release item M (K-03): a user home or a filesystem/drive/share root is never a SAMS project,
 * even inside a named root. A broad root such as the home folder admits the projects under it,
 * not the folder itself. `homes` normally comes from accountHomes().
 * Checked before any SAMS config read or write; an unresolvable path is refused too.
 */
export function isUnsafeProjectLocation(path: string, homes: readonly string[]): boolean {
  try {
    const target = canonical(path);
    if (dirname(target) === target) return true;
    return homes.some(home => { try { return !!home && isAbsolute(home) && canonical(home) === target; } catch { return false; } });
  } catch { return true; }
}

/**
 * Release item M (K-03): the same rule for storage SAMS opens by path, such as a registered
 * federation peer's database. A `.state` folder, or a file directly inside one, belongs to the
 * folder above it; it is refused when that project folder is a home or a filesystem root. Both
 * the path as given and the location it resolves to are checked, so a `.state` junction into a
 * home's `.state` is refused too. SAMS recognises project storage by its `.state` folder, the
 * layout it registers; a hand-edited federation row naming another layout is not covered.
 */
export function isUnsafeProjectStorage(path: string, homes: readonly string[]): boolean {
  const owner = (p: string): string | null => basename(p).toLowerCase() === '.state' ? dirname(p)
    : basename(dirname(p)).toLowerCase() === '.state' ? dirname(dirname(p)) : null;
  const apparent = resolve(path);
  let resolved: string;
  try { resolved = canonical(apparent); } catch { return true; }
  return [owner(apparent), owner(resolved)].some(project => project !== null && isUnsafeProjectLocation(project, homes));
}

/** Root containment plus the home/filesystem-root rule, for every database or backup path SAMS opens. */
export function storageAdmission(roots: { admit(path: string): void }, homes: readonly string[]) {
  return (path: string): void => {
    roots.admit(path);
    if (isUnsafeProjectStorage(path, homes)) throw new SAMSError('UNSAFE_PROJECT_LOCATION',
      "SAMS will not access a project's storage in a home folder or at the top of a drive.");
  };
}

/**
 * SAMS-02: the home's opt-in applied to a conversation's recorded folder, for the session tools. It is the activation
 * test (inside a root, not excluded, not a home folder or drive root) after a stricter first step: the folder, as
 * recorded, must lie inside a root as written or as resolved, or inside one of `activated` (the project folders this
 * activation admitted, as opened). That step reads no disk, so a history recorded on a disconnected drive or share
 * outside the roots costs nothing; a folder that reaches a root only through a link elsewhere is refused.
 */
export function sessionDirectoryAdmission(
  roots: { refusal(path: string): string | null; mayContain(path: string, also?: readonly string[]): boolean },
  homes: readonly string[], activated: readonly string[] = []) {
  return (directory: string): boolean => roots.mayContain(directory, activated) && roots.refusal(directory) === null
    && !isUnsafeProjectLocation(directory, homes);
}

export function containedFederationRoot(options: Record<string, unknown>): string | false {
  const value = Object.hasOwn(options, 'federationRoot') ? options.federationRoot : false;
  if (value === false || absolute(value)) return value;
  throw new ValidationError('SAMS federationRoot must be false or an absolute folder path.', 'federationRoot');
}
