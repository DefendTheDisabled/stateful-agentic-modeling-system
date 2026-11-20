/** Isolated source mutants: no working-tree edit, no production flag and no model/GPU use. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2]!, mutation = process.argv[3] ?? 'control';
// B's calibration runs on the production admitted policy (G1 admitted the Linux row).
const mutations: Record<string, [string, string, string]> = {
  unreadable_cpu: ['default-selection.ts', "? selected('gpu', DEFAULT_ENGINE_GPU_SPACE, { kind: 'record_unreadable', path: facts.recordPath, needMiB })", "? selected('cpu_only', DEFAULT_ENGINE_GPU_SPACE, { kind: 'record_unreadable', path: facts.recordPath, needMiB })"],
  first_device: ['default-selection.ts', "record?.devices.find(d => d.backend === 'CUDA' && d.index === 0)", 'record?.devices[0]'],
  failed_exit_success: ['gpu-detection.ts', "if (probe.exitCode !== 0) { check = result('failed', 'probe_failed'); return check; }", '/* mutant ignores nonzero exit */'],
  failed_writer_erases: ['gpu-detection.ts', '// Failures write only this file.', "if (previous) await publishGpuDetection(root, backend, { ...previous, devices: [] });\n    // Failures write only this file."],
  subset_rewrites: ['model-artifacts.ts', 'return { ok: true, receipt: { version: 1, files }, rehashed, receiptPersisted: prior !== null && rehashed === 0 };',
    'await writeFile(options.receiptPath ?? modelArtifactReceiptPath(root), JSON.stringify({ version: 1, files }));\n  return { ok: true, receipt: { version: 1, files }, rehashed, receiptPersisted: true };'],
  served_os_ignored: ['client.ts', "const servedBinding = served.executionProvider === 'llamacpp-cuda' && (served.os as string) === 'linux'\n      ? 'llamacpp-cuda-linux/q8_0' : formatProfileBinding(served);", 'const servedBinding = formatProfileBinding(served);'],
  overflow_ignored: ['owned-probe.ts', 'overflow = true; kill(); continue;', 'kill(); continue;'],
  stale_check: ['visibility.ts', 'check.atMs >= latestMeasurement && ', ''],
  streams_joined: ['owned-probe.ts', ".filter(Boolean).join('\\n')", ".filter(Boolean).join('')"],
};
const change = mutations[mutation];
let changed = false;
if (change) plugin({ name: `cp121-mutant-${mutation}`, setup(build) {
  build.onLoad({ filter: new RegExp(`[/\\\\]${change[0].replaceAll('.', '\\.')}$$`) }, async args => {
    const text = await Bun.file(args.path).text();
    assert.equal(text.split(change[1]).length, 2, 'unique source mutation anchor');
    changed = true;
    return { contents: text.replace(change[1], change[2]), loader: 'ts' };
  });
} });
// This actor must install its candidate source row before any vector-space import is cached.
if (mutation === 'served_os_ignored') await import('./cp121-provenance-actor.js');
const selection = await import('../../src/embedding/default-selection.js');
const { defaultSelectionStatusText } = await import('../../src/embedding/visibility.js');
const { prepareModelArtifacts, verifyModelArtifactSubset } = await import('../../src/core/model-artifacts.js');
const { measureLinuxGpu } = await import('../../src/embedding/gpu-detection-linux.js');
const { runOwnedProbe } = await import('../../src/embedding/broker/owned-probe.js');
const bootId = '11111111-1111-1111-1111-111111111111', machineId = '1'.repeat(32);
const device = (totalMiB: number, backend = 'CUDA') => ({ backend, index: 0, name: null, vendor: null, deviceType: null, totalMiB });
const record: import('../../src/embedding/default-selection.js').GpuDetectionRecord = { schema: selection.GPU_DETECTION_SCHEMA, machineId, devices: [device(16384)], measuredAtMs: 1000,
  measuredBootId: '22222222-2222-2222-2222-222222222222', measuredBuild: 'b11811' };
const facts = { recordPath: join(root, selection.GPU_DETECTION_RECORD_FILE), machineId, bootId,
  record: { state: 'ok' as const, value: record }, lastCheck: null };
assert.equal(selection.defaultEmbeddingSelection('linux', { ...facts, record: { state: 'record_unreadable' } }).mode, 'gpu', 'unreadable_cpu');
assert.equal(selection.defaultEmbeddingSelection('linux', { ...facts, record: { state: 'ok', value: { ...record,
  devices: [{ ...device(33474), index: 1 }, device(2329)] } } }).mode, 'cpu_only', 'first_device'); // below every admitted Linux tier
assert(!defaultSelectionStatusText({ facts, selection: selection.defaultEmbeddingSelection('linux', facts) }, {
  ...facts, lastCheck: { bootId, atMs: 999, outcome: 'failed' },
}).includes('not currently observed'), 'stale_check');
const artifact = (path: string) => ({ path, bytes: path.length, sha256: createHash('sha256').update(path).digest('hex') });
// Release item B (#3): the server's folder holds exactly its pins, so the failed-exit arm below is still reached.
const artifacts = ['bundle/server', 'bundle/library'].map(artifact), gguf = artifact('gguf');
mkdirSync(join(root, 'bundle'));
for (const pin of [...artifacts, gguf]) writeFileSync(join(root, pin.path), pin.path);
const receiptPath = join(root, 'full-receipt');
assert.equal((await prepareModelArtifacts(root, { artifacts: [...artifacts, gguf], receiptPath })).ok, true);
const receipt = readFileSync(receiptPath, 'utf8');
assert.equal((await verifyModelArtifactSubset(root, artifacts, { receiptPath })).ok, true);
assert.equal(readFileSync(receiptPath, 'utf8'), receipt, 'subset_rewrites');
// Exercise the Linux policy with an injected model-free probe even when the test runs on Windows.
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
try {
  writeFileSync(facts.recordPath, selection.encodeGpuDetectionRecord(record));
  const before = readFileSync(facts.recordPath, 'utf8');
  const check = await measureLinuxGpu({ runtimeRoot: root, modelsRoot: root, facts, artifacts, executable: join(root, 'bundle', 'server'),
    receiptPath, systemConfigPath: join(root, 'absent-config'), probe: async () => ({ exitCode: 2,
      text: 'CUDA0: public (16384 MiB, 10000 MiB free)\n', overflow: false, timedOut: false, aborted: false }) });
  assert.equal(check?.outcome, 'failed', 'failed_exit_success');
  assert.equal(readFileSync(facts.recordPath, 'utf8'), before, 'failed_writer_erases');
} finally { Object.defineProperty(process, 'platform', platform); }
const probe = await runOwnedProbe(process.execPath, ['--no-env-file', '-e', 'console.log("x".repeat(1024))'],
  { cwd: root, env: { BUN_BE_BUN: '1' }, timeoutMs: 3000, maxOutputBytes: 16 });
assert.equal(probe.overflow, true, 'overflow_ignored');
const separated = await runOwnedProbe(process.execPath, ['--no-env-file', '-e',
  'process.stdout.write("CUDA0: public (16384 MiB, "); process.stderr.write("10000 MiB free)\\n")'],
  { cwd: root, env: { BUN_BE_BUN: '1' }, timeoutMs: 3000, maxOutputBytes: 1024 });
assert.equal(separated.text, 'CUDA0: public (16384 MiB, \n10000 MiB free)\n', 'streams_joined');
// The unmodified provider/client control is also run by cp121-binding-provenance.test.ts.
if (change) assert(changed, 'mutation must actually be installed');
console.log(JSON.stringify({ mutation, verdict: 'all invariants held' }));
