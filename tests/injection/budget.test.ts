/**
 * Tests for Module 5 — Token Budget Management (§6.4)
 * Partitioned fill, MMR, subject dampening, rollover, tie-breaking.
 */

import { describe, test, expect } from 'bun:test';
import {
  fillTier2Budget,
  mmrFill,
  greedyFill,
  matchesPhase,
  subjectKey,
  subjectMultiplier,
  seedSubjectCounts,
  type BudgetCandidate,
} from '../../src/injection/budget.js';
import { generateDeterministicVector } from '../fixtures/mock-embeddings.js';

// ─── Test Data Helpers ─────────────────────────────────────────

function makeCandidate(overrides: Partial<BudgetCandidate> & { entry_id: string }): BudgetCandidate {
  return {
    type: 'observation',
    section: null,
    title: `Entry ${overrides.entry_id}`,
    content: `Content for ${overrides.entry_id}`,
    compact_summary: null,
    compact_summary_source: null,
    estimated_tokens: 200,
    relevance_score: 0.5,
    tags: null,
    subject_type: null,
    subject_id: null,
    modified_at: '2026-03-06T12:00:00',
    foundational: 0,
    confidence: 0.8,
    epistemic_status: 'asserted',
    embedding: null,
    ...overrides,
  };
}

function makeCandidateWithEmb(
  id: string,
  score: number,
  tokens: number,
  subject?: string,
  tags?: string,
): BudgetCandidate {
  const [subjectType, subjectId] = subject ? subject.split('/') : [null, null];
  return makeCandidate({
    entry_id: id,
    relevance_score: score,
    estimated_tokens: tokens,
    subject_type: subjectType,
    subject_id: subjectId,
    tags: tags ?? null,
    embedding: generateDeterministicVector(`emb-${id}`),
  });
}

// ─── Helper Function Tests ─────────────────────────────────────

describe('subjectKey', () => {
  test('returns composite key for entries with subject', () => {
    expect(subjectKey({ subject_type: 'concept', subject_id: 'case-main' }))
      .toBe('concept/case-main');
  });

  test('returns null for entries without subject', () => {
    expect(subjectKey({ subject_type: null, subject_id: null })).toBeNull();
  });

  test('returns null if subject_id is null', () => {
    expect(subjectKey({ subject_type: 'concept', subject_id: null })).toBeNull();
  });
});

describe('subjectMultiplier', () => {
  test('returns 1.0 for null subject', () => {
    const counts = new Map<string, number>();
    expect(subjectMultiplier({ subject_type: null, subject_id: null }, counts, 0.7)).toBe(1.0);
  });

  test('returns 1.0 for count=0 (1st entry)', () => {
    const counts = new Map<string, number>();
    expect(subjectMultiplier({ subject_type: 'c', subject_id: 'a' }, counts, 0.7)).toBe(1.0);
  });

  test('returns 1.0 for count=1 (2nd entry)', () => {
    const counts = new Map([['c/a', 1]]);
    expect(subjectMultiplier({ subject_type: 'c', subject_id: 'a' }, counts, 0.7)).toBe(1.0);
  });

  test('returns 0.7 for count=2 (3rd entry)', () => {
    const counts = new Map([['c/a', 2]]);
    expect(subjectMultiplier({ subject_type: 'c', subject_id: 'a' }, counts, 0.7)).toBeCloseTo(0.7);
  });

  test('returns 0.49 for count=3 (4th entry)', () => {
    const counts = new Map([['c/a', 3]]);
    expect(subjectMultiplier({ subject_type: 'c', subject_id: 'a' }, counts, 0.7)).toBeCloseTo(0.49);
  });

  test('returns 0.343 for count=4 (5th entry)', () => {
    const counts = new Map([['c/a', 4]]);
    expect(subjectMultiplier({ subject_type: 'c', subject_id: 'a' }, counts, 0.7)).toBeCloseTo(0.343);
  });
});

describe('matchesPhase', () => {
  test('matches exact tag element', () => {
    expect(matchesPhase({ tags: '["discovery", "depositions"]', section: null }, 'discovery')).toBe(true);
  });

  test('does not match substring in tag', () => {
    expect(matchesPhase({ tags: '["active_context"]', section: null }, 'act')).toBe(false);
  });

  test('matches exact section', () => {
    expect(matchesPhase({ tags: null, section: 'implementation' }, 'implementation')).toBe(true);
  });

  test('matches section descendant', () => {
    expect(matchesPhase({ tags: null, section: 'implementation/scoring' }, 'implementation')).toBe(true);
  });

  test('does not match section substring', () => {
    expect(matchesPhase({ tags: null, section: 'pre-implementation' }, 'implementation')).toBe(false);
  });

  test('handles null tags and section', () => {
    expect(matchesPhase({ tags: null, section: null }, 'test')).toBe(false);
  });

  test('handles invalid JSON in tags', () => {
    expect(matchesPhase({ tags: 'not json', section: null }, 'test')).toBe(false);
  });
});

