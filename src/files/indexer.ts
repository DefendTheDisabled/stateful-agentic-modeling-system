/**
 * Incremental Re-Indexing Engine (§3.22)
 *
 * Guard/read/decode outside the write lock, then atomically publish an exact
 * source partition and its byte hash. Equal-text inputs retain IDs and vectors;
 * only unmatched inputs are deleted/inserted. Position-only work does not assign
 * body text or reset embedding status. The commit checks its observed preimage.
 *
 * ⚠ FTS5 sync is IMMEDIATE via SQLite triggers (INSERT/DELETE on project_files)
 * ⚠ vec0 embedding is BACKGROUND — chunks inserted with embedding_status='pending'
 * ⚠ Embedding uses search_document: prefix (same as state entries, §4.5)
 * ⚠ vec_project_files rowids match project_files.id (1:1 invariant)
 */

import { Database } from 'bun:sqlite';
import { closeSync, openSync, readSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import type { EmbeddingProvider, ParserType } from '../types.js';
import { computeFileHash, assignFileCategory, assignWriteAuthority, inferParserType } from './manifest.js';
import { getChunker } from './chunkers.js';
import { checkSpans } from '../embedding/text-spans.js';
import { decodeFileSource, FileSourceDecodeError } from './source-text.js';
import { FileScope, type FileScopeConfig } from './scope.js';
import { fileRow, fileRows, fileRun, fileWrite } from './db.js';
import { isSqliteBusy } from '../core/short-busy.js';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';
import { attachFileProducer, assertFileProducer, FileSourceStateError, markFileVectorCleanup, failFileSourceRun, fileSourceState, type FileProducerToken, type FileRemovalCounts } from './source-state.js';
import { FILE_VALID_SPAN_SQL } from '../core/file-layout-schema.js';
import { embedDrainBatch, markUnembeddable } from '../embedding/drain-batch.js';
import { canStoreInto, storeVector } from '../embedding/vector-space.js';
import { removeSpaceFamilyVectors, spaceFamilyOrphans } from '../embedding/space-families.js';
import { EMBEDDING_BATCH_SIZE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
import { samsDebug } from '../core/debug.js';

// ─── Section Hash ─────────────────────────────────────────────

function computeSectionHash(content: string): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(content);
  return hasher.digest('hex');
}

// ─── Row types ────────────────────────────────────────────────

export interface FileManifestSnapshot {
  id: number;
  file_hash: string;
  file_mtime: number;
  file_size: number;
  parser_type: ParserType;
  file_category: string;
  write_authority: string;
  layout_version: number;
  scope_generation: number;
  source_revision: number;
  decode_lossy: number;
  index_status: string;
  error_message: string | null;
}

interface StoredFileChunk {
  id: number; section_key: string; section_hash: string; chunk_index: number; chunk_content: string;
  line_start: number | null; line_end: number | null; section_heading: string | null;
  source_start_utf16: number | null; source_end_utf16: number | null;
}
interface DesiredFileChunk extends Omit<StoredFileChunk, 'id'> {}
export interface FileFamilyCleanup { removed: number; pending: boolean }
/** CP108 supplies the registered active/target/retained implementation at composition. */
export interface FileSourceFamilyOps {
  remove(db: Database, ids: readonly number[]): FileFamilyCleanup;
  cleanup(db: Database): FileFamilyCleanup;
}
export interface ProcessFileOptions {
  scope?: FileScope;
  producer?: FileProducerToken;
  familyOps?: FileSourceFamilyOps;
  /** Deterministic CAS/rollback test seam; runs after observation, before the transaction. */
  beforeCommit?: () => void;
  /** Test seam for the source read; receives the limit and may return more bytes than it, as a grown file would. */
  readBytes?: (path: string, maxBytes: number, expectedBytes: number) => Buffer;
  /** Test/diagnostic seam; consumers must not persist raw source in error messages. */
  onError?: (error: unknown) => void;
}
export type ProcessFileOutcome = 'indexed' | 'unchanged' | 'deleted' | 'excluded' | 'retry' | 'error' | 'stale_policy';
export interface ProcessFileResult { outcome: ProcessFileOutcome; inserted: number; reused: number; deleted: number }
const result = (outcome: ProcessFileOutcome, inserted = 0, reused = 0, deleted = 0): ProcessFileResult => ({ outcome, inserted, reused, deleted });

function tableExists(db: Database, name: string): boolean {
  return fileRow(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name) !== null;
}
function removeLegacyFileVectors(db: Database, ids: readonly (number | bigint)[]): FileFamilyCleanup {
  let removed = 0, pending = false;
  const physical = tableExists(db, 'vec_project_files');
  for (const id of ids) {
    if (physical) {
      try { removed += fileRun(db, 'DELETE FROM vec_project_files WHERE rowid=?', id).changes; }
      catch (error) { if (!/no such module|no such table|vtable constructor/i.test(String(error))) throw error; pending = true; }
    }
    for (const table of ['vector_provenance', 'vector_attribution']) if (tableExists(db, table)) {
      fileRun(db, `DELETE FROM ${table} WHERE vec_table='vec_project_files' AND vec_rowid=?`, id);
    }
  }
  return { removed, pending };
}
const legacyFileFamilies: FileSourceFamilyOps = {
  remove: removeLegacyFileVectors,
  cleanup(db) {
    if (!tableExists(db, 'vec_project_files')) return { removed: 0, pending: false };
    try {
      const ids = fileRows<{ id: string }>(db, 'SELECT CAST(rowid AS TEXT) AS id FROM vec_project_files WHERE rowid NOT IN (SELECT id+0 FROM project_files)')
        .map(row => { const id = BigInt(row.id); return id <= BigInt(Number.MAX_SAFE_INTEGER) && id >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(id) : id; });
      return removeLegacyFileVectors(db, ids);
    } catch (error) {
      if (/no such module|no such table|vtable constructor/i.test(String(error))) return { removed: 0, pending: true };
      throw error;
    }
  },
};

/**
 * CP-stm-108: the registered families at composition. A removed chunk's vectors leave nomic's family as before and every
 * per-space files family present here (active, target, parked or retained) with it; cleanup sweeps both for orphans.
 */
const registeredFileFamilies: FileSourceFamilyOps = {
  remove(db, ids) {
    const legacy = legacyFileFamilies.remove(db, ids);
    const spaces = removeSpaceFamilyVectors(db, 'files', ids);
    return { removed: legacy.removed + spaces.removed, pending: legacy.pending || spaces.pending };
  },
  cleanup(db) {
    const legacy = legacyFileFamilies.cleanup(db);
    let removed = legacy.removed, pending = legacy.pending;
    try {
      for (const ids of spaceFamilyOrphans(db, 'files', 'SELECT id+0 FROM project_files').values()) {
        const swept = removeSpaceFamilyVectors(db, 'files', ids); removed += swept.removed; pending ||= swept.pending;
      }
    } catch (error) {
      if (!/no such module|no such table|vtable constructor/i.test(String(error))) throw error;
      pending = true;
    }
    return { removed, pending };
  },
};
export function cleanupFileSourceFamilies(db: Database, ops: FileSourceFamilyOps = registeredFileFamilies): FileFamilyCleanup {
  const cleaned = ops.cleanup(db); markFileVectorCleanup(db, cleaned.pending); return cleaned;
}

function snapshot(db: Database, path: string): FileManifestSnapshot | null {
  return fileRow(db, 'SELECT * FROM project_file_manifest WHERE file_path=?', path);
}
function sameSnapshot(a: FileManifestSnapshot | null, b: FileManifestSnapshot | null): boolean {
  return a === null ? b === null : b !== null && a.id === b.id && a.source_revision === b.source_revision
    && a.file_hash === b.file_hash && a.layout_version === b.layout_version;
}

/** Deletion is scoped and atomic, including the registered file families; source files are never removed. */
export function removeIndexedFile(db: Database, path: string, token?: FileProducerToken, ops: FileSourceFamilyOps = registeredFileFamilies,
  expected?: FileManifestSnapshot | null): number {
  return removeIndexedFileWithCounts(db, path, token, ops, expected).chunks;
}

/** Reconciliation needs to distinguish a removed blank file from a fenced/no-op removal (both have zero chunks). */
export function removeIndexedFileWithCounts(db: Database, path: string, token?: FileProducerToken,
  ops: FileSourceFamilyOps = registeredFileFamilies, expected?: FileManifestSnapshot | null): FileRemovalCounts {
  return fileWrite(db, () => {
    if (token) assertFileProducer(db, token);
    if (expected !== undefined && !sameSnapshot(expected, snapshot(db, path))) return { manifests: 0, chunks: 0 };
    const old = fileRow<{ id: number }>(db, 'SELECT id FROM project_file_manifest WHERE file_path=?', path);
    if (!old) return { manifests: 0, chunks: 0 };
    const ids = fileRows<{ id: number }>(db, 'SELECT id FROM project_files WHERE file_id=?', old.id).map(row => row.id);
    const clean = ops.remove(db, ids); if (clean.pending) markFileVectorCleanup(db, true);
    // RETURNING counts the manifest itself, not Bun's changes total including cascades/FTS triggers.
    const deleted = fileRow<{ id: number }>(db, 'DELETE FROM project_file_manifest WHERE id=? RETURNING id', old.id);
    return { manifests: deleted ? 1 : 0, chunks: ids.length };
  });
}

// ─── Source-size admission (release item L, K-02) ─────────────

/**
 * Read at most maxBytes+1 bytes. A result longer than maxBytes means the file is over the limit, even if it grew
 * after the caller's stat. One buffer sized from the caller's stat (plus a byte to see growth) serves the common
 * case; only a file that grows while being read widens it, still within maxBytes+1. The limit bounds input bytes,
 * not parse latency or heap.
 */
export function readSourceBytes(path: string, maxBytes: number, expectedBytes = 0): Buffer {
  const fd = openSync(path, 'r');
  try {
    const cap = maxBytes + 1;
    let buffer = Buffer.allocUnsafe(Math.min(cap, Math.max(1, expectedBytes + 1)));
    let total = 0;
    while (total < cap) {
      if (total === buffer.length) {
        const wider = Buffer.allocUnsafe(Math.min(cap, Math.max(buffer.length * 2, total + (1 << 16))));
        buffer.copy(wider, 0, 0, total); buffer = wider;
      }
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    return buffer.subarray(0, total);
  } finally { closeSync(fd); }
}

/**
 * K-02 precedence, the one rule every error-recording write takes its record from (processFile's failure path and the
 * planner's unresolved-scope restamp): a recorded size omission is replaced only by a successful re-admission. A later
 * error keeps the omission, restamped to the new revision and policy, so its retained chunks stay hidden on every read
 * arm and the omission's own stat keeps deciding when to retry.
 */
export function sourceErrorRecord(current: Pick<FileManifestSnapshot, 'index_status' | 'error_message'> | null,
  failure: { kind: string; code: string; policy: string; revision: number; stat: [number, number] | null; hash: string | null }): string {
  const omission = fileSizeOmission(current);
  return JSON.stringify(omission ? { ...omission, policy: failure.policy, revision: failure.revision } : { v: 1, ...failure });
}

/**
 * Whether a recorded error is terminal for this stat; the startup planner and the rename reconcile share it. Only a
 * validated decode, processing or size record of this policy and revision with a matching stat, the size kind while
 * still over the limit and the others while within it. An access or any other error always retries.
 */
export function terminalSourceError(row: Pick<FileManifestSnapshot, 'index_status' | 'error_message' | 'source_revision'>,
  stat: { mtimeMs: number; size: number }, policy: string, limit: number): boolean {
  if (row.index_status !== 'error' || !row.error_message) return false;
  try {
    const error = JSON.parse(row.error_message);
    if (!(error?.v === 1 && ['decode', 'processing', 'size'].includes(error.kind) && error.policy === policy
      && error.revision === row.source_revision && Array.isArray(error.stat))) return false;
    return error.stat[0] === stat.mtimeMs && error.stat[1] === stat.size
      && (error.kind === 'size' ? stat.size > limit : stat.size <= limit);
  } catch { return false; }
}

/** The recorded omission of an over-limit file; `null` for any other manifest state. */
export function fileSizeOmission(manifest: Pick<FileManifestSnapshot, 'index_status' | 'error_message'> | null):
  { policy: string; revision: number; stat: [number, number]; limit: number } | null {
  if (manifest?.index_status !== 'error' || !manifest.error_message) return null;
  try {
    const error = JSON.parse(manifest.error_message);
    return error?.v === 1 && error.kind === 'size' && Array.isArray(error.stat) ? error : null;
  } catch { return null; }
}

// ─── Core Processing ──────────────────────────────────────────

/**
 * Process a single file: scan → hash → parse → incremental re-index.
 * Called by the watcher (post-debounce) and by the startup scan.
 */
export function processFile(
  db: Database,
  projectPath: string,
  relPath: string,
  categorySuffixes: Record<string, string>,
  authorityPatterns: Record<string, string[]>,
  codeExtensions: string[],
  embeddingProvider: EmbeddingProvider | null,
  options: ProcessFileOptions = {},
): ProcessFileResult {
  void embeddingProvider; // CPU source production never dispatches inference inline.
  const scope = options.scope ?? new FileScope({ file_category_suffixes: categorySuffixes,
    file_authority_patterns: authorityPatterns, file_index_code_extensions: codeExtensions });
  let token: FileProducerToken;
  try { token = options.producer ?? attachFileProducer(db, scope); }
  catch (error) { if (isSqliteBusy(error)) return result('retry'); if (error instanceof FileSourceStateError && error.code === 'stale_file_producer') return result('stale_policy'); throw error; }
  const decision = scope.classify(relPath), families = options.familyOps ?? registeredFileFamilies;
  if (!decision.selected) return result('excluded', 0, 0, removeIndexedFile(db, relPath, token, families));
  relPath = decision.path;
  const captured = snapshot(db, relPath);
  const parser = inferParserType(relPath, codeExtensions);
  const category = assignFileCategory(relPath, categorySuffixes), authority = assignWriteAuthority(relPath, authorityPatterns);
  const absPath = join(projectPath, relPath);
  const limit = scope.config.file_index_max_bytes;
  let observed: { mtimeMs: number; size: number } | undefined, hash: string | undefined;
  let committing = false;
  /**
   * K-02: record an over-limit file as omitted. One manifest UPDATE: layout_version=0 hides its earlier chunks from
   * every current read, claim and coverage count; none is deleted, so a later re-admission reuses equal-text chunks
   * and their vectors. A repeat with the same stat and limit writes nothing.
   */
  const omit = (stat: Stats): ProcessFileResult => fileWrite(db, () => {
    assertFileProducer(db, token);
    if (!sameSnapshot(captured, snapshot(db, relPath))) return result('retry');
    const prior = fileSizeOmission(captured);
    if (captured && prior && prior.policy === token.policy_fingerprint && prior.revision === captured.source_revision
      && prior.stat[0] === stat.mtimeMs && prior.stat[1] === stat.size && prior.limit === limit
      && captured.layout_version === 0 && captured.scope_generation === token.scope_generation && captured.parser_type === parser
      && captured.file_category === category && captured.write_authority === authority) return result('error');
    const revision = (captured?.source_revision ?? 0) + 1;
    const failure = JSON.stringify({ v: 1, kind: 'size', code: 'source_too_large', policy: token.policy_fingerprint,
      revision, stat: [stat.mtimeMs, stat.size], hash: null, limit });
    const written = captured
      ? fileRow(db, `UPDATE project_file_manifest SET index_status='error',error_message=?,source_revision=?,file_category=?,
          write_authority=?,scope_generation=?,parser_type=?,layout_version=0 WHERE id=? AND source_revision=? RETURNING id`,
        failure, revision, category, authority, token.scope_generation, parser, captured.id, captured.source_revision)
      : fileRow(db, `INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,parser_type,file_category,
          write_authority,index_status,error_message,source_revision,scope_generation,layout_version)
          VALUES(?,'',0,0,?,?,?,'error',?,?,?,0) RETURNING id`, relPath, parser, category, authority, failure, revision, token.scope_generation);
    return written ? result('error') : result('retry');
  });
  try {
    const physical = scope.inspect(projectPath, relPath);
    if (!physical.selected) return result('excluded', 0, 0, removeIndexedFile(db, relPath, token, families));
    const before = statSync(absPath); observed = before;
    // K-02: before the unchanged shortcut and before any read; the read below is bounded again for growth.
    if (before.size > limit) return omit(before);
    const certified = captured?.layout_version === FILE_INDEX_LAYOUT_VERSION && captured.scope_generation === token.scope_generation
      && captured.parser_type === parser && captured.file_category === category && captured.write_authority === authority;
    if (certified && captured!.index_status === 'indexed' && captured!.file_mtime === before.mtimeMs / 1000 && captured!.file_size === before.size) return result('unchanged');
    const bytes = (options.readBytes ?? readSourceBytes)(absPath, limit, before.size);
    if (bytes.length > limit) {
      const grown = statSync(absPath);
      return grown.size > limit ? omit(grown) : result('retry');
    }
    const after = statSync(absPath);
    const stillSafe = scope.inspect(projectPath, relPath);
    if (!stillSafe.selected || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.dev !== after.dev) return result('retry');
    hash = computeFileHash(bytes);
    const decoded = decodeFileSource(bytes);
    const chunks: DesiredFileChunk[] = [];
    if (!(certified && captured!.file_hash === hash && captured!.decode_lossy === Number(decoded.decodeLossy))) {
      const chunker = getChunker(parser);
      for (const section of chunker.parseSections(decoded.text, relPath)) {
        const sectionHash = computeSectionHash(section.content);
        for (const chunk of chunker.chunkSection(section)) chunks.push({ section_key: section.sectionKey,
          section_hash: sectionHash, chunk_index: chunk.chunkIndex, chunk_content: chunk.chunkContent,
          line_start: chunk.lineStart, line_end: chunk.lineEnd, section_heading: section.sectionHeading,
          source_start_utf16: chunk.sourceStartUtf16!, source_end_utf16: chunk.sourceEndUtf16! });
      }
      let end = 0;
      for (const chunk of chunks) {
        if (chunk.source_start_utf16 !== end || chunk.source_end_utf16 === null || chunk.source_end_utf16 <= end
          || chunk.source_end_utf16 - end > 2048 || chunk.chunk_content !== decoded.text.slice(end, chunk.source_end_utf16)) throw new Error('CP111_SPAN_CONTRACT');
        end = chunk.source_end_utf16;
      }
      if (/\S/.test(decoded.text) && end !== decoded.text.length) throw new Error('CP111_SPAN_CONTRACT');
      if (/\S/.test(decoded.text) && checkSpans(decoded.text, chunks.map((chunk, index) => ({ index,
        start: chunk.source_start_utf16!, end: chunk.source_end_utf16! }))) !== null) throw new Error('CP111_SPAN_CONTRACT');
    }
    options.beforeCommit?.();
    committing = true;
    return fileWrite(db, () => {
      assertFileProducer(db, token);
      if (!sameSnapshot(captured, snapshot(db, relPath))) return result('retry');
      if (certified && captured!.file_hash === hash && captured!.decode_lossy === Number(decoded.decodeLossy)) {
        if (captured!.index_status === 'indexed' && captured!.error_message === null) {
          // Stat is a cache, not a new source publication. The preimage fence above
          // still refuses a newer result without inventing revision churn on touch.
          fileRun(db, 'UPDATE project_file_manifest SET file_mtime=?,file_size=? WHERE id=? AND source_revision=?',
            after.mtimeMs / 1000, after.size, captured!.id, captured!.source_revision);
        } else {
          fileRun(db, `UPDATE project_file_manifest SET file_mtime=?,file_size=?,index_status='indexed',error_message=NULL,
            source_revision=source_revision+1 WHERE id=? AND source_revision=?`, after.mtimeMs / 1000, after.size, captured!.id, captured!.source_revision);
        }
        return result('unchanged');
      }
      const id = captured?.id ?? Number(fileRun(db, `INSERT INTO project_file_manifest
        (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority) VALUES(?,'',0,0,?,?,?)`, relPath, parser, category, authority).lastInsertRowid);
      const old = fileRows<StoredFileChunk>(db, 'SELECT * FROM project_files WHERE file_id=? ORDER BY id', id);
      const used = new Set<number>(), exact = new Map<string, Map<string, { rows: StoredFileChunk[]; next: number }>>();
      const preferred = new Map<string, StoredFileChunk>();
      const key = (chunk: Pick<StoredFileChunk, 'section_key' | 'chunk_index' | 'chunk_content'>) => JSON.stringify([chunk.section_key, chunk.chunk_index, computeSectionHash(chunk.chunk_content)]);
      for (const item of old) {
        const digest = computeSectionHash(item.chunk_content); let texts = exact.get(digest);
        if (!texts) exact.set(digest, texts = new Map());
        let bucket = texts.get(item.chunk_content); if (!bucket) texts.set(item.chunk_content, bucket = { rows: [], next: 0 });
        bucket.rows.push(item); preferred.set(key(item), item);
      }
      const matched = chunks.map(chunk => {
        let item = preferred.get(key(chunk));
        if (!item || used.has(item.id) || item.chunk_content !== chunk.chunk_content) {
          const bucket = exact.get(computeSectionHash(chunk.chunk_content))?.get(chunk.chunk_content);
          while (bucket && bucket.next < bucket.rows.length && used.has(bucket.rows[bucket.next]!.id)) bucket.next++;
          item = bucket?.rows[bucket.next++];
        }
        if (item) used.add(item.id);
        return item;
      });
      const removed = old.filter(item => !used.has(item.id));
      const clean = families.remove(db, removed.map(item => item.id)); if (clean.pending) markFileVectorCleanup(db, true);
      for (const item of removed) fileRun(db, 'DELETE FROM project_files WHERE id=?', item.id);
      let temporary = old.reduce((min, item) => Math.min(min, item.chunk_index), 0) - 1;
      for (let i = 0; i < matched.length; i++) {
        const item = matched[i], desired = chunks[i]!;
        if (item && (item.section_key !== desired.section_key || item.chunk_index !== desired.chunk_index)) {
          fileRun(db, 'UPDATE project_files SET chunk_index=? WHERE id=?', temporary--, item.id);
          item.chunk_index = temporary + 1;
        }
      }
      const fields = ['section_key', 'section_hash', 'chunk_index', 'line_start', 'line_end', 'section_heading', 'source_start_utf16', 'source_end_utf16'] as const;
      let inserted = 0;
      for (let i = 0; i < chunks.length; i++) {
        const desired = chunks[i]!, item = matched[i];
        if (!item) {
          fileRun(db, `INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,line_start,line_end,
            section_heading,source_start_utf16,source_end_utf16,embedding_status) VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`,
          id, desired.section_key, desired.section_hash, desired.chunk_index, desired.chunk_content,
          desired.line_start, desired.line_end, desired.section_heading, desired.source_start_utf16, desired.source_end_utf16);
          inserted++;
        } else {
          const changed = fields.filter(field => item[field] !== desired[field]);
          if (changed.length) fileRun(db, `UPDATE project_files SET ${changed.map(field => `${field}=?`).join(',')} WHERE id=?`,
            ...changed.map(field => desired[field]), item.id);
        }
      }
      const publication = fileRow<{ id: number }>(db, `UPDATE project_file_manifest SET file_hash=?,file_mtime=?,file_size=?,parser_type=?,
        file_category=?,write_authority=?,chunk_count=?,layout_version=?,scope_generation=?,decode_lossy=?,
        source_revision=source_revision+1,index_status='indexed',last_indexed_at=datetime('now'),error_message=NULL
        WHERE id=? AND source_revision=? RETURNING id`, hash!, after.mtimeMs / 1000, after.size, parser, category, authority, chunks.length,
        FILE_INDEX_LAYOUT_VERSION, token.scope_generation, Number(decoded.decodeLossy), id, captured?.source_revision ?? 0);
      // Bun's run().changes includes trigger-side writes here (observed 5 for one
      // matched manifest); RETURNING establishes this row's CAS, not that proxy.
      if (!publication) throw new Error('CP111_SOURCE_CAS');
      return result('indexed', inserted, used.size, removed.length);
    });
  } catch (error) {
    if (isSqliteBusy(error) || (error instanceof Error && error.message === 'CP111_SOURCE_CAS')) return result('retry');
    options.onError?.(error);
    if (error instanceof FileSourceStateError) return result('stale_policy');
    const code = error instanceof FileSourceDecodeError ? error.code : String((error as { code?: string }).code ?? 'processing_error');
    if (code === 'ENOENT' || code === 'ENOTDIR') return result('deleted', 0, 0, removeIndexedFile(db, relPath, token, families, captured));
    const kind = error instanceof FileSourceDecodeError ? 'decode'
      : ['EACCES', 'EPERM', 'EBUSY', 'ETXTBSY', 'EIO', 'EMFILE', 'ENFILE', 'ENAMETOOLONG'].includes(code) ? 'access'
      : committing ? 'integrity' : 'processing';
    try { fileWrite(db, () => {
      assertFileProducer(db, token); if (!sameSnapshot(captured, snapshot(db, relPath))) return;
      const revision = (captured?.source_revision ?? 0) + 1;
      // K-02: through the one precedence rule; a recorded size omission survives this error.
      const failure = sourceErrorRecord(captured, { kind, code, policy: token.policy_fingerprint, revision,
        stat: observed ? [observed.mtimeMs, observed.size] : null, hash: hash ?? null });
      if (captured) fileRun(db, `UPDATE project_file_manifest SET index_status='error',error_message=?,source_revision=?,
        file_category=?,write_authority=?,scope_generation=?,parser_type=?,layout_version=? WHERE id=? AND source_revision=?`,
        failure, revision, category, authority, token.scope_generation, parser,
        captured.parser_type === parser ? captured.layout_version : 0, captured.id, captured.source_revision);
      else fileRun(db, `INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,parser_type,file_category,
        write_authority,index_status,error_message,source_revision,scope_generation) VALUES(?,'',0,0,?,?,?,'error',?,?,?)`,
        relPath, parser, category, authority, failure, revision, token.scope_generation);
    }); } catch (publicationError) { if (isSqliteBusy(publicationError)) return result('retry'); throw publicationError; }
    if (kind === 'integrity') failFileSourceRun(db, token, 'source_write_or_schema_error');
    return result('error');
  }
}

/**
 * Background embedding backfill for file chunks (CP-025 batched version).
 * Processes pending embeddings using batch GPU dispatch for throughput.
 * Called during startup backfill and Tier 1 maintenance.
 *
 * ⚠ Lower priority than state entry and session embedding (Decision 72)
 * ⚠ Uses search_document: prefix (consistent with state entry embedding)
 * ⚠ vec_project_files rowids correspond 1:1 with project_files.id
 * ⚠ Row claiming via UPDATE...RETURNING prevents concurrent double-processing
 * ⚠ Vector copy required — batch output shares ArrayBuffer (CP-025 §11)
 */
export async function backfillFileEmbeddings(
  db: Database,
  embeddingProvider: EmbeddingProvider,
  maxBatch: number = EMBEDDING_BATCH_SIZE,
  options: { signal?: AbortSignal; claim?: import('../host/v2/settlement.js').ClaimTracker } = {},
): Promise<number> {
  if (options.signal?.aborted) return 0;
  const source = fileSourceState(db, { verifySpans: false });
  if (source.state !== 'ready' || !source.schema_available) return 0;
  const batchSize = Math.min(maxBatch, EMBEDDING_MAX_BATCH_SIZE);
  const admission = canStoreInto(db, 'vec_project_files', embeddingProvider.embeddingMode ?? 'gpu');
  if (!admission.allowed) {
    samsDebug.info('files', 'File embedding backfill not claimed', { reason: admission.reason });
    return 0;
  }

  // Claim rows atomically — prevents concurrent workers from picking the same rows.
  // Uses UPDATE...RETURNING to select and claim in one statement.
  const claimed = db.prepare(`
    UPDATE project_files SET embedding_status = 'in_progress'
    WHERE id IN (
      SELECT id FROM project_files
      WHERE embedding_status = 'pending' AND ${FILE_VALID_SPAN_SQL}
        AND file_id IN (SELECT id FROM project_file_manifest WHERE layout_version=${FILE_INDEX_LAYOUT_VERSION} AND scope_generation=?)
      ORDER BY length(chunk_content) ASC, id ASC
      LIMIT ?
    )
    RETURNING id, chunk_content
  `).all(source.scope_generation, batchSize) as Array<{ id: number; chunk_content: string }>;

  if (claimed.length === 0) return 0;
  const releaseClaim = options.claim?.(db.filename, 'project_files', claimed.map(row => row.id));
  try {

  samsDebug.info('files', 'Embedding backfill batch starting', { claimedCount: claimed.length });

  // Batch embed all texts in single GPU dispatch
  const texts = claimed.map(row => row.chunk_content);
  // Per-item producing attribution is index-aligned with vectors, including when a batch
  // spans calls. Never replace it with mutable provider state observed after the await.
  // CP-stm-111 v0.5.1: over-long inputs refused before inference; a model failure is retried item by item.
  const { vectors: embeddings, attributions, refused, serviceFailure } =
    await embedDrainBatch(embeddingProvider, texts, { signal: options.signal });
  // Disposal owns the connection now. Intentionally defer claims to the next startup reset.
  if (options.signal?.aborted) {
    // Only a host-owned claim guarantees the handle survives until this settlement edge.
    // v1 retains Build N's no-late-access path after its synchronous shutdown.
    if (options.claim) for (const row of claimed) db.prepare(
      "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
    ).run(row.id, row.chunk_content);
    return 0;
  }

  // A service failure after item-by-item vectors or refusals writes those below; the rest return to pending.
  if (serviceFailure && !refused.some(Boolean) && embeddings.every(vector => vector === null)) {
    // Service condition (timeout, unavailable, circuit breaker): CP-106 recovery —
    // reset to 'pending' so next cycle auto-retries.
    try {
      db.transaction(() => {
        for (const row of claimed) {
          db.prepare(
            "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
          ).run(row.id, row.chunk_content);
        }
      })();
      samsDebug.warn('files', 'Batch embedding failed — rows reset to pending for retry', {
        count: claimed.length,
      });
    } catch (resetErr) {
      // The transaction rolled back. Startup's existing in_progress reset recovers these claims.
      samsDebug.warn('files', 'Batch embedding claim reset failed — deferred to next startup', {
        error: resetErr instanceof Error ? resetErr.message : String(resetErr),
      });
    }
    return 0;
  }

  // Write results in a single transaction
  let embedded = 0;

  const transaction = db.transaction(() => {
    for (let i = 0; i < claimed.length; i++) {
      const row = claimed[i];
      const embedding = embeddings[i];
      const current = db.query<{ chunk_content: string; embedding_status: string }, [number]>(
        'SELECT chunk_content, embedding_status FROM project_files WHERE id = ?',
      ).get(row.id);
      if (!current || current.embedding_status !== 'in_progress' || current.chunk_content !== row.chunk_content) continue;

      if (embedding) {
        const stored = storeVector(db, {
          table: 'vec_project_files', rowid: row.id, sourceText: row.chunk_content,
          vector: new Float32Array(embedding), attribution: attributions?.[i], path: 'batch', replace: true,
          mode: embeddingProvider.embeddingMode ?? 'gpu', dimensions: embeddingProvider.dimensions,
          modelId: embeddingProvider.modelId,
        });
        if (stored.stored) embedded++;
        else if (stored.reason !== 'source_changed' && stored.reason !== 'row_gone') {
          db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE id = ?").run(row.id);
        }
      } else if (refused[i]) {
        // Refused before inference: unembeddable until its text changes; still found by words.
        db.prepare("UPDATE project_files SET embedding_status = 'failed' WHERE id = ?").run(row.id);
        markUnembeddable(db, 'vec_project_files', row.id, refused[i]!);
      } else {
        // No vector and no confirmed cause (CP-106 recovery): back to the pool, never marked.
        db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE id = ?").run(row.id);
      }
    }
  });

  try {
    transaction();
  } catch (txErr) {
    // Transaction failed after embeddings succeeded — reset to pending for retry.
    // The embeddings are lost (GC'd) but rows will be re-embedded next cycle.
    for (const row of claimed) {
      try {
        db.prepare(
          "UPDATE project_files SET embedding_status = 'pending' WHERE id = ? AND embedding_status = 'in_progress' AND chunk_content = ?"
        ).run(row.id, row.chunk_content);
      } catch { /* best effort */ }
    }
    samsDebug.warn('files', 'Batch write transaction failed — rows reset to pending', {
      error: txErr instanceof Error ? txErr.message : String(txErr),
    });
    return 0;
  }

  samsDebug.info('files', 'Embedding backfill batch complete', { embedded, total: claimed.length });
  return embedded;
  } finally { releaseClaim?.(); }
}

/**
 * Orphan cleanup for vec_project_files.
 * Detects vec0 rows whose rowid has no matching project_files.id.
 */
export function cleanupFileEmbeddingOrphans(db: Database): number {
  // vec0 tables don't support standard DELETE with subquery
  // Read orphan rowids first, then delete individually
  try {
    const orphans = db.prepare(`
      SELECT vpf.rowid AS rid FROM vec_project_files vpf
      WHERE vpf.rowid NOT IN (SELECT id FROM project_files)
    `).all() as Array<{ rid: number }>;

    for (const o of orphans) {
      db.prepare('DELETE FROM vec_project_files WHERE rowid = ?').run(o.rid);
      db.query("DELETE FROM vector_provenance WHERE vec_table = 'vec_project_files' AND vec_rowid = ?").run(o.rid);
    }
    return orphans.length;
  } catch {
    // vec_project_files may not exist
    return 0;
  }
}
