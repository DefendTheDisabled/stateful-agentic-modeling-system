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
 * §4.3: *"A client never caches `T` across attempts or idle gaps."* This module reaches `T`
 * only inside the callback `discovery.withGenerationPair` runs, which zeroes the bytes in a
 * `finally` — so there is no value for this class to retain even by accident. The one place
 * it is held at all is `LiveConnection.pendingToken`, for the duration of **that
 * connection's** handshake, cleared when the handshake settles and again when the connection
 * drops; it is not a client field and cannot outlive the attempt that fetched it. (Through
 * pass 16A it *was* a client field, `pendingToken`, which this comment already claimed it was
 * not — a claim the code did not have. Two overlapping handshakes shared one slot.)
 * Expressed as a comment the rule decays; expressed as a scope it does not.
 *
 * ## Client purity (§9.1 item 21)
 *
 * *"the client path — `client.ts`, `provider.ts`, `execution-profile.ts`, `availability.ts`
 * and transitive imports — loads no `write/embedding.ts`, Transformers, ORT, or model code
 * and acquires no realm guard."* Nothing here names a model module. The CP-062 timeout
 * constants come from `src/constants.ts`, the SAMS-wide constants module — **not** from
 * `write/embedding.ts`, which would put the model stack in this closure.
 *
 * **The auto-start path names `./election.js` and `./adapter-win32.js`, and both are reached
 * only through a string-literal DYNAMIC import inside {@link BrokerClient.runElection}.** An
 * ordinary connect therefore loads no FFI at all: `adapter-win32.ts` reaches `ffi-win32.ts`,
 * which `dlopen`s kernel32 at module scope, so a static import would put that `dlopen` in
 * every process that merely constructs a client — and would throw at import time on a
 * non-Windows host. `supervisor-main.ts` uses exactly this pattern for the same reason.
 *
 * The item-21 assertion is correspondingly two-sided (`embedding-broker-supervisor-purity`):
 * the client's **static** closure must not reach the custody binding, and its **dynamic**
 * closure must — a positive assertion, because a walker that silently stopped following
 * `ImportKeyword` calls would otherwise make the first half pass vacuously.
 *
 * ## §4.3 auto-start — composition element (e)
 *
 * §4.3: *"If discovery/connect fails, the client asks the adapter to elect/start a supervisor
 * and follows §4.7's bounded policy."* Through pass 9 no code did this: `ensureConnected`
 * emitted `unreachable` on `no_supervisor` and returned null, so nothing in production ever
 * started a supervisor (evidence §24.8). Rev 37 enumerated four composition elements and this
 * link was not among them; the Principal authorized it as the fifth for Rev 38.
 *
 * The scope is exact and deliberately narrow — **`no_supervisor` only**. `discovery.ts`'s own
 * comment on `endpoint_unreachable` reads *"Auto-start is the §4.3 answer"*, which is a wider
 * reading of the same sentence; it is recorded for the CP rather than acted on here, because
 * electing over a live-but-unreachable endpoint is §4.11.3's repair path (monitor, under the
 * lock, after a stable re-probe) and not a client's decision to make.
 *
 * ## All-or-none is DD-18, and it is the caller's entire contract
 *
 * Every failure path returns a **same-length all-null array**. §4.6: *"Success carries every
 * vector in input order; any failure carries none, and the client synthesizes a same-length
 * all-null array for its existing callers. There is no partial status and no null bitmap."*
 */

import type { AvailabilityReason, AvailabilitySeam } from './availability.js';
import {
  BACKGROUND_CLIENT_WAIT_MS,
  PROFILE_BATCH_COST,
  STUCK_DRAINING_AFTER_MS,
  backgroundBudgetMs,
  foregroundBudgetMs,
} from './constants.js';
import { discover, type DiscoveryResult, type ProbeOutcome } from './discovery.js';
import {
  comparedCoresEqual,
  formatProfileBinding,
  type ComparedCore,
  type ExecutionProvider,
} from './execution-profile.js';
import type { AclVerifier, FailureBoundConfig } from './failure-record.js';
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

/* ------------------------------------------------------------------------- */
/* §4.3 auto-start — composition element (e)                                  */
/* ------------------------------------------------------------------------- */

/**
 * What one auto-start attempt produced, in the vocabulary the **client** acts on.
 *
 * Deliberately coarser than `ElectionOutcome`, and deliberately declared here rather than
 * imported: an `import type` from `./election.js` is erased at runtime but is **still an edge
 * the purity walker traverses** (evidence §23.4), so it would put `election.ts`, and with it
 * `supervisor.ts`, `launch.ts` and `worker-host.ts`, into the client's *static* closure. The
 * custody binding would stay out — `election.ts` does not name it — but item 21's client arm
 * would then assert purity over most of the broker, which is a weaker claim wearing the same
 * name. {@link BrokerClient.runElection} maps the full outcome onto this at the boundary.
 */
export type AutoStartOutcome =
  /** A generation was issued and the supervisor process was handed off. */
  | { readonly status: 'started'; readonly endpoint: string }
  /** Another instance holds the election lock. §4.3: wait bounded, then spend the retry. */
  | { readonly status: 'lost_race' }
  /**
   * §4.11.5's cross-generation bound, §4.11.6's GPU posture, a fail-closed record, or an
   * unanswerable liveness verdict.
   *
   * `records_unusable` and `liveness_unanswerable` degrade identically — all-null plus one
   * typed event — and are kept apart anyway, because their remedies are opposite: the first
   * is sticky and needs a destructive operator act, the second clears itself on retry.
   */
  | {
    readonly status: 'blocked';
    readonly reason: 'election_bound' | 'gpu_posture' | 'records_unusable' | 'liveness_unanswerable';
  }
  /** The spawn was attempted and failed, or the platform composition could not be loaded. */
  | { readonly status: 'failed'; readonly detail: string };

/**
 * `MonitorStep`'s vocabulary, restated structurally rather than imported.
 *
 * **The same constraint that forced {@link ElectionOutcomeLike}, for the same measured
 * reason.** An `import type` from `./monitor.js` is erased at runtime but is *still an edge
 * the purity walker traverses* (evidence §23.4) — and `monitor.ts` imports `election.ts`,
 * which reaches `supervisor.ts`, `launch.ts` and `worker-host.ts`. One type-only import would
 * therefore put most of the broker into the client's **static** closure, which
 * `embedding-broker-supervisor-purity.test.ts` asserts against by name.
 *
 * The duplication is guarded, not merely noted: {@link BrokerClient.runRepair} passes the
 * genuine `MonitorStep` — in scope there through the dynamic import — into a sink typed by
 * this union, so `tsc` checks assignability at that call site. A step added to `monitor.ts`
 * fails to compile here rather than silently widening a trace nothing validates.
 */
type MonitorStep =
  | 'repair_triage_passed'
  | 'repair_lock_held'
  | 'repair_probe_failed_first'
  | 'repair_probe_failed_second'
  | 'repair_pair_rotated'
  | 'repair_liveness_unanswerable'
  | 'repair_tree_terminated'
  | 'repair_death_unverified'
  | 'repair_successor_elected';

/**
 * What one DD-10 repair episode produced, in the vocabulary the **client** acts on.
 *
 * Coarser than `MonitorOutcome` for the reason {@link AutoStartOutcome} is coarser than
 * `ElectionOutcome`: the client's only decision is whether a supervisor is now coming up.
 */
