/** Read validity is independent of queued work. No remote migration or content filesystem read. */
import type { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { FileScope, rootExclusionFilter, type FileScopeConfig } from './scope.js';
import { fileSourceState, readFileSourceReceipt } from './source-state.js';
import { fileLayoutColumnsPresent, FILE_VALID_SPAN_SQL } from '../core/file-layout-schema.js';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';
import { fileRows } from './db.js';
import type { FileIndexQualification, FileSearchOutput } from '../types.js';
export interface FileReadManifest {
  file_path: string; file_category: string; write_authority: string;
  file_mtime: number; file_size: number; index_status: string;
  layout_version?: number; scope_generation?: number; decode_lossy?: number;
}

const legacyNote = 'Legacy rows have not been rebuilt: scope rules are not yet applied, line ranges are approximate, and meaning may cover only a long chunk\'s first 2,048 UTF-16 units.';
const watchLossNote = (since: string) => `File watching stopped at ${since}; file changes since then may have been missed until SAMS next starts.`;

/** L-13.3: an already-established filter miss still owes recorded coverage gaps, not a new manifest census. */
export function filteredEmptyFileSearch(db: Database): FileSearchOutput {
  const empty = { results: [], total_matches: 0, truncated: false };
  let receipt;
  try { receipt = readFileSourceReceipt(db); } catch { return empty; }
  if (!receipt) return empty; // No usable receipt, not a claim of complete coverage.
  const watch = receipt.watch?.state === 'lost' ? receipt.watch : null;
  const legacy = !receipt.first_reconciled;
  if (!watch && !legacy && receipt.state === 'ready' && receipt.unresolved_scopes === 0) return empty;
  const notes = [...(legacy ? [legacyNote] : []), ...(watch ? [watchLossNote(watch.since)] : [])];
  return { ...empty, file_index: { phase: receipt.state, incomplete_source: true, exception_files: null,
    unresolved_scopes: receipt.unresolved_scopes, ...(legacy ? { legacy_layout: true } : {}),
    ...(watch ? { watch_lost: { since: watch.since, reason: watch.reason } } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}) } };
}

/** `sourceRoot` is the project folder the rows are of; with the home's excluded folders (SAMS-03), a stored name that could
 * be another spelling of one is looked up there before the row is admitted (files/scope.ts rootExclusionFilter). */
export function fileSourceReadContext(db: Database, config?: Partial<FileScopeConfig>, sourceRoot?: string) {
  const state = fileSourceState(db, { verifySpans: false }), columns = fileLayoutColumnsPresent(db), scope = new FileScope(config);
  const withheld = rootExclusionFilter(sourceRoot, scope.config.file_root_exclusions);
  // Bun SQLite has no JavaScript UDF API. Inspect metadata first, then one JSON
  // parameter rejects unsafe parents BEFORE projecting bodies. No cardinality-sized
  // bind list, temporary table or write to the (possibly foreign read-only) DB.
  const rejected = fileRows<{ id: string; file_path: string }>(db,
    'SELECT CAST(id AS TEXT) AS id,file_path FROM project_file_manifest')
    .filter(row => !scope.hardNameAllowed(row.file_path) || !!withheld?.(row.file_path)).map(row => row.id);
  const params = [JSON.stringify(rejected)];
  const currentSql = columns && state.schema_available
    ? `m.layout_version=${FILE_INDEX_LAYOUT_VERSION} AND m.scope_generation=${state.scope_generation}` : '0';
  // K-02: before the first reconcile, layout-0 rows are read as legacy rows, except a recorded size omission.
  const legacySql = !state.first_reconciled ? (columns ? `m.layout_version=0 AND (CASE WHEN m.index_status='error'
    AND json_valid(m.error_message) THEN json_extract(m.error_message,'$.kind') END) IS NOT 'size'` : '1') : '0';
  const manifestSql = `SELECT m.id FROM project_file_manifest m WHERE m.id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
    AND ((${currentSql}) OR (${legacySql}))`;
  // The producer's complete-partition certificate is invalidated by EVERY source
  // mutation; missing/changed guards disable current reads. Re-reading trailing
  // span columns for every eligible row adds no warrant and loses covering scans.
  const spanSql = '1';
  const oversize = state.oversize_files ?? 0;
  // K-13: the receipt records a lost file watch until the next successful start; edits since are unindexed.
  const watchLost = state.watch?.state === 'lost' ? state.watch : null;
  const notes = [
    ...(!state.first_reconciled ? [legacyNote] : []),
    // K-02: an over-limit file is omitted, so a search cannot find anything in it.
    ...(oversize > 0 ? [`${oversize} selected file${oversize === 1 ? ' is' : 's are'} larger than the file index's size limit (file_index_max_bytes) and ${oversize === 1 ? 'is' : 'are'} not searched.`] : []),
    ...(watchLost ? [watchLossNote(watchLost.since)] : []),
  ];
  const qualification: FileIndexQualification = { phase: !columns ? 'legacy_layout' : state.state,
    ...(!state.first_reconciled ? { legacy_layout: true as const } : {}),
    ...(state.state !== 'ready' || state.exception_files !== 0 || state.unresolved_scopes > 0 || oversize > 0 || watchLost
      ? { incomplete_source: true as const } : {}), exception_files: state.exception_files, unresolved_scopes: state.unresolved_scopes,
    ...(oversize > 0 ? { oversize_files: oversize } : {}),
    ...(watchLost ? { watch_lost: { since: watchLost.since, reason: watchLost.reason } } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}) };
  return { state, columns, manifestSql, spanSql, params, qualification,
    current: (manifest: FileReadManifest) => columns && state.schema_available && manifest.layout_version === FILE_INDEX_LAYOUT_VERSION
      && manifest.scope_generation === state.scope_generation };
}

/** At most the returned files are statted; a matching stat is not cryptographic freshness. */
export function fileReadFlags(manifest: FileReadManifest, root?: string): { index_state?: 'source_changed' | 'source_error' | 'source_unverified'; decode_lossy?: true } {
  const lossy = manifest.decode_lossy ? { decode_lossy: true as const } : {};
  if (manifest.index_status === 'error') return { ...lossy, index_state: 'source_error' };
  if (manifest.index_status === 'dirty' || manifest.index_status === 'pending') return { ...lossy, index_state: 'source_changed' };
  if (!root) return { ...lossy, index_state: 'source_unverified' };
  try {
    const stat = statSync(join(root, manifest.file_path));
    return stat.mtimeMs / 1000 !== manifest.file_mtime || stat.size !== manifest.file_size ? { ...lossy, index_state: 'source_changed' } : lossy;
  } catch { return { ...lossy, index_state: 'source_unverified' }; }
}
