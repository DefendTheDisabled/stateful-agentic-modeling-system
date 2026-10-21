/** Test-only composition of the REAL runSupervisor/WorkerHost/CPU worker.
 * It pauses its own process at existing replacement events; no product hook,
 * changed admission order, copied model implementation or unguarded worker.
 */
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { LinuxCustody, LinuxChannel } from '../../../src/embedding/broker/adapter-linux.js';
import { LinuxProcessReference, readLinuxIdentity, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
import { linuxNative } from '../../../src/embedding/broker/ffi-linux.js';
import { createCustodyElectionLock } from '../../../src/embedding/broker/election.js';
import { parseSupervisorArguments, runSupervisor } from '../../../src/embedding/broker/supervisor.js';
import { executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
import { consumeLinuxSupervisorLaunchInput } from '../../../src/embedding/broker/ffi-linux-launch.js';
import { fatalLine, EXIT_SUPERVISOR_FATAL } from '../../../src/embedding/broker/constants.js';
import { BrokerWorkerHost } from '../../../src/embedding/broker/worker-host.js';

const parsed = parseSupervisorArguments(process.argv.slice(2));
if (!parsed.ok || !consumeLinuxSupervisorLaunchInput()) process.exit(EXIT_SUPERVISOR_FATAL);
const args = parsed.value;
const boundary = JSON.parse(readFileSync(join(args.runtimeDirectory, 'cp093-race-config'), 'utf8')).boundary;
if (!['spawned', 'published', 'released', 'slow', 'slow-worker', 'retired', 'retired-alive'].includes(boundary)) throw new Error('bad owned race configuration');
// Durable identity/C are already committed. Caller patience must not become a
// supervisor self-expiry, even before its endpoint/worker become ready.
if (boundary === 'slow') await Bun.sleep(12000);
let spawns = 0, childPid = 0;
let custody: LinuxCustody;
let hostForLate: BrokerWorkerHost | null = null;
if (boundary === 'retired-alive') {
  const ensure = BrokerWorkerHost.prototype.ensureStarted;
  BrokerWorkerHost.prototype.ensureStarted = async function () { hostForLate = this; return ensure.call(this); };
}
function pause(at: string): void {
  if (spawns !== 2 || at !== boundary) return;
  const child = readLinuxIdentity(childPid, custody.scope);
  const owner = custody.readOwnership();
  if (!child || owner.status !== 'ok') throw new Error('race watchpoint identity unavailable');
  const modelMappings = [...new Set(readFileSync(`/proc/${child.pid}/maps`, 'utf8').split('\n')
    .filter(line => /libonnxruntime\.so|\.onnx(?:\s|$)/.test(line)).map(line => line.trim().split(/\s+/).at(-1)))];
  writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-race-reached'), { boundary, child, owner: owner.record, modelMappings }, 4096);
  // Self only, in this task-owned dedicated supervisor process. Outside repair
  // uses captured pidfds; there is no numerical target signaling in product.
  process.kill(process.pid, 'SIGSTOP');
}
class ObservedCustody extends LinuxCustody {
  override admitWorkerGeneration(pid: number, generation: string, ack: unknown) {
    const admitted = super.admitWorkerGeneration(pid, generation, ack);
    if (admitted && boundary === 'slow-worker') {
      const child = readLinuxIdentity(pid, this.scope);
      if (!child) throw new Error('slow worker identity missing');
      const held = LinuxProcessReference.capture(this.scope, child), fd = linuxNative.openPid(pid);
      const native = dlopen('libc.so.6', { pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      try {
        if (held.status !== 'live' || fd < 0 || native.symbols.pidfd_send_signal(fd, 19, null, 0) !== 0) throw new Error('slow worker stop failed');
        writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-slow-worker'), { child, owner: this.readOwnership() }, 4096);
      } finally { if (fd >= 0) linuxNative.close(fd); if (held.status === 'live') held.reference.close(); }
    }
    if (admitted) pause('published');
    return admitted;
  }
  override retire() {
    const before = this.readOwnership(), retired = super.retire();
    if (retired && boundary === 'retired') {
      writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-retirement'), { before, after: this.readOwnership(), point: 'certificate-before-marker' }, 4096);
      process.kill(process.pid, 'SIGSTOP');
    }
    return retired;
  }
}
custody = new ObservedCustody(args.runtimeDirectory);
try {
  const code = await runSupervisor(args, {
    custody, channel: new LinuxChannel(custody, {}, '/tmp', args.endpoint),
    interpreterProof: executingInterpreterProof(import.meta.path, args.buildIdentity),
    electionLock: createCustodyElectionLock(custody),
  }, { workerDiagnostic(event, detail) {
    if (event === 'worker_spawned') {
      spawns++; childPid = Number(detail?.match(/^pid=(\d+)$/)?.[1]); pause('spawned');
    } else if (event === 'worker_released') pause('released');
  } });
  if (boundary === 'retired-alive') {
    writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-retirement'), { after: custody.readOwnership(), point: 'complete-before-process-exit', code }, 4096);
    // A genuine fully retired producer remains model-free/alive. Only a test
    // request injects late already-created callbacks; no new spawn is allowed.
    let late = false;
    setInterval(() => {
      if (late || !existsSync(join(args.runtimeDirectory, 'cp093-late-request'))) return;
      late = true;
      const files = ['linux-ownership', 'diagnostics', 'supervisor-exit'];
      const bytes = () => files.map(name => { try { return readFileSync(join(args.runtimeDirectory, name), 'utf8'); } catch { return null; } });
      const before = bytes();
      let attemptRefused = false;
      try { custody.beginWorkerAttempt(process.pid, 'f'.repeat(32)); } catch { attemptRefused = true; }
      // Invoke the real host's retained diagnostic sink, not the observer that
      // runs before the product writer. It traverses noteWorker/flush fencing.
      if (!hostForLate) throw new Error('late diagnostic host absent');
      (hostForLate as unknown as { emit(event: 'worker_ready', detail: string): void }).emit('worker_ready', 'test-only late predecessor event');
      writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-late-result'), { attemptRefused, sharedUnchanged: JSON.stringify(bytes()) === JSON.stringify(before) }, 1024);
    }, 5);
    await new Promise(() => {});
  }
  process.exit(code);
} catch (error) { process.stderr.write(fatalLine('supervisor', error)); process.exit(EXIT_SUPERVISOR_FATAL); }
