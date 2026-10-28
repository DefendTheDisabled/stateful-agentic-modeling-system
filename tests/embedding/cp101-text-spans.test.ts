/**
 * CP-stm-101 T-S1: the span oracle and chunker (CP 3.2). Exact tiling on boundary cases; tampered spans fail the
 * strict oracle; the v1 defect (a dropped whitespace position) is caught.
 * Author: Partner-Opus (ses_eae5758c2ffe5Tn7J1JtWB2Wh9) 2026-10-24
 */
import { describe, expect, test } from 'bun:test';
import { splitTextSpans, checkSpans, type TextSpan } from '../../src/embedding/text-spans.js';
import { MAX_TEXT_CHARS as CHUNK_MAX_UNITS } from '../../src/embedding/broker/protocol.js';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 97}`).join(' ');

describe('CP-101 T-S1 exact tiling', () => {
  const cases: Record<string, string> = {
    exactly2048: 'a'.repeat(2048),
    '2049': 'b'.repeat(2049),
    prose: `${words(900)}. ${words(900)}.`,
    headings: Array.from({ length: 8 }, (_, i) => `## Heading ${i}\n\n${words(70)}`).join('\n\n'),
    boldLabels: Array.from({ length: 8 }, (_, i) => `**Label ${i}.** ${words(70)}`).join('\n\n'),
    blankTail: `${words(500)}\n\n${' '.repeat(10)}\n\n\n\n`,
    astralStraddle: 'x'.repeat(2047) + '\u{1F600}' + 'y'.repeat(100),
    noBreaks: 'z'.repeat(5000),
  };
  for (const [name, content] of Object.entries(cases)) {
    test(`${name}: spans tile the content exactly and stay within the bound`, () => {
      const spans = splitTextSpans(content);
      expect(checkSpans(content, spans)).toBeNull();
      expect(spans.map(s => content.slice(s.start, s.end)).join('')).toBe(content);
      for (const s of spans) expect(s.end - s.start).toBeLessThanOrEqual(CHUNK_MAX_UNITS);
    });
  }

  test('content within the bound is one span; longer content is several', () => {
    expect(splitTextSpans('a'.repeat(2048))).toEqual([{ index: 0, start: 0, end: 2048 }]);
    expect(splitTextSpans('a'.repeat(2049)).length).toBe(2);
    expect(splitTextSpans('')).toEqual([]);
  });

  test('a heading starts a span when the packing allows it; a surrogate pair is never split', () => {
    const content = `${words(300)}\n## Next section\n${words(300)}`;
    const spans = splitTextSpans(content);
    expect(spans.length).toBeGreaterThan(1);
    expect(spans.some(s => content.slice(s.start).startsWith('## Next section'))).toBe(true);
    const astral = 'x'.repeat(2047) + '\u{1F600}' + 'y'.repeat(10);
    const cut = splitTextSpans(astral)[0].end;
    expect(cut).toBe(2047); // moved back one unit before the high surrogate
  });
});

describe('CP-101 T-S1 confusable negatives (strict oracle)', () => {
  const content = `${words(400)}\n\n${words(400)}`;
  const good = splitTextSpans(content);
  const clone = (): TextSpan[] => good.map(s => ({ ...s }));

  test('a gap (the v1 defect: a dropped whitespace position) fails', () => {
    const gap = clone(); gap[1].start += 1;
    expect(checkSpans(content, gap)).toMatch(/starts at/);
  });
  test('an overlong span fails', () => {
    const long = 'q'.repeat(4000);
    expect(checkSpans(long, [{ index: 0, start: 0, end: 4000 }])).toMatch(/length/);
  });
  test('a surrogate split fails', () => {
    const s = 'a'.repeat(10) + '\u{1F600}' + 'b'.repeat(10);
    expect(checkSpans(s, [{ index: 0, start: 0, end: 11 }, { index: 1, start: 11, end: s.length }])).toMatch(/surrogate/);
  });
  test('a short tiling and a wrong index fail; the valid spans pass', () => {
    const short = clone(); short.pop();
    expect(checkSpans(content, short)).toMatch(/tiling ends/);
    const idx = clone(); idx[0].index = 3;
    expect(checkSpans(content, idx)).toMatch(/index/);
    expect(checkSpans(content, good)).toBeNull();
  });
});
