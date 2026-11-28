/**
 * CP-stm-111 G-SOURCE: exact, bounded, locatable source representation of every selected nonblank file.
 *
 * An oracle written independently of the production code states what the CP requires (exact decoded-string tiling,
 * every piece 1..2,048 UTF-16 units, no split surrogate pair, 1-based lines where a terminating newline belongs to the
 * line it ends). A fixture matrix runs it over all four parsers. Mutation controls then show the oracle REJECTS the old
 * unbounded splitter, offset errors, line errors and split surrogates. splitFileSpans is pinned to the always-final-pair
 * recipe, and a whole-interval balanced layout is shown to pass the cap but fail the append-prefix property.
 * Reference evidence for the recipe (synthetic, not corpus rates): Artifacts_Agents/evidence/cp111/review-probes/tail-wrapper/.
 * Author: Assistant-Sonnet 2026-10-28T01:36-05:00
 */
import { describe, expect, test } from 'bun:test';
import { MAX_TEXT_CHARS } from '../../src/embedding/broker/protocol.js';
import { checkSpans, splitBalancedSpans, splitTextSpans, type TextSpan } from '../../src/embedding/text-spans.js';
import { getChunker, splitFileSpans } from '../../src/files/chunkers.js';
import { decodeFileSource } from '../../src/files/source-text.js';
import type { FileChunker, FileSection, ParserType } from '../../src/types.js';

type Piece = ReturnType<FileChunker['chunkSection']>[number];

const CAP = MAX_TEXT_CHARS; // the embedding input bound: 2,048 UTF-16 units
const PARSERS: ParserType[] = ['markdown', 'typescript', 'python', 'plaintext'];
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const KEY_SHAPE = /^(preamble|heading|declaration|file|text):[0-9a-f]{64}:[1-9][0-9]*$/;

// ─── The oracle ───────────────────────────────────────────────

/** 1-based line holding text[offset] (only '\n' ends a line; a newline belongs to the line it ends). */
function lineOracle(text: string): (offset: number) => number {
  let at = 0, newlines = 0;
  return (offset) => {
    if (offset < at) { at = 0; newlines = 0; } // queries normally ascend; a malformed (mutated) input may not
    for (; at < offset; at++) if (text.charCodeAt(at) === 10) newlines++;
    return newlines + 1;
  };
}

/** Everything the CP requires of the pieces of ONE section. Empty list = exact. */
function pieceViolations(text: string, section: FileSection, pieces: readonly Piece[]): string[] {
  const out: string[] = [];
  const line = lineOracle(text);
  let at = section.sourceStartUtf16 as number;
  pieces.forEach((piece, i) => {
    const start = piece.sourceStartUtf16, end = piece.sourceEndUtf16;
    if (start === undefined || end === undefined) { out.push(`piece ${i}: no offsets`); }
    if (piece.chunkContent.length > CAP) out.push(`piece ${i}: ${piece.chunkContent.length} units exceeds the ${CAP} cap`);
    if (piece.chunkContent.length === 0) out.push(`piece ${i}: empty`);
    if (piece.chunkIndex !== i) out.push(`piece ${i}: chunkIndex ${piece.chunkIndex}`);
    if (start === undefined || end === undefined) return;
    if (start !== at) out.push(`piece ${i}: starts at ${start}, expected ${at} (gap or overlap)`);
    if (piece.chunkContent !== text.slice(start, end)) out.push(`piece ${i}: content is not text.slice(${start},${end})`);
    if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) out.push(`piece ${i}: splits a surrogate pair`);
    if (piece.lineStart !== line(start)) out.push(`piece ${i}: lineStart ${piece.lineStart}, expected ${line(start)}`);
    if (piece.lineEnd !== line(end - 1)) out.push(`piece ${i}: lineEnd ${piece.lineEnd}, expected ${line(end - 1)}`);
    at = end;
  });
  if (at !== section.sourceEndUtf16) out.push(`pieces end at ${at}, the section ends at ${section.sourceEndUtf16}`);
  return out;
}

