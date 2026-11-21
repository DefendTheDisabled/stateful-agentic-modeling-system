/** The per-project read snapshot; provider work and result decoration stay on the caller. */
import type { Database } from 'bun:sqlite';
import type { SessionSearchParams, SessionSearchResult } from '../types.js';
import type { QueryVectorResult } from '../embedding/query.js';
import { SESSION_SEARCH_RRF_K, VEC0_MAX_K, SESSION_EXCERPT_LABEL_BYTES, SESSION_EXCERPT_WINDOW_BYTES } from '../constants.js';
import { selectPassages } from '../plugin/passages.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { samsDebug } from '../core/debug.js';
import { getOnce, readScopeProgress } from './session-directory.js';
import { eligibleCutSql } from '../embedding/vector-space.js';
import { scopedNearest } from '../embedding/vec0-nearest.js';
import { consumerReadTable, type RequestSpace } from '../embedding/space-readers.js';
import { searchMeaningVerdict } from '../core/search-scope.js';

/** Row shape from session_message_embeddings for metadata lookup */
interface EmbeddingMetaRow {
  id: number;
  session_id: string;
  message_index: number;
  chunk_index: number;
  role: string;
  content_preview: string | null;
}

/** Row shape from vec0 distance query */
interface VecHitRow {
  rowid: number;
  distance: number;
}

/**
 * Intermediate result during RRF fusion for session search.
 * Groups results by (session_id, message_index).
 */
interface SessionFusionCandidate {
  /** Compound key: session_id + message_index */
  key: string;
  session_id: string;
  message_index: number;
  role: string;
  content_preview: string;
  fts_rank: number | null;
  vec_rank: number | null;
  rrf_score: number;
  match_type: 'keyword' | 'semantic' | 'both';
  /** Best embedding row id for metadata lookup */
  embedding_row_id: number;
  /** CP-stm-099 Part D: the message's best FTS chunk and best vector chunk (rowid = session_message_embeddings.id);
   *  kept for the excerpt only, never read by ranking. */
  fts_row_id: number | null;
  vec_row_id: number | null;
}

/** CP-stm-099 Part D (CP §7): one passage, window 300 bytes, label 60; the pair is at most 368 bytes. */
const SESSION_EXCERPT_OPTIONS = {
  window: SESSION_EXCERPT_WINDOW_BYTES, maxPassages: 1, labelBytes: SESSION_EXCERPT_LABEL_BYTES,
  totalBytes: SESSION_EXCERPT_WINDOW_BYTES + 8 + SESSION_EXCERPT_LABEL_BYTES,
};

/**
 * CP-stm-099 Part D: the excerpt of a returned message - the passage, of its best FTS chunk and its best vector chunk,
 * that shows the query's words, the higher gain winning and ties going to the lower chunk_index. Chunk texts are read
 * by rowid from this (the producing) database, inside the caller's read; a chunk without a live metadata row in
 * `chunkIndexOf` is not read. null when neither chunk shows a query word: the caller keeps the stored preview.
 */
function matchedExcerpt(
  samsDb: Database, query: string, rowIds: ReadonlyArray<number | null>, chunkIndexOf: ReadonlyMap<number, number>,
): { text: string; heading?: string } | null {
  let best: { text: string; heading?: string; gain: number; chunk: number } | null = null;
  const seen = new Set<number>();
  for (const id of rowIds) {
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    const chunk = chunkIndexOf.get(id);
    if (chunk === undefined) continue;
    let content: string | undefined;
    try {
      content = samsDb.query<{ content: string }, [number]>('SELECT content FROM session_content_fts WHERE rowid = ?').get(id)?.content;
    } catch {
      content = undefined; // no FTS text: this chunk offers no excerpt
    }
    if (typeof content !== 'string' || content === '') continue;
    const selection = selectPassages(content, query, SESSION_EXCERPT_OPTIONS);
    const gain = selection.spans[0]?.gain ?? 0;
    if (selection.basis !== 'terms' || selection.parts.length === 0 || gain <= 0) continue;
    if (!best || gain > best.gain || (gain === best.gain && chunk < best.chunk)) {
      best = { text: selection.parts[0].text, heading: selection.parts[0].heading, gain, chunk };
    }
  }
  if (!best) return null;
  return best.heading !== undefined ? { text: best.text, heading: best.heading } : { text: best.text };
}

