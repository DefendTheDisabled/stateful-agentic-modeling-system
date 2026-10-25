/**
 * CP-062 §6.12 / §6.14 / C-08 / C-11 — the realm-local availability condition.
 *
 * Holds ONE availability condition, scoped to the model-owning JavaScript realm
 * and realm-singleton-safe at a key distinct from both the embedding guard's
 * and CP-061's readiness registry, so ACCIDENTAL duplicate module resolution
 * cannot split it WHILE THAT CARRIER REMAINS BEHAVIOURALLY FAITHFUL to its
 * inspected shape - DD-22's precondition, stated in full below. "Accidental"
 * names how a duplicate arose; it does NOT imply faithfulness, and is not the
 * qualifier this guarantee depends on (§11.3 items 2, 28).
 *
 * Rev 33 / DD-22 states the boundary as a MECHANISM PRECONDITION: the guarantee
 * holds while the carrier at that symbol is behaviourally faithful to its
 * inspected shape - own descriptors describe the properties actually read,
 * reads return represented values, writes produce represented effects. A
 * behaviour-substituting carrier violates that precondition regardless of
 * intent, and is out of scope: code able to install one already controls this
 * realm. Carrier kind is DISCLOSED, never rejected (V-25).
 *
 * Placed in `core/` rather than on the realm guard so search-result reporting
 * can read it WITHOUT importing from `write/`; the guard writes to it, and
 * there is no import cycle. It MUST NOT import plugin state — the client
 * dependency is injected downward via `registerToastAdapter` (§6.14).
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE TRANSITION API OWNS THE CLAIM — IT IS NOT THE CALLER'S TO MANAGE
 * ────────────────────────────────────────────────────────────────────────────
 * Producers never read-then-write. `enterUnavailable` updates state AND decides
 * toast eligibility in ONE synchronous operation, so two producers racing —
 * terminal containment and a watchdog callback — cannot both claim a dispatch
 * WHILE THE CARRIER REMAINS BEHAVIOURALLY FAITHFUL to its inspected shape. A
 * behaviour-substituting carrier can falsify the read-modify-write this rests
 * on, and is out of scope (DD-22; `docs/embedding-incident-containment.md`
 * §2.0, which qualifies this same claim).
 * Where the claim is taken, THIS MODULE invokes the registered adapter before
 * returning. `toastClaimed` is returned as an observable fact for tests and
 * logging, not as work for the caller to perform.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EMITS THE OPERATIONAL RECORD
 * ────────────────────────────────────────────────────────────────────────────
 * §7.4's multiplicity rule — one record per ACCEPTED state change, zero for a
 * rejected or unchanged one — is defined over transitions, and this is the only
 * place that computes a transition. Emitting here makes the rule structurally
 * guaranteed rather than dependent on every producer reading the returned
 * `transition` and remembering to act on it, and it keeps the racing-producer
 * case correct for free: the loser observes `unchanged` and writes nothing.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * AN INCOMPATIBLE SINGLETON FAILS INITIALIZATION LOUDLY
 * ────────────────────────────────────────────────────────────────────────────
 * What an incompatible value at this symbol ESTABLISHES is that the value does
 * not satisfy this module's contract. Most of `isCompatible`'s rejections are
 * shape, mutability, and own-descriptor conditions rather than a descriptor or
 * version mismatch. The USUAL cause is two copies of this module at incompatible
 * versions resident in one realm, but a foreign, frozen, or malformed value is
 * rejected identically. Either way it is a BROKEN DEPLOYMENT, not a degradation
 * to report gracefully.
 *
 * There is deliberately NO exact-once toast and NO operational-event record in
 * that state: both would require coordinating one shared episode through the
 * very value being rejected. A module-local substitute cannot be relied on
 * instead, because this module cannot tell whether it is the only copy —
 * duplicate resolution is one of the conditions that produces this state, and
 * then each copy's substitute is a separate episode. A broken install is fixed,
 * not worked around, and the loud startup failure is the report (§6.12, V-22).
 */

import {
  embeddingRecoveryClass,
  type EmbeddingAvailabilityCondition,
  type EmbeddingBrokerReason,
  type EmbeddingClassifierSignalId,
  type EmbeddingOperationPhase,
  type EmbeddingRecoveryClass,
  type EmbeddingUnavailableReason,
} from '../types.js';
import { recordAvailabilityTransition } from './embedding-operational-log.js';
import { types as utilTypes } from 'node:util';
import type { EmbeddingMode } from '../types.js';
import type { loadGpuRecoverySnapshot } from '../embedding/broker/failure-record.js';
import { GPU_RECOVERY_PUMP_FLOOR_MS, GPU_RECOVERY_PUMP_JITTER_MS } from '../embedding/broker/constants.js';

/**
 * Rev 33 / V-25 - the closed carrier observation.
 *
 * `proxy_detected` does NOT prove hostile behaviour and `ordinary` does NOT
 * prove future faithfulness. It distinguishes "no Proxy observed" from "Proxy
 * present; faithfulness not established" - nothing more. It is not a scope
 * classifier and not a security attestation.
 */
export type HealthCarrierObservation = 'ordinary' | 'proxy_detected';

// ─── Realm identity (§6.12) ─────────────────────────────────────────────────

const HEALTH_SYMBOL: symbol = Symbol.for('dtd.sams.embedding-health.v1');
const HEALTH_DESCRIPTOR = 'dtd.sams.embedding-health';
const HEALTH_CONTRACT_VERSION = 1;

