/**
 * Tests — CP-062 §6.12 availability condition and §7.4 operational log.
 *
 * Covers §12.10 rows V-09, V-10, V-11, V-20 and V-22, plus the §6.12 transition
 * table exhaustively, realm-singleton behaviour, and the test-only reset.
 *
 * Also covers V-25 (Rev 33) carrier detect-and-disclose at the detector level:
 * `ordinary` for the module-created object, `proxy_detected` for faithful
 * transparent and revocable Proxies, and non-rejection of both.
 *
 * V-20 lives here rather than in a file of its own because §10.3 declares
 * `tests/core/embedding-health.test.ts` and no separate operational-log test
 * surface, and because the health module is where transitions — the thing
 * §7.4's multiplicity rule is defined over — are computed and emitted.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/core/embedding-health.test.ts
 * Raw `bun test` fails closed.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EMBEDDING_HEALTH_SYMBOL_KEY,
  EmbeddingHealthIncompatibleError,
  FROZEN_TOAST_PAYLOADS,
  clearUnavailable,
  enterUnavailable,
  getEmbeddingAvailability,
  getSemanticUnavailableInfo,
  registerToastAdapter,
  hasRegisteredToastAdapter,
  resetEmbeddingHealthForTests,
  validateEmbeddingHealthSingleton,
  type FrozenToastPayload,
} from '../../src/core/embedding-health.js';
import {
  __setEmbeddingOplogSeamsForTests,
  getEmbeddingOperationalLogPath,
  mapTransitionToEvent,
  recordAvailabilityTransition,
} from '../../src/core/embedding-operational-log.js';
import {
  EMBEDDING_OPLOG_MAX_BYTES,
  EMBEDDING_OPLOG_MAX_RECORD_BYTES,
} from '../../src/constants.js';
import { SAMS_LOG_ROOT, samsDebug } from '../../src/core/debug.js';
import { embeddingRecoveryClass } from '../../src/types.js';
import {
  AvailabilitySeam,
  BrokerRealmMirror,
  brokerRealmReason,
  type AvailabilityReason,
} from '../../src/embedding/broker/availability.js';

const HEALTH_SYMBOL = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
const realm = globalThis as unknown as Record<symbol, unknown>;

function logPath(): string {
  return getEmbeddingOperationalLogPath();
}

function clearLog(): void {
  rmSync(logPath(), { force: true });
  rmSync(`${logPath()}.1`, { force: true });
}

function logLines(): string[] {
  if (!existsSync(logPath())) return [];
  return readFileSync(logPath(), 'utf8').split('\n').filter(line => line.length > 0);
}

function logRecords(): Array<Record<string, unknown>> {
  return logLines().map(line => JSON.parse(line) as Record<string, unknown>);
}

/** Collects toast dispatches without letting the module reach a real client. */
function captureToasts(): FrozenToastPayload[] {
  const seen: FrozenToastPayload[] = [];
  registerToastAdapter(payload => { seen.push(payload); });
  return seen;
}

beforeEach(() => {
  resetEmbeddingHealthForTests();
  __setEmbeddingOplogSeamsForTests(null);
  clearLog();
});

afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  // The condition is process-wide: a test that ends terminal (the last one here does) would
  // otherwise leave terminal_device_loss for whichever file runs next. Linux's readdir order runs
  // tests/session/cp099-session-tools straight after this file, and its notes then changed.
  resetEmbeddingHealthForTests();
});

// ─── §6.12 transition table ─────────────────────────────────────────────────

describe('CP-062 §6.12 — the availability condition transition table', () => {
  test('initial state is available and carries no degradation metadata', () => {
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    expect(getSemanticUnavailableInfo()).toBeUndefined();
  });

  test('available → terminal_device_loss: entered, claimed, absorbing', () => {
    const toasts = captureToasts();
    const result = enterUnavailable('terminal_device_loss', null, null, {
      classification: 'device_lost_bracketed',
    });
    expect(result.transition).toBe('entered');
    expect(result.toastClaimed).toBe(true);
    expect(toasts).toHaveLength(1);

    const condition = getEmbeddingAvailability();
    expect(condition.available).toBe(false);
    expect(condition.available === false && condition.reason).toBe('terminal_device_loss');
  });

  test('available → ownership_stall: entered, claimed, carries token and generation', () => {
    const result = enterUnavailable('ownership_stall', 7, 3);
    expect(result.transition).toBe('entered');
    expect(result.toastClaimed).toBe(true);

    const condition = getEmbeddingAvailability();
    expect(condition.available === false && condition.token).toBe(7);
    expect(condition.available === false && condition.generation).toBe(3);
  });

  test('broker_composition_refused survives a fresh public getter', () => {
    const result = enterUnavailable('broker_composition_refused', 11, 5);
    expect(result.transition).toBe('entered');

    // The getter re-reads and validates the realm envelope. If the runtime
    // reason tuple omits this member, entry above still succeeds but this fresh
    // read silently returns `{ available: true }`.
    const condition = getEmbeddingAvailability();
    expect(condition).toEqual({
      available: false,
      reason: 'broker_composition_refused',
      enteredAtMs: expect.any(Number),
      episodeEpoch: expect.any(Number),
      token: 11,
      generation: 5,
    });
  });

  test('ownership_stall → repeat watchdog fire: unchanged, claims nothing', () => {
    const toasts = captureToasts();
    enterUnavailable('ownership_stall', 7, 3);
    const repeat = enterUnavailable('ownership_stall', 7, 3);
    expect(repeat.transition).toBe('unchanged');
    expect(repeat.toastClaimed).toBe(false);
    // Economy: repeat observation of an unchanged condition claims nothing.
    expect(toasts).toHaveLength(1);
  });

  test('ownership_stall → terminal_device_loss: escalated, fresh epoch, fresh claim', () => {
    const toasts = captureToasts();
    const first = enterUnavailable('ownership_stall', 7, 3);
    const escalated = enterUnavailable('terminal_device_loss', null, null, {
      classification: 'dxgi_error_device_removed',
    });

    expect(escalated.transition).toBe('escalated');
    expect(escalated.toastClaimed).toBe(true);
    expect(escalated.episodeEpoch).toBeGreaterThan(first.episodeEpoch);

    // At most two toasts per episode chain, and the second corrects the first.
    expect(toasts).toHaveLength(2);
    expect(toasts[1]).toEqual(FROZEN_TOAST_PAYLOADS['escalated:replace_realm']);
  });

  test('terminal is absorbing: this module never changes it once set (V-09)', () => {
    const toasts = captureToasts();
    enterUnavailable('terminal_device_loss', null, null, { classification: 'webgpu_device_lost' });

    // Later settlements, later operations, later generic failures.
    expect(clearUnavailable(7, 3)).toBe(false);
    expect(enterUnavailable('ownership_stall', 9, 4).transition).toBe('unchanged');
    expect(enterUnavailable('terminal_device_loss').transition).toBe('unchanged');
    expect(clearUnavailable(9, 4)).toBe(false);

    const condition = getEmbeddingAvailability();
    expect(condition.available).toBe(false);
    expect(condition.available === false && condition.reason).toBe('terminal_device_loss');
    expect(toasts).toHaveLength(1);

    // Cleared only by test reset, standing in for process replacement.
    resetEmbeddingHealthForTests();
    expect(getEmbeddingAvailability()).toEqual({ available: true });
  });

  /**
   * Rev 28 alignment. Its adjudication is that `toastClaimed` records that an
   * ELIGIBLE transition atomically consumed its one-shot dispatch entitlement,
   * and asserts nothing about delivery. The behaviour was already correct; the
   * suite did not prove these two halves of it.
   */
  test('Rev 28: an unchanged repeat consumes no entitlement', () => {
    resetEmbeddingHealthForTests();
    registerToastAdapter(() => undefined);

    // Eligible transition: consumes the entitlement.
    const first = enterUnavailable('ownership_stall', 1, 1);
    expect(first.transition).toBe('entered');
    expect(first.toastClaimed).toBe(true);

    // Confusable negative — a repeat observation of the SAME stall looks like
    // another producer arriving, but is not an eligible transition.
    const repeat = enterUnavailable('ownership_stall', 1, 1);
    expect(repeat.transition).toBe('unchanged');
    expect(repeat.toastClaimed).toBe(false);
    expect(repeat.episodeEpoch).toBe(first.episodeEpoch);

    // Escalation IS eligible and consumes a fresh entitlement...
    const escalated = enterUnavailable('terminal_device_loss');
    expect(escalated.transition).toBe('escalated');
    expect(escalated.toastClaimed).toBe(true);

    // ...after which terminal is absorbing, so nothing further is eligible.
    const afterTerminal = enterUnavailable('terminal_device_loss');
    expect(afterTerminal.transition).toBe('unchanged');
    expect(afterTerminal.toastClaimed).toBe(false);
  });

  test('Rev 28: registering an adapter late replays nothing', () => {
    resetEmbeddingHealthForTests();

    // No adapter registered. The entitlement is still consumed, because the
    // claim records CONSUMPTION, not delivery — the point Rev 28 settled.
    const entered = enterUnavailable('terminal_device_loss');
    expect(entered.transition).toBe('entered');
    expect(entered.toastClaimed).toBe(true);

    // Register late. The already-consumed episode must not be replayed to it.
    const delivered: unknown[] = [];
    registerToastAdapter(payload => { delivered.push(payload); });
    expect(hasRegisteredToastAdapter()).toBe(true);
    expect(delivered).toEqual([]);

    // And terminal being absorbing, no later transition is eligible either.
    const again = enterUnavailable('terminal_device_loss');
    expect(again.toastClaimed).toBe(false);
    expect(delivered).toEqual([]);

    // Positive control: a NEW episode after reset does dispatch to the
    // registered adapter, so the emptiness above is suppression of replay
    // rather than an adapter that never receives anything.
    resetEmbeddingHealthForTests();
    const fresh: unknown[] = [];
    registerToastAdapter(payload => { fresh.push(payload); });
    const opened = enterUnavailable('terminal_device_loss');
    expect(opened.toastClaimed).toBe(true);
    expect(fresh).toHaveLength(1);
  });

  test('stall lifecycle: clears on its exact operation, opens a new episode (V-10)', () => {
    const first = enterUnavailable('ownership_stall', 7, 3);
    expect(getEmbeddingAvailability().available).toBe(false);

    // A stale settlement from a superseded operation never clears it.
    expect(clearUnavailable(6, 3)).toBe(false);
    expect(clearUnavailable(7, 2)).toBe(false);
    expect(getEmbeddingAvailability().available).toBe(false);

    // The exact operation clears it.
    expect(clearUnavailable(7, 3)).toBe(true);
    expect(getEmbeddingAvailability()).toEqual({ available: true });

    // A later operation opens a NEW episode — there is no realm-lifetime latch.
    const second = enterUnavailable('ownership_stall', 11, 5);
    expect(second.transition).toBe('entered');
    expect(second.toastClaimed).toBe(true);
    expect(second.episodeEpoch).toBeGreaterThan(first.episodeEpoch);
  });

  test('a stale settlement never clears a NEWER episode (V-10)', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearUnavailable(7, 3);
    enterUnavailable('ownership_stall', 11, 5);

    // The superseded operation settles late; it must not clear episode two.
    expect(clearUnavailable(7, 3)).toBe(false);
    expect(getEmbeddingAvailability().available).toBe(false);
  });
});

