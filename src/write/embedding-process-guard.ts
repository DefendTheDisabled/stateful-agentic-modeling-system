/**
 * CP-062 — Embedding realm guard (§6.1–§6.9, C-01)
 *
 * One in-memory object owned by the JavaScript realm that loads the embedding
 * model. It decides whether an embedding call may proceed and is the only thing
 * that classifies a failure as terminal.
 *
 * Scope, stated exactly: this guard is **realm-local**, not OS-process-global
 * (§6.1, DD-02). `globalThis` is realm-scoped. The guard protects against
 * ACCIDENTAL duplicate module resolution inside one realm WHILE THE OCCUPANT AT
 * THE REALM SYMBOL REMAINS BEHAVIOURALLY FAITHFUL to its inspected shape -
 * DD-22's precondition, stated in full below. "Accidental" names how a duplicate
 * arose; it does NOT imply faithfulness, and is not the qualifier this
 * protection depends on. It does **not** coordinate another Bun Worker, another
 * OpenCode backend process, another OS process, or another JavaScript realm.
 *
 * Rev 33 / DD-22 states the boundary as a MECHANISM PRECONDITION rather than an
 * intent test: the guarantee holds while the occupant at the realm symbol is
 * behaviourally faithful to its inspected shape. A behaviour-substituting
 * carrier violates that precondition whether benignly or maliciously motivated,
 * and is out of scope - code able to install one already controls this realm
 * and could drive the guard directly at its well-known `Symbol.for()` key. This
 * is not a security boundary and claims no adversarial resistance.
 *
 * What it does NOT do: it calls no `dispose()`, no `release()`, and uses no
 * `FinalizationRegistry` (§6.3 rule 10, DD-09). The installed ONNX Runtime has
 * a confirmed defect in which releasing a broken session can deadlock the
 * process, so the containment response to a lost device is to fence and retain,
 * never to clean up.
 */

import {
  EMBEDDING_INIT_UNAVAILABLE_MS,
  EMBEDDING_STALL_UNAVAILABLE_MS,
} from '../constants.js';
import { samsDebug } from '../core/debug.js';
import {
  clearUnavailable,
  enterUnavailable,
  resetEmbeddingHealthForTests,
} from '../core/embedding-health.js';
import type {
  EmbeddingClassifierSignalId,
  EmbeddingOperationPhase,
} from '../types.js';

// ─── Realm identity (§6.1) ───────────────────────────────────

/**
 * Versioned realm key. Its descriptor/contract/version MUST be distinct from
 * CP-061's `Symbol.for('dtd.sams.runtime-readiness.v1')` (§6.1, §11.3 item 28).
 */
const GUARD_SYMBOL: symbol = Symbol.for('dtd.sams.embedding-realm-guard.v1');
const GUARD_DESCRIPTOR = 'dtd.sams.embedding-realm-guard';
const GUARD_CONTRACT_VERSION = 1;

/** CP-061's readiness key — referenced only to assert non-aliasing. */
export const RUNTIME_READINESS_SYMBOL_KEY = 'dtd.sams.runtime-readiness.v1';
export const EMBEDDING_REALM_GUARD_SYMBOL_KEY = 'dtd.sams.embedding-realm-guard.v1';

// ─── Closed vocabularies (§6.2, §6.8, §7.1) ──────────────────

/**
 * Closed phase discriminator (§6.6.1 step 1) and the finite §6.8 classifier
 * signal IDs. Both are declared once in `types.ts` — `core/` and `plugin/`
 * consumers need them and must not import from `write/` (§6.12) — and are
 * re-exported here under the guard's established names so existing call sites
 * and tests are unaffected.
 */
export type { EmbeddingOperationPhase };
export type ClassifierSignalId = EmbeddingClassifierSignalId;

/** Realm state machine (§6.2): unconfigured → idle → owned → idle | terminal. */
export type RealmGuardState = 'unconfigured' | 'idle' | 'owned' | 'terminal';

/** Allowlisted terminal reason. `terminal(reason)` is absorbing. */
export type TerminalReason = 'webgpu_device_lost';

/** Why an admission attempt was refused. Every case returns null/all-null. */
export type AdmissionRefusal = 'busy' | 'terminal' | 'guard_incompatible';

export type EmbeddingClassification =
  | { readonly kind: 'webgpu_device_lost'; readonly signal: ClassifierSignalId }
  | { readonly kind: 'generic' };

/** Finite watchdog transitions, for typed diagnostics only (§7.1). */
export type WatchdogTransition =
  | 'armed'
  | 'rescheduled'
  | 'reschedule_declined'
  | 'cancelled'
  | 'fired_and_revalidated'
  | 'fired_and_rejected';

/**
 * Why a watchdog callback that fired did not produce an unavailability
 * condition. `stale_epoch` is an ordinary, expected occurrence under
 * clear-before-set (§6.6.1 step 7), not an error.
 */
export type WatchdogRejectionReason =
  | 'stale_epoch'
  | 'null_slot'
  | 'realm_terminal'
  | 'token_changed'
  | 'already_settled'
  | 'generation_changed';

/** Result of the pre-invocation logging/identity gate (§6.4). */
export type LoggingOwnershipFailure =
  | 'module_identity_mismatch'
  | 'setup_failed'
  | 'transformers_readback_failed'
  | 'ort_readback_failed'
  | 'not_bound';

export type LoggingOwnershipResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: LoggingOwnershipFailure };

// ─── Classifier (§6.8) ───────────────────────────────────────

/**
 * The fixed signal order is normative: it decides precedence when one bounded
 * string contains several signals. Appending is not automatically safe — see
 * §6.8's classifier-evolution procedure, which requires incident evidence, a
 * named in-place CP revision reviewed by a non-author, and fixtures.
 */
const CLASSIFIER_SIGNALS: ReadonlyArray<readonly [string, ClassifierSignalId]> = Object.freeze([
  ['[Device] is lost', 'device_lost_bracketed'],
  ['WebGPU device lost', 'webgpu_device_lost'],
  ['DXGI_ERROR_DEVICE_HUNG', 'dxgi_error_device_hung'],
  ['DXGI_ERROR_DEVICE_REMOVED', 'dxgi_error_device_removed'],
  ['DXGI_ERROR_DEVICE_RESET', 'dxgi_error_device_reset'],
  ['0x887A0005', 'hresult_887a0005'],
  ['0x887A0006', 'hresult_887a0006'],
  ['0x887A0007', 'hresult_887a0007'],
] as ReadonlyArray<readonly [string, ClassifierSignalId]>);

/** Per-field UTF-16 unit cap (§6.8 step 5). */
const CLASSIFIER_FIELD_CAP = 2048;
/** Aggregate UTF-16 unit cap across the whole traversal (§6.8 step 2). */
const CLASSIFIER_AGGREGATE_CAP = 8192;
/** Depths 0–4 are eligible; a cause at depth 5 or greater is ignored. */
const CLASSIFIER_MAX_DEPTH = 4;

const GENERIC: EmbeddingClassification = Object.freeze({ kind: 'generic' as const });

/**
 * Operation context supplied to the classifier. The WebGPU gate is evaluated
 * from this alone — never from the inspected text (§6.8).
 */
