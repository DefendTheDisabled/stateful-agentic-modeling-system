/** CP-stm-093 B Linux OS mechanisms. The common broker owns queues, protocol,
 * budgets, election/monitor policy and producers. No service manager or tree
 * census; custody here covers the exact admitted model owner, not descendants.
 * Platform-specific facts deliberately contain no Windows SID/job assertions.
 */
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { linuxStartupDetail, type BrokerStartupDetail, type CustodyLaunchRequest,
  type CustodyResult, type ElectionLease, type LinuxCustodyBackend, type LinuxModelOwnerProof,
  type LinuxWorkerGenerationCustody, type LinuxCustodyOwnership, type ProcessIdentity, type ProcessLiveness } from './custody-backend.js';
import { linuxNative } from './ffi-linux.js';
import { createLinuxLaunchPipe } from './ffi-linux-launch.js';
import { readEndpoint, readGenerations } from './failure-record.js';
import { TREE_DEATH_VERIFICATION_MS } from './constants.js';
import {
  acquireLinuxLock, ensurePrivateLinuxDirectory, LINUX_GUARD_POLICY, LINUX_OWNERSHIP_SCHEMA,
  LINUX_LLAMA_GUARD_POLICY, LINUX_LLAMA_OWNERSHIP_SCHEMA, LINUX_SERVER_GUARD_POLICY,
  LinuxProcessReference, linuxRetirementCertificate, parseLinuxOwnership, readLinuxIdentity, readLinuxOwnership,
  repairLinuxModelOwner, sameLinuxIdentity, sameLinuxScope, validateEffectiveLinuxRuntime,
  readPrivateLinuxRecord, parseLinuxStartup, LINUX_STARTUP_SCHEMA,
  verifyLocalLinuxDirectory, verifyPrivateLinuxDirectory, writePrivateLinuxRecord,
  type LinuxOwnership, type LinuxProcessIdentity, type LinuxScope, type LinuxWorkerIdentity, type LinuxRealmKind,
} from './linux-ownership.js';
import {
  LINUX_RELEASE_SCHEMA, LINUX_SERVER_RELEASE_SCHEMA, inspectLinuxCorePolicy, parseLinuxGuard, verifyLinuxWorkerGuard,
  verifyLinuxServerGuard, type LinuxWorkerRelease, type LinuxServerRelease,
} from './linux-bootstrap.js';

/** The 'error' listener every accepted socket gets: see the connection handler in createEndpoint. */
const ignorePeerGone = (): void => { /* 'close' follows and its owner releases the connection */ };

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
  readonly identity: { readonly device: string; readonly inode: string };
  close(): Promise<void>;
}
export type LinuxCustodyFacts = LinuxCustodyOwnership;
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
export class LinuxCustody implements LinuxCustodyBackend {
  readonly platform = 'linux' as const;
  readonly runtimeDirectory: string;
  readonly scope: LinuxScope;
  readonly realmId: string;
  #retired = false;
  #attempt: LinuxWorkerIdentity | null = null;
  #fenced = new Set<string>();
  constructor(runtimeDirectory: string, readonly kind: LinuxRealmKind = 'cpu') {
    if (kind !== 'cpu' && kind !== 'llama') throw new Error('linux_realm_kind_unqualified');
    const qualified = validateEffectiveLinuxRuntime(runtimeDirectory);
    this.runtimeDirectory = qualified.runtimeDirectory;
    this.scope = qualified.scope;
    this.realmId = qualified.realmId;
  }
  acquireLease() { return acquireLinuxLock(this.runtimeDirectory); }
  readOwnership() { return readLinuxOwnership(this.runtimeDirectory, this.scope, this.realmId, this.kind); }
  private ownerDead(identity: LinuxProcessIdentity | null | undefined): boolean {
    if (!identity) return true;
    const capture = LinuxProcessReference.capture(this.scope, { pid: identity.pid, startTicks: identity.startTicks });
    if (capture.status === 'live') capture.reference.close();
    return capture.status === 'dead';
  }

