/**
 * CP-063 Stage A — the broker-private typed availability seam.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A pass 3).
 * Frozen by: §3.3, §3.4, §4.1 (the live availability bridge row), §4.6 (the reason
 * vocabulary), §9.1 item 20.
 *
 * ## This module is deliberately, almost aggressively small
 *
 * §7.2a: *"**Stage-A broker-private typed-event seam only.** Every non-`ok` outcome emits one
 * typed update and success emits none. It imports no CP-062 health singleton and writes no
 * persistent/realm-local mirror, toast, `semantic_unavailable` metadata, or operational
 * log."*
 *
 * The restraint is the design, and Rev 28's own diagnosis says why the alternative was
 * rejected: a persistent mirror at Stage A would be *"a write-only store with no consumer:
 * exactly the shape that passes CI and fails in production."* There is no production
 * consumer until Stage-B B3, so the property worth proving now is the **contract** — one
 * event per non-`ok` outcome, none on success — and B3 proves the propagation where a
 * consumer exists to observe it. Testing a store against itself would prove neither.
 *
 * ## What must NOT appear here — and what Stage B DELIBERATELY changes
 *
 * §9.1 item 20 asserted this module *"imports no CP-062 health singleton and produces no
 * mirror, toast, `semantic_unavailable` metadata, or operational-log write."* At Stage A the
 * strongest available enforcement was that **this file imported nothing at all** except a
 * type: no I/O surface to misuse, no logger to reach for, no singleton in scope.
 *
 * **CP-063 Rev 43 §7.2b retires exactly that clause for Stage B**, and it is the whole
 * purpose of B3. This file's authorized Stage-B row reads: *"Bridge the complete
 * broker-private reason vocabulary into B3's one live realm condition without coercing a
 * reason or acquiring another model guard."* "B3's one live realm condition" **is** CP-062's
 * health singleton, so the bridge below imports `core/embedding-health.js` on purpose. The
 * Stage-A static assertion is updated to Stage B's property rather than silently deleted, and
 * the surviving prohibitions are unchanged and still enforced:
 *
 * - **No model-realm guard.** §9.1 item 21 and §6 item 7 (*"The façade acquires no second
 *   model-realm guard"*) forbid `write/embedding-process-guard.ts` and its realm-guard
 *   factory — named here only by description, because the static check measures the symbol's
 *   MENTION rather than its use, so quoting it in prose would fail the very property this
 *   comment claims. `core/embedding-health.ts` is neither: the worker
 *   reaches it through the standalone `validateEmbeddingHealthSingleton()`, which §4.8a
 *   explicitly places *outside* the guard allowlist. Its whole added static closure is
 *   `types.ts` → `errors.ts` and `embedding-operational-log.ts` → `constants.ts`,
 *   `core/debug.ts`, plus `node:` builtins — no `write/embedding.ts`, no `worker.ts`, no
 *   Transformers, no ORT, and no mention of the guard factory. Item 21's client-path arm
 *   therefore still holds, and it is asserted, not assumed.
 * - **No content.** The seam's vocabulary is still a closed union, so nothing below can
 *   smuggle text, an identifier, or a raw error into the realm condition or the log.
 *
 * §4.6 additionally states that *"Stage-A `availability.ts` itself writes no operational
 * log"* — so `model_unavailable` and its siblings exist here for the typed event and for
 * diagnosis, and are *"never surfaced as text to an agent."*
 *
 * ## Content-free by construction (§4.1, §13.1a (J), §9.1 item 10)
 *
 * An update carries a closed-vocabulary reason and nothing else. No text, token IDs,
 * tensors, vectors, raw errors, `T`, nonces, proofs, PIDs, paths, or database identity
 * crosses this seam. The reason vocabulary is a fixed union rather than a string, so a
 * caller *cannot* smuggle a detail through it without a type error.
 */

import { clearUnavailable, enterUnavailable, type EnterUnavailableResult, type UnavailableDetail } from '../../core/embedding-health.js';
import type { EmbeddingBrokerReason, EmbeddingUnavailableReason } from '../../types.js';

import type { FailureReason } from './protocol.js';

/**
 * Why the broker did not return vectors.
 *
 * §9.1 item 20 fixes the population of completed broker outcomes: *"every non-`ok` outcome — including the new
 * `model_unavailable`, every other §4.6 reason, connection failure, and a refused profile."*
 * That is §4.6's seven wire reasons plus four conditions that never reach the wire because
 * they are decided client-side before or instead of a response.
 */