export interface ClassifierContext {
  /** Which kind of operation produced the error. */
  readonly kind: 'construction' | 'warmup' | 'inference';
  /** The device this attempt targeted, set before construction/warmup (§6.3 rule 1). */
  readonly attemptedDevice: string | null;
  /** The published/bound active device of the pipeline in use. */
  readonly activeDevice: string | null;
}

/**
 * The WebGPU gate (§6.8). True only for:
 *   (a) a construction/warmup attempt whose exact `attemptedDevice` is 'webgpu'; or
 *   (b) inference on a bound pipeline whose exact active device is 'webgpu'.
 *
 * CPU, DML, CUDA, unknown, missing, or conflicting context is generic even if
 * inspected text contains a signal.
 */
function isWebGpuGateOpen(context: ClassifierContext): boolean {
  if (context.kind === 'construction' || context.kind === 'warmup') {
    return context.attemptedDevice === 'webgpu';
  }
  if (context.activeDevice !== 'webgpu') return false;
  // Conflicting context (bound active device is WebGPU but this attempt targeted
  // a different device) is generic, per §6.8.
  if (context.attemptedDevice !== null && context.attemptedDevice !== 'webgpu') return false;
  return true;
}

/**
 * Read exactly one field with one independent guarded operation. A throwing,
 * revoked, or hostile getter/Proxy trap makes only that field absent: it
 * neither aborts the traversal nor produces text (§6.8 step 4).
 */
function guardedRead(target: object, field: 'name' | 'message' | 'cause'): unknown {
  try {
    return Reflect.get(target, field, target);
  } catch {
    return undefined;
  }
}

/**
 * Bounded, hostile-object-safe device-loss classifier (§6.8).
 *
 * Deliberately literal English/current-stack evidence. Unrecognized, localized,
 * differently cased, truncated-beyond-cap, or newly emitted wording remains
 * `generic` — which is the safe default, because a generic failure degrades
 * availability without asserting a terminal device loss.
 */
export function classifyEmbeddingError(
  error: unknown,
  context: ClassifierContext,
): EmbeddingClassification {
  // Step 1 — if the gate is false, return generic WITHOUT inspecting the error.
  if (!isWebGpuGateOpen(context)) return GENERIC;

  let remainingAggregateUtf16 = CLASSIFIER_AGGREGATE_CAP;
  const seen = new WeakSet<object>();

  /** Inspect one bounded string. Returns the matched signal, or null. */
  const inspectString = (value: string): ClassifierSignalId | null => {
    const inspectedUnits = Math.min(value.length, CLASSIFIER_FIELD_CAP, remainingAggregateUtf16);
    // Empty strings consume zero (§12.3 item 8).
    if (inspectedUnits <= 0) {
      return null;
    }
    const bounded = value.substring(0, inspectedUnits);
    // Decrement by exactly the inspected units whether or not a signal matches.
    remainingAggregateUtf16 -= inspectedUnits;
    for (const [signal, id] of CLASSIFIER_SIGNALS) {
      if (bounded.includes(signal)) return id;
    }
    return null;
  };

  let current: unknown = error;
  for (let depth = 0; depth <= CLASSIFIER_MAX_DEPTH; depth++) {
    // Aggregate exhaustion stops before every later field/cause (§6.8 step 5).
    if (remainingAggregateUtf16 <= 0) break;

    if (typeof current === 'string') {
      // A primitive string root/cause is one inspectable string field.
      const hit = inspectString(current);
      if (hit) return { kind: 'webgpu_device_lost', signal: hit };
      break; // A string has no `cause`; the branch ends here.
    }

    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) {
      // Other primitives are ignored. Never call String(error) or any coercion hook.
      break;
    }

    const node = current as object;
    // Identity tracking terminates cyclic/self/mutual causes (§6.8 step 4).
    if (seen.has(node)) break;
    seen.add(node);

    // AUDIT FINDING MF-02 — read LAZILY, in traversal order.
    //
    // These three reads were previously performed eagerly, before any
    // inspection. That violated §6.8 in two observable ways: a `name` that
    // matched still invoked the `message` and `cause` getters, and aggregate
    // exhaustion broke the loop only AFTER `cause` had already been read.
    // Step 4 requires one independent guarded read per field in traversal
    // order; step 5 requires stopping BEFORE every later field/cause once
    // aggregate remaining reaches zero.
    //
    // This is not cosmetic. A getter or Proxy trap can have effects even when
    // the text it returns is discarded, so an access-unsafe classifier is a
    // real hostile-object exposure (§11.3 item 8) regardless of whether the
    // classification result happens to come out correct.
    const name = guardedRead(node, 'name');
    if (typeof name === 'string') {
      const hit = inspectString(name);
      if (hit) return { kind: 'webgpu_device_lost', signal: hit };
    }
    if (remainingAggregateUtf16 <= 0) break;

    const message = guardedRead(node, 'message');
    if (typeof message === 'string') {
      const hit = inspectString(message);
      if (hit) return { kind: 'webgpu_device_lost', signal: hit };
    }
    if (remainingAggregateUtf16 <= 0) break;

    current = guardedRead(node, 'cause');
  }

  return GENERIC;
}

// ─── Seams (test-only injection) ─────────────────────────────

export interface GuardTimerHandle {
  /** Present on Node/Bun timer handles; absent on injected test handles. */
  unref?: () => unknown;
}

export interface GuardSeams {
  now(): number;
  setTimeout(callback: () => void, ms: number): GuardTimerHandle;
  clearTimeout(handle: GuardTimerHandle): void;
  weakRef<T extends object>(target: T): { deref(): T | undefined };
}

const DEFAULT_SEAMS: GuardSeams = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback: () => void, ms: number) =>
    setTimeout(callback, ms) as unknown as GuardTimerHandle,
  clearTimeout: (handle: GuardTimerHandle) => clearTimeout(handle as never),
  weakRef: <T extends object>(target: T) => new WeakRef(target),
});

// ─── Guard state (§6.2, §6.3) ────────────────────────────────

/**
 * The single mutable watchdog slot's contents (§6.2, §6.6.1).
 *
 * The **slot** is one mutable location whose identity and state persist for the
 * realm; the `handle` object it holds does **not** persist, because
 * `clearTimeout` followed by `setTimeout` necessarily yields a different handle
 * object. No implementation or test may assert `oldHandle === newHandle`
 * (§11.3 item 31) — the invariant that holds is that at most one live handle
 * exists at any instant.
 */
export interface WatchdogRecord {
  handle: GuardTimerHandle;
  dueAt: number;
  epoch: number;
  token: number;
  generation: number;
  phase: EmbeddingOperationPhase;
}

export interface OperationRecord {
  readonly token: number;
  generation: number;
  /** Direct strong pipeline reference when available (§6.2, §6.9 step 4). */
  pipelineRef: object | null;
  publicTimedOut: boolean;
  failureAccounted: boolean;
  phase: EmbeddingOperationPhase;
  /** Opaque promises invoked by this public operation that have not settled. */
  outstanding: number;
  /** Set once the provider guarantees no further invocation under this token. */
  completed: boolean;
  /**
   * The operation's absolute watchdog deadline, preserved across slot clears
   * (AUDIT FINDING MF-04). Settlement nulls the slot as its first action, so
   * this is what a re-arm for the operation's NEXT promise restores — the same
   * instant, never a later one, keeping the deadline monotonically
   * non-increasing for the token (§6.6.1 step 4).
   */
  watchdogDueAt: number;
}