export type RepairOutcome =
  /** A successor was elected under the repair lease. Re-discover and wait for it. */
  | { readonly status: 'repaired' }
  /** Refused, released, or incomplete. Nothing was started; this call degrades. */
  | { readonly status: 'not_repaired'; readonly reason: string };

/** The request {@link BrokerClient} hands the election. See {@link BrokerClientDependencies.electOverride}. */
export interface AutoStartRequest {
  readonly runtimeDirectory: string;
  readonly executionProvider: ExecutionProvider;
  readonly userAuthorizedGpu?: boolean;
  readonly lockWaitMs: number;
}

export type ElectFn = (request: AutoStartRequest) => Promise<AutoStartOutcome>;

/**
 * `ElectionOutcome`'s shape, restated structurally rather than imported.
 *
 * Importing the real union would put `election.ts` — and with it `supervisor.ts`, `launch.ts`
 * and `worker-host.ts` — into the client's **static** closure, which
 * `embedding-broker-supervisor-purity.test.ts` asserts against by name. An `import type` does
 * not help: it is erased at runtime but is still an edge the purity walker traverses
 * (evidence §23.4).
 *
 * **The duplication is real, and it is guarded rather than merely noted.**
 * {@link BrokerClient.runElection} passes the genuine `ElectionOutcome` — in scope there,
 * through the dynamic import — into {@link mapElectionOutcome}, so `tsc` checks assignability
 * at that call site. A seventh member added to `election.ts` fails to compile here rather than
 * falling silently into a mapping that no longer covers it.
 */
type ElectionOutcomeLike =
  | { readonly status: 'elected'; readonly endpoint: string }
  | { readonly status: 'lost_race' }
  | { readonly status: 'blocked' }
  | { readonly status: 'gpu_blocked' }
  | { readonly status: 'records_unusable' }
  | { readonly status: 'liveness_unanswerable' }
  | { readonly status: 'spawn_failed'; readonly detail: string };

/**
 * `ElectionOutcome` → {@link AutoStartOutcome}, pure and total.
 *
 * **Extracted because a mutation pass proved it untestable where it was.** It began as a
 * `switch` inside {@link BrokerClient.runElection}, *below* the `electOverride` early return —
 * so every in-process arm bypassed it, and a mutation reporting `lost_race` as a failure
 * SURVIVED a green 14-arm run. The seam's own documentation claimed a bounded scope; the
 * boundary was real and one line wider than stated.
 *
 * This is the move pass 9 made for the supervisor entrypoint: what is decidable without a
 * platform becomes a pure function, so each branch is drivable directly instead of only
 * through a path that needs FFI to reach.
 *
 * The collapses are deliberate, and each preserves its reason. `blocked` and `gpu_blocked`
 * both become `blocked`, with the reason kept so §4.11.6's refusal stays distinguishable in
 * the availability record; `records_unusable` joins them because §4.11.5 fails closed and a
 * client must not read a corrupt record as a channel fault it could retry.
 *
 * `liveness_unanswerable` maps to `blocked` **with its own reason** rather than folding into
 * `records_unusable`. The degradation is identical — neither is serveable — but the remedies
 * are opposite: a corrupt `generations` record is sticky and clearing it is a destructive
 * operator act, while an unanswerable liveness verdict is transient and the next attempt may
 * simply get an answer. Collapsing them told an operator to clear records that were not
 * corrupt, on a false diagnosis, for a condition that would have healed on retry.
 */
export function mapElectionOutcome(outcome: ElectionOutcomeLike): AutoStartOutcome {
  switch (outcome.status) {
    case 'elected': return { status: 'started', endpoint: outcome.endpoint };
    case 'lost_race': return { status: 'lost_race' };
    case 'blocked': return { status: 'blocked', reason: 'election_bound' };
    case 'gpu_blocked': return { status: 'blocked', reason: 'gpu_posture' };
    case 'records_unusable': return { status: 'blocked', reason: 'records_unusable' };
    case 'liveness_unanswerable': return { status: 'blocked', reason: 'liveness_unanswerable' };
    // `spawn_failed` is named rather than left to `default`: a `default` reading `detail` off
    // the outcome would typecheck against a future member that carries none, which is exactly
    // the drift this function exists to make visible (see `failHandshake`).
    case 'spawn_failed': return { status: 'failed', detail: outcome.detail };
  }
}

/**
 * Everything the production election composition needs that this client does not already
 * hold — **plain data only**, so that constructing a client never touches the platform.
 *
 * Absent from {@link BrokerClientDependencies} means this client never elects, which is the
 * pre-Rev-38 behaviour and remains correct for a client that is not the auto-start owner
 * (`monitor.ts`'s repair path elects under its own lock, and must not race this one).
 */
export interface AutoStartConfig {
  /** Absolute path of `supervisor-main.ts` (§7.2a composition (a)). */
  readonly supervisorEntry: string;
  /** Absolute path of `worker.ts`, which the supervisor's `WorkerHost` spawns. */
  readonly workerEntry: string;
  /** The explicit model-cache/artifact root required by §4.8 step 4. */
  readonly cacheRoot: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
  /** §7.2a: `process.execPath` is not assumed correct under `bun x bun@1.3.14`. */
  readonly interpreterPath?: string;
  /** The profile the elected supervisor would run. Stage A is `cpu` (§9.1 item 1). */
  readonly executionProvider: ExecutionProvider;
  /**
   * §4.11.6's escape — *"does not spawn a GPU-profile worker **without explicit user or
   * operator action**."* Passed through unmodified; the gate itself is `elect`'s, evaluated
   * against the durable `gpuPosture` record so the knowledge survives the supervisor that
   * observed the loss. Absent means blocked, exactly as an unreadable posture does.
   */
  readonly userAuthorizedGpu?: boolean;
  /** §4.3: how long a losing client waits for the lock before giving up this attempt. */
  readonly lockWaitMs: number;
  /** §4.7: the bound on *"waiting bounded for a starting supervisor to accept."* */
  readonly startWaitMs: number;
  /** How often that wait re-probes. Defaults to {@link DEFAULT_START_POLL_MS}. */
  readonly startPollMs?: number;
  /** §4.11.5's windowed bound, threaded to `elect` unchanged. */
  readonly failureBound: FailureBoundConfig;
  /**
   * §4.10/DD-10 — how long an unbroken `draining` on one generation must persist before this
   * client treats it as stuck. Defaults to {@link STUCK_DRAINING_AFTER_MS}.
   *
   * Exposed so an arm can cross the boundary deliberately rather than by sleeping past a
   * production constant derived from a 60-second death-verification bound.
   */
  readonly stuckDrainingAfterMs?: number;
  /**
   * §4.10/DD-10 — bound on verified tree death during a client-initiated repair. Defaults to
   * {@link CLIENT_REPAIR_DEATH_VERIFICATION_MS}.
   *
   * Deliberately shorter than the custody default: this runs on a caller's request path. An
   * unverified death still starts no successor (§4.11.3), so the shorter bound trades a repair
   * that may retry next request against one that never returns.
   */
  readonly repairDeathVerificationMs?: number;
}

/**
 * §4.10/DD-10 — the death-verification bound a CLIENT repair uses.
 *
 * The custody default is 60 s because it governs a supervisor burying its own worker, where
 * nothing is waiting on a request. A client repair sits under `embed()`, so it is bounded to
 * the same 5,000 ms §6 freeze row 14 already pins for `lockWaitMs` — *"a waiting-cost bound,
 * not a singleton correctness mechanism."* Failing to verify within it is not a correctness
 * hazard: `repair_incomplete` starts no successor, and the next request tries again.
 */
