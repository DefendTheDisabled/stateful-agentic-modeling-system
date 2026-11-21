/**
 * file_search (§5.9): each project's own keyword/meaning lists, then own-score merge.
 * Category and relative-path GLOB precede retrieval; heading substring follows fusion.
 * Physical KNN depths and stable insertion-order ties are unchanged (CP-stm-083 C6).
 * Shared queries are connection-owned so closing a per-call remote lease finalizes them.
 */
import { Database } from 'bun:sqlite';
import type { FileSearchParams, FileSearchOutput, FileSearchResult, EmbeddingProvider, FileCategory, WriteAuthority, MeaningSkipped } from '../types.js';
import { FILE_SEARCH_MAX_RESULTS, FILE_SEARCH_RRF_K, FILE_SEARCH_VEC_K, FILE_FTS5_WEIGHTS, OVERFETCH_MULTIPLIER, VEC0_MAX_K } from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { samsDebug } from '../core/debug.js';
import { resolveSearchScope, searchScopeMode, searchSources, searchProjectFailure, openSearchProject, searchMeaningVerdict } from '../core/search-scope.js';
import { withSearchReadSnapshot } from '../read/search-experiment.js';
import { eligibleCutSql, type VectorSpace } from '../embedding/vector-space.js';
import { requestSpaceId } from '../embedding/space-readers.js';
import { queryVector, queryLossFields, type QueryVectorResult } from '../embedding/query.js';
import { scopedNearest } from '../embedding/vec0-nearest.js';
import { anyNomicFamily, consumerReadTable, defaultReaderSpaceResolver, requestSpaceWithScope,
  type ReaderSpaceResolver, type RequestSpace } from '../embedding/space-readers.js';
import type { ScopeSpaceRecord } from '../core/scope-space.js';
import type { SearchHomeContext, SearchProject, SearchScope, SearchListOutcomes } from '../core/search-scope.js';
import { fileIndexingOff } from './scope.js';
import { fileSourceReadContext, fileReadFlags, type FileReadManifest } from './source-read.js';
import { turnBetweenTargets, yieldToLoop } from '../core/loop-yield.js';
export type { SearchHomeContext } from '../core/search-scope.js';

interface FTS5Row { id: number; section_heading: string | null; rank: number }
interface ChunkBody {
  chunk_content: string; line_start: number | null; line_end: number | null;
  source_start_utf16?: number | null; source_end_utf16?: number | null;
}
interface VecRow extends ChunkBody { id: number; file_id: number; section_heading: string | null; distance: number }
interface ManifestJoinRow extends FileReadManifest { file_category: FileCategory; write_authority: WriteAuthority }
interface ManifestFilterSql { sql: string; params: string[] }
type FileList = 'keyword' | 'meaning';

function computeRRF(
  fts5Results: Array<{ id: number; rank: number }>, vecResults: Array<{ id: number; rank: number }>, kFts: number, kVec: number,
): Map<number, { ftsRank: number | null; vecRank: number | null; score: number }> {
  const scores = new Map<number, { ftsRank: number | null; vecRank: number | null; score: number }>();
  for (let i = 0; i < fts5Results.length; i++) {
    const r = fts5Results[i];
    const existing = scores.get(r.id) ?? { ftsRank: null, vecRank: null, score: 0 };
    existing.ftsRank = i + 1; existing.score += 1 / (kFts + i + 1); scores.set(r.id, existing);
  }
  for (let i = 0; i < vecResults.length; i++) {
    const r = vecResults[i];
    const existing = scores.get(r.id) ?? { ftsRank: null, vecRank: null, score: 0 };
    existing.vecRank = i + 1; existing.score += 1 / (kVec + i + 1); scores.set(r.id, existing);
  }
  return scores;
}

