/**
 * CP-stm-087 production port of the frozen main-ranking kernels (frozen reference SAMS e1060cb,
 * src/read/search-experiment.ts). Gathering, admission inputs, ranks and B2c scalars are unchanged;
 * the experiment-profile parser, its public-tuning surface and the R1 cross-request token cache
 * are NOT ported (production design §1.1 NEW, §2.1). Coverage is computed by the caller
 * (search-coverage-postings.ts: indexed hybrid or exact uncached) and passed in.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T16:55-05:00
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { FTS5_WEIGHTS, K_FTS, K_VECTOR, VEC0_MAX_K, B2C_ALPHA } from '../constants.js';
import type { CcScoringBreakdown } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { textTokens } from './search-coverage.js';
import { eligibleRowidsSql, type VectorSpace } from '../embedding/vector-space.js';

/** The frozen profile of the selected B2c-0.5 ranking (e1060cb resolveSearchExperiment output for B2ca50). */
export interface SearchExperimentProfile {
  gathering: 'lists' | 'exhaustive'; ordering: 'rrf' | 'cc'; wordSignal: 'bm25' | 'coverage';
  alpha: 0.5 | 0.7 | undefined; vectorBlockSize: number;
}
export const B2C_PROFILE: Readonly<SearchExperimentProfile> = Object.freeze({
  gathering: 'exhaustive', ordering: 'cc', wordSignal: 'coverage', alpha: B2C_ALPHA as 0.5, vectorBlockSize: VEC0_MAX_K,
});

export interface EvidenceEntry {
  id: number; entry_id: string; title?: string | null; content?: string; section: string | null;
  tags: string | null; triggers: string | null; modified_at: string;
}
export type MeaningAvailability = 'complete' | 'disabled' | 'no_provider' | 'embedding_unavailable' | 'empty_population' | 'no_vectors';
export interface SearchGatheringTrace {
  requested: 'lists' | 'exhaustive'; applied: 'lists' | 'exhaustive' | 'l1_fallback'; complete: boolean;
  block_size: number; blocks_attempted: number; blocks_completed: number;
  eligible_entries: number | null; eligible_vectors: number | null; idf_population: number | null;
  word: 'complete' | 'not_run' | 'bounded'; meaning: MeaningAvailability | 'not_run' | 'bounded'; degraded_reason: string | null;
}
export interface CompleteEvidence {
  physicalWord: Set<number>; physicalVectors: Set<number> | null; bm25: Map<number, number>; cosines: Map<number, number>;
  ftsRanks: Map<number, number>; vecRanks: Map<number, number>;
}
export class EvidenceGatheringError extends Error {
  constructor(readonly stage: string, cause: unknown) { super(`CP087 ${stage}: ${cause instanceof Error ? cause.message : String(cause)}`); }
}
/** SAVEPOINT owns only this read, including when a caller already owns an outer transaction. */
export function withSearchReadSnapshot<T>(db: Database, read: () => T): T {
  const name = `cp087_read_${randomUUID().replaceAll('-', '')}`;
  db.exec(`SAVEPOINT ${name}`);
  try { const result = read(); db.exec(`RELEASE SAVEPOINT ${name}`); return result; }
  catch (error) {
    // Never COMMIT/ROLLBACK the caller's transaction. Only this savepoint is unwound.
    try { db.exec(`ROLLBACK TO SAVEPOINT ${name}`); } finally { db.exec(`RELEASE SAVEPOINT ${name}`); }
    throw error;
  }
}
export function evidenceTie(a: { modified_at: string; entry_id: string }, b: { modified_at: string; entry_id: string }): number {
  if (b.modified_at !== a.modified_at) return b.modified_at > a.modified_at ? 1 : -1;
  return a.entry_id < b.entry_id ? -1 : a.entry_id > b.entry_id ? 1 : 0;
}
/** Rank the measured signal BEFORE admission, globally, never block-locally.
 * Only exhaustive RRF requests fractional ranks: exact ties share their average spanned position,
 * without timestamp/ID ordering. The default preserves CC's existing positional diagnostic ranks.
 */
