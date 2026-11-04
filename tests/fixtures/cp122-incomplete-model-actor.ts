/** Independently missing setup facts in a disposable test interpreter; never edits the shipping table or runs a model. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
const mode = process.argv[2]!;
assert(['complete', 'calibration', 'owl', 'memory', 'sentinels'].includes(mode));
plugin({ name: 'cp122-independent-incomplete-model', setup(build) {
  if (mode === 'sentinels') build.onLoad({ filter: /[/\\]broker[/\\]llama-sentinels-4b-data\.json$/ }, () => ({ contents: 'export default null;', loader: 'js' }));
  build.onLoad({ filter: /[/\\]embedding[/\\]llama-models\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text();
    if (['calibration', 'owl', 'memory'].includes(mode)) {
      const tail = 'owl: owl && Object.freeze(owl), sentinelAsset, refusalLimit: 4095 });';
      assert.equal(code.split(tail).length, 2, 'the incomplete-row override must be installed exactly once');
      const missing = mode === 'calibration' ? 'calibration: null' : mode === 'owl' ? 'owl: null' : 'memoryQualified: false';
      code = code.replace(tail, tail.replace('4095 });', `4095, ...(size === '4B' ? { ${missing} } : {}) });`));
    }
    return { contents: code, loader: 'ts' };
  });
} });
Object.defineProperty(Bun, 'spawn', { value: () => { throw new Error('INCOMPLETE_MODEL_FORBIDS_PROCESS'); } });
Object.defineProperty(Bun, 'spawnSync', { value: () => { throw new Error('INCOMPLETE_MODEL_FORBIDS_PROCESS'); } });
const { QWEN3_4B_GGUF } = await import('../../src/core/model-artifact-data.js');
const { LLAMA_MODELS, llamaModelEnabled } = await import('../../src/embedding/llama-models.js');
const { admittedBindings } = await import('../../src/embedding/vector-space.js');
const { buildLlamaComparedCore } = await import('../../src/embedding/broker/llama-profile.js');
const { incumbentLlamaSelection } = await import('../../src/embedding/broker/llama-selection.js');
const { requireLlamaBinding, LlamaFailure } = await import('../../src/embedding/broker/llama-native.js');
const model = LLAMA_MODELS[QWEN3_4B_GGUF.sha256]!, ready = mode === 'complete';
assert.equal(model.enabled, true); assert.equal(llamaModelEnabled(model), ready);
if (mode === 'calibration') assert.equal(model.calibration, null);
if (mode === 'owl') assert.equal(model.owl, null);
if (mode === 'memory') assert.equal(model.memoryQualified, false);
if (mode === 'sentinels') assert.equal(model.calibration!.sentinels.length, 0);
for (const binding of ['llamacpp-cuda/q8_0', 'llamacpp-vulkan/q8_0']) assert.equal(admittedBindings('gpu', model.artifact.sha256).includes(binding), ready);
const profile = buildLlamaComparedCore(1, 'win32', incumbentLlamaSelection(model.artifact.sha256));
if (ready) assert.doesNotThrow(() => requireLlamaBinding(profile));
else assert.throws(() => requireLlamaBinding(profile), error => error instanceof LlamaFailure && error.kind === 'model_setup_refused' && error.cause === 'binding_not_admitted');
console.log(JSON.stringify({ incompleteModel: mode, enabled: model.enabled, ready, nativeProcesses: 0 }));