/**
 * CP-stm-094 E4 - how a search is held to the target's admitted-own sessions.
 *
 * - `filter`: the eligible-row subquery (own certificate join) before FTS LIMIT / vec k. Always
 *   used when the database holds any non-own indexed session (mixed scope).
 * - `boundary`: all-own proved in this read snapshot; the subquery keeps only rows with metadata,
 *   without the catalog join.
 * - `overfetch`: all-own proved; no subquery; FTS LIMIT and vec k grow by SESSION_SCOPE_OVERFETCH
 *   (within CP-080's k clamp) and physical orphans (no metadata) are dropped. Orphans can displace
 *   own hits: an elected recall trade, never a scope permission.
 */
export type SessionScopeVariant = 'filter' | 'boundary' | 'overfetch';

/** Pre-registered (CP-stm-094 G-E, before any measurement): extra rows the no-boundary arm reads. */
export const SESSION_SCOPE_OVERFETCH = 16;

/** The all-own arm this build uses; chosen by the G-E measurement (see the CP-094 implementation report). */
export const SESSION_SCOPE_ALL_OWN_VARIANT: SessionScopeVariant = 'boundary';

export interface SessionSearchReadScope {
  /** CP107 P7: narrow, never broaden, the certified-own set. Native adapter discloses withheld sessions. */
  excludedSessionIds?: readonly string[];
  /** Measurement/test seam: the all-own arm to use (mixed scope always filters). */
  allOwnVariant?: SessionScopeVariant;
  /** Diagnostics: which arm ran and whether all-own was proved. */
  onScope?: (info: { variant: SessionScopeVariant; allOwn: boolean; proofMs: number }) => void;
}

/** E4 transient wrapper condition: a recorded readable-source classification pass with pending sessions. */
export interface SessionIndexScope {
  state: 'partial';
  /** null: the progress record could not be read (unknown, not zero). */
  pending_sessions: number | null;
}

export type SessionSnapshotReply = ReturnType<typeof sessionSearchSnapshot> & Pick<QueryVectorResult, 'meaning_skipped'> & {
  scope?: Parameters<NonNullable<SessionSearchReadScope['onScope']>>[0];
};

/** Every indexed session of this database is own-certified (one read; same snapshot as the query). */
function proveAllOwn(samsDb: Database): boolean {
  const row = getOnce<{ mixed: number }>(samsDb, `
    SELECT EXISTS (
      SELECT 1 FROM (SELECT DISTINCT session_id FROM session_message_embeddings) s
      WHERE NOT EXISTS (
        SELECT 1 FROM session_index_directories d
        WHERE d.session_id = s.session_id AND d.directory_key IS NOT NULL)
    ) AS mixed`);
  return row?.mixed === 0;
}

/** E4: the transient wrapper, only while a recorded readable-source classification pass has pending sessions. */
export function readIndexScope(samsDb: Database): SessionIndexScope | null {
  try {
    const progress = readScopeProgress(samsDb);
    if (progress && progress.state === 'pending' && progress.pending_sessions > 0) {
      return { state: 'partial', pending_sessions: progress.pending_sessions };
    }
    return null;
  } catch {
    return { state: 'partial', pending_sessions: null };
  }
}