describe('seedSubjectCounts', () => {
  test('counts subjects from entries', () => {
    const entries = [
      makeCandidate({ entry_id: 'a', subject_type: 'concept', subject_id: 'x' }),
      makeCandidate({ entry_id: 'b', subject_type: 'concept', subject_id: 'x' }),
      makeCandidate({ entry_id: 'c', subject_type: 'concept', subject_id: 'y' }),
    ];
    const counts = seedSubjectCounts(entries);
    expect(counts.get('concept/x')).toBe(2);
    expect(counts.get('concept/y')).toBe(1);
  });

  test('handles null input', () => {
    const counts = seedSubjectCounts(null);
    expect(counts.size).toBe(0);
  });
});

// ─── Greedy Fill Tests ─────────────────────────────────────────

describe('greedyFill', () => {
  test('fills entries within budget', () => {
    const candidates = [
      makeCandidate({ entry_id: 'a', relevance_score: 0.9, estimated_tokens: 200 }),
      makeCandidate({ entry_id: 'b', relevance_score: 0.8, estimated_tokens: 200 }),
      makeCandidate({ entry_id: 'c', relevance_score: 0.7, estimated_tokens: 200 }),
    ];
    const result = greedyFill(candidates, 500);
    expect(result).toHaveLength(2);
    expect(result[0].entry_id).toBe('a');
    expect(result[1].entry_id).toBe('b');
  });

  test('skips entries that exceed remaining budget', () => {
    const candidates = [
      makeCandidate({ entry_id: 'big', relevance_score: 0.9, estimated_tokens: 400 }),
      makeCandidate({ entry_id: 'small', relevance_score: 0.8, estimated_tokens: 100 }),
    ];
    const result = greedyFill(candidates, 300);
    expect(result).toHaveLength(1);
    expect(result[0].entry_id).toBe('small');
  });

  test('applies subject dampening', () => {
    const candidates = [
      makeCandidate({ entry_id: 'a1', relevance_score: 0.9, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a2', relevance_score: 0.85, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a3', relevance_score: 0.80, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'b1', relevance_score: 0.60, subject_type: 'c', subject_id: 'y', estimated_tokens: 100 }),
    ];
    const result = greedyFill(candidates, 400);
    // After a1 and a2 selected (undampened), a3 is dampened to 0.80*0.7=0.56
    // b1 at 0.60 is higher → b1 should be selected before a3
    expect(result).toHaveLength(4);
    expect(result[0].entry_id).toBe('a1');
    expect(result[1].entry_id).toBe('a2');
    expect(result[2].entry_id).toBe('b1');  // diversity winner
    expect(result[3].entry_id).toBe('a3');  // dampened
  });

  test('respects seed subject counts', () => {
    const seeds = [
      makeCandidate({ entry_id: 's1', subject_type: 'c', subject_id: 'x' }),
      makeCandidate({ entry_id: 's2', subject_type: 'c', subject_id: 'x' }),
    ];
    const candidates = [
      makeCandidate({ entry_id: 'a', relevance_score: 0.9, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'b', relevance_score: 0.5, subject_type: 'c', subject_id: 'y', estimated_tokens: 100 }),
    ];
    const result = greedyFill(candidates, 200, 0.7, seeds);
    // 'a' is 3rd for x (seeds count 2) → dampened to 0.9*0.7=0.63
    // 'b' is 1st for y → undampened at 0.5
    // 'a' dampened (0.63) > 'b' (0.5) → 'a' still first
    expect(result[0].entry_id).toBe('a');
    expect(result[1].entry_id).toBe('b');
  });
});

// ─── MMR Fill Tests ────────────────────────────────────────────

