/** Same recorded facts, stock table versus a source-only admitted candidate. No runtime flag. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
const admitted = process.argv[2] === 'admitted', mutant = process.argv[3] === 'missing-gate';
const falseCapability = process.argv[3] === 'unknown-capable';
if (admitted) plugin({ name: 'cp121-F6-candidate-only', setup(build) { build.onLoad({ filter: /[/\\]binding-admissions\.ts$/ }, async args => {
  const source = await Bun.file(args.path).text(), anchor = 'export const BINDING_ADMISSIONS = [';
  assert.equal(source.split(anchor).length, 2, 'unique F6 fixture table anchor');
  return { contents: source.replace(anchor, `${anchor}\n{ binding: 'llamacpp-cuda-linux/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-8B/q8_0/tq1', basis: 'F6 FIXTURE ONLY', qualification: 'NOT G1' },`), loader: 'ts' };
}); } });
let changed = false;
if (mutant) plugin({ name: 'cp121-F6-missing-gate', setup(build) { build.onLoad({ filter: /[/\\]default-selection\.ts$/ }, async args => {
  const source = await Bun.file(args.path).text(), anchor = "!admittedBindings('gpu').includes('llamacpp-cuda-linux/q8_0')";
  assert.equal(source.split(anchor).length, 2, 'unique F6 mutant anchor'); changed = true;
  return { contents: source.replace(anchor, 'false'), loader: 'ts' };
}); } });
if (falseCapability) plugin({ name: 'cp121-F6-false-capability', setup(build) { build.onLoad({ filter: /[/\\]visibility\.ts$/ }, async args => {
  const source = await Bun.file(args.path).text(), anchor = 'basis.totalMiB !== undefined && basis.totalMiB >= basis.needMiB';
  assert.equal(source.split(anchor).length, 2, 'unique F6 text mutant anchor'); changed = true;
  return { contents: source.replace(anchor, 'true'), loader: 'ts' };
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
    assert.equal(text, input.record.state === 'ok'
      ? "This computer's NVIDIA GPU can run the 8B, but this SAMS build has not yet admitted the Linux 8B binding; meaning search uses the processor until an update admits it."
      : 'This SAMS build has not yet admitted the Linux 8B binding; meaning search uses the processor until an update admits it.',
      'unadmitted_text_matches_knowledge');
  }
}
assert(modelSetupRefusedText('8B', 'binding_not_admitted').includes('set embedding mode to processor'));
assert.deepEqual(defaultEmbeddingSelection('win32'), { mode: 'gpu', gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', basis: { kind: 'platform' } });
if (mutant || falseCapability) assert(changed, 'F6 mutant installed');
console.log(JSON.stringify({ fixture: true, admitted, mutation: process.argv[3] ?? 'control', verdict: 'F6 holds' }));
