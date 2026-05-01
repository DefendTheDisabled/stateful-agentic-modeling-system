/**
 * CP-044 — Transition Tracking (§3.13)
 *
 * Records sequential state access patterns within sessions.
 * Tracks agent-directed access via `sams_get_state` only.
 * Does NOT track `sams_search`, Mode 1 injection, or Mode 2 activation.
 *
 * In-memory map: session_id → last_accessed_entry_id.
 * On each access, if a previous entry exists for that session and differs
 * from the current entry, INSERT OR UPDATE the transition_counts row.
 *
 * ⚠ Uses entry_id (string, e.g., "ce0182a2...:42"), NOT integer id
 * ⚠ DDL column names: `count`, `last_seen_at` (NOT transition_count/last_transition_at)
 * ⚠ PRIMARY KEY is (from_entry_id, to_entry_id) — ON CONFLICT DO UPDATE
 */

import { Database } from 'bun:sqlite';
import { resolveEntryIds } from '../read/tools.js';
import { samsDebug } from '../core/debug.js';

// ─── In-Memory Session Access Map ────────────────────────────

/** session_id → last accessed entry_id for that session */
const sessionAccessMap = new Map<string, string>();

// ─── Core Functions ──────────────────────────────────────────

/**
 * Record a transition from the previous entry to the current entry
 * for the given session. If no previous entry exists (first access),
 * only updates the map. Self-transitions (same entry twice) are skipped.
 *
 * @param db        Write database connection
 * @param sessionId Session identifier
 * @param entryId   Current entry_id (string, UUID-prefixed)
 */
export function recordTransition(
  db: Database,
  sessionId: string,
  entryId: string,
): void {
  const previousEntryId = sessionAccessMap.get(sessionId);

  if (previousEntryId && previousEntryId !== entryId) {
    db.run(`
      INSERT INTO transition_counts (from_entry_id, to_entry_id, count, last_seen_at)
      VALUES (?, ?, 1, datetime('now'))
      ON CONFLICT(from_entry_id, to_entry_id) DO UPDATE SET
        count = count + 1,
        last_seen_at = datetime('now')
    `, [previousEntryId, entryId]);
  }

  sessionAccessMap.set(sessionId, entryId);
}

/**
 * Clear transition tracking state for a session.
 * Called on session inactivity detection and plugin shutdown.
 * The map is ephemeral — loss on restart is acceptable.
 */
export function clearSession(sessionId: string): void {
  sessionAccessMap.delete(sessionId);
}

/**
 * Clear all session tracking state. Used in tests.
 */
export function clearAllSessions(): void {
  sessionAccessMap.clear();
}

// ─── Convenience: Wire Into sams_get_state ───────────────────

/**
 * Record transitions for a sams_get_state request in input order.
 *
 * Resolves the requested IDs to canonical form, then iterates in
 * request order and records transitions only for entries that were
 * actually returned by getState. This ensures:
 *   - Transitions follow agent intent (request order), not SQL order
 *   - Non-existent entries are skipped
 *   - Cross-project entries with UUID-prefixed IDs are tracked locally
 *   - NOTE: Name-prefixed cross-project IDs (e.g., "opencode-pr:42") silently
 *     fail resolution — resolveEntryIds only checks local DB. Phase 2 fix needed
 *     for federation-aware resolution.
 *
 * Non-fatal: any error is caught and logged. Transition tracking
 * failure MUST NOT break retrieval.
 *
 * @param db              Write database connection
 * @param sessionId       Session identifier
 * @param requestedIds    Entry IDs as requested by the agent (may be name-prefixed)
 * @param returnedEntries Entries actually returned by getState (canonical entry_id)
 */
export function recordTransitionsForGetState(
  db: Database,
  sessionId: string,
  requestedIds: string[],
  returnedEntries: Array<{ entry_id: string }>,
): void {
  if (!sessionId || !requestedIds.length || !returnedEntries.length) return;

  try {
    const returnedSet = new Set(returnedEntries.map(e => e.entry_id));
    const resolvedIds = resolveEntryIds(db, requestedIds);

    for (const eid of resolvedIds) {
      if (returnedSet.has(eid)) {
        recordTransition(db, sessionId, eid);
      }
    }
  } catch (err) {
    // Non-fatal — transition tracking MUST NOT break retrieval
    samsDebug.warn('tracking', 'recordTransitionsForGetState failed', {
      error: err instanceof Error ? err.message : String(err),
      sessionId,
      requestedCount: requestedIds.length,
    });
  }
}
