/**
 * Tests for File Chunkers (§3.22; CP-stm-111 3.1-3.3)
 * Edited by: Assistant-Sonnet 2026-10-28T01:46-05:00 — assertions the recipe intentionally changes: sections are exact
 * untrimmed intervals (headings stay in the body), keys are tagged hashes, plaintext is one interval, there is no
 * chunk target argument. The exactness/locator matrix, mutation controls and splitFileSpans are in file-spans.test.ts.
 */

import { describe, test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  MarkdownChunker,
  TypeScriptChunker,
  PythonChunker,
  PlaintextChunker,
  getChunker,
  isAtxHeadingLine,
  plaintextSectionLabel,
  buildSectionKey,
  boundSectionLabel,
  SECTION_LABEL_MAX_UNITS,
} from '../../src/files/chunkers.js';
import type { FileSection } from '../../src/types.js';

const digest = (label: string) => createHash('sha256').update(label, 'utf8').digest('hex');
/** The key the contract describes, computed independently of the production helper. */
const keyOf = (kind: string, label: string, occurrence = 1) => `${kind}:${digest(label)}:${occurrence}`;
const KEY_SHAPE = /^(preamble|heading|declaration|file|text):[0-9a-f]{64}:[1-9][0-9]*$/;
const headings = (sections: FileSection[]) => sections.map(s => s.sectionHeading);
const joined = (sections: FileSection[]) => sections.map(s => s.content).join('');

// ─── MarkdownChunker ──────────────────────────────────────────

describe('MarkdownChunker', () => {
  const chunker = new MarkdownChunker();

  test('detects H1-H4 headings and not H5', () => {
    const content = '# H1\nContent 1\n## H2\nContent 2\n### H3\nContent 3\n#### H4\nContent 4\n##### H5\nContent 5';
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['# H1', '## H2', '### H3', '#### H4']);
    expect(sections.map(s => s.sectionKey)).toEqual(['# H1', '## H2', '### H3', '#### H4'].map(h => keyOf('heading', h)));
    expect(sections[3].content).toContain('##### H5'); // not a boundary: it stays in the H4 section
  });

  test('the label is the heading line with its # marks; the key is the tagged hash of that full label', () => {
    const sections = chunker.parseSections('## Design Decisions\nContent here');
    expect(sections).toHaveLength(1);
    expect(sections[0].sectionHeading).toBe('## Design Decisions');
    expect(sections[0].sectionKey).toBe(keyOf('heading', '## Design Decisions'));
    expect(sections[0].sectionKey).toMatch(KEY_SHAPE);
    expect(sections[0].sectionKey).toBe(buildSectionKey('heading', '## Design Decisions', 1));
    expect(sections[0]).toMatchObject({ labelFullLength: 19, labelTruncated: false });
  });

  test('every heading, separator and blank line is in exactly one section body, untrimmed', () => {
    const content = '# A\nx\n\n\n## B\ny\n\n';
    const sections = chunker.parseSections(content);
    expect(sections.map(s => s.content)).toEqual(['# A\nx\n\n\n', '## B\ny\n\n']);
    expect(joined(sections)).toBe(content);
    expect(sections.map(s => [s.sourceStartUtf16, s.sourceEndUtf16])).toEqual([[0, 8], [8, 16]]);
    expect(sections.map(s => [s.lineStart, s.lineEnd])).toEqual([[1, 4], [5, 7]]);
  });

  test('a preamble before the first heading is its own section, untrimmed', () => {
    const content = 'Some preamble text\n\n# First Heading\nContent';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ sectionHeading: '(preamble)', content: 'Some preamble text\n\n', sourceStartUtf16: 0, lineStart: 1, lineEnd: 2 });
    expect(sections[0].sectionKey).toBe(keyOf('preamble', '(preamble)'));
    expect(sections[1].sectionHeading).toBe('# First Heading');
    expect(joined(sections)).toBe(content);
  });

  test('a blank preamble joins the first heading section instead of becoming an empty chunk', () => {
    const content = '\n  \n# Title\nbody\n';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ content, sourceStartUtf16: 0, sourceEndUtf16: content.length, lineStart: 1, lineEnd: 4 });
  });

  test('duplicate headings get occurrences 1, 2, 3 under one tag', () => {
    const sections = chunker.parseSections('# Section\nContent A\n# Section\nContent B\n# Section\nContent C');
    expect(sections.map(s => s.sectionKey)).toEqual([1, 2, 3].map(n => keyOf('heading', '# Section', n)));
  });

  test('suffix-like headings do not collide (the pre-CP-111 "__2" suffix scheme did)', () => {
    const sections = chunker.parseSections('# A\n1\n# A\n2\n# A__2\n3');
    const keys = sections.map(s => s.sectionKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual([keyOf('heading', '# A', 1), keyOf('heading', '# A', 2), keyOf('heading', '# A__2', 1)]);
  });

  test('a file with no headings is one "(file)" section holding the whole text', () => {
    const content = 'Just plain text\nwith no headings\n';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ sectionHeading: '(file)', content, sourceStartUtf16: 0, sourceEndUtf16: content.length });
    expect(sections[0].sectionKey).toBe(keyOf('file', '(file)'));
  });

  test('empty and whitespace-only content have no sections', () => {
    for (const blank of ['', ' ', '\n', ' \t\r\n\r\n  ', '\u00a0\u2003\ufeff']) {
      expect(chunker.parseSections(blank)).toHaveLength(0);
    }
  });

  test('CRLF files: headings are found, CRLF stays in the body, a CRLF is one line break', () => {
    const content = '# A\r\nbody\r\n## B\r\nmore\r\n';
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['# A', '## B']); // no trailing CR in the label
    expect(sections.map(s => s.content)).toEqual(['# A\r\nbody\r\n', '## B\r\nmore\r\n']);
    expect(sections.map(s => [s.lineStart, s.lineEnd])).toEqual([[1, 2], [3, 4]]);
    // The pre-CP-111 pattern rejected every CRLF heading line; confirm that is what changed.
    expect(/^(#{1,4})\s+(.+)$/.test('# A\r')).toBe(false);
  });

  test('oversized sections are split into exact pieces of at most 2,048 units', () => {
    const longContent = Array(200).fill('This is a paragraph with enough text to matter.').join('\n\n');
    const content = `# Big Section\n${longContent}`;
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    const pieces = chunker.chunkSection(sections[0]);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.chunkContent.length).toBeGreaterThan(0);
      expect(piece.chunkContent.length).toBeLessThanOrEqual(2048);
    }
    expect(pieces.map(p => p.chunkContent).join('')).toBe(sections[0].content);
    expect(pieces.map(p => p.chunkIndex)).toEqual(pieces.map((_, i) => i));
  });
});

