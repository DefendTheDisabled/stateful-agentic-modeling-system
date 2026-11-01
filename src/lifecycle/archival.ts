/**
 * Module 7 — Archival & False Coherence Defense (§7.7, §7.8)
 *
 * ⚠ False coherence is the most dangerous failure mode for persistent state (§7.8)
 * ⚠ merge_generation >= 3 triggers warning (Decision 9)
 * ⚠ Pre-merge coherence threshold: cosine ≥ 0.70 (MERGE_COHERENCE_THRESHOLD)
 * ⚠ Superseded entries automatically move to ARCHIVE via trigger
 */

import { Database } from 'bun:sqlite';
import { cosineSimilarity } from '../utils/math.js';
import { ENTRY_TYPES, assertActiveEntryType, isActiveEntryType } from '../types.js';
import { getEligibleVectors, type VectorMode } from '../embedding/vector-space.js';
import { activeReadSpace, consumerReadTable, readerCalibration } from '../embedding/space-readers.js';
import {
  MERGE_COHERENCE_THRESHOLD,
  DEMOTION_TIMEOUT_DAYS,
  RS_FLOOR,
} from '../constants.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Types ──────────────────────────────────────────────────

/**
 * Pairwise similarity between two entries.
 */
export interface PairSimilarity {
  entry_a: string;
  entry_b: string;
  similarity: number;
}

/**
 * Result of false coherence check (§7.8).
 */
export interface FalseCoherenceResult {
  /** Whether any pair has low mutual similarity */
  has_low_coherence: boolean;
  /** Number of pairs below threshold */
  low_pair_count: number;
  /** Pairwise similarity details */
  pair_similarities: PairSimilarity[];
  /** Overall minimum similarity across all pairs */
  min_similarity: number;
  /** Overall average similarity across all pairs */
  avg_similarity: number;
}

/**
 * Archival candidate identified for Tier 2 cognitive review (§7.7).
 */
export interface ArchivalCandidate {
  entry_id: string;
  type: string;
  title: string | null;
  reason: string;
  recommendation: 'ARCHIVE' | 'REVIEW' | 'DEMOTE';
  /** Additional context for the recommendation */
  details: Record<string, any>;
}

// ─── Row types ────────────────────────────────────────────────

interface EntryRow {
  id: number;
  entry_id: string;
  type: string;
  title: string | null;
  injection_priority: string;
  epistemic_status: string;
  retrieval_strength: number;
  last_accessed_at: string | null;
  access_utility_sum: number;
  created_at: string;
  modified_at: string;
  invalid_at: string | null;
}

// ─── checkFalseCoherence ────────────────────────────────────

/**
 * Check for false coherence indicators among entries proposed for merge (§7.8).
 *
 * For a set of entries: compute pairwise cosine similarity between embeddings.
 * Flag pairs with similarity < MERGE_COHERENCE_THRESHOLD (0.70).
 *
 * Returns assessment with pair-wise similarities, min/avg statistics.
 * If embeddings are not available, returns a degenerate result indicating
 * coherence check was skipped.
 */
export async function checkFalseCoherence(
  db: Database,
  entryIds: string[],
  mode: VectorMode = 'gpu',
): Promise<FalseCoherenceResult> {
  const uniqueIds = [...new Set(entryIds)];
  const placeholders = uniqueIds.map(() => '?').join(',');
  const entries = uniqueIds.length === 0
    ? []
    : db.query<{ id: number; entry_id: string; type: string }, string[]>(
        `SELECT id, entry_id, type FROM state_entries WHERE entry_id IN (${placeholders})`
      ).all(...uniqueIds);

  // Existing missing-ID behavior remains degenerate; a present inactive direct target is rejected.
  for (const entry of entries) {
    assertActiveEntryType(entry.type, 'entry_id');
  }

  if (entryIds.length < 2) {
    return {
      has_low_coherence: false,
      low_pair_count: 0,
      pair_similarities: [],
      min_similarity: 1.0,
      avg_similarity: 1.0,
    };
  }

  if (entries.length < 2) {
    return {
      has_low_coherence: false,
      low_pair_count: 0,
      pair_similarities: [],
      min_similarity: 1.0,
      avg_similarity: 1.0,
    };
  }

  // Get embeddings for all entries. CP-stm-108 B2: from the state consumer's active family, at its space's coherence
  // threshold (nomic: today's table and constant).
  const space = activeReadSpace(db, 'state');
  const family = space === 'nomic' ? { table: 'vec_state_entries' } : consumerReadTable(db, 'state', space);
  const threshold = readerCalibration(space)?.mergeCoherence.value ?? MERGE_COHERENCE_THRESHOLD;
  const embeddings: Map<string, Float32Array> = new Map();
  let vectors = new Map<number, Float32Array>();
  try { if (family) vectors = getEligibleVectors(db, family.table, entries.map(entry => entry.id), undefined, mode); }
  catch { /* preserve the optional coherence reader's degenerate fallback */ }
  for (const entry of entries) {
    const embedding = vectors.get(entry.id);
    if (embedding) embeddings.set(entry.entry_id, embedding);
  }

  // If we don't have enough embeddings, return degenerate result
  if (embeddings.size < 2) {
    return {
      has_low_coherence: false,
      low_pair_count: 0,
      pair_similarities: [],
      min_similarity: 1.0,
      avg_similarity: 1.0,
    };
  }

  // Compute pairwise similarities
  const pairs: PairSimilarity[] = [];
  const entryIdList = [...embeddings.keys()];

  for (let i = 0; i < entryIdList.length; i++) {
    for (let j = i + 1; j < entryIdList.length; j++) {
      const embA = embeddings.get(entryIdList[i])!;
      const embB = embeddings.get(entryIdList[j])!;
      const sim = cosineSimilarity(embA, embB);
      pairs.push({
        entry_a: entryIdList[i],
        entry_b: entryIdList[j],
        similarity: parseFloat(sim.toFixed(4)),
      });
    }
  }

  const lowPairs = pairs.filter(p => p.similarity < threshold);
  const minSim = pairs.length > 0
    ? Math.min(...pairs.map(p => p.similarity))
    : 1.0;
  const avgSim = pairs.length > 0
    ? pairs.reduce((sum, p) => sum + p.similarity, 0) / pairs.length
    : 1.0;

  return {
    has_low_coherence: lowPairs.length > 0,
    low_pair_count: lowPairs.length,
    pair_similarities: pairs,
    min_similarity: parseFloat(minSim.toFixed(4)),
    avg_similarity: parseFloat(avgSim.toFixed(4)),
  };
}

