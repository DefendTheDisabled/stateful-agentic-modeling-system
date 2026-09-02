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
 * ## What must NOT appear here, and how that is enforced
 *
 * §9.1 item 20 asserts this module *"imports no CP-062 health singleton and produces no
 * mirror, toast, `semantic_unavailable` metadata, or operational-log write."* The strongest
 * available enforcement is that **this file imports nothing at all** except a type. There is
 * no I/O surface to misuse, no logger to reach for, and no singleton in scope. An
 * implementer who needs one has to add an import, which is exactly the edit item 20's static
 * half is looking for.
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

import type { FailureReason } from './protocol.js';

/**
 * Why the broker did not return vectors.
 *
 * §9.1 item 20 fixes the population: *"every non-`ok` outcome — including the new
 * `model_unavailable`, every other §4.6 reason, connection failure, and a refused profile."*
 * That is §4.6's seven wire reasons plus two conditions that never reach the wire because
 * they are decided client-side before or instead of a response.
 */
export type AvailabilityReason =
  | FailureReason
  /** Discovery or connect found nothing serving, or the peer could not be proven (§4.3). */
  | 'unreachable'
  /**
   * Health was reached and mutually proven, but the client refused to send text: a
   * `protocolVersion` or `execution_profile` mismatch, or a `state` other than `ready`
   * (§4.4, §9.1 item 3). Distinct from `profile_mismatch`, which is the *worker's* answer to
   * a request already sent.
   */
  | 'refused_profile';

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