describe('MarkdownChunker: fenced code', () => {
  const chunker = new MarkdownChunker();
  const real = (content: string) => headings(chunker.parseSections(content));

  test('a # line inside a ``` fence is code, not a heading', () => {
    const content = '# Real\ntext\n```bash\n# not a heading\n## nor this\n```\n# Real 2\nend';
    expect(real(content)).toEqual(['# Real', '# Real 2']);
    expect(chunker.parseSections(content)[0].content).toContain('# not a heading');
  });

  test('a ~~~ fence works the same, and only a fence of the same character closes it', () => {
    expect(real('# A\n~~~\n# x\n```\n# y\n~~~\n# B')).toEqual(['# A', '# B']);
  });

  test('the closing fence must be at least as long as the opening one', () => {
    expect(real('# A\n````\n# x\n```\n# still code\n````\n# B')).toEqual(['# A', '# B']);
    expect(real('# A\n```\n# x\n````\n# B')).toEqual(['# A', '# B']); // a longer closing fence closes, so "# B" is outside it
  });

  test('an unclosed fence runs to the end of the file (CommonMark), hiding later headings', () => {
    expect(real('# One\n~~~\n# hidden\n## hidden too')).toEqual(['# One']);
  });

  test('up to three spaces of indent still open and close a fence; four do not', () => {
    expect(real('# A\n   ```\n# x\n   ```\n# B')).toEqual(['# A', '# B']);
    // Four spaces: an indented code block line, not a fence, so "# real" is a heading.
    expect(real('# A\n    ```\n# real\n    ```')).toEqual(['# A', '# real']);
  });

  test('a backtick opener whose info string holds a backtick is inline code, not a fence', () => {
    expect(real('# A\n```js `x`\n# H\n')).toEqual(['# A', '# H']);
  });

  test('CRLF fences', () => {
    expect(real('# A\r\n```\r\n# x\r\n```\r\n# B\r\n')).toEqual(['# A', '# B']);
  });
});

