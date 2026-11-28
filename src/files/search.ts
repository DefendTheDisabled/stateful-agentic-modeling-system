/**
 * file_search (§5.9): each project's own keyword/meaning lists, then own-score merge.
 * Category and relative-path GLOB precede retrieval; heading substring follows fusion.
 * Physical KNN depths and stable insertion-order ties are unchanged (CP-stm-083 C6).
 * Shared queries are connection-owned so closing a per-call remote lease finalizes them.
 */
import { Database } from 'bun:sqlite';
import type { FileSearchParams, FileSearchOutput, FileSearchResult, EmbeddingProvider } from '../types.js';
import { FILE_SEARCH_MAX_RESULTS } from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { resolveSearchScope, searchScopeMode, searchSources, searchProjectFailure, openSearchProject } from '../core/search-scope.js';
import { admitDatabaseFrom } from '../core/remote-admission.js';
import { rootExclusionsFrom } from '../core/root-exclusions.js';
import { requestSpaceId } from '../embedding/space-readers.js';
import { queryVector, queryLossFields, type QueryVectorResult } from '../embedding/query.js';
import { defaultReaderSpaceResolver } from '../embedding/space-query.js';
import { anyNomicFamily, requestSpaceWithScope,
  type ReaderSpaceResolver, type RequestSpace } from '../embedding/space-readers.js';
import type { ScopeSpaceRecord } from '../core/scope-space.js';
import type { SearchHomeContext, SearchProject, SearchScope, SearchListOutcomes } from '../core/search-scope.js';
import { fileIndexingOff } from './scope.js';
import { filteredEmptyFileSearch } from './source-read.js';
import { searchFileProject, manifestFilterSql, hasMatchingManifest,
  type FileList } from './search-snapshot.js';
import { turnBetweenTargets, yieldToLoop } from '../core/loop-yield.js';
import { SearchReaderError, type SearchReaderBinding } from '../host/v2/search-reader.js';
import type { FileHomeInput } from '../host/v2/search-reader-worker.js';
export type { SearchHomeContext } from '../core/search-scope.js';
export type { FileProjectSearchOptions } from './search-snapshot.js';

function homeContext(home: SearchHomeContext | string): SearchHomeContext {
  // Legacy programmatic display-ID callers retain their result shape, but never acquire a guessed root.
  return typeof home === 'string' ? { project_id: home } : home;
}

/** One producer coordinate for both async scope paths; the caller's frozen provider class is passed unchanged. */
function embedFileQuery(embeddingProvider: EmbeddingProvider, query: string): Promise<QueryVectorResult> {
  return queryVector(embeddingProvider, query, 'file_search');
}

/** CP-stm-108 / CP-stm-113 A2: a request's query space and, when the 8B was tried and not used, why (the existing
 * categorical codes). Reported to the caller's optional callback, so the search result itself is unchanged. */
export interface FileRequestSpace {
  readonly space: RequestSpace;
  readonly fallback?: { readonly to: 'nomic' | 'words'; readonly reason: string; readonly detail?: string };
  /** CP-stm-132 (file payload v3): when the searched homes were not all active in one llama space, the readable homes not
   * active in the space most of them were in (each with its own active space ID; null when none is recorded). */
  readonly off_space?: ScopeSpaceRecord['off_space'];
}

/** CP-stm-108 §12.7, one query space per request: the 8B only when every home's files consumer is active in
 * it and its query vector arrives within the provider's wait; otherwise nomic for every home. Unswitched
 * homes take today's single nomic call. With no nomic family left anywhere, the 8B loss is the call's result. */
