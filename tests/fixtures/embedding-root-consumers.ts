/** Shared-line invalid-root ingress witness; no v2 imports, native model or broker launch. */
import { spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { composeSpaceBroker } from '../../src/embedding/broker/space-broker.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { readDefaultSelectionFacts } from '../../src/embedding/default-selection.js';
import { measureCudaGpu } from '../../src/embedding/gpu-detection.js';
import { documentTokenBudget } from '../../src/embedding/token-budget.js';
import { createEmbeddingProvider } from '../../src/write/embedding.js';
import { resolveConfig } from '../../src/plugin/config.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
const root = process.argv[2];
let io = 0, probes = 0;
const block = () => { io++; throw Object.assign(new Error('Unexpected broker/model fallback I/O'), { code: 'ENOENT' }); };
const spies = [spyOn(fs, 'readFileSync').mockImplementation(block), spyOn(fs, 'statSync').mockImplementation(block),
  spyOn(fs, 'existsSync').mockImplementation(block), spyOn(fsp, 'stat').mockImplementation(async () => block()),
  spyOn(fsp, 'mkdir').mockImplementation(async () => block())];
let result: Record<string, unknown>;
try {
  const production = composeProductionBroker({ executionProvider: 'webgpu', embeddingMode: 'gpu', idleShutdownMs: 300000 });
  const space = composeSpaceBroker(QWEN3_8B_SPACE, {});
  const facts = readDefaultSelectionFacts('win32', { read: block });
  const gpu = await measureCudaGpu({ platform: 'win32', probe: async () => { probes++; throw new Error('No probe permitted'); } });
  const pair = createEmbeddingProvider({ embedding_broker_enabled: true, embedding_device: 'webgpu', embedding_broker_execution_provider: 'webgpu',
    embedding_mode: 'gpu', embedding_broker_idle_shutdown_ms: 300000 });
  const budget = documentTokenBudget(pair.foreground);
  // Token budgets consume M, not R. Reach its invalid-M catch with the real model ID, not the unavailable-provider early return.
  const nomicBudget = process.env.SAMS_MODELS_ROOT ? documentTokenBudget({ modelId: EMBEDDING_MODEL_ID }) : null;
  result = { production, space, facts: facts ?? null, gpu, budget, nomicBudget, cause: pair.foreground.startRefusal?.cause, io, probes };
} finally { for (const spy of spies) spy.mockRestore(); }
fs.mkdirSync(join(root, 'project'), { recursive: true });
const config = resolveConfig(join(root, 'project'), process.env);
console.log('ROOT_CONSUMERS ' + JSON.stringify({ ...result, configResolved: true, hasFacts: config.embedding_default_selection !== undefined }));