describe('MarkdownChunker: heading predicate', () => {
  test('isAtxHeadingLine equals the pre-CP-111 pattern on every short string over the interesting alphabet', () => {
    const legacy = /^(#{1,4})\s+(.+)$/;
    const alphabet = ['#', ' ', '\t', 'a', '\r', '\u2028', '\u00a0'];
    let checked = 0, headingCount = 0;
    const mismatches: string[] = [];
    const walk = (prefix: string, depth: number) => {
      const expected = legacy.test(prefix);
      if (isAtxHeadingLine(prefix) !== expected && mismatches.length < 5) mismatches.push(JSON.stringify(prefix));
      checked++;
      if (expected) headingCount++;
      if (depth === 0) return;
      for (const unit of alphabet) walk(prefix + unit, depth - 1);
    };
    walk('', 6);
    expect(mismatches).toEqual([]);
    expect(checked).toBe((7 ** 7 - 1) / 6); // every string of length 0..6
    expect(headingCount).toBeGreaterThan(1000); // the comparison saw both outcomes in volume
  });

  test('a long whitespace run is decided in linear time (the pattern backtracked quadratically)', () => {
    const adversarial = `#${' '.repeat(400_000)}x\u2028y`;
    const started = performance.now();
    isAtxHeadingLine(adversarial);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// ─── TypeScriptChunker ────────────────────────────────────────

describe('TypeScriptChunker', () => {
  const chunker = new TypeScriptChunker();
  const decl = (name: string) => keyOf('declaration', name);

  test('detects export function after a preamble', () => {
    const content = `import { foo } from 'bar';\n\nexport function myFunc() {\n  return 1;\n}`;
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ sectionHeading: '(imports & module-level)', sectionKey: keyOf('preamble', '(imports & module-level)') });
    expect(sections[0].content).toBe(`import { foo } from 'bar';\n\n`);
    expect(sections[1]).toMatchObject({ sectionHeading: 'myFunc', sectionKey: decl('myFunc') });
    expect(sections[1].content).toBe('export function myFunc() {\n  return 1;\n}'); // the declaration line is in the body
  });

  test('detects async function, class, interface, type alias, enum, const and arrow-function exports', () => {
    const cases: Array<[string, string]> = [
      ['async function fetchData() {\n  return await fetch(\'url\');\n}', 'fetchData'],
      ['export class MyClass {\n  constructor() {}\n}', 'MyClass'],
      ['export interface Config {\n  name: string;\n}', 'Config'],
      ["export type Status = 'active' | 'inactive';", 'Status'],
      ['export enum Color {\n  Red,\n  Blue,\n}', 'Color'],
      ['export const MAX_SIZE = 100;', 'MAX_SIZE'],
      ["export const handler = (req: any) => {\n  return 'ok';\n};", 'handler'],
    ];
    for (const [content, name] of cases) {
      const sections = chunker.parseSections(content);
      expect(headings(sections)).toEqual([name]);
      expect(sections[0].sectionKey).toBe(decl(name));
      expect(sections[0].content).toBe(content);
    }
  });

  test('multiple declarations in a file make multiple sections that tile it', () => {
    const content = [
      "import { Database } from 'bun:sqlite';",
      '',
      'export function foo() { return 1; }',
      '',
      'export function bar() { return 2; }',
      '',
      'export class Baz { }',
    ].join('\n');
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['(imports & module-level)', 'foo', 'bar', 'Baz']);
    expect(joined(sections)).toBe(content);
  });

  test('indented declarations are not boundaries; a file with no declaration is one "(file)" section', () => {
    expect(headings(chunker.parseSections('function outer() {\n  function inner() {}\n  const x = 1;\n}'))).toEqual(['outer']);
    const sections = chunker.parseSections('// just a comment\nlet\n');
    expect(headings(sections)).toEqual(['(file)']);
    expect(sections[0].content).toBe('// just a comment\nlet\n');
  });

  test('CRLF sources keep their CRLF and find the same declarations', () => {
    const content = "import a from 'a';\r\n\r\nexport function f() {}\r\n\r\nconst g = 1;\r\n";
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['(imports & module-level)', 'f', 'g']);
    expect(joined(sections)).toBe(content);
    expect(sections.map(s => s.lineStart)).toEqual([1, 3, 5]);
  });

  test('a repeated declaration name gets occurrence 2', () => {
    const sections = chunker.parseSections('function dup() {}\nfunction dup() {}\n');
    expect(sections.map(s => s.sectionKey)).toEqual([keyOf('declaration', 'dup', 1), keyOf('declaration', 'dup', 2)]);
  });
});

// ─── PythonChunker ────────────────────────────────────────────

describe('PythonChunker', () => {
  const chunker = new PythonChunker();

  test('detects def, class and async def at zero indentation', () => {
    for (const [content, name] of [
      ['def my_function():\n    return 42', 'my_function'],
      ['class MyClass:\n    def __init__(self):\n        pass', 'MyClass'],
      ['async def fetch_data():\n    return await get()', 'fetch_data'],
    ] as const) {
      const sections = chunker.parseSections(content);
      expect(headings(sections)).toEqual([name]);
      expect(sections[0].sectionKey).toBe(keyOf('declaration', name));
      expect(sections[0].content).toBe(content);
    }
  });

  test('an indented def (method) is part of its enclosing section', () => {
    const content = 'class Foo:\n    def bar(self):\n        pass\n    def baz(self):\n        pass';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    expect(sections[0].sectionHeading).toBe('Foo');
    expect(sections[0].content).toContain('def bar');
    expect(sections[0].content).toContain('def baz');
  });

  test('module-level code before the first declaration is the preamble', () => {
    const content = 'import os\nimport sys\n\ndef main():\n    pass';
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['(module-level)', 'main']);
    expect(sections[0].sectionKey).toBe(keyOf('preamble', '(module-level)'));
    expect(joined(sections)).toBe(content);
  });

  test('CRLF Python', () => {
    const content = 'import os\r\n\r\ndef main():\r\n    pass\r\n';
    const sections = chunker.parseSections(content);
    expect(headings(sections)).toEqual(['(module-level)', 'main']);
    expect(joined(sections)).toBe(content);
  });
});

