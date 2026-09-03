/**
 * CP-063 Stage A — injected {@link ElectionLiveness} stubs for §4.11.5's under-lock re-probe.
 *
 * Authored: Partner-Opus 2026-09-02T21:39-05:00 (CP-063 Rev 38/39, Stage-A pass 15).
 *
 * ## Why these live in ONE module rather than being hand-rolled per file
 *
 * {@link refusingLiveness} is not scaffolding — it is a **load-bearing assertion**, and it is
 * asserted at ten call sites across two files. §4.11.5's liveness re-probe is deliberately
 * skipped when a caller hands in its own lease (`ElectionRequest.heldLock`), because such a
 * caller is inside §4.11.3, whose steps 1-2 have *already* established liveness destructively.
 * That skip is a real property with a real failure mode — re-probing there can read a
 * just-terminated tree as transiently `alive` and return `lost_race`, starting **no successor**
 * where §4.11.3 step 4 requires exactly one.
 *
 * A stub that throws is the strongest available statement of that property: not an assertion
 * about a call count, but that the code path **cannot reach** the dependency at all. It is the
 * idiom §25.3 established for `waitForIdle`'s connection-state Proxy, applied to a dependency
 * rather than to an observable.
 *
 * Hand-rolling it per site would let one copy be quietly written as a non-throwing stub during
 * an unrelated edit, and nothing would fail — the arms would stay green while the property they
 * encode evaporated. One definition makes that a single, greppable place.
 */

import type { ElectionLiveness, LivenessVerdict } from '../../src/embedding/broker/election.js';

/**
 * Liveness that answers **`dead`** — for arms where no supervisor process ever exists.
 *
 * Honest rather than convenient: these arms run against a runtime directory whose supervisors
 * are stubs (`spawn` pushes a string), so there is genuinely nothing alive to find. The real
 * three-valued composition is exercised separately by `createElectionLiveness` in
 * `embedding-broker-election.test.ts`, against injected tree and probe instruments, and end to
 * end against real processes in `embedding-broker-end-to-end.test.ts`.
 */
export function deadLiveness(detail = 'fixture: no supervisor exists'): ElectionLiveness {
  return {
    async recordedSupervisor(): Promise<LivenessVerdict> {
      return { liveness: 'dead', detail };
    },
  };
}

/**
 * Liveness that **throws if consulted at all** — the handed-lease assertion.
 *
 * Supply this wherever `elect` is reached through `ElectionRequest.heldLock`. If a future
 * change makes `elect` consult liveness on that path, every one of those arms fails loudly and
 * names this function, rather than degrading into an intermittent "no successor was started"
 * that would read as a custody or timing defect.
 */
export function refusingLiveness(): ElectionLiveness {
  return {
    async recordedSupervisor(): Promise<LivenessVerdict> {
      throw new Error(
        'refusingLiveness: elect consulted the liveness re-probe on the HANDED-LEASE path. '
        + '§4.11.3 steps 1-2 already established liveness destructively before step 4; '
        + 're-probing a just-terminated tree can read transiently `alive` and start no successor.',
      );
    },
  };
}
