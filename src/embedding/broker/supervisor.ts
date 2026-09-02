/**
 * CP-063 Stage A — the supervisor: endpoint ownership, the §4.4 verifier, and the queue.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35 dispositions, Stage-A pass 3).
 * Frozen by: §4.1 (the component's responsibility), §4.4 (the possession-proof handshake),
 * §4.5/§4.6 (request and response schemas), §4.7 (budgets), §4.8/§4.8a (lifecycle and the
 * worker boundary), §4.10 (crash, hang, custody deadline), §4.11.5 (the record contract),
 * §5 (the class-aware queue).
 *
 * ## What this module is NOT allowed to import, and why the constraint is structural
 *
 * §7.2a: *"Imports `node:crypto` but no `write/embedding.ts`, Transformers, ORT, or model
 * code."* §9.1 item 7 proves it by static import test **and** runtime module census. The
 * supervisor owns the queue; the **worker** owns ORT. That split is the whole reason a
 * wedged native call can be survived at all: a supervisor that had loaded ORT into its own
 * address space could not outlive the worker it must terminate and replace (§4.10).
 *
 * The worker therefore enters through the injected {@link WorkerHost} seam. That is not
 * merely a testing convenience — it is what makes the forbidden import *impossible to write
 * by accident*, because nothing here names a model module at all.
 *
 * ## Everything is injected, for the reason `election.ts` gives
 *
 * The channel adapter, the worker host and the clock are parameters. The **orchestration**
 * and the **platform primitive** fail differently, and an orchestration provable only
 * through a real ORT child is an orchestration whose branches are mostly untested. §9.1
 * item 9's eight behavioural arms need a **live** verifier on a **real** pipe with **no**
 * model process; that combination is only reachable if the worker is a seam.
 *
 * ## The frame-arrival hazard this module must handle, stated because it is not obvious
 *
 * `FramedChannel.drain()` yields **every** complete frame already in the buffer, calling
 * `onFrame` for each synchronously. A peer may therefore coalesce flight 1, flight 3 and an
 * embedding request into a single write, and all three arrive before any of them can be
 * acted on. §4.4 requires that *"no request frame is parsed before this edge"* and §9.1 item
 * 9(g) tests exactly that.
 *
 * **Phase gates every frame**, and that is the primary rule: a frame is interpreted only as
 * the flight the connection is currently awaiting. An embedding-like frame arriving
 * pre-proof is therefore parsed as a *handshake flight*, fails, and closes — it is never
 * parsed as a request.
 *
 * **Four mechanisms then keep a refused connection's backlog from being processed, and a
 * mutation pass established that they are REDUNDANT rather than jointly necessary.** An
 * earlier revision of this comment claimed two rules were "both load-bearing"; that was
 * wrong, and the measurement is recorded here rather than the guess:
 *   1. `onFrame`'s `phase === 'closed'` early return;
 *   2. `forget()` removing the connection from `connections`, so the lookup fails;
 *   3. the phase `switch`'s `default` branch, which routes a closed connection to
 *      {@link Supervisor.closeGeneric} rather than to {@link Supervisor.onRequest};
 *   4. {@link Supervisor.send} refusing to write on a closed connection.
 *
 * Removing (1) alone, or (2) alone, changes no observable behaviour — each is covered by
 * the others. Only removing (1), (2) and (3) together lets a buried request reach
 * {@link Supervisor.onRequest}, and even then (4) suppresses the reply. **That last fact is
 * the trap:** the obvious assertions — no response frame, no admitted connection — stay
 * green while the request is fully parsed, queued and dispatched. The account-boundary
 * arm therefore observes the **worker**, because a dispatch is what proves text reached the
 * model owner. Keep all four; none is expensive, and each fails closed independently.
 *
 * ## One generic close, and no distinguishing reason code
 *
 * §4.4: *"The peer sees one generic close and **no distinguishing reason code**; a
 * content-free local diagnostic may record only `handshake_failed`."* Every refusal path in
 * this file routes through {@link Supervisor.closeGeneric}. The diagnostic seam carries a
 * typed event and a connection id — never `T`, never a nonce, never a proof, never request
 * text (§9.1 item 10's never-log set).
 */

import { randomUUID } from 'node:crypto';

import type { ChannelAdapter, RestrictedEndpoint } from './adapter.js';
import {
  EXIT_SUPERVISOR_CLEAN,
  EXIT_SUPERVISOR_START_REFUSED,
  HANDSHAKE_DEADLINE_MS,
  MAX_PRE_HANDSHAKE_CONNECTIONS,
  QUEUE_FOREGROUND_RESERVATION,
  QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
  QUEUE_GLOBAL_DEPTH_CAP,
  QUEUE_PER_CONNECTION_CAP,
  SUPERVISOR_CUSTODY_DEADLINE_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MS,
  chunkItemsFor,
} from './constants.js';
import type { CustodyBackend } from './custody-backend.js';
import type { ComparedCore } from './execution-profile.js';
import {
  readToken,
  removeGenerationPairIfMatches,
  tokenBytes,
  writeSupervisorExit,
} from './failure-record.js';
import type { AclVerifier } from './failure-record.js';
import { FramingError } from './framing.js';
import { safeWorkingDirectoryFor } from './launch.js';
import {
  BrokerQueue,
  type SettledParent,
} from './queue.js';
import {
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  type FailureReason,
  type HealthObject,
  type RequestKind,
  type WorkerState,
  computeProof,
  encodeFailureHeader,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSuccessHeader,
  encodeVectorPayload,
  generateNonce,
  parseEmbeddingRequestBytes,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  recoverRequestId,
  verifyProof,
} from './protocol.js';
import { BrokerWorkerHost } from './worker-host.js';
import { FramedChannel, type ReadableByteSource } from './worker-transport.js';
import type { ByteSink } from './framing.js';

/* ------------------------------------------------------------------------- */
/* The worker seam (§4.8a)                                                    */
/* ------------------------------------------------------------------------- */

export type WorkerDispatchOutcome =
  | { readonly status: 'ok'; readonly vectors: readonly Float32Array[] }
  /** §4.6: a live worker whose provider produced no vector without becoming terminal. */
  | { readonly status: 'model_unavailable' }
  /** The worker died or errored during dispatch (§4.10). */
  | { readonly status: 'worker_failed'; readonly detail?: string };

