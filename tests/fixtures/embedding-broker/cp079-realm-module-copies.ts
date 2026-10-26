/** T-A1 fresh host realm: actual two-copy import, not a test runner's mocked export. */
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EMBEDDING_MODEL_ID } from '../../../src/constants.js';
import { resolveModelsRoot } from '../../../src/embedding/broker/constants.js';
import { bindingForProvider, modelClosureFor } from '../../../src/embedding/broker/execution-profile.js';

// Read/check only; never mutate the supervisor's protected isolation envelope.
const isolationRoot = process.env.SAMS_TEST_ISOLATION_ROOT;
if (process.env.SAMS_TEST_PROCESS !== '1' || isolationRoot === undefined || isolationRoot === '') throw new Error('isolated fixture only');
const cache = resolveModelsRoot();
for (const relative of [...modelClosureFor(bindingForProvider('cpu')!), 'tokenizer.json', 'tokenizer_config.json']) {
  const absolute = join(cache, ...EMBEDDING_MODEL_ID.split('/'), ...relative.split('/'));
  mkdirSync(dirname(absolute), { recursive: true }); writeFileSync(absolute, `fabricated ${relative}`);
}
// File-URL query-busting did not produce independent modules under Bun 1.3.14.
// Physical copies make
// the independent-module premise real, including realm-slot itself and every
// local dependency. Both source trees are byte copies; no candidate file is written.
const original = resolve(import.meta.dir, '../../..');
const roots = ['module-a', 'module-b'].map(name => join(isolationRoot, name));
for (const root of roots) {
  cpSync(join(original, 'src'), join(root, 'src'), { recursive: true, filter: source => !basename(source).startsWith('.env') });
  // Host profile reconstruction reads ONLY these version manifests. No native
  // package is imported, no broker connects, and no full dependency copy is needed.
  for (const packagePath of ['@huggingface/transformers', 'onnxruntime-node']) {
    const relative = join('node_modules', ...packagePath.split('/'), 'package.json');
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    copyFileSync(join(original, relative), join(root, relative));
  }
  for (const relative of ['src/embedding/broker/production.ts', 'src/embedding/broker/realm-slot.ts']) {
    assert.ok(readFileSync(join(root, relative)).equals(readFileSync(join(original, relative))));
  }
}
const [firstModule, secondModule] = await Promise.all(roots.map(root => import(pathToFileURL(join(root, 'src/embedding/broker/production.ts')).href))) as
  [typeof import('../../../src/embedding/broker/production.js'), typeof import('../../../src/embedding/broker/production.js')];
const [firstSlot, secondSlot] = await Promise.all(roots.map(root => import(pathToFileURL(join(root, 'src/embedding/broker/realm-slot.ts')).href))) as
  [typeof import('../../../src/embedding/broker/realm-slot.js'), typeof import('../../../src/embedding/broker/realm-slot.js')];
assert.notEqual(firstModule.composeProductionBroker, secondModule.composeProductionBroker, 'production copies must be independently evaluated');
assert.notEqual(firstSlot.lookupEmbeddingBrokerSlot, secondSlot.lookupEmbeddingBrokerSlot, 'slot copies must also be independently evaluated');
const options = { executionProvider: 'cpu' as const, embeddingMode: 'cpu_only' as const, idleShutdownMs: 300_000, modelsRoot: cache, realmShared: true };
const first = firstModule.composeProductionBroker(options);
const second = secondModule.composeProductionBroker(options);
assert.equal(first.ok, true); assert.equal(second.ok, true);
if (!first.ok || !second.ok) throw new Error('fabricated profile refused');
assert.equal(first.composition, second.composition);
assert.equal(first.composition.client, second.composition.client);
assert.equal(first.composition.providers, second.composition.providers);
const [firstFactory, secondFactory] = await Promise.all(roots.map(root => import(pathToFileURL(join(root, 'src/write/embedding.ts')).href))) as
  [typeof import('../../../src/write/embedding.js'), typeof import('../../../src/write/embedding.js')];
assert.notEqual(firstFactory.createEmbeddingProvider, secondFactory.createEmbeddingProvider);
const factoryOptions = { embedding_device: 'cpu', embedding_broker_enabled: true, embedding_broker_execution_provider: 'cpu', embedding_mode: 'cpu_only', embedding_broker_idle_shutdown_ms: 300_000 } as const; // CP-stm-106 G1: explicit CPU-only mode (2.1)
const firstDefault = firstFactory.createEmbeddingProvider(factoryOptions);
const secondDefault = secondFactory.createEmbeddingProvider(factoryOptions);
assert.equal(firstDefault.foreground, first.composition.providers.foreground);
// The factory intentionally returns a fresh two-field wrapper, not the composition.
// The actual shared resources are the façades (and their single client/mirror).
assert.equal(firstDefault.foreground, secondDefault.foreground);
assert.equal(firstDefault.background, secondDefault.background);
const a = firstModule.composeProductionBroker({ ...options, realmShared: false });
const b = secondModule.composeProductionBroker({ ...options, realmShared: false });
if (!a.ok || !b.ok) throw new Error('bypass refused');
assert.notEqual(a.composition.client, b.composition.client, 'bypass calibrates the sharing observation');
console.log(JSON.stringify({ independentlyLoaded: true, shared: true, bypassDistinct: true }));
