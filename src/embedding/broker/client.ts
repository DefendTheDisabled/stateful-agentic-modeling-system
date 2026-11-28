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
 * Windows keeps the original **`no_supervisor` only** scope. CP-stm-093 also
 * routes a Linux structurally torn pair through its lease-held model-owner
 * re-probe; malformed content and complete unreachable pairs remain excluded.
 * `discovery.ts`'s own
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
import { brokerJoinOnly } from './runtime-root.js';
import { bindingCostKey } from '../binding-cost.js';
import {
  BACKGROUND_CLIENT_WAIT_MS,
  HANDSHAKE_DEADLINE_MS,
  PROFILE_BATCH_COST,
  STUCK_DRAINING_AFTER_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MS,
  backgroundBudgetMs,
  foregroundBudgetMs,
} from './constants.js';
import { discover, type DiscoveryResult, type ProbeOutcome } from './discovery.js';
import {
  ALL_PROFILE_BINDINGS,
  formatProfileBinding,
  profileFollowVerdict,
  type BindingId,
  type ComparedCore,
  type ExecutionProvider,
  type ProfileBinding,
  type ProfileFollowRefusal,
} from './execution-profile.js';
import { readEndpoint, readToken, type AclVerifier, type FailureBoundConfig } from './failure-record.js';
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
  isSupervisorBusy,
  itemCountViolation,
  parseHandshakeServerProof,
  parseHealthObject,
  parseResponseHeader,
  sanitizeToCodePointBoundaries,
  vectorContractViolation,
  verifyProof,
} from './protocol.js';
import { FramedChannel, type ReadableByteSource } from './worker-transport.js';
import type { EmbeddingAttribution, EmbeddingMode, QueryEmbeddingMiss } from '../../types.js';

type Socketish = ReadableByteSource & ByteSink & { destroy(): void };

/**
 * The connect bound's expiry marker.
 *
 * A `Symbol` rather than `null`, a sentinel object, or a discriminated wrapper: it is compared
 * by identity against whatever {@link BrokerClientDependencies.connect} resolves to, and a
 * symbol is the one value a `Socketish` can never be. `null` would be indistinguishable from a
 * dependency that resolved `null`, which is exactly the confusable case — the arm that plants a
 * connect resolving a junk value must not be able to look like an expiry.
 */
const CONNECT_EXPIRED: unique symbol = Symbol('cp063.connect-bound-expired');

/**
 * Per-call foreground patience for a shared connection establishment.
 *
 * This is deliberately independent of `foregroundBudgetMs`: that is a wire
 * work budget, while this bound decides only how long an interactive caller
 * waits before returning without a query vector. Establishment continues either way.
 * CP106 cold-gpu-001: 10 QUIET elected-generation-to-vector samples, p95=2832ms;
 * min(10000, max(3000, ceil(p95 * 1.25))) = 3540ms. See NATIVE-GATES evidence.
 */
export const FOREGROUND_ESTABLISHMENT_PATIENCE_MS = 3_540;
/** G-PERF's measured-p95 rule, including the unchanged 3s floor and 10s cap. */
export function measuredEstablishmentPatienceMs(p95Ms: number): number {
  if (!Number.isFinite(p95Ms) || p95Ms < 0) throw new RangeError('cold-start p95 must be finite and nonnegative');
  return Math.min(10_000, Math.max(3_000, Math.ceil(p95Ms * 1.25)));
}

/** A caller verdict, never an establishment verdict. */
const ESTABLISHMENT_ABANDONED: unique symbol = Symbol('cp063.establishment-abandoned');

/* ------------------------------------------------------------------------- */
/* Configuration                                                              */
/* ------------------------------------------------------------------------- */

/**
 * A **content-free** client-side notice. Not an availability event, and deliberately not on
 * {@link AvailabilitySeam}.
 *
 * ## Why this is a separate channel rather than another `AvailabilityReason`
 *
 * The seam is failure-only by construction. `AvailabilitySeam.emit`'s own contract is *"Emit
 * exactly one update. Callers must not call this on a successful embedding"*, and §9.1 item 20
 * fixes its population as *"every non-`ok` outcome"*. `profile_changed` accompanies a
 * **successful** serve, so it has no expression there. Worse, it would be actively wrong:
 * `brokerRealmReason` maps every reason onto `broker_unavailable`, so a tenth member would
 * report a healthy broker as unavailable to CP-062's realm — and its exhaustive `switch` binds
 * `const exhaustive: never = reason`, so adding one is a compile error at that line by design.
 * `establishment_rejected` is the opposite separation: its caller outcome remains the existing
 * `unreachable`, while the diagnostic records that an internal typed-return invariant broke.
 * Making the implementation fault a tenth outcome would expose mechanism as user-facing state.
 *
 * ## Content-free is a type-level property here, not a review promise
 *
 * Every field is a closed union or a value already published in cleartext to any proven peer.
 * {@link BindingId} has four inhabitants; `generation` is the peer's `workerGeneration`, which
 * §4.6 already echoes in **every** response header, so naming it here discloses nothing the
 * client did not receive on the wire. No path, no text, no vector, no `T`, no nonce, no PID.
 */
export type ClientDiagnostic =
  | {
      readonly kind: 'profile_changed';
      /** The binding this client was operating on. Its expectation, before the first serve. */
      readonly from: BindingId;
      /** The binding the broker is now serving, and which this client has followed onto. */
      readonly to: BindingId;
      /** The served generation at the change — §4.6's echoed `workerGeneration`, or null. */
      readonly generation: string | null;
    }
  | {
      /** `establishOnce` rejected instead of returning its typed refusal. */
      readonly kind: 'establishment_rejected';
      /** Closed classification only: the thrown message/stack may contain paths or content. */
      readonly thrown: 'error' | 'non_error';
    };

export interface BrokerClientConfig {
  readonly embeddingMode?: EmbeddingMode;
  readonly embeddingModeSource?: string;
  readonly embeddingModeAnomaly?: string;
  /** Measurement-gated production value; small injected values support timer tests. */
  readonly foregroundEstablishmentPatienceMs?: number;
  readonly runtimeDirectory: string;
  /**
   * The compared core this client is **constructed** against (§3.5.1).
   *
   * Through Rev 45 this was also the value every downstream consumer read, because §4.4
   * refused any peer that was not exact-equal to it, so *expected* and *served* could not
   * differ. B5 (c) separates them: this remains the construction-time expectation and the
   * baseline the follow guard compares against, while the profile the client actually
   * operates on is {@link BrokerClient.servedProfile}. See {@link profileFollowVerdict}.
   */
  readonly expectedProfile: ComparedCore;
  readonly handshakeTimeoutMs?: number;
  /**
   * Where content-free client notices go. Absent = the client is diagnostic-silent, which is
   * every pre-B5(c) construction site's behaviour exactly.
   *
   * Optional rather than required deliberately: a client that does not care must not be made
   * to carry a field, and §7.2b's Phase-D wiring is where a real sink is selected. A typo'd
   * key is caught by `tsc` at the construction site (excess-property checking on an object
   * literal, `TS2353`), which is the property that matters — a silently-never-called sink
   * would be indistinguishable from a broker that never changed binding.
   */
  readonly onDiagnostic?: (diagnostic: ClientDiagnostic) => void;
  /**
   * SAMS-01 round 2, Windows production compositions: the broker runtime folders this client
   * uses, base first: `[R]` for nomic, `[R, R\spaces\<key>]` for a Qwen realm, the last being
   * {@link runtimeDirectory}. Before an establishment reads any record they are inspected
   * without creating anything (a found folder must already qualify); the election then creates
   * any that are missing, private, base first, before it writes. Absent = no inspection, and the
   * election qualifies {@link runtimeDirectory} alone: test constructions, and Linux, which
   * qualifies its effective runtime directory when the client is composed.
   */
  readonly runtimeFolders?: readonly string[];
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
    readonly reason: 'election_bound' | 'gpu_posture' | 'records_unusable' | 'liveness_unanswerable' | 'runtime_directory_refused';
  }
  /** The spawn was attempted and failed, or the platform composition could not be loaded. */
  | { readonly status: 'failed'; readonly detail: string; readonly preflight?: import('./launch.js').InterpreterPreflightDetail };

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
  | 'repair_stuck_draining_confirmed'
  | 'repair_liveness_unanswerable'
  | 'repair_tree_terminated'
  | 'repair_death_unverified'
  | 'repair_successor_elected'
  | 'repair_successor_not_started';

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
  | { readonly status: 'not_repaired'; readonly reason: string; readonly preflight?: import('./launch.js').InterpreterPreflightDetail };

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
  | { readonly status: 'runtime_directory_refused' }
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
/**
 * `SupervisorSpawnConfig`'s shape, restated structurally for the reason
 * {@link ElectionOutcomeLike} is: importing the genuine type from `election.ts` would put that
 * module — and with it `supervisor.ts`, `launch.ts` and `worker-host.ts` — into this client's
 * static closure, which `embedding-broker-supervisor-purity.test.ts` asserts against by name.
 * An `import type` does not help; it is erased at emit but is still an edge the purity walker
 * traverses (evidence §23.4).
 *
 * The duplication is **guarded rather than merely noted**: {@link supervisorSpawnConfig}'s
 * result is passed to the real `createSupervisorSpawn` through the dynamic import, so `tsc`
 * checks this restatement against the genuine interface at that call site. A field added to
 * `SupervisorSpawnConfig` fails to compile here rather than being silently omitted from the
 * command line an elector renders.
 */
type SupervisorSpawnConfigLike = {
  readonly gpuTimingRoot?: string;
  readonly llamaSelection?: import('./llama-selection.js').LlamaLaunchSelection;
  readonly supervisorEntry: string;
  readonly workerEntry: string;
  readonly cacheRoot: string;
  readonly buildIdentity: string;
  readonly idleShutdownMs: number;
  readonly interpreterPath?: string;
  readonly interpreterProof: import('./launch.js').InterpreterProof;
  readonly llamaUnitItems?: 1 | 2 | 4 | 8;
  readonly artifactReceiptPath?: string;
};

