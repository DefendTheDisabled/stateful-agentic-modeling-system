/** CP-stm-106: coalesce recovery work; never hold a transaction over an await. */
export const RESUME_NO_PROGRESS_LIMIT = 5;
/** Terminally settled work can advance scheduling without producing a vector. Keep the reported count separate. */
export type EmbeddingDrainStepResult = number | { readonly embedded: number; readonly resolved: number };
export interface EmbeddingDrainSteps {
  eligibleWork(): number;
  state(): Promise<number>;
  /** CP-stm-108: the non-nomic families searches read (active, retained), after nomic's own drains. */
  families?(): Promise<EmbeddingDrainStepResult>;
  files(): Promise<number>;
  sessions(): Promise<number>;
  job(): Promise<number>;
  /** CP-stm-108: target fills, last: nothing reads a target until it switches, so every read family catches up first. */
  targets?(): Promise<EmbeddingDrainStepResult>;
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
      let progress = 0, resolved = 0;
      // Read families first (nomic's state, files and sessions, then the other spaces' active and retained families and
      // nomic's currency job), then target fills (CP-stm-108, owner decision after stream F's G-REHEARSE).
      for (const step of [steps.state, steps.files, steps.sessions, steps.families ?? none, steps.job, steps.targets ?? none]) {
        if (steps.signal.aborted) break;
        try {
          const out = await step();
          if (typeof out === 'number') progress += out;
          else { progress += out.embedded; resolved += out.resolved; }
        }
        catch (error) { if (!steps.signal.aborted) steps.onError?.(error); }
        // Disposal may have closed the DB while inference was outstanding; no count/read after it.
        if (steps.signal.aborted) break;
      }
      if (steps.signal.aborted) break;
      result.passes++; result.progress += progress;
      if (steps.available && !steps.available()) break; // the due pump owns the next attempt
      const madeProgress = progress > 0 || resolved > 0;
      noProgress = madeProgress ? 0 : noProgress + 1;
      if (noProgress >= RESUME_NO_PROGRESS_LIMIT) { result.parked = steps.eligibleWork(); steps.onParked?.(result.parked); break; }
      if (!madeProgress) await (steps.backoff ?? (() => new Promise<void>(resolve => setTimeout(resolve, 250))))();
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