/** The sections of `text`: tile it exactly, carry exact lines, a bounded label and a well-formed unique key. */
function sectionViolations(text: string, sections: readonly FileSection[]): string[] {
  const out: string[] = [];
  if (text.trim().length === 0) return sections.length === 0 ? out : ['blank text has sections'];
  if (sections.length === 0) return ['non-blank text has no sections'];
  const line = lineOracle(text);
  const keys = new Set<string>();
  let at = 0;
  sections.forEach((section, i) => {
    const start = section.sourceStartUtf16, end = section.sourceEndUtf16;
    if (start === undefined || end === undefined) { out.push(`section ${i}: no offsets`); return; }
    if (start !== at) out.push(`section ${i}: starts at ${start}, expected ${at}`);
    if (!(end > start)) out.push(`section ${i}: empty`);
    if (section.content !== text.slice(start, end)) out.push(`section ${i}: content is not text.slice(${start},${end})`);
    if (section.lineStart !== line(start)) out.push(`section ${i}: lineStart ${section.lineStart}, expected ${line(start)}`);
    if (section.lineEnd !== line(end - 1)) out.push(`section ${i}: lineEnd ${section.lineEnd}, expected ${line(end - 1)}`);
    if (section.sectionHeading.length > 512) out.push(`section ${i}: label of ${section.sectionHeading.length} units`);
    if (isHigh(section.sectionHeading.charCodeAt(section.sectionHeading.length - 1))) out.push(`section ${i}: label ends inside a surrogate pair`);
    const full = section.labelFullLength as number;
    if (!(full >= section.sectionHeading.length) || section.labelTruncated !== full > section.sectionHeading.length) {
      out.push(`section ${i}: label length/truncation indicator inconsistent`);
    }
    if (!KEY_SHAPE.test(section.sectionKey)) out.push(`section ${i}: malformed key`);
    if (keys.has(section.sectionKey)) out.push(`section ${i}: duplicate key`);
    keys.add(section.sectionKey);
    at = end;
  });
  if (at !== text.length) out.push(`sections end at ${at}, the text has ${text.length} units`);
  return out;
}

/** Parse + chunk `text` with `parser` and return every violation, section and piece level. */
function fileViolations(text: string, parser: ParserType, filename = 'fixture.txt'): string[] {
  const chunker = getChunker(parser);
  const sections = chunker.parseSections(text, filename);
  const out = sectionViolations(text, sections);
  if (out.length > 0) return out;
  const allPieces: Piece[] = [];
  for (const section of sections) {
    const pieces = chunker.chunkSection(section);
    out.push(...pieceViolations(text, section, pieces));
    allPieces.push(...pieces);
  }
  if (text.trim().length > 0 && allPieces.map(p => p.chunkContent).join('') !== text) out.push('the pieces do not concatenate to the whole text');
  return out;
}

// ─── Fixtures ─────────────────────────────────────────────────

const unitsOf = (unit: string, count: number) => unit.repeat(Math.ceil(count / unit.length)).slice(0, count);

