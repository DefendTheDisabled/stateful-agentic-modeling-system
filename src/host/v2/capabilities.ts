import type { Database } from 'bun:sqlite';
import type { SamsConfig } from '../../plugin/config.js';
import type { SessionIndexRunner } from '../../session/session-index-run.js';
import type { SessionPipelineState } from '../../plugin/liveness.js';
import { createLivenessState } from '../../plugin/liveness.js';
import type { Activation, OwnedRun } from './activation.js';
import type { ClaimTable, ClaimTracker } from './settlement.js';
import { embeddingClaimLease } from './settlement.js';

export interface SamsHostCapabilities {
  sessionRuntime?: (input: { db: Database; dbPath: string; projectPath: string }) => {
    db: Database | null; path: string | null; projectId: string | null;
    pipeline: SessionPipelineState; runner: SessionIndexRunner; unavailable?: string;
  };
  installTemplates?: () => void;
  readiness?: { publish(root: string, route: 'admission' | 'authority'): void; release(root: string): void };
  configureDebug?: (config: SamsConfig) => void;
  owner?: string;
  abort?: AbortController;
  run?: OwnedRun;
  schedule?: Activation['schedule'];
  liveClaims?: (dbPath: string, table: ClaimTable) => readonly number[];
  claim?: ClaimTracker;
  claimLease?: (dbPath: string, table: ClaimTable) => string;
  releaseTargetCache?: () => void;
  backupLifetime?: { run: OwnedRun; waitForClose: true };
}

/** P1 has no native session readers/indexer. Never run the v1 discovery or tripwire. */
export function capabilities(activation: Activation, configureDebug: (config: SamsConfig) => void): SamsHostCapabilities {
  return {
    owner: activation.owner, abort: activation.abort, run: activation.run, schedule: activation.schedule.bind(activation), configureDebug,
    sessionRuntime: () => ({
      db: null, path: null, projectId: null,
      // This internal legacy DTO is not exposed as v2 source health. P3 adds native status.
      pipeline: createLivenessState(),
      runner: { start: () => 'skipped_no_session_db', whenIdle: () => Promise.resolve() },
      unavailable: 'SAMS v2 session source is not installed in P1; P3/P4 and P7 pending',
    }),
    installTemplates: () => {}, // Native registrations arrive in P5; never run the v1 installer.
    readiness: {
      publish: (_root, route) => activation.publishReady(route),
      release: () => { activation.ready = false; },
    },
    liveClaims: (path, table) => activation.registry.liveClaims(path, table),
    claim: (path, table, rows) => activation.registry.claim(activation.owner, path, table, rows),
    claimLease: embeddingClaimLease,
    backupLifetime: { run: activation.run, waitForClose: true },
  };
}