/**
 * The supervisor's view of its worker.
 *
 * Deliberately **not** a process handle: §4.10 requires termination *"by its own inner job"*
 * with every descendant verified dead, which is `CustodyBackend`'s contract, not this
 * module's. The supervisor asks for the outcome and is told whether death was **verified** —
 * because DD-10 forbids a replacement when it was not.
 */
export interface WorkerHost {
  state(): WorkerState;
  generation(): string | null;
  executionProfile(): ComparedCore | null;
  runtimeFacts(): unknown | null;
  dispatch(params: {
    readonly texts: readonly string[];
    readonly kind: RequestKind;
  }): Promise<WorkerDispatchOutcome>;
  /** §4.10: terminate the worker tree by its inner job and verify every descendant dead. */
  terminate(): Promise<{ readonly terminated: boolean; readonly deathVerified: boolean }>;
}

/* ------------------------------------------------------------------------- */
/* Diagnostics — content-free by construction (§4.1, §9.1 item 10)            */
/* ------------------------------------------------------------------------- */

/**
 * Typed operational facts. **No payload beyond a connection id**, deliberately.
 *
 * §9.1 item 10 puts `T` in the never-log set alongside text, token IDs, tensors, vectors and
 * raw errors, and §4.4 forbids a distinguishing reason code reaching the peer. A diagnostic
 * carrying a nonce, a proof, or a parse detail would violate the first; one carrying a cause
 * that also travelled the wire would violate the second. The vocabulary below is closed, and
 * every member is a fact about *this* process's own behaviour.
 *
 * `frame_observed` exists because §9.1 item 9 requires every behavioural arm to be
 * **arrival-calibrated** — *"the refusing side asserts it received and parsed the flight
 * before refusing."* Without an arrival signal a refusal is indistinguishable from a peer
 * that never arrived, which is §13.5.2's *a check that never ran is not a negative result*.
 */
export type SupervisorDiagnostic =
  | 'frame_observed'
  | 'handshake_failed'
  | 'connection_admitted'
  | 'duplicate_connection_refused'
  | 'pre_handshake_cap_refused'
  | 'handshake_deadline_closed'
  | 'endpoint_published'
  | 'endpoint_refused'
  | 'worker_custody_deadline'
  | 'worker_failed';

export type DiagnosticSink = (event: SupervisorDiagnostic, connectionId: string | null) => void;

/* ------------------------------------------------------------------------- */
/* Configuration and dependencies                                             */
/* ------------------------------------------------------------------------- */

export interface SupervisorConfig {
  readonly runtimeDirectory: string;
  /** The name the election lock holder already wrote to `R/endpoint` (§4.11.5). */
  readonly endpoint: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
  readonly handshakeDeadlineMs?: number;
  readonly maxPreHandshakeConnections?: number;
  readonly custodyDeadlineMs?: number;
  readonly globalCap?: number;
  readonly foregroundReservation?: number;
  readonly perConnectionCap?: number;
  readonly foregroundRunBeforeBackground?: number;
  readonly chunkItems?: (serviceClass: 'foreground' | 'background') => number;
}

export interface SupervisorDependencies {
  readonly channel: ChannelAdapter;
  readonly worker: WorkerHost;
  readonly nowMs: () => number;
  readonly diagnostic?: DiagnosticSink;
  readonly verifyAcl?: AclVerifier;
}

export type StartOutcome =
  | { readonly ok: true; readonly endpoint: string; readonly facts: RestrictedEndpoint['facts'] }
  /**
   * §9.1 item 9(c)'s **live** supervisor-side fail-closed path. `reason` is local only; a
   * peer never learns it, because on this path there is no endpoint for a peer to reach.
   */
  | { readonly ok: false; readonly reason: StartRefusal; readonly detail: string };

export type StartRefusal =
  /** `R` failed create, protection, ownership, grant-set, label or readback (§4.2 item 1). */
  | 'runtime_directory_unverified'
  /** `R/token` absent, truncated, malformed, stale-schema or overbroad (§4.11.5). */
  | 'token_record_unusable'
  | 'endpoint_bind_failed';

/* ------------------------------------------------------------------------- */
/* Per-connection state                                                       */
/* ------------------------------------------------------------------------- */

type ConnectionPhase = 'awaiting_hello' | 'awaiting_client_proof' | 'admitted' | 'closed';

type Socketish = ReadableByteSource & ByteSink & { destroy(): void };

interface Connection {
  readonly id: string;
  readonly socket: Socketish;
  readonly channel: FramedChannel;
  phase: ConnectionPhase;
  nonceC: string | null;
  nonceS: string | null;
  registryKey: string | null;
  deadline: ReturnType<typeof setTimeout> | null;
  /** §4.5: never reused **for the lifetime of the connection**, not merely while outstanding. */
  readonly seenRequestIds: Set<string>;
  /** Parent ids admitted on this connection, so a disconnect can fail exactly them. */
  readonly parents: Map<string, string>;
}

interface ParentText {
  readonly connectionId: string;
  readonly requestId: string;
  readonly texts: readonly string[];
  readonly kind: RequestKind;
}

/* ------------------------------------------------------------------------- */
/* The supervisor                                                             */
/* ------------------------------------------------------------------------- */

export class Supervisor {
  private readonly config: SupervisorConfig;
  private readonly deps: SupervisorDependencies;
  private readonly queue: BrokerQueue;

  private endpointHandle: RestrictedEndpoint | null = null;

  /**
   * The generation's `T`. Held for the supervisor's lifetime, and that is correct rather
   * than a relaxation of §4.3's *"never cache `T` across attempts"* — that rule governs
   * **clients making connection attempts**. The supervisor must MAC every handshake of its
   * own generation, so `T` *is* its generation identity. Re-reading per accept would be
   * worse, not better: a rotation mid-generation would silently change the key underneath
   * live clients that proved against the old one.
   */
  private token: Uint8Array | null = null;

  /** §4.4 flight 3's self-reported `{pid,startTime}` → connection id. §5: one connection per
   *  plugin process. **Honest bug-catching only** — a same-user process can lie and is
   *  already trusted under F4, so nothing here may be treated as authenticated identity. */
  private readonly registry = new Map<string, string>();

  private readonly connections = new Map<string, Connection>();
  private readonly parentTexts = new Map<string, ParentText>();

  private draining = false;
  private dispatching = false;

  /**
   * When this supervisor last ACCEPTED a dispatch (§4.9 idle, Rev 38).
   *
   * Seeded at construction rather than left null, so a generation that is elected and then
   * never used idles out on the same clock as one that served and went quiet. A null-means-
   * never-served encoding would need a second branch in {@link waitForIdle} whose only
   * behaviour is the one the seed already gives.
   */
  private lastAcceptedMs: number;