export interface GenerationRecord {
  readonly generation: number;
  ref: { deref(): object | undefined };
  attemptedDevice: string | null;
  activeDevice: string | null;
  state: 'initializing' | 'warming' | 'ready' | 'running' | 'fenced';
}

/**
 * Observable record of the most recent watchdog firing. Exists because §7.1
 * requires the watchdog transition to be recorded as a finite enumeration, and
 * because it is the exact point at which CP-062 step 13 (C-08) wires
 * `enterUnavailable(...)`.
 */
export interface WatchdogOutcome {
  readonly transition: 'fired_and_revalidated' | 'fired_and_rejected';
  readonly rejection: WatchdogRejectionReason | null;
  readonly token: number;
  readonly generation: number;
  /** Captured live inside the callback, never at arming (§6.6.1 step 7). */
  readonly phase: EmbeddingOperationPhase | null;
  readonly epoch: number;
}

interface BoundLoggingModules {
  transformers: object;
  transformersEnv: Record<string, unknown>;
  logLevelNone: number;
  ort: object;
  ortEnv: Record<string, unknown>;
}

export interface AdmissionGrant {
  readonly admitted: true;
  readonly token: number;
  readonly generation: number;
}

export interface AdmissionRefused {
  readonly admitted: false;
  readonly refusal: AdmissionRefusal;
}

export type AdmissionResult = AdmissionGrant | AdmissionRefused;

/** Outcome of a settled opaque operation promise, as the guard classified it. */
export interface SettlementDisposition {
  /** True when this settlement transitioned the realm to terminal. */
  readonly terminal: boolean;
  readonly classification: EmbeddingClassification;
  /** True when the public operation had already timed out when this settled. */
  readonly late: boolean;
}

// ─── The guard ───────────────────────────────────────────────

export class EmbeddingRealmGuard {
  readonly descriptor = GUARD_DESCRIPTOR;
  readonly contractVersion = GUARD_CONTRACT_VERSION;

  private state: RealmGuardState = 'unconfigured';
  private terminalReason: TerminalReason | null = null;
  private terminalSignal: ClassifierSignalId | null = null;

  private nextToken = 1;
  private nextGeneration = 1;
  private operation: OperationRecord | null = null;

  /** Weak entries plus allowlisted metadata only — never a strong pipeline. */
  private readonly liveGenerations = new Map<number, GenerationRecord>();
  /** Strong references, populated ONLY during exact WebGPU terminal transition. */
  private readonly terminalRetainedPipelines: object[] = [];
  /** Weak targets already collected at terminal — recorded as uncontrollable. */
  private uncontrollableAtTerminal = 0;
  /** Generations that construction never returned an object for (§6.3 rule 11). */
  private constructionResiduals = 0;

  /** Monotonic counter; never read as operational truth (§6.2). */
  private watchdogEpoch = 0;
  /** THE single mutable slot. There is never a second slot. */
  private watchdog: WatchdogRecord | null = null;
  private lastWatchdogOutcome: WatchdogOutcome | null = null;
  /**
   * AUDIT FINDING MF-09 — a single bounded slot, never a ledger.
   *
   * This was `WatchdogTransition[]`, appended on every arming, cancellation,
   * declined reschedule and callback outcome, never bounded and never consumed
   * — the getter had no call site and no test read it. A healthy long-lived
   * process retained at least two strings per embedding operation forever:
   * both an unbounded memory path and exactly the in-memory attempt ledger
   * §11.3 item 38 prohibits (§16.1 criterion 38).
   *
   * §7.1 does permit the transition as a FINITE enumeration for diagnostics, so
   * the vocabulary survives; only the accumulation is removed. The bounded
   * latest-state diagnostic the tests actually use is `lastWatchdogOutcome`.
   */
  private lastWatchdogTransition: WatchdogTransition | null = null;

  private bound: BoundLoggingModules | null = null;

  private seams: GuardSeams = DEFAULT_SEAMS;

  /** True when an incompatible value occupied the realm key — fail closed. */
  private incompatible = false;

  // ── Realm/incompatibility ──

  markIncompatible(): void {
    this.incompatible = true;
  }

  isIncompatible(): boolean {
    return this.incompatible;
  }

  getState(): RealmGuardState {
    return this.state;
  }

  isTerminal(): boolean {
    return this.state === 'terminal';
  }

  /**
   * Idempotent `unconfigured → idle` transition (§6.2). Called when a provider
   * is constructed and on first admission; it never leaves `terminal`.
   */
  configure(): void {
    if (this.state === 'unconfigured') this.state = 'idle';
  }

  getTerminalReason(): TerminalReason | null {
    return this.terminalReason;
  }

  getTerminalSignal(): ClassifierSignalId | null {
    return this.terminalSignal;
  }

  // ── Admission (§6.5) ──

  /**
   * Step 1 of §6.5: read only the guard's terminal/owned state and attempt to
   * acquire a fresh token. This is a PURE inspection of guard state — it makes
   * no breaker query, no `getPipeline()` call, no `pipelinePromise` join, and no
   * native invocation. On success it sets `operationPhase` and arms the single
   * ownership watchdog BEFORE any breaker, factory, or pipe work.
   */
  admit(phase: 'factory' | 'inference', generation?: number): AdmissionResult {
    if (this.incompatible) return { admitted: false, refusal: 'guard_incompatible' };
    if (this.state === 'terminal') return { admitted: false, refusal: 'terminal' };
    this.configure();
    if (this.operation !== null) return { admitted: false, refusal: 'busy' };

    const token = this.nextToken++;
    const gen = generation ?? this.nextGeneration;
    this.operation = {
      token,
      generation: gen,
      pipelineRef: null,
      publicTimedOut: false,
      failureAccounted: false,
      phase,
      outstanding: 0,
      completed: false,
      watchdogDueAt: 0,
    };
    this.state = 'owned';
    this.armWatchdog(token, gen, phase);
    return { admitted: true, token, generation: gen };
  }

  /** True only for the token that currently owns the realm. */
  owns(token: number): boolean {
    return this.operation !== null && this.operation.token === token;
  }

  getOperationPhase(token: number): EmbeddingOperationPhase | null {
    return this.owns(token) ? this.operation!.phase : null;
  }

  /**
   * Advance the closed phase discriminator at the existing transitions:
   * `factory` → `warmup` once a concrete pipeline is returned and warmup
   * begins → `inference` once warmup settles and inference is invoked.
   */
  advancePhase(token: number, phase: EmbeddingOperationPhase): void {
    if (!this.owns(token)) return;
    this.operation!.phase = phase;
  }

