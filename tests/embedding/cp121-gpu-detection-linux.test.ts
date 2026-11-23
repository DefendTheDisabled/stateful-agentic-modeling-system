import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { measureLinuxGpu, type LinuxGpuDetectionOptions } from '../../src/embedding/gpu-detection.js';
import { runOwnedProbe } from '../../src/embedding/broker/owned-probe.js';
import { defaultEmbeddingSelection, encodeGpuDetectionRecord, GPU_DETECTION_CHECK_FILE, GPU_DETECTION_RECORD_FILE,
  parseGpuDetectionRecord, readGpuDetectionRecord, type DefaultSelectionFacts } from '../../src/embedding/default-selection.js';
import type { ModelArtifact } from '../../src/core/model-artifacts.js';
import { BOOT, MACHINE, OLD_BOOT, facts, record } from '../fixtures/cp121-selection.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { linuxCpuBundle, rootOf, skipWithout } from '../fixtures/external-material.js';

const linux = test.skipIf(process.platform !== 'linux');
// The real-bundle case needs a CPU-only llama.cpp Linux build supplied by the maintainer; without it, it skips and says why.
const CPU_BUNDLE = linuxCpuBundle();
const linuxWithBundle = test.skipIf(process.platform !== 'linux' || skipWithout(CPU_BUNDLE, import.meta.path, 'the real CPU-only bundle test'));
const output = (text = 'CUDA0: public fixture GPU (16384 MiB, 10000 MiB free)\n', more = {}) =>
  ({ exitCode: 0, text, overflow: false, timedOut: false, aborted: false, ...more });