/** Binding count depends on filters, never on manifest cardinality (CP-stm-082 B4). */
function manifestFilterSql(input: FileSearchParams): ManifestFilterSql | null {
  const conditions: string[] = [], params: string[] = [];
  if (input.file_category) { conditions.push('m.file_category = ?'); params.push(input.file_category); }
  if (input.file_path_pattern) { conditions.push('m.file_path GLOB ?'); params.push(input.file_path_pattern); }
  return conditions.length ? { sql: `SELECT m.id FROM project_file_manifest m WHERE ${conditions.join(' AND ')}`, params } : null;
}
function hasMatchingManifest(db: Database, filter: ManifestFilterSql | null): boolean {
  if (!filter) return true;
  const row = db.query(`SELECT EXISTS(${filter.sql}) AS found`).get(...filter.params) as { found: number };
  return row.found === 1;
}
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

export interface FileProjectSearchOptions {
  querySpace?: VectorSpace | null;
  vecLoaded?: boolean;
  outcomes?: SearchListOutcomes<FileList>;
  /** Async dispatch already ran the same filter check before query inference. */
  filterAlreadyChecked?: boolean;
  sourceRoot?: string;
  /** CP-stm-108: the request's query space; the family is resolved inside the read snapshot. Absent: today's table. */
  requestSpace?: RequestSpace;
}

