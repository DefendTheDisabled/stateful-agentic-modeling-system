/** Ordinary independent client, with only a test-observed/held first real lease.
 * Production factory/dependencies, election, network, monitor and CPU worker.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BrokerClient, type AutoStartConfig, type AutoStartOutcome, type BrokerClientConfig, type BrokerClientDependencies } from '../../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../../src/embedding/broker/availability.js';
import { composeProductionBroker } from '../../../src/embedding/broker/production.js';
import { createBrokerProviders } from '../../../src/embedding/broker/provider.js';
import { LinuxCustody } from '../../../src/embedding/broker/adapter-linux.js';
import { qualifyLinuxRuntime, readLinuxIdentity, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
import { locatePublicTestModelCache } from '../public-model-cache.js';

const input = JSON.parse(process.argv[2]) as { directory: string; base?: string; name: string; holdUntil?: string; waitMs?: number };
if (!/^[a-z]+$/.test(input.name)) throw new Error('bad owned actor name');
const modelsRoot = locatePublicTestModelCache();
if (!modelsRoot) throw new Error('explicit public input unavailable');
const directory = input.base ? qualifyLinuxRuntime(input.base).runtimeDirectory : realpathSync(input.directory);
const leases: { status: string; ms: number }[] = [];
let spawns = 0, delayed = false;
let initialElectionLeases: typeof leases | null = null;
const start = performance.now(), acquire = LinuxCustody.prototype.acquireElectionLease, spawn = LinuxCustody.prototype.spawnSupervisor;
LinuxCustody.prototype.acquireElectionLease = async function (dir) {
  const result = await acquire.call(this, dir);
  leases.push({ status: result.ok ? 'held' : result.failure.reason, ms: performance.now() - start });
  if (!result.ok && result.failure.reason === 'lease_contended' && input.name === 'loser') {
    const marker = join(directory, 'cp093-loser-contended');
    if (!existsSync(marker)) writePrivateLinuxRecord(marker, { self: readLinuxIdentity(process.pid, this.scope) }, 1024);
  }
  if (result.ok && input.holdUntil && !delayed) {
    delayed = true;
    writePrivateLinuxRecord(join(directory, `cp093-${input.name}-lease`), { self: readLinuxIdentity(process.pid, this.scope) }, 1024);
    const end = performance.now() + 15000;
    try {
      while (!existsSync(join(directory, input.holdUntil))) {
        if (performance.now() >= end) throw new Error('contender did not reach real lease');
        await Bun.sleep(5);
      }
    } catch (error) { await result.value.release(); throw error; }
    // Actual flock held until the observed boundary, not a guessed startup delay.
  }
  return result;
};
LinuxCustody.prototype.spawnSupervisor = async function (...args) { spawns++; return spawn.apply(this, args); };
const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot });
if (!base.ok) throw new Error('actor base refused');
const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
const availability = new AvailabilitySeam();
const client = new BrokerClient({ ...original.config, runtimeDirectory: directory }, { ...original.deps, availability,
  autoStart: { ...original.deps.autoStart!, lockWaitMs: input.waitMs ?? 5000 } });
await base.composition.client.close();
const observed = client as unknown as { runElection(config: AutoStartConfig): Promise<AutoStartOutcome> };
const runElection = observed.runElection.bind(client);
observed.runElection = async config => {
  const from = leases.length, outcome = await runElection(config);
  initialElectionLeases ??= leases.slice(from);
  if (input.name === 'loser' && outcome.status === 'lost_race') {
    // The real lock loop has returned; no clock margin or bound on the first
    // filesystem attempt is needed before releasing the winner.
    writePrivateLinuxRecord(join(directory, 'cp093-loser-waited'), { waitMs: input.waitMs }, 1024);
  }
  return outcome;
};
try {
  const providers = createBrokerProviders(client, availability);
  let vector: Float32Array | null = null, nullCalls = 0;
  const end = performance.now() + 60000;
  while (!vector && performance.now() < end) {
    vector = await providers.foreground.embedDocument('A single accessible route remains available.');
    if (!vector) { nullCalls++; await Bun.sleep(25); }
  }
  if (!vector) throw new Error('actor real vector deadline');
  const owner = new LinuxCustody(directory).readOwnership(), warmMs: number[] = [];
  for (let i = 0; i < 20; i++) {
    const began = performance.now(), next = await providers.foreground.embedDocument('A single accessible route remains available.');
    warmMs.push(performance.now() - began);
    if (!next || Buffer.compare(Buffer.from(next.buffer), Buffer.from(vector.buffer)) !== 0) throw new Error('warm actor vector changed');
  }
  const rss = (pid: number) => readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').filter(line => /^(VmRSS|Threads):/.test(line));
  console.log(JSON.stringify({ name: input.name, pid: process.pid, directory, spawns, leases,
    initialElectionLeases: initialElectionLeases ?? [],
    vector: Buffer.from(vector.buffer).toString('base64'), nullCalls, elapsedMs: performance.now() - start,
    owner, repair: client.lastRepairTrace(), warmMs, rss: { host: rss(process.pid),
      ...(owner.status === 'ok' && owner.record.worker ? { supervisor: rss(owner.record.supervisor.pid), worker: rss(owner.record.worker.pid) } : {}) } }));
} finally { await client.close(); }
