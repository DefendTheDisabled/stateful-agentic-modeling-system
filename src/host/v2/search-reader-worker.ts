import { basename, dirname, isAbsolute } from 'node:path';
import { FinalizingDatabase, loadExtensions } from '../../core/database.js';
import { samsDebug } from '../../core/debug.js';
import { BUSY_TIMEOUT, CACHE_SIZE, MMAP_SIZE } from '../../constants.js';
import { searchFileProject, type FileList } from '../../files/search-snapshot.js';
import type { FileScopeConfig } from '../../files/scope.js';
import type { FileSearchParams, FileSearchOutput } from '../../types.js';
import type { VectorSpace } from '../../embedding/vector-space.js';
import type { RequestSpace } from '../../embedding/space-readers.js';
import { readIndexProgress } from '../../session/session-index-progress.js';
import { sessionSearchSnapshot, type SessionSnapshotReply, type SessionScopeVariant } from '../../session/session-search-snapshot.js';
import type { QueryVectorResult } from '../../embedding/query.js';
import { SEARCH_READER_CLOSURE } from './search-reader-identity.js';

export type FileHomeInput = {
  params: Pick<FileSearchParams, 'query' | 'file_category' | 'file_path_pattern' | 'section_heading'> & { max_results: number };
  projectId: string; vector: Float32Array | null;
  config?: Partial<FileScopeConfig>;
  querySpace?: VectorSpace | null; vecLoaded: boolean; filterAlreadyChecked?: boolean;
  sourceRoot?: string; requestSpace?: RequestSpace; collect: boolean;
};
export type FileHomeJob = { kind: 'file-home'; db: { path: string; route: 'file-own' | 'file-peer' }; input: FileHomeInput };
export type SessionHomeJob = { kind: 'session-home'; db: { path: string; route: 'session-own' | 'session-peer' }; input:
  Pick<QueryVectorResult, 'vector' | 'space' | 'meaning_skipped'> & {
    projectId: string; query: string; session_id?: string; limit: number; offset: number; vecLoaded: boolean;
    requestSpace?: RequestSpace; excludedSessionIds: readonly string[]; allOwnVariant?: SessionScopeVariant;
    fence: { source: string; epoch: string; publishedKeys: readonly string[] };
  } };
export type SearchReaderJob = FileHomeJob | SessionHomeJob
  | { kind: 'test-hold' | 'test-crash'; db: FileHomeJob['db']; input: { projectId: string; ms: number } };
export type SearchReaderRequest = SearchReaderJob & { id: number; protocol: 1; debug: { enabled: boolean; verbose: boolean } };
export type SearchReaderOutput = { result: FileSearchOutput; outcomes?: Array<[FileList, boolean]> };
export type ReaderOutputFor<Job extends SearchReaderJob> = Job extends SessionHomeJob ? SessionSnapshotReply : SearchReaderOutput;
export type SearchReaderReply = { id: number; ok: true; output: ReaderOutputFor<SearchReaderJob>; ms: number }
  | { id: number; ok: false; code: string; message: string; name?: string };

class SearchReaderDatabase extends FinalizingDatabase {
  protected override statementLabel(): string {
    const directory = dirname(this.filename);
    return `search-reader:${basename(basename(directory) === '.state' ? dirname(directory) : directory)}`;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return record(value) && required.every(key => Object.hasOwn(value, key))
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && (required.includes(key) || optional.includes(key)));
}
const strings = (value: unknown) => Array.isArray(value) && Array.from(value).every(item => typeof item === 'string')
  && Reflect.ownKeys(value).every(key => key === 'length' || typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length);
