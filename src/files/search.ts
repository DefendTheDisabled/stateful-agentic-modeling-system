/**
 * file_search Tool Implementation (§5.9)
 *
 * Search pipeline:
 * 1. Pre-filter candidate set (file_category + file_path_pattern → candidate file_ids)
 * 2. FTS5 keyword search on project_files_fts (BM25 weighted)
 * 3. vec0 semantic search on vec_project_files (when embedding available)
 * 4. RRF fusion (K=60 keyword, K=40 vector)
 * 5. Section heading filter (post-fusion, substring match)
 * 6. Limit to max_results
 *
 * ⚠ Pre-fusion filtering: file_category and file_path_pattern applied BEFORE retrieval
 * ⚠ vec0 pre-filters by rowid IN (SELECT …) over the candidate set's chunks (CP-stm-080 C10)
 * ⚠ FTS5 weights: chunk_content=1.0, section_heading=3.0 (§5.9)
 * ⚠ Results include write_authority for behavioral guidance (§5.9)
 * ⚠ cross_project uses federation fan-out pattern (§5.4) with 0.75 multiplier
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  FileSearchParams, FileSearchOutput, FileSearchResult,
  EmbeddingProvider, FileCategory, WriteAuthority, ProjectRegistration,
} from '../types.js';
import {
  FILE_SEARCH_MAX_RESULTS,
  FILE_SEARCH_RRF_K,
  FILE_SEARCH_VEC_K,
  FILE_FTS5_WEIGHTS,
  FILE_CROSS_PROJECT_MULTIPLIER,
  OVERFETCH_MULTIPLIER,
  VEC0_MAX_K,
} from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { samsDebug } from '../core/debug.js';

// ─── Row types ────────────────────────────────────────────────

interface FTS5Row {
  id: number;
  file_id: number;
  chunk_content: string;
  section_heading: string | null;
  line_start: number | null;
  line_end: number | null;
  rank: number;
}

interface VecRow {
  id: number;
  file_id: number;
  chunk_content: string;
  section_heading: string | null;
  line_start: number | null;
  line_end: number | null;
  distance: number;
}

interface ManifestJoinRow {
  file_path: string;
  file_category: FileCategory;
  write_authority: WriteAuthority;
}

// ─── RRF Fusion ───────────────────────────────────────────────

function computeRRF(
  fts5Results: Array<{ id: number; rank: number }>,
  vecResults: Array<{ id: number; rank: number }>,
  kFts: number,
  kVec: number,
): Map<number, { ftsRank: number | null; vecRank: number | null; score: number }> {
  const scores = new Map<number, { ftsRank: number | null; vecRank: number | null; score: number }>();

  for (let i = 0; i < fts5Results.length; i++) {
    const r = fts5Results[i];
    const existing = scores.get(r.id) ?? { ftsRank: null, vecRank: null, score: 0 };
    existing.ftsRank = i + 1;
    existing.score += 1 / (kFts + i + 1);
    scores.set(r.id, existing);
  }

  for (let i = 0; i < vecResults.length; i++) {
    const r = vecResults[i];
    const existing = scores.get(r.id) ?? { ftsRank: null, vecRank: null, score: 0 };
    existing.vecRank = i + 1;
    existing.score += 1 / (kVec + i + 1);
    scores.set(r.id, existing);
  }

  return scores;
}

// ─── Search Implementation ────────────────────────────────────

/**
 * Synchronous FTS5-only file search. Used when no embedding provider.
 * When cross_project=true and federationDb is available, fans out to all
 * active federated projects per §5.4 pattern.
 */
