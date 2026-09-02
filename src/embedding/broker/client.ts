/**
 * CP-063 Stage A — the broker client: discovery, the §4.4 prover, and the request path.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A pass 3).
 * Frozen by: §4.3 (paired record read, never cache `T`), §4.4 (server-proves-first), §4.5
 * (request schema, truncation, `requestId` non-reuse), §4.6 (framing, all-or-none, the
 * generation echo), §4.7 (timeouts and the one shared reconnect), §9.1 items 3, 20, 21.
 *
 * ## Server-proves-first is the whole point, and the ordering is not negotiable
 *
 * §4.4: *"The client never donates `proof_c` to an unauthenticated endpoint. A squatter
 * therefore gets only `nonce_c`, cannot harvest a reusable client-domain proof, and surfaces
 * as a typed local handshake failure rather than a silent retry."* Flight 1 is permanently
 * content-free; flight 3 is sent **only after `proof_s` verifies**. §9.1 item 9(d) tests
 * exactly this against a fake squatting server, and the rejected client-first ordering
 * *"would permit proof donation and is not equivalent."*
 *
 * ## `T` is never cached, and the structure is what enforces it
 *
 * §4.3: *"A client never caches `T` across attempts or idle gaps."* This module never stores
 * `T` in a field. It reaches `T` only inside the callback `discovery.withGenerationPair`
 * runs, which zeroes the bytes in a `finally` — so there is no value for this class to
 * retain even by accident. Expressed as a comment the rule decays; expressed as a scope it
 * does not.
 *
 * ## Client purity (§9.1 item 21)
 *
 * *"the client path — `client.ts`, `provider.ts`, `execution-profile.ts`, `availability.ts`
 * and transitive imports — loads no `write/embedding.ts`, Transformers, ORT, or model code
 * and acquires no realm guard."* Nothing here names a model module. The CP-062 timeout
 * constants come from `src/constants.ts`, the SAMS-wide constants module — **not** from
 * `write/embedding.ts`, which would put the model stack in this closure.
 *
 * ## All-or-none is DD-18, and it is the caller's entire contract
 *
 * Every failure path returns a **same-length all-null array**. §4.6: *"Success carries every
 * vector in input order; any failure carries none, and the client synthesizes a same-length
 * all-null array for its existing callers. There is no partial status and no null bitmap."*
 */

import {
  EMBEDDING_DOCUMENT_TIMEOUT_MS,
  EMBEDDING_QUERY_TIMEOUT_MS,
} from '../../constants.js';
import type { AvailabilityReason, AvailabilitySeam } from './availability.js';
import { batchTimeoutMs } from './constants.js';
import { discover, type ProbeOutcome } from './discovery.js';
import { comparedCoresEqual, type ComparedCore } from './execution-profile.js';
import type { AclVerifier } from './failure-record.js';
import { requestFrameFits, type ByteSink } from './framing.js';
import {
  MAX_TEXT_CHARS,
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  type FailureReason,
  type HealthObject,
  type RequestKind,
  type ServiceClass,
  computeProof,
  decodeVectorPayload,
  encodeEmbeddingRequest,
  encodeHandshakeClientHello,
  encodeHandshakeClientProof,
  generateNonce,
  itemCountViolation,
  parseHandshakeServerProof,
  parseHealthObject,
  parseResponseHeader,
  sanitizeToCodePointBoundaries,
  vectorContractViolation,
  verifyProof,
} from './protocol.js';
import { FramedChannel, type ReadableByteSource } from './worker-transport.js';

type Socketish = ReadableByteSource & ByteSink & { destroy(): void };

/* ------------------------------------------------------------------------- */
/* Configuration                                                              */
/* ------------------------------------------------------------------------- */

export interface BrokerClientConfig {
  readonly runtimeDirectory: string;
  /** The canonical compared core this client requires (§3.5.1). Exact-equal or refuse. */
  readonly expectedProfile: ComparedCore;
  readonly handshakeTimeoutMs?: number;
}