const valuesAre = (value: unknown, test: (item: unknown) => boolean) => record(value)
  && Reflect.ownKeys(value).every(key => typeof key === 'string' && test(value[key]));
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';
const vectorSpaceStrings = ['spaceId', 'label', 'modelId', 'weightsFile', 'modelManifest', 'tokenizerManifest', 'textPreparation'];
function validSpace(value: unknown): boolean {
  return value === undefined || value === null || (shape(value, ['kind', ...vectorSpaceStrings, 'dimensions'])
    && value.kind === 'produced' && vectorSpaceStrings.every(key => typeof value[key] === 'string')
    && Number.isSafeInteger(value.dimensions) && (value.dimensions as number) > 0);
}
const validRequestSpace = (value: unknown) => value === undefined || value === 'nomic' || value === 'qwen3-8b'
  || (typeof value === 'string' && /^Qwen3-Embedding-[\s\S]*\/q8_0\/tq1@[\s\S]*$/.test(value));
function validSessionInput(input: unknown): boolean {
  if (!shape(input, ['projectId', 'query', 'limit', 'offset', 'vecLoaded', 'vector', 'space', 'excludedSessionIds', 'fence'],
    ['session_id', 'meaning_skipped', 'requestSpace', 'allOwnVariant'])) return false;
  const { limit, offset, fence, meaning_skipped: loss } = input;
  return typeof input.projectId === 'string' && typeof input.query === 'string' && optionalString(input.session_id)
    && typeof limit === 'number' && Number.isInteger(limit) && limit >= 0
    && typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 && limit + offset <= 500
    && typeof input.vecLoaded === 'boolean' && (input.vector === null || input.vector instanceof Float32Array)
    && input.space !== undefined && validSpace(input.space) && validRequestSpace(input.requestSpace)
    && (input.allOwnVariant === undefined || ['filter', 'boundary', 'overfetch'].includes(input.allOwnVariant as string))
    && strings(input.excludedSessionIds) && shape(fence, ['source', 'epoch', 'publishedKeys'])
    && typeof fence.source === 'string' && typeof fence.epoch === 'string' && strings(fence.publishedKeys)
    && (loss === undefined || (shape(loss, ['reason'], ['scope', 'partial', 'detail']) && typeof loss.reason === 'string'
      && optionalString(loss.scope) && optionalBoolean(loss.partial) && optionalString(loss.detail)));
}
function validRequest(value: unknown): value is SearchReaderRequest {
  if (!shape(value, ['id', 'protocol', 'kind', 'db', 'debug', 'input']) || value.protocol !== 1
    || !Number.isSafeInteger(value.id) || (value.id as number) < 0
    || !shape(value.db, ['path', 'route']) || typeof value.db.path !== 'string' || !isAbsolute(value.db.path)
    || !shape(value.debug, ['enabled', 'verbose']) || typeof value.debug.enabled !== 'boolean'
    || typeof value.debug.verbose !== 'boolean') return false;
  if (value.kind === 'session-home') return (value.db.route === 'session-own' || value.db.route === 'session-peer')
    && validSessionInput(value.input);
  if (value.db.route !== 'file-own' && value.db.route !== 'file-peer') return false;
  if (value.kind === 'test-hold' || value.kind === 'test-crash') {
    return shape(value.input, ['projectId', 'ms']) && typeof value.input.projectId === 'string'
      && typeof value.input.ms === 'number' && Number.isFinite(value.input.ms) && value.input.ms >= 0 && value.input.ms <= 300_000;
  }
  if (value.kind !== 'file-home' || !shape(value.input, ['params', 'projectId', 'vector', 'vecLoaded', 'collect'],
    ['config', 'querySpace', 'filterAlreadyChecked', 'sourceRoot', 'requestSpace'])) return false;
  const input = value.input;
  if (!shape(input.params, ['query', 'max_results'], ['file_category', 'file_path_pattern', 'section_heading'])
    || typeof input.params.query !== 'string' || !Number.isInteger(input.params.max_results)
    || (input.params.max_results as number) < 1 || (input.params.max_results as number) > 200
    || !optionalString(input.params.file_path_pattern) || !optionalString(input.params.section_heading)
    || !optionalString(input.params.file_category)
    || typeof input.projectId !== 'string' || !(input.vector === null || input.vector instanceof Float32Array)
    || typeof input.vecLoaded !== 'boolean' || typeof input.collect !== 'boolean'
    || !optionalBoolean(input.filterAlreadyChecked) || !optionalString(input.sourceRoot) || !validSpace(input.querySpace)) return false;
  const config = input.config, arrays = ['file_include_patterns', 'file_exclude_patterns', 'file_scope_exclude_patterns',
    'file_scope_allow_patterns', 'file_index_code_extensions'];
  if (config !== undefined && (!shape(config, [], [...arrays, 'file_category_suffixes', 'file_authority_patterns'])
    || !arrays.every(key => config[key] === undefined || strings(config[key]))
    || (config.file_category_suffixes !== undefined && !valuesAre(config.file_category_suffixes, item => typeof item === 'string'))
    || (config.file_authority_patterns !== undefined && !valuesAre(config.file_authority_patterns, strings)))) return false;
  return validRequestSpace(input.requestSpace);
}