function fixtures(): Array<[string, string]> {
  const list: Array<[string, string]> = [];
  for (const n of [0, 1, 2047, 2048, 2049, 4096, 4097]) {
    list.push([`x run ${n}`, 'x'.repeat(n)]);
    list.push([`words ${n}`, unitsOf('word ', n)]);
    list.push([`LF lines ${n}`, unitsOf('line of text\n', n)]);
    list.push([`CRLF lines ${n}`, unitsOf('crlf line\r\n', n)]);
  }
  list.push(
    ['astral straddles the first cut', `${'a'.repeat(2047)}\u{1F600}${'b'.repeat(100)}`],
    ['astral ends exactly at 2048', `${'a'.repeat(2046)}\u{1F600}tail`],
    ['astral only', '\u{1F600}'.repeat(3000)],
    ['mixed 1/2-unit characters', '\u00e9\u{1F600}'.repeat(2000)],
    ['only newlines', '\n\n\n\n'],
    ['blank with tabs', ' \t \n \t\n'],
    ['only CRLFs', '\r\n\r\n'],
    ['leading blank lines', '\n\n\nlead text\nmore'],
    ['trailing blank lines', 'trail text\n\n\n\n'],
    ['repeated separators', `a${'\n'.repeat(6)}b${'\n\n'.repeat(3)}c`],
    ['whitespace run longer than a chunk', `x${' '.repeat(5000)}y`],
    ['newline run longer than a chunk', `${'\n'.repeat(5000)}z`],
    ['many paragraphs', 'para text\n\n'.repeat(1500)],
    ['many headings', '# H\n\ncontent line\n\n'.repeat(900)],
    ['heading only', '# Only'],
    ['fence with fake headings', '# Real\ntext\n```bash\n# not a heading\n## nor this\n```\n# Real 2\nend\n'],
    ['unclosed fence', '# One\n~~~\n# hidden\n'.repeat(3)],
    ['duplicate and suffix-like headings', '# A\nx\n# A\ny\n# A__2\nz\n# A\nw\n'],
    ['typescript-like source', "import a from 'a';\n\nexport function f() {}\n\nexport const g = () => {\n  return 1;\n};\nclass K {}\n"],
    ['python-like source', 'import os\n\ndef main():\n    pass\n\nasync def run():\n    return 1\n\nclass K:\n    def m(self): pass\n'],
    ['huge first line with a short tail', `${'q'.repeat(100_000)}\nshort tail\n`],
    ['huge heading', `# ${'h'.repeat(50_000)}\nbody\n`],
    ['2 MB paragraph with no break at all', 'x'.repeat(2_000_000)],
    ['2 MB of words on one line', 'word '.repeat(400_000)],
    ['1.5 MB of 60-unit lines', unitsOf('a longer line of prose, sixty characters wide, then newline\n', 1_500_000)],
  );
  return list;
}

// ─── The matrix ───────────────────────────────────────────────

