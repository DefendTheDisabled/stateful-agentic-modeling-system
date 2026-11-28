import type { Database } from 'bun:sqlite';
import type { FileSearchParams, FileSearchOutput, FileSearchResult, FileCategory, WriteAuthority, MeaningSkipped } from '../types.js';
import { FILE_SEARCH_MAX_RESULTS, FILE_SEARCH_RRF_K, FILE_SEARCH_VEC_K, FILE_FTS5_WEIGHTS, OVERFETCH_MULTIPLIER, VEC0_MAX_K } from '../constants.js';
import { rootExclusionFilter, type FileScopeConfig } from './scope.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { samsDebug } from '../core/debug.js';
import { searchMeaningVerdict, type SearchListOutcomes } from '../core/search-scope.js';
import { withSearchReadSnapshot } from '../read/search-experiment.js';
import { eligibleCutSql, type VectorSpace } from '../embedding/vector-space.js';
import { scopedNearest } from '../embedding/vec0-nearest.js';
import { consumerReadTable, type RequestSpace } from '../embedding/space-readers.js';
import { fileSourceReadContext, fileReadFlags, filteredEmptyFileSearch, type FileReadManifest } from './source-read.js';

interface FTS5Row { id: number; section_heading: string | null; rank: number }
interface ChunkBody {
  chunk_content: string; line_start: number | null; line_end: number | null;
  source_start_utf16?: number | null; source_end_utf16?: number | null;
}
interface VecRow extends ChunkBody { id: number; file_id: number; section_heading: string | null; distance: number }
interface ManifestJoinRow extends FileReadManifest { file_category: FileCategory; write_authority: WriteAuthority }
interface ManifestFilterSql { sql: string; params: string[] }
export type FileList = 'keyword' | 'meaning';
type FileSnapshotConfig = Partial<FileScopeConfig> & { file_search_max_results?: number };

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
export function manifestFilterSql(input: FileSearchParams): ManifestFilterSql | null {
  const conditions: string[] = [], params: string[] = [];
  if (input.file_category) { conditions.push('m.file_category = ?'); params.push(input.file_category); }
  if (input.file_path_pattern) { conditions.push('m.file_path GLOB ?'); params.push(input.file_path_pattern); }
  return conditions.length ? { sql: `SELECT m.id FROM project_file_manifest m WHERE ${conditions.join(' AND ')}`, params } : null;
}
/** `rootExclusions` (SAMS-03 review round 1): a row under one of the home's excluded folders is never served, so it is not
 * a match either, and cannot start query inference or choose the request's model. `sourceRoot` is the project folder, where
 * a stored name that could be another spelling of one is looked up (review round 2; files/scope.ts rootExclusionFilter). */
export function hasMatchingManifest(db: Database, filter: ManifestFilterSql | null, rootExclusions?: readonly string[],
  sourceRoot?: string): boolean {
  if (!filter) return true;
  const withheld = rootExclusionFilter(sourceRoot, rootExclusions);
  if (!withheld) {
    const row = db.query(`SELECT EXISTS(${filter.sql}) AS found`).get(...filter.params) as { found: number };
    return row.found === 1;
  }
  // Read whole, as fileSourceReadContext reads every manifest path: a statement left mid-step would hold its snapshot.
  const rows = db.query(`SELECT m.file_path FROM project_file_manifest m WHERE m.id IN (${filter.sql})`)
    .all(...filter.params) as { file_path: string }[];
  return rows.some(row => !withheld(row.file_path));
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
  config?: FileSnapshotConfig, options?: FileProjectSearchOptions,
): FileSearchOutput {
  return withSearchReadSnapshot(db, () => searchFileProjectSnapshot(db, params, projectId, queryEmbedding, config, options));
}
function searchFileProjectSnapshot(
  db: Database, params: FileSearchParams, projectId: string, queryEmbedding: Float32Array | null,
  config?: FileSnapshotConfig, options?: FileProjectSearchOptions,
): FileSearchOutput {
  const sanitizedQuery = sanitizeFTS5Query(params.query);
  if (!sanitizedQuery) return { results: [], total_matches: 0, truncated: false };
  const manifestFilter = manifestFilterSql(params);
  if (!options?.filterAlreadyChecked && !hasMatchingManifest(db, manifestFilter, config?.file_root_exclusions, options?.sourceRoot)) {
    // An absent matching manifest is searched-empty, even when coverage is qualified.
    options?.outcomes?.set('keyword', true);
    return filteredEmptyFileSearch(db);
  }
  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  const overfetch = maxResults * OVERFETCH_MULTIPLIER;
  const source = fileSourceReadContext(db, config, options?.sourceRoot);
  const offsets = source.columns ? 'pf.source_start_utf16,pf.source_end_utf16' : 'NULL AS source_start_utf16,NULL AS source_end_utf16';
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
