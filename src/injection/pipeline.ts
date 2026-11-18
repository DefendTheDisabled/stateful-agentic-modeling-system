/**
 * Module 5 — Injection Pipeline (§6.5)
 * Project/notification boundary → connected model → global representation → ranked index.
 * Returns JSON; the two host paths use the shared pure wrapper. Delivery is not use credit.
 */

import type { Database } from 'bun:sqlite';
import type {
  GetContextInput,
  GetContextOutput,
  InjectionEntry,
  CrossProjectNotification,
  EmbeddingProvider,
  SessionContext,
  StartCompositionContext,
} from '../types.js';
import { assertActiveEntryType } from '../types.js';
import {
  DEFAULT_MAX_INJECTION_TOKENS,
  INDEX_TOKEN_BUDGET,
} from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { computeContentHash } from './anti-feedback.js';
import { samsDebug } from '../core/debug.js';
import { composeSessionStart } from './snapshot.js';
import { observeStartFit, recordStartFit } from './start-fit.js';
import { withShortBusyWait } from '../core/short-busy.js';
import { ownFederationBinding } from '../core/federation.js';

// ─── Row Types from SQL Queries ────────────────────────────────

interface ProjectMetaRow {
  key: string;
  value: string;
}

interface NotificationRow {
  from_project_id: string;
  notification_type: string;
  content: string;
  created_at: string;
}

// ─── Main Pipeline ─────────────────────────────────────────────

/**
 * CP-stm-078 §4.2: a start selected for storage. Finally-full entries carry their raw revision
 * and notice key; rows remain pending/unheld until the stored notice is confirmed.
 */
export interface StartSelection {
  noticeKey: string;
}

/**
 * Assemble the CP-stm-085 session-start snapshot (§6.5).
 *
 * This is Contract A (public tool) — returns structured JSON.
 * No markdown wrapping, no <sams:state> markers.
 *
 * @param db Database connection (governed write or read)
 * @param params Internal Mode-1 context-assembly input parameters
 * @param embeddingProvider Optional query provider for the index's match head only
 * @param sessionContext Optional in-memory session context
 * @param start CP-stm-078: present when the selection is a stored start block
 */
