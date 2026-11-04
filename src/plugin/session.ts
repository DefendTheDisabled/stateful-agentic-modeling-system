/**
 * Module 8 — Session Manager (§3.16)
 * Per-session context Map for parallel session support.
 *
 * ⚠ Parallel sessions — per-session context Map, NOT global singleton (HM-07-003)
 * ⚠ Session activity model — last_activity_at, not ended_at (HM-07-004)
 * ⚠ Orphan closure uses orphan-specific SQL, NOT resolve_session_boundary() (HM-07-005)
 * ⚠ session_counter in project_meta is source of truth for session_index (HM-01-008)
 */

import { Database } from 'bun:sqlite';
import type { SessionContext, SessionNode } from '../types.js';
import { SESSION_INACTIVITY_THRESHOLD_HOURS, DEFAULT_MAX_INJECTION_TOKENS } from '../constants.js';
import { samsDebug } from '../core/debug.js';

// ─── Row Types ───────────────────────────────────────────────

interface SessionCounterRow {
  value: number;
}

interface OrphanSessionRow {
  id: string;
}

interface MaxInjectedRow {
  max_injected: string | null;
}

/**
 * CP-stm-077: signals OpenCode reported for one session that the next messages.transform
 * must act on. Process-local; held whether or not a SessionContext exists yet.
 */
export interface PendingHostSignals {
  /** `experimental.session.compacting` fired: the next transform is the native summarizing request. */
  compactionRequest: boolean;
  /** `session.compacted` fired: fresh Mode 1 is due at the next ordinary transform. */
  compactionRefresh: boolean;
  /** `message.removed` / `message.part.removed` fired: saved history lost records; undo sync is due. */
  historyRemoval: boolean;
}

// ─── SessionManager ─────────────────────────────────────────

/** Manages in-memory session state for all active sessions (§3.16, HM-07-003) */
export class SessionManager {
  /** Per-session context map — supports parallel sessions (Decision 33) */
  private sessions = new Map<string, SessionContext>();

  /** Session tree for delegation chain tracking (§2.7) */
  private sessionTree = new Map<string, SessionNode>();

  /**
   * CP-stm-077: one process-local map from session ID to pending host signals. Written
   * synchronously by the plugin's event/compacting hooks (before any await), read by the
   * next transform for that session. Replaces the count/fingerprint detectors.
   */
  private pendingSignals = new Map<string, PendingHostSignals>();

  /**
   * CP-stm-078: per-session history generation (see `historyGeneration`). Never reset or deleted
   * in a process, so a value captured before an await can never compare equal after a signal.
   */
  private historyGenerations = new Map<string, number>();

  private signalsFor(sessionId: string): PendingHostSignals {
    let signals = this.pendingSignals.get(sessionId);
    if (!signals) {
      signals = { compactionRequest: false, compactionRefresh: false, historyRemoval: false };
      this.pendingSignals.set(sessionId, signals);
    }
    return signals;
  }

  private pruneSignals(sessionId: string): void {
    const signals = this.pendingSignals.get(sessionId);
    if (signals && !signals.compactionRequest && !signals.compactionRefresh && !signals.historyRemoval) {
      this.pendingSignals.delete(sessionId);
    }
  }

  /** `experimental.session.compacting`: the next transform for this session is the summary request. */
  markCompactionRequest(sessionId: string): void {
    this.signalsFor(sessionId).compactionRequest = true;
  }

  /**
   * `session.compacted`: native compaction completed. Fresh selection is due at the next
   * ordinary transform; a request marker left by a host that did not transform during the
   * summary is cleared so it cannot misclassify an ordinary request.
   */
  markCompactionCompleted(sessionId: string): void {
    const signals = this.signalsFor(sessionId);
    signals.compactionRefresh = true;
    signals.compactionRequest = false;
    this.advanceHistoryGeneration(sessionId);
  }

  /** `message.removed` / `message.part.removed`: removals coalesce into one pending sync. */
  markHistoryRemoval(sessionId: string): void {
    this.signalsFor(sessionId).historyRemoval = true;
    this.advanceHistoryGeneration(sessionId);
  }

  /**
   * CP-stm-078 §4.2/§4.5: a per-session count of host signals that change what stored history
   * holds (a removal or a completed native compaction), advanced when the signal is recorded — not
   * when a hook absorbs it. Work that awaits across a host call (a start selection, a writer store)
   * captures it first; a different value afterwards means its premise about stored history may be
   * stale, so the result is not installed or confirmed and the next read reconciles instead.
   */
  historyGeneration(sessionId: string): number {
    return this.historyGenerations.get(sessionId) ?? 0;
  }

  private advanceHistoryGeneration(sessionId: string): void {
    this.historyGenerations.set(sessionId, this.historyGeneration(sessionId) + 1);
  }

  /**
   * Take (read and clear) the summary-request marker. Called as soon as a transform knows
   * its session ID, before the exclusion and lifecycle gates, so a gated summary cannot
   * leave the marker armed for a later ordinary request.
   */
  takeCompactionRequest(sessionId: string): boolean {
    const signals = this.pendingSignals.get(sessionId);
    if (!signals?.compactionRequest) return false;
    signals.compactionRequest = false;
    this.pruneSignals(sessionId);
    return true;
  }

  /** Read the refresh/removal signals without consuming them. */
  peekPendingSignals(sessionId: string): { compactionRefresh: boolean; historyRemoval: boolean } {
    const signals = this.pendingSignals.get(sessionId);
    return {
      compactionRefresh: signals?.compactionRefresh ?? false,
      historyRemoval: signals?.historyRemoval ?? false,
    };
  }

  /** Consume the refresh and/or removal signals once a transform past the gates has acted on them. */
  consumePendingSignals(sessionId: string, which: { compactionRefresh?: boolean; historyRemoval?: boolean }): void {
    const signals = this.pendingSignals.get(sessionId);
    if (!signals) return;
    if (which.compactionRefresh) signals.compactionRefresh = false;
    if (which.historyRemoval) signals.historyRemoval = false;
    this.pruneSignals(sessionId);
  }

  // activityFlushCounter removed — now per-session (FIX-V9)

  /**
   * Get or create session context for a session_id.
   * If session exists, returns existing context.
   * If new, creates a new SessionContext, increments session_counter in DB,
   * and writes session record lazily on first SAMS operation.
   *
   * Per HM-07-002: messages.transform MUST be self-sufficient for session detection.
   * This method handles both event-sourced and messages.transform-sourced session creation.
   */
  getOrCreateSession(
    db: Database,
    sessionId: string,
    projectPath: string,
    agentName?: string,
  ): { context: SessionContext; isNew: boolean } {
    // Check if session already exists (parallel session support — HM-07-003)
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return { context: existing, isNew: false };
    }

    // CP-027 Rev 5.3: Check if session already exists in DB (resumed after restart)
    let existingInDb: { id: string; session_index: number | null; primary_agent: string | null } | null = null;
    try {
      existingInDb = db.query<{ id: string; session_index: number | null; primary_agent: string | null }, [string]>(
        'SELECT id, session_index, primary_agent FROM sessions WHERE id = ?'
      ).get(sessionId) ?? null;
    } catch {
      // Table may not exist on fresh install — treat as new session
    }
    const isResumed = !!existingInDb;

    // Only increment session_counter for genuinely new sessions
    let sessionIndex: number;
    if (isResumed) {
      // Reuse existing session_index from DB; backfill if NULL
      if (existingInDb!.session_index != null) {
        sessionIndex = existingInDb!.session_index;
      } else {
        sessionIndex = this.incrementSessionCounter(db);
        // Persist the backfilled session_index
        try {
          db.query('UPDATE sessions SET session_index = ? WHERE id = ? AND session_index IS NULL')
            .run(sessionIndex, sessionId);
        } catch { /* non-critical */ }
      }
    } else {
      sessionIndex = this.incrementSessionCounter(db);
    }

    const context: SessionContext = {
      session_id: sessionId,
      project_path: projectPath,
      session_index: sessionIndex,
      session_injected: false,
      agent_name: agentName ?? (isResumed ? existingInDb!.primary_agent ?? 'primary' : 'primary'),
      entries_created: 0,
      entries_modified: 0,
      entries_accessed: 0,
      queries_executed: 0,
      entries_loaded: 0,
      context_peak_pct: null,
      last_activity_at: new Date().toISOString().slice(0, 19),
      recent_term_windows: new Map(),
      recentTurns: [],
      last_critical_check_at: null,
      message_count: 0,
      activityFlushCount: 0,
      isResumed,
      cachedInjectionMarkdown: null,
      samsLifecycleAdopted: undefined,
      samsSessionStartupCompleted: false,
      // A resumed process has no ephemeral payload cache, so its durable
      // still_in_context rows must be cleared before the first adopted Mode 1.
      samsAwarenessResetCompleted: !isResumed,
    };

