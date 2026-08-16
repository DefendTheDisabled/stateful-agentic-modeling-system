/**
 * Tests for Module 5 — Content-Hash Normalization and Deduplication (§4.3, §6.8)
 */

import { describe, test, expect } from 'bun:test';
import {
  normalizeForHashing,
  computeContentHash,
} from '../../src/injection/anti-feedback.js';

describe('normalizeForHashing', () => {
  test('collapses multiple whitespace to single space', () => {
    const input = 'hello    world\t\ttab\n\nnewline';
    const result = normalizeForHashing(input);
    expect(result).toBe('hello world tab newline');
  });

  test('strips leading/trailing whitespace per line', () => {
    const input = '  line one  \n  line two  ';
    const result = normalizeForHashing(input);
    expect(result).toBe('line one line two');
  });

  test('removes ISO date timestamps', () => {
    const input = 'Created 2026-03-06 at noon';
    const result = normalizeForHashing(input);
    expect(result).toBe('Created at noon');
  });

  test('removes ISO datetime timestamps', () => {
    const input = 'Updated at 2026-03-06T14:30 and again later';
    const result = normalizeForHashing(input);
    expect(result).toBe('Updated at and again later');
  });

  test('handles empty string', () => {
    expect(normalizeForHashing('')).toBe('');
  });

  test('handles content with only timestamps', () => {
    const result = normalizeForHashing('2026-03-06T14:30');
    expect(result).toBe('');
  });

  test('normalizes identical content to same string', () => {
    const a = 'Case theory: breach of contract\n  with fraud overlay';
    const b = 'Case theory: breach of contract\n\n  with fraud overlay';
    expect(normalizeForHashing(a)).toBe(normalizeForHashing(b));
  });

  test('removes timestamps before collapsing whitespace (non-commutative regression)', () => {
    expect(normalizeForHashing('a  2026-01-01  b')).toBe('a b');
    expect(computeContentHash('a  2026-01-01  b')).toBe(computeContentHash('a b'));
  });
});

describe('computeContentHash', () => {
  test('produces 64-character hex string (SHA-256)', () => {
    const hash = computeContentHash('test content');
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[0-9a-f]+$/);
  });

  test('identical content produces identical hash', () => {
    const hash1 = computeContentHash('test content');
    const hash2 = computeContentHash('test content');
    expect(hash1).toBe(hash2);
  });

  test('different content produces different hash', () => {
    const hash1 = computeContentHash('content A');
    const hash2 = computeContentHash('content B');
    expect(hash1).not.toBe(hash2);
  });

  test('normalizes before hashing — whitespace-only differences produce same hash', () => {
    const hash1 = computeContentHash('hello    world');
    const hash2 = computeContentHash('hello world');
    expect(hash1).toBe(hash2);
  });

  test('normalizes before hashing — timestamp-only differences produce same hash', () => {
    const hash1 = computeContentHash('Updated 2026-03-06 content');
    const hash2 = computeContentHash('Updated 2026-03-07 content');
    expect(hash1).toBe(hash2);
  });
});
