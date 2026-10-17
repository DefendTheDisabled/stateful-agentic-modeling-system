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
  /**
   * End the current slice and sleep `ms` (a back-off after a deferred write, audit S2), then
   * start the next slice and check the abort signal. Never call it with a transaction open.
   */
  backoff(ms: number): Promise<void>;
  /**
   * Before an await that frees the thread (an embedding call, a mutex wait): close the current
   * slice's work into the stats, so the awaited time is neither counted as work nor rested for
   * (GPT audit: it was charged twice). Call `resume()` after the await.
   */
  pause(): void;
  /** After such an await: start a fresh slice, then check the abort signal. */
  resume(): void;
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
  let paused = false;

  const closeSlice = (): number => {
    if (paused) {
      // Already closed by pause(): the time since is an await, not work.
      paused = false;
      return 0;
    }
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
    pause() {
      if (!paused) {
        closeSlice();
        paused = true;
      }
    },
    resume() {
      paused = false;
      sliceStart = now();
      throwIfAborted();
    },
    async backoff(ms: number) {
      closeSlice();
      const restStart = now();
      await sleep(Math.max(1, Math.ceil(ms)));
      stats.restMs += Math.max(0, now() - restStart);
      sliceStart = now();
      throwIfAborted();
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

/**
 * CP-stm-086 audit S2 — back-off for writes deferred on a busy write lock. Waits grow from
 * `initialMs` to `maxMs` (doubling); after `maxTotalMs` of waiting the caller gives up and the
 * next trigger (start, maintenance) tries again. Waiting is a sleep, never a blocked thread.
 */
export interface BusyBackoff {
  readonly deferrals: number;
  readonly waitedMs: number;
  readonly gaveUp: boolean;
  /** Sleep before a retry. False when the total wait is spent (give up). */
  wait(): Promise<boolean>;
  /** A write succeeded: the next deferral starts from `initialMs` again. */
  succeeded(): void;
}

export const BUSY_BACKOFF_INITIAL_MS = 100;
export const BUSY_BACKOFF_MAX_MS = 5_000;
export const BUSY_BACKOFF_MAX_TOTAL_MS = 120_000;

export function createBusyBackoff(
  slicer: SliceController,
  options: { initialMs?: number; maxMs?: number; maxTotalMs?: number } = {},
): BusyBackoff {
  const initialMs = options.initialMs ?? BUSY_BACKOFF_INITIAL_MS;
  const maxMs = options.maxMs ?? BUSY_BACKOFF_MAX_MS;
  const maxTotalMs = options.maxTotalMs ?? BUSY_BACKOFF_MAX_TOTAL_MS;
  let delay = initialMs;
  const state = { deferrals: 0, waitedMs: 0, gaveUp: false };
  return {
    get deferrals() { return state.deferrals; },
    get waitedMs() { return state.waitedMs; },
    get gaveUp() { return state.gaveUp; },
    async wait() {
      state.deferrals++;
      if (state.waitedMs >= maxTotalMs) {
        state.gaveUp = true;
        return false;
      }
      const ms = Math.min(delay, Math.max(1, maxTotalMs - state.waitedMs));
      await slicer.backoff(ms);
      state.waitedMs += ms;
      delay = Math.min(delay * 2, maxMs);
      return true;
    },
    succeeded() { delay = initialMs; },
  };
}