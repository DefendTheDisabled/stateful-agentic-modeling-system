/**
 * Module 5 — Token Budget Management (§6.4)
 * Partitioned budget fill with MMR diversity reranking.
 *
 * ⚠ Partitioned budget: SQL provides ranking, app code fills budget (HM-05-001)
 * ⚠ MMR runs per-partition, NOT globally (HM-05-002)
 * ⚠ MMR requires ALL candidates + seeds have embeddings, else greedy (HM-05-003)
 * ⚠ Subject dampening 0.7^(count-1) for 3rd+ per subject (HM-05-004)
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC (HM-03-012)
 * ⚠ §6.4 pseudocode IS the implementation specification
 */

import {
  PHASE_RESERVED_RATIO,
  INJECTION_DIVERSITY_LAMBDA,
  SUBJECT_DAMPENING_FACTOR,
} from '../constants.js';
import { cosineSimilarity } from '../utils/math.js';

// ─── Interfaces ────────────────────────────────────────────────

/** A candidate entry for Tier 2 budget fill */
export interface BudgetCandidate {
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  compact_summary: string | null;
  compact_summary_source: string | null;
  estimated_tokens: number;
  /** base_score × content_gate — the final injection ranking score */
  relevance_score: number;
  tags: string | null;
  subject_type: string | null;
  subject_id: string | null;
  modified_at: string;
  foundational: number;
  confidence: number;
  epistemic_status: string;
  embedding: Float32Array | null;
  /** Set during selection — dampened relevance_score */
  effective_score?: number;
}

/** Result of Tier 2 budget fill */
export interface BudgetResult {
  selected: BudgetCandidate[];
  phase_selected: BudgetCandidate[];
  general_selected: BudgetCandidate[];
  tokens_used: number;
  phase_tokens: number;
  general_tokens: number;
  rollover_tokens: number;
}

/** Options for budget fill */
export interface BudgetFillOptions {
  injectionDiversityEnabled?: boolean;
  mmrLambda?: number;
  subjectDampeningFactor?: number;
  phaseReservedRatio?: number;
}

// ─── Helper Functions ──────────────────────────────────────────

/**
 * Extract subject key from an entry (§6.4).
 * Returns null if subject_type or subject_id is null — exempt from dampening.
 */
export function subjectKey(entry: { subject_type: string | null; subject_id: string | null }): string | null {
  if (entry.subject_type && entry.subject_id) {
    return `${entry.subject_type}/${entry.subject_id}`;
  }
  return null;
}

/**
 * Build initial subject counts from seed entries.
 * Carries dampening state across partitions.
 */