describe('exact tiling, cap and locators: every fixture under every parser', () => {
  test('all fixtures satisfy the oracle', () => {
    const failures: string[] = [];
    let runs = 0;
    for (const [name, text] of fixtures()) {
      for (const parser of PARSERS) {
        runs++;
        const violations = fileViolations(text, parser);
        if (violations.length > 0) failures.push(`${name} [${parser}]: ${violations[0]}`);
      }
    }
    expect(failures).toEqual([]);
    expect(runs).toBeGreaterThan(150);
  });

  test('blank files have no sections and so zero chunks, under every parser', () => {
    for (const blank of ['', ' ', '\n\n', ' \t\r\n']) {
      for (const parser of PARSERS) expect(getChunker(parser).parseSections(blank, 'blank.md')).toEqual([]);
    }
  });

  test('a nonblank file of 0/1/2047/2048/2049 units: the piece count is as the bound dictates', () => {
    const count = (n: number) => {
      const chunker = getChunker('plaintext');
      return chunker.parseSections('x'.repeat(n)).flatMap(section => chunker.chunkSection(section)).length;
    };
    expect([0, 1, 2047, 2048, 2049].map(count)).toEqual([0, 1, 1, 1, 2]);
    expect(count(4096)).toBe(2);
    expect(count(4097)).toBe(3);
  });

  test('the 2 MB paragraph is tiled into bounded pieces of one line; the old splitter left it one chunk', () => {
    const text = 'x'.repeat(2_000_000);
    const chunker = getChunker('markdown');
    const [section] = chunker.parseSections(text);
    const pieces = chunker.chunkSection(section);
    expect(pieces.length).toBe(977);
    expect(Math.max(...pieces.map(p => p.chunkContent.length))).toBeLessThanOrEqual(CAP);
    expect(pieces.every(p => p.lineStart === 1 && p.lineEnd === 1)).toBe(true); // one long line
    expect(new Set(pieces.map(p => p.sourceStartUtf16)).size).toBe(pieces.length); // distinct offsets
  });

  test('explicit locators: multi-line text cut at known line starts', () => {
    // 41 lines of 100 units (99 + "\n"). Greedy packs 20 lines per piece ([2000, 2000, 100]); the final pair
    // (2,100 units, lines 21-41) is rebalanced at the line start nearest its middle, tie to the smaller position.
    const text = `${'l'.repeat(99)}\n`.repeat(41);
    const chunker = getChunker('plaintext');
    const pieces = chunker.parseSections(text).flatMap(section => chunker.chunkSection(section));
    expect(pieces.map(p => [p.sourceStartUtf16, p.sourceEndUtf16, p.lineStart, p.lineEnd])).toEqual([
      [0, 2000, 1, 20],
      [2000, 3000, 21, 30],
      [3000, 4100, 31, 41],
    ]);
  });

  test('explicit locators: CRLF is one line break, a lone CR is none, and a cut may fall between CR and LF', () => {
    const chunker = getChunker('plaintext');
    const crlf = 'ab\r\ncd\r\n';
    const [section] = chunker.parseSections(crlf);
    expect([section.lineStart, section.lineEnd]).toEqual([1, 2]);
    const loneCr = 'ab\rcd\r';
    expect(chunker.parseSections(loneCr).map(s => [s.lineStart, s.lineEnd])).toEqual([[1, 1]]);
    // 2,047 "a" then CRLF: the first line is 2,049 units, so greedy hard-cuts it at 2,048, BETWEEN the CR (unit 2,047) and
    // the LF (unit 2,048). That LF is a lone whitespace piece; it merges into the next piece, which fits (1,502 units).
    // Three more 1,500-unit lines follow, so the final pair is the last two lines and the CR|LF cut survives. The piece
    // starting at the LF starts on line 1 (the LF terminates line 1) and ends on line 2.
    const text = `${'a'.repeat(2047)}\r\n${'b'.repeat(1500)}\n${'c'.repeat(1500)}\n${'d'.repeat(1500)}`;
    const pieces = chunker.parseSections(text).flatMap(s => chunker.chunkSection(s));
    expect(pieces.map(p => [p.sourceStartUtf16, p.sourceEndUtf16, p.lineStart, p.lineEnd])).toEqual([
      [0, 2048, 1, 1],
      [2048, 3550, 1, 2],
      [3550, 5051, 3, 3],
      [5051, 6551, 4, 4],
    ]);
    expect(text.slice(2047, 2049)).toBe('\r\n'); // the first cut really is inside the CRLF
    expect(fileViolations(text, 'plaintext')).toEqual([]);
  });

  test('with only two greedy pieces the always-rebalanced final pair is the whole text (blank-merge interplay)', () => {
    // 2,047 "a" + CRLF + 500 "b" = 2,549 units. Greedy: [0,2048), then the lone LF merges into the 500-unit line:
    // [2048,2549). Two pieces, so the balanced split of the whole text applies: ideal 1,274.5, no boundary in its
    // window, tie to the smaller position, giving 1,274 + 1,275.
    const chunker = getChunker('plaintext');
    const text = `${'a'.repeat(2047)}\r\n${'b'.repeat(500)}`;
    expect(lengths(splitTextSpans(text))).toEqual([2048, 501]);
    const pieces = chunker.parseSections(text).flatMap(s => chunker.chunkSection(s));
    expect(pieces.map(p => [p.sourceStartUtf16, p.sourceEndUtf16, p.lineStart, p.lineEnd])).toEqual([
      [0, 1274, 1, 1],
      [1274, 2549, 1, 2],
    ]);
    expect(fileViolations(text, 'plaintext')).toEqual([]);
  });
});