    this.sessions.set(sessionId, context);

    // Write session record to DB (§3.16 step 3) — INSERT OR IGNORE is a no-op for resumed sessions
    this.writeSessionRecord(db, context);

    // CP-027 Rev 5.3: For resumed sessions, immediately update last_activity_at
    // to prevent incorrect orphan closure on quick re-crash
    if (isResumed) {
      try {
        db.query('UPDATE sessions SET last_activity_at = datetime("now") WHERE id = ?')
          .run(sessionId);
      } catch { /* non-critical */ }
    }

    samsDebug.info('session', isResumed ? 'Session resumed' : 'Session created', { sessionId, sessionIndex, isResumed, source: agentName ? 'event' : 'messages.transform' });

    return { context, isNew: !isResumed };
  }

  /**
   * Atomically read+increment session_counter in project_meta (HM-01-008).
   * Uses UPDATE ... RETURNING for atomic operation.
   */
  private incrementSessionCounter(db: Database): number {
    const row = db.query<SessionCounterRow, []>(
      `UPDATE project_meta
       SET value = CAST(value AS INTEGER) + 1,
           modified_at = datetime('now')
       WHERE key = 'session_counter'
       RETURNING CAST(value AS INTEGER) as value`
    ).get();

    if (!row) {
      // session_counter missing — initialize it
      db.query(
        `INSERT OR REPLACE INTO project_meta (key, value, modified_at)
         VALUES ('session_counter', '1', datetime('now'))`
      ).run();
      return 1;
    }

    return row.value;
  }

  /**
   * Write session record to the sessions table (§3.16 step 3).
   * Uses INSERT OR IGNORE for idempotency.
   * Includes primary_agent (from context) and injection_budget (from constants).
   */
  private writeSessionRecord(db: Database, context: SessionContext): void {
    db.query(
      `INSERT OR IGNORE INTO sessions (
        id, started_at, last_activity_at, session_index, primary_agent, injection_budget
      ) VALUES (?, datetime('now'), datetime('now'), ?, ?, ?)`
    ).run(
      context.session_id,
      context.session_index,
      context.agent_name ?? null,
      DEFAULT_MAX_INJECTION_TOKENS,
    );
  }

  /**
   * Resolve session boundary for delta computation (§6.5).
   * Returns the last_activity_at for the given session.
   */
  resolveSessionBoundary(db: Database, sessionId: string): string | null {
    const row = db.query<{ last_activity_at: string | null }, [string]>(
      `SELECT last_activity_at FROM sessions WHERE id = ?`
    ).get(sessionId);
    return row?.last_activity_at ?? null;
  }

  /**
   * Update session activity timestamp (§3.16 — activity tracking).
   * When db is provided, periodically flushes last_activity_at to the database
   * every 10th call to keep DB timestamps fresh for orphan detection.
   */
  updateLastActivity(sessionId: string, db?: Database): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.last_activity_at = new Date().toISOString().slice(0, 19);

      // Periodic DB flush every 10 updates, per-session counter (FIX-V9)
      if (db) {
        session.activityFlushCount = (session.activityFlushCount ?? 0) + 1;
        if (session.activityFlushCount % 10 === 0) {
          this.flushActivity(db, sessionId);
        }
      }
    }
  }

  /**
   * Flush last_activity_at to the database for a session.
   * Called periodically during counter flushes and on shutdown.
   */
  flushActivity(db: Database, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    db.query(
      `UPDATE sessions SET last_activity_at = ? WHERE id = ?`
    ).run(session.last_activity_at, sessionId);
  }

  /**
   * Add a delegation relationship to the session tree (§2.7 Session Tree Detection).
   * Called from tool.execute.after hook when a Task tool completes.
   * CP-027: Optional db parameter writes parent_session_id to sessions table.
   */
  addToSessionTree(
    callerSessionId: string,
    childSessionId: string,
    agentName: string,
    model: string,
    db?: Database,
  ): void {
    // Create/update child node.
    // CP-051 C2.3: non-clobbering. The child node may already exist — seeded as 'unknown'
    // by session.created, or already labeled with the REAL agent name by
    // setResolvedAgentName at the child's first messages.transform. Do NOT overwrite a
    // real agentName/model with the 'unknown' placeholder, and preserve a non-empty
    // children array (the child may already have spawned grandchildren). This decouples
    // Change 2's identity from the async session.created ↔ tool.execute.after ordering.
    const existingChild = this.sessionTree.get(childSessionId);
    const childNode: SessionNode = {
      sessionId: childSessionId,
      parentSessionId: callerSessionId,
      agentName: existingChild && existingChild.agentName !== 'unknown' ? existingChild.agentName : agentName,
      model: existingChild && existingChild.model !== 'unknown' ? existingChild.model : model,
      children: existingChild && existingChild.children.length > 0 ? existingChild.children : [],
    };
    this.sessionTree.set(childSessionId, childNode);

    // Update parent's children list
    const parentNode = this.sessionTree.get(callerSessionId);
    if (parentNode) {
      if (!parentNode.children.includes(childSessionId)) {
        parentNode.children.push(childSessionId);
      }
    } else {
      // Parent not yet in tree — create a placeholder
      this.sessionTree.set(callerSessionId, {
        sessionId: callerSessionId,
        parentSessionId: null,
        agentName: 'unknown',
        model: 'unknown',
        children: [childSessionId],
      });
    }

    // CP-027: Persist parent_session_id to sessions table for the child session
    if (db) {
      try {
        db.query(
          'UPDATE sessions SET parent_session_id = ? WHERE id = ?'
        ).run(callerSessionId, childSessionId);
      } catch (err) {
        // Non-critical — session row may not exist yet
        samsDebug.debug('session', 'parent_session_id persist failed (non-critical)', {
          error: err instanceof Error ? err.message : String(err), callerSessionId, childSessionId,
        });
      }
    }

    // Write delegation_event to DB if possible
    // Plugin auto-creates rows from hook data (HM-08-004)
    // Note: delegation_events table write deferred to index.ts which has db access
  }

  /**
   * Close orphan sessions whose last_activity_at exceeds inactivity threshold.
   * Uses orphan-specific SQL, NOT resolve_session_boundary() (HM-07-005).
   *
   * Per §3.16: Sessions with last_activity_at older than SESSION_INACTIVITY_THRESHOLD
   * are considered inactive. Sets ended_at based on per-session evidence.
   */
  closeOrphanSessions(db: Database): number {
    const thresholdHours = SESSION_INACTIVITY_THRESHOLD_HOURS;

    // Find orphan sessions: no ended_at AND last_activity_at older than threshold.
    // last_activity_at is stored in two forms: ISO 'T' from updateLastActivity/flushActivity and
    // space form from datetime('now'). datetime() normalizes both before comparing; a raw text
    // comparison sorts a same-date 'T' value after the space-form threshold, so the session was
    // never old enough until the threshold reached the next UTC date (state-model:1968).
    const orphans = db.query<OrphanSessionRow, [number]>(
      `SELECT id FROM sessions
       WHERE ended_at IS NULL
       AND datetime(last_activity_at) < datetime('now', '-' || ? || ' hours')`
    ).all(thresholdHours);

    if (orphans.length === 0) return 0;

    // Close each orphan with per-session evidence (HM-07-005)
    // Use MAX(injected_at) from injection_log as the best estimate of last activity,
    // falling back to started_at + 1 hour
    for (const orphan of orphans) {
      const maxRow = db.query<MaxInjectedRow, [string]>(
        `SELECT MAX(injected_at) as max_injected
         FROM injection_log WHERE session_id = ?`
      ).get(orphan.id);

      if (maxRow?.max_injected) {
        db.query(
          `UPDATE sessions SET ended_at = ? WHERE id = ?`
        ).run(maxRow.max_injected, orphan.id);
      } else {
        db.query(
          `UPDATE sessions SET ended_at = datetime(started_at, '+1 hour') WHERE id = ?`
        ).run(orphan.id);
      }

      // Remove from in-memory maps
      this.sessions.delete(orphan.id);
      this.pendingSignals.delete(orphan.id); // CP-stm-077
    }

    return orphans.length;
  }

  /**
   * Update the agent name for an existing session (FIX-V4).
   * Called from tool.execute.after when agent identity becomes available.
   * Also updates the sessions table in DB if a name was previously unknown.
   */
  updateAgentName(sessionId: string, name: string, db?: Database): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.agent_name = name;
      if (db) {
        try {
          db.query(
            `UPDATE sessions SET primary_agent = ? WHERE id = ? AND (primary_agent IS NULL OR primary_agent = 'primary')`,
          ).run(name, sessionId);
        } catch {
          // Non-critical — agent name is informational
        }
      }
    }
  }

  /**
   * CP-051 C2.2: Resolve a session's real agent identity at injection time and propagate
   * it to all three locations consistently. Called from MessageHandler.handleTransform for
   * EVERY identified agent (including excluded ones — so e.g. an Associate-Fresh session's
   * sessions.primary_agent is correctly labeled 'associate-fresh', not the 'primary' default).
   *
   * Superset of updateAgentName (which is kept untouched for its tool.execute.after callers):
   *   (1) in-memory SessionContext.agent_name (if context exists),
   *   (2) sessions.primary_agent in DB under the SAME guard as updateAgentName
   *       (only overwrite NULL or the 'primary' default — first real name wins, idempotent),
   *   (3) the in-memory session-tree node's agentName, PRESERVING parentSessionId / children /
   *       model. If no tree node exists yet, do NOT create a parentless node (Opus SHOULD-FIX-2)
   *       — the ordering-independent system.transform fallback (C3.2 getLatestUserAgent) covers
   *       the same-turn case.
   *
   * Idempotent; safe before or after addToSessionTree (which is non-clobbering, C2.3).
   */
  setResolvedAgentName(sessionId: string, name: string, db?: Database): void {
    // (1) in-memory context
    const session = this.sessions.get(sessionId);
    if (session) {
      session.agent_name = name;
    }

    // (2) DB sessions.primary_agent — guarded (do not clobber an already-resolved real name)
    if (db) {
      try {
        db.query(
          `UPDATE sessions SET primary_agent = ? WHERE id = ? AND (primary_agent IS NULL OR primary_agent = 'primary')`,
        ).run(name, sessionId);
      } catch {
        // Non-critical — sessions row may not exist yet
      }
    }

    // (3) tree node — label in place, preserving structural fields; never create a parentless node
    const node = this.sessionTree.get(sessionId);
    if (node) {
      node.agentName = name;
    }
  }

  /**
   * CP-051 C1.4: Determine whether a session is a subagent (delegated) session.
   * True when the in-memory tree node has a non-null parentSessionId; otherwise falls back
   * to the persisted sessions.parent_session_id (robust against the async
   * session.created ↔ messages.transform ordering). False when neither indicates a parent.
   */
  isSubagentSession(sessionId: string, db?: Database): boolean {
    const node = this.sessionTree.get(sessionId);
    if (node && node.parentSessionId != null) {
      return true;
    }
    if (db) {
      try {
        const row = db.query<{ parent_session_id: string | null }, [string]>(
          'SELECT parent_session_id FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row?.parent_session_id != null;
      } catch (err) {
        // sessions table unavailable — fall through to false. This is a DD-2-relevant flip to
        // fail-OPEN (an unidentified subagent would be treated as primary), so it must be visible.
        samsDebug.warn('session', 'isSubagentSession DB fallback failed (treating as non-subagent)', {
          sessionId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return false;
  }

  /** Get session context by ID — returns undefined if not in memory */
  getSession(sessionId: string): SessionContext | undefined {
    return this.sessions.get(sessionId);
  }

  /** Check if a session exists in the map */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Get all active sessions (for shutdown flushing) */
  getAllSessions(): Map<string, SessionContext> {
    return this.sessions;
  }

  /** Get the session tree */
  getSessionTree(): Map<string, SessionNode> {
    return this.sessionTree;
  }

  /** Build session_id_path by walking parent chain (§2.7) */
  buildSessionIdPath(sessionId: string): string {
    const parts: string[] = [];
    let currentId: string | null = sessionId;

    while (currentId) {
      parts.unshift(currentId);
      const node = this.sessionTree.get(currentId);
      currentId = node?.parentSessionId ?? null;
    }

    return parts.join('/');
  }

  /** Build delegation_path by walking parent chain (§2.7) */
  buildDelegationPath(sessionId: string): string {
    const parts: string[] = [];
    let currentId: string | null = sessionId;

    while (currentId) {
      const node = this.sessionTree.get(currentId);
      if (node) {
        parts.unshift(node.agentName);
      }
      currentId = node?.parentSessionId ?? null;
    }

    return parts.join('/');
  }

  /**
   * Set ended_at on all active sessions and flush counters (§2.7 Plugin Shutdown).
   * Called during graceful plugin shutdown.
   */
  shutdownSessions(db: Database): void {
    for (const [sessionId, context] of this.sessions) {
      // Flush activity
      this.flushActivity(db, sessionId);

      // Set ended_at = now (informational only, §3.16)
      db.query(
        `UPDATE sessions SET ended_at = datetime('now') WHERE id = ?`
      ).run(sessionId);
    }

    this.sessions.clear();
    this.pendingSignals.clear(); // CP-stm-077
  }
}
