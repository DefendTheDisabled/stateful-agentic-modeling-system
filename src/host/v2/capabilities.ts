import type { Database } from 'bun:sqlite';
import type { SamsConfig } from '../../plugin/config.js';
import type { SessionIndexRunner } from '../../session/session-index-contract.js';
import type { SessionPipelineState } from '../../plugin/liveness.js';
import { createLivenessState } from '../../plugin/liveness.js';
import type { Activation, OwnedRun } from './activation.js';
import type { ClaimTable, ClaimTracker } from './settlement.js';
import { embeddingClaimLease } from './settlement.js';
import { createOwlCorpusCache, bindOwlCorpusCache, releaseOwlCorpusCache } from '../../read/search-owl-corpus.js';
import { createPageMemoCache, bindPageMemoCache, releasePageMemoCache } from '../../read/search-page-memo.js';
import type { FileWatchFactory } from '../../files/watcher.js';
import type { SourceLocation } from '../../lifecycle/backup.js';
import type { DirBinding } from '../../core/bound-fs.js';
import { watchProjectFiles } from './file-watcher.js';
import { bindSearchReader, type SearchReaderBinding } from './search-reader.js';

export interface SamsHostCapabilities {
  resolvedConfig?: SamsConfig;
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
  watchFiles?: FileWatchFactory;
  liveClaims?: (dbPath: string, table: ClaimTable) => readonly number[];
  claim?: ClaimTracker;
  claimLease?: (dbPath: string, table: ClaimTable) => string;
  releaseTargetCache?: () => void;
  backupLifetime?: { run: OwnedRun; waitForClose: true };
  bindSearchCaches?: (db: Database) => void;
  searchReader?: SearchReaderBinding;
  teardownCheckpointNoWait?: true;
  /** No model-free GPU measurement or recovery bookkeeping has a function on the contained v2 lane. */
  modelWork?: boolean;
  /**
   * Release item D, round 10 (review R9-01): the project's `.state` folder and database as the host admitted them
   * (server.ts). initializePlugin opens its connections only on that database (or, when there was none, only in that
   * folder), and refuses before any pragma or write otherwise. Round 12 (review R11-03): `folder` is the `.state` folder
   * itself as bound at admission (core/bound-fs.ts), or, when it did not exist, `parent` is the project folder it is
   * then made in; startup creates, opens and writes there only through that binding.
   */
  admittedSource?: { resolved: string; source: SourceLocation | null; folder?: DirBinding | null; parent?: DirBinding | null };
  /**
   * SAMS-02: whether a session's recorded folder lies inside this home's opt-in (project-roots.ts
   * sessionDirectoryAdmission): the activation test (inside a `projectRoots` entry, not under a `projectRootsExclude`
   * entry, not a home folder or drive root), after a stricter disk-free check of the folder as recorded. The session
   * tools reach only sessions in such folders (session-tools.ts sessionTargetScope); absent, they reach none.
   */
  sessionDirectoryAdmits?: (directory: string) => boolean;
  /** Design audit SAMS-03: the home's excluded folders inside a project folder (project-roots.ts excludedWithin). */
  rootExclusions?: (projectRoot: string) => string[];
}

/** Native history readers are separate. Never run the v1 discovery, indexer or tripwire. */
export function capabilities(activation: Activation, configureDebug: (config: SamsConfig) => void): SamsHostCapabilities {
  // CP-stm-132 D: registered in the realm's corpus registry under this activation; its release at Cleanup removes the entry.
  const corpus = createOwlCorpusCache(activation.owner), memo = createPageMemoCache();
  activation.own('search-caches', () => { releaseOwlCorpusCache(corpus); releasePageMemoCache(memo); });
  return {
    searchReader: bindSearchReader(activation), teardownCheckpointNoWait: true,
    bindSearchCaches: db => { bindOwlCorpusCache(db, corpus); bindPageMemoCache(db, memo); },
    owner: activation.owner, abort: activation.abort, run: activation.run, schedule: activation.schedule.bind(activation), configureDebug,
    watchFiles: (project, scope, events) => watchProjectFiles(project, scope, events, activation.record),
    sessionRuntime: () => ({
      db: null, path: null, projectId: null,
      // Dormant legacy latch for shared internals; the typed native status view replaces it.
      pipeline: createLivenessState(),
      runner: { start: () => 'skipped_no_session_db', whenIdle: () => Promise.resolve(), resumePending: () => Promise.resolve(0) },
    }),
    installTemplates: () => {}, // Native registrations replace the v1 installer.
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