  setOperationGeneration(token: number, generation: number): void {
    if (!this.owns(token)) return;
    this.operation!.generation = generation;

    // AUDIT FINDING MF-03 — keep the live arming attached to the operation.
    //
    // This previously updated only `operation.generation`. When a device failed
    // generically and the SAME public operation advanced to the next device,
    // the slot still recorded the old generation, so the callback rejected
    // itself as `generation_changed` and never set the ownership-stall
    // condition — and nothing re-armed afterwards, so coverage was lost for the
    // rest of the operation (§11.3 item 32).
    //
    // Updating the slot in place is safe precisely because stale-callback
    // discrimination is by EPOCH, not by generation (§6.6.1 step 7): the epoch
    // is untouched here, so a genuinely superseded callback is still rejected.
    // The deadline is untouched too, so this cannot postpone detection.
    if (this.watchdog !== null && this.watchdog.token === token) {
      this.watchdog.generation = generation;
    }
  }

  /** Retain the current operation's direct strong pipeline reference (§6.2). */
  attachOperationPipeline(token: number, pipeline: unknown): void {
    if (!this.owns(token)) return;
    if (pipeline !== null && (typeof pipeline === 'object' || typeof pipeline === 'function')) {
      this.operation!.pipelineRef = pipeline as object;
    }
  }

  isFailureAccounted(token: number): boolean {
    return this.owns(token) ? this.operation!.failureAccounted : true;
  }

  markFailureAccounted(token: number): void {
    if (!this.owns(token)) return;
    this.operation!.failureAccounted = true;
  }

  /**
   * The public timeout fired while the event loop was runnable (§6.6). The timer
   * does not cancel `pipe(...)`; the token remains owned; and the single
   * ownership watchdog is evaluated for SHORTENING by the exact `min` rule.
   */
  notePublicTimeout(token: number): void {
    if (!this.owns(token)) return;
    this.operation!.publicTimedOut = true;
    this.rescheduleWatchdogOnTimeout(token);
  }

  hasPublicTimedOut(token: number): boolean {
    return this.owns(token) ? this.operation!.publicTimedOut : false;
  }

  /**
   * The provider guarantees it will invoke no further opaque promise under this
   * token. Ownership releases only when that is true AND every promise the
   * public operation actually invoked has settled AND the realm is non-terminal
   * (§6.5). A timed-out operation whose promise never settles therefore retains
   * ownership permanently, until the model-owner process is replaced.
   */
  completeOperation(token: number): void {
    if (!this.owns(token)) return;
    this.operation!.completed = true;
    this.releaseIfQuiescent(token);
  }

  // ── Generations (§6.3) ──

  /** Allocate the next opaque generation ID for a construction attempt. */
  openGeneration(): number {
    return this.nextGeneration++;
  }

  /** Rule 1: set `attemptedDevice` BEFORE invoking construction for that device. */
  noteAttemptedDevice(generation: number, device: string): void {
    const existing = this.liveGenerations.get(generation);
    if (existing) {
      existing.attemptedDevice = device;
      return;
    }
    this.liveGenerations.set(generation, {
      generation,
      // Placeholder weak entry until a concrete pipeline is registered. `deref()`
      // returning undefined is exactly right: there is no object yet.
      ref: { deref: () => undefined },
      attemptedDevice: device,
      activeDevice: null,
      state: 'initializing',
    });
  }

  getAttemptedDevice(generation: number): string | null {
    return this.liveGenerations.get(generation)?.attemptedDevice ?? null;
  }

  /**
   * Rule 2: once `pipeline(...)` returns a concrete pipeline, register a weak
   * entry immediately — BEFORE warmup. Healthy registration creates no
   * guard-owned strong lifetime (§6.11).
   */
  registerGeneration(generation: number, pipeline: object, device: string): void {
    this.pruneDeadGenerations();
    const existing = this.liveGenerations.get(generation);
    const record: GenerationRecord = {
      generation,
      ref: this.seams.weakRef(pipeline),
      attemptedDevice: existing?.attemptedDevice ?? device,
      activeDevice: device,
      state: 'warming',
    };
    this.liveGenerations.set(generation, record);
  }

  /**
   * Rule 6: on generic warmup failure AFTER settlement, unregister that
   * generation's weak metadata and preserve baseline local-reference lifetime.
   * Adds no guard strong retention and calls no release/dispose.
   */
  unregisterGeneration(generation: number): void {
    this.liveGenerations.delete(generation);
  }

  markGenerationReady(generation: number, device: string): void {
    const record = this.liveGenerations.get(generation);
    if (!record) return;
    record.state = 'ready';
    record.activeDevice = device;
  }

  /** Rule 11: construction rejected before returning a concrete pipeline. */
  noteConstructionResidual(generation: number): void {
    this.constructionResiduals++;
    this.liveGenerations.delete(generation);
  }

  getConstructionResidualCount(): number {
    return this.constructionResiduals;
  }

  /** Rule 5 fence: a late result from a fenced generation is never published. */
  isGenerationFenced(generation: number): boolean {
    if (this.state === 'terminal') return true;
    return this.liveGenerations.get(generation)?.state === 'fenced';
  }

  /** Opportunistic pruning (§6.2). No `FinalizationRegistry` is used anywhere. */
  pruneDeadGenerations(): number {
    let pruned = 0;
    for (const [generation, record] of this.liveGenerations) {
      if (record.state === 'initializing') continue; // no object registered yet
      if (record.ref.deref() === undefined) {
        this.liveGenerations.delete(generation);
        pruned++;
      }
    }
    return pruned;
  }

  getLiveGenerationCount(): number {
    return this.liveGenerations.size;
  }

  /** Test/diagnostic view. Returns allowlisted metadata only — never the object. */
  describeGenerations(): Array<{
    generation: number;
    attemptedDevice: string | null;
    activeDevice: string | null;
    state: GenerationRecord['state'];
    live: boolean;
  }> {
    return [...this.liveGenerations.values()].map(record => ({
      generation: record.generation,
      attemptedDevice: record.attemptedDevice,
      activeDevice: record.activeDevice,
      state: record.state,
      live: record.ref.deref() !== undefined,
    }));
  }

  getTerminalRetainedCount(): number {
    return this.terminalRetainedPipelines.length;
  }

  getUncontrollableAtTerminalCount(): number {
    return this.uncontrollableAtTerminal;
  }

  /** Test-only: is this exact object being retained by terminal containment? */
  isTerminallyRetained(pipeline: object): boolean {
    return this.terminalRetainedPipelines.includes(pipeline);
  }

  // ── Terminal containment (§6.9) ──

