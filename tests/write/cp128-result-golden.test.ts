/**
 * CP-stm-128 A4, first bullet: a write that gives no links, on a database holding none, returns exactly the shape the
 * base returned (sams-3.x c4dd84d1, before any CP-128 change): same keys, same order, supersedes and text-changing
 * updates included. So `links` (and `linked_from` inside it) is absent when there is nothing to report.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resultShapes, SCENARIOS } from './cp128-result-shapes.js';

const golden = JSON.parse(readFileSync(join(import.meta.dir, '..', 'fixtures', 'cp128', 'result-shapes-golden.json'), 'utf8'));

test('A4: the golden file covers every scenario and was taken from the base', () => {
  expect(golden.generated_from).toBe('c4dd84d1121d2c2a954542f2313faa4b41ac1f63');
  expect(Object.keys(golden.shapes)).toEqual(Object.keys(SCENARIOS));
});

test('A4: every write without links keeps the base result shape, key order included', async () => {
  const shapes = await resultShapes();
  for (const name of Object.keys(SCENARIOS)) {
    // Compared as text so key order counts.
    expect(`${name}: ${JSON.stringify(shapes[name])}`).toBe(`${name}: ${JSON.stringify(golden.shapes[name])}`);
  }
});
