/**
 * Module 2 — AUDN Decision Engine (§4.3)
 * Add, Update, Delete, No-Op classification for every write-path curation decision.
 *
 * ⚠ Hash-first AUDN — compute SHA-256 FIRST, check for exact match. ONLY compute
 *   embedding if hash misses. Never compute embedding for hash-matching content.
 * ⚠ AUDN scope: same type AND section (§4.3)
 * ⚠ FTS5 Jaccard fallback when embeddings unavailable (§4.3)
 */

import { Database } from 'bun:sqlite';
import { ENTRY_TYPES, assertActiveEntryType, isActiveEntryType } from '../types.js';
import { cosineSimilarity } from '../utils/math.js';
import type { SimilarEntrySuggestion, EntryType, WriteDuplicateCheckNote } from '../types.js';
import { admittedBindings, getEligibleVectors, spaceFromAttribution, type VectorMode, type VectorSpace } from '../embedding/vector-space.js';
import { consumerReadTable, readerCalibration } from '../embedding/space-readers.js';
import { llamaModelForSpace } from '../embedding/llama-models.js';
import type { RequestSpace } from '../embedding/space-readers.js';
import {
  AUDN_MERGE_THRESHOLD,
  AUDN_FTS5_MERGE_THRESHOLD,
} from '../constants.js';

/** AUDN decision result */
export interface AUDNDecision {
  action: 'REINFORCE' | 'MERGE_SUGGESTED' | 'CREATE';
  matchedEntryId: number | null;
  matchedEntryEntryId: string | null;
  matchedEntryTitle: string | null;
  matchedEntryVersion: number | null;
  similarity: number | null;
  reason: string;
  similar_entries?: SimilarEntrySuggestion[];
  duplicate_check?: WriteDuplicateCheckNote;
}

/** Options for AUDN check */
export interface AUDNOptions {
  skipAudn?: boolean;
  type?: string;
  section?: string | null;
  /** Space of the new entry's DOCUMENT vector; never a search_query embedding. */
  vectorSpace?: VectorSpace | null;
  mode?: VectorMode;
}

/** Row type for hash match query */
interface HashMatchRow {
  id: number;
  entry_id: string;
  title: string | null;
  version: number;
  type: string;
}

/** Row type for candidate entries */
interface CandidateRow {
  id: number;
  entry_id: string;
  title: string | null;
  version: number;
  content: string;
  type: string;
  section: string | null;
  compact_summary: string | null;
  epistemic_status: string;
  modified_at: string;
}

/**
 * Check AUDN classification for new content against existing entries (§4.3).
 *
 * Flow:
 * 1. Hash-first: check content_hash for exact match → REINFORCE
 * 2. If no hash match AND embedding available: cosine similarity check
 * 3. If no hash match AND no embedding: FTS5 Jaccard fallback
 *
 * @param db Database connection
 * @param content Raw content (for FTS5 fallback)
 * @param contentHash Pre-computed SHA-256 of normalized content
 * @param embedding Pre-computed embedding (null if unavailable)
 * @param options Type/section scope, skip flag
 */
export function checkAUDN(
  db: Database,
  content: string,
  contentHash: string,
  embedding: Float32Array | null,
  options?: AUDNOptions,
): AUDNDecision {
  // Skip AUDN if requested
  if (options?.skipAudn) {
    return {
      action: 'CREATE',
      matchedEntryId: null,
      matchedEntryEntryId: null,
      matchedEntryTitle: null,
      matchedEntryVersion: null,
      similarity: null,
      reason: 'AUDN skipped (skip_audn=true)',
    };
  }

  // ─── Step 0: Hash-first exact match (§4.3) ───────────────────
  const hashMatch = db.query<HashMatchRow, [string]>(
    `SELECT id, entry_id, title, version, type
     FROM state_entries
     WHERE content_hash = ? AND invalid_at IS NULL
     LIMIT 1`
  ).get(contentHash);

  if (hashMatch) {
    assertActiveEntryType(hashMatch.type);
    return {
      action: 'REINFORCE',
      matchedEntryId: hashMatch.id,
      matchedEntryEntryId: hashMatch.entry_id,
      matchedEntryTitle: hashMatch.title,
      matchedEntryVersion: hashMatch.version,
      similarity: 1.0,
      reason: 'Exact content hash match (SHA-256)',
    };
  }

  // Per-session evidence remains distinct state; normalized hash matching still precedes this.
  if (options?.type === 'agent_state' && options.section === 'Session Performance') {
    return createDecision('Session Performance skips similarity checks');
  }
  // ─── Step 1+: Similarity check ────────────────────────────────
  // Scope: same type AND section (§4.3)
  const space = options?.vectorSpace;
  // Missing attribution is not permission to compare. A direct caller also has to supply
  // a finite, normalized vector in the explicitly admitted device class.
  if (embedding && space && admittedBindings(options?.mode ?? 'gpu', space.modelManifest)
    .some(binding => spaceFromAttribution({ binding, modelArtifactManifest: space.modelManifest,
      tokenizerArtifactManifest: space.tokenizerManifest }, space.dimensions, space.modelId)?.spaceId === space.spaceId)
    && embedding.length === space.dimensions
    && embedding.every(Number.isFinite)
    && Math.abs(Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0)) - 1) <= 1e-3) {
    const decision = audnEmbeddingSimilarity(db, embedding, options);
    if (decision) return decision;
  }
  return {
    ...audnFTS5Fallback(db, content, options),
    duplicate_check: {
      route: 'hash_and_words',
      note: 'exact text and shared words only; a reworded duplicate would not be caught',
    },
  };
}

