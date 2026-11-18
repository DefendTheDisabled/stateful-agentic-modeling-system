/**
 * Module 4 — Retrieval Feedback (§5.1, §7.4)
 * sams_rate_retrieval — state-manager only, holistic 0-1.0 useful_score
 *
 * CP-stm-090 B-N1/B-L1: a rating is usefulness data (state-model:1337). Recording one writes a
 * retrieval_feedback row and, for ≥ MARGINAL_THRESHOLD (0.4), co-activation pairs; it updates no
 * state_entries column. The legacy storage-strength tiers, access/utility counters, TWU/TWEM,
 * retrieval-strength anchors and negative_feedback_count are no longer written (older builds may
 * still write them); there is no negative category.
 * ⚠ rating_zone: high_utility ≥0.7, moderate_utility ≥0.4, marginal_utility ≥0.1, low_utility below
 * ⚠ Co-activation pairs updated for entries rated ≥ MARGINAL_THRESHOLD in same session within 60s (§7.5.1)
 * ⚠ sams_rate_retrieval enum values must match DDL CHECK (HM-04-007)
 */

import { Database } from 'bun:sqlite';
import { watchStatements } from '../core/slow-statement.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RateRetrievalInput, RateRetrievalOutput,
  SessionContext,
} from '../types.js';
import { admitDatabaseFrom, admitRemoteDatabase } from '../core/remote-admission.js';
import { samsDebug } from '../core/debug.js';
import { UTILITY_THRESHOLD, MARGINAL_THRESHOLD } from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { ValidationError } from '../errors.js';
import { resolveActiveStateEndpoint, requireEntryId } from './tools.js';
// CP-070 B-04: a rating is a semantic mutation boundary (feedback, coactivation, backup
// counter), so its target must be an active row before ANY side effect.
import { isActiveEntryType } from '../types.js';

/** CP-stm-090 B-N1: the response's rating zone; it reports the band, nothing reads it. */
const HIGH_UTILITY_THRESHOLD = 0.7;

/** Reject a physically-retained inactive rating target before any side effect. */
function assertActiveRatingTarget(rawType: string, entryId: string): void {
  if (!isActiveEntryType(rawType)) {
    throw new ValidationError(
      `Entry ${entryId} is a retired (inactive) state entry and cannot be rated. `
        + `Governed \`sams_sql mode:'read'\` remains available to inspect it.`,
      'entry_id',
    );
  }
}

/** Row shape for entry lookup in feedback */
interface FeedbackEntryRow {
  id: number;
  entry_id: string;
  /** Raw DB-derived type — stays `string` until narrowed (CP-070 B-01). */
  type: string;
}

/**
 * Record one usefulness rating (§5.1; CP-stm-090 B-N1).
 *
 * Every score: validate, route, revalidate the active target, then in one transaction write the
 * retrieval_feedback row (§3.19), update co-activation pairs for a score ≥ MARGINAL_THRESHOLD (0.4)
 * and bump the backup change counter. No state_entries column changes. A score below 0.1 records
 * that the entry was used and misled or was wrong; it is ordinary usefulness data with no penalty.
 *
 * `config` is accepted for signature compatibility (CP-050 kept it last); no rating path reads it.
 */
export function rateRetrieval(
  db: Database,
  input: RateRetrievalInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional argument stays LAST; unused since CP-stm-090.
): RateRetrievalOutput {
  void config;
  return rateRetrievalCore(db, input, sessionContext, federationDb);
}