export async function getContext(
  db: Database,
  params: GetContextInput,
  embeddingProvider?: EmbeddingProvider,
  sessionContext?: SessionContext,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional runtime-config authority
  start?: StartSelection,
  composition?: StartCompositionContext,
): Promise<GetContextOutput> {
  // CP-050: per-call params.max_tokens overrides; otherwise config; otherwise constant.
  const maxTokens = params.max_tokens ?? config?.injection_max_tokens ?? DEFAULT_MAX_INJECTION_TOKENS;
  const injectionStartMs = Date.now();
  const selectedAt = new Date(injectionStartMs).toISOString();

  samsDebug.info('injection', 'Injection pipeline started', { sessionId: params.session_id, maxTokens });

  // ─── Step 1: IDENTIFY PROJECT ─────────────────────────────
  const projectId = params.project_id ??
    sessionContext?.project_path ??
    resolveProjectId(db);
  const projectName = getProjectMeta(db, 'project_name') ?? projectId;
  const projectUuid = getProjectMeta(db, 'project_uuid') ?? projectId;

  // ─── Step 2: DETERMINE SESSION BOUNDARY ───────────────────
  const sessionBoundary = params.session_id
    ? resolveSessionBoundary(db, params.session_id)
    : null;

  // ─── Step 3: CHECK NOTIFICATIONS ──────────────────────────
  // Query unread cross-project notifications from federation.db (§6.5 Step 3).
  // If federation.db is unavailable: skip notifications silently.
  const notifications: CrossProjectNotification[] = [];
  if (federationDb) {
    try {
      const rows = federationDb.query<NotificationRow, [string]>(
        `SELECT from_project_id, notification_type, content, created_at
         FROM cross_project_notifications
         WHERE to_project_id = ? AND read = 0
         ORDER BY created_at ASC`,
      ).all(projectUuid);

      for (const row of rows) {
        // Resolve from_project_id UUID to human-readable name
        let fromProjectName = row.from_project_id;
        try {
          const nameRow = federationDb.query<{ name: string }, [string]>(
            'SELECT name FROM projects WHERE id = ?'
          ).get(row.from_project_id);
          if (nameRow) fromProjectName = nameRow.name;
        } catch {
          // Non-fatal — use raw ID as fallback
        }

        notifications.push({
          from_project: fromProjectName,
          type: row.notification_type as 'info' | 'action_required' | 'fyi',
          content: row.content,
          created_at: row.created_at,
        });
      }

      // Mark notifications as read. CP-stm-094 A6: the read-ACK is an own-ID effect; without a
      // confirmed own registration it is refused and the received notifications stay unread
      // (delivered again later) rather than lost.
      if (rows.length > 0 && ownFederationBinding(federationDb).allowed) {
        federationDb.query(
          `UPDATE cross_project_notifications
           SET read = 1, read_at = datetime('now')
           WHERE to_project_id = ? AND read = 0`,
        ).run(projectUuid);
      }
    } catch (err) {
      samsDebug.warn('injection', 'Federation notification check failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result = await composeSessionStart(db, {
    projectId, projectName, selectedAt, sessionBoundary,
    modelBudget: maxTokens, indexBudget: config?.index_token_budget ?? INDEX_TOKEN_BUDGET,
    notifications, roster: composition?.roster ?? { status: 'unknown' },
    prompt: params.user_prompt, provider: embeddingProvider,
    // CP-stm-126 C5: the already-resolved setting, threaded as index_token_budget is; no second config read.
    modelPredecessors: config?.model_predecessors ?? {},
  });
  // B11: only finally-full raw bodies, once each. Navigation creates no delivery row.
  // CP-stm-088 r3 A1: a plugin session start (it passes a roster) also samples the project's start fit, after the
  // delivery rows and under their write lock; the MCP context tool passes none, and with an unknown roster every
  // profile renders, so collaborators' fit is unobserved.
  if (params.session_id) {
    const fit = composition ? observeStartFit(result, selectedAt, params.session_id, start?.noticeKey ?? null) : null;
    logInjections(db, result.tier_1_content, [], params.session_id, start,
      fit ? () => { recordStartFit(db, fit); } : undefined);
  }
  samsDebug.info('injection', 'Snapshot selection complete', { full: result.tier_1_content.length,
    tokensUsed: result.metadata.tokens_used, durationMs: Date.now() - injectionStartMs });
  return result;
}

// ─── Step Implementations ──────────────────────────────────────

/** Resolve project ID from project_meta (Step 1) */
function resolveProjectId(db: Database): string {
  return getProjectMeta(db, 'project_id') ?? 'unknown';
}

/** Get a project_meta value */
function getProjectMeta(db: Database, key: string): string | null {
  const row = db.query<ProjectMetaRow, [string]>(
    'SELECT value FROM project_meta WHERE key = ?'
  ).get(key);
  return row?.value ?? null;
}

/**
 * Resolve session boundary for delta computation (Step 2, §6.5).
 *
 * Canonical resolve_session_boundary(current_session_id) per §6.5:
 * 1. Find most recent CLOSED previous session (ended_at IS NOT NULL, id != current)
 * 2. If found: return its ended_at
 * 3. Find MAX(last_activity_at) from previous sessions (id != current)
 * 4. If found: return it
 * 5. First-ever session / no previous sessions: return NULL
 *
 * CRITICAL: Excludes the current session at every step. Using the current session's
 * timestamps would set the boundary to "now", making delta summaries always empty.
 */
export function resolveSessionBoundary(db: Database, sessionId: string): string | null {
  // Step 1: Most recent closed previous session
  const prevClosed = db.query<{ ended_at: string }, [string]>(`
    SELECT ended_at FROM sessions
    WHERE id != ? AND ended_at IS NOT NULL
    ORDER BY ended_at DESC LIMIT 1
  `).get(sessionId);

  if (prevClosed?.ended_at) return prevClosed.ended_at;

  // Step 2: Most recent activity from any previous session. datetime() normalizes the stored
  // ISO 'T' and space forms (state-model:1968): a raw MAX ranks a same-date 'T' value above a
  // later space-form one, and the boundary is compared with space-form modified_at.
  const prevActivity = db.query<{ max_activity: string | null }, [string]>(`
    SELECT MAX(datetime(last_activity_at)) as max_activity FROM sessions
    WHERE id != ?
  `).get(sessionId);

  if (prevActivity?.max_activity) return prevActivity.max_activity;

  // Step 3: First-ever session — no previous session exists
  return null;
}

/**
 * Log injections to injection_log (Step 12, §6.5).
 *
 * CP-stm-085 A7: delivery evidence only, never access/time/storage reinforcement.
 */
function logInjections(
  db: Database,
  tier1: InjectionEntry[],
  tier2: InjectionEntry[],
  sessionId: string,
  start?: StartSelection,
  afterRows?: () => void,
): void {
  const allEntries = [...tier1, ...tier2];
  const getRow = db.prepare<{ id: number; type: string }, [string]>(
    'SELECT id, type FROM state_entries WHERE entry_id = ?'
  );
  const resolvedRows = new Map<string, { id: number; type: string }>();

  // Preflight the complete batch before any log or reinforcement side effect.
  for (const entry of allEntries) {
    assertActiveEntryType(entry.type, 'entry_id');
    const row = getRow.get(entry.entry_id);
    assertActiveEntryType(row?.type, 'entry_id');
    resolvedRows.set(entry.entry_id, row!);
  }

  // CP-stm-078 §4.2/§4.5: a start's rows carry its notice key and revision and are NOT held
  // (still_in_context = 0, carrier_saved = 0) until the stored notice is confirmed — by the
  // writer's result or by reconciliation finding the key in saved history. An admission refused
  // before saving therefore never leaves held rows.
  const stmt = start
    ? (() => {
      const keyed = db.prepare(`
        INSERT INTO injection_log (
          session_id, state_entry_id, injection_type,
          injected_at, content_hash, still_in_context,
          notice_key, observed_revision, carrier_saved
        ) VALUES (?, ?, ?, datetime('now'), ?, 0, ?, ?, 0)
      `);
      return {
        run: (sid: string, id: number, type: string, hash: string, revision: string | undefined) =>
          keyed.run(sid, id, type, hash, start.noticeKey, revision ?? null),
      };
    })()
    : (() => {
      const plain = db.prepare(`
        INSERT INTO injection_log (
          session_id, state_entry_id, injection_type,
          injected_at, content_hash, still_in_context
        ) VALUES (?, ?, ?, datetime('now'), ?, 1)
      `);
      return {
        run: (sid: string, id: number, type: string, hash: string, _revision: string | undefined) =>
          plain.run(sid, id, type, hash),
      };
    })();

  const writeBatch = db.transaction(() => {
    for (const entry of tier1) {
      const rowIdResult = resolvedRows.get(entry.entry_id)!;
      const contentHash = entry.canonical_hash ?? computeContentHash(entry.content);
      const injectionType = entry.injection_type ?? 'initial';
      stmt.run(sessionId, rowIdResult.id, injectionType, contentHash, entry.observed_revision);
    }

    for (const entry of tier2) {
      const rowIdResult = resolvedRows.get(entry.entry_id)!;
      const contentHash = entry.canonical_hash ?? computeContentHash(entry.content);
      const injectionType = entry.injection_type ?? 'initial';
      stmt.run(sessionId, rowIdResult.id, injectionType, contentHash, entry.observed_revision);
    }
    // CP-stm-088 r3 A1: after the delivery rows, under the same write lock, in its own savepoint: an ordinary statement
    // or JavaScript failure rolls back only the sample. (A failure that ends the whole transaction would lose the rows,
    // as any failure in this transaction already could.)
    if (afterRows) {
      try { db.transaction(afterRows)(); } catch (err) {
        samsDebug.warn('injection', 'Start-fit record not updated (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  if (!afterRows) { writeBatch(); return; }
  // With the fit record's read-then-write, take the write lock at BEGIN: a deferred transaction can fail to upgrade
  // under WAL when another connection commits first.
  if (allEntries.length > 0) { writeBatch.immediate(); return; }
  // No delivery row needs the lock, only the optional sample: wait briefly for it, and if it is busy (or anything else
  // fails) return the start unsampled. In WAL only BEGIN IMMEDIATE waits, so the short wait covers the whole call.
  try { withShortBusyWait(db, () => writeBatch.immediate()); } catch (err) {
    samsDebug.warn('injection', 'Start-fit sample skipped for a start with no full entry (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
  }
}