export function seedSubjectCounts(entries: BudgetCandidate[] | null): Map<string, number> {
  const counts = new Map<string, number>();
  if (!entries) return counts;
  for (const entry of entries) {
    const key = subjectKey(entry);
    if (key) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Compute subject dampening multiplier (§6.4).
 *
 * count = number of entries ALREADY SELECTED for this subject.
 * 1st (count=0): 1.0, 2nd (count=1): 1.0,
 * 3rd (count=2): 0.7^1=0.70, 4th (count=3): 0.7^2=0.49, ...
 *
 * Entries with null subject are exempt (return 1.0).
 */
export function subjectMultiplier(
  entry: { subject_type: string | null; subject_id: string | null },
  subjectCounts: Map<string, number>,
  dampeningFactor: number,
): number {
  const key = subjectKey(entry);
  if (!key) return 1.0;
  const count = subjectCounts.get(key) ?? 0;
  if (count < 2) return 1.0;
  return Math.pow(dampeningFactor, count - 1);
}

/**
 * Check if an entry matches the current phase (§6.2, HM-03-011).
 *
 * Phase matching uses EXACT element match on tags JSON array,
 * NOT substring LIKE matching.
 *
 * Returns true if:
 *   - Any element in tags array exactly equals phase, OR
 *   - section exactly equals phase, OR
 *   - section starts with phase + '/' (slash-delimited descendant)
 */
export function matchesPhase(
  entry: { tags: string | null; section: string | null },
  phase: string,
): boolean {
  // Check tags (JSON array stored as TEXT)
  if (entry.tags) {
    try {
      const tagsArray: string[] = JSON.parse(entry.tags);
      if (tagsArray.includes(phase)) return true;
    } catch {
      // Invalid JSON — skip tags check
    }
  }

  // Check section for exact match or slash-delimited descendant
  if (entry.section != null) {
    if (entry.section === phase || entry.section.startsWith(phase + '/')) {
      return true;
    }
  }

  return false;
}

/**
 * Compute max cosine similarity between a candidate and all selected entries.
 * Returns 0 if no selected entries have embeddings.
 */
function maxCosineSim(
  candidate: BudgetCandidate,
  selected: BudgetCandidate[],
): number {
  if (!candidate.embedding || selected.length === 0) return 0;

  let maxSim = 0;
  for (const sel of selected) {
    if (sel.embedding) {
      const sim = cosineSimilarity(candidate.embedding, sel.embedding);
      if (sim > maxSim) maxSim = sim;
    }
  }
  return maxSim;
}

/**
 * Deterministic tie-breaking comparator.
 * Sort by: relevance_score DESC, modified_at DESC, entry_id ASC
 */
function tieBreakCompare(a: BudgetCandidate, b: BudgetCandidate): number {
  if (a.relevance_score !== b.relevance_score) {
    return b.relevance_score - a.relevance_score;
  }
  if (a.modified_at !== b.modified_at) {
    return a.modified_at < b.modified_at ? 1 : -1;
  }
  return a.entry_id < b.entry_id ? -1 : 1;
}

/**
 * Check if ALL entries in a list have non-null embeddings.
 * Required for MMR eligibility (HM-05-003).
 */
function allHaveEmbeddings(entries: BudgetCandidate[]): boolean {
  return entries.every(e => e.embedding != null);
}

/**
 * Merge multiple candidate lists by relevance_score, dedup by entry_id.
 * Sort by relevance_score DESC, modified_at DESC, entry_id ASC.
 */
function mergeByScore(...lists: BudgetCandidate[][]): BudgetCandidate[] {
  const seen = new Set<string>();
  const merged: BudgetCandidate[] = [];

  for (const list of lists) {
    for (const entry of list) {
      if (!seen.has(entry.entry_id)) {
        seen.add(entry.entry_id);
        merged.push(entry);
      }
    }
  }

  merged.sort(tieBreakCompare);
  return merged;
}

// ─── MMR Fill ──────────────────────────────────────────────────

/**
 * MMR diversity reranking within a partition (§6.5 Step 8).
 *
 * Implements the §6.4 mmr_fill pseudocode:
 * - Operates on top 2N candidates (N = budget / avg_entry_tokens)
 * - seed_selected: entries already selected in prior partitions
 *   (their embeddings count as "already selected" for similarity penalty)
 * - Subject dampening: 3rd+ entry per subject gets 0.7^(count-1) penalty
 * - Deterministic tie-breaking preserved from input order
 *
 * MMR eligibility: ALL candidates + seeds must have non-null embeddings.
 * If any lack embeddings, caller should use greedyFill instead.
 */
export function mmrFill(
  candidates: BudgetCandidate[],
  budget: number,
  lambda: number = INJECTION_DIVERSITY_LAMBDA,
  seedSelected: BudgetCandidate[] | null = null,
  dampeningFactor: number = SUBJECT_DAMPENING_FACTOR,
): BudgetCandidate[] {
  const selected = [...(seedSelected ?? [])]; // Seeds for similarity calc only
  const output: BudgetCandidate[] = [];       // Only new selections
  let tokensUsed = 0;
  const counts = seedSubjectCounts(seedSelected ?? null);

  // Top-2N candidate pool: limits O(N²) MMR to ~20-40 entries
  const poolSize = Math.max(20, 2 * Math.ceil(budget / 200));
  const remaining = candidates.slice(0, poolSize);

  while (remaining.length > 0) {
    let best: BudgetCandidate;
    let bestIndex: number;

    if (output.length === 0 && selected.length === 0) {
      // First entry: highest relevance (input already sorted by tie-break)
      best = remaining[0];
      bestIndex = 0;
    } else {
      // MMR selection: λ × dampened_score - (1-λ) × max_sim
      let bestScore = -Infinity;
      bestIndex = 0;
      best = remaining[0];

      for (let i = 0; i < remaining.length; i++) {
        const entry = remaining[i];
        const dampened = entry.relevance_score *
          subjectMultiplier(entry, counts, dampeningFactor);
        const sim = maxCosineSim(entry, [...selected, ...output]);
        const mmrScore = lambda * dampened - (1 - lambda) * sim;

        if (mmrScore > bestScore) {
          bestScore = mmrScore;
          best = entry;
          bestIndex = i;
        }
      }
    }

    // Set effective score for reporting
    best.effective_score = best.relevance_score *
      subjectMultiplier(best, counts, dampeningFactor);

    // Budget check: if doesn't fit, remove and try next
    if (tokensUsed + best.estimated_tokens > budget) {
      remaining.splice(bestIndex, 1);
      continue;
    }

    // Select this entry
    output.push(best);
    remaining.splice(bestIndex, 1);
    tokensUsed += best.estimated_tokens;

    // Update subject counts
    const key = subjectKey(best);
    if (key) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  return output;
}

// ─── Greedy Fill ───────────────────────────────────────────────

/**
 * Deterministic relevance-ordered fill with subject dampening (§6.4 greedy_fill).
 *
 * Fallback when MMR is disabled or embeddings are unavailable.
 * Re-evaluates best candidate at each step because subject_counts change.
 */
export function greedyFill(
  candidates: BudgetCandidate[],
  budget: number,
  dampeningFactor: number = SUBJECT_DAMPENING_FACTOR,
  seedSelected: BudgetCandidate[] | null = null,
): BudgetCandidate[] {
  const output: BudgetCandidate[] = [];
  let tokensUsed = 0;
  const counts = seedSubjectCounts(seedSelected ?? null);
  const remaining = [...candidates];

  while (remaining.length > 0) {
    // Find best by dampened score
    let bestIndex = 0;
    let bestDampened = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const entry = remaining[i];
      const dampened = entry.relevance_score *
        subjectMultiplier(entry, counts, dampeningFactor);

      if (dampened > bestDampened ||
          (dampened === bestDampened && tieBreakCompare(entry, remaining[bestIndex]) < 0)) {
        bestDampened = dampened;
        bestIndex = i;
      }
    }

    const best = remaining[bestIndex];
    best.effective_score = bestDampened;

    // Budget check
    if (tokensUsed + best.estimated_tokens > budget) {
      remaining.splice(bestIndex, 1);
      continue;
    }

    output.push(best);
    remaining.splice(bestIndex, 1);
    tokensUsed += best.estimated_tokens;

    const key = subjectKey(best);
    if (key) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  return output;
}

// ─── Main Budget Fill ──────────────────────────────────────────

/**
 * Fill Tier 2 budget with partitioned phase-reserved + general selection (§6.4, §6.5 Steps 8-9).
 *
 * Implements the complete §6.4 pseudocode:
 * 1. If current_phase set: partition into phase-matching and general
 * 2. Fill phase partition with MMR (or greedy), respecting subject dampening
 * 3. Rollover unused phase tokens to general partition
 * 4. Fill general partition with MMR (seeded with phase selections)
 *
 * When current_phase is null: single-partition fill.
 *
 * @param candidates Scored entries from injection CTE, ordered by relevance_score DESC
 * @param remainingTokens max_tokens - actual_tier1_tokens
 * @param currentPhase Current project phase (from project_meta), or null
 * @param options Budget fill options
 */
export function fillTier2Budget(
  candidates: BudgetCandidate[],
  remainingTokens: number,
  currentPhase: string | null,
  options: BudgetFillOptions = {},
): BudgetResult {
  const {
    injectionDiversityEnabled = true,
    mmrLambda = INJECTION_DIVERSITY_LAMBDA,
    subjectDampeningFactor = SUBJECT_DAMPENING_FACTOR,
    phaseReservedRatio = PHASE_RESERVED_RATIO,
  } = options;

  // Filter out eliminated/superseded entries (§6.4)
  const eligible = candidates.filter(
    c => c.epistemic_status !== 'eliminated' && c.epistemic_status !== 'superseded'
  );

  if (currentPhase != null && currentPhase !== '') {
    // ── Partitioned Mode ──────────────────────────────────────
    const phaseReserved = Math.floor(remainingTokens * phaseReservedRatio);
    const generalBudget = remainingTokens - phaseReserved;

    // Separate into phase-matching and non-matching
    const phaseCandidates = eligible.filter(e => matchesPhase(e, currentPhase));
    const otherCandidates = eligible.filter(e => !matchesPhase(e, currentPhase));

    // Partition 1: Phase-reserved fill with per-partition MMR
    let selectedPhase: BudgetCandidate[];
    const canDoMmrPhase = injectionDiversityEnabled &&
      phaseCandidates.length >= 2 &&
      allHaveEmbeddings(phaseCandidates);

    if (canDoMmrPhase) {
      selectedPhase = mmrFill(phaseCandidates, phaseReserved, mmrLambda, null, subjectDampeningFactor);
    } else {
      selectedPhase = greedyFill(phaseCandidates, phaseReserved, subjectDampeningFactor, null);
    }

    const phaseUsed = selectedPhase.reduce((sum, e) => sum + e.estimated_tokens, 0);
    const rollover = phaseReserved - phaseUsed;

    // Partition 2: General fill (exclude Partition 1 selections)
    // Phase candidates NOT selected in Partition 1 also compete in general
    const selectedPhaseIds = new Set(selectedPhase.map(e => e.entry_id));
    const remainingPhase = phaseCandidates.filter(e => !selectedPhaseIds.has(e.entry_id));
    const generalCandidates = mergeByScore(otherCandidates, remainingPhase);

    // Seed general MMR with phase selections for cross-partition diversity
    const canDoMmrGeneral = injectionDiversityEnabled &&
      generalCandidates.length >= 2 &&
      allHaveEmbeddings(generalCandidates) &&
      allHaveEmbeddings(selectedPhase);

    let selectedGeneral: BudgetCandidate[];
    if (canDoMmrGeneral) {
      selectedGeneral = mmrFill(
        generalCandidates,
        generalBudget + rollover,
        mmrLambda,
        selectedPhase,
        subjectDampeningFactor,
      );
    } else {
      selectedGeneral = greedyFill(
        generalCandidates,
        generalBudget + rollover,
        subjectDampeningFactor,
        selectedPhase,
      );
    }

    const generalUsed = selectedGeneral.reduce((sum, e) => sum + e.estimated_tokens, 0);

    return {
      selected: [...selectedPhase, ...selectedGeneral],
      phase_selected: selectedPhase,
      general_selected: selectedGeneral,
      tokens_used: phaseUsed + generalUsed,
      phase_tokens: phaseUsed,
      general_tokens: generalUsed,
      rollover_tokens: rollover,
    };
  } else {
    // ── Single-Partition Mode ─────────────────────────────────
    const canDoMmr = injectionDiversityEnabled &&
      eligible.length >= 2 &&
      allHaveEmbeddings(eligible);

    let selected: BudgetCandidate[];
    if (canDoMmr) {
      selected = mmrFill(eligible, remainingTokens, mmrLambda, null, subjectDampeningFactor);
    } else {
      selected = greedyFill(eligible, remainingTokens, subjectDampeningFactor, null);
    }

    const tokensUsed = selected.reduce((sum, e) => sum + e.estimated_tokens, 0);

    return {
      selected,
      phase_selected: [],
      general_selected: selected,
      tokens_used: tokensUsed,
      phase_tokens: 0,
      general_tokens: tokensUsed,
      rollover_tokens: 0,
    };
  }
}

/**
 * Standalone MMR application for external use (§6.5 Step 8).
 * Wraps mmrFill for API compatibility with the stub signature.
 */
export function applyMMR(
  candidates: BudgetCandidate[],
  seedEmbeddings: BudgetCandidate[],
  lambda: number,
  budget: number,
): BudgetCandidate[] {
  return mmrFill(candidates, budget, lambda, seedEmbeddings);
}