/**
 * The one place {@link AutoStartConfig}'s optional idle window acquires its default.
 *
 * **Extracted because there are two callers and a default applied twice can differ.**
 * `runElection` and `runRepair` each compose a spawn, and before this helper they held
 * identical five-field literals — the shape in which a field added to one and not the other is
 * invisible until a supervisor starts configured differently than the elector believed.
 */
function supervisorSpawnConfig(config: AutoStartConfig, proof: import('./launch.js').InterpreterProof): SupervisorSpawnConfigLike {
  return {
    supervisorEntry: config.supervisorEntry,
    workerEntry: config.workerEntry,
    cacheRoot: config.cacheRoot,
    buildIdentity: config.buildIdentity,
    idleShutdownMs: config.idleShutdownMs ?? SUPERVISOR_IDLE_SHUTDOWN_MS,
    interpreterPath: proof.path,
    interpreterProof: proof,
    ...(config.llamaUnitItems === undefined ? {} : { llamaUnitItems: config.llamaUnitItems }),
    ...(config.llamaSelection === undefined ? {} : { llamaSelection: config.llamaSelection }),
    ...(config.gpuTimingRoot === undefined ? {} : { gpuTimingRoot: config.gpuTimingRoot }),
    ...(config.artifactReceiptPath === undefined ? {} : { artifactReceiptPath: config.artifactReceiptPath }),
  };
}

/**
 * SAMS-01: the election's `qualifyRuntimeDirectory` on Windows, from the same channel adapter
 * the supervisor verifies `R` with, so the elector refuses an unusable `R` before it reads or
 * writes a record there rather than after it has written `R/token`. Shared by `runElection` and
 * `runRepair` for the reason {@link supervisorSpawnConfig} is. Linux qualifies its effective
 * runtime directory when the client is composed, so it adds nothing here. `[]`: the election is
 * about to replace the token and endpoint pair, so their descriptors are not yet the question.
 *
 * Round 2: `folders` ({@link BrokerClientConfig.runtimeFolders}) are qualified first, in order,
 * so a Qwen realm creates or verifies the configured base `R` before its own `R\spaces\<key>`;
 * the elected directory itself is always qualified last.
 */
export function windowsRuntimeQualification(platform: import('./adapter.js').BrokerPlatformAdapter, folders: readonly string[] = []): {
  readonly qualifyRuntimeDirectory?: (runtimeDirectory: string) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
} {
  if (platform.platform !== 'win32') return {};
  const channel = platform.channel;
  return {
    qualifyRuntimeDirectory: async (runtimeDirectory) => {
      const ordered = folders.at(-1) === runtimeDirectory ? folders : [...folders, runtimeDirectory];
      for (const folder of ordered) {
        const qualified = await channel.ensureRuntimeDirectory(folder, []);
        if (!qualified.ok) return qualified;
      }
      return { ok: true };
    },
  };
}