  /** Nonmutating checks in the host, before elect/monitor/accounting. */
  preflight(): BrokerStartupDetail | null {
    try {
      const query = linuxNative.seccompCapability();
      if (query !== 0) return linuxStartupDetail('linux_kernel_capability_unavailable', ![-1, -13, -22, -38].includes(query));
      const fd = linuxNative.openPid(process.pid);
      if (fd < 0) return linuxStartupDetail('linux_kernel_capability_unavailable', ![-1, -13, -22, -38].includes(fd));
      try {
        if (linuxNative.exited(fd) !== 0) return linuxStartupDetail('linux_kernel_capability_unavailable', true);
      } finally { linuxNative.close(fd); }
      if (!readLinuxIdentity(process.pid, this.scope)) return linuxStartupDetail('linux_kernel_capability_unavailable', true);
      const corePolicy = inspectLinuxCorePolicy();
      if (corePolicy.status === 'refused') return linuxStartupDetail('linux_worker_sandbox_unavailable', corePolicy.retryable);
      return null;
    } catch { return linuxStartupDetail('linux_kernel_capability_unavailable', true); }
  }
  async probeSupport(): Promise<CustodyResult<void>> {
    return this.preflight() === null ? { ok: true, value: undefined }
      : { ok: false, failure: { reason: 'platform_unsupported' } };
  }
  async acquireElectionLease(runtimeDirectory: string): Promise<CustodyResult<ElectionLease>> {
    if (runtimeDirectory !== this.runtimeDirectory) return { ok: false, failure: { reason: 'identity_mismatch' } };
    const lock = this.acquireLease();
    return lock.status === 'held'
      ? { ok: true, value: { priorHolderAbandoned: 'undetermined', scope: 'global', async release() { lock.release(); } } }
      : { ok: false, failure: { reason: lock.status === 'contended' ? 'lease_contended' : 'platform_unsupported' } };
  }
  private identityToken(startTicks: string): string {
    return [this.scope.bootId, this.scope.uid, this.scope.pidNamespace.device, this.scope.pidNamespace.inode, startTicks].join(':');
  }
  async readProcessIdentity(processId: number): Promise<CustodyResult<ProcessIdentity>> {
    const identity = readLinuxIdentity(processId, this.scope);
    return identity ? { ok: true, value: { resourceKind: 'process-identity', processId,
      startToken: this.identityToken(identity.startTicks) } as ProcessIdentity }
      : { ok: false, failure: { reason: 'identity_mismatch' } };
  }
  async isProcessAlive(identity: ProcessIdentity): Promise<CustodyResult<ProcessLiveness>> {
    const parts = identity.startToken.split(':'), startTicks = parts.at(-1)!;
    if (!/^[1-9]\d{0,19}$/.test(startTicks) || identity.startToken !== this.identityToken(startTicks)) {
      return { ok: false, failure: { reason: 'identity_mismatch' } };
    }
    const capture = LinuxProcessReference.capture(this.scope, { pid: identity.processId, startTicks });
    if (capture.status !== 'live') return { ok: true, value: capture.status === 'dead' ? 'dead' : 'unanswerable' };
    capture.reference.close();
    return { ok: true, value: 'alive' };
  }
  modelOwnerProof(): LinuxModelOwnerProof | null {
    if (this.modelOwnerLiveness() !== 'dead') return null;
    const read = this.readOwnership();
    if (read.status === 'unusable') return null;
    return { platform: 'linux', realmId: this.realmId,
      supervisorGeneration: read.status === 'ok' ? read.record.supervisorGeneration : null,
      endpoint: read.status === 'ok' ? read.record.endpoint : null,
      ownershipDigest: read.status === 'ok' ? createHash('sha256').update(JSON.stringify(read.record)).digest('hex') : null };
  }
  validateModelOwnerProof(proof: LinuxModelOwnerProof): boolean {
    const current = this.modelOwnerProof();
    return current !== null && JSON.stringify(current) === JSON.stringify(proof);
  }

