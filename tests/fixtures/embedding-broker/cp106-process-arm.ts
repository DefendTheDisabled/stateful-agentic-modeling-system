/** Prepared, NOT an ordinary test-suite arm. Run only with fresh ISC host-heavy-work
 * admission, an owner-marked disposable root and a qualified OWN model copy.
 * --root <owned root> --owner <UUID> --hold <receipt> --models-root <copy>
 * --arm gpu-deaths|start-failure|custody-hang [--mode gpu|cpu_only]
 * No production realm lookup, live-process discovery or shared broker termination. */
import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { testInterpreterProof } from '../broker-interpreter-fixture.js';
import { BrokerWorkerHost } from '../../../src/embedding/broker/worker-host.js';
import { Supervisor } from '../../../src/embedding/broker/supervisor.js';
import { createCustodyElectionLock, elect, freshEndpointName } from '../../../src/embedding/broker/election.js';
import { initialGenerations, readGpuRecovery, writeGenerations, writeSupervisorExit, writeToken, writeEndpoint, machineBootEpochMs } from '../../../src/embedding/broker/failure-record.js';
import { appendGpuIncident, makeGpuIncident } from '../../../src/embedding/broker/gpu-incidents.js';
import { initialDiagnostics, writeDiagnostics, claimDiagnostics } from '../../../src/embedding/broker/diagnostics.js';
import { generateToken } from '../../../src/embedding/broker/protocol.js';

const args = process.argv.slice(2);
const arg = (key: string) => args[args.indexOf('--' + key) + 1];
const root = arg('root'), owner = arg('owner'), hold = arg('hold'), arm = arg('arm'), models = arg('models-root');
assert(root && models && isAbsolute(root) && isAbsolute(models) && owner && /^\d+$/.test(hold ?? ''), 'explicit owned roots/owner/HOLD required');
assert(['gpu-deaths', 'start-failure', 'custody-hang'].includes(arm!), 'known process arm required');
assert.equal(JSON.parse(readFileSync(join(root!, 'owner.json'), 'utf8')).owner, owner);
const rel = relative(root!, models!); assert(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)), 'models must be in the owner root');
assert.equal(process.platform, 'win32', 'this prepared process arm is Windows-only; no Linux qualification claimed');
const mode = arg('mode') ?? 'gpu'; assert(['gpu', 'cpu_only'].includes(mode));
const provider = mode === 'cpu_only' ? 'cpu' : 'webgpu';
const dir = join(root!, `process-${arm}-${Date.now()}`); mkdirSync(join(dir, 'run'), { recursive: true });
const { createWindowsChannelAdapter, createWindowsCustodyBackend } = await import('../../../src/embedding/broker/adapter-win32.js');
const custody = createWindowsCustodyBackend(), channel = createWindowsChannelAdapter(), lock = createCustodyElectionLock(custody);
const identity = await custody.readProcessIdentity(process.pid); assert(identity.ok);
const proof = await testInterpreterProof();
const endpoint = freshEndpointName(dir), token = generateToken();
const lease = await lock.tryAcquire(dir, 1000); assert(lease);
writeToken(dir, token); writeEndpoint(dir, endpoint); writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
writeDiagnostics(dir, initialDiagnostics({ runtimeDirectory: dir, runtimeDirectoryBranch: 'xdg_state_home',
  endpoint, supervisorGeneration: 1, singletonScope: null, nowMs: Date.now() }));
await lease.release();
assert.equal(claimDiagnostics(dir, endpoint, Date.now).status, 'claimed');
const emptyModels = join(dir, 'empty-models'); mkdirSync(emptyModels);
const host = new BrokerWorkerHost({ workerEntry: arm === 'custody-hang' ? join(import.meta.dir, 'cp106-hung-worker.ts')
  : join(import.meta.dir, '..', '..', '..', 'src', 'embedding', 'broker', 'worker.ts'),
  executionProvider: provider, workingDirectory: join(dir, 'run'), cacheRoot: arm === 'start-failure' ? emptyModels : models!,
  interpreterProof: proof, readyDeadlineMs: 180_000 }, { custody, outerTree: null, supervisorIdentity: identity.value, nowMs: Date.now });
const events: string[] = [];
const supervisor = new Supervisor({ runtimeDirectory: dir, endpoint, buildIdentity: 'cp106-process-arm', singletonScope: null,
  custodyDeadlineMs: arm === 'custody-hang' ? 250 : undefined }, { worker: host, channel, nowMs: Date.now,
  diagnostic: event => { events.push(event); }, gpuIncident: (exitClass, step) => {
    const facts = host.gpuFailureFacts(); if (facts) appendGpuIncident(dir, makeGpuIncident(facts, { at: Date.now(),
      bootEpochMs: machineBootEpochMs(), generationsOpened: 1, exitClass, step }));
  } });
const wait = async (predicate: () => boolean, limit = 180_000) => {
  const deadline = Date.now() + limit;
  while (!predicate()) { assert(Date.now() < deadline, 'process arm timed out'); await Bun.sleep(25); }
};
try {
  assert((await supervisor.start()).ok);
  if (arm === 'start-failure') {
    await assert.rejects(() => supervisor.startInitialWorker());
    assert.equal(supervisor.durableExitClass(), provider === 'cpu' ? null : 'gpu_context_lost');
  } else {
    await supervisor.startInitialWorker();
    if (arm === 'gpu-deaths') {
      const result = await host.dispatch({ kind: 'query', texts: ['owned synthetic process-arm query'] }); assert.equal(result.status, 'ok');
      for (let i = 0; i < 2; i++) {
        const generation = host.generation();
        // Captured OWN child object, never PID discovery or a realm kill.
        const child = (host as unknown as { generationState: { child: { kill(): void } } }).generationState.child;
        child.kill();
        if (i === 0 || provider === 'cpu') await wait(() => host.generation() !== null && host.generation() !== generation && host.state() === 'ready');
        else await wait(() => supervisor.terminalCondition() !== null);
      }
    } else {
      const dispatch = (supervisor as unknown as { dispatchWithCustodyDeadline(texts: string[], kind: 'query'): Promise<unknown> }).dispatchWithCustodyDeadline.bind(supervisor);
      for (let i = 0; i < 2; i++) {
        assert.equal(await dispatch(['owned hang fixture'], 'query'), 'custody_deadline');
        if (i === 0 || provider === 'cpu') await wait(() => host.state() === 'ready');
      }
    }
    assert.equal(supervisor.durableExitClass(), provider === 'cpu' ? null : 'gpu_context_lost');
    assert(!events.includes('gpu_fallback_cpu'));
  }
} finally { await supervisor.stop(); await host.stop(); }
const endLease = await lock.tryAcquire(dir, 1000); assert(endLease);
try { if (supervisor.durableExitClass()) writeSupervisorExit(dir, supervisor.durableExitClass()!); }
finally { await endLease.release(); }
if (provider !== 'cpu') {
  const outcome = await elect({ runtimeDirectory: dir, executionProvider: provider, lockWaitMs: 1000 }, { lock,
    liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'this owned library rig stopped above' }) },
    spawn: async () => { throw new Error('must wait, never spawn'); }, nowMs: Date.now,
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 } });
  assert.equal(outcome.status, 'gpu_blocked'); assert.equal(readGpuRecovery(dir).status, 'ok');
}
await Bun.write(join(dir, 'result.json'), JSON.stringify({ arm, mode, hold, events, scope: 'owned library supervisor/real child; no sink acceptance or G-PERF claim' }, null, 2));
console.log(JSON.stringify({ root: dir, arm, mode, completed: true }));
