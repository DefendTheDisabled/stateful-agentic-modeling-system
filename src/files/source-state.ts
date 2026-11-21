/** CP-stm-111: structural source readiness, not a per-event queue or a vector lifecycle. */
import type { Database } from 'bun:sqlite';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';
import { FILE_SOURCE_STATE_KEY, FILE_LAYOUT_MIGRATION_VERSION, fileLayoutColumnsPresent, missingFileLayoutGuards, FILE_VALID_SPAN_SQL } from '../core/file-layout-schema.js';
import { fileRow, fileRun, fileWrite } from './db.js';
import type { FileScope, FileExclusionReason } from './scope.js';

export interface FileRemovalCounts { manifests: number; chunks: number }
export type FileRemovalReason = FileExclusionReason | 'missing';
export interface FileIndexRemovals extends FileRemovalCounts {
  /** Absent on pre-N+2 receipts: not recorded, never inferred as zero. */
  by_reason?: Partial<Record<FileRemovalReason, FileRemovalCounts>>;
}

export type FileSourcePhase = 'pending' | 'reconciling' | 'ready' | 'error';
export interface FileProducerToken {
  layout_version: number;
  layout_generation: number;
  scope_generation: number;
  policy_fingerprint: string;
}
export interface FileSourceReceipt extends FileProducerToken {
  v: 1;
  state: FileSourcePhase;
  first_reconciled: boolean;
  sampled_at: string | null;
  reconciled_at: string | null;
  unresolved_scopes: number;
  unresolved_scope_samples: { path: string; code: string }[];
  excluded_files_observed: Record<string, number>;
  pruned_dirs: Record<string, number>;
  removed_from_index: FileIndexRemovals;
  vector_cleanup_pending: boolean;
  selected_files_observed: number | null;
  reason?: string;
  /**
   * Release item L (K-13): set when this project's file watch was lost (a root or child watch closed on error, a
   * child failed to arm, or the watcher failed to start). Edits after `since` may be unindexed until the next
   * startup reconcile; the next successful watcher start clears it. Absent while the watch is live or unknown.
   */
  watch?: FileWatchLoss;
}
export interface FileWatchLoss { state: 'lost'; since: string; reason: string }
export interface FileSourceState extends FileSourceReceipt {
  selected_files: number | null;
  indexed_files: number | null;
  blank_files: number | null;
  pending_files: number | null;
  exception_files: number | null;
  /** K-02: selected files over the size limit, recorded as omitted; not exceptions. */
  oversize_files: number | null;
  unclassified_errors: number | null;
  current_chunks: number | null;
  legacy_files: number | null;
  invalid_spans: number | null;
  decode_lossy_files: number | null;
  exception_bound: number | null;
  exception_bound_ok: boolean;
  schema_available: boolean;
}

const emptyReceipt = (): FileSourceReceipt => ({
  v: 1, layout_version: FILE_INDEX_LAYOUT_VERSION, layout_generation: 0, scope_generation: 0,
  policy_fingerprint: '', state: 'pending', first_reconciled: false, sampled_at: null, reconciled_at: null,
  unresolved_scopes: 0, unresolved_scope_samples: [], excluded_files_observed: {}, pruned_dirs: {},
  removed_from_index: { manifests: 0, chunks: 0 },
  vector_cleanup_pending: false,
  selected_files_observed: null,
});

export class FileSourceStateError extends Error {
  constructor(readonly code: 'source_state_invalid' | 'source_schema_unavailable' | 'stale_file_producer') {
    super(`CP111_${code.toUpperCase()}`);
  }
}

export function readFileSourceReceipt(db: Database): FileSourceReceipt | null {
  const hasMeta = fileRow(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_meta'");
  if (!hasMeta) return null;
  const row = fileRow<{ value: string }>(db, 'SELECT value FROM project_meta WHERE key=?', FILE_SOURCE_STATE_KEY);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as FileSourceReceipt;
    if (parsed.v !== 1 || parsed.layout_version !== FILE_INDEX_LAYOUT_VERSION
      || !Number.isSafeInteger(parsed.layout_generation) || parsed.layout_generation < 0
      || !Number.isSafeInteger(parsed.scope_generation) || parsed.scope_generation < 0
      || typeof parsed.policy_fingerprint !== 'string' || typeof parsed.first_reconciled !== 'boolean'
      || !['pending', 'reconciling', 'ready', 'error'].includes(parsed.state)) throw new Error();
    return { ...emptyReceipt(), ...parsed };
  } catch { throw new FileSourceStateError('source_state_invalid'); }
}

function saveReceipt(db: Database, value: FileSourceReceipt): void {
  fileRun(db, `INSERT INTO project_meta(key,value,modified_at) VALUES(?,?,datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=excluded.modified_at`,
  FILE_SOURCE_STATE_KEY, JSON.stringify(value));
}