export type AvailabilityReason =
  | Exclude<FailureReason, 'input_refused'>
  /** Discovery or connect found nothing serving, or the peer could not be proven (§4.3). */
  | 'unreachable'
  /**
   * Health was reached and mutually proven, but the client refused to send text: a
   * `protocolVersion` or `execution_profile` mismatch, or a `state` other than `ready`
   * (§4.4, §9.1 item 3). Distinct from `profile_mismatch`, which is the *worker's* answer to
   * a request already sent.
   */
  | 'refused_profile'
  | 'broker_absent_join_only'
  | 'broker_join_only_invalid';

// Passing an AvailabilityReason as `UnavailableDetail.brokerReason` below makes
// this relationship a compile-time boundary: a new protocol/private reason
// cannot reach the operational record until the shared closed union admits it.
const asEmbeddingBrokerReason = (reason: AvailabilityReason): EmbeddingBrokerReason => reason;

export interface AvailabilityUpdate {
  readonly reason: AvailabilityReason;
}

export type AvailabilityListener = (update: AvailabilityUpdate) => void;

/**
 * The seam itself.
 *
 * A listener that throws must not become the caller's failure: this seam sits on the path
 * that is *already* reporting unavailability, and an exception here would convert a
 * degraded-but-handled outcome into an unhandled one — turning the reporter into a second
 * fault. Listener exceptions are therefore swallowed, and that is a deliberate asymmetry
 * rather than defensive habit.
 */
export class AvailabilitySeam {
  private readonly listeners = new Set<AvailabilityListener>();

  subscribe(listener: AvailabilityListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Emit exactly one update. Callers must not call this on a successful embedding. */
  emit(reason: AvailabilityReason): void {
    for (const listener of this.listeners) {
      try { listener({ reason }); } catch { /* see the class note: never a second fault */ }
    }
  }
}

/* ------------------------------------------------------------------------- */
/* CP-063 B3 — the bridge into CP-062's live realm condition                   */
/* ------------------------------------------------------------------------- */

/**
 * The host-realm reason every broker outcome maps to, and **why it is one value**.
 *
 * §13.5.1 requires *"B3's deliberate mapping of the complete broker reason vocabulary"*, and
 * §6 item 7 requires that *"an unrelated broker reason is never coerced into CP-062's
 * `terminal_device_loss | ownership_stall`"*. Both are satisfied by mapping all members
 * of {@link AvailabilityReason} onto the ordinary broker-call condition
 * `broker_unavailable`. The mapping is deliberate rather than lazy: CP-062's own rule for
 * splitting reasons is that *"the only statement that varies with reason is what ENDS the
 * condition"*. An ordinary composed-broker failure ends with a later successful embed, with
 * no user action and no process replacement. A provider whose composition was refused uses
 * the mirror's distinct `broker_cannot_start` host reason instead (CP-stm-092 P7; formerly
 * `broker_composition_refused`), because that provider has no success path in this process.
 *
 * The distinctions the broker vocabulary does carry are not discarded; the mirror retains the
 * precise reason in the content-free operational record as `broker_reason`, while §4.6 still
 * forbids surfacing it *"as text to an agent"*.
 *
 * **The exhaustive `switch` is the point, not decoration.** §7.2b requires that a new reason
 * *"cannot silently fall through"*; here the `never` binding makes a ninth broker reason a
 * compile error at this exact line rather than a silent inheritance of some default.
 */
export function brokerRealmReason(reason: AvailabilityReason): EmbeddingUnavailableReason {
  switch (reason) {
    // §4.6's seven wire reasons.
    case 'unavailable':
    case 'profile_mismatch':
    case 'invalid_request':
    case 'queue_full':
    case 'timeout':
    case 'worker_failed':
    case 'model_unavailable':
    // Decided client-side; none extends the wire vocabulary.
    case 'unreachable':
    case 'refused_profile':
    case 'broker_absent_join_only':
    case 'broker_join_only_invalid':
      return 'broker_unavailable';
    default: {
      const exhaustive: never = reason;
      void exhaustive;
      return 'broker_unavailable';
    }
  }
}

/**
 * The two realm writes this bridge performs, injectable so a test can drive ordering and
 * identity deterministically. {@link CORE_REALM_HOOKS} is the real binding.
 */
export interface RealmAvailabilityHooks {
  enterUnavailable(
    reason: EmbeddingUnavailableReason,
    token: number,
    generation: number,
    detail?: UnavailableDetail,
  ): EnterUnavailableResult;
  clearUnavailable(token: number, generation: number): boolean;
  /** CP-stm-108 C10a: a settled real vector, episode or not (an additional space's `starting` -> `ready`). Nomic's hooks omit it. */
  produced?(): void;
}

/** The real CP-062 realm condition. */
export const CORE_REALM_HOOKS: RealmAvailabilityHooks = {
  enterUnavailable: (reason, token, generation, detail) => {
    return enterUnavailable(reason, token, generation, detail);
  },
  clearUnavailable: (token, generation) => clearUnavailable(token, generation),
};

/**
 * The host reasons a mirror may enter. `broker_unavailable` is the composed broker's outage;
 * `broker_cannot_start` (CP-stm-092 P7) is the factory's refused composition, which has no
 * success path in this process; `broker_composition_refused` remains accepted for callers that
 * construct a mirror directly, though the factory no longer enters it.
 */
export type BrokerRealmMirrorReason = 'broker_unavailable' | 'broker_composition_refused' | 'broker_cannot_start';

/** Distinguishes episodes owned by different mirrors, so neither clears the other's. */
let nextMirrorGeneration = 1;

/**
 * Mirrors the broker's availability into the host realm — B3's actual propagation.
 *
 * ## Exactly once per outage, and cleared by recovery
 *
 * The seam emits one event per caller-visible failed call, so a blocked backfill emits one
 * per document. This mirror therefore holds an **episode**: the first failure enters the realm
 * condition, subsequent failures are absorbed, and the first success clears it. Two mechanisms
 * enforce that rather than one, deliberately — `enterUnavailable`'s own repeat guard refuses a
 * second entry while a non-terminal condition is live, and the `episode` field below stops
 * this mirror from re-entering. A mirror records an episode only when the realm
 * accepts its entry, and retains it until its matching clear succeeds.
 *
 * ## Why the clear is keyed
 *
 * `clearUnavailable(token, generation)` matches the recorded episode key, so a success cannot
 * clear a *newer* episode than the one it belongs to, and a second mirror cannot clear this
 * one's. The generation coordinate is per-mirror-instance; the token is the episode ordinal.
 *
 * ## What this deliberately does NOT do
 *
 * It never clears `terminal_device_loss` — `clearUnavailable` refuses terminal, and that
 * refusal is CP-062's, not restated here. And a broker success is **not** evidence that a
 * CP-062 in-realm stall has settled, so a success whose clear is refused leaves the condition
 * exactly as it was and keeps this mirror's episode for a later successful clear attempt.
 */
export class BrokerRealmMirror {
  private readonly hooks: RealmAvailabilityHooks;
  private readonly realmReason: BrokerRealmMirrorReason;
  private readonly generation: number;
  private episode: number | null = null;
  private nextEpisode = 1;
  private readonly unsubscribe: () => void;

