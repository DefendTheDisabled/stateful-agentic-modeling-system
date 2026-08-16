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
import { resolveActiveStateEndpoint } from '../read/tools.js';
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
 * CP-070 B-04f — endpoint validation lives HERE, at the write function, so a direct caller
 * cannot bypass it by skipping `recordTransitionsForGetState`. Both the cached previous endpoint
 * and the current endpoint are resolved read-only through the exact local/federated resolver
 * immediately before any INSERT/UPDATE, because a successful current result does NOT revalidate a
 * predecessor cached from an earlier call — that row may have become inactive in between.
 *
 * Outcomes:
 *  - both uniquely active and different → write the transition;
 *  - previous invalid (missing/inactive/ambiguous/unavailable) but current active → write nothing
 *    and replace the cache anchor with current;
 *  - current invalid → write nothing and do NOT cache it.
 *
 * @param db           Write database connection
 * @param sessionId    Session identifier
 * @param entryId      Current entry_id (string, UUID-prefixed)
 * @param federationDb Federation registry for cross-project endpoint resolution
 */
export function recordTransition(
  db: Database,
  sessionId: string,
  entryId: string,
  federationDb?: Database | null,
): void {
  // An invalid current endpoint is never written and never becomes a cache anchor.
  const current = resolveActiveStateEndpoint(db, entryId, federationDb);
  if (!current) return;

  const previousEntryId = sessionAccessMap.get(sessionId);

  if (previousEntryId && previousEntryId !== current.entry_id) {
    // Revalidate the cached predecessor at write time, not at the time it was cached.
    const previous = resolveActiveStateEndpoint(db, previousEntryId, federationDb);
    if (previous && previous.entry_id !== current.entry_id) {
      db.run(`
        INSERT INTO transition_counts (from_entry_id, to_entry_id, count, last_seen_at)
        VALUES (?, ?, 1, datetime('now'))
        ON CONFLICT(from_entry_id, to_entry_id) DO UPDATE SET
          count = count + 1,
          last_seen_at = datetime('now')
      `, [previous.entry_id, current.entry_id]);
    }
    // An invalid predecessor writes nothing; the anchor still advances to the active current.
  }

  sessionAccessMap.set(sessionId, current.entry_id);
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
 * Canonical entry_id forms a requested ID may take among the returned entries (CP-070 B-04f).
 *
 * Ordered most-exact first: the ID as written, its local name→UUID resolution, and — when the
 * prefix names exactly one ACTIVE federation project — that project's canonical `{uuid}:{seq}`.
 * Registry ambiguity (zero or multiple active matches) contributes no federated candidate.
 */
function canonicalCandidatesForRequest(
  db: Database,
  requestedId: string,
  federationDb?: Database | null,
): string[] {
  const candidates = [requestedId];

  // Delegate to the single-homed exact resolver rather than re-deriving resolution here. This
  // keeps one definition of "canonical and active" and avoids the looser `resolveEntryIds`
  // rewrite, which would map a remote request onto a same-sequence local row.
  const endpoint = resolveActiveStateEndpoint(db, requestedId, federationDb);
  if (endpoint && !candidates.includes(endpoint.entry_id)) candidates.push(endpoint.entry_id);

  return candidates;
}

/**
 * Record transitions for a sams_get_state request.
 *
 * CP-070 B-04f replaced the former local-first two-pass ordering with request-order canonical
 * resolution:
 *
 * 1. Filter returned entries to successful retrievals (no error field).
 * 2. Build returnedSet from those entries' canonical entry_id values.
 * 3. Walk `requestedIds` in REQUEST ORDER, mapping each to its canonical form across the local
 *    database and the active federation registry, and record the ones that were returned.
 * 4. Then record any remaining successful returns in their returned order.
 * 5. Track recorded canonical IDs so no transition is written twice.
 *
 * This preserves active local→remote, remote→local, and remote→remote ordering. It replaces the
 * former "known limitation" in which a remote entry preceding a local entry in request order was
 * recorded second, inverting the intended direction. Endpoint activity itself is enforced in
 * `recordTransition`, which revalidates both endpoints immediately before any write.
 *
 * Non-fatal: any error is caught and logged. Transition tracking
 * failure MUST NOT break retrieval.
 *
 * @param db              Write database connection
 * @param sessionId       Session identifier
 * @param requestedIds    Entry IDs as requested by the agent (may be name-prefixed)
 * @param returnedEntries Entries returned by getState (may include error objects)
 * @param federationDb    Federation registry for cross-project endpoint resolution
 */
export function recordTransitionsForGetState(
  db: Database,
  sessionId: string,
  requestedIds: string[],
  returnedEntries: Array<{ entry_id: string; error?: string; [key: string]: unknown }>,
  federationDb?: Database | null,
): void {
  if (!sessionId || !requestedIds.length || !returnedEntries.length) return;

  try {
    // Step 1: Filter to successful entries only (no error field)
    const successfulEntries = returnedEntries.filter(e => !('error' in e));
    if (successfulEntries.length === 0) return;

    // Step 2: Build set of canonical entry_ids from successful returns
    const returnedSet = new Set(successfulEntries.map(e => e.entry_id));

    // Track which canonical IDs have been recorded to prevent duplicates
    const recordedIds = new Set<string>();

    // Step 3: Request order — map each requested ID to its canonical returned form.
    for (const requestedId of requestedIds) {
      const match = canonicalCandidatesForRequest(db, requestedId, federationDb)
        .find(candidate => returnedSet.has(candidate));
      if (match && !recordedIds.has(match)) {
        recordTransition(db, sessionId, match, federationDb);
        recordedIds.add(match);
      }
    }

    // Step 4: Any successful returns not matched above, in their returned order.
    for (const entry of successfulEntries) {
      if (!recordedIds.has(entry.entry_id)) {
        recordTransition(db, sessionId, entry.entry_id, federationDb);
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
