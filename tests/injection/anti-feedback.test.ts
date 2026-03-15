/**
 * Tests for Module 5 — Anti-Feedback Loop Protection (§6.8)
 */

import { describe, test, expect } from 'bun:test';
import {
  normalizeForHashing,
  computeContentHash,
  escapeXmlContent,
  wrapAntiLoop,
  wrapRetrieved,
  generateInjectionId,
  detectFeedbackLoop,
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

describe('escapeXmlContent', () => {
  test('escapes ampersand', () => {
    expect(escapeXmlContent('A & B')).toBe('A &amp; B');
  });

  test('escapes less-than', () => {
    expect(escapeXmlContent('x < y')).toBe('x &lt; y');
  });

  test('escapes greater-than', () => {
    expect(escapeXmlContent('x > y')).toBe('x &gt; y');
  });

  test('escapes all XML-significant characters together', () => {
    const input = '<sams:state> & </sams:state>';
    const expected = '&lt;sams:state&gt; &amp; &lt;/sams:state&gt;';
    expect(escapeXmlContent(input)).toBe(expected);
  });

  test('handles content without special characters', () => {
    const input = 'plain text content';
    expect(escapeXmlContent(input)).toBe(input);
  });
});

describe('wrapAntiLoop', () => {
  test('wraps content in <sams:state> markers', () => {
    const result = wrapAntiLoop('test content', {
      injectionId: 'inj_123',
      sessionId: 'ses_abc',
      projectId: 'proj_1',
      entriesLoaded: 5,
    });
    expect(result).toContain('<sams:state');
    expect(result).toContain('</sams:state>');
    expect(result).toContain('do_not_extract="true"');
  });

  test('includes all attributes', () => {
    const result = wrapAntiLoop('content', {
      injectionId: 'inj_test',
      sessionId: 'ses_test',
      projectId: 'test-project',
      entriesLoaded: 10,
    });
    expect(result).toContain('injection_id="inj_test"');
    expect(result).toContain('session="ses_test"');
    expect(result).toContain('project="test-project"');
    expect(result).toContain('entries_loaded="10"');
  });

  test('escapes content body to prevent premature termination', () => {
    const result = wrapAntiLoop('content with </sams:state> literal', {
      injectionId: 'inj_1',
      sessionId: 'ses_1',
      projectId: 'p1',
      entriesLoaded: 1,
    });
    // The inner </sams:state> should be escaped
    expect(result).toContain('&lt;/sams:state&gt;');
    // Should only have one real closing tag
    const closingTags = result.match(/<\/sams:state>/g);
    expect(closingTags).toHaveLength(1);
  });
});

describe('wrapRetrieved', () => {
  test('wraps content in <sams:retrieved> markers', () => {
    const result = wrapRetrieved('search results here');
    expect(result).toContain('<sams:retrieved do_not_extract="true">');
    expect(result).toContain('</sams:retrieved>');
    expect(result).toContain('search results here');
  });
});

describe('generateInjectionId', () => {
  test('produces unique IDs', () => {
    const id1 = generateInjectionId();
    const id2 = generateInjectionId();
    expect(id1).not.toBe(id2);
  });

  test('starts with inj_ prefix', () => {
    const id = generateInjectionId();
    expect(id).toMatch(/^inj_/);
  });
});

describe('detectFeedbackLoop', () => {
  test('detects exact hash match', () => {
    const hash = computeContentHash('some state content');
    const result = detectFeedbackLoop(hash, [hash, 'other_hash']);
    expect(result).toBe(true);
  });

  test('returns false when no hash match', () => {
    const result = detectFeedbackLoop('abc123', ['def456', 'ghi789']);
    expect(result).toBe(false);
  });

  test('detects cosine similarity above threshold', () => {
    const result = detectFeedbackLoop('no_match', [], 0.96);
    expect(result).toBe(true);
  });

  test('does not trigger on cosine similarity at threshold', () => {
    const result = detectFeedbackLoop('no_match', [], 0.95);
    expect(result).toBe(false);
  });

  test('does not trigger on cosine similarity below threshold', () => {
    const result = detectFeedbackLoop('no_match', [], 0.90);
    expect(result).toBe(false);
  });

  test('handles empty hash list', () => {
    const result = detectFeedbackLoop('abc', []);
    expect(result).toBe(false);
  });
});
