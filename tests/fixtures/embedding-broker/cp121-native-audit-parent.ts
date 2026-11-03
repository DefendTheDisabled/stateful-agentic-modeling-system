/** Released, guarded worker stand-in: actual native startup/HTTP/kill, public fixture vectors only. */
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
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
const start = () => startLlamaNative({ modelsRoot, scratchRoot: root, profile: buildLlamaComparedCore(1, 'linux'),
  systemConfigPath: join(root, 'absent-system-config'), linux: { workerGeneration: 'e'.repeat(32), worker, scope, interpreterProof: proof,
    async serverGuarded(frame) { calls++; server = frame.server;
      if (mode === 'native-null' && calls === 1) return null;
      return { ...scope, schema: 'sams.broker.linux-server-release/1', type: 'server_go', workerGeneration: frame.workerGeneration,
        server: frame.server, worker: frame.worker }; } } });
try {
  if (mode.startsWith('native-xattr')) {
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
