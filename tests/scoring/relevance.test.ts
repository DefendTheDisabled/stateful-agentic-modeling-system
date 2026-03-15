/**
 * Tests for Module 3 — Relevance Scoring (§6.2)
 *
 * Tests each formula against known values from the 13-entry golden dataset
 * (numerical-walkthrough-fixtures.md, Walkthrough 1).
 */
import { describe, test, expect } from 'bun:test';

import {
  computeRawBaseScore,
  computeContentGate,
  computeSubjectHalo,
  computePhaseBoost,
  computeBaseScore,
  computeImportanceScore,
  effectiveConfidence,
  computeStatusMultiplier,
} from '../../src/scoring/relevance.js';

import { GOLDEN_ENTRIES, EXPECTED_INJECTION_RANKING, SUBJECT_GROUPS } from '../fixtures/sample-entries.js';
import { computeStability, computeRetrievalStrength, computeHybridDecay } from '../../src/scoring/accessibility.js';

// Tolerance for floating point comparisons
const TOL = 0.002; // walkthrough values have 4 decimal places

// ────────────────────────────────────────────────────────────────
// Golden dataset scenario
// ────────────────────────────────────────────────────────────────
const CURRENT_SESSION_INDEX = 25;
const CURRENT_PHASE = 'discovery';

/**
 * Compute all scoring pipeline values for a golden entry.
 * Follows Steps A-H of Walkthrough 1.
 */
function computeFullPipeline(entry: typeof GOLDEN_ENTRIES[0], allEntries: typeof GOLDEN_ENTRIES) {
  // Step A: Stability
  const stability = computeStability(entry.access_utility_sum, entry.avg_session_gap);

  // Step B: Retrieval Strength
  const effectiveDistance = computeHybridDecay(
    CURRENT_SESSION_INDEX,
    entry.last_useful_accessed_session_index,
    entry.created_session_index,
    entry.days_since_useful_access,
    // For entries without useful access, use 0.3 days as creation distance
    entry.days_since_useful_access == null
      ? (entry.entry_id === 'test-entry-008' ? 0.3 : 0) // entry 8 uses 0.3 days since creation
      : 0,
  );
  const entryRS = computeRetrievalStrength(effectiveDistance, stability);

  // Step C: Subject Halo
  const subjectKey = `${entry.subject_type}/${entry.subject_id}`;
  const subjectGroup = Object.entries(SUBJECT_GROUPS).find(([key]) => key === subjectKey);
  let blendedRS: number;
  if (subjectGroup) {
    const [, group] = subjectGroup;
    // Compute max RS for this subject group
    const groupEntries = allEntries.filter(e =>
      `${e.subject_type}/${e.subject_id}` === subjectKey
    );
    // For the golden dataset, we use the fixture's max_rs values
    blendedRS = computeSubjectHalo(entryRS, group.max_rs, group.entry_count);
  } else {
    blendedRS = entryRS;
  }

  // Step D: Normalized components
  const normStorage = Math.min(entry.storage_strength / 5.0, 1.0);
  const normAccess = Math.min(entry.access_utility_sum / 10.0, 1.0);
  const normDerived = Math.min(entry.times_derived / 5.0, 1.0);

  // Step E: Raw base score
  const rawBase = computeRawBaseScore(blendedRS, normStorage, normAccess, normDerived);

  // Step F: Content gate
  const contentGate = computeContentGate(entry.cosine_to_prompt, entry.foundational === 1);

  // Step G: Effective confidence, status multiplier, phase boost
  const tags = JSON.parse(entry.tags) as string[];
  const effConf = effectiveConfidence(entry.confidence);
  const statusMult = computeStatusMultiplier(entry.epistemic_status as any);
  const phaseBoost = computePhaseBoost(tags, entry.section, CURRENT_PHASE);

  // Step H: Final scores
  const baseScore = computeBaseScore(rawBase, contentGate, effConf, statusMult, phaseBoost);
  const importanceScore = computeImportanceScore(rawBase, phaseBoost);

  return {
    stability, entryRS, blendedRS,
    normStorage, normAccess, normDerived,
    rawBase, contentGate, effConf, statusMult, phaseBoost,
    baseScore, importanceScore,
  };
}