/** Migration/fresh fixture initialisation only. Existing history is never cleared. */
export function initialiseFileSourceReadiness(db: Database): void {
  if (!readFileSourceReceipt(db)) saveReceipt(db, emptyReceipt());
}

const sameToken = (value: FileSourceReceipt | null, token: FileProducerToken): boolean => value !== null
  && value.layout_version === token.layout_version && value.layout_generation === token.layout_generation
  && value.scope_generation === token.scope_generation && value.policy_fingerprint === token.policy_fingerprint;

/** A read-only commit fence; callers do not borrow the database's fingerprint as their own. */
export function fileProducerMatches(db: Database, token: FileProducerToken): boolean {
  return sameToken(readFileSourceReceipt(db), token);
}

export function assertFileProducer(db: Database, token: FileProducerToken): void {
  if (!fileProducerMatches(db, token)) throw new FileSourceStateError('stale_file_producer');
}

/**
 * Starting windows may choose a new policy. Ordinary writers attach only to their
 * own policy; they cannot undo a newer window's receipt. Same-policy starts join.
 */
export function attachFileProducer(db: Database, scope: FileScope, options: { startup?: boolean; repair?: boolean } = {}): FileProducerToken {
  if (!fileLayoutColumnsPresent(db)) throw new FileSourceStateError('source_schema_unavailable');
  const attached = readFileSourceReceipt(db);
  if (attached && attached.policy_fingerprint === scope.fingerprint && !options.repair
    && ['ready', 'reconciling'].includes(attached.state)) return {
      layout_version: attached.layout_version, layout_generation: attached.layout_generation,
      scope_generation: attached.scope_generation, policy_fingerprint: attached.policy_fingerprint };
  return fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!previous && fileRow(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) {
      const stamped = fileRow(db, 'SELECT 1 FROM schema_migrations WHERE version=?', FILE_LAYOUT_MIGRATION_VERSION);
      if (stamped) throw new FileSourceStateError('source_state_invalid');
    }
    if (previous && previous.policy_fingerprint !== scope.fingerprint && !options.startup) {
      throw new FileSourceStateError('stale_file_producer');
    }
    const before = previous ?? emptyReceipt();
    const changedPolicy = before.policy_fingerprint !== scope.fingerprint;
    const structural = !previous || changedPolicy || before.state === 'pending' || (options.startup === true && before.state === 'error')
      || (options.repair === true && before.state !== 'reconciling');
    if (!structural) return { layout_version: before.layout_version, layout_generation: before.layout_generation,
      scope_generation: before.scope_generation, policy_fingerprint: before.policy_fingerprint };
    const next: FileSourceReceipt = { ...before, layout_version: FILE_INDEX_LAYOUT_VERSION,
      layout_generation: before.layout_generation + 1,
      scope_generation: before.scope_generation + (changedPolicy ? 1 : 0), policy_fingerprint: scope.fingerprint,
      state: 'reconciling', reason: changedPolicy ? 'policy_or_layout' : 'source_repair', sampled_at: null,
      unresolved_scopes: 0, unresolved_scope_samples: [], excluded_files_observed: {}, pruned_dirs: {},
      removed_from_index: { manifests: 0, chunks: 0 } };
    next.selected_files_observed = null;
    saveReceipt(db, next);
    return { layout_version: next.layout_version, layout_generation: next.layout_generation,
      scope_generation: next.scope_generation, policy_fingerprint: next.policy_fingerprint };
  });
}

/** Scan summary only; the full path worklist stays in the producer, not in project_meta. */
export function publishFileSourceScan(db: Database, token: FileProducerToken, scan: {
  unresolved: { path: string; code: string }[];
  excluded_files_observed: Record<string, number>;
  pruned_dirs: Record<string, number>;
  removed_from_index?: FileIndexRemovals;
  selected_files?: number;
}): boolean {
  return fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!sameToken(previous, token)) return false;
    saveReceipt(db, { ...previous!, sampled_at: new Date().toISOString(), unresolved_scopes: scan.unresolved.length,
      unresolved_scope_samples: scan.unresolved.slice(0, 10), excluded_files_observed: scan.excluded_files_observed,
      pruned_dirs: scan.pruned_dirs, removed_from_index: scan.removed_from_index ?? previous!.removed_from_index,
      selected_files_observed: scan.selected_files ?? previous!.selected_files_observed });
    return true;
  });
}

