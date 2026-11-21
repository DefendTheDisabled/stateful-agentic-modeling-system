/** Public-data, released-worker stand-in. Product launcher/probes, fake supervisor. */
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { plugin } from 'bun';
import { prepareLinuxWorker } from '../../../src/embedding/broker/linux-bootstrap.js';
import { readLinuxIdentity, readLinuxScope } from '../../../src/embedding/broker/linux-ownership.js';
import { executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
import type { LinuxLlamaLaunch } from '../../../src/embedding/broker/llama-native.js';
import { LINUX_SERVER_RELEASE_SCHEMA } from '../../../src/embedding/broker/protocol.js';
const [root, mode, bundle] = process.argv.slice(2);
// Test-source capture seam, not a shipped launch export or admission bypass.
plugin({ name: 'cp121-a2-capture-launch', setup(build) { build.onLoad({ filter: /[/\\]llama-native\.ts$/ }, async args =>
  ({ contents: (await Bun.file(args.path).text()).replace(
    "const ack = bootstrap.parseLinuxGuard(prefix.subarray(0, end).toString('utf8'));",
    "const ack = bootstrap.parseLinuxGuard(prefix.subarray(0, end).toString('utf8'));" +
      (mode === 'wrong-ack' ? ' if (ack) Object.assign(ack, { pid: ack.pid + 1 });' : ''))
    + '\nexport { launchLlamaProcess, probeLlamaProcess };\n', loader: 'ts' })); } });
const captured = await import('../../../src/embedding/broker/llama-native.js');
const launchLlamaProcess = Reflect.get(captured, 'launchLlamaProcess'), probeLlamaProcess = Reflect.get(captured, 'probeLlamaProcess');
const { requireLlamaDevice, hasLlamaFlags, LlamaFailure, llamaEnvironment } = captured;
const proof = executingInterpreterProof(import.meta.path, 'cp121-a2');
const prelude = prepareLinuxWorker('linux-x64-llama-worker/1');
if (!prelude.ok) throw new Error('fixture_guard_refused');
const scope = readLinuxScope(), worker = readLinuxIdentity(process.pid, scope)!;
let calls = 0;
const linux: LinuxLlamaLaunch = { workerGeneration: 'c'.repeat(32), worker, scope, interpreterProof: proof,
  async serverGuarded(frame) {
    calls++; writeSync(1, JSON.stringify({ frame }) + '\n');
    return { schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration: mode === 'wrong-go' ? 'd'.repeat(32) : frame.workerGeneration,
      bootId: frame.bootId, uid: frame.uid, pidNamespace: frame.pidNamespace, server: frame.server, worker: frame.worker };
  } };
try {
  if (mode === 'probe' || mode === 'library') {
    const exe = join(bundle!, 'llama-server'), env = llamaEnvironment(root!, 'public-key');
    // Release item B: the private probe takes an argument list (it also runs WSL's nvidia-smi).
    const help = await probeLlamaProcess(exe, ['--help'], root!, env, linux);
    if (!hasLlamaFlags(help)) throw new Error('fixture_missing_flags');
    const devices = await probeLlamaProcess(exe, ['--list-devices'], root!, env, linux);
    requireLlamaDevice(devices);
    throw new Error('CPU bundle must have no CUDA0');
  }
  const child = await launchLlamaProcess('/usr/bin/python3', [join(import.meta.dir, 'cp121-exec-target.py')], root!, {}, linux);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`fixture_target_failed_${code}: ${err}`);
  writeSync(1, JSON.stringify({ observed: JSON.parse(out), calls }) + '\n');
} catch (error) {
  // These private launch probes omit startLlamaNative's outer classifier. Model
  // that boundary here; the full native retry cases exercise the actual outer path.
  const failure = error instanceof LlamaFailure ? error : new LlamaFailure('gpu_incident');
  writeSync(1, JSON.stringify({ kind: failure.kind, cause: failure.cause, calls }) + '\n');
} finally { prelude.parent.close(); }
