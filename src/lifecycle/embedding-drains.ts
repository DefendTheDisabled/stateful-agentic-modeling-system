/** CP-stm-106: coalesce recovery work; never hold a transaction over an await. */
export const RESUME_NO_PROGRESS_LIMIT = 5;
export interface EmbeddingDrainSteps {
  eligibleWork(): number;
  state(): Promise<number>;
  /** CP-stm-108: every non-nomic family (state, then files, then sessions), after nomic's state step. */
  families?(): Promise<number>;
  files(): Promise<number>;
  sessions(): Promise<number>;
  job(): Promise<number>;
  signal: AbortSignal;
  /** One pass can initiate recovery while unavailable; only healthy work keeps looping. */
  available?: () => boolean;
  /** Existing callers choose their own lock/backoff cadence. */
  backoff?: () => Promise<void>;
  onParked?: (remaining: number) => void;
  onRevisit?: () => void;
  onError?: (error: unknown) => void;
  yieldTurn?: () => Promise<void>;
}
const none = async () => 0;
export interface EmbeddingDrainResult { progress: number; passes: number; parked: number; interrupted: boolean }
export function createEmbeddingDrainResumer(steps: EmbeddingDrainSteps): {
  resume(): Promise<EmbeddingDrainResult>; whenIdle(): Promise<void>;
} {
  let current: Promise<EmbeddingDrainResult> | null = null;
  async function run(): Promise<EmbeddingDrainResult> {
    const result: EmbeddingDrainResult = { progress: 0, passes: 0, parked: 0, interrupted: false };
    let noProgress = 0;
    if (!steps.signal.aborted) steps.onRevisit?.();
    while (!steps.signal.aborted && steps.eligibleWork() > 0) {
      let progress = 0;
      for (const step of [steps.state, steps.families ?? none, steps.files, steps.sessions, steps.job]) {
        if (steps.signal.aborted) break;
        try { progress += await step(); }
        catch (error) { if (!steps.signal.aborted) steps.onError?.(error); }
        // Disposal may have closed the DB while inference was outstanding; no count/read after it.
        if (steps.signal.aborted) break;
      }
      if (steps.signal.aborted) break;
      result.passes++; result.progress += progress;
      if (steps.available && !steps.available()) break; // the due pump owns the next attempt
      noProgress = progress > 0 ? 0 : noProgress + 1;
      if (noProgress >= RESUME_NO_PROGRESS_LIMIT) { result.parked = steps.eligibleWork(); steps.onParked?.(result.parked); break; }
      if (progress === 0) await (steps.backoff ?? (() => new Promise<void>(resolve => setTimeout(resolve, 250))))();
      else await (steps.yieldTurn ?? (() => new Promise<void>(resolve => setTimeout(resolve, 50))))();
    }
    result.interrupted = steps.signal.aborted;
    return result;
  }
  return {
    resume() {
      if (current) return current;
      // Defer entry until `current` is assigned: a synchronous onRevisit callback can coalesce too.
      const active = Promise.resolve().then(run).finally(() => { if (current === active) current = null; });
      current = active; return active;
    },
    async whenIdle() { if (current) await current; },
  };
}