export const EMBEDDING_HEALTH_SYMBOL_KEY = 'dtd.sams.embedding-health.v1';

/**
 * The runtime mirror of {@link EmbeddingUnavailableReason}, used by the envelope
 * compatibility gate below.
 *
 * `satisfies` proves every listed member belongs to the union; the two
 * `AssertNever` guards below prove the reverse direction too. A type annotation
 * alone would not catch a union member omitted from the runtime tuple — exactly
 * the drift that makes entry succeed while the next reader sees no condition.
 */
const VALID_UNAVAILABLE_REASONS = [
  'terminal_device_loss',
  'ownership_stall',
  'broker_unavailable',
  'broker_composition_refused',
  'broker_cannot_start',
] as const satisfies readonly EmbeddingUnavailableReason[];

type RuntimeUnavailableReason = (typeof VALID_UNAVAILABLE_REASONS)[number];
type AssertNever<T extends never> = T;
type _MissingRuntimeUnavailableReason = AssertNever<
  Exclude<EmbeddingUnavailableReason, RuntimeUnavailableReason>
>;
type _UnexpectedRuntimeUnavailableReason = AssertNever<
  Exclude<RuntimeUnavailableReason, EmbeddingUnavailableReason>
>;

// ─── Toast contract (§6.14) ─────────────────────────────────────────────────

/**
 * Selector key for the frozen payloads.
 *
 * There is no `escalated:*` member for the self-clearing classes, and that is a
 * rule rather than an omission: {@link enterUnavailable} only ever escalates
 * TOWARD `terminal_device_loss`, so `escalated:replace_realm` is the one repeat
 * dispatch the contract permits. CP-063 B3's `entered:broker_may_recover`
 * inherits that shape — a broker outage can escalate to terminal, never the
 * reverse, and a repeat observation of the same outage claims nothing.
 */
export type ToastSelector =
  | 'entered:replace_realm'
  | 'entered:may_self_clear'
  | 'entered:broker_may_recover'
  | 'entered:operator_change'
  | 'escalated:replace_realm'
  | 'cleared:broker_may_recover';

/**
 * The six frozen toast payloads (§6.14). No identifier is retained. The five
 * outage/escalation payloads last 16 seconds; the recovery payload lasts 8.
 * Asserted byte-identical by V-23.
 *
 * The escalation payload exists because the earlier statement BECOMES FALSE. A
 * user told "this may clear on its own" who is never told it now requires
 * replacing the process is left acting on a stale instruction. That single
 * transition is the only repeat dispatch permitted.
 */
export const FROZEN_TOAST_PAYLOADS = Object.freeze({
  'entered:replace_realm': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'Semantic embeddings are currently unavailable in an affected OpenCode process for this project. Keyword/FTS retrieval remains available. This will not clear on its own; recovery is replacement of that process.',
    variant: 'warning',
    duration: 16000,
  } as const),
  'entered:may_self_clear': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'An embedding operation has not settled in an affected OpenCode process for this project, so semantic embeddings are currently unavailable there. Keyword/FTS retrieval remains available. This may clear on its own if the operation settles.',
    variant: 'warning',
    duration: 16000,
  } as const),
  /**
   * CP-063 B3. Distinct from `entered:may_self_clear` because that payload's
   * cause clause — *"an embedding operation has not settled"* — is false during
   * a broker outage: there is no unsettled operation in this realm, the model
   * owner is another process that is not answering.
   */
  'entered:broker_may_recover': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'The separate embedding service for this project is not currently returning results, so semantic embeddings are unavailable in an affected OpenCode process. Keyword/FTS retrieval remains available. This may clear on its own when that service returns.',
    variant: 'warning',
    duration: 16000,
  } as const),
  /**
   * CP-stm-092 P7. The broker could not be built in this process at all
   * (`broker_cannot_start`): unsupported platform or architecture, a provider
   * setting with no tabled binding, model files absent, or unreadable
   * dependency manifests. Cause-neutral, because the text must be true for all
   * five; `sams_status` carries the cause. `replace_realm`'s "recovery is
   * replacement of that process" would be false here: a restart with the same
   * platform, installation and configuration changes nothing.
   */
  'entered:operator_change': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'SAMS could not start its separate embedding service in this OpenCode process, so semantic search is unavailable. Keyword/FTS retrieval remains available. Restarting alone will not change this: it needs a change of platform support, installation or configuration; sams_status shows the cause. Where SAMS supports it, "embedding_broker_enabled": false in sams.json runs the model inside each newly opened OpenCode window instead, without the service\'s crash isolation.',
    variant: 'warning',
    duration: 16000,
  } as const),
  'escalated:replace_realm': Object.freeze({
    title: 'SAMS: embedding fault is now terminal',
    message: 'The stalled embedding operation previously reported in an affected OpenCode process for this project has been classified as a terminal fault. It will no longer clear on its own; recovery is replacement of that process. Keyword/FTS retrieval remains available.',
    variant: 'warning',
    duration: 16000,
  } as const),
  'cleared:broker_may_recover': Object.freeze({
    title: 'SAMS: semantic embeddings restored',
    message: 'The separate embedding service for this project is returning results again. Semantic embeddings are available in this OpenCode process.',
    variant: 'info',
    duration: 8000,
  } as const),
});