describe('the oracle discriminates (mutation controls)', () => {
  const text = unitsOf('A line of ordinary prose that fills the page. ', 3000).replace(/(.{60})/g, '$1\n');
  const chunker = getChunker('plaintext');
  const [section] = chunker.parseSections(text);
  const good = chunker.chunkSection(section);

  test('positive control: the real chunker passes', () => {
    expect(good.length).toBeGreaterThan(1);
    expect(pieceViolations(text, section, good)).toEqual([]);
  });

  test('the pre-CP-111 splitter (paragraph packing, no hard bound) fails on one big paragraph', () => {
    // Simplified from 117f6b4 src/files/chunkers.ts splitAtParagraphs: pack paragraphs to 512 estimated tokens, nothing finer.
    const legacy = (content: string): Piece[] => {
      const estimate = (t: string) => Math.ceil(t.length / 4);
      const packed: string[] = [];
      let current: string[] = [], tokens = 0;
      for (const paragraph of content.split(/\n\n+/)) {
        if (tokens + estimate(paragraph) > 512 && current.length > 0) { packed.push(current.join('\n\n')); current = []; tokens = 0; }
        current.push(paragraph);
        tokens += estimate(paragraph);
      }
      if (current.length > 0) packed.push(current.join('\n\n'));
      return packed.map((chunkContent, chunkIndex) => ({ chunkContent, lineStart: 1, lineEnd: 1, chunkIndex }));
    };
    const paragraph = 'x'.repeat(5000);
    const fake: FileSection = { sectionKey: 'k', sectionHeading: 'h', content: paragraph, lineStart: 1, lineEnd: 1, sourceStartUtf16: 0, sourceEndUtf16: 5000 };
    const violations = pieceViolations(paragraph, fake, legacy(paragraph));
    expect(violations.some(v => /exceeds the 2048 cap/.test(v))).toBe(true);
  });

  test('an offset error is caught', () => {
    const shifted = good.map(p => ({ ...p, sourceStartUtf16: p.sourceStartUtf16! + 1, sourceEndUtf16: p.sourceEndUtf16! + 1 }));
    expect(pieceViolations(text, section, shifted).some(v => /gap or overlap|content is not text\.slice/.test(v))).toBe(true);
  });

  test('a gap and an overlap are caught', () => {
    expect(pieceViolations(text, section, good.slice(1)).some(v => /gap or overlap/.test(v))).toBe(true);
    const overlap = good.map((p, i) => (i === 1 ? { ...p, sourceStartUtf16: p.sourceStartUtf16! - 5, chunkContent: text.slice(p.sourceStartUtf16! - 5, p.sourceEndUtf16!) } : p));
    expect(pieceViolations(text, section, overlap).some(v => /gap or overlap/.test(v))).toBe(true);
  });

  test('a terminating newline counted on the NEXT line is caught', () => {
    const line = lineOracle(text);
    const wrong = good.map(p => ({ ...p, lineEnd: line(p.sourceEndUtf16!) })); // end instead of end - 1
    expect(wrong.some((p, i) => p.lineEnd !== good[i].lineEnd)).toBe(true); // the mutation changed something
    expect(pieceViolations(text, section, wrong).some(v => /lineEnd/.test(v))).toBe(true);
  });

  test('CRLF counted as two line breaks is caught', () => {
    const crlfText = unitsOf('windows line of text\r\n', 6000);
    const crlfChunker = getChunker('plaintext');
    const [crlfSection] = crlfChunker.parseSections(crlfText);
    const crlfGood = crlfChunker.chunkSection(crlfSection);
    expect(pieceViolations(crlfText, crlfSection, crlfGood)).toEqual([]);
    const doubled = crlfGood.map(p => ({
      ...p,
      lineStart: 1 + [...crlfText.slice(0, p.sourceStartUtf16!)].filter(c => c === '\n' || c === '\r').length,
    }));
    expect(pieceViolations(crlfText, crlfSection, doubled).some(v => /lineStart/.test(v))).toBe(true);
  });

  test('a cut inside a surrogate pair is caught', () => {
    const astral = `${'a'.repeat(2047)}\u{1F600}${'b'.repeat(100)}`;
    const fake: FileSection = { sectionKey: 'k', sectionHeading: 'h', content: astral, lineStart: 1, lineEnd: 1, sourceStartUtf16: 0, sourceEndUtf16: astral.length };
    const bad: Piece[] = [
      { chunkContent: astral.slice(0, 2048), lineStart: 1, lineEnd: 1, chunkIndex: 0, sourceStartUtf16: 0, sourceEndUtf16: 2048 },
      { chunkContent: astral.slice(2048), lineStart: 1, lineEnd: 1, chunkIndex: 1, sourceStartUtf16: 2048, sourceEndUtf16: astral.length },
    ];
    expect(pieceViolations(astral, fake, bad).some(v => /splits a surrogate pair/.test(v))).toBe(true);
    expect(fileViolations(astral, 'plaintext')).toEqual([]); // the real chunker moves the cut back one unit
  });

  test('a section that does not tile the text is caught', () => {
    const sections = getChunker('markdown').parseSections('# A\nx\n# B\ny\n');
    expect(sectionViolations('# A\nx\n# B\ny\n', sections)).toEqual([]);
    expect(sectionViolations('# A\nx\n# B\ny\n', sections.slice(1)).some(v => /starts at/.test(v))).toBe(true);
    expect(sectionViolations('# A\nx\n# B\ny\n', [{ ...sections[0], content: '# A\nx' }, sections[1]]).some(v => /content is not/.test(v))).toBe(true);
  });
});

