/** Same recorded facts, stock (admitted since G1) table versus a source-only unadmitted table. No runtime flag. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { withoutCp121LinuxAdmission } from './cp121-linux-binding.js';
assert(['stock', 'unadmitted'].includes(process.argv[2]!), 'known F6 table');
const admitted = process.argv[2] === 'stock', mutant = process.argv[3] === 'missing-gate' || process.argv[3] === 'missing-unreadable-gate';
const falseCapability = process.argv[3] === 'unknown-capable';
if (!admitted) plugin({ name: 'cp121-F6-unadmitted-only', setup(build) { build.onLoad({ filter: /[/\\]binding-admissions\.ts$/ }, async args =>
  ({ contents: withoutCp121LinuxAdmission(await Bun.file(args.path).text()), loader: 'ts' })); } });
let changed = false;
if (mutant) plugin({ name: 'cp121-F6-missing-gate', setup(build) { build.onLoad({ filter: /[/\\]default-selection\.ts$/ }, async args => {
  // CP-122 has distinct readable-candidate and unreadable-record admission sites: test both, not just one.
  const source = await Bun.file(args.path).text(), anchor = process.argv[3] === 'missing-unreadable-gate'
    ? "bindingAdmitted('llamacpp-cuda-linux/q8_0', DEFAULT_ENGINE_GPU_SPACE)" : 'bindingAdmitted(binding, model.label)';
  assert.equal(source.split(anchor).length, 2, 'unique F6 mutant anchor'); changed = true;
  return { contents: source.replace(anchor, 'true'), loader: 'ts' };
}); } });
if (falseCapability) plugin({ name: 'cp121-F6-false-capability', setup(build) { build.onLoad({ filter: /[/\\]visibility\.ts$/ }, async args => {
  // The old single-8B capacity sentence is gone; its equivalent defect invents capability in the unknown branch.
  const source = await Bun.file(args.path).text(), anchor = "' (GPU capacity is unresolved)'";
  assert.equal(source.split(anchor).length, 2, 'unique F6 text mutant anchor'); changed = true;
  return { contents: source.replace(anchor, "' (GPU is capable of the 8B)'"), loader: 'ts' };
}); } });
const { defaultEmbeddingSelection } = await import('../../src/embedding/default-selection.js');
const { facts, record } = await import('./cp121-selection.js');
const { defaultSelectionStatusText, modelSetupRefusedText } = await import('../../src/embedding/visibility.js');
const { admittedBindings } = await import('../../src/embedding/broker/execution-profile.js');
assert.equal(admittedBindings('gpu').includes('llamacpp-cuda-linux/q8_0'), admitted);
for (const input of [facts({ record: { state: 'ok', value: record() } }), facts({ record: { state: 'record_unreadable' } })]) {
  const selected = defaultEmbeddingSelection('linux', input);
  assert.equal(selected.mode, admitted ? 'gpu' : 'cpu_only', 'unadmitted_tier_not_selected');
  assert.equal(selected.basis.kind, admitted ? input.record.state === 'ok' ? 'detected_gpu' : 'record_unreadable' : 'gpu_unadmitted');
  if (!admitted) {
    assert.equal('totalMiB' in selected.basis, input.record.state === 'ok', 'capability_not_invented');
    const text = defaultSelectionStatusText({ facts: input, selection: selected });
    assert(text.includes('no fitting GPU tier is enabled and admitted'), 'unadmitted_text_matches_knowledge');
    assert(text.includes(input.record.state === 'ok' ? '16,384 MiB detected' : 'GPU capacity is unresolved'), 'unadmitted_text_matches_knowledge');
    assert(!text.includes('can run the 8B') && !text.includes('GPU is capable'), 'unadmitted_text_matches_knowledge');
  }
}
assert(modelSetupRefusedText('Qwen3-8B', 'binding_not_admitted').includes('set embedding mode to processor'));
const windows = defaultEmbeddingSelection('win32');
assert.deepEqual([windows.mode, windows.gpuSpace], ['gpu', 'nomic-embed-text-v1.5/fp16/tp1']);
assert.deepEqual(windows.basis, { kind: 'no_measurement', needMiB: 11676 });
if (mutant || falseCapability) assert(changed, 'F6 mutant installed');
console.log(JSON.stringify({ fixture: true, admitted, mutation: process.argv[3] ?? 'control', verdict: 'F6 holds' }));