/** Read-only in CP108 check/commit. No scan, migration, revision or readiness mutation. */
export function fileSourceState(db: Database, options: { verifySpans?: boolean } = {}): FileSourceState {
  let receipt: FileSourceReceipt;
  let corrupt = false;
  try {
    const existing = readFileSourceReceipt(db);
    if (!existing && fileRow(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      && fileRow(db, 'SELECT 1 FROM schema_migrations WHERE version=?', FILE_LAYOUT_MIGRATION_VERSION)) {
      throw new FileSourceStateError('source_state_invalid');
    }
    receipt = existing ?? emptyReceipt();
  }
  catch { receipt = { ...emptyReceipt(), state: 'error', first_reconciled: true, reason: 'source_state_invalid' }; corrupt = true; }
  const unavailable: FileSourceState = { ...receipt, selected_files: null, indexed_files: null, blank_files: null,
    pending_files: null, exception_files: null, oversize_files: null, unclassified_errors: null, current_chunks: null, legacy_files: null,
    invalid_spans: null, decode_lossy_files: null, exception_bound: null, exception_bound_ok: false, schema_available: false };
  if (corrupt || !fileLayoutColumnsPresent(db)) return unavailable;
  if (missingFileLayoutGuards(db).length) return { ...unavailable, state: 'error', reason: 'source_guards_unavailable' };
  // K-02: a known 'size' error is a policy omission, not a failure: counted as oversize, never as an exception
  // (exception_bound_ok gates space switches) or as legacy/unconverted work.
  const counts = fileRow<{ selected: number; indexed: number; blank: number; pending: number; errors: number; oversize: number;
    unclassified: number; repair: number; legacy: number; lossy: number; settled: number; chunks: number }>(db, `WITH m AS (
      SELECT *, CASE WHEN index_status='error' AND json_valid(error_message)
        THEN json_extract(error_message,'$.v')=1 AND json_extract(error_message,'$.policy')=?
          AND json_extract(error_message,'$.kind') IN ('decode','access','processing','size')
          AND json_extract(error_message,'$.revision')=source_revision ELSE 0 END AS known_error
      FROM project_file_manifest),
    s AS (SELECT *, CASE WHEN COALESCE(known_error,0) THEN json_extract(error_message,'$.kind')='size' ELSE 0 END AS size_error FROM m)
    SELECT COALESCE(SUM(scope_generation=?),0) AS selected,
      COALESCE(SUM(layout_version=? AND scope_generation=?),0) AS indexed,
      COALESCE(SUM(layout_version=? AND scope_generation=? AND chunk_count=0),0) AS blank,
      COALESCE(SUM(scope_generation=? AND index_status IN ('pending','dirty')),0) AS pending,
      COALESCE(SUM(scope_generation=? AND index_status='error' AND NOT size_error),0) AS errors,
      COALESCE(SUM(scope_generation=? AND size_error),0) AS oversize,
      COALESCE(SUM(index_status='error' AND NOT COALESCE(known_error,0)),0) AS unclassified,
      COALESCE(SUM((layout_version<>? OR scope_generation<>?) AND NOT COALESCE(known_error,0)),0) AS repair,
      COALESCE(SUM(layout_version<>? AND NOT size_error),0) AS legacy,
      COALESCE(SUM(layout_version=? AND scope_generation=? AND decode_lossy=1),0) AS lossy,
      COALESCE(SUM(scope_generation=? AND (layout_version=? OR COALESCE(known_error,0))),0) AS settled,
      COALESCE(SUM(CASE WHEN layout_version=? AND scope_generation=? THEN chunk_count ELSE 0 END),0) AS chunks FROM s`,
    receipt.policy_fingerprint, receipt.scope_generation,
    FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation, FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation,
    receipt.scope_generation, receipt.scope_generation, receipt.scope_generation, FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation,
    FILE_INDEX_LAYOUT_VERSION, FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation, receipt.scope_generation, FILE_INDEX_LAYOUT_VERSION,
    FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation)!;
  const chunks = options.verifySpans === false ? { current: counts.chunks, invalid: null } : fileRow<{ current: number; invalid: number }>(db, `SELECT
    COALESCE(SUM(m.layout_version=? AND m.scope_generation=? AND ${FILE_VALID_SPAN_SQL}),0) AS current,
    COALESCE(SUM(CASE WHEN ${FILE_VALID_SPAN_SQL} THEN 0 ELSE 1 END),0) AS invalid
    FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id`, FILE_INDEX_LAYOUT_VERSION, receipt.scope_generation)!;
  const exceptionBound = Math.max(1, Math.min(10, Math.ceil(counts.selected / 1000)));
  const state = receipt.state === 'ready' && receipt.first_reconciled && counts.repair > 0 ? 'pending' : receipt.state;
  const knownSelected = state === 'reconciling' ? Math.max(counts.selected, receipt.selected_files_observed ?? 0) : counts.selected;
  return { ...receipt, state, selected_files: knownSelected, indexed_files: counts.indexed, blank_files: counts.blank,
    pending_files: Math.max(counts.pending, state === 'reconciling' ? knownSelected - counts.settled : 0), exception_files: counts.errors,
    oversize_files: counts.oversize, unclassified_errors: counts.unclassified,
    current_chunks: chunks.current, legacy_files: counts.legacy, invalid_spans: chunks.invalid,
    decode_lossy_files: counts.lossy, exception_bound: exceptionBound,
    exception_bound_ok: state === 'ready' && receipt.unresolved_scopes === 0 && counts.unclassified === 0 && counts.errors <= exceptionBound,
    schema_available: true };
}

/** Complete only this generation; known source gaps are disclosed, not confused with vector coverage. */
export function publishFileSourceReady(db: Database, token: FileProducerToken): boolean {
  return fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!sameToken(previous, token)) return false;
    if (previous!.state === 'error') return false;
    if (previous!.sampled_at === null) return false;
    const cheap = fileSourceState(db, { verifySpans: false });
    if (!cheap.schema_available || cheap.pending_files! > 0) return false;
    // Exact source guards + the atomic producer certificate establish row validity.
    // A publication needs a current manifest snapshot, not a full body-table scan
    // while holding SQLite's write lock. Full span counts remain the default
    // read-only check/status interface for the composed switch.
    const view = cheap;
    if (!view.schema_available || view.pending_files! > 0) return false;
    // Invalid rows belonging to a recorded exception remain physically retained,
    // but no unconverted work may be called complete.
    const work = fileRow<{ n: number }>(db, `SELECT COUNT(*) AS n FROM project_file_manifest WHERE
      (layout_version<>? OR scope_generation<>?) AND NOT COALESCE((CASE WHEN index_status='error' AND json_valid(error_message)
        THEN json_extract(error_message,'$.v')=1 AND json_extract(error_message,'$.policy')=?
        AND json_extract(error_message,'$.kind') IN ('decode','access','processing','size')
        AND json_extract(error_message,'$.revision')=source_revision ELSE 0 END),0)`,
    FILE_INDEX_LAYOUT_VERSION, token.scope_generation, token.policy_fingerprint)?.n ?? 0;
    if (work > 0) return false;
    const noUsableSource = view.current_chunks === 0 && view.exception_files! > 0;
    saveReceipt(db, { ...previous!, state: noUsableSource ? 'error' : 'ready', first_reconciled: true,
      reconciled_at: new Date().toISOString(), reason: noUsableSource ? 'no_valid_nonblank_source' : undefined });
    return !noUsableSource;
  });
}