// ────────────────────────────────────────────────────────────────
// computeRawBaseScore
// ────────────────────────────────────────────────────────────────
describe('computeRawBaseScore', () => {
  test('weighted sum with standard weights', () => {
    // Entry 1: 0.40×0.9577 + 0.20×0.84 + 0.25×0.92 + 0.15×0.40
    const result = computeRawBaseScore(0.9577, 0.84, 0.92, 0.40);
    expect(result).toBeCloseTo(0.8411, 2);
  });

  test('all zeros → 0', () => {
    expect(computeRawBaseScore(0, 0, 0, 0)).toBe(0);
  });

  test('all ones → sum of weights (1.0)', () => {
    const result = computeRawBaseScore(1, 1, 1, 1);
    expect(result).toBeCloseTo(1.0, 4);
  });

  test('single component isolation', () => {
    expect(computeRawBaseScore(1, 0, 0, 0)).toBeCloseTo(0.40, 4);
    expect(computeRawBaseScore(0, 1, 0, 0)).toBeCloseTo(0.20, 4);
    expect(computeRawBaseScore(0, 0, 1, 0)).toBeCloseTo(0.25, 4);
    expect(computeRawBaseScore(0, 0, 0, 1)).toBeCloseTo(0.15, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// computeContentGate (sigmoid)
// ────────────────────────────────────────────────────────────────
describe('computeContentGate', () => {
  test('high cosine → near 1.0', () => {
    const gate = computeContentGate(0.93, false);
    expect(gate).toBeCloseTo(0.999, 2);
  });

  test('cosine at center (0.35) → ~0.50', () => {
    const gate = computeContentGate(0.35, false);
    expect(gate).toBeCloseTo(0.50, 2);
  });

  test('low cosine, non-foundational → floor 0.10', () => {
    const gate = computeContentGate(0.03, false);
    expect(gate).toBeCloseTo(0.10, 2);
  });

  test('low cosine, foundational → floor 0.40', () => {
    // Entry 4: cosine 0.28, foundational=true → sigmoid ~0.3015, floor 0.40
    const gate = computeContentGate(0.28, true);
    expect(gate).toBeCloseTo(0.40, 2);
  });

  test('golden dataset entry 2: cosine 0.61, foundational=true', () => {
    const gate = computeContentGate(0.61, true);
    expect(gate).toBeCloseTo(0.9578, 2);
  });

  test('golden dataset entry 7: cosine 0.06, non-foundational → floor', () => {
    const gate = computeContentGate(0.06, false);
    expect(gate).toBeCloseTo(0.10, 2);
  });

  test('golden dataset entry 10: cosine 0.46, foundational=true', () => {
    const gate = computeContentGate(0.46, true);
    expect(gate).toBeCloseTo(0.7892, 2);
  });

  test('cosine 0.88 → ~0.9983', () => {
    const gate = computeContentGate(0.88, false);
    expect(gate).toBeCloseTo(0.9983, 2);
  });

  test('cosine 0.15, non-foundational → floor 0.10', () => {
    const gate = computeContentGate(0.15, false);
    expect(gate).toBeCloseTo(0.10, 2);
  });
});

// ────────────────────────────────────────────────────────────────
// computeSubjectHalo
// ────────────────────────────────────────────────────────────────
describe('computeSubjectHalo', () => {
  test('dampened β=0.15 for 9 entries (case-main)', () => {
    // Entry 1: RS=0.9502, maxSubjectRS=1.0000, count=9
    const blended = computeSubjectHalo(0.9502, 1.0000, 9);
    expect(blended).toBeCloseTo(0.9577, 3);
  });

  test('dampened entry with RS floor (entry 7)', () => {
    // Entry 7: RS=0.0500, maxSubjectRS=1.0000, count=9
    const blended = computeSubjectHalo(0.0500, 1.0000, 9);
    expect(blended).toBeCloseTo(0.1925, 3);
  });

  test('standard β=0.30 for single entry (opposing-counsel-blake)', () => {
    // Entry 3: RS=0.8718, maxSubjectRS=0.8718, count=1
    const blended = computeSubjectHalo(0.8718, 0.8718, 1);
    expect(blended).toBeCloseTo(0.8718, 3);
  });

  test('dampening threshold boundary: count=6 → standard β=0.30', () => {
    const blended = computeSubjectHalo(0.5, 1.0, 6);
    expect(blended).toBeCloseTo(0.70 * 0.5 + 0.30 * 1.0, 4); // 0.65
  });

  test('dampening threshold boundary: count=7 → dampened β=0.15', () => {
    const blended = computeSubjectHalo(0.5, 1.0, 7);
    expect(blended).toBeCloseTo(0.85 * 0.5 + 0.15 * 1.0, 4); // 0.575
  });

  test('self-blending (sole entry) is identity', () => {
    const blended = computeSubjectHalo(0.8736, 0.8736, 1);
    expect(blended).toBeCloseTo(0.8736, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// computePhaseBoost
// ────────────────────────────────────────────────────────────────
describe('computePhaseBoost', () => {
  test('tag match → 1.3', () => {
    const boost = computePhaseBoost(['discovery', 'depositions'], 'observations', 'discovery');
    expect(boost).toBe(1.3);
  });

  test('no match → 1.0', () => {
    const boost = computePhaseBoost(['strategy', 'motion-practice'], 'decisions', 'discovery');
    expect(boost).toBe(1.0);
  });

  test('section exact match → 1.3', () => {
    const boost = computePhaseBoost([], 'discovery', 'discovery');
    expect(boost).toBe(1.3);
  });

  test('section descendant match → 1.3', () => {
    const boost = computePhaseBoost([], 'discovery/depositions', 'discovery');
    expect(boost).toBe(1.3);
  });

  test('null currentPhase → 1.0', () => {
    const boost = computePhaseBoost(['discovery'], 'observations', null);
    expect(boost).toBe(1.0);
  });

  test('empty currentPhase → 1.0', () => {
    const boost = computePhaseBoost(['discovery'], 'observations', '');
    expect(boost).toBe(1.0);
  });

  test('null tags → check section only', () => {
    const boost = computePhaseBoost(null, 'discovery', 'discovery');
    expect(boost).toBe(1.3);
  });

  test('substring match must NOT trigger (exact element only)', () => {
    // "disc" should NOT match "discovery" in tags
    const boost = computePhaseBoost(['discovery'], 'observations', 'disc');
    expect(boost).toBe(1.0);
  });

  test('golden dataset: entry 1 (no discovery tag) → 1.0', () => {
    const tags = JSON.parse(GOLDEN_ENTRIES[0].tags);
    const boost = computePhaseBoost(tags, GOLDEN_ENTRIES[0].section, CURRENT_PHASE);
    expect(boost).toBe(1.0);
  });

  test('golden dataset: entry 2 (has discovery tag) → 1.3', () => {
    const tags = JSON.parse(GOLDEN_ENTRIES[1].tags);
    const boost = computePhaseBoost(tags, GOLDEN_ENTRIES[1].section, CURRENT_PHASE);
    expect(boost).toBe(1.3);
  });
});

// ────────────────────────────────────────────────────────────────
// computeBaseScore & computeImportanceScore
// ────────────────────────────────────────────────────────────────
describe('computeBaseScore (injection path)', () => {
  test('canonical formula: raw × gate × conf × status × phase', () => {
    // Entry 6: raw=0.8125, gate=0.9983, effConf=0.8990, status=1.0, phase=1.3
    const result = computeBaseScore(0.8125, 0.9983, 0.8990, 1.0, 1.3);
    expect(result).toBeCloseTo(0.9480, 2);
  });

  test('all factors = 1 → raw', () => {
    const result = computeBaseScore(0.5, 1.0, 1.0, 1.0, 1.0);
    expect(result).toBeCloseTo(0.5, 4);
  });

  test('hypothesis + foundational floor + no phase boost (entry 4)', () => {
    // raw=0.9858, gate=0.4000, effConf=0.8420, status=0.75, phase=1.0
    const result = computeBaseScore(0.9858, 0.4000, 0.8420, 0.75, 1.0);
    expect(result).toBeCloseTo(0.2490, 2);
  });
});

describe('computeImportanceScore (search path)', () => {
  test('formula: raw × phase_boost only', () => {
    // Entry 6: raw=0.8125, phase=1.3
    const result = computeImportanceScore(0.8125, 1.3);
    expect(result).toBeCloseTo(1.0563, 3);
  });

  test('no phase boost → raw passthrough', () => {
    const result = computeImportanceScore(0.9858, 1.0);
    expect(result).toBeCloseTo(0.9858, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// effectiveConfidence & statusMultiplier
// ────────────────────────────────────────────────────────────────
describe('effectiveConfidence (Laplace smoothing)', () => {
  test('bounds: 0.0 → 0.025', () => {
    expect(effectiveConfidence(0.0)).toBeCloseTo(0.025, 4);
  });

  test('bounds: 1.0 → 0.975', () => {
    expect(effectiveConfidence(1.0)).toBeCloseTo(0.975, 4);
  });

  test('golden entry 1: 0.90 → 0.8800', () => {
    expect(effectiveConfidence(0.90)).toBeCloseTo(0.8800, 3);
  });

  test('golden entry 8: 0.62 → 0.6140', () => {
    expect(effectiveConfidence(0.62)).toBeCloseTo(0.6140, 3);
  });
});

describe('statusMultiplier', () => {
  test('verified → 1.00', () => expect(computeStatusMultiplier('verified')).toBe(1.00));
  test('asserted → 1.00', () => expect(computeStatusMultiplier('asserted')).toBe(1.00));
  test('hypothesis → 0.75', () => expect(computeStatusMultiplier('hypothesis')).toBe(0.75));
  test('disputed → 0.60', () => expect(computeStatusMultiplier('disputed')).toBe(0.60));
  test('eliminated → 0.25', () => expect(computeStatusMultiplier('eliminated')).toBe(0.25));
  test('superseded → 0.10', () => expect(computeStatusMultiplier('superseded')).toBe(0.10));
});

// ────────────────────────────────────────────────────────────────
// Full Pipeline — 13-Entry Golden Dataset
// ────────────────────────────────────────────────────────────────
describe('13-entry golden dataset — full pipeline', () => {
  // Pre-computed expected values from Walkthrough 1
  const EXPECTED = [
    // [entry_id, stability, entryRS, blendedRS, rawBase, contentGate, effConf, statusMult, phaseBoost, baseScore, importanceScore]
    ['test-entry-001', 24.9157, 0.9502, 0.9577, 0.8411, 0.4110, 0.8800, 1.00, 1.0, 0.3042, 0.8411],
    ['test-entry-002', 12.9888, 0.4353, 0.5200, 0.3805, 0.9578, 0.9560, 1.00, 1.3, 0.4530, 0.4947],
    ['test-entry-003', 17.3269, 0.8718, 0.8718, 0.6177, 0.9990, 0.7660, 1.00, 1.3, 0.6145, 0.8030],
    ['test-entry-004', 28.1899, 0.9581, 0.9644, 0.9858, 0.4000, 0.8420, 0.75, 1.0, 0.2490, 0.9858],
    ['test-entry-005', 10.0507, 0.4683, 0.4683, 0.2943, 0.1000, 0.8230, 1.00, 1.0, 0.0242, 0.2943],
    ['test-entry-006', 20.8163, 1.0000, 1.0000, 0.8125, 0.9983, 0.8990, 1.00, 1.3, 0.9480, 1.0563],
    ['test-entry-007',  4.7024, 0.0500, 0.1925, 0.2230, 0.1000, 0.8610, 1.00, 1.0, 0.0192, 0.2230],
    ['test-entry-008',  3.0000, 0.9741, 0.9780, 0.4392, 0.9960, 0.6140, 0.75, 1.3, 0.2619, 0.5710],
    ['test-entry-009', 25.2623, 0.8736, 0.8736, 0.9114, 0.1151, 0.8135, 0.75, 1.0, 0.0640, 0.9114],
    ['test-entry-010',  3.7600, 0.0500, 0.1925, 0.1800, 0.7892, 0.9275, 1.00, 1.3, 0.1713, 0.2340],
    ['test-entry-011', 18.2113, 0.9324, 0.9425, 0.6400, 0.9988, 0.8325, 1.00, 1.3, 0.6918, 0.8320],
    ['test-entry-012', 14.7825, 0.6874, 0.6874, 0.4495, 0.1000, 0.8990, 1.00, 1.0, 0.0404, 0.4495],
    ['test-entry-013',  9.5608, 0.6993, 0.7444, 0.4028, 0.9883, 0.7375, 1.00, 1.3, 0.3817, 0.5236],
  ] as const;

  for (let i = 0; i < GOLDEN_ENTRIES.length; i++) {
    const entry = GOLDEN_ENTRIES[i];
    const [id, expStab, expRS, expBlendedRS, expRaw, expGate, expConf, expStatus, expPhase, expBase, expImportance] = EXPECTED[i];

    test(`${id}: stability`, () => {
      const stability = computeStability(entry.access_utility_sum, entry.avg_session_gap);
      expect(stability).toBeCloseTo(expStab, 1);
    });

    test(`${id}: content_gate`, () => {
      const gate = computeContentGate(entry.cosine_to_prompt, entry.foundational === 1);
      expect(gate).toBeCloseTo(expGate, 2);
    });

    test(`${id}: effective_confidence`, () => {
      const conf = effectiveConfidence(entry.confidence);
      expect(conf).toBeCloseTo(expConf, 3);
    });

    test(`${id}: status_multiplier`, () => {
      const mult = computeStatusMultiplier(entry.epistemic_status as any);
      expect(mult).toBeCloseTo(expStatus, 2);
    });

    test(`${id}: phase_boost`, () => {
      const tags = JSON.parse(entry.tags) as string[];
      const boost = computePhaseBoost(tags, entry.section, CURRENT_PHASE);
      expect(boost).toBeCloseTo(expPhase, 2);
    });
  }

  test('injection ranking order matches expected', () => {
    // Compute base_score for all entries and sort
    type ScoredEntry = { entry_id: string; base_score: number; modified_at: string };
    const scored: ScoredEntry[] = GOLDEN_ENTRIES.map((entry) => {
      const pipeline = computeFullPipeline(entry, GOLDEN_ENTRIES);
      return {
        entry_id: entry.entry_id,
        base_score: pipeline.baseScore,
        modified_at: entry.modified_at,
      };
    });

    // Sort by base_score DESC, modified_at DESC, entry_id ASC
    scored.sort((a, b) => {
      if (Math.abs(a.base_score - b.base_score) > 0.0001) return b.base_score - a.base_score;
      if (a.modified_at !== b.modified_at) return b.modified_at.localeCompare(a.modified_at);
      return a.entry_id.localeCompare(b.entry_id);
    });

    const actualRanking = scored.map(s => s.entry_id);
    expect(actualRanking).toEqual(EXPECTED_INJECTION_RANKING);
  });
});