  /**
   * Exact device-loss response. Steps 1–10 are containment; nothing downstream
   * may block, delay, reorder, or weaken them.
   *
   * SAMS calls zero `dispose()`, zero `release()`, no `FinalizationRegistry`,
   * and no cleanup that could trigger finalization (step 7).
   */
  enterTerminal(signal: ClassifierSignalId, token?: number): void {
    if (this.state === 'terminal') return;

    // 1 — transition to the absorbing terminal state.
    this.state = 'terminal';
    this.terminalReason = 'webgpu_device_lost';
    this.terminalSignal = signal;

    // The watchdog observes unresolved ownership; terminal containment has
    // already set the condition, so no handle may outlive this transition.
    this.cancelWatchdog();

    // 2 — opportunistically prune dead weak entries.
    this.pruneDeadGenerations();

    // 3/4/6 — dereference every remaining weak entry, promote every still-live
    // concrete pipeline, and record already-dead targets only as no longer
    // controllable. SAMS cannot promote or recover a collected target.
    for (const record of this.liveGenerations.values()) {
      const target = record.ref.deref();
      if (target === undefined) {
        this.uncontrollableAtTerminal++;
      } else if (!this.terminalRetainedPipelines.includes(target)) {
        this.terminalRetainedPipelines.push(target);
      }
      // 5 — fence all generation metadata.
      record.state = 'fenced';
    }

    // 4 — promote the current operation's direct strong reference even if
    // registry state is incomplete. `token` narrows the diagnostic only; the
    // reference promoted is the owning operation's either way.
    void token;
    const current = this.operation?.pipelineRef ?? null;
    if (current !== null && !this.terminalRetainedPipelines.includes(current)) {
      this.terminalRetainedPipelines.push(current);
    }

    // Ownership is retained and fenced, not released (§6.9).
    samsDebug.warn('embedding', 'embedding_realm_terminal', {
      reason: this.terminalReason,
      signal,
      retained: this.terminalRetainedPipelines.length,
      uncontrollable: this.uncontrollableAtTerminal,
    });

    // CP-062 step 13 (C-08) wires §6.9 step 11 here: after containment
    // completes, `enterUnavailable('terminal_device_loss')` plus the one
    // operational event §7.4's mapping selects. Strictly downstream of steps
    // 1–10 above: total WITHIN DD-22's carrier precondition, with whatever it
    // throws absorbed at the guard boundary in `declareUnavailability`. That
    // catch bounds THROWS only - it cannot make a behaviour-substituting
    // carrier return, nor bound the synchronous time one consumes.
    this.declareUnavailability('terminal_device_loss', signal);
  }

  // ── Settlement (§6.5 steps 7–8, §6.7) ──

  /**
   * Attach fulfillment and rejection handlers to an opaque operation promise
   * IMMEDIATELY at invocation (§6.5 step 7). The returned promise never rejects,
   * so no late fulfillment or rejection can become unhandled (§11.3 item 6).
   *
   * The guard's handler is attached before the caller's race, so on settlement
   * the guard's classification runs first and `isTerminal()` is already correct
   * when the caller inspects it. That ordering is load-bearing.
   */
  observeSettlement<T>(
    token: number,
    invocation: Promise<T>,
    context: ClassifierContext,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    if (this.owns(token)) this.operation!.outstanding++;

    const settled = invocation.then(
      (value): { ok: true; value: T } | { ok: false; error: unknown } => ({ ok: true, value }),
      (error: unknown): { ok: true; value: T } | { ok: false; error: unknown } => ({ ok: false, error }),
    );

    void settled.then(outcome => {
      this.noteSettlement(token, outcome, context);
    });

    return settled;
  }

  private noteSettlement(
    token: number,
    outcome: { ok: true; value: unknown } | { ok: false; error: unknown },
    context: ClassifierContext,
  ): SettlementDisposition {
    const owned = this.owns(token);
    const late = owned ? this.operation!.publicTimedOut : false;

    if (owned) this.operation!.outstanding = Math.max(0, this.operation!.outstanding - 1);

    // AUDIT FINDING MF-04 — clear as the FIRST action of THIS settlement.
    //
    // This previously also required `operation.completed`. In live provider
    // flow `completeOperation()` runs in the public method's `finally`, AFTER
    // the awaited result resumes, so `completed` was still false here and the
    // live handle plus populated slot survived through settlement and result
    // processing. The auditor's probe showed exactly that:
    //   {"afterSettlement":{"watchdog":true,...},"afterComplete":{"watchdog":false,...}}
    // That is a real false-positive window: the watchdog could fire, and
    // declare an ownership stall, for an operation that had already settled.
    //
    // The decrement above is the bookkeeping needed to know we reached zero; it
    // is not §6.7 work. Classification, accounting and release all follow this
    // clear, so §6.6.1 clause 6's ordering holds literally.
    //
    // Clearing per-promise would previously have blinded a factory that settles
    // into a never-settling warmup (V-06), and a batch after its first
    // sub-batch (§6.5). That is why `observeSettlement` re-arms the operation's
    // NEXT promise at the same preserved deadline — see
    // `rearmWatchdogForContinuingOperation`. Together the two satisfy clause 6
    // and V-06, which the previous single-sided reading could not.
    if (owned && this.operation!.outstanding === 0) {
      this.cancelWatchdog();
    }

    let classification: EmbeddingClassification = GENERIC;
    let terminal = false;

    if (!outcome.ok) {
      classification = classifyEmbeddingError(outcome.error, context);
      if (classification.kind === 'webgpu_device_lost' && this.state !== 'terminal') {
        // Late exact WebGPU loss is terminal regardless of any prior timeout
        // count, and adds no generic count (§6.7).
        this.enterTerminal(classification.signal, token);
        terminal = true;
      }
    }

    if (!terminal) this.releaseIfQuiescent(token);

    // MF-04, second half. The clear above is the FIRST action, before any §6.7
    // work — that is clause 6. But an operation that is still owned and not
    // completed still has unresolved ownership, and leaving the slot null until
    // its next `observeSettlement` would open a coverage gap: the provider
    // awaits work that is NOT routed through `observeSettlement` (binding,
    // ownership assertion, planning), and a hang there would be unobservable.
    //
    // So restore the arming at the END of the handler, at the operation's
    // ORIGINAL absolute deadline. Cleared-then-restored is observably different
    // from never-cleared — the epoch changes — which is what the MF-04 test
    // asserts. `releaseIfQuiescent` has already run, so a finished operation is
    // no longer owned and this correctly does nothing.
    if (!terminal) this.rearmWatchdogForContinuingOperation(token);

    return { terminal, classification, late };
  }

  private releaseIfQuiescent(token: number): void {
    if (!this.owns(token)) return;
    if (this.state === 'terminal') return; // fenced, never released (§6.9)
    const operation = this.operation!;
    if (!operation.completed || operation.outstanding > 0) return;

    // Ordinary token release clears the live handle too; no path leaves a live
    // handle behind a released token or a populated slot (§6.6.1 step 6).
    this.cancelWatchdog();

    // CP-062 step 13 (C-08) wires §6.7's clearer here: a late settlement clears
    // the unavailability condition THIS operation set, matched on token and
    // generation so a stale settlement never clears a newer episode.
    this.clearUnavailability(operation.token, operation.generation);

    this.operation = null;
    this.state = 'idle';
  }

  // ── The ownership watchdog (§6.6.1) ──

  private armWatchdog(
    token: number,
    generation: number,
    phase: EmbeddingOperationPhase,
  ): void {
    const dueAt = this.seams.now() + EMBEDDING_INIT_UNAVAILABLE_MS;
    if (this.owns(token)) this.operation!.watchdogDueAt = dueAt;
    this.setWatchdogSlot(dueAt, token, generation, phase, 'armed');
  }

