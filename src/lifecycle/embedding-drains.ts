/** CP-stm-106: coalesce recovery work; never hold a transaction over an await. */
export interface EmbeddingDrainSteps {
  eligibleWork(): number;
  state(): Promise<number>;
  files(): Promise<number>;
  sessions(): Promise<number>;
  job(): Promise<number>;
  signal: AbortSignal;
  /** Existing callers choose their own lock/backoff cadence. */
  backoff?: () => Promise<void>;
  onParked?: (remaining: number) => void;
}
export interface EmbeddingDrainResult { progress: number; passes: number; parked: number; interrupted: boolean }
export function createEmbeddingDrainResumer(steps: EmbeddingDrainSteps): {
  resume(): Promise<EmbeddingDrainResult>; whenIdle(): Promise<void>;
} {
  let current: Promise<EmbeddingDrainResult> | null = null;
  async function run(): Promise<EmbeddingDrainResult> {
    const result: EmbeddingDrainResult = { progress: 0, passes: 0, parked: 0, interrupted: false };
    let noProgress = 0;
    while (!steps.signal.aborted && steps.eligibleWork() > 0) {
      let progress = 0;
      for (const step of [steps.state, steps.files, steps.sessions, steps.job]) {
        if (steps.signal.aborted) break;
        progress += await step();
        // Disposal may have closed the DB while inference was outstanding; no count/read after it.
        if (steps.signal.aborted) break;
      }
      if (steps.signal.aborted) break;
      result.passes++; result.progress += progress;
      noProgress = progress > 0 ? 0 : noProgress + 1;
      if (noProgress >= 5) { result.parked = steps.eligibleWork(); steps.onParked?.(result.parked); break; }
      if (progress === 0) await (steps.backoff ?? (() => new Promise<void>(resolve => setTimeout(resolve, 250))))();
      else await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    result.interrupted = steps.signal.aborted;
    return result;
  }
  return {
    resume() {
      if (current) return current;
      const active = run().finally(() => { if (current === active) current = null; });
      current = active; return active;
    },
    async whenIdle() { if (current) await current; },
  };
}
