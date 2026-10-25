/** Independent child realm: mock SDK choices, never native/model code. */
import { mock } from 'bun:test';
import { join } from 'node:path';

const mode = process.argv[2];
const root = process.argv[3]!;
const ortEnv = { logLevel: 'warning' };
let logLevel = 30;
const env: Record<string, unknown> = {
  allowLocalModels: false, allowRemoteModels: true,
  useFSCache: true, useBrowserCache: true, useCustomCache: true,
  experimental_useCrossOriginStorage: true,
  cacheDir: 'unused-poison-cache',
  get logLevel() { return logLevel; },
  set logLevel(value: number) { logLevel = value; ortEnv.logLevel = 'fatal'; },
};
if (mode === 'readback-failure' || mode === 'cross-origin-readback-failure') Object.defineProperty(env,
  mode === 'readback-failure' ? 'useFSCache' : 'experimental_useCrossOriginStorage', {
  get: () => true, set: () => {}, configurable: true,
});
const factory: Array<{ task: unknown; model: unknown; options: unknown }> = [];
const calls: unknown[] = [];
mock.module('@huggingface/transformers', () => ({
  env, LogLevel: { NONE: 50 },
  pipeline: async (task: unknown, model: unknown, options: unknown) => {
    factory.push({ task, model, options });
    return async (text: unknown, opts: unknown) => {
      calls.push({ text, opts });
      const n = Array.isArray(text) ? text.length : 1;
      return { data: new Float32Array(n * 768).fill(1 / Math.sqrt(768)), dims: [n, 768] };
    };
  },
}));
mock.module('onnxruntime-node', () => ({ env: ortEnv }));
const { NomicEmbeddingProvider } = await import('../../../src/write/embedding-core.js');
const { getEmbeddingRealmGuard } = await import('../../../src/write/embedding-process-guard.js');
const provider = new NomicEmbeddingProvider('cpu', mode === 'legacy' ? undefined : { modelsRoot: root }, 'cpu_only');
const vector = await provider.embedQuery('query-one');
const callsBeforeDrift = calls.length;
if (mode === 'drift') env.allowRemoteModels = true;
if (mode === 'cross-origin-drift') env.experimental_useCrossOriginStorage = true;
const after = mode === 'drift' || mode === 'cross-origin-drift' ? await provider.embedQuery('query-two') : null;
console.log(JSON.stringify({
  ok: vector !== null, modelId: provider.modelId, factory, calls,
  loggingBound: getEmbeddingRealmGuard().isLoggingOwnershipBound(),
  afterNull: after === null, callsBeforeDrift,
  env: { ...env }, expectedAbsolute: join(root, 'nomic-ai', 'nomic-embed-text-v1.5'),
}));