export const CLIENT_REPAIR_DEATH_VERIFICATION_MS = 5_000;

/** Poll interval for §4.7's bounded start wait. Short relative to a supervisor's cold start. */
export const DEFAULT_START_POLL_MS = 50;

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
  /** §4.3 composition element (e). Absent = this client never elects. */
  readonly autoStart?: AutoStartConfig;
  /**
   * **TEST SEAM ONLY** — replaces the dynamic-import election composition.
   *
   * It sits on `deps` rather than on {@link AutoStartConfig} because config is data an
   * installation supplies and deps are the things a test substitutes; putting an injectable
   * in the config would make every production wiring site carry a field it must leave unset.
   *
   * What it can and cannot establish is exactly bounded: it proves this client's *own*
   * behaviour — that election happens at most once per connect, that the request is passed
   * through unmodified, that a refusal is not retried, and that the bounded wait runs. It
   * establishes **nothing** about `elect`'s gates, which are proven against the real function
   * in `embedding-broker-lifecycle.test.ts` and, for the auto-start path specifically, by the
   * real-process posture arm. Reading a green override arm as covering §4.11.6 would be the
   * composite-from-parts overclaim §4.2a records Revs 26/27 making.
   */
  readonly electOverride?: ElectFn;
  /**
   * **TEST SEAM ONLY** — replaces the dynamic-import DD-10 repair composition.
   *
   * ## Its absence is load-bearing, and a regression is what established that
   *
   * `runRepair` composes the platform through its **own** dynamic imports, separate from
   * `electOverride`'s. When repair was first wired, an arm that had stubbed the election and
   * published a warm `R` with a dead endpoint went from 2 connection attempts to **40**: the
   * client walked past the election seam and reached the real FFI backend, real lock and real
   * liveness probes through the repair door instead.
   *
   * So the rule is explicit rather than emergent: **a client given `electOverride` is
   * declaring that it has no platform**, and repair honours that declaration. Supplying
   * `electOverride` without this disables repair rather than silently composing the real
   * backend — a harness that stubbed one composition never meant to spawn real supervisors
   * through the other. An arm that wants to drive repair supplies this seam and says so.
   */
  readonly repairOverride?: RepairFn;
}

/** What {@link BrokerClientDependencies.repairOverride} replaces. */
export type RepairFn = (trigger: DiscoveryResult) => Promise<RepairOutcome>;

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

/**
 * One `embed()` invocation's event budget (§9.1 item 20).
 *
 * Created per call and never shared. Through pass 16A the latch was a single instance field
 * (`emittedThisCall`) reset at the top of `embed()` — and `provider.ts:235-241` deliberately
 * shares **one** `BrokerClient` between the foreground and background façades, so two
 * concurrent calls reset and then read each other's latch. A valid interleaving suppresses a
 * required event: A and B both reset it to false, A fails and sets it true, B fails and emits
 * nothing. *"Exactly one typed event per non-`ok` outcome"* became *"at most one per client,
 * whoever arrives first."* Every availability arm was sequential, so 21/0 could not see it.
 */
export interface CallEvents { emitted: boolean; }

/**
 * A fresh event budget for one caller-visible call.
 *
 * Exported because §9.1 item 20 counts per *caller* call, and above `BrokerClient` one caller
 * call is not always one wire request: `provider.ts`'s >128 partition path issues ⌈n/128⌉
 * `embed()` calls for a single `embedDocumentBatch`, and a wholly failing batch would
 * otherwise emit ⌈n/128⌉ events (F-9). Passing one budget across the chunks makes the
 * partition invisible to the contract — which is the point of partitioning at all.
 */
export function newCallEvents(): CallEvents { return { emitted: false }; }

/**
 * What one **establishment** records on behalf of the calls awaiting it.
 *
 * The other half of the same decomposition: **the connection records its reason; the call
 * emits it.** {@link BrokerClient.onHealth} is the callback that knows *why* a peer was
 * refused, and it runs from the channel's event handlers, which have no call context at all —
 * which is precisely why the latch became an instance field in the first place. It now writes
 * here instead, and each awaiting call emits from its own {@link CallEvents}.
 *
 * Scope is per *establishment*, not per probe, because that is the scope the old latch
 * actually had: `discover` may probe twice, and {@link BrokerClient.awaitStartedSupervisor}
 * may re-discover many times, and the first — most specific — reason has to survive all of
 * them. Hence first-write-wins in {@link recordReason}.
 */
interface Attempt {
  /** The reason a connection-level callback refused, or null if none did. First write wins. */
  reason: AvailabilityReason | null;
  /**
   * The connection {@link BrokerClient.probe} most recently published.
   *
   * Handed back rather than read off `this.connection`, because under concurrency those are
   * not the same object: {@link BrokerClient.probeForLiveness} must release **what it
   * opened**, and reading the current connection releases whatever anything else has since
   * published — destroying a live connection while returning a correct answer, which is the
   * shape no assertion catches.
   */
  opened: LiveConnection | null;
}

/** First write wins: the handshake knows why it refused; the caller-facing mapping does not. */
function recordReason(attempt: Attempt, reason: AvailabilityReason): void {
  if (attempt.reason === null) attempt.reason = reason;
}

/**
 * The result of one connection establishment, shared by every call awaiting it.
 *
 * A discriminated union rather than `{ connection, reason }` so the compiler, not a comment,
 * carries the invariant that a refusal always names a reason.
 */
type Establishment =
  | { readonly status: 'connected'; readonly connection: LiveConnection }
  | { readonly status: 'refused'; readonly reason: AvailabilityReason };

/**
 * The in-flight establishment.
 *
 * A mutable holder rather than a bare promise field so the completion handler can compare
 * identity — *"clear the slot only if it is still mine"* — without referring to a `const` from
 * inside its own initializer.
 */
