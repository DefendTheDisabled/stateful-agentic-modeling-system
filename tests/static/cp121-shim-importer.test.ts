import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
test('exec-capable Linux table has exactly the shim importer; a second real import is discriminated', () => {
  const root = join(import.meta.dir, '../../src');
  const paths = [...new Bun.Glob('**/*.ts').scanSync({ cwd: root })].sort();
  const importers = (seeded: boolean) => paths.filter(path => {
    const text = readFileSync(join(root, path), 'utf8') + (seeded && path.replaceAll('\\', '/') === 'embedding/broker/worker-llama.ts'
      ? "\nimport './ffi-linux-exec.js';\n" : '');
    return ts.preProcessFile(text).importedFiles.some(source => /(?:^|\/)ffi-linux-exec\.js$/.test(source.fileName));
  }).map(path => path.replaceAll('\\', '/'));
  expect(importers(false)).toEqual(['embedding/broker/llama-shim.ts']);
  expect(importers(true)).toEqual(['embedding/broker/llama-shim.ts', 'embedding/broker/worker-llama.ts']);
});
