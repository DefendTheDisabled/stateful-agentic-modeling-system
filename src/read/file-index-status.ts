/** CP111 source health is not vector coverage. Metadata-only, bounded examples, no crawl. */
import type { Database } from 'bun:sqlite';
import { fileSourceState } from '../files/source-state.js';
import { fileRows } from '../files/db.js';
import { FileScope, normaliseRootExclusions, rootExclusionFilter, type FileScopeConfig } from '../files/scope.js';
import { unembeddableCounts } from '../embedding/unembeddable.js';

/**
 * Design audit SAMS-03 (review round 1): the calling home's view of a project's stored file index. `rootExclusions` are
 * its excluded folders inside the project (core/root-exclusions.ts); 'refused' when it does not admit the project's
 * folder at all. A file there is never named in the examples, under any spelling (`root`, the project folder, is where a
 * name that could be another spelling of one is looked up: files/scope.ts rootExclusionFilter); the counts stay those of
 * the stored index.
 */
export function fileIndexStatus(db: Database, ownConfig?: Partial<FileScopeConfig>,
  rootExclusions?: readonly string[] | 'refused', root?: string): Record<string, unknown> {
  const state = fileSourceState(db);
  const folders = rootExclusions === 'refused' ? [] : normaliseRootExclusions(rootExclusions);
  const withheld = rootExclusionFilter(root, folders);
  const named = (path: string) => rootExclusions !== 'refused' && !withheld?.(path);
  const examples: { path: string; kind: string; code: string }[] = [];
  try {
    // The first ten by name, as before; those this home may not name are left out, not replaced.
    for (const row of rootExclusions === 'refused' ? [] : fileRows<{ file_path: string; error_message: string | null }>(db,
      "SELECT file_path,error_message FROM project_file_manifest WHERE index_status='error' ORDER BY file_path LIMIT 10")) {
      if (!named(row.file_path)) continue;
      let kind = 'unclassified', code = 'unclassified';
      try { const error = JSON.parse(row.error_message ?? ''); if (error.v === 1) {
        kind = ['decode', 'access', 'processing', 'integrity', 'size'].includes(error.kind) ? error.kind : 'unclassified';
        code = typeof error.code === 'string' && /^[A-Za-z0-9_:-]{1,80}$/.test(error.code) ? error.code : 'unclassified';
      } } catch { /* legacy messages are never copied into status */ }
      examples.push({ path: row.file_path, kind, code });
    }
  } catch { /* schema/source counts below already disclose unavailable data */ }
  let effective: Partial<FileScopeConfig> | null = ownConfig?.file_include_patterns ? ownConfig : null;
  if (!effective) {
    try {
      const snapshot = fileRows<{ key: string; value: string }>(db, `SELECT key,value FROM effective_config_snapshot
        WHERE key IN ('file_include_patterns','file_exclude_patterns','file_scope_exclude_patterns','file_scope_allow_patterns',
          'file_index_code_extensions','file_category_suffixes','file_authority_patterns')`);
      if (snapshot.length) effective = Object.fromEntries(snapshot.map(row => [row.key, JSON.parse(row.value)]));
    } catch { effective = null; }
  }
  const policy = effective ? new FileScope(effective) : null;
  return {
    layout_version: state.layout_version, layout_generation: state.layout_generation, scope_generation: state.scope_generation,
    policy_fingerprint: state.policy_fingerprint || 'unknown', phase: state.state,
    first_reconciled: state.first_reconciled, sampled_at: state.sampled_at, last_reconciled_at: state.reconciled_at,
    scope: policy ? { hard: policy.config.file_exclude_patterns, soft: policy.config.file_scope_exclude_patterns,
      allow: policy.config.file_scope_allow_patterns, include: policy.config.file_include_patterns,
      code_extensions: policy.config.file_index_code_extensions } : 'unknown',
    ...(ownConfig?.file_include_patterns && state.policy_fingerprint ? {
      this_window_policy: policy!.fingerprint === state.policy_fingerprint ? 'current'
        : 'older_or_different; reopen this window to resume file production' } : {}),
    selected_files_known: state.selected_files, indexed_files: state.indexed_files, blank_files: state.blank_files,
    pending_source_files: state.pending_files, exception_files: state.exception_files, current_chunks: state.current_chunks,
    // K-02: files omitted by the size limit (kind 'size' in examples); not exceptions, so they never defer a switch.
    // Present only when there are any, so a status without omissions keeps its earlier bytes. The cap shown is this
    // window's own configuration (like this_window_policy); each omission records the cap that produced it.
    ...((state.oversize_files ?? 0) > 0 ? { oversize_files: state.oversize_files,
      ...(policy && ownConfig?.file_include_patterns ? { this_window_max_source_bytes: policy.config.file_index_max_bytes } : {}) } : {}),
    legacy_or_unconverted_files: state.legacy_files, invalid_or_legacy_spans: state.invalid_spans,
    oversized_chunks: state.invalid_spans === 0 ? 0 : 'unknown (legacy UTF-16 sizes are not read on a status call)',
    decode_lossy_files: state.decode_lossy_files, unresolved_scopes: state.unresolved_scopes,
    unresolved_scope_examples: state.unresolved_scope_samples.filter(sample => named(sample.path)),
    excluded_files_observed: state.excluded_files_observed,
    pruned_dirs: { counts: state.pruned_dirs, contents: 'not enumerated' }, removed_from_index: state.removed_from_index,
    exception_bound: state.exception_bound, exception_bound_ok: state.exception_bound_ok,
    ...(state.unresolved_scopes > 0 ? { switch_deferral: 'Restore source access or deliberately exclude the unresolved scope; its unknown size cannot pass the automatic-switch bound.' }
      : (state.unclassified_errors ?? 0) > 0 ? { switch_deferral: 'Unclassified source failures need inspection or a successful retry before an automatic switch.' }
      : state.exception_files !== null && state.exception_bound !== null && state.exception_files > state.exception_bound
        ? { switch_deferral: 'Source exceptions exceed the automatic-switch bound; restore access or deliberately exclude affected sources after inspecting the examples.' } : {}),
    // K-13: present only while a lost file watch is recorded (cleared by the next successful start).
    ...(state.watch ? { watch: state.watch } : {}),
    examples, vector_cleanup_pending: state.vector_cleanup_pending,
    // SAMS-03: present only where this home excludes folders inside the project, or refuses its folder.
    ...(rootExclusions === 'refused' ? { excluded_folders: "This OpenCode home does not admit this project's folder, so no file of it is named here; the counts are of its stored index." }
      : folders.length ? { excluded_folders: "Files under this OpenCode home's projectRootsExclude folders are not named here, and file_search does not return them. Counts describe the stored index and may include files this home excludes." } : {}),
    vector_progress: 'See vector_provenance for per-space file coverage; source readiness does not establish inference completion.',
    // CP-stm-111 v0.5.1: pieces the model cannot read (refused before inference); still found by words.
    unembeddable_chunks: unembeddableCounts(db, 'vec_project_files'),
    ...(state.reason ? { reason: state.reason } : {}),
  };
}
