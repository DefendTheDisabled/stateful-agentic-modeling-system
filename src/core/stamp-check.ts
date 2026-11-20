/**
 * Whether a database's migration stamps are ones this build can open and upgrade (SAMS release item D; used by
 * scripts/restore-backup.ts before it touches a live database).
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { getMigrationManifest } from './migrations.js';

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