async function embedFileRequest(
  homes: readonly { readonly db: Database; readonly projectId: string }[], embeddingProvider: EmbeddingProvider, query: string,
  resolver?: ReaderSpaceResolver,
): Promise<{ result: QueryVectorResult } & FileRequestSpace> {
  const dbs = homes.map(home => home.db);
  const { space, scope } = requestSpaceWithScope(homes, 'files'), spaceId = requestSpaceId(space);
  if (spaceId) {
    const served = (resolver ?? defaultReaderSpaceResolver(embeddingProvider))(spaceId);
    const result: QueryVectorResult = served.provider ? await embedFileQuery(served.provider, query)
      : { vector: null, space: null, meaning_skipped: { reason: served.reason } };
    if (result.vector && result.space?.spaceId === spaceId) return { result, space };
    const missed = { reason: result.meaning_skipped?.reason ?? result.semantic_unavailable?.reason ?? 'unknown',
      ...(result.meaning_skipped?.detail ? { detail: result.meaning_skipped.detail } : {}) };
    if (!anyNomicFamily(dbs, 'files')) return { result: { ...result, vector: null }, space, fallback: { to: 'words', ...missed } };
    return { result: await embedFileQuery(embeddingProvider, query), space: 'nomic', fallback: { to: 'nomic', ...missed } };
  }
  // CP-stm-132: a mixed scope always lands here (its homes' active spaces differ, so the request is nomic, as before).
  return { result: await embedFileQuery(embeddingProvider, query), space: 'nomic', ...(scope ? { off_space: scope.off_space } : {}) };
}

/** `excluded`: this home's excluded folders inside the project's folder, whose rows no read serves (SAMS-03). */
interface PreparedProject { project: SearchProject; db: Database; vecLoaded: boolean; remote: boolean; matches: boolean; excluded: string[]; held?: boolean }
function prepareProjects(db: Database, params: FileSearchParams, scope: SearchScope, localOff = false): PreparedProject[] {
  const targets: PreparedProject[] = [];
  for (const project of scope.projects) {
    let remote: Database | undefined;
    // Release item M (K-03 c): with this project's file indexing off, its rows are not read, even before cleanup
    // empties them, and the sources report it as not searched for that reason.
    if (project.home && localOff) { scope.not_searched.push(searchProjectFailure(project, 'file_indexing_off')); continue; }
    try {
      // Design audit SAMS-03: decided by this home's policy, whatever the project's own index still holds.
      const excluded = rootExclusionsFrom(db, project.root);
      const lease = project.home ? { db, vecLoaded: true } : openSearchProject(project, db);
      if (!lease) { scope.not_searched.push(searchProjectFailure(project, 'unavailable')); continue; }
      if (!project.home) remote = lease.db;
      targets.push({ project, ...lease, remote: !project.home, excluded, matches: hasMatchingManifest(lease.db, manifestFilterSql(params), excluded, project.root) });
    } catch (error) {
      remote?.close();
      scope.not_searched.push(searchProjectFailure(project, 'error'));
    }
  }
  return targets;
}
/** One cross-project file search's merge state; each target adds to it in scope order. */
interface FileSearchMerge {
  readonly scope: SearchScope; readonly params: FileSearchParams; readonly queryResult: QueryVectorResult;
  readonly requestSpace?: RequestSpace; readonly maxResults: number;
  readonly sources: ReturnType<typeof searchSources<'hybrid' | 'keyword', FileList>>;
  readonly candidates: Array<{ row: FileSearchResult; position: number; order: number }>;
  totalMatches: number;
}
function fileSearchMerge(scope: SearchScope, params: FileSearchParams, queryResult: QueryVectorResult,
  config?: SamsConfig, requestSpace?: RequestSpace): FileSearchMerge {
  return { scope, params, queryResult, ...(requestSpace ? { requestSpace } : {}), candidates: [], totalMatches: 0,
    maxResults: params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS,
    sources: searchSources<'hybrid' | 'keyword', FileList>(scope) };
}
export interface NativeFileSearch { reader: SearchReaderBinding; signal: AbortSignal }
type FileReaderCall = NativeFileSearch & { db: Database; federation?: Database | null };
function checkFileConnection(db: Database): void {
  if (db.inTransaction) throw new SearchReaderError('SEARCH_READER_UNAVAILABLE', 'unexpected open transaction');
}

