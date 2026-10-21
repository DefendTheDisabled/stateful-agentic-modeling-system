/** CP-stm-093 B Linux OS mechanisms. The common broker owns queues, protocol,
 * budgets, election/monitor policy and producers. No service manager or tree
 * census; custody here covers the exact admitted model owner, not descendants.
 * Platform-specific facts deliberately contain no Windows SID/job assertions.
 */
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { CustodyLaunchRequest } from './custody-backend.js';
import {
  acquireLinuxLock, ensurePrivateLinuxDirectory, LINUX_GUARD_POLICY, LINUX_OWNERSHIP_SCHEMA,
  LinuxProcessReference, linuxRetirementCertificate, parseLinuxOwnership, readLinuxIdentity, readLinuxOwnership,
  repairLinuxModelOwner, sameLinuxIdentity, sameLinuxScope, validateEffectiveLinuxRuntime,
  verifyLocalLinuxDirectory, verifyPrivateLinuxDirectory, writePrivateLinuxRecord,
  type LinuxOwnership, type LinuxProcessIdentity, type LinuxScope, type LinuxWorkerIdentity,
} from './linux-ownership.js';
import {
  LINUX_RELEASE_SCHEMA, parseLinuxGuard, verifyLinuxWorkerGuard,
  type LinuxWorkerRelease,
} from './linux-bootstrap.js';

export interface LinuxPathFacts {
  readonly platform: 'linux';
  readonly ownerUid: number;
  readonly mode: number;
  readonly pathType: 'directory' | 'socket';
}
export interface LinuxRestrictedEndpoint {
  readonly endpoint: string;
  readonly facts: LinuxPathFacts;
  readonly refusedDuringRestriction: number;
  close(): Promise<void>;
}
export interface LinuxCustodyFacts {
  readonly platform: 'linux';
  readonly guarantee: 'exact_admitted_model_owner';
  readonly guardPolicy: typeof LINUX_GUARD_POLICY;
  readonly parentDeathSignal: 9;
  readonly allThreadFilter: 'verified';
}
export interface LinuxAdmittedWorker {
  readonly identity: LinuxWorkerIdentity;
  readonly ownership: LinuxCustodyFacts;
  readonly release: LinuxWorkerRelease;
  terminate(timeoutMs?: number): Promise<boolean>;
  liveness(): 'alive' | 'dead' | 'unknown';
  dispose(): void;
}
export type LinuxLaunchBoundary = 'spawned' | 'ownership_published' | 'committed';

/** Narrow Linux semantic API for the provisional common-contract integration.
 * This is NOT a second broker/client or a new launch-authority process.
 */
export class LinuxCustody {
  readonly platform = 'linux' as const;
  readonly runtimeDirectory: string;
  readonly scope: LinuxScope;
  readonly realmId: string;
  #retired = false;
  constructor(runtimeDirectory: string) {
    const qualified = validateEffectiveLinuxRuntime(runtimeDirectory);
    this.runtimeDirectory = qualified.runtimeDirectory;
    this.scope = qualified.scope;
    this.realmId = qualified.realmId;
  }
  acquireLease() { return acquireLinuxLock(this.runtimeDirectory); }
  readOwnership() { return readLinuxOwnership(this.runtimeDirectory, this.scope, this.realmId); }

  /** Called UNDER the existing election lease, including when the pair is absent. */
  modelOwnerLiveness(): 'alive' | 'dead' | 'unknown' {
    const read = this.readOwnership();
    if (read.status === 'absent') return 'dead'; // record-before-C excludes an unrecorded admitted owner
    if (read.status !== 'ok') return 'unknown';
    if (linuxRetirementCertificate(read.record)) return 'dead';
    const supervisor = LinuxProcessReference.capture(this.scope, read.record.supervisor);
    if (supervisor.status === 'unknown') return 'unknown';
    if (supervisor.status === 'live') { supervisor.reference.close(); return 'alive'; }
    if (read.record.worker === null) return 'dead';
    const worker = LinuxProcessReference.capture(this.scope,
      { pid: read.record.worker.pid, startTicks: read.record.worker.startTicks });
    if (worker.status === 'live') { worker.reference.close(); return 'alive'; }
    return worker.status === 'dead' ? 'dead' : 'unknown';
  }

  /** Existing monitor authorization/lease are caller duties, not conferred by detection. */
  async repair(timeoutMs = 5000): Promise<boolean> {
    const read = this.readOwnership();
    if (read.status === 'absent') return true;
    if (read.status !== 'ok') return false;
    return (await repairLinuxModelOwner({ expected: read.record, scope: this.scope, realmId: this.realmId,
      timeoutMs, reread: () => {
        const last = this.readOwnership(); return last.status === 'ok' ? last.record : null;
      } })).safe;
  }