// ─── Realm singleton (§6.12, §11.3 items 2 and 28) ──────────────────────────
//
// SCOPE (Rev 33 / DD-22): the domain these prove is ACCIDENTAL duplicate module
// resolution, and they hold while the carrier at the health symbol behaves
// faithfully to its inspected shape. Nothing in this block claims resistance to
// a behaviour-substituting in-realm carrier, and no same-carrier check could
// establish it.

describe('CP-062 §6.12 — realm singleton and fail-closed validation', () => {
  test('state lives at the realm symbol, so duplicate resolution cannot split it under the DD-22 carrier precondition', () => {
    enterUnavailable('ownership_stall', 7, 3);
    const envelope = realm[HEALTH_SYMBOL] as { state: { available: boolean } };
    expect(envelope).toBeDefined();
    // A second module copy would read this same object.
    expect(envelope.state.available).toBe(false);
  });

  test('the health key is distinct from the guard and CP-061 readiness keys', () => {
    expect(EMBEDDING_HEALTH_SYMBOL_KEY).toBe('dtd.sams.embedding-health.v1');
    expect(EMBEDDING_HEALTH_SYMBOL_KEY).not.toBe('dtd.sams.embedding-realm-guard.v1');
    expect(EMBEDDING_HEALTH_SYMBOL_KEY).not.toBe('dtd.sams.runtime-readiness.v1');
  });

  test('an incompatible singleton fails initialization loudly (V-22)', () => {
    const foreign = Object.freeze({ descriptor: 'dtd.sams.embedding-health', version: 999 });
    realm[HEALTH_SYMBOL] = foreign;
    clearLog();

    let threw: unknown = null;
    try {
      validateEmbeddingHealthSingleton();
    } catch (error) {
      threw = error;
    }

    expect(threw).toBeInstanceOf(EmbeddingHealthIncompatibleError);
    // MUST NOT replace, merge, or coerce the existing value.
    expect(realm[HEALTH_SYMBOL]).toBe(foreign);
    // No toast and no operational-event record are promised or emitted here.
    expect(logLines()).toEqual([]);

    resetEmbeddingHealthForTests();
  });

  test('a compatible existing value is adopted normally (V-22 companion)', () => {
    enterUnavailable('ownership_stall', 7, 3);
    const before = realm[HEALTH_SYMBOL];
    expect(() => validateEmbeddingHealthSingleton()).not.toThrow();
    expect(realm[HEALTH_SYMBOL]).toBe(before);
    expect(getEmbeddingAvailability().available).toBe(false);
  });

  test('the adapter is already registered when validation runs (V-22 third case)', () => {
    // Frozen initialization order: (1) register adapter, (2) validate health,
    // (3) construct provider. Registering first must not fail validation.
    const toasts = captureToasts();
    expect(() => validateEmbeddingHealthSingleton()).not.toThrow();
    enterUnavailable('terminal_device_loss', null, null, { classification: 'webgpu_device_lost' });
    expect(toasts).toHaveLength(1);
  });

  // ─── V-25 (Rev 33) — carrier detect-and-disclose ─────────────────────────
  //
  // These two tests are each other's calibration: the SAME path, differing
  // only in carrier kind, required to yield OPPOSITE observations. A test that
  // only ever saw a plain object could not distinguish a working detector from
  // one hardcoded to `'ordinary'`.

  test('V-25 the module-created carrier observes as ordinary', () => {
    resetEmbeddingHealthForTests();
    expect(validateEmbeddingHealthSingleton()).toBe('ordinary');
    expect(getEmbeddingAvailability().available).toBe(true);
  });

  test('V-25 a faithful Proxy carrier is DETECTED and NOT rejected', () => {
    const saved = realm[HEALTH_SYMBOL];
    try {
      const wrappers = [
        ['transparent', (target: object) => new Proxy(target, {})],
        ['revocable', (target: object) => Proxy.revocable(target, {}).proxy],
      ] as const;

      for (const [, wrap] of wrappers) {
        resetEmbeddingHealthForTests();
        // A FAITHFUL wrapper: no trap substitutes behaviour, so it satisfies
        // DD-22's precondition. Its descriptors, reads and writes all forward.
        realm[HEALTH_SYMBOL] = wrap(realm[HEALTH_SYMBOL] as object);

        // Detected...
        expect(validateEmbeddingHealthSingleton()).toBe('proxy_detected');

        // ...and NOT rejected. This is the confusable negative the contract
        // turns on: rejecting a faithful wrapper would fail SAMS startup for
        // exactly the instrumentation, hot-reload and mocking carriers the
        // accidental-divergence guarantee owes (§6.12, DD-22).
        expect(getEmbeddingAvailability().available).toBe(true);
        expect(enterUnavailable('ownership_stall', 1, 1).transition).toBe('entered');
        expect(getEmbeddingAvailability().available).toBe(false);
      }
    } finally {
      if (saved === undefined) delete realm[HEALTH_SYMBOL];
      else realm[HEALTH_SYMBOL] = saved;
      resetEmbeddingHealthForTests();
    }
  });

  test('V-25 the observation is advisory and proves nothing on its own', () => {
    // CHARACTERIZATION, deliberately NOT a pass/fail obligation on transition
    // semantics (V-25). A behaviour-substituting Proxy can both lie about its
    // contents and suppress disclosure; recording that this is possible is the
    // point, and asserting transition outcomes here would quietly convert the
    // detector into the security attestation §6.12 says it is not.
    const saved = realm[HEALTH_SYMBOL];
    try {
      resetEmbeddingHealthForTests();
      const backing = realm[HEALTH_SYMBOL] as Record<string, unknown>;
      // A Proxy that carries a real handler and INTERPOSES on every read while
      // still forwarding faithfully. It validates, yet demonstrates that a
      // carrier can observe everything the validator does.
      let interposed = 0;
      realm[HEALTH_SYMBOL] = new Proxy(backing, {
        get: (target, prop, receiver) => {
          interposed += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      // The instrument still reports the carrier kind: a Proxy cannot conceal
      // BEING a Proxy at the `isProxy(reference)` boundary. That holds at the
      // instrument, and is not a claim about the carrier's behaviour.
      expect(validateEmbeddingHealthSingleton()).toBe('proxy_detected');
      // The handler observed the validator's own reads - characterizing that a
      // carrier can interpose, not asserting anything about safety.
      expect(interposed).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete realm[HEALTH_SYMBOL];
      else realm[HEALTH_SYMBOL] = saved;
      resetEmbeddingHealthForTests();
    }
  });

  test('V-25 discloses on the EXISTING Init complete call, adding no new site', async () => {
    const source = await Bun.file(
      new URL('../../src/plugin/index.ts', import.meta.url),
    ).text();
    const code = source
      .replace(/\/\*[\s\S]*?\*\//gu, ' ')
      .replace(/(^|[^:])\/\/.*$/gmu, '$1');

    // Calibrate the stripper on this file: a real occurrence survives, a
    // commented mention does not.
    expect(code.includes('healthCarrier')).toBe(true);
    expect(
      'x // healthCarrier mentioned'.replace(/(^|[^:])\/\/.*$/gmu, '$1').includes('healthCarrier'),
    ).toBe(false);

    // Exactly two code occurrences: the capture, and the payload field.
    expect((code.match(/healthCarrier/gu) ?? []).length).toBe(2);
    // And it rides the EXISTING diagnostic - no new samsDebug call was added
    // for it, which is what keeps §7.2's census at 22+2.
    expect(/'Init complete',\s*\{[\s\S]*?healthCarrier,[\s\S]*?\}\)/u.test(code)).toBe(true);
  });

  test('an unregistered adapter makes dispatch a silent, non-exceptional no-op', () => {
    // No client or TUI surface: nothing registered.
    const result = enterUnavailable('ownership_stall', 7, 3);
    expect(result.toastClaimed).toBe(true);
    expect(getEmbeddingAvailability().available).toBe(false);
  });

  test('a throwing adapter cannot affect the condition (V-18 precursor)', () => {
    registerToastAdapter(() => { throw new Error('toast surface exploded'); });
    expect(() => enterUnavailable('terminal_device_loss')).not.toThrow();
    expect(getEmbeddingAvailability().available).toBe(false);
  });
});

// ─── Recovery classes and frozen toast oracle (V-23 half) ────────────────────
// CP-stm-079 C-B1 removes the instruction selector and its deleted-text tests.
// The recovery-class mapping and the independently frozen toast oracle remain.

describe('CP-062 §6.12/§6.14 — the recovery class and the frozen toast table are total', () => {
  test('recoveryClass is total over the closed reason set with no default branch', () => {
    expect(embeddingRecoveryClass('terminal_device_loss')).toBe('replace_realm');
    expect(embeddingRecoveryClass('ownership_stall')).toBe('may_self_clear');
    expect(embeddingRecoveryClass('broker_unavailable')).toBe('broker_may_recover');
    expect(embeddingRecoveryClass('broker_composition_refused')).toBe('replace_realm');
    // CP-stm-092 P7: a broker that cannot be built ends only with an operator change.
    expect(embeddingRecoveryClass('broker_cannot_start')).toBe('operator_change');
  });

  test('exactly six toast payloads exist with distinct outage/recovery host fields', () => {
    // CP-063 B3 adds `entered:broker_may_recover`. There is deliberately no
    // `escalated:broker_may_recover`: escalation only ever runs TOWARD terminal, so a
    // broker outage can escalate to `escalated:replace_realm` but never the reverse.
    const keys = Object.keys(FROZEN_TOAST_PAYLOADS);
    expect(keys.sort()).toEqual([
      'cleared:broker_may_recover',
      'entered:broker_may_recover',
      'entered:may_self_clear',
      'entered:operator_change',
      'entered:replace_realm',
      'escalated:replace_realm',
    ]);
    for (const key of keys) {
      const payload = FROZEN_TOAST_PAYLOADS[key as keyof typeof FROZEN_TOAST_PAYLOADS];
      const recovery = key === 'cleared:broker_may_recover';
      expect(payload.variant).toBe(recovery ? 'info' : 'warning');
      expect(payload.duration).toBe(recovery ? 8000 : 16000);
      // No identifier, and no promise of any later notice.
      expect(payload.message).not.toMatch(/\bid\b|incident|will notify|we will/i);
    }
  });
});

// ─── V-20 operational log ───────────────────────────────────────────────────

describe('CP-062 §7.4 — operational log mapping, multiplicity and retention (V-20)', () => {
  test('the transition → event mapping is total over the closed domain', () => {
    expect(mapTransitionToEvent('entered')).toBe('embedding_unavailable_entered');
    expect(mapTransitionToEvent('escalated')).toBe('embedding_unavailable_escalated');
    expect(mapTransitionToEvent('cleared')).toBe('embedding_unavailable_cleared');
    expect(mapTransitionToEvent('unchanged')).toBeNull();
    expect(mapTransitionToEvent('reset')).toBeNull();
  });

  test('entered emits exactly one record', () => {
    enterUnavailable('ownership_stall', 7, 3);
    const records = logRecords();
    expect(records).toHaveLength(1);
    expect(records[0]!.event).toBe('embedding_unavailable_entered');
    expect(records[0]!.reason).toBe('ownership_stall');
  });

  test('escalation emits ONE escalated record, never a cleared+entered pair', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearLog();
    enterUnavailable('terminal_device_loss', null, null, { classification: 'dxgi_error_device_hung' });

    const records = logRecords();
    expect(records).toHaveLength(1);
    expect(records[0]!.event).toBe('embedding_unavailable_escalated');
    expect(records[0]!.from_reason).toBe('ownership_stall');
    expect(records[0]!.classification).toBe('dxgi_error_device_hung');
  });

  test('cleared emits exactly one record', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearLog();
    clearUnavailable(7, 3);
    const records = logRecords();
    expect(records).toHaveLength(1);
    expect(records[0]!.event).toBe('embedding_unavailable_cleared');
  });

  test('all eleven broker-private reasons survive the real mirror as broker_reason', () => {
    const reasons = [
      'unavailable',
      'profile_mismatch',
      'invalid_request',
      'queue_full',
      'timeout',
      'worker_failed',
      'model_unavailable',
      'unreachable',
      'refused_profile',
      'broker_absent_join_only',
      'broker_join_only_invalid',
    ] as const satisfies readonly AvailabilityReason[];
    expect(reasons).toHaveLength(11);

    for (const reason of reasons) {
      expect(brokerRealmReason(reason)).toBe('broker_unavailable');
      resetEmbeddingHealthForTests();
      clearLog();
      const seam = new AvailabilitySeam();
      const mirror = new BrokerRealmMirror(seam);
      seam.emit(reason);

      const records = logRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.event).toBe('embedding_unavailable_entered');
      expect(records[0]!.reason).toBe('broker_unavailable');
      expect(records[0]!.broker_reason).toBe(reason);
      mirror.detach();
    }
  });

  test('broker_reason is host-reason gated and intentionally absent from clear records', () => {
    recordAvailabilityTransition({
      transition: 'entered',
      reason: 'broker_composition_refused',
      episodeEpoch: 1,
      brokerReason: 'refused_profile',
    });
    expect(logRecords()[0]!.broker_reason).toBe('refused_profile');

    // CP-stm-092 P7: the refused-composition reason is broker-owned too.
    clearLog();
    recordAvailabilityTransition({
      transition: 'entered',
      reason: 'broker_cannot_start',
      episodeEpoch: 1,
      brokerReason: 'unreachable',
    });
    expect(logRecords()[0]!.reason).toBe('broker_cannot_start');
    expect(logRecords()[0]!.broker_reason).toBe('unreachable');

    for (const reason of ['terminal_device_loss', 'ownership_stall'] as const) {
      clearLog();
      recordAvailabilityTransition({
        transition: 'entered',
        reason,
        episodeEpoch: 1,
        brokerReason: 'unreachable',
      });
      const [record] = logRecords();
      expect(Object.hasOwn(record!, 'broker_reason')).toBe(false);
    }

    resetEmbeddingHealthForTests();
    clearLog();
    const seam = new AvailabilitySeam();
    const mirror = new BrokerRealmMirror(seam);
    seam.emit('timeout');
    mirror.recordSuccess();

    const records = logRecords();
    expect(records).toHaveLength(2);
    expect(records[0]!.broker_reason).toBe('timeout');
    expect(records[1]!.event).toBe('embedding_unavailable_cleared');
    expect(Object.hasOwn(records[1]!, 'broker_reason')).toBe(false);
    mirror.detach();
  });

  test('the three ZERO cases emit nothing', () => {
    // (a) a repeat watchdog fire on an unchanged condition
    enterUnavailable('ownership_stall', 7, 3);
    clearLog();
    enterUnavailable('ownership_stall', 7, 3);
    expect(logLines()).toEqual([]);

    // (b) any in-realm event after terminal — prohibited
    enterUnavailable('terminal_device_loss');
    clearLog();
    enterUnavailable('terminal_device_loss');
    enterUnavailable('ownership_stall', 9, 4);
    clearUnavailable(9, 4);
    expect(logLines()).toEqual([]);

    // (c) the test-only reset is scaffolding, not an operational event
    resetEmbeddingHealthForTests();
    expect(logLines()).toEqual([]);
  });

  test('records carry only the closed field set — no free-text route exists', () => {
    enterUnavailable('terminal_device_loss', 7, 3, { classification: 'hresult_887a0005', phase: 'inference' });
    const allowed = new Set(['pid', 'ts', 'event', 'reason', 'from_reason', 'phase', 'episode', 'op', 'gen', 'classification', 'broker_reason']);
    for (const record of logRecords()) {
      for (const key of Object.keys(record)) {
        expect(allowed.has(key)).toBe(true);
      }
      expect(typeof record.ts).toBe('number');
      expect(record.pid).toBe(process.pid);
      expect(typeof record.episode).toBe('number');
    }
  });

  test('caller-supplied content has no route into a record', () => {
    // Extra keys on the input are not spread into the record: the builder
    // constructs field by field from closed-typed inputs.
    recordAvailabilityTransition({
      transition: 'entered',
      reason: 'ownership_stall',
      episodeEpoch: 1,
      // @ts-expect-error — deliberately smuggling an unknown key
      secret: 'SENTINEL-SHOULD-NOT-APPEAR',
    });
    const raw = readFileSync(logPath(), 'utf8');
    expect(raw.includes('SENTINEL-SHOULD-NOT-APPEAR')).toBe(false);
    expect(raw.includes('secret')).toBe(false);
  });

  test('T-A3 historical JSONL rows without pid remain readable', () => {
    // The established reader is JSON.parse/line iteration, not a new strict schema decoder.
    const historical = '{"ts":1,"event":"embedding_unavailable_entered","reason":"ownership_stall","phase":null,"episode":1,"op":7,"gen":3}';
    const current = recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1 });
    expect(current).toBe('embedding_unavailable_entered');
    const rows = [historical, ...logLines()].map(line => JSON.parse(line));
    expect(rows[0].pid).toBeUndefined();
    expect(rows[0].event).toBe('embedding_unavailable_entered');
    expect(rows[1].pid).toBe(process.pid);
  });

  test('an oversized record is REJECTED, never truncated', () => {
    const written = recordAvailabilityTransition({
      transition: 'entered',
      reason: 'terminal_device_loss',
      episodeEpoch: 1,
      // Unreachable under the closed schema; forced here so a future field
      // addition fails visibly rather than writing a malformed line.
      classification: 'x'.repeat(EMBEDDING_OPLOG_MAX_RECORD_BYTES + 100) as never,
    });
    expect(written).toBeNull();
    expect(logLines()).toEqual([]);
  });

  test('rotation is evaluated BEFORE the append so the ceiling is never exceeded', () => {
    const calls: string[] = [];
    let simulatedBytes = EMBEDDING_OPLOG_MAX_BYTES - 10;
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => simulatedBytes,
      rotate: (from, to) => { calls.push(`rotate:${from}->${to}`); },
      discard: (path) => { calls.push(`discard:${path}`); },
      append: () => { calls.push('append'); },
    });

    // current + record + '\n' exceeds the ceiling, so rotation must precede.
    recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1 });

    const rotateIndex = calls.findIndex(c => c.startsWith('rotate:'));
    const appendIndex = calls.indexOf('append');
    expect(rotateIndex).toBeGreaterThanOrEqual(0);
    expect(appendIndex).toBeGreaterThan(rotateIndex);
    // Exactly one generation of history: the prior `.1` is discarded first.
    expect(calls.some(c => c.startsWith('discard:'))).toBe(true);
  });

  test('a record that fits does NOT rotate', () => {
    const calls: string[] = [];
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => 0,
      rotate: () => { calls.push('rotate'); },
      append: () => { calls.push('append'); },
    });
    recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1 });
    expect(calls).toEqual(['append']);
  });

  test('rotation keeps exactly one `.1` generation and discards the prior one', () => {
    mkdirSync(SAMS_LOG_ROOT, { recursive: true });
    writeFileSync(`${logPath()}.1`, 'PRIOR-GENERATION\n', 'utf8');
    writeFileSync(logPath(), 'x'.repeat(EMBEDDING_OPLOG_MAX_BYTES - 5), 'utf8');

    enterUnavailable('ownership_stall', 7, 3);

    const rotated = readFileSync(`${logPath()}.1`, 'utf8');
    expect(rotated.includes('PRIOR-GENERATION')).toBe(false);
    expect(existsSync(`${logPath()}.2`)).toBe(false);
    expect(logLines()).toHaveLength(1);
  });

  test('V-20 threshold: rotation fires strictly ABOVE the ceiling, never AT it', () => {
    // Measure this record's exact append size rather than hardcoding one, so
    // the boundary probes below sit exactly one byte apart by construction.
    let appended = '';
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => 0,
      append: (_path, data) => { appended = data; },
      rotate: () => { throw new Error('must not rotate from an empty file'); },
    });
    recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1 });
    const appendBytes = Buffer.byteLength(appended, 'utf8');
    expect(appendBytes).toBeGreaterThan(0);

    // Exactly AT the ceiling: current + appendBytes === MAX. The condition is
    // `>`, so this must NOT rotate.
    const atCeiling: string[] = [];
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => EMBEDDING_OPLOG_MAX_BYTES - appendBytes,
      append: () => { atCeiling.push('append'); },
      rotate: () => { atCeiling.push('rotate'); },
      discard: () => { atCeiling.push('discard'); },
    });
    recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 2 });
    expect(atCeiling).toEqual(['append']);

    // One byte over: current + appendBytes === MAX + 1. This must rotate.
    // Same path, confusable input, opposite result — the discrimination.
    const overCeiling: string[] = [];
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => EMBEDDING_OPLOG_MAX_BYTES - appendBytes + 1,
      append: () => { overCeiling.push('append'); },
      rotate: () => { overCeiling.push('rotate'); },
      discard: () => { overCeiling.push('discard'); },
    });
    recordAvailabilityTransition({ transition: 'entered', reason: 'ownership_stall', episodeEpoch: 3 });
    expect(overCeiling).toEqual(['discard', 'rotate', 'append']);
  });

  test('V-20 stale read: an under-reported size overshoots but never throws or drops', () => {
    // DD-21's accepted case. Another process appended since our `stat`, so the
    // size we act on is stale and low. What DD-21 accepts is the bounded
    // overshoot; what §7.4 item 6 forbids is throwing or silently dropping.
    const calls: string[] = [];
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => 0,
      append: () => { calls.push('append'); },
      rotate: () => { calls.push('rotate'); },
    });
    const written = recordAvailabilityTransition({
      transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1,
    });
    expect(written).not.toBeNull();
    expect(calls).toEqual(['append']);
  });

  test('V-20 next rotation: a file already past the ceiling rotates on its next write', () => {
    // The recovery half of the DD-21 argument — the property that keeps the
    // overshoot bounded rather than cumulative.
    const calls: string[] = [];
    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => EMBEDDING_OPLOG_MAX_BYTES + 1000,
      append: () => { calls.push('append'); },
      rotate: () => { calls.push('rotate'); },
      discard: () => { calls.push('discard'); },
    });
    const written = recordAvailabilityTransition({
      transition: 'entered', reason: 'ownership_stall', episodeEpoch: 1,
    });
    expect(written).not.toBeNull();
    expect(calls).toEqual(['discard', 'rotate', 'append']);
  });

  test('V-20 double rotation: two rotations keep exactly one `.1` and never a `.2`', () => {
    mkdirSync(SAMS_LOG_ROOT, { recursive: true });
    writeFileSync(logPath(), `${'x'.repeat(EMBEDDING_OPLOG_MAX_BYTES - 5)}\n`, 'utf8');
    enterUnavailable('ownership_stall', 1, 1);
    expect(readFileSync(`${logPath()}.1`, 'utf8').startsWith('x')).toBe(true);
    clearUnavailable(1, 1);

    // Force a SECOND rotation. The first generation must be discarded, not
    // promoted to `.2` — exactly one generation of history survives.
    writeFileSync(logPath(), `${'y'.repeat(EMBEDDING_OPLOG_MAX_BYTES - 5)}\n`, 'utf8');
    enterUnavailable('ownership_stall', 2, 2);

    const rotated = readFileSync(`${logPath()}.1`, 'utf8');
    expect(rotated.startsWith('y')).toBe(true);
    expect(rotated.includes('x'.repeat(100))).toBe(false);
    expect(existsSync(`${logPath()}.2`)).toBe(false);
  });

  test('encoding is UTF-8, one JSON object per line, \\n terminated, no BOM or CRLF', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearUnavailable(7, 3);
    const raw = readFileSync(logPath(), 'utf8');
    expect(raw.startsWith('\uFEFF')).toBe(false);
    expect(raw.includes('\r')).toBe(false);
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.split('\n').filter(l => l.length > 0)).toHaveLength(2);
  });

  test('every entry point is total under write, rotation, and permission failure', () => {
    __setEmbeddingOplogSeamsForTests({
      append: () => { throw new Error('EACCES: permission denied'); },
    });
    expect(() => enterUnavailable('ownership_stall', 7, 3)).not.toThrow();
    // The condition still transitioned; only the trace was lost.
    expect(getEmbeddingAvailability().available).toBe(false);

    __setEmbeddingOplogSeamsForTests({
      fileBytes: () => EMBEDDING_OPLOG_MAX_BYTES,
      rotate: () => { throw new Error('EBUSY: rotation failed'); },
    });
    expect(() => enterUnavailable('terminal_device_loss')).not.toThrow();

    __setEmbeddingOplogSeamsForTests({
      ensureDir: () => { throw new Error('EROFS: read-only file system'); },
    });
    expect(() => clearUnavailable(7, 3)).not.toThrow();
  });

  test('degraded reads produce ZERO writes no matter how many occur', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearLog();
    // Stand-in for many degraded searches: the read path is pure.
    for (let i = 0; i < 200; i += 1) {
      getEmbeddingAvailability();
      getSemanticUnavailableInfo();
    }
    expect(logLines()).toEqual([]);
  });
});