/**
 * AUDIT FINDING MF-12 — the payload type is the UNION OF THE FROZEN CONSTANTS,
 * not a structural shape.
 *
 * This was previously an interface declaring `title: string; message: string`,
 * and each constant was cast back to it with `as FrozenToastPayload` — which
 * actively widened the literals. `ToastAdapter` therefore accepted ANY object
 * carrying arbitrary strings, so the closed-adapter property §6.14 freezes was
 * declared but not implemented (§16.1 criterion 41).
 *
 * Derived from the constants so the frozen literal payloads are the only
 * inhabitants: arbitrary text no longer typechecks. The runtime membership
 * check below closes the same hole for untyped callers.
 */
export type FrozenToastPayload = (typeof FROZEN_TOAST_PAYLOADS)[ToastSelector];

export type ToastAdapter = (payload: FrozenToastPayload) => void;

/**
 * Runtime membership: the value must BE one of the frozen constants, by
 * identity. Types alone cannot protect a boundary that untyped callers reach,
 * and §6.14 makes the adapter closed rather than merely well-typed.
 */
export function isFrozenToastPayload(value: unknown): value is FrozenToastPayload {
  for (const selector of Object.keys(FROZEN_TOAST_PAYLOADS) as ToastSelector[]) {
    if (FROZEN_TOAST_PAYLOADS[selector] === value) return true;
  }
  return false;
}

// ─── Realm envelope ─────────────────────────────────────────────────────────

type ConditionState =
  | { available: true }
  | {
      available: false;
      reason: EmbeddingUnavailableReason;
      enteredAtMs: number;
      episodeEpoch: number;
      toastClaimed: boolean;
      token: number | null;
      generation: number | null;
    };

interface HealthEnvelope {
  readonly descriptor: string;
  readonly version: number;
  state: ConditionState;
  episodeCounter: number;
  toastAdapter: ToastAdapter | null;
}

/** Thrown to fail plugin initialization loudly (§6.12, V-22). */
export class EmbeddingHealthIncompatibleError extends Error {
  constructor() {
    super(
      'SAMS embedding health singleton is incompatible: the existing value at '
      + `${EMBEDDING_HEALTH_SYMBOL_KEY} does not satisfy the contract this module `
      + 'expects. Checked: descriptor, version, and structural shape. The usual '
      + 'cause is two copies of core/embedding-health.ts at incompatible versions '
      + 'resident in one realm, but any foreign, frozen, or malformed value at this '
      + 'key is rejected the same way. This is a broken deployment and must be '
      + 'fixed; SAMS will not replace, merge, or coerce the existing value.',
    );
    this.name = 'EmbeddingHealthIncompatibleError';
  }
}

function createEnvelope(): HealthEnvelope {
  return {
    descriptor: HEALTH_DESCRIPTOR,
    version: HEALTH_CONTRACT_VERSION,
    state: { available: true },
    episodeCounter: 0,
    toastAdapter: null,
  };
}

/**
 * AUDIT FINDING MF-05 - compatibility must validate the CONTRACT, not just its
 * label.
 *
 * This previously checked `descriptor` and `version` alone. A value carrying
 * the right two labels but the wrong shape was therefore declared COMPATIBLE,
 * adopted as the realm's health state, and then threw `TypeError` out of
 * `getEmbeddingAvailability()`, `registerToastAdapter()`, or
 * `enterUnavailable()` - after provider construction, bypassing the designated
 * `EmbeddingHealthIncompatibleError` path entirely (11.3 item 28; 16.1
 * criteria 36 and 42). C-08 requires every entry point to be total, AND to
 * never throw into guard or containment code - BOTH conjuncts holding only
 * within DD-22's faithfully-behaving-carrier precondition, not just the first.
 * Neither survives a behaviour-substituting carrier: a trap that passes
 * validation and then throws on a later read propagates out of
 * `getEmbeddingAvailability()`, `getSemanticUnavailableInfo()`,
 * `enterUnavailable()` and `clearUnavailable()`, all of which read the carrier
 * after `isCompatible()` has returned. That is measured, not inferred. Within
 * the precondition, a mislabelled contract must be rejected here rather than
 * discovered later at a call site.
 *
 * Note this is the OPPOSITE correction to the guard's MF-01: the guard was too
 * STRICT (nominal `instanceof` across module copies), this was too PERMISSIVE.
 * Both converge on the same rule - validate descriptor, version, and structural
 * contract shape, and nothing that cannot hold across a duplicate module copy.
 */
