/**
 * Tests for Module 3 — Accessibility Dynamics (§7.4)
 *
 * Tests stability computation, RS decay, hybrid effective distance,
 * and negative dampening against known values.
 */
import { describe, test, expect } from 'bun:test';

import {
  computeStability,
  computeRetrievalStrength,
  computeHybridDecay,
  applyNegativeDampening,
} from '../../src/scoring/accessibility.js';

import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

const TOL = 0.01; // tolerance for 2-decimal accuracy
const CURRENT_SESSION_INDEX = 25;

// ────────────────────────────────────────────────────────────────
// computeStability
// ────────────────────────────────────────────────────────────────
describe('computeStability', () => {
  test('entry 1: aus=9.2, gap=2.5 → 24.9157', () => {
    expect(computeStability(9.2, 2.5)).toBeCloseTo(24.9157, 1);
  });

  test('entry 2: aus=2.1, gap=4.0 → 12.9888', () => {
    expect(computeStability(2.1, 4.0)).toBeCloseTo(12.9888, 1);
  });

  test('entry 4: aus=16.5, gap=1.5 → 28.1899', () => {
    expect(computeStability(16.5, 1.5)).toBeCloseTo(28.1899, 1);
  });

  test('entry 7: aus=0.8, gap=null → 4.7024', () => {
    // aus ≤ 1 → no spacing bonus per CTE condition (access_utility_sum > 1)
    expect(computeStability(0.8, null)).toBeCloseTo(4.7024, 1);
  });

  test('entry 8: aus=0.0, gap=null → 3.0 (floor)', () => {
    // LN(0+1) = 0 → raw = 0, floor at 3.0
    expect(computeStability(0.0, null)).toBeCloseTo(3.0, 4);
  });

  test('entry 10: aus=0.6, gap=null → 3.76', () => {
    // aus ≤ 1 → no spacing bonus
    expect(computeStability(0.6, null)).toBeCloseTo(3.76, 1);
  });

  test('floor enforced: very low values → 3.0', () => {
    expect(computeStability(0.0, 0.0)).toBe(3.0);
    expect(computeStability(0.0, null)).toBe(3.0);
  });

  test('cap enforced: very high values → 100.0', () => {
    // aus=1000000, gap=100 → should cap at 100
    const result = computeStability(1000000, 100);
    expect(result).toBe(100.0);
  });

  test('spacing bonus = 0 when aus ≤ 1 even if gap is not null', () => {
    // Per CTE condition: access_utility_sum > 1
    const withGap = computeStability(0.5, 5.0);
    const withoutGap = computeStability(0.5, null);
    // Both should produce the same result — no spacing bonus either way
    expect(withGap).toBeCloseTo(withoutGap, 4);
  });

  test('entry 12: aus=2.5, gap=5.5 → 14.7825', () => {
    expect(computeStability(2.5, 5.5)).toBeCloseTo(14.7825, 1);
  });

  test('entry 13: aus=1.8, gap=1.0 → 9.5608', () => {
    expect(computeStability(1.8, 1.0)).toBeCloseTo(9.5608, 1);
  });
});

