/**
 * Module 4 — Retrieval Feedback (§5.1, §7.4)
 * sams_rate_retrieval — state-manager only, holistic 0-1.0 useful_score
 *
 * ⚠ Utility tiers: high ≥0.7 (+0.1 SS), moderate ≥0.4 (+0.05 SS), marginal ≥0.1 (+0.0 SS)
 * ⚠ access_utility_sum += useful_score (raw, not tiered) — for useful_score ≥ 0.1
 * ⚠ storage_strength capped at STORAGE_STRENGTH_CAP (5.0)
 * ⚠ negative_feedback_count incremented when useful_score < NEGATIVE_FEEDBACK_THRESHOLD (0.1)
 * ⚠ CP-041: Marginal ratings [0.1, 0.4) — AUS + access metrics only, NO RS timing refresh
 * ⚠ CP-041: Ratings ≥ MARGINAL_THRESHOLD (0.4) — full RS timing, spacing, co-activation updates
 * ⚠ avg_session_gap rolling average with intra-session guard (HM-03-008)
 * ⚠ Co-activation pairs updated for entries rated ≥ MARGINAL_THRESHOLD in same session within 60s (§7.5.1)
 * ⚠ sams_rate_retrieval enum values must match DDL CHECK (HM-04-007)
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RateRetrievalInput, RateRetrievalOutput,
  SessionContext, RetrievalMode,
} from '../types.js';
import { samsDebug } from '../core/debug.js';
import { admitDatabaseFrom, admitRemoteDatabase } from '../core/remote-admission.js';
import {
  STORAGE_STRENGTH_CAP,
  UTILITY_BOOSTS,
  NEGATIVE_FEEDBACK_THRESHOLD,
  NEGATIVE_DAMPENING_THRESHOLDS,
  NEGATIVE_DAMPENING_FACTORS,
  UTILITY_THRESHOLD,
  MARGINAL_THRESHOLD,
} from '../constants.js';
import { getDecayConfig } from '../plugin/config.js';
import type { SamsConfig } from '../plugin/config.js';
import { ValidationError } from '../errors.js';
import { resolveActiveStateEndpoint, requireEntryId } from './tools.js';
// CP-070 B-04: a rating is a semantic mutation boundary (utility, feedback, coactivation,
// counters), so its target must be an active row before ANY side effect.
import { isActiveEntryType } from '../types.js';
import { readSessionCounter } from '../core/session-clock.js';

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
  access_count: number;
  access_utility_sum: number;
  twu: number;
  twem: number;
  last_twu_session_index: number | null;
  storage_strength: number;
  negative_feedback_count: number;
  last_accessed_at: string | null;
  last_useful_accessed_at: string | null;
  last_useful_accessed_session_index: number | null;
  avg_session_gap: number | null;
  avg_useful_spacing_days: number | null;
}

/**
 * Rate retrieval utility — graduated 0-1.0 scoring (§5.1, §7.4).
 *
 * When useful_score ≥ 0.1 (useful retrieval):
 *   1. Increment access_utility_sum by useful_score
 *   2. Update last_useful_accessed_at
 *   3. Update session-based spacing (avg_session_gap with intra-session guard)
 *   4. Apply storage_strength boost per tier (high: +0.1, moderate: +0.05, marginal: +0.0)
 *   5. Write retrieval_feedback record
 *
 * When useful_score < 0.1 (explicitly useless):
 *   1. Do NOT increment access_utility_sum
 *   2. Increment negative_feedback_count
 *   3. Apply graduated dampening to storage_strength
 *   4. Write retrieval_feedback record
 *
 * When useful_score < NEGATIVE_FEEDBACK_THRESHOLD (0.1):
 *   Increment negative_feedback_count
 */
export function rateRetrieval(
  db: Database,
  input: RateRetrievalInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional local decay authority stays LAST.
): RateRetrievalOutput {
  return rateRetrievalCore(db, input, sessionContext, federationDb, config);
}

