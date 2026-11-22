/**
 * Contract Tests — Utility functions.
 */

import { describe, test, expect } from 'bun:test';
import { cosineSimilarity, normalizeVector } from '../../src/utils/math.js';
import { sanitizeFTS5Query, buildFTS5MatchExpr } from '../../src/utils/fts5.js';
import { effectiveConfidence, statusMultiplier } from '../../src/utils/scoring-helpers.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';
import { toSqliteUtcBound } from '../../src/utils/date-bounds.js';

describe('cosineSimilarity', () => {
  test('identical vectors return 1.0', () => {
    const v = new Float32Array([1, 0, 0]);
    expect(cosineSimilarity(v, v)).toBeCloseTo(1.0, 5);
  });

  test('orthogonal vectors return 0.0', () => {
    const a = new Float32Array([1, 0, 0]);
    const b = new Float32Array([0, 1, 0]);
    expect(cosineSimilarity(a, b)).toBeCloseTo(0.0, 5);
  });

  test('opposite vectors return -1.0', () => {
    const a = new Float32Array([1, 0, 0]);
    const b = new Float32Array([-1, 0, 0]);
    expect(cosineSimilarity(a, b)).toBeCloseTo(-1.0, 5);
  });

  test('throws on dimension mismatch', () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([1, 0, 0]);
    expect(() => cosineSimilarity(a, b)).toThrow('dimension mismatch');
  });
});

describe('normalizeVector', () => {
  test('normalizes to unit length', () => {
    const v = new Float32Array([3, 4, 0]);
    const n = normalizeVector(v);
    // L2 norm should be ~1.0
    let norm = 0;
    for (let i = 0; i < n.length; i++) norm += n[i] * n[i];
    expect(Math.sqrt(norm)).toBeCloseTo(1.0, 5);
  });

  test('zero vector returns zero vector', () => {
    const v = new Float32Array([0, 0, 0]);
    const n = normalizeVector(v);
    expect(n[0]).toBe(0);
    expect(n[1]).toBe(0);
  });
});

describe('sanitizeFTS5Query', () => {
  test('removes FTS5 control characters', () => {
    expect(sanitizeFTS5Query('hello "world" test')).not.toContain('"');
    expect(sanitizeFTS5Query("it's a test")).not.toContain("'");
    expect(sanitizeFTS5Query('foo*bar')).not.toContain('*');
  });

  test('removes FTS5 operator keywords', () => {
    const result = sanitizeFTS5Query('search AND find NOT exclude');
    expect(result).not.toMatch(/\bAND\b/);
    expect(result).not.toMatch(/\bNOT\b/);
  });

  test('removes stop words', () => {
    const result = sanitizeFTS5Query('the quick brown fox');
    expect(result).not.toMatch(/\bthe\b/i);
  });

  test('returns empty string for all stop words', () => {
    expect(sanitizeFTS5Query('the a an')).toBe('');
  });

  test('joins remaining terms with OR', () => {
    const result = sanitizeFTS5Query('deposition witness expert');
    expect(result).toBe('deposition OR witness OR expert');
  });
});

describe('buildFTS5MatchExpr', () => {
  test('builds OR-joined expression from terms', () => {
    const result = buildFTS5MatchExpr(['hello', 'world']);
    expect(result).toBe('hello OR world');
  });

  test('strips control chars from terms', () => {
    const result = buildFTS5MatchExpr(['"hello"', 'world*']);
    expect(result).toBe('hello OR world');
  });

  test('returns empty string for empty input', () => {
    expect(buildFTS5MatchExpr([])).toBe('');
  });
});

describe('effectiveConfidence', () => {
  test('Laplace smoothing: 0.95*stored + 0.025', () => {
    expect(effectiveConfidence(0.8)).toBeCloseTo(0.785, 3);
    expect(effectiveConfidence(1.0)).toBeCloseTo(0.975, 3);
    expect(effectiveConfidence(0.0)).toBeCloseTo(0.025, 3);
  });

  test('golden stored confidence values keep the same Laplace smoothing', () => {
    expect(effectiveConfidence(0.90)).toBeCloseTo(0.8800, 3);
    expect(effectiveConfidence(0.62)).toBeCloseTo(0.6140, 3);
  });

  test('bounds: [0.025, 0.975]', () => {
    expect(effectiveConfidence(0.0)).toBeGreaterThanOrEqual(0.025);
    expect(effectiveConfidence(1.0)).toBeLessThanOrEqual(0.975);
  });
});

describe('statusMultiplier', () => {
  test('verified and asserted return 1.00', () => {
    expect(statusMultiplier('verified')).toBe(1.00);
    expect(statusMultiplier('asserted')).toBe(1.00);
  });

  test('hypothesis returns 0.75', () => {
    expect(statusMultiplier('hypothesis')).toBe(0.75);
  });

  test('disputed returns 0.60', () => {
    expect(statusMultiplier('disputed')).toBe(0.60);
  });

  test('eliminated returns 0.25', () => {
    expect(statusMultiplier('eliminated')).toBe(0.25);
  });

  test('superseded returns 0.10', () => {
    expect(statusMultiplier('superseded')).toBe(0.10);
  });
});

describe('toSqliteUtcBound', () => {
  test('converts ISO dates and date-times to SQLite UTC text', () => {
    expect(toSqliteUtcBound('2026-09-24', 'lower', 'since')).toBe('2026-09-24 00:00:00');
    expect(toSqliteUtcBound('2026-09-24', 'upper', 'to_date')).toBe('2026-09-24 23:59:59');
    expect(toSqliteUtcBound('2026-09-24 16:02', 'lower', 'since')).toBe('2026-09-24 16:02:00');
    for (const value of [
      '2026-09-24T16:02:00',
      '2026-09-24T16:02:00Z',
      '2026-09-24T16:02:00.750Z',
      '2026-09-24T11:02:00-05:00',
      '2026-09-24T21:02:00+0500',
      '2026-09-24T21:02:00+05',
      '2026-09-24t16:02:00z',
    ]) {
      expect(toSqliteUtcBound(value, 'lower', 'since')).toBe('2026-09-24 16:02:00');
    }
    // An offset can move the bound across midnight
    expect(toSqliteUtcBound('2026-09-24T22:30:00-05:00', 'upper', 'to_date')).toBe('2026-09-25 03:30:00');
  });

  test('rejects values that are not valid dates, naming the parameter', () => {
    for (const value of [
      'yesterday', '2026-9-24', '2026-02-30', '2026-09-24T24:00:00',
      '2026-09-24T16:60', '2026-09-24Z', '09/24/2026', '0050-01-01',
    ]) {
      expect(() => toSqliteUtcBound(value, 'lower', 'from_date')).toThrow(/from_date/);
    }
  });
});

describe('normalizeForHashing', () => {
  test('collapses whitespace', () => {
    expect(normalizeForHashing('hello   world')).toBe('hello world');
  });

  test('strips timestamps', () => {
    expect(normalizeForHashing('created on 2026-03-06 at noon')).toBe('created on at noon');
    expect(normalizeForHashing('updated 2026-03-06T14:30 by agent')).toBe('updated by agent');
  });

  test('trims lines', () => {
    expect(normalizeForHashing('  hello  \n  world  ')).toBe('hello world');
  });
});