function readFileTarget(call: FileReaderCall, source: Database, input: FileHomeInput, target?: PreparedProject) {
  const path = source.filename, peer = target?.remote ? target.project : undefined;
  const check = () => {
    try {
      if (source.filename !== path || !source.query('SELECT 1').get()) throw new Error('source connection changed');
      if (peer) {
        if (!call.federation?.query('SELECT 1 FROM projects WHERE id=? AND active=1 AND name=? AND path=? AND db_relative=?')
          .get(peer.id, peer.name, peer.path!, peer.db_relative!)) throw new Error('registration changed');
        admitDatabaseFrom(call.db, path);
      }
    } catch {
      throw new SearchReaderError('SEARCH_READER_STALE', `${input.projectId}: registration or admission changed while waiting; retry`);
    }
    checkFileConnection(call.db);
    if (source !== call.db) checkFileConnection(source);
  };
  checkFileConnection(call.db);
  if (source !== call.db) checkFileConnection(source);
  // The availability flag belongs to the source handle, not to the activation's internal handle.
  if (input.vector) {
    try { input.vecLoaded = !!source.query('SELECT vec_version()').get(); } catch { /* same missing extension verdict */ }
  }
  return call.reader.read({ kind: 'file-home', db: { path, route: peer ? 'file-peer' : 'file-own' }, input }, call.signal, check,
    peer && target ? held => { target.held = held; } : undefined);
}

/** The same merge/qualification applies to a local snapshot and to a closed Worker reply. */
function searchFileTarget(merge: FileSearchMerge, target: PreparedProject, position: number, native?: FileReaderCall): void | Promise<void> {
  const { project } = target, { params, queryResult, requestSpace, maxResults, sources, candidates } = merge;
  const accept = (output: FileSearchOutput, outcomes: SearchListOutcomes<FileList>) => {
    if (target.matches && ![...outcomes.values()].some(success => success)) {
      (sources.not_searched ??= []).push(searchProjectFailure(project, 'error')); return;
    }
    const failed = [...outcomes].filter(([, success]) => !success).map(([list]) => list);
    sources.searched.push(Object.assign({ project: project.name, project_id: project.result_id,
      search: outcomes.has('meaning') ? 'hybrid' as const : 'keyword' as const,
      ...(output.meaning_skipped || queryResult.meaning_skipped ? { meaning: {
        status: output.meaning_skipped?.partial ? 'partial' as const : 'skipped' as const,
        reason: (output.meaning_skipped ?? queryResult.meaning_skipped)!.reason } } : {}),
      ...(failed.length ? { failed } : {}), ...(project.root === undefined ? {} : { root: project.root }) },
      'file_index' in output ? { file_index: output.file_index } : {}));
    merge.totalMatches += output.total_matches;
    output.results.forEach((row, order) => candidates.push({ row, position, order }));
  };
  const refuse = (error: unknown) => {
    // The incumbent may come from another packet copy and have a different Error subclass identity.
    const readerError = native && error instanceof Error && error.message.startsWith('SEARCH_READER_');
    if (native?.signal.aborted || readerError && error.message.startsWith('SEARCH_READER_DISPOSED:')) throw error;
    (sources.not_searched ??= []).push(readerError
      ? { ...searchProjectFailure(project, 'search_reader'), detail: error.message }
      : searchProjectFailure(project, 'error'));
  };
  try {
    const outcomes: SearchListOutcomes<FileList> = new Map();
    if (!target.matches) return accept(filteredEmptyFileSearch(target.db), outcomes);
    const projectOptions = { filterAlreadyChecked: true, querySpace: queryResult.space, sourceRoot: project.root,
      ...(requestSpace ? { requestSpace } : {}) };
    const excluded = target.excluded.length ? { file_root_exclusions: target.excluded } : undefined;
    if (native) return readFileTarget(native, target.db, {
      ...projectOptions, params: fileReadParams(params, maxResults), projectId: project.result_id,
      vector: queryResult.vector, vecLoaded: false, collect: true, ...(excluded ? { config: excluded } : {}),
    }, target).then(({ result, outcomes }) => accept(result, new Map(outcomes))).catch(refuse);
    accept(searchFileProject(target.db, { ...params, max_results: maxResults }, project.result_id, queryResult.vector,
      excluded, { outcomes, ...projectOptions, vecLoaded: target.vecLoaded }), outcomes);
  } catch (error) {
    refuse(error);
  }
}
const fileReadParams = ({ query, file_category, file_path_pattern, section_heading }: FileSearchParams, max_results: number) =>
  ({ query, file_category, file_path_pattern, section_heading, max_results });
