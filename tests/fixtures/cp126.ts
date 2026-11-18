/** CP-stm-126 test fixtures: a project database carrying migration 22's columns, and a fixture HostSessionReader. */
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from './test-helpers.js';
import { SERVED_MODEL_COLUMNS, SERVED_MODEL_MIGRATION_VERSION, applyServedModelSchema } from '../../src/core/served-model-schema.js';
import type { HostReply, HostSessionReader } from '../../src/session/served-model.js';

/**
 * A stored session_agents definition as migration 22 leaves it: ALTER TABLE ADD COLUMN inserts each column's text before
 * the definition's closing parenthesis. For tests that pin the table text of a database migrated through 22.
 */
export function withServedModelColumns(storedTableSql: string): string {
  const columns = SERVED_MODEL_COLUMNS.map(([name, type]) => `${name} ${type}`).join(', ');
  return storedTableSql.replace(/\)(\s*STRICT)?\s*$/, (_match, strict: string | undefined) => `, ${columns})${strict ?? ''}`);
}

/**
 * Takes a migrated database back to before migration 22 - index, columns and stamp - for tests that re-run an earlier
 * migration (CP-068's classifier at 11 requires the exact nine-column table, state-model:2143).
 */
export function revertServedModelSchema(db: Database): void {
  db.exec('DROP INDEX IF EXISTS idx_session_agents_model');
  for (const [name] of [...SERVED_MODEL_COLUMNS].reverse()) db.exec(`ALTER TABLE session_agents DROP COLUMN ${name}`);
  db.query('DELETE FROM schema_migrations WHERE version = ?').run(SERVED_MODEL_MIGRATION_VERSION);
}

/** createTestDb (applySchema only) plus migration 22's columns, the way runMigrations reaches them. */
export function createCp126Db(sessions: string[] = ['dir1', 'dir2', 'dir3']): Database {
  const db = createTestDb().db;
  seedProjectMeta(db, 'p');
  applyServedModelSchema(db);
  const insert = db.prepare("INSERT OR IGNORE INTO sessions (id, started_at) VALUES (?, '2026-11-01 00:00:00')");
  for (const id of sessions) insert.run(id);
  return db;
}

export const reply = (agent: string, model: string, createdMs: number, extra: Partial<HostReply> = {}): HostReply => {
  const at = model.indexOf('/');
  return { agent, providerID: model.slice(0, at), modelID: model.slice(at + 1), variant: null, outputTokens: 10,
    reasoningTokens: 0, createdMs, copied: false, ...extra };
};

/** Sessions map to their replies, or to an error string when the host read fails. */
export function fixtureReader(sessions: Record<string, HostReply[] | string>): HostSessionReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async assistantReplies(sessionId, upToMs) {
      calls.push(sessionId);
      const value = sessions[sessionId];
      if (value === undefined) return { status: 'unavailable', reason: `session ${sessionId} not found` };
      if (typeof value === 'string') return { status: 'unavailable', reason: value };
      return { status: 'ok', replies: value.filter(item => item.createdMs <= upToMs) };
    },
  };
}