/**
 * Embedding-based AUDN similarity check.
 * Find candidates in same type/section, compute cosine similarity against each.
 */
function audnEmbeddingSimilarity(
  db: Database,
  newEmbedding: Float32Array,
  options?: AUDNOptions,
): AUDNDecision | null {
  // Get candidates scoped by type and section
  const candidates = getCandidateEntries(db, options);

  if (candidates.length === 0) {
    return createDecision('No existing entries in scope');
  }

  // CP-stm-108 B2, CP-stm-122: compare in the new entry's own space. A Qwen document vector (the inline route of a home
  // whose state consumer is active in that Qwen space) reads the home's family for that space at the space's duplicate
  // threshold; every other vector reads vec_state_entries at today's threshold, exactly as before.
  const model = options?.vectorSpace ? llamaModelForSpace(options.vectorSpace.spaceId) : null;
  const requestSpace = model ? model.spaceId as RequestSpace : 'nomic';
  const family = model ? consumerReadTable(db, 'state', requestSpace) : { table: 'vec_state_entries' };
  if (!family) return null; // this home keeps no family for that space (switched away meanwhile): words only, as for any unreadable set
  const calibration = readerCalibration(requestSpace);
  if (model && !calibration) return null; // Pending setup must not silently use nomic's threshold.
  const threshold = calibration?.duplicate.value ?? AUDN_MERGE_THRESHOLD;

  let bestSimilarity = -1;
  let compared = false;
  const matches: Array<{ row: CandidateRow; similarity: number }> = [];
  let vectors: Map<number, Float32Array>;
  try { vectors = getEligibleVectors(db, family.table, candidates.map(candidate => candidate.id), options?.vectorSpace, options?.mode ?? 'gpu'); }
  catch { return null; } // Preserve the existing words-only fallback on a vector read failure.

  for (const candidate of candidates) {
    const embRow = vectors.get(candidate.id);
    if (!embRow) continue;

    compared = true;
    const sim = cosineSimilarity(newEmbedding, embRow);
    if (sim > bestSimilarity) {
      bestSimilarity = sim;
    }
    if (sim >= threshold) matches.push({ row: candidate, similarity: sim });
  }

  if (!compared) {
    // No candidates with embeddings — fall back to FTS5
    return null;
  }

  if (matches.length) return suggestion(matches, 'cosine', threshold);

  return createDecision(`Best cosine similarity ${bestSimilarity.toFixed(4)} < ${threshold}`);
}

/**
 * FTS5 Jaccard fallback when embeddings are unavailable (§4.3).
 */
function audnFTS5Fallback(
  db: Database,
  content: string,
  options?: AUDNOptions,
): AUDNDecision {
  // Tokenize content into terms
  const newTerms = tokenize(content);
  if (newTerms.size === 0) {
    return createDecision('No terms to compare (FTS5 fallback)');
  }

  // Get candidates
  const candidates = getCandidateEntries(db, options);
  if (candidates.length === 0) {
    return createDecision('No existing entries in scope (FTS5 fallback)');
  }

  let bestJaccard = -1;
  const matches: Array<{ row: CandidateRow; similarity: number }> = [];

  for (const candidate of candidates) {
    const candidateTerms = tokenize(candidate.content);
    if (candidateTerms.size === 0) continue;

    const jaccard = jaccardSimilarity(newTerms, candidateTerms);
    if (jaccard > bestJaccard) {
      bestJaccard = jaccard;
    }
    if (jaccard >= AUDN_FTS5_MERGE_THRESHOLD) matches.push({ row: candidate, similarity: jaccard });
  }

  if (bestJaccard < 0) {
    return createDecision('No candidates with content (FTS5 fallback)');
  }

  if (matches.length) return suggestion(matches, 'jaccard', AUDN_FTS5_MERGE_THRESHOLD);

  return createDecision(`Best FTS5 Jaccard ${bestJaccard.toFixed(4)} < ${AUDN_FTS5_MERGE_THRESHOLD}`);
}

