/** Actual common elector pauses after marker-clear/pair-remove/token-write.
 * The controller kills this owned model-free process, releasing its real flock.
 * No spawn/owner publication/write-ahead has occurred for the partial pair.
 */
import { join } from 'node:path';
import { LinuxCustody, LinuxChannel } from '../../../src/embedding/broker/adapter-linux.js';
import { createCustodyElectionLock, elect } from '../../../src/embedding/broker/election.js';
import { readLinuxIdentity, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
const directory = process.argv[2], custody = new LinuxCustody(directory), channel = new LinuxChannel(custody);
const outcome = await elect({ runtimeDirectory: directory, executionProvider: 'cpu', userAuthorizedGpu: false, lockWaitMs: 1000 }, {
  lock: createCustodyElectionLock(custody),
  liveness: { async recordedSupervisor() {
    const live = custody.modelOwnerLiveness();
    return { liveness: live === 'unknown' ? 'unanswerable' : live, detail: 'actual retained model-owner observation' };
  } },
  beforeIssue() { if (!custody.modelOwnerProof()) throw new Error('elector owner unresolved'); },
  freshEndpoint() {
    writePrivateLinuxRecord(join(directory, 'cp093-elector-token'), { elector: readLinuxIdentity(process.pid, custody.scope) }, 1024);
    process.kill(process.pid, 'SIGSTOP');
    return channel.freshEndpointName();
  },
  async spawn() { throw new Error('crash watchpoint was not stopped'); },
  failureBound: { threshold: 5, windowMs: 600000, cooldownMs: 300000 }, nowMs: Date.now,
});
throw new Error(`elector unexpectedly completed:${outcome.status}`);
