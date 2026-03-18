/**
 * Tests for CP-016 — Mode-Based Activation Scoring
 *
 * Covers:
 * - Weight profiles by mode (trigger/hybrid/semantic)
 * - Semantic component (cosine_similarity) in hybrid/semantic modes
 * - Backward compatibility with trigger mode
 * - getWeightProfile
 */

import { describe, test, expect } from 'bun:test';
import { scoreActivation, getWeightProfile, normalizeFtsRank } from '../../src/activation/scoring.js';
import type { StimulusCandidate } from '../../src/activation/stimulus.js';
import type { SessionContext, EpistemicStatus } from '../../src/types.js';
import { effectiveConfidence, statusMultiplier } from '../../src/utils/scoring-helpers.js';
import {
  ACTIVATION_WEIGHT_PROFILES,
  SUBJECT_ACTIVATION_BONUS,
} from '../../src/constants.js';

// ─── Test Helpers ───────────────────────────────────────────

function makeSessionContext(): SessionContext {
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
  };
}

function makeCandidate(overrides?: Partial<StimulusCandidate>): StimulusCandidate {
  return {
    id: 1,
    entry_id: 'test-entry-001',
    title: 'Test entry',
    type: 'observation',
    content: 'Test content.',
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

const ctx = makeSessionContext();

// ─── getWeightProfile ───────────────────────────────────────

describe('getWeightProfile', () => {
  test('trigger mode: trigger=0.6, keyword=0.4, semantic=0.0', () => {
    const w = getWeightProfile('trigger');
    expect(w.trigger).toBe(0.6);
    expect(w.keyword).toBe(0.4);
    expect(w.semantic).toBe(0.0);
  });

  test('hybrid mode: trigger=0.3, keyword=0.2, semantic=0.5', () => {
    const w = getWeightProfile('hybrid');
    expect(w.trigger).toBe(0.3);
    expect(w.keyword).toBe(0.2);
    expect(w.semantic).toBe(0.5);
  });

  test('semantic mode: trigger=0.3, keyword=0.2, semantic=0.5', () => {
    const w = getWeightProfile('semantic');
    expect(w.trigger).toBe(0.3);
    expect(w.keyword).toBe(0.2);
    expect(w.semantic).toBe(0.5);
  });

  test('disabled mode: falls back to trigger weights', () => {
    const w = getWeightProfile('disabled');
    expect(w.trigger).toBe(0.6);
    expect(w.keyword).toBe(0.4);
    expect(w.semantic).toBe(0.0);
  });
});

// ─── scoreActivation with modes ─────────────────────────────

describe('scoreActivation (mode-based)', () => {
  test('trigger mode: semantic component = 0 even with cosine_similarity', () => {
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 1.0,
      cosine_similarity: 0.85,
      match_sources: ['keyword', 'trigger', 'semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'trigger');

    // In trigger mode, semantic weight = 0.0, so cosine_similarity is ignored
    const expectedTrigger = 0.6 * 1.0;
    const expectedKeyword = 0.4 * normalizeFtsRank(-3.20);
    const expectedSemantic = 0.0 * 0.85; // 0.0
    expect(scored.activation_score).toBeCloseTo(expectedTrigger + expectedKeyword + expectedSemantic, 4);
  });

  test('hybrid mode: semantic component contributes to score', () => {
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 1.0,
      cosine_similarity: 0.70,
      match_sources: ['keyword', 'trigger', 'semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    const expectedTrigger = 0.3 * 1.0;
    const expectedKeyword = 0.2 * normalizeFtsRank(-3.20);
    const expectedSemantic = 0.5 * 0.70;
    const expected = expectedTrigger + expectedKeyword + expectedSemantic;
    expect(scored.activation_score).toBeCloseTo(expected, 4);
  });

  test('semantic mode: same weights as hybrid', () => {
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 0.0,
      cosine_similarity: 0.85,
      match_sources: ['keyword', 'semantic'],
    });

    const scoredHybrid = scoreActivation(candidate, ctx, 'hybrid');
    const scoredSemantic = scoreActivation(candidate, ctx, 'semantic');

    expect(scoredHybrid.activation_score).toBeCloseTo(scoredSemantic.activation_score, 4);
  });

  test('hybrid mode with only semantic match (no FTS5)', () => {
    // Semantic-only candidate: from vec0 path, no FTS5 match
    // Fix: keyword_contribution = 0.0 when match_sources does NOT contain 'keyword'
    // (prevents phantom boost from fts_rank=0.0 normalizing to 1.0)
    const candidate = makeCandidate({
      fts_rank: 0.0,
      trigger_match: 0.0,
      subject_match: false,
      cosine_similarity: 0.75,
      match_sources: ['semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    const expectedKeyword = 0.0; // No keyword source → no keyword contribution
    const expectedSemantic = 0.5 * 0.75; // 0.375
    expect(scored.activation_score).toBeCloseTo(expectedKeyword + expectedSemantic, 4);
    expect(scored.keyword_score).toBe(0.0);
  });

  test('backward compatibility: default mode is trigger', () => {
    const candidate = makeCandidate({
      fts_rank: -3.20,
      trigger_match: 1.0,
      cosine_similarity: 0.0,
      match_sources: ['keyword', 'trigger'],
    });

    // Call without mode (default)
    const scored = scoreActivation(candidate, ctx);
    const expectedTrigger = 0.6 * 1.0;
    const expectedKeyword = 0.4 * normalizeFtsRank(-3.20);
    expect(scored.activation_score).toBeCloseTo(expectedTrigger + expectedKeyword, 4);
  });

  test('subject bonus + semantic in hybrid mode', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      subject_match: true,
      cosine_similarity: 0.60,
      match_sources: ['keyword', 'trigger', 'subject', 'semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    const expectedTrigger = 0.3 * 1.0;
    const expectedKeyword = 0.2 * normalizeFtsRank(-2.10);
    const expectedSemantic = 0.5 * 0.60;
    const expected = expectedTrigger + expectedKeyword + expectedSemantic + SUBJECT_ACTIVATION_BONUS;
    expect(scored.activation_score).toBeCloseTo(expected, 4);
  });

  test('effective_activation applies confidence and status multipliers in all modes', () => {
    const candidate = makeCandidate({
      fts_rank: -2.10,
      trigger_match: 1.0,
      cosine_similarity: 0.70,
      confidence: 0.92,
      epistemic_status: 'verified' as EpistemicStatus,
      match_sources: ['keyword', 'trigger', 'semantic'],
    });

    const scored = scoreActivation(candidate, ctx, 'hybrid');

    const effConf = effectiveConfidence(0.92);
    const statusMult = statusMultiplier('verified');
    expect(scored.effective_activation).toBeCloseTo(scored.activation_score * effConf * statusMult, 4);
  });
});
