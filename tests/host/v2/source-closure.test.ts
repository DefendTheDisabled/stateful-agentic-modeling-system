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

test('packet-f2 source closure discriminates the actual fc6517bb import, internal paths and commented lookalikes', () => {
  const file = resolve(src, 'plugin/file-search-regime.ts');
  const old = Bun.spawnSync(['git', 'show', 'fc6517bbb62ea58cbe3339a98f1c41991f4a57ab:src/plugin/file-search-regime.ts'], { cwd: root });
  expect(old.exitCode).toBe(0);
  expect(escapes(file, old.stdout.toString()).map(row => row.import)).toEqual(['../../package.json']);
  expect(escapes(file, "import { x } from '../constants.js'; // import z from '../../package.json'\n")).toEqual([]);
  for (const text of ["export { x } from '../../package.json'", "const x = import('../../package.json')", "const x = require('../../package.json')"])
    expect(escapes(file, text).map(row => row.import)).toEqual(['../../package.json']);
});
