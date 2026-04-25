/**
 * Tests for Module 6 — Activation Scoring (§6.11.2, §6.11.3)
 *
 * Covers:
 * - Scoring formula: trigger_weight × trigger + keyword_weight × fts5_rank_normalized + subject_bonus
 * - Effective activation: activation_score × effectiveConfidence × statusMultiplier
 * - FTS5 rank normalization
 * - Gating: awareness (via SQL), novelty (Phase 2), threshold (0.65)
 * - Subject activation bonus (+0.3)
 * - Subject-match alone CANNOT trigger in trigger mode (Decision 46)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  scoreActivation,
  applyGates,
  normalizeFtsRank,
  candidateHasUsableTriggers,
  getEffectiveWeights,
} from '../../src/activation/scoring.js';
import type { StimulusCandidate } from '../../src/activation/stimulus.js';
import type { SessionContext, EpistemicStatus } from '../../src/types.js';
import { effectiveConfidence, statusMultiplier } from '../../src/utils/scoring-helpers.js';
import {
  ACTIVATION_THRESHOLD,
  ACTIVATION_WEIGHTS_PHASE1,
  SUBJECT_ACTIVATION_BONUS,
} from '../../src/constants.js';

// ─── Test Helpers ───────────────────────────────────────────

function makeSessionContext(overrides?: Partial<SessionContext>): SessionContext {
  return {
    session_id: 'test-session-001',
    project_path: '/test/project',
    session_index: 25,
    session_injected: true,
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-03-12T09:00:00',
    recent_term_windows: new Map(),
    recentTurns: [],
    lastMessageFingerprint: null,
    last_critical_check_at: null,
    message_count: 5,
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<StimulusCandidate>): StimulusCandidate {
  return {
    id: 1,
    entry_id: 'test-entry-001',
    title: 'Test entry',
    type: 'observation',
    content: 'Test content for activation scoring.',
    compact_summary: null,
    triggers: '["test trigger"]',
    tags: '["test"]',
    section: 'observations',
    confidence: 0.85,
    epistemic_status: 'asserted' as EpistemicStatus,
    injection_priority: 'SEARCH_AVAILABLE',
    subject_type: null,
    subject_id: null,
    fts_rank: -5.0,
    trigger_match: 0.0,
    subject_match: false,
    cosine_similarity: 0.0,
    match_sources: ['keyword'],
    ...overrides,
  };
}

// ─── Test Suite ─────────────────────────────────────────────

let db: Database;
const ctx = makeSessionContext();

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
});

afterEach(() => {
  cleanupDb(db);
});

// ─── normalizeFtsRank ───────────────────────────────────────

describe('normalizeFtsRank', () => {
  test('normalizes negative BM25 scores to [0, 1] — strong match → high score (CP-035)', () => {
    // CP-035 Bug C fix: abs(r)/(1+abs(r)) — strong matches get HIGH scores
    // fts_rank = -8.50 → 8.50/(1+8.50) = 0.8947
    expect(normalizeFtsRank(-8.50)).toBeCloseTo(8.50 / 9.50, 4);
    // fts_rank = -3.20 → 3.20/(1+3.20) = 0.7619
    expect(normalizeFtsRank(-3.20)).toBeCloseTo(3.20 / 4.20, 4);
    // fts_rank = -6.80 → 6.80/(1+6.80) = 0.8718
    expect(normalizeFtsRank(-6.80)).toBeCloseTo(6.80 / 7.80, 4);
    // fts_rank = -2.10 → 2.10/(1+2.10) = 0.6774
    expect(normalizeFtsRank(-2.10)).toBeCloseTo(2.10 / 3.10, 4);
  });

  test('rank 0.0 normalizes to 0.0 (no match → zero score)', () => {
    expect(normalizeFtsRank(0.0)).toBe(0.0);
  });

  test('always returns value in [0, 1) for non-zero inputs', () => {
    expect(normalizeFtsRank(-100)).toBeGreaterThan(0);
    expect(normalizeFtsRank(-100)).toBeLessThan(1);
    expect(normalizeFtsRank(-0.01)).toBeGreaterThan(0);
    expect(normalizeFtsRank(-0.01)).toBeLessThan(1);
  });
});

// ─── scoreActivation ────────────────────────────────────────

describe('scoreActivation', () => {
  test('computes activation_score with Phase 1 weights', () => {
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 0.0,
      subject_match: false,
      match_sources: ['keyword'],
    });

    const scored = scoreActivation(candidate, ctx);

    // activation_score = 0.6 × 0.0 + 0.4 × (3.20/4.20) + 0.0 = 0.4 × 0.7619 = 0.3048
    const expectedKeyword = ACTIVATION_WEIGHTS_PHASE1.keyword * normalizeFtsRank(-3.20);
    expect(scored.activation_score).toBeCloseTo(expectedKeyword, 4);
  });

  test('trigger match contributes 0.6 weight', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      match_sources: ['keyword', 'trigger'],
    });

    const scored = scoreActivation(candidate, ctx);

    const expectedTrigger = ACTIVATION_WEIGHTS_PHASE1.trigger * 1.0;
    const expectedKeyword = ACTIVATION_WEIGHTS_PHASE1.keyword * normalizeFtsRank(-2.10);
    expect(scored.activation_score).toBeCloseTo(expectedTrigger + expectedKeyword, 4);
  });

  test('subject bonus adds +0.3', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      subject_match: true,
      match_sources: ['keyword', 'trigger', 'subject'],
    });

    const scored = scoreActivation(candidate, ctx);

    const expectedTrigger = ACTIVATION_WEIGHTS_PHASE1.trigger * 1.0;
    const expectedKeyword = ACTIVATION_WEIGHTS_PHASE1.keyword * normalizeFtsRank(-2.10);
    const expected = expectedTrigger + expectedKeyword + SUBJECT_ACTIVATION_BONUS;
    expect(scored.activation_score).toBeCloseTo(expected, 4);
  });

  test('effective_activation applies confidence and status multipliers', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      confidence: 0.92,
      epistemic_status: 'verified' as EpistemicStatus,
      match_sources: ['keyword', 'trigger'],
    });

    const scored = scoreActivation(candidate, ctx);

    const effConf = effectiveConfidence(0.92);
    const statusMult = statusMultiplier('verified');
    const expectedEffective = scored.activation_score * effConf * statusMult;
    expect(scored.effective_activation).toBeCloseTo(expectedEffective, 4);
  });

  test('hypothesis status reduces effective_activation', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      confidence: 0.86,
      epistemic_status: 'hypothesis' as EpistemicStatus,
      match_sources: ['keyword', 'trigger'],
    });

    const scored = scoreActivation(candidate, ctx);

    const effConf = effectiveConfidence(0.86);
    const statusMult = statusMultiplier('hypothesis'); // 0.75
    expect(scored.effective_activation).toBeCloseTo(
      scored.activation_score * effConf * statusMult, 4,
    );
    expect(statusMult).toBe(0.75);
  });

  test('subject-only candidate gets keyword_score = 0.0 (not from FTS5)', () => {
    const candidate = makeCandidate({
      fts_rank: 0.0,
      trigger_match: 0.0,
      subject_match: true,
      match_sources: ['subject'], // Subject-only, no keyword
    });

    const scored = scoreActivation(candidate, ctx);

    // §6.11.2: "keyword_contribution is 0.0" for subject-match-only candidates
    expect(scored.keyword_score).toBe(0.0);
    // activation_score = 0 + 0 + 0 + 0.3 (subject bonus)
    expect(scored.activation_score).toBeCloseTo(SUBJECT_ACTIVATION_BONUS, 4);
  });

  test('Decision 46: subject-match alone CANNOT cross 0.65 in trigger mode', () => {
    // Best case: subject-only with max confidence (0.975 effective) and verified status
    const candidate = makeCandidate({
      fts_rank: 0.0,
      trigger_match: 0.0,
      subject_match: true,
      confidence: 1.0, // Maximum possible
      epistemic_status: 'verified' as EpistemicStatus,
      match_sources: ['subject'],
    });

    const scored = scoreActivation(candidate, ctx);

    // activation_score = 0.3 (subject bonus only)
    // effective = 0.3 × effectiveConfidence(1.0) × 1.0
    // effectiveConfidence(1.0) = 0.95 × 1.0 + 0.025 = 0.975
    // effective = 0.3 × 0.975 = 0.2925
    expect(scored.effective_activation).toBeLessThan(ACTIVATION_THRESHOLD);
    expect(scored.effective_activation).toBeCloseTo(0.2925, 3);
  });

  test('walkthrough 4 — A2 scoring matches expected values', () => {
    // A2: triggers = ["motion to compel"], fts_rank = -3.20
    // "motion" in window but NOT "motion to compel" → trigger_match = 0.0
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 0.0,
      subject_match: false,
      confidence: 0.92,
      epistemic_status: 'asserted' as EpistemicStatus,
      match_sources: ['keyword'],
    });

    const scored = scoreActivation(candidate, ctx);

    // activation_score = 0.6 × 0.0 + 0.4 × 0.7619 = 0.3048 (CP-035 Bug C)
    expect(scored.activation_score).toBeCloseTo(0.3048, 3);
    // effective = 0.3048 × effectiveConfidence(0.92) × 1.0
    // effConf(0.92) = 0.95 × 0.92 + 0.025 = 0.899
    expect(scored.effective_activation).toBeCloseTo(0.3048 * effectiveConfidence(0.92), 3);
  });

  test('walkthrough 4 — A5 scoring matches expected values', () => {
    // A5: triggers = ["defendant"], fts_rank = -2.10, trigger_match = 1.0
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      subject_match: false,
      confidence: 0.85,
      epistemic_status: 'asserted' as EpistemicStatus,
      match_sources: ['keyword', 'trigger'],
    });

    const scored = scoreActivation(candidate, ctx);

    // activation_score = 0.6 × 1.0 + 0.4 × 0.6774 = 0.6 + 0.2710 = 0.8710 (CP-035 Bug C)
    expect(scored.activation_score).toBeCloseTo(0.8710, 3);
    // effective = 0.8710 × effectiveConfidence(0.85) × 1.0
    // effConf(0.85) = 0.95 × 0.85 + 0.025 = 0.8325
    const effAct = 0.8710 * effectiveConfidence(0.85);
    expect(scored.effective_activation).toBeCloseTo(effAct, 3);
    // From walkthrough (CP-035): 0.7251
    expect(scored.effective_activation).toBeCloseTo(0.7251, 3);
  });

  test('walkthrough 4 — A3 scoring matches expected values', () => {
    // A3: triggers = ["expert witness", "Dr. Smith"], fts_rank = -6.80
    // "expert witness" in window → trigger_match = 1.0
    const candidate = makeCandidate({
      fts_rank: -6.80,
      trigger_match: 1.0,
      subject_match: false,
      confidence: 0.78,
      epistemic_status: 'asserted' as EpistemicStatus,
      match_sources: ['keyword', 'trigger'],
    });

    const scored = scoreActivation(candidate, ctx);

    // activation_score = 0.6 × 1.0 + 0.4 × 0.8718 = 0.6 + 0.3487 = 0.9487 (CP-035 Bug C)
    expect(scored.activation_score).toBeCloseTo(0.9487, 3);
    // effective = 0.9487 × effectiveConfidence(0.78) × 1.0
    // effConf(0.78) = 0.95 × 0.78 + 0.025 = 0.766
    const effAct = 0.9487 * effectiveConfidence(0.78);
    expect(scored.effective_activation).toBeCloseTo(effAct, 3);
    // From walkthrough (CP-035): 0.7267
    expect(scored.effective_activation).toBeCloseTo(0.7267, 3);
  });
});

// ─── applyGates ─────────────────────────────────────────────

describe('applyGates', () => {
  test('threshold gate filters entries below 0.65', () => {
    const scored = [
      { ...scoreActivation(makeCandidate({
        trigger_match: 1.0, fts_rank: -2.10, confidence: 0.95,
        epistemic_status: 'verified' as EpistemicStatus,
        match_sources: ['keyword', 'trigger'],
      }), ctx) },
      { ...scoreActivation(makeCandidate({
        trigger_match: 0.0, fts_rank: -3.20, confidence: 0.50,
        epistemic_status: 'hypothesis' as EpistemicStatus,
        match_sources: ['keyword'],
      }), ctx) },
    ];

    const surviving = applyGates(db, scored, ctx);

    // First should pass (high trigger + high confidence)
    // Second should be filtered (low score + hypothesis)
    for (const s of surviving) {
      expect(s.effective_activation).toBeGreaterThanOrEqual(ACTIVATION_THRESHOLD);
    }
  });

  test('all entries below threshold returns empty', () => {
    const scored = [
      scoreActivation(makeCandidate({
        trigger_match: 0.0, fts_rank: -3.20, confidence: 0.50,
        epistemic_status: 'hypothesis' as EpistemicStatus,
        match_sources: ['keyword'],
      }), ctx),
    ];

    const surviving = applyGates(db, scored, ctx);
    expect(surviving.length).toBe(0);
  });

  test('empty input returns empty output', () => {
    expect(applyGates(db, [], ctx)).toEqual([]);
  });
});

// ─── candidateHasUsableTriggers (CP-035 Bug B) ─────────────

describe('candidateHasUsableTriggers', () => {
  test('returns false for null', () => {
    expect(candidateHasUsableTriggers(null)).toBe(false);
  });

  test('returns false for empty string', () => {
    expect(candidateHasUsableTriggers('')).toBe(false);
  });

  test('returns false for empty array JSON', () => {
    expect(candidateHasUsableTriggers('[]')).toBe(false);
  });

  test('returns false for "null" string', () => {
    expect(candidateHasUsableTriggers('null')).toBe(false);
  });

  test('returns false for array with only empty strings', () => {
    expect(candidateHasUsableTriggers('["", ""]')).toBe(false);
  });

  test('returns false for array with only non-string entries', () => {
    expect(candidateHasUsableTriggers('[1, 2, null]')).toBe(false);
  });

  test('returns true for array with valid trigger', () => {
    expect(candidateHasUsableTriggers('["deposition preparation"]')).toBe(true);
  });

  test('returns true if at least one valid string among empty/invalid entries', () => {
    expect(candidateHasUsableTriggers('["", "valid trigger", null]')).toBe(true);
  });

  test('returns false for invalid JSON', () => {
    expect(candidateHasUsableTriggers('not json')).toBe(false);
  });

  test('returns false for JSON object (not array)', () => {
    expect(candidateHasUsableTriggers('{"key": "value"}')).toBe(false);
  });
});

// ─── getEffectiveWeights (CP-035 Bug B) ─────────────────────

describe('getEffectiveWeights', () => {
  test('returns base weights unchanged when hasTriggers is true', () => {
    const base = { trigger: 0.3, keyword: 0.2, semantic: 0.5 };
    const result = getEffectiveWeights(base, true);
    expect(result).toEqual(base);
  });

  test('returns base weights unchanged when trigger weight is already 0', () => {
    const base = { trigger: 0.0, keyword: 0.4, semantic: 0.6 };
    const result = getEffectiveWeights(base, false);
    expect(result).toEqual(base);
  });

  test('redistributes trigger weight in hybrid mode when no triggers', () => {
    const base = { trigger: 0.3, keyword: 0.2, semantic: 0.5 };
    const result = getEffectiveWeights(base, false);
    expect(result.trigger).toBe(0);
    // keyword = 0.2 / (0.2 + 0.5) = 0.2 / 0.7 ≈ 0.2857
    expect(result.keyword).toBeCloseTo(0.2 / 0.7, 4);
    // semantic = 0.5 / (0.2 + 0.5) = 0.5 / 0.7 ≈ 0.7143
    expect(result.semantic).toBeCloseTo(0.5 / 0.7, 4);
    // Weights still sum to 1.0
    expect(result.trigger + result.keyword + result.semantic).toBeCloseTo(1.0, 4);
  });

  test('redistributes trigger weight in trigger mode when no triggers', () => {
    const base = { trigger: 0.6, keyword: 0.4, semantic: 0.0 };
    const result = getEffectiveWeights(base, false);
    expect(result.trigger).toBe(0);
    // keyword = 0.4 / (0.4 + 0.0) = 1.0
    expect(result.keyword).toBeCloseTo(1.0, 4);
    expect(result.semantic).toBeCloseTo(0.0, 4);
    // Weights sum to 1.0
    expect(result.trigger + result.keyword + result.semantic).toBeCloseTo(1.0, 4);
  });

  test('handles degenerate case where remaining weights sum to 0', () => {
    const base = { trigger: 1.0, keyword: 0.0, semantic: 0.0 };
    const result = getEffectiveWeights(base, false);
    // Degenerate: can't redistribute to zero remaining, returns base unchanged
    expect(result).toEqual(base);
  });
});

// ─── scoreActivation with triggerless entries (CP-035 Bug B) ─

describe('scoreActivation with triggerless entries', () => {
  test('triggerless entry in trigger mode redistributes to keyword-only', () => {
    const candidate = makeCandidate({
      triggers: null, // No triggers
      fts_rank: -3.20,
      trigger_match: 0.0,
      match_sources: ['keyword'],
    });

    const scored = scoreActivation(candidate, ctx, 'trigger');

    // With no triggers in trigger mode: weights {0.6, 0.4, 0.0} → {0, 1.0, 0.0}
    // activation_score = 0 + 1.0 × normalizeFtsRank(-3.20) + 0 = 0.7619
    expect(scored.activation_score).toBeCloseTo(normalizeFtsRank(-3.20), 4);
  });

  test('triggerless entry in hybrid mode redistributes proportionally', () => {
    const candidate = makeCandidate({
      triggers: '[]', // Empty triggers array
      fts_rank: -3.20,
      trigger_match: 0.0,
      cosine_similarity: 0.70,
      match_sources: ['keyword', 'semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    // Hybrid base: {0.3, 0.2, 0.5} → no triggers → {0, 0.2/0.7, 0.5/0.7}
    const effKeyword = (0.2 / 0.7) * normalizeFtsRank(-3.20);
    const effSemantic = (0.5 / 0.7) * 0.70;
    expect(scored.activation_score).toBeCloseTo(effKeyword + effSemantic, 4);
  });

  test('entry with valid triggers keeps original weights', () => {
    const candidate = makeCandidate({
      triggers: '["valid trigger"]',
      fts_rank: -3.20,
      trigger_match: 0.0,
      cosine_similarity: 0.0,
      match_sources: ['keyword'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    // Hybrid base weights preserved: {0.3, 0.2, 0.5}
    const expectedKeyword = 0.2 * normalizeFtsRank(-3.20);
    // trigger_match = 0, cosine = 0
    expect(scored.activation_score).toBeCloseTo(0.3 * 0.0 + expectedKeyword + 0.5 * 0.0, 4);
  });

  test('subject-only triggerless entry: weight redistribution does not change outcome', () => {
    // Decision 46: Subject-match alone still can't cross 0.65
    const candidate = makeCandidate({
      triggers: null,
      fts_rank: 0.0,
      trigger_match: 0.0,
      subject_match: true,
      confidence: 1.0,
      epistemic_status: 'verified' as EpistemicStatus,
      match_sources: ['subject'],
    });

    const scored = scoreActivation(candidate, ctx, 'trigger');

    // Even with trigger weight redistributed to keyword (1.0), keyword_score = 0.0
    // because match_sources doesn't include 'keyword'
    // activation_score = 0 + 0 + 0 + 0.3 = 0.3 (subject bonus only)
    expect(scored.activation_score).toBeCloseTo(SUBJECT_ACTIVATION_BONUS, 4);
    expect(scored.effective_activation).toBeLessThan(ACTIVATION_THRESHOLD);
  });
});
