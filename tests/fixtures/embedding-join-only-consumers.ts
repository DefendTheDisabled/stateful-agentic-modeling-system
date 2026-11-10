/** Invalid join policy is configuration refusal, before any broker/model fallback I/O. */
import { spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { composeSpaceBroker } from '../../src/embedding/broker/space-broker.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { createEmbeddingProvider } from '../../src/write/embedding.js';
let io = 0;
const block = () => { io++; throw new Error('Invalid join mode reached filesystem fallback'); };
const spies = [spyOn(fs, 'readFileSync').mockImplementation(block), spyOn(fs, 'statSync').mockImplementation(block),
  spyOn(fs, 'existsSync').mockImplementation(block)];
try {
  const production = composeProductionBroker({ executionProvider: 'webgpu', embeddingMode: 'gpu', idleShutdownMs: 300000 });
  const space = composeSpaceBroker(QWEN3_8B_SPACE, {});
  const providers = createEmbeddingProvider({ embedding_broker_enabled: true, embedding_device: 'webgpu',
    embedding_broker_execution_provider: 'webgpu', embedding_mode: 'gpu', embedding_broker_idle_shutdown_ms: 300000 });
  console.log('JOIN_ONLY_CONSUMERS ' + JSON.stringify({ production, space, cause: providers.foreground.startRefusal?.cause, io }));
} finally { for (const spy of spies) spy.mockRestore(); }