  /**
   * Re-materialise the watchdog for an operation whose slot was cleared by a
   * previous promise settling, at the SAME absolute deadline (MF-04).
   *
   * This is not a reschedule and cannot postpone detection: `watchdogDueAt` is
   * the instant fixed at admission (or shortened by the one legitimate
   * reschedule), so the effective deadline is unchanged. It exists because
   * §6.6.1 clause 6 requires settlement to null the slot as its FIRST action,
   * while §6.7 and V-06 require an operation whose factory settled into a
   * never-settling warmup — and a batch whose first sub-batch settled — to stay
   * observed. Clearing per promise and restoring per next promise satisfies
   * both, and preserves at-most-one-live-handle with clear-before-set.
   */
  private rearmWatchdogForContinuingOperation(token: number): void {
    if (this.watchdog !== null || !this.owns(token)) return;
    const operation = this.operation!;
    if (operation.completed || operation.watchdogDueAt <= 0) return;
    this.setWatchdogSlot(
      operation.watchdogDueAt,
      token,
      operation.generation,
      operation.phase,
      'armed',
    );
  }

  /**
   * The single reschedule point (§6.6.1 step 3), and a total function:
   *
   *   candidate_due = (inference timeout instant) + EMBEDDING_STALL_UNAVAILABLE_MS
   *   effective_due = min(current_due, candidate_due)
   *
   * If and only if `candidate_due < current_due` the slot's contents are
   * replaced, clear-before-set, with a freshly minted epoch. Otherwise NOTHING
   * happens at all: no clear, no new handle, no new epoch, no change to `dueAt`.
   * `min` governs, so no reschedule can ever postpone detection.
   */
  private rescheduleWatchdogOnTimeout(token: number): void {
    const slot = this.watchdog;
    if (slot === null || !this.owns(token)) return;

    const candidateDue = this.seams.now() + EMBEDDING_STALL_UNAVAILABLE_MS;
    if (!(candidateDue < slot.dueAt)) {
      this.lastWatchdogTransition = 'reschedule_declined';
      return;
    }

    this.setWatchdogSlot(
      candidateDue,
      token,
      this.operation!.generation,
      this.operation!.phase,
      'rescheduled',
    );
  }

  /**
   * Clear-before-set on the one persistent mutable slot. The slot's identity and
   * state persist across a replacement; the `handle` object it holds does not.
   * At most one live handle exists in the realm at any instant.
   */
  private setWatchdogSlot(
    dueAt: number,
    token: number,
    generation: number,
    phase: EmbeddingOperationPhase,
    transition: WatchdogTransition,
  ): void {
    // (a) clear the currently live handle FIRST.
    if (this.watchdog !== null) {
      this.seams.clearTimeout(this.watchdog.handle);
      this.watchdog = null;
    }

    // (c) mint a new epoch — this arming's immutable identity, and the only
    // value the callback captures.
    const epoch = ++this.watchdogEpoch;
    const delay = Math.max(0, dueAt - this.seams.now());

    // (b) only then create the new handle.
    const handle = this.seams.setTimeout(() => {
      this.onWatchdogFired(epoch);
    }, delay);
    // MUST NOT hold the process open, extend shutdown, or participate in any
    // liveness or exit decision (§6.6.1 step 5).
    try {
      handle.unref?.();
    } catch {
      /* injected test handles need not implement unref */
    }

    this.watchdog = { handle, dueAt, epoch, token, generation, phase };
    this.lastWatchdogTransition = transition;
  }

  private cancelWatchdog(): void {
    if (this.watchdog === null) return;
    this.seams.clearTimeout(this.watchdog.handle);
    this.watchdog = null;
    this.lastWatchdogTransition = 'cancelled';
  }

  /**
   * Callback revalidation is total and performed inside the callback (§6.6.1
   * step 7). Exactly one value is captured at arming: the immutable `epoch`.
   *
   * The captured epoch is necessary, not a convenience. Once an old timer's
   * callback has been queued and the slot replaced, live state is identical for
   * the stale and the current callback — both read the same slot — so nothing
   * readable at call time can distinguish them.
   */
  private onWatchdogFired(expectedEpoch: number): void {
    const slot = this.watchdog;

    // Epoch equality FIRST. No later check may run before this one, because
    // every later check is meaningless for a callback that does not own the slot.
    if (slot === null) {
      this.recordWatchdogRejection('null_slot', expectedEpoch, null);
      return;
    }
    if (slot.epoch !== expectedEpoch) {
      this.recordWatchdogRejection('stale_epoch', expectedEpoch, slot);
      return;
    }

    if (this.state === 'terminal') {
      // Terminal containment has already set the condition; exit silently.
      this.recordWatchdogRejection('realm_terminal', expectedEpoch, slot);
      return;
    }
    if (this.operation === null || this.operation.token !== slot.token) {
      this.recordWatchdogRejection('token_changed', expectedEpoch, slot);
      return;
    }
    if (this.operation.completed && this.operation.outstanding === 0) {
      this.recordWatchdogRejection('already_settled', expectedEpoch, slot);
      return;
    }
    if (this.operation.generation !== slot.generation) {
      this.recordWatchdogRejection('generation_changed', expectedEpoch, slot);
      return;
    }

    // The CURRENT phase is captured at this moment, not at arming.
    const phase = this.operation.phase;
    this.lastWatchdogOutcome = Object.freeze({
      transition: 'fired_and_revalidated' as const,
      rejection: null,
      token: slot.token,
      generation: slot.generation,
      phase,
      epoch: expectedEpoch,
    });
    this.lastWatchdogTransition = 'fired_and_revalidated';

    samsDebug.warn('embedding', 'embedding_ownership_unresolved', {
      phase,
      operation: slot.token,
      generation: slot.generation,
      transition: 'fired_and_revalidated',
    });

    // CP-062 step 13 (C-08) wires the watchdog producer here:
    // `enterUnavailable('ownership_stall', token, generation)` after this
    // complete revalidation, never before it.
    this.declareUnavailability('ownership_stall', null, slot.token, slot.generation, phase);
  }

  private recordWatchdogRejection(
    rejection: WatchdogRejectionReason,
    epoch: number,
    slot: WatchdogRecord | null,
  ): void {
    this.lastWatchdogOutcome = Object.freeze({
      transition: 'fired_and_rejected' as const,
      rejection,
      token: slot?.token ?? -1,
      generation: slot?.generation ?? -1,
      phase: null,
      epoch,
    });
    this.lastWatchdogTransition = 'fired_and_rejected';
  }

  // ── Observation surface for tests and diagnostics ──

  /** Allowlisted view of the single slot. Never exposes the handle object. */
  describeWatchdogSlot(): Omit<WatchdogRecord, 'handle'> | null {
    if (this.watchdog === null) return null;
    const { handle: _handle, ...rest } = this.watchdog;
    return { ...rest };
  }

  hasLiveWatchdogHandle(): boolean {
    return this.watchdog !== null;
  }

  getWatchdogEpochCounter(): number {
    return this.watchdogEpoch;
  }

  getLastWatchdogOutcome(): WatchdogOutcome | null {
    return this.lastWatchdogOutcome;
  }

  /** The single most recent watchdog transition (MF-09), never a history. */
  getLastWatchdogTransition(): WatchdogTransition | null {
    return this.lastWatchdogTransition;
  }

