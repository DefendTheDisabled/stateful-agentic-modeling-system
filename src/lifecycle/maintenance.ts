/**
 * Module 7 — Maintenance Architecture (§7.6)
 * Tier 1: Programmatic cleanup (no agent reasoning). Tier 2: Cognitive (state-manager).
 *
 * ⚠ Maintenance is deterministic modulo, not probabilistic (HM-07-007)
 * ⚠ 200ms total budget — skip remaining tasks if exceeded (§7.6.1)
 * ⚠ Tier 2 identifies candidates and flags them — does NOT automate decisions (§7.6.2)
 * ⚠ Co-activation TTL: 180 days (COACTIVATION_TTL_DAYS) — pruned during Tier 1
 * ⚠ 48-hour merge protection window (Decision 42, HM-07-008)
 */

import { Database } from 'bun:sqlite';
import type { MaintenanceResult, EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import type { SessionIndexRunStarter } from '../session/index.js';
import { backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from '../files/indexer.js';
import {
  backfillStateEntryEmbeddings,
  reconcileStateEntryEmbeddingStatus,
  STATE_ENTRY_MISSING_VECTOR_SQL,
} from './state-entry-backfill.js';
import { pruneInactiveProjects } from '../core/federation.js';
import {
  MAINTENANCE_INTERVAL,
  MAINTENANCE_BUDGET_MS,
  COACTIVATION_TTL_DAYS,
  STALE_ENTRY_SESSION_THRESHOLD,
  FRAGMENT_ENTRY_COUNT_THRESHOLD,
  FRAGMENT_AVG_TOKEN_THRESHOLD,
  AUDN_MERGE_THRESHOLD,
  MERGE_PROTECTION_WINDOW_HOURS,
  PROMOTION_FREQUENCY_THRESHOLD,
  DEMOTION_TIMEOUT_DAYS,
  MARGINAL_THRESHOLD,
} from '../constants.js';
import { getDecayConfig } from '../plugin/config.js';
import type { SamsConfig } from '../plugin/config.js';
import type { SessionPipelineStatus } from '../plugin/liveness.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Types ──────────────────────────────────────────────────

/**
 * Maintenance candidate for Tier 2 cognitive review (§7.6.2).
 */
export interface MaintenanceCandidate {
  type: 'stale_entry' | 'fragment_cluster' | 'merge_eligible' | 'promotion' | 'demotion';
  reason: string;
  entry_ids: string[];
  recommended_action: string;
  details?: Record<string, any>;
}

/**
 * Minimal interface for SAMS session lifecycle operations needed by maintenance (CP-044).
 * Uses an interface instead of importing SessionManager directly to avoid
 * coupling lifecycle/ to the full plugin/session.ts class.
 */
export interface SessionOrphanCloser {
  closeOrphanSessions(db: Database): number;
}

/**
 * Options for runProgrammaticMaintenance.
 */
export interface MaintenanceOptions {
  /** Override budget in ms (for testing) */
  budgetMs?: number;
  /** Embedding provider for backfill (null = skip embedding backfill) */
  embeddingProvider?: EmbeddingProvider | null;
  /** Maximum entries to backfill per run */
  maxBackfillEntries?: number;
  /** Read-only connection to OpenCode session DB (for session indexing) */
  sessionDb?: Database | null;
  /** Whether vec0 is available (for session orphan cleanup) */
  vecAvailable?: boolean;
  /** Federation database for orphaned project cleanup (CP-028.06) */
  federationDb?: Database | null;
  /** OpenCode project ID for session scoping (CP-040) */
  opencodeProjectId?: string | null;
  /** Session manager for stale session closure (CP-044) */
  sessionOrphanCloser?: SessionOrphanCloser | null;
  /** CP-050: in-memory resolved config — decay authority for passive decay (local path) */
  config?: SamsConfig;
  /**
   * S3: V1/V2 session-pipeline status snapshot. When 'v2-suspected', the session-indexing
   * task (Task 5) is skipped (V1 reads are stale) — all other maintenance tasks are unaffected.
   */
  sessionPipelineStatus?: SessionPipelineStatus;
  /**
   * CP-stm-086 D7: starts the session-index background run, bound by the plugin to the
   * BACKGROUND embedding provider. A starter, not a provider: maintenance stays
   * class-agnostic (CP-063 §7.2c). Absent → Task 5 reports `skipped_no_run_starter`.
   */
  startSessionIndexRun?: SessionIndexRunStarter | null;
}

// ─── Row types ────────────────────────────────────────────────

interface CountRow {
  cnt: number;
}

interface EntryIdRow {
  entry_id: string;
}

interface EntryMetaRow {
  id: number;
  entry_id: string;
  type: string;
  title: string | null;
  content: string;
}

interface StaleEntryRow {
  entry_id: string;
  title: string | null;
  type: string;
  access_utility_sum: number;
  sessions_since_useful: number;
}

interface FragmentRow {
  subject_type: string;
  subject_id: string;
  entry_count: number;
  avg_tokens: number;
}

interface FragmentEntryRow {
  entry_id: string;
  type: string;
}

interface MergeEligibleRow {
  id: number;
  entry_id: string;
  type: string;
  title: string | null;
  section: string | null;
  content_hash: string | null;
}

interface PromotionRow {
  entry_id: string;
  type: string;
  title: string | null;
  access_count_recent: number;
}

interface DemotionRow {
  entry_id: string;
  type: string;
  title: string | null;
  injection_priority: string;
  last_accessed_at: string | null;
  days_since_access: number;
}

interface SessionRow {
  session_index: number;
}

// ─── shouldRunMaintenance ───────────────────────────────────

/**
 * Check if maintenance should run (deterministic: session_index % MAINTENANCE_INTERVAL == 0) (§7.6.1).
 *
 * ⚠ HM-07-007: This is DETERMINISTIC modulo, NOT probabilistic.
 * Same session_index = same decision. MAINTENANCE_INTERVAL = 20.
 *
 * Returns true when sessionIndex % MAINTENANCE_INTERVAL === 0.
 * sessionIndex of 0 also triggers maintenance (initial session).
 */
export function shouldRunMaintenance(sessionIndex: number): boolean {
  if (sessionIndex < 0) return false;
  return sessionIndex % MAINTENANCE_INTERVAL === 0;
}

// ─── runProgrammaticMaintenance ─────────────────────────────

/**
 * Run Tier 1 programmatic maintenance tasks within 200ms budget (§7.6.1).
 *
 * Tasks executed in order (each independently bounded):
 * 1. Co-activation TTL pruning — delete pairs older than 180 days (also covers co-activation cleanup)
 * 2. Emergent edge dormancy cleanup — set is_dormant=1 on old edges
 * 3. WAL checkpoint — PRAGMA wal_checkpoint(PASSIVE)
 * 4. Embedding backfill — queue entries missing embeddings
 * 5. Session indexing backfill — queue pending session messages for FTS5 + vec0 indexing (§5.8)
 * 6. Session orphan cleanup — delete embeddings for sessions no longer in OpenCode DB (§5.8)
 * 7. Spacing average recalculation — update avg_session_gap for recently accessed entries
 * 8. Federation project pruning — deactivate projects inactive >30 days (CP-028.06)
 *
 * Performance: Budget is MAINTENANCE_BUDGET_MS (200ms). If exceeded, skip remaining
 * tasks and log. Budget tracking uses performance.now() for precision.
 *
 * Logging: Updates project_meta keys `last_maintenance_session_index` and
 * `last_maintenance_result`.
 */
export async function runProgrammaticMaintenance(
  db: Database,
  sessionIndex: number,
  options?: MaintenanceOptions,
): Promise<MaintenanceResult> {
  const budget = options?.budgetMs ?? MAINTENANCE_BUDGET_MS;
  const startTime = performance.now();
  const tasksRun: string[] = [];
  const tasksSkipped: string[] = [];
  let budgetExceeded = false;

  /** Check if budget is exceeded. Returns true if remaining time is exhausted. */
  function checkBudget(): boolean {
    return (performance.now() - startTime) >= budget;
  }

  // ─── Task 1: Co-activation TTL pruning ────────────────────
  if (!checkBudget()) {
    try {
      const ttlDate = new Date();
      ttlDate.setDate(ttlDate.getDate() - COACTIVATION_TTL_DAYS);
      const ttlDateStr = ttlDate.toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');

      db.run(
        `DELETE FROM coactivation_pairs WHERE last_coactivated_at < ?`,
        [ttlDateStr]
      );
      tasksRun.push('coactivation_ttl_pruning');
    } catch {
      tasksRun.push('coactivation_ttl_pruning:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('coactivation_ttl_pruning');
  }

  // ─── Task 2: Edge dormancy cleanup ────────────────────────
  if (!checkBudget()) {
    try {
      const edgeTtlDate = new Date();
      edgeTtlDate.setDate(edgeTtlDate.getDate() - COACTIVATION_TTL_DAYS);
      const edgeTtlDateStr = edgeTtlDate.toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');

      // Only mark EMERGENT edges as dormant (semantic, temporal, entity)
      // Asserted edges (supports, contradicts, depends_on, references, causal) follow entry lifecycle
      db.run(
        `UPDATE state_edges
         SET is_dormant = 1
         WHERE is_dormant = 0
           AND edge_type IN ('semantic', 'temporal', 'entity')
           AND (
             last_activated_at IS NULL
             OR last_activated_at < ?
           )`,
        [edgeTtlDateStr]
      );
      tasksRun.push('edge_dormancy_cleanup');
    } catch {
      tasksRun.push('edge_dormancy_cleanup:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('edge_dormancy_cleanup');
  }

  // ─── Task 3: WAL checkpoint ───────────────────────────────
  if (!checkBudget()) {
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      tasksRun.push('wal_checkpoint');
    } catch {
      tasksRun.push('wal_checkpoint:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('wal_checkpoint');
  }

  // ─── Task 4: State entry embedding backfill ────────────────
  if (!checkBudget()) {
    try {
      // CP-stm-080 Part C: first withdraw any 'complete' claim that has no physical vector, so
      // the drain below (which claims only 'pending') repairs it and Task 5's missing-vector
      // backlog can actually clear. Never throws; a no-op when vec0 cannot be read.
      reconcileStateEntryEmbeddingStatus(db, 'maintenance');
      const embeddingProvider = options?.embeddingProvider ?? null;

      if (!embeddingProvider) {
        tasksRun.push('embedding_backfill:skipped_no_provider');
      } else if (options?.vecAvailable !== true) {
        // CP-stm-080 Part C (audit C-2): no vec0 on this connection means no vector can be
        // written, so a drain would only claim, embed and reset rows. Skip it (the startup
        // drain gates on vecLoaded the same way). The reconcile above stays ungated.
        tasksRun.push('embedding_backfill:skipped_no_vec');
      } else {
        // Use batched backfill function (lighter batch size for maintenance)
        const embedded = await backfillStateEntryEmbeddings(db, embeddingProvider, 16);
        tasksRun.push(`embedding_backfill:${embedded}`);
      }
    } catch {
      tasksRun.push('embedding_backfill:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('embedding_backfill');
  }

  // CP-stm-086 audit S4: Task 6 knows whether Task 5 started a run (which includes the cleanup).
  let sessionRunStarted = false;

  // ─── Task 5: Session indexing backfill (§5.8, §7.6.1) ─────
  // ⚠ Lower priority than actionable state embedding backlog; failed rows are not retried here
  // ⚠ FTS5 indexing proceeds regardless of embedding model; vec0 requires model
  // ⚠ Budget: <5ms for queue check; actual processing is async/background
  if (!checkBudget()) {
    const sessionDb = options?.sessionDb ?? null;
    if (options?.sessionPipelineStatus === 'v2-suspected') {
      // S3: V1/V2 pipeline divergence — skip ONLY session indexing (V1 reads are stale).
      tasksRun.push('session_indexing_backfill:skipped_v2_suspected');
    } else if (sessionDb && db) {
      try {
        // Pending/in-progress/false-complete missing vectors retain priority. Failed rows do
        // not: neither this drain nor reconcile retries them during maintenance (CP-stm-082).
        let stateQueueEmpty = true;
        try {
          const stateBacklog = db.query<CountRow, []>(
            `SELECT COUNT(*) AS cnt FROM state_entries
             WHERE ${STATE_ENTRY_MISSING_VECTOR_SQL}
               AND embedding_status != 'failed'`
          ).get();
          stateQueueEmpty = (stateBacklog?.cnt ?? 0) === 0;
        } catch {
          // vec_state_entries may not exist — treat as empty queue
        }

        if (stateQueueEmpty) {
          // CP-040: Fail-closed — skip session indexing without project ID
          const opcProjectId = options?.opencodeProjectId;
          if (!opcProjectId) {
            tasksRun.push('session_indexing_backfill:skipped_no_project_id');
          } else if (!options?.startSessionIndexRun) {
            tasksRun.push('session_indexing_backfill:skipped_no_run_starter');
          } else {
            // CP-stm-086 D7: start the session-index background run (or find it running)
            // and return. Nothing here awaits session work: the batch catch-up and its
            // embedding drain run sliced in the background on the background provider the
            // starter was bound to. Reconciliation is not called (D16).
            const started = options.startSessionIndexRun('maintenance');
            tasksRun.push(`session_indexing_backfill:${started}`);
            sessionRunStarted = started === 'background_started';
          }
        } else {
          tasksRun.push('session_indexing_backfill:deferred_state_queue');
        }
      } catch {
        tasksRun.push('session_indexing_backfill:error');
      }
    } else {
      tasksRun.push('session_indexing_backfill:skipped_no_session_db');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('session_indexing_backfill');
  }

  // ─── Task 6: Session orphan cleanup (§5.8, §7.6.1) ───────
  // ⚠ Detects sessions deleted from OpenCode DB, cleans embeddings/FTS/vec0
  // ⚠ Budget: <10ms
  if (!checkBudget()) {
    const sessionDb = options?.sessionDb ?? null;
    if (sessionDb && db) {
      try {
        // CP-stm-086 audit S4: the cleanup is a sliced step of the session-index background
        // run, not an awaited transaction here. A run Task 5 started (or found running)
        // already includes it; otherwise (Task 5 deferred) start a cleanup-only run.
        if (sessionRunStarted) {
          tasksRun.push('session_orphan_cleanup:in_session_index_run');
        } else if (!options?.opencodeProjectId) {
          tasksRun.push('session_orphan_cleanup:skipped_no_project_id');
        } else if (!options?.startSessionIndexRun) {
          tasksRun.push('session_orphan_cleanup:skipped_no_run_starter');
        } else {
          const started = options.startSessionIndexRun('maintenance', { cleanupOnly: true });
          tasksRun.push(`session_orphan_cleanup:${started}`);
        }
      } catch {
        tasksRun.push('session_orphan_cleanup:error');
      }
    } else {
      tasksRun.push('session_orphan_cleanup:skipped_no_session_db');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('session_orphan_cleanup');
  }

  // ─── Task 6a: Stale session closure (§3.16, CP-044) ────────
  // ⚠ Closes sessions with stale last_activity_at (exceeds inactivity threshold)
  // ⚠ Also clears transition tracking state for each closed session
  // ⚠ Budget: <5ms — simple SQL query + map cleanup
  if (!checkBudget()) {
    const sessionOrphanCloser = options?.sessionOrphanCloser ?? null;
    if (sessionOrphanCloser) {
      try {
        const closed = sessionOrphanCloser.closeOrphanSessions(db);
        tasksRun.push(`stale_session_closure:${closed}`);
      } catch {
        tasksRun.push('stale_session_closure:error');
      }
    } else {
      tasksRun.push('stale_session_closure:skipped_no_manager');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('stale_session_closure');
  }

  // ─── Task 6b: File embedding backfill (§3.22, Decision 72) ─
  // ⚠ Lower priority than state entry and session embedding (Decision 72: pipeline priority)
  // ⚠ Only runs when embedding provider is available
  if (!checkBudget()) {
    const embeddingProvider = options?.embeddingProvider ?? null;
    if (embeddingProvider) {
      try {
        const fileEmbedded = await backfillFileEmbeddings(db, embeddingProvider, 16);
        tasksRun.push(`file_embedding_backfill:${fileEmbedded}`);
      } catch {
        tasksRun.push('file_embedding_backfill:error');
      }
    } else {
      tasksRun.push('file_embedding_backfill:skipped_no_provider');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('file_embedding_backfill');
  }

  // ─── Task 6c: File embedding orphan cleanup (§3.22) ───────
  // ⚠ Detects vec_project_files rows whose rowid has no matching project_files.id
  if (!checkBudget()) {
    try {
      const orphansRemoved = cleanupFileEmbeddingOrphans(db);
      tasksRun.push(`file_embedding_orphan_cleanup:${orphansRemoved}`);
    } catch {
      tasksRun.push('file_embedding_orphan_cleanup:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('file_embedding_orphan_cleanup');
  }

  // ─── Task 7: Spacing recalculation ────────────────────────
  if (!checkBudget()) {
    try {
      // Check if spacing recalculation is needed via project_meta flag
      const flagRow = db.query<{ value: string }, [string]>(
        `SELECT value FROM project_meta WHERE key = ?`
      ).get('spacing_recalc_needed');

      if (flagRow?.value === 'true') {
        // CP-031.02: Recalculate avg_session_gap (session-index spacing) for entries
        // with recent access. This is what the scoring CTE actually reads.
        // Uses exponential moving average pattern matching feedback.ts.
        db.run(`
          UPDATE state_entries
          SET avg_session_gap = (
            SELECT AVG(session_gap)
            FROM (
              SELECT
                ABS(s2.session_index - s1.session_index) AS session_gap
              FROM retrieval_feedback rf1
              JOIN sessions s1 ON rf1.session_id = s1.id
              JOIN retrieval_feedback rf2
                ON rf2.state_entry_id = rf1.state_entry_id
                AND rf2.id = (
                  SELECT MIN(rf3.id)
                  FROM retrieval_feedback rf3
                  WHERE rf3.state_entry_id = rf1.state_entry_id
                    AND rf3.id > rf1.id
                    AND rf3.useful_score >= ${MARGINAL_THRESHOLD}
                )
              JOIN sessions s2 ON rf2.session_id = s2.id
              WHERE rf1.state_entry_id = state_entries.id
                AND rf1.useful_score >= ${MARGINAL_THRESHOLD}
                AND s1.session_index IS NOT NULL
                AND s2.session_index IS NOT NULL
            )
          )
          WHERE invalid_at IS NULL
            AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
            AND access_count > 1
            AND last_accessed_at IS NOT NULL
            AND julianday('now') - julianday(last_accessed_at) < 30
        `);

        // CP-031.02: Also recalculate avg_useful_spacing_days (calendar-day spacing)
        // using the original calendar-day computation.
        db.run(`
          UPDATE state_entries
          SET avg_useful_spacing_days = (
            SELECT AVG(gap_days)
            FROM (
              SELECT
                julianday(rf2.created_at) - julianday(rf1.created_at) AS gap_days
              FROM retrieval_feedback rf1
              JOIN retrieval_feedback rf2
                ON rf2.state_entry_id = rf1.state_entry_id
                AND rf2.id = (
                  SELECT MIN(rf3.id)
                  FROM retrieval_feedback rf3
                  WHERE rf3.state_entry_id = rf1.state_entry_id
                    AND rf3.id > rf1.id
                )
              WHERE rf1.state_entry_id = state_entries.id
                AND rf1.useful_score >= ${MARGINAL_THRESHOLD}
                AND rf2.useful_score >= ${MARGINAL_THRESHOLD}
            )
          )
          WHERE invalid_at IS NULL
            AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
            AND access_count > 1
            AND last_accessed_at IS NOT NULL
            AND julianday('now') - julianday(last_accessed_at) < 30
        `);

        // Clear the flag
        db.run(
          `UPDATE project_meta SET value = 'false', modified_at = datetime('now') WHERE key = 'spacing_recalc_needed'`
        );
        tasksRun.push('spacing_recalculation');
      } else {
        tasksRun.push('spacing_recalculation:skipped_not_needed');
      }
    } catch {
      tasksRun.push('spacing_recalculation:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('spacing_recalculation');
  }

  // ─── Task 8: Passive TWU/TWEM decay (CP-042, §7.6) ────────
  // Decay TWU/TWEM for entries not rated in PASSIVE_DECAY_INTERVAL sessions.
  // Keeps stored values approximately current for cheap query-time computation.
  if (!checkBudget()) {
    try {
      // CP-050: passive decay uses the threaded in-memory config (DD-L3); absent config
      // (legacy/test) falls back to snapshot → legacy project_meta → constants.
      const decayConfig = getDecayConfig(db, options?.config);
      const result = db.run(`
        UPDATE state_entries
        SET twu  = CASE WHEN twu  * EXP(-?1 * (?4 - last_twu_session_index)) < 0.001 THEN 0.0
                        ELSE twu  * EXP(-?1 * (?4 - last_twu_session_index)) END,
            twem = CASE WHEN twem * EXP(-?2 * (?4 - last_twu_session_index)) < 0.001 THEN 0.0
                        ELSE twem * EXP(-?2 * (?4 - last_twu_session_index)) END,
            last_twu_session_index = ?4
        WHERE invalid_at IS NULL
          AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
          AND last_twu_session_index IS NOT NULL
          AND last_twu_session_index < ?4 - ?3
          AND (twu > 0.001 OR twem > 0.001)
      `, [decayConfig.utility_decay_rate, decayConfig.stability_decay_rate, decayConfig.passive_decay_interval, sessionIndex]);
      tasksRun.push(`passive_decay:${result.changes}`);
    } catch {
      tasksRun.push('passive_decay:error');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('passive_decay');
  }

  // ─── Task 9: Federation project pruning (CP-028.06) ────────
  // Delete projects inactive >30 days and their associated data.
  if (!checkBudget()) {
    const fedDb = options?.federationDb ?? null;
    if (fedDb) {
      try {
        const pruned = pruneInactiveProjects(fedDb);
        tasksRun.push(`federation_project_pruning:${pruned}`);
      } catch {
        tasksRun.push('federation_project_pruning:error');
      }
    } else {
      tasksRun.push('federation_project_pruning:skipped_no_federation');
    }
  } else {
    budgetExceeded = true;
    tasksSkipped.push('federation_project_pruning');
  }

  // ─── Finalize ─────────────────────────────────────────────
  const durationMs = performance.now() - startTime;
  budgetExceeded = budgetExceeded || durationMs >= budget;

  // Log to project_meta (§7.6.1)
  try {
    db.run(
      `INSERT INTO project_meta (key, value, modified_at)
       VALUES ('last_maintenance_session_index', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = datetime('now')`,
      [String(sessionIndex)]
    );

    const resultSummary = JSON.stringify({
      tasks_run: tasksRun,
      tasks_skipped: tasksSkipped,
      duration_ms: Math.round(durationMs),
      budget_exceeded: budgetExceeded,
    });

    db.run(
      `INSERT INTO project_meta (key, value, modified_at)
       VALUES ('last_maintenance_result', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = datetime('now')`,
      [resultSummary]
    );
  } catch {
    // Meta logging failure should not affect maintenance result
  }

  return {
    tasks_run: tasksRun,
    tasks_skipped: tasksSkipped,
    duration_ms: Math.round(durationMs),
    budget_exceeded: budgetExceeded,
  };
}

// ─── getMaintenanceCandidates ───────────────────────────────

/**
 * Get candidates for Tier 2 cognitive maintenance review (§7.6.2).
 *
 * Identifies 5 types of candidates:
 * 1. Stale entries — not accessed in STALE_ENTRY_SESSION_THRESHOLD (20) sessions
 * 2. Fragment clusters — groups of small entries (avg < 150 tokens, count >= 5 per subject)
 * 3. Merge-eligible pairs — entries with cosine similarity >= 0.75 past 48h protection window
 * 4. Promotion candidates — accessed in >= 75% of last 20 sessions, currently SEARCH_AVAILABLE
 * 5. Demotion candidates — not accessed in DEMOTION_TIMEOUT_DAYS, currently ALWAYS_LOADED or SEARCH_AVAILABLE
 *
 * Returns candidates with type, reason, entry_ids, recommended_action.
 * These are candidates only — state-manager decides what to do.
 */
export async function getMaintenanceCandidates(
  db: Database,
  sessionIndex: number,
): Promise<MaintenanceCandidate[]> {
  const candidates: MaintenanceCandidate[] = [];

  // ─── 1. Stale entries ─────────────────────────────────────
  try {
    const staleRows = db.query<StaleEntryRow, [number, number, number]>(`
      SELECT entry_id, title, type, access_utility_sum,
             (? - COALESCE(last_useful_accessed_session_index, created_session_index, 0)) AS sessions_since_useful
      FROM state_entries
      WHERE invalid_at IS NULL
        AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND injection_priority = 'SEARCH_AVAILABLE'
        AND access_utility_sum < 0.5
        AND (? - COALESCE(last_useful_accessed_session_index, created_session_index, 0)) > ?
    `).all(sessionIndex, sessionIndex, STALE_ENTRY_SESSION_THRESHOLD);

    for (const row of staleRows.filter(row => isActiveEntryType(row.type))) {
      candidates.push({
        type: 'stale_entry',
        reason: `Not usefully accessed in ${row.sessions_since_useful} sessions (threshold: ${STALE_ENTRY_SESSION_THRESHOLD}), low utility sum (${row.access_utility_sum})`,
        entry_ids: [row.entry_id],
        recommended_action: 'ARCHIVE or REVIEW for relevance',
        details: {
          sessions_since_useful: row.sessions_since_useful,
          access_utility_sum: row.access_utility_sum,
          entry_type: row.type,
          title: row.title,
        },
      });
    }
  } catch {
    // Query failed — skip stale detection
  }

  // ─── 2. Fragment clusters ─────────────────────────────────
  try {
    const fragmentRows = db.query<FragmentRow, [number, number]>(`
      SELECT subject_type, subject_id, COUNT(*) AS entry_count,
             AVG(estimated_tokens) AS avg_tokens
      FROM state_entries
      WHERE invalid_at IS NULL
        AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND subject_type IS NOT NULL
      GROUP BY subject_type, subject_id
      HAVING COUNT(*) >= ? AND AVG(estimated_tokens) < ?
    `).all(FRAGMENT_ENTRY_COUNT_THRESHOLD, FRAGMENT_AVG_TOKEN_THRESHOLD);

    for (const row of fragmentRows) {
      // Get the entry IDs in this cluster
      const clusterEntries = db.query<FragmentEntryRow, [string, string]>(`
        SELECT entry_id, type FROM state_entries
        WHERE subject_type = ? AND subject_id = ?
          AND invalid_at IS NULL
          AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        ORDER BY created_at ASC
      `).all(row.subject_type, row.subject_id)
        .filter(entry => isActiveEntryType(entry.type));

      if (clusterEntries.length < FRAGMENT_ENTRY_COUNT_THRESHOLD) continue;

      candidates.push({
        type: 'fragment_cluster',
        reason: `${row.entry_count} small entries (avg ${Math.round(row.avg_tokens)} tokens) for subject ${row.subject_type}/${row.subject_id}`,
        entry_ids: clusterEntries.map(e => e.entry_id),
        recommended_action: 'MERGE via sams_merge to reduce fragmentation',
        details: {
          subject_type: row.subject_type,
          subject_id: row.subject_id,
          entry_count: row.entry_count,
          avg_tokens: Math.round(row.avg_tokens),
        },
      });
    }
  } catch {
    // Query failed — skip fragment detection
  }

  // ─── 3. Merge-eligible pairs ──────────────────────────────
  // Entries with same type/section, past 48h protection window, potentially similar content
  // Note: Full cosine similarity check requires embeddings and is expensive.
  // We identify candidates by content_hash overlap and same-type clustering.
  try {
    const protectionCutoff = new Date();
    protectionCutoff.setHours(protectionCutoff.getHours() - MERGE_PROTECTION_WINDOW_HOURS);
    const cutoffStr = protectionCutoff.toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');

    // Find entries with matching content hashes (exact duplicates) past protection window
    const hashDupes = db.query<{ entry_id: string; content_hash: string; type: string }, [string, string]>(`
      SELECT se.entry_id, se.content_hash, se.type
      FROM state_entries se
      WHERE se.invalid_at IS NULL
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND se.content_hash IS NOT NULL
        AND se.created_at < ?
        AND se.injection_priority != 'ARCHIVE'
        AND se.content_hash IN (
          SELECT content_hash FROM state_entries
          WHERE invalid_at IS NULL
            AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
            AND content_hash IS NOT NULL
            AND created_at < ?
          GROUP BY content_hash
          HAVING COUNT(*) > 1
        )
      ORDER BY se.content_hash, se.created_at
    `).all(cutoffStr, cutoffStr);

    // Group by content_hash
    const hashGroups = new Map<string, string[]>();
    for (const row of hashDupes.filter(row => isActiveEntryType(row.type))) {
      if (!hashGroups.has(row.content_hash)) {
        hashGroups.set(row.content_hash, []);
      }
      hashGroups.get(row.content_hash)!.push(row.entry_id);
    }

    for (const [hash, entryIds] of hashGroups) {
      if (entryIds.length >= 2) {
        candidates.push({
          type: 'merge_eligible',
          reason: `${entryIds.length} entries with identical content hash, past ${MERGE_PROTECTION_WINDOW_HOURS}h protection window`,
          entry_ids: entryIds,
          recommended_action: 'MERGE — identical content detected',
          details: { content_hash: hash },
        });
      }
    }
  } catch {
    // Query failed — skip merge detection
  }

  // ─── 4. Promotion candidates ──────────────────────────────
  try {
    // Entries accessed in >= 75% of last 20 sessions, currently SEARCH_AVAILABLE
    // We check injection_log for how many of the last 20 sessions each entry appeared in
    const recentSessions = db.query<SessionRow, [number]>(`
      SELECT DISTINCT session_index FROM sessions
      WHERE session_index IS NOT NULL
      ORDER BY session_index DESC
      LIMIT ?
    `).all(20);

    if (recentSessions.length >= 10) {
      // Only check promotion if we have enough session history
      const sessionCount = recentSessions.length;
      const threshold = Math.ceil(sessionCount * PROMOTION_FREQUENCY_THRESHOLD);

      const promotionRows = db.query<PromotionRow, [number]>(`
        SELECT se.entry_id, se.type, se.title,
               COUNT(DISTINCT il.session_id) AS access_count_recent
        FROM state_entries se
        JOIN injection_log il ON il.state_entry_id = se.id
        WHERE se.invalid_at IS NULL
          AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
          AND se.injection_priority = 'SEARCH_AVAILABLE'
          AND il.injected_at >= datetime('now', '-30 days')
        GROUP BY se.id
        HAVING COUNT(DISTINCT il.session_id) >= ?
      `).all(threshold);

      for (const row of promotionRows.filter(row => isActiveEntryType(row.type))) {
        candidates.push({
          type: 'promotion',
          reason: `Accessed in ${row.access_count_recent} of last ${sessionCount} sessions (threshold: ${threshold}/${sessionCount} = ${(PROMOTION_FREQUENCY_THRESHOLD * 100).toFixed(0)}%)`,
          entry_ids: [row.entry_id],
          recommended_action: 'Promote to ALWAYS_LOADED',
          details: {
            access_count_recent: row.access_count_recent,
            session_count: sessionCount,
            current_priority: 'SEARCH_AVAILABLE',
            type: row.type,
            title: row.title,
          },
        });
      }
    }
  } catch {
    // Query failed — skip promotion detection
  }

  // ─── 5. Demotion candidates ───────────────────────────────
  try {
    const demotionRows = db.query<DemotionRow, [number]>(`
      SELECT entry_id, type, title, injection_priority,
             last_accessed_at,
             CAST(julianday('now') - julianday(COALESCE(last_accessed_at, created_at)) AS INTEGER) AS days_since_access
      FROM state_entries
      WHERE invalid_at IS NULL
        AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
        AND (
          last_accessed_at IS NULL
          OR julianday('now') - julianday(last_accessed_at) > ?
        )
    `).all(DEMOTION_TIMEOUT_DAYS);

    for (const row of demotionRows.filter(row => isActiveEntryType(row.type))) {
      const newPriority = row.injection_priority === 'ALWAYS_LOADED'
        ? 'Demote to SEARCH_AVAILABLE'
        : 'Demote to ARCHIVE';

      candidates.push({
        type: 'demotion',
        reason: `Not accessed in ${row.days_since_access} days (threshold: ${DEMOTION_TIMEOUT_DAYS}), currently ${row.injection_priority}`,
        entry_ids: [row.entry_id],
        recommended_action: newPriority,
        details: {
          current_priority: row.injection_priority,
          last_accessed_at: row.last_accessed_at,
          days_since_access: row.days_since_access,
          type: row.type,
          title: row.title,
        },
      });
    }
  } catch {
    // Query failed — skip demotion detection
  }

  return candidates;
}
