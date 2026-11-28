/**
 * Design audit SAMS-03: the folders a home's `projectRootsExclude` names inside a project folder, as project-relative
 * paths, for the file index's walk, watcher and reads and for file quote checks. The native host binds its
 * project-roots policy to each connection it opens (plugin/index.ts), as remote-admission.ts binds storage admission:
 * a per-caller capability, not a process-wide setting. With nothing bound (v1, standalone callers) there are none.
 */
import type { Database } from 'bun:sqlite';
import { SAMSError } from '../errors.js';

/** Throws when the project folder cannot be resolved; callers then refuse rather than read without the exclusions. */
export type RootExclusions = (projectRoot: string) => string[];
const callers = new WeakMap<Database, RootExclusions>();

export function bindRootExclusions(db: Database, exclusions: RootExclusions): void { callers.set(db, exclusions); }

/**
 * The excluded folders inside `root` for this caller's home; none when no policy is bound. Under a bound policy an
 * unknown root throws, as a refused one does, so a caller refuses rather than serves rows with no exclusions.
 */
export function rootExclusionsFrom(db: Database | null | undefined, root: string | null | undefined): string[] {
  const bound = db ? callers.get(db) : undefined;
  if (!bound) return [];
  if (root === null || root === undefined || root === '') {
    throw new SAMSError('OUTSIDE_PROJECT_ROOTS', "SAMS will not read a project's files without knowing its folder.");
  }
  return bound(root);
}