/** Restore/derived repair clears readiness, preserving first-reconciliation history and counters. */
export function resetFileSourceReadiness(db: Database, reason: string): void {
  fileWrite(db, () => {
  const previous = readFileSourceReceipt(db);
  if (previous) saveReceipt(db, { ...previous, state: 'pending', reason });
  });
}

export function failFileSourceRun(db: Database, token: FileProducerToken, reason: string): boolean {
  return fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!sameToken(previous, token)) return false;
    saveReceipt(db, { ...previous!, state: 'error', reason });
    return true;
  });
}

/**
 * K-13: record that live file updates stopped. Keeps the first loss's time; readiness and generations are untouched
 * (a 'pending' reset would make the next writer start a new generation). False when there is no receipt yet.
 */
export function markFileWatchLost(db: Database, reason: string, since = new Date().toISOString()): boolean {
  return fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!previous) return false;
    if (previous.watch?.state === 'lost') return true;
    saveReceipt(db, { ...previous, watch: { state: 'lost', since, reason } });
    return true;
  });
}

/**
 * K-13: clear the loss a start has caught up — only that record (same time and reason), and only while the
 * starting producer still owns the receipt. Reads nothing else; writes only when that loss is still recorded.
 */
export function clearFileWatchLost(db: Database, token: FileProducerToken, loss: { since: string; reason: string }): void {
  const matches = (receipt: FileSourceReceipt | null) => sameToken(receipt, token)
    && receipt!.watch?.since === loss.since && receipt!.watch?.reason === loss.reason;
  if (!matches(readFileSourceReceipt(db))) return;
  fileWrite(db, () => {
    const previous = readFileSourceReceipt(db);
    if (!matches(previous)) return;
    const { watch: _cleared, ...rest } = previous!;
    saveReceipt(db, rest);
  });
}

/** A source-cleanup diagnostic, not a second per-space work queue. CP108 owns eligibility. */
export function markFileVectorCleanup(db: Database, pending: boolean): void {
  // One atomic field update cannot restore a stale window's policy/generation.
  fileRun(db, `UPDATE project_meta SET value=json_set(value,'$.vector_cleanup_pending',json(?)),modified_at=datetime('now')
    WHERE key=? AND json_valid(value) AND COALESCE(json_extract(value,'$.vector_cleanup_pending'),0)<>?`,
  JSON.stringify(pending), FILE_SOURCE_STATE_KEY, Number(pending));
}