export interface BrokerClientDependencies {
  /** Injected so the handshake is provable without a live pipe, and so §9.1 item 9(d) can
   *  point the client at a fake squatting server. */
  readonly connect: (endpoint: string) => Promise<Socketish>;
  readonly nowMs: () => number;
  readonly availability: AvailabilitySeam;
  readonly verifyAcl?: AclVerifier;
  /** §4.4 flight 3's self-report. Not identity and not a security control. */
  readonly pid?: number;
  readonly startTime?: string;
}

export interface EmbedRequest {
  readonly kind: RequestKind;
  readonly texts: readonly string[];
  readonly serviceClass: ServiceClass;
}

/* ------------------------------------------------------------------------- */
/* The live connection                                                        */
/* ------------------------------------------------------------------------- */

type Phase = 'awaiting_server_proof' | 'awaiting_health' | 'ready' | 'closed';

interface Waiter {
  readonly resolve: (value: ResponseArrival) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

type ResponseArrival =
  | { readonly kind: 'ok'; readonly vectors: readonly Float32Array[] }
  | { readonly kind: 'error'; readonly reason: FailureReason }
  | { readonly kind: 'lost' };

interface LiveConnection {
  readonly socket: Socketish;
  /** Assigned immediately after construction: the channel's event handlers close over the
   *  connection they belong to, so the two are mutually referential by construction. Mutable
   *  rather than written through a cast, because a cast would silence exactly the error that
   *  would catch a genuinely uninitialised channel. */
  channel: FramedChannel;
  phase: Phase;
  readonly nonceC: string;
  nonceS: string | null;
  health: HealthObject | null;
  /** §4.6's generation pinning — the value validated at handshake. */
  validatedGeneration: string | null;
  settleHandshake: ((outcome: ProbeOutcome) => void) | null;
  readonly seenRequestIds: Set<string>;
  readonly waiters: Map<string, Waiter>;
}

/* ------------------------------------------------------------------------- */
/* The client                                                                 */
/* ------------------------------------------------------------------------- */

export class BrokerClient {
  private readonly config: BrokerClientConfig;
  private readonly deps: BrokerClientDependencies;

  private connection: LiveConnection | null = null;
  private requestCounter = 0;

  /**
   * §3.5.2 / DD-16 / §9.1 item 3: recorded, **never** a send gate.
   *
   * Rev 28 failed a client closed whenever `buildIdentity` differed from the supervisor's.
   * Per client that was correct; system-level it *"pinned the fleet"* — the first-started
   * version kept serving and every other instance degraded silently and indefinitely, on any
   * difference including a patch that changed nothing. Item 3 requires asserting the
   * demotion **positively**: an unrecognised `buildIdentity` does not block and *is* recorded.
   */
  private observedBuildIdentity: string | null = null;

  constructor(config: BrokerClientConfig, deps: BrokerClientDependencies) {
    this.config = config;
    this.deps = deps;
  }

  lastObservedBuildIdentity(): string | null {
    return this.observedBuildIdentity;
  }

  /**
   * The compared core this client requires of any peer (§3.5.1).
   *
   * Exposed so `provider.ts` reports `dimensions`/`modelId` from the **same** value the
   * handshake gate compares, rather than from a second copy that could drift from it. A
   * façade that advertised one profile while the client enforced another would misdescribe
   * every vector it returned.
   */
  expectedProfile(): ComparedCore {
    return this.config.expectedProfile;
  }

  /** The generation this client validated, for tests and for §4.6's echo check. */
  validatedGeneration(): string | null {
    return this.connection?.validatedGeneration ?? null;
  }

  async close(): Promise<void> {
    if (this.connection !== null) this.drop(this.connection, 'lost');
    await Promise.resolve();
  }

  /* ----------------------------------------------------------------------- */
  /* The public embedding call                                                */
  /* ----------------------------------------------------------------------- */