/** Undefined uses the caller clock; explicit null is an unknown target clock. */
function rateRetrievalCore(
  db: Database,
  input: RateRetrievalInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,
  config?: SamsConfig,
  ratingClock?: number | null,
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

  // Look up entry
  const entry = db.query<FeedbackEntryRow, [string]>(
    `SELECT id, entry_id, type, access_count, access_utility_sum, twu, twem, last_twu_session_index,
            storage_strength, negative_feedback_count, last_accessed_at, last_useful_accessed_at,
            last_useful_accessed_session_index, avg_session_gap, avg_useful_spacing_days
     FROM state_entries WHERE entry_id = ?`
  ).get(resolvedEntryId);

  if (!entry) {
    throw new ValidationError(`Entry not found: ${input.entry_id}`, 'entry_id');
  }

  // CP-070 B-04: core revalidation of the FINAL target row. This runs before decay/config work,
  // transaction start, utility/counter mutation, retrieval_feedback, coactivation, or backup
  // counters — and it is also the in-core revalidation for a federated rating that already passed
  // its remote read-only preflight.
  assertActiveRatingTarget(entry.type, input.entry_id);

  // CP-050: local rating uses the threaded in-memory config (DD-L3). The remote recursion
  // (rateRemoteRetrieval → rateRetrievalCore) passes no config, so a remote
  // rating reads the remote DB's snapshot → legacy project_meta → constants.
  const decayConfig = getDecayConfig(db, config);

  const storageStrengthBefore = entry.storage_strength;
  const accessUtilitySumBefore = entry.access_utility_sum;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const currentSessionIndex = ratingClock === undefined
    ? sessionContext?.session_index ?? null : ratingClock;

  let storageStrengthAfter = storageStrengthBefore;
  let accessUtilitySumAfter = accessUtilitySumBefore;
  let ratingZone: string;

  // CP-042: Track TWU/TWEM before/after
  const twuBefore = entry.twu;
  const twemBefore = entry.twem;
  let twuAfter = twuBefore;
  let twemAfter = twemBefore;
  let feedbackId = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
  if (input.useful_score >= UTILITY_THRESHOLD) {
    // ─── Useful retrieval path (≥0.1) ───
    // Step 1: Increment access_utility_sum by useful_score (raw, not tiered)
    accessUtilitySumAfter = accessUtilitySumBefore + input.useful_score;

    // CP-042: Decay existing TWU/TWEM to current session before adding new rating
    // Session index fallback: if unavailable, use entry's last_twu_session_index (deltaS=0)
    const effectiveSessionIndex = currentSessionIndex ?? entry.last_twu_session_index;
    const deltaS = effectiveSessionIndex !== null
      ? Math.max(0, effectiveSessionIndex - (entry.last_twu_session_index ?? effectiveSessionIndex))
      : 0;
    const decayedTwu = entry.twu * Math.exp(-decayConfig.utility_decay_rate * deltaS);
    const decayedTwem = entry.twem * Math.exp(-decayConfig.stability_decay_rate * deltaS);
    twuAfter = decayedTwu + input.useful_score;
    twemAfter = decayedTwem + 1.0;

    // Step 4: Apply storage_strength boost per utility tier
    if (input.useful_score >= UTILITY_BOOSTS.high.threshold) {
      storageStrengthAfter = Math.min(STORAGE_STRENGTH_CAP, storageStrengthBefore + UTILITY_BOOSTS.high.increment);
      ratingZone = 'high_utility';
    } else if (input.useful_score >= UTILITY_BOOSTS.moderate.threshold) {
      storageStrengthAfter = Math.min(STORAGE_STRENGTH_CAP, storageStrengthBefore + UTILITY_BOOSTS.moderate.increment);
      ratingZone = 'moderate_utility';
    } else {
      // Marginal (≥0.1 but <0.4) — no storage_strength change
      ratingZone = 'marginal_utility';
    }

    // Step 2+3: Update utility metrics and session spacing
    // CP-041: Base updates apply to ALL useful ratings (≥0.1)
    // CP-042: TWU/TWEM update applies to ALL useful ratings (before marginal split)
    const updateParts: string[] = [
      'access_utility_sum = ?',
      'twu = ?',
      'twem = ?',
      'last_twu_session_index = ?',
      'storage_strength = ?',
      'access_count = access_count + 1',
      'last_accessed_at = ?',
    ];
    const updateParams: (string | number | null)[] = [
      accessUtilitySumAfter,
      twuAfter,
      twemAfter,
      currentSessionIndex ?? entry.last_twu_session_index ?? 1,
      storageStrengthAfter,
      now,
    ];

    // CP-041: Timing/spacing updates only for ratings >= MARGINAL_THRESHOLD (0.4)
    // Marginal ratings (0.1-0.39) contribute to access_utility_sum but do NOT
    // refresh RS timing (last_useful_accessed_at, session_index, spacing)
    if (input.useful_score >= MARGINAL_THRESHOLD) {
      updateParts.push('last_useful_accessed_at = ?');
      updateParams.push(now);

      // Session-based spacing update with intra-session guard (§7.4, HM-03-008)
      if (currentSessionIndex !== null) {
        if (entry.last_useful_accessed_session_index === null) {
          // First useful access — set session index, no gap yet
          updateParts.push('last_useful_accessed_session_index = ?');
          updateParams.push(currentSessionIndex);
          // avg_session_gap stays NULL (first access)
        } else if (currentSessionIndex > entry.last_useful_accessed_session_index) {
          // Different session — update spacing
          const sessionGap = currentSessionIndex - entry.last_useful_accessed_session_index;

          // Rolling average: avg = ((n-1) × avg + gap) / n
          // n = approximate number of prior useful accesses (use access_utility_sum as proxy)
          const n = Math.max(1, Math.round(accessUtilitySumBefore));
          const newAvg = entry.avg_session_gap !== null
            ? ((n - 1) * entry.avg_session_gap + sessionGap) / n
            : sessionGap;

          updateParts.push('avg_session_gap = ?');
          updateParams.push(newAvg);
          updateParts.push('last_useful_accessed_session_index = ?');
          updateParams.push(currentSessionIndex);
        }
        // ELSE: same session as last useful access — update access_utility_sum but NOT spacing
      }

      // CP-030.06: Calendar-day spacing update (avg_useful_spacing_days)
      if (entry.last_useful_accessed_at !== null) {
        const calendarDayGap = (Date.now() - new Date(entry.last_useful_accessed_at).getTime()) / 86_400_000;
        const n = Math.max(1, Math.round(accessUtilitySumBefore));
        const newSpacing = entry.avg_useful_spacing_days !== null
          ? ((n - 1) * entry.avg_useful_spacing_days + calendarDayGap) / n
          : calendarDayGap;
        updateParts.push('avg_useful_spacing_days = ?');
        updateParams.push(newSpacing);
      }
    }

    db.query<null, (string | number | null)[]>(
      `UPDATE state_entries SET ${updateParts.join(', ')} WHERE id = ?`
    ).run(...updateParams, entry.id);

  } else {
    // ─── Explicitly useless path (<0.1) ───
    ratingZone = 'negative';

    // Step 2: Increment negative_feedback_count
    const newNegCount = entry.negative_feedback_count + 1;

    // Step 3: Apply graduated dampening to storage_strength
    let dampeningFactor: number;
    if (newNegCount < NEGATIVE_DAMPENING_THRESHOLDS[0]) {
      dampeningFactor = NEGATIVE_DAMPENING_FACTORS[0]; // 0.80
    } else if (newNegCount < NEGATIVE_DAMPENING_THRESHOLDS[1]) {
      dampeningFactor = NEGATIVE_DAMPENING_FACTORS[1]; // 0.70
    } else {
      dampeningFactor = NEGATIVE_DAMPENING_FACTORS[2]; // 0.60
    }
    storageStrengthAfter = storageStrengthBefore * dampeningFactor;

    db.query<null, [number, number, string, number]>(
      `UPDATE state_entries SET
         negative_feedback_count = ?,
         storage_strength = ?,
         access_count = access_count + 1,
         last_accessed_at = ?
       WHERE id = ?`
    ).run(newNegCount, storageStrengthAfter, now, entry.id);
  }

  // Step 5: Write retrieval_feedback record (§3.19)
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
    storage_strength_before: storageStrengthBefore,
    storage_strength_after: storageStrengthAfter,
    access_utility_sum_before: accessUtilitySumBefore,
    access_utility_sum_after: accessUtilitySumAfter,
    twu_before: twuBefore,
    twu_after: twuAfter,
    twem_before: twemBefore,
    twem_after: twemAfter,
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
    preflightDb = new Database(dbPath, { readonly: true });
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
    remoteDb = new Database(dbPath);
  } catch (err) {
    throw new ValidationError(
      `Failed to open remote project database (${projectRow.name}): ${err instanceof Error ? err.message : String(err)}`,
      'entry_id',
    );
  }
  try {
    remoteDb.exec('PRAGMA busy_timeout = 2000');
    remoteDb.exec('PRAGMA journal_mode = WAL');
    // Target clock is independent of attribution/context; omit local decay config
    // and federation routing, preserving the CP-050 remote-authority boundary.
    return rateRetrievalCore(remoteDb, { ...input, entry_id: canonicalEntryId }, sessionContext,
      null, undefined, readSessionCounter(remoteDb));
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
