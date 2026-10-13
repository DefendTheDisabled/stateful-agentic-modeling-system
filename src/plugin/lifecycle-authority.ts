/**
 * CP-061 lifecycle authority.
 *
 * `project_meta.migration_status` is mutable project state, not process config.
 * Every authoritative system/messages transform must read it again. Only the
 * exact stored value `adopted` enables normal SAMS state payloads.
 */

import { Database } from 'bun:sqlite';

export const ADOPTED_MIGRATION_STATUS = 'adopted' as const;

export type MigrationStatusResult = { readonly ok: true; readonly value: string | null } | { readonly ok: false };

/** A successful absence is known state; a failed read must never freeze a guess. */
export function readMigrationStatusResult(db: Database): MigrationStatusResult {
  try {
    const row = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'migration_status'`,
    ).get();
    return { ok: true, value: row?.value ?? null };
  } catch {
    return { ok: false };
  }
}

/** Preserve CP-061's fail-closed contract for every conversation-payload caller. */
export function readMigrationStatus(db: Database): string | null {
  const result = readMigrationStatusResult(db);
  return result.ok ? result.value : null;
}

export function hasAdoptedLifecycleAuthority(status: string | null | undefined): boolean {
  return status === ADOPTED_MIGRATION_STATUS;
}
