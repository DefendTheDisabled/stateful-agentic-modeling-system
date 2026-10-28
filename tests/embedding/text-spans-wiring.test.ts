/**
 * CP-stm-111: wiring guard for the ported CP-101 span primitives (src/embedding/text-spans.ts).
 *
 * The primitives are a frozen, pure port (their behaviour is pinned by cp101-text-spans.test.ts and
 * cp101-balanced-spans.test.ts, whose expectations are the CP-101 reference outputs). This file pins only what
 * the port added: the module's single import, and that the span bound is the broker's embedding input bound.
 * Author: Assistant-Sonnet 2026-10-28T01:18-05:00
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TEXT_CHARS } from '../../src/embedding/broker/protocol.js';
import { checkSpans, splitBalancedSpans, splitTextSpans } from '../../src/embedding/text-spans.js';

/** Every module specifier a source file imports, re-exports from, dynamically imports or requires, in order. */
function moduleSpecifiers(source: string): string[] {
  const found: Array<{ at: number; specifier: string }> = [];
  const shapes = [
    /^[ \t]*(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gm, // import/export ... from '...' (multi-line allowed)
    /^[ \t]*import\s*['"]([^'"]+)['"]/gm,                          // bare side-effect import
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                       // dynamic import('...')
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                      // require('...')
  ];
  for (const shape of shapes) for (const m of source.matchAll(shape)) found.push({ at: m.index!, specifier: m[1] });
  return found.sort((a, b) => a.at - b.at).map(f => f.specifier);
}

describe('CP-111 port of the CP-101 span primitives: wiring', () => {
  test('the module imports nothing but the broker input bound', () => {
    const source = readFileSync(join(import.meta.dir, '../../src/embedding/text-spans.ts'), 'utf8');
    expect(moduleSpecifiers(source)).toEqual(['./broker/protocol.js']);
  });

  test('the import scan sees every import shape (negative controls for the scan above)', () => {
    expect(moduleSpecifiers("import { a } from './x.js';\nimport type { B } from './y.js';")).toEqual(['./x.js', './y.js']);
    expect(moduleSpecifiers("import {\n  a,\n  b,\n} from '../lifecycle/entry-chunk-run.js';")).toEqual(['../lifecycle/entry-chunk-run.js']);
    expect(moduleSpecifiers("import './side-effect.js';")).toEqual(['./side-effect.js']);
    expect(moduleSpecifiers("export * from './z.js';\nexport { q } from './w.js';")).toEqual(['./z.js', './w.js']);
    expect(moduleSpecifiers("const m = await import('./late.js');\nconst r = require('node:fs');")).toEqual(['./late.js', 'node:fs']);
    expect(moduleSpecifiers("// import { fake } from './comment.js' is not at a line start\nconst s = 1;")).toEqual([]);
  });

  test('the span bound is the broker input bound, 2,048 UTF-16 units (CP-111 layout and cost depend on it)', () => {
    expect(MAX_TEXT_CHARS).toBe(2048);
    // The defaults of all three entry points follow it: exactly the bound is one span, one unit more is not.
    const atBound = 'a'.repeat(MAX_TEXT_CHARS), overBound = 'a'.repeat(MAX_TEXT_CHARS + 1);
    expect(splitTextSpans(atBound)).toHaveLength(1);
    expect(splitBalancedSpans(atBound)).toHaveLength(1);
    expect(splitTextSpans(overBound)).toHaveLength(2);
    expect(splitBalancedSpans(overBound)).toHaveLength(2);
    expect(checkSpans(atBound, [{ index: 0, start: 0, end: MAX_TEXT_CHARS }])).toBeNull();
    expect(checkSpans(overBound, [{ index: 0, start: 0, end: MAX_TEXT_CHARS + 1 }])).toMatch(/length/);
  });
});
