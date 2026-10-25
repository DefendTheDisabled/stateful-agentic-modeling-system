/** Native-child faults. Every signal is bound to the fixture's registered
 * R/endpoint/generation + creation identity + private custody membership.
 * No OS-wide process enumeration, process-name matching, ports or live realms. */
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeClient } from './client.js';
import { output, receipt, runRoot, until, type RuntimeJob } from './owned.js';

export async function faultArm(job: RuntimeJob) {
  const marker = join(job.root, 'gpu-disabled');
  const control = join(job.root, 'cp106-fault-control.json');
  writeFileSync(control, JSON.stringify({ runRoot: runRoot(job), owner: job.owner }));
  if (job.arm === 'no_device') writeFileSync(marker, 'process-local GPU factory injection; not host driver state');
  const context = await makeClient(job), provider = context.providers.background;
  const records = await context.load('src/embedding/broker/failure-record.ts');
  const incidents = await context.load('src/embedding/broker/gpu-incidents.ts').catch(() => null);
  const w32 = await context.load('src/embedding/broker/ffi-win32.ts');
  const produced: Array<{ binding: string | null; success: boolean }> = [];
  const document = async () => {
    const result = await provider.embedDocumentAttributed('CP106 owned runtime fault control');
    produced.push({ binding: result.binding, success: result.vector !== null });
    output(job, 'produced.json', produced); return result;
  };
  const workerFile = join(runRoot(job), 'current-worker.json');
  const current = () => JSON.parse(readFileSync(workerFile, 'utf8'));
  async function boundHandle() {
    const worker = current(), endpoint = records.readEndpoint(context.runtimeDirectory), generation = records.readGenerations(context.runtimeDirectory);
    assert.equal(worker.runtimeDirectory, context.runtimeDirectory);
    assert(endpoint.status === 'ok' && endpoint.record.endpoint === worker.endpoint);
    assert(generation.status === 'ok' && generation.record.generationsOpened === worker.generationsOpened);
    const supervisor = await context.backend.verifyRecordedIdentity(worker.supervisor); assert(supervisor.ok);
    const verified = await context.backend.verifyRecordedIdentity(worker.identity); assert(verified.ok);
    const address = await context.backend.deriveTreeAddress(context.runtimeDirectory); assert(address.ok);
    for (const identity of [supervisor.value, verified.value]) {
      const member = await context.backend.containsProcess(address.value, identity); assert(member.ok && member.value);
    }
    const opened = w32.openProcess(worker.identity.processId, true); assert(opened.handle !== w32.NULL_HANDLE);
    const token = w32.processStartTokenFromHandle(opened.handle);
    if (!token.ok || token.token !== worker.identity.startToken) { w32.closeHandle(opened.handle); throw new Error('captured child identity changed'); }
    return { worker, handle: opened.handle };
  }
  async function killWorker() {
    const bound = await boundHandle();
    try {
      receipt(job, { kind: 'injected_worker_kill', identity: bound.worker.identity, generationsOpened: bound.worker.generationsOpened });
      assert(w32.terminateProcess(bound.handle, 71));
    } finally { w32.closeHandle(bound.handle); }
    return bound.worker.identity.startToken;
  }
  async function suspendWorker() {
    const bound = await boundHandle();
    // Open the SAME captured PID with the extra suspend right, then verify the
    // creation token on that handle before any NtSuspendProcess call.
    w32.closeHandle(bound.handle);
    const { dlopen } = await import('bun:ffi');
    const kernel = dlopen('kernel32.dll', { OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' } });
    const native = dlopen('ntdll.dll', { NtSuspendProcess: { args: ['u64'], returns: 'i32' } });
    const handle = kernel.symbols.OpenProcess(0x100000 | 0x1000 | 0x0800 | 0x0001, 0, bound.worker.identity.processId);
    try {
      assert(handle !== 0n); const token = w32.processStartTokenFromHandle(handle);
      assert(token.ok && token.token === bound.worker.identity.startToken);
      const check = await context.backend.verifyRecordedIdentity(bound.worker.supervisor); assert(check.ok);
      const address = await context.backend.deriveTreeAddress(context.runtimeDirectory); assert(address.ok);
      const identity = await context.backend.verifyRecordedIdentity(bound.worker.identity); assert(identity.ok);
      const member = await context.backend.containsProcess(address.value, identity.value); assert(member.ok && member.value);
      assert.equal(native.symbols.NtSuspendProcess(handle), 0);
      receipt(job, { kind: 'injected_native_worker_process_suspend', identity: bound.worker.identity,
        scope: 'real native GPU worker process wedged; NOT a hardware GPU/driver hang' });
    } finally { if (handle !== 0n) w32.closeHandle(handle); native.close(); kernel.close(); }
  }
  try {
    if (job.arm === 'no_device' && job.mode === 'gpu') {
      assert.equal((await document()).vector, null);
    } else {
      assert((await document()).vector !== null, 'native worker must serve before a death/hang');
      if (job.arm === 'replacement_exhaustion') writeFileSync(marker, 'block GPU replacement factories');
      for (let i = 0; i < (job.arm === 'replacement_exhaustion' ? 1 : 2); i++) {
        const prior = current().identity.startToken;
        if (job.arm === 'hang') { await suspendWorker(); assert.equal((await document()).vector, null); }
        else await killWorker();
        if (i === 0 && job.arm !== 'replacement_exhaustion' || job.mode === 'cpu_only') {
          await until(() => existsSync(workerFile) && current().identity.startToken !== prior, 120_000);
          assert((await document()).vector !== null, 'first immediate replacement must actually serve');
        }
      }
    }
    if (job.mode === 'gpu') {
      // Real runSupervisor writes this through its ordinary leased teardown.
      await until(() => { const r = records.readSupervisorExit(context.runtimeDirectory);
        return r.status === 'ok' && r.record.exitClass === 'gpu_context_lost'; }, 30_000);
      await until(async () => await context.tree.treeLiveness(context.runtimeDirectory) === 'dead');
      await context.client.close();
      const missed = await document(); assert.equal(missed.vector, null); // ordinary client drives the elector
      assert.equal(typeof records.readGpuRecovery, 'function', 'CP106 recovery record contract');
      const recovery = records.readGpuRecovery(context.runtimeDirectory); assert.equal(recovery.status, 'ok');
      assert.equal(recovery.record.consecutiveFailures, 1);
      assert.equal(recovery.record.nextAttemptAtMs - recovery.record.lastFailureAtMs, 30_000);
      for (let i = 0; i < 3; i++) assert.equal((await document()).vector, null);
      assert.deepEqual(records.readGpuRecovery(context.runtimeDirectory), recovery, 'polling must not recount/rewrite the deadline');
      if (existsSync(marker)) unlinkSync(marker); // exact owned injection flag, not a cache/model file
      await Bun.sleep(Math.max(0, recovery.record.nextAttemptAtMs - Date.now()) + 50);
      assert((await document()).vector !== null, 'ordinary due request must return an actual native vector');
      assert(produced.filter(p => p.success).every(p => p.binding === 'webgpu/fp16'), 'GPU mode must never return a CPU payload');
      const attemptsPath = join(runRoot(job), 'factory-attempts.jsonl');
      if (existsSync(attemptsPath)) {
        const attempts = readFileSync(attemptsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert(!attempts.some(a => a.device === 'cpu'), 'GPU no-device arm must not even load a CPU model');
      }
      assert(incidents, 'CP106 classified incident contract');
      const log = incidents.readGpuIncidents(context.runtimeDirectory);
      output(job, 'faults.json', { arm: job.arm, mode: job.mode, produced, recovery,
        incidents: log, sinkPending: 'NOT RUN here; final main N18 sink/recovery pin required',
        scope: 'native worker and real broker records; process-local factory/suspend fault, not physical GPU disable/hang' });
    } else {
      assert(produced.filter(p => p.success).every(p => p.binding === 'cpu/q8'));
      output(job, 'faults.json', { arm: job.arm, mode: job.mode, produced,
        scope: 'explicit isolated global CPU-only native positive; GPU wait policy not inferred' });
    }
  } finally {
    if (existsSync(marker)) unlinkSync(marker);
    if (existsSync(control)) unlinkSync(control);
    await context.close();
  }
}