// ─── PlaintextChunker ─────────────────────────────────────────

describe('PlaintextChunker', () => {
  const chunker = new PlaintextChunker();

  test('a whole file is ONE interval, untrimmed, labelled by its first non-blank line', () => {
    const content = '\n\n  First paragraph.  \nstill first.\n\nSecond paragraph.\n\nThird paragraph.\n';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({
      sectionHeading: 'First paragraph.',
      content,
      sourceStartUtf16: 0,
      sourceEndUtf16: content.length,
      lineStart: 1,
      lineEnd: 8,
    });
    expect(sections[0].sectionKey).toBe(keyOf('text', 'First paragraph.'));
  });

  test('empty and whitespace-only files have no section', () => {
    for (const blank of ['', '\n\n', '   \t\r\n']) expect(chunker.parseSections(blank, 'blank.txt')).toHaveLength(0);
  });

  test('the label falls back to the basename, then "(file)", when there is no non-blank line', () => {
    expect(plaintextSectionLabel('   \n\n', 'dir\\sub/notes.txt')).toBe('notes.txt');
    expect(plaintextSectionLabel('', undefined)).toBe('(file)');
    expect(plaintextSectionLabel('  \n x \n', 'notes.txt')).toBe('x'); // a real first line always wins
  });

  test('positional paragraph numbers are gone: the key follows the label, not the position', () => {
    const a = chunker.parseSections('Title line\n\nbody one\n\nbody two');
    const b = chunker.parseSections('Title line\n\nbody one');
    expect(a).toHaveLength(1);
    expect(a[0].sectionKey).toBe(b[0].sectionKey);
  });
});

// ─── Bounded labels and keys ──────────────────────────────────