  /**
   * Producer call into the realm-local availability condition (§6.12, C-08).
   *
   * The guard holds NO local copy of the condition: `core/embedding-health.ts`
   * is the single home, and ACCIDENTAL duplicate module resolution must not be
   * able to split it - conditional, exactly as this guard's own singleton is,
   * on the carrier at that symbol behaving faithfully to its inspected shape
   * (Rev 33 / DD-22; file header). Absorbing/stale-settlement semantics live
   * there too, so this is a pure forward.
   *
   * TWO DIFFERENT PROPERTIES, deliberately not conflated:
   *   - `enterUnavailable` is total within DD-22's carrier precondition; and
   *   - this forward never throws into guard code, because the local try/catch
   *     below absorbs whatever the call THROWS. That much is the guard's own
   *     and does not depend on the carrier.
   * The second bounds throws ONLY. A catch cannot make a behaviour-substituting
   * carrier return, nor bound the synchronous time it consumes, so overall
   * totality at this boundary stays DD-22-conditional.
   * Either way this is strictly downstream of containment and can never block,
   * delay, reorder, weaken, or alter §6.9 steps 1-10.
   */
  private declareUnavailability(
    reason: 'terminal_device_loss' | 'ownership_stall',
    signal: ClassifierSignalId | null = null,
    token: number | null = null,
    generation: number | null = null,
    phase: EmbeddingOperationPhase | null = null,
  ): void {
    try {
      enterUnavailable(reason, token, generation, { classification: signal, phase });
    } catch {
      /* absorbed */
    }
  }

  private clearUnavailability(token: number, generation: number): void {
    try {
      clearUnavailable(token, generation);
    } catch {
      /* absorbed */
    }
  }

  // ── Module identity and log-level ownership (§6.4) ──

  isLoggingOwnershipBound(): boolean {
    return this.bound !== null;
  }

  /**
   * Bind the exact in-memory Transformers and ORT module objects, their
   * environment objects, and that exact Transformers module's `LogLevel.NONE`
   * value to the guard. The closed-world ownership interval begins BEFORE the
   * first factory/ORT session construction and does not end until every opaque
   * operation Promise has settled or the model-owner process is replaced (§6.4).
   *
   * AUDIT FINDING MF-06, resolved by Rev 25/26 through DELETION. No digest or
   * integrity string is bound into the runtime guard: §6.2 now states the guard
   * holds "no expected digest, integrity string, raw path, or `exclusivity-proof
   * state` field", and configured-build/plugin/lock/runtime-bundle digests
   * remain EXTERNAL release evidence (§6.4).
   *
   * The removed comparison could not fail — both operands were derived from the
   * same live module — and `setExpectedIntegrity()` had no legitimate caller,
   * because the CP defined no channel by which census evidence could reach a
   * running process. §12.5 item 10 now forbids all of it by name.
   */
  bindLoggingOwnership(binding: {
    transformers: object;
    transformersEnv: Record<string, unknown>;
    logLevelNone: number;
    ort: object;
    ortEnv: Record<string, unknown>;
  }): void {
    this.bound = { ...binding };
  }

  /**
   * Run immediately before EVERY Nomic pipeline/session factory invocation and
   * every warmup/scalar/batch/sub-batch `pipe(...)` invocation (§6.4).
   *
   * This is module-instance-global mutation, not per-invocation isolation. The
   * immediate checks detect pre-call drift but cannot observe a mid-operation
   * mutator; the privacy guarantee therefore depends on the full-operation
   * closed-world exclusivity proof, not on repeated reads alone.
   *
   * Never logs a raw identity path, absolute-path hash, setup exception, module
   * object, or bundle contents.
   */
  assertLoggingOwnership(current: {
    transformers: object;
    ort: object;
  }): LoggingOwnershipResult {
    const bound = this.bound;
    if (bound === null) return { ok: false, reason: 'not_bound' };

    // Rev 26 §6.4 numbering. The former step 2 — "integrity evidence still
    // matches the release census" — is DELETED (MF-06): its operands both came
    // from the same live module, so it could never fail, and §12.5 item 10 now
    // forbids the field, the setter, and the reason code by name.

    // 1 — exact module-object identity.
    if (!Object.is(current.transformers, bound.transformers) || !Object.is(current.ort, bound.ort)) {
      return { ok: false, reason: 'module_identity_mismatch' };
    }
    // 2 — use LogLevel.NONE exported by that exact bound Transformers module.
    try {
      bound.transformersEnv.logLevel = bound.logLevelNone;
    } catch {
      return { ok: false, reason: 'setup_failed' };
    }
    // 3 — the bound Transformers environment reads back NONE.
    if (bound.transformersEnv.logLevel !== bound.logLevelNone) {
      return { ok: false, reason: 'transformers_readback_failed' };
    }
    // 5 — independently verify the exact directly imported ORT module object.
    if (bound.ortEnv.logLevel !== 'fatal') {
      return { ok: false, reason: 'ort_readback_failed' };
    }
    return { ok: true };
  }

  // ── Child/test-realm-only reset (C-01, G-10) ──

  /**
   * Clears every live handle, the slot, the availability condition, and all
   * realm state. Gated to the supervised test realm so no production path can
   * reach it, and never re-exported from `src/index.ts`.
   */
  resetForTests(seams?: Partial<GuardSeams>): void {
    assertTestRealm();
    this.cancelWatchdog();
    this.state = 'unconfigured';
    this.terminalReason = null;
    this.terminalSignal = null;
    this.operation = null;
    this.liveGenerations.clear();
    this.terminalRetainedPipelines.length = 0;
    this.uncontrollableAtTerminal = 0;
    this.constructionResiduals = 0;
    this.nextToken = 1;
    this.nextGeneration = 1;
    this.watchdogEpoch = 0;
    this.lastWatchdogOutcome = null;
    this.lastWatchdogTransition = null;
    // C-01: the test reset clears the live handle AND the availability
    // condition, so no test leaks a pending handle or a set condition into
    // another test (§6.6.1 clause 12).
    resetEmbeddingHealthForTests();
    this.bound = null;
    this.incompatible = false;
    this.seams = seams ? { ...DEFAULT_SEAMS, ...seams } : DEFAULT_SEAMS;
  }

  /** Test-only: drive a watchdog callback directly, exactly as a timer would. */
  invokeWatchdogCallbackForTests(epoch: number): void {
    assertTestRealm();
    this.onWatchdogFired(epoch);
  }
}

function assertTestRealm(): void {
  if (process.env.SAMS_TEST_PROCESS !== '1') {
    throw new Error('SAMS embedding realm guard reset is available only in the supervised test realm');
  }
}

// ─── Realm singleton resolution (§6.1) ───────────────────────

interface GuardEnvelope {
  readonly descriptor: string;
  readonly version: number;
  readonly guard: EmbeddingRealmGuard;
}

