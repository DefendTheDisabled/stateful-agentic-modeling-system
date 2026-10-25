/** Real ordinary founder, stopped at an existing custody observation boundary.
 * The actual direct supervisor is stopped before it can consume stdin; the
 * controller kills this founder, then resumes that exact supervisor.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { BrokerClient, type BrokerClientConfig, type BrokerClientDependencies } from '../../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../../src/embedding/broker/availability.js';
import { createBrokerProviders } from '../../../src/embedding/broker/provider.js';
import { LinuxCustody, type LinuxLaunchBoundary } from '../../../src/embedding/broker/adapter-linux.js';
import { linuxNative } from '../../../src/embedding/broker/ffi-linux.js';
import { readLinuxIdentity, sameLinuxIdentity, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
import { composeProductionBroker } from '../../../src/embedding/broker/production.js';
import { locatePublicTestModelCache } from '../public-model-cache.js';
const input = JSON.parse(process.argv[2]) as { directory: string; boundary: LinuxLaunchBoundary };
const native = dlopen('libc.so.6', { pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
const original = LinuxCustody.prototype.spawnSupervisor;
LinuxCustody.prototype.spawnSupervisor = async function (request, generation) {
  return original.call(this, request, generation, async (boundary, supervisor) => {
    if (boundary === 'spawned') {
      const fd = linuxNative.openPid(supervisor.pid);
      try {
        const now = readLinuxIdentity(supervisor.pid, this.scope);
        if (fd < 0 || !now || !sameLinuxIdentity(now, supervisor)
          || native.symbols.pidfd_send_signal(fd, 19, null, 0) !== 0) throw new Error('owned supervisor stop failed');
        while (!/^State:\s+T\s/m.test(readFileSync(`/proc/${supervisor.pid}/status`, 'utf8'))) await Bun.sleep(1);
      } finally { if (fd >= 0) linuxNative.close(fd); }
    }
    if (boundary !== input.boundary) return;
    writePrivateLinuxRecord(join(input.directory, 'cp093-founder-boundary'), {
      boundary, founder: readLinuxIdentity(process.pid, this.scope), supervisor, ownership: this.readOwnership(),
    }, 4096);
    process.kill(process.pid, 'SIGSTOP');
    throw new Error('controller must kill, not resume, the stopped founder');
  });
};
const modelsRoot = locatePublicTestModelCache();
if (!modelsRoot) throw new Error('explicit public model input required');
const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot });
if (!base.ok) throw new Error('founder composition refused');
const old = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
const availability = new AvailabilitySeam();
const client = new BrokerClient({ ...old.config, runtimeDirectory: input.directory }, { ...old.deps, availability });
await base.composition.client.close();
await createBrokerProviders(client, availability).foreground.embedDocument('A founder boundary is not model lifetime ownership.');
throw new Error('founder boundary not reached');