const fileReadConfig = ({ file_include_patterns, file_exclude_patterns, file_scope_exclude_patterns, file_scope_allow_patterns,
  file_index_code_extensions, file_category_suffixes, file_authority_patterns }: SamsConfig) => ({ file_include_patterns,
  file_exclude_patterns, file_scope_exclude_patterns, file_scope_allow_patterns, file_index_code_extensions, file_category_suffixes, file_authority_patterns });
/** Design audit SAMS-03: this project's own read, with the home's excluded folders inside it withheld. */
function ownReadConfig(db: Database, root: string | undefined, config?: SamsConfig) {
  const excluded = rootExclusionsFrom(db, root);
  return {
    excluded,
    reader: config || excluded.length ? { ...(config ? fileReadConfig(config) : {}), ...(excluded.length ? { file_root_exclusions: excluded } : {}) }
      : undefined,
    local: excluded.length ? { ...config, file_root_exclusions: excluded } : config,
  };
}
function finishFileMerge(merge: FileSearchMerge): FileSearchOutput {
  const { candidates, maxResults, totalMatches } = merge;
  candidates.sort((a, b) => (b.row.score - a.row.score) || (a.position - b.position) || (a.order - b.order));
  return { sources: merge.sources, results: candidates.slice(0, maxResults).map(candidate => candidate.row), total_matches: totalMatches,
    truncated: totalMatches > maxResults, ...queryLossFields(merge.queryResult) };
}
function finishFileSearch(
  targets: PreparedProject[], scope: SearchScope, params: FileSearchParams, queryResult: QueryVectorResult,
  config?: SamsConfig, requestSpace?: RequestSpace,
): FileSearchOutput {
  const merge = fileSearchMerge(scope, params, queryResult, config, requestSpace);
  for (const [position, target] of targets.entries()) searchFileTarget(merge, target, position);
  return finishFileMerge(merge);
}
/** CP-stm-125 D: the async entry's merge, with C's turn of the event loop (turnBetweenTargets) before each target's
 * search, never inside one. A cross-project search held the loop for the sum of its homes' searches (30.9 s in the field;
 * 2.6-5.8 s on copies of all 16 homes). Within this loop a stretch is now at most about LOOP_YIELD.sliceMs of work plus
 * one home's search; no turn is taken while a checked connection is in a transaction. */
async function finishFileSearchTurning(
  db: Database, targets: PreparedProject[], scope: SearchScope, params: FileSearchParams, queryResult: QueryVectorResult,
  config?: SamsConfig, requestSpace?: RequestSpace, native?: FileReaderCall,
): Promise<FileSearchOutput> {
  const merge = fileSearchMerge(scope, params, queryResult, config, requestSpace);
  const betweenTargets = turnBetweenTargets(scope.projects.length, () => [db, ...targets.map(target => target.db)], yieldToLoop);
  for (const [position, target] of targets.entries()) {
    await betweenTargets();
    native?.signal.throwIfAborted();
    if (position === 0) native?.reader.check();
    const searched = searchFileTarget(merge, target, position, native);
    if (searched) await searched;
  }
  return finishFileMerge(merge);
}

/** Synchronous entry stays keyword-only, even if a provider is passed. */
export function executeFileSearch(
  db: Database, params: FileSearchParams, _embeddingProvider: EmbeddingProvider | null,
  home: SearchHomeContext | string, federationDb?: Database | null, config?: SamsConfig,
): FileSearchOutput {
  const context = homeContext(home);
  const localOff = config ? fileIndexingOff(config) : false;
  if (!searchScopeMode(params).report) return localOff ? { results: [], total_matches: 0, truncated: false }
    : searchFileProject(db, params, context.project_id, null, ownReadConfig(db, context.root, config).local, { sourceRoot: context.root });
  const scope = resolveSearchScope(db, params, context, federationDb);
  if (!sanitizeFTS5Query(params.query)) return { sources: searchSources<'hybrid' | 'keyword', FileList>(scope), results: [], total_matches: 0, truncated: false };
  const targets = prepareProjects(db, params, scope, localOff);
  try { return finishFileSearch(targets, scope, params, { vector: null, space: null }, config); }
  finally { for (const target of targets) if (target.remote) target.db.close(); }
}

