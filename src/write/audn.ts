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
import { sanitizeFTS5Query } from '../utils/fts5.js';
import {
  AUDN_REINFORCE_THRESHOLD,
  AUDN_MERGE_THRESHOLD,
  AUDN_FTS5_REINFORCE_THRESHOLD,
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
}

/** Options for AUDN check */
export interface AUDNOptions {
  skipAudn?: boolean;
  type?: string;
  section?: string | null;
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

  // ─── Step 1+: Similarity check ────────────────────────────────
  // Scope: same type AND section (§4.3)
  if (embedding) {
    return audnEmbeddingSimilarity(db, embedding, options);
  } else {
    return audnFTS5Fallback(db, content, options);
  }
}

/**
 * Embedding-based AUDN similarity check.
 * Find candidates in same type/section, compute cosine similarity against each.
 */
function audnEmbeddingSimilarity(
  db: Database,
  newEmbedding: Float32Array,
  options?: AUDNOptions,
): AUDNDecision {
  // Get candidates scoped by type and section
  const candidates = getCandidateEntries(db, options);

  if (candidates.length === 0) {
    return createDecision('No existing entries in scope');
  }

  // Try to get embeddings from vec_state_entries for each candidate
  let bestSimilarity = -1;
  let bestCandidate: CandidateRow | null = null;

  for (const candidate of candidates) {
    const embRow = getEntryEmbedding(db, candidate.id);
    if (!embRow) continue;

    const sim = cosineSimilarity(newEmbedding, embRow);
    if (sim > bestSimilarity) {
      bestSimilarity = sim;
      bestCandidate = candidate;
    }
  }

  if (!bestCandidate || bestSimilarity < 0) {
    // No candidates with embeddings — fall back to FTS5
    return createDecision('No candidates with embeddings in scope');
  }

  // Apply thresholds (§4.3)
  if (bestSimilarity >= AUDN_REINFORCE_THRESHOLD) {
    return {
      action: 'REINFORCE',
      matchedEntryId: bestCandidate.id,
      matchedEntryEntryId: bestCandidate.entry_id,
      matchedEntryTitle: bestCandidate.title,
      matchedEntryVersion: bestCandidate.version,
      similarity: bestSimilarity,
      reason: `Cosine similarity ${bestSimilarity.toFixed(4)} ≥ ${AUDN_REINFORCE_THRESHOLD} (REINFORCE threshold)`,
    };
  }

  if (bestSimilarity >= AUDN_MERGE_THRESHOLD) {
    return {
      action: 'MERGE_SUGGESTED',
      matchedEntryId: bestCandidate.id,
      matchedEntryEntryId: bestCandidate.entry_id,
      matchedEntryTitle: bestCandidate.title,
      matchedEntryVersion: bestCandidate.version,
      similarity: bestSimilarity,
      reason: `Cosine similarity ${bestSimilarity.toFixed(4)} ≥ ${AUDN_MERGE_THRESHOLD} (MERGE threshold)`,
    };
  }

  return createDecision(`Best cosine similarity ${bestSimilarity.toFixed(4)} < ${AUDN_MERGE_THRESHOLD}`);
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
  let bestCandidate: CandidateRow | null = null;

  for (const candidate of candidates) {
    const candidateTerms = tokenize(candidate.content);
    if (candidateTerms.size === 0) continue;

    const jaccard = jaccardSimilarity(newTerms, candidateTerms);
    if (jaccard > bestJaccard) {
      bestJaccard = jaccard;
      bestCandidate = candidate;
    }
  }

  if (!bestCandidate || bestJaccard < 0) {
    return createDecision('No candidates with content (FTS5 fallback)');
  }

  // Apply FTS5 fallback thresholds (§4.3)
  if (bestJaccard >= AUDN_FTS5_REINFORCE_THRESHOLD) {
    return {
      action: 'REINFORCE',
      matchedEntryId: bestCandidate.id,
      matchedEntryEntryId: bestCandidate.entry_id,
      matchedEntryTitle: bestCandidate.title,
      matchedEntryVersion: bestCandidate.version,
      similarity: bestJaccard,
      reason: `FTS5 Jaccard ${bestJaccard.toFixed(4)} ≥ ${AUDN_FTS5_REINFORCE_THRESHOLD} (FTS5 REINFORCE threshold)`,
    };
  }

  if (bestJaccard >= AUDN_FTS5_MERGE_THRESHOLD) {
    return {
      action: 'MERGE_SUGGESTED',
      matchedEntryId: bestCandidate.id,
      matchedEntryEntryId: bestCandidate.entry_id,
      matchedEntryTitle: bestCandidate.title,
      matchedEntryVersion: bestCandidate.version,
      similarity: bestJaccard,
      reason: `FTS5 Jaccard ${bestJaccard.toFixed(4)} ≥ ${AUDN_FTS5_MERGE_THRESHOLD} (FTS5 MERGE threshold)`,
    };
  }

  return createDecision(`Best FTS5 Jaccard ${bestJaccard.toFixed(4)} < ${AUDN_FTS5_MERGE_THRESHOLD}`);
}

/**
 * Get candidate entries scoped by type and section.
 */
function getCandidateEntries(db: Database, options?: AUDNOptions): CandidateRow[] {
  const activeTypePlaceholders = ENTRY_TYPES.map(() => '?').join(', ');

  if (options?.type && options?.section !== undefined) {
    if (options.section === null) {
      return db.query<CandidateRow, any[]>(
        `SELECT id, entry_id, title, version, content, type
         FROM state_entries
         WHERE invalid_at IS NULL AND type = ? AND section IS NULL
           AND type IN (${activeTypePlaceholders})`
      ).all(options.type, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
    }
    return db.query<CandidateRow, any[]>(
      `SELECT id, entry_id, title, version, content, type
       FROM state_entries
       WHERE invalid_at IS NULL AND type = ? AND section = ?
         AND type IN (${activeTypePlaceholders})`
    ).all(options.type, options.section!, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
  }

  if (options?.type) {
    return db.query<CandidateRow, any[]>(
      `SELECT id, entry_id, title, version, content, type
       FROM state_entries
       WHERE invalid_at IS NULL AND type = ?
         AND type IN (${activeTypePlaceholders})`
    ).all(options.type, ...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
  }

  // No type/section scope — all current entries
  return db.query<CandidateRow, any[]>(
    `SELECT id, entry_id, title, version, content, type
     FROM state_entries
     WHERE invalid_at IS NULL
       AND type IN (${activeTypePlaceholders})`
  ).all(...ENTRY_TYPES).filter(row => isActiveEntryType(row.type));
}

/**
 * Get embedding for an entry from vec_state_entries.
 * Returns null if vec0 table doesn't exist or entry has no embedding.
 */
function getEntryEmbedding(db: Database, entryId: number): Float32Array | null {
  try {
    const row = db.query<{ content_embedding: any }, [number]>(
      `SELECT content_embedding FROM vec_state_entries WHERE rowid = ?`
    ).get(entryId);

    if (!row || !row.content_embedding) return null;

    // vec0 returns embeddings as Uint8Array (binary blob)
    if (row.content_embedding instanceof Uint8Array) {
      return new Float32Array(row.content_embedding.buffer);
    }
    if (row.content_embedding instanceof Float32Array) {
      return row.content_embedding;
    }
    return null;
  } catch {
    // vec0 table may not exist
    return null;
  }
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