export function evidenceRanks(rows: readonly EvidenceEntry[], values: ReadonlyMap<number, number>, descending: boolean, fractional = false): Map<number, number> {
  const ordered = rows.filter(row => values.has(row.id)).slice().sort((a, b) => {
    const delta = descending ? values.get(b.id)! - values.get(a.id)! : values.get(a.id)! - values.get(b.id)!;
    return delta || (fractional ? 0 : evidenceTie(a, b));
  });
  if (!fractional) return new Map(ordered.map((row, i) => [row.id, i + 1]));
  const ranks = new Map<number, number>();
  for (let start = 0; start < ordered.length;) {
    let end = start + 1;
    while (end < ordered.length && values.get(ordered[end].id) === values.get(ordered[start].id)) end++;
    const rank = (start + 1 + end) / 2; // 1-based positions start+1 through end, inclusive
    for (let i = start; i < end; i++) ranks.set(ordered[i].id, rank);
    start = end;
  }
  return ranks;
}
/** The frozen five-field token expression (pre-R1, value-identical to e1060cb's documentTokens). */
export function documentText(row: { title?: string | null; content?: string | null; section: string | null; tags: string | null; triggers: string | null }): string {
  return [row.title, row.content, row.section, row.tags, row.triggers].filter(x => x !== null).join(' ');
}
export function documentTokens(row: { title?: string | null; content?: string | null; section: string | null; tags: string | null; triggers: string | null }): Set<string> {
  return textTokens(documentText(row));
}

/** Caller owns one synchronous read snapshot spanning population, FTS and every native block. */
export function gatherCompleteEvidence(
  db: Database, rows: readonly EvidenceEntry[], filter: { predicates: string; params: (string | number)[] },
  sanitizedQuery: string, queryVector: Float32Array | null, profile: SearchExperimentProfile,
  progress: SearchGatheringTrace,
  querySpace?: VectorSpace | null,
): CompleteEvidence {
  const physicalWord = new Set<number>(), bm25 = new Map<number, number>(), cosines = new Map<number, number>();
  const rowById = new Map(rows.map(row => [row.id, row]));
  if (rowById.size !== rows.length) throw new EvidenceGatheringError('population', 'duplicate eligible rowid');
  progress.eligible_entries = rows.length;
  try {
    // FTS MUST be the outer scan: IN-ID can restart MATCH per entry. No LIMIT/ORDER BY.
    const wordRows = sanitizedQuery ? db.query<{ rowid: number; raw_bm25: number }, (string | number)[]>(`
      SELECT fts.rowid AS rowid,
        bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS raw_bm25
      FROM state_entries_fts fts CROSS JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ? AND ${filter.predicates}
    `).all(sanitizedQuery, ...filter.params) : [];
    for (const row of wordRows) {
      if (!rowById.has(row.rowid) || physicalWord.has(row.rowid)) throw new Error('unexpected/duplicate FTS rowid');
      physicalWord.add(row.rowid);
      if (Number.isFinite(row.raw_bm25) && row.raw_bm25 <= 0) bm25.set(row.rowid, row.raw_bm25);
      else samsDebug.warn('search', 'CP087 unusable BM25 treated as absent', { rowid: row.rowid, raw_bm25: row.raw_bm25 });
    }
    progress.word = 'complete';
  } catch (error) { throw new EvidenceGatheringError('fts', error); }
  let physicalVectors: Set<number> | null = null;
  if (queryVector !== null && querySpace != null) {
    physicalVectors = new Set<number>();
    try {
      const eligible = eligibleRowidsSql(db, 'vec_state_entries', querySpace,
        `SELECT se.id FROM state_entries se WHERE ${filter.predicates}`, filter.params);
      const ids = rows.length ? db.query<{ rowid: number }, any[]>(`
         SELECT vse.rowid FROM vec_state_entries vse
        WHERE vse.rowid IN (${eligible.sql})
      `).all(...eligible.params) : [];
      for (const { rowid } of ids) {
        if (!Number.isSafeInteger(rowid) || !rowById.has(rowid) || physicalVectors.has(rowid)) throw new Error('unexpected/duplicate physical vector rowid');
        physicalVectors.add(rowid);
      }
      progress.eligible_vectors = physicalVectors.size;
      const allIds = [...physicalVectors].sort((a, b) => a - b);
      for (let offset = 0; offset < allIds.length; offset += profile.vectorBlockSize) {
        const block = allIds.slice(offset, offset + profile.vectorBlockSize);
        progress.blocks_attempted++;
        // k is the WHOLE physical block; the subquery matters even for a singleton.
        const found = db.query<{ rowid: number; distance: number }, [Float32Array, string, number]>(`
          SELECT rowid, distance FROM vec_state_entries
          WHERE content_embedding MATCH ?
            AND rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
            AND k = ?
        `).all(queryVector, JSON.stringify(block), block.length);
        const expected = new Set(block), seen = new Set<number>();
        for (const row of found) {
          if (!expected.has(row.rowid) || seen.has(row.rowid)) throw new Error('unexpected/duplicate block result');
          seen.add(row.rowid);
          const cosine = 1 - row.distance * row.distance / 2;
          if (Number.isFinite(row.distance) && Number.isFinite(cosine)) cosines.set(row.rowid, cosine);
          else samsDebug.warn('search', 'CP087 unusable cosine treated as absent', { rowid: row.rowid, distance: row.distance });
        }
        if (seen.size !== expected.size) throw new Error(`incomplete vector block (${seen.size}/${expected.size})`);
        progress.blocks_completed++;
      }
      progress.meaning = !rows.length ? 'empty_population' : physicalVectors.size ? 'complete' : 'no_vectors';
    } catch (error) { throw new EvidenceGatheringError('vectors', error); }
  }
  return { physicalWord, physicalVectors, bm25, cosines, ftsRanks: evidenceRanks(rows, bm25, false, profile.ordering === 'rrf'),
    vecRanks: evidenceRanks(rows, cosines, true, profile.ordering === 'rrf') };
}

