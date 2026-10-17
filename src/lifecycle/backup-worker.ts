/**
 * CP-stm-086 D8 - backup Worker entry (Bun global `Worker`).
 *
 * Receives one `BackupJobInput` message, runs the job off the main thread, posts one
 * `BackupJobResult` and exits. The launcher (`backup-launcher.ts`) settles the job once, on
 * the first of: this result, an `error` event, or `close` - a `close` without a result is a
 * failure (Bun's global Worker reports termination with `close`, not `exit`; GPT recheck A2).
 */

import { runBackupJob, type BackupJobInput, type BackupJobResult } from './backup-job.js';
import type { BackupStep } from './backup.js';

interface WorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent) => {
  scope.onmessage = null; // one job per Worker
  const input = event.data as BackupJobInput;
  const exitAfter: BackupStep | null =
    process.env.SAMS_TEST_PROCESS === '1' ? input.testExitAfterStep ?? null : null;
  const onStep = exitAfter
    ? (step: BackupStep) => { if (step === exitAfter) process.exit(86); } // models a kill: no cleanup, no result
    : undefined;

  runBackupJob(input, { onStep }).then(
    (result: BackupJobResult) => {
      scope.postMessage(result);
      process.exit(0);
    },
    (err: unknown) => {
      const failure: BackupJobResult = {
        jobId: input?.jobId ?? 'unknown',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      scope.postMessage(failure);
      process.exit(0);
    },
  );
};
