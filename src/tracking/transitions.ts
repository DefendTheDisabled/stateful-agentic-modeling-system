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
 * Record transitions for a sams_get_state request.
 *
 * Uses a two-pass approach to handle both local and cross-project entries:
 *
 * 1. Filter returned entries to only successful retrievals (no error field).
 * 2. Build returnedSet from successful entries' canonical entry_id values.
 * 3. First pass: iterate resolved requested IDs in request order, recording
 *    transitions for locally-resolved matches. This preserves agent intent
 *    ordering for local entries.
 * 4. Second pass: iterate successful returned entries, recording any that
 *    weren't matched in pass 1. This catches remote entries whose canonical
 *    IDs (e.g., "{remote-uuid}:42") didn't match the local resolution of
 *    name-prefixed IDs (e.g., "opencode-pr:42").
 * 5. Track recorded canonical IDs to prevent duplicate transitions between passes.
 *
 * Known limitation: mixed local+remote requests where a remote entry precedes a
 * local entry in request order (e.g., ["opencode-pr:42", "state-model:1"]) will
 * record the local first (pass 1) then remote (pass 2), inverting the intended
 * transition direction. Fixing requires federation-aware ID resolution. Rare in
 * practice — most multi-entry requests target a single project.
 *
 * Non-fatal: any error is caught and logged. Transition tracking
 * failure MUST NOT break retrieval.
 *
 * @param db              Write database connection
 * @param sessionId       Session identifier
 * @param requestedIds    Entry IDs as requested by the agent (may be name-prefixed)
 * @param returnedEntries Entries returned by getState (may include error objects)
 */
export function recordTransitionsForGetState(
  db: Database,
  sessionId: string,
  requestedIds: string[],
  returnedEntries: Array<{ entry_id: string; error?: string; [key: string]: unknown }>,
): void {
  if (!sessionId || !requestedIds.length || !returnedEntries.length) return;

  try {
    // Step 1: Filter to successful entries only (no error field)
    const successfulEntries = returnedEntries.filter(e => !('error' in e));
    if (successfulEntries.length === 0) return;

    // Step 2: Build set of canonical entry_ids from successful returns
    const returnedSet = new Set(successfulEntries.map(e => e.entry_id));

    // Step 3: Resolve requested IDs locally (catches local name-prefixed IDs)
    const resolvedIds = resolveEntryIds(db, requestedIds);

    // Track which canonical IDs have been recorded to prevent duplicates
    const recordedIds = new Set<string>();

    // Step 4: First pass — iterate resolved requested IDs in request order.
    // Records transitions for locally-resolved matches, preserving agent intent ordering.
    for (const eid of resolvedIds) {
      if (returnedSet.has(eid) && !recordedIds.has(eid)) {
        recordTransition(db, sessionId, eid);
        recordedIds.add(eid);
      }
    }

    // Step 5: Second pass — iterate successful returned entries.
    // Catches remote entries whose canonical IDs didn't match local resolution
    // (e.g., name-prefixed "opencode-pr:42" resolved locally as-is but returned
    // with canonical UUID-prefixed entry_id "{remote-uuid}:42").
    for (const entry of successfulEntries) {
      if (!recordedIds.has(entry.entry_id)) {
        recordTransition(db, sessionId, entry.entry_id);
        recordedIds.add(entry.entry_id);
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
