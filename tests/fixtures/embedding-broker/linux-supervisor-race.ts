/** Test-only composition of the REAL runSupervisor/WorkerHost/CPU worker.
 * It pauses its own process at existing replacement events; no product hook,
 * changed admission order, copied model implementation or unguarded worker.
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { LinuxCustody, LinuxChannel } from '../../../src/embedding/broker/adapter-linux.js';
import { readLinuxIdentity, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
import { createCustodyElectionLock } from '../../../src/embedding/broker/election.js';
import { parseSupervisorArguments, runSupervisor } from '../../../src/embedding/broker/supervisor.js';
import { executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
import { consumeLinuxSupervisorLaunchInput } from '../../../src/embedding/broker/ffi-linux-launch.js';
import { fatalLine, EXIT_SUPERVISOR_FATAL } from '../../../src/embedding/broker/constants.js';

const parsed = parseSupervisorArguments(process.argv.slice(2));
if (!parsed.ok || !consumeLinuxSupervisorLaunchInput()) process.exit(EXIT_SUPERVISOR_FATAL);
const args = parsed.value;
const boundary = JSON.parse(readFileSync(join(args.runtimeDirectory, 'cp093-race-config'), 'utf8')).boundary;
if (!['spawned', 'published', 'released', 'slow'].includes(boundary)) throw new Error('bad owned race configuration');
// Durable identity/C are already committed. Caller patience must not become a
// supervisor self-expiry, even before its endpoint/worker become ready.
if (boundary === 'slow') await Bun.sleep(12000);
let spawns = 0, childPid = 0;
let custody: LinuxCustody;
function pause(at: string): void {
  if (spawns !== 2 || at !== boundary) return;
  const child = readLinuxIdentity(childPid, custody.scope);
  const owner = custody.readOwnership();
  if (!child || owner.status !== 'ok') throw new Error('race watchpoint identity unavailable');
  writePrivateLinuxRecord(join(args.runtimeDirectory, 'cp093-race-reached'), { boundary, child, owner: owner.record }, 4096);
  // Self only, in this task-owned dedicated supervisor process. Outside repair
  // uses captured pidfds; there is no numerical target signaling in product.
  process.kill(process.pid, 'SIGSTOP');
}
class ObservedCustody extends LinuxCustody {
  override admitWorkerGeneration(pid: number, generation: string, ack: unknown) {
    const admitted = super.admitWorkerGeneration(pid, generation, ack);
    if (admitted) pause('published');
    return admitted;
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
  process.exit(code);
} catch (error) { process.stderr.write(fatalLine('supervisor', error)); process.exit(EXIT_SUPERVISOR_FATAL); }