export function mapElectionOutcome(outcome: ElectionOutcomeLike): AutoStartOutcome {
  switch (outcome.status) {
    case 'elected': return { status: 'started', endpoint: outcome.endpoint };
    case 'lost_race': return { status: 'lost_race' };
    case 'blocked': return { status: 'blocked', reason: 'election_bound' };
    case 'gpu_blocked': return { status: 'blocked', reason: 'gpu_posture' };
    case 'records_unusable': return { status: 'blocked', reason: 'records_unusable' };
    case 'liveness_unanswerable': return { status: 'blocked', reason: 'liveness_unanswerable' };
    // SAMS-01: a refused runtime folder is a deliberate refusal that retrying cannot clear.
    case 'runtime_directory_refused': return { status: 'blocked', reason: 'runtime_directory_refused' };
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
  readonly gpuTimingRoot?: string;
  readonly llamaSelection?: import('./llama-selection.js').LlamaLaunchSelection;
  /** CP108 engine shape and explicit receipt seam; absent on the unchanged ONNX launch. */
  readonly llamaUnitItems?: 1 | 2 | 4 | 8;
  readonly artifactReceiptPath?: string;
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
  /**
   * §4.9 — the idle window a supervisor this client elects will run, in milliseconds.
   *
   * **Optional here and required on the spawn config**, which is deliberate rather than
   * inconsistent. This interface has thirty-six literal construction sites across the suite,
   * every one of them indifferent to the idle window; requiring it would edit thirty-six arms
   * to state a value none of them reads. `createSupervisorSpawn`'s config has **two**, both in
   * this file, so the default can be resolved exactly once — see {@link supervisorSpawnConfig}.
   *
   * Production always sets it explicitly from `embedding_broker_idle_shutdown_ms`.
   */
  readonly idleShutdownMs?: number;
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
  /** Model-free host supply check before any discovery/election. Included in establishment patience. */
  readonly beforeEstablish?: () => Promise<boolean>;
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
  /** Fixed-probe process seam only; never bypasses qualification or either preflight root. */
  readonly interpreterProbeSpawn?: import('./launch.js').InterpreterProbeSpawner;
}

/** What {@link BrokerClientDependencies.repairOverride} replaces. */
export type RepairFn = (trigger: DiscoveryResult) => Promise<RepairOutcome>;

export interface EmbedRequest {
  readonly kind: RequestKind;
  readonly texts: readonly string[];
  readonly serviceClass: ServiceClass;
  /** CP-stm-108: this foreground call's establishment patience (per query kind); absent = the configured value. */
  readonly foregroundPatienceMs?: number;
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
  | { readonly kind: 'lost' | 'closed' };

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
 * Where one `embed()` records the binding its wire request was issued under — §13.1a(I)'s
 * *"new writes record profile + path"*, reaching the caller that will do the recording.
 *
 * ## Why an out-parameter and not a changed return type
 *
 * `embed()`'s return shape **is** the caller's contract: DD-18 says *"any failure carries
 * none, and the client synthesizes a same-length all-null array for its existing callers.
 * There is no partial status and no null bitmap."* Wrapping that in an envelope would rewrite
 * every call site and every arm to carry a fact most of them do not want. The mutable-record
 * parameter is this file's existing idiom for exactly this shape — see {@link CallEvents}.
 *
 * ## Why it is not read from the client afterwards
 *
 * `client.servedBinding()` after the `await` is a **race**: a reconnect between the response
 * arriving and the caller reading would attribute those vectors to the binding the client
 * moved to, not the one that produced them. The value is therefore captured from the
 * connection the request is written on, before the request is sent, which is the only moment
 * at which it is a fact about *these* vectors.
 */
export interface CallAttribution {
  /** The binding the request was issued under, or null if no request was written. */
  binding: BindingId | null;
  attribution: EmbeddingAttribution | null;
  miss?: QueryEmbeddingMiss;
  /** CP-stm-111 v0.5.1: the §4.6 reason of a written request that failed; unset if none was answered. */
  failure?: FailureReason | 'unreachable';
}

export function newCallAttribution(): CallAttribution { return { binding: null, attribution: null }; }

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
interface EstablishmentSlot {
  promise: Promise<Establishment>;
  /** Exact-once budget used only when no caller remains to own a late refusal. */
  readonly events: CallEvents;
  /** Callers still awaiting this slot and therefore able to emit its verdict. */
  liveAwaiters: number;
  /** Set before the verdict/emit path begins; cleared from the client only after it ends. */
  settled: boolean;
}

interface LiveConnection {
  readonly socket: Socketish;
  /** Assigned immediately after construction: the channel's event handlers close over the
   *  connection they belong to, so the two are mutually referential by construction. Mutable
   *  rather than written through a cast, because a cast would silence exactly the error that
   *  would catch a genuinely uninitialised channel. */
  channel: FramedChannel;
  phase: Phase;
  /** First terminal cause: only a transport close permits the one resend. */
  closedArrival: 'lost' | 'closed';
  readonly nonceC: string;
  nonceS: string | null;
  health: HealthObject | null;
  /**
   * **The profile this connection actually operates on** — the one every request written on
   * it declares, every vector arriving on it is validated against, and every budget it spends
   * is keyed to.
   *
   * Initialised to the client's `expectedProfile` and overwritten in
   * {@link BrokerClient.onHealth} with the peer's published profile once the follow guard
   * admits it. **Not nullable, and that is what removes a whole branch**: a nullable field
   * would need a null-check on the request path that could never fire — `phase` reaches
   * `'ready'` only after the guard has written here — and an unfirable check is an assertion
   * whose passing is not evidence of the property it names. Seeding it with the expectation
   * makes the pre-handshake value both meaningful (it is what the client is asking for) and
   * unreachable by any request (nothing is sent before `'ready'`).
   */
  servedProfile: ComparedCore;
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

/**
 * Tabled bindings with no measured per-item cost — the constructor invariant, as a pure
 * function so it can be driven with a table that actually violates it.
 *
 * **Both tables are parameters, and that is the whole reason this is not an inline loop.**
 * Against the live tables the answer is `[]` and cannot be anything else, so an arm asserting
 * "the constructor does not throw" would be an assertion whose passing is not evidence of the
 * property it names — it passes identically whether the check reads both tables, one table, or
 * nothing. Injecting a synthetic table containing `cpu/fp16` (a well-formed {@link BindingId}
 * that is deliberately untabled and deliberately unmeasured) is what makes the check
 * discriminate.
 *
 * The two tables live in different modules on purpose — `constants.ts` does not import
 * `execution-profile.ts`, to keep `worker.ts`'s runtime closure small — so this join belongs
 * here, in the one module that already holds both.
 */
export function unmeasuredTabledBindings(
  bindings: ReadonlyArray<ProfileBinding> = ALL_PROFILE_BINDINGS,
  measured: ReadonlyMap<string, unknown> = PROFILE_BATCH_COST,
): BindingId[] {
  return bindings
    .map((binding) => formatProfileBinding(binding))
    .filter((id) => !measured.has(id));
}

/* ------------------------------------------------------------------------- */
/* The client                                                                 */
/* ------------------------------------------------------------------------- */

export class BrokerClient {
  private readonly config: BrokerClientConfig;
  private readonly deps: BrokerClientDependencies;

  private connection: LiveConnection | null = null;
  private closeRevision = 0;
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
   * The binding this client is **operating on**, or null before any connection is adopted.
   *
   * Written at adoption in {@link BrokerClient.establishOnce} rather than in
   * {@link BrokerClient.onHealth}, and the difference matters: `onHealth` also runs for
   * {@link BrokerClient.probeForLiveness}, whose connection is dropped immediately and never
   * serves a request. Promoting there would move this client's stated operative binding on the
   * strength of a connection it discarded. Adoption is the moment a connection becomes the one
   * requests are written on, so it is the moment this value is a fact.
   *
   * `null` is reported honestly rather than seeded with the expectation: "nothing has been
   * served yet" is a state a caller can distinguish and act on, and a getter named `served`
   * that answered with an expectation would be the relabelling §13.5.1 forbids elsewhere.
   */
  private servedProfileValue: ComparedCore | null = null;
  private lastProducedAttributionValue: EmbeddingAttribution | null = null;
  get lastProducedAttribution(): EmbeddingAttribution | null { return this.lastProducedAttributionValue; }

  /**
   * Why the follow guard last refused a peer, or null if it never has.
   *
   * Diagnostic, in memory, never written to `R/diagnostics` — the same constraint
   * {@link BrokerClient.repairTrace} records: §4.11.5 gives that record one active writer and
   * a client is not it.
   */
  private lastProfileRefusalReason: ProfileFollowRefusal | null = null;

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
  private interpreterPreflight: import('./launch.js').InterpreterPreflightDetail | null = null;
  private startupDetail: import('./custody-backend.js').BrokerStartupDetail | null = null;
  private startupObserver: (() => import('./custody-backend.js').BrokerStartupDetail | null) | null = null;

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
    //
    // **B5 (c) widens it from the expected binding to EVERY tabled binding, and the widening
    // is forced by the follow.** Checking only `expectedProfile` was exactly right while §4.4
    // guaranteed the served binding equalled it. It no longer does: after §4.10's latch this
    // client follows onto whichever tabled binding the broker serves, so a binding with no
    // measured cost would now throw from `timeoutFor` on the *request* path — precisely the
    // failure mode this check exists to move to construction time. The one-binding check would
    // have kept passing while doing nothing; the property it names has to be the property the
    // code now depends on.
    const unmeasured = unmeasuredTabledBindings();
    if (unmeasured.length > 0) {
      throw new RangeError(
        `BrokerClient cannot compute a batch budget for execution profile binding(s) `
        + `${unmeasured.join(', ')}: no measured per-item cost. A client may follow its broker `
        + 'onto any tabled binding, so measure it (B5) before adding it to PROFILE_BINDINGS.');
    }
  }

  lastObservedBuildIdentity(): string | null {
    return this.observedBuildIdentity;
  }

  /**
   * The compared core this client was **constructed** against (§3.5.1).
   *
   * Exposed so `provider.ts` reports `dimensions`/`modelId` from the **same** value the
   * handshake gate compares against, rather than from a second copy that could drift from it.
   * A façade that advertised one profile while the client enforced another would misdescribe
   * every vector it returned.
   *
   * **That reasoning survives B5 (c) only because of what the follow guard admits.** The
   * façade's `dimensions` and `modelId` are synchronous `readonly` fields, fixed before any
   * connection exists, so they cannot track a binding change. They do not have to:
   * {@link profileFollowVerdict} refuses any peer that differs in a field a binding does not
   * determine, and `model` and `dimensions` are both in that residue. So a followed binding is
   * guaranteed to agree with this value on exactly the two fields the façade publishes. What
   * the façade must *not* keep reporting from here is the **binding** — see
   * {@link BrokerClient.servedBinding}.
   */
  expectedProfile(): ComparedCore {
    return this.config.expectedProfile;
  }
  get embeddingMode(): EmbeddingMode { return this.config.embeddingMode ?? 'gpu'; }
  get runtimeDirectory(): string { return this.config.runtimeDirectory; }
  get embeddingModeSource(): string { return this.config.embeddingModeSource ?? 'default'; }
  get embeddingModeConflict(): boolean { return this.lastProfileRefusalReason === 'mode_mismatch'; }
  get embeddingModeAnomaly(): string | undefined {
    return this.lastProfileRefusalReason === 'mode_mismatch'
      ? 'A broker of the other device class serves this realm (close the windows running the other mode).'
      : this.config.embeddingModeAnomaly;
  }

  /**
   * The compared core this client is operating on, or `null` if no connection has been
   * adopted yet.
   *
   * This — not {@link BrokerClient.expectedProfile} — is what a Phase-D write path records
   * alongside a vector (§13.1a(I)). For per-call attribution that cannot race a reconnect, use
   * {@link CallAttribution} instead; this getter answers "where is the client now", which is a
   * different question from "what produced these vectors".
   */
  servedProfile(): ComparedCore | null {
    return this.servedProfileValue;
  }

  /** {@link BrokerClient.servedProfile} as a label, or `null` before the first serve. */
  servedBinding(): BindingId | null {
    return this.servedProfileValue === null ? null : formatProfileBinding(this.servedProfileValue);
  }

  /** Why the follow guard last refused a peer (§4.4), or null. For arms and support. */
  lastProfileRefusal(): ProfileFollowRefusal | null {
    return this.lastProfileRefusalReason;
  }

  /** The generation this client validated, for tests and for §4.6's echo check. */
  validatedGeneration(): string | null {
    return this.connection?.validatedGeneration ?? null;
  }

  async close(): Promise<void> {
    this.closeRevision += 1;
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
   * Exactly one typed availability event is emitted on any completed non-`ok`
   * broker outcome, and none on success. A foreground caller that abandons a
   * still-running establishment has no broker outcome yet and emits nothing
   * (§9.1 item 20, Rev 51).
   *
   * `call` defaults to a fresh budget, so an ordinary caller gets exactly one event per call
   * and needs to know nothing about this parameter. A caller that decomposes **one** of its
   * own calls into several `embed()` calls — `provider.ts`'s >128 partition — passes one
   * budget across them, so item 20 is counted at the boundary the caller actually sees.
   *
   * `attribution`, when supplied, receives the binding this call's wire request was issued
   * under (§13.1a(I)). It is written immediately before the request is sent — so a call
   * refused locally reports no binding at all — and is read from the connection rather than
   * from the client, because only the former is a fact about *these* vectors. See
   * {@link CallAttribution}.
   *
   * CP-106 idle recovery permits one fresh establishment after a READY transport
   * closes. Its discovery/election/repair stages retain their existing bounds;
   * a second request loss fails closed, with no CPU fallback.
   */
  async embed(
    request: EmbedRequest,
    call: CallEvents = newCallEvents(),
    attribution?: CallAttribution,
  ): Promise<(Float32Array | null)[]> {
    return this.embedAttempt(request, call, attribution, true);
  }

  private async embedAttempt(
    request: EmbedRequest,
    call: CallEvents,
    attribution: CallAttribution | undefined,
    retryClosed: boolean,
  ): Promise<(Float32Array | null)[]> {
    const closeRevision = this.closeRevision;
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

    const connection = await this.ensureConnected(call, request.serviceClass, attribution, request.foregroundPatienceMs);
    if (connection === null) {
      if (attribution && !attribution.miss) attribution.miss = 'refused';
      return allNull();
    }

    // **The profile this connection is SERVED on — the operative profile for everything
    // below.** Read once, from the connection, so the request's declaration, the budget and
    // the vector contract cannot disagree with each other or with the peer.
    //
    // Reading `this.config.expectedProfile` here was correct while §4.4 guaranteed the two
    // equal. After B5 (c) it is a stale binding after a §4.10 latch, and each consumer would
    // be wrong in its own way: the request would declare a profile the peer is not running,
    // the budget would be keyed to the wrong per-item cost (fp16 38 ms/item against q8's
    // 300 — an 8× error in the direction that expires live work), and the vector contract
    // would validate against a profile that did not produce the vectors.
    const served = connection.servedProfile;
    const servedBinding = served.executionProvider === 'llamacpp-cuda' && (served.os as string) === 'linux'
      ? 'llamacpp-cuda-linux/q8_0' : formatProfileBinding(served);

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
      request.kind, texts.length, request.serviceClass, bindingCostKey(servedBinding, served.modelArtifactManifest),
    );

    let json: string;
    try {
      json = encodeEmbeddingRequest({
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        // The SERVED profile — what this connection's peer is actually running.
        //
        // **Nothing in the composed broker path validates this field today**, and that is
        // exactly why it has to be right rather than why it does not matter: `supervisor.ts`
        // checks `protocolVersion` and health state and never compares the request's profile,
        // and `worker-host.ts:1532` substitutes `generation.profile` on the inner hop, so
        // `worker.ts:449`'s comparison is against a value the host just supplied. The field is
        // therefore a **declaration** — the client's statement of the profile it believes it
        // is being served — read by a wire tee, a capture, or a future direct client→worker
        // connection. A stale declaration would not fail anywhere; it would be quietly false
        // in the one place a reader would go to find out what produced a vector.
        executionProfile: served,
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

    // §13.1a(I) — recorded HERE, at the last point before the write, so a call refused by any
    // of the local gates above reports no binding rather than one it never used.
    const producingAttribution = Object.freeze({ binding: servedBinding,
      modelArtifactManifest: served.modelArtifactManifest,
      tokenizerArtifactManifest: served.tokenizerArtifactManifest });
    if (attribution !== undefined) {
      attribution.binding = servedBinding;
      attribution.attribution = producingAttribution;
    }

    const arrival = await this.exchange(connection, requestId, json, localWaitMs);

    if (arrival.kind === 'ok') {
      if (arrival.vectors.length !== request.texts.length) {
        // A count disagreement is a broken peer, not a partial result. DD-18 admits no
        // partial shape, so this is all-null like any other failure.
        this.emitOnce(call, 'invalid_request');
        return allNull();
      }
      if (arrival.vectors.length > 0) this.lastProducedAttributionValue = producingAttribution;
      return [...arrival.vectors];
    }

    // A busy caller can miss the socket-close callback while the supervisor
    // retires normally. Reuse the ordinary shared establishment, including its
    // proof/READY/profile gates, then resend ONCE with a fresh request id and
    // per-connection attribution. Protocol refusals and explicit close() are
    // deliberately not this case. A recovered transport loss is not an outage.
    if (arrival.kind === 'closed' && retryClosed && closeRevision === this.closeRevision) {
      if (attribution) {
        attribution.binding = null;
        attribution.attribution = null;
        delete attribution.miss;
      }
      return this.embedAttempt(request, call, attribution, false);
    }

    // Input refusal is a call-local property, never evidence of an unavailable realm.
    const failure = arrival.kind === 'error' ? arrival.reason : 'unreachable';
    if (failure !== 'input_refused') this.emitOnce(call, failure);
    if (attribution) attribution.miss = arrival.kind === 'error' && arrival.reason === 'timeout' ? 'timeout'
      : arrival.kind === 'error' && arrival.reason === 'queue_full' ? 'queue_full' : 'refused';
    if (attribution) attribution.failure = arrival.kind === 'error' ? arrival.reason : 'unreachable';
    return allNull();
  }

  /* ----------------------------------------------------------------------- */
  /* Connection, discovery and the §4.4 prover                                */
  /* ----------------------------------------------------------------------- */

  /**
   * The connection this call will use, or null.
   *
   * The *establishment* is shared: at most one runs at a time, concurrent callers await the
   * same promise, and the reason a connection-level callback recorded belongs to all of them.
   * Each caller owns a {@link CallEvents} budget and emits a completed refusal once. When every
   * foreground caller has abandoned before a refusal completes, the establishment owns one
   * separate event budget so that late evidence is not lost; mere abandonment emits nothing.
   *
   * Foreground patience is {@link FOREGROUND_ESTABLISHMENT_PATIENCE_MS} from method entry. A
   * background caller deliberately awaits the whole establishment. Production stages have
   * local bounds, but no caller-level timer places one aggregate wall-clock bound over
   * discovery, election/repair, and start polling.
   */
  private async ensureConnected(
    call: CallEvents,
    serviceClass: ServiceClass,
    attribution?: CallAttribution,
    patienceMs?: number,
  ): Promise<LiveConnection | null> {
    // The foreground deadline begins at method entry, before even the ready
    // connection check. We install no timer when that check succeeds, but any
    // synchronous setup cost before the wait is still charged to this caller.
    // CP-stm-108: a per-call patience (an additional space's query kind) replaces the configured one.
    const foregroundDeadline = serviceClass === 'foreground'
      ? this.deps.nowMs() + (patienceMs ?? this.config.foregroundEstablishmentPatienceMs ?? FOREGROUND_ESTABLISHMENT_PATIENCE_MS)
      : null;

    for (;;) {
      const live = this.connection;
      if (live !== null && live.phase === 'ready') return live;

      const slot = this.establishConnection();

      // A call can arrive synchronously from an availability listener while a
      // late-refusal emit is in progress. It must neither join that settled
      // verdict and emit it twice nor start a successor before the old emit
      // completes. Awaiting the slot's `.finally()` then looping provides both.
      if (slot.settled) {
        await slot.promise;
        continue;
      }

      const releaseAwaiter = this.registerEstablishmentAwaiter(slot);
      let established: Establishment | typeof ESTABLISHMENT_ABANDONED;

      if (foregroundDeadline === null) {
        // Background work deliberately awaits the complete establishment so it receives and
        // emits the completed verdict. Its production stages have local bounds, but this
        // composite has no caller-level aggregate deadline: `startWaitMs` bounds only polling,
        // not discovery plus election/repair. Do not describe it as the whole-call bound.
        try {
          established = await slot.promise;
        } finally {
          releaseAwaiter();
        }
      } else {
        const remainingMs = Math.max(0, foregroundDeadline - this.deps.nowMs());
        if (remainingMs === 0) {
          releaseAwaiter();
          if (attribution) attribution.miss = 'service_starting';
          return null;
        }

        let timer: ReturnType<typeof setTimeout> | null = null;
        const abandoned = new Promise<typeof ESTABLISHMENT_ABANDONED>((resolve) => {
          timer = setTimeout(() => {
            // Release synchronously BEFORE publishing abandonment. If the
            // establishment settles in the same turn, it sees the truthful zero
            // and owns a refused verdict rather than letting it disappear.
            releaseAwaiter();
            resolve(ESTABLISHMENT_ABANDONED);
          }, remainingMs);
        });

        try {
          established = await Promise.race([slot.promise, abandoned]);
        } finally {
          if (timer !== null) clearTimeout(timer);
          // Idempotent: the timer may already have released this caller.
          releaseAwaiter();
        }

        if (established === ESTABLISHMENT_ABANDONED) {
          if (attribution) attribution.miss = 'service_starting';
          return null;
        }
      }

      if (established.status === 'connected') return established.connection;

      this.emitOnce(call, established.reason);
      return null;
    }
  }

  /**
   * Register one caller able to own the slot's eventual verdict.
   *
   * The returned release is idempotent so timeout and `finally` may both invoke
   * it without a double decrement. Once timeout releases it, the abandoned
   * caller's later continuation cannot affect the count again.
   */
  private registerEstablishmentAwaiter(slot: EstablishmentSlot): () => void {
    slot.liveAwaiters += 1;
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      slot.liveAwaiters -= 1;
    };
  }

  /**
   * §4.3's connect path, at most one at a time.
   *
   * The slot is cleared in `finally` and only if it is still this establishment's, so a call
   * that begins after this one settles starts a fresh attempt rather than re-reading a stale
   * answer — §4.3's *"reads `R/endpoint` and `R/token` together immediately before each
   * connection attempt"* forbids reusing a completed one.
   */
  private establishConnection(): EstablishmentSlot {
    const existing = this.establishment;
    if (existing !== null) return existing;

    const slot: EstablishmentSlot = {
      promise: undefined as unknown as Promise<Establishment>,
      events: newCallEvents(),
      liveAwaiters: 0,
      settled: false,
    };

    const settle = (
      established: Establishment,
      beforeEmit?: () => void,
    ): Establishment => {
      // Set first: the caller-supplied diagnostic sink or an availability listener may
      // synchronously launch another embed. That caller must wait through this slot's
      // `finally`, not join a verdict already being published.
      slot.settled = true;
      beforeEmit?.();
      if (established.status === 'refused' && slot.liveAwaiters === 0) {
        this.emitOnce(slot.events, established.reason);
      }
      return established;
    };

    // Build the complete promise before publishing the slot, and defer `establishOnce` itself
    // one microtask. Publication therefore precedes both the promise's settlement and the
    // establishment's synchronous prefix: a re-entrant observer can see neither an undefined
    // promise nor a false `null` establishment while that prefix runs.
    slot.promise = Promise.resolve()
      .then(() => this.establishOnce())
      .then(
        (established) => settle(established),
        (error: unknown) => settle(
          { status: 'refused', reason: 'unreachable' },
          () => { this.reportUnexpectedEstablishmentRejection(error); },
        ),
      )
      .finally(() => {
        // The establishment-owned late verdict above completes before this
        // clear. A re-entrant/new caller therefore cannot start a successor
        // establishment while the old slot's own emit path is unfinished.
        if (this.establishment === slot) this.establishment = null;
      });
    this.establishment = slot;
    return slot;
  }

  /**
   * Preserve diagnosis when an internal throw is converted to DD-18's all-null refusal.
   *
   * The distinct kind says that typed establishment control flow failed without copying an
   * arbitrary message or stack into the content-free channel. A broken diagnostic sink is
   * swallowed here as it is at profile: allowing it to reject the replacement promise would
   * recreate the silent no-verdict failure this report exists to prevent.
   */
  private reportUnexpectedEstablishmentRejection(error: unknown): void {
    try {
      this.config.onDiagnostic?.({
        kind: 'establishment_rejected',
        thrown: error instanceof Error ? 'error' : 'non_error',
      });
    } catch {
      // Availability still has to report the original establishment failure.
    }
  }

  /** One establishment: discover, optionally elect and wait, and report what happened. */
  private async establishOnce(): Promise<Establishment> {
    // Current establishment only. A previous worker-side observation cannot
    // survive a later generic starting/wait failure that skips heavy preflight.
    this.startupDetail = null;
    // One record per establishment — the scope the old client-global latch actually had.
    const attempt: Attempt = { reason: null, opened: null };

    /** The recorded reason wins: the handshake knows *why*, the mapping only knows *that*. */
    const refused = (fallback: AvailabilityReason): Establishment => {
      // One failure-time read, not a poller or a static startRefusal/lifetime latch.
      if (process.platform === 'linux' && this.startupDetail === null) {
        try {
          if (!this.startupObserver) {
            // A fresh borrower may only wait for an already-starting peer; it
            // still needs the failure-time read, not full channel construction.
            const linux = require('./adapter-linux.js') as typeof import('./adapter-linux.js');
            const custody = new linux.LinuxCustody(this.config.runtimeDirectory,
              this.config.expectedProfile.executionProvider === 'llamacpp-cuda' ? 'llama' : 'cpu');
            this.startupObserver = () => custody.readStartupDetail();
          }
          this.startupDetail = this.startupObserver() ?? null;
        } catch { /* generic unavailable, never stale observation-derived detail */ }
      }
      return { status: 'refused', reason: attempt.reason ?? fallback };
    };

    const joinOnly = brokerJoinOnly();
    if (joinOnly === 'invalid') return { status: 'refused', reason: 'broker_join_only_invalid' };
    // SAMS-01 round 2: no record in a runtime folder is read, and no endpoint named there is
    // dialled, before the folder is known to qualify. Join-only included; nothing is created.
    // `unavailable`, as for a blocked election: a deliberate refusal, not a channel fault. (A
    // reason of its own would extend EmbeddingBrokerReason in src/types.ts, which is inside the
    // pinned search-reader closure.)
    if (await this.runtimeFolderRefusal() !== null) return refused('unavailable');
    if (this.deps.beforeEstablish && !await this.deps.beforeEstablish()) return refused('unavailable');

    let result = await this.discoverOnce(attempt);
    // One gate before BOTH election and repair, including test seams and every space.
    // A later recovery call discovers afresh; absence is not a permanent composition refusal.
    if (joinOnly && result.status !== 'connected') return { status: 'refused', reason: attempt.reason ?? 'broker_absent_join_only' };

    // §4.3's auto-start, composition element (e). ONE election per establishment.
    //
    // Exactly once per establishment, not per client: no loop returns to this
    // branch, so a second no_supervisor after election falls through to refusal.
    // The CP-106 READY-transport-close exception may start one fresh establishment
    // from embedAttempt; it never retries a completed startup/repair refusal.
    // The counting election seam tests this bound, not merely the final failure.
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
      result = await this.awaitStartedSupervisor(autoStart, attempt, false);
    } else if (autoStart !== undefined && this.isInitialStartTransient(result)) {
      // A valid pair plus one of these three statuses means a supervisor may be
      // in its establishment window. Wait before repair triage: starting and
      // busy peers are affirmatively live, while a connect timeout is only
      // evidence that this caller stopped waiting for its own connect.
      result = await this.awaitStartedSupervisor(
        autoStart,
        attempt,
        this.provesLivePeer(result),
      );
    } else if (autoStart !== undefined && result.status !== 'connected') {
      // §4.10's DD-10 repair actor, and an `else if` rather than a second `if` — **one heavy
      // recovery action per establishment, never two.**
      //
      // The branches are genuine alternatives. `shouldAutoStart` fires only on
      // `no_supervisor` (or Linux's narrowly recoverable torn pair); repair is for a pair that is present
      // and whose supervisor is dead, hung, or stuck `draining`. A call cannot need both, and
      // sequencing them would spend an election *and* a repair — lock wait, two probes, the
      // M-3 gap, a termination and a successor spawn — inside one establishment.
      // A failed establishment remains final for this call; the READY-transport-
      // close resend in embedAttempt does not retry that refusal.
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
        result = await this.awaitStartedSupervisor(autoStart, attempt, false);
      }
    }

    if (result.status === 'connected') {
      const adopted = this.connection;
      if (adopted !== null && adopted.phase === 'ready') {
        this.adoptServedProfile(adopted);
        this.startupDetail = null;
        return { status: 'connected', connection: adopted };
      }
      // Proven and healthy, but the socket did not survive to request traffic.
      return refused('unreachable');
    }

    // §9.1 item 9(c): the client-side live fail-closed path. Absent, truncated or malformed
    // token records reach here as `records_unusable` / `no_supervisor` and become exactly one
    // typed availability event per awaiting call.
    //
    // `endpoint_busy` joins `not_ready` on the `unavailable` side, and the distinction is the
    // one this file already draws: `unreachable` says nothing answered, `unavailable` says
    // something answered and is not serving this call. A busy peer is the second — the channel
    // is sound and the endpoint is live. Reporting `unreachable` for it would tell a caller the
    // opposite of what the peer just said about itself.
    //
    // **`endpoint_connect_timeout` is deliberately NOT `proven`, and this is one of the two
    // sites the compiler will not flag** — a `===` chain admits a new member silently, so both
    // are named in the CP and armed rather than left to review. The entailment `proven` rests
    // on is *a live peer affirmatively said something*: `not_ready` carries a proven
    // {@link HealthObject}, and `endpoint_busy` carries §4.4's typed frame. A connect that
    // never resolved carries neither, so it takes the `unreachable` side — which is also the
    // honest reading of `AvailabilityReason.unreachable`'s own contract, *"discovery or connect
    // found nothing serving"*. Adding a tenth reason for it was rejected: `brokerRealmReason`
    // maps all nine onto one realm condition, so a tenth would cost a compile error at that
    // exhaustive switch and buy a distinction no consumer can act on.
    const proven = result.status === 'not_ready' || result.status === 'endpoint_busy'
      || result.status === 'proven_peer_closed' || result.status === 'protocol_incompatible';
    return refused(proven ? 'unavailable' : 'unreachable');
  }

  /**
   * Promote an adopted connection's served profile to this client's operative one, and emit
   * `profile_changed` if that moved the binding.
   *
   * ## Called at adoption, and only there
   *
   * {@link BrokerClient.onHealth} is where the served profile is *learned*, and it is the
   * wrong place to promote from: it also runs for {@link BrokerClient.probeForLiveness}, whose
   * connection is released before the answer is returned and never carries a request. A client
   * would then report — and announce — an operative binding taken from a connection it threw
   * away. Adoption is the point at which a connection becomes the one requests are written on.
   *
   * ## `from` before the first serve is the EXPECTATION, and that is the honest answer
   *
   * A client constructed against `webgpu/fp16` whose very first connection is served `cpu/q8`
   * — the broker latched before this process started — has changed binding in every sense its
   * caller cares about, and the binding it moved *from* is the one it asked for. Seeding the
   * comparison with `expectedProfile` is what makes that first-connection case emit. The
   * public {@link BrokerClient.servedProfile} getter still answers `null` there, because
   * "nothing served yet" and "served the expected binding" are different facts and a getter
   * named `served` must not conflate them.
   *
   * ## Comparing bindings rather than cores is complete here, not a shortcut
   *
   * Two admitted cores that share a binding are necessarily identical: the follow guard
   * refuses `same_binding_core` for anything else. So a binding-level comparison misses no
   * admissible change, and it is the comparison whose result the event can carry as a closed
   * {@link BindingId} rather than as text.
   */
  private adoptServedProfile(connection: LiveConnection): void {
    const previous = this.servedProfileValue ?? this.config.expectedProfile;
    this.servedProfileValue = connection.servedProfile;

    const from = formatProfileBinding(previous);
    const to = formatProfileBinding(connection.servedProfile);
    if (from === to) return;

    // A diagnostic sink must not recategorize a proven ready connection as unavailable. This
    // is especially load-bearing now that `establishConnection` converts an unexpected throw
    // into DD-18's all-null refusal: letting the sink escape would report a healthy broker as
    // failed. Production's sink is itself non-throwing; injected sinks are still contained.
    try {
      this.config.onDiagnostic?.({
        kind: 'profile_changed',
        from,
        to,
        generation: connection.validatedGeneration,
      });
    } catch {
      // The profile adoption and successful connection remain authoritative.
    }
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

  /** Internal launch detail, not a new health reason or lifetime refusal. */
  lastInterpreterPreflight(): import('./launch.js').InterpreterPreflightDetail | null {
    return this.interpreterPreflight;
  }
  /** Provider-local current observation; Windows never reports a Linux detail. */
  get startup_detail(): import('./custody-backend.js').BrokerStartupDetail | undefined {
    return this.startupDetail ?? undefined;
  }

  /**
   * SAMS-01 round 2: why this client may not read its runtime folders, or `null`. Windows
   * production compositions only ({@link BrokerClientConfig.runtimeFolders}); nothing is
   * created. The adapter import is dynamic and string-literal for the reason `loadPlatform`'s is.
   */
  private async runtimeFolderRefusal(): Promise<string | null> {
    const folders = this.config.runtimeFolders;
    if (folders === undefined || folders.length === 0 || process.platform !== 'win32') return null;
    try {
      const win32 = await import('./adapter-win32.js');
      const inspected = win32.inspectRuntimeFolders(folders);
      return inspected.ok ? null : (inspected.reason ?? 'runtime folder refused');
    } catch (error) {
      return `runtime folder check unavailable: ${(error as Error).message}`;
    }
  }

  private async loadPlatform(): Promise<import('./adapter.js').BrokerPlatformAdapter> {
    if (process.platform === 'win32') {
      const win32 = await import('./adapter-win32.js');
      return { platform: 'win32', custody: win32.createWindowsCustodyBackend(), channel: win32.createWindowsChannelAdapter() };
    }
    const { linuxStartupDetail } = await import('./custody-backend.js');
    let linux: typeof import('./adapter-linux.js');
    try { linux = await import('./adapter-linux.js'); }
    catch (error) { this.startupDetail = linuxStartupDetail('linux_kernel_capability_unavailable', true); throw error; }
    try {
      const custody = new linux.LinuxCustody(this.config.runtimeDirectory,
        this.config.expectedProfile.executionProvider === 'llamacpp-cuda' ? 'llama' : 'cpu');
      const channel = new linux.LinuxChannel(custody);
      this.startupObserver = () => custody.readStartupDetail();
      return { platform: 'linux', custody, channel };
    } catch (error) { this.startupDetail = linuxStartupDetail('linux_runtime_directory_unavailable', true); throw error; }
  }

  /**
   * Whether this discovery result is the one §4.3 answers by electing.
   *
   * Windows keeps `no_supervisor` only. Linux also admits a structurally torn
   * pair to the SAME lease-held owner re-probe, never to unguarded issuance.
   *
   * - `endpoint_unreachable` is *not* included, though `discovery.ts`'s own comment on that
   *   member says *"Auto-start is the §4.3 answer."* Records exist, so something published an
   *   endpoint; deciding it is dead is §4.11.3's repair — under the election lock, after a
   *   stable-snapshot re-probe, with three-valued liveness. A client that elected here would
   *   fork the singleton against a supervisor that was merely slow. Queued for the CP as a
   *   text-versus-text divergence rather than resolved by an implementer.
   * - Corrupt records still refuse. Linux's one-valid/one-absent pair is different:
   *   an elector can die after clearing the idle marker and writing only token.
   *   No new owner received C; an irreversible retired/null predecessor still
   *   proves model safety. The elector rechecks ownership under the lease before
   *   any mutation and separately refuses a malformed generations record. A live
   *   or unknown older owner cannot be bypassed by this ingress. Windows keeps
   *   its existing policy; malformed token/endpoint content does not use it.
   *
   * The `reconnectsUsed` check is §4.7's shared budget made structural: *"That reread is
   * distinct from but **not additive to** the connect-and-start retry."* A `no_supervisor`
   * first read costs no reconnect and may elect. D-2 can now reach `no_supervisor` with one
   * reconnect spent when a torn first pair disappears before its fresh reread; this guard is
   * what keeps that path from converting the already-spent allowance into election authority.
   * Linux's torn-pair exception follows discovery's spent paired reread, which
   * may follow a failed probe if the pair tore between reads. It intentionally
   * permits this election after that discovery budget; the existing straight-line
   * branch still performs only one heavy recovery action in this establishment.
   */
  private shouldAutoStart(result: DiscoveryResult): boolean {
    if (result.status === 'no_supervisor') return result.reconnectsUsed === 0;
    if (process.platform !== 'linux' || result.status !== 'records_unusable') return false;
    const token = readToken(this.config.runtimeDirectory, this.deps.verifyAcl);
    const endpoint = readEndpoint(this.config.runtimeDirectory, this.deps.verifyAcl);
    return (token.status === 'ok' && endpoint.status === 'absent')
      || (token.status === 'absent' && endpoint.status === 'ok');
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
    livePeerAlreadyObserved: boolean,
  ): Promise<DiscoveryResult> {
    const deadline = this.deps.nowMs() + config.startWaitMs;
    const pollMs = config.startPollMs ?? DEFAULT_START_POLL_MS;
    let observedLivePeer = livePeerAlreadyObserved;

    for (;;) {
      const result = await this.discoverOnce(attempt);
      if (this.provesLivePeer(result)) observedLivePeer = true;
      if (!this.stillStarting(result, observedLivePeer)) return result;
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
  private isInitialStartTransient(result: DiscoveryResult): boolean {
    return result.status === 'endpoint_busy'
      || result.status === 'endpoint_connect_timeout'
      || (result.status === 'not_ready' && result.health.state === 'starting');
  }

  /** A status that proves a peer was alive, independently of whether it was ready. */
  private provesLivePeer(result: DiscoveryResult): boolean {
    return result.status === 'endpoint_busy' || result.status === 'not_ready'
      || result.status === 'proven_peer_closed' || result.status === 'protocol_incompatible';
  }

  private stillStarting(result: DiscoveryResult, observedLivePeer: boolean): boolean {
    // Before a live peer is observed, these may be the publication window of a
    // supervisor just spawned by this or another client. Afterwards they mean
    // that proven peer went away, so waiting the rest of the bound is inverted.
    if (result.status === 'no_supervisor' || result.status === 'endpoint_unreachable') {
      return !observedLivePeer;
    }
    // §4.4's typed capacity refusal is a *wait* condition, for the same reason `starting` is:
    // the peer is alive and the condition clears on its own as pre-handshake connections are
    // admitted or time out. Returning at once would convert a transient cap into a failed
    // call, which is precisely the too-short-constant failure this method's header records
    // against a fixed sleep — and here the peer has explicitly said so rather than merely
    // being slow.
    if (result.status === 'endpoint_busy') return true;
    // **The second non-exhaustive `===` site, and the one whose omission would be silent.**
    // A connect abandoned at its bound is the same *kind* of condition as a typed capacity
    // refusal — transient, cleared by the peer's own accept loop — and a supervisor this
    // client just elected is precisely where it occurs: §4.8 has it bind its endpoint before
    // the model load, so a burst of clients can saturate its pre-created instances while it is
    // still coming up. Returning here would convert that into a hard failure on the one path
    // §4.7 wrote its bounded wait for. The wait is bounded by `startWaitMs` either way, so a
    // peer that never frees an instance still ends the poll — it just ends it on the caller's
    // budget rather than on the first blocked connect.
    if (result.status === 'endpoint_connect_timeout') return true;
    return result.status === 'not_ready' && result.health.state === 'starting';
  }

  /** Fixed, client-owned metadata proof; neither counted recovery root has been entered. */
  private async prepareInterpreter(config: AutoStartConfig): Promise<import('./launch.js').InterpreterQualification> {
    if (process.platform === 'linux') { this.startupDetail = null; this.startupObserver = null; }
    const launch = await import('./launch.js');
    const qualified = await launch.qualifyBrokerInterpreter({
      interpreterPath: config.interpreterPath, buildIdentity: config.buildIdentity,
      spawn: this.deps.interpreterProbeSpawn ?? ((probe) => {
        const child = Bun.spawn([...probe.commandLine], {
          cwd: probe.cwd, env: { ...probe.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        });
        return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => { child.kill(); } };
      }),
    });
    this.interpreterPreflight = qualified.ok ? null : qualified.detail;
    if (process.platform === 'linux' && !qualified.ok) {
      const detail = await import('./custody-backend.js');
      this.startupDetail = detail.linuxStartupDetail('linux_interpreter_unavailable', qualified.detail.retryable);
    }
    return qualified;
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
    if (process.platform !== 'win32' && process.platform !== 'linux') return { status: 'failed', detail: 'no_platform_composition' };

    try {
      const qualified = await this.prepareInterpreter(config);
      if (!qualified.ok) return { status: 'failed', detail: qualified.detail.cause, preflight: qualified.detail };
      const [election, platform, monitor] = await Promise.all([
        import('./election.js'),
        this.loadPlatform(),
        // §4.11.5's under-lock re-probe uses the MONITOR's tree instrument, not a second
        // implementation of it. `createCustodyTreeOps` disposes every handle it opens, which
        // is what stops the probe becoming the thing that keeps the job object alive — a
        // liveness check that reports `alive` because it is holding the tree open would make
        // this gate permanently true and deadlock the singleton it protects.
        import('./monitor.js'),
      ]);

      const custody = platform.custody;
      if (custody.platform === 'linux') {
        this.startupDetail = custody.preflight();
        if (this.startupDetail) return { status: 'failed', detail: this.startupDetail.cause };
      }
      const outcome = await election.elect(request, {
        // One backend instance for both, so the lease and the spawn address the same tree.
        lock: election.createCustodyElectionLock(custody),
        liveness: election.createElectionLiveness({
          treeLiveness: (dir) => monitor.createCustodyTreeOps(custody).treeLiveness(dir),
          probe: (endpoint, token) => this.probeForLiveness(endpoint, token),
          verifyAcl: this.deps.verifyAcl,
          inspectAbsentPair: custody.platform === 'linux',
        }),
        spawn: election.createSupervisorSpawn(supervisorSpawnConfig(config, qualified.proof), custody),
        failureBound: config.failureBound,
        nowMs: this.deps.nowMs,
        verifyAcl: this.deps.verifyAcl,
        ...windowsRuntimeQualification(platform, this.config.runtimeFolders),
        ...(platform.platform === 'linux' ? { freshEndpoint: () => platform.channel.freshEndpointName(),
          beforeIssue: () => {
            const proof = platform.custody.modelOwnerProof();
            if (!proof) throw new Error('linux_model_owner_unresolved');
            platform.custody.cleanupProvedDeadSocket(proof);
          },
          validateModelOwnerProof: (proof: import('./custody-backend.js').LinuxModelOwnerProof) => platform.custody.validateModelOwnerProof(proof) } : {}),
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
    if (process.platform !== 'win32' && process.platform !== 'linux') return { status: 'not_repaired', reason: 'no_platform_composition' };

    try {
      const qualified = await this.prepareInterpreter(config);
      if (!qualified.ok) return { status: 'not_repaired', reason: qualified.detail.cause, preflight: qualified.detail };
      const [election, platform, monitorModule] = await Promise.all([
        import('./election.js'),
        this.loadPlatform(),
        import('./monitor.js'),
      ]);

      const custody = platform.custody;
      if (custody.platform === 'linux') {
        this.startupDetail = custody.preflight();
        if (this.startupDetail) return { status: 'not_repaired', reason: this.startupDetail.cause };
      }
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
              inspectAbsentPair: custody.platform === 'linux',
            }),
            spawn: election.createSupervisorSpawn(supervisorSpawnConfig(config, qualified.proof), custody),
            failureBound: config.failureBound,
            nowMs: this.deps.nowMs,
            verifyAcl: this.deps.verifyAcl,
            ...windowsRuntimeQualification(platform, this.config.runtimeFolders),
            ...(platform.platform === 'linux' ? { freshEndpoint: () => platform.channel.freshEndpointName(),
              beforeIssue: () => {
                const proof = platform.custody.modelOwnerProof();
                if (!proof) throw new Error('linux_model_owner_unresolved');
                platform.custody.cleanupProvedDeadSocket(proof);
              },
              validateModelOwnerProof: (proof: import('./custody-backend.js').LinuxModelOwnerProof) => platform.custody.validateModelOwnerProof(proof) } : {}),
          },
          // The genuine `MonitorStep` crosses into this file's structural restatement here,
          // and this is the one place `tsc` checks the two agree.
          note: (step: MonitorStep) => { this.repairTrace.push(step); },
          ...(this.deps.verifyAcl === undefined ? {} : { verifyAcl: this.deps.verifyAcl }),
        },
      );

      // **Only `repaired` means a supervisor is coming up.** `repair_incomplete` explicitly
      // started none (§4.11.3: *"If death cannot be verified, no successor is started"*), and
      // `successor_not_started` reached repair but elected nobody. Treating it as "started" would
      // put this client into a bounded wait for a supervisor nobody elected.
      // SAMS-01 round 2: a refused runtime folder keeps its own repair reason on both routes,
      // under the monitor's lease before any probe, or at the successor's election.
      if (outcome.status === 'successor_not_started' && outcome.successor.status === 'runtime_directory_refused') {
        return { status: 'not_repaired', reason: 'runtime_directory_refused' };
      }
      return outcome.status === 'repaired'
        ? { status: 'repaired' }
        : { status: 'not_repaired', reason: outcome.status };
    } catch (error) {
      return { status: 'not_repaired', reason: (error as Error).message };
    }
  }

  /**
   * Connect, bounded — and dispose of a connection that arrives after the bound.
   *
   * ## The gap this closes, measured
   *
   * §4.4's handshake deadline is armed in {@link BrokerClient.probe} *after* `connect`
   * resolves, so until this method existed the connect itself was unbounded from the client's
   * side. On Windows that is not theoretical: a connect against a named pipe with no free
   * instance does **not** fail — it blocks inside `WaitNamedPipeW` and was measured returning
   * `ECONNREFUSED` at **30,005.57 ms** (evidence §b6 §2).
   *
   * A stall that long exceeds **every** foreground budget on `webgpu/fp16` (its largest is
   * 11,120 ms) and every *scalar* budget on CPU/q8 — query 14,600, document 16,400,
   * `document_batch(1)` 16,850 ({@link foregroundBudgetMs}'s own table). So one saturated
   * listener could hold such a caller past its whole budget inside a single syscall, with no
   * availability event and nothing in the trace. Only CPU/q8's large batches carry a budget
   * longer than the stall (`document_batch(128)` is 74,000 ms) — and there the stall still buys
   * nothing, because no handshake was begun.
   *
   * The figure is stated this way because the shorter form was wrong: the brief that
   * commissioned this method called 14,600 ms *"§4.7's largest foreground budget"*, and it is
   * the **smallest** (evidence §b8 §7).
   *
   * ## The bound is the handshake deadline, and shares its knob deliberately
   *
   * `handshakeTimeoutMs ?? HANDSHAKE_DEADLINE_MS` — the same expression
   * {@link BrokerClient.probe} arms its deadline with. Two separate values would let a
   * configuration make the connect bound longer than the handshake it precedes, which is the
   * ordering §4.11.3's {@link M3_REPROBE_GAP_UNREACHABLE_MS} derivation depends on. One knob
   * also means an arm that shortens the handshake shortens this, rather than having to know
   * about a second constant that did not exist when it was written.
   *
   * ## Abandonment must DISPOSE, not merely stop waiting
   *
   * The promise is abandoned; the connect is not cancelled — no such operation exists at this
   * seam, and {@link BrokerClientDependencies.connect} is injected, so this method cannot
   * reach the socket before it resolves. What it can do is arrange for the socket to be
   * destroyed the moment it appears. Skipping that would leak a descriptor **and** a pipe
   * instance on the peer — and the peer is by hypothesis a listener already short of
   * instances, so the leak would deepen exactly the condition that produced it.
   *
   * The disposal is attached to the connect's own promise rather than to the race's result,
   * because after the bound fires nothing is reading the race any more. `pending.catch` is
   * live for the same reason and not defensive habit: a connect that *rejects* after
   * abandonment has no reader left, and an unhandled rejection in a client's failure path is a
   * second fault reported instead of the first.
   */
  private async connectWithin(endpoint: string): Promise<
    { readonly ok: true; readonly socket: Socketish }
    | { readonly ok: false; readonly outcome: ProbeOutcome }
  > {
    const boundMs = this.config.handshakeTimeoutMs ?? HANDSHAKE_DEADLINE_MS;
    let abandoned = false;

    const pending = this.deps.connect(endpoint).then((socket) => {
      if (abandoned) { try { socket.destroy(); } catch { /* already gone */ } }
      return socket;
    });
    pending.catch(() => { /* see the header: a late failure has no reader */ });

    // Assigned synchronously by the executor, mirroring `probe`'s `settle!` — the timer must
    // be a `const` the `finally` can clear on every path, including the one that throws.
    let expire!: () => void;
    const expiry = new Promise<typeof CONNECT_EXPIRED>((resolve) => {
      expire = () => { resolve(CONNECT_EXPIRED); };
    });
    // **NOT `unref`'d, and this module already knew why.**
    //
    // {@link BrokerClient.awaitStartedSupervisor}'s poll timer states the rule: *"Deliberately
    // NOT unref'd, unlike this module's other timers. Those coexist with a live socket that
    // holds the loop open; here there is no socket."* This timer is the other member of that
    // class — it runs *before* the connect resolves, so by construction there is no socket and
    // frequently nothing else ref'd at all.
    //
    // It was written `unref`'d, by copying the handshake deadline four lines below — which is
    // safe there precisely because a socket exists by then. **Measured**: against a connect
    // that never resolves, the bound never fired and `embed()` hung past 75 s with no output
    // after `connect #1 issued` (evidence §b8 §3). A bound that cannot fire is worse than no
    // bound: the 30 s stall it was written to cap becomes unbounded.
    //
    // Nothing is leaked by holding the loop: `clearTimeout` runs in the `finally` on every
    // path, so the timer's life is at most one connect bound.
    const timer = setTimeout(expire, boundMs);

    try {
      const settled = await Promise.race([pending, expiry]);
      if (settled === CONNECT_EXPIRED) {
        abandoned = true;
        // Content-free, and deliberately not the bound's value: §13.1a (J) keeps details a
        // closed vocabulary, and every sibling detail in this file is a phrase.
        return { ok: false, outcome: { status: 'connect_timeout', detail: 'connect deadline' } };
      }
      return { ok: true, socket: settled };
    } catch (error) {
      // The platform gave up on its own — on Windows, thirty seconds with no free instance.
      // That is a listener that is not accepting, and it stays `unreachable` (repair-eligible).
      if (process.platform === 'linux') {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOSYS') {
          const { linuxStartupDetail } = await import('./custody-backend.js');
          this.startupDetail = linuxStartupDetail('linux_kernel_capability_unavailable', true);
          return { ok: false, outcome: { status: 'connect_timeout', detail: 'Linux connection witness unavailable' } };
        }
        if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
          return { ok: false, outcome: { status: 'connect_timeout', detail: 'Linux backlog non-observation' } };
        }
        return { ok: false, outcome: { status: 'unreachable', detail: 'Linux connection failed' } };
      }
      return { ok: false, outcome: { status: 'unreachable', detail: (error as Error).message } };
    } finally {
      clearTimeout(timer);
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
    const connected = await this.connectWithin(endpoint);
    if (!connected.ok) return connected.outcome;
    const socket = connected.socket;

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
      closedArrival: 'lost',
      nonceC,
      nonceS: null,
      health: null,
      // The expectation until a peer publishes something this client may follow onto. See
      // `LiveConnection.servedProfile`: no request can be written before `'ready'`, so this
      // seed is never the profile a vector is produced or validated under.
      servedProfile: this.config.expectedProfile,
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
      onFatal: (error) => {
        if (connection.phase === 'ready' && error.reason === 'partial_write') {
          this.drop(connection, 'closed');
          return;
        }
        const postProofWrite = connection.phase === 'awaiting_health' && error.reason === 'partial_write';
        this.failHandshake(connection, postProofWrite ? 'proven_peer_closed' : 'proof_failed',
          postProofWrite ? 'outbound write failed after server proof' : 'framing error');
      },
      onClose: () => {
        if (connection.phase === 'ready') {
          this.drop(connection, 'closed');
          return;
        }
        const postProof = connection.phase === 'awaiting_health';
        this.failHandshake(connection, postProof ? 'proven_peer_closed' : 'unreachable',
          postProof ? 'closed after server proof' : 'peer closed');
      },
    });

    const deadline = setTimeout(
      () => { this.failHandshake(connection, 'unreachable', 'handshake deadline'); },
      // The literal `5_000` stood here through Rev 45. It is the constant's value, and now that
      // {@link BrokerClient.connectWithin} bounds the connect with the same expression, the two
      // being one value is load-bearing rather than incidental — so it is named, not repeated.
      this.config.handshakeTimeoutMs ?? HANDSHAKE_DEADLINE_MS,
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
   * The extra connect this costs is bounded and paid only when a complete pair
   * is present under the lock. Windows reaches this only by a cold-start race;
   * Linux also admits a structurally torn pair to its model-owner re-probe.
   * Absent/torn pairs have no connectable endpoint and cost no probe here.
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
    // §4.4's typed capacity refusal, tested BEFORE the flight-2 parse — and the order is the
    // security-bearing part, in both directions.
    //
    // Tested first, because `parseHandshakeServerProof` would reject this frame as a malformed
    // flight 2 → `proof_failed` → `unproven_peer` at discovery, which is REPAIR-ELIGIBLE. A
    // supervisor that correctly announced it was at its connection cap would be classified
    // exactly as an endpoint squatter and become a candidate for termination — the audit's
    // B-1, arriving by a second route.
    //
    // Tested EXACTLY, because this is the one classification that is not repair-eligible. A
    // loose match would let any peer that can write approximate JSON claim immunity from
    // repair. `isSupervisorBusy` requires the precise object and this build's
    // `protocolVersion`; everything else falls through to the parse below and is still
    // `proof_failed`. The fail direction is toward suspicion, never away from it.
    if (isSupervisorBusy(json)) {
      this.failHandshake(connection, 'busy', 'peer at pre-handshake capacity');
      return;
    }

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
      .catch(() => {
        this.failHandshake(connection,
          connection.phase === 'awaiting_health' ? 'proven_peer_closed' : 'unreachable',
          'flight 3 write failed');
      });
  }

  /**
   * Flight 4 — the send gates of §4.4, applied before any text can be written.
   *
   * *"A client sends text only after both proofs verify, `state` is `ready`,
   * `protocolVersion` matches, and `executionProfile` is exact-equal."* `buildIdentity` is
   * recorded and is **not** a gate (§9.1 item 3's positive assertion).
   *
   * **B5 (c) replaces the last of those four clauses**, and only that one: exact equality
   * against the client's expectation becomes membership in `PROFILE_BINDINGS` plus equality of
   * everything a binding does not determine, with the served profile then carried on the
   * connection. The clause's *purpose* — no silent mixing of two embedding configurations — is
   * what the replacement preserves; see {@link profileFollowVerdict} for the five refusals and
   * for the one field a binding *change* leaves to the worker to establish. Queued for Rev 46 as a
   * text-versus-text divergence: §4.4's sentence still says "exact-equal".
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
    if (!parsed.ok) {
      if ('incompatibleProtocol' in parsed) {
        this.settle(connection, { status: 'protocol_incompatible', detail: 'protocolVersion mismatch' });
        recordReason(connection.attempt, 'refused_profile');
        this.drop(connection, 'lost');
      } else this.failHandshake(connection, 'proof_failed', 'malformed health');
      return;
    }
    const health = parsed.value;

    this.observedBuildIdentity = health.buildIdentity;
    connection.health = health;
    connection.pendingToken = null;

    if (health.state !== 'ready' || health.executionProfile === null) {
      // Proven and reachable but not serving. §4.11.4: a mutually proven responsive endpoint
      // is NOT repair-eligible, so this is `not_ready`, never `proof_failed`.
      this.settle(connection, { status: 'not_ready', health });
      this.drop(connection, 'lost');
      return;
    }

    const verdict = profileFollowVerdict(this.config.expectedProfile, health.executionProfile, this.embeddingMode);
    if (verdict.status === 'refused') {
      // Recorded so an arm can tell WHICH refusal fired. `refused_profile` is the availability
      // reason for this branch *and* for the `protocolVersion` branch above, so an arm that
      // only observed the event could not distinguish a guard refusing for the right reason
      // from one refusing for the wrong one — and both would be green.
      this.lastProfileRefusalReason = verdict.reason;
      this.settle(connection, { status: 'not_ready', health });
      recordReason(connection.attempt, 'refused_profile');
      this.drop(connection, 'lost');
      return;
    }

    // **The peer's published core, not the expectation.** On the `identical` verdict the two
    // are equal by definition and this assignment is a no-op; on `follow` it is the whole
    // point. Assigning unconditionally means the request path has one source and no branch —
    // a conditional here would leave the two cases textually distinguishable downstream, which
    // is how a consumer ends up reading the wrong one.
    connection.servedProfile = health.executionProfile;
    this.lastProfileRefusalReason = null;
    connection.validatedGeneration = health.workerGeneration;
    connection.phase = 'ready';
    this.settle(connection, { status: 'healthy', health });
  }

  /* ----------------------------------------------------------------------- */
  /* Responses                                                                */
  /* ----------------------------------------------------------------------- */

  private onResponse(connection: LiveConnection, json: string, payload?: Uint8Array): void {
    const parsed = parseResponseHeader(json, connection.servedProfile.dimensions, connection.servedProfile.profileVersion);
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
    // **Checked against the profile that PRODUCED these vectors — this connection's served
    // profile.** The old premise here was that *"the handshake has already established the two
    // are exact-equal"*, and B5 (c) retires it: after a §4.10 latch the served profile is a
    // different binding from the expectation, and validating a q8 worker's output against an
    // fp16 expectation would be checking the wrong contract.
    //
    // **The peer is still removed from the decision, by a different mechanism.** The hazard the
    // old comment names is real — a peer that published `normalize: false` would otherwise
    // select the weaker check for its own output — and the follow guard is what forecloses it:
    // `normalize` is not a field a binding determines, so it sits in the residue that
    // {@link profileFollowVerdict} requires to be exact-equal, and a peer whose binding is
    // unchanged is admitted only on exact equality of the whole core. A peer that lies about
    // `normalize` is refused at the handshake and never reaches this line. So this reads the
    // served profile *and* gets the expectation's guarantees — which is the point of putting
    // the vector-shape fields in the residue rather than exempting them.
    //
    // Request-level, not connection-fatal, and deliberately so: §4.6 reserves connection
    // death for a frame that cannot be completed mid-stream, and dropping the connection here
    // would fail every co-tenant's in-flight request over one bad payload. This mirrors the
    // count-disagreement handling in `embed()`.
    const violation = vectorContractViolation(vectors.value, connection.servedProfile);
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
    // Closure can be observed after ensureConnected returned but before this
    // continuation. Do not install a new waiter on an already-dropped channel.
    if (connection.phase === 'closed') return { kind: connection.closedArrival };
    const arrival = new Promise<ResponseArrival>((resolve) => {
      const waiter: Waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        // CP-stm-108 (ISC 16072): an overdue timer can run before the read of a reply that arrived while this
        // process's event loop was held by other work. Re-arm for the next turn's timers, which run after the I/O
        // poll reads a reply already in the pipe (Bun runs setImmediate before that read: measured, insufficient).
        // The expiry stands only if this exact waiter is still outstanding.
        const recheck = setTimeout(() => {
          if (connection.waiters.get(requestId) !== waiter) return;
          connection.waiters.delete(requestId);
          // §4.7: on expiry the client returns null and emits its typed event. **It does not
          // cancel** — a native ONNX dispatch is not cancellable and a timer claiming to
          // cancel one is the fiction DD-20 rejects.
          resolve({ kind: 'error', reason: 'timeout' });
        }, 0);
        (recheck as unknown as { unref?: () => void }).unref?.();
      }, localWaitMs);
      (waiter.timer as unknown as { unref?: () => void }).unref?.();
      connection.waiters.set(requestId, waiter);
    });

    try {
      await connection.channel.sendRequest(json);
    } catch {
      // drop resolves AND clears the waiter's timer. If a protocol failure
      // already dropped it, retain that first terminal cause rather than
      // relabelling it as a retryable write loss.
      this.drop(connection, 'closed');
      // drop can be a no-op on an already-closed connection. Retire this
      // exchange's own waiter as well, independently of the early guard.
      const waiter = connection.waiters.get(requestId);
      if (waiter) {
        connection.waiters.delete(requestId);
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        waiter.resolve({ kind: connection.closedArrival });
      }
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
   * ## Why the batch budget is keyed to the SERVED binding and not to a constant
   *
   * This number becomes `remainingBudgetMs` on the wire (§4.5), so it is the client's own
   * statement of how long the work should take. B5 measured that statement to be an order of
   * magnitude wrong on CPU/q8 at the top of the input range: the affine formula allowed
   * 6,000 ms for a 128-item batch that actually costs ~38 s, and B4 caught the consequence —
   * a 40-item batch exhausting its budget and returning all-null `timeout`.
   *
   * The cost depends on which model binding is running, so the budget must too.
   *
   * **Through Rev 45 the source was `expectedProfile`, on the reasoning that §4.4 refuses any
   * peer whose profile is not exact-equal so *"by the time a request is written the two
   * agree"*. B5 (c) falsifies the premise, not the reasoning.** After a §4.10 latch the two
   * do not agree, and the size of the error is the whole point: B1 measured `webgpu/fp16` at
   * 38 ms/item against CPU/q8's 300, so a client that kept spending the fp16 budget on a
   * latched CPU broker would allow **11,120 ms** for a 128-item foreground batch that needs
   * **74,000** — abandoning, as `timeout`, work the supervisor is still willing to serve.
   * That is B5 (b)'s failure reproduced by a stale binding.
   *
   * **The binding is a parameter rather than a field read.** `provider.ts` shares one client
   * between both façades, so a concurrent establishment can move this client's operative
   * binding between the moment a call obtains its connection and the moment it computes its
   * budget. The binding of *the connection this request is written on* is the only value that
   * is a fact about this request, and passing it in is what makes that structural instead of
   * a comment.
   *
   * An unmeasured binding throws, and {@link BrokerClient} refuses to construct while ANY
   * tabled binding is unmeasured, so that throw is unreachable from here — see the
   * constructor, which B5 (c) widened for exactly this reason.
   */
  private timeoutFor(
    kind: RequestKind,
    itemCount: number,
    serviceClass: ServiceClass,
    binding: string,
  ): { readonly wireBudgetMs: number; readonly localWaitMs: number } {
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
   * Every branch is written out rather than cast from `{ status, detail }`.
   *
   * A cast here would typecheck any future member added to {@link ProbeOutcome} whose shape
   * happens not to carry `detail` — silently producing a malformed outcome. Enumerating the
   * members keeps the compiler checking the thing worth checking.
   *
   * **`busy` is a handshake that ended, not a handshake that failed**, and it is routed here
   * because the *mechanics* are identical: settle the probe, drop the connection. What differs
   * is the outcome it settles with, and that difference is the whole point — `busy` is the one
   * ending that tells the caller the peer is alive.
   */
  private failHandshake(
    connection: LiveConnection,
    status: 'unreachable' | 'proof_failed' | 'busy' | 'proven_peer_closed',
    detail: string,
  ): void {
    if (connection.phase === 'closed') return;
    const outcome: ProbeOutcome = status === 'unreachable'
      ? { status: 'unreachable', detail }
      : status === 'busy'
        ? { status: 'busy', detail }
        : status === 'proven_peer_closed'
          ? { status: 'proven_peer_closed', detail }
          : { status: 'proof_failed', detail };
    this.settle(connection, outcome);
    this.drop(connection, 'lost');
  }

  private drop(connection: LiveConnection, arrival: 'lost' | 'closed'): void {
    if (connection.phase === 'closed') return;
    connection.closedArrival = arrival;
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