export function sessionSearchSnapshot(
  samsDb: Database, params: SessionSearchParams, offset: number, limit: number,
  queryResult: Pick<QueryVectorResult, 'vector' | 'space' | 'meaning_skipped'>,
  space: RequestSpace | undefined, options?: SessionSearchReadScope,
): { results: SessionSearchResult[]; indexScope: SessionIndexScope | null } {
    const depth = offset + limit;
    const K = SESSION_SEARCH_RRF_K;
    let queryEmbedding = queryResult.vector;

    const ownSnapshot = !samsDb.inTransaction;
    if (ownSnapshot) samsDb.exec('BEGIN');
    try {
      // CP-stm-108: the request space's family, resolved inside this snapshot. Identifiers come from the legacy constant
      // or a compiled family set, never from input; an unswitched home reads vec_session_messages exactly as before.
      const family = space ? consumerReadTable(samsDb, 'sessions', space) : null;
      if (queryEmbedding && !family) {
        queryResult.meaning_skipped = { reason: 'space_not_kept', scope: 'sessions' };
        queryEmbedding = null;
      }
      const vecTable = family?.table ?? 'vec_session_messages', vecColumn = family?.column ?? 'content_embedding';
      if (queryEmbedding) {
        const verdict = searchMeaningVerdict(samsDb, vecTable, queryResult.space, queryEmbedding.length);
        if (verdict.meaning_skipped) queryResult.meaning_skipped = verdict.meaning_skipped;
        if (!verdict.usable) queryEmbedding = null;
      }
      const requested = options?.allOwnVariant ?? SESSION_SCOPE_ALL_OWN_VARIANT;
      const proofStart = performance.now();
      const allOwn = requested !== 'filter' && proveAllOwn(samsDb);
      const variant: SessionScopeVariant = allOwn ? requested : 'filter';
      options?.onScope?.({ variant, allOwn, proofMs: performance.now() - proofStart });
      const extra = variant === 'overfetch' ? SESSION_SCOPE_OVERFETCH : 0;
      // The eligible-row subquery, applied before FTS LIMIT / vec k (CP-080's subquery form).
      const eligible = variant === 'filter'
        ? `SELECT e.id FROM session_message_embeddings e JOIN session_index_directories d
             ON d.session_id = e.session_id AND d.directory_key IS NOT NULL${params.session_id ? ' WHERE e.session_id = ?' : ''}`
        : variant === 'boundary'
          ? `SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''}`
          : null;

      // ─── Step 1: FTS5 keyword search in sams.db ──────────────────
      const sanitizedQuery = sanitizeFTS5Query(params.query);
      const ftsHits: Map<string, { rank: number; rowid: number; session_id: string; message_index: number; chunk_index: number }> = new Map();

      if (sanitizedQuery) {
        const ftsParams: (string | number)[] = [sanitizedQuery];
        let scopeClause = '';
        // The FTS form of the same eligible set, applied after MATCH and before LIMIT. A bare
        // `rowid IN (subquery)` is offered to FTS5 as a rowid constraint and costs one FTS lookup per
        // eligible row (7.4 s per keyword search on state-model's 80,565-row index, CP-stm-094 G-E);
        // the leading `+` keeps it a filter. `filter`: a certified session (the FTS row's own
        // session_id, written with its metadata row) and a live metadata row; `boundary`: a live
        // metadata row. The metadata lookup below re-checks the certificate for `filter`.
        const liveRow = `+rowid IN (SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''})`;
        if (variant === 'filter') {
          scopeClause = `AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL) AND ${liveRow}`;
          if (params.session_id) ftsParams.push(params.session_id);
        } else if (variant === 'boundary') {
          scopeClause = `AND ${liveRow}`;
          if (params.session_id) ftsParams.push(params.session_id);
        } else if (params.session_id) {
          scopeClause = 'AND session_id = ?';
          ftsParams.push(params.session_id);
        }

        if (options?.excludedSessionIds?.length) {
          scopeClause += ' AND +rowid IN (SELECT id FROM session_message_embeddings WHERE session_id NOT IN (SELECT value FROM json_each(?)))';
          ftsParams.push(JSON.stringify(options.excludedSessionIds));
        }

        // session_content_fts columns: session_id (UNINDEXED), message_id (UNINDEXED), chunk_index (UNINDEXED), content
        // rowid matches session_message_embeddings.id
        const ftsSql = `
          SELECT
            rowid,
            rank AS rank,
            session_id,
            message_id AS message_index,
            chunk_index
          FROM session_content_fts
          WHERE content MATCH ?
            ${scopeClause}
          ORDER BY rank
          LIMIT ?
        `;
        ftsParams.push(depth * 3 + extra); // 3× overfetch of the page's depth (+ the elected arm's orphan margin)

        try {
          const ftsRows = samsDb.query<{
            rowid: number;
            rank: number;
            session_id: string;
            message_index: number;
            chunk_index: number;
          }, (string | number)[]>(ftsSql).all(...ftsParams);

          // Assign rank by position (1-based, best BM25 = rank 1)
          ftsRows.forEach((row, idx) => {
            const key = `${row.session_id}:${row.message_index}`;
            // Keep best chunk per message
            if (!ftsHits.has(key) || (idx + 1) < (ftsHits.get(key)!.rank)) {
              ftsHits.set(key, {
                rank: idx + 1,
                rowid: row.rowid,
                session_id: row.session_id,
                message_index: row.message_index,
                chunk_index: row.chunk_index,
              });
            }
          });
        } catch (ftsErr) {
          // FTS5 table may not exist yet — graceful degradation
          samsDebug.warn('session-access', 'session_content_fts query failed', {
            error: ftsErr instanceof Error ? ftsErr.message : String(ftsErr),
          });
        }
      }

      // ─── Step 2: vec0 semantic search in sams.db ─────────────────
      const vecHits: Map<string, { rank: number; rowid: number; distance: number }> = new Map();

      if (queryEmbedding) {
        try {
          // CP-stm-080 C12: sqlite-vec rejects k > 4096, and the arm would silently go dark.
          // Below the limit the 3× chunk budget is unchanged.
          const budget = depth * 3 + extra; // CP-stm-099: of the page's depth (offset + limit)
          const k = Math.min(budget, VEC0_MAX_K);
          if (k < budget) {
            samsDebug.warn('session-access', 'vec0 KNN budget clamped to sqlite-vec limit', { budget, k });
          }

          // CP-stm-080 C11: always the rowid IN (SELECT …) form for a scoped KNN - sqlite-vec v0.1.9
          // applies a one-element literal rowid IN (?) after the cut (DD17). CP-stm-094 E4: the
          // own-scope subquery uses the same form.
          const vectorScope = eligible ?? `SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''}`;
          const admitted = eligibleCutSql(samsDb, vecTable, queryResult.space,
            vectorScope, params.session_id ? [params.session_id] : []);
          if (options?.excludedSessionIds?.length) {
            admitted.sql = `SELECT id FROM session_message_embeddings WHERE id IN (${admitted.sql}) AND session_id NOT IN (SELECT value FROM json_each(?))`;
            admitted.params.push(JSON.stringify(options.excludedSessionIds));
          }
          // CP-stm-125 S2: one session's admitted chunks, when few, are read by point lookups in the KNN's own order. A
          // whole-index scope is never small, so it goes straight to the KNN without the admitted read's ~5-40 ms.
          const vecRows: VecHitRow[] = (params.session_id ? scopedNearest(samsDb, vecTable, vecColumn, admitted, queryEmbedding, k) : null)
            ?? samsDb.query<VecHitRow, any[]>(`
            SELECT rowid, distance FROM ${vecTable}
            WHERE ${vecColumn} MATCH ? AND rowid IN (${admitted.sql}) AND k = ?
            ORDER BY distance`).all(queryEmbedding, ...admitted.params, k);

          // Look up metadata for each vec hit to get session_id + message_index
          if (vecRows.length > 0) {
            const metaRows = samsDb.query<EmbeddingMetaRow, [string]>(
              `SELECT id, session_id, message_index, chunk_index, role, content_preview
               FROM session_message_embeddings
               WHERE id IN (SELECT value FROM json_each(?))`
            ).all(JSON.stringify(vecRows.map(r => r.rowid)));

            const metaMap = new Map<number, EmbeddingMetaRow>();
            for (const m of metaRows) metaMap.set(m.id, m);

            // Assign ranks. A scoped KNN already holds only eligible chunks; the overfetch arm
            // drops physical orphans (no metadata) here.
            vecRows.forEach((row, idx) => {
              const meta = metaMap.get(row.rowid);
              if (!meta) return;

              const key = `${meta.session_id}:${meta.message_index}`;
              // Keep best chunk per message
              if (!vecHits.has(key) || (idx + 1) < (vecHits.get(key)!.rank)) {
                vecHits.set(key, {
                  rank: idx + 1,
                  rowid: row.rowid,
                  distance: row.distance,
                });
              }
            });
          }
        } catch (vecErr) {
          // vec0 table may not exist yet — graceful degradation
          samsDebug.warn('session-access', 'vec_session_messages query failed', {
            error: vecErr instanceof Error ? vecErr.message : String(vecErr),
          });
        }
      }

      // ─── Step 3: RRF fusion ──────────────────────────────────────
      // Collect all unique (session_id, message_index) keys
      const allKeys = new Set<string>();
      for (const key of ftsHits.keys()) allKeys.add(key);
      for (const key of vecHits.keys()) allKeys.add(key);

      if (allKeys.size === 0) return { results: [], indexScope: readIndexScope(samsDb) };

      // Gather metadata for all candidate rowids. A hit without metadata never returns.
      const candidateRowids = new Set<number>();
      for (const hit of ftsHits.values()) candidateRowids.add(hit.rowid);
      for (const hit of vecHits.values()) candidateRowids.add(hit.rowid);

      // `filter` (mixed scope): the certificate is re-checked on the metadata row itself, so the
      // FTS row's session_id is never the only scope evidence for a returned hit.
      const metaRows = samsDb.query<EmbeddingMetaRow, [string]>(
        `SELECT id, session_id, message_index, chunk_index, role, content_preview
         FROM session_message_embeddings
         WHERE id IN (SELECT value FROM json_each(?))${variant === 'filter' ? `
           AND EXISTS (SELECT 1 FROM session_index_directories d
             WHERE d.session_id = session_message_embeddings.session_id AND d.directory_key IS NOT NULL)` : ''}`
      ).all(JSON.stringify(Array.from(candidateRowids)));

      const metaByKey = new Map<string, EmbeddingMetaRow>();
      for (const m of metaRows) {
        const key = `${m.session_id}:${m.message_index}`;
        // Keep the meta with the lowest chunk_index (most representative)
        if (!metaByKey.has(key) || m.chunk_index < metaByKey.get(key)!.chunk_index) {
          metaByKey.set(key, m);
        }
      }

      // Compute RRF scores per (session_id, message_index)
      const candidates: SessionFusionCandidate[] = [];

      for (const key of allKeys) {
        const ftsData = ftsHits.get(key);
        const vecData = vecHits.get(key);
        const meta = metaByKey.get(key);

        if (!meta) continue;

        // RRF score = Σ 1/(K + rank) for each source
        let rrfScore = 0;
        if (ftsData) rrfScore += 1.0 / (K + ftsData.rank);
        if (vecData) rrfScore += 1.0 / (K + vecData.rank);

        const matchType: 'keyword' | 'semantic' | 'both' =
          ftsData && vecData ? 'both' :
          ftsData ? 'keyword' :
          'semantic';

        candidates.push({
          key,
          session_id: meta.session_id,
          message_index: meta.message_index,
          role: meta.role,
          content_preview: meta.content_preview ?? '',
          fts_rank: ftsData?.rank ?? null,
          vec_rank: vecData?.rank ?? null,
          rrf_score: rrfScore,
          match_type: matchType,
          embedding_row_id: meta.id,
          fts_row_id: ftsData?.rowid ?? null,
          vec_row_id: vecData?.rowid ?? null,
        });
      }

      // Sort by RRF score descending, then by message_index descending (newer first)
      candidates.sort((a, b) => {
        if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score;
        return b.message_index - a.message_index;
      });

      // ─── Step 4: Build results ───────────────────────────────────
      // CP-stm-099 Part D (CP §7): the page's rows; each excerpt is the passage of its best FTS or vector chunk that
      // shows the query's words, read here inside the same snapshot. Ranking and order are unchanged.
      const chunkIndexOf = new Map<number, number>();
      for (const m of metaRows) chunkIndexOf.set(m.id, m.chunk_index);
      const results: SessionSearchResult[] = [];
      for (const c of candidates.slice(offset, offset + limit)) {
        const excerpt = matchedExcerpt(samsDb, params.query, [c.fts_row_id, c.vec_row_id], chunkIndexOf);
        results.push({
          session_id: c.session_id,
          message_index: c.message_index,
          role: c.role,
          content_excerpt: excerpt ? excerpt.text : c.content_preview,
          ...(excerpt?.heading !== undefined ? { excerpt_heading: excerpt.heading } : {}),
          score: c.rrf_score,
          match_type: c.match_type,
        });
      }

      return { results, indexScope: readIndexScope(samsDb) };
    } finally {
      if (ownSnapshot && samsDb.inTransaction) samsDb.exec('COMMIT');
    }
}