// ─── identifyArchivalCandidates ─────────────────────────────

/**
 * Find entries that should be archived (moved to ARCHIVE tier) (§7.7).
 *
 * Identifies:
 * 1. Superseded entries still in SEARCH_AVAILABLE (should be caught by trigger, but safety net)
 * 2. Eliminated entries (epistemic_status = 'eliminated') still active
 * 3. Entries not accessed in DEMOTION_TIMEOUT_DAYS (30 days) in higher tiers
 *
 * Returns candidates with reason and recommendation.
 *
 * @deprecated CP-stm-090 Q10: item 3 and its recommendation read access_count, last_accessed_at and
 * the other legacy counters, which this build no longer updates (exposure, not use). Barrel-only
 * helper; kept for compatibility, not for curation decisions.
 */
export async function identifyArchivalCandidates(
  db: Database,
  options?: {
    /** Override demotion timeout in days */
    demotionTimeoutDays?: number;
  },
): Promise<ArchivalCandidate[]> {
  const demotionTimeout = options?.demotionTimeoutDays ?? DEMOTION_TIMEOUT_DAYS;
  const candidates: ArchivalCandidate[] = [];

  // 1. Superseded entries still in SEARCH_AVAILABLE or ALWAYS_LOADED
  //    (The auto-demotion trigger should handle this, but act as safety net)
  const supersededRows = db.query<EntryRow, []>(`
    SELECT id, entry_id, type, title, injection_priority, epistemic_status,
           retrieval_strength, last_accessed_at, access_utility_sum,
           created_at, modified_at, invalid_at
    FROM state_entries
    WHERE epistemic_status = 'superseded'
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND injection_priority != 'ARCHIVE'
  `).all();

  for (const row of supersededRows.filter(row => isActiveEntryType(row.type))) {
    candidates.push({
      entry_id: row.entry_id,
      type: row.type,
      title: row.title,
      reason: 'Superseded entry not yet archived (trigger may have missed)',
      recommendation: 'ARCHIVE',
      details: {
        current_priority: row.injection_priority,
        epistemic_status: row.epistemic_status,
        invalid_at: row.invalid_at,
      },
    });
  }

  // 2. Eliminated entries still in active tiers
  const eliminatedRows = db.query<EntryRow, []>(`
    SELECT id, entry_id, type, title, injection_priority, epistemic_status,
           retrieval_strength, last_accessed_at, access_utility_sum,
           created_at, modified_at, invalid_at
    FROM state_entries
    WHERE epistemic_status = 'eliminated'
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND injection_priority != 'ARCHIVE'
      AND invalid_at IS NULL
  `).all();

  for (const row of eliminatedRows.filter(row => isActiveEntryType(row.type))) {
    candidates.push({
      entry_id: row.entry_id,
      type: row.type,
      title: row.title,
      reason: 'Eliminated entry should be archived',
      recommendation: 'ARCHIVE',
      details: {
        current_priority: row.injection_priority,
        epistemic_status: row.epistemic_status,
      },
    });
  }

  // 3. Entries with retrieval_strength near RS_FLOOR for extended period
  //    AND not accessed in DEMOTION_TIMEOUT_DAYS
  const staleRows = db.query<EntryRow, [number, number]>(`
    SELECT id, entry_id, type, title, injection_priority, epistemic_status,
           retrieval_strength, last_accessed_at, access_utility_sum,
           created_at, modified_at, invalid_at
    FROM state_entries
    WHERE invalid_at IS NULL
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
      AND retrieval_strength <= ?
      AND (
        last_accessed_at IS NULL
        OR julianday('now') - julianday(last_accessed_at) > ?
      )
  `).all(RS_FLOOR * 2, demotionTimeout); // Near floor = within 2× of RS_FLOOR (0.10)

  for (const row of staleRows.filter(row => isActiveEntryType(row.type))) {
    candidates.push({
      entry_id: row.entry_id,
      type: row.type,
      title: row.title,
      reason: `Retrieval strength near floor (${row.retrieval_strength.toFixed(3)}) and not accessed in ${demotionTimeout}+ days`,
      recommendation: row.injection_priority === 'ALWAYS_LOADED' ? 'DEMOTE' : 'ARCHIVE',
      details: {
        current_priority: row.injection_priority,
        retrieval_strength: row.retrieval_strength,
        last_accessed_at: row.last_accessed_at,
        access_utility_sum: row.access_utility_sum,
      },
    });
  }

  return candidates;
}
