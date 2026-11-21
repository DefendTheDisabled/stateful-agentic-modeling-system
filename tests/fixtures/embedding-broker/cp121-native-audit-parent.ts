/** Released, guarded worker stand-in: actual native startup/HTTP/kill, public fixture vectors only. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installComposedSource } from '../cp121-composed-source.js';
const [modelsRoot, root, mode, mutant] = process.argv.slice(2) as [string, string, string, string];
installComposedSource(modelsRoot);
const { prepareLinuxWorker } = await import('../../../src/embedding/broker/linux-bootstrap.js');
const { LinuxProcessReference, readLinuxIdentity, readLinuxScope } = await import('../../../src/embedding/broker/linux-ownership.js');
const { executingInterpreterProof } = await import('../../../src/embedding/broker/launch.js');
const { startLlamaNative, LlamaFailure } = await import('../../../src/embedding/broker/llama-native.js');
const { buildLlamaComparedCore } = await import('../../../src/embedding/broker/llama-profile.js');
const proof = executingInterpreterProof(import.meta.path, 'cp121-audit-native');
const prepared = prepareLinuxWorker('linux-x64-llama-worker/1'); assert(prepared.ok);
const scope = readLinuxScope(), worker = readLinuxIdentity(process.pid, scope)!;
let server: { pid: number; startTicks: string } | null = null, calls = 0, native: Awaited<ReturnType<typeof startLlamaNative>> | null = null;
const marker = join(root, 'cp121-audit-shim-mode');
writeFileSync(marker, mode === 'native-early' ? 'early' : mode === 'native-packet' ? 'packet'
  : mode.startsWith('native-xattr') ? mutant === 'xattr-as-errno' ? 'xattr-errno' : 'xattr' : 'normal');
// Release item B (#9): a fixture nvidia-smi through the same guarded probe path. 'shared' modes name an existing
// stand-in for /dev/dxg; native-wsl-native names an absent one, so the tool must never run.
const wsl = mode.startsWith('native-wsl-') ? { device: join(root, mode === 'native-wsl-native' ? 'absent-dxg' : 'fixture-dxg'),
  smi: join(root, 'fixture-nvidia-smi'), ran: join(root, 'fixture-nvidia-smi-ran') } : null;
if (wsl) {
  if (mode !== 'native-wsl-native') writeFileSync(wsl.device, '');
  // The 8B's Linux need at U=1 is 9,836 MiB (addition + 1,024 margin): short is one below it, enough exactly at it.
  const free = mode === 'native-wsl-short' ? 9835 : 9836, row = mode === 'native-wsl-unreadable' ? '[N/A]' : String(free);
  writeFileSync(wsl.smi, '#!/usr/bin/python3\nimport json, os, sys\n'
    + `open(${JSON.stringify(wsl.ran)}, 'w').write(json.dumps({'argv': sys.argv[1:], 'env': sorted(os.environ)}))\n`
    + `print('another fixture GPU, 16000, 1')\nprint('public model-free fixture, 16000, ${row}')\n`, { mode: 0o755 });
}
const start = () => startLlamaNative({ modelsRoot, scratchRoot: root, profile: buildLlamaComparedCore(1, 'linux'),
  ...(wsl ? { wslGpuDevicePath: wsl.device, wslNvidiaSmiPath: wsl.smi } : {}),
  systemConfigPath: join(root, 'absent-system-config'), linux: { workerGeneration: 'e'.repeat(32), worker, scope, interpreterProof: proof,
    async serverGuarded(frame) { calls++; server = frame.server;
      if (mode === 'native-null' && calls === 1) return null;
      return { ...scope, schema: 'sams.broker.linux-server-release/1', type: 'server_go', workerGeneration: frame.workerGeneration,
        server: frame.server, worker: frame.worker }; } } });
try {
  if (wsl && ['native-wsl-short', 'native-wsl-unreadable'].includes(mode)) {
    const failed = await start().then(() => null, error => error);
    assert(failed instanceof LlamaFailure);
    assert.deepEqual([failed.kind, failed.cause], mode === 'native-wsl-short' ? ['gpu_incident', 'gpu_out_of_memory'] : ['model_setup_refused', 'device'], 'wsl_guard_class');
    assert.equal(calls, 0, 'wsl_guard_before_model_server');
  } else if (wsl) {
    native = await start(); assert(native, 'wsl_guard_admits');
  }
  if (wsl) {
    if (mode === 'native-wsl-native') assert(!existsSync(wsl.ran), 'native_linux_never_runs_nvidia_smi');
    else {
      const ran = JSON.parse(readFileSync(wsl.ran, 'utf8'));
      assert.deepEqual(ran.argv, ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], 'wsl_smi_argv');
      // PEP 538 adds LC_CTYPE inside Python itself under an empty environment; nothing else may appear.
      assert.deepEqual(ran.env.filter((k: string) => k !== 'LC_CTYPE'), [], 'wsl_smi_empty_environment');
    }
  } else if (mode.startsWith('native-xattr')) {
    const failed = await start().then(() => null, error => error);
    assert(failed instanceof LlamaFailure); assert.equal(failed.kind, 'model_setup_refused', 'xattr_setup_class');
    assert.equal(failed.cause, 'artifact', 'xattr_artifact_not_device_or_incident');
    assert.equal(calls, mode === 'native-xattr-server' ? 1 : 0, 'xattr_launch_stage');
  } else {
    if (['native-null', 'native-early', 'native-packet'].includes(mode)) {
      const failed = await start().then(() => null, error => error);
      assert(failed instanceof LlamaFailure); assert.equal(failed.kind, 'gpu_incident', 'transient_launch_not_setup_refusal');
      writeFileSync(marker, 'normal');
    }
    native = await start(); assert(native, 'transient_launch_retried_successfully');
    if (mode === 'native-timeout') {
      const started = performance.now();
      const result = await Promise.race([native.embed('document', ['PUBLIC CP121 TIMEOUT'], 50).then(() => null, e => e),
        Bun.sleep(1000).then(() => assert.fail('hard_kill_rejects_within_bound'))]);
      assert(result instanceof LlamaFailure); assert.equal(result.kind, 'gpu_incident');
      assert(performance.now() - started < 1000, 'hard_kill_bound');
      assert(!existsSync(join(root, 'cp121-term-observed')), 'SIGTERM_was_not_used');
    }
  }
  console.log(JSON.stringify({ fixture: true, audit: mode, calls, retried: ['native-null', 'native-early', 'native-packet'].includes(mode) }));
} finally {
  // Also collects the deliberately hanging old-code SIGTERM mutant, before close waits on it.
  if (server) { const captured = LinuxProcessReference.capture(scope, server);
    if (captured.status === 'live') { try { assert(await captured.reference.terminate(2000)); } finally { captured.reference.close(); } } }
  await native?.close(); prepared.parent.close();
}