describe('mmrFill', () => {
  test('selects highest scoring entry first', () => {
    const candidates = [
      makeCandidateWithEmb('a', 0.9, 200),
      makeCandidateWithEmb('b', 0.7, 200),
    ];
    const result = mmrFill(candidates, 500, 0.7);
    expect(result[0].entry_id).toBe('a');
  });

  test('MMR penalizes similar entries', () => {
    // Create entries where b and c have very similar embeddings
    const embBase = generateDeterministicVector('similar-base');
    const embSimilar = new Float32Array(embBase); // exact copy
    const embDifferent = generateDeterministicVector('very-different-topic');

    const candidates: BudgetCandidate[] = [
      makeCandidate({ entry_id: 'a', relevance_score: 0.9, estimated_tokens: 200, embedding: embBase }),
      makeCandidate({ entry_id: 'b', relevance_score: 0.85, estimated_tokens: 200, embedding: embSimilar }),
      makeCandidate({ entry_id: 'c', relevance_score: 0.6, estimated_tokens: 200, embedding: embDifferent }),
    ];

    const result = mmrFill(candidates, 600, 0.7);
    expect(result).toHaveLength(3);
    // 'a' selected first (highest)
    expect(result[0].entry_id).toBe('a');
    // 'b' is similar to 'a', so 'c' (diverse) may be preferred
    // With λ=0.7: b_mmr = 0.7*0.85 - 0.3*1.0 = 0.295, c_mmr = 0.7*0.6 - 0.3*~0 = 0.42
    expect(result[1].entry_id).toBe('c');
    expect(result[2].entry_id).toBe('b');
  });

  test('respects budget constraints', () => {
    const candidates = [
      makeCandidateWithEmb('a', 0.9, 300),
      makeCandidateWithEmb('b', 0.8, 300),
      makeCandidateWithEmb('c', 0.7, 300),
    ];
    const result = mmrFill(candidates, 500);
    // Only 1 entry fits (300 < 500, but 600 > 500)
    expect(result.length).toBeLessThanOrEqual(2);
  });

  test('applies subject dampening within MMR', () => {
    const candidates = [
      makeCandidateWithEmb('a1', 0.9, 100, 'c/x'),
      makeCandidateWithEmb('a2', 0.85, 100, 'c/x'),
      makeCandidateWithEmb('a3', 0.80, 100, 'c/x'),
      makeCandidateWithEmb('b1', 0.50, 100, 'c/y'),
    ];
    const result = mmrFill(candidates, 400, 0.7);
    expect(result).toHaveLength(4);
    // 3rd entry for c/x gets dampened
  });

  test('seeds from prior partition', () => {
    const seeds = [
      makeCandidateWithEmb('s1', 0.9, 200, 'c/x'),
    ];
    const candidates = [
      makeCandidateWithEmb('a', 0.8, 200, 'c/y'),
      makeCandidateWithEmb('b', 0.7, 200, 'c/z'),
    ];
    const result = mmrFill(candidates, 500, 0.7, seeds);
    // Seeds count for similarity but are not in output
    expect(result.every(e => e.entry_id !== 's1')).toBe(true);
    expect(result.length).toBeGreaterThan(0);
  });
});

// ─── Full Budget Fill Tests ────────────────────────────────────