  /** Direct detached child, private one-shot stdin, durable identity BEFORE C.
   * No deadline, manager activation, launch nonce, or rollback of issued counters.
   * The test callback is not used by production and has no independent authority.
   */
  async spawnSupervisor(request: CustodyLaunchRequest, generation: { endpoint: string; supervisorGeneration: number },
    observe?: (boundary: LinuxLaunchBoundary, identity: LinuxProcessIdentity) => Promise<void>): Promise<{
      readonly identity: LinuxProcessIdentity; dispose(): void;
    }> {
    if (this.modelOwnerLiveness() !== 'dead') throw new Error('linux_old_owner_unresolved');
    const child = Bun.spawn([request.executablePath, ...request.arguments], {
      cwd: request.workingDirectory, env: { ...request.environment },
      stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', detached: true,
    });
    let observation: LinuxProcessReference | null = null, committed = false;
    try {
      const identity = readLinuxIdentity(child.pid, this.scope);
      if (!identity) throw new Error('linux_supervisor_identity_unavailable');
      const captured = LinuxProcessReference.capture(this.scope, identity);
      if (captured.status !== 'live') throw new Error('linux_supervisor_identity_unavailable');
      observation = captured.reference;
      await observe?.('spawned', identity);
      const record: LinuxOwnership = { ...this.scope, ...generation,
        schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: this.realmId, supervisor: identity,
        worker: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' };
      // Invalid caller metadata must not become a durable, permanently unusable record.
      if (!parseLinuxOwnership(JSON.stringify(record))) throw new Error('linux_generation_unqualified');
      writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'), record, 4096);
      await observe?.('ownership_published', identity);
      if (observation.liveness() !== 'alive') throw new Error('linux_supervisor_died_before_commit');
      child.stdin.write('C');
      await child.stdin.flush();
      child.stdin.end();
      committed = true;
      child.unref();
      // The transfer has happened. A diagnostic/test observer cannot turn it into
      // a counted spawn failure while the service is actually running.
      try { await observe?.('committed', identity); } catch { /* post-commit only */ }
      const held = observation; observation = null;
      return { identity, dispose() { held.close(); } };
    } finally {
      if (!committed) {
        child.stdin.end(); // EOF cannot release any worker/model
        if (observation) await observation.terminate(5000);
        else { child.kill(); await child.exited; } // this actual owned child, not a remembered PID
      }
      observation?.close();
    }
  }

  private ownRecord(): LinuxOwnership {
    if (this.#retired) throw new Error('linux_retired_writer');
    const read = this.readOwnership(), self = readLinuxIdentity(process.pid, this.scope);
    if (read.status !== 'ok' || !self || !sameLinuxIdentity(read.record.supervisor, self)
      || read.record.phase === 'retired') throw new Error('linux_not_current_supervisor');
    return read.record;
  }
  private publish(record: LinuxOwnership): void {
    this.ownRecord();
    writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'), record, 4096);
  }
  /** Supervisor-only actual-child adoption: independent guard readback, then
   * publish identity BEFORE returning the only identity-bound model permission.
   */
  admitWorker(actualChild: number, workerGeneration: string, rawAck: unknown): LinuxAdmittedWorker | null {
    let held: LinuxProcessReference | null = null;
    try {
      const ack = parseLinuxGuard(JSON.stringify(rawAck)), record = this.ownRecord();
      if (!ack || ack.type !== 'guarded' || ack.pid !== actualChild || !/^[0-9a-f]{32}$/.test(workerGeneration)) return null;
      const identity: LinuxWorkerIdentity = { pid: actualChild, startTicks: ack.startTicks, generation: workerGeneration };
      held = verifyLinuxWorkerGuard(ack, { scope: this.scope, worker: { pid: identity.pid, startTicks: identity.startTicks }, supervisor: record.supervisor });
      if (!held) return null;
      if (record.worker !== null) {
        const prior = LinuxProcessReference.capture(this.scope, { pid: record.worker.pid, startTicks: record.worker.startTicks });
        if (prior.status === 'live') prior.reference.close();
        if (prior.status !== 'dead') return null; // never overwrite an admitted live/unknown owner
      }
      this.publish({ ...record, worker: identity, phase: 'admitting' });
      const reference = held; held = null;
      return { identity, ownership: { platform: 'linux', guarantee: 'exact_admitted_model_owner', guardPolicy: LINUX_GUARD_POLICY,
        parentDeathSignal: 9, allThreadFilter: 'verified' },
        release: { schema: LINUX_RELEASE_SCHEMA, type: 'go', workerGeneration, bootId: this.scope.bootId,
          pidNamespace: this.scope.pidNamespace, worker: { pid: identity.pid, startTicks: identity.startTicks }, supervisor: record.supervisor },
        async terminate(timeoutMs = 5000) { return (await reference.terminate(timeoutMs)) !== null; },
        liveness: () => reference.liveness(), dispose: () => reference.close() };
    } catch { return null; }
    finally { held?.close(); }
  }
  markServing(worker: LinuxWorkerIdentity): boolean {
    try {
      const record = this.ownRecord();
      if (!record.worker || record.worker.generation !== worker.generation || !sameLinuxIdentity(record.worker, worker)) return false;
      this.publish({ ...record, phase: 'serving' }); return true;
    } catch { return false; }
  }
  /** Under lease, after listener/admission stop. No marker is needed for this
   * certificate. Final diagnostics/marker/pair removal are common-core duties.
   */
  retire(): boolean {
    try {
      const record = this.ownRecord();
      if (record.worker) {
        const old = LinuxProcessReference.capture(this.scope, { pid: record.worker.pid, startTicks: record.worker.startTicks });
        if (old.status === 'live') old.reference.close();
        if (old.status !== 'dead') return false;
      }
      this.publish({ ...record, worker: null, phase: 'retired' });
      this.#retired = true; // irreversible local fence, including late callbacks
      return true;
    } catch { return false; }
  }
}

export class LinuxChannel {
  readonly platform = 'linux' as const;
  readonly directory: string;
  constructor(readonly custody: LinuxCustody, runtimeEnvironment = process.env, privateTemporaryRoot = '/tmp') {
    const { uid } = custody.scope, suffix = `sams-${custody.realmId.slice(0, 24)}`;
    const candidates = [runtimeEnvironment.XDG_RUNTIME_DIR, `/run/user/${uid}`];
    let selected: string | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const root = verifyLocalLinuxDirectory(candidate);
        if (Buffer.byteLength(join(root, suffix, `b-${'0'.repeat(32)}.sock`)) <= 107) {
          selected = verifyLocalLinuxDirectory(ensurePrivateLinuxDirectory(join(root, suffix))); break;
        }
      } catch { /* not ours/unsafe/missing: try the private durable fallback */ }
    }
    const durable = join(custody.runtimeDirectory, 'channel');
    this.directory = selected ?? ensurePrivateLinuxDirectory(Buffer.byteLength(join(durable, `b-${'0'.repeat(32)}.sock`)) <= 107
      ? durable : join(privateTemporaryRoot, `sams-${uid}-${custody.realmId.slice(0, 24)}`));
    verifyLocalLinuxDirectory(this.directory);
  }
  freshEndpointName(): string { return join(this.directory, `b-${randomBytes(16).toString('hex')}.sock`); }
  async createEndpoint(endpoint: string, onConnection: (socket: Socket) => void): Promise<LinuxRestrictedEndpoint> {
    verifyPrivateLinuxDirectory(this.directory);
    if (dirname(endpoint) !== this.directory || Buffer.byteLength(endpoint) > 107 || !/^b-[0-9a-f]{32}\.sock$/.test(endpoint.slice(this.directory.length + 1))) {
      throw new Error('linux_endpoint_unqualified');
    }
    // No stale unlink on connect/bind failure. A random occupied name is refused.
    try { lstatSync(endpoint); throw new Error('linux_endpoint_occupied'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let permitted = false, refused = 0;
    const server = createServer(socket => { if (permitted) onConnection(socket); else { refused++; socket.destroy(); } });
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
      chmodSync(endpoint, 0o600);
      const state = lstatSync(endpoint);
      if (!state.isSocket() || state.uid !== this.custody.scope.uid || (state.mode & 0o7777) !== 0o600) throw new Error('linux_endpoint_unqualified');
      permitted = true;
      let closed = false;
      return { endpoint, facts: { platform: 'linux', ownerUid: state.uid, mode: 0o600, pathType: 'socket' },
        get refusedDuringRestriction() { return refused; }, async close() {
          if (closed) return; closed = true; permitted = false;
          await new Promise<void>(resolve => server.close(() => resolve()));
          // node:net normally removes its own socket. If retained, unlink only the
          // exact inode this listener created; never a replacement's pathname.
          try {
            const current = lstatSync(endpoint);
            if (current.dev === state.dev && current.ino === state.ino && current.isSocket()) unlinkSync(endpoint);
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        } };
    } catch (error) { server.close(); throw error; }
  }
}
