/** Child fixture: default factory paths with fabricated artifacts, no real broker requests. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EMBEDDING_MODEL_ID } from '../../../src/constants.js';
import { enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { resolveModelsRoot } from '../../../src/embedding/broker/constants.js';
import { bindingForProvider, modelClosureFor } from '../../../src/embedding/broker/execution-profile.js';
import { createEmbeddingProvider, LocalUnavailableEmbeddingProvider } from '../../../src/write/embedding.js';

const isolationRoot = process.env.SAMS_TEST_ISOLATION_ROOT;
if (process.env.SAMS_TEST_PROCESS !== '1' || isolationRoot === undefined || isolationRoot === '') throw new Error('isolated fixture only');
const cache = resolveModelsRoot();
const artifactBase = join(cache, ...EMBEDDING_MODEL_ID.split('/'));
for (const relative of [...modelClosureFor(bindingForProvider('cpu')!), 'tokenizer.json', 'tokenizer_config.json']) {
  const absolute = join(artifactBase, ...relative.split('/'));
  mkdirSync(dirname(absolute), { recursive: true }); writeFileSync(absolute, `fabricated ${relative}`);
}
const config = { embedding_device: 'cpu', embedding_broker_enabled: true, embedding_broker_execution_provider: 'cpu', embedding_mode: 'cpu_only', embedding_broker_idle_shutdown_ms: 300_000 } as const; // CP-stm-106 G1: explicit CPU-only mode (2.1)
resetEmbeddingHealthForTests();
const first = createEmbeddingProvider(config);
const second = createEmbeddingProvider(config);
assert.equal(first.foreground, second.foreground);
writeFileSync(join(artifactBase, 'tokenizer.json'), 'changed tokenizer');
const conflict = createEmbeddingProvider(config);
assert.ok(conflict.foreground instanceof LocalUnavailableEmbeddingProvider);
assert.deepEqual(conflict.foreground.localUnavailable, { reason: 'broker_composition_refused', detail: 'realm_composition_conflict' });
const healthy = getEmbeddingAvailability();
assert.equal(await conflict.foreground.embedQuery('local conflict'), null);
assert.deepEqual(getEmbeddingAvailability(), healthy);
enterUnavailable('ownership_stall', 11, 22);
const unavailable = getEmbeddingAvailability();
assert.equal(await conflict.background.embedDocument('local conflict'), null);
assert.deepEqual(getEmbeddingAvailability(), unavailable);
console.log(JSON.stringify({ reused: true, local: true, healthyUnchanged: true, unavailableUnchanged: true }));
