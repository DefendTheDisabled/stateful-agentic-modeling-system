/**
 * CP-stm-086 D6 — background work on the plugin's thread, in slices.
 *
 * Session-index background work (batch catch-up, pending-drain writes) runs on OpenCode's
 * single JavaScript thread. A slice works for at most about `budgetMs` (20 ms), then yields
 * with `setTimeout(d)` where `d` is at least the time the slice just worked, so the work takes
 * at most about half the thread. `setTimeout` is the yield that lets timers and I/O run
 * (CP-stm-086 E16: microtask awaits do not yield; `setImmediate` starves timers; a
 * work-conserving `setTimeout(0)` holds the thread about 85% of the time).
 *
 * Callers own the rule that makes a yield safe: nothing is held across it — no open
 * transaction, no live statement iterator. Reads are materialized before the slice ends.
 *
 * After every yield the slice checks its abort signal and throws `SliceAbortedError`, so a
 * disposed plugin's run unwinds at its next slice with nothing open.
 */

export const BACKGROUND_SLICE_BUDGET_MS = 20;

/** Slices longer than this are counted in the run summary (CP-stm-086 D12 step 6). */
export const BACKGROUND_SLICE_REPORT_MS = 50;

export class SliceAbortedError extends Error {
  constructor() {
    super('background run aborted');
    this.name = 'SliceAbortedError';
  }
}

export interface SliceStats {
  /** Completed slices (each ended by a yield or by finish()). */
  slices: number;
  /** Longest slice, ms. */
  longestSliceMs: number;
  /** Slices longer than BACKGROUND_SLICE_REPORT_MS. */
  slicesOver50Ms: number;
  /** Total time spent working, ms. */
  workMs: number;
  /** Total time spent resting in yields, ms (measured, not requested). */
  restMs: number;
}

export interface SliceController {
  readonly signal: AbortSignal | undefined;
  /** True once the current slice has worked its budget. Cheap; call between units of work. */
  shouldYield(): boolean;
  /**
   * End the current slice, rest at least as long as it worked, start the next one, then check
   * the abort signal (throws SliceAbortedError). Never call it with a transaction open.
   */
  yield(): Promise<void>;
  /** Yield only when the budget is spent. */
  maybeYield(): Promise<void>;
  /** Throw SliceAbortedError if the run was aborted. */
  throwIfAborted(): void;
  /** Close the current slice into the stats (end of run). */
  finish(): SliceStats;
  readonly stats: SliceStats;
}

export interface SliceControllerOptions {
  budgetMs?: number;
  signal?: AbortSignal;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function createSliceController(options: SliceControllerOptions = {}): SliceController {
  const budgetMs = options.budgetMs ?? BACKGROUND_SLICE_BUDGET_MS;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const signal = options.signal;
  const stats: SliceStats = { slices: 0, longestSliceMs: 0, slicesOver50Ms: 0, workMs: 0, restMs: 0 };
  let sliceStart = now();
  let finished = false;

  const closeSlice = (): number => {
    const worked = Math.max(0, now() - sliceStart);
    stats.slices += 1;
    stats.workMs += worked;
    if (worked > stats.longestSliceMs) stats.longestSliceMs = worked;
    if (worked > BACKGROUND_SLICE_REPORT_MS) stats.slicesOver50Ms += 1;
    return worked;
  };

  const throwIfAborted = (): void => {
    if (signal?.aborted) throw new SliceAbortedError();
  };

  const controller: SliceController = {
    signal,
    stats,
    shouldYield: () => now() - sliceStart >= budgetMs,
    async yield() {
      const worked = closeSlice();
      // Rest at least as long as the slice worked: at most ~50% of the thread.
      const restStart = now();
      await sleep(Math.max(1, Math.ceil(worked)));
      stats.restMs += Math.max(0, now() - restStart);
      sliceStart = now();
      throwIfAborted();
    },
    async maybeYield() {
      if (controller.shouldYield()) await controller.yield();
      else throwIfAborted();
    },
    throwIfAborted,
    finish() {
      if (!finished) {
        finished = true;
        closeSlice();
      }
      return stats;
    },
  };
  return controller;
}