/** Estimate clone size using UTF-16 string units and a fixed cost per field; never truncate. */
export function estimateReplyBytes(value: unknown): number {
  let bytes = 0;
  const pending: unknown[] = [value], seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') bytes += item.length * 2;
    else if (item !== null && typeof item === 'object') {
      if (seen.has(item)) continue;
      seen.add(item); bytes += 16;
      for (const [key, child] of Object.entries(item)) { bytes += 16 + key.length * 2; pending.push(child); }
    } else bytes += 8;
  }
  return bytes;
}

const post = (value: SearchReaderReply | { protocol: 1; closure: string; ready: true }) =>
  (globalThis as unknown as { postMessage(message: unknown): void }).postMessage(value);
function postReply(reply: SearchReaderReply, project: string): void {
  const bytes = estimateReplyBytes(reply);
  post(bytes <= 4 * 1024 * 1024 ? reply : { id: reply.id, ok: false, code: 'SEARCH_READER_REPLY_LIMIT',
    message: `${project.length <= 1024 ? project : 'project'} result ~${(bytes / 1024 / 1024).toFixed(2)} MiB exceeds the 4 MiB limit` });
}
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function sessionHome(db: SearchReaderDatabase, { input }: SessionHomeJob, id: number): SearchReaderReply {
  const { fence, query, session_id, limit, offset, vector, space, meaning_skipped, requestSpace, excludedSessionIds, allOwnVariant } = input;
  const embedding = { vector, space, meaning_skipped };
  let scope: SessionSnapshotReply['scope'];
  db.exec('BEGIN');
  try {
    const p = readIndexProgress(db);
    const keys = new Set(fence.publishedKeys);
    if (p?.state !== 'reconciled' || p.source !== fence.source || p.epoch !== fence.epoch
      || keys.size !== fence.publishedKeys.length || Object.keys(p.excluded).length !== keys.size
      || !fence.publishedKeys.every(key => Object.hasOwn(p.excluded, key))) {
      return { id, ok: false, code: 'SEARCH_READER_INDEX_CHANGED', message: 'index changed; retry' };
    }
    const result = sessionSearchSnapshot(db, { query, session_id }, offset, limit, embedding, requestSpace,
      { excludedSessionIds, allOwnVariant, onScope: value => { scope = value; } });
    return { id, ok: true, output: { ...result, meaning_skipped: embedding.meaning_skipped, scope }, ms: 0 };
  } finally { if (db.inTransaction) db.exec('COMMIT'); }
}

