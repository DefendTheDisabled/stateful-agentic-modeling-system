/**
 * A public clone of this repository loads as an OpenCode v2 directory plugin.
 *
 * OpenCode resolves a local plugin directory (Core packages/plugin/src/host.ts, resolve()) from the conventional
 * files at its root (server.ts, rpc.ts, tui.ts) unless the directory's package.json has BOTH a name and an
 * `exports` field; then it resolves through the package's exports instead, and `main` is never read. SAMS's
 * package.json has a name, so adding `exports` without the three subpaths would leave a clone with no server part.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../../fixtures/external-material.js';

const ENTRY_SUBPATHS = ['./server', './rpc', './tui'] as const;

/** True when OpenCode will still find the server, rpc and tui parts of a directory with this package.json. */
function entriesResolve(manifest: { name?: unknown; exports?: unknown }): boolean {
  if (typeof manifest.name !== 'string' || manifest.exports === undefined) return true; // root files are used
  const exported = manifest.exports;
  if (typeof exported !== 'object' || exported === null || Array.isArray(exported)) return false; // a bare "." target
  return ENTRY_SUBPATHS.every(subpath => Object.hasOwn(exported, subpath) && (exported as Record<string, unknown>)[subpath] !== null);
}

test('the entry rule tells a loadable package.json from a confusable one', () => {
  expect(entriesResolve({ name: 'sams' })).toBe(true);
  expect(entriesResolve({ exports: { '.': './src/index.ts' } })).toBe(true); // no name: root files are used
  expect(entriesResolve({ name: 'sams', exports: { './server': './server.ts', './rpc': './rpc.ts', './tui': './tui.ts' } })).toBe(true);
  expect(entriesResolve({ name: 'sams', exports: './src/index.ts' })).toBe(false);
  expect(entriesResolve({ name: 'sams', exports: { '.': './src/index.ts' } })).toBe(false);
  expect(entriesResolve({ name: 'sams', exports: { './server': './server.ts', './rpc': './rpc.ts' } })).toBe(false);
  expect(entriesResolve({ name: 'sams', exports: { './server': './server.ts', './rpc': './rpc.ts', './tui': null } })).toBe(false);
});

test("this repository's package.json keeps the server, rpc and tui parts resolvable", () => {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  expect(entriesResolve(manifest)).toBe(true);
});
