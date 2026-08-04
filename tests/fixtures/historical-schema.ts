/**
 * Pinned historical DDL for pre-CP-068 fixtures (CP-068 DD-12).
 *
 * CP-068 removes `'principal-partner'` from the active `session_agents.agent_role` CHECK.
 * Three CP-060 test files are executable evidence of what that *historical* migration
 * preserved, and they insert the retired value against the real `applySchema`. Rewriting
 * their inserted values or assertions would destroy the evidence; instead they build the
 * schema through this helper, which reproduces the SURROUNDING schema and then substitutes
 * the pinned pre-CP-068 `session_agents` definition.
 *
 * NO INSERTED VALUE OR ASSERTION IN THE CONVERTED FILES CHANGES — that is the whole point
 * of the helper, and arguably more correct for tests proving what a historical migration
 * preserved (§8.5).
 *
 * The pinned table text lives in ONE place — `CP068_OLD_SESSION_AGENTS_DDL` in
 * core/migrations.ts — which the one-time classifier (C-03) also matches against, so the
 * fixture and the production classifier cannot drift apart.
 *
 * ⚠ CP-068 changes ONLY the table. The dependent view and three indexes are therefore
 * reused from the canonical constants. A LATER CP that changes the view or the indexes
 * must pin their historical text here too, or this helper will silently reproduce the
 * newer objects alongside the older table.
 */

import { Database } from 'bun:sqlite';
import {
  applySchema,
  SESSION_AGENTS_VIEW_DDL,
  SESSION_AGENTS_INDEX_DDL,
} from '../../src/core/schema.js';
import { CP068_OLD_SESSION_AGENTS_DDL } from '../../src/core/migrations.js';

/**
 * Replace a canonical `session_agents` with the pinned pre-CP-068 definition, restoring
 * the dependent view and the three indexes. Assumes the surrounding schema already exists.
 */
export function substituteHistoricalSessionAgents(db: Database): void {
  // The dependent view must go first — DROP TABLE would leave it dangling, and
  // ALTER/CREATE re-parses schema objects.
  db.exec('DROP VIEW IF EXISTS agent_task_affinity');
  // Dropping the table also drops its three indexes; both are recreated below.
  db.exec('DROP TABLE IF EXISTS session_agents');
  db.exec(CP068_OLD_SESSION_AGENTS_DDL);
  db.exec(SESSION_AGENTS_VIEW_DDL);
  for (const ddl of SESSION_AGENTS_INDEX_DDL) db.exec(ddl);
}

/**
 * Drop-in replacement for `applySchema(db)` in fixtures that must seed the retired
 * `agent_role='principal-partner'` value: applies the full current schema, then swaps in
 * the pinned pre-CP-068 `session_agents`.
 */
export function applyPreCp068Schema(db: Database): void {
  applySchema(db);
  substituteHistoricalSessionAgents(db);
}
