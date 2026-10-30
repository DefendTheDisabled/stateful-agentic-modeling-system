/** CP-stm-097 A-G1 instrument: only an isolated, parent-owned process loads the SDK. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const [mode, device, root, poisonRoot] = process.argv.slice(2) as [string, 'cpu' | 'webgpu', string, string];
const hf = await import('@huggingface/transformers');
const ort = await import('onnxruntime-node');
const env = hf.env as unknown as Record<string, any>;
let fetchAttempts = 0;
let cacheAttempts = 0;
env.fetch = async () => { fetchAttempts++; throw new Error('A-G1 network denied'); };
globalThis.fetch = env.fetch;
env.useBrowserCache = false;
if (mode === 'network-control') {
  // Same resolver's confusable opposite: a valid public model ID with no eligible
  // local/cache route must reach the denying fetch, never the real network.
  env.allowLocalModels = false;
  env.useFSCache = false;
}
if (mode === 'poison') {
  env.cacheDir = poisonRoot;
  env.localModelPath = poisonRoot;
  env.useCustomCache = true;
  env.customCache = {
    match: async () => { cacheAttempts++; return new Response('{}'); },
    put: async () => {},
  };
}
const sessions: Array<{ modelPath: string | null }> = [];
const sessionClass = ort.InferenceSession as any;
const create = sessionClass.create;
sessionClass.create = async function(...args: any[]) {
  sessions.push({ modelPath: typeof args[0] === 'string' ? args[0] : null });
  if (mode === 'fallback' && typeof args[0] === 'string' && args[0].endsWith('model_fp16.onnx')) {
    // A construction refusal, not a simulated device-loss/terminal signal. The
    // unchanged provider's fallback chain must then load the real q8 CPU file.
    throw new Error('A-G1 injected WebGPU initialization refusal');
  }
  return create.apply(this, args);
};
const calls: Array<{ input: unknown; options: unknown }> = [];
const pipelineClass = hf.FeatureExtractionPipeline.prototype as any;
const call = pipelineClass._call;
pipelineClass._call = function(input: unknown, options: unknown) {
  calls.push({ input, options });
  return call.call(this, input, options);
};
const { NomicEmbeddingProvider } = await import('../../../src/write/embedding-core.js');
const legacy = mode === 'legacy' || mode === 'network-control';
const provider = new NomicEmbeddingProvider(device, legacy ? undefined : { modelsRoot: root }, device === 'cpu' ? 'cpu_only' : 'gpu');
const b64 = (v: Float32Array | null) => v === null ? null
  : Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
const document = await provider.embedDocument('root-preservation document');
const query = document === null ? null : await provider.embedQuery('root-preservation question');
const batch = document === null ? []
  : await provider.embedDocumentBatch(['root-preservation document', 'second document']);
const norms = [document, query, ...batch].filter((v): v is Float32Array => v !== null)
  .map(v => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0)));
const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json',
  device === 'cpu' ? 'onnx/model_quantized.onnx' : 'onnx/model_fp16.onnx'];
const digests = Object.fromEntries(files.map(path => {
  const absolute = join(root, 'nomic-ai', 'nomic-embed-text-v1.5', path);
  return [path, existsSync(absolute) ? createHash('sha256').update(readFileSync(absolute)).digest('hex') : null];
}));
console.log(JSON.stringify({ mode, requested: device, activeDevice: provider.activeDevice,
  modelId: provider.modelId, dimensions: provider.dimensions,
  document: b64(document), query: b64(query), batch: batch.map(b64), norms, calls, sessions,
  fetchAttempts, cacheAttempts, digests,
  flags: { allowLocalModels: env.allowLocalModels, allowRemoteModels: env.allowRemoteModels,
    useFSCache: env.useFSCache, useBrowserCache: env.useBrowserCache, useCustomCache: env.useCustomCache,
    experimental_useCrossOriginStorage: env.experimental_useCrossOriginStorage },
}));
process.exit(0);