export function executeFileSearch(
  db: Database,
  params: FileSearchParams,
  embeddingProvider: EmbeddingProvider | null,
  projectId: string,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050 (1e): file_search_max_results authority (constant fallback)
): FileSearchOutput {
  // Cross-project fan-out (§5.4, §5.9) — sync variant uses dedicated sync helper
  if (params.cross_project && federationDb) {
    return executeCrossProjectSearchSync(db, params, embeddingProvider, projectId, federationDb, config);
  }

  const sanitizedQuery = sanitizeFTS5Query(params.query);
  if (!sanitizedQuery) {
    return { results: [], total_matches: 0, truncated: false };
  }

  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  const overfetch = maxResults * OVERFETCH_MULTIPLIER;

  // ── Step 1: Pre-filter candidate file_ids ──
  let candidateFileIds: number[] | null = null;

  if (params.file_category || params.file_path_pattern) {
    let filterSQL = 'SELECT id FROM project_file_manifest WHERE 1=1';
    const filterParams: any[] = [];

    if (params.file_category) {
      filterSQL += ' AND file_category = ?';
      filterParams.push(params.file_category);
    }
    if (params.file_path_pattern) {
      filterSQL += ' AND file_path GLOB ?';
      filterParams.push(params.file_path_pattern);
    }

    const rows = db.prepare(filterSQL).all(...filterParams) as Array<{ id: number }>;
    candidateFileIds = rows.map(r => r.id);

    if (candidateFileIds.length === 0) {
      return { results: [], total_matches: 0, truncated: false };
    }
  }

  // ── Step 2: FTS5 keyword search ──
  let fts5SQL: string;
  const fts5Params: any[] = [];

  if (candidateFileIds) {
    const placeholders = candidateFileIds.map(() => '?').join(',');
    fts5SQL = `
      SELECT pf.id, pf.file_id, pf.chunk_content, pf.section_heading,
             pf.line_start, pf.line_end,
             bm25(project_files_fts, ${FILE_FTS5_WEIGHTS.chunk_content}, ${FILE_FTS5_WEIGHTS.section_heading}) AS rank
      FROM project_files_fts
      JOIN project_files pf ON pf.id = project_files_fts.rowid
      WHERE project_files_fts MATCH ?
        AND pf.file_id IN (${placeholders})
      ORDER BY rank
      LIMIT ?
    `;
    fts5Params.push(sanitizedQuery, ...candidateFileIds, overfetch);
  } else {
    fts5SQL = `
      SELECT pf.id, pf.file_id, pf.chunk_content, pf.section_heading,
             pf.line_start, pf.line_end,
             bm25(project_files_fts, ${FILE_FTS5_WEIGHTS.chunk_content}, ${FILE_FTS5_WEIGHTS.section_heading}) AS rank
      FROM project_files_fts
      JOIN project_files pf ON pf.id = project_files_fts.rowid
      WHERE project_files_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `;
    fts5Params.push(sanitizedQuery, overfetch);
  }

  const fts5Results = db.prepare(fts5SQL).all(...fts5Params) as FTS5Row[];

  // ── Step 3-4: RRF fusion (FTS5-only for sync variant) ──
  const ftsForRRF = fts5Results.map((r, i) => ({ id: r.id, rank: i + 1 }));
  const rrfScores = computeRRF(ftsForRRF, [], FILE_SEARCH_RRF_K, FILE_SEARCH_VEC_K);

  // Build result map for chunk data lookup
  const chunkDataMap = new Map<number, FTS5Row>();
  for (const r of fts5Results) chunkDataMap.set(r.id, r);

  // Sort by RRF score descending
  let sorted = [...rrfScores.entries()]
    .sort((a, b) => b[1].score - a[1].score);

  // ── Step 5: Section heading filter (post-fusion) ──
  if (params.section_heading) {
    const headingLower = params.section_heading.toLowerCase();
    sorted = sorted.filter(([id]) => {
      const data = chunkDataMap.get(id);
      return data?.section_heading?.toLowerCase().includes(headingLower);
    });
  }

  const totalMatches = sorted.length;

  // ── Step 6: Limit ──
  const limited = sorted.slice(0, maxResults);

  // ── Build results with manifest data ──
  const results: FileSearchResult[] = [];
  for (const [id, scoreData] of limited) {
    const chunk = chunkDataMap.get(id);
    if (!chunk) continue;

    const manifest = db.prepare(`
      SELECT pfm.file_path, pfm.file_category, pfm.write_authority
      FROM project_file_manifest pfm
      JOIN project_files pf ON pf.file_id = pfm.id
      WHERE pf.id = ?
    `).get(id) as ManifestJoinRow | null;

    if (!manifest) continue;

    const matchType = scoreData.ftsRank && scoreData.vecRank ? 'hybrid'
      : scoreData.vecRank ? 'semantic' : 'keyword';

    results.push({
      project_id: projectId,
      file_path: manifest.file_path,
      section_heading: chunk.section_heading,
      line_start: chunk.line_start,
      line_end: chunk.line_end,
      chunk_content: chunk.chunk_content,
      file_category: manifest.file_category,
      write_authority: manifest.write_authority,
      score: scoreData.score,
      match_type: matchType as 'keyword' | 'semantic' | 'hybrid',
    });
  }

  return {
    results,
    total_matches: totalMatches,
    truncated: totalMatches > maxResults,
  };
}

