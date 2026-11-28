/**
 * Design audit SAMS-03: the folders a home's `projectRootsExclude` names inside a project folder, as project-relative
 * paths, for the file index's walk, watcher and reads and for file quote checks. The native host binds its
 * project-roots policy to each connection it opens (plugin/index.ts), as remote-admission.ts binds storage admission:
 * a per-caller capability, not a process-wide setting. With nothing bound (v1, standalone callers) there are none.
 */
import type { Database } from 'bun:sqlite';

/** Throws when the project folder cannot be resolved; callers then refuse rather than read without the exclusions. */
export type RootExclusions = (projectRoot: string) => string[];
const callers = new WeakMap<Database, RootExclusions>();

export function bindRootExclusions(db: Database, exclusions: RootExclusions): void { callers.set(db, exclusions); }

/** The excluded folders inside `root` for this caller's home; none when no policy is bound or the root is unknown. */
export function rootExclusionsFrom(db: Database | null | undefined, root: string | null | undefined): string[] {
  if (!db || root === null || root === undefined) return [];
  return callers.get(db)?.(root) ?? [];
}