  /** Caller holds the election lease. Missing/changed socket identity retains
   * residue; it is not model-owner uncertainty and never licenses a pathname sweep.
   */
  cleanupProvedDeadSocket(proof: LinuxModelOwnerProof): boolean {
    try {
      if (!this.validateModelOwnerProof(proof)) return false;
      const read = this.readOwnership();
      if (read.status !== 'ok' || !read.record.socketIdentity) return false;
      const { endpoint, socketIdentity } = read.record;
      if (!qualifiedEndpointName(endpoint)) return false;
      verifyLocalLinuxDirectory(dirname(endpoint));
      const matches = () => {
        const s = lstatSync(endpoint, { bigint: true });
        return s.isSocket() && !s.isSymbolicLink() && s.uid === BigInt(this.scope.uid)
          && (s.mode & 0o7777n) === 0o600n && s.dev.toString() === socketIdentity.device && s.ino.toString() === socketIdentity.inode;
      };
      if (!matches() || !this.validateModelOwnerProof(proof) || !matches()) return false;
      unlinkSync(endpoint); return true;
    } catch { return false; } // absent or unqualified: retain/no-op, never admission authority
  }
  recordSocketIdentity(endpoint: string, identity: LinuxRestrictedEndpoint['identity']): void {
    const record = this.ownRecord();
    if (record.endpoint !== endpoint) throw new Error('linux_endpoint_generation_mismatch');
    this.publish({ ...record, socketIdentity: identity });
  }

  /** Called UNDER the existing election lease, including when the pair is absent. */
  modelOwnerLiveness(): 'alive' | 'dead' | 'unknown' {
    const read = this.readOwnership();
    if (read.status === 'absent') return 'dead'; // record-before-C excludes an unrecorded admitted owner
    if (read.status !== 'ok') return 'unknown';
    if (linuxRetirementCertificate(read.record)) return 'dead';
    const supervisor = LinuxProcessReference.capture(this.scope, read.record.supervisor);
    if (supervisor.status === 'unknown') return 'unknown';
    if (supervisor.status === 'live') { supervisor.reference.close(); return 'alive'; }
    // Inner admission/replacement is not serialized by the election lease. The
    // supervisor could have published another worker between our first record
    // read and its death. Only its final, now-stable record covers that owner.
    const final = this.readOwnership();
    if (final.status !== 'ok' || !sameLinuxIdentity(final.record.supervisor, read.record.supervisor)
      || final.record.supervisorGeneration !== read.record.supervisorGeneration
      || final.record.endpoint !== read.record.endpoint) return 'unknown';
    for (const identity of [final.record.worker, ...(this.kind === 'llama' ? [final.record.server] : [])]) {
      if (!identity) continue;
      const captured = LinuxProcessReference.capture(this.scope, { pid: identity.pid, startTicks: identity.startTicks });
      if (captured.status === 'live') { captured.reference.close(); return 'alive'; }
      if (captured.status !== 'dead') return 'unknown';
    }
    return 'dead';
  }