  /**
   * One embedding call, all-or-none.
   *
   * Returns a same-length array: every element a vector, or every element `null` (DD-18).
   * Exactly one typed availability event is emitted on any non-`ok` outcome, and none on
   * success (§9.1 item 20).
   */
  async embed(request: EmbedRequest): Promise<(Float32Array | null)[]> {
    const allNull = (): (Float32Array | null)[] => request.texts.map(() => null);

    // §9.1 item 20 counts events **per call**, so the latch resets here rather than per
    // connection: one `embed()` may discover, connect, refuse and fall back, and all of that
    // is one outcome to the caller.
    this.emittedThisCall = false;

    // §4.5's kind/item-count agreement, refused LOCALLY and before a connection is opened.
    //
    // The bound is shared with the receive-side parser rather than restated here, so the two
    // cannot drift (see `itemCountViolation`). Three properties, each deliberate:
    //
    // 1. **A caller error is never connection-fatal.** Without this check an over-length
    //    batch reaches `encodeRequestFrame`, which throws past §4.6's 2 MiB cap; `exchange`
    //    catches that throw and calls `drop`, which resolves EVERY outstanding waiter on the
    //    connection as `lost`. One caller's mistake would fail other callers' in-flight work.
    //    §4.6 reserves that handling for a frame that cannot be completed mid-stream, and
    //    gives an ordinary caller bug `invalid_request` — *"all-null; **never** resend."*
    // 2. **Before `ensureConnected`, not after.** A malformed call should not cause discovery,
    //    an election, or a supervisor spawn. It also fixes which event the caller sees: the
    //    latch in `emitOnce` keeps the FIRST reason, so checking here reports the specific
    //    `invalid_request` rather than whatever the connection attempt happened to produce.
    // 3. **`request.texts.length`, not the truncated array.** Truncation changes each item's
    //    length, never the item count, so the check is identical either side of it — and
    //    doing it first is what keeps a caller bug off the connection path entirely.
    if (itemCountViolation(request.kind, request.texts.length) !== null) {
      this.emitOnce('invalid_request');
      return allNull();
    }

    const connection = await this.ensureConnected();
    if (connection === null) return allNull();

    // §4.5: truncate to 2,048 UTF-16 code units with the incumbent's `substring` rule, THEN
    // sanitize to code-point boundaries. The order matters: truncating can split a surrogate
    // pair, and sanitizing afterwards is what repairs it. Sanitizing first would let the
    // truncation re-split what had just been made well-formed.
    const texts = request.texts.map(
      (t) => sanitizeToCodePointBoundaries(t.substring(0, MAX_TEXT_CHARS)),
    );

    const requestId = this.freshRequestId(connection);
    if (requestId === null) { this.emitOnce('invalid_request'); return allNull(); }

    const budgetMs = this.timeoutFor(request.kind, texts.length);

    let json: string;
    try {
      json = encodeEmbeddingRequest({
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        executionProfile: this.config.expectedProfile,
        kind: request.kind,
        serviceClass: request.serviceClass,
        remainingBudgetMs: budgetMs,
        texts,
      });
    } catch {
      this.emitOnce('invalid_request');
      return allNull();
    }

    // §4.6's 2 MiB request cap, asked BEFORE the write rather than discovered inside it.
    //
    // `encodeRequestFrame` enforces the same cap with the same predicate, but it enforces it
    // by throwing — and on this path a throw is connection-fatal (see the item-count note
    // above). Asking first turns the same condition into one correlatable `invalid_request`
    // that costs no other caller their in-flight request.
    //
    // **This branch is MEASURED UNREACHABLE through a connected client, and is kept anyway
    // because §4.6 is normative: *"Both sides enforce both caps."*** The writer-side half of
    // that sentence is this line.
    //
    // Three live bounds close every route to it, and the arithmetic is asserted by the
    // `DERIVATION` arm in `embedding-broker-request-validation.test.ts` rather than trusted:
    //   - §4.5 truncates every item to 2,048 UTF-16 code units (`MAX_TEXT_CHARS`);
    //   - the item check above caps a batch at 128 (`MAX_BATCH_ITEMS`);
    //   - `executionProfile` is the one caller-supplied field that could inflate the
    //     envelope, and it cannot: the client only reaches this line on a connection whose
    //     health frame carried an exact-equal profile, and a health frame is itself capped at
    //     8,192 bytes (`RESPONSE_HEADER_MAX_BYTES`). A profile large enough to matter here
    //     cannot be published, so the handshake refuses long before a request is built.
    // Worst case reachable while connected is 128 × 2,048 × 6 + 8,192 + envelope ≈ 1,581,256
    // bytes against a 2,097,152 cap — 515,896 bytes of headroom.
    //
    // **So no behavioural arm drives this branch, and none is claimed.** An earlier revision
    // of this comment asserted that an oversized-profile arm tested it; that arm cannot
    // exist, because such a client is refused at `onHealth` with `refused_profile` and never
    // reaches the request path. What IS tested is the pair that makes the branch correct when
    // a future change opens a route to it: `requestFrameFits` agrees with `encodeRequestFrame`
    // exactly, at the cap and one byte past it.
    //
    // The residual failure it retires is specific: raising `MAX_BATCH_ITEMS`/`MAX_TEXT_CHARS`,
    // or regressing the item check above, would otherwise turn a caller bug back into a
    // connection-fatal encoder throw. The `DERIVATION` arm fails first and loudly if the
    // arithmetic stops holding; this line is what keeps the failure correlatable if it does.
    if (!requestFrameFits(json)) {
      this.emitOnce('invalid_request');
      return allNull();
    }

    const arrival = await this.exchange(connection, requestId, json, budgetMs);

    if (arrival.kind === 'ok') {
      if (arrival.vectors.length !== request.texts.length) {
        // A count disagreement is a broken peer, not a partial result. DD-18 admits no
        // partial shape, so this is all-null like any other failure.
        this.emitOnce('invalid_request');
        return allNull();
      }
      return [...arrival.vectors];
    }

    this.emitOnce(arrival.kind === 'error' ? arrival.reason : 'unreachable');
    return allNull();
  }