// ─── V-11 transient self-recovery ───────────────────────────────────────────

describe('CP-062 §12.10 V-11 — transient self-recovery leaves no actionable residue', () => {
  test('a stall that settles leaves no condition, no metadata, and exactly two records', () => {
    enterUnavailable('ownership_stall', 7, 3);
    expect(getSemanticUnavailableInfo()).toEqual({ reason: 'ownership_stall', scope: 'local_project' });

    clearUnavailable(7, 3);

    // No condition, and therefore no search metadata.
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    expect(getSemanticUnavailableInfo()).toBeUndefined();

    // The ONLY durable trace is the pair of transition records.
    const records = logRecords();
    expect(records).toHaveLength(2);
    expect(records.map(r => r.event)).toEqual([
      'embedding_unavailable_entered',
      'embedding_unavailable_cleared',
    ]);
  });

  test('no incident, notification, delivery, or episode object is persisted anywhere', () => {
    enterUnavailable('ownership_stall', 7, 3);
    clearUnavailable(7, 3);

    // The log root holds the transition trace and the debug logger's daily
    // directory — nothing else. A chronology or incident store would show up
    // here as an additional artifact.
    const artifacts = existsSync(SAMS_LOG_ROOT)
      ? readFileSync(logPath(), 'utf8')
      : '';
    expect(artifacts.includes('incident')).toBe(false);
    expect(artifacts.includes('notification')).toBe(false);
    expect(artifacts.includes('delivery')).toBe(false);

    // In-memory state is a single condition, not an episode collection.
    const envelope = realm[HEALTH_SYMBOL] as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual([
      'descriptor', 'episodeCounter', 'state', 'toastAdapter', 'version',
    ]);
  });
});