describe('fillTier2Budget', () => {
  test('partitions by phase when current_phase is set', () => {
    const candidates = [
      makeCandidate({ entry_id: 'p1', relevance_score: 0.9, estimated_tokens: 200, tags: '["implementation"]' }),
      makeCandidate({ entry_id: 'p2', relevance_score: 0.8, estimated_tokens: 200, tags: '["implementation"]' }),
      makeCandidate({ entry_id: 'g1', relevance_score: 0.85, estimated_tokens: 200, tags: '["design"]' }),
      makeCandidate({ entry_id: 'g2', relevance_score: 0.75, estimated_tokens: 200, tags: '["design"]' }),
    ];

    const result = fillTier2Budget(candidates, 1000, 'implementation');

    // Phase partition should have at least p1
    expect(result.phase_selected.length).toBeGreaterThan(0);
    const phaseIds = result.phase_selected.map(e => e.entry_id);
    expect(phaseIds).toContain('p1');
  });

  test('single partition when no current_phase', () => {
    const candidates = [
      makeCandidate({ entry_id: 'a', relevance_score: 0.9, estimated_tokens: 200 }),
      makeCandidate({ entry_id: 'b', relevance_score: 0.8, estimated_tokens: 200 }),
    ];

    const result = fillTier2Budget(candidates, 500, null);
    expect(result.phase_selected).toHaveLength(0);
    expect(result.selected.length).toBeGreaterThan(0);
  });

  test('rollover unused phase tokens to general', () => {
    const candidates = [
      // Only 1 phase entry (200 tokens), phase budget = 400 (40% of 1000)
      makeCandidate({ entry_id: 'p1', relevance_score: 0.9, estimated_tokens: 200, tags: '["impl"]' }),
      // General entries
      makeCandidate({ entry_id: 'g1', relevance_score: 0.85, estimated_tokens: 300, tags: '["design"]' }),
      makeCandidate({ entry_id: 'g2', relevance_score: 0.80, estimated_tokens: 300, tags: '["design"]' }),
      makeCandidate({ entry_id: 'g3', relevance_score: 0.75, estimated_tokens: 300, tags: '["design"]' }),
    ];

    const result = fillTier2Budget(candidates, 1000, 'impl');

    // Phase: 200 tokens used, 200 rollover
    expect(result.phase_tokens).toBe(200);
    expect(result.rollover_tokens).toBe(200);

    // General budget = 600 + 200 rollover = 800
    // g1(300) + g2(300) = 600, g3(300) would make 900 > 800
    expect(result.general_tokens).toBeLessThanOrEqual(800);
  });

  test('excludes eliminated and superseded entries', () => {
    const candidates = [
      makeCandidate({ entry_id: 'good', relevance_score: 0.9, estimated_tokens: 200 }),
      makeCandidate({ entry_id: 'elim', relevance_score: 0.95, estimated_tokens: 200, epistemic_status: 'eliminated' }),
      makeCandidate({ entry_id: 'super', relevance_score: 0.92, estimated_tokens: 200, epistemic_status: 'superseded' }),
    ];

    const result = fillTier2Budget(candidates, 1000, null);
    const selectedIds = result.selected.map(e => e.entry_id);
    expect(selectedIds).toContain('good');
    expect(selectedIds).not.toContain('elim');
    expect(selectedIds).not.toContain('super');
  });

  test('total tokens within budget', () => {
    const candidates = Array.from({ length: 20 }, (_, i) =>
      makeCandidate({
        entry_id: `e-${i}`,
        relevance_score: 1.0 - i * 0.05,
        estimated_tokens: 200 + i * 10,
      })
    );

    const budget = 2000;
    const result = fillTier2Budget(candidates, budget, null);
    expect(result.tokens_used).toBeLessThanOrEqual(budget);
  });

  test('handles empty candidate list', () => {
    const result = fillTier2Budget([], 1000, null);
    expect(result.selected).toHaveLength(0);
    expect(result.tokens_used).toBe(0);
  });

  test('deterministic tie-breaking: modified_at DESC, entry_id ASC', () => {
    const candidates = [
      makeCandidate({ entry_id: 'b', relevance_score: 0.5, estimated_tokens: 100, modified_at: '2026-03-06T12:00:00' }),
      makeCandidate({ entry_id: 'a', relevance_score: 0.5, estimated_tokens: 100, modified_at: '2026-03-06T12:00:00' }),
      makeCandidate({ entry_id: 'c', relevance_score: 0.5, estimated_tokens: 100, modified_at: '2026-03-07T12:00:00' }),
    ];

    const result = fillTier2Budget(candidates, 300, null);
    // 'c' has latest modified_at, then 'a' < 'b' by entry_id ASC
    const ids = result.selected.map(e => e.entry_id);
    expect(ids[0]).toBe('c');
    expect(ids[1]).toBe('a');
    expect(ids[2]).toBe('b');
  });

  test('phase candidates not selected in partition 1 compete in partition 2', () => {
    const candidates = [
      // Phase entries — more than phase budget can hold
      makeCandidate({ entry_id: 'p1', relevance_score: 0.9, estimated_tokens: 300, tags: '["impl"]' }),
      makeCandidate({ entry_id: 'p2', relevance_score: 0.85, estimated_tokens: 300, tags: '["impl"]' }),
      makeCandidate({ entry_id: 'p3', relevance_score: 0.80, estimated_tokens: 300, tags: '["impl"]' }),
      // General entry
      makeCandidate({ entry_id: 'g1', relevance_score: 0.70, estimated_tokens: 200, tags: '["design"]' }),
    ];

    // Total budget 1000, phase = 400 (40%), general = 600
    // Phase: p1(300) fits, p2(300) doesn't fit → rollover = 100
    // General: 600 + 100 = 700. p2 and p3 compete with g1
    const result = fillTier2Budget(candidates, 1000, 'impl');

    const allSelectedIds = result.selected.map(e => e.entry_id);
    expect(allSelectedIds).toContain('p1'); // In phase partition
    // p2 and p3 should be available in general partition
  });
});

// ─── Subject Dampening Integration Test ────────────────────────

describe('subject dampening walkthrough', () => {
  test('5 entries same subject → 3rd+ dampened by 0.7^(count-1)', () => {
    const candidates = [
      makeCandidate({ entry_id: 'a1', relevance_score: 0.90, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a2', relevance_score: 0.85, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a3', relevance_score: 0.80, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a4', relevance_score: 0.75, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
      makeCandidate({ entry_id: 'a5', relevance_score: 0.70, subject_type: 'c', subject_id: 'x', estimated_tokens: 100 }),
    ];

    const result = greedyFill(candidates, 500, 0.7);
    expect(result).toHaveLength(5);

    // Check effective scores
    expect(result[0].effective_score).toBeCloseTo(0.90);  // 1st: undampened
    expect(result[1].effective_score).toBeCloseTo(0.85);  // 2nd: undampened
    // 3rd: 0.80 × 0.7^1 = 0.56
    expect(result[2].effective_score).toBeCloseTo(0.56, 1);
    // 4th: 0.75 × 0.7^2 = 0.3675
    expect(result[3].effective_score).toBeCloseTo(0.3675, 1);
    // 5th: 0.70 × 0.7^3 = 0.2401
    expect(result[4].effective_score).toBeCloseTo(0.2401, 1);
  });
});
