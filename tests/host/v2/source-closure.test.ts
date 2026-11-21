/** Author: Partner-GPT 2026-11-05T07:10:08-06:00 — C1 source-stage guard, not a runtime resolver or sandbox. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '../../..'), src = resolve(root, 'src');
function escapes(file: string, text: string) {
  return ts.preProcessFile(text, true, true).importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith('.')) return []; // Builtins and bare dependencies are in their separately verified closure.
    const target = resolve(dirname(file), fileName), path = relative(src, target);
    return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
      ? [{ file: relative(root, file).replaceAll('\\', '/'), import: fileName, target }] : [];
  });
}

test('packet-f2 source closure: static relative production imports stay under src', async () => {
  const found = [];
  for await (const file of new Bun.Glob('**/*.{ts,tsx,js,mjs,cjs,mts,cts}').scan({ cwd: src, absolute: true }))
    found.push(...escapes(file, readFileSync(file, 'utf8')));
  expect(found).toEqual([]);
});

// The import block of src/plugin/file-search-regime.ts at commit fc6517bb, verbatim: the actual escape the guard
// was written for. Kept here rather than read from Git, so the test needs no particular history.
const FC6517BB_IMPORTS = `import type { Database } from 'bun:sqlite';
import { version } from '../../package.json';
import { SEARCH_RANKING_FAMILY } from '../constants.js';
import { openRegisteredReadDb, resolveRegisteredReadProject } from '../core/federation.js';
import { readFileSourceReceipt } from '../files/source-state.js';
import type { FileRequestSpace } from '../files/search.js';
import { consumerActiveIn8B, consumerReadTable } from '../embedding/space-readers.js';
import type { FileSearchOutput } from '../types.js';
import { observationErrorCode } from './search-observations.js';
`;

test('packet-f2 source closure discriminates the actual fc6517bb import, internal paths and commented lookalikes', () => {
  const file = resolve(src, 'plugin/file-search-regime.ts');
  expect(escapes(file, FC6517BB_IMPORTS).map(row => row.import)).toEqual(['../../package.json']);
  expect(escapes(file, "import { x } from '../constants.js'; // import z from '../../package.json'\n")).toEqual([]);
  for (const text of ["export { x } from '../../package.json'", "const x = import('../../package.json')", "const x = require('../../package.json')"])
    expect(escapes(file, text).map(row => row.import)).toEqual(['../../package.json']);
});
