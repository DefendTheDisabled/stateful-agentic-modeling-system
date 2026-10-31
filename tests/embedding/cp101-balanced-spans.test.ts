/**
 * CP-stm-101 v1.x 3.2.2: the balanced chunker (CHUNKER_VERSION 2). Expected piece lengths are the frozen
 * reference outputs (Artifacts_Agents/evidence/cp101/census/raw/census-balanced-2026-10-23.json, "oracle"),
 * and the port was checked equal to the reference on all 3,187 long rows of the October 23 copies.
 */
import { describe, expect, test } from 'bun:test';
import { checkSpans, splitBalancedSpans, splitTextSpans } from '../../src/embedding/text-spans.js';

const lengths = (s: string) => splitBalancedSpans(s).map(p => p.end - p.start);
const cases: [string, string, number[]][] = [
  ['L=2049', 'x'.repeat(2049), [1024, 1025]],
  ['L=4096 words', 'word '.repeat(820).slice(0, 4096), [2048, 2048]],
  ['L=4097 paragraphs', ('para '.repeat(300) + '\n\n').repeat(3).slice(0, 4097), [1502, 1295, 1300]],
  ['no boundary 5000', 'y'.repeat(5000), [1667, 1666, 1667]],
  ['astral at ideal with room', 'a'.repeat(1666) + '\u{1F600}' + 'b'.repeat(3332), [1666, 1667, 1667]],
  ['forced astral (k grows to 3)', 'a'.repeat(2047) + '\u{1F600}' + 'b'.repeat(2047), [1365, 1365, 1366]],
  ['whitespace-only piece kept', 'c'.repeat(1000) + ' '.repeat(2100) + 'c'.repeat(1000), [1367, 1366, 1367]],
  ['heading outside window', 'd '.repeat(600) + '\n## Heading\n' + 'e '.repeat(1500), [1404, 1404, 1404]],
];

describe('CP-stm-101 balanced chunker', () => {
  for (const [name, text, expected] of cases) {
    test(`reference outputs: ${name}`, () => {
      expect(lengths(text)).toEqual(expected);
      expect(checkSpans(text, splitBalancedSpans(text))).toBeNull();
    });
  }

  test('short and empty content: one span or none (same contract as the greedy chunker)', () => {
    expect(splitBalancedSpans('')).toEqual([]);
    expect(splitBalancedSpans('abc')).toEqual([{ index: 0, start: 0, end: 3 }]);
    expect(splitBalancedSpans('z'.repeat(2048))).toEqual(splitTextSpans('z'.repeat(2048)));
  });

  test('confusable negative: the greedy chunker leaves a runt where the balanced one does not', () => {
    const text = 'w '.repeat(1100); // 2,200 units, whitespace boundaries everywhere
    const greedy = splitTextSpans(text).map(p => p.end - p.start);
    const balanced = lengths(text);
    expect(Math.min(...greedy)).toBeLessThan(200);
    expect(Math.min(...balanced)).toBeGreaterThan(1000);
    expect(balanced.length).toBe(greedy.length);
  });

  test('a heading inside the window is preferred over a nearer plain position', () => {
    // L = 3,613, k = 2: ideal 1,806, delta 225, window [1,582, 2,031]; the heading line starts at 1,701.
    const text = 'a '.repeat(850) + '\n## Part two\n' + 'b '.repeat(950);
    const spans = splitBalancedSpans(text);
    expect(text.slice(spans[1].start, spans[1].start + 11)).toBe('## Part two');
    expect(checkSpans(text, spans)).toBeNull();
  });

  test('tiny bounds terminate (state-model:1781): no window admits a cut, so bounded hard cuts tile', () => {
    // Each of these looped forever before: a surrogate pair defeated every window and k grew without end.
    for (const [text, limit] of [['a\u{1F600}', 2], ['ab\u{1F600}cd\u{1F600}e', 3], ['ab\u{1F600}cd\u{1F600}e', 4]] as const) {
      expect([text, limit, checkSpans(text, splitBalancedSpans(text, limit), limit)]).toEqual([text, limit, null]);
    }
    expect(splitBalancedSpans('a\u{1F600}', 2).map(p => p.end - p.start)).toEqual([1, 2]);
    // Below 2 units a pair fits no piece: refused, not looped on; without a pair, bound 1 still balances.
    expect(() => splitBalancedSpans('a\u{1F600}', 1)).toThrow(RangeError);
    expect(splitBalancedSpans('abc', 1).map(p => p.end - p.start)).toEqual([1, 1, 1]);
  });

  test('random short texts at bounds 2-6 terminate and tile', () => {
    let seed = 1781;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
    const alphabet = ['a', ' ', '\n', '. ', '\u{1F600}', '\u{1F600}\u{1F600}'];
    for (let n = 0; n < 2000; n++) {
      let s = '';
      const target = 3 + Math.floor(rnd() * 40);
      while (s.length < target) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const limit = 2 + Math.floor(rnd() * 5);
      expect(checkSpans(s, splitBalancedSpans(s, limit), limit)).toBeNull();
    }
  });

  test('random texts tile exactly, never exceed the bound and use at least ceil(L/2048) pieces', () => {
    let seed = 1012101;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
    const alphabet = ['a', 'b', ' ', '\n', '\n\n', '. ', '## ', '**x**\n', '\u{1F600}', 'é'];
    for (let n = 0; n < 200; n++) {
      let s = '';
      const target = 2049 + Math.floor(rnd() * 12000);
      while (s.length < target) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const spans = splitBalancedSpans(s);
      expect(checkSpans(s, spans)).toBeNull();
      expect(spans.length).toBeGreaterThanOrEqual(Math.ceil(s.length / 2048));
    }
  });
});