globalThis.addEventListener('message', (event: MessageEvent) => {
  const value: unknown = event.data;
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'id')) throw new Error('SEARCH_READER_PROTOCOL: invalid message ID');
  const id = (value as { id: unknown }).id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) throw new Error('SEARCH_READER_PROTOCOL: invalid message ID');
  if (!validRequest(value)) { post({ id, ok: false, code: 'SEARCH_READER_PROTOCOL', message: 'invalid request' }); return; }
  if ((value.kind === 'test-hold' || value.kind === 'test-crash') && process.env.SAMS_TEST_PROCESS !== '1') {
    post({ id, ok: false, code: 'SEARCH_READER_PROTOCOL', message: 'test job is disabled' }); return;
  }
  if (value.kind === 'test-crash') process.exit(86); // Deliberately outside job handling and cleanup.
  const started = performance.now();
  samsDebug.configure({ debug: value.debug.enabled, debug_verbose: value.debug.verbose });
  let db: SearchReaderDatabase;
  try { db = new SearchReaderDatabase(value.db.path, { readonly: true, strict: value.db.route === 'session-peer' }); }
  catch (error) { postReply({ id, ok: false, code: 'SEARCH_READER_UNAVAILABLE', message: `could not open database: ${messageOf(error)}` }, value.input.projectId); return; }
  let reply: SearchReaderReply;
  let code = 'SEARCH_READER_UNAVAILABLE';
  try {
    try {
      if (value.db.route === 'file-own' || value.db.route === 'session-own') {
        for (const pragma of [`busy_timeout = ${BUSY_TIMEOUT}`, `cache_size = ${CACHE_SIZE}`, 'temp_store = MEMORY',
          'foreign_keys = ON', `mmap_size = ${MMAP_SIZE}`, 'trusted_schema = OFF']) db.exec(`PRAGMA ${pragma}`);
        if (value.db.route === 'file-own') db.exec('PRAGMA recursive_triggers = OFF');
      } else {
        db.exec('PRAGMA busy_timeout = 2000');
        if (value.db.route === 'file-peer') db.exec('PRAGMA cache_size = -16000');
      }
      db.exec('PRAGMA query_only = ON');
      if ((value.kind === 'file-home' || value.kind === 'session-home') && value.input.vecLoaded && !loadExtensions(db).vecLoaded) {
        reply = { id, ok: false, code: 'SEARCH_READER_UNAVAILABLE', message: 'vec0 failed to load in the search reader' };
      } else if (value.kind === 'session-home') {
        code = 'SEARCH_SNAPSHOT_ERROR';
        reply = sessionHome(db, value, id);
      } else {
        code = 'SEARCH_SNAPSHOT_ERROR';
        let output: SearchReaderOutput;
        if (value.kind === 'file-home') {
          const input = value.input, outcomes = input.collect ? new Map<FileList, boolean>() : undefined;
          const result = searchFileProject(db, input.params, input.projectId, input.vector, input.config, {
            querySpace: input.querySpace, vecLoaded: input.vecLoaded, filterAlreadyChecked: input.filterAlreadyChecked,
            sourceRoot: input.sourceRoot, requestSpace: input.requestSpace, outcomes,
          });
          output = { result, ...(outcomes ? { outcomes: [...outcomes] } : {}) };
        } else {
          // This holds a real SQLite read transaction, but the timed wait is not a long native statement.
          db.exec('BEGIN');
          // Exercise more statement texts than Bun 1.3.14's native close finalizes.
          for (let i = 0; i < 24; i++) db.query(`SELECT count(*) FROM sqlite_schema WHERE ${i} >= 0`).get();
          Bun.sleepSync(value.input.ms);
          db.exec('COMMIT');
          output = { result: { results: [], total_matches: 0, truncated: false } };
        }
        reply = { id, ok: true, output, ms: performance.now() - started };
      }
    } catch (error) {
      const snapshotError = code === 'SEARCH_SNAPSHOT_ERROR';
      const sqliteCode = (error as { code?: unknown })?.code;
      if (snapshotError) code = typeof sqliteCode === 'string' && /^SQLITE_[A-Z_0-9]+$/.test(sqliteCode)
        ? sqliteCode : (error instanceof Error ? error.name : 'unknown');
      // All-scope sessions disclose String(error), not just error.message.
      reply = { id, ok: false, code, message: messageOf(error),
        ...(snapshotError && value.kind === 'session-home' ? { name: error instanceof Error ? error.name : '' } : {}) };
    }
  } finally {
    // A failed finalize/close cannot prove release: let the Worker error, never post a reply.
    db.close(true);
  }
  if (reply.ok) reply.ms = performance.now() - started;
  postReply(reply, value.input.projectId);
});

post({ protocol: 1, closure: SEARCH_READER_CLOSURE, ready: true });