// ─── splitFileSpans ───────────────────────────────────────────

const lengths = (spans: readonly TextSpan[]) => spans.map(s => s.end - s.start);

/** Seeded synthetic prose, as the review probe generated it (150-700 unit paragraphs, some inner line breaks). */
function proseGenerator(seed0: number) {
  let seed = seed0;
  const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const WORDS = 'state model entry file index search vector chunk source reconcile layout scope policy evidence report relay proposal session agent ranking'.split(' ');
  const sentence = () => { const n = 6 + Math.floor(next() * 14); const w: string[] = []; for (let i = 0; i < n; i++) w.push(WORDS[Math.floor(next() * WORDS.length)]); return `${w.join(' ')}.`; };
  const paragraph = () => { const target = 150 + Math.floor(next() * 550); let p = ''; while (p.length < target) { p += (p ? (next() < 0.3 ? '\n' : ' ') : '') + sentence(); } return p; };
  const paragraphs = (units: number) => { const out: string[] = []; let len = 0; while (len < units) { const p = paragraph(); out.push(p); len += p.length + 2; } return out; };
  return { sentence, paragraph, paragraphs };
}

describe('splitFileSpans: greedy, then the final two pieces re-split balanced', () => {
  test('deterministic layouts (derived from the recipe, matching the review probe)', () => {
    const lay = (n: number) => lengths(splitFileSpans('a'.repeat(n)));
    expect(lay(0)).toEqual([]);
    expect(lay(1)).toEqual([1]);
    expect(lay(2047)).toEqual([2047]);
    expect(lay(2048)).toEqual([2048]);
    expect(lay(2049)).toEqual([1024, 1025]); // greedy would leave [2048, 1]
    expect(lay(3548)).toEqual([1774, 1774]); // greedy [2048, 1500]
    expect(lay(4096)).toEqual([2048, 2048]);
    expect(lay(4097)).toEqual([2048, 1024, 1025]);
    expect(lay(6000)).toEqual([2048, 1976, 1976]); // only the last two of greedy [2048, 2048, 1904] move
    expect(lay(6145)).toEqual([2048, 2048, 1024, 1025]);
  });

  test('always: even a final pair that needs no change by any size rule is re-split (no threshold)', () => {
    const text = 'a'.repeat(3548);
    expect(lengths(splitTextSpans(text))).toEqual([2048, 1500]); // a "rebalance only a tiny last piece" variant would stop here
    expect(lengths(splitFileSpans(text))).toEqual([1774, 1774]);
  });

  test('only the final two pieces: every earlier greedy piece is unchanged, the tail is the balanced split of the suffix', () => {
    const gen = proseGenerator(31337);
    for (let i = 0; i < 12; i++) {
      const text = gen.paragraphs(6000 + i * 3000).join('\n\n');
      const greedy = splitTextSpans(text);
      const wrapped = splitFileSpans(text);
      expect(greedy.length).toBeGreaterThanOrEqual(3);
      const keep = greedy.length - 2;
      expect(wrapped.slice(0, keep).map(s => [s.start, s.end])).toEqual(greedy.slice(0, keep).map(s => [s.start, s.end]));
      const tailStart = greedy[keep].start;
      const balanced = splitBalancedSpans(text.slice(tailStart)).map(s => [tailStart + s.start, tailStart + s.end]);
      expect(wrapped.slice(keep).map(s => [s.start, s.end])).toEqual(balanced);
      expect(wrapped.map(s => s.index)).toEqual(wrapped.map((_, n) => n));
      expect(checkSpans(text, wrapped)).toBeNull();
    }
  });

  test('append-prefix: pieces before the old final pair survive an append; a whole-interval balanced layout moves them', () => {
    const wholeIntervalBalanced = (t: string) => splitBalancedSpans(t); // the MUTATION: not what the CP chose
    // Property: every piece ending at or before P (the start of the OLD greedy final pair) is unchanged, and P is still a cut.
    const prefixKept = (before: string, after: string, layout: (t: string) => readonly TextSpan[]) => {
      const greedy = splitTextSpans(before);
      const pivot = greedy.length >= 2 ? greedy[greedy.length - 2].start : 0;
      const oldPrefix = layout(before).filter(s => s.end <= pivot);
      const newLayout = layout(after);
      const newPrefix = newLayout.filter(s => s.end <= pivot);
      const same = oldPrefix.length === newPrefix.length && oldPrefix.every((s, n) => s.start === newPrefix[n].start && s.end === newPrefix[n].end);
      return same && (pivot === 0 || newLayout.some(s => s.start === pivot));
    };
    let total = 0, wrapperKept = 0, mutantKept = 0, mutantPassesCap = 0;
    for (const seed of [12345, 7, 99, 2024]) {
      for (const units of [20_000, 120_000]) {
        const gen = proseGenerator(seed);
        const before = gen.paragraphs(units).join('\n\n');
        const appends = [
          `${before}\n\n${gen.paragraph()}`,
          `${before}\n${gen.sentence()}`,
          `${before}\n\n# ${gen.sentence()}\n${gen.paragraph()}`,
        ];
        for (const after of appends) {
          total++;
          if (prefixKept(before, after, splitFileSpans)) wrapperKept++;
          if (prefixKept(before, after, wholeIntervalBalanced)) mutantKept++;
          if (checkSpans(after, wholeIntervalBalanced(after)) === null) mutantPassesCap++;
        }
      }
    }
    expect(total).toBe(24);
    expect(wrapperKept).toBe(total);          // the recipe keeps the prefix every time
    expect(mutantPassesCap).toBe(total);      // the mutation is valid by tiling and cap...
    expect(mutantKept).toBeLessThan(total);   // ...and only the append-prefix property exposes it
  });

  test('fuzz: tiling, cap, nonempty pieces and no split pair on separator- and astral-dense texts', () => {
    let seed = 20261028;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
    const alphabet = ['a', 'bb', ' ', '  ', '\n', '\n\n', '\r\n', '. ', '; ', '## ', '**x**\n', '\u{1F600}', '\u00e9', '\t'];
    for (let n = 0; n < 300; n++) {
      let text = '';
      const target = Math.floor(rnd() * 14_000);
      while (text.length < target) text += alphabet[Math.floor(rnd() * alphabet.length)];
      const spans = splitFileSpans(text);
      expect(checkSpans(text, spans)).toBeNull();
      expect(spans.every(s => s.end > s.start && s.end - s.start <= CAP)).toBe(true);
      expect(spans.map(s => text.slice(s.start, s.end)).join('')).toBe(text);
    }
  });
});

