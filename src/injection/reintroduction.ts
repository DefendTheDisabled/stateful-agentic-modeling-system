/**
 * Module 5 — Reintroduction Tracking (§6.7)
 * Awareness-gated reintroduction using injection_log.
 *
 * ⚠ 20-turn still_in_context reset is REMOVED (HM-05-007)
 * ⚠ still_in_context managed by awareness gate, reset on compaction (HM-05-006)
 * ⚠ Reintroduction decisions based on content_hash comparison
 */

import type { Database } from 'bun:sqlite';

/** Reintroduction decision types (§6.7) */
export type ReintroductionDecision =
  | 'INJECT_FULL'
  | 'SKIP'
  | 'INJECT_REFERENCE'
  | 'INJECT_DELTA';

/** Result of reintroduction check */
export interface ReintroductionResult {
  decision: ReintroductionDecision;
  /** Prior injection info if entry was previously injected */
  priorContentHash: string | null;
  priorInjectedAt: string | null;
  stillInContext: boolean;
}

/** Row shape from injection_log query */
interface InjectionLogRow {
  content_hash: string | null;
  still_in_context: number;
  icm_transformation: string | null;
  injected_at: string;
}

/**
 * Check if an entry should be reintroduced based on awareness gate (§6.7).
 *
 * Queries injection_log for the most recent injection of this entry in this session.
 * Decision logic per §6.7 pseudocode:
 *   - No prior injection → INJECT_FULL
 *   - Hash matches + still_in_context → SKIP
 *   - Hash matches + NOT in_context → INJECT_REFERENCE
 *   - Hash differs (content updated) → INJECT_DELTA
 *
 * @param db Database connection
 * @param entryRowId Row ID (integer PK) of the state_entry
 * @param sessionId Current session identifier
 * @param currentHash SHA-256 hash of the entry's current normalized content
 */
export function checkReintroduction(
  db: Database,
  entryRowId: number,
  sessionId: string,
  currentHash: string,
): ReintroductionResult {
  const prior = db.query<InjectionLogRow, [string, number]>(`
    SELECT content_hash, still_in_context, icm_transformation, injected_at
    FROM injection_log
    WHERE session_id = ? AND state_entry_id = ?
    ORDER BY injected_at DESC LIMIT 1
  `).get(sessionId, entryRowId);

  // No prior injection in this session → full injection
  if (!prior) {
    return {
      decision: 'INJECT_FULL',
      priorContentHash: null,
      priorInjectedAt: null,
      stillInContext: false,
    };
  }

  // Hash comparison
  if (prior.content_hash === currentHash) {
    if (prior.still_in_context === 1) {
      // Same content, still in context → skip
      return {
        decision: 'SKIP',
        priorContentHash: prior.content_hash,
        priorInjectedAt: prior.injected_at,
        stillInContext: true,
      };
    } else {
      // Same content, but compacted out → reference
      return {
        decision: 'INJECT_REFERENCE',
        priorContentHash: prior.content_hash,
        priorInjectedAt: prior.injected_at,
        stillInContext: false,
      };
    }
  }

  // Hash differs → content has been updated since last injection
  return {
    decision: 'INJECT_DELTA',
    priorContentHash: prior.content_hash,
    priorInjectedAt: prior.injected_at,
    stillInContext: prior.still_in_context === 1,
  };
}

/**
 * Reset injection_log entries for post-compaction cleanup (§6.11.3, HM-05-006).
 *
 * When compaction occurs, all injection_log entries for the session
 * should have still_in_context set to 0, allowing re-injection.
 */
export function resetInjectionLogForCompaction(
  db: Database,
  sessionId: string,
): number {
  const result = db.query<{ changes: number }, [string]>(`
    UPDATE injection_log
    SET still_in_context = 0
    WHERE session_id = ?
  `).run(sessionId);

  // bun:sqlite .run() returns { changes: number }
  return (result as any)?.changes ?? 0;
}
