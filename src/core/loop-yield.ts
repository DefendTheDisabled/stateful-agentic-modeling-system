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
