import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
      const matches = (root: string) => { const suffix = relative(root, target);
        return suffix === '' || suffix !== '..' && !suffix.startsWith('..\\') && !suffix.startsWith('../') && !isAbsolute(suffix); };
      if (!roots.some(matches)) return 'outside';
      return (exclusions ?? []).some(matches) ? 'excluded' : null;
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
  return { contained, invalid: invalidOptions.length > 0, invalidOptions, allows, refusal, mayContain, admit(path: string): void {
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