function rig(previous?: ReturnType<typeof record>) {
  const root = createIsolatedTestDir('cp121-detect-'), modelsRoot = join(root, 'models'), runtimeRoot = join(root, 'R');
  mkdirSync(modelsRoot); mkdirSync(runtimeRoot);
  const artifacts = ['llama-server', 'libfixture.so'].map(path => {
    writeFileSync(join(modelsRoot, path), path);
    return { path, bytes: Buffer.byteLength(path), sha256: createHash('sha256').update(path).digest('hex') };
  });
  const recordPath = join(runtimeRoot, GPU_DETECTION_RECORD_FILE);
  if (previous) writeFileSync(recordPath, encodeGpuDetectionRecord(previous));
  const snapshot: DefaultSelectionFacts = facts({ recordPath, record: previous ? { state: 'ok', value: previous } : { state: 'no_measurement' } });
  const options: LinuxGpuDetectionOptions = { modelsRoot, runtimeRoot, artifacts, facts: snapshot,
    executable: join(modelsRoot, 'llama-server'), systemConfigPath: join(root, 'absent-config'), probe: async () => output() };
  return { root, recordPath, modelsRoot, runtimeRoot, artifacts, options, snapshot,
    read: () => readGpuDetectionRecord(recordPath, MACHINE),
    check: () => JSON.parse(readFileSync(join(runtimeRoot, GPU_DETECTION_CHECK_FILE), 'utf8')),
    folders: () => readdirSync(runtimeRoot).filter(name => name.startsWith('llama-config-detect-')) };
}
linux('CP121 bootstrap: no receipt/GGUF, verified runtime, exact model-free env and args, atomic publication', async () => {
  const r = rig(); let spawned = 0;
  const result = await measureLinuxGpu({ ...r.options, probe: async (exe, args, options) => {
    spawned++; expect(exe).toBe(r.options.executable!); expect(args).toEqual(['--list-devices']);
    expect(Object.keys(options.env).sort()).toEqual(['HOME', 'LLAMA_API_KEY', 'XDG_CONFIG_HOME']);
    expect(options.env.HOME).toBe(options.env.XDG_CONFIG_HOME); expect(readdirSync(options.env.HOME!)).toEqual(['llama.cpp']);
    expect(options.timeoutMs).toBe(10_000); expect(options.maxOutputBytes).toBe(1_048_576);
    return output();
  } });
  expect(result?.outcome).toBe('measured'); expect(spawned).toBe(1); expect(r.check().outcome).toBe('measured'); expect(r.folders()).toEqual([]);
  const read = r.read(); expect(read.state).toBe('ok');
  if (read.state !== 'ok') throw new Error('missing measurement');
  expect(read.value.devices).toEqual([{ backend: 'CUDA', index: 0, name: 'public fixture GPU', vendor: 'NVIDIA', deviceType: null, totalMiB: 16384 }]);
  expect(defaultEmbeddingSelection('linux', { ...r.snapshot, record: read }))
    .toMatchObject({ mode: 'gpu', basis: { kind: 'detected_gpu', totalMiB: 16384 } });
  expect(readdirSync(r.modelsRoot).sort()).toEqual(['libfixture.so', 'llama-server']); // no receipt or GGUF work
});
linux('CP121 executed closure: missing, unreadable/wrong bytes and system config cannot spawn', async () => {
  for (const kind of ['missing', 'wrong_hash', 'unreadable', 'system_config', 'config_unknown'] as const) {
    const r = rig(); let spawned = 0;
    const runtime = join(r.modelsRoot, 'llama-server');
    if (kind === 'missing') rmSync(runtime);
    if (kind === 'wrong_hash') writeFileSync(runtime, 'X'.repeat('llama-server'.length));
    if (kind === 'unreadable') chmodSync(runtime, 0);
    if (kind === 'system_config') writeFileSync(r.options.systemConfigPath!, 'fixture config');
    const protectedDir = join(r.root, 'protected');
    if (kind === 'config_unknown') { mkdirSync(protectedDir); chmodSync(protectedDir, 0); }
    try {
      const result = await measureLinuxGpu({ ...r.options,
        ...(kind === 'config_unknown' ? { systemConfigPath: join(protectedDir, 'config.ini') } : {}),
        probe: async () => { spawned++; return output(); } });
      expect(spawned).toBe(0); expect(result?.outcome).toMatch(/failed|ineligible/); expect(r.read().state).toBe('no_measurement');
      expect(result?.cause).toBe(kind.startsWith('config') || kind === 'system_config' ? 'system_config' : 'artifact');
    } finally { if (kind === 'unreadable') chmodSync(runtime, 0o600); if (kind === 'config_unknown') chmodSync(protectedDir, 0o700); }
  }
});
linux('CP121 success gate: valid-looking CUDA0 plus exit failure, timeout or overflow never publishes', async () => {
  for (const [over, outcome] of [[{ exitCode: 9 }, 'failed'], [{ timedOut: true }, 'timeout'], [{ overflow: true }, 'failed'], [{ aborted: true }, 'aborted']] as const) {
    const r = rig();
    expect((await measureLinuxGpu({ ...r.options, probe: async () => output(undefined, over) }))?.outcome).toBe(outcome);
    expect(r.read().state).toBe('no_measurement'); expect(r.folders()).toEqual([]);
  }
});
linux('CP121 stickiness per file: capable record survives missing executable, GGUF, receipt and unreadable runtime', async () => {
  for (const kind of ['server', 'GGUF', 'receipt', 'runtime'] as const) {
    const r = rig(record());
    if (kind === 'server') rmSync(join(r.modelsRoot, 'llama-server'));
    if (kind === 'runtime') chmodSync(join(r.modelsRoot, 'libfixture.so'), 0);
    const before = readFileSync(r.recordPath, 'utf8');
    try {
      await measureLinuxGpu({ ...r.options, probe: async () => output('', { exitCode: 1 }) });
      expect(readFileSync(r.recordPath, 'utf8')).toBe(before);
      expect(defaultEmbeddingSelection('linux', { ...r.snapshot, record: r.read() }))
        .toMatchObject({ mode: 'gpu', basis: { kind: 'detected_gpu', totalMiB: 16384 } });
    } finally { if (kind === 'runtime') chmodSync(join(r.modelsRoot, 'libfixture.so'), 0o600); }
  }
});
linux('CP121 failed/device-less/timeout checks preserve the device list; a measured smaller total replaces it', async () => {
  const r = rig(record()), before = readFileSync(r.recordPath, 'utf8');
  for (const result of [output('Available devices:\n'), output("error while loading shared libraries: libgomp.so.1", { exitCode: 1 }), output('', { timedOut: true })]) {
    await measureLinuxGpu({ ...r.options, probe: async () => result });
    expect(readFileSync(r.recordPath, 'utf8')).toBe(before);
  }
  // Below every admitted Linux tier (0.6B needs 2,330 MiB since release item B), so the replacement shows as cpu_only.
  await measureLinuxGpu({ ...r.options, probe: async () => output('CUDA0: smaller card (2048 MiB, 2000 MiB free)\n') });
  expect(defaultEmbeddingSelection('linux', { ...r.snapshot, record: r.read() }).mode).toBe('cpu_only');
});
linux('CP121 same-boot retry, changed boot, force setup and unreadable-record recovery', async () => {
  const r = rig(); let spawned = 0;
  await measureLinuxGpu({ ...r.options, probe: async () => { spawned++; return output('none'); } });
  await measureLinuxGpu({ ...r.options, probe: async () => { spawned++; return output(); } });
  expect(spawned).toBe(2);
  const read = r.read(); if (read.state !== 'ok') throw new Error('no successful record');
  await measureLinuxGpu({ ...r.options, facts: { ...r.snapshot, record: read }, probe: async () => { spawned++; return output(); } });
  expect(spawned).toBe(2);
  await measureLinuxGpu({ ...r.options, force: true, facts: { ...r.snapshot, record: read }, probe: async () => { spawned++; return output(); } });
  await measureLinuxGpu({ ...r.options, facts: { ...r.snapshot, bootId: OLD_BOOT, record: read }, probe: async () => { spawned++; return output(); } });
  expect(spawned).toBe(4);
  writeFileSync(r.recordPath, '{');
  expect((await measureLinuxGpu({ ...r.options, facts: { ...r.snapshot, record: { state: 'record_unreadable' } } }))?.outcome).toBe('measured');
  expect(r.read().state).toBe('ok');
});
linux('CP121 concurrent first starts: success racing a later failure cannot be erased', async () => {
  const r = rig(); let release!: () => void;
  const successDone = new Promise<void>(resolve => { release = resolve; });
  const failure = measureLinuxGpu({ ...r.options, probe: async () => { await successDone; return output('', { exitCode: 1 }); } });
  const success = await measureLinuxGpu(r.options); release();
  expect(success?.outcome).toBe('measured'); expect((await failure)?.outcome).toBe('failed');
  expect(r.read().state).toBe('ok'); expect(r.check().outcome).toBe('failed');
  expect(defaultEmbeddingSelection('linux', { ...r.snapshot, record: r.read() }))
    .toMatchObject({ mode: 'gpu', basis: { kind: 'detected_gpu', totalMiB: 16384 } });
  const another = rig();
  expect((await Promise.all([measureLinuxGpu(another.options), measureLinuxGpu(another.options)])).map(v => v?.outcome)).toEqual(['measured', 'measured']);
  expect(another.read().state).toBe('ok'); expect(another.folders()).toEqual([]);
});
linux('CP121 real owned-child fixtures: clean CUDA0, nonzero, hang, flood, shutdown; folders removed and next start retries', async () => {
  for (const [script, outcome] of [
    ['console.log("CUDA0: public fixture (16384 MiB, 10000 MiB free)")', 'measured'],
    ['console.log("CUDA0: public fixture (16384 MiB, 10000 MiB free)"); process.exit(2)', 'failed'],
    ['setInterval(()=>{},1000)', 'timeout'],
    ['while(true) process.stdout.write("x".repeat(8192))', 'failed'],
  ] as const) {
    const r = rig();
    const result = await measureLinuxGpu({ ...r.options, timeoutMs: 150, maxOutputBytes: 1024,
      probe: (_, __, options) => runOwnedProbe(process.execPath, ['--no-env-file', '-e', script], options) });
    expect(result?.outcome).toBe(outcome); expect(r.folders()).toEqual([]);
  }
  const r = rig(), abort = new AbortController(); let launched!: () => void;
  const started = new Promise<void>(resolve => { launched = resolve; });
  const pending = measureLinuxGpu({ ...r.options, signal: abort.signal, probe: (_, __, options) => {
    const child = runOwnedProbe(process.execPath, ['--no-env-file', '-e', 'setInterval(()=>{},1000)'], options); launched(); return child;
  } });
  await started; abort.abort();
  expect((await pending)?.outcome).toBe('aborted'); expect(r.folders()).toEqual([]);
  expect((await measureLinuxGpu(r.options))?.outcome).toBe('measured');
});
linuxWithBundle('CP121 real CPU-only b11811 bundle: no CUDA0, no record replacement', async () => {
  const bundle = rootOf(CPU_BUNDLE);
  const paths = readdirSync(bundle!).filter(name => statSync(join(bundle!, name)).isFile());
  expect(paths).toContain('llama-server');
  const artifacts: ModelArtifact[] = paths.map(path => {
    const bytes = readFileSync(join(bundle!, path));
    return { path, bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const r = rig(record()), before = readFileSync(r.recordPath, 'utf8');
  const result = await measureLinuxGpu({ ...r.options, modelsRoot: bundle, artifacts, executable: join(bundle!, 'llama-server'), probe: runOwnedProbe });
  expect(result).toMatchObject({ outcome: 'no_cuda0', cause: 'device' });
  expect(readFileSync(r.recordPath, 'utf8')).toBe(before); expect(r.folders()).toEqual([]);
});
linux('CP121 process killed mid-measurement: no claim consumes the boot; next start measures', async () => {
  const r = rig(), fixture = join(r.root, 'options.json'), marker = join(r.root, 'started');
  writeFileSync(fixture, JSON.stringify(r.options));
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-detection-actor.ts'), fixture, marker],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '1' } });
  const stderr = new Response(child.stderr).text();
  try {
    const until = Date.now() + 3000;
    while (!existsSync(marker) && Date.now() < until && child.exitCode === null) await Bun.sleep(10);
    expect(existsSync(marker)).toBe(true);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); await child.exited; await stderr; }
  expect(r.read().state).toBe('no_measurement');
  expect((await measureLinuxGpu(r.options))?.outcome).toBe('measured');
  // A crashed model-free process may leave a config folder (CP-093 D3); the surviving test owns this root.
});
test.skipIf(process.platform !== 'win32')('CP121 Windows invocation is a zero-work guard, even with hostile injected inputs', async () => {
  const result = await measureLinuxGpu({ get runtimeRoot(): string { throw new Error('must not resolve'); },
    probe: async () => { throw new Error('must not spawn'); } });
  expect(result).toBeNull();
});