  /* ----------------------------------------------------------------------- */
  /* Connection, discovery and the §4.4 prover                                */
  /* ----------------------------------------------------------------------- */

  private async ensureConnected(): Promise<LiveConnection | null> {
    const live = this.connection;
    if (live !== null && live.phase === 'ready') return live;

    // §4.3/§4.7: discovery reads `R/token` and `R/endpoint` as a FRESH pair before each
    // attempt and spends at most ONE reconnect in total across both causes. That budget is
    // `discovery.ts`'s, and it is deliberately not re-implemented here.
    const result = await discover(
      this.config.runtimeDirectory,
      (endpoint, token) => this.probe(endpoint, token),
      this.deps.verifyAcl,
    );

    if (result.status === 'connected') {
      const adopted = this.connection;
      if (adopted !== null && adopted.phase === 'ready') return adopted;
      // Proven and healthy, but the socket did not survive to request traffic.
      this.emitOnce('unreachable');
      return null;
    }

    // §9.1 item 9(c): the client-side live fail-closed path. Absent, truncated or malformed
    // token records reach here as `records_unusable` / `no_supervisor` and return null with
    // exactly one typed availability event.
    this.emitOnce(result.status === 'not_ready' ? 'unavailable' : 'unreachable');
    return null;
  }

  /**
   * One connect-and-handshake attempt — the {@link discover} probe.
   *
   * `token` is the raw `T` for **this attempt only**: `discovery.withGenerationPair` zeroes
   * it when this promise settles, so nothing may retain it.
   */
  private async probe(endpoint: string, token: Uint8Array): Promise<ProbeOutcome> {
    let socket: Socketish;
    try {
      socket = await this.deps.connect(endpoint);
    } catch (error) {
      return { status: 'unreachable', detail: (error as Error).message };
    }

    // ONE promise, one settle function. An earlier draft of this method carried two
    // competing promises and discarded one with `void` — it typechecked cleanly, because
    // the stray `resolve` reference sat inside a closure where TypeScript cannot see the
    // ordering. A clean compile said nothing about whether the handshake could ever settle.
    let settle!: (outcome: ProbeOutcome) => void;
    const outcome = new Promise<ProbeOutcome>((resolve) => { settle = resolve; });

    const nonceC = generateNonce();
    const connection: LiveConnection = {
      socket,
      // Assigned on the very next statement; the channel's handlers close over this object,
      // so the two cannot be constructed in one expression.
      channel: undefined as unknown as FramedChannel,
      phase: 'awaiting_server_proof',
      nonceC,
      nonceS: null,
      health: null,
      validatedGeneration: null,
      settleHandshake: null,
      seenRequestIds: new Set<string>(),
      waiters: new Map<string, Waiter>(),
    };

    // The client reads RESPONSE-shaped frames: flights 2 and 4 are header-only response
    // frames (`derivePayloadLength` returns 0 without a `status: "ok"`), and so are failure
    // headers. One framing regime serves the handshake and the request path (§4.4).
    connection.channel = new FramedChannel('response', socket, socket, {
      onFrame: (frame) => { this.onFrame(connection, frame.json, frame.payload); },
      onFatal: () => { this.failHandshake(connection, 'proof_failed', 'framing error'); },
      onClose: () => { this.failHandshake(connection, 'unreachable', 'peer closed'); },
    });

    const deadline = setTimeout(
      () => { this.failHandshake(connection, 'unreachable', 'handshake deadline'); },
      this.config.handshakeTimeoutMs ?? 5_000,
    );
    (deadline as unknown as { unref?: () => void }).unref?.();

    connection.settleHandshake = (result) => { clearTimeout(deadline); settle(result); };

    // **`T` and the connection are published BEFORE flight 1 is written, and the order is
    // load-bearing.** On a local named pipe the server's flight 2 can arrive as soon as the
    // write lands, and `onFrame` needs both the token and the phase to verify it. Assigning
    // them after the send leaves a window in which a *legitimate* server's proof arrives to
    // a handler holding no token and is refused — a race that would present as an
    // intermittent, unreproducible handshake failure.
    this.pendingToken = token;
    this.connection = connection;

    // Flight 1 — content-free, and the ONLY thing a squatter ever learns.
    try {
      await connection.channel.sendRequest(encodeHandshakeClientHello(nonceC));
    } catch (error) {
      this.failHandshake(connection, 'unreachable', (error as Error).message);
    }

    return outcome;
  }

