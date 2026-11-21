/**
 * Module 7 — Maintenance Architecture (§7.6)
 * Tier 1: Programmatic cleanup (no agent reasoning). Tier 2: Cognitive (state-manager).
 *
 * ⚠ Maintenance is deterministic modulo, not probabilistic (HM-07-007)
 * ⚠ 200ms total budget — skip remaining tasks if exceeded (§7.6.1)
 * ⚠ Tier 2 identifies candidates and flags them — does NOT automate decisions (§7.6.2)
 * ⚠ Co-activation TTL: 180 days (COACTIVATION_TTL_DAYS) — pruned during Tier 1
 * ⚠ Structural candidates are for deliberate review, not automated dispositions
 */

import { Database } from 'bun:sqlite';
import type { MaintenanceResult, EmbeddingProvider, CurationReport, CandidateClassReport } from '../types.js';
import { PENDING_SUMMARY_WHERE } from '../core/summary.js';
import { ENTRY_TYPES } from '../types.js';
import type { SessionIndexRunStarter } from '../session/index.js';
import { backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from '../files/indexer.js';
import {
  backfillStateEntryEmbeddings,
  reconcileStateEntryEmbeddingStatus,
  STATE_ENTRY_MISSING_VECTOR_SQL,
} from './state-entry-backfill.js';
import { pruneInactiveProjects } from '../core/federation.js';
import { readSnapshotData, readActiveDays, readCarriedRatings, readCarryUse, carriedRatingWithinLife, subsequentActiveDays, isCurrentStartRow, newestCreated,
  limitReach, limitReachTag, triggerPhrases, type SnapshotRow } from '../injection/snapshot-data.js';
import { ratingCarryEnabled } from '../constants.js';
import { maintenanceStatus } from './maintenance-notice.js';
import {
  MAINTENANCE_INTERVAL,
  MAINTENANCE_BUDGET_MS,
  COACTIVATION_TTL_DAYS,
  FRAGMENT_ENTRY_COUNT_THRESHOLD,
  FRAGMENT_AVG_TOKEN_THRESHOLD,
  OVERSIZED_ENTRY_TOKENS,
  LONG_BY_DESIGN_SECTIONS,
  LONG_LIMIT_TOKENS,
} from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import type { SessionPipelineStatus } from '../plugin/liveness.js';
import { auditVectorCurrency } from './vector-currency.js';
import { familiesInDatabase, vectorFamily, vectorFamilySourcesPresent } from '../embedding/vector-family.js';
import { vectorProvenanceAvailable } from '../embedding/vector-space.js';
import { presentSpaceFamilyLeads, spaceFamilyOrphans } from '../embedding/space-families.js';
import { missingProvenanceTriggers, vectorProvenanceSlotConflict, VECTOR_PROVENANCE_MIGRATION_NAME,
  VECTOR_PROVENANCE_MIGRATION_VERSION } from '../core/schema.js';
import { localOffsetTime } from '../embedding/visibility.js';
import { getEmbeddingRecovery, resumeEmbeddingDrains } from './embedding-recovery.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Types ──────────────────────────────────────────────────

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
  /**
   * CP-stm-094 E (replacing CP-040's OpenCode project id): the session ownership scope is
   * resolved - a supported start directory and a known session store. Fail-closed when false.
   */
  sessionScopeReady?: boolean;
  /** Session manager for stale session closure (CP-044) */
  sessionOrphanCloser?: SessionOrphanCloser | null;
  /** CP-050: in-memory resolved config. Accepted for compatibility; since CP-stm-090 removed passive decay, no task reads it. */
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
  /**
   * CP-stm-094 A7: retry a lock-deferred federation registration refresh, at most once per pass
   * and nonblocking (the plugin binds it; it restores the connection's busy wait itself).
   * Returns a short outcome tag for `tasks_run`.
   */
  federationRefresh?: (() => string) | null;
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
 * 6a. Stale session closure (CP-044)
 * 6b. File embedding backfill
 * 6c. File embedding orphan cleanup
 * 6d. Physical session-family orphan cleanup (CP-108 F3; not a session-index run scan)
 * 9. Federation project pruning — deactivate projects inactive >30 days (CP-028.06)
 * Tasks 7 (spacing recalculation) and 8 (passive TWU/TWEM decay) were removed by CP-stm-090 B-L1;
 * task 9 keeps its number so run records stay comparable.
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
  // Release item M (K-04): with a bound drain coordinator (CP-stm-106), Tasks 4 and 6b keep their
  // reconcile but leave inference to it. Without one they embed in-line, as before.
  const coordinated = getEmbeddingRecovery(db) !== null;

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

      if (coordinated) {
        // Release item M (K-04): the bound drain coordinator embeds pending entries in the
        // background (resumed below); awaiting inference here only delays this session's start.
        tasksRun.push('embedding_backfill:coordinator');
      } else if (!embeddingProvider) {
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
          // CP-stm-094 E (replacing CP-040's project id): fail closed without a session scope
          if (!options?.sessionScopeReady) {
            tasksRun.push('session_indexing_backfill:skipped_no_session_scope');
          } else if (!options?.startSessionIndexRun) {
            tasksRun.push('session_indexing_backfill:skipped_no_run_starter');
          } else {
            // CP-stm-086 D7: start the session-index background run (or find it running)
            // and return. Nothing here awaits session work: the batch catch-up and its
            // embedding drain run sliced in the background on the background provider the
            // starter was bound to. CP-059 reconciliation is retired (CP-stm-086 B4).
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
        // run, not an awaited transaction here. A run Task 5 started (maintenance trigger)
        // includes it. A run Task 5 only found running may be the startup run, which does no
        // cleanup, and a deferred Task 5 started none: either way ask for a cleanup-only run
        // and record the starter's answer (`background_running` while a run is in flight).
        if (sessionRunStarted) {
          tasksRun.push('session_orphan_cleanup:in_session_index_run');
        } else if (!options?.sessionScopeReady) {
          tasksRun.push('session_orphan_cleanup:skipped_no_session_scope');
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
    if (coordinated) {
      // Release item M (K-04): the coordinator's file drain covers these rows, off this request.
      tasksRun.push('file_embedding_backfill:coordinator');
    } else if (embeddingProvider) {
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

  // ─── Task 6d: CP-108 F3 physical session-family orphans ───
  // Source-less vectors (including deletes deferred without sqlite-vec) are not the session/store absence cleanup.
  // Run only at ordinary maintenance, with vec0 and budget left; never on each CP-086 session-index run.
  if (options?.vecAvailable && presentSpaceFamilyLeads(db, 'sessions').length) {
    if (!checkBudget()) {
      try {
        const result = cleanupSessionFamilyOrphans(db);
        tasksRun.push(`session_family_orphan_cleanup:${result.removed}:remaining=${result.remaining}`);
      }
      catch { tasksRun.push('session_family_orphan_cleanup:error'); }
    } else {
      budgetExceeded = true;
      tasksSkipped.push('session_family_orphan_cleanup');
    }
  }

  // CP-stm-090 B-L1: former Task 7 (spacing recalculation, gated on a flag no code sets) and Task 8 (passive
  // TWU/TWEM decay) were removed; nothing that selects or orders what agents see reads those columns.

  // ─── Task 8b: Lazy federation registration refresh (CP-stm-094 A7) ─
  // At most once per pass and nonblocking: a lock-deferred refresh never adds a foreground wait.
  if (options?.federationRefresh) {
    if (!checkBudget()) {
      try {
        tasksRun.push(`federation_registration_refresh:${options.federationRefresh()}`);
      } catch {
        tasksRun.push('federation_registration_refresh:error');
      }
    } else {
      budgetExceeded = true;
      tasksSkipped.push('federation_registration_refresh');
    }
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

  // CP-stm-106: maintenance is an opportunity to revisit parked work. The bound local
  // coordinator owns ordered background drains; do not await it inside this turn's budget
  // or duplicate its file/session/job work in a foreground maintenance task.
  try {
    const continuation = resumeEmbeddingDrains(db, 'maintenance');
    if (continuation) void continuation.catch(() => { /* coordinator records its own deferred outcome */ });
  } catch { tasksRun.push('embedding_drain_resumption:error'); }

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

const SESSION_FAMILY_ORPHAN_DELETE_LIMIT = 32;
/** Only vectors with no metadata source row: an existing but withheld/unadmitted source is not an orphan. Read and
 * delete under one write lock, so another process cannot restore a source/vector between the census and its deletion.
 * Keep the full census, but delete at most 32 across all families; later maintenance runs take the remainder.
 * Physical vector, provenance and work deletion commit together. Caller requires sqlite-vec and maintenance budget. */
export function cleanupSessionFamilyOrphans(db: Database): { removed: number; remaining: number } {
  return db.transaction(() => {
    const orphans = spaceFamilyOrphans(db, 'sessions', 'SELECT id+0 FROM session_message_embeddings');
    let total = 0;
    for (const ids of orphans.values()) total += ids.length;
    let removed = 0;
    for (const [lead, ids] of orphans) {
      for (const id of ids) {
        if (removed === SESSION_FAMILY_ORPHAN_DELETE_LIMIT) break;
        db.query(`DELETE FROM ${lead} WHERE rowid=?`).run(id);
        removed++; // one censused physical row; sqlite-vec's changes also includes its shadow-table work
        db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(lead, id);
        db.query('DELETE FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').run(lead, id);
      }
      if (removed === SESSION_FAMILY_ORPHAN_DELETE_LIMIT) break;
    }
    return { removed, remaining: total - removed };
  }).immediate();
}

// ─── getMaintenanceCandidates ───────────────────────────────

/**
 * Read-only structural candidates; counts are uncapped, items/member previews are bounded. CP-stm-119 C3: `maintenance`
 * reports the Maintenance notice's items; pass the resolved `maintenance_notice` switch where it is known.
 */
export async function getMaintenanceCandidates(db: Database, options: { maintenanceNotice?: boolean | 'unknown' } = {}): Promise<CurationReport> {
  const current = `invalid_at IS NULL AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`;
  function report<T>(query: string, order: string, params: any[] = [], shape?: (row: any) => T): CandidateClassReport<T> {
    try {
      const count = db.query<{ count: number }, any[]>(`SELECT COUNT(*) AS count FROM (${query})`).get(...params)!.count;
      const rows = db.query<any, any[]>(`${query} ORDER BY ${order} LIMIT 10`).all(...params);
      return { count, items: shape ? rows.map(shape) : rows };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }
  const identicalWhere = `${current} AND injection_priority != 'ARCHIVE' AND content_hash IS NOT NULL`;
  const longByDesignSections = LONG_BY_DESIGN_SECTIONS.map(section => `'${section}'`).join(', ');
  let longByDesign: CurationReport['long_by_design'];
  try {
    longByDesign = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM state_entries
      WHERE ${current} AND estimated_tokens > ${OVERSIZED_ENTRY_TOKENS} AND section IN (${longByDesignSections})`).get()!.count;
  } catch (error) { longByDesign = { error: error instanceof Error ? error.message : String(error) }; }
  // CP-stm-102 C-7 (5.2): entries the rated-useful list would show now only through carried ratings, with no renewal.
  let carriedUnrenewed: CurationReport['carried_unrenewed'];
  try {
    if (!ratingCarryEnabled()) carriedUnrenewed = { count: 0, items: [] };
    else {
      const data = readSnapshotData(db, new Date().toISOString());
      const days = readActiveDays(db, data.selectedMs);
      const all = readCarriedRatings(db, data);
      const A = (x: number) => subsequentActiveDays(days, x, data.selectedMs);
      const rowById = new Map(data.rows.map(row => [row.id, row]));
      const candidates: number[] = [];
      for (const [id, list] of all) {
        const row = rowById.get(id);
        if (!row || !isCurrentStartRow(row) || row.epistemic_status === 'disputed') continue;
        if (list.some(e => !e.carried && e.score >= 0.4 && A(e.at) < 30)) continue;
        if (list.some(e => e.carried && e.score >= 0.4 && carriedRatingWithinLife(e, -Infinity, days, data.selectedMs))) candidates.push(id);
      }
      const out: { mentionsUnobserved?: boolean } = {};
      const use = candidates.length ? readCarryUse(db, data, candidates, out) : new Map<number, number>();
      const listed = candidates.filter(id => !use.has(id)).map(id => {
        const latest = Math.max(...all.get(id)!.filter(e => e.carried && e.score >= 0.4 && carriedRatingWithinLife(e, -Infinity, days, data.selectedMs)).map(e => e.at));
        return { id, latest };
      }).sort((a, b) => b.latest - a.latest || rowById.get(b.id)!.foundational - rowById.get(a.id)!.foundational ||
        newestCreated(rowById.get(a.id)!, rowById.get(b.id)!));
      carriedUnrenewed = { count: listed.length, items: listed.slice(0, 10).map(({ id, latest }) => ({
        entry_id: rowById.get(id)!.entry_id, title: rowById.get(id)!.title, carried_rating_at: new Date(latest).toISOString() })),
        ...(out.mentionsUnobserved ? { mentions_unobserved: true as const } : {}) };
    }
  } catch (error) { carriedUnrenewed = { error: error instanceof Error ? error.message : String(error) }; }
  // CP-stm-118 §2.3: standing limits by the session start's own current-limit predicate and reach parser.
  let longLimits: CurationReport['long_limits'];
  let untaggedLimits: CurationReport['untagged_limits'];
  let scopedWithoutTriggers: CurationReport['scoped_without_triggers'];
  try {
    const statement = db.prepare<{ entry_id: string; title: string | null; estimated_tokens: number | null; tags: string | null;
      triggers: string | null; invalid_at: string | null; injection_priority: string; epistemic_status: SnapshotRow['epistemic_status'] }, []>(
      `SELECT entry_id, title, estimated_tokens, tags, triggers, invalid_at, injection_priority, epistemic_status FROM state_entries
       WHERE type = 'constraint' AND section = 'standing-decisions'`);
    let rows;
    try { rows = statement.all().filter(isCurrentStartRow); } finally { statement.finalize(); }
    const long = rows.filter(row => limitReach(row.tags) === 'full' && (row.estimated_tokens ?? 0) > LONG_LIMIT_TOKENS)
      .sort((a, b) => (b.estimated_tokens ?? 0) - (a.estimated_tokens ?? 0) || (a.entry_id < b.entry_id ? -1 : a.entry_id > b.entry_id ? 1 : 0));
    longLimits = { count: long.length, items: long.slice(0, 10).map(row => ({ entry_id: row.entry_id, title: row.title, estimated_tokens: row.estimated_tokens })) };
    untaggedLimits = rows.filter(row => limitReachTag(row.tags) === null).length;
    scopedWithoutTriggers = rows.filter(row => limitReach(row.tags) === 'scoped' && triggerPhrases(row.triggers).length === 0).length;
  } catch (error) {
    const failed = { error: error instanceof Error ? error.message : String(error) };
    longLimits = failed; untaggedLimits = failed; scopedWithoutTriggers = failed;
  }
  return {
    awaiting_summary: report(`SELECT entry_id, title, estimated_tokens FROM state_entries WHERE ${PENDING_SUMMARY_WHERE}`,
      'estimated_tokens DESC, entry_id ASC', [...ENTRY_TYPES]),
    oversized: report(`SELECT entry_id, title, estimated_tokens FROM state_entries WHERE ${current} AND estimated_tokens > ${OVERSIZED_ENTRY_TOKENS} AND (section IS NULL OR section NOT IN (${longByDesignSections}))`,
      'estimated_tokens DESC, entry_id ASC'),
    long_by_design: longByDesign,
    high_merge_generation: report(`SELECT entry_id, title, merge_generation FROM state_entries WHERE ${current} AND merge_generation >= 3`,
      'merge_generation DESC, entry_id ASC'),
    identical_content: report(`SELECT content_hash, COUNT(*) AS member_count, MAX(created_at) AS newest FROM state_entries
      WHERE ${identicalWhere} GROUP BY content_hash HAVING COUNT(*) > 1`, 'newest DESC, content_hash ASC', [], row => ({
      content_hash: row.content_hash, member_count: row.member_count,
      entry_ids: db.query<{ entry_id: string }, [string]>(`SELECT entry_id FROM state_entries
        WHERE ${identicalWhere} AND content_hash = ? ORDER BY created_at DESC, entry_id ASC LIMIT 5`).all(row.content_hash).map(member => member.entry_id),
    })),
    fragment_cluster: report(`SELECT subject_type, subject_id, COUNT(*) AS member_count, AVG(estimated_tokens) AS avg_tokens
      FROM state_entries WHERE ${current} AND subject_type IS NOT NULL
      GROUP BY subject_type, subject_id HAVING COUNT(*) >= ${FRAGMENT_ENTRY_COUNT_THRESHOLD} AND AVG(estimated_tokens) < ${FRAGMENT_AVG_TOKEN_THRESHOLD}`,
      'member_count DESC, subject_type ASC, subject_id ASC', [], row => ({
        subject_type: row.subject_type, subject_id: row.subject_id, member_count: row.member_count, avg_tokens: row.avg_tokens,
        entry_ids: db.query<{ entry_id: string }, [string, string | null]>(`SELECT entry_id FROM state_entries
          WHERE ${current} AND subject_type = ? AND subject_id IS ? ORDER BY created_at ASC, entry_id ASC LIMIT 5`)
          .all(row.subject_type, row.subject_id).map(member => member.entry_id),
      })),
    carried_unrenewed: carriedUnrenewed,
    long_limits: longLimits,
    untagged_limits: untaggedLimits,
    scoped_without_triggers: scopedWithoutTriggers,
    maintenance: maintenanceStatus(db, options.maintenanceNotice ?? 'unknown'),
  };
}

/** CP-stm-106: explicit on-demand derived-data audit; no migrations, embedding or body/history/FTS edits. */
export async function auditProjectVectorCurrency(db: Database, options: {
  repair?: boolean; tables?: readonly string[]; signal?: AbortSignal;
} = {}) {
  const repair = options.repair === true;
  const result = { schema: 'sams.vector-audit/1', mode: repair ? 'repair' : 'check',
    observed_at: localOffsetTime(Date.now()), interrupted: false,
    tables: {} as Record<string, Awaited<ReturnType<typeof auditVectorCurrency>>>,
    skipped: {} as Record<string, string>,
    boundary: 'Derived provenance, physical vectors and embedding status only; no embedding, re-spacing, primary content/history/FTS edits or GPU restart.' };
  const stamp = db.query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version=?')
    .get(VECTOR_PROVENANCE_MIGRATION_VERSION);
  const conflict = vectorProvenanceSlotConflict(db);
  if (!stamp || stamp.name !== VECTOR_PROVENANCE_MIGRATION_NAME || conflict || !vectorProvenanceAvailable(db)) {
    throw new Error(`Vector audit refused: ${conflict ?? 'not_migrated; open this project with the compatible SAMS build first'}`);
  }
  // CP-stm-108: per-space families are audited only where they exist (an unswitched project's audit is unchanged).
  const families = [...new Set(options.tables ?? familiesInDatabase(db).map(family => family.id))];
  for (const id of families) if (!vectorFamily(id)) throw new Error(`Vector audit refused: unregistered family ${id}`);
  const missing = missingProvenanceTriggers(db).filter(trigger => families.includes(trigger.table));
  if (repair && missing.length) throw new Error('Vector audit repair refused: provenance triggers are missing or changed; open the project with the compatible SAMS build to reinstall them before repair');
  const wasQueryOnly = db.query<{ query_only: number }, []>('PRAGMA query_only').get()?.query_only === 1;
  if (!repair && !wasQueryOnly) db.exec('PRAGMA query_only=ON');
  try {
    for (const id of families) {
      if (options.signal?.aborted) { result.interrupted = true; break; }
      const family = vectorFamily(id)!;
      if (!vectorFamilySourcesPresent(db, family)) { result.skipped[id] = 'source_tables_missing'; continue; }
      const auditOptions = { repair, signal: options.signal };
      result.tables[id] = await auditVectorCurrency(db, id, auditOptions);
      if (options.signal?.aborted || result.tables[id]!.interrupted) { result.interrupted = true; break; }
    }
    // Receipt contains counts only. A check never writes a receipt or clears a checking flag.
    if (repair && !result.interrupted) db.query(`INSERT INTO project_meta(key,value) VALUES ('vector_audit_last_result',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`).run(JSON.stringify(result));
    return result;
  } finally { if (!repair && !wasQueryOnly) db.exec('PRAGMA query_only=OFF'); }
}