function rateRetrievalCore(
  db: Database,
  input: RateRetrievalInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,
): RateRetrievalOutput {
  // Validate input
  if (input.useful_score < 0 || input.useful_score > 1) {
    throw new ValidationError('useful_score must be between 0.0 and 1.0', 'useful_score');
  }

  // CP-070 B-04 remediation: federated rating uses the single exact active-endpoint resolver.
  // Canonicalize the target once, reject malformed
  // or id/name ambiguity, then route by exact project identity before any rating side effect.
  if (federationDb) {
    const endpoint = resolveActiveStateEndpoint(db, input.entry_id, federationDb);
    if (!endpoint) {
      throw new ValidationError(
        `Entry ${input.entry_id} is not a uniquely active state entry: it may be a retired (inactive) state entry, missing, malformed, unavailable, or ambiguous.`,
        'entry_id',
      );
    }
    if (endpoint.project_id !== null) {
      return rateRemoteRetrieval(
        db,
        input,
        endpoint.project_id,
        endpoint.entry_id,
        sessionContext,
        federationDb,
      );
    }
    input = { ...input, entry_id: endpoint.entry_id };
  }

  // Resolve name-prefixed entry ID to UUID-prefixed if needed (CP-028.07)
  const resolvedEntryId = requireEntryId(db, input.entry_id, 'entry_id');

  // Look up entry (CP-stm-090: identity and type only; no counter is read or written)
  const entry = db.query<FeedbackEntryRow, [string]>(
    'SELECT id, entry_id, type FROM state_entries WHERE entry_id = ?'
  ).get(resolvedEntryId);

  if (!entry) {
    throw new ValidationError(`Entry not found: ${input.entry_id}`, 'entry_id');
  }

  // CP-070 B-04: core revalidation of the FINAL target row. This runs before transaction start,
  // retrieval_feedback, coactivation, or backup counters — and it is also the in-core revalidation
  // for a federated rating that already passed its remote read-only preflight.
  assertActiveRatingTarget(entry.type, input.entry_id);

  // The rating time co-activation compares (same session, within 60 s; §7.5.1).
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const ratingZone = input.useful_score >= HIGH_UTILITY_THRESHOLD ? 'high_utility'
    : input.useful_score >= MARGINAL_THRESHOLD ? 'moderate_utility'
    : input.useful_score >= UTILITY_THRESHOLD ? 'marginal_utility'
    : 'low_utility';
  let feedbackId = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
  // Write the retrieval_feedback record (§3.19), unchanged by CP-stm-090
  const actorType = input.on_behalf_of_actor_type
    ? 'agent' // ACF roles map to 'agent' (HM-01-010)
    : (sessionContext ? 'agent' : 'system');
  const actorId = input.on_behalf_of_actor_id ?? sessionContext?.agent_name ?? 'unknown';
  const sessionId = input.on_behalf_of_session_id ?? sessionContext?.session_id ?? 'unknown';

  const feedbackRow = db.query<{ id: number }, [number, string, string, number, string | null, string, string | null]>(
    `INSERT INTO retrieval_feedback (
       state_entry_id, session_id, retrieval_mode, useful_score,
       feedback_reason, feedback_actor_type, feedback_actor_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     RETURNING id`
  ).get(
    entry.id,
    sessionId,
    input.retrieval_mode,
    input.useful_score,
    input.reason ?? null,
    actorType,
    actorId,
  );
  feedbackId = feedbackRow!.id;

  // Update co-activation pairs (§7.5.1) — find other entries rated useful in same session within 60s
  // CP-041: Only ratings >= MARGINAL_THRESHOLD update co-activation (marginal ≠ utility-confirmed)
  if (input.useful_score >= MARGINAL_THRESHOLD) {
    updateCoactivationPairs(db, entry.entry_id, sessionId, now);
  }

  // CP-027: Increment backup_change_counter for change detection
  db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

  db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    entry_id: input.entry_id,
    useful_score: input.useful_score,
    rating_zone: ratingZone,
    reason_logged: input.reason != null,
    feedback_id: feedbackId,
  };
}

/**
 * CP-029.06: Route rating to a remote project's sams.db.
 * Opens the remote DB writable, executes rateRetrieval there.
 * Best-effort — returns error on failure, not crash.
 */