describe('bounded labels', () => {
  test('boundSectionLabel never exceeds 512 units and never splits a surrogate pair', () => {
    expect(SECTION_LABEL_MAX_UNITS).toBe(512);
    expect(boundSectionLabel('short')).toBe('short');
    expect(boundSectionLabel('a'.repeat(512))).toHaveLength(512);
    expect(boundSectionLabel('a'.repeat(513))).toHaveLength(512);
    // A pair straddling the cut is dropped whole; a pair ending exactly at the cut is kept.
    expect(boundSectionLabel(`${'a'.repeat(511)}\u{1F600}tail`)).toBe('a'.repeat(511));
    expect(boundSectionLabel(`${'a'.repeat(510)}\u{1F600}tail`)).toBe(`${'a'.repeat(510)}\u{1F600}`);
  });

  test('a plaintext first line of a megabyte is bounded to 512 units; its full length is reported', () => {
    const first = 'x'.repeat(1_000_000);
    const [section] = new PlaintextChunker().parseSections(`${first}\nrest\n`);
    expect(section.sectionHeading).toHaveLength(512);
    expect(section).toMatchObject({ labelFullLength: 1_000_000, labelTruncated: true });
    expect(section.content.startsWith(first)).toBe(true); // the full label is in the body
    expect(section.sectionKey).toBe(keyOf('text', first));
  });

  test('same-prefix huge headings get distinct keys, bounded headings and no per-section megabyte metadata', () => {
    const prefix = 'p'.repeat(600_000);
    const content = `# ${prefix}${'A'.repeat(100_000)}\nbody a\n# ${prefix}${'B'.repeat(100_000)}\nbody b\n`;
    const sections = new MarkdownChunker().parseSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0].sectionHeading).toBe(sections[1].sectionHeading); // identical 512-unit prefix
    expect(sections[0].sectionHeading).toHaveLength(512);
    expect(sections[0].sectionKey).not.toBe(sections[1].sectionKey);
    expect(sections.every(s => s.labelTruncated && s.labelFullLength === 700_002)).toBe(true);
    expect(sections.every(s => KEY_SHAPE.test(s.sectionKey))).toBe(true);
    const metadata = JSON.stringify(sections.map(({ content: _body, ...rest }) => rest));
    expect(metadata.length).toBeLessThan(2_000);
    // Chunks do not repeat labels or keys.
    const piece = new MarkdownChunker().chunkSection(sections[0])[0];
    expect(Object.keys(piece).sort()).toEqual(['chunkContent', 'chunkIndex', 'lineEnd', 'lineStart', 'sourceEndUtf16', 'sourceStartUtf16']);
  });
});

// ─── Interface contract ───────────────────────────────────────

describe('FileChunker contract', () => {
  test('a hand-built legacy section (no offsets) is still chunked, with lines and without fabricated offsets', () => {
    const legacy: FileSection = { sectionKey: 'k', sectionHeading: 'h', content: 'a\nb\nc\n', lineStart: 10, lineEnd: 12 };
    const pieces = new MarkdownChunker().chunkSection(legacy);
    expect(pieces).toEqual([{ chunkContent: 'a\nb\nc\n', lineStart: 10, lineEnd: 12, chunkIndex: 0 }]);
    expect('sourceStartUtf16' in pieces[0]).toBe(false);
  });

  test('a section with no content has no pieces', () => {
    expect(new PlaintextChunker().chunkSection({ sectionKey: 'k', sectionHeading: 'h', content: '', lineStart: 1, lineEnd: 1 })).toEqual([]);
  });

  test('chunk offsets are absolute in the decoded text, not relative to the section', () => {
    const content = '# A\nfirst\n# B\n' + 'word '.repeat(600);
    const chunker = new MarkdownChunker();
    const sections = chunker.parseSections(content);
    const pieces = chunker.chunkSection(sections[1]);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(content.slice(piece.sourceStartUtf16, piece.sourceEndUtf16)).toBe(piece.chunkContent);
    expect(pieces[0].sourceStartUtf16).toBe(sections[1].sourceStartUtf16);
    expect(pieces[0].lineStart).toBe(sections[1].lineStart);
  });
});

// ─── getChunker ───────────────────────────────────────────────

describe('getChunker', () => {
  test('returns correct chunker for each parser type', () => {
    expect(getChunker('markdown').parserType).toBe('markdown');
    expect(getChunker('typescript').parserType).toBe('typescript');
    expect(getChunker('python').parserType).toBe('python');
    expect(getChunker('plaintext').parserType).toBe('plaintext');
  });

  test('unknown parser type falls back to plaintext', () => {
    expect(getChunker('unknown' as any).parserType).toBe('plaintext');
  });
});