// ────────────────────────────────────────────────────────────────
// computeHybridDecay (effective distance)
// ────────────────────────────────────────────────────────────────
describe('computeHybridDecay', () => {
  test('entry 1: session dist=1, days=1.5', () => {
    const dist = computeHybridDecay(25, 24, 5, 1.5, 0);
    expect(dist).toBeCloseTo(1.2749, 2);
  });

  test('entry 2: session dist=10, days=14.0', () => {
    const dist = computeHybridDecay(25, 15, 3, 14.0, 0);
    expect(dist).toBeCloseTo(10.8124, 2);
  });

  test('entry 6: session dist=0, days=0.0 → 0.0', () => {
    const dist = computeHybridDecay(25, 25, 6, 0.0, 0);
    expect(dist).toBeCloseTo(0.0, 4);
  });

  test('entry 7: session dist=19, days=28.0', () => {
    const dist = computeHybridDecay(25, 6, 4, 28.0, 0);
    expect(dist).toBeCloseTo(20.0102, 2);
  });

  test('entry 8: no useful access, uses creation (session dist=0, days=0.3)', () => {
    const dist = computeHybridDecay(25, null, 25, null, 0.3);
    expect(dist).toBeCloseTo(0.0787, 2);
  });

  test('branch 2: session-tracked, no useful access', () => {
    // session dist = 25-20 = 5, daysSinceCreation = 5
    const dist = computeHybridDecay(25, null, 20, null, 5.0);
    const expected = 1.0 * 5 + 0.3 * Math.log(1 + 5.0);
    expect(dist).toBeCloseTo(expected, 4);
  });

  test('branch 3: pre-migration fallback', () => {
    const dist = computeHybridDecay(25, null, null, null, 10.0);
    const expected = 1.0 * Math.ceil(10.0 / 1.0) + 0.3 * Math.log(1 + 10.0);
    expect(dist).toBeCloseTo(expected, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// computeRetrievalStrength
// ────────────────────────────────────────────────────────────────
describe('computeRetrievalStrength', () => {
  test('entry 1: dist=1.2749, stability=24.9157 → 0.9502', () => {
    expect(computeRetrievalStrength(1.2749, 24.9157)).toBeCloseTo(0.9502, 3);
  });

  test('entry 6: dist=0, stability=20.8163 → 1.0000', () => {
    expect(computeRetrievalStrength(0, 20.8163)).toBeCloseTo(1.0, 4);
  });

  test('entry 7: dist=20.0102, stability=4.7024 → floor 0.05', () => {
    const rs = computeRetrievalStrength(20.0102, 4.7024);
    expect(rs).toBeCloseTo(0.05, 3);
  });

  test('entry 8: dist=0.0787, stability=3.0 → 0.9741', () => {
    expect(computeRetrievalStrength(0.0787, 3.0)).toBeCloseTo(0.9741, 3);
  });

  test('RS floor enforced', () => {
    const rs = computeRetrievalStrength(1000, 1.0);
    expect(rs).toBe(0.05);
  });

  test('zero stability → floor', () => {
    const rs = computeRetrievalStrength(1.0, 0);
    expect(rs).toBe(0.05);
  });

  test('zero distance → 1.0', () => {
    const rs = computeRetrievalStrength(0, 10.0);
    expect(rs).toBeCloseTo(1.0, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// Full RS computation for golden dataset entries
// ────────────────────────────────────────────────────────────────
describe('golden dataset: RS values', () => {
  const EXPECTED_RS: [string, number, number, number][] = [
    // [entry_id, expected_stability, expected_rs, expected_eff_dist]
    ['test-entry-001', 24.9157, 0.9502, 1.2749],
    ['test-entry-002', 12.9888, 0.4353, 10.8124],
    ['test-entry-003', 17.3269, 0.8718, 2.3758],
    ['test-entry-004', 28.1899, 0.9581, 1.2079],
    ['test-entry-005', 10.0507, 0.4683, 7.6238],
    ['test-entry-006', 20.8163, 1.0000, 0.0],
    ['test-entry-007', 4.7024, 0.0500, 20.0102],
    ['test-entry-008', 3.0000, 0.9741, 0.0787],
    ['test-entry-009', 25.2623, 0.8736, 3.4159],
    ['test-entry-010', 3.7600, 0.0500, 17.9273],
    ['test-entry-011', 18.2113, 0.9324, 1.2749],
    ['test-entry-012', 14.7825, 0.6874, 5.5375],
    ['test-entry-013', 9.5608, 0.6993, 3.4159],
  ];

  for (const [id, expStab, expRS] of EXPECTED_RS) {
    const entry = GOLDEN_ENTRIES.find(e => e.entry_id === id)!;

    test(`${id}: stability`, () => {
      const stability = computeStability(entry.access_utility_sum, entry.avg_session_gap);
      expect(stability).toBeCloseTo(expStab, 1);
    });

    test(`${id}: retrieval_strength`, () => {
      const stability = computeStability(entry.access_utility_sum, entry.avg_session_gap);
      const daysSince = entry.days_since_useful_access != null
        ? entry.days_since_useful_access
        : 0;
      const daysSinceCreation = entry.entry_id === 'test-entry-008' ? 0.3 : 0;
      const dist = computeHybridDecay(
        CURRENT_SESSION_INDEX,
        entry.last_useful_accessed_session_index,
        entry.created_session_index,
        entry.days_since_useful_access,
        daysSinceCreation,
      );
      const rs = computeRetrievalStrength(dist, stability);
      expect(rs).toBeCloseTo(expRS, 2);
    });
  }
});

// ────────────────────────────────────────────────────────────────
// applyNegativeDampening
// ────────────────────────────────────────────────────────────────
describe('applyNegativeDampening', () => {
  test('count=0 → no dampening', () => {
    expect(applyNegativeDampening(1.0, 0)).toBe(1.0);
  });

  test('count=1 → factor 0.80', () => {
    expect(applyNegativeDampening(1.0, 1)).toBeCloseTo(0.80, 4);
  });

  test('count=2 → factor 0.80', () => {
    expect(applyNegativeDampening(1.0, 2)).toBeCloseTo(0.80, 4);
  });

  test('count=3 → factor 0.70', () => {
    expect(applyNegativeDampening(1.0, 3)).toBeCloseTo(0.70, 4);
  });

  test('count=6 → factor 0.70', () => {
    expect(applyNegativeDampening(1.0, 6)).toBeCloseTo(0.70, 4);
  });

  test('count=7 → factor 0.60', () => {
    expect(applyNegativeDampening(1.0, 7)).toBeCloseTo(0.60, 4);
  });

  test('count=100 → factor 0.60', () => {
    expect(applyNegativeDampening(1.0, 100)).toBeCloseTo(0.60, 4);
  });

  test('dampening on a real score', () => {
    expect(applyNegativeDampening(0.85, 5)).toBeCloseTo(0.85 * 0.70, 4);
  });
});

// ────────────────────────────────────────────────────────────────
// Walkthrough 5: Accessibility Dynamics lifecycle
// ────────────────────────────────────────────────────────────────
describe('Walkthrough 5: Accessibility lifecycle', () => {
  test('Session 1: new entry → stability floor 3.0, RS=1.0', () => {
    const stability = computeStability(0.0, null);
    expect(stability).toBeCloseTo(3.0, 2);
    const rs = computeRetrievalStrength(0, stability);
    expect(rs).toBeCloseTo(1.0, 4);
  });

  test('Session 2: no access → RS decays', () => {
    const stability = computeStability(0.0, null);
    // session_dist = 2-1 = 1, days_since = 1.0 (from created_session_index)
    const dist = computeHybridDecay(2, null, 1, null, 1.0);
    const rs = computeRetrievalStrength(dist, stability);
    expect(rs).toBeCloseTo(0.6685, 2);
  });

  test('Session 3: after access (aus=0.8) → stability=4.7024', () => {
    const stability = computeStability(0.8, null);
    expect(stability).toBeCloseTo(4.7024, 1);
  });

  test('Session 5: after 2nd access (aus=1.1, gap=2.0) → stability=7.6645', () => {
    const stability = computeStability(1.1, 2.0);
    expect(stability).toBeCloseTo(7.6645, 1);
  });

  test('Session 9: after 3rd access (aus=2.0, gap=3.0) → stability=12.1355', () => {
    const stability = computeStability(2.0, 3.0);
    expect(stability).toBeCloseTo(12.1355, 1);
  });

  test('Session 10: RS = 0.9052 (1 session since last useful)', () => {
    const stability = computeStability(2.0, 3.0);
    // eff_dist = 1.0 × (10-9) + 0.3 × LN(1+1.0) = 1.0 + 0.2079 = 1.2079
    const dist = computeHybridDecay(10, 9, 1, 1.0, 0);
    const rs = computeRetrievalStrength(dist, stability);
    expect(rs).toBeCloseTo(0.9052, 2);
  });
});
