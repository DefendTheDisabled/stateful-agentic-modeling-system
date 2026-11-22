import type { OversizedMessageRead } from './session-embeddings.js';

/** Status can still read persisted progress written before native indexing. */
export const SESSION_INDEX_LAST_RUN_KEY = 'session_index_last_run';
export const SESSION_INDEX_LAST_FULL_RUN_KEY = 'session_index_last_full_run';

export type SessionIndexRunTrigger = 'startup' | 'maintenance' | 'on_demand';

export type SessionIndexRunStart =
  | 'background_started'
  | 'background_running'
  | 'skipped_no_session_scope'
  | 'skipped_no_session_db'
  | 'skipped_v2_suspected'
  | 'skipped_disposed';

export type SessionIndexRunSteps = 'full' | 'cleanup_only' | 'pending_only';

export interface SessionIndexRunStartOptions {
  /** Maintenance Task 6 when Task 5 deferred session work: only orphan cleanup. */
  cleanupOnly?: boolean;
  /** Recovery only: no classification, cleanup, catch-up or completed-row reindex. */
  pendingOnly?: boolean;
}

/** Persisted Stage A shape, for interpreting historical health records. */
export interface SessionIndexRunSummary {
  stage: 'A';
  trigger: SessionIndexRunTrigger;
  steps: SessionIndexRunSteps;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  outcome: 'complete' | 'error' | 'deferred_busy';
  error?: string;
  cleanup: { ran: boolean; orphan_sessions: number; deleted_rows: number; deleted_sessions: number };
  classification: {
    ran: boolean; examined: number; admitted: number; withheld: number; source_absent: number;
    reexamined: number; pending_sessions: number | null; state: string | null;
  };
  batch: {
    slices: number;
    fetches: number;
    fetch_ms_max: number;
    fetch_ms_total: number;
    fetched: number;
    consumed: number;
    processed: number;
    fts_rows_written: number;
    skipped: number;
    withheld: number;
    refused: number;
    other_roles: number;
    already_indexed: number;
    oversized_reads: OversizedMessageRead[];
    oversized_count: number;
    oversized_ms_max: number;
    oversized_ms_total: number;
  };
  drain: {
    ran: boolean; passes: number; embedded: number; pending_remaining: number | null; write_failed: boolean;
    claims_stranded: number;
  };
  busy: { deferrals: number; waited_ms: number };
  slices: { count: number; longest_ms: number; over_50ms: number; work_ms: number; rest_ms: number };
}

export interface SessionIndexRunner {
  /** Start a run unless one is running for this database. Never awaits the run. */
  start(trigger: SessionIndexRunTrigger, options?: SessionIndexRunStartOptions): SessionIndexRunStart;
  /** Await this runner's pending-only pass under the same project/process single-flight key. */
  resumePending(): Promise<number>;
  /** Resolves when this instance's current run (if any) has finished. */
  whenIdle(): Promise<void>;
}

export type SessionIndexRunStarter = SessionIndexRunner['start'];