// ─── Composition with the decoder ─────────────────────────────

describe('decoded text is the coordinate system', () => {
  test('UTF-16LE with a BOM: offsets index the decoded text (no BOM unit), pieces tile it, lines are exact', () => {
    const source = `# Title\r\nbody ${'word \u{1F600} '.repeat(900)}\r\n## Next\r\ntail\r\n`;
    const bytes = new Uint8Array((source.length + 1) * 2);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0xfeff, true);
    for (let i = 0; i < source.length; i++) view.setUint16((i + 1) * 2, source.charCodeAt(i), true);
    const decoded = decodeFileSource(bytes);
    expect(decoded.text).toBe(source);
    expect(decoded.encoding).toBe('utf-16le');
    const chunker = getChunker('markdown');
    const sections = chunker.parseSections(decoded.text, 'notes.md');
    expect(sections.map(s => s.sectionHeading)).toEqual(['# Title', '## Next']);
    expect(sections[0].sourceStartUtf16).toBe(0); // the first heading is at offset 0: the BOM is not part of the text
    expect(fileViolations(decoded.text, 'markdown')).toEqual([]);
  });

  test('a lossy UTF-8 decode is still tiled exactly over the replaced text', () => {
    const bytes = new Uint8Array([...new TextEncoder().encode('# H\nbad '), 0xff, ...new TextEncoder().encode(' byte\n')]);
    const decoded = decodeFileSource(bytes);
    expect(decoded.decodeLossy).toBe(true);
    expect(decoded.text).toBe('# H\nbad \ufffd byte\n');
    expect(fileViolations(decoded.text, 'markdown')).toEqual([]);
  });
});
