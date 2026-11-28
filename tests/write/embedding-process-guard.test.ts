/**
 * Tests — CP-062 embedding realm guard
 *
 * Covers §12.1 (G-01…G-11), §12.3 (classifier and hostile objects), §12.4
 * (concrete-generation / no-release), the deterministic half of §12.5 (module
 * ownership and logging guard), and §12.10's watchdog rows V-01…V-08.
 *
 * Also covers G-12 / V-24: ordinary faithfully-incompatible guard envelopes -
 * version, descriptor, unfrozen envelope binding, and frozen guard contract -
 * each failing closed with the full consequence matrix.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/write/embedding-process-guard.test.ts
 * Raw `bun test` fails closed.
 */

import { describe, test, expect } from 'bun:test';
import {
  EmbeddingRealmGuard,
  classifyEmbeddingError,
  getEmbeddingRealmGuard,
  peekEmbeddingRealmGuardEnvelope,
  EMBEDDING_REALM_GUARD_SYMBOL_KEY,
  RUNTIME_READINESS_SYMBOL_KEY,
  type ClassifierContext,
  type GuardSeams,
  type GuardTimerHandle,
} from '../../src/write/embedding-process-guard.js';
import {
  EMBEDDING_INIT_UNAVAILABLE_MS,
  EMBEDDING_STALL_UNAVAILABLE_MS,
} from '../../src/constants.js';
import { getEmbeddingAvailability } from '../../src/core/embedding-health.js';
import { samsDebug } from '../../src/core/debug.js';
import type { EmbeddingUnavailableReason } from '../../src/types.js';

/**
 * The availability condition as produced by the REAL health module (C-08).
 *
 * Projected to null-when-available so these assertions read the same way they
 * did against the step-12 placeholder, while now asserting against
 * `core/embedding-health.ts` itself rather than guard-local state. The guard
 * holds no copy of the condition.
 *
 * `reason` is {@link EmbeddingUnavailableReason} **imported**, not the two
 * members inlined. The inlined form was a second, silent declaration of a
 * closed set that `types.ts` owns: CP-063 B3 and Rev 51 D-7 widened that
 * union and this projection became uncompilable, having asserted a completeness
 * it was never the authority for. Every reason assertion below still pins an
 * exact member at its own site, so the discrimination lives where it belongs
 * and this annotation stops claiming to be the union's definition.
 */
function condition(): {
  reason: EmbeddingUnavailableReason;
  token: number | null;
  generation: number | null;
} | null {
  const current = getEmbeddingAvailability();
  return current.available
    ? null
    : { reason: current.reason, token: current.token, generation: current.generation };
}

// ─── Deterministic seams ─────────────────────────────────────

interface FakeTimer {
  handle: GuardTimerHandle;
  callback: () => void;
  dueAt: number;
  cleared: boolean;
}

/**
 * Instrumented timer seam. V-02/V-03 assert clear-before-set ordering and the
 * exact `clearTimeout`/`setTimeout` call counts through this, never through
 * handle-object identity — asserting `oldHandle === newHandle` is itself a
 * failure (§11.3 item 31) because it can only be satisfied by failing to cancel.
 */
class TimerSeam {
  now = 1_000_000;
  /** Ordered log of every timer operation, for clear-before-set proofs. */
  readonly ops: string[] = [];
  private readonly timers: FakeTimer[] = [];
  private nextId = 1;

  seams(): Partial<GuardSeams> {
    return {
      now: () => this.now,
      setTimeout: (callback: () => void, ms: number): GuardTimerHandle => {
        const handle: GuardTimerHandle = { } as GuardTimerHandle;
        (handle as Record<string, unknown>).__id = this.nextId++;
        this.ops.push('set');
        this.timers.push({ handle, callback, dueAt: this.now + ms, cleared: false });
        return handle;
      },
      clearTimeout: (handle: GuardTimerHandle): void => {
        this.ops.push('clear');
        const timer = this.timers.find(candidate => candidate.handle === handle);
        if (timer) timer.cleared = true;
      },
    };
  }

  get setCount(): number { return this.ops.filter(op => op === 'set').length; }
  get clearCount(): number { return this.ops.filter(op => op === 'clear').length; }

  liveCount(): number {
    return this.timers.filter(timer => !timer.cleared).length;
  }

  /** Advance the clock and run every callback that has come due, in order. */
  advance(ms: number): void {
    this.now += ms;
    for (const timer of [...this.timers]) {
      if (!timer.cleared && timer.dueAt <= this.now) {
        timer.cleared = true;
        timer.callback();
      }
    }
  }

  /** Run a callback that was queued before its handle was cleared (V-04). */
  fireEvenIfCleared(index: number): void {
    this.timers[index]!.callback();
  }
}

function freshGuard(seams?: Partial<GuardSeams>): EmbeddingRealmGuard {
  const guard = getEmbeddingRealmGuard();
  guard.resetForTests(seams);
  return guard;
}

const INFERENCE_WEBGPU: ClassifierContext = {
  kind: 'inference',
  attemptedDevice: null,
  activeDevice: 'webgpu',
};

/** A promise plus its resolvers, for deterministic settlement control. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Let every already-queued microtask drain. */
const drain = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