function rateRemoteRetrieval(
  localDb: Database,
  input: RateRetrievalInput,
  projectId: string,
  canonicalEntryId: string,
  sessionContext: SessionContext | null | undefined,
  federationDb: Database,
): RateRetrievalOutput {
  const projectRows = federationDb.query<{ id: string; path: string; name: string; db_relative: string }, [string]>(
    'SELECT id, path, name, db_relative FROM projects WHERE id = ? AND active = 1'
  ).all(projectId);

  if (projectRows.length !== 1) {
    throw new ValidationError(`Remote project identity is unavailable or ambiguous: ${projectId}`, 'entry_id');
  }
  const projectRow = projectRows[0];

  const dbPath = join(projectRow.path, projectRow.db_relative);
  if (!existsSync(dbPath)) {
    throw new ValidationError(`Remote project database not found: ${projectRow.name}`, 'entry_id');
  }

  // CP-070 B-04: READ-ONLY preflight BEFORE any writable open or `PRAGMA journal_mode=WAL`.
  // An inactive or missing remote target must leave the remote database's journal mode, -wal/-shm
  // sidecars, tables, and counters completely unchanged. Core then revalidates the resolved row
  // after the writable open and before the transaction (see rateRetrieval).
  admitDatabaseFrom(federationDb, dbPath);
  admitRemoteDatabase(dbPath);
  let preflightDb: Database;
  try {
    preflightDb = watchStatements(new Database(dbPath, { readonly: true }), 'project-feedback-preflight');
  } catch (err) {
    throw new ValidationError(
      `Failed to open remote project database read-only (${projectRow.name}): ${err instanceof Error ? err.message : String(err)}`,
      'entry_id',
    );
  }
  try {
    preflightDb.exec('PRAGMA busy_timeout = 2000');
    const remoteTarget = preflightDb.query<{ entry_id: string; type: string }, [string]>(
      'SELECT entry_id, type FROM state_entries WHERE entry_id = ? LIMIT 1',
    ).get(canonicalEntryId);
    if (!remoteTarget) {
      throw new ValidationError(
        `Entry not found in project ${projectRow.name}: ${canonicalEntryId}`,
        'entry_id',
      );
    }
    assertActiveRatingTarget(remoteTarget.type, canonicalEntryId);
  } finally {
    try { preflightDb.close(); } catch { /* ignore close failure */ }
  }

  let remoteDb: Database;
  try {
    admitDatabaseFrom(federationDb, dbPath);
    remoteDb = watchStatements(new Database(dbPath), 'project-feedback-write');
  } catch (err) {
    throw new ValidationError(
      `Failed to open remote project database (${projectRow.name}): ${err instanceof Error ? err.message : String(err)}`,
      'entry_id',
    );
  }
  try {
    remoteDb.exec('PRAGMA busy_timeout = 2000');
    remoteDb.exec('PRAGMA journal_mode = WAL');
    // Omit federation routing, preserving the CP-050 remote-authority boundary. CP-stm-090: the
    // target-clock read went with the session coordinates it fed (no rating writes one now).
    return rateRetrievalCore(remoteDb, { ...input, entry_id: canonicalEntryId }, sessionContext, null);
  } finally {
    remoteDb.close();
  }
}

/**
 * Update co-activation pairs (§7.5.1).
 * Find all other entries with utility-confirmed ratings (≥ MARGINAL_THRESHOLD)
 * within temporal proximity (same session, rated within 60 seconds).
 * CP-041: Marginal ratings [0.1, 0.4) excluded from co-activation on both sides.
 */
function updateCoactivationPairs(
  db: Database,
  entryId: string,
  sessionId: string,
  ratedAt: string,
): void {
  try {
    // Find other entries rated useful in the same session, within 60 seconds
    // CP-070 B-04: select each related row's raw `entry_id,type` and runtime-filter inactive
    // candidates before any pair is created. An SQL active-set prefilter may optimize this, but
    // it cannot replace the narrowing below.
    const recentRatings = db.query<{ entry_id: string; type: string }, [string, number, string, number, string]>(
      `SELECT DISTINCT se.entry_id, se.type
       FROM retrieval_feedback rf
       JOIN state_entries se ON rf.state_entry_id = se.id
       WHERE rf.session_id = ?
         AND rf.useful_score >= ?
         AND ABS(julianday(rf.created_at) - julianday(?)) * 86400 <= ?
         AND se.entry_id != ?`
    ).all(sessionId, MARGINAL_THRESHOLD, ratedAt, 60, entryId);

    for (const other of recentRatings) {
      // Inactive coactivation candidates are skipped; active candidates still form pairs.
      if (!isActiveEntryType(other.type)) continue;
      // Canonical ordering: min(id1, id2) as a_entry_id, max(id1, id2) as b_entry_id
      const aId = entryId < other.entry_id ? entryId : other.entry_id;
      const bId = entryId < other.entry_id ? other.entry_id : entryId;

      db.query<null, [string, string]>(
        `INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count, last_coactivated_at)
         VALUES (?, ?, 1, datetime('now'))
         ON CONFLICT(a_entry_id, b_entry_id) DO UPDATE SET
           coactivation_count = coactivation_count + 1,
           last_coactivated_at = datetime('now')`
      ).run(aId, bId);
    }
  } catch (err) {
    // Co-activation is non-critical — don't fail the rating
    samsDebug.warn('feedback', 'Co-activation update error', { error: err instanceof Error ? err.message : String(err) });
  }
}
