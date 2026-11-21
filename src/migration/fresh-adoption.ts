/**
 * Release item M (K-11): the supported route from `not_started` to `adopted` for a project that
 * has no earlier state to bring in.
 *
 * First activation seeds `migration_status='not_started'` and SAMS withholds normal state until
 * the exact value is `adopted` (CP-061). Projects with earlier state adopt through the
 * /state-migration path. A new project has nothing to migrate, so it takes this one explicit,
 * guarded step instead. The user's decision to start empty, relayed by the caller, is the
 * authority (CP-061: freshness is never inferred from the absence of files); the guards below
 * refuse where the database or the folder shows the classification is wrong. They are checks
 * against a wrong classification, not an inventory of earlier state.
 *
 * One BEGIN IMMEDIATE transaction re-reads the lifecycle, checks that no entries and no
 * migration manifest exist, sets exact `adopted` and records one tool_write_log row. Nothing
 * else changes. A project already adopted is reported, not rewritten.
 */
import type { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ADOPTED_MIGRATION_STATUS } from '../plugin/lifecycle-authority.js';

/** Earlier state files of ACF's Markdown state system, at the project folder's top level. */
export const LEGACY_STATE_FILES = [
  'project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md', 'state-archive-index.md',
] as const;

export type FreshAdoptionRefusal = 'lifecycle_not_fresh' | 'entries_exist' | 'migration_manifest_present' | 'legacy_state_files';

export type FreshAdoptionResult =
  | { adopted: true; previous_status: 'not_started'; write_audit_id: string | null }
  | { adopted: true; already: true }
  | { adopted: false; refused: FreshAdoptionRefusal; detail: string };

export interface FreshAdoptionActor {
  session_id: string | null;
  agent: string;
  /** Recorded in the audit row's reason; for example who confirmed the project is new. */
  reason?: string;
}

const MIGRATION_ROUTE = 'Use the /state-migration path instead; fresh adoption is only for a project with no earlier state.';

/** Read-only folder guard, outside the transaction: names the earlier state files present, or that could not be checked. */
export function legacyStateFilesPresent(projectPath: string): string[] {
  return LEGACY_STATE_FILES.filter(name => {
    // lstat: a dangling link of that name is still evidence to stop on.
    try { lstatSync(join(projectPath, name)); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  });
}

export function adoptFreshProject(db: Database, projectPath: string, actor: FreshAdoptionActor): FreshAdoptionResult {
  const legacy = legacyStateFilesPresent(projectPath);
  let open = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    open = true;
    const status = db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'migration_status'").get()?.value;
    if (status === ADOPTED_MIGRATION_STATUS) {
      db.exec('COMMIT'); open = false;
      return { adopted: true, already: true };
    }
    const refuse = (refused: FreshAdoptionRefusal, detail: string): FreshAdoptionResult => {
      db.exec('ROLLBACK'); open = false;
      return { adopted: false, refused, detail };
    };
    if (status !== 'not_started') {
      return refuse('lifecycle_not_fresh', `migration_status is ${status === undefined ? 'missing' : JSON.stringify(status)}, `
        + 'not "not_started". Fresh adoption starts only from a new project\'s first state; diagnose this status rather than overwrite it.');
    }
    const entries = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_entries').get()?.n ?? 0;
    if (entries > 0) {
      return refuse('entries_exist', `This project already has ${entries} state ${entries === 1 ? 'entry' : 'entries'}, `
        + `so a migration or import has begun. ${MIGRATION_ROUTE}`);
    }
    if (db.query("SELECT 1 FROM project_meta WHERE key = 'migration_manifest'").get()) {
      return refuse('migration_manifest_present', `A migration manifest is recorded for this project. ${MIGRATION_ROUTE}`);
    }
    if (legacy.length) {
      return refuse('legacy_state_files', `Earlier state files exist in the project folder, or could not be checked: ${legacy.join(', ')}. ${MIGRATION_ROUTE}`);
    }
    const changed = db.query("UPDATE project_meta SET value = ?, modified_at = datetime('now') WHERE key = 'migration_status' AND value = 'not_started'")
      .run(ADOPTED_MIGRATION_STATUS).changes;
    if (changed !== 1) throw new Error(`fresh adoption expected to change 1 lifecycle row; changed ${changed}`);
    db.query(`INSERT INTO tool_write_log (tool_name, statement_kind, target_table, reason, actor_type, actor_id, session_id,
      sql_fingerprint, params_json, rows_affected) VALUES ('sams_adopt', 'UPDATE', 'project_meta', ?, 'agent', ?, ?, ?, ?, 1)`)
      .run(actor.reason ?? 'fresh-no-legacy adoption', actor.agent, actor.session_id, 'fresh-adoption:v1',
        JSON.stringify({ key: 'migration_status', from: 'not_started', to: ADOPTED_MIGRATION_STATUS, classification: 'fresh-no-legacy' }));
    const id = db.query<{ id: number }, []>('SELECT last_insert_rowid() AS id').get()?.id;
    db.exec('COMMIT'); open = false;
    return { adopted: true, previous_status: 'not_started', write_audit_id: id === undefined ? null : `wlog:${id}` };
  } finally {
    if (open) { try { db.exec('ROLLBACK'); } catch { /* keep the original error */ } }
  }
}
