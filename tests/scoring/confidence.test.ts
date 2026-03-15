/**
 * Tests for Module 3 — Confidence Dynamics (§7.4.1)
 *
 * Tests each confidence update function and Laplace smoothing bounds.
 */
import { describe, test, expect } from 'bun:test';

import {
  reinforceConfidence,
  contradictConfidence,
  accessBoostConfidence,
  consolidateConfidence,
  confirmConfidence,
  effectiveConfidence,
} from '../../src/scoring/confidence.js';

// ────────────────────────────────────────────────────────────────
// reinforceConfidence
// ────────────────────────────────────────────────────────────────
describe('reinforceConfidence', () => {
  test('standard: 0.80 → 0.83', () => {
    // 0.80 + 0.15 × (1 - 0.80) = 0.80 + 0.03 = 0.83
    expect(reinforceConfidence(0.80)).toBeCloseTo(0.83, 4);
  });

  test('golden dataset: 0.86 → 0.881', () => {
    // 0.86 + 0.15 × (1 - 0.86) = 0.86 + 0.021 = 0.881
    expect(reinforceConfidence(0.86)).toBeCloseTo(0.881, 3);
  });

  test('approaches 1.0 asymptotically', () => {
    let c = 0.5;
    for (let i = 0; i < 50; i++) {
      c = reinforceConfidence(c);
    }
    expect(c).toBeCloseTo(1.0, 3);
  });

  test('does not exceed 1.0', () => {
    expect(reinforceConfidence(0.999)).toBeLessThanOrEqual(1.0);
    expect(reinforceConfidence(1.0)).toBe(1.0);
  });

  test('zero confidence: 0.0 → 0.15', () => {
    expect(reinforceConfidence(0.0)).toBeCloseTo(0.15, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// contradictConfidence
// ────────────────────────────────────────────────────────────────
describe('contradictConfidence', () => {
  test('halves confidence: 0.80 → 0.40', () => {
    expect(contradictConfidence(0.80)).toBeCloseTo(0.40, 4);
  });

  test('compounds: two contradictions → 25%', () => {
    const c1 = contradictConfidence(1.0);   // 0.50
    const c2 = contradictConfidence(c1);    // 0.25
    expect(c2).toBeCloseTo(0.25, 4);
  });

  test('zero remains zero', () => {
    expect(contradictConfidence(0.0)).toBe(0.0);
  });
});

// ────────────────────────────────────────────────────────────────
// accessBoostConfidence
// ────────────────────────────────────────────────────────────────
describe('accessBoostConfidence', () => {
  test('tiny boost: 0.80 → 0.804', () => {
    // 0.80 + 0.02 × (1 - 0.80) = 0.80 + 0.004 = 0.804
    expect(accessBoostConfidence(0.80)).toBeCloseTo(0.804, 4);
  });

  test('walkthrough 5 session 3: 0.80 → 0.804', () => {
    expect(accessBoostConfidence(0.80)).toBeCloseTo(0.804, 3);
  });

  test('walkthrough 5 session 5: 0.804 → 0.80792', () => {
    const result = accessBoostConfidence(0.804);
    expect(result).toBeCloseTo(0.80792, 3);
  });

  test('approaches 1.0 very slowly', () => {
    let c = 0.5;
    for (let i = 0; i < 100; i++) {
      c = accessBoostConfidence(c);
    }
    // After 100 accesses from 0.5, should still be noticeably below 1.0
    expect(c).toBeLessThan(0.95);
    expect(c).toBeGreaterThan(0.5);
  });

  test('does not exceed 1.0', () => {
    expect(accessBoostConfidence(0.999)).toBeLessThanOrEqual(1.0);
    expect(accessBoostConfidence(1.0)).toBe(1.0);
  });
});

// ────────────────────────────────────────────────────────────────
// consolidateConfidence (merge)
// ────────────────────────────────────────────────────────────────
describe('consolidateConfidence', () => {
  test('single source: 0.80 × 0.9 = 0.72', () => {
    expect(consolidateConfidence([0.80])).toBeCloseTo(0.72, 4);
  });

  test('two sources: mean(0.80, 0.60) × 0.9 = 0.63', () => {
    expect(consolidateConfidence([0.80, 0.60])).toBeCloseTo(0.63, 4);
  });

  test('three sources: mean(0.90, 0.85, 0.80) × 0.9', () => {
    const mean = (0.90 + 0.85 + 0.80) / 3; // 0.85
    expect(consolidateConfidence([0.90, 0.85, 0.80])).toBeCloseTo(mean * 0.9, 4);
  });

  test('empty sources → 0', () => {
    expect(consolidateConfidence([])).toBe(0);
  });

  test('all 1.0 → 0.9', () => {
    expect(consolidateConfidence([1.0, 1.0, 1.0])).toBeCloseTo(0.9, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// confirmConfidence
// ────────────────────────────────────────────────────────────────
describe('confirmConfidence', () => {
  test('below floor: 0.50 → 0.95', () => {
    expect(confirmConfidence(0.50)).toBeCloseTo(0.95, 4);
  });

  test('above floor: 0.98 → 0.98 (unchanged)', () => {
    expect(confirmConfidence(0.98)).toBeCloseTo(0.98, 4);
  });

  test('at floor: 0.95 → 0.95', () => {
    expect(confirmConfidence(0.95)).toBeCloseTo(0.95, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// effectiveConfidence (Laplace smoothing)
// ────────────────────────────────────────────────────────────────
describe('effectiveConfidence', () => {
  test('bounds: stored=0.0 → effective=0.025', () => {
    expect(effectiveConfidence(0.0)).toBeCloseTo(0.025, 4);
  });

  test('bounds: stored=1.0 → effective=0.975', () => {
    expect(effectiveConfidence(1.0)).toBeCloseTo(0.975, 4);
  });

  test('formula: 0.95 × 0.80 + 0.025 = 0.785', () => {
    expect(effectiveConfidence(0.80)).toBeCloseTo(0.785, 4);
  });

  test('golden entry 1: 0.90 → 0.880', () => {
    expect(effectiveConfidence(0.90)).toBeCloseTo(0.880, 3);
  });

  test('golden entry 4: 0.86 → 0.842', () => {
    expect(effectiveConfidence(0.86)).toBeCloseTo(0.842, 3);
  });

  test('golden entry 8: 0.62 → 0.614', () => {
    expect(effectiveConfidence(0.62)).toBeCloseTo(0.614, 3);
  });

  test('Laplace prevents zero: even 0.0 stored → 0.025 effective', () => {
    const eff = effectiveConfidence(0.0);
    expect(eff).toBeGreaterThan(0);
    expect(eff).toBeCloseTo(0.025, 4);
  });

  test('Laplace prevents certainty: even 1.0 stored → 0.975 effective', () => {
    const eff = effectiveConfidence(1.0);
    expect(eff).toBeLessThan(1.0);
    expect(eff).toBeCloseTo(0.975, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// Integration: confidence lifecycle
// ────────────────────────────────────────────────────────────────
describe('confidence lifecycle integration', () => {
  test('create → reinforce → access → contradict → confirm', () => {
    let c = 0.80; // initial

    // reinforce
    c = reinforceConfidence(c); // 0.83
    expect(c).toBeCloseTo(0.83, 3);

    // access boost
    c = accessBoostConfidence(c); // 0.83 + 0.02 × 0.17 = 0.8334
    expect(c).toBeCloseTo(0.8334, 3);

    // contradict
    c = contradictConfidence(c); // 0.4167
    expect(c).toBeCloseTo(0.4167, 3);

    // confirm
    c = confirmConfidence(c); // max(0.95, 0.4167) = 0.95
    expect(c).toBeCloseTo(0.95, 4);

    // effective confidence
    const eff = effectiveConfidence(c); // 0.95 × 0.95 + 0.025 = 0.9275
    expect(eff).toBeCloseTo(0.9275, 3);
  });
});