/** Async entry embeds once after some scoped project's filter check succeeds. */
export async function executeFileSearchAsync(
  db: Database, params: FileSearchParams, embeddingProvider: EmbeddingProvider | null,
  home: SearchHomeContext | string | (() => SearchHomeContext), federationDb?: Database | null, config?: SamsConfig,
  spaceResolver?: ReaderSpaceResolver, onRequestSpace?: (request: FileRequestSpace) => void, native?: NativeFileSearch,
): Promise<FileSearchOutput> {
  const call = native && { ...native, db, federation: federationDb };
  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  const checkNative = () => { call!.reader.check(); call!.signal.throwIfAborted(); checkFileConnection(db); };
  if (call) {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
      throw new SearchReaderError('SEARCH_REQUEST_UNSUPPORTED', `max_results must be a whole number from 1 to 200 (got ${maxResults})`);
    }
    checkNative();
  }
  const context = homeContext(typeof home === 'function' ? home() : home);
  // Release item M (K-03 c): off is decided before any file rows, embedding or reader job.
  const localOff = config ? fileIndexingOff(config) : false;
  if (!searchScopeMode(params).report) {
    if (localOff) return { results: [], total_matches: 0, truncated: false };
    const options = { sourceRoot: context.root };
    const own = ownReadConfig(db, context.root, config);
    if (!embeddingProvider) return call ? (await readFileTarget(call, db, { ...options, params: fileReadParams(params, maxResults),
      projectId: context.project_id, vector: null, vecLoaded: false, collect: false,
      config: own.reader })).result
      : searchFileProject(db, params, context.project_id, null, own.local, options);
    if (!sanitizeFTS5Query(params.query)) return { results: [], total_matches: 0, truncated: false };
    if (!hasMatchingManifest(db, manifestFilterSql(params), own.excluded, context.root)) return filteredEmptyFileSearch(db);
    const { result, ...request } = await embedFileRequest([{ db, projectId: context.project_id }], embeddingProvider, params.query, spaceResolver);
    onRequestSpace?.(request);
    if (call) {
      checkNative();
      const reply = await readFileTarget(call, db, { ...options, params: fileReadParams(params, maxResults), projectId: context.project_id,
        vector: result.vector, querySpace: result.space, requestSpace: request.space, filterAlreadyChecked: true, vecLoaded: false, collect: false,
        config: own.reader });
      return { ...reply.result, ...queryLossFields(result) };
    }
    return { ...searchFileProject(db, params, context.project_id, result.vector, own.local,
      { filterAlreadyChecked: true, querySpace: result.space, sourceRoot: context.root, requestSpace: request.space }), ...queryLossFields(result) };
  }
  const scope = resolveSearchScope(db, params, context, federationDb);
  if (!sanitizeFTS5Query(params.query)) return { sources: searchSources<'hybrid' | 'keyword', FileList>(scope), results: [], total_matches: 0, truncated: false };
  const targets = prepareProjects(db, params, scope, localOff);
  try {
    // Inference exceptions remain call-level errors, outside every list/project catch.
    const request = embeddingProvider && targets.some(target => target.matches)
      // Only homes whose filters match are searched, so only they decide the request's space.
      ? await embedFileRequest(targets.filter(target => target.matches).map(target => ({ db: target.db, projectId: target.project.result_id })),
        embeddingProvider, params.query, spaceResolver) : null;
    if (request) { const { result: _result, ...space } = request; onRequestSpace?.(space); }
    if (call) checkNative();
    return await finishFileSearchTurning(db, targets, scope, params, request?.result ?? { vector: null, space: null }, config, request?.space, call);
  } finally { for (const target of targets) if (target.remote && !target.held) target.db.close(); }
}