  /** Existing monitor authorization/lease are caller duties, not conferred by detection. */
  async repair(timeoutMs = this.kind === 'llama' ? TREE_DEATH_VERIFICATION_MS : 5000): Promise<boolean> {
    const read = this.readOwnership();
    if (read.status === 'absent') return true;
    if (read.status !== 'ok') return false;
    return (await repairLinuxModelOwner({ expected: read.record, scope: this.scope, realmId: this.realmId, kind: this.kind,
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
    const pipe = createLinuxLaunchPipe();
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([request.executablePath, ...request.arguments], {
        cwd: request.workingDirectory, env: { ...request.environment },
        stdin: pipe.reader, stdout: 'ignore', stderr: 'ignore', detached: true,
      });
    } catch (error) { pipe.closeWriter(); throw error; }
    finally { pipe.closeReader(); }
    let observation: LinuxProcessReference | null = null, committed = false;
    try {
      const identity = readLinuxIdentity(child.pid, this.scope);
      if (!identity) throw new Error('linux_supervisor_identity_unavailable');
      const captured = LinuxProcessReference.capture(this.scope, identity);
      if (captured.status !== 'live') throw new Error('linux_supervisor_identity_unavailable');
      observation = captured.reference;
      await observe?.('spawned', identity);
      // Keep the CPU /1 property order byte-identical to 34fe8b3d.
      const cpuRecord = { ...this.scope, ...generation,
        schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux' as const, realmId: this.realmId, supervisor: identity,
        worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' as const };
      const record: LinuxOwnership = this.kind === 'cpu' ? cpuRecord : { ...cpuRecord,
        schema: LINUX_LLAMA_OWNERSHIP_SCHEMA, guardPolicy: LINUX_LLAMA_GUARD_POLICY, server: null };
      // Invalid caller metadata must not become a durable, permanently unusable record.
      if (!parseLinuxOwnership(JSON.stringify(record), this.kind)) throw new Error('linux_generation_unqualified');
      writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'), record, 4096);
      await observe?.('ownership_published', identity);
      if (observation.liveness() !== 'alive') throw new Error('linux_supervisor_died_before_commit');
      pipe.commit();
      committed = true;
      pipe.closeWriter();
      try { child.unref(); } catch { /* local cleanup cannot revoke a successful C */ }
      // The transfer has happened. A diagnostic/test observer cannot turn it into
      // a counted spawn failure while the service is actually running.
      try { await observe?.('committed', identity); } catch { /* post-commit only */ }
      const held = observation; observation = null;
      return { identity, dispose() { held.close(); } };
    } finally {
      if (!committed) {
        pipe.closeWriter(); // EOF cannot release any worker/model
        if (observation) await observation.terminate(5000);
        else { child.kill(); await child.exited; } // this actual owned child, not a remembered PID
      }
      pipe.closeWriter();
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
  ownsSupervisor(endpoint: string): boolean {
    try { return this.ownRecord().endpoint === endpoint; } catch { return false; }
  }
  private publish(record: LinuxOwnership): void {
    this.ownRecord();
    if (!parseLinuxOwnership(JSON.stringify(record), this.kind)) throw new Error('linux_generation_unqualified');
    writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'), record, 4096);
  }
  private clearStartup(): void {
    // Advisory only. Never remove an unqualified file and never make an
    // unavailable diagnostic a model-admission authority.
    try {
      const record = this.ownRecord(), path = join(this.runtimeDirectory, 'linux-startup');
      const raw = readPrivateLinuxRecord(path, 2048), sidecar = raw === null ? null : parseLinuxStartup(raw);
      if (sidecar && sameLinuxScope(sidecar, this.scope) && sidecar.realmId === this.realmId
        && sidecar.supervisorGeneration === record.supervisorGeneration && sidecar.endpoint === record.endpoint) unlinkSync(path);
    } catch { /* generic startup failure remains available */ }
  }
  beginWorkerAttempt(actualChild: number, workerGeneration: string): void {
    const record = this.ownRecord(), identity = readLinuxIdentity(actualChild, this.scope);
    if (!identity || !/^[0-9a-f]{32}$/.test(workerGeneration)) throw new Error('linux_attempt_identity_unavailable');
    this.#attempt = { ...identity, generation: workerGeneration };
    this.clearStartup();
    this.publish({ ...record, workerAttempt: this.#attempt, phase: 'admitting' });
  }
  recordWorkerRefusal(actualChild: number, workerGeneration: string, frame: unknown): void {
    try {
      const record = this.ownRecord(), attempt = this.#attempt;
      const refusal = parseLinuxGuard(JSON.stringify(frame));
      if (!attempt || attempt.pid !== actualChild || attempt.generation !== workerGeneration
        || !record.workerAttempt || !sameWorkerAttempt(record.workerAttempt, attempt)
        || !refusal || refusal.type !== 'refused' || !sameLinuxIdentity(refusal, attempt)
        || !sameLinuxScope(refusal, this.scope) || !sameLinuxIdentity(refusal.parent, record.supervisor)) return;
      writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-startup'), { ...this.scope,
        schema: LINUX_STARTUP_SCHEMA, realmId: this.realmId, supervisorGeneration: record.supervisorGeneration,
        endpoint: record.endpoint, worker: attempt, cause: refusal.cause, retryable: refusal.retryable, stage: refusal.stage }, 2048);
    } catch { /* best effort: never raw stderr or a fabricated refined cause */ }
  }
  readStartupDetail(): BrokerStartupDetail | null {
    const own = this.readOwnership();
    if (own.status !== 'ok' || own.record.phase !== 'admitting' || !own.record.workerAttempt) return null;
    const endpoint = readEndpoint(this.runtimeDirectory), generations = readGenerations(this.runtimeDirectory);
    if (endpoint.status !== 'ok' || endpoint.record.endpoint !== own.record.endpoint
      || generations.status !== 'ok' || generations.record.generationsOpened !== own.record.supervisorGeneration) return null;
    const raw = readPrivateLinuxRecord(join(this.runtimeDirectory, 'linux-startup'), 2048);
    const detail = raw === null ? null : parseLinuxStartup(raw);
    if (!detail || !sameLinuxScope(detail, this.scope) || detail.realmId !== this.realmId
      || detail.supervisorGeneration !== own.record.supervisorGeneration || detail.endpoint !== own.record.endpoint
      || !sameWorkerAttempt(detail.worker, own.record.workerAttempt)) return null;
    const final = this.readOwnership(), finalEndpoint = readEndpoint(this.runtimeDirectory), finalGenerations = readGenerations(this.runtimeDirectory);
    if (final.status !== 'ok' || JSON.stringify(final.record) !== JSON.stringify(own.record)
      || finalEndpoint.status !== 'ok' || finalEndpoint.record.endpoint !== detail.endpoint
      || finalGenerations.status !== 'ok' || finalGenerations.record.generationsOpened !== detail.supervisorGeneration) return null;
    return linuxStartupDetail(detail.cause, detail.retryable);
  }
  admitWorkerGeneration(actualChild: number, workerGeneration: string, ack: unknown): LinuxWorkerGenerationCustody | null {
    const attempt = this.#attempt;
    if (!attempt || attempt.pid !== actualChild || attempt.generation !== workerGeneration) return null;
    const admitted = this.admitWorker(actualChild, workerGeneration, ack);
    if (!admitted || !sameWorkerAttempt(admitted.identity, attempt)) { admitted?.dispose(); return null; }
    this.clearStartup();
    return { platform: 'linux', worker: { resourceKind: 'process-identity', processId: admitted.identity.pid,
      startToken: this.identityToken(admitted.identity.startTicks) } as ProcessIdentity,
      ownership: admitted.ownership, release: admitted.release,
      async terminate(_exitCode, options) {
        const start = performance.now();
        return await admitted.terminate(options?.deathVerificationMs)
          ? { ok: true, value: { death: 'verified', elapsedMs: performance.now() - start } }
          : { ok: false, failure: { reason: 'termination_unverified' } };
      }, async dispose() { admitted.dispose(); } };
  }
  markWorkerServing(workerGeneration: string): boolean {
    const own = this.readOwnership();
    if (own.status !== 'ok' || own.record.worker?.generation !== workerGeneration) return false;
    if (!this.markServing(own.record.worker)) return false;
    this.clearStartup(); return true;
  }
  /** Supervisor-only actual-child adoption: independent guard readback, then
   * publish identity BEFORE returning the only identity-bound model permission.
   */
  admitWorker(actualChild: number, workerGeneration: string, rawAck: unknown): LinuxAdmittedWorker | null {
    let held: LinuxProcessReference | null = null;
    try {
      const ack = parseLinuxGuard(JSON.stringify(rawAck)), record = this.ownRecord();
      if (!ack || ack.type !== 'guarded' || ack.pid !== actualChild || !/^[0-9a-f]{32}$/.test(workerGeneration)
        || (this.kind === 'llama' && this.#fenced.has(workerGeneration))) return null;
      const identity: LinuxWorkerIdentity = { pid: actualChild, startTicks: ack.startTicks, generation: workerGeneration };
      if (!this.#attempt || !record.workerAttempt || !sameWorkerAttempt(identity, this.#attempt)
        || !sameWorkerAttempt(identity, record.workerAttempt)) return null;
      held = verifyLinuxWorkerGuard(ack, { scope: this.scope, worker: { pid: identity.pid, startTicks: identity.startTicks }, supervisor: record.supervisor,
        policy: this.kind === 'llama' ? LINUX_LLAMA_GUARD_POLICY : LINUX_GUARD_POLICY });
      if (!held) return null;
      if (record.worker !== null) {
        const prior = LinuxProcessReference.capture(this.scope, { pid: record.worker.pid, startTicks: record.worker.startTicks });
        if (prior.status === 'live') prior.reference.close();
        if (prior.status !== 'dead') return null; // never overwrite an admitted live/unknown owner
      }
      if (this.kind === 'llama' && !this.ownerDead(record.server)) return null;
      if (record.schema === LINUX_LLAMA_OWNERSHIP_SCHEMA) {
        this.publish({ ...record, server: null, worker: identity, workerAttempt: null, phase: 'admitting' });
      } else this.publish({ ...record, worker: identity, workerAttempt: null, phase: 'admitting' });
      this.#attempt = null;
      const reference = held; held = null;
      const backend = this;
      return { identity, ownership: { platform: 'linux', guarantee: 'exact_admitted_model_owner',
        ...(this.kind === 'llama' ? { guardPolicy: LINUX_LLAMA_GUARD_POLICY, workerFilter: 'guard_freeze',
          serverGuardPolicy: LINUX_SERVER_GUARD_POLICY, serverFilter: 'required_before_exec' }
          : { guardPolicy: LINUX_GUARD_POLICY }), parentDeathSignal: 9, allThreadFilter: 'verified' },
        release: { schema: LINUX_RELEASE_SCHEMA, type: 'go', workerGeneration, bootId: this.scope.bootId,
          pidNamespace: this.scope.pidNamespace, worker: { pid: identity.pid, startTicks: identity.startTicks }, supervisor: record.supervisor },
        async terminate(timeoutMs = backend.kind === 'llama' ? TREE_DEATH_VERIFICATION_MS : 5000) {
          if (backend.kind === 'cpu') return (await reference.terminate(timeoutMs)) !== null;
          backend.#fenced.add(workerGeneration); // before the first await
          const end = performance.now() + timeoutMs;
          if (!await reference.terminate(Math.max(0, end - performance.now()))) return false;
          // Worker is dead and admission fenced: this is the final server slot.
          try {
            const last = backend.ownRecord();
            if (last.schema !== LINUX_LLAMA_OWNERSHIP_SCHEMA || !last.worker || !sameWorkerAttempt(last.worker, identity)) return false;
            if (!last.server) return true;
            const server = LinuxProcessReference.capture(backend.scope, last.server);
            if (server.status !== 'live') return server.status === 'dead';
            try { return await server.reference.terminate(Math.max(0, end - performance.now())) !== null; }
            finally { server.reference.close(); }
          } catch { return false; } // unreadable/replaced record is unverified; never remove the fence
        },
        liveness: () => reference.liveness(), dispose: () => reference.close() };
    } catch { return null; }
    finally { held?.close(); }
  }
  /** Admission is deliberately synchronous: independent live-kernel checks and
   * fsync publication contain no await at which termination can interleave. The
   * host still rechecks its generation immediately before sending the GO. */
  admitServer(actualWorker: number, workerGeneration: string, rawAck: unknown, current: () => boolean): LinuxServerRelease | null {
    let held: LinuxProcessReference | null = null;
    try {
      if (this.kind !== 'llama' || this.#fenced.has(workerGeneration) || !current()) return null;
      const record = this.ownRecord(), ack = parseLinuxGuard(JSON.stringify(rawAck));
      if (record.schema !== LINUX_LLAMA_OWNERSHIP_SCHEMA || record.phase !== 'admitting' || !record.worker
        || record.worker.pid !== actualWorker || record.worker.generation !== workerGeneration || !ack || ack.type !== 'guarded') return null;
      held = verifyLinuxServerGuard(ack, { scope: this.scope, server: { pid: ack.pid, startTicks: ack.startTicks },
        worker: { pid: record.worker.pid, startTicks: record.worker.startTicks } });
      if (!held || !this.ownerDead(record.server) || !current() || this.#fenced.has(workerGeneration)) return null;
      // The only writer is this supervisor; revalidate its exact generation too.
      const last = this.ownRecord();
      if (!last.worker || !sameWorkerAttempt(last.worker, record.worker) || JSON.stringify(last) !== JSON.stringify(record)) return null;
      const server = { pid: ack.pid, startTicks: ack.startTicks };
      this.publish({ ...record, server });
      return { ...this.scope, schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration,
        server, worker: { pid: record.worker.pid, startTicks: record.worker.startTicks } };
    } catch { return null; }
    finally { held?.close(); }
  }
  markServing(worker: LinuxWorkerIdentity): boolean {
    try {
      const record = this.ownRecord();
      if ((this.kind === 'llama' && this.#fenced.has(worker.generation)) || !record.worker || record.worker.generation !== worker.generation
        || !sameLinuxIdentity(record.worker, worker) || (this.kind === 'llama' && !record.server)) return false;
      this.publish({ ...record, phase: 'serving' }); return true;
    } catch { return false; }
  }
  /** Under lease, after listener/admission stop. No marker is needed for this
   * certificate. Final diagnostics/marker/pair removal are common-core duties.
   */
  retire(): boolean {
    try {
      const record = this.ownRecord();
      if (this.kind === 'llama' && record.worker) this.#fenced.add(record.worker.generation);
      if (record.worker) {
        const old = LinuxProcessReference.capture(this.scope, { pid: record.worker.pid, startTicks: record.worker.startTicks });
        if (old.status === 'live') old.reference.close();
        if (old.status !== 'dead') return false;
      }
      if (this.kind === 'llama' && !this.ownerDead(record.server)) return false;
      if (record.schema === LINUX_LLAMA_OWNERSHIP_SCHEMA) {
        this.publish({ ...record, server: null, worker: null, workerAttempt: null, phase: 'retired' });
      } else this.publish({ ...record, worker: null, workerAttempt: null, phase: 'retired' });
      this.#retired = true; // irreversible local fence, including late callbacks
      this.#attempt = null;
      return true;
    } catch { return false; }
  }
}

export class LinuxChannel {
  readonly platform = 'linux' as const;
  readonly directory: string;
  constructor(readonly custody: LinuxCustody, runtimeEnvironment = process.env, privateTemporaryRoot = '/tmp', issuedEndpoint?: string) {
    if (issuedEndpoint !== undefined) {
      // The child consumes the founder's qualified choice, not its sanitized
      // HOME/XDG view. It never appends a new namespace or adds an env escape.
      if (!qualifiedEndpointName(issuedEndpoint) || !custody.ownsSupervisor(issuedEndpoint)) throw new Error('linux_endpoint_unqualified');
      this.directory = verifyLocalLinuxDirectory(dirname(issuedEndpoint));
      return;
    }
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
  async ensureRuntimeDirectory(path: string, childRecords: readonly string[]): Promise<{
    ok: boolean; reason?: string; facts?: LinuxPathFacts;
  }> {
    try {
      if (validateEffectiveLinuxRuntime(path).runtimeDirectory !== this.custody.runtimeDirectory) return { ok: false, reason: 'linux_runtime_scope_mismatch' };
      for (const name of childRecords) {
        if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') return { ok: false };
        if (readPrivateLinuxRecord(join(path, name), 16384) === null) return { ok: false, reason: 'linux_record_unqualified' };
      }
      return { ok: true, facts: { platform: 'linux', ownerUid: this.custody.scope.uid, mode: 0o700, pathType: 'directory' } };
    } catch { return { ok: false, reason: 'linux_runtime_directory_unavailable' }; }
  }
  async createRestrictedEndpoint(params: {
    endpoint: string; referentPath: string;
    onConnection: (socket: NodeJS.ReadWriteStream & { destroy(): void }) => void;
  }): Promise<{ ok: true; value: LinuxRestrictedEndpoint } | { ok: false; reason: string }> {
    try {
      if (verifyPrivateLinuxDirectory(params.referentPath) !== this.custody.runtimeDirectory) return { ok: false, reason: 'linux_runtime_scope_mismatch' };
      const endpoint = await this.createEndpoint(params.endpoint, socket => params.onConnection(socket));
      try { this.custody.recordSocketIdentity(params.endpoint, endpoint.identity); }
      catch (error) { await endpoint.close(); throw error; }
      return { ok: true, value: endpoint };
    } catch { return { ok: false, reason: 'linux_endpoint_unqualified' }; }
  }
  async createEndpoint(endpoint: string, onConnection: (socket: Socket) => void): Promise<LinuxRestrictedEndpoint> {
    verifyPrivateLinuxDirectory(this.directory);
    if (dirname(endpoint) !== this.directory || Buffer.byteLength(endpoint) > 107 || !/^b-[0-9a-f]{32}\.sock$/.test(endpoint.slice(this.directory.length + 1))) {
      throw new Error('linux_endpoint_unqualified');
    }
    // No stale unlink on connect/bind failure. A random occupied name is refused.
    try { lstatSync(endpoint); throw new Error('linux_endpoint_occupied'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let permitted = false, refused = 0;
    const server = createServer(socket => {
      // A peer that goes away before a write lands is an EPIPE 'error' on this socket; unheard, Bun 1.4.x exits the
      // process. 'close' follows, and its owner releases the connection.
      socket.on('error', ignorePeerGone);
      if (permitted) onConnection(socket); else { refused++; socket.destroy(); }
    });
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
      chmodSync(endpoint, 0o600);
      const state = lstatSync(endpoint);
      if (!state.isSocket() || state.uid !== this.custody.scope.uid || (state.mode & 0o7777) !== 0o600) throw new Error('linux_endpoint_unqualified');
      permitted = true;
      let closed = false;
      const inode = lstatSync(endpoint, { bigint: true });
      return { endpoint, identity: { device: inode.dev.toString(), inode: inode.ino.toString() },
        facts: { platform: 'linux', ownerUid: state.uid, mode: 0o600, pathType: 'socket' },
        get refusedDuringRestriction() { return refused; }, async close() {
          if (closed) return; closed = true; permitted = false;
          await new Promise<void>(resolve => server.close(() => resolve()));
          // Bun 1.3.14's native close unlinks this pathname before the fallback
          // inode check below. Legitimate successors always receive a new random
          // path; same-UID unlink/rebind is an accepted residual (CP-093, ISC3981).
          // Only the fallback unlink and lease-held dead-socket cleanup are
          // inode-checked. Revisit if any product path starts reusing endpoints.
          try {
            const current = lstatSync(endpoint);
            if (current.dev === state.dev && current.ino === state.ino && current.isSocket()) unlinkSync(endpoint);
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        } };
    } catch (error) { server.close(); throw error; }
  }
}

function sameWorkerAttempt(a: LinuxWorkerIdentity, b: LinuxWorkerIdentity): boolean {
  return sameLinuxIdentity(a, b) && a.generation === b.generation;
}
function qualifiedEndpointName(endpoint: string): boolean {
  return isAbsolute(endpoint) && !endpoint.includes('\0') && Buffer.byteLength(endpoint) <= 107
    && /^b-[0-9a-f]{32}\.sock$/.test(basename(endpoint));
}