function suggestion(matches: Array<{ row: CandidateRow; similarity: number }>, arm: 'cosine' | 'jaccard', threshold: number): AUDNDecision {
  matches.sort((a, b) => b.similarity - a.similarity
    || b.row.modified_at.localeCompare(a.row.modified_at) || a.row.entry_id.localeCompare(b.row.entry_id));
  const top = matches[0];
  return {
    action: 'MERGE_SUGGESTED', matchedEntryId: top.row.id, matchedEntryEntryId: top.row.entry_id,
    matchedEntryTitle: top.row.title, matchedEntryVersion: top.row.version, similarity: top.similarity,
    reason: `${arm === 'cosine' ? 'Cosine similarity' : 'FTS5 Jaccard'} ${top.similarity.toFixed(4)} ≥ ${threshold} (MERGE threshold)`,
    similar_entries: matches.slice(0, 3).map(({ row, similarity }) => ({
      entry_id: row.entry_id, title: row.title, type: row.type as EntryType, section: row.section,
      epistemic_status: row.epistemic_status, modified_at: row.modified_at, version: row.version,
      similarity, arm, compact_summary: row.compact_summary,
    })),
  };
}

/**
 * Get candidate entries scoped by type and section.
 */
function getCandidateEntries(db: Database, options?: AUDNOptions): CandidateRow[] {
  const activeTypePlaceholders = ENTRY_TYPES.map(() => '?').join(', ');

  if (options?.type && options?.section !== undefined) {
    if (options.section === null) {
      return db.query<CandidateRow, any[]>(
        `SELECT id, entry_id, title, version, content, type, section, compact_summary, epistemic_status, modified_at
         FROM state_entries
         WHERE invalid_at IS NULL AND type = ? AND section IS NULL
           AND type IN (${activeTypePlaceholders})`
      ).all(options.type, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
    }
    return db.query<CandidateRow, any[]>(
      `SELECT id, entry_id, title, version, content, type, section, compact_summary, epistemic_status, modified_at
       FROM state_entries
       WHERE invalid_at IS NULL AND type = ? AND section = ?
         AND type IN (${activeTypePlaceholders})`
    ).all(options.type, options.section!, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
  }

  if (options?.type) {
    return db.query<CandidateRow, any[]>(
      `SELECT id, entry_id, title, version, content, type, section, compact_summary, epistemic_status, modified_at
       FROM state_entries
       WHERE invalid_at IS NULL AND type = ?
         AND type IN (${activeTypePlaceholders})`
    ).all(options.type, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
  }

  // No type/section scope — all current entries
  return db.query<CandidateRow, any[]>(
    `SELECT id, entry_id, title, version, content, type, section, compact_summary, epistemic_status, modified_at
     FROM state_entries
     WHERE invalid_at IS NULL
       AND type IN (${activeTypePlaceholders})`
  ).all(...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
}

/**
 * Tokenize text into a set of lowercase terms (for Jaccard comparison).
 * Simple whitespace tokenizer with minimal preprocessing.
 */
function tokenize(text: string): Set<string> {
  const terms = new Set<string>();
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
  for (const word of words) {
    if (word.length > 2) {
      terms.add(word);
    }
  }
  return terms;
}

/**
 * Compute Jaccard similarity between two term sets.
 * J(A,B) = |A ∩ B| / |A ∪ B|
 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  let intersection = 0;
  for (const term of a) {
    if (b.has(term)) intersection++;
  }
  const union = a.size + b.size - intersection;
  if (union === 0) return 0;
  return intersection / union;
}

/**
 * Helper to create a CREATE decision.
 */
function createDecision(reason: string): AUDNDecision {
  return {
    action: 'CREATE',
    matchedEntryId: null,
    matchedEntryEntryId: null,
    matchedEntryTitle: null,
    matchedEntryVersion: null,
    similarity: null,
    reason,
  };
}
