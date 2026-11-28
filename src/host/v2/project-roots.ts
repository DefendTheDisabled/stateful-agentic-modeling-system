import { realpathSync } from 'node:fs';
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
  /** Why `path` is refused, or null when it is admitted. An unresolvable path counts as outside. */
  const refusal = (path: string): 'invalid' | 'unset' | 'excluded' | 'outside' | null => {
    if (invalidOptions.length) return 'invalid';
    if (roots === undefined || roots.length === 0) return 'unset';
    try {
      const target = canonical(path);
      const matches = (root: string) => within(root, target);
      if (!roots.some(matches)) return 'outside';
      return (exclusions ?? []).some(matches) ? 'excluded' : null;
    } catch { return 'outside'; }
  };
  const allows = (path: string): boolean => refusal(path) === null;
  /**
   * Design audit SAMS-03: the `projectRootsExclude` entries that lie inside the folder `path` (never `path` itself), as
   * paths relative to it with '/' separators, in the form refusal() compares them (resolved, and lower case on Windows).
   * A project's file index walks, watches and serves nothing at or below them (files/scope.ts). An excluded folder
   * reached only through a link inside the project is not listed: the file index never follows a link.
   * Throws when this home does not admit `path` itself (outside the roots, under an exclusion, invalid options) or it
   * cannot be resolved, so a caller refuses that folder rather than reads it with no exclusions: a registered project
   * whose storage passes admission through a link is still not read when its folder is refused (review round 1).
   */
  const excludedWithin = (path: string): string[] => {
    const why = refusal(path);
    if (why !== null) throw new SAMSError('OUTSIDE_PROJECT_ROOTS', `SAMS will not read files in a folder this OpenCode home does not admit (${why}).`);
    if (!exclusions?.length) return [];
    const root = canonical(path);
    return exclusions.filter(excluded => excluded !== root && within(root, excluded))
      .map(excluded => relative(root, excluded).split(sep).join('/'));
  };
  return { contained, invalid: invalidOptions.length > 0, invalidOptions, allows, refusal, excludedWithin, admit(path: string): void {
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

export function containedFederationRoot(options: Record<string, unknown>): string | false {
  const value = Object.hasOwn(options, 'federationRoot') ? options.federationRoot : false;
  if (value === false || absolute(value)) return value;
  throw new ValidationError('SAMS federationRoot must be false or an absolute folder path.', 'federationRoot');
}
