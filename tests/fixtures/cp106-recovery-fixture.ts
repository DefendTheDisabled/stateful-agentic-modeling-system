/** Real SQLite/vec0 + real elector/availability/façade; only inference and time are synthetic. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from './isolation-paths.js';
import { AvailabilitySeam, BrokerRealmMirror } from '../../src/embedding/broker/availability.js';
import { BrokerEmbeddingProvider } from '../../src/embedding/broker/provider.js';
import type { BrokerClient, CallAttribution } from '../../src/embedding/broker/client.js';
import { elect, type ElectionDependencies } from '../../src/embedding/broker/election.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { initialGenerations, loadGpuRecoverySnapshot, machineBootEpochMs, writeGenerations, writeSupervisorExit } from '../../src/embedding/broker/failure-record.js';
import { GPU_ATTR, unit } from './cp106-writer-fixture.js';

export class RecoveryClock {
  time = Date.now();
  private next = 0;
  readonly timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  set = (callback: () => void, delay: number): number => {
    const id = ++this.next; this.timers.set(id, { at: this.time + delay, callback }); return id;
  };
  clear = (id: unknown): void => { this.timers.delete(id as number); };
  fireNext(): number {
    const [id, timer] = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
    if (!timer) throw new Error('no armed recovery timer');
    this.timers.delete(id); this.time = timer.at; timer.callback(); return timer.at;
  }
}

export function recoveryRig() {
  const root = createIsolatedTestDir('cp106-recovery-');
  const dir = join(root, 'runtime'); mkdirSync(dir, { mode: 0o700 });
  const clock = new RecoveryClock(), boot = machineBootEpochMs(clock.time);
  const seam = new AvailabilitySeam(), mirror = new BrokerRealmMirror(seam);
  let ready = false, deviceUsable = true;
  let calls = 0, registrations = 0;
  const bindings: string[] = [];
  const deps: ElectionDependencies = {
    lock: { tryAcquire: async () => ({ release: async () => {} }) },
    liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'injected model-free supervisor' }) },
    spawn: async request => { bindings.push(request.executionProvider); },
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
    nowMs: clock.now, bootEpochMs: () => boot,
  };
  const profile = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5',
    modelArtifactManifest: GPU_ATTR.modelArtifactManifest, tokenizerArtifactManifest: GPU_ATTR.tokenizerArtifactManifest,
    queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean', normalize: true,
    dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu', transformersVersion: '4.0.1',
    onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
  const client = {
    expectedProfile: () => profile,
    embeddingMode: 'gpu', runtimeDirectory: dir, lastProducedAttribution: null as typeof GPU_ATTR | null,
    async embed(request: { texts: string[] }, _events: unknown, attribution: CallAttribution) {
      calls++;
      if (!ready) {
        const outcome = await elect({ runtimeDirectory: dir, executionProvider: 'webgpu', lockWaitMs: 1 }, deps);
        if (outcome.status !== 'elected' || !deviceUsable) {
          seam.emit('unavailable'); return request.texts.map(() => null);
        }
        ready = true;
      }
      attribution.binding = 'webgpu/fp16'; attribution.attribution = GPU_ATTR;
      client.lastProducedAttribution = GPU_ATTR;
      return request.texts.map(() => unit());
    },
  };
  const provider = new BrokerEmbeddingProvider(client as unknown as BrokerClient, 'background', mirror);
  const register = provider.registerGpuRecoveryEpisode.bind(provider);
  provider.registerGpuRecoveryEpisode = () => { registrations++; register(); };
  const fail = () => {
    ready = false;
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 0 });
    writeSupervisorExit(dir, 'gpu_context_lost');
  };
  return { root, dir, clock, boot, provider, mirror, seam, fail, bindings,
    snapshot: () => loadGpuRecoverySnapshot(dir, { nowMs: clock.time, bootEpochMs: boot }),
    unavailable: () => seam.emit('unavailable'), calls: () => calls, registrations: () => registrations,
    setUsable: (value: boolean) => { deviceUsable = value; },
  };
}