function isCompatible(value: unknown): value is HealthEnvelope {
  try {
    if (typeof value !== 'object' || value === null) return false;
    if (!Object.isExtensible(value)) return false;

    // DESCRIPTOR CLASS FIRST, before any value of these fields is read.
    //
    // AUDIT R15 — the class this predicate kept missing. Every prior version
    // asked about descriptor SHAPE: first `writable === false`, then "does a
    // setter exist". Shape cannot establish behaviour, and three ordinary
    // objects proved it: a THROWING setter passed and made `enterUnavailable()`
    // throw; a NO-OP setter passed, reported `transition: 'entered'`, and left
    // health `available` — the API reporting success while nothing changed; and
    // an absent own descriptor was skipped entirely, so an INHERITED field
    // passed.
    //
    // The only shape whose assignment semantics are defined is an own DATA
    // descriptor that is writable. Accessors are therefore rejected outright
    // rather than interrogated, so an ACCESSOR's getter is never invoked here.
    //
    // That is the whole of it. It does NOT follow that no hostile getter runs:
    // a Proxy over a target with genuine own writable data descriptors passes
    // this loop, because `getOwnPropertyDescriptor` and `[[Get]]` are separate
    // traps - and the value reads below then go through its `get` trap.
    // Measured, not argued: `tests/core/embedding-health.test.ts` counts the
    // validator's interposed reads at `interposed > 0`. Inspecting shape cannot
    // establish behaviour; that is why DD-22 states a precondition instead.
    for (const field of ['state', 'episodeCounter', 'toastAdapter'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (descriptor === undefined) return false;
      if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
      if (descriptor.writable !== true) return false;
    }

    const envelope = value as Partial<HealthEnvelope>;
    if (envelope.descriptor !== HEALTH_DESCRIPTOR) return false;
    if (envelope.version !== HEALTH_CONTRACT_VERSION) return false;

    // Required envelope shape. Each field is one a health entry point
    // dereferences, so a missing or wrong-typed one is precisely what produced
    // the demonstrated `TypeError`s.
    const state = envelope.state as Record<string, unknown> | null | undefined;
    if (typeof state !== 'object' || state === null) return false;
    if (typeof state.available !== 'boolean') return false;
    if (typeof envelope.episodeCounter !== 'number') return false;
    const adapter = envelope.toastAdapter;
    if (adapter !== null && adapter !== undefined && typeof adapter !== 'function') return false;

    // AUDIT FINDING R-02 (b) — DISCRIMINANT COMPLETENESS. Only `available` was
    // checked, so `{available:false}` with every required field missing was
    // accepted; the getter then reported unavailability with an undefined reason
    // and episode epoch. `available:true` is a closed one-field variant, but the
    // `false` branch carries required fields and each must be present and typed.
    if (state.available === false) {
      // CP-063 B3 — §7.2b's *"Extend runtime reason validation"* clause, and the reason it
      // exists. This check is the envelope's own compatibility gate, so a reason missing from
      // it does not merely fail validation: `enterUnavailable` writes the state and verifies
      // it by reading `env.state` DIRECTLY, so the write reports `entered` and succeeds —
      // and then the very next read through `envelope()` finds the envelope incompatible,
      // returns null, and `getEmbeddingAvailability()` answers `{ available: true }`. The
      // condition would be set and instantly invisible to every reader, with no error
      // anywhere. Extending the reason union without extending THIS list is therefore a
      // silent-outage defect, not a type-level omission.
      //
      // Derived from one list so the type and the runtime gate cannot drift apart again.
      if (!VALID_UNAVAILABLE_REASONS.includes(state.reason as EmbeddingUnavailableReason)) {
        return false;
      }
      if (typeof state.enteredAtMs !== 'number') return false;
      if (typeof state.episodeEpoch !== 'number') return false;
      // Present for every non-terminal reason, but the field itself is required
      // and must be a number or an explicit null — never absent or another type.
      if (state.token !== null && typeof state.token !== 'number') return false;
      if (state.generation !== null && typeof state.generation !== 'number') return false;
      // AUDIT N-01 (a). `HealthUnavailableState` requires `toastClaimed` and
      // `enterUnavailable()` both reads and writes it, so an envelope missing it
      // was accepted and then produced an unusable singleton. The previous
      // "complete unavailable envelope" positive test omitted the field too, so
      // it passed for the wrong reason and could not surface this.
      if (typeof state.toastClaimed !== 'boolean') return false;
    }
    return true;
  } catch {
    // AUDIT R15. Any getter or Proxy trap that THROWS while inspecting must
    // reach the DESIGNATED fail-closed path. Throwing is the whole of what this
    // catch can route: a trap that returns normally through validation and
    // misbehaves afterwards never arrives here at all - that is the DD-22
    // precondition, not a gap in this handler. Previously such a failure
    // escaped as its raw error — the probe captured `raw C:/sensitive/path` —
    // which both bypassed `EmbeddingHealthIncompatibleError` and defeated
    // SF-03's content-free startup redaction, since that catch keys on the
    // typed error. Returning false routes it to the typed, redacted path.
    return false;
  }
}

const realm = globalThis as unknown as Record<symbol, unknown>;

/**
 * Returns the shared envelope, creating it only when the symbol is unset.
 * Returns null when an INCOMPATIBLE value is present — never replacing,
 * merging, or coercing it.
 */
function envelope(): HealthEnvelope | null {
  const existing = realm[HEALTH_SYMBOL];
  if (existing === undefined) {
    const created = createEnvelope();
    realm[HEALTH_SYMBOL] = created;
    return created;
  }
  return isCompatible(existing) ? existing : null;
}

/**
 * Step (2) of the frozen initialization order — after the toast adapter is
 * registered, BEFORE the embedding provider is constructed. Throws on an
 * incompatible singleton so no provider is built, leaving no factory, warmup,
 * or inference path that could degrade silently. CP-061 runtime readiness is
 * untouched: neither published, withheld, nor interpreted.
 */
export function validateEmbeddingHealthSingleton(): HealthCarrierObservation {
  const existing = realm[HEALTH_SYMBOL];
  if (existing !== undefined && !isCompatible(existing)) {
    throw new EmbeddingHealthIncompatibleError();
  }
  // AUDIT R15(b) item 2. `envelope()` INSPECTS AGAIN, and its result was
  // discarded. A stateful accessor that passes the first inspection and fails
  // the second therefore validated successfully while no adoptable envelope
  // existed — validation reporting success for a singleton it could not adopt.
  // Validation must not outlive the inspection it depends on.
  if (envelope() === null) {
    throw new EmbeddingHealthIncompatibleError();
  }

  // Rev 33 / V-25 - DETECT AND DISCLOSE, never reject by carrier kind.
  //
  // Taken from the REFERENCE, not through any trap: `util.types.isProxy`
  // inspects from the C++ side, so a handler cannot intercept it. That holds at
  // this instrument boundary and is NOT a security claim.
  //
  // A faithful instrumentation, hot-reload, or mocking wrapper satisfies the
  // supported precondition and MUST proceed. Rejecting a Proxy for being a
  // Proxy would fail SAMS startup for exactly the accidental-divergence
  // carriers the singleton guarantee owes (DD-22).
  //
  // Read after adoption, so it describes the carrier actually in force -
  // whether a pre-existing compatible occupant or the module-created object.
  return utilTypes.isProxy(realm[HEALTH_SYMBOL]) ? 'proxy_detected' : 'ordinary';
}

// ─── Toast registration and dispatch (§6.14) ────────────────────────────────

/**
 * Step (1) of the frozen initialization order. Registering before validation is
 * required: a claimed toast must have somewhere to go, and any other order
 * permits a health failure or a first transition to occur before the adapter
 * exists.
 */
export function registerToastAdapter(adapter: ToastAdapter): void {
  const env = envelope();
  if (env === null) return; // incompatible; validation will fail loudly
  env.toastAdapter = adapter;
}

export function hasRegisteredToastAdapter(): boolean {
  return envelope()?.toastAdapter !== null && envelope()?.toastAdapter !== undefined;
}

/**
 * Dispatches the selected frozen payload. Claim is taken BEFORE this runs, and
 * the call is dispatched and abandoned: never awaited to settlement, because a
 * hung event loop must never convert a notification into a second stall. Both
 * late success and late failure are absorbed with no state change and no retry.
 */
function dispatchToast(env: HealthEnvelope, selector: ToastSelector): void {
  try {
    const adapter = env.toastAdapter;
    // Absence of a client or TUI surface is an expected, non-exceptional no-op.
    if (adapter === null) return;
    adapter(FROZEN_TOAST_PAYLOADS[selector]);
  } catch {
    /* Absorbed: what the adapter THROWS cannot affect containment. Throws are
       the whole of what a catch bounds - it cannot bound an adapter that never
       returns or consumes unbounded synchronous time (DD-22). */
  }
}

// ─── Transition API (§6.12) ─────────────────────────────────────────────────

export interface EnterUnavailableResult {
  readonly transition: 'entered' | 'escalated' | 'unchanged';
  readonly episodeEpoch: number;
  readonly toastClaimed: boolean;
}

export interface UnavailableDetail {
  readonly brokerReason?: EmbeddingBrokerReason | null;
  readonly classification?: EmbeddingClassifierSignalId | null;
  readonly phase?: EmbeddingOperationPhase | null;
}

/**
 * The single synchronous entry point for both producers, and total WITHIN
 * DD-22's carrier precondition (file header): totality holds while the carrier
 * at the health symbol behaves faithfully to its inspected shape. A
 * behaviour-substituting carrier violates that precondition and is out of
 * scope - this is not an adversarial guarantee.
 *
 * The precondition above governs what follows, not just the sentence it sits in.
 * Terminal loss is ABSORBING: this module never clears it and never yields
 * another transition from it, and a stall may escalate to terminal exactly once
 * - the one transition where the required user action materially changes. Those
 * are statements about THIS MODULE'S OWN WRITES. A behaviour-substituting
 * carrier can present any state it likes on the next read, so read them as
 * conditional too. ("in-realm" was the wrong scope word here: the excluded case
 * IS an in-realm carrier.)
 *
 * `detail` is additive to the §6.12 signature. It carries the finite classifier
 * signal and the revalidated operation phase, which the operational record
 * needs and which only the producer knows.
 */
export function enterUnavailable(
  reason: EmbeddingUnavailableReason,
  token: number | null = null,
  generation: number | null = null,
  detail: UnavailableDetail = {},
): EnterUnavailableResult {
  const env = envelope();
  if (env === null) {
    // Incompatible singleton: no state, no toast, no record. Initialization
    // validation is what reports this, loudly.
    return { transition: 'unchanged', episodeEpoch: 0, toastClaimed: false };
  }

  const current = env.state;
  const now = Date.now();

  // ── Terminal is absorbing: this module never changes it once set. ──
  if (!current.available && current.reason === 'terminal_device_loss') {
    return { transition: 'unchanged', episodeEpoch: current.episodeEpoch, toastClaimed: false };
  }

  // ── Repeat observation of an existing NON-TERMINAL condition claims nothing. ──
  //
  // CP-063 B3 generalizes the former `reason === 'ownership_stall'` test to "any
  // reason that is not terminal". **This changes no existing behaviour**: before
  // B3, `ownership_stall` was the only non-terminal reason, so the two forms
  // were extensionally identical on the old domain. What it adds is that a new
  // reason cannot accidentally re-enter an already-unavailable realm, minting a
  // fresh episode and a fresh toast for every repeat observation of one outage.
  // That matters most for the broker, whose failures arrive per embedding call:
  // a blocked backfill would otherwise toast once per document.
  //
  // The asymmetry is deliberate and is the escalation rule below: only
  // `terminal_device_loss` may supersede a live condition, because it is the
  // one transition where the required user action materially changes.
  if (!current.available && reason !== 'terminal_device_loss') {
    return { transition: 'unchanged', episodeEpoch: current.episodeEpoch, toastClaimed: false };
  }

  const escalating = !current.available && reason === 'terminal_device_loss';
  const transition: 'entered' | 'escalated' = escalating ? 'escalated' : 'entered';
  const fromReason = escalating ? current.reason : null;

  // State update and claim decision happen together, synchronously, so two
  // racing producers cannot both claim a dispatch WHILE THE CARRIER REMAINS
  // BEHAVIOURALLY FAITHFUL to its inspected shape (DD-22; file header). A
  // behaviour-substituting carrier can falsify the read-modify-write this rests
  // on, so the atomicity is conditional, not absolute.
  //
  // R-05's claim half was declined and Rev 28 ADJUDICATED it, so the governing
  // statement is now the CP's rather than my reasoning from §6.14/§6.12:
  //
  //   `toastClaimed` records that an eligible transition atomically consumed
  //   its one-shot dispatch entitlement. It asserts nothing about delivery.
  //
  // Three consequences, each proved by test rather than left to this comment:
  //   - an ELIGIBLE transition (entered/escalated) consumes the entitlement and
  //     reports true, whether or not an adapter exists to receive it;
  //   - an UNCHANGED transition consumes nothing and reports false — see the
  //     three `'unchanged'` returns below;
  //   - registering an adapter LATE replays nothing, because the entitlement
  //     was already consumed and `registerToastAdapter` only assigns the field.
  //
  // The genuine contract violation R-05 did identify — an adapter being
  // REGISTERED when there is no client or TUI — is fixed in `plugin/index.ts`.
  // AUDIT R15(b), as SCOPED BY Rev 33 / DD-22. The accepted envelope class
  // cannot be established by INSPECTION: a Proxy around a target with genuine
  // own writable data descriptors reports those descriptors through
  // `getOwnPropertyDescriptor` while `[[Set]]` runs its own trap, so three
  // successive shape checks (`writable`, setter-presence, own-data-descriptor)
  // each failed to bound behaviour.
  //
  // Rev 33 resolves this by PRECONDITION rather than by a further check. The
  // §6.12/C-08 guarantee holds while the carrier is BEHAVIOURALLY FAITHFUL to
  // its inspected shape — own descriptors describe the properties actually
  // read, reads return represented values, writes produce represented effects.
  // A behaviour-substituting carrier violates that precondition regardless of
  // intent, and an actor able to install one already controls this realm and
  // could drive the guard directly at its well-known `Symbol.for()` key.
  //
  // So the guarded mutation and observed POSTCONDITION below are a RETAINED
  // EXACT DEFENCE, not a class guarantee. What they close is accidental
  // divergence (§11.3 item 2, duplicate module resolution) and ordinary
  // mutation failure: a receiver that silently discards the write previously
  // produced `transition:'entered'` with the visible condition still
  // `available`, and one that threw escaped raw AFTER advancing the counter —
  // a torn episode. Both of those are now handled.
  //
  // What they explicitly do NOT establish is behaviour under a hostile carrier.
  // A same-carrier postcondition cannot: one handler controls both the write
  // and the read-back. The fifth merge gate demonstrated exactly that, and an
  // earlier revision of this comment asserted the opposite — do not restore it.
  // `util.types.isProxy` is verified available in this runtime and is used for
  // DETECT-AND-DISCLOSE (V-25), never to reject a carrier by kind.
  const priorCounter = env.episodeCounter;
  const episodeEpoch = priorCounter + 1;
  try {
    env.episodeCounter = episodeEpoch;
    env.state = {
      available: false,
      reason,
      enteredAtMs: now,
      episodeEpoch,
      toastClaimed: true,
      // CP-063 B3: the episode key is stored for every NON-TERMINAL reason, not
      // only `ownership_stall`. `clearUnavailable` matches on this pair, so a
      // reason that stored `null` here could never be cleared by its own
      // producer — the broker condition would be permanent in practice while
      // its toast promised recovery. Terminal keeps `null` because
      // terminal is absorbing and has nothing to match.
      //
      // Behaviour on the pre-B3 domain is unchanged: `ownership_stall` stored
      // the pair before and stores it now; `terminal_device_loss` stored `null`
      // before and stores `null` now.
      token: reason === 'terminal_device_loss' ? null : token,
      generation: reason === 'terminal_device_loss' ? null : generation,
    };
    // Read back by VALUE, which also catches a receiver that stores something
    // other than what was written.
    const written = env.state;
    if (env.episodeCounter !== episodeEpoch
      || written.available !== false
      || written.episodeEpoch !== episodeEpoch) {
      throw new Error('health envelope did not accept the transition write');
    }
  } catch {
    // Total for whatever the write path THROWS, within DD-22's carrier
    // precondition - never throws into guard or containment, though a catch
    // cannot make a non-returning carrier return. Restore the counter so a
    // partial write cannot leave a torn episode, claim nothing, and report the
    // transition that actually occurred - none.
    try { env.episodeCounter = priorCounter; } catch { /* absorbed */ }
    return {
      transition: 'unchanged',
      episodeEpoch: current.available ? 0 : current.episodeEpoch,
      toastClaimed: false,
    };
  }

  const recoveryClass = embeddingRecoveryClass(reason);
  const selector = `${transition}:${recoveryClass}` as ToastSelector;

  recordAvailabilityTransition({
    transition,
    reason,
    fromReason,
    phase: detail.phase ?? null,
    episodeEpoch,
    token,
    generation,
    classification: detail.classification ?? null,
    brokerReason: detail.brokerReason ?? null,
  });

  // The claim was taken above; dispatch happens here, before returning.
  dispatchToast(env, selector);

  notifyAvailabilityObservers();

  return { transition, episodeEpoch, toastClaimed: true };
}

/**
 * The matching clearer, total on the SAME DD-22 carrier precondition as
 * `enterUnavailable` above - not an adversarial guarantee.
 *
 * That precondition governs the rest of this comment, not only its first
 * sentence. A settlement clears the condition ONLY if its token and generation
 * match the recorded ones; a stale settlement from a superseded operation does
 * not clear a newer episode, and this module never clears terminal. Again these
 * describe THIS MODULE'S OWN WRITES - what a behaviour-substituting carrier
 * subsequently reports is outside them.
 */
export function clearUnavailable(token: number, generation: number): boolean {
  const env = envelope();
  if (env === null) return false;

  const current = env.state;
  if (current.available) return false;
  if (current.reason === 'terminal_device_loss') return false;
  if (current.token !== token || current.generation !== generation) return false;

  const cleared = {
    reason: current.reason,
    episodeEpoch: current.episodeEpoch,
    toastClaimed: current.toastClaimed,
    token: current.token,
    generation: current.generation,
  };
  env.state = { available: true };

  recordAvailabilityTransition({
    transition: 'cleared',
    reason: cleared.reason,
    episodeEpoch: cleared.episodeEpoch,
    token: cleared.token,
    generation: cleared.generation,
  });

  // `toastClaimed` is the entry transition's dispatch entitlement, not a
  // delivery acknowledgment. A recoverable broker episode that claimed entry
  // therefore closes its user-visible statement even if no adapter received
  // the opening toast. Permanent classes intentionally dispatch no recovery.
  if (cleared.toastClaimed
    && embeddingRecoveryClass(cleared.reason) === 'broker_may_recover') {
    dispatchToast(env, 'cleared:broker_may_recover');
  }

  notifyAvailabilityObservers();

  return true;
}

// ─── Pure read path (§6.12, §6.13) ──────────────────────────────────────────

/**
 * The pure getter read by search-result reporting and availability observers.
 *
 * MUST be called on every read — never captured in a constructor or cached on a
 * handler instance, or stale degradation metadata survives a cleared condition.
 * CP-stm-079 removes availability from the system-prompt path altogether.
 */
export function getEmbeddingAvailability(): EmbeddingAvailabilityCondition {
  const env = envelope();
  if (env === null) return { available: true };
  const state = env.state;
  if (state.available) return { available: true };
  return {
    available: false,
    reason: state.reason,
    enteredAtMs: state.enteredAtMs,
    episodeEpoch: state.episodeEpoch,
    token: state.token,
    generation: state.generation,
  };
}

/** Convenience read for the search path (§6.13). Absent when healthy. */
export function getSemanticUnavailableInfo(): { reason: EmbeddingUnavailableReason; scope: 'local_project' } | undefined {
  const condition = getEmbeddingAvailability();
  return condition.available ? undefined : { reason: condition.reason, scope: 'local_project' };
}

// ─── Test-only reset (§6.12, C-01) ──────────────────────────────────────────

/**
 * Test-realm-only reset, gated on the isolation harness marker. Not exported
 * from `src/index.ts`. Emits no operational event — test scaffolding is not an
 * operational event (§7.4).
 */
export function resetEmbeddingHealthForTests(): void {
  if (process.env.SAMS_TEST_PROCESS !== '1') return;
  realm[HEALTH_SYMBOL] = createEnvelope();
}

// Observers do not change the frozen health carrier or its six notification payloads.
const availabilityObservers = new Set<() => void>();
export function onEmbeddingAvailabilityChange(observer: () => void): () => void {
  availabilityObservers.add(observer);
  return () => { availabilityObservers.delete(observer); };
}
function notifyAvailabilityObservers(): void {
  for (const observer of availabilityObservers) queueMicrotask(() => {
    if (!availabilityObservers.has(observer)) return;
    try { observer(); } catch { /* an observer cannot break an accepted health transition */ }
  });
}

type RecoverySchedule = Pick<ReturnType<typeof loadGpuRecoverySnapshot>,
  'record' | 'pendingFailure' | 'needsReconciliation' | 'earliestRetryAtMs' | 'recordsUnusable' | 'state'>;
export interface GpuRecoveryPumpOptions {
  mode: EmbeddingMode;
  readSchedule: () => RecoverySchedule;
  eligibleWork: () => number;
  resumeEmbeddingDrains: () => Promise<unknown>;
  /** The provider's mirror owns this registration's token and clears it on a real vector. */
  registerIncident: () => void;
  available?: () => boolean;
  now?: () => number;
  random?: () => number;
  setTimer?: (callback: () => void, delay: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  subscribe?: (callback: () => void) => () => void;
}

/** One per window. Timers initiate ordinary work; only the elector may count/write a failure. */
export class GpuRecoveryPump {
  private timer: unknown = null;
  private dueAt = 0;
  private disposed = false;
  private started = false;
  private running: Promise<void> | null = null;
  private registeredKey: string | null = null;
  private readonly unsubscribe: () => void;
  constructor(private readonly options: GpuRecoveryPumpOptions) {
    this.unsubscribe = (options.subscribe ?? onEmbeddingAvailabilityChange)(() => this.refresh());
  }
  start(): void { if (!this.disposed) { this.started = true; this.refresh(); } }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private available(): boolean { return (this.options.available ?? (() => getEmbeddingAvailability().available))(); }
  private hasWork(): boolean {
    // Shutdown/custody gates belong to the caller. A failed count must not escape a timer finally.
    try { return this.options.eligibleWork() > 0; } catch { return false; }
  }
  private cancelTimer(): void {
    if (this.timer !== null) {
      (this.options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>)))(this.timer);
      this.timer = null;
    }
    this.dueAt = 0;
  }
  private arm(at: number): void {
    if (this.timer !== null && this.dueAt <= at) return;
    this.cancelTimer(); this.dueAt = at;
    const set = this.options.setTimer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay); timer.unref?.(); return timer;
    });
    this.timer = set(() => {
      this.timer = null; this.dueAt = 0;
      if (this.disposed) return;
      const active = this.fire().catch(() => { /* failed work is retried, never an unhandled timer rejection */ }).finally(() => {
        if (this.running === active) this.running = null;
        // Clear running BEFORE refresh, or the no-outside-event retry silently stops here.
        if (!this.disposed) this.refresh(this.now() + GPU_RECOVERY_PUMP_FLOOR_MS);
      });
      this.running = active;
    }, Math.max(0, at - this.now()));
  }
  /** Called after an outage, pending work change, startup or successful-vector transition. */
  refresh(minimumAt = 0): void {
    if (!this.started || this.disposed || this.options.mode !== 'gpu') { this.cancelTimer(); return; }
    let schedule: RecoverySchedule;
    try { schedule = this.options.readSchedule(); } catch {
      // An unreadable record never becomes permission to elect. Re-read later without a model load.
      this.cancelTimer();
      if (!this.available() && this.hasWork()) this.arm(this.now() + GPU_RECOVERY_PUMP_FLOOR_MS);
      return;
    }
    if (schedule.recordsUnusable) {
      this.cancelTimer();
      if (this.hasWork()) this.arm(Math.max(minimumAt, this.now() + GPU_RECOVERY_PUMP_FLOOR_MS));
      return;
    }
    const record = schedule.record;
    const pending = schedule.pendingFailure;
    const incident = !!record?.consecutiveFailures || schedule.needsReconciliation;
    const key = record ? `${record.incidentStartedAtMs}:${record.countedGeneration}`
      : pending ? `pending:${pending.generation}:${pending.markedAtMs}` : null;
    // Even a window without pending work must know an incident at start. No independent health flag.
    // A pre-boot marker needs reconciliation now, not a newly invented historical outage.
    const sameBootIncident = !!record?.consecutiveFailures || !!pending && !pending.beforeCurrentBoot;
    if (sameBootIncident && key !== null && key !== this.registeredKey) {
      try { this.options.registerIncident(); this.registeredKey = key; }
      catch {
        // A provider adapter failure is not an accepted availability episode. Retry registration
        // later, without escaping a timer's finally or authorizing an embedding attempt now.
        this.cancelTimer();
        if (this.hasWork()) this.arm(Math.max(minimumAt, this.now() + GPU_RECOVERY_PUMP_FLOOR_MS));
        return;
      }
    }
    if (!this.hasWork() || this.available() && !schedule.needsReconciliation) { this.cancelTimer(); return; }
    if (this.running) return;
    if (!incident) {
      // A failure notification can precede the marker's atomic replace, or its record can
      // be invalid/absent. A later ordinary call lets the elector reconcile it under lock.
      this.arm(Math.max(minimumAt, this.now() + GPU_RECOVERY_PUMP_FLOOR_MS));
      return;
    }
    const jitter = Math.floor(Math.max(0, Math.min(1, (this.options.random ?? Math.random)())) * GPU_RECOVERY_PUMP_JITTER_MS);
    this.arm(Math.max(this.now(), minimumAt, schedule.earliestRetryAtMs) + jitter);
  }
  private async fire(): Promise<void> {
    if (this.disposed || !this.hasWork()) return;
    let schedule: RecoverySchedule;
    try { schedule = this.options.readSchedule(); } catch { return; }
    if (schedule.recordsUnusable || this.available() && !schedule.needsReconciliation
      || this.now() < schedule.earliestRetryAtMs) {
      // Do not let a stale timer bypass another window's newly advanced deadline.
      return;
    }
    await this.options.resumeEmbeddingDrains();
  }
  get armed(): boolean { return this.timer !== null; }
  get nextFireAtMs(): number | null { return this.timer === null ? null : this.dueAt; }
  async whenIdle(): Promise<void> { if (this.running) await this.running; }
  dispose(): void { this.disposed = true; this.cancelTimer(); this.unsubscribe(); }
}