  /** `T` for the in-flight handshake only. Cleared the moment the handshake settles, and
   *  never read outside {@link onFrame}'s two proof steps. */
  private pendingToken: Uint8Array | null = null;

  private onFrame(connection: LiveConnection, json: string, payload?: Uint8Array): void {
    if (connection.phase === 'closed') return;

    switch (connection.phase) {
      case 'awaiting_server_proof': this.onServerProof(connection, json); return;
      case 'awaiting_health': this.onHealth(connection, json); return;
      case 'ready': this.onResponse(connection, json, payload); return;
      default: return;
    }
  }

  /** Flight 2 → flight 3. `proof_c` is donated **only** after `proof_s` verifies. */
  private onServerProof(connection: LiveConnection, json: string): void {
    const token = this.pendingToken;
    if (token === null) { this.failHandshake(connection, 'proof_failed', 'no token'); return; }

    const flight = parseHandshakeServerProof(json);
    if (!flight.ok) { this.failHandshake(connection, 'proof_failed', 'malformed flight 2'); return; }

    if (!verifyProof(token, PROOF_DOMAIN_SERVER, connection.nonceC, flight.value.nonce_s, flight.value.proof_s)) {
      // §9.1 item 9(d): a squatter fails here, and NEITHER `proof_c` NOR text is sent.
      this.failHandshake(connection, 'proof_failed', 'server proof did not verify');
      return;
    }

    connection.nonceS = flight.value.nonce_s;
    connection.phase = 'awaiting_health';

    let proofC: string;
    try {
      proofC = computeProof(token, PROOF_DOMAIN_CLIENT, connection.nonceC, flight.value.nonce_s);
    } catch {
      this.failHandshake(connection, 'proof_failed', 'client proof could not be computed');
      return;
    }

    void connection.channel
      .sendRequest(encodeHandshakeClientProof(
        proofC,
        this.deps.pid ?? process.pid,
        this.deps.startTime ?? '0',
      ))
      .catch(() => { this.failHandshake(connection, 'unreachable', 'flight 3 write failed'); });
  }