/**
 * Strip comments so a source-scanning assertion tests USE, not MENTION.
 *
 * This distinction is load-bearing rather than cosmetic. The guard's doc
 * comments deliberately state that it uses no `FinalizationRegistry` and
 * coordinates no `Worker`, so a predicate applied to raw text reports the exact
 * opposite of the truth — and would equally pass a source that mentioned a
 * construct in a comment while using it in code. Every source-scanning
 * assertion in the CP-062 suites goes through this.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ─── §12.1 Realm state and provider instances ────────────────

describe('CP-062 §12.1 — realm state and provider instances', () => {
  test('G-01 first import/provider: shared versioned guard, unconfigured→idle', () => {
    const guard = freshGuard();
    expect(guard.getState()).toBe('unconfigured');
    expect(guard.descriptor).toBe('dtd.sams.embedding-realm-guard');
    expect(guard.contractVersion).toBe(1);
    guard.configure();
    expect(guard.getState()).toBe('idle');
  });

  test('G-02 the envelope is a frozen contract at the exact descriptor/version', () => {
    const first = getEmbeddingRealmGuard();
    expect(getEmbeddingRealmGuard()).toBe(first);
    const envelope = peekEmbeddingRealmGuardEnvelope() as { descriptor: string; version: number; guard: unknown };
    expect(envelope.descriptor).toBe('dtd.sams.embedding-realm-guard');
    expect(envelope.version).toBe(1);
    expect(envelope.guard).toBe(first);
    // The envelope THIS MODULE writes is frozen with own data descriptors, so a
    // second module copy cannot reassign `guard` on it. That is a fact about the
    // production envelope below, NOT a general inference from frozenness:
    // `Object.isFrozen()` does not disable an accessor's setter, and the frozen
    // accessor-envelope fixtures later in this file plant exactly that and prove
    // the setter still runs. Inspection cannot establish behaviour (DD-22).
    expect(Object.isFrozen(envelope)).toBe(true);
  });

  // AUDIT FINDING MF-01. The previous G-02 called `getEmbeddingRealmGuard()`
  // twice through ONE module evaluation, so it could not fail for the reason it
  // named: a single evaluation has a single class object, and the nominal
  // `instanceof` check it was supposed to exercise always held.
  //
  // This loads a GENUINELY SECOND module instance. Its non-vacuity guard is the
  // first assertion: if Bun ever returns the same module for a query-distinct
  // specifier, the exported function objects are identical and the test FAILS
  // rather than silently proving nothing.
  //
  // CALIBRATION: against the pre-fix `envelope.guard instanceof
  // EmbeddingRealmGuard`, copy B's class object differs, the realm's valid guard
  // is judged incompatible, and copy B returns a fail-closed surrogate whose
  // `admit()` refuses with `guard_incompatible` - which the auditor reproduced
  // directly. Against the structural check, the same singleton is returned and
  // admission succeeds. Opposite results through the same path.
  test('G-02 / MF-01 a duplicated module copy returns the SAME realm guard', async () => {
    const first = getEmbeddingRealmGuard();

    // Assembled at runtime: TypeScript cannot resolve a query-suffixed
    // specifier statically (TS2307), and `tsc --noEmit` is part of this
    // suite's gate. Bun resolves it at runtime and yields a real second
    // evaluation, which the non-vacuity assertion below confirms.
    const duplicateSpecifier = '../../src/write/embedding-process-guard.js' + '?duplicate-copy=1';
    const copy = await import(duplicateSpecifier) as {
      getEmbeddingRealmGuard: typeof getEmbeddingRealmGuard;
    };

    // Non-vacuity: this must be a real second evaluation, not a cache hit.
    expect(copy.getEmbeddingRealmGuard).not.toBe(getEmbeddingRealmGuard);

    const second = copy.getEmbeddingRealmGuard();

    // The realm shares ONE guard across ACCIDENTAL duplicate module resolution
    // (6.1), while the occupant at the realm symbol behaves faithfully to its
    // inspected shape (Rev 33 / DD-22; the module's file header); splitting it
    // is 11.3 item 2 and defeats 16.1 criteria 4 and 6. This asserts nothing
    // about a behaviour-substituting in-realm carrier, which is out of scope.
    expect(second).toBe(first);

    // And it is the live singleton, not a fail-closed surrogate: a surrogate
    // refuses admission with `guard_incompatible`.
    const admission = second.admit('inference');
    expect(admission.admitted).toBe(true);
    if (admission.admitted) second.completeOperation(admission.token);
  });

  /**
   * AUDIT FINDING R-01. Fixing MF-01's `instanceof` defect replaced one wrong
   * predicate with one that was too permissive: only eight methods were
   * checked, so a same-descriptor/same-version guard implementing exactly those
   * eight was ACCEPTED — while `embedding.ts:130` calls `configure()`
   * immediately, so the provider constructor threw instead of receiving the
   * intended fail-closed guard.
   *
   * The three cases below share one object and vary ONE property each, so
   * contract completeness and mutability are isolated as the discriminators
   * rather than inferred.
   */
  test('R-01 an incomplete or frozen same-version guard contract is rejected', () => {
    const host = globalThis as Record<symbol, unknown>;
    const key = Symbol.for(EMBEDDING_REALM_GUARD_SYMBOL_KEY);
    const saved = host[key];

    const ORIGINAL_EIGHT = [
      'admit', 'owns', 'completeOperation', 'isTerminal',
      'enterTerminal', 'observeSettlement', 'advancePhase', 'registerGeneration',
    ];
    const REMAINDER = [
      'assertLoggingOwnership', 'attachOperationPipeline', 'bindLoggingOwnership',
      'configure', 'isFailureAccounted', 'isLoggingOwnershipBound',
      'markFailureAccounted', 'markGenerationReady', 'noteAttemptedDevice',
      'noteConstructionResidual', 'notePublicTimeout', 'openGeneration',
      'setOperationGeneration', 'unregisterGeneration',
    ];

    try {
      const stub: Record<string, unknown> = {};
      for (const name of ORIGINAL_EIGHT) stub[name] = () => undefined;
      // Frozen exactly as production writes it, so this negative attributes to
      // method incompleteness alone and not to envelope mutability.
      host[key] = Object.freeze({
        descriptor: 'dtd.sams.embedding-realm-guard', version: 1, guard: stub,
      });

      // (a) NEGATIVE — exactly the eight formerly-checked methods. Otherwise a
      // perfectly valid envelope, which is what makes it confusable.
      expect(typeof stub.configure).toBe('undefined');
      const rejected = getEmbeddingRealmGuard();
      expect(rejected).not.toBe(stub);
      const refusedAdmission = rejected.admit('inference');
      expect(refusedAdmission.admitted).toBe(false);
      if (!refusedAdmission.admitted) {
        expect(refusedAdmission.refusal).toBe('guard_incompatible');
      }

      // (b) POSITIVE — the SAME object, completed. Only contract completeness
      // changed, and it is now adopted as the realm guard.
      for (const name of REMAINDER) stub[name] = () => undefined;
      host[key] = Object.freeze({
        descriptor: 'dtd.sams.embedding-realm-guard', version: 1, guard: stub,
      });
      expect(getEmbeddingRealmGuard() as unknown).toBe(stub);

      // (c) NEGATIVE - AUDIT R-01's remaining half. The same complete guard in
      // an UNFROZEN envelope. This case previously served as the POSITIVE here,
      // so the test certified the opposite of the requirement it names.
      //
      // The envelope is the contract binding: production freezes it, and an
      // unfrozen one lets a duplicate module copy reassign `guard`, splitting
      // the realm the symbol exists to keep single. The guard object itself
      // must stay MUTABLE, which is why (d) asserts the opposite about it.
      host[key] = { descriptor: 'dtd.sams.embedding-realm-guard', version: 1, guard: stub };
      const unfrozenResolved = getEmbeddingRealmGuard();
      expect(unfrozenResolved).not.toBe(stub);
      expect(unfrozenResolved.admit('inference').admitted).toBe(false);

      // (c2) NEGATIVE - AUDIT R15, the case a data-property envelope could not
      // discriminate. `Object.isFrozen` makes an accessor non-configurable but
      // does NOT disable its setter, so a FROZEN envelope whose `guard` is an
      // accessor passed compatibility, the setter swapped the guard, and the
      // next lookup adopted the replacement: the realm split (§11.3 item 2)
      // reached through the very check written to prevent it.
      const replacement: Record<string, unknown> = {};
      for (const name of [...ORIGINAL_EIGHT, ...REMAINDER]) replacement[name] = () => undefined;
      let backing: unknown = stub;
      const accessorEnvelope: Record<string, unknown> = {
        descriptor: 'dtd.sams.embedding-realm-guard', version: 1,
      };
      Object.defineProperty(accessorEnvelope, 'guard', {
        enumerable: true,
        get: () => backing,
        set: (next: unknown) => { backing = next; },
      });
      Object.freeze(accessorEnvelope);
      expect(Object.isFrozen(accessorEnvelope)).toBe(true);
      host[key] = accessorEnvelope;

      const accessorResolved = getEmbeddingRealmGuard();
      expect(accessorResolved).not.toBe(stub);
      expect(accessorResolved.admit('inference').admitted).toBe(false);

      // The fact the previous comment denied: the setter still runs on a frozen
      // envelope. This assertion is what makes the rejection above meaningful
      // rather than incidental.
      (accessorEnvelope as { guard: unknown }).guard = replacement;
      expect(backing).toBe(replacement);
      expect(getEmbeddingRealmGuard() as unknown).not.toBe(replacement);

      // (c) NEGATIVE — the same complete object, frozen. §6.1 names a frozen
      // contract as an incompatibility condition; the guard mutates its own
      // state on every admission, so a frozen occupant is accepted-but-unusable.
      Object.freeze(stub);
      // Re-plant a properly FROZEN envelope so this rejection attributes to the
      // frozen guard alone, not to (c)'s unfrozen envelope still being in place.
      host[key] = Object.freeze({
        descriptor: 'dtd.sams.embedding-realm-guard', version: 1, guard: stub,
      });
      const frozenResolved = getEmbeddingRealmGuard();
      expect(frozenResolved).not.toBe(stub);
      const frozenAdmission = frozenResolved.admit('inference');
      expect(frozenAdmission.admitted).toBe(false);
    } finally {
      if (saved === undefined) delete host[key];
      else host[key] = saved;
    }
  });

  /**
   * AUDIT FINDING R-04 (5). The guard's two census sites — G-01
   * (`embedding_realm_terminal`) and G-02 (`embedding_ownership_unresolved`) —
   * appeared only in census mapping and comments. This file never captured
   * either diagnostic or its payload, so §7.2 L1001's "positive appearance of
   * every permitted field" was unproven for both. Rev 27 states explicitly that
   * existing state-logic coverage is not payload evidence.
   *
   * Captured BY VALUE rather than parsed from the log, so the exact permitted
   * key set can be pinned and an added field fails.
   */
  function captureGuardDiagnostics(): {
    calls: Array<{ event: string; payload: Record<string, unknown> }>;
    restore: () => void;
  } {
    const calls: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const original = { warn: samsDebug.warn, info: samsDebug.info };
    const record = (event: string, payload?: Record<string, unknown>): void => {
      calls.push({ event, payload: payload ?? {} });
    };
    samsDebug.warn = (_c: string, event: string, payload?: Record<string, unknown>) => record(event, payload);
    samsDebug.info = (_c: string, event: string, payload?: Record<string, unknown>) => record(event, payload);
    return {
      calls,
      restore: () => { samsDebug.warn = original.warn; samsDebug.info = original.info; },
    };
  }

  test('R-04(5) G-01 the realm-terminal diagnostic carries exactly its permitted payload', () => {
    const guard = freshGuard();
    guard.configure();
    const admission = guard.admit('inference');
    expect(admission.admitted).toBe(true);
    const token = admission.admitted ? admission.token : -1;

    const capture = captureGuardDiagnostics();
    // Calibrate: a live call is captured, a call after restore is not.
    samsDebug.warn('embedding', 'calibration_probe', { a: 1 });
    expect(capture.calls.some(c => c.event === 'calibration_probe')).toBe(true);

    guard.enterTerminal('device_lost_bracketed', token);
    capture.restore();
    samsDebug.warn('embedding', 'after_restore_probe', {});
    expect(capture.calls.some(c => c.event === 'after_restore_probe')).toBe(false);

    const emitted = capture.calls.filter(c => c.event === 'embedding_realm_terminal');
    expect(emitted).toHaveLength(1);
    const payload = emitted[0]!.payload;

    // POSITIVE appearance of every permitted field, and the EXACT set, so an
    // added field fails here rather than widening the privacy boundary.
    expect(Object.keys(payload).sort()).toEqual(['reason', 'retained', 'signal', 'uncontrollable']);
    expect(payload.signal).toBe('device_lost_bracketed');
    expect(typeof payload.reason).toBe('string');
    // §7.1 permits these as object-lifetime counts; they must be integers.
    expect(Number.isInteger(payload.retained as number)).toBe(true);
    expect(Number.isInteger(payload.uncontrollable as number)).toBe(true);
    // Negative: no raw error, path, or content of any kind.
    expect(/[A-Za-z]:\\|Error|stack/u.test(JSON.stringify(payload))).toBe(false);
  });

  test('R-04(5) G-02 the ownership-unresolved diagnostic carries exactly its permitted payload', () => {
    const guard = freshGuard();
    guard.configure();
    const admission = guard.admit('factory');
    expect(admission.admitted).toBe(true);
    const token = admission.admitted ? admission.token : -1;

    const slot = guard.describeWatchdogSlot();
    expect(slot).not.toBeNull();

    const capture = captureGuardDiagnostics();
    guard.invokeWatchdogCallbackForTests(slot!.epoch);
    capture.restore();

    const emitted = capture.calls.filter(c => c.event === 'embedding_ownership_unresolved');
    expect(emitted).toHaveLength(1);
    const payload = emitted[0]!.payload;

    expect(Object.keys(payload).sort()).toEqual(['generation', 'operation', 'phase', 'transition']);
    // Closed enumerations, not free text (§7.1).
    expect(['factory', 'warmup', 'inference']).toContain(payload.phase as string);
    expect(payload.transition as string).toBe('fired_and_revalidated');
    expect(payload.operation).toBe(token);
    expect(/[A-Za-z]:\\|Error|stack/u.test(JSON.stringify(payload))).toBe(false);
  });

  test('G-02 the guard key never aliases CP-061 runtime readiness (§11.3 item 28)', () => {
    expect(EMBEDDING_REALM_GUARD_SYMBOL_KEY).not.toBe(RUNTIME_READINESS_SYMBOL_KEY);
    expect(Symbol.for(EMBEDDING_REALM_GUARD_SYMBOL_KEY))
      .not.toBe(Symbol.for(RUNTIME_READINESS_SYMBOL_KEY));
    // The readiness key must be untouched by guard resolution.
    const readiness = (globalThis as Record<symbol, unknown>)[Symbol.for(RUNTIME_READINESS_SYMBOL_KEY)];
    getEmbeddingRealmGuard();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for(RUNTIME_READINESS_SYMBOL_KEY)]).toBe(readiness);
  });

  test('G-03 two providers before terminal operate serially; no healthy strong retention', () => {
    const guard = freshGuard();
    const pipelineA = { id: 'a' };
    const pipelineB = { id: 'b' };
    const genA = guard.openGeneration();
    const genB = guard.openGeneration();
    guard.noteAttemptedDevice(genA, 'webgpu');
    guard.registerGeneration(genA, pipelineA, 'webgpu');
    guard.noteAttemptedDevice(genB, 'webgpu');
    guard.registerGeneration(genB, pipelineB, 'webgpu');

    expect(guard.getLiveGenerationCount()).toBe(2);
    // Weak entries only — terminal retention is empty while healthy (§6.11).
    expect(guard.getTerminalRetainedCount()).toBe(0);
    expect(guard.isTerminallyRetained(pipelineA)).toBe(false);

    const first = guard.admit('inference', genA);
    expect(first.admitted).toBe(true);
    guard.completeOperation((first as { token: number }).token);
    const second = guard.admit('inference', genB);
    expect(second.admitted).toBe(true);
  });

  test('G-04 one owner; every nonowner returns a refusal with no side effect', () => {
    const guard = freshGuard();
    const owner = guard.admit('inference');
    expect(owner.admitted).toBe(true);

    const background = guard.admit('inference');
    const foreground = guard.admit('factory');
    expect(background).toEqual({ admitted: false, refusal: 'busy' });
    expect(foreground).toEqual({ admitted: false, refusal: 'busy' });

    // The refused calls neither replaced the owner nor armed a second watchdog.
    expect(guard.owns((owner as { token: number }).token)).toBe(true);
    expect(guard.getWatchdogEpochCounter()).toBe(1);
  });

  test('G-05 generic warmup fallback unregisters the failed generation', () => {
    const guard = freshGuard();
    const pipeline = { id: 'warm-fail' };
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'dml');
    guard.registerGeneration(generation, pipeline, 'dml');
    expect(guard.getLiveGenerationCount()).toBe(1);

    guard.unregisterGeneration(generation);
    expect(guard.getLiveGenerationCount()).toBe(0);
    expect(guard.getTerminalRetainedCount()).toBe(0);
  });

  test('G-06 dead weak entries are pruned opportunistically, with no finalizer', () => {
    let alive = true;
    const guard = freshGuard({
      weakRef: <T extends object>(target: T) => ({ deref: () => (alive ? target : undefined) }),
    });
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'webgpu');
    guard.registerGeneration(generation, { id: 'collected' }, 'webgpu');
    expect(guard.getLiveGenerationCount()).toBe(1);

    alive = false;
    expect(guard.pruneDeadGenerations()).toBe(1);
    expect(guard.getLiveGenerationCount()).toBe(0);
  });

  test('G-07 terminal promotes every live pipeline plus the current direct reference', () => {
    const guard = freshGuard();
    const pipelineA = { id: 'a' };
    const pipelineB = { id: 'b' };
    const current = { id: 'current' };
    const genA = guard.openGeneration();
    const genB = guard.openGeneration();
    guard.noteAttemptedDevice(genA, 'webgpu');
    guard.registerGeneration(genA, pipelineA, 'webgpu');
    guard.noteAttemptedDevice(genB, 'webgpu');
    guard.registerGeneration(genB, pipelineB, 'webgpu');

    const admission = guard.admit('inference', genA);
    const token = (admission as { token: number }).token;
    guard.attachOperationPipeline(token, current);

    guard.enterTerminal('device_lost_bracketed', token);

    expect(guard.isTerminal()).toBe(true);
    expect(guard.getTerminalReason()).toBe('webgpu_device_lost');
    expect(guard.isTerminallyRetained(pipelineA)).toBe(true);
    expect(guard.isTerminallyRetained(pipelineB)).toBe(true);
    expect(guard.isTerminallyRetained(current)).toBe(true);
    expect(guard.getTerminalRetainedCount()).toBe(3);
    // Every generation is fenced; late publication is rejected.
    expect(guard.describeGenerations().every(row => row.state === 'fenced')).toBe(true);
    expect(guard.isGenerationFenced(genA)).toBe(true);
  });

  test('G-08 a weak target already dead at terminal is reported as uncontrollable only', () => {
    const live = { id: 'live' };
    const dead = { id: 'dead' };
    let deadAlive = true;
    const guard = freshGuard({
      weakRef: <T extends object>(target: T) => ({
        deref: () => ((target as unknown) === dead && !deadAlive ? undefined : target),
      }),
    });
    const genLive = guard.openGeneration();
    const genDead = guard.openGeneration();
    guard.noteAttemptedDevice(genLive, 'webgpu');
    guard.registerGeneration(genLive, live, 'webgpu');
    guard.noteAttemptedDevice(genDead, 'webgpu');
    guard.registerGeneration(genDead, dead, 'webgpu');

    deadAlive = false;
    guard.enterTerminal('webgpu_device_lost');

    // The dead target is pruned before promotion, so it makes no false retention
    // claim and no dispose/release is attempted on it.
    expect(guard.isTerminallyRetained(live)).toBe(true);
    expect(guard.isTerminallyRetained(dead)).toBe(false);
    expect(guard.getTerminalRetainedCount()).toBe(1);
  });

  test('G-09 a provider constructed after terminal is refused before any work', () => {
    const guard = freshGuard();
    guard.enterTerminal('dxgi_error_device_hung');
    expect(guard.admit('factory')).toEqual({ admitted: false, refusal: 'terminal' });
    expect(guard.admit('inference')).toEqual({ admitted: false, refusal: 'terminal' });
  });

  test('G-10 child/test reset clears the watchdog handle and the availability condition', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('factory');
    const token = (admission as { token: number }).token;
    timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);
    expect(condition()).not.toBeNull();
    void token;

    guard.resetForTests();
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
    expect(guard.describeWatchdogSlot()).toBeNull();
    expect(condition()).toBeNull();
    expect(guard.getState()).toBe('unconfigured');
  });

  test('G-10 reset is unreachable outside the supervised test realm', () => {
    const guard = freshGuard();
    const prior = process.env.SAMS_TEST_PROCESS;
    delete process.env.SAMS_TEST_PROCESS;
    try {
      expect(() => guard.resetForTests()).toThrow(/supervised test realm/);
    } finally {
      if (prior === undefined) delete process.env.SAMS_TEST_PROCESS;
      else process.env.SAMS_TEST_PROCESS = prior;
    }
  });

  test('G-10 the reset is not exported by the native package entries', async () => {
    for (const entry of [import('../../server.ts'), import('../../rpc.ts'), import('../../tui.ts')]) {
      const api = await entry;
      expect(Object.keys(api)).toEqual(['default']);
      expect(api.default).toBeDefined();
    }
  });

  test('G-11 guard source uses no FinalizationRegistry and stores no healthy strong pipeline', async () => {
    const source = await Bun.file(
      new URL('../../src/write/embedding-process-guard.ts', import.meta.url),
    ).text();

    // Calibrate the instrument before trusting its result. Pass a positive and a
    // confusable negative — a real use and a comment mentioning the same
    // construct — and require OPPOSITE results. Resemblance is what tests
    // discrimination; silence proves nothing.
    expect(codeOnly('const r = new FinalizationRegistry(cb);')).toContain('FinalizationRegistry');
    expect(codeOnly('// SAMS uses no FinalizationRegistry anywhere')).not.toContain('FinalizationRegistry');
    expect(codeOnly('/* coordinates no Worker */')).not.toContain('Worker');

    const code = codeOnly(source);
    expect(code).not.toContain('FinalizationRegistry');
    // Every healthy registration goes through the weak-ref seam.
    expect(/ref:\s*this\.seams\.weakRef\(/.test(code)).toBe(true);
    // Strong retention exists in exactly one place, and it is terminal only.
    const strongPushes = code.match(/terminalRetainedPipelines\.push\(/g) ?? [];
    expect(strongPushes.length).toBe(2); // live generations + current direct reference
  });

  test('an incompatible existing realm value fails closed and is never replaced', () => {
    const key = Symbol.for(EMBEDDING_REALM_GUARD_SYMBOL_KEY);
    const host = globalThis as Record<symbol, unknown>;
    const saved = host[key];
    // Named for what it IS: an ordinary, faithful, frozen object carrying a
    // foreign descriptor. Calling it "hostile" invited the intent-vs-mechanism
    // confusion DD-22 exists to remove - nothing here substitutes behaviour.
    const foreignEnvelope = Object.freeze({ descriptor: 'someone-elses-guard', version: 99 });
    host[key] = foreignEnvelope;
    try {
      const guard = getEmbeddingRealmGuard();
      expect(guard.isIncompatible()).toBe(true);
      // Fail-closed generic-null before any factory/pipe work.
      expect(guard.admit('factory')).toEqual({ admitted: false, refusal: 'guard_incompatible' });
      // The existing value is neither replaced nor merged.
      expect(host[key]).toBe(foreignEnvelope);
    } finally {
      host[key] = saved;
    }
  });

  test('V-24 each ordinary incompatible envelope form fails closed independently', () => {
    const key = Symbol.for(EMBEDDING_REALM_GUARD_SYMBOL_KEY);
    const readinessKey = Symbol.for(RUNTIME_READINESS_SYMBOL_KEY);
    const host = globalThis as Record<symbol, unknown>;
    const saved = host[key];
    const savedReadiness = host[readinessKey];

    // A REAL guard object as the payload, so each form differs from a VALID
    // envelope in EXACTLY the named dimension. With a `{}` stand-in, every
    // rejection could equally be the missing-contract-methods check firing,
    // and "version mismatch fails closed" would be confounded.
    const realGuard = getEmbeddingRealmGuard();

    // All three are ORDINARY objects, faithful to their inspected shape - no
    // Proxy, no accessor, no hostile carrier. V-24 is the accidental-divergence
    // case the singleton owes and makes no hostile-carrier guarantee (DD-22).
    const forms: ReadonlyArray<readonly [string, unknown]> = [
      ['version mismatch', Object.freeze({
        descriptor: 'dtd.sams.embedding-realm-guard', version: 99, guard: realGuard,
      })],
      ['descriptor mismatch', Object.freeze({
        descriptor: 'someone-elses-guard', version: 1, guard: realGuard,
      })],
      // Rejection of THIS form is jointly enforced by two gates that overlap
      // ON THIS FIXTURE: `!Object.isFrozen(value)` and the
      // `writable:false, configurable:false` descriptor requirement, since
      // `Object.freeze` produces exactly those descriptors. Disabling either
      // alone leaves the other rejecting, so a single-gate probe shows no
      // failure here - measured, after predicting the opposite.
      //
      // That is fixture-level overlap, NOT a dead predicate. The sixth gate
      // established both are load-bearing elsewhere: a shaped-but-extensible
      // object isolates `Object.isFrozen`, and a frozen ACCESSOR envelope
      // isolates the descriptor gate. Calibrating this fixture needs both
      // disabled; neither may be removed.
      ['unfrozen envelope binding', {
        descriptor: 'dtd.sams.embedding-realm-guard', version: 1, guard: realGuard,
      }],
      // G-12's actual "frozen contract" class, which the three forms above do
      // NOT cover. §6.1 and the guard source at :1390-1399 give it the opposite
      // sense to the row above: the envelope BINDING must be immutable while
      // the guard it names must remain MUTABLE, because the guard mutates its
      // own state on every admission. A frozen or non-extensible guard is
      // accepted-but-unusable and must be rejected.
      //
      // A SEPARATE instance, never the shared singleton - freezing that would
      // leak across files and introduce exactly the full-suite order
      // dependency the readiness-restore regression already cost this round.
      ['frozen guard contract', Object.freeze({
        descriptor: 'dtd.sams.embedding-realm-guard',
        version: 1,
        guard: Object.freeze(new EmbeddingRealmGuard()),
      })],
    ];

    try {
      for (const [label, occupant] of forms) {
        host[key] = occupant;
        const guard = getEmbeddingRealmGuard();
        expect(`${label}:${guard.isIncompatible()}`).toBe(`${label}:true`);

        // Generic-null BEFORE any factory or pipe work, on both entry phases.
        expect(guard.admit('factory')).toEqual({ admitted: false, refusal: 'guard_incompatible' });
        expect(guard.admit('inference')).toEqual({ admitted: false, refusal: 'guard_incompatible' });

        // Never replaced, merged, or coerced.
        expect(host[key]).toBe(occupant);
        // No split state. NOT object identity - measurement showed each lookup
        // under an incompatible occupant returns a FRESH fail-closed guard that
        // is never stored, which is correct: it refuses to write to the symbol.
        // Identity is therefore the wrong property. What "no split state" means
        // here is that no second guard is installed beside the rejected
        // occupant and every lookup is equally inert, so there is no divergent
        // state for two callers to observe.
        const second = getEmbeddingRealmGuard();
        expect(`${label}:${second.isIncompatible()}`).toBe(`${label}:true`);
        expect(second.admit('factory')).toEqual({ admitted: false, refusal: 'guard_incompatible' });
        expect(host[key]).toBe(occupant);
        // No readiness alias - CP-061's symbol is untouched (§11.3 item 28).
        expect(host[readinessKey]).toBe(savedReadiness);
      }
    } finally {
      host[key] = saved;
      // The readiness symbol is READ ONLY - never restored. An earlier suite
      // file installs `dtd.sams.runtime-readiness.v1` as a NON-WRITABLE
      // property, so assigning it here threw "Attempted to assign to readonly
      // property" under full-suite ordering while passing in isolation, where
      // the symbol is absent and the delete branch ran instead. This test only
      // ever reads readiness to assert it is untouched, so it must not write it.
    }
  });
});