/** Acceptance seam: one supplied database, optional precomputed vector, no inference or dispatch. */
export function searchFileProject(
  db: Database, params: FileSearchParams, projectId: string, queryEmbedding: Float32Array | null = null,
  config?: SamsConfig, options?: FileProjectSearchOptions,
): FileSearchOutput {
  return withSearchReadSnapshot(db, () => searchFileProjectSnapshot(db, params, projectId, queryEmbedding, config, options));
}
function searchFileProjectSnapshot(
  db: Database, params: FileSearchParams, projectId: string, queryEmbedding: Float32Array | null,
  config?: SamsConfig, options?: FileProjectSearchOptions,
): FileSearchOutput {
  const sanitizedQuery = sanitizeFTS5Query(params.query);
  if (!sanitizedQuery) return { results: [], total_matches: 0, truncated: false };
  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  const overfetch = maxResults * OVERFETCH_MULTIPLIER;
  const source = fileSourceReadContext(db, config);
  const offsets = source.columns ? 'pf.source_start_utf16,pf.source_end_utf16' : 'NULL AS source_start_utf16,NULL AS source_end_utf16';
  const manifestFilter = manifestFilterSql(params);
  if (!options?.filterAlreadyChecked && !hasMatchingManifest(db, manifestFilter)) {
    // A healthy excluded manifest is searched-empty, not a failed project.
    options?.outcomes?.set('keyword', true);
    return { results: [], total_matches: 0, truncated: false };
  }
  let fts5Results: FTS5Row[] = [];
  try {
    // Prepare and execution are inside the same per-list catch. A keyword failure cannot skip meaning.
    const fts5SQL = `
      SELECT pf.id, pf.section_heading,
             bm25(project_files_fts, ${FILE_FTS5_WEIGHTS.chunk_content}, ${FILE_FTS5_WEIGHTS.section_heading}) AS rank
      FROM project_files_fts
      JOIN project_files pf ON pf.id = project_files_fts.rowid
      WHERE project_files_fts MATCH ?
        AND pf.file_id IN (${source.manifestSql}) AND ${source.spanSql}
        ${manifestFilter ? `AND pf.file_id IN (${manifestFilter.sql})` : ''}
      ORDER BY rank LIMIT ?
    `;
    fts5Results = db.query(fts5SQL).all(sanitizedQuery, ...source.params, ...(manifestFilter?.params ?? []), overfetch) as FTS5Row[];
    options?.outcomes?.set('keyword', true);
  } catch (error) {
    if (!options?.outcomes) throw error; // Plain local failure behavior is unchanged.
    options.outcomes.set('keyword', false);
  }
  let vecResults: VecRow[] = [];
  let meaningSkipped: MeaningSkipped | undefined;
  // Identifiers come from the legacy constant or a compiled family set, never from input.
  const family = options?.requestSpace === undefined ? { table: 'vec_project_files', column: 'chunk_embedding' }
    : consumerReadTable(db, 'files', options.requestSpace);
  if (queryEmbedding && !family) {
    meaningSkipped = { reason: 'space_not_kept', scope: 'files' };
    queryEmbedding = null;
  }
  const vecTable = family?.table ?? 'vec_project_files', vecColumn = family?.column ?? 'chunk_embedding';
  if (queryEmbedding) {
    const verdict = searchMeaningVerdict(db, vecTable, options?.querySpace ?? null, queryEmbedding.length, options?.vecLoaded);
    meaningSkipped = verdict.meaning_skipped;
    if (!verdict.usable) queryEmbedding = null;
  }
  if (queryEmbedding) {
    try {
      const budget = manifestFilter ? overfetch : overfetch * 2;
      const k = Math.min(budget, VEC0_MAX_K);
      if (k < budget) samsDebug.warn('files', 'vec0 KNN budget clamped to sqlite-vec limit', { budget, k });
      const eligible = eligibleCutSql(db, vecTable, options?.querySpace,
        `SELECT pf.id FROM project_files pf WHERE pf.file_id IN (${source.manifestSql}) AND ${source.spanSql}${manifestFilter ? ` AND pf.file_id IN (${manifestFilter.sql})` : ''}`,
        [...source.params, ...(manifestFilter?.params ?? [])]);
      if (manifestFilter) {
        // Filtered k = min(3N,4096). Both arms start from the same rowid subquery (CP-stm-080 C10/DD17).
        // S2: scattered 8B file vectors near the 1/32 ceiling cost a scan's worth of reads. Keep only tiny scopes on points.
        const nearest = scopedNearest(db, vecTable, vecColumn, eligible, queryEmbedding, k, 64);
        if (nearest !== null) {
          // The helper supplies vec0's distance and tie order. Join only those IDs back to chunks,
          // then walk the helper's list: neither SQL delivery order nor JSON float parsing decides ranks.
          const rows = nearest.length ? db.query<Omit<VecRow, 'distance'>, [string]>(`
            SELECT pf.id, pf.file_id, pf.chunk_content, pf.section_heading, pf.line_start, pf.line_end, ${offsets}
            FROM project_files pf WHERE pf.id IN (SELECT value FROM json_each(?))
          `).all(JSON.stringify(nearest.map(n => n.rowid))) : [];
          const byId = new Map(rows.map(row => [row.id, row]));
          for (const n of nearest) {
            const row = byId.get(n.rowid);
            if (row) vecResults.push({ ...row, distance: n.distance });
          }
        } else {
          vecResults = db.query(`
            WITH nearest AS MATERIALIZED (
              SELECT rowid AS id, distance FROM ${vecTable}
              WHERE ${vecColumn} MATCH ?
                AND rowid IN (${eligible.sql})
                AND k = ?
            )
            SELECT n.id, n.distance, pf.file_id, pf.chunk_content, pf.section_heading, pf.line_start, pf.line_end, ${offsets}
            FROM nearest n JOIN project_files pf ON pf.id = n.id ORDER BY n.distance
          `).all(queryEmbedding, ...eligible.params as any[], k) as VecRow[];
        }
      } else {
        // Unfiltered physical k = min(6N,4096), joined then sliced to 3N, exactly as before.
        const rawVec = db.query(`
          SELECT vpf.rowid AS id, vpf.distance, pf.file_id, pf.chunk_content, pf.section_heading,
                 pf.line_start, pf.line_end, ${offsets}
          FROM ${vecTable} vpf JOIN project_files pf ON pf.id = vpf.rowid
          WHERE vpf.${vecColumn} MATCH ? AND vpf.rowid IN (${eligible.sql}) AND k = ? ORDER BY vpf.distance
        `).all(queryEmbedding, ...eligible.params as any[], k) as VecRow[];
        vecResults = rawVec.slice(0, overfetch);
      }
      options?.outcomes?.set('meaning', true);
    } catch (error) {
      options?.outcomes?.set('meaning', false);
      samsDebug.warn('files', 'vec0 semantic search failed — FTS5 only', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const rrfScores = computeRRF(fts5Results.map((r, i) => ({ id: r.id, rank: i + 1 })),
    vecResults.map((r, i) => ({ id: r.id, rank: i + 1 })), FILE_SEARCH_RRF_K, FILE_SEARCH_VEC_K);
  const chunks = new Map<number, FTS5Row | VecRow>();
  for (const row of fts5Results) chunks.set(row.id, row);
  for (const row of vecResults) if (!chunks.has(row.id)) chunks.set(row.id, row);
  // Stable sort preserves each project's own keyword-then-vector insertion order on ties.
  let sorted = [...rrfScores].sort((a, b) => b[1].score - a[1].score);
  if (params.section_heading) sorted = sorted.filter(([id]) => chunks.get(id)?.section_heading?.toLowerCase().includes(params.section_heading!.toLowerCase()));
  const totalMatches = sorted.length;
  const results: FileSearchResult[] = [];
  const manifestSelect = `SELECT pfm.file_path, pfm.file_category, pfm.write_authority,pfm.file_mtime,pfm.file_size,pfm.index_status
    ${source.columns ? ',pfm.layout_version,pfm.scope_generation,pfm.decode_lossy' : ''}`;
  const manifestJoin = 'FROM project_file_manifest pfm JOIN project_files pf ON pf.file_id = pfm.id WHERE pf.id = ?';
  for (const [id, scoreData] of sorted.slice(0, maxResults)) {
    const chunk = chunks.get(id);
    if (!chunk) continue;
    // Hydrate just the surviving keyword candidates, inside the same snapshot. The meaning arm already has its bodies.
    let manifest: ManifestJoinRow, body: ChunkBody;
    if ('chunk_content' in chunk) {
      const row = db.query<ManifestJoinRow, [number]>(`${manifestSelect} ${manifestJoin}`).get(id);
      if (!row) continue;
      manifest = row; body = chunk;
    } else {
      const row = db.query<ManifestJoinRow & ChunkBody, [number]>(
        `${manifestSelect},pf.chunk_content,pf.line_start,pf.line_end,${offsets} ${manifestJoin}`).get(id);
      if (!row) continue;
      manifest = row; body = row;
    }
    results.push(Object.assign({ project_id: projectId, file_path: manifest.file_path, section_heading: chunk.section_heading,
      line_start: body.line_start, line_end: body.line_end, chunk_content: body.chunk_content,
      file_category: manifest.file_category, write_authority: manifest.write_authority, score: scoreData.score,
      match_type: scoreData.ftsRank && scoreData.vecRank ? 'hybrid' as const : scoreData.vecRank ? 'semantic' as const : 'keyword' as const },
      { source_start_utf16: source.current(manifest) ? body.source_start_utf16 ?? null : null,
        source_end_utf16: source.current(manifest) ? body.source_end_utf16 ?? null : null,
        ...(!source.current(manifest) ? { legacy_layout: true as const } : {}), ...fileReadFlags(manifest, options?.sourceRoot) }));
  }
  return Object.assign({ results, total_matches: totalMatches, truncated: totalMatches > maxResults,
    ...(meaningSkipped ? { meaning_skipped: meaningSkipped } : {}) }, { file_index: source.qualification });
}

interface PreparedProject { project: SearchProject; db: Database; vecLoaded: boolean; remote: boolean; matches: boolean }
function prepareProjects(db: Database, params: FileSearchParams, scope: SearchScope, localOff = false): PreparedProject[] {
  const targets: PreparedProject[] = [];
  for (const project of scope.projects) {
    let remote: Database | undefined;
    // Release item M (K-03 c): with this project's file indexing off, its rows are not read, even before cleanup
    // empties them, and the sources report it as not searched for that reason.
    if (project.home && localOff) { scope.not_searched.push(searchProjectFailure(project, 'file_indexing_off')); continue; }
    try {
      const lease = project.home ? { db, vecLoaded: true } : openSearchProject(project, db);
      if (!lease) { scope.not_searched.push(searchProjectFailure(project, 'unavailable')); continue; }
      if (!project.home) remote = lease.db;
      targets.push({ project, ...lease, remote: !project.home, matches: hasMatchingManifest(lease.db, manifestFilterSql(params)) });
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
/** One target's search (its own read snapshot, inside searchFileProject) and its rows and source record. */
function searchFileTarget(merge: FileSearchMerge, target: PreparedProject, position: number): void {
  const { project } = target, { params, queryResult, requestSpace, maxResults, sources, candidates } = merge;
  try {
    const outcomes: SearchListOutcomes<FileList> = new Map();
    const output = target.matches
      ? searchFileProject(target.db, { ...params, max_results: maxResults }, project.result_id, queryResult.vector,
        undefined, { outcomes, filterAlreadyChecked: true, querySpace: queryResult.space, vecLoaded: target.vecLoaded, sourceRoot: project.root,
          ...(requestSpace ? { requestSpace } : {}) })
      : { results: [], total_matches: 0, truncated: false };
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
  } catch (error) {
    (sources.not_searched ??= []).push(searchProjectFailure(project, 'error'));
  }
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
  config?: SamsConfig, requestSpace?: RequestSpace,
): Promise<FileSearchOutput> {
  const merge = fileSearchMerge(scope, params, queryResult, config, requestSpace);
  const betweenTargets = turnBetweenTargets(scope.projects.length, () => [db, ...targets.map(target => target.db)], yieldToLoop);
  for (const [position, target] of targets.entries()) {
    await betweenTargets();
    searchFileTarget(merge, target, position);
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
    : searchFileProject(db, params, context.project_id, null, config, { sourceRoot: context.root });
  const scope = resolveSearchScope(db, params, context, federationDb);
  if (!sanitizeFTS5Query(params.query)) return { sources: searchSources<'hybrid' | 'keyword', FileList>(scope), results: [], total_matches: 0, truncated: false };
  const targets = prepareProjects(db, params, scope, localOff);
  try { return finishFileSearch(targets, scope, params, { vector: null, space: null }, config); }
  finally { for (const target of targets) if (target.remote) target.db.close(); }
}

/** Async entry embeds once after some scoped project's filter check succeeds. */
export async function executeFileSearchAsync(
  db: Database, params: FileSearchParams, embeddingProvider: EmbeddingProvider | null,
  home: SearchHomeContext | string, federationDb?: Database | null, config?: SamsConfig,
  spaceResolver?: ReaderSpaceResolver, onRequestSpace?: (request: FileRequestSpace) => void,
): Promise<FileSearchOutput> {
  const context = homeContext(home);
  // Release item M (K-03 c): file indexing off here means no local rows are read, before any query embedding.
  const localOff = config ? fileIndexingOff(config) : false;
  if (!searchScopeMode(params).report) {
    if (localOff) return { results: [], total_matches: 0, truncated: false };
    if (!embeddingProvider) return searchFileProject(db, params, context.project_id, null, config, { sourceRoot: context.root });
    if (!sanitizeFTS5Query(params.query) || !hasMatchingManifest(db, manifestFilterSql(params))) return { results: [], total_matches: 0, truncated: false };
    const { result, ...request } = await embedFileRequest([{ db, projectId: context.project_id }], embeddingProvider, params.query, spaceResolver);
    onRequestSpace?.(request);
    return { ...searchFileProject(db, params, context.project_id, result.vector, config,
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
    return await finishFileSearchTurning(db, targets, scope, params, request?.result ?? { vector: null, space: null }, config, request?.space);
  } finally { for (const target of targets) if (target.remote) target.db.close(); }
}
