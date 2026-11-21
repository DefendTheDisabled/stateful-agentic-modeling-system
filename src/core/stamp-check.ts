/**
 * Whether a database's migration stamps are ones this build can open and upgrade (SAMS release item D; used by
 * scripts/restore-backup.ts before it touches a live database).
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import type { Database } from 'bun:sqlite';
import { getMigrationManifest } from './migrations.js';

/** Which kind of SAMS database a file holds, by its tables. */
export type StoredKind = 'project' | 'federation' | 'other';

function all<T>(db: Database, sql: string): T[] {
  // Finalized: an unfinalized statement keeps the file open after its connection closes.
  const statement = db.prepare(sql);
  try { return statement.all() as T[]; } finally { statement.finalize(); }
}

export function storedKind(db: Database): StoredKind {
  const tables = new Set(all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map(row => row.name));
  return tables.has('state_entries') && tables.has('project_meta') ? 'project'
    : tables.has('projects') && tables.has('user_preferences') && !tables.has('state_entries') ? 'federation' : 'other';
}

/** The stamps a database carries, oldest first; none when it has no stamp table. */
export function storedStamps(db: Database): Array<{ version: number; name: string }> {
  const table = all(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").length > 0;
  return table ? all<{ version: number; name: string }>(db, 'SELECT version, name FROM schema_migrations ORDER BY version') : [];
}

/**
 * A project database this build accepts as a restore point (review round 3): SAMS's project tables, and migration
 * stamps that are an unbroken run of this build's manifest from version 1 (an older run is fine; SAMS backs it up
 * and upgrades it at its next start). The pre-migration backup approves its copy by this rule and the restore
 * command accepts a backup by it, so no backup is approved that a restore would refuse. Every project database SAMS
 * makes carries stamps, and so does every backup it makes: one without them is refused. `highest` is 0 without stamps.
 */
export function projectSchemaProblem(db: Database): { problem: string | null; highest: number; version: string } {
  const kind = storedKind(db);
  if (kind !== 'project') {
    return { problem: `this is not a SAMS project database (${kind === 'other' ? 'it has neither kind\'s tables' : 'it is a federation database'})`,
      highest: 0, version: 'N/A' };
  }
  const stamps = storedStamps(db);
  const top = stamps.at(-1);
  if (!top) return { problem: 'this project database has no migration stamps, so it is not one SAMS made', highest: 0, version: 'none' };
  return { problem: stampManifestProblem(stamps), highest: top.version,
    version: `${top.version} (${top.name}); this SAMS build: ${getMigrationManifest().at(-1)!.version}` };
}

/**
 * Stamps this build can open: an unbroken run of this build's manifest from version 1, matching each version AND
 * name. Returns null when they are, or a plain description of the first problem: a stamp this build does not define
 * (a newer or different SAMS build made it), a stamp under another name (a foreign migration in that slot), or a
 * missing slot (a runner that applies everything above MAX(version) can never fill it). An older run is fine:
 * startup backs it up and migrates it.
 */
export function stampManifestProblem(stamps: ReadonlyArray<{ version: number; name: string }>): string | null {
  const migrations = getMigrationManifest();
  const manifest = new Map(migrations.map(m => [m.version, m.name]));
  const ordered = [...stamps].sort((a, b) => a.version - b.version);
  for (const stamp of ordered) {
    const expected = manifest.get(stamp.version);
    if (expected === undefined) {
      return `schema version ${stamp.version} ('${stamp.name}') is not defined by this SAMS build: a newer or different build made it`;
    }
    if (expected !== stamp.name) {
      return `schema version ${stamp.version} is stamped '${stamp.name}', but this SAMS build defines it as '${expected}'`;
    }
  }
  const present = new Set(ordered.map(s => s.version));
  const top = ordered.at(-1)?.version ?? 0;
  for (const m of migrations) {
    if (m.version < top && !present.has(m.version)) {
      return `schema version ${m.version} ('${m.name}') is missing below version ${top}; SAMS cannot fill a skipped slot`;
    }
  }
  return null;
}