// ─── §12.3 Classifier and hostile objects ────────────────────

describe('CP-062 §12.3 — exact classifier', () => {
  const SIGNALS = [
    ['[Device] is lost', 'device_lost_bracketed'],
    ['WebGPU device lost', 'webgpu_device_lost'],
    ['DXGI_ERROR_DEVICE_HUNG', 'dxgi_error_device_hung'],
    ['DXGI_ERROR_DEVICE_REMOVED', 'dxgi_error_device_removed'],
    ['DXGI_ERROR_DEVICE_RESET', 'dxgi_error_device_reset'],
    ['0x887A0005', 'hresult_887a0005'],
    ['0x887A0006', 'hresult_887a0006'],
    ['0x887A0007', 'hresult_887a0007'],
  ] as const;

  test('1. every fixed signal matches only under exact WebGPU context', () => {
    for (const [text, id] of SIGNALS) {
      // (a) construction/warmup with attemptedDevice === 'webgpu'
      expect(classifyEmbeddingError(new Error(text), {
        kind: 'construction', attemptedDevice: 'webgpu', activeDevice: null,
      })).toEqual({ kind: 'webgpu_device_lost', signal: id });
      expect(classifyEmbeddingError(new Error(text), {
        kind: 'warmup', attemptedDevice: 'webgpu', activeDevice: null,
      })).toEqual({ kind: 'webgpu_device_lost', signal: id });
      // (b) inference on a bound webgpu pipeline
      expect(classifyEmbeddingError(new Error(text), INFERENCE_WEBGPU))
        .toEqual({ kind: 'webgpu_device_lost', signal: id });

      // The same text under every other context stays generic.
      for (const device of ['cpu', 'dml', 'cuda', 'unknown']) {
        expect(classifyEmbeddingError(new Error(text), {
          kind: 'construction', attemptedDevice: device, activeDevice: null,
        })).toEqual({ kind: 'generic' });
        expect(classifyEmbeddingError(new Error(text), {
          kind: 'inference', attemptedDevice: null, activeDevice: device,
        })).toEqual({ kind: 'generic' });
      }
      // Missing context is generic.
      expect(classifyEmbeddingError(new Error(text), {
        kind: 'inference', attemptedDevice: null, activeDevice: null,
      })).toEqual({ kind: 'generic' });
      // Conflicting context is generic even though the active device is webgpu.
      expect(classifyEmbeddingError(new Error(text), {
        kind: 'inference', attemptedDevice: 'dml', activeDevice: 'webgpu',
      })).toEqual({ kind: 'generic' });
    }
  });

  test('1. a closed gate returns generic WITHOUT inspecting the error', () => {
    let reads = 0;
    const hostile = { get message() { reads++; return '[Device] is lost'; } };
    expect(classifyEmbeddingError(hostile, {
      kind: 'inference', attemptedDevice: null, activeDevice: 'cpu',
    })).toEqual({ kind: 'generic' });
    expect(reads).toBe(0);
  });

  test('2. `[Device] is lost` matches inside, at the beginning, and at the end', () => {
    const inside = 'ORT session run failed: [Device] is lost after TDR; see logs';
    const start = '[Device] is lost';
    const end = 'runtime error — [Device] is lost';
    for (const text of [inside, start, end]) {
      expect(classifyEmbeddingError(new Error(text), INFERENCE_WEBGPU))
        .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
    }
  });

  test('3. case variants, lookalikes, and trim-requiring strings remain generic', () => {
    const variants = [
      '[device] is lost',
      '[DEVICE] IS LOST',
      '[Device]  is lost',      // double space
      '[Device]\u00a0is lost',  // non-breaking space
      'dxgi_error_device_hung',
      '0x887a0005',             // lowercase hex
      '[Device] is  lost',
      '[Dеvice] is lost',       // Cyrillic е lookalike
    ];
    for (const text of variants) {
      expect(classifyEmbeddingError(new Error(text), INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
    }
  });

  test('4. a signal split across name/message or across cause levels never matches', () => {
    const split = new Error('is lost');
    split.name = '[Device]';
    expect(classifyEmbeddingError(split, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    const outer = new Error('[Device] is');
    (outer as { cause?: unknown }).cause = new Error(' lost');
    expect(classifyEmbeddingError(outer, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
  });

  test('5. root primitive strings inspect; other primitives are ignored without coercion', () => {
    expect(classifyEmbeddingError('[Device] is lost', INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
    for (const value of [null, undefined, 42, 10n, true, false, Symbol('[Device] is lost')]) {
      expect(classifyEmbeddingError(value, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
    }
    // A hostile toString/valueOf is never invoked.
    let coerced = 0;
    const hostile = {
      toString() { coerced++; return '[Device] is lost'; },
      valueOf() { coerced++; return '[Device] is lost'; },
      [Symbol.toPrimitive]() { coerced++; return '[Device] is lost'; },
    };
    expect(classifyEmbeddingError(hostile, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
    expect(coerced).toBe(0);
  });

  test('6. depths 0–4 are inspected in root→cause and name→message order; depth 5+ ignored', () => {
    const chain = (depth: number): Error => {
      const root = new Error('level 0');
      let current = root;
      for (let index = 1; index <= depth; index++) {
        const next = new Error(index === depth ? '[Device] is lost' : `level ${index}`);
        (current as { cause?: unknown }).cause = next;
        current = next;
      }
      return root;
    };
    for (let depth = 0; depth <= 4; depth++) {
      const error = depth === 0 ? new Error('[Device] is lost') : chain(depth);
      expect(classifyEmbeddingError(error, INFERENCE_WEBGPU))
        .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
    }
    expect(classifyEmbeddingError(chain(5), INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // name is read before message.
    const ordered = new Error('DXGI_ERROR_DEVICE_HUNG');
    ordered.name = '[Device] is lost';
    expect(classifyEmbeddingError(ordered, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
  });

  test('7. per-field cap: a signal ending exactly at unit 2048 matches; beyond it does not', () => {
    const signal = '[Device] is lost';
    const endingAt2048 = 'x'.repeat(2048 - signal.length) + signal;
    expect(endingAt2048.length).toBe(2048);
    expect(classifyEmbeddingError(endingAt2048, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });

    const beginningAt2048 = 'x'.repeat(2048) + signal;
    expect(classifyEmbeddingError(beginningAt2048, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // Straddling the boundary by one unit does not match.
    const straddling = 'x'.repeat(2048 - signal.length + 1) + signal;
    expect(classifyEmbeddingError(straddling, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
  });

  test('7. aggregate cap: exhaustion at 8192 prevents every later field/cause read', () => {
    // Four causes of 2048 units each consume the entire 8192 aggregate budget.
    const filler = (): Error => {
      const error = new Error('y'.repeat(2048));
      error.name = '';
      return error;
    };
    const root = filler();
    let current: Error = root;
    for (let index = 0; index < 3; index++) {
      const next = filler();
      (current as { cause?: unknown }).cause = next;
      current = next;
    }
    // A fifth level would hold the signal, but the aggregate is already spent —
    // and depth 4 is the last eligible level in any case.
    const beyond = new Error('[Device] is lost');
    (current as { cause?: unknown }).cause = beyond;
    expect(classifyEmbeddingError(root, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // Aggregate consumption stopping exactly at 8192 still permits an
    // ending-boundary match inside the last inspected field.
    const signal = '[Device] is lost';
    const lastField = 'z'.repeat(2048 - signal.length) + signal;
    const a = new Error('y'.repeat(2048)); a.name = '';
    const b = new Error('y'.repeat(2048)); b.name = '';
    const c = new Error('y'.repeat(2048)); c.name = '';
    const d = new Error(lastField); d.name = '';
    (a as { cause?: unknown }).cause = b;
    (b as { cause?: unknown }).cause = c;
    (c as { cause?: unknown }).cause = d;
    expect(classifyEmbeddingError(a, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
  });

  test('8. caps count inspected units including unmatched text; empty strings consume zero', () => {
    // Three empty name fields consume nothing, so the signal at depth 3 is still
    // reachable inside the aggregate budget.
    const make = (message: string): Error => { const e = new Error(message); e.name = ''; return e; };
    const root = make('');
    const one = make('');
    const two = make('');
    const three = make('[Device] is lost');
    (root as { cause?: unknown }).cause = one;
    (one as { cause?: unknown }).cause = two;
    (two as { cause?: unknown }).cause = three;
    expect(classifyEmbeddingError(root, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
  });

  test('9. cyclic, self, and mutual causes terminate through identity tracking', () => {
    const selfRef = new Error('loop');
    (selfRef as { cause?: unknown }).cause = selfRef;
    expect(classifyEmbeddingError(selfRef, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    const left = new Error('left');
    const right = new Error('right');
    (left as { cause?: unknown }).cause = right;
    (right as { cause?: unknown }).cause = left;
    expect(classifyEmbeddingError(left, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // A node is not re-read: counting reads on a self-referential cause proves it.
    let messageReads = 0;
    const counted: Record<string, unknown> = {
      get name() { return 'E'; },
      get message() { messageReads++; return 'nothing here'; },
    };
    counted.cause = counted;
    expect(classifyEmbeddingError(counted, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });
    expect(messageReads).toBe(1);
  });

  test('10. throwing getters and revoked/hostile proxies are absent fields, not aborts', () => {
    const throwing = {
      get name() { throw new Error('hostile name'); },
      get message() { throw new Error('hostile message'); },
      get cause() { throw new Error('hostile cause'); },
    };
    expect(classifyEmbeddingError(throwing, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // A throwing `name` does not prevent `message` from matching.
    const partial = {
      get name(): string { throw new Error('nope'); },
      get message(): string { return '[Device] is lost'; },
    };
    expect(classifyEmbeddingError(partial, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });

    const revocable = Proxy.revocable({ message: '[Device] is lost' }, {});
    revocable.revoke();
    expect(classifyEmbeddingError(revocable.proxy, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    const trapping = new Proxy({}, { get() { throw new Error('trap'); } });
    expect(classifyEmbeddingError(trapping, INFERENCE_WEBGPU)).toEqual({ kind: 'generic' });

    // No enumeration, spread, or serialization occurs.
    let ownKeys = 0;
    const enumerationProbe = new Proxy({ message: '[Device] is lost' }, {
      ownKeys(target) { ownKeys++; return Reflect.ownKeys(target); },
    });
    classifyEmbeddingError(enumerationProbe, INFERENCE_WEBGPU);
    expect(ownKeys).toBe(0);
  });

  test('11. fixed signal ordering is deterministic when one string holds several', () => {
    const both = new Error('WebGPU device lost and also [Device] is lost');
    // `[Device] is lost` precedes `WebGPU device lost` in the fixed order.
    expect(classifyEmbeddingError(both, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });

    const dxgi = new Error('DXGI_ERROR_DEVICE_RESET (0x887A0007) and DXGI_ERROR_DEVICE_HUNG');
    expect(classifyEmbeddingError(dxgi, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'dxgi_error_device_hung' });

    // Traversal order beats signal order: a later signal in an earlier field wins.
    const earlierField = new Error('[Device] is lost');
    earlierField.name = 'DXGI_ERROR_DEVICE_HUNG';
    expect(classifyEmbeddingError(earlierField, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'dxgi_error_device_hung' });
  });

  test('12. a bare buffer-transfer error remains generic', () => {
    expect(classifyEmbeddingError(new Error('Failed to download data from buffer'), INFERENCE_WEBGPU))
      .toEqual({ kind: 'generic' });
    expect(classifyEmbeddingError(
      new Error('WebGPU validation failed. Buffer size (2820134400) exceeds the max buffer size limit (2147483648).'),
      INFERENCE_WEBGPU,
    )).toEqual({ kind: 'generic' });
  });

  test('13. a signal alongside a known overflow classifies as terminal device loss first', () => {
    const both = new Error(
      'Buffer size (2820134400) exceeds the max buffer size limit (2147483648). [Device] is lost',
    );
    expect(classifyEmbeddingError(both, INFERENCE_WEBGPU))
      .toEqual({ kind: 'webgpu_device_lost', signal: 'device_lost_bracketed' });
  });

  test('14. no inspected content, substring, or hash reaches the classifier result', () => {
    const secret = 'SENTINEL-b4d0c0ffee';
    const error = new Error(`[Device] is lost while embedding ${secret}`);
    const result = classifyEmbeddingError(error, INFERENCE_WEBGPU);
    const serialized = JSON.stringify(result);
    expect(serialized.includes(secret)).toBe(false);
    expect(serialized.includes('while embedding')).toBe(false);
    expect(Object.keys(result).sort()).toEqual(['kind', 'signal']);
  });

  test('DML and CUDA generic errors never terminal-disable', () => {
    const guard = freshGuard();
    for (const device of ['dml', 'cuda', 'cpu']) {
      const classification = classifyEmbeddingError(new Error('[Device] is lost'), {
        kind: 'inference', attemptedDevice: null, activeDevice: device,
      });
      expect(classification).toEqual({ kind: 'generic' });
    }
    expect(guard.isTerminal()).toBe(false);
  });
});

// ─── §12.4 Concrete-generation and no-release ────────────────

describe('CP-062 §12.4 — concrete-generation lifetime and zero release', () => {
  test('1/2. a pipeline is weakly registered before warmup, never strongly', () => {
    const order: string[] = [];
    const guard = freshGuard({
      weakRef: <T extends object>(target: T) => { order.push('weak-register'); return { deref: () => target }; },
    });
    const pipeline = { id: 'p' };
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'webgpu');
    guard.registerGeneration(generation, pipeline, 'webgpu');
    order.push('warmup');

    expect(order).toEqual(['weak-register', 'warmup']);
    expect(guard.getTerminalRetainedCount()).toBe(0);
    const described = guard.describeGenerations();
    expect(described).toHaveLength(1);
    expect(described[0]!.state).toBe('warming');
    expect(described[0]!.attemptedDevice).toBe('webgpu');
    // Allowlisted metadata only — the described row never exposes the object.
    expect(Object.keys(described[0]!).sort())
      .toEqual(['activeDevice', 'attemptedDevice', 'generation', 'live', 'state']);
  });

  test('3. generic warmup failure unregisters metadata and leaves no strong reference', () => {
    const guard = freshGuard();
    const pipeline = { id: 'p' };
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'dml');
    guard.registerGeneration(generation, pipeline, 'dml');
    guard.unregisterGeneration(generation);
    expect(guard.getLiveGenerationCount()).toBe(0);
    expect(guard.isTerminallyRetained(pipeline)).toBe(false);
  });

  test('4. dead-entry pruning is deterministic through the injected weak-ref seam', () => {
    const collected = new Set<object>();
    const guard = freshGuard({
      weakRef: <T extends object>(target: T) => ({
        deref: () => (collected.has(target) ? undefined : target),
      }),
    });
    const first = { id: 1 };
    const second = { id: 2 };
    const genOne = guard.openGeneration();
    const genTwo = guard.openGeneration();
    guard.noteAttemptedDevice(genOne, 'webgpu');
    guard.registerGeneration(genOne, first, 'webgpu');
    guard.noteAttemptedDevice(genTwo, 'webgpu');
    guard.registerGeneration(genTwo, second, 'webgpu');

    collected.add(first);
    expect(guard.pruneDeadGenerations()).toBe(1);
    expect(guard.getLiveGenerationCount()).toBe(1);
    expect(guard.describeGenerations()[0]!.generation).toBe(genTwo);
  });

  test('5. an exact loss during warmup promotes and retains that concrete pipeline', () => {
    const guard = freshGuard();
    const pipeline = { id: 'warming' };
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'webgpu');
    guard.registerGeneration(generation, pipeline, 'webgpu');

    const classification = classifyEmbeddingError(new Error('[Device] is lost'), {
      kind: 'warmup', attemptedDevice: 'webgpu', activeDevice: null,
    });
    expect(classification.kind).toBe('webgpu_device_lost');
    guard.enterTerminal((classification as { signal: 'device_lost_bracketed' }).signal);

    expect(guard.isTerminallyRetained(pipeline)).toBe(true);
  });

  test('7. zero dispose/release spies fire, in any path', () => {
    const guard = freshGuard();
    let disposals = 0;
    const makePipeline = (id: string): object => ({
      id,
      dispose: () => { disposals++; },
      release: () => { disposals++; },
      destroy: () => { disposals++; },
      free: () => { disposals++; },
    });
    const alpha = makePipeline('alpha');
    const beta = makePipeline('beta');
    const genA = guard.openGeneration();
    const genB = guard.openGeneration();
    guard.noteAttemptedDevice(genA, 'webgpu');
    guard.registerGeneration(genA, alpha, 'webgpu');
    guard.noteAttemptedDevice(genB, 'webgpu');
    guard.registerGeneration(genB, beta, 'webgpu');
    guard.unregisterGeneration(genB);
    guard.pruneDeadGenerations();
    guard.enterTerminal('device_lost_bracketed');

    expect(disposals).toBe(0);
  });

  test('8. construction rejecting before returning an object records a residual only', () => {
    const guard = freshGuard();
    const generation = guard.openGeneration();
    guard.noteAttemptedDevice(generation, 'webgpu');
    // No concrete pipeline is ever returned, so SAMS has no object to register,
    // retain, release, or otherwise control (§6.3 rule 11).
    guard.noteConstructionResidual(generation);

    expect(guard.getConstructionResidualCount()).toBe(1);
    expect(guard.getLiveGenerationCount()).toBe(0);
    guard.enterTerminal('device_lost_bracketed');
    expect(guard.getTerminalRetainedCount()).toBe(0);
    // No false retention claim is made for it.
    expect(guard.getUncontrollableAtTerminalCount()).toBe(0);
  });
});

// ─── §12.5 Module ownership and logging guard (deterministic half) ──

describe('CP-062 §12.5 — module ownership and logging guard', () => {
  const bindable = () => {
    const transformersEnv: Record<string, unknown> = { logLevel: 30 };
    const ortEnv: Record<string, unknown> = { logLevel: 'error' };
    const transformers = { env: transformersEnv, LogLevel: Object.freeze({ NONE: 50 }) };
    const ort = { env: ortEnv };
    return { transformers, transformersEnv, ort, ortEnv };
  };

  test('4/6. a bound module set is set to NONE and read back on every assertion', () => {
    const guard = freshGuard();
    const { transformers, transformersEnv, ort, ortEnv } = bindable();
    guard.bindLoggingOwnership({
      transformers, transformersEnv, logLevelNone: 50, ort, ortEnv,
    });

    // Deliberate test mutation to ERROR is detected and corrected before invocation.
    transformersEnv.logLevel = 40;
    ortEnv.logLevel = 'fatal';
    expect(guard.assertLoggingOwnership({ transformers, ort })).toEqual({ ok: true });
    expect(transformersEnv.logLevel).toBe(50);
  });

  test('4. wrong module identity invokes no factory/pipe and reports a typed reason', () => {
    const guard = freshGuard();
    const { transformers, transformersEnv, ort, ortEnv } = bindable();
    guard.bindLoggingOwnership({
      transformers, transformersEnv, logLevelNone: 50, ort, ortEnv,
    });
    ortEnv.logLevel = 'fatal';

    const impostorTransformers = { env: transformersEnv, LogLevel: Object.freeze({ NONE: 50 }) };
    expect(guard.assertLoggingOwnership({ transformers: impostorTransformers, ort }))
      .toEqual({ ok: false, reason: 'module_identity_mismatch' });

    const impostorOrt = { env: ortEnv };
    expect(guard.assertLoggingOwnership({ transformers, ort: impostorOrt }))
      .toEqual({ ok: false, reason: 'module_identity_mismatch' });
  });

  /**
   * Replaces the former "4/8. changed lock/runtime-bundle integrity" test,
   * which §12.5 item 10 now retires by name: "A unit test showing arbitrary
   * strings differ is not release evidence." That test bound `census-v1`,
   * asserted against `census-v2`, and proved only that two string literals are
   * unequal — while production compared two strings BOTH derived from the same
   * live module, so the shipped check could never fail (MF-06).
   *
   * Rev 25/26 resolved it by DELETION. This asserts the resulting contract.
   */
  test('§12.5 item 10 — production carries no integrity comparison (MF-06)', async () => {
    const guardSource = await Bun.file(
      new URL('../../src/write/embedding-process-guard.ts', import.meta.url),
    ).text();
    const providerSource = await Bun.file(
      new URL('../../src/write/embedding-core.ts', import.meta.url),
    ).text();

    // Calibrate before trusting. BOTH files deliberately document the deletion
    // by name, so a raw-text scan would report the exact opposite of the truth
    // and would equally pass a source that used the symbol while mentioning it
    // in a comment. Positive and confusable negative, opposite results required.
    expect(codeOnly('this.expectedIntegrity = binding.integrity;')).toContain('expectedIntegrity');
    expect(codeOnly('// `setExpectedIntegrity()` had no legitimate caller'))
      .not.toContain('setExpectedIntegrity');
    expect(codeOnly('/* and the `integrity_mismatch` reason code */'))
      .not.toContain('integrity_mismatch');

    for (const source of [guardSource, providerSource]) {
      const code = codeOnly(source);
      expect(code).not.toContain('expectedIntegrity');
      expect(code).not.toContain('setExpectedIntegrity');
      expect(code).not.toContain('integrity_mismatch');
      // No integrity field survives on the module binding in either direction.
      expect(/\bintegrity\s*:/.test(code)).toBe(false);
    }
  });

  /**
   * §7.2 mandates a re-census after ANY change to either source file, and
   * fixes the count at 22 emission sites in the model provider plus 2 in
   * `write/embedding-process-guard.ts` (MF-07). This asserts the count so a
   * later change cannot silently add an undispositioned diagnostic.
   *
   * CP-063 PHASE D — THE PROVIDER SOURCE IS NOW `write/embedding-core.ts`. The
   * ORT-resident class was extracted out of `write/embedding.ts` so the plugin
   * host would stop loading ONNX Runtime (§7.3, §12.2), and every emission site
   * moved with it: measured at the move, `embedding.ts` went to 0 emitters and
   * `embedding-core.ts` holds 22, with the guard unchanged at 2. The census
   * COUNT is therefore unchanged — which is the corroboration a byte-for-byte
   * move should produce — and only the file it reads had to follow.
   *
   * The sibling MF-06 test above was re-pointed in the SAME change for a reason
   * worth stating: it scans the provider source for the ABSENCE of
   * `expectedIntegrity`/`integrity_mismatch`, so after the extraction it was
   * still passing against a file that no longer contained the code its claim is
   * about — green, and evidence of nothing. An absence assertion silently
   * survives losing its subject, where this count assertion fails loudly; both
   * had to move, and only one of them told us so.
   */
  test('§7.2 — the diagnostic census is exactly 21 + 2 emission sites (MF-07; CP-stm-106 removed P-01)', async () => {
    const providerSource = await Bun.file(
      new URL('../../src/write/embedding-core.ts', import.meta.url),
    ).text();
    const guardSource = await Bun.file(
      new URL('../../src/write/embedding-process-guard.ts', import.meta.url),
    ).text();

    // The four call forms that actually EMIT, case-sensitive, exactly as §7.2
    // records the reproducible regex.
    const emitters = /samsDebug\.(info|warn|error|debug)\(/g;

    // Calibrate against the specific trap §7.2 documents: a count keyed on
    // `samsDebug.` rather than the four call forms overcounts by one, because
    // `samsDebug.enabled` is a property read that emits nothing. Require the
    // two counts to disagree in that known direction — otherwise the
    // instrument is not measuring what the census names.
    const probe = "samsDebug.warn('a','b'); if (samsDebug.enabled) { }";
    expect((probe.match(emitters) ?? []).length).toBe(1);
    expect((probe.match(/samsDebug\./g) ?? []).length).toBe(2);

    // CP-stm-106 G1 re-census: 21. CP-106 replaced the per-device chain switch with
    // embeddingDeviceChain (one device per mode, §2.2/§2.8 "Removes ... the CPU tail of GPU device
    // chains"), which deleted exactly one emitter: P-01, the retained-static "CUDA not available on
    // Windows" notice of the `cuda` arm. Measured by set difference against 193b90d4: no emitter was
    // added and no other was removed.
    expect((providerSource.match(emitters) ?? []).length).toBe(21);
    expect(providerSource).not.toContain('CUDA not available on Windows');
    expect((guardSource.match(emitters) ?? []).length).toBe(2);

    // The disputed twenty-third provider occurrence is that property read; its
    // presence is why the two counts differ here rather than in the abstract.
    expect(codeOnly(providerSource)).toContain('samsDebug.enabled');

    // P-04 / P-07 / P-14 are "Closed typed payload": §7.2 forbids the provider
    // wrapper widening `reason` to an open string, and requires the guard's
    // literal union preserved end-to-end.
    const providerCode = codeOnly(providerSource);
    expect(providerCode).toContain('reason: LoggingOwnershipFailure');
    expect(/reason:\s*string/.test(providerCode)).toBe(false);
  });

  test('4. a failed NONE setter or read-back, or an ORT level other than fatal, fails closed', () => {
    const guard = freshGuard();
    const { transformers, ort, ortEnv } = bindable();
    // A frozen env makes the setter fail (strict-mode assignment throws).
    const frozenEnv = Object.freeze({ logLevel: 30 }) as unknown as Record<string, unknown>;
    guard.bindLoggingOwnership({
      transformers, transformersEnv: frozenEnv, logLevelNone: 50, ort, ortEnv,
    });
    ortEnv.logLevel = 'fatal';
    const setupResult = guard.assertLoggingOwnership({ transformers, ort });
    expect(setupResult.ok).toBe(false);
    expect(['setup_failed', 'transformers_readback_failed'])
      .toContain((setupResult as { reason: string }).reason);

    // A silently-ignoring env reproduces a failed read-back.
    const guard2 = freshGuard();
    const swallowing = new Proxy({ logLevel: 30 } as Record<string, unknown>, {
      set() { return true; },
    });
    guard2.bindLoggingOwnership({
      transformers, transformersEnv: swallowing, logLevelNone: 50, ort, ortEnv,
    });
    expect(guard2.assertLoggingOwnership({ transformers, ort }))
      .toEqual({ ok: false, reason: 'transformers_readback_failed' });

    // ORT at anything other than 'fatal' fails closed independently.
    const guard3 = freshGuard();
    const fresh = bindable();
    guard3.bindLoggingOwnership({
      transformers: fresh.transformers,
      transformersEnv: fresh.transformersEnv,
      logLevelNone: 50,
      ort: fresh.ort,
      ortEnv: fresh.ortEnv,
    });
    fresh.ortEnv.logLevel = 'error';
    expect(guard3.assertLoggingOwnership({ transformers: fresh.transformers, ort: fresh.ort }))
      .toEqual({ ok: false, reason: 'ort_readback_failed' });
  });

  test('an unbound guard refuses rather than assuming ownership', () => {
    const guard = freshGuard();
    const { transformers, ort } = bindable();
    expect(guard.assertLoggingOwnership({ transformers, ort }))
      .toEqual({ ok: false, reason: 'not_bound' });
  });

  test('6. no identity path or raw error appears in any ownership result', () => {
    const guard = freshGuard();
    const { transformers, transformersEnv, ort, ortEnv } = bindable();
    guard.bindLoggingOwnership({
      transformers, transformersEnv, logLevelNone: 50, ort, ortEnv,
    });
    ortEnv.logLevel = 'fatal';

    // The secret must GENUINELY be present in an operand the guard receives,
    // or asserting its absence proves nothing. MF-06 deleted the `integrity`
    // string that used to carry it here; stripping that argument and leaving
    // the assertion would have made this vacuously true. It now rides on the
    // impostor module object itself, which the guard compares and rejects.
    const secretPath = 'C:/secret/path/node_modules/@huggingface/transformers';
    const impostor = {
      env: transformersEnv,
      LogLevel: Object.freeze({ NONE: 50 }),
      resolvedPath: secretPath,
    };
    const result = guard.assertLoggingOwnership({ transformers: impostor, ort });
    expect(result).toEqual({ ok: false, reason: 'module_identity_mismatch' });

    const serialized = JSON.stringify(result);
    expect(serialized.includes('C:/secret')).toBe(false);
    expect(serialized.includes('node_modules')).toBe(false);
    expect(Object.keys(result).sort()).toEqual(['ok', 'reason']);
  });

  test('2/5. the real public package resolves to one module object whose NONE reaches ORT as fatal', async () => {
    const guard = freshGuard();
    const first = await import('@huggingface/transformers') as unknown as Record<string, unknown>;
    const second = await import('@huggingface/transformers') as unknown as Record<string, unknown>;
    // Duplicate dynamic import of the public export yields the same namespace
    // and the same `env` — the premise the identity binding depends on.
    expect(second).toBe(first);
    expect(second.env).toBe(first.env);

    const logLevel = first.LogLevel as Record<string, number>;
    expect(Object.isFrozen(logLevel)).toBe(true);
    expect(logLevel.NONE).toBe(50);

    const ortNamespace = await import('onnxruntime-node') as unknown as Record<string, unknown>;
    const transformersEnv = first.env as Record<string, unknown>;
    const ortEnv = ortNamespace.env as Record<string, unknown>;

    const priorTransformers = transformersEnv.logLevel;
    const priorOrt = ortEnv.logLevel;
    try {
      guard.bindLoggingOwnership({
        transformers: first,
        transformersEnv,
        logLevelNone: logLevel.NONE,
        ort: ortNamespace,
        ortEnv,
      });
      const result = guard.assertLoggingOwnership({
        transformers: second, ort: ortNamespace,
      });
      expect(result).toEqual({ ok: true });
      expect(transformersEnv.logLevel).toBe(50);
      // Setting NONE on the bound Transformers instance propagates to the
      // directly imported ORT module's env as 'fatal' — both halves of §6.4
      // converge on one object rather than configuring two different things.
      expect(ortEnv.logLevel).toBe('fatal');
    } finally {
      transformersEnv.logLevel = priorTransformers;
      ortEnv.logLevel = priorOrt;
    }
  }, 60000);
});

// ─── §12.10 Ownership watchdog (V-01…V-08) ───────────────────

describe('CP-062 §12.10 — the single reschedulable ownership watchdog', () => {
  test('V-01 exactly one live handle per realm; settlement clears it and nulls the slot', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    expect(timers.liveCount()).toBe(1);
    expect(guard.hasLiveWatchdogHandle()).toBe(true);
    const slot = guard.describeWatchdogSlot()!;
    expect(slot.dueAt).toBe(timers.now + EMBEDDING_INIT_UNAVAILABLE_MS);
    expect(slot.token).toBe(token);
    expect(slot.phase).toBe('inference');

    const work = deferred<string>();
    guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);
    guard.completeOperation(token);
    work.resolve('ok');
    await drain();

    // A promise settling before the deadline sets NO condition.
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
    expect(guard.describeWatchdogSlot()).toBeNull();
    expect(timers.liveCount()).toBe(0);
    expect(condition()).toBeNull();
    expect(guard.getState()).toBe('idle');
  });

  test('V-01 the real timer handle is unref()-ed so it cannot hold the process open', () => {
    const created: GuardTimerHandle[] = [];
    const guard = freshGuard({
      setTimeout: (callback: () => void, ms: number): GuardTimerHandle => {
        const handle = setTimeout(callback, ms) as unknown as GuardTimerHandle;
        created.push(handle);
        return handle;
      },
      clearTimeout: (handle: GuardTimerHandle) => clearTimeout(handle as never),
    });
    const admission = guard.admit('factory');
    expect(created).toHaveLength(1);
    const handle = created[0] as { hasRef?: () => boolean };
    // Bun/Node timer handles expose hasRef(); after unref() it must be false.
    expect(typeof handle.hasRef).toBe('function');
    expect(handle.hasRef!()).toBe(false);
    guard.completeOperation((admission as { token: number }).token);
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
  });

  test('V-02 shortening reschedule — candidate earlier replaces the slot, clear before set', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    const before = guard.describeWatchdogSlot()!;
    expect(timers.ops).toEqual(['set']);
    const opsBefore = timers.ops.length;

    // The initialization deadline is still far out, so
    // candidate_due = now + STALL is earlier than current_due.
    guard.notePublicTimeout(token);

    const after = guard.describeWatchdogSlot()!;
    expect(after.dueAt).toBe(timers.now + EMBEDDING_STALL_UNAVAILABLE_MS);
    expect(after.dueAt).toBeLessThan(before.dueAt);
    // A NEW epoch is minted for the new arming.
    expect(after.epoch).toBeGreaterThan(before.epoch);
    // Clear-before-set ordering, observed through the instrumented seam.
    expect(timers.ops.slice(opsBefore)).toEqual(['clear', 'set']);
    // At most one live handle at every instant.
    expect(timers.liveCount()).toBe(1);
    // Slot identity/state persists across the reschedule: it is the same
    // location, still owning this token and generation.
    expect(after.token).toBe(before.token);
    expect(after.generation).toBe(before.generation);
    // `oldHandle === newHandle` is explicitly NOT asserted and MUST NOT be.
  });

  test('V-03 no-op reschedule — candidate equal or later leaves the arming untouched', () => {
    for (const offset of [0, 60_000]) {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const before = guard.describeWatchdogSlot()!;

      // Advance so that candidate_due = now + STALL is exactly equal to (offset 0)
      // or later than (offset > 0) the deadline already armed.
      timers.now += EMBEDDING_INIT_UNAVAILABLE_MS - EMBEDDING_STALL_UNAVAILABLE_MS + offset;
      const candidateDue = timers.now + EMBEDDING_STALL_UNAVAILABLE_MS;
      expect(candidateDue).toBe(before.dueAt + offset);

      const opsBefore = timers.ops.length;
      guard.notePublicTimeout(token);

      // Zero clearTimeout and zero setTimeout calls.
      expect(timers.ops.slice(opsBefore)).toEqual([]);
      // The slot compares identical before and after.
      expect(guard.describeWatchdogSlot()).toEqual(before);
      expect(timers.liveCount()).toBe(1);
    }
  });

  test('V-03 the deadline is monotonically non-increasing for a given token', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    let previous = guard.describeWatchdogSlot()!.dueAt;
    for (let step = 0; step < 5; step++) {
      timers.now += 1_000;
      guard.notePublicTimeout(token);
      const current = guard.describeWatchdogSlot()!.dueAt;
      expect(current).toBeLessThanOrEqual(previous);
      previous = current;
    }
  });

  test('V-04 a queued-but-superseded callback exits on the captured epoch alone', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;
    const staleEpoch = guard.describeWatchdogSlot()!.epoch;

    // Replace the slot; the old callback is already queued.
    guard.notePublicTimeout(token);
    const currentEpoch = guard.describeWatchdogSlot()!.epoch;
    expect(currentEpoch).not.toBe(staleEpoch);

    // Live state is IDENTICAL for the stale and the current callback — both read
    // the same slot — so nothing readable at call time could distinguish them.
    // That is precisely why the captured epoch exists.
    guard.invokeWatchdogCallbackForTests(staleEpoch);
    let outcome = guard.getLastWatchdogOutcome()!;
    expect(outcome.transition).toBe('fired_and_rejected');
    expect(outcome.rejection).toBe('stale_epoch');
    // No later check ran: no condition, and no phase was captured.
    expect(outcome.phase).toBeNull();
    expect(condition()).toBeNull();

    // The current callback passes the epoch check and proceeds.
    guard.invokeWatchdogCallbackForTests(currentEpoch);
    outcome = guard.getLastWatchdogOutcome()!;
    expect(outcome.transition).toBe('fired_and_revalidated');
    expect(condition()).not.toBeNull();
  });

  test('V-04 a null slot exits silently', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;
    const epoch = guard.describeWatchdogSlot()!.epoch;
    guard.completeOperation(token);
    expect(guard.describeWatchdogSlot()).toBeNull();

    guard.invokeWatchdogCallbackForTests(epoch);
    expect(guard.getLastWatchdogOutcome()!.rejection).toBe('null_slot');
    expect(condition()).toBeNull();
  });

  test('V-05 full revalidation: each failed check independently produces no condition', async () => {
    // (a) realm already terminal — containment has already set the condition.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const epoch = guard.describeWatchdogSlot()!.epoch;
      guard.enterTerminal('device_lost_bracketed', token);
      // Terminal cancels the slot, so the stale callback rejects before any
      // later check; drive it directly to prove no stall condition is produced.
      guard.invokeWatchdogCallbackForTests(epoch);
      expect(guard.getLastWatchdogOutcome()!.transition).toBe('fired_and_rejected');
      expect(condition()!.reason).toBe('terminal_device_loss');
    }

    // (b) a different token now owns the realm.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const first = guard.admit('inference');
      const firstToken = (first as { token: number }).token;
      const staleEpoch = guard.describeWatchdogSlot()!.epoch;
      guard.completeOperation(firstToken);
      guard.admit('inference');
      // Point the live slot's epoch at the stale arming by firing it directly.
      guard.invokeWatchdogCallbackForTests(staleEpoch);
      expect(guard.getLastWatchdogOutcome()!.transition).toBe('fired_and_rejected');
      expect(condition()).toBeNull();
    }

    // (c) the token's opaque promise has already settled.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const work = deferred<string>();
      guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);
      guard.completeOperation(token);
      const epoch = guard.getWatchdogEpochCounter();
      work.resolve('done');
      await drain();
      guard.invokeWatchdogCallbackForTests(epoch);
      expect(condition()).toBeNull();
    }

    // (d) AUDIT FINDING MF-03 — a LEGITIMATE device-generation advance must
    // PRESERVE watchdog coverage, not destroy it.
    //
    // This case previously called `setOperationGeneration(token, 999)` and
    // asserted the callback rejected itself as `generation_changed`. That
    // asserted the defect: `setOperationGeneration` updated only
    // `operation.generation`, leaving the slot recording the old one, so when a
    // device failed generically and the SAME public operation advanced to the
    // next device, the watchdog rejected itself and NOTHING re-armed — coverage
    // was lost for the remainder of the operation (§11.3 item 32).
    //
    // The fix keeps the slot's generation in step, so after it the stale-
    // generation rejection is no longer reachable through the public API at
    // all: `armWatchdog`, `setOperationGeneration` and the MF-04 re-arm all
    // keep slot and operation in sync. The revalidation check remains in the
    // implementation because §6.6.1 step 7 requires it as defence-in-depth
    // against future divergence, but no honest test can drive it from outside
    // without fabricating a state the guard cannot produce — so this asserts
    // the reachable property instead.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('factory');
      const token = (admission as { token: number }).token;
      const epoch = guard.describeWatchdogSlot()!.epoch;

      // The first device failed generically; the same operation advances.
      guard.setOperationGeneration(token, 999);

      // Non-vacuity: the arming is still live and still belongs to this token.
      expect(guard.hasLiveWatchdogHandle()).toBe(true);
      expect(guard.describeWatchdogSlot()!.generation).toBe(999);
      // The epoch is untouched, so this is the SAME arming — not a re-arm that
      // could have postponed the deadline (§6.6.1 step 4).
      expect(guard.describeWatchdogSlot()!.epoch).toBe(epoch);

      // Coverage survives: the callback proceeds and declares the stall.
      guard.invokeWatchdogCallbackForTests(epoch);
      expect(guard.getLastWatchdogOutcome()!.rejection).toBeNull();
      expect(condition()).not.toBeNull();
      expect(condition()!.reason).toBe('ownership_stall');
    }
  });

  test('V-06 phase coverage: factory and warmup fire at the initialization deadline', () => {
    for (const phase of ['factory', 'warmup'] as const) {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('factory');
      const token = (admission as { token: number }).token;
      if (phase === 'warmup') guard.advancePhase(token, 'warmup');

      const work = deferred<string>();
      guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);

      // No first-stage timeout is involved: neither factory nor warmup has one.
      expect(guard.hasPublicTimedOut(token)).toBe(false);
      timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS - 1);
      expect(condition()).toBeNull();
      timers.advance(1);

      const declared = condition()!;
      expect(declared.reason).toBe('ownership_stall');
      // Phase lives on the guard's §7.1 watchdog-transition record, not on the
      // health condition — §6.12's state is closed and carries no phase.
      expect(guard.getLastWatchdogOutcome()!.phase).toBe(phase);
      expect(declared.token).toBe(token);
    }
  });

  test('V-06 the phase is captured inside the callback, not at arming', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('factory');
    const token = (admission as { token: number }).token;
    expect(guard.describeWatchdogSlot()!.phase).toBe('factory');

    // The operation advances to inference before the deadline arrives.
    guard.advancePhase(token, 'inference');
    guard.observeSettlement(token, deferred<string>().promise, INFERENCE_WEBGPU);
    timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);

    // Phase is asserted against the guard's own §7.1 watchdog-transition
    // record, which is where the revalidated phase is captured. The health
    // condition deliberately does not carry phase — §6.12's state is closed.
    expect(guard.getLastWatchdogOutcome()!.phase).toBe('inference');
  });

  test('V-06 a stall reached through the reschedule records phase inference', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;
    guard.observeSettlement(token, deferred<string>().promise, INFERENCE_WEBGPU);

    guard.notePublicTimeout(token);
    timers.advance(EMBEDDING_STALL_UNAVAILABLE_MS);

    const declared = condition()!;
    expect(declared.reason).toBe('ownership_stall');
    expect(guard.getLastWatchdogOutcome()!.phase).toBe('inference');
  });

  test('V-07 exact-threshold race: both event-loop orders are correct', async () => {
    // Settlement first → the watchdog is already cleared and NO condition is set.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const work = deferred<string>();
      guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);
      guard.completeOperation(token);
      work.resolve('settled first');
      await drain();
      timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);
      expect(condition()).toBeNull();
      expect(guard.hasLiveWatchdogHandle()).toBe(false);
    }

    // Watchdog first → the condition is set, subject to step-7 revalidation.
    {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const work = deferred<string>();
      guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);
      guard.completeOperation(token);
      timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);
      expect(condition()!.reason).toBe('ownership_stall');
      // The later settlement then clears it, and nothing else survives.
      work.resolve('settled after');
      await drain();
      expect(condition()).toBeNull();
    }
    // No synthetic tie-break is asserted in either direction.
  });

  test('V-08 DD-04: the watchdog observes and never resolves, cancels, or counts', async () => {
    const runs: Array<{ outcome: unknown; owned: boolean; retained: number }> = [];
    for (const armed of [true, false]) {
      const timers = new TimerSeam();
      const guard = freshGuard(timers.seams());
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      const work = deferred<string>();
      const settled = guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);

      if (armed) timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);

      // The observed operation is neither cancelled nor publicly resolved by the
      // watchdog: it settles exactly as it would have, with the same value.
      guard.completeOperation(token);
      work.resolve('operation value');
      const outcome = await settled;
      await drain();

      runs.push({ outcome, owned: guard.owns(token), retained: guard.getTerminalRetainedCount() });
    }

    expect(runs[0]!.outcome).toEqual(runs[1]!.outcome);
    expect(runs[0]!.outcome).toEqual({ ok: true, value: 'operation value' });
    expect(runs[0]!.owned).toBe(runs[1]!.owned);
    expect(runs[0]!.retained).toBe(runs[1]!.retained);
    // The watchdog applied no terminal transition and no fencing.
    expect(runs[0]!.retained).toBe(0);
  });

  test('a stall is not terminal in any phase, and a later loss still applies normally', () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('factory');
    const token = (admission as { token: number }).token;
    guard.observeSettlement(token, deferred<string>().promise, INFERENCE_WEBGPU);
    timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);

    expect(condition()!.reason).toBe('ownership_stall');
    // No terminal transition, no promotion, no fencing.
    expect(guard.isTerminal()).toBe(false);
    expect(guard.getTerminalRetainedCount()).toBe(0);

    guard.enterTerminal('device_lost_bracketed', token);
    expect(guard.isTerminal()).toBe(true);
    expect(condition()!.reason).toBe('terminal_device_loss');
  });

  test('unavailability is keyed to the operation, never latched for the realm lifetime', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());

    // Episode one: stall, then settle — the condition clears.
    const first = guard.admit('inference');
    const firstToken = (first as { token: number }).token;
    const firstWork = deferred<string>();
    guard.observeSettlement(firstToken, firstWork.promise, INFERENCE_WEBGPU);
    guard.completeOperation(firstToken);
    timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);
    expect(condition()!.token).toBe(firstToken);
    firstWork.resolve('late');
    await drain();
    expect(condition()).toBeNull();

    // Episode two: a later operation in the same realm opens a NEW episode.
    const second = guard.admit('inference');
    const secondToken = (second as { token: number }).token;
    expect(secondToken).not.toBe(firstToken);
    guard.observeSettlement(secondToken, deferred<string>().promise, INFERENCE_WEBGPU);
    guard.completeOperation(secondToken);
    timers.advance(EMBEDDING_INIT_UNAVAILABLE_MS);
    expect(condition()!.token).toBe(secondToken);
  });

  test('a batch token spans every sub-batch and releases only when all have settled', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    const subBatchOne = deferred<string>();
    const subBatchTwo = deferred<string>();
    guard.observeSettlement(token, subBatchOne.promise, INFERENCE_WEBGPU);
    subBatchOne.resolve('one');
    await drain();

    // The first sub-batch settling neither released the token nor blinded the
    // realm: the watchdog still covers the rest of the chain.
    expect(guard.owns(token)).toBe(true);
    expect(guard.hasLiveWatchdogHandle()).toBe(true);

    guard.observeSettlement(token, subBatchTwo.promise, INFERENCE_WEBGPU);
    guard.completeOperation(token);
    expect(guard.owns(token)).toBe(true);

    subBatchTwo.resolve('two');
    await drain();
    expect(guard.owns(token)).toBe(false);
    expect(guard.getState()).toBe('idle');
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
  });

  test('a never-settling operation retains ownership until process replacement', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;
    guard.observeSettlement(token, deferred<string>().promise, INFERENCE_WEBGPU);
    guard.notePublicTimeout(token);
    guard.completeOperation(token);

    // The public call has returned, but the token is still owned.
    expect(guard.owns(token)).toBe(true);
    expect(guard.admit('inference')).toEqual({ admitted: false, refusal: 'busy' });

    timers.advance(EMBEDDING_STALL_UNAVAILABLE_MS);
    expect(condition()!.reason).toBe('ownership_stall');
    // Still owned, still busy — only settlement could release it.
    expect(guard.owns(token)).toBe(true);
    expect(guard.admit('inference')).toEqual({ admitted: false, refusal: 'busy' });
  });

  test('a late exact WebGPU loss after the timer is terminal, and absorbs its rejection', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;
    const pipeline = { id: 'current' };
    guard.attachOperationPipeline(token, pipeline);

    const work = deferred<string>();
    const settled = guard.observeSettlement(token, work.promise, INFERENCE_WEBGPU);
    guard.notePublicTimeout(token);
    guard.markFailureAccounted(token);
    guard.completeOperation(token);

    work.reject(new Error('ORT run failed: [Device] is lost'));
    const outcome = await settled;
    await drain();

    expect(outcome).toEqual({ ok: false, error: expect.any(Error) });
    expect(guard.isTerminal()).toBe(true);
    expect(guard.getTerminalSignal()).toBe('device_lost_bracketed');
    expect(guard.isTerminallyRetained(pipeline)).toBe(true);
    // Terminal retains and fences ownership rather than releasing it.
    expect(guard.owns(token)).toBe(true);
    expect(condition()!.reason).toBe('terminal_device_loss');
  });

  test('a late generic rejection after the timer never becomes an unhandled rejection', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const rejections: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent): void => { rejections.push(event.reason); };
    globalThis.addEventListener?.('unhandledrejection', onUnhandled as EventListener);
    try {
      const admission = guard.admit('inference');
      const token = (admission as { token: number }).token;
      guard.observeSettlement(token, Promise.reject(new Error('generic late failure')), INFERENCE_WEBGPU);
      guard.notePublicTimeout(token);
      guard.completeOperation(token);
      await drain();
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(rejections).toHaveLength(0);
      expect(guard.isTerminal()).toBe(false);
      expect(guard.owns(token)).toBe(false); // released on settlement
    } finally {
      globalThis.removeEventListener?.('unhandledrejection', onUnhandled as EventListener);
    }
  });

  test('only the single ownership watchdog timer exists in the guard implementation', async () => {
    const source = await Bun.file(
      new URL('../../src/write/embedding-process-guard.ts', import.meta.url),
    ).text();
    const code = codeOnly(source);
    // No interval or scheduled task of any other kind (§11.3 item 31).
    expect(/setInterval|setImmediate|queueMicrotask\s*\(/.test(code)).toBe(false);
    // One slot, one arming site.
    expect((code.match(/this\.watchdog\s*=\s*\{/g) ?? []).length).toBe(1);
    expect((code.match(/this\.seams\.setTimeout\(/g) ?? []).length).toBe(1);
  });
});

// --- AUDIT FINDING MF-02 - forbidden later-field access ----------------------
//
// The committed classifier read `name`, `message` AND `cause` eagerly, before
// inspecting anything. Section 6.8 step 4 requires one guarded read per field in
// traversal order, and step 5 requires stopping BEFORE every later field/cause
// once the aggregate cap is exhausted.
//
// The pre-existing classifier tests assert only the RESULT, so an
// access-unsafe classifier passed them. These instrument ACCESS instead: a
// getter or Proxy trap can have effects even when its returned text is
// discarded, which is why section 11.3 item 8 governs access and not just
// output.
//
// CALIBRATION: against eager reads both counters are 1 and both tests fail;
// against lazy traversal-order reads both are 0 and both pass. Opposite results
// through the same path. Each test also asserts the classification itself, so a
// classifier that read nothing at all would fail too.
describe('CP-062 audit finding MF-02 - classifier reads no forbidden later field', () => {
  const WEBGPU_INFERENCE = {
    kind: 'inference' as const, attemptedDevice: null, activeDevice: 'webgpu',
  };

  test('a matching name does not invoke the message or cause getters', () => {
    let messageReads = 0;
    let causeReads = 0;
    const hostile = {
      get name() { return '[Device] is lost'; },
      get message() { messageReads += 1; return 'unused'; },
      get cause() { causeReads += 1; return undefined; },
    };

    const result = classifyEmbeddingError(hostile, WEBGPU_INFERENCE);

    // Non-vacuity: the match really happened on `name`.
    expect(result.kind).toBe('webgpu_device_lost');
    // The property under test: traversal stopped at the match.
    expect(messageReads).toBe(0);
    expect(causeReads).toBe(0);
  });

  test('aggregate exhaustion stops before reading the next cause', () => {
    const filler = 'x'.repeat(2048);
    let deepCauseReads = 0;

    // Two nodes of 2,048 + 2,048 UTF-16 units exactly exhaust the 8,192-unit
    // aggregate at the end of node 2's `message`, so node 2's `cause` must
    // never be read.
    const second = {
      name: filler,
      message: filler,
      get cause() { deepCauseReads += 1; return { name: '[Device] is lost' }; },
    };
    const first = { name: filler, message: filler, cause: second };

    const result = classifyEmbeddingError(first, WEBGPU_INFERENCE);

    // Non-vacuity: exhaustion is what stopped it, so nothing matched. If the
    // deep cause HAD been read and inspected, this would be a device-loss.
    expect(result.kind).toBe('generic');
    expect(deepCauseReads).toBe(0);
  });
});

// --- AUDIT FINDING MF-04 - settlement clears the slot as its FIRST action ----
//
// noteSettlement() previously cleared the watchdog only when
// `operation.completed` was ALREADY true. In live provider flow
// completeOperation() runs in the public method's `finally`, AFTER the awaited
// result resumes, so `completed` was false at settlement and the live handle
// plus populated slot survived through settlement and result processing. The
// auditor's probe showed it directly:
//   {"afterSettlement":{"watchdog":true,...},"afterComplete":{"watchdog":false,...}}
//
// The committed V-01 and V-07 tests REVERSED the live order - calling
// completeOperation(token) before resolving the promise - which made
// completed=true when noteSettlement() ran and let the implementation appear to
// satisfy the rule. A test that masks the defect it names proves nothing.
//
// These use the LIVE order: resolve first, complete second.
//
// CALIBRATION: the discriminating observable is the EPOCH. Cleared-and-restored
// yields a different epoch; never-cleared yields the original. Against the
// pre-fix `completed &&` condition the epoch is unchanged and these fail;
// against the fix they pass.
describe('CP-062 audit finding MF-04 - settlement clears before any late work', () => {
  test('a settlement in LIVE order clears the slot, observable as a new epoch', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    const work = deferred<string>();
    void guard.observeSettlement(token, work.promise, {
      kind: 'inference', attemptedDevice: null, activeDevice: 'cpu',
    });

    const epochBefore = guard.describeWatchdogSlot()!.epoch;
    const dueAtBefore = guard.describeWatchdogSlot()!.dueAt;

    // LIVE ORDER: the promise settles while the operation is still running.
    work.resolve('done');
    await drain();

    // The operation is still owned (completeOperation has not run yet), so the
    // arming is restored - but it is a NEW arming, which is only true if the
    // settlement cleared the old one first.
    expect(guard.owns(token)).toBe(true);
    const slotAfter = guard.describeWatchdogSlot();
    expect(slotAfter).not.toBeNull();
    expect(slotAfter!.epoch).not.toBe(epochBefore);

    // And the restored deadline is not later than the ORIGINAL: a restore may
    // never postpone detection (section 6.6.1 step 4). Compared against the
    // captured pre-settlement value - comparing the slot to itself would be
    // vacuously true and incapable of failing.
    expect(slotAfter!.dueAt).toBeLessThanOrEqual(dueAtBefore);

    guard.completeOperation(token);
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
  });

  test('completion after settlement leaves no live handle and no populated slot', async () => {
    const timers = new TimerSeam();
    const guard = freshGuard(timers.seams());
    const admission = guard.admit('inference');
    const token = (admission as { token: number }).token;

    const work = deferred<string>();
    void guard.observeSettlement(token, work.promise, {
      kind: 'inference', attemptedDevice: null, activeDevice: 'cpu',
    });
    work.resolve('done');
    await drain();
    guard.completeOperation(token);

    // Non-vacuity: the operation really did run and settle.
    expect(guard.owns(token)).toBe(false);
    expect(guard.hasLiveWatchdogHandle()).toBe(false);
    expect(guard.describeWatchdogSlot()).toBeNull();
  });
});
