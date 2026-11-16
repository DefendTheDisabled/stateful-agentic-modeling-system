/** CP-stm-113: file-call facts are separate from A2's state-search population. No foreign keys or cascades. */
import type { Database } from 'bun:sqlite';
import { FILE_LAYOUT_MIGRATION_NAME, FILE_LAYOUT_MIGRATION_VERSION } from './file-layout-schema.js';

/** Written in each row's own `payload_version`, which is authoritative per row (the meta singleton's is its creation
 * version). 2 (CP-stm-125 F): each `regime.projects[]` member's `embedding` is renamed `vec_project_files_space_records`,
 * the same object: table vec_project_files' CP-106 space records, not a record of what the call searched (file-search-regime.ts
 * describes `request.space` and per-home `read`). Nothing else changes from 1.
 * 3 (CP-stm-132 minimum Part A; additive): when the searched homes were not all active in one llama space, so the request
 * fell to nomic because they differ, `regime.request.off_space` [{ project_id, space }] lists the readable homes not active in
 * the llama space most of them were in (space: the home's own active files space ID; null when none is recorded); `request`
 * is then recorded even when no searched home is active in the 8B. Every version-2 key keeps its meaning. */
export const FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION = 3;
/** ISC 12818 registry: after genuine CP-111 19; CP-108 moves to 21. Never derive from local MAX. */
export const FILE_SEARCH_OBSERVATION_MIGRATION_VERSION = 20;
export const FILE_SEARCH_OBSERVATION_MIGRATION_NAME = 'cp113_file_search_observations';

export const FILE_SEARCH_OBSERVATION_DDL = `
CREATE TABLE IF NOT EXISTS file_search_observations (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  observation_id TEXT NOT NULL UNIQUE,
  owner_project_uuid TEXT NOT NULL,
  executor_session_id TEXT,
  executor_message_id TEXT,
  observed_agent_id TEXT,
  host_call_id TEXT,
  root_session_id TEXT,
  root_evidence_json TEXT NOT NULL CHECK (json_valid(root_evidence_json)),
  started_at_ms INTEGER NOT NULL,
  produced_at_ms INTEGER,
  payload_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  stored_payload_bytes INTEGER NOT NULL CHECK (stored_payload_bytes >= 0)
) STRICT;
CREATE INDEX IF NOT EXISTS file_search_observations_root_seq ON file_search_observations(root_session_id, event_seq);
CREATE INDEX IF NOT EXISTS file_search_observations_started ON file_search_observations(started_at_ms);
CREATE TABLE IF NOT EXISTS file_search_observation_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  events INTEGER NOT NULL DEFAULT 0 CHECK (events >= 0),
  payload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0),
  payload_version INTEGER NOT NULL,
  rows_removed INTEGER NOT NULL DEFAULT 0 CHECK (rows_removed >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS file_search_observation_days (
  day TEXT NOT NULL,
  surface TEXT NOT NULL,
  regime_json TEXT NOT NULL CHECK (json_valid(regime_json)),
  calls INTEGER NOT NULL CHECK (calls >= 0),
  empty_pages INTEGER NOT NULL CHECK (empty_pages >= 0),
  errors INTEGER NOT NULL CHECK (errors >= 0),
  location_pages INTEGER NOT NULL CHECK (location_pages >= 0),
  cross_project_calls INTEGER NOT NULL CHECK (cross_project_calls >= 0),
  PRIMARY KEY (day, surface, regime_json)
) STRICT;`;

/** Create-only; fresh and migrated databases consume the same DDL. Meta counts retained rows/bytes. */
export function applyFileSearchObservationSchema(db: Database): void {
  db.exec(FILE_SEARCH_OBSERVATION_DDL);
  db.query('INSERT OR IGNORE INTO file_search_observation_meta(id,payload_version) VALUES(1,?)')
    .run(FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION);
}

function one(db: Database, sql: string, ...params: (string | number)[]): Record<string, unknown> | null {
  const stmt = db.prepare(sql);
  try { return stmt.get(...params) as Record<string, unknown> | null; } finally { stmt.finalize(); }
}

export function fileObservationPredecessorConflict(db: Database): string | null {
  const previous = one(db, 'SELECT name FROM schema_migrations WHERE version=?', FILE_LAYOUT_MIGRATION_VERSION);
  return previous?.name === FILE_LAYOUT_MIGRATION_NAME ? null
    : `CP113_PREDECESSOR_MISSING_OR_FOREIGN: requires ${FILE_LAYOUT_MIGRATION_VERSION} '${FILE_LAYOUT_MIGRATION_NAME}' before ${FILE_SEARCH_OBSERVATION_MIGRATION_VERSION} '${FILE_SEARCH_OBSERVATION_MIGRATION_NAME}'; use the composed owning build or a compatible backup; do not edit migration stamps`;
}

/** Called before reconstruction and repeated under its lock; an already-passed slot cannot disappear behind MAX. */
export function fileObservationSlotConflict(db: Database): string | null {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return null;
  const own = one(db, 'SELECT name FROM schema_migrations WHERE version=?', FILE_SEARCH_OBSERVATION_MIGRATION_VERSION);
  if (own && own.name !== FILE_SEARCH_OBSERVATION_MIGRATION_NAME) return `CP113_MIGRATION_SLOT_CONFLICT: expected ${FILE_SEARCH_OBSERVATION_MIGRATION_VERSION} '${FILE_SEARCH_OBSERVATION_MIGRATION_NAME}', found '${own.name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  const maximum = one(db, 'SELECT MAX(version) AS version FROM schema_migrations')?.version as number | null;
  if (!own && (maximum ?? 0) >= FILE_SEARCH_OBSERVATION_MIGRATION_VERSION) return `CP113_MIGRATION_STAMP_MISSING: expected ${FILE_SEARCH_OBSERVATION_MIGRATION_VERSION} '${FILE_SEARCH_OBSERVATION_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  return own ? fileObservationPredecessorConflict(db) : null;
}
