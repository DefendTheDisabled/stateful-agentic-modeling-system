/**
 * CP-061 lifecycle authority.
 *
 * `project_meta.migration_status` is mutable project state, not process config.
 * Every authoritative system/messages transform must read it again. Only the
 * exact stored value `adopted` enables normal SAMS state payloads.
 */

import { Database } from 'bun:sqlite';

export const ADOPTED_MIGRATION_STATUS = 'adopted' as const;

export function readMigrationStatus(db: Database): string | null {
  try {
    const row = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'migration_status'`,
    ).get();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export function hasAdoptedLifecycleAuthority(status: string | null | undefined): boolean {
  return status === ADOPTED_MIGRATION_STATUS;
}