  constructor(
    seam: AvailabilitySeam,
    hooks: RealmAvailabilityHooks = CORE_REALM_HOOKS,
    realmReason: BrokerRealmMirrorReason = 'broker_unavailable',
  ) {
    this.hooks = hooks;
    this.realmReason = realmReason;
    this.generation = nextMirrorGeneration++;
    this.unsubscribe = seam.subscribe((update) => { this.onFailure(update.reason); });
  }

  /** The seam's failure path. Absorbed after the first, until a success clears the episode. */
  private onFailure(reason: AvailabilityReason): void {
    if (this.episode !== null) return;
    const token = this.nextEpisode++;
    const entered = this.hooks.enterUnavailable(this.realmReason, token, this.generation, {
      brokerReason: asEmbeddingBrokerReason(reason),
    });
    if (entered.transition === 'entered' || entered.transition === 'escalated') {
      this.episode = token;
    }
  }

  /** CP-stm-106: a fresh window joins an existing incident through THIS
   * mirror's episode token, so its ordinary successful vector can clear it. */
  registerRecoveryIncident(): void { this.onFailure('unavailable'); }

  /**
   * Recovery. Called by the façade on a settled successful embedding (§13.5.1: *"recovery
   * clears present impact"*). The realm clearer owns the recovery notice for a
   * `broker_may_recover` condition; this mirror only presents the keyed evidence.
   */
  recordSuccess(): void {
    this.hooks.produced?.();
    const token = this.episode;
    if (token === null) return;
    if (this.hooks.clearUnavailable(token, this.generation)) this.episode = null;
  }

  /** Test/teardown seam: stop mirroring without disturbing the realm condition. */
  detach(): void {
    this.unsubscribe();
  }
}
