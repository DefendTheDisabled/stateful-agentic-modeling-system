/** G4's actual founder-death matrix; no synthetic owner or endpoint proxy for
 * model admission. Existing native EOF/CLOEXEC controls supply pipe opposites.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { BrokerClient, type BrokerClientConfig, type BrokerClientDependencies } from '../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { LinuxCustody, type LinuxLaunchBoundary } from '../../src/embedding/broker/adapter-linux.js';
import { linuxNative } from '../../src/embedding/broker/ffi-linux.js';
import { acquireLinuxLock, LinuxProcessReference, qualifyLinuxRuntime, readLinuxIdentity, sameLinuxIdentity,
  type LinuxProcessIdentity, type LinuxScope } from '../../src/embedding/broker/linux-ownership.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { readGenerations } from '../../src/embedding/broker/failure-record.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import { locatePublicTestModelCache } from '../fixtures/public-model-cache.js';
const modelsRoot = locatePublicTestModelCache(), ordinary = process.getuid?.() !== 0;
const signal = dlopen('libc.so.6', { pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
async function until<T>(read: () => T | null, ms = 20000): Promise<T> {
  const end = performance.now() + ms;
  while (performance.now() < end) { const value = read(); if (value !== null) return value; await Bun.sleep(5); }
  throw new Error('founder boundary observation deadline');
}
function state(scope: LinuxScope, identity: LinuxProcessIdentity) {
  const value = LinuxProcessReference.capture(scope, identity);
  if (value.status === 'live') value.reference.close();
  return value.status;
}
async function signalOwned(scope: LinuxScope, identity: LinuxProcessIdentity, number: number) {
  const held = LinuxProcessReference.capture(scope, identity);
  if (held.status !== 'live') throw new Error('expected owned live founder/supervisor');
  const fd = linuxNative.openPid(identity.pid);
  try {
    const now = readLinuxIdentity(identity.pid, scope);
    expect(now && sameLinuxIdentity(now, identity)).toBe(true);
    expect(fd).toBeGreaterThanOrEqual(0);
    expect(signal.symbols.pidfd_send_signal(fd, number, null, 0)).toBe(0);
  } finally { if (fd >= 0) linuxNative.close(fd); held.reference.close(); }
}
function mappings(identity: LinuxProcessIdentity) {
  return readFileSync(`/proc/${identity.pid}/maps`, 'utf8').split('\n').filter(line => /libonnxruntime\.so|\.onnx(?:\s|$)/.test(line));
}
function modelChildren(scope: LinuxScope, supervisor: LinuxProcessIdentity) {
  const pids = new Set<number>();
  for (const task of readdirSync(`/proc/${supervisor.pid}/task`)) {
    try { for (const pid of readFileSync(`/proc/${supervisor.pid}/task/${task}/children`, 'utf8').trim().split(/\s+/).filter(Boolean)) pids.add(Number(pid)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } // a finished thread, not a negative global census
  }
  return [...pids].map(pid => readLinuxIdentity(pid, scope)).filter((identity): identity is LinuxProcessIdentity => !!identity)
    .filter(identity => mappings(identity).length > 0).map(identity => ({ pid: identity.pid, startTicks: identity.startTicks }));
}
async function cleanup(directory: string) {
  const lease = await until(() => { const value = acquireLinuxLock(directory); return value.status === 'held' ? value : null; }, 6000);
  try { expect(await new LinuxCustody(directory).repair()).toBe(true); } finally { lease.release(); }
}
for (const boundary of ['spawned', 'ownership_published', 'committed'] as LinuxLaunchBoundary[]) {
  test.skipIf(!modelsRoot || !ordinary)(`actual founder dies at ${boundary}; delayed supervisor consumes EOF or committed C and sole CPU owner serves`, async () => {
    const qualified = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, `founder-${boundary}-`)));
    const { runtimeDirectory: directory, scope } = qualified;
    const founder = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-founder-boundary.ts'),
      JSON.stringify({ directory, boundary })], { env: { ...process.env }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    const error = new Response(founder.stderr).text();
    let client: BrokerClient | null = null, observed: { founder: LinuxProcessIdentity; supervisor: LinuxProcessIdentity; boundary: string; ownership: unknown } | null = null;
    try {
      observed = await until(() => {
        const marker = join(directory, 'cp093-founder-boundary');
        return existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null;
      });
      const at = observed!;
      expect(at.boundary).toBe(boundary);
      expect(mappings(at.supervisor)).toEqual([]);
      expect(modelChildren(scope, at.supervisor)).toEqual([]);
      const locked = acquireLinuxLock(directory); expect(locked.status).toBe('contended');
      if (locked.status === 'held') locked.release();
      if (boundary === 'spawned') expect(at.ownership).toMatchObject({ status: 'absent' });
      else expect(at.ownership).toMatchObject({ status: 'ok', record: { supervisor: at.supervisor, worker: null, phase: 'admitting' } });
      await signalOwned(scope, at.founder, 9); await founder.exited;
      expect(state(scope, at.founder)).toBe('dead');
      const released = acquireLinuxLock(directory); expect(released.status).toBe('held');
      if (released.status === 'held') released.release();
      await signalOwned(scope, at.supervisor, 18); // only now can the actual prelude consume C or EOF
      if (boundary !== 'committed') await until(() => state(scope, at.supervisor) === 'dead' ? true : null);
      else await until(() => {
        const read = new LinuxCustody(directory).readOwnership();
        return read.status === 'ok' && sameLinuxIdentity(read.record.supervisor, at.supervisor)
          && read.record.socketIdentity !== null ? true : null;
      }); // bind, not READY: avoid a cold-bind delay falsely authorising M3
      const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
      if (!base.ok) throw new Error('borrower composition refused');
      const old = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
      const availability = new AvailabilitySeam();
      client = new BrokerClient({ ...old.config, runtimeDirectory: directory }, { ...old.deps, availability });
      const providers = createBrokerProviders(client, availability);
      await base.composition.client.close();
      let vector: Float32Array | null = null;
      const end = performance.now() + 50000;
      while (!vector && performance.now() < end) { vector = await providers.foreground.embedDocument('The committed broker serves after its founder exits.'); if (!vector) await Bun.sleep(25); }
      expect(vector).not.toBeNull(); expect(vector!.length).toBe(768); expect([...vector!].every(Number.isFinite)).toBe(true);
      const final = new LinuxCustody(directory).readOwnership(); expect(final.status).toBe('ok');
      if (final.status !== 'ok' || !final.record.worker) throw new Error('serving owner absent');
      expect(mappings(final.record.supervisor)).toEqual([]);
      expect(modelChildren(scope, final.record.supervisor)).toEqual([{ pid: final.record.worker.pid, startTicks: final.record.worker.startTicks }]);
      expect(sameLinuxIdentity(final.record.supervisor, at.supervisor)).toBe(boundary === 'committed');
      const counts = readGenerations(directory); expect(counts.status).toBe('ok');
      if (counts.status === 'ok') expect(counts.record).toMatchObject(boundary === 'committed'
        ? { generationsOpened: 1, generationsClosed: 0, failureCount: 0 }
        : { generationsOpened: 2, generationsClosed: 1, failureCount: 1 });
      console.log('CP093 actual founder boundary', JSON.stringify({ boundary, at, final: final.record, counts,
        soleModelChildren: modelChildren(scope, final.record.supervisor), founderStderr: await error }));
    } finally {
      await client?.close();
      if (observed && state(scope, observed.founder) === 'live') await signalOwned(scope, observed.founder, 9);
      try { founder.kill(); } catch {} await founder.exited;
      if (observed && state(scope, observed.supervisor) === 'live') await signalOwned(scope, observed.supervisor, 18);
      await cleanup(directory);
    }
  }, 90000);
}