// ─── C-14 / DD-19: the debug gate is unchanged ──────────────────────────────

describe('CP-062 C-14 — SAMS_LOG_ROOT export leaves the debug gate unchanged', () => {
  test('LOG_DIR still resolves to the daily subdirectory of the exported root', () => {
    const expected = join(
      process.env.XDG_CONFIG_HOME ?? '',
      'opencode', 'logs', 'sams',
    );
    expect(SAMS_LOG_ROOT).toBe(expected);
    // The operational log sits AT the root, one level above `daily/`.
    expect(logPath()).toBe(join(SAMS_LOG_ROOT, 'embedding-operational.log'));
    expect(logPath().includes(join(SAMS_LOG_ROOT, 'daily'))).toBe(false);
  });

  test('the debug gate governs every level identically (DD-19)', () => {
    // AUDIT B-01. The previous version of this test COULD NOT FAIL. It named
    // the daily debug log but read `logPath()` - the OPERATIONAL log, a
    // different file, as the test directly above asserts - and wrapped its only
    // assertions in `if (!wasEnabled)`, so under an enabled gate it asserted
    // nothing at all. Its green result was not evidence that `samsDebug`
    // suppressed anything.
    //
    // It now measures the DAILY DEBUG log and exercises BOTH arms through the
    // same path. The gate is driven directly because `samsDebug.configure`
    // only ever sets the flag true and has no path back to false.
    const debugState = (globalThis as unknown as {
      __samsDebugState?: { debugEnabled: boolean; verboseEnabled: boolean };
    }).__samsDebugState;
    const savedEnabled = debugState?.debugEnabled ?? false;
    const savedVerbose = debugState?.verboseEnabled ?? false;
    const marker = `dd19-gate-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const markedDailyLines = (): number => {
      const dir = join(SAMS_LOG_ROOT, 'daily');
      if (!existsSync(dir)) return 0;
      return readdirSync(dir)
        .filter(name => name.endsWith('.log'))
        .flatMap(name => readFileSync(join(dir, name), 'utf8').split(/\r?\n/u))
        .filter(line => line.includes(marker)).length;
    };

    const emitEveryLevel = (): void => {
      samsDebug.error('embedding', `${marker} error`);
      samsDebug.warn('embedding', `${marker} warn`);
      samsDebug.info('embedding', `${marker} info`);
      samsDebug.debug('embedding', `${marker} debug`);
    };

    try {
      // Gate CLOSED - no level writes, INCLUDING error and warn. That bypass is
      // exactly what DD-19 withdrew, so it is the property under test.
      if (debugState) { debugState.debugEnabled = false; debugState.verboseEnabled = false; }
      emitEveryLevel();
      expect(markedDailyLines()).toBe(0);

      // Gate OPEN - the SAME calls now write, which is what makes the zero
      // above evidence about the gate rather than about a mis-aimed reader.
      // DEBUG remains gated behind verbose, so exactly three of four appear.
      if (debugState) { debugState.debugEnabled = true; debugState.verboseEnabled = false; }
      emitEveryLevel();
      expect(markedDailyLines()).toBe(3);
    } finally {
      if (debugState) { debugState.debugEnabled = savedEnabled; debugState.verboseEnabled = savedVerbose; }
    }
  });
});

// ─── AUDIT FINDING MF-05 — a mislabelled contract must be REJECTED here ───────
//
// `isCompatible()` previously checked `descriptor` and `version` alone, so a
// value carrying the right two labels but the wrong SHAPE was declared
// compatible, adopted as the realm's health state, and then threw `TypeError`
// out of a health entry point — after provider construction, bypassing the
// designated `EmbeddingHealthIncompatibleError` path (§11.3 item 28; §16.1
// criteria 36 and 42; C-08's totality requirement).
//
// CALIBRATION. Each case asserts BOTH halves, because either alone is weak:
//   (a) validation REJECTS it via the designated error  — the fix;
//   (b) no entry point throws a raw TypeError            — the property C-08
//                                                          actually promises.
// Against the pre-fix source every case fails (a) — validation reported no
// incompatibility — and cases 1-3 then threw at a call site. Against the fix
// all are rejected before adoption. Opposite results through the same path.
describe('CP-062 audit finding MF-05 — malformed health contracts are rejected', () => {
  const SYMBOL = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);

  function place(value: unknown): void {
    (globalThis as unknown as Record<symbol, unknown>)[SYMBOL] = value;
  }

  afterEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[SYMBOL];
    resetEmbeddingHealthForTests();
  });

  // The exact three shapes the auditor demonstrated in fresh Bun processes.
  const malformed: Array<{ name: string; value: unknown }> = [
    {
      name: 'an extensible object carrying only descriptor and version',
      value: { descriptor: 'dtd.sams.embedding-health', version: 1 },
    },
    {
      name: 'a FROZEN object carrying only descriptor and version',
      value: Object.freeze({ descriptor: 'dtd.sams.embedding-health', version: 1 }),
    },
    {
      name: 'a frozen, superficially complete envelope with a wrong-typed state',
      value: Object.freeze({
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        state: 'not-an-object',
        episodeCounter: 0,
        toastAdapter: null,
      }),
    },
  ];

  for (const { name, value } of malformed) {
    test(`rejects ${name}`, () => {
      place(value);
      // (a) the designated failure path fires, rather than silent adoption.
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);
    });
  }

  /**
   * AUDIT FINDING R-02. The committed MF-05 cases above froze values that were
   * ALREADY malformed — missing `state`, or `state: 'not-an-object'` — so each
   * was rejected on SHAPE and `Object.freeze` was decorative. Remove the freeze
   * and they fail identically. The frozen-but-well-shaped contract, which is
   * the case that actually reached a `TypeError`, was never planted.
   *
   * These commit the auditor's two probes, each with a positive control that
   * varies only the property under test.
   */
  test('R-02 a FROZEN but well-shaped envelope is rejected and entry points stay total', () => {
    const host = globalThis as unknown as Record<symbol, unknown>;
    const key = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
    const saved = host[key];
    const wellShaped = {
      descriptor: 'dtd.sams.embedding-health',
      version: 1,
      state: { available: true },
      episodeCounter: 0,
      toastAdapter: null,
    };
    try {
      // NEGATIVE — every required field present and correctly typed, so
      // frozenness is the ONLY thing distinguishing it.
      host[key] = Object.freeze({ ...wellShaped });
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);
      // C-08 totality: rejecting it is what keeps these from throwing
      // `TypeError: Attempted to assign to readonly property`.
      expect(() => registerToastAdapter(() => undefined)).not.toThrow();
      expect(() => enterUnavailable('ownership_stall', 1, 1)).not.toThrow();

      // POSITIVE CONTROL — the same shape, not frozen, is adopted.
      host[key] = { ...wellShaped };
      expect(() => validateEmbeddingHealthSingleton()).not.toThrow();
    } finally {
      if (saved === undefined) delete host[key];
      else host[key] = saved;
    }
  });

  test('R-02 an unavailable state missing its required fields is rejected', () => {
    const host = globalThis as unknown as Record<symbol, unknown>;
    const key = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
    const saved = host[key];
    try {
      // NEGATIVE — `available:false` with every required discriminant field
      // absent. Previously accepted, after which the getter reported
      // unavailability with an undefined reason and episode epoch.
      host[key] = {
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        state: { available: false },
        episodeCounter: 0,
        toastAdapter: null,
      };
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);
      // The safe default is reported rather than the malformed state.
      expect(getEmbeddingAvailability()).toEqual({ available: true });

      // POSITIVE CONTROL — the same branch, completed, is adopted.
      host[key] = {
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        state: {
          available: false,
          reason: 'ownership_stall',
          enteredAtMs: 1,
          episodeEpoch: 1,
          token: 7,
          generation: 3,
          // AUDIT N-01 (a). Previously omitted, which repeated the
          // implementation's own gap and made this positive pass for the wrong
          // reason: `HealthUnavailableState` requires `toastClaimed`, and
          // `enterUnavailable()` both reads and writes it.
          toastClaimed: false,
        },
        episodeCounter: 1,
        toastAdapter: null,
      };
      expect(() => validateEmbeddingHealthSingleton()).not.toThrow();
      expect(getEmbeddingAvailability().available).toBe(false);

      // NEGATIVE - AUDIT N-01 (a). Every discriminant field present EXCEPT
      // `toastClaimed`, so it differs from the positive above by exactly one
      // field. That confusability is the point: the previous positive omitted
      // the field too, repeating the implementation gap and passing for the
      // wrong reason.
      host[key] = {
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        state: {
          available: false, reason: 'ownership_stall',
          enteredAtMs: 1, episodeEpoch: 1, token: 7, generation: 3,
        },
        episodeCounter: 1,
        toastAdapter: null,
      };
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // NEGATIVE - AUDIT N-01 (b). A getter-only accessor `state`. The previous
      // predicate tested `descriptor.writable === false`, but an ACCESSOR
      // descriptor has no `writable` member at all, so this passed validation
      // and `enterUnavailable()` then threw: accepted-but-unusable.
      const accessorEnvelope: Record<string, unknown> = {
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        episodeCounter: 0,
        toastAdapter: null,
      };
      Object.defineProperty(accessorEnvelope, 'state', {
        configurable: true, enumerable: true, get: () => ({ available: true }),
      });
      host[key] = accessorEnvelope;
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // AUDIT R15 - the confusable negatives the previous positive could not
      // discriminate. Each is an ORDINARY object carrying the exact descriptor
      // and version, differing only in the DESCRIPTOR CLASS of `state`. The
      // predicate used to ask whether a setter existed; setter presence is not
      // assignment semantics, and these three prove it.
      const accessorState = (
        state: PropertyDescriptor & ThisType<unknown>,
      ): Record<string, unknown> => {
        const envelope: Record<string, unknown> = {
          descriptor: 'dtd.sams.embedding-health', version: 1,
          episodeCounter: 0, toastAdapter: null,
        };
        Object.defineProperty(envelope, 'state', { configurable: true, enumerable: true, ...state });
        return envelope;
      };

      // (i) THROWING setter: passed validation, then `enterUnavailable()` threw.
      host[key] = accessorState({
        get: () => ({ available: true }),
        set: () => { throw new Error('setter-boom'); },
      });
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // (ii) NO-OP setter: the worse case. It passed validation, reported
      // `transition: 'entered'`, and left health `available` - the API
      // reporting success while the visible condition never changed.
      host[key] = accessorState({
        get: () => ({ available: true }),
        set: () => { /* silently discards the assignment */ },
      });
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // (iii) THROWING getter: must reach the DESIGNATED typed error rather
      // than escaping raw, which also defeated SF-03's content-free startup
      // redaction, since that catch keys on the typed error.
      host[key] = accessorState({
        get: () => { throw new Error('raw C:/sensitive/path'); },
      });
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // (iv) INHERITED `state`: an absent OWN descriptor was previously skipped
      // by `continue`, so a prototype-supplied field passed.
      const inherited = Object.create({ state: { available: true } }) as Record<string, unknown>;
      inherited.descriptor = 'dtd.sams.embedding-health';
      inherited.version = 1;
      inherited.episodeCounter = 0;
      inherited.toastAdapter = null;
      host[key] = inherited;
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);

      // AUDIT R15(b) - the Proxy counterexamples, and the reason the previous
      // three fixes all missed them. A transparent Proxy around a target with
      // GENUINE own writable data descriptors passes every introspection,
      // because `getOwnPropertyDescriptor` and `[[Set]]` are independent traps.
      // No inspection can bound assignment behaviour for such an object.
      //
      // Rev 33 / DD-22 SCOPES this rather than narrowing the accepted class.
      // The guarantee holds while the carrier is behaviourally faithful to its
      // inspected shape; a behaviour-substituting carrier violates that
      // precondition, and an actor able to install one already controls this
      // realm and could drive the guard directly at its well-known symbol.
      //
      // These two cases are therefore RETAINED EXACT REGRESSION COVERAGE for
      // the guarded-write and postcondition behaviour - defence in depth - and
      // NOT proof of total hostile-carrier semantics. The fifth gate showed no
      // same-carrier check can establish that. `util.types.isProxy` is used for
      // detect-and-disclose (V-25), never to reject a carrier by kind.
      const proxyOver = (
        target: Record<string, unknown>,
        set: () => boolean,
      ): Record<string, unknown> => new Proxy(target, { set });

      const makeTarget = (): Record<string, unknown> => ({
        descriptor: 'dtd.sams.embedding-health', version: 1,
        state: { available: true }, episodeCounter: 0, toastAdapter: null,
      });

      // (v) NO-OP set trap: reports success while writing nothing. Previously
      // this returned `transition:'entered'` with `toastClaimed:true` while the
      // visible condition stayed `available` - a false success.
      const noopTarget = makeTarget();
      host[key] = proxyOver(noopTarget, () => true);
      const noopResult = enterUnavailable('ownership_stall', 1, 1);
      expect(noopResult.transition).toBe('unchanged');
      expect(noopResult.toastClaimed).toBe(false);
      expect(getEmbeddingAvailability().available).toBe(true);
      expect(noopTarget.episodeCounter).toBe(0);

      // (vi) THROWING set trap: previously escaped raw AFTER advancing the
      // episode counter - a torn write. Must be absorbed, and must leave no
      // partial episode behind.
      const throwTarget = makeTarget();
      host[key] = proxyOver(throwTarget, () => { throw new Error('proxy-set-boom'); });
      let rawThrow = false;
      let throwResult: ReturnType<typeof enterUnavailable> | null = null;
      try {
        throwResult = enterUnavailable('ownership_stall', 1, 1);
      } catch {
        rawThrow = true;
      }
      expect(rawThrow).toBe(false);
      expect(throwResult?.transition).toBe('unchanged');
      expect(throwResult?.toastClaimed).toBe(false);
      // The torn-write proof: the counter never advanced.
      expect(throwTarget.episodeCounter).toBe(0);

      // (vii) NESTED stateful accessor. `state` is an own writable DATA
      // property, so descriptor validation passes; its nested `available`
      // getter changes behaviour between the compatibility pass and the
      // transition read. Must resolve through the designated total path -
      // never silently succeed, never escape raw.
      let reads = 0;
      const nestedState: Record<string, unknown> = {};
      Object.defineProperty(nestedState, 'available', {
        configurable: true, enumerable: true,
        get: () => { reads += 1; if (reads > 2) throw new Error('raw nested boom'); return true; },
      });
      host[key] = {
        descriptor: 'dtd.sams.embedding-health', version: 1,
        state: nestedState, episodeCounter: 0, toastAdapter: null,
      };
      // AUDIT R17. The assertion here was NON-DISCRIMINATING. It checked only
      // that no NON-typed error escaped, and both versions satisfy that:
      // pre-fix, validation wrongly passed and the transition then returned
      // `unchanged` without throwing; post-fix, validation throws the typed
      // error, which the catch classified as "not raw". Either way the old
      // assertion saw `false`, so the source correction went untested.
      //
      // The discriminating property is that VALIDATION ITSELF REJECTS. This
      // envelope passes the FIRST inspection and fails the SECOND - its nested
      // `available` getter throws on read 3, after `isCompatible` consumes
      // reads 1-2 and `envelope()` consumes read 3 - which is precisely the
      // case Fix 1 addresses, where `envelope()`'s null result was discarded
      // and validation returned successfully with no adoptable envelope.
      expect(() => validateEmbeddingHealthSingleton()).toThrow(EmbeddingHealthIncompatibleError);
      // And the realm is left with no adopted envelope, so a later transition
      // cannot silently proceed against the rejected value.
      expect(enterUnavailable('ownership_stall', 1, 1).transition).toBe('unchanged');
    } finally {
      if (saved === undefined) delete host[key];
      else host[key] = saved;
    }
  });

  test('a well-formed envelope at the same descriptor/version is still adopted', () => {
    // Non-vacuity: the check must not reject everything. Without this, a
    // validator that threw unconditionally would pass every case above.
    resetEmbeddingHealthForTests();
    expect(() => validateEmbeddingHealthSingleton()).not.toThrow();
    expect(getEmbeddingAvailability().available).toBe(true);

    // AUDIT R15 - the adopted envelope must be USABLE, not merely accepted. The
    // no-op-setter counterexample passed validation and reported success while
    // the visible condition never moved, so acceptance alone proves nothing:
    // a transition must actually change what the getter reports.
    const transition = enterUnavailable('ownership_stall', 1, 1);
    expect(transition.transition).toBe('entered');
    expect(getEmbeddingAvailability().available).toBe(false);
  });
});

// --- MF-05(b) - entry points stay total for ORDINARY malformed envelopes ----
//
// MF-05(a) stopped malformed envelopes being ADOPTED. C-08 asks for more: every
// entry point must be total even for an envelope written directly to the symbol
// AFTER validation has run, because validation is a moment and the symbol is
// writable for the life of the realm.
//
// These plant each malformed shape the auditor demonstrated straight at the
// symbol - bypassing validateEmbeddingHealthSingleton() entirely - and require
// every entry point to return its safe default rather than throw into guard or
// containment code.
//
// SCOPE (Rev 33 / DD-22): every fixture here is an ORDINARY faithful value -
// a plain object whose descriptors describe what is actually read and written.
// That is the domain these prove, and it is the accidental-divergence domain
// the singleton guarantee owes. They do NOT establish totality against a
// behaviour-substituting carrier, which no same-carrier check can do.
//
// CALIBRATION: the confusable negative is the PRE-FIX compatibility check
// (descriptor + version only). Under it these same envelopes are judged
// compatible, envelope() hands them back, and the entry points dereference
// missing fields - which is precisely the TypeError the auditor observed. The
// positive control below (a well-formed envelope still works) means a module
// that returned safe defaults for EVERYTHING could not pass either.
describe('CP-062 audit finding MF-05(b) - health entry points never throw for ORDINARY faithful envelopes', () => {
  const SYMBOL = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);

  const malformed: Array<{ name: string; value: unknown }> = [
    {
      name: 'extensible {descriptor, version} only',
      value: { descriptor: 'dtd.sams.embedding-health', version: 1 },
    },
    {
      name: 'frozen {descriptor, version} only',
      value: Object.freeze({ descriptor: 'dtd.sams.embedding-health', version: 1 }),
    },
    {
      name: 'frozen, superficially complete, wrong-typed state',
      value: Object.freeze({
        descriptor: 'dtd.sams.embedding-health',
        version: 1,
        state: 'not-an-object',
        episodeCounter: 0,
        toastAdapter: null,
      }),
    },
    { name: 'a primitive at the symbol', value: 42 },
    { name: 'null at the symbol', value: null },
  ];

  afterEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[SYMBOL];
    resetEmbeddingHealthForTests();
  });

  for (const { name, value } of malformed) {
    test(`every entry point stays total with ${name}`, () => {
      // Planted AFTER any validation - this is the (b) scenario exactly.
      (globalThis as unknown as Record<symbol, unknown>)[SYMBOL] = value;

      expect(() => getEmbeddingAvailability()).not.toThrow();
      expect(getEmbeddingAvailability()).toEqual({ available: true });

      expect(() => getSemanticUnavailableInfo()).not.toThrow();
      expect(getSemanticUnavailableInfo()).toBeUndefined();

      expect(() => enterUnavailable('terminal_device_loss')).not.toThrow();
      expect(enterUnavailable('terminal_device_loss')).toEqual({
        transition: 'unchanged', episodeEpoch: 0, toastClaimed: false,
      });

      expect(() => clearUnavailable(1, 1)).not.toThrow();
      expect(clearUnavailable(1, 1)).toBe(false);

      expect(() => registerToastAdapter(() => { /* no-op */ })).not.toThrow();
    });
  }

  test('positive control: a well-formed realm still transitions normally', () => {
    // Non-vacuity. Without this, a module that returned safe defaults for every
    // input would satisfy every case above while being completely broken.
    delete (globalThis as unknown as Record<symbol, unknown>)[SYMBOL];
    resetEmbeddingHealthForTests();

    const dispatched: FrozenToastPayload[] = [];
    registerToastAdapter(payload => { dispatched.push(payload); });

    const result = enterUnavailable('terminal_device_loss');
    expect(result.transition).toBe('entered');
    expect(result.toastClaimed).toBe(true);
    expect(dispatched.length).toBe(1);
    expect(dispatched[0]).toBe(FROZEN_TOAST_PAYLOADS['entered:replace_realm']);
    expect(getEmbeddingAvailability().available).toBe(false);
  });
});

// ─── CP-063 B3 — the third reason, in the live realm ────────────────────────

describe('CP-063 B3 - broker_unavailable in the real realm condition', () => {
  test('entered: reaches the search reader, and carries its episode key', () => {
    const result = enterUnavailable('broker_unavailable', 11, 2);
    expect(result.transition).toBe('entered');
    expect(result.toastClaimed).toBe(true);

    // The reader §7.2b says must receive it without a source edit.
    expect(getSemanticUnavailableInfo())
      .toEqual({ reason: 'broker_unavailable', scope: 'local_project' });

    // The key must be STORED, or the producer could never clear its own episode and the
    // condition would be permanent while its toast promised recovery. Before B3
    // this branch stored `null` for every reason that was not `ownership_stall`.
    const condition = getEmbeddingAvailability();
    expect(condition.available === false && condition.token).toBe(11);
    expect(condition.available === false && condition.generation).toBe(2);
  });

  test('repeat broker failures are unchanged and claim no second toast', () => {
    // The seam emits one event per failed caller call, so a blocked backfill produces one per
    // document. This is the rule that stops that becoming one toast per document.
    const toasts = captureToasts();
    expect(enterUnavailable('broker_unavailable', 11, 2).transition).toBe('entered');
    const repeat = enterUnavailable('broker_unavailable', 12, 2);
    expect(repeat.transition).toBe('unchanged');
    expect(repeat.toastClaimed).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toBe(FROZEN_TOAST_PAYLOADS['entered:broker_may_recover']);
    // The confusable negative: reusing CP-062's self-clearing class would have dispatched
    // THIS payload instead, and its text names an unsettled operation that does not exist.
    expect(toasts[0]).not.toBe(FROZEN_TOAST_PAYLOADS['entered:may_self_clear']);
  });

  test('recovery clears on the matching key, and a stale key clears nothing', () => {
    const toasts = captureToasts();
    enterUnavailable('broker_unavailable', 11, 2);
    expect(toasts).toEqual([FROZEN_TOAST_PAYLOADS['entered:broker_may_recover']]);
    // Stale first — a superseded producer must not clear a live episode. Asserting the
    // refusal BEFORE the success is what stops the success arm passing for any input.
    expect(clearUnavailable(10, 2)).toBe(false);
    expect(getSemanticUnavailableInfo()).not.toBeUndefined();
    expect(toasts).toHaveLength(1);

    expect(clearUnavailable(11, 2)).toBe(true);
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    expect(getSemanticUnavailableInfo()).toBeUndefined();
    expect(toasts).toEqual([
      FROZEN_TOAST_PAYLOADS['entered:broker_may_recover'],
      FROZEN_TOAST_PAYLOADS['cleared:broker_may_recover'],
    ]);
  });

  test('recovery follows entry entitlement, not delivery acknowledgment', () => {
    const entered = enterUnavailable('broker_unavailable', 11, 2);
    expect(entered.toastClaimed).toBe(true);

    // No adapter existed for entry. Registering one late replays no opening
    // toast, but a successful clear still closes the claimed statement.
    const toasts = captureToasts();
    expect(toasts).toEqual([]);
    expect(clearUnavailable(11, 2)).toBe(true);
    expect(toasts).toEqual([FROZEN_TOAST_PAYLOADS['cleared:broker_may_recover']]);
  });

  test('recovery requires both the recoverable class and an entry entitlement', () => {
    const permanentToasts = captureToasts();
    enterUnavailable('broker_composition_refused', 21, 4);
    expect(clearUnavailable(21, 4)).toBe(true);
    expect(permanentToasts).toEqual([FROZEN_TOAST_PAYLOADS['entered:replace_realm']]);

    resetEmbeddingHealthForTests();
    enterUnavailable('broker_unavailable', 31, 6);
    const envelope = realm[HEALTH_SYMBOL] as {
      state: { available: false; toastClaimed: boolean };
    };
    envelope.state.toastClaimed = false;
    const unclaimedToasts = captureToasts();
    expect(clearUnavailable(31, 6)).toBe(true);
    expect(unclaimedToasts).toEqual([]);
  });

  test('terminal still supersedes a live broker condition, and stays absorbing', () => {
    const toasts = captureToasts();
    enterUnavailable('broker_unavailable', 11, 2);
    const escalated = enterUnavailable('terminal_device_loss');
    expect(escalated.transition).toBe('escalated');
    expect(toasts[1]).toBe(FROZEN_TOAST_PAYLOADS['escalated:replace_realm']);

    // …and the reverse direction does NOT hold: a broker failure cannot displace terminal,
    // nor can a broker recovery clear it.
    expect(enterUnavailable('broker_unavailable', 13, 2).transition).toBe('unchanged');
    expect(clearUnavailable(13, 2)).toBe(false);
    const condition = getEmbeddingAvailability();
    expect(condition.available === false && condition.reason).toBe('terminal_device_loss');
  });

  test('REGRESSION - the two pre-B3 reasons behave exactly as before', () => {
    // The generalized guard and key-storage branches were rewritten; these are the arms that
    // catch the rewrite having moved existing behaviour rather than only extended it.
    enterUnavailable('ownership_stall', 7, 3);
    const stall = getEmbeddingAvailability();
    expect(stall.available === false && stall.reason).toBe('ownership_stall');
    expect(stall.available === false && stall.token).toBe(7);
    expect(clearUnavailable(7, 3)).toBe(true);

    enterUnavailable('terminal_device_loss', 9, 9);
    const terminal = getEmbeddingAvailability();
    // Terminal still refuses to carry a key, because it is never cleared.
    expect(terminal.available === false && terminal.token).toBeNull();
    expect(terminal.available === false && terminal.generation).toBeNull();
  });
});