  /**
   * Flight 4 — the send gates of §4.4, applied before any text can be written.
   *
   * *"A client sends text only after both proofs verify, `state` is `ready`,
   * `protocolVersion` matches, and `executionProfile` is exact-equal."* `buildIdentity` is
   * recorded and is **not** a gate (§9.1 item 3's positive assertion).
   */
  private onHealth(connection: LiveConnection, json: string): void {
    const parsed = parseHealthObject(json);
    if (!parsed.ok) { this.failHandshake(connection, 'proof_failed', 'malformed health'); return; }
    const health = parsed.value;

    this.observedBuildIdentity = health.buildIdentity;
    connection.health = health;
    this.pendingToken = null;

    if (health.protocolVersion !== PROTOCOL_VERSION) {
      this.settle(connection, { status: 'proof_failed', detail: 'protocolVersion mismatch' });
      this.emitOnce('refused_profile');
      this.drop(connection, 'lost');
      return;
    }

    if (health.state !== 'ready' || health.executionProfile === null) {
      // Proven and reachable but not serving. §4.11.4: a mutually proven responsive endpoint
      // is NOT repair-eligible, so this is `not_ready`, never `proof_failed`.
      this.settle(connection, { status: 'not_ready', health });
      this.drop(connection, 'lost');
      return;
    }

    if (!comparedCoresEqual(health.executionProfile, this.config.expectedProfile)) {
      this.settle(connection, { status: 'not_ready', health });
      this.emitOnce('refused_profile');
      this.drop(connection, 'lost');
      return;
    }

    connection.validatedGeneration = health.workerGeneration;
    connection.phase = 'ready';
    this.settle(connection, { status: 'healthy', health });
  }

  /* ----------------------------------------------------------------------- */
  /* Responses                                                                */
  /* ----------------------------------------------------------------------- */

  private onResponse(connection: LiveConnection, json: string, payload?: Uint8Array): void {
    const parsed = parseResponseHeader(json);
    if (!parsed.ok) { this.drop(connection, 'lost'); return; }
    const header = parsed.value;

    // §4.6: `workerGeneration` is echoed in EVERY response header so a client can detect
    // that the worker was replaced **mid-connection**. *"A client that observes a generation
    // it has not validated stops sending text and re-runs the health handshake."*
    if (header.workerGeneration !== connection.validatedGeneration) {
      this.drop(connection, 'lost');
      return;
    }

    const waiter = connection.waiters.get(header.requestId);
    if (waiter === undefined) {
      // A late result for a retired id. §4.7: discarded, because the id is retired for the
      // lifetime of the connection and cannot misassociate with a newer request (§4.5).
      return;
    }
    connection.waiters.delete(header.requestId);
    if (waiter.timer !== null) clearTimeout(waiter.timer);

    if (header.status === 'error') { waiter.resolve({ kind: 'error', reason: header.reason }); return; }

    if (payload === undefined) { waiter.resolve({ kind: 'error', reason: 'invalid_request' }); return; }
    const vectors = decodeVectorPayload(payload, header.itemCount, header.dimensions);
    if (!vectors.ok) { waiter.resolve({ kind: 'error', reason: 'invalid_request' }); return; }

    // §4.6: *"Before accepting vectors the client validates count, dimensions, componentwise
    // finiteness, and L2 norm within tolerance."* `decodeVectorPayload` covers count,
    // dimensions and the bounds-checked alignment-safe read; it says nothing about the
    // VALUES, so until now a worker returning 768 NaNs produced a fully "successful" call.
    // That is the silent-corruption shape this whole proposal is measured against — the
    // acceptance bar is bitwise equality, and NaN compares equal to nothing including itself.
    //
    // Checked against the profile THIS CLIENT REQUIRES, not the peer's claim about itself: a
    // peer that lied about `normalize` would otherwise select the weaker check for its own
    // output. The handshake has already established the two are exact-equal (`onHealth`), so
    // reading it from `expectedProfile` costs nothing and removes the peer from the decision.
    //
    // Request-level, not connection-fatal, and deliberately so: §4.6 reserves connection
    // death for a frame that cannot be completed mid-stream, and dropping the connection here
    // would fail every co-tenant's in-flight request over one bad payload. This mirrors the
    // count-disagreement handling in `embed()`.
    const violation = vectorContractViolation(vectors.value, this.config.expectedProfile);
    if (violation !== null) { waiter.resolve({ kind: 'error', reason: 'invalid_request' }); return; }

    waiter.resolve({ kind: 'ok', vectors: vectors.value });
  }