  constructor(config: SupervisorConfig, deps: SupervisorDependencies) {
    this.config = config;
    this.deps = deps;
    this.lastAcceptedMs = deps.nowMs();
    this.queue = new BrokerQueue({
      globalCap: config.globalCap ?? QUEUE_GLOBAL_DEPTH_CAP,
      foregroundReservation: config.foregroundReservation ?? QUEUE_FOREGROUND_RESERVATION,
      perConnectionCap: config.perConnectionCap ?? QUEUE_PER_CONNECTION_CAP,
      foregroundRunBeforeBackground:
        config.foregroundRunBeforeBackground ?? QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
      chunkItemsFor: config.chunkItems ?? chunkItemsFor,
    });
  }

  /* ----------------------------------------------------------------------- */
  /* Start — enforce-or-refuse, in the order the CP fixes                     */
  /* ----------------------------------------------------------------------- */

  /**
   * §4.2 item 1 → §4.11.5 → §4.2 item 2, in that order, and the order is the point.
   *
   * **No endpoint starts on an unverified `R`**, and no endpoint starts without a usable
   * `T`. §9.1 item 9(c) requires *"the supervisor refuses to publish an endpoint"* when the
   * token record is absent, truncated or malformed — so the token read happens **before**
   * the bind, not after. A supervisor that bound first and then discovered it could not
   * prove itself would have published a reachable endpoint no client can ever complete a
   * handshake against, which §4.11.3 would then classify as an unresponsive peer and repair
   * destructively.
   */
  async start(): Promise<StartOutcome> {
    const dir = await this.deps.channel.ensureRuntimeDirectory(this.config.runtimeDirectory);
    if (!dir.ok) {
      this.emit('endpoint_refused', null);
      return {
        ok: false,
        reason: 'runtime_directory_unverified',
        detail: dir.reason ?? 'runtime directory failed verification',
      };
    }

    const token = readToken(this.config.runtimeDirectory, this.deps.verifyAcl);
    if (token.status !== 'ok') {
      this.emit('endpoint_refused', null);
      return {
        ok: false,
        reason: 'token_record_unusable',
        detail: token.status === 'absent' ? 'R/token absent' : `R/token malformed: ${token.detail}`,
      };
    }
    this.token = tokenBytes(token.record);

    const bound = await this.deps.channel.createRestrictedEndpoint({
      endpoint: this.config.endpoint,
      onConnection: (socket) => { this.accept(socket as Socketish); },
    });
    if (!bound.ok) {
      this.zeroToken();
      this.emit('endpoint_refused', null);
      return { ok: false, reason: 'endpoint_bind_failed', detail: bound.reason };
    }

    this.endpointHandle = bound.value;
    this.emit('endpoint_published', null);
    return { ok: true, endpoint: bound.value.endpoint, facts: bound.value.facts };
  }

  async stop(): Promise<void> {
    for (const connection of [...this.connections.values()]) this.closeGeneric(connection, null);
    if (this.endpointHandle !== null) {
      await this.endpointHandle.close();
      this.endpointHandle = null;
    }
    this.zeroToken();
  }

  /** The post-proof health object of §4.4 flight 4. `state` is the supervisor's view of its
   *  worker; a worker past its custody deadline reports `draining`, never `ready` (§4.10). */
  health(): HealthObject {
    const state: WorkerState = this.draining ? 'draining' : this.deps.worker.state();
    const ready = state === 'ready';
    return {
      protocolVersion: PROTOCOL_VERSION,
      buildIdentity: this.config.buildIdentity,
      workerGeneration: this.deps.worker.generation(),
      state,
      executionProfile: ready ? this.deps.worker.executionProfile() : null,
      runtimeFacts: ready ? this.deps.worker.runtimeFacts() : null,
    };
  }

  /** Test and monitor observation. Content-free. */
  pendingConnectionCount(): number {
    let n = 0;
    for (const c of this.connections.values()) if (c.phase !== 'admitted' && c.phase !== 'closed') n += 1;
    return n;
  }

  admittedConnectionCount(): number {
    let n = 0;
    for (const c of this.connections.values()) if (c.phase === 'admitted') n += 1;
    return n;
  }

  /**
   * §4.9 idle observation (Rev 38): when a dispatch was last accepted, and whether any
   * accepted parent is still unresolved.
   *
   * Both are needed and neither is sufficient. Time-since-acceptance alone would exit in the
   * middle of a long batch — one 126,000 ms custody window is far longer than any plausible
   * idle window — abandoning work the client is still waiting on. Outstanding-count alone is
   * the connection-count reading under a different name: it goes to zero the instant the last
   * request settles, so it says nothing about *quiet*.
   *
   * `parentTexts` is the right outstanding predicate because it is the map both settlement
   * routes delete from — {@link complete} and {@link settle} — so it cannot report work that
   * has already been answered.
   */
  lastAcceptedAtMs(): number {
    return this.lastAcceptedMs;
  }

  outstandingParentCount(): number {
    return this.parentTexts.size;
  }

  /* ----------------------------------------------------------------------- */
  /* Accept and the §4.4 handshake                                            */
  /* ----------------------------------------------------------------------- */

  private accept(socket: Socketish): void {
    const cap = this.config.maxPreHandshakeConnections ?? MAX_PRE_HANDSHAKE_CONNECTIONS;

    // §4.4: "at most 16 concurrent pre-handshake connections; reaching either bound closes
    // generically **without allocating a request slot**." The refusal happens before any
    // connection record exists, so there is nothing to allocate.
    if (this.pendingConnectionCount() >= cap) {
      this.emit('pre_handshake_cap_refused', null);
      socket.destroy();
      return;
    }

    const id = randomUUID();
    const connection: Connection = {
      id,
      socket,
      channel: new FramedChannel('request', socket, socket, {
        onFrame: (frame) => { this.onFrame(id, frame.jsonBytes); },
        onFatal: (error: FramingError) => { this.onFatal(id, error); },
        onClose: () => { this.onPeerClose(id); },
      }),
      phase: 'awaiting_hello',
      nonceC: null,
      nonceS: null,
      registryKey: null,
      deadline: null,
      seenRequestIds: new Set<string>(),
      parents: new Map<string, string>(),
    };

    // §4.4's 5,000 ms handshake deadline. It covers accept → admitted, so it is armed here
    // and cleared at the single admitted-state transition and nowhere else.
    connection.deadline = setTimeout(() => {
      if (connection.phase === 'admitted' || connection.phase === 'closed') return;
      this.emit('handshake_deadline_closed', id);
      this.closeGeneric(connection, null);
    }, this.config.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS);
    // Never hold the process open for a peer that has not proven itself.
    (connection.deadline as { unref?: () => void }).unref?.();

    this.connections.set(id, connection);
  }

