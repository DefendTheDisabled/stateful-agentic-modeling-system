import { expect, test } from 'bun:test';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SEARCH_READER_ADAPTER, SEARCH_READER_IDENTITY, SEARCH_READER_ROOTS, searchReaderClosure, verifySearchReaderClosure } from '../../../scripts/search-reader-closure.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { SearchReader, bindSearchReader } from '../../../src/host/v2/search-reader.js';

const source = resolve(import.meta.dir, '../../..');
const actor = resolve(import.meta.dir, '../../fixtures/search-reader-import-actor.ts');
const ASSETS = ['llama-sentinels-data.json', 'llama-sentinels-4b-data.json', 'llama-sentinels-06b-data.json']
  .map(name => `src/embedding/broker/${name}`);

test('T10/T11: verify the committed closure, all sentinel bytes and a relocated broker-edge control', () => {
  const initial = verifySearchReaderClosure(source);
  const relocated = createIsolatedTestDir('cp107-reader-closure');
  const client = 'src/embedding/broker/client.ts';
  const mainOnly = 'src/core/loop-yield.ts';
  for (const path of [...initial.identityPaths, SEARCH_READER_IDENTITY, client, mainOnly]) {
    const destination = join(relocated, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(source, path), destination);
  }
  expect(verifySearchReaderClosure(relocated)).toEqual(initial);
  const adapter = join(relocated, SEARCH_READER_ADAPTER), adapterBytes = readFileSync(adapter);
  expect(initial.paths).not.toContain(SEARCH_READER_ADAPTER);
  appendFileSync(adapter, '\n');
  const adapterMutation = searchReaderClosure(relocated);
  expect(adapterMutation.paths).toEqual(initial.paths);
  expect(adapterMutation.digest).not.toBe(initial.digest);
  expect(() => verifySearchReaderClosure(relocated)).toThrow('closure digest drift');
  const incumbent = new SearchReader(initial.digest), mixed = new Activation('t11-adapter-only-mismatch');
  expect(() => bindSearchReader(mixed, incumbent, adapterMutation.digest).check()).toThrow('another SAMS build');
  expect(incumbent.status().state).toBe('absent');
  expect(initial.paths).not.toContain(mainOnly);
  appendFileSync(adapter, "import '../../core/loop-yield.js';\n");
  expect(() => searchReaderClosure(relocated)).toThrow('Uncovered search reader adapter dependency');
  writeFileSync(adapter, adapterBytes);
  for (const asset of ASSETS) {
    expect(initial.paths).toContain(asset);
    const path = join(relocated, asset), original = readFileSync(path);
    appendFileSync(path, '\n');
    expect(searchReaderClosure(relocated).digest).not.toBe(initial.digest);
    expect(() => verifySearchReaderClosure(relocated)).toThrow('closure digest drift');
    writeFileSync(path, original);
  }
  const root = join(relocated, SEARCH_READER_ROOTS[0]), original = readFileSync(root, 'utf8');
  const edge = "'../../embedding/broker/client.js'";
  for (const load of [`import ${edge}`, `export * from ${edge}`, `void import(${edge})`, `void require(${edge})`]) {
    writeFileSync(root, `${original}\n${load};\n`);
    expect(() => verifySearchReaderClosure(relocated)).toThrow(`Forbidden search reader dependency: ${client}`);
  }
  for (const access of ['Bun.env', 'import.meta.env', 'Bun.plugin']) {
    writeFileSync(root, `${original}\nvoid ${access};\n`);
    expect(() => verifySearchReaderClosure(relocated)).toThrow(`uninstrumentable search reader API ${access}`);
  }
});

function probe(root: string, roots: readonly string[]) {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', actor, root, ...roots], {
    cwd: root, env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe', timeout: 10000,
  });
  const output = child.stdout.toString().trim();
  if (!output) throw new Error(`T10 actor did not report: ${child.stderr.toString()}`);
  return { exit: child.exitCode, receipt: JSON.parse(output) };
}

test('T10: the Worker entry installs a listener and acknowledges ready; its closure has no other effects', () => {
  const { exit, receipt } = probe(source, SEARCH_READER_ROOTS);
  expect({ exit, error: receipt.importError, effects: receipt.effects }).toEqual({ exit: 0, error: null, effects: [] });
  expect(receipt).toMatchObject({ ok: true, bun: Bun.version, roots: SEARCH_READER_ROOTS });
  expect(receipt.globals.accepted).toEqual(['__samsDebugState']);
  expect(receipt.workerHooks).toEqual(['message', 'ready']);
  expect(receipt.globals.warm).toEqual({ added: [], removed: [], changed: [] });
  expect(receipt.coldMs).toBeLessThanOrEqual(1000);
  expect(receipt.heapUsed).toBeGreaterThan(0);
  expect(receipt.warmMs).toBeGreaterThanOrEqual(0);
}, 15000);

test('T10: importing the main reader neither starts a Worker nor installs a realm slot or listeners', () => {
  const { exit, receipt } = probe(source, ['src/host/v2/search-reader.ts']);
  expect({ exit, error: receipt.importError, effects: receipt.effects }).toEqual({ exit: 0, error: null, effects: [] });
  expect(receipt.workerHooks).toEqual([]);
}, 15000);

test('T10: the actor detects real effect calls, including importer-caught exceptions', () => {
  const root = createIsolatedTestDir('cp107-reader-effects');
  writeFileSync(join(root, 'effect.ts'), `
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
const observe = (f: () => unknown) => { try { f(); } catch {} };
observe(() => readFileSync(import.meta.path));
observe(() => process.env.SAMS_EFFECT_CONTROL);
observe(() => process.cwd());
observe(() => process.chdir('.'));
observe(() => fetch('http://127.0.0.1:1/'));
observe(() => new Database(':memory:'));
setTimeout(() => {}, 0);
process.on('exit', () => {});
Object.assign(globalThis, { [Symbol.for('sams.test-host')]: 1 });
`);
  const { exit, receipt } = probe(root, ['effect.ts']);
  expect(exit).toBe(1);
  expect(receipt.importError).toBeNull();
  expect(Object.keys(receipt.categories).sort()).toEqual(['env', 'fact', 'fs', 'host', 'listener', 'network', 'process', 'sql', 'timer']);
}, 15000);