export interface ExperimentScore {
  word_credit: number; meaning_credit: number; match_score: number; preference_product: number; final: number; cc?: CcScoringBreakdown;
}
export const CP087_KAPPA = 15.205157489798296;
export function scoreExperiment(profile: SearchExperimentProfile,
  signal: { wordRank: number | null; vecRank: number | null; rawBm25: number | null; cosine: number | null; coverage: number | null },
  preference: { typeBoost: number; effectiveConfidence: number; statusMultiplier: number },
): ExperimentScore {
  // CP-stm-090 B-N2: no negative-feedback damping. Multiplication order is unchanged, so an
  // entry that was never damped scores bit-identically.
  const { typeBoost, effectiveConfidence, statusMultiplier } = preference;
  const product = typeBoost * effectiveConfidence * statusMultiplier;
  if (profile.ordering === 'rrf') {
    const word = signal.wordRank === null ? 0 : 1 / (K_FTS + signal.wordRank), meaning = signal.vecRank === null ? 0 : 1 / (K_VECTOR + signal.vecRank);
    const match = word + meaning;
    return { word_credit: word, meaning_credit: meaning, match_score: match, preference_product: product,
      final: match * typeBoost * effectiveConfidence * statusMultiplier };
  }
  const s = signal.cosine === null || !Number.isFinite(signal.cosine) ? 0 : Math.min(1, Math.max(0, (signal.cosine - 0.4) / 0.4));
  const b = signal.rawBm25 === null || !Number.isFinite(signal.rawBm25) || signal.rawBm25 >= 0 ? 0 : -signal.rawBm25;
  const l = profile.wordSignal === 'coverage' ? (signal.coverage !== null && Number.isFinite(signal.coverage) ? signal.coverage : 0) : 1 - Math.exp(-b / CP087_KAPPA);
  if ((signal.cosine !== null && !Number.isFinite(signal.cosine)) || (signal.rawBm25 !== null && !Number.isFinite(signal.rawBm25))
    || (signal.coverage !== null && !Number.isFinite(signal.coverage))) samsDebug.warn('search', 'CP087 unusable score input treated as absent');
  const word = (1 - profile.alpha!) * l, meaning = profile.alpha! * s, match = word + meaning, power = Math.pow(product, 0.5), final = match * power;
  const cc: CcScoringBreakdown = { similarity_s: s, keyword_b: b, keyword_l: l, kappa: CP087_KAPPA, alpha: profile.alpha!, lambda: 0.5,
    relevance: match, preference_product: product, preference_power: power, final };
  return { word_credit: word, meaning_credit: meaning, match_score: match, preference_product: product, final, cc };
}