/**
 * Async variant that includes vec0 semantic search.
 * Use this when embedding provider is available.
 * When cross_project=true and federationDb is available, fans out to all
 * active federated projects per §5.4 pattern.
 */
export async function executeFileSearchAsync(
  db: Database,
  params: FileSearchParams,
  embeddingProvider: EmbeddingProvider | null,
  projectId: string,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050 (1e): file_search_max_results authority (constant fallback)
): Promise<FileSearchOutput> {
  // Cross-project fan-out (§5.4, §5.9)
  if (params.cross_project && federationDb) {
    return executeCrossProjectSearch(db, params, embeddingProvider, projectId, federationDb, true, config);
  }


  // If no embedding provider, fall back to sync FTS5-only
  if (!embeddingProvider) {
    return executeFileSearch(db, params, null, projectId, undefined, config);
  }

  const sanitizedQuery = sanitizeFTS5Query(params.query);
  if (!sanitizedQuery) {
    return { results: [], total_matches: 0, truncated: false };
  }

  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  const overfetch = maxResults * OVERFETCH_MULTIPLIER;

  // Pre-filter (same as sync variant)
  let candidateFileIds: number[] | null = null;
  if (params.file_category || params.file_path_pattern) {
    let filterSQL = 'SELECT id FROM project_file_manifest WHERE 1=1';
    const filterParams: any[] = [];
    if (params.file_category) {
      filterSQL += ' AND file_category = ?';
      filterParams.push(params.file_category);
    }
    if (params.file_path_pattern) {
      filterSQL += ' AND file_path GLOB ?';
      filterParams.push(params.file_path_pattern);
    }
    const rows = db.prepare(filterSQL).all(...filterParams) as Array<{ id: number }>;
    candidateFileIds = rows.map(r => r.id);
    if (candidateFileIds.length === 0) {
      return { results: [], total_matches: 0, truncated: false };
    }
  }

  // Embed query with search_query: prefix
  const queryEmbedding = await embeddingProvider.embedQuery(params.query);

  // FTS5 search (same as sync)
  let fts5SQL: string;
  const fts5Params: any[] = [];

  if (candidateFileIds) {
    const placeholders = candidateFileIds.map(() => '?').join(',');
    fts5SQL = `
      SELECT pf.id, pf.file_id, pf.chunk_content, pf.section_heading,
             pf.line_start, pf.line_end,
             bm25(project_files_fts, ${FILE_FTS5_WEIGHTS.chunk_content}, ${FILE_FTS5_WEIGHTS.section_heading}) AS rank
      FROM project_files_fts
      JOIN project_files pf ON pf.id = project_files_fts.rowid
      WHERE project_files_fts MATCH ?
        AND pf.file_id IN (${placeholders})
      ORDER BY rank LIMIT ?
    `;
    fts5Params.push(sanitizedQuery, ...candidateFileIds, overfetch);
  } else {
    fts5SQL = `
      SELECT pf.id, pf.file_id, pf.chunk_content, pf.section_heading,
             pf.line_start, pf.line_end,
             bm25(project_files_fts, ${FILE_FTS5_WEIGHTS.chunk_content}, ${FILE_FTS5_WEIGHTS.section_heading}) AS rank
      FROM project_files_fts
      JOIN project_files pf ON pf.id = project_files_fts.rowid
      WHERE project_files_fts MATCH ?
      ORDER BY rank LIMIT ?
    `;
    fts5Params.push(sanitizedQuery, overfetch);
  }
  const fts5Results = db.prepare(fts5SQL).all(...fts5Params) as FTS5Row[];

  // vec0 semantic search
  let vecResults: VecRow[] = [];
  if (queryEmbedding) {
    try {
      // CP-stm-080 C12: sqlite-vec rejects k > 4096, and the arm would silently go dark.
      // Below the limit both budgets are unchanged; above it the arm returns up to 4096 rows.
      const budget = candidateFileIds ? overfetch : overfetch * 2;
      const k = Math.min(budget, VEC0_MAX_K);
      if (k < budget) {
        samsDebug.warn('files', 'vec0 KNN budget clamped to sqlite-vec limit', { budget, k });
      }
      if (candidateFileIds) {
        // CP-stm-080 C10: take the nearest chunks among the filtered files' chunks, then join
        // chunk data. Always the rowid IN (SELECT …) form: sqlite-vec v0.1.9 applies a one-element
        // literal rowid IN (?) after the cut (zero rows in the measured case), so every eligible
        // set, including a single chunk, goes through the subquery (DD17).
        const placeholders = candidateFileIds.map(() => '?').join(',');
        vecResults = db.prepare(`
          WITH nearest AS MATERIALIZED (
            SELECT rowid AS id, distance
            FROM vec_project_files
            WHERE chunk_embedding MATCH ?
              AND rowid IN (SELECT id FROM project_files WHERE file_id IN (${placeholders}))
              AND k = ?
          )
          SELECT n.id, n.distance,
                 pf.file_id, pf.chunk_content, pf.section_heading,
                 pf.line_start, pf.line_end
          FROM nearest n
          JOIN project_files pf ON pf.id = n.id
          ORDER BY n.distance
        `).all(queryEmbedding, ...candidateFileIds, k) as VecRow[];
      } else {
        // ANN MATCH pattern (O(log n) via vec0 index) instead of brute-force ORDER BY vec_distance_cosine (O(n))
        const rawVec = db.prepare(`
          SELECT vpf.rowid AS id, vpf.distance,
                 pf.file_id, pf.chunk_content, pf.section_heading,
                 pf.line_start, pf.line_end
          FROM vec_project_files vpf
          JOIN project_files pf ON pf.id = vpf.rowid
          WHERE vpf.chunk_embedding MATCH ? AND k = ?
          ORDER BY vpf.distance
        `).all(queryEmbedding, k) as VecRow[];
        vecResults = rawVec.slice(0, overfetch);
      }
    } catch (err) {
      // vec0 query may fail if table doesn't exist or extension not loaded
      samsDebug.warn('files', 'vec0 semantic search failed — FTS5 only', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // RRF fusion
  const ftsForRRF = fts5Results.map((r, i) => ({ id: r.id, rank: i + 1 }));
  const vecForRRF = vecResults.map((r, i) => ({ id: r.id, rank: i + 1 }));
  const rrfScores = computeRRF(ftsForRRF, vecForRRF, FILE_SEARCH_RRF_K, FILE_SEARCH_VEC_K);

  const chunkDataMap = new Map<number, FTS5Row | VecRow>();
  for (const r of fts5Results) chunkDataMap.set(r.id, r);
  for (const r of vecResults) if (!chunkDataMap.has(r.id)) chunkDataMap.set(r.id, r);

  let sorted = [...rrfScores.entries()].sort((a, b) => b[1].score - a[1].score);

  if (params.section_heading) {
    const headingLower = params.section_heading.toLowerCase();
    sorted = sorted.filter(([id]) => {
      const data = chunkDataMap.get(id);
      return data?.section_heading?.toLowerCase().includes(headingLower);
    });
  }

  const totalMatches = sorted.length;
  const limited = sorted.slice(0, maxResults);

  const results: FileSearchResult[] = [];
  for (const [id, scoreData] of limited) {
    const chunk = chunkDataMap.get(id);
    if (!chunk) continue;
    const manifest = db.prepare(`
      SELECT pfm.file_path, pfm.file_category, pfm.write_authority
      FROM project_file_manifest pfm
      JOIN project_files pf ON pf.file_id = pfm.id WHERE pf.id = ?
    `).get(id) as ManifestJoinRow | null;
    if (!manifest) continue;

    const matchType = scoreData.ftsRank && scoreData.vecRank ? 'hybrid'
      : scoreData.vecRank ? 'semantic' : 'keyword';

    results.push({
      project_id: projectId,
      file_path: manifest.file_path,
      section_heading: chunk.section_heading,
      line_start: chunk.line_start,
      line_end: chunk.line_end,
      chunk_content: chunk.chunk_content,
      file_category: manifest.file_category,
      write_authority: manifest.write_authority,
      score: scoreData.score,
      match_type: matchType as 'keyword' | 'semantic' | 'hybrid',
    });
  }

  return { results, total_matches: totalMatches, truncated: totalMatches > maxResults };
}

// ─── Cross-Project Federation Fan-Out (§5.4, §5.9) ──────────

/**
 * Sync cross-project search helper — FTS5-only for local project.
 * Used by executeFileSearch (sync variant).
 */
function executeCrossProjectSearchSync(
  localDb: Database,
  params: FileSearchParams,
  embeddingProvider: EmbeddingProvider | null,
  localProjectId: string,
  federationDb: Database,
  config?: SamsConfig, // CP-050 (1e)
): FileSearchOutput {
  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  // H-01 fix (CP-050 audit): localParams carries the resolved cap so the per-project REMOTE
  // searches inside mergeWithRemoteResults (which receive localParams, NOT config) also honor
  // file_search_max_results > 8 — otherwise each remote silently capped at the constant.
  const localParams: FileSearchParams = { ...params, cross_project: false, max_results: maxResults };

  // Local search — sync (FTS5-only).
  const localResults = executeFileSearch(localDb, localParams, embeddingProvider, localProjectId, undefined, config);

  return mergeWithRemoteResults(localResults, localParams, localProjectId, federationDb, embeddingProvider, maxResults);
}

/**
 * Execute file search across all federated projects.
 *
 * §5.4 pattern:
 * 1. Query federation.db for active projects
 * 2. For each project: open sams.db, execute search, prefix with project_id
 * 3. Merge by score (local=1.0, others=0.75) — NO second RRF
 * 4. Sort by cross_project_score DESC, project_id ASC
 *
 * Graceful degradation: if a remote project's DB is missing or corrupt,
 * skip it silently (don't fail the entire search).
 */
/**
 * Async cross-project search — uses executeFileSearchAsync for local project
 * (includes vec0 semantic search). Called from executeFileSearchAsync.
 */
async function executeCrossProjectSearch(
  localDb: Database,
  params: FileSearchParams,
  embeddingProvider: EmbeddingProvider | null,
  localProjectId: string,
  federationDb: Database,
  _useAsync: boolean,
  config?: SamsConfig, // CP-050 (1e)
): Promise<FileSearchOutput> {
  const maxResults = params.max_results ?? config?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS;
  // H-01 fix (CP-050 audit): localParams carries the resolved cap so the per-project REMOTE
  // searches inside mergeWithRemoteResults honor file_search_max_results > 8 (the remote
  // calls receive localParams, not config).
  const localParams: FileSearchParams = { ...params, cross_project: false, max_results: maxResults };

  // Use async search for local project (includes semantic search when available)
  const localResults = await executeFileSearchAsync(localDb, localParams, embeddingProvider, localProjectId, undefined, config);

  return mergeWithRemoteResults(localResults, localParams, localProjectId, federationDb, embeddingProvider, maxResults);
}

/**
 * Shared helper: merge local results with remote federated project results.
 * Queries each federated project (FTS5-only for remotes, no embeddings),
 * applies cross-project multiplier, sorts by score, and limits.
 * CP-029.05: Supports project_ids and project_group for scoped fan-out.
 */
function mergeWithRemoteResults(
  localResults: FileSearchOutput,
  localParams: FileSearchParams,
  localProjectId: string,
  federationDb: Database,
  embeddingProvider: EmbeddingProvider | null,
  maxResults: number,
): FileSearchOutput {
  // Query federation.db for active projects (CP-029.05: with optional scoping)
  let projects: Array<{ id: string; path: string; db_relative: string }>;

  if (localParams.project_ids && localParams.project_ids.length > 0) {
    // CP-029.05: Targeted search — only named projects
    const placeholders = localParams.project_ids.map(() => '?').join(',');
    projects = federationDb.prepare(
      `SELECT id, path, db_relative FROM projects WHERE active = 1 AND (id IN (${placeholders}) OR name IN (${placeholders}))`
    ).all(...localParams.project_ids, ...localParams.project_ids) as typeof projects;
  } else if (localParams.project_group) {
    // CP-029.05: Group-based search — resolve group members
    projects = federationDb.prepare(
      `SELECT p.id, p.path, p.db_relative FROM projects p
       JOIN project_group_members pgm ON p.id = pgm.project_id
       JOIN project_groups pg ON pgm.group_id = pg.id
       WHERE p.active = 1 AND pg.name = ?`
    ).all(localParams.project_group) as typeof projects;
  } else {
    // All active federated projects
    projects = federationDb.prepare(
      'SELECT id, path, db_relative FROM projects WHERE active = 1',
    ).all() as typeof projects;
  }

  const allResults: Array<FileSearchResult & { sortScore: number }> = [];

  // Add local results with multiplier 1.0
  for (const r of localResults.results) {
    allResults.push({ ...r, sortScore: r.score * 1.0 });
  }

  // Query each remote project (FTS5-only — no embeddings for remote projects)
  for (const project of projects) {
    if (project.id === localProjectId) continue;

    try {
      const dbPath = join(project.path, project.db_relative);
      if (!existsSync(dbPath)) continue;

      const remoteDb = new Database(dbPath, { readonly: true });
      try {
        remoteDb.exec('PRAGMA busy_timeout = 2000');
        const remoteResults = executeFileSearch(
          remoteDb, localParams, null, project.id,
        );

        for (const r of remoteResults.results) {
          allResults.push({
            ...r,
            project_id: project.id,
            score: r.score * FILE_CROSS_PROJECT_MULTIPLIER,
            sortScore: r.score * FILE_CROSS_PROJECT_MULTIPLIER,
          });
        }
      } finally {
        remoteDb.close();
      }
    } catch {
      continue;
    }
  }

  // Sort by cross_project_score DESC, project_id ASC (§5.4)
  allResults.sort((a, b) => {
    if (b.sortScore !== a.sortScore) return b.sortScore - a.sortScore;
    return a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : 0;
  });

  const totalMatches = allResults.length;
  const limited = allResults.slice(0, maxResults);
  const results: FileSearchResult[] = limited.map(({ sortScore, ...rest }) => rest);

  return {
    results,
    total_matches: totalMatches,
    truncated: totalMatches > maxResults,
  };
}
