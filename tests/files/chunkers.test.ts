/**
 * Tests for File Chunkers (§3.22)
 */

import { describe, test, expect } from 'bun:test';
import {
  MarkdownChunker,
  TypeScriptChunker,
  PythonChunker,
  PlaintextChunker,
  getChunker,
} from '../../src/files/chunkers.js';

// ─── MarkdownChunker ──────────────────────────────────────────

describe('MarkdownChunker', () => {
  const chunker = new MarkdownChunker();

  test('detects H1-H4 headings', () => {
    const content = '# H1\nContent 1\n## H2\nContent 2\n### H3\nContent 3\n#### H4\nContent 4';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(4);
    expect(sections[0].sectionKey).toBe('H1');
    expect(sections[1].sectionKey).toBe('H2');
    expect(sections[2].sectionKey).toBe('H3');
    expect(sections[3].sectionKey).toBe('H4');
  });

  test('section key = heading text', () => {
    const content = '# My Section Title\nSome content here';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('My Section Title');
  });

  test('preamble before first heading → __preamble__', () => {
    const content = 'Some preamble text\n\n# First Heading\nContent';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('__preamble__');
    expect(sections[0].content).toContain('preamble text');
    expect(sections[1].sectionKey).toBe('First Heading');
  });

  test('duplicate headings → disambiguated with __2, __3', () => {
    const content = '# Section\nContent A\n# Section\nContent B\n# Section\nContent C';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('Section');
    expect(sections[1].sectionKey).toBe('Section__2');
    expect(sections[2].sectionKey).toBe('Section__3');
  });

  test('file with no headings → single __file__ section', () => {
    const content = 'Just plain text\nwith no headings';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);
    expect(sections[0].sectionKey).toBe('__file__');
  });

  test('empty content → no sections', () => {
    const sections = chunker.parseSections('');
    expect(sections).toHaveLength(0);
  });

  test('oversized sections split at paragraph boundaries', () => {
    const longContent = Array(200).fill('This is a paragraph with enough text to matter.').join('\n\n');
    const content = `# Big Section\n${longContent}`;
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(1);

    const chunks = chunker.chunkSection(sections[0], 64); // Small target to force splitting
    expect(chunks.length).toBeGreaterThan(1);
    // All chunks should have valid content
    for (const c of chunks) {
      expect(c.chunkContent.length).toBeGreaterThan(0);
    }
  });

  test('section heading includes the # prefix', () => {
    const content = '## Design Decisions\nContent here';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionHeading).toBe('## Design Decisions');
  });
});

// ─── TypeScriptChunker ────────────────────────────────────────

describe('TypeScriptChunker', () => {
  const chunker = new TypeScriptChunker();

  test('detects export function', () => {
    const content = `import { foo } from 'bar';\n\nexport function myFunc() {\n  return 1;\n}`;
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0].sectionKey).toBe('__preamble__');
    expect(sections[1].sectionKey).toBe('myFunc');
  });

  test('detects async function', () => {
    const content = `async function fetchData() {\n  return await fetch('url');\n}`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('fetchData');
  });

  test('detects class', () => {
    const content = `export class MyClass {\n  constructor() {}\n}`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('MyClass');
  });

  test('detects interface', () => {
    const content = `export interface Config {\n  name: string;\n}`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('Config');
  });

  test('detects type alias', () => {
    const content = `export type Status = 'active' | 'inactive';`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('Status');
  });

  test('detects enum', () => {
    const content = `export enum Color {\n  Red,\n  Blue,\n}`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('Color');
  });

  test('detects const/let/var', () => {
    const content = `export const MAX_SIZE = 100;`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('MAX_SIZE');
  });

  test('arrow function exports → key is variable name', () => {
    const content = `export const handler = (req: any) => {\n  return 'ok';\n};`;
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('handler');
  });

  test('multiple declarations in file → multiple sections', () => {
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
    expect(sections.length).toBeGreaterThanOrEqual(3); // preamble + foo + bar + Baz
    const keys = sections.map(s => s.sectionKey);
    expect(keys).toContain('foo');
    expect(keys).toContain('bar');
    expect(keys).toContain('Baz');
  });

  test('pre-declaration imports → __preamble__', () => {
    const content = "import fs from 'fs';\nimport path from 'path';\n\nexport function main() {}";
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('__preamble__');
    expect(sections[0].content).toContain("import fs from 'fs'");
  });
});

// ─── PythonChunker ────────────────────────────────────────────

describe('PythonChunker', () => {
  const chunker = new PythonChunker();

  test('detects def at zero indentation', () => {
    const content = 'def my_function():\n    return 42';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('my_function');
  });

  test('detects class at zero indentation', () => {
    const content = 'class MyClass:\n    def __init__(self):\n        pass';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('MyClass');
  });

  test('detects async def', () => {
    const content = 'async def fetch_data():\n    return await get()';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('fetch_data');
  });

  test('indented def (method) → part of enclosing section', () => {
    const content = 'class Foo:\n    def bar(self):\n        pass\n    def baz(self):\n        pass';
    const sections = chunker.parseSections(content);
    // Only the class should be a section; indented methods are part of it
    expect(sections).toHaveLength(1);
    expect(sections[0].sectionKey).toBe('Foo');
    expect(sections[0].content).toContain('def bar');
    expect(sections[0].content).toContain('def baz');
  });

  test('pre-declaration imports → __preamble__', () => {
    const content = 'import os\nimport sys\n\ndef main():\n    pass';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionKey).toBe('__preamble__');
    expect(sections[1].sectionKey).toBe('main');
  });
});

// ─── PlaintextChunker ─────────────────────────────────────────

describe('PlaintextChunker', () => {
  const chunker = new PlaintextChunker();

  test('paragraph-based splitting', () => {
    const content = 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(3);
    expect(sections[0].sectionKey).toBe('__paragraph_0');
    expect(sections[1].sectionKey).toBe('__paragraph_1');
    expect(sections[2].sectionKey).toBe('__paragraph_2');
  });

  test('section heading = first 80 chars of content', () => {
    const content = 'A short paragraph.\n\nAnother one.';
    const sections = chunker.parseSections(content);
    expect(sections[0].sectionHeading).toBe('A short paragraph.');
  });

  test('empty paragraphs are skipped', () => {
    const content = 'First\n\n\n\nSecond';
    const sections = chunker.parseSections(content);
    expect(sections).toHaveLength(2);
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