interface EstablishmentSlot { promise: Promise<Establishment>; }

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
  /**
   * `T` for **this connection's** in-flight handshake only, cleared the moment that handshake
   * settles and again when the connection drops.
   *
   * On the client instance (where it lived through pass 16A) two overlapping probes share one
   * slot: the second's token overwrites the first's, and the first's `settle` clears the
   * second's — so a legitimate server's flight 2 meets a handler holding no token, or the
   * wrong one, and is refused. Scoping it to the connection that is using it removes the
   * shared slot rather than sequencing access to it.
   */
  pendingToken: Uint8Array | null;
  /** The establishment that opened this connection, and where its callbacks record. */
  readonly attempt: Attempt;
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
   * The single in-flight connection establishment, shared by every concurrent caller.
   *
   * Through pass 16A each non-ready call ran its own `discoverOnce`, so two concurrent calls
   * opened two sockets, ran two handshakes, and assigned over `this.connection` — one of the
   * two connections leaking silently while both callers were served correctly. Serialising
   * would have been the cheaper fix and is the wrong one: the second caller would wait a full
   * handshake to be told what the first already learned. Sharing one promise gives both the
   * same answer at the same time, which is also what makes a `refused_profile` observed once
   * legitimately belong to **every** caller awaiting it — each emitting its own event from its
   * own {@link CallEvents}.
   */
  private establishment: EstablishmentSlot | null = null;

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

  /**
   * §4.10/DD-10 — when this client first saw the CURRENT generation reporting `draining`.
   *
   * **Per generation, and reset the moment the observation breaks.** `draining` is legitimate
   * in two situations (a custody-deadline termination, and idle retirement), and what
   * separates those from a stuck supervisor is only that they *end*. So a run of observations
   * is what accumulates, never a total: any `ready`, any successful connect, any different
   * generation, and the clock starts over. Without the reset a client that saw one `draining`
   * an hour ago, then hours of healthy service, would arrive at its next `draining` already
   * past the bound and repair a supervisor that had done nothing wrong.
   *
   * `generation` is the peer's `workerGeneration`, so a successor cannot inherit its
   * predecessor's elapsed time — the case §4.11.5 guards in its own vocabulary as a late
   * generation acting on a live one's records.
   */
  private drainingSince: { generation: string | null; firstSeenMs: number } | null = null;

  /**
   * The content-free step trace of the most recent repair episode (§13.1a(J)).
   *
   * Held in memory and exposed for arms rather than written to `R/diagnostics`, and that is a
   * correctness constraint rather than a convenience: §4.11.5 gives that record **one active
   * writer** — the elector under the lease, then the matching supervisor — and a client
   * mid-repair is neither. A client appending to it would be exactly the multi-writer race the
   * single-writer rule exists to prevent. The successor's record is written the ordinary way,
   * by `elect()` at step 3½.
   */
  private repairTrace: MonitorStep[] = [];

  constructor(config: BrokerClientConfig, deps: BrokerClientDependencies) {
    this.config = config;
    this.deps = deps;

    // **A client that cannot compute a batch budget refuses to exist.**
    //
    // B5 makes the batch timeout profile-dependent and `batchTimeoutMs` throws for a binding
    // with no measured per-item cost — deliberately, because defaulting to the CPU number for
    // an unmeasured GPU profile would assert a cost nobody measured, in the direction that
    // looks safe (fp16 is faster) while being fabricated.
    //
    // The check belongs HERE rather than in `timeoutFor`, and the difference is the failure
    // mode. Throwing on the request path would put an exception where this file's contract
    // says a null belongs: §4.6 collapses client handling to *"any status other than `ok`
    // yields all-null"*, and an exception escaping into `write/pipeline.ts` is a different and
    // worse failure than the all-null every caller already handles. A misconfigured profile is
    // not a request outcome — it is a wiring mistake, and it should fail at the boundary where
    // the wiring happened, loudly, once.
    const binding = formatProfileBinding(config.expectedProfile);
    if (!PROFILE_BATCH_COST.has(binding)) {
      throw new RangeError(
        `BrokerClient cannot compute a batch budget for execution profile binding ${binding}: `
        + 'no measured per-item cost. Measure it (B5) before wiring a client to this profile.');
    }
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
   *
   * `call` defaults to a fresh budget, so an ordinary caller gets exactly one event per call
   * and needs to know nothing about this parameter. A caller that decomposes **one** of its
   * own calls into several `embed()` calls — `provider.ts`'s >128 partition — passes one
   * budget across them, so item 20 is counted at the boundary the caller actually sees.
   */
  async embed(
    request: EmbedRequest,
    call: CallEvents = newCallEvents(),
  ): Promise<(Float32Array | null)[]> {
    const allNull = (): (Float32Array | null)[] => request.texts.map(() => null);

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
      this.emitOnce(call, 'invalid_request');
      return allNull();
    }

    const connection = await this.ensureConnected(call);
    if (connection === null) return allNull();

    // §4.5: truncate to 2,048 UTF-16 code units with the incumbent's `substring` rule, THEN
    // sanitize to code-point boundaries. The order matters: truncating can split a surrogate
    // pair, and sanitizing afterwards is what repairs it. Sanitizing first would let the
    // truncation re-split what had just been made well-formed.
    const texts = request.texts.map(
      (t) => sanitizeToCodePointBoundaries(t.substring(0, MAX_TEXT_CHARS)),
    );

    const requestId = this.freshRequestId(connection);
    if (requestId === null) { this.emitOnce(call, 'invalid_request'); return allNull(); }

    const { wireBudgetMs, localWaitMs } = this.timeoutFor(
      request.kind, texts.length, request.serviceClass,
    );

    let json: string;
    try {
      json = encodeEmbeddingRequest({
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        executionProfile: this.config.expectedProfile,
        kind: request.kind,
        serviceClass: request.serviceClass,
        remainingBudgetMs: wireBudgetMs,
        texts,
      });
    } catch {
      this.emitOnce(call, 'invalid_request');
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
      this.emitOnce(call, 'invalid_request');
      return allNull();
    }

    const arrival = await this.exchange(connection, requestId, json, localWaitMs);

    if (arrival.kind === 'ok') {
      if (arrival.vectors.length !== request.texts.length) {
        // A count disagreement is a broken peer, not a partial result. DD-18 admits no
        // partial shape, so this is all-null like any other failure.
        this.emitOnce(call, 'invalid_request');
        return allNull();
      }
      return [...arrival.vectors];
    }

    this.emitOnce(call, arrival.kind === 'error' ? arrival.reason : 'unreachable');
    return allNull();
  }

  /* ----------------------------------------------------------------------- */
  /* Connection, discovery and the §4.4 prover                                */
  /* ----------------------------------------------------------------------- */

  /**
   * The connection this call will use, or null — with **this call's** event emitted on the
   * null path.
   *
   * Two responsibilities that used to be one, and separating them is the whole of D-3. The
   * *establishment* is shared: at most one runs at a time, concurrent callers await the same
   * promise, and the reason a connection-level callback recorded belongs to all of them. The
   * *emission* is per call: each caller emits it once, from its own {@link CallEvents}.
   */
  private async ensureConnected(call: CallEvents): Promise<LiveConnection | null> {
    const live = this.connection;
    if (live !== null && live.phase === 'ready') return live;

    const established = await this.establishConnection();
    if (established.status === 'connected') return established.connection;

    this.emitOnce(call, established.reason);
    return null;
  }

  /**
   * §4.3's connect path, at most one at a time.
   *
   * The slot is cleared in `finally` and only if it is still this establishment's, so a call
   * that begins after this one settles starts a fresh attempt rather than re-reading a stale
   * answer — §4.3's *"reads `R/endpoint` and `R/token` together immediately before each
   * connection attempt"* forbids reusing a completed one.
   */
  private establishConnection(): Promise<Establishment> {
    const existing = this.establishment;
    if (existing !== null) return existing.promise;

    // The holder is assigned before the promise so the `finally` can compare identity; the
    // sentinel is overwritten on the very next statement, and nothing can observe it because
    // `establishOnce` is not awaited until after the assignment.
    const slot: EstablishmentSlot = { promise: undefined as unknown as Promise<Establishment> };
    slot.promise = this.establishOnce().finally(() => {
      if (this.establishment === slot) this.establishment = null;
    });
    this.establishment = slot;
    return slot.promise;
  }

  /** One establishment: discover, optionally elect and wait, and report what happened. */
  private async establishOnce(): Promise<Establishment> {
    // One record per establishment — the scope the old client-global latch actually had.
    const attempt: Attempt = { reason: null, opened: null };

    /** The recorded reason wins: the handshake knows *why*, the mapping only knows *that*. */
    const refused = (fallback: AvailabilityReason): Establishment =>
      ({ status: 'refused', reason: attempt.reason ?? fallback });

    let result = await this.discoverOnce(attempt);

    // §4.3's auto-start, composition element (e). ONE election per establishment.
    //
    // **"Exactly once" is expressed as straight-line code, not as a counter.** §4.7 freezes
    // the budget as *"one call performs at most one reconnect in total"* — per call, not per
    // client — and there is no loop back to this branch, so a second `no_supervisor` after the
    // election falls through to the refusal below. A guard variable was written and removed:
    // with no loop it could never be false, which is an assertion whose passing is not
    // evidence of the property it names. The counting election seam in the test is what makes
    // the property observable, because a functional arm passes either way — the call fails
    // whether it elected once or twice.
    const autoStart = this.deps.autoStart;

    if (autoStart !== undefined && this.shouldAutoStart(result)) {
      const started = await this.runElection(autoStart);

      if (started.status === 'blocked') {
        // The broker is deliberately not serving: §4.11.5's bound, §4.11.6's posture, or a
        // fail-closed record. `unavailable` rather than `unreachable`, on the same distinction
        // the `not_ready` branch below draws — nothing is wrong with the channel, and a
        // caller that retried on `unreachable` would be retrying a refusal.
        return refused('unavailable');
      }
      if (started.status === 'failed') return refused('unreachable');

      // `started` and `lost_race` both mean *a supervisor is coming up* — ours, or the one the
      // lock holder is starting. §4.3 is explicit that *"losing clients wait bounded before
      // spending their retry"*, so both take the same bounded wait.
      result = await this.awaitStartedSupervisor(autoStart, attempt);
    } else if (autoStart !== undefined && result.status !== 'connected') {
      // §4.10's DD-10 repair actor, and an `else if` rather than a second `if` — **one heavy
      // recovery action per establishment, never two.**
      //
      // The branches are genuine alternatives. `shouldAutoStart` fires only on
      // `no_supervisor`, i.e. an ABSENT generation pair; repair is for a pair that is present
      // and whose supervisor is dead, hung, or stuck `draining`. A call cannot need both, and
      // sequencing them would spend an election *and* a repair — lock wait, two probes, the
      // M-3 gap, a termination and a successor spawn — inside one `embed()`. §4.7 bounds a
      // call to one recovery attempt in total; the next request retries if this one did not
      // fix it, which is §4.11.5's already-accepted one-request recovery delay.
      //
      // **Exactly-once is straight-line code, not a counter** — the same reasoning the
      // election branch records above. There is no loop back to here, so a guard variable
      // could never be false: an assertion whose passing is not evidence of the property it
      // names. The counting seam in the arms is what makes the property observable.
      //
      // Eligibility is NOT pre-filtered here. `triage` is the single authority on what is
      // repair-eligible (§4.11.3/§4.11.4), and a second copy of that rule at the call site is
      // precisely how the two drift apart.
      const repaired = await this.runRepair(autoStart, result);
      if (repaired.status === 'repaired') {
        // A successor was elected under the repair lease; wait for it exactly as a losing
        // elector waits for the winner's.
        result = await this.awaitStartedSupervisor(autoStart, attempt);
      }
    }

    if (result.status === 'connected') {
      const adopted = this.connection;
      if (adopted !== null && adopted.phase === 'ready') {
        return { status: 'connected', connection: adopted };
      }
      // Proven and healthy, but the socket did not survive to request traffic.
      return refused('unreachable');
    }

    // §9.1 item 9(c): the client-side live fail-closed path. Absent, truncated or malformed
    // token records reach here as `records_unusable` / `no_supervisor` and become exactly one
    // typed availability event per awaiting call.
    return refused(result.status === 'not_ready' ? 'unavailable' : 'unreachable');
  }

  /**
   * §4.3/§4.7: discovery reads `R/token` and `R/endpoint` as a FRESH pair before each attempt
   * and spends at most ONE reconnect in total across both causes. That budget is
   * `discovery.ts`'s, and it is deliberately not re-implemented here.
   *
   * `attempt` is threaded rather than read from a field so the record a probe writes belongs
   * to the establishment that started it — see {@link Attempt}.
   */
  private async discoverOnce(attempt: Attempt): Promise<DiscoveryResult> {
    const result = await discover(
      this.config.runtimeDirectory,
      (endpoint, token) => this.probe(endpoint, token, attempt),
      this.deps.verifyAcl,
    );
    this.trackDraining(result);
    return result;
  }

  /**
   * §4.10/DD-10's duration discriminator: maintain the run of consecutive `draining`
   * observations for one generation.
   *
   * Called on **every** discovery, including the ones inside
   * {@link BrokerClient.awaitStartedSupervisor}'s poll loop, because the property being
   * measured is *continuity* — a single non-`draining` observation anywhere in the run is what
   * proves the window closed.
   */
  private trackDraining(result: DiscoveryResult): void {
    const draining = result.status === 'not_ready' && result.health.state === 'draining';
    if (!draining) {
      // Any other outcome breaks the run — including `connected`, `starting`, and the record
      // failures. A supervisor that answered `ready` once is not stuck, whatever it does next.
      this.drainingSince = null;
      return;
    }

    const generation = result.health.workerGeneration;
    if (this.drainingSince === null || this.drainingSince.generation !== generation) {
      this.drainingSince = { generation, firstSeenMs: this.deps.nowMs() };
    }
  }

  /** How long the current generation has been continuously `draining`, or null. */
  private drainingForMs(): number | null {
    return this.drainingSince === null
      ? null
      : this.deps.nowMs() - this.drainingSince.firstSeenMs;
  }

  /** The content-free step trace of the last repair episode, for arms and support. */
  lastRepairTrace(): readonly MonitorStep[] {
    return this.repairTrace;
  }

  /**
   * Whether this discovery result is the one §4.3 answers by electing.
   *
   * **`no_supervisor` only, and the two exclusions are the substance of the decision.**
   *
   * - `endpoint_unreachable` is *not* included, though `discovery.ts`'s own comment on that
   *   member says *"Auto-start is the §4.3 answer."* Records exist, so something published an
   *   endpoint; deciding it is dead is §4.11.3's repair — under the election lock, after a
   *   stable-snapshot re-probe, with three-valued liveness. A client that elected here would
   *   fork the singleton against a supervisor that was merely slow. Queued for the CP as a
   *   text-versus-text divergence rather than resolved by an implementer.
   * - `records_unusable` is not included because §4.11.5 fails closed: a corrupt `generations`
   *   record is exactly the state an election must not paper over.
   *
   * The `reconnectsUsed` check is §4.7's shared budget made structural: *"That reread is
   * distinct from but **not additive to** the connect-and-start retry."* A `no_supervisor`
   * read costs no reconnect, so this is 0 on every path that reaches an election — but
   * asserting it here is what keeps the two budgets one budget if a future change makes
   * discovery reach `no_supervisor` after spending its reread.
   */
  private shouldAutoStart(result: DiscoveryResult): boolean {
    return result.status === 'no_supervisor' && result.reconnectsUsed === 0;
  }

  /**
   * §4.7's *"waiting bounded for a starting supervisor to accept."*
   *
   * A fixed sleep was rejected: a supervisor's cold start spans Bun startup, module load, a
   * custody probe and a pipe bind, so any constant is either far too slow in the common case
   * or far too short under load — and the failure of a too-short constant is a false
   * `unreachable` on a supervisor that is alive. This polls instead, so the common case costs
   * one poll interval and the bound only binds when something is genuinely wrong.
   *
   * **Every iteration is a fresh paired read**, because it goes through {@link discoverOnce};
   * §4.3's *"reads `R/endpoint` and `R/token` together immediately before each connection
   * attempt"* therefore holds on each one, and nothing caches `T` across them.
   *
   * **The interpretive tension is recorded, not hidden.** §4.7 says *"one call performs at
   * most one reconnect in total"*, and these attempts are connects. The reading taken is that
   * the sentence bounds discovery's *paired reread after a failed probe* — the budget
   * `discovery.ts` owns and enforces per call — while the same paragraph separately authorizes
   * *"waiting bounded for a starting supervisor to accept"*, which cannot be done without
   * attempting to connect. Queued for the CP.
   *
   * `unproven_peer` is returned at once — §4.7: *"A second proof failure returns null"* — as
   * is `records_unusable` (fail closed). What is waited through is {@link stillStarting}.
   */
  private async awaitStartedSupervisor(
    config: AutoStartConfig,
    attempt: Attempt,
  ): Promise<DiscoveryResult> {
    const deadline = this.deps.nowMs() + config.startWaitMs;
    const pollMs = config.startPollMs ?? DEFAULT_START_POLL_MS;

    for (;;) {
      const result = await this.discoverOnce(attempt);
      if (!this.stillStarting(result)) return result;
      if (this.deps.nowMs() >= deadline) return result;
      // Deliberately NOT unref'd, unlike this module's other timers. Those coexist with a live
      // socket that holds the loop open; here there is no socket, and an unref'd timer would
      // let the process exit while it is waiting for the supervisor it just started.
      await new Promise<void>((resolve) => { setTimeout(resolve, pollMs); });
    }
  }

  /**
   * Is this discovery result *"a starting supervisor"* in §4.7's sense?
   *
   * ## Why `not_ready` had to join the two record-level statuses — measured, at pass 14
   *
   * Through pass 13 this wait covered only `no_supervisor` and `endpoint_unreachable`, and
   * `not_ready` returned at once on the reading *"proven and reachable, so the wait is over."*
   * **That made every cold start return null**, and the first real client process measured it:
   * a spawned supervisor bound its endpoint and the client gave up **155 ms** later, while the
   * worker was still loading a 137 MB model (evidence §29).
   *
   * The mechanism is the ordering §4.8 requires. The supervisor binds and restricts its
   * endpoint *before* it starts its worker, so during the model load it accepts connections,
   * completes §4.4's mutual proof, and answers health `starting`. That is not a failure — it
   * is precisely the window §4.7 names: *"A client performs one connect-and-start retry when
   * discovery finds nothing listening, **after waiting bounded for a starting supervisor to
   * accept**."* Element (e) repeats it (*"waits bounded for a starting supervisor,
   * re-discovers the fresh pair"*), and `runSupervisor`'s own committed comment asserts it:
   * *"clients connect during the load and see health `starting` — §4.7's bounded wait for a
   * starting supervisor is written for exactly this window."* Three surfaces claimed the
   * property; the code did not have it.
   *
   * ## The discriminator is the health STATE, and `not_ready` alone would be too wide
   *
   * `not_ready` also covers a supervisor that will **never** become ready by waiting — the
   * §4.11.6 GPU refusal, which stays up answering health deliberately. Waiting on that would
   * convert an immediate, correct refusal into a `startWaitMs` stall, which is the opposite
   * of what §4.11.6 asks for.
   *
   * `supervisor.ts:527-528` is what makes the distinction exact rather than a guess:
   * `notServing = draining || unavailableCondition !== null`, and a not-serving supervisor
   * reports **`draining`**. So a persistent refusal is `draining` and a model load is
   * `starting`, and keying on `starting` waits for exactly one of them.
   *
   * ## Why no in-process arm could have caught this
   *
   * Every prior real-process arm waits for the host's `worker_ready` before connecting a
   * client (`awaitServing`), precisely so a client does not race the endpoint bind. So no
   * client had ever *met* a starting supervisor. It took a client in its own process,
   * electing a supervisor it then had to wait for, to reach the state at all.
   */
  private stillStarting(result: DiscoveryResult): boolean {
    if (result.status === 'no_supervisor' || result.status === 'endpoint_unreachable') return true;
    return result.status === 'not_ready' && result.health.state === 'starting';
  }

  /**
   * Elect and start a supervisor — the one place the client path names a platform module.
   *
   * **Both imports are string-literal and dynamic, and both halves of that matter.**
   * *Dynamic*: `adapter-win32.js` reaches `ffi-win32.ts`, which `dlopen`s kernel32 at module
   * scope; a static import would load FFI in every process that constructs a client and would
   * throw at import time off Windows. *String literal*: the purity walker resolves specifiers
   * statically and treats a computed one as **unresolvable**, a hard failure rather than a
   * silent skip — so this edge stays visible to the closure walk. The point is to defer the
   * `dlopen`, never to escape the audit.
   *
   * `elect` maps its own spawn failure to `spawn_failed` and does not throw for it, so the
   * `catch` here covers the composition itself: a failed `import()` on a host without the
   * binding, or a backend constructor that throws.
   */
  private async runElection(config: AutoStartConfig): Promise<AutoStartOutcome> {
    const request: AutoStartRequest = {
      runtimeDirectory: this.config.runtimeDirectory,
      executionProvider: config.executionProvider,
      userAuthorizedGpu: config.userAuthorizedGpu,
      lockWaitMs: config.lockWaitMs,
    };

    const override = this.deps.electOverride;
    if (override !== undefined) return override(request);

    try {
      const [election, win32, monitor] = await Promise.all([
        import('./election.js'),
        import('./adapter-win32.js'),
        // §4.11.5's under-lock re-probe uses the MONITOR's tree instrument, not a second
        // implementation of it. `createCustodyTreeOps` disposes every handle it opens, which
        // is what stops the probe becoming the thing that keeps the job object alive — a
        // liveness check that reports `alive` because it is holding the tree open would make
        // this gate permanently true and deadlock the singleton it protects.
        import('./monitor.js'),
      ]);

      const custody = win32.createWindowsCustodyBackend();
      const outcome = await election.elect(request, {
        // One backend instance for both, so the lease and the spawn address the same tree.
        lock: election.createCustodyElectionLock(custody),
        liveness: election.createElectionLiveness({
          treeLiveness: (dir) => monitor.createCustodyTreeOps(custody).treeLiveness(dir),
          probe: (endpoint, token) => this.probeForLiveness(endpoint, token),
          verifyAcl: this.deps.verifyAcl,
        }),
        spawn: election.createSupervisorSpawn(
          {
            supervisorEntry: config.supervisorEntry,
            workerEntry: config.workerEntry,
            cacheRoot: config.cacheRoot,
            buildIdentity: config.buildIdentity,
            interpreterPath: config.interpreterPath,
          },
          custody,
        ),
        failureBound: config.failureBound,
        nowMs: this.deps.nowMs,
        verifyAcl: this.deps.verifyAcl,
      });

      // The real `ElectionOutcome` crosses into `ElectionOutcomeLike` here, and that is the
      // one place `tsc` checks the structural restatement against the genuine union.
      return mapElectionOutcome(outcome);
    } catch (error) {
      return { status: 'failed', detail: (error as Error).message };
    }
  }

  /**
   * §4.10's DD-10 repair actor — **the production caller of `monitor.ts`**.
   *
   * ## Why this method is the deliverable, and a green `monitor.ts` test is not
   *
   * §13.5.1 says it outright: *"A green `monitor.ts` mechanism test without the §7.2b
   * production client actor does not discharge this row."* Stage A composed only the
   * monitor's **read**-side instrument — `client.ts` consulted `treeLiveness` inside the
   * election gate and nothing else — so the destructive half existed, was tested, and could
   * never run in production. §4.11.3 records the same gap from the other side: *"the DD-10
   * production actor that will consume the record remains Stage-B work."*
   *
   * The user's ruling is what authorizes it: *"a worker restart/repair seems logical to
   * attempt for those occurrences in which it can/should be effective recovery."*
   *
   * ## The composition is `runElection`'s, deliberately
   *
   * Same string-literal dynamic imports, same single `custody` instance shared by lock, tree
   * and spawn — so the lease, the tree being terminated, and the successor being started all
   * address **one** backend. Two instances would name one mutex (the adapter derives from `R`)
   * but split the handle set, and after Stage B would also run the namespace probe twice.
   *
   * `elect` is reached only through `monitor()`, which hands it the lease it already holds;
   * this method never elects directly. That is §4.11.3's *"one acquisition per episode"*, and
   * it is why the repair path cannot race the auto-start path for the same lock.
   */
  private async runRepair(
    config: AutoStartConfig,
    trigger: DiscoveryResult & { status: Exclude<DiscoveryResult['status'], 'connected'> },
  ): Promise<RepairOutcome> {
    this.repairTrace = [];

    const override = this.deps.repairOverride;
    if (override !== undefined) return override(trigger);
    // **A stubbed election means a client with no platform.** Composing the real backend here
    // would reach FFI, the real lock and real liveness probes through a door the harness never
    // opened — measured, when one arm went from 2 connection attempts to 40. See
    // `BrokerClientDependencies.repairOverride`.
    if (this.deps.electOverride !== undefined) {
      return { status: 'not_repaired', reason: 'no_platform_composition' };
    }

    try {
      const [election, win32, monitorModule] = await Promise.all([
        import('./election.js'),
        import('./adapter-win32.js'),
        import('./monitor.js'),
      ]);

      const custody = win32.createWindowsCustodyBackend();
      const lock = election.createCustodyElectionLock(custody);

      const outcome = await monitorModule.monitor(
        {
          runtimeDirectory: this.config.runtimeDirectory,
          trigger,
          lockWaitMs: config.lockWaitMs,
          executionProvider: config.executionProvider,
          ...(config.userAuthorizedGpu === undefined
            ? {}
            : { userAuthorizedGpu: config.userAuthorizedGpu }),
          triageContext: {
            drainingForMs: this.drainingForMs(),
            stuckDrainingAfterMs: config.stuckDrainingAfterMs ?? STUCK_DRAINING_AFTER_MS,
          },
        },
        {
          lock,
          probe: (endpoint, token) => this.probeForLiveness(endpoint, token),
          // Bounded for the request path — see `CLIENT_REPAIR_DEATH_VERIFICATION_MS`.
          tree: monitorModule.createCustodyTreeOps(
            custody,
            config.repairDeathVerificationMs ?? CLIENT_REPAIR_DEATH_VERIFICATION_MS,
          ),
          election: {
            lock,
            liveness: election.createElectionLiveness({
              treeLiveness: (dir) => monitorModule.createCustodyTreeOps(custody).treeLiveness(dir),
              probe: (endpoint, token) => this.probeForLiveness(endpoint, token),
              verifyAcl: this.deps.verifyAcl,
            }),
            spawn: election.createSupervisorSpawn(
              {
                supervisorEntry: config.supervisorEntry,
                workerEntry: config.workerEntry,
                cacheRoot: config.cacheRoot,
                buildIdentity: config.buildIdentity,
                interpreterPath: config.interpreterPath,
              },
              custody,
            ),
            failureBound: config.failureBound,
            nowMs: this.deps.nowMs,
            verifyAcl: this.deps.verifyAcl,
          },
          // The genuine `MonitorStep` crosses into this file's structural restatement here,
          // and this is the one place `tsc` checks the two agree.
          note: (step: MonitorStep) => { this.repairTrace.push(step); },
          ...(this.deps.verifyAcl === undefined ? {} : { verifyAcl: this.deps.verifyAcl }),
        },
      );

      // **Only `repaired` means a supervisor is coming up.** `repair_incomplete` explicitly
      // started none (§4.11.3: *"If death cannot be verified, no successor is started"*), and
      // every refusal released the lease untouched. Treating any of them as "started" would
      // put this client into a bounded wait for a supervisor nobody elected.
      return outcome.status === 'repaired'
        ? { status: 'repaired' }
        : { status: 'not_repaired', reason: outcome.status };
    } catch (error) {
      return { status: 'not_repaired', reason: (error as Error).message };
    }
  }

  /**
   * One connect-and-handshake attempt — the {@link discover} probe.
   *
   * `token` is the raw `T` for **this attempt only**: `discovery.withGenerationPair` zeroes
   * it when this promise settles, so nothing may retain it. It is held on the connection this
   * method builds, never on the client — see {@link LiveConnection.pendingToken}.
   *
   * `attempt` is where this connection's callbacks record, and is also how the connection is
   * **handed back**: `attempt.opened` is the object published below, so a caller that must
   * release what it opened releases exactly that (see {@link BrokerClient.probeForLiveness}).
   */
  private async probe(endpoint: string, token: Uint8Array, attempt: Attempt): Promise<ProbeOutcome> {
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
      pendingToken: token,
      attempt,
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

    // **The connection is published BEFORE flight 1 is written, and the order is
    // load-bearing.** On a local named pipe the server's flight 2 can arrive as soon as the
    // write lands, and `onFrame` needs both the token and the phase to verify it. `T` now
    // travels *on* the connection, constructed above, so it cannot be later than the handler
    // that reads it; publishing after the send would still leave a window in which a
    // *legitimate* server's proof reaches a client with no current connection.
    //
    // `attempt.opened` is the hand-back. It is written here rather than returned, because
    // `discover` owns this method's signature and returns only a `ProbeOutcome`.
    attempt.opened = connection;
    this.connection = connection;

    // Flight 1 — content-free, and the ONLY thing a squatter ever learns.
    try {
      await connection.channel.sendRequest(encodeHandshakeClientHello(nonceC));
    } catch (error) {
      this.failHandshake(connection, 'unreachable', (error as Error).message);
    }

    return outcome;
  }

  /**
   * §4.11.5's under-lock liveness probe — {@link BrokerClient.probe}, with what it opened
   * released before the answer is returned.
   *
   * **The release is the whole point, and it mirrors `createCustodyTreeOps.treeLiveness`**,
   * which disposes every job handle it opens for exactly the same reason: *"The monitor's own
   * probe must not become the thing keeping the tree alive."* Here the hazard is the mirror
   * image. {@link BrokerClient.probe} publishes `this.connection` **before** it writes flight
   * 1, and a *successful* probe leaves that connection `ready` — while every failure path
   * already drops. So an undropped success would be silently orphaned by the very next
   * {@link BrokerClient.discoverOnce}, which assigns over `this.connection` without dropping
   * its predecessor: one leaked socket and one leaked connection object per raced election,
   * invisible to every assertion because the *answer* is correct either way.
   *
   * Releasing also keeps this call **side-effect-free from the client's perspective**, which
   * is what makes it safe to run inside the election lease. A liveness check that mutated the
   * connection the caller is about to establish would couple `elect`'s gate to the client's
   * connection state, and the coupling would only bite on the race path — the one path with
   * no deterministic test.
   *
   * The extra connect this costs is bounded and paid only when a pair is present under the
   * lock, which in the client path is the race alone: `shouldAutoStart` fires on
   * `no_supervisor`, and an absent pair is answered from the paired read with no probe at all.
   * §4.3 requires a fresh paired read immediately before each connection attempt regardless,
   * so reusing this socket would not have been correct without re-reading anyway.
   *
   * ## It releases what it OPENED, not what is current (pass 16B)
   *
   * Through pass 16A this read `this.connection` — correct only while nothing else can
   * publish one. It can: this probe runs under the election lease, inside the very
   * establishment that will connect next, and `provider.ts` shares one client between both
   * façades. Dropping the current connection destroys a socket a *different* caller is about
   * to use while still returning the right liveness answer — a fault with no failing
   * assertion anywhere. The private {@link Attempt} below is discarded rather than shared,
   * because a refusal observed by `elect`'s gate is not this caller's outcome to report:
   * the client's own probe will meet the same peer and record it there.
   */
  private async probeForLiveness(endpoint: string, token: Uint8Array): Promise<ProbeOutcome> {
    const attempt: Attempt = { reason: null, opened: null };
    const outcome = await this.probe(endpoint, token, attempt);
    if (attempt.opened !== null) this.drop(attempt.opened, 'lost');
    return outcome;
  }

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
    const token = connection.pendingToken;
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
   *
   * **This method RECORDS its refusal; it does not emit it.** It runs from the channel's
   * `onFrame` handler, which has no call context — that absence is exactly why the item-20
   * latch became a client field and, through it, cross-call. The reason goes onto the
   * establishment's {@link Attempt}, and every call awaiting that establishment emits it once
   * from its own budget. A refusal seen once is therefore reported to each caller it affects,
   * which is the correct reading of *"exactly one typed event per non-`ok` outcome"* when one
   * establishment serves several outcomes.
   */
  private onHealth(connection: LiveConnection, json: string): void {
    const parsed = parseHealthObject(json);
    if (!parsed.ok) { this.failHandshake(connection, 'proof_failed', 'malformed health'); return; }
    const health = parsed.value;

    this.observedBuildIdentity = health.buildIdentity;
    connection.health = health;
    connection.pendingToken = null;

    if (health.protocolVersion !== PROTOCOL_VERSION) {
      this.settle(connection, { status: 'proof_failed', detail: 'protocolVersion mismatch' });
      recordReason(connection.attempt, 'refused_profile');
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
      recordReason(connection.attempt, 'refused_profile');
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

  /** `localWaitMs` is the caller's own wall clock, which is **not** always the number on the
   *  wire — see {@link timeoutFor}. */
  private async exchange(
    connection: LiveConnection,
    requestId: string,
    json: string,
    localWaitMs: number,
  ): Promise<ResponseArrival> {
    const arrival = new Promise<ResponseArrival>((resolve) => {
      const timer = setTimeout(() => {
        connection.waiters.delete(requestId);
        // §4.7: on expiry the client returns null and emits its typed event. **It does not
        // cancel** — a native ONNX dispatch is not cancellable and a timer claiming to
        // cancel one is the fiction DD-20 rejects.
        resolve({ kind: 'error', reason: 'timeout' });
      }, localWaitMs);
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

  /**
   * §4.7's caller timeout table. The two scalar rules are preserved EXACTLY as the *base* —
   * Rev 24 collapsed them into the batch formula and yielded 2,500 ms at N=1 where current
   * code uses 2,000 ms — the **batch rule is profile-dependent, measured at B5**, and the
   * whole table is now **class-dependent**, measured at B5 (b).
   *
   * ## Two numbers, because they answer two different questions
   *
   * This returns the wire budget and the local wait separately. For `foreground` they are the
   * same value ({@link foregroundBudgetMs}): the caller is waiting on a turn, so its wall clock
   * and the supervisor's `expiresAt` must agree, and both include one chunk's worst-case
   * duration so a request queued behind an in-flight chunk is served after it rather than
   * expired. For `background` they diverge: the wire carries a **compute** budget
   * ({@link backgroundBudgetMs}) that the supervisor charges only dispatch time against, while
   * the local wait is a liveness bound ({@link BACKGROUND_CLIENT_WAIT_MS}) because the caller
   * cannot see when its parent was dispatched. B5 (b) measured what happens when one number
   * does both jobs: two background parents completing correctly at ~63 s and ~72 s, abandoned
   * by their own client at 59.6 s.
   *
   * ## Why the batch budget is keyed to `expectedProfile` and not to a constant
   *
   * This number becomes `remainingBudgetMs` on the wire (§4.5), so it is the client's own
   * statement of how long the work should take. B5 measured that statement to be an order of
   * magnitude wrong on CPU/q8 at the top of the input range: the affine formula allowed
   * 6,000 ms for a 128-item batch that actually costs ~38 s, and B4 caught the consequence —
   * a 40-item batch exhausting its budget and returning all-null `timeout`.
   *
   * The cost depends on which model binding is running, so the budget must too.
   * `expectedProfile` is the right source rather than the peer's report: §4.4 already refuses
   * any peer whose profile is not exact-equal to it, so by the time a request is written the
   * two agree — and reading it from the client's own configuration *"removes the peer from
   * the decision"*, which is the reasoning this file already applies to the vector contract.
   *
   * An unmeasured binding throws, and {@link BrokerClient} refuses to construct against one,
   * so that throw is unreachable from here — see the constructor.
   */
  private timeoutFor(
    kind: RequestKind,
    itemCount: number,
    serviceClass: ServiceClass,
  ): { readonly wireBudgetMs: number; readonly localWaitMs: number } {
    const binding = formatProfileBinding(this.config.expectedProfile);
    if (serviceClass === 'foreground') {
      // One number for both jobs: the caller's wait and the supervisor's `expiresAt` must
      // agree, or a request the supervisor is willing to serve is one the caller has already
      // abandoned — the failure this whole change removes, in the other direction.
      const budgetMs = foregroundBudgetMs(kind, itemCount, binding);
      return { wireBudgetMs: budgetMs, localWaitMs: budgetMs };
    }
    return {
      wireBudgetMs: backgroundBudgetMs(kind, itemCount, binding),
      localWaitMs: BACKGROUND_CLIENT_WAIT_MS,
    };
  }

  private settle(connection: LiveConnection, outcome: ProbeOutcome): void {
    const settle = connection.settleHandshake;
    connection.settleHandshake = null;
    // This connection's token, not a client-wide slot: settling one handshake must not clear
    // the token a concurrent handshake is still using.
    connection.pendingToken = null;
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
    connection.pendingToken = null;
    // Only if it is still ours. Clearing unconditionally would null out a connection a
    // concurrent establishment has since published — the same class of shared-slot fault as
    // the token and the event latch.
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
   * count while losing the distinction item 20 names as its own condition. That preference
   * now lives in two places for one reason: {@link recordReason}'s first-write-wins holds it
   * *within* an establishment, and this latch holds it *within* a call.
   *
   * **The budget is the caller's, passed in.** As an instance field it was shared by every
   * concurrent call on a client both provider façades deliberately share — see
   * {@link CallEvents}.
   */
  private emitOnce(call: CallEvents, reason: AvailabilityReason): void {
    if (call.emitted) return;
    call.emitted = true;
    this.deps.availability.emit(reason);
  }
}
