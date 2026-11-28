/** CP111 CPU source reconciliation. No inference, periodic crawl, or second source store. */
import type { Database } from 'bun:sqlite';
import { readdirSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { FileScope, fileIndexingOff, rootExclusionFilter } from './scope.js';
import { fileRows, fileRow, fileRun, fileWrite } from './db.js';
import { assignFileCategory, assignWriteAuthority, inferParserType } from './manifest.js';
import { processFile, removeIndexedFileWithCounts, sourceErrorRecord, terminalSourceError, type FileManifestSnapshot, type FileSourceFamilyOps, type ProcessFileResult } from './indexer.js';
import { attachFileProducer, assertFileProducer, fileSourceState, failFileSourceRun, publishFileSourceScan, type FileProducerToken,
  type FileIndexRemovals, type FileRemovalReason } from './source-state.js';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';

const turn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
/**
 * CP-111 §11 item 6 (session 2 decision, 2026-10-28): the legacy-manifest loop also yields once this much time has
 * passed since its last yield. One legacy removal on a database with vectors measured up to 0.3 s, and 64 of
 * them between count-based yields held the event loop for 1.41 s on state-model's first open.
 */
const LEGACY_LOOP_YIELD_BUDGET_MS = 100;
const errno = (error: unknown) => String((error as { code?: string }).code ?? 'enumeration_error');
const beneath = (path: string, prefix: string) => prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
export interface FileSourcePlan {
  scope: FileScope;
  producer: FileProducerToken;
  paths: string[];
  selected_files: number;
  unresolved: { path: string; code: string }[];
  root_failed: boolean;
  excluded_files_observed: Record<string, number>;
  pruned_dirs: Record<string, number>;
  removed_from_index: FileIndexRemovals;
}

/** Walk only metadata. All payload reads occur later through processFile's common guard. */
export async function planFileSourceReconciliation(db: Database, projectPath: string, scope: FileScope,
  options: { signal?: AbortSignal; familyOps?: FileSourceFamilyOps; yieldTurn?: () => Promise<void>;
    readDirectory?: (path: string) => Dirent[]; /** Test seam: the legacy loop's clock. */ now?: () => number } = {}): Promise<FileSourcePlan> {
  const before = fileSourceState(db, { verifySpans: false });
  const producer = attachFileProducer(db, scope, { startup: true,
    repair: before.first_reconciled && before.state === 'pending' });
  const plan: FileSourcePlan = { scope, producer, paths: [], selected_files: 0, unresolved: [], root_failed: false,
    excluded_files_observed: {}, pruned_dirs: {}, removed_from_index: { manifests: 0, chunks: 0, by_reason: {} } };
  // Release item M (K-03 c): with file indexing off nothing can be selected, so do not walk the
  // tree at all; the loop over existing manifests below still removes every indexed file.
  const selected = new Set<string>(), dirs = fileIndexingOff(scope.config) ? [] : [''];
  // SAMS-03 review round 2: a folder whose name could be another spelling of an excluded one (another case off Windows) is
  // looked up, so the walk does not list it either; files below one are refused by inspect() in any case.
  const withheld = rootExclusionFilter(projectPath, scope.config.file_root_exclusions);
  const yieldTurn = options.yieldTurn ?? turn;
  let units = 0;
  const stopped = () => { if (options.signal?.aborted) throw new Error('CP111_DISPOSED'); };
  while (dirs.length) {
    stopped(); const dir = dirs.pop()!;
    let entries;
    try { entries = options.readDirectory ? options.readDirectory(dir ? join(projectPath, dir) : projectPath)
      : readdirSync(dir ? join(projectPath, dir) : projectPath, { withFileTypes: true }); }
    catch (error) { plan.unresolved.push({ path: dir, code: errno(error) }); if (dir === '') plan.root_failed = true; continue; }
    for (const entry of entries) {
      stopped(); const path = dir ? `${dir}/${entry.name}` : String(entry.name);
      if (entry.isSymbolicLink()) { plan.excluded_files_observed.link = (plan.excluded_files_observed.link ?? 0) + 1; continue; }
      if (entry.isDirectory()) {
        const found = scope.classify(path, true);
        const outcome = found.selected && withheld?.(path) ? { selected: false as const, reason: 'hard_exclusion' as const } : found;
        if (outcome.selected) dirs.push(path);
        else plan.pruned_dirs[outcome.reason] = (plan.pruned_dirs[outcome.reason] ?? 0) + 1;
      } else if (entry.isFile()) {
        const outcome = scope.classify(path);
        if (outcome.selected) {
          try { if (scope.inspect(projectPath, path).selected) selected.add(path); }
          catch (error) { plan.unresolved.push({ path, code: errno(error) }); }
        } else plan.excluded_files_observed[outcome.reason] = (plan.excluded_files_observed[outcome.reason] ?? 0) + 1;
      }
      if (++units % 128 === 0) { await yieldTurn(); stopped(); }
    }
  }
  if (plan.root_failed) {
    failFileSourceRun(db, producer, 'root_enumeration_failed');
    publishFileSourceScan(db, producer, plan);
    return plan;
  }
  const existing = fileRows<FileManifestSnapshot & { file_path: string }>(db, 'SELECT * FROM project_file_manifest ORDER BY file_path');
  const unresolvedFile = (path: string) => plan.unresolved.some(scope => beneath(path, scope.path));
  const now = options.now ?? (() => performance.now());
  let lastYield = now();
  for (const old of existing) {
    stopped(); const eligible = scope.classify(old.file_path);
    let reason: FileRemovalReason = eligible.selected ? 'missing' : eligible.reason;
    let unknown = unresolvedFile(old.file_path);
    if (eligible.selected && !selected.has(old.file_path) && !unknown) {
      // A file may have appeared after its directory was observed. Metadata,
      // not absence from the earlier listing, decides deletion.
      try {
        const inspected = scope.inspect(projectPath, old.file_path);
        if (inspected.selected) selected.add(old.file_path);
        else reason = inspected.reason;
      }
      catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(errno(error))) { unknown = true; plan.unresolved.push({ path: old.file_path, code: errno(error) }); } }
    }
    if (!eligible.selected || (!unknown && !selected.has(old.file_path))) {
      const removed = removeIndexedFileWithCounts(db, old.file_path, producer, options.familyOps, old);
      if (removed.manifests > 0) {
        plan.removed_from_index.manifests += removed.manifests;
        plan.removed_from_index.chunks += removed.chunks;
        const counts = plan.removed_from_index.by_reason![reason] ??= { manifests: 0, chunks: 0 };
        counts.manifests += removed.manifests; counts.chunks += removed.chunks;
      }
    } else {
      if (unknown) selected.add(old.file_path); // known manifests, not a count of unknown descendants
      const parser = inferParserType(old.file_path, scope.config.file_index_code_extensions);
      const category = assignFileCategory(old.file_path, scope.config.file_category_suffixes);
      const authority = assignWriteAuthority(old.file_path, scope.config.file_authority_patterns);
      const needsRestamp = unknown || old.scope_generation !== producer.scope_generation || old.parser_type !== parser
        || old.file_category !== category || old.write_authority !== authority;
      // Routine starts must not compete for the write lock once per unchanged file.
      // A needed write still rechecks its captured revision under IMMEDIATE.
      if (needsRestamp) fileWrite(db, () => {
        assertFileProducer(db, producer);
        const current = fileRow<FileManifestSnapshot>(db, 'SELECT * FROM project_file_manifest WHERE id=?', old.id);
        if (!current || current.source_revision !== old.source_revision) return;
        const changed = current.scope_generation !== producer.scope_generation || current.parser_type !== parser
          || current.file_category !== category || current.write_authority !== authority;
        if (!changed && !unknown) return;
        const revision = current.source_revision + 1;
        // K-02: through the one precedence rule; a recorded size omission survives an unresolved scope.
        const error = unknown ? sourceErrorRecord(current, { kind: 'access', code: 'unresolved_scope', policy: producer.policy_fingerprint,
          revision, stat: null, hash: null }) : current.error_message;
        fileRun(db, `UPDATE project_file_manifest SET parser_type=?,file_category=?,write_authority=?,scope_generation=?,
          source_revision=?,layout_version=?,index_status=?,error_message=? WHERE id=? AND source_revision=?`,
          parser, category, authority, producer.scope_generation, revision,
          current.parser_type === parser ? current.layout_version : 0, unknown ? 'error' : current.index_status,
          error, old.id, current.source_revision);
      });
    }
    if (++units % 64 === 0 || now() - lastYield >= LEGACY_LOOP_YIELD_BUDGET_MS) { await yieldTurn(); stopped(); lastYield = now(); }
  }
  // K-02: the size limit is applied per file here, not through the fingerprint, so changing it re-plans no project.
  const limit = scope.config.file_index_max_bytes;
  for (const path of [...selected].sort()) {
    if (++units % 64 === 0) { await yieldTurn(); stopped(); }
    stopped(); if (unresolvedFile(path)) continue;
    const current = fileRow<FileManifestSnapshot>(db, 'SELECT * FROM project_file_manifest WHERE file_path=?', path);
    let terminal = false;
    // An omitted file is re-admitted once it changes or the limit rises above its size. A decode or processing error
    // stays terminal only while the file is within the limit: over it, processFile records the omission.
    if (current?.index_status === 'error') {
      try { terminal = terminalSourceError(current, statSync(join(projectPath, path)), scope.fingerprint, limit); }
      catch { terminal = false; }
    }
    if (!terminal && current?.layout_version === FILE_INDEX_LAYOUT_VERSION && current.scope_generation === producer.scope_generation
      && current.index_status === 'indexed') {
      try { const stat = statSync(join(projectPath, path));
        // A file indexed under a higher limit goes to processFile, which records its omission.
        terminal = current.file_mtime === stat.mtimeMs / 1000 && current.file_size === stat.size && stat.size <= limit;
      } catch { /* processing records a classified source error */ }
    }
    if (!terminal) plan.paths.push(path);
  }
  plan.selected_files = selected.size;
  publishFileSourceScan(db, producer, plan);
  return plan;
}

/** Same production per-file processor for startup and copy-only transition fixtures. */
export async function processFileSourcePlan(db: Database, projectPath: string, plan: FileSourcePlan, options: {
  signal?: AbortSignal; familyOps?: FileSourceFamilyOps; stopAfter?: number; onResult?: (path: string, result: ProcessFileResult) => void;
} = {}): Promise<{ processed: number; interrupted: boolean }> {
  let processed = 0;
  for (const path of plan.paths) {
    if (options.signal?.aborted || processed >= (options.stopAfter ?? Infinity)) return { processed, interrupted: true };
    const output = processFile(db, projectPath, path, plan.scope.config.file_category_suffixes,
      plan.scope.config.file_authority_patterns, plan.scope.config.file_index_code_extensions, null,
      { scope: plan.scope, producer: plan.producer, familyOps: options.familyOps });
    options.onResult?.(path, output); processed++;
    await turn();
  }
  return { processed, interrupted: false };
}
