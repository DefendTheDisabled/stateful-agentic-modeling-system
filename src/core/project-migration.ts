/**
 * The numbered migrations of a project database with the index-table repair around them, as one routine: run by
 * activation (`initializePlugin`) for a new database or one at this build's schema, and by the backup-and-upgrade
 * sequence (lifecycle/premigration-upgrade.ts) for an existing older one, so both run exactly the same steps.
 *
 * Release item D, round 5: moved here from initializePlugin unchanged in behavior. Callers pass the migration gate
 * first (core/migration-gate.ts); the sequence passes it by construction.
 */

import type { Database } from 'bun:sqlite';
import { SAMSError } from '../errors.js';
import type { MigrationResult } from '../types.js';
import { samsDebug } from './debug.js';
import { initializeProjectDatabase } from './migrations.js';
import { ensureIndexTables } from './schema.js';

/** MIGRATION_FAILED, with the runner's result (the versions this run committed, and the database's version). */
export class ProjectMigrationError extends SAMSError {
  constructor(message: string, readonly migrationResult: MigrationResult) {
    super('MIGRATION_FAILED', message);
    this.name = 'ProjectMigrationError';
  }
}

export interface ProjectMigrationResult {
  migrationResult: MigrationResult;
  /** The index-table repair's result before the migrations (CP-stm-086 B1). */
  ensuredIndexes: ReturnType<typeof ensureIndexTables>;
}

/**
 * B1's index-table repair, then the numbered migrations, then the repair once more when migration 2 ran. Throws
 * MIGRATION_FAILED (with B1's actionable detail where it applies) after the migrations fail; committed migrations stay
 * committed, one transaction each.
 */
export function runProjectMigrations(db: Database, options: { vecLoaded: boolean; dbPath: string }): ProjectMigrationResult {
  // ─── CP-stm-086 B1: re-create index tables a restored database lacks ───
  // A backup copy drops the session- and file-index tables, and only migration 1 creates them; an
  // older backup (stamps 1-2) even fails migration 3, which names project_files. So this runs
  // BEFORE the migrations, on an existing database only. An ordinary start reads sqlite_master
  // once and writes nothing. After a restore, one write transaction re-creates the missing
  // indexes (and a retained vector table of theirs, empty) and resets the session cursor, so the
  // background run re-indexes all history and the file index rescans. Without sqlite-vec on this
  // connection an index whose vector table survived is deferred to a window that has it.
  const ensuredIndexes = ensureIndexTables(db, { vecLoaded: options.vecLoaded });
  if (ensuredIndexes.outcome === 'recreated' || ensuredIndexes.outcome === 'deferred') {
    samsDebug.warn('plugin', 'Index tables re-created or deferred (restored database?); session and file indexes rebuild in the background', {
      created: ensuredIndexes.created,
      deferred: ensuredIndexes.deferred,
      dropped: ensuredIndexes.dropped,
      vectorTablesRecreated: ensuredIndexes.vectorTablesRecreated,
      sessionIndexReset: ensuredIndexes.sessionIndexReset,
    });
  } else if (ensuredIndexes.outcome === 'failed') {
    samsDebug.warn('plugin', 'Index table check failed; session and file indexing stay unavailable until a later start', {
      error: ensuredIndexes.error,
    });
  } else if (ensuredIndexes.outcome === 'refused') {
    // CP-stm-094 audit M-E5: version 16 belongs to another migration; nothing was touched and the
    // migrations below refuse with the same recovery text.
    samsDebug.error('plugin', 'Index table check refused: schema slot 16 is stamped by another migration', {
      error: ensuredIndexes.error,
    });
  }
  // ─── Run migrations (sets page_size if fresh) ──
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) {
    samsDebug.error('plugin', 'Migration failed', { error: migrationResult.error, deferredIndexTables: ensuredIndexes.deferred });
    // GPT stage-B code audit B-F03: an older restored backup (stamps 1-2) that kept its vector
    // tables, opened without sqlite-vec, defers its index tables above, and a later migration that
    // names one of them (migration 3: project_files) then fails. Say what to do instead of a bare
    // "no such table". Startup still fails closed: no stamp is bypassed, and no metadata table is
    // created over a retained vector table.
    const detail = ensuredIndexes.deferred.length > 0
      ? `this restored database needs a window with sqlite-vec to rebuild its index tables `
        + `(${ensuredIndexes.deferred.join(', ')}) before its migrations can finish: they kept vector tables, `
        + `and sqlite-vec did not load in this window. Start SAMS where sqlite-vec loads; that window `
        + `rebuilds the tables and completes the migrations. (Migration error: ${migrationResult.error})`
      : migrationResult.error;
    throw new ProjectMigrationError(`SAMS database migration failed for ${options.dbPath}: ${detail}`, migrationResult);
  }
  samsDebug.debug('plugin', 'Migrations applied', { version: migrationResult.current_version, applied: migrationResult.applied });
  // Release item D: a run that applied migration 2 (every new database's does) leaves project_files without its three
  // query indexes: migration 1 creates them and migration 2 rebuilds the table without them. The check above ran
  // before the migrations, so run it once more now; with only those indexes missing it adds them and changes nothing
  // else. Without this a new project lacked them until its second start (found by the upgrade tests, tests/upgrade).
  if (migrationResult.applied.includes(2)) {
    const after = ensureIndexTables(db, { vecLoaded: options.vecLoaded });
    if (after.outcome === 'failed') samsDebug.warn('plugin', 'project_files indexes not added after the migrations', { error: after.error });
  }
  return { migrationResult, ensuredIndexes };
}