  /**
   * The one entry point for every inbound frame.
   *
   * **Phase decides interpretation, and a closed connection reads nothing.** See the header:
   * a peer can coalesce several flights into one write, so this is called repeatedly and
   * synchronously from a single `drain()`. The `closed` guard is what stops a refused
   * connection from going on to process the frames it was refused for.
   */
  private onFrame(connectionId: string, jsonBytes: Uint8Array): void {
    const connection = this.connections.get(connectionId);
    if (connection === undefined || connection.phase === 'closed') return;

    this.emit('frame_observed', connectionId);

    switch (connection.phase) {
      case 'awaiting_hello':
        this.onClientHello(connection, jsonBytes);
        return;
      case 'awaiting_client_proof':
        this.onClientProof(connection, jsonBytes);
        return;
      case 'admitted':
        void this.onRequest(connection, jsonBytes);
        return;
      default:
        this.closeGeneric(connection, 'handshake_failed');
    }
  }

  /** Flight 1 → flight 2. The server proves first (§4.4), so a squatter learns only
   *  `nonce_c` and can never harvest a reusable client-domain proof. */
  private onClientHello(connection: Connection, jsonBytes: Uint8Array): void {
    const token = this.token;
    if (token === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const text = this.decode(jsonBytes);
    if (text === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const hello = parseHandshakeClientHello(text);
    if (!hello.ok) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const nonceS = generateNonce();
    let proofS: string;
    try {
      proofS = computeProof(token, PROOF_DOMAIN_SERVER, hello.value.nonce_c, nonceS);
    } catch {
      // §4.4: any parse, crypto, comparison, ordering, deadline, state or write exception is
      // connection-fatal.
      this.closeGeneric(connection, 'handshake_failed');
      return;
    }

    connection.nonceC = hello.value.nonce_c;
    connection.nonceS = nonceS;
    connection.phase = 'awaiting_client_proof';

    void this.send(connection, encodeHandshakeServerProof(nonceS, proofS));
  }

  /**
   * Flight 3 → flight 4.
   *
   * Order is normative and each step is a distinct refusal: verify `proof_c` **before any
   * further frame is read**, then the honest-duplicate registry, then **one** admitted-state
   * transition, then health. §5 places the duplicate check *"after `proof_c` verifies and
   * **before** the one admitted-state transition"*, so a duplicate acquires no request slot.
   */
  private onClientProof(connection: Connection, jsonBytes: Uint8Array): void {
    const token = this.token;
    if (token === null || connection.nonceC === null || connection.nonceS === null) {
      this.closeGeneric(connection, 'handshake_failed');
      return;
    }

    const text = this.decode(jsonBytes);
    if (text === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const flight = parseHandshakeClientProof(text);
    if (!flight.ok) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const proven = verifyProof(
      token,
      PROOF_DOMAIN_CLIENT,
      connection.nonceC,
      connection.nonceS,
      flight.value.proof_c,
    );
    if (!proven) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const key = `${flight.value.pid}:${flight.value.startTime}`;
    const held = this.registry.get(key);
    if (held !== undefined && held !== connection.id && this.connections.has(held)) {
      this.emit('duplicate_connection_refused', connection.id);
      this.closeGeneric(connection, null);
      return;
    }

    // ---- the ONE admitted-state transition ------------------------------------------
    connection.registryKey = key;
    this.registry.set(key, connection.id);
    connection.phase = 'admitted';
    if (connection.deadline !== null) { clearTimeout(connection.deadline); connection.deadline = null; }
    this.emit('connection_admitted', connection.id);

    void this.send(connection, encodeHealthObject(this.health()));
  }

  /* ----------------------------------------------------------------------- */
  /* Requests (§4.5, §5)                                                      */
  /* ----------------------------------------------------------------------- */

  private async onRequest(connection: Connection, jsonBytes: Uint8Array): Promise<void> {
    const parsed = parseEmbeddingRequestBytes(jsonBytes);
    if (!parsed.ok) {
      // §4.5/§9.1 item 4: *"A strict-parse rejection with a recoverable, valid ID returns
      // that original ID; an unrecoverable ID closes the connection and resolves all waiters
      // by disconnect; no placeholder/fabricated ID is emitted."*
      //
      // Closing unconditionally would be the easy reading and it is wrong: one malformed
      // frame would fail every OTHER outstanding request on the connection. Recovery grants
      // the frame nothing — it is still `invalid_request` — it only lets the caller's waiter
      // resolve. This is the defect A1 hit from the other side, where a fabricated
      // `'unparsed'` id left the client waiting forever (evidence §12.2).
      const recovered = recoverRequestId(jsonBytes);
      // An id already used on this connection is RETIRED (§4.5). Echoing it would resolve a
      // waiter that belongs to a different request — the precise misassociation the
      // no-reuse rule exists to prevent — so an unattributable frame closes instead.
      if (recovered === null || connection.seenRequestIds.has(recovered)) {
        this.closeGeneric(connection, null);
        return;
      }
      connection.seenRequestIds.add(recovered);
      await this.fail(connection, recovered, 'invalid_request');
      return;
    }
    const request = parsed.value;

    // §4.5: `requestId` is never reused **for the lifetime of the connection**. A recycled id
    // could misassociate a late result with a newer request, which is precisely the hazard
    // §4.7 relies on being impossible when it declines to cancel.
    if (connection.seenRequestIds.has(request.requestId)) {
      this.closeGeneric(connection, null);
      return;
    }
    connection.seenRequestIds.add(request.requestId);

    if (request.protocolVersion !== PROTOCOL_VERSION) {
      await this.fail(connection, request.requestId, 'invalid_request');
      return;
    }

    const health = this.health();
    if (health.state !== 'ready' || health.executionProfile === null) {
      await this.fail(connection, request.requestId, 'unavailable');
      return;
    }

    const parentId = randomUUID();
    const receivedAt = this.deps.nowMs();
    const outcome = this.queue.admit({
      parentId,
      connectionId: connection.id,
      serviceClass: request.serviceClass,
      itemCount: request.texts.length,
      // §4.5's receiver-clock rule: a duration is converted on OUR monotonic clock. No
      // client timestamp is ever interpreted, so cross-process skew cannot affect expiry.
      expiresAt: receivedAt + request.remainingBudgetMs,
    });

    if (!outcome.admitted) {
      await this.fail(connection, request.requestId, 'queue_full');
      return;
    }

    // §4.9 idle (Rev 38): the acceptance clock advances HERE — after admission, not on
    // connect and not on every inbound frame. `receivedAt` rather than a fresh read, so the
    // expiry clock and the idle clock cannot disagree about when this request arrived.
    //
    // A `queue_full` rejection deliberately does not advance it: a refused request is not
    // accepted work, and a queue deep enough to refuse necessarily has parents outstanding,
    // which the second conjunct of {@link waitForIdle}'s test already holds the supervisor on.
    this.lastAcceptedMs = receivedAt;

    this.parentTexts.set(parentId, {
      connectionId: connection.id,
      requestId: request.requestId,
      texts: request.texts,
      kind: request.kind,
    });
    connection.parents.set(parentId, request.requestId);

    // A displaced parent is settled by the queue; §5's memory bound depends on the caller
    // dropping its texts immediately, by whichever route it settled.
    for (const displaced of outcome.displaced) await this.settle(displaced);

    void this.pump();
  }

  /* ----------------------------------------------------------------------- */
  /* The dispatch pump (§5, §4.8a, §4.10)                                     */
  /* ----------------------------------------------------------------------- */

  /** §5: at most one dispatch is in flight to the worker at a time. */
  private async pump(): Promise<void> {
    if (this.dispatching || this.draining) return;
    this.dispatching = true;
    try {
      for (;;) {
        const selection = this.queue.selectNext(this.deps.nowMs());
        // §4.5/§5: expiry happens BEFORE dispatch, never after.
        for (const expired of selection.expired) await this.settle(expired);
        const dispatch = selection.dispatch;
        if (dispatch === null) return;

        const parent = this.parentTexts.get(dispatch.parentId);
        if (parent === undefined) { this.queue.chunkFailed(dispatch.parentId, 'worker_failed'); continue; }

        const slice = parent.texts.slice(dispatch.offset, dispatch.offset + dispatch.count);
        const outcome = await this.dispatchWithCustodyDeadline(slice, parent.kind);

        if (outcome === 'custody_deadline') return;

        if (outcome.status === 'ok') {
          const chunk = this.queue.chunkSucceeded(dispatch.parentId, outcome.vectors);
          if (chunk.kind === 'complete') await this.complete(dispatch.parentId, chunk.vectors);
          continue;
        }

        // The queue and the wire disagree about vocabulary here, and the disagreement is
        // real rather than cosmetic. To the queue both outcomes are the same event — the
        // parent is abandoned and its accumulated vectors are discarded (DD-18). On the
        // wire they are different facts: §4.6 defines `model_unavailable` as *a ready, live
        // worker* whose provider produced no vector, explicitly NOT `unavailable`'s "no
        // ready worker" and not a death. Telling the queue `timeout` to smuggle the wire
        // value through `SettledParent.reason` would record a false cause in the queue's own
        // accounting AND require casting a value outside that union — which typechecks only
        // because the cast silences it. The wire reason is therefore carried separately.
        const wireReason: FailureReason = outcome.status === 'model_unavailable'
          ? 'model_unavailable'
          : 'worker_failed';
        const settled = this.queue.chunkFailed(dispatch.parentId, 'worker_failed');
        if (settled !== null) await this.settle(settled, wireReason);
      }
    } finally {
      this.dispatching = false;
    }
  }

  /**
   * §4.10 / DD-20: a dispatch past the custody deadline **is** a hang.
   *
   * The remedy is not a timer that pretends to cancel native work — §4.7 is explicit that a
   * native ONNX dispatch is not cancellable and DD-20 rejects the fiction. The supervisor
   * stops reporting `ready`, terminates the worker tree by its inner job, verifies death,
   * and maps outstanding work to `worker_failed`. Without this the failure is silent and
   * total: health keeps reporting `ready` because `state` is the supervisor's view, so
   * monitors see a responsive endpoint and §4.11.4 forbids repairing it.
   */
  private async dispatchWithCustodyDeadline(
    texts: readonly string[],
    kind: RequestKind,
  ): Promise<WorkerDispatchOutcome | 'custody_deadline'> {
    const deadlineMs = this.config.custodyDeadlineMs ?? SUPERVISOR_CUSTODY_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const expiry = new Promise<'custody_deadline'>((resolve) => {
      timer = setTimeout(() => { resolve('custody_deadline'); }, deadlineMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

    let result: WorkerDispatchOutcome | 'custody_deadline';
    try {
      result = await Promise.race([this.deps.worker.dispatch({ texts, kind }), expiry]);
    } catch (error) {
      result = { status: 'worker_failed', detail: (error as Error).message };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    if (result === 'custody_deadline') {
      this.emit('worker_custody_deadline', null);
      await this.declareWorkerDead();
      return 'custody_deadline';
    }
    return result;
  }

  /**
   * Health goes `draining` **before** termination, not after.
   *
   * §4.4 requires a worker beyond its custody deadline to report `draining`, never `ready`,
   * and §4.11.4 makes that the signal that lets the wedged case be seen without giving
   * monitors licence to kill live supervisors. Publishing it after the kill would leave a
   * window in which health still said `ready` about a worker already being terminated.
   */
  private async declareWorkerDead(): Promise<void> {
    this.draining = true;
    const death = await this.deps.worker.terminate();
    this.emit('worker_failed', null);
    // DD-10: if death cannot be verified, no replacement is spawned. Replacement is §4.10's
    // decision and is not taken here; what this module owes is that outstanding work is
    // resolved rather than left awaiting a channel that will never answer (§4.8a).
    void death;
    for (const connection of this.connections.values()) {
      for (const settled of this.queue.failConnection(connection.id, 'worker_failed')) {
        await this.settle(settled);
      }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Responses                                                                */
  /* ----------------------------------------------------------------------- */

  private async complete(parentId: string, vectors: readonly Float32Array[]): Promise<void> {
    const parent = this.parentTexts.get(parentId);
    this.parentTexts.delete(parentId);
    if (parent === undefined) return;
    const connection = this.connections.get(parent.connectionId);
    if (connection === undefined || connection.phase !== 'admitted') { this.queue.release(parentId); return; }

    await this.send(
      connection,
      encodeSuccessHeader(parent.requestId, this.deps.worker.generation(), vectors.length),
      encodeVectorPayload(vectors),
    );
    connection.parents.delete(parentId);
    this.queue.release(parentId);
  }

  /**
   * A parent settled by the queue rather than completed by the worker. The texts are dropped
   * here, which is the caller contract §5's memory bound depends on — *"the supervisor MUST
   * drop a parent's texts as soon as the queue reports it settled, by any route."*
   *
   * `wireReason` overrides the queue's own vocabulary where §4.6 draws a distinction the
   * queue does not (see {@link pump}). It defaults to the queue's reason, so a settlement
   * the queue fully describes — `queue_full` from displacement, `timeout` from expiry —
   * needs no override and cannot be given a wrong one by omission.
   */
  private async settle(settled: SettledParent, wireReason?: FailureReason): Promise<void> {
    const parent = this.parentTexts.get(settled.parentId);
    this.parentTexts.delete(settled.parentId);
    if (parent === undefined) { this.queue.release(settled.parentId); return; }
    const connection = this.connections.get(parent.connectionId);
    if (connection !== undefined && connection.phase === 'admitted') {
      await this.fail(connection, parent.requestId, wireReason ?? settled.reason);
      connection.parents.delete(settled.parentId);
    }
    this.queue.release(settled.parentId);
  }

  private async fail(connection: Connection, requestId: string, reason: FailureReason): Promise<void> {
    await this.send(connection, encodeFailureHeader(requestId, this.deps.worker.generation(), reason));
  }

  /* ----------------------------------------------------------------------- */
  /* Transport helpers                                                        */
  /* ----------------------------------------------------------------------- */

  private async send(connection: Connection, headerJson: string, payload?: Uint8Array): Promise<void> {
    if (connection.phase === 'closed') return;
    try {
      await connection.channel.sendResponse(headerJson, payload);
    } catch {
      // §4.6: a frame that cannot be fully written is connection-fatal, because a byte
      // stream offers no way to un-write a half-written frame.
      this.closeGeneric(connection, null);
    }
  }

  /** §4.5 requires **rejecting** malformed UTF-8; `toString('utf8')` substitutes U+FFFD
   *  silently, so handshake flights decode through the same fatal path requests do. */
  private decode(jsonBytes: Uint8Array): string | null {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes);
    } catch {
      return null;
    }
  }

  private onFatal(connectionId: string, _error: FramingError): void {
    const connection = this.connections.get(connectionId);
    if (connection !== undefined) this.closeGeneric(connection, 'handshake_failed');
  }

  private onPeerClose(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection === undefined) return;
    // §4.10: the supervisor drops that connection's outstanding requests and discards their
    // results. Other clients are unaffected.
    for (const settled of this.queue.failConnection(connectionId, 'worker_failed')) {
      this.parentTexts.delete(settled.parentId);
      this.queue.release(settled.parentId);
    }
    this.forget(connection);
  }

  /**
   * §4.4's single refusal path: **one generic close, no distinguishing reason code.**
   *
   * Every handshake, parse, crypto, ordering, deadline, state and write failure arrives
   * here. The peer learns only that the connection ended; the optional local diagnostic
   * records at most `handshake_failed`, which is the one value §4.4 permits.
   */
  private closeGeneric(connection: Connection, diagnostic: 'handshake_failed' | null): void {
    if (connection.phase === 'closed') return;
    connection.phase = 'closed';
    if (diagnostic !== null) this.emit(diagnostic, connection.id);
    for (const settled of this.queue.failConnection(connection.id, 'worker_failed')) {
      this.parentTexts.delete(settled.parentId);
      this.queue.release(settled.parentId);
    }
    this.forget(connection);
    try { connection.socket.destroy(); } catch { /* already gone; nothing to report */ }
  }

  private forget(connection: Connection): void {
    connection.phase = 'closed';
    if (connection.deadline !== null) { clearTimeout(connection.deadline); connection.deadline = null; }
    if (connection.registryKey !== null && this.registry.get(connection.registryKey) === connection.id) {
      this.registry.delete(connection.registryKey);
    }
    this.connections.delete(connection.id);
  }

  private zeroToken(): void {
    if (this.token !== null) { this.token.fill(0); this.token = null; }
  }

  private emit(event: SupervisorDiagnostic, connectionId: string | null): void {
    this.deps.diagnostic?.(event, connectionId);
  }
}

/* ------------------------------------------------------------------------- */
/* The supervisor PROCESS entrypoint (§4.8, §4.9, §7.2a)                      */
/* ------------------------------------------------------------------------- */

/**
 * What `election.ts` puts on the command line, and this process reads back.
 *
 * ## `T` is deliberately absent, and that is a security property rather than tidiness
 *
 * The token is read from `R/token` here, never passed in argv. A Windows command line is
 * readable by any same-user process (and by anything that can enumerate processes), which is
 * **outside** the DACL on `R` that §4.3's admission equation rests on — so putting `T` in
 * argv would move the secret from a protected file to an unprotected one and silently make
 * `read-set(R/token)` the wrong term in that equation. §4.8 step 4's *"no request content in
 * argv or environment"* points the same way.
 *
 * ## The endpoint IS passed, rather than re-read from `R/endpoint`
 *
 * The opposite choice for the opposite reason. §4.11.5 has the lock holder write
 * `R/endpoint` and *then* spawn, so a supervisor that re-read the record could observe a
 * **newer** generation's name if an election rotated in between — and would bind an endpoint
 * that belongs to a different generation, or collide with the supervisor that owns it.
 * Passing it pins this process to the generation it was elected for. The name is not a
 * secret (§4.3: the `\\.\pipe\` namespace is enumerable), so argv costs nothing here.
 */
export interface SupervisorArguments {
  readonly runtimeDirectory: string;
  readonly endpoint: string;
  /** Absolute path of `worker.ts` — the entry the {@link BrokerWorkerHost} spawns. */
  readonly workerEntry: string;
  /** The explicit model-cache/artifact root required by §4.8 step 4. */
  readonly cacheRoot: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
}

export type SupervisorArgumentsResult =
  | { readonly ok: true; readonly value: SupervisorArguments }
  | { readonly ok: false; readonly reason: string };

const SUPERVISOR_FLAGS = [
  ['--runtime-dir', 'runtimeDirectory'],
  ['--endpoint', 'endpoint'],
  ['--worker-entry', 'workerEntry'],
  ['--cache-root', 'cacheRoot'],
  ['--build-identity', 'buildIdentity'],
] as const satisfies ReadonlyArray<readonly [string, keyof SupervisorArguments]>;

/**
 * Parse the supervisor command line.
 *
 * **Pure, and separated from every other step for a reason.** The composition below needs a
 * real OS to run at all; this does not. Keeping the parse a total function of a string array
 * is what lets its refusals — a missing flag, a flag without a value, an unknown flag — be
 * driven directly, rather than only through a spawned process whose failure could equally
 * well be a spawn problem.
 *
 * **An unknown flag is refused rather than ignored.** Silently dropping one would let a
 * future `election.ts` pass an argument this build does not understand and get a supervisor
 * that starts anyway, configured differently than the elector believed — the shape of
 * failure that presents as an inexplicable runtime difference rather than as a bad launch.
 */
export function parseSupervisorArguments(argv: readonly string[]): SupervisorArgumentsResult {
  const seen = new Map<string, string>();
  const known = new Set<string>(SUPERVISOR_FLAGS.map(([flag]) => flag));

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (!known.has(flag)) return { ok: false, reason: `unknown argument ${flag}` };
    const value = argv[i + 1];
    // A flag whose value is missing, or is itself the next flag, is a malformed line. Without
    // the second half, `--endpoint --cache-root C:\x` would bind an endpoint literally named
    // `--cache-root` and lose the cache root entirely.
    if (value === undefined || known.has(value)) return { ok: false, reason: `${flag} requires a value` };
    if (seen.has(flag)) return { ok: false, reason: `${flag} given more than once` };
    seen.set(flag, value);
    i += 1;
  }

  const out: Partial<Record<keyof SupervisorArguments, string>> = {};
  for (const [flag, key] of SUPERVISOR_FLAGS) {
    const value = seen.get(flag);
    if (value === undefined) return { ok: false, reason: `missing required argument ${flag}` };
    out[key] = value;
  }
  return { ok: true, value: out as unknown as SupervisorArguments };
}

/** Render the same contract back into argv, so `election.ts` cannot drift from the parser. */
export function buildSupervisorArgv(args: SupervisorArguments): string[] {
  return SUPERVISOR_FLAGS.flatMap(([flag, key]) => [flag, args[key]]);
}

/**
 * The platform pieces the entrypoint composes over.
 *
 * Injected rather than constructed here **because constructing them loads FFI**: the only
 * `CustodyBackend`/`ChannelAdapter` implementation `dlopen`s kernel32 at module scope. Taking
 * them as parameters is what keeps this function drivable in-process, and what keeps
 * `supervisor.ts` importable on a host where that `dlopen` would throw.
 */
export interface SupervisorPlatform {
  readonly custody: CustodyBackend;
  readonly channel: ChannelAdapter;
}

export interface RunSupervisorOptions {
  readonly idleShutdownMs?: number;
  /** How often idleness is sampled. Defaulted to a fraction of the window below. */
  readonly idlePollMs?: number;
  readonly diagnostic?: DiagnosticSink;
  readonly verifyAcl?: AclVerifier;
  readonly nowMs?: () => number;
  /** Test seam: resolves when the caller wants the idle loop abandoned. */
  readonly stopSignal?: Promise<void>;
}

/**
 * Run one supervisor generation to completion, and return the exit code its caller should use.
 *
 * **It returns a code rather than calling `process.exit`, and that is deliberate.** A
 * function that exits the process can only be tested by spawning one, which would make every
 * composition arm a process arm and hide ordinary logic failures behind spawn failures. The
 * single `process.exit` lives in the `import.meta.main` block below, which is the one place
 * that genuinely owns the process.
 */
export async function runSupervisor(
  args: SupervisorArguments,
  platform: SupervisorPlatform,
  options: RunSupervisorOptions = {},
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now;

  // §4.11.1a: a host that cannot form the two-level topology fails closed rather than
  // degrading to partial custody, and it must fail BEFORE an endpoint exists for a client
  // to reach — a supervisor that published an endpoint it could not custody would be
  // discoverable, unrepairable, and holding a model process nothing owns.
  const support = await platform.custody.probeSupport();
  if (!support.ok) return EXIT_SUPERVISOR_START_REFUSED;

  // The token hex is read here for the TEARDOWN compare-and-remove only; the raw bytes are
  // `Supervisor`'s business and are zeroed there. Reading the record twice is correct rather
  // than wasteful: if a rotation lands between the two reads, this hex no longer matches
  // `R/token` and the compare-and-remove correctly declines to delete a successor's pair —
  // which is exactly the property evidence §15.2 found a mutation could otherwise erase.
  const tokenRead = readToken(args.runtimeDirectory, options.verifyAcl);
  const ownTokenHex = tokenRead.status === 'ok' ? tokenRead.record.token : null;

  const outerTree = await platform.custody.deriveTreeAddress(args.runtimeDirectory);
  if (!outerTree.ok) return EXIT_SUPERVISOR_START_REFUSED;

  // This process's own identity, for the supervisor-NOT-in-inner-job assertion the host
  // re-asks the OS at adoption time (§4.11.1a step 9).
  const ownIdentity = await platform.custody.readProcessIdentity(process.pid);
  if (!ownIdentity.ok) return EXIT_SUPERVISOR_START_REFUSED;

  const host = new BrokerWorkerHost(
    {
      workerEntry: args.workerEntry,
      workingDirectory: safeWorkingDirectoryFor(args.runtimeDirectory),
      cacheRoot: args.cacheRoot,
    },
    {
      custody: platform.custody,
      outerTree: outerTree.value,
      supervisorIdentity: ownIdentity.value,
      nowMs,
    },
  );

  const supervisor = new Supervisor(
    {
      runtimeDirectory: args.runtimeDirectory,
      endpoint: args.endpoint,
      buildIdentity: args.buildIdentity,
    },
    {
      channel: platform.channel,
      // §4.8 step 2's "start on first request" is a property of the HOST, not of a branch
      // here: `BrokerWorkerHost.dispatch` calls `ensureStarted`, so no worker process and no
      // model allocation exists until a request has been admitted and selected. Starting one
      // eagerly here would defeat the whole point of idle exit.
      worker: host,
      nowMs,
      diagnostic: options.diagnostic,
      verifyAcl: options.verifyAcl,
    },
  );

  const started = await supervisor.start();
  if (!started.ok) {
    // No `supervisor-exit` marker is written on this path, deliberately. §4.11.5's
    // write-ahead already incremented `generationsOpened`, so a supervisor that refused to
    // start is visible to the next election as `opened > closed`. Writing a marker here
    // would classify the refusal as a CLEAN exit and erase exactly the signal the
    // write-ahead exists to preserve.
    await host.stop();
    return EXIT_SUPERVISOR_START_REFUSED;
  }

  await waitForIdle(supervisor, options);

  /* ---- §4.9 teardown, in an order chosen for what a crash between steps leaves ---- */

  // 1. Stop accepting first: a client admitted after the exit marker is written would be
  //    talking to a supervisor the next election already believes is gone.
  await supervisor.stop();
  // 2. Release the model allocation. This is §4.9's actual purpose, and it is not a custody
  //    event — a clean worker stop is not a terminated tree.
  await host.stop();
  // 3. The marker BEFORE the pair removal. If this process dies between the two, the next
  //    elector reads `idle`, treats the generation as cleanly closed, and clears the stale
  //    pair unconditionally (§4.11.5) — harmless. Reversing the order would leave a window
  //    where the pair is gone and no marker exists, which the next elector reads as an
  //    UNCLEAN death and counts against the cross-generation bound: a failure that did not
  //    happen, charged to a supervisor that shut down correctly.
  writeSupervisorExit(args.runtimeDirectory, 'idle');
  // 4. Compare-and-remove: only this generation's own pair, never a successor's.
  if (ownTokenHex !== null) {
    removeGenerationPairIfMatches(args.runtimeDirectory, ownTokenHex, args.endpoint);
  }

  return EXIT_SUPERVISOR_CLEAN;
}

/**
 * Resolve once the supervisor has had no accepted dispatch for the idle window (§4.9).
 *
 * ## Idle is REQUEST-based, not connection-based (Principal's decision, Rev 38)
 *
 * §4.9 says *"After a bounded idle period with no requests, the supervisor stops the worker
 * and exits, releasing the model allocation"* — **with no requests**, not with no
 * connections. Through pass 9 this sampled `admittedConnectionCount + pendingConnectionCount`,
 * which made one client holding an admitted connection open indefinitely enough to pin a
 * resident model forever. That reading was recorded as a limitation and queued (§24.10 item
 * 7) rather than chosen; it is now decided against.
 *
 * The consequence is deliberate and is what §4.3 already handles: a client with an open
 * connection to a supervisor that idle-exits observes the endpoint vanish, discovery returns
 * `no_supervisor` — the pair having been removed by the compare-and-remove above — and it
 * elects a fresh generation on its next request. **The cost is one cold start on a stale
 * connection; the cost of the old reading was an unbounded resident model.**
 *
 * ## Why the test has two conjuncts
 *
 * Time-since-acceptance **alone** would exit mid-dispatch: the custody window (126,000 ms) is
 * far longer than any plausible idle window, so a long batch would cross it while the client
 * is still waiting. `outstandingParentCount() === 0` **alone** is the connection reading
 * wearing a new name — it drops to zero the moment the last request settles and says nothing
 * about quiet. Both together mean *nothing in flight, and nothing accepted recently*.
 *
 * The supervisor owns the acceptance clock rather than this loop tracking its own
 * `idleSince`: two clocks for one fact can disagree, and the one that matters is the one
 * advanced at the admission site.
 *
 * The inherent race is unchanged and still answered by §4.3: a request may arrive between the
 * final sample and `stop()`, and that client finds an unreachable endpoint and re-elects.
 *
 * ## Why it takes {@link IdleObservable} rather than a `Supervisor`
 *
 * This function needs exactly two facts, and naming them is what makes the decision rule
 * drivable without an OS — the move `parseSupervisorArguments` and `mapElectionOutcome` were
 * both extracted for. Taking a whole `Supervisor` would mean the only way to reach this
 * logic is to stand up a channel, a token record and a worker host, so a wrong comparison
 * here would be discoverable only through a process arm whose failure could equally well be
 * a spawn problem. `Supervisor` satisfies the interface structurally; nothing at the call
 * site changes.
 */
export interface IdleObservable {
  /** Parents accepted and not yet resolved by either settlement route. */
  outstandingParentCount(): number;
  /** When a dispatch was last accepted, on the same clock `options.nowMs` reads. */
  lastAcceptedAtMs(): number;
}

export async function waitForIdle(
  supervisor: IdleObservable,
  options: RunSupervisorOptions,
): Promise<void> {
  const windowMs = options.idleShutdownMs ?? SUPERVISOR_IDLE_SHUTDOWN_MS;
  const pollMs = options.idlePollMs ?? Math.max(1, Math.floor(windowMs / 10));
  const nowMs = options.nowMs ?? Date.now;

  let stopped = false;
  void options.stopSignal?.then(() => { stopped = true; });

  for (;;) {
    if (stopped) return;
    if (
      supervisor.outstandingParentCount() === 0
      && nowMs() - supervisor.lastAcceptedAtMs() >= windowMs
    ) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      // The ENDPOINT holds the process open, not this timer. Unref'd, so a supervisor whose
      // endpoint has already closed cannot be kept alive by its own idle poll.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }
}

/**
 * **The `import.meta.main` entrypoint is NOT in this file, and that is a measured decision.**
 *
 * §7.2a assigns the supervisor process entrypoint here. Placing it here was *tried* and
 * **failed a landed assertion**: `worker-host.ts` reaches this module through
 * `import type { WorkerHost } from './supervisor.js'`, and an `import type` is erased at
 * runtime but is still an edge the purity walker traverses (§23.4). So naming
 * `./adapter-win32.js` anywhere in this file — even inside a deferred `import.meta.main`
 * block — puts `ffi-win32.ts` into the **host's** closure by the back-edge, failing
 * `embedding-broker-supervisor-purity.test.ts:288`.
 *
 * The entrypoint therefore lives in `supervisor-main.ts`. That is not a workaround for the
 * assertion; it is what the assertion was protecting. A composition root is a different kind
 * of thing from the platform-neutral module it composes: every other consumer of the adapter
 * constructs its own, {@link runSupervisor} already takes the platform as an interface, and
 * this file's own header promises that everything here is platform-neutral. The one place
 * that must name a concrete Win32 implementation is the process entry.
 *
 * Recorded for Rev 38 as a CP-versus-code disagreement rather than resolved silently.
 */

