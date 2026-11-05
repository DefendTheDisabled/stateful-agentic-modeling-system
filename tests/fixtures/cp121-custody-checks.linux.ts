/** CP121 actual pidfd/filter/record actors, with bounded injected observation races. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LinuxCustody, LinuxChannel } from '../../src/embedding/broker/adapter-linux.js';
import { LinuxProcessReference, qualifyLinuxRuntime, readLinuxIdentity, readLinuxScope, readPrivateLinuxRecord,
  writePrivateLinuxRecord, LINUX_LLAMA_OWNERSHIP_SCHEMA, linuxRetirementCertificate, parseLinuxOwnership,
  type LinuxOwnership, type LinuxProcessIdentity } from '../../src/embedding/broker/linux-ownership.js';
import { encodeLinuxExecBlock, encodeLinuxServerCommit } from '../../src/embedding/broker/linux-bootstrap.js';
import { elect, createCustodyElectionLock } from '../../src/embedding/broker/election.js';
import { initialGenerations, writeGenerations } from '../../src/embedding/broker/failure-record.js';
import { linuxNative } from '../../src/embedding/broker/ffi-linux.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

export async function custodyCheck(which: string): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `cp121-a3-${which}-`));
  writeFileSync(join(root, 'OWNER'), 'CP121 A3 model-free generated process/record fixture\n');
  const dir = qualifyLinuxRuntime(join(root, 'realm')).runtimeDirectory, custody = new LinuxCustody(dir, 'llama');
  const scope = readLinuxScope(), self = readLinuxIdentity(process.pid, scope)!;
  const gen = 'a'.repeat(32), children: ReturnType<typeof Bun.spawn>[] = [];
  const record = (changes: object = {}): LinuxOwnership => ({ ...scope, schema: LINUX_LLAMA_OWNERSHIP_SCHEMA, platform: 'linux',
    realmId: custody.realmId, supervisor: self, supervisorGeneration: 1,
    endpoint: new LinuxChannel(custody, {}, '/tmp').freshEndpointName(), worker: null, workerAttempt: null, socketIdentity: null,
    guardPolicy: 'linux-x64-llama-worker/1', phase: 'admitting', server: null, ...changes } as LinuxOwnership);
  const publish = (r: LinuxOwnership) => writePrivateLinuxRecord(join(dir, 'linux-ownership'), r, 4096);
  const read = () => { const r = custody.readOwnership(); assert.equal(r.status, 'ok'); return r.status === 'ok' ? r.record : null!; };
  // Assertions must not increment the production-capture observer installed below.
  const observe = LinuxProcessReference.capture.bind(LinuxProcessReference);
  const state = (identity: LinuxProcessIdentity) => { const c = observe(scope, { pid: identity.pid, startTicks: identity.startTicks });
    if (c.status === 'live') c.reference.close(); return c.status; };
  async function line(child: ReturnType<typeof Bun.spawn>) {
    const r = (child.stdout as ReadableStream<Uint8Array>).getReader(); let out = '';
    while (!out.includes('\n')) { const p = await r.read(); if (p.done) throw new Error(`actor_no_ack_${await child.exited}`); out += Buffer.from(p.value).toString(); }
    r.releaseLock(); return JSON.parse(out.split('\n')[0]!);
  }
  function unguarded() {
    const c = Bun.spawn([process.execPath, '--no-env-file', '-e', 'setInterval(()=>{},1000)'],
      { env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }); children.push(c); return c;
  }
  async function stop(identity: LinuxProcessIdentity) {
    const c = LinuxProcessReference.capture(scope, { pid: identity.pid, startTicks: identity.startTicks });
    if (c.status === 'live') { try { assert(await c.reference.terminate(2000)); } finally { c.reference.close(); } }
    else assert.equal(c.status, 'dead');
  }
  try {
    if (which === 'cpu-deadline') {
      const cpu = new LinuxCustody(dir, 'cpu'), { server: _, ...base } = record();
      const cpuRecord = { ...base, schema: 'sams.broker.linux-ownership/1', guardPolicy: 'linux-x64-process-closure-core1/1' };
      writePrivateLinuxRecord(join(dir, 'linux-ownership'), cpuRecord, 4096);
      const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
        join(import.meta.dir, 'embedding-broker/cp121-shim-parent.ts'), root, 'cpu'],
        { cwd: root, env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }); children.push(c);
      const first = await line(c); cpu.beginWorkerAttempt(c.pid, gen);
      const admitted = cpu.admitWorker(c.pid, gen, first.workerGuard); assert(admitted);
      assert.equal(cpu.retire(), false, 'cpu_live_retire_refused');
      assert.equal(cpu.markWorkerServing(gen), true, 'cpu_failed_retire_does_not_fence_serving');
      const terminate = LinuxProcessReference.prototype.terminate; let budget = 0;
      LinuxProcessReference.prototype.terminate = function (ms) { budget = ms!; return terminate.call(this, ms); };
      try {
        assert.equal(await admitted.terminate(), true); assert.equal(budget, 5000, 'cpu_generation_deadline_unchanged');
        const s = unguarded(); await Bun.sleep(10); const supervisor = readLinuxIdentity(s.pid, scope)!;
        writePrivateLinuxRecord(join(dir, 'linux-ownership'), { ...cpuRecord, supervisor }, 4096);
        assert.equal(await cpu.repair(), true);
        assert(budget > 4500 && budget <= 5000, 'cpu_repair_deadline_unchanged');
      } finally { LinuxProcessReference.prototype.terminate = terminate; admitted.dispose(); }
      return;
    }
    if (which === 'retired') {
      const channel = new LinuxChannel(custody, {}, '/tmp'), endpoint = channel.freshEndpointName();
      const socket = await channel.createEndpoint(endpoint, s => s.destroy());
      const r = record({ phase: 'retired', endpoint, socketIdentity: socket.identity }); publish(r);
      assert.equal(linuxRetirementCertificate(read()), true);
      assert.equal(state(self), 'live'); assert.equal(custody.modelOwnerLiveness(), 'dead', 'retired_first_liveness');
      const proof = custody.modelOwnerProof(); assert(proof, 'retired_first_proof');
      const lock = custody.acquireLease(); assert.equal(lock.status, 'held');
      if (lock.status !== 'held') throw new Error('lease unavailable');
      try { assert.equal(custody.cleanupProvedDeadSocket(proof), true, 'retired_socket_cleanup'); }
      finally { lock.release(); await socket.close(); }
      // Genuine election and custodied successor while the old, model-free
      // supervisor (this actor) is still alive, with no marker or pair.
      writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
      let next: Awaited<ReturnType<LinuxCustody['spawnSupervisor']>> | undefined;
      const elected = await elect({ runtimeDirectory: dir, executionProvider: 'llamacpp-cuda', lockWaitMs: 1000 }, {
        lock: createCustodyElectionLock(custody), nowMs: Date.now,
        liveness: { recordedSupervisor: async () => { const value = custody.modelOwnerLiveness();
          return { liveness: value === 'unknown' ? 'unanswerable' : value, detail: 'actual /2 certificate' }; } },
        freshEndpoint: () => channel.freshEndpointName(), failureBound: { threshold: 5, windowMs: 600000, cooldownMs: 300000 },
        spawn: async ({ endpoint, supervisorGeneration }) => { next = await custody.spawnSupervisor({ executablePath: process.execPath,
          arguments: ['--no-env-file', join(import.meta.dir, 'embedding-broker/linux-native-role.ts'), 'launch-child', dir],
          workingDirectory: dir, environment: { ...process.env } as Record<string, string> }, { endpoint, supervisorGeneration: supervisorGeneration! }); },
      });
      assert.equal(elected.status, 'elected', 'retired_successor'); assert(next);
      const successorLease = custody.acquireLease(); assert(successorLease.status === 'held');
      try {
        assert.equal(custody.cleanupProvedDeadSocket(proof), false, 'stale_retired_proof_after_successor');
        assert.equal(custody.modelOwnerProof(), null, 'live_successor_is_not_retired_certificate');
      } finally { successorLease.release(); }
      next.dispose(); await stop(next.identity);
      assert.equal(state(self), 'live'); assert.equal(custody.retire(), false, 'late_retired_writer');
      return;
    }
    if (which === 'confusables') {
      const base = record({ phase: 'retired' });
      for (const changes of [{ phase: 'admitting' }, { worker: { ...self, generation: gen } }, { server: self },
        { workerAttempt: { ...self, generation: gen } }, { bootId: '00000000-0000-0000-0000-000000000000' },
        { realmId: '0'.repeat(64) }, { uid: scope.uid + 1 }, { schema: 'sams.broker.linux-ownership/1' }]) {
        publish({ ...base, ...changes } as LinuxOwnership);
        assert.notEqual(custody.modelOwnerLiveness(), 'dead', `retirement_confusable_${JSON.stringify(changes)}`);
        assert.equal(custody.modelOwnerProof(), null); assert.equal(custody.admitServer(self.pid, gen, {}, () => true), null);
      }
      assert.equal(parseLinuxOwnership(JSON.stringify(base), 'cpu'), null);
      assert(parseLinuxOwnership(JSON.stringify(base), 'llama')); return;
    }
    if (which.startsWith('repair')) {
      const s = unguarded(), w = unguarded(), b = unguarded();
      await Bun.sleep(20);
      const si = readLinuxIdentity(s.pid, scope)!, wi = readLinuxIdentity(w.pid, scope)!, bi = readLinuxIdentity(b.pid, scope)!;
      const nullWorker = which === 'repair-null', later = which === 'repair-later';
      const remembered = later ? { ...bi, startTicks: (BigInt(bi.startTicks) - 1n).toString() } : bi;
      publish(record({ supervisor: si, worker: nullWorker ? null : { ...wi, generation: gen }, server: remembered }));
      let rereadAfterDeath = false, serverCaptures = 0, signals = 0;
      const originalRead = custody.readOwnership.bind(custody), capture = LinuxProcessReference.capture;
      custody.readOwnership = () => { const value = originalRead();
        if (state(si) === 'dead') { rereadAfterDeath = true; assert.equal(state(bi), 'live', 'repair_stable_read_before_server'); }
        return value; };
      LinuxProcessReference.capture = (sc, identity, native) => {
        if (identity.pid === b.pid) { serverCaptures++;
          const observed = capture(sc, identity, { ...(native ?? linuxNative), kill: fd => { signals++; return (native ?? linuxNative).kill(fd); } });
          if (which === 'repair-slow' && observed.status === 'live') {
            const terminate = observed.reference.terminate.bind(observed.reference);
            observed.reference.terminate = async (ms = 0) => { assert(ms > 5000 && ms <= 60000, 'llama_repair_gpu_deadline');
              await Bun.sleep(5100); return terminate(ms - 5100); };
          }
          return observed; }
        return capture(sc, identity, native);
      };
      try { assert.equal(await custody.repair(which === 'repair-slow' ? undefined : 2000), true, 'repair_server_step'); }
      finally { LinuxProcessReference.capture = capture; custody.readOwnership = originalRead; }
      assert(rereadAfterDeath); assert(serverCaptures > 0, 'repair_captured_server');
      assert.equal(state(si), 'dead'); if (!nullWorker) assert.equal(state(wi), 'dead');
      assert.equal(state(bi), later ? 'live' : 'dead', 'repair_server_death');
      assert.equal(signals, later ? 0 : 1, 'later_incarnation_no_signal'); return;
    }
    publish(record());
    const spawnParent = async (generation: string) => {
      const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
        join(import.meta.dir, 'embedding-broker/cp121-shim-parent.ts'), root, which.startsWith('outer') ? which : 'normal', generation],
        { cwd: root, env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }); children.push(c);
      const first = await line(c);
      custody.beginWorkerAttempt(c.pid, generation);
      const admitted = custody.admitWorker(c.pid, generation, first.workerGuard); assert(admitted, 'actual_worker_admitted');
      assert.equal(admitted.ownership.guardPolicy, 'linux-x64-llama-worker/1');
      assert.equal((admitted.ownership as any).workerFilter, 'guard_freeze');
      assert.equal((admitted.ownership as any).serverFilter, 'required_before_exec');
      return { c, first, admitted, generation };
    };
    const w = await spawnParent(gen);
    try {
      const admit = () => custody.admitServer(w.c.pid, gen, w.first.ack, () => true);
      if (which.startsWith('outer')) {
        assert(w.first.workerGuard.guards.seccompFilters >= 2, 'real_outer_filter_present');
        if (which === 'outer-no-server') {
          assert.equal(w.first.ack.guards.seccompFilters, w.first.workerGuard.guards.seccompFilters);
          assert.equal(admit(), null, 'server_extra_filter_required');
          assert.equal(await w.admitted.terminate(2000), true); return;
        }
        assert.equal(w.first.ack.guards.seccompFilters, w.first.workerGuard.guards.seccompFilters + 1);
      }
      if (which === 'ack-race') {
        const terminate = LinuxProcessReference.prototype.terminate;
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        LinuxProcessReference.prototype.terminate = async function (ms) {
          if (this.identity.pid === w.c.pid) await gate;
          return terminate.call(this, ms);
        };
        try { const pending = w.admitted.terminate(2000);
          assert.equal(state(w.first.workerGuard), 'live'); assert.equal(admit(), null, 'terminated_ack_fenced');
          release(); assert.equal(await pending, true);
        } finally { release(); LinuxProcessReference.prototype.terminate = terminate; } return;
      }
      if (which === 'retire-race') {
        assert.equal(custody.retire(), false); assert.equal(admit(), null, 'retirement_fence');
        assert.equal(await w.admitted.terminate(2000), true); assert.equal(custody.retire(), true);
        assert.equal(admit(), null); return;
      }
      const go = admit(); assert(go, 'actual_server_admitted');
      assert.deepEqual(read().server, go.server, 'server_published_before_go');
      assert.equal(admit(), null, 'prior_live_server_blocks');
      if (which === 'unknown') {
        publish({ ...read(), server: { ...self, startTicks: (BigInt(self.startTicks) + 1n).toString() } } as LinuxOwnership);
        assert.equal(admit(), null, 'prior_unknown_server_blocks');
        assert.equal(await w.admitted.terminate(2000), false, 'unknown_server_death');
        const replacement = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', join(import.meta.dir, 'embedding-broker/cp121-shim-parent.ts'), root, 'normal', 'b'.repeat(32)],
          { cwd: root, env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }); children.push(replacement);
        const ack = await line(replacement); custody.beginWorkerAttempt(replacement.pid, 'b'.repeat(32));
        assert.equal(custody.admitWorker(replacement.pid, 'b'.repeat(32), ack.workerGuard), null, 'unknown_blocks_worker_replacement');
        return;
      }
      if (which === 'delayed' || which === 'slow-death') {
        const independent = unguarded(); await Bun.sleep(10); const bi = readLinuxIdentity(independent.pid, scope)!;
        publish({ ...read(), server: bi } as LinuxOwnership);
        let release!: () => void, called = false, settled = false, remaining = 0;
        const wait = new Promise<void>(r => { release = r; }), capture = LinuxProcessReference.capture;
        LinuxProcessReference.capture = (sc, identity, native) => {
          const c = capture(sc, identity, native);
          if (identity.pid === bi.pid && c.status === 'live') {
            const terminate = c.reference.terminate.bind(c.reference);
            c.reference.terminate = async (ms = 5000) => { called = true; remaining = ms;
              assert.equal(state(w.first.workerGuard), 'dead', 'worker_before_server');
              if (which === 'slow-death') { assert(ms > 5000 && ms <= 60000, 'llama_generation_gpu_deadline');
                await Bun.sleep(5100); return terminate(ms - 5100); }
              await wait; return terminate(ms); };
          } return c;
        };
        try {
          const pending = w.admitted.terminate(which === 'slow-death' ? undefined : 1000).then(result => { settled = true; return result; });
          const end = performance.now() + 1000; while (!called && performance.now() < end) await Bun.sleep(2);
          assert(called, 'delayed_server_step'); assert.equal(settled, false, 'no_death_before_server');
          assert(remaining > 0 && remaining <= (which === 'slow-death' ? 60000 : 1000), 'same_remaining_deadline');
          assert.equal(state(bi), 'live'); release(); assert.equal(await pending, true);
        } finally { release(); LinuxProcessReference.capture = capture; } return;
      }
      if (which === 'commit-race' || which === 'late') {
        w.c.stdin!.write(encodeLinuxServerCommit(go, encodeLinuxExecBlock('/usr/bin/python3',
          [join(import.meta.dir, 'embedding-broker/cp121-exec-target.py'), 'hold'], {})));
        await w.c.stdin!.end(); await Bun.sleep(30);
        assert.equal(state(go.server), 'live', 'committed_fixture_running');
      }
      // publication/go arms deliberately withhold commit. That model-free shim
      // is still recorded and must be covered by the same termination.
      assert.equal(await w.admitted.terminate(2000), true, 'server_covering_death');
      assert.equal(state(go.server), 'dead', 'recorded_server_dead_on_return');
      assert.equal(admit(), null, 'late_old_ack');
      if (which === 'late') {
        const next = await spawnParent('b'.repeat(32));
        try { const before = readFileSync(join(dir, 'linux-ownership'), 'utf8');
          assert.equal(admit(), null, 'old_generation_cannot_mutate_successor');
          assert.equal(readFileSync(join(dir, 'linux-ownership'), 'utf8'), before); assert.equal(await next.admitted.terminate(2000), true);
        } finally { next.admitted.dispose(); }
      }
    } finally { w.admitted.dispose(); }
  } finally {
    for (const c of children) { if (c.exitCode === null) c.kill('SIGKILL'); await c.exited; }
  }
}
