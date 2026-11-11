/** CP-stm-125 C: one turn of the event loop between units of long synchronous search work.
 *
 * SAMS's tools run on the plugin process's event loop, so a long synchronous stretch delays every other tool in that
 * process and any reply it is waiting for (a cross-project OWL search ran 7.4 s in one stretch; evidence/cp120/
 * xproj-latency). A zero-delay timer, not setImmediate: in Bun an immediate runs before the loop polls I/O, so pending
 * reads would still wait (the same finding as CP-stm-108's reply-before-timeout fix). Each turn costs about 2 ms on this
 * host's timer resolution, so callers turn only after LOOP_YIELD.sliceMs of work, which bounds the added time near 4%.
 * A caller yields only where it holds no read snapshot or transaction: other work may run in the turn.
 */
/** sliceMs: work a caller does between turns (ms). Mutable for tests, which set 0 to turn at every boundary. */
export const LOOP_YIELD = { sliceMs: 50 };

/** Resolves after one pass of the event loop, timers and I/O included. */
export function yieldToLoop(): Promise<void> {
  return new Promise<void>(resolve => { setTimeout(resolve, 0); });
}

/** CP-stm-125 C and D: the turn a call over several targets (projects) takes at the boundary between two targets' passes,
 * awaited there and never inside a pass (each pass holds a read snapshot). It turns only when the call has at least two
 * targets, LOOP_YIELD.sliceMs of its work has run since its last turn (or since this was made), and no connection the
 * call reads has a transaction open, so no other work runs inside this call's or a caller's transaction. `turn` is the
 * caller's own yieldToLoop, passed in so a test observes every turn at the caller's import. */
export function turnBetweenTargets(targets: number, connections: () => Iterable<{ readonly inTransaction: boolean }>,
  turn: () => Promise<void>): () => Promise<void> {
  let sliceStart = performance.now();
  return async () => {
    if (targets < 2 || performance.now() - sliceStart < LOOP_YIELD.sliceMs) return;
    for (const db of connections()) if (db.inTransaction) return;
    await turn();
    sliceStart = performance.now();
  };
}