/**
 * The contract surface a realm guard must expose. Checked structurally, by
 * name and arity-free `typeof`, because constructor identity is exactly what
 * is unavailable across duplicate module copies (below).
 *
 * AUDIT FINDING R-01. This listed only eight methods, so a same-descriptor,
 * same-version envelope implementing exactly those eight was ACCEPTED — while
 * `embedding.ts:130` calls `configure()` immediately, which was not among them.
 * The provider constructor then threw instead of receiving the intended
 * fail-closed incompatible guard. Fixing MF-01's `instanceof` defect had
 * replaced one wrong predicate with one that was too permissive.
 *
 * The list is now the union of the original eight and every guard method
 * production actually invokes.
 *
 * REGENERATE IT by running the census test, not by the two regexes this comment
 * used to recommend. Those matched only `guard.foo()` and
 * `getEmbeddingRealmGuard().foo()`; an aliased call evaded both, so the recipe
 * could not re-derive its own result:
 *
 *   bun run test -- tests/static/embedding-module-ownership.test.ts
 *
 * That test derives the set from the TypeScript AST, covering direct calls,
 * factory-initialized variables, transitive aliases, and typed parameters. Its
 * own documented limit is that a guard reaching a call site through an untyped
 * parameter, a helper return, or an object property is INVISIBLE to it rather
 * than flagged, so it corroborates the current tree rather than closing every
 * future propagation form.
 */
export const GUARD_CONTRACT_METHODS = [
  'admit',
  'advancePhase',
  'assertLoggingOwnership',
  'attachOperationPipeline',
  'bindLoggingOwnership',
  'completeOperation',
  'configure',
  'enterTerminal',
  'isFailureAccounted',
  'isLoggingOwnershipBound',
  'isTerminal',
  'markFailureAccounted',
  'markGenerationReady',
  'noteAttemptedDevice',
  'noteConstructionResidual',
  'notePublicTimeout',
  'observeSettlement',
  'openGeneration',
  'owns',
  'registerGeneration',
  'setOperationGeneration',
  'unregisterGeneration',
] as const;

/**
 * AUDIT FINDING 1 - compatibility is descriptor + version + CONTRACT SHAPE.
 *
 * This previously ended in `envelope.guard instanceof EmbeddingRealmGuard`,
 * which defeated the very mechanism it guarded. `Symbol.for(...)` exists so one
 * realm shares one guard ACROSS DUPLICATE MODULE COPIES that remain
 * behaviourally faithful to their inspected shape (6.1; DD-22). But each copy
 * evaluates its own `class EmbeddingRealmGuard`, so copy B's `instanceof`
 * against copy A's perfectly valid guard is FALSE. The envelope was then judged
 * incompatible, the realm failed closed, and a SECOND guard was created - split
 * realm state, which is 11.3 item 2 and defeats 16.1 criteria 4 and 6.
 *
 * Structural checking is not a weakening. It still rejects a foreign occupant
 * (CP-061's readiness registry has neither this descriptor nor this surface,
 * 11.3 item 28) and still rejects a version mismatch. What it drops is the one
 * predicate that cannot hold across the boundary it was meant to survive.
 */
function isCompatibleEnvelope(value: unknown): value is GuardEnvelope {
  try {
    if (value === null || typeof value !== 'object') return false;

    // AUDIT R15 — DESCRIPTOR CLASS, checked before any value is read.
    //
    // `Object.isFrozen(value)` alone was NOT sufficient, and the comment this
    // replaces asserted otherwise. Freezing makes an accessor non-configurable
    // but does NOT disable its setter, so a frozen envelope whose `guard` was a
    // getter/setter passed compatibility, the setter swapped the guard, and the
    // next lookup adopted the replacement. The probe reported
    // `{"isFrozen":true,"setterSwapped":true,"split":true}` — the realm split
    // §11.3 item 2 forbids, reached through the check written to prevent it.
    //
    // An immutable binding cannot be established by asking whether a thing is
    // frozen; it requires the property to BE an own data slot. Production
    // creates exactly that (`Object.freeze({descriptor, version, guard})`
    // yields data descriptors with `writable:false, configurable:false`), so
    // requiring it rejects nothing this module writes.
    //
    // Read that as NECESSITY, not sufficiency. An own data slot is what this
    // check requires; it does not establish that reads and writes behave as the
    // descriptor represents. Nothing inspectable can - a Proxy reports data
    // descriptors here while running separate `get`/`set` traps. That gap is
    // why DD-22 states a carrier precondition instead of a stronger check, and
    // it is the same limit the health validator documents (`core/
    // embedding-health.ts`, AUDIT R15).
    if (!Object.isFrozen(value)) return false;
    for (const field of ['descriptor', 'version', 'guard'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (descriptor === undefined) return false;
      if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
      if (descriptor.writable !== false || descriptor.configurable !== false) return false;
    }

    const envelope = value as Partial<GuardEnvelope>;
    if (envelope.descriptor !== GUARD_DESCRIPTOR) return false;
    if (envelope.version !== GUARD_CONTRACT_VERSION) return false;

    const guard = envelope.guard as Record<string, unknown> | null | undefined;
    if (guard === null || guard === undefined || typeof guard !== 'object') return false;
    // §6.1 names a "frozen contract" as an incompatibility condition alongside
    // descriptor and version. The guard mutates its own state fields on every
    // admission, so a frozen or sealed occupant would pass a shape-only check and
    // then throw at the first transition — accepted-but-unusable, which is the
    // same failure mode as R-02's frozen health envelope.
    //
    // Note this is the OPPOSITE requirement to the envelope's above, and both
    // are deliberate: the envelope binding must be immutable, while the guard
    // it names must remain mutable.
    if (Object.isFrozen(guard) || !Object.isExtensible(guard)) return false;
    return GUARD_CONTRACT_METHODS.every(method => typeof guard[method] === 'function');
  } catch {
    // AUDIT R15. A hostile getter or Proxy trap during inspection must reach
    // the fail-closed path rather than escaping into the caller, which resolves
    // the realm guard on every provider construction.
    return false;
  }
}

/**
 * Resolve the realm's single guard, surviving duplicate module resolution
 * inside one realm WHILE THE OCCUPANT AT THE SYMBOL REMAINS BEHAVIOURALLY
 * FAITHFUL to its inspected shape - DD-22's carrier precondition (file header).
 * That the duplication was accidental is not what the guarantee rests on.
 *
 * An existing value with an incompatible descriptor, version, or frozen
 * contract is a fail-closed generic-null condition before any factory/pipe
 * work. It MUST NOT be replaced, merged, or mistaken for readiness (§6.1).
 */
export function getEmbeddingRealmGuard(): EmbeddingRealmGuard {
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[GUARD_SYMBOL];

  if (existing !== undefined) {
    if (isCompatibleEnvelope(existing)) return existing.guard;
    // Fail closed. Never replace, merge, or coerce the existing value.
    const failed = new EmbeddingRealmGuard();
    failed.markIncompatible();
    return failed;
  }

  const guard = new EmbeddingRealmGuard();
  const envelope: GuardEnvelope = Object.freeze({
    descriptor: GUARD_DESCRIPTOR,
    version: GUARD_CONTRACT_VERSION,
    guard,
  });
  host[GUARD_SYMBOL] = envelope;
  return guard;
}

/** Test-only: the raw envelope, for duplicate-resolution and aliasing assertions. */
export function peekEmbeddingRealmGuardEnvelope(): unknown {
  return (globalThis as Record<symbol, unknown>)[GUARD_SYMBOL];
}