  private async exchange(
    connection: LiveConnection,
    requestId: string,
    json: string,
    budgetMs: number,
  ): Promise<ResponseArrival> {
    const arrival = new Promise<ResponseArrival>((resolve) => {
      const timer = setTimeout(() => {
        connection.waiters.delete(requestId);
        // §4.7: on expiry the client returns null and emits its typed event. **It does not
        // cancel** — a native ONNX dispatch is not cancellable and a timer claiming to
        // cancel one is the fiction DD-20 rejects.
        resolve({ kind: 'error', reason: 'timeout' });
      }, budgetMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      connection.waiters.set(requestId, { resolve, timer });
    });

    try {
      await connection.channel.sendRequest(json);
    } catch {
      connection.waiters.delete(requestId);
      this.drop(connection, 'lost');
      return { kind: 'lost' };
    }
    return arrival;
  }

  /* ----------------------------------------------------------------------- */
  /* Helpers                                                                  */
  /* ----------------------------------------------------------------------- */

  /** §4.5: never reused for the lifetime of the connection. A monotonic counter cannot
   *  recycle, and the `has` check makes that structural rather than assumed. */
  private freshRequestId(connection: LiveConnection): string | null {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      this.requestCounter += 1;
      const id = `c${this.requestCounter}`;
      if (!connection.seenRequestIds.has(id)) { connection.seenRequestIds.add(id); return id; }
    }
    return null;
  }

  /** §4.7's caller timeout table, preserved EXACTLY. Rev 24 collapsed the scalar and batch
   *  rules and yielded 2,500 ms at N=1 where current code uses 2,000 ms. */
  private timeoutFor(kind: RequestKind, itemCount: number): number {
    if (kind === 'query') return EMBEDDING_QUERY_TIMEOUT_MS;
    if (kind === 'document') return EMBEDDING_DOCUMENT_TIMEOUT_MS;
    return batchTimeoutMs(itemCount);
  }

  private settle(connection: LiveConnection, outcome: ProbeOutcome): void {
    const settle = connection.settleHandshake;
    connection.settleHandshake = null;
    this.pendingToken = null;
    settle?.(outcome);
  }

  /**
   * Both branches are written out rather than cast from `{ status, detail }`.
   *
   * A cast here would typecheck any future member added to {@link ProbeOutcome} whose shape
   * happens not to carry `detail` — silently producing a malformed outcome. Enumerating the
   * two members keeps the compiler checking the thing worth checking.
   */
  private failHandshake(connection: LiveConnection, status: 'unreachable' | 'proof_failed', detail: string): void {
    if (connection.phase === 'closed') return;
    this.settle(
      connection,
      status === 'unreachable' ? { status: 'unreachable', detail } : { status: 'proof_failed', detail },
    );
    this.drop(connection, 'lost');
  }

  private drop(connection: LiveConnection, arrival: 'lost'): void {
    if (connection.phase === 'closed') return;
    connection.phase = 'closed';
    for (const [, waiter] of connection.waiters) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve({ kind: arrival });
    }
    connection.waiters.clear();
    this.pendingToken = null;
    if (this.connection === connection) this.connection = null;
    try { connection.socket.destroy(); } catch { /* already gone */ }
  }

  /**
   * Exactly one typed event per non-`ok` outcome (§9.1 item 20) — **per CALL**, latched.
   *
   * The name always claimed this; the implementation did not enforce it, and a test written
   * against item 20 found the gap. A profile mismatch emitted **twice**: `refused_profile`
   * from {@link BrokerClient.onHealth}, then `unavailable` from
   * {@link BrokerClient.ensureConnected}'s `not_ready` branch, because a refused profile
   * settles the probe as `not_ready` on its way out. Item 20 is exact — *"every non-`ok`
   * outcome … emits **exactly one** typed broker-private availability event"* — so two is a
   * contract violation, not a cosmetic duplicate.
   *
   * The latch keeps the **first** reason, which is always the more specific one: the
   * handshake knows *why* it refused, while the caller-facing path only knows that no
   * connection was usable. Collapsing to the later, vaguer reason would have satisfied the
   * count while losing the distinction item 20 names as its own condition.
   */
  private emitOnce(reason: AvailabilityReason): void {
    if (this.emittedThisCall) return;
    this.emittedThisCall = true;
    this.deps.availability.emit(reason);
  }

  /** Reset at the top of every {@link BrokerClient.embed}; see {@link BrokerClient.emitOnce}. */
  private emittedThisCall = false;
}
