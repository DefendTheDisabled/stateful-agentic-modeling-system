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
import { pathToFileURL } from 'node:url';
import { opencodeCore, PACKAGE_ROOT, rootOf, skipWithout } from '../../fixtures/external-material.js';
import { SAMS_PACKAGE_VERSION } from '../../../src/constants.js';
import { version } from '../../../package.json';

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

test('packet source version mirrors authoritative package metadata', () => {
  expect(SAMS_PACKAGE_VERSION).toBe(version);
});

const PARTS = ['server', 'rpc', 'tui'] as const;

test('the root entry files hand OpenCode the v2 host parts', async () => {
  for (const part of PARTS) {
    const entry = await import(pathToFileURL(join(PACKAGE_ROOT, `${part}.ts`)).href);
    const source = await import(pathToFileURL(join(PACKAGE_ROOT, 'src/host/v2', `${part}.ts`)).href);
    expect(entry.default).toBe(source.default);
  }
});

const CORE = opencodeCore();
test.skipIf(skipWithout(CORE, import.meta.path, "OpenCode's own directory resolution"))(
  'OpenCode resolves this directory to its root server, rpc and tui files', async () => {
    const from = join(rootOf(CORE), 'packages/core/test/plugin');
    const { Host } = await import(pathToFileURL(Bun.resolveSync('@opencode/plugin/host', from)).href);
    const entries = Host.resolve({ directory: PACKAGE_ROOT });
    for (const part of PARTS) expect(entries[part]).toBe(pathToFileURL(join(PACKAGE_ROOT, `${part}.ts`)).href);
  });
