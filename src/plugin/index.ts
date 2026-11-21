/**
 * Module 8 — Plugin Entry Point (§2.7)
 * OpenCode plugin integration with hook registrations.
 *
 * ⚠ No onSessionStart/onSessionEnd hooks exist (HM-07-001)
 * ⚠ Hooks: system.transform, messages.transform, event→session.created, tool.execute.after
 * ⚠ messages.transform is self-sufficient for session detection (HM-07-002)
 * ⚠ Workspace root discovery: SAMS_WORKSPACE_ROOT → config → walk parent dirs for .sams/ → single-project fallback
 * ⚠ Three database connections (HM-01-004)
 * ⚠ Plugin hooks are experimental and may change (HM-08-001)
 */

import type { PluginInput, Hooks } from '@opencode-ai/plugin';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { shouldReadGpuFacts } from '../embedding/mode.js';
import { samsDebug } from '../core/debug.js';
import { watchStatements } from '../core/slow-statement.js';
import { ensureBootIndexes } from '../core/boot-indexes.js';
import {
  applyConnectionPragmas,
  applyReadonlyPragmas,
  openDatabaseUnconfigured,
  loadExtensions,
} from '../core/database.js';
import { BoundDir, BoundFsError, samePath } from '../core/bound-fs.js';
import { isSqliteBusy, withShortBusyWait } from '../core/short-busy.js';
import { applySchema, applyVecSchema } from '../core/schema.js';
import { initializeProjectDatabase } from '../core/migrations.js';
import { assertNoUnbackedUpgrade, MIGRATION_GATE_REFUSALS } from '../core/migration-gate.js';
import { runProjectMigrations } from '../core/project-migration.js';
import {
  openFederation, openFederationReadonly, registerProject, deactivateStaleProjects, closeCachedTargetDbs, federationPathKey,
  bindFederationGuard, ownFederationBinding, readProjectIdentity,
} from '../core/federation.js';
import {
  selectFederationRoot, runtimeFromSelection, markOpenFailed, refreshRegistration, observeBindingFact,
  retryDeferredRegistration, federationFaultText, describeFederationSource, federationTenureExpected,
  type FederationRuntime, type OwnRegistration,
} from './federation-selection.js';
import { FederationIdentityError, SAMSError } from '../errors.js';
import {
  DEV_REGISTRY_PROJECT_ID,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INDEX_CODE_EXTENSIONS,
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  BACKUP_TIMEOUT_MS,
  BACKUP_BROTLI_MAX_SIZE,
  STATE_DIR_GITIGNORE,
} from '../constants.js';
import { MockEmbeddingProvider, createEmbeddingProvider } from '../write/embedding.js';
import {
  EmbeddingHealthIncompatibleError,
  FROZEN_TOAST_PAYLOADS,
  isFrozenToastPayload,
  registerToastAdapter,
  validateEmbeddingHealthSingleton,
  type FrozenToastPayload,
  type ToastAdapter,
} from '../core/embedding-health.js';
import type { FileWatcher } from '../files/watcher.js';
import { runFileIndexStartup } from '../files/startup.js';
import { retainFileSearchObservations } from './file-search-retention.js';
import type { ConfiguredRoster, EmbeddingProvider, SessionContext } from '../types.js';
import type { LocalBrokerNotice } from '../embedding/broker/provider.js';
import { ENTRY_TYPES } from '../types.js';
import { SessionManager } from './session.js';
import { MessageHandler } from './message.js';
import { acquireConfiguredRoster } from './configured-roster.js';
import type { TransformOutput } from './message.js';
import {
  SystemInstructionHandler,
  getAgentNameForSession,
} from './system-instructions.js';
import type { StateUpdateAgentsConfig } from './system-instructions.js';
import { resolveConfigDetailed, writeEffectiveConfigSnapshot, pruneConfigFromProjectMeta } from './config.js';
import type { SamsConfig } from './config.js';
import { createOpenCodeTools } from './tools.js';
import { createWriteToolConfigHook } from './config-hook.js';
import { installTemplates, logInstallResults, resolveOpenCodeConfigDir } from './installer.js';
import { indexSessionPart, createRealtimeIndexGate, createSessionIndexRunner, resolveOpenCodeProjectId, resolveOpenCodeDbPath, getLatestUserAgent, getSessionParentStatus } from '../session/index.js';
import { bindSessionSource, SessionOwnership } from '../session/session-directory.js';
import type { SessionIndexRunner } from '../session/index.js';
import { createOwnerToken, releaseSingleFlightOwner } from '../core/single-flight-registry.js';
import { createEmbeddingRecoveryRuntime, prepareVectorRecoveryStartup } from '../lifecycle/embedding-recovery-runtime.js';
import { canServeHere } from '../lifecycle/space-switch.js';
import { canonicalFileIn, folderResolution, sameSourceLocation, sourceLocation, sourceProblem, type SourceLocation } from '../lifecycle/backup.js';
import { getEmbeddingRecovery } from '../lifecycle/embedding-recovery.js';
import { flushQueryEmbeddingMisses } from '../core/embedding-operational-log.js';
import { createLivenessState, probeSessionPipeline } from './liveness.js';
import type { SessionPipelineState } from './liveness.js';
import {
  clearSamsRuntimeReadiness,
  publishSamsRuntimeReadiness,
} from './runtime-readiness.js';
import { hasAdoptedLifecycleAuthority } from './lifecycle-authority.js';
import type { SamsHostCapabilities } from '../host/v2/capabilities.js';

// This synchronous v1-only loader keeps signal machinery out of v2 module evaluation.
const registerSignalCleanup = (cleanup: () => void): (() => void) =>
  require('./signal-registry.js').registerSignalCleanup(cleanup);

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Plugin State (Module-Level Singleton) ───────────────────

export interface SAMSPluginState {
  /** OpenCode client from PluginInput (for session queries, logging) */
  client: unknown;
  /** Workspace root directory (federation parent) */
  workspaceRoot: string | null;
  /** Project root (cwd) */
  projectPath: string;
  /** Project database path */
  dbPath: string;
  /** Governed connection shared by SAMS tools, internal work and validated agent writes */
  db: Database | null;
  /** Project read-only connection for sams_sql read mode; also loads sqlite-vec */
  readDb: Database | null;
  /** Internal vec0-schema connection, never used for agent SQL; not the only native loader */
  internalDb: Database | null;
  /** Federation database */
  federationDb: Database | null;
  federationReadDb: Database | null;
  /**
   * CP-stm-094 A: live federation facts (selection, connection, binding, refresh). Shared by
   * reference with status and the message handler, so later changes are never copied stale.
   */
  federation: FederationRuntime;
  /** Whether sqlite-vec is available */
  vecAvailable: boolean;
  /**
   * Embedding provider — the **foreground** façade (CP-063 §4.5/§7.2c).
   *
   * Interactive query, Mode 1/Mode 2, search, immediate writes, and the every-20th-session
   * blocking maintenance drain all run on this one.
   */
  embeddingProvider: EmbeddingProvider | null;
  /**
   * The **background** façade — startup and watcher drains (CP-063 §7.2c).
   *
   * A distinct instance over the SAME client, carrying the other service class so the
   * supervisor can tell fire-and-forget drain work from work a turn is waiting on. When a
   * provider is injected for tests, or the in-process rollback pair is constructed, this is the
   * same object as {@link SAMSPluginState.embeddingProvider} — neither has a class to vary.
   */
  backgroundEmbeddingProvider: EmbeddingProvider | null;
  /** Path to OpenCode session database */
  sessionDbPath: string | null;
  /** Read-only connection to OpenCode session DB (lazy, cached) */
  sessionDb: Database | null;
  /** OpenCode project ID for session scoping (CP-040) */
  opencodeProjectId: string | null;
  /**
   * CP-stm-094 E: session ownership - start directory, actual session store and recorded tenure.
   * Scopes indexing, cleanup and the default/named session list/search. Null without a session DB.
   */
  sessionOwnership: SessionOwnership | null;
  /** Session manager */
  sessionManager: SessionManager;
  /** Message handler */
  messageHandler: MessageHandler | null;
  /** System instruction handler for system.transform hook */
  systemInstructionHandler: SystemInstructionHandler | null;
  /** Parsed state_update_agents configuration */
  stateUpdateAgentsConfig: StateUpdateAgentsConfig;
  /** File watcher instance (for cleanup on unload) */
  fileWatcher: FileWatcher | null;
  /** Resolved SAMS configuration (§2.4) */
  resolvedConfig: SamsConfig;
  /** Runtime coordinate shared by installer and config projection; never re-resolve after initialization. */
  openCodeConfigDir?: string;
  /** S3: V1/V2 session-pipeline liveness tripwire signal (plugin/liveness.ts) */
  sessionPipeline: SessionPipelineState;
  /** Plugin initialized flag */
  initialized: boolean;
  /** CP-stm-086 D14: this instance's owner token in the realm single-flight registry. */
  owner?: string;
  /** CP-stm-086 D14: aborted first at shutdown; background runs stop at their next slice. */
  backgroundAbort?: AbortController;
  /** CP-stm-086 D12: the session-index background run bound to this instance. */
  sessionIndexRunner?: SessionIndexRunner | null;
  /** CP-stm-107: optional host seams and initializer-owned background work. */
  host?: SamsHostCapabilities;
  startupTimers?: Set<ReturnType<typeof setTimeout>>;
  backgroundTasks?: Set<Promise<unknown>>;
  sessionRuntimeUnavailable?: string;
  /** CP-stm-092 P4: removes this instance's entry from the process-global signal record. */
  signalDeregister?: () => void;
}

/** Module-level singleton state */
let pluginState: SAMSPluginState | null = null;

/**
 * Get the current plugin state (for use by other modules).
 * Returns null if plugin is not initialized.
 */
export function getPluginState(): SAMSPluginState | null {
  return pluginState;
}

// ─── Workspace Root Discovery (§2.7) ────────────────────────

/**
 * Discover workspace root directory for federation: the selected root, or null.
 * Precedence per §2.7 / CP-028, implemented once in `federation-selection.ts` (CP-stm-094 A):
 * 1. Config-provided federation_root (already merged: project > custom > installation sams.json)
 * 2. SAMS_WORKSPACE_ROOT (an empty value is no selection)
 * 3. One walk from startDir: `.sams/federation.db`, then `.sams` at the same level, nearest first
 * 4. null (single-project mode, no federation)
 * An explicit (config/environment) selection whose directory is unavailable returns null here
 * without falling through; `initializePlugin` reports it as `unavailable`.
 */
export function discoverWorkspaceRoot(
  configFederationRoot?: string | null | false,
  startDir?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  const selection = selectFederationRoot({
    configRoot: configFederationRoot, startDir: startDir ?? process.cwd(), environment,
  });
  return selection.kind === 'selected' ? selection.root : null;
}

// ─── Plugin Initialization ──────────────────────────────────

/**
 * Initialize SAMS plugin.
 * Called from plugin.onLoad() or directly for testing.
 *
 * Steps per §2.7:
 * 1. Discover workspace root
 * 2. Open/create federation DB
 * 3. Open 3 project database connections
 * 4. Load sqlite-vec extension
 * 5. Run migrations
 * 6. Initialize embedding provider
 * 7. Register project in federation
 * 8. Create message handler
 */
export interface InitializePluginOptions {
  projectPath?: string;
  embeddingProvider?: EmbeddingProvider | null;
  /** Explicit environment snapshot for deterministic tests/diagnostics. */
  environment?: NodeJS.ProcessEnv;
  /** Optional bounded host capability; core selection receives only its plain result. */
  acquireConfiguredRoster?: () => Promise<ConfiguredRoster>;
  host?: SamsHostCapabilities;
  /** This project's client, not the last adapter registered in the process realm. */
  onLocalBrokerNotice?: LocalBrokerNotice;
}

export function initializePlugin(options?: InitializePluginOptions): SAMSPluginState {
  const projectPath = options?.projectPath ?? process.cwd();
  const environment = options?.environment ?? process.env;
  const openCodeConfigDir = resolveOpenCodeConfigDir(environment);

  // ─── Configuration Resolution (§2.4) — BEFORE database init and logging ─
  // Hoisted so debug config is available before the first log call.
  //
  // CP-062 §10.9: this previously claimed that `hook_enabled: false` "prevents
  // database creation entirely". That is false. Initialization creates the
  // database and constructs the embedding provider UNCONDITIONALLY; what
  // `hook_enabled: false` gates is hook injection — `handleSystemTransform`
  // returns before injecting anything. An embedding producer can therefore
  // exist while system-instruction injection cannot fire, which is exactly why
  // CP-062 promises no instruction coverage under that configuration and makes
  // the search-result metadata the available visibility path there. Leaving a
  // false invariant here is what would let a later implementer assume coverage
  // the code does not provide (§11.3 item 40).
  const { config: resolvedConfig, federationRootSource } = options?.host?.resolvedConfig
    ? { config: options.host.resolvedConfig, federationRootSource: null }
    : resolveConfigDetailed(projectPath, environment);

  // ─── Upgrade debug logger from config (OR with SAMS_DEBUG env var) ─
  // Must happen before ANY samsDebug calls to avoid losing early messages.
  (options?.host?.configureDebug ?? samsDebug.configure)({
    debug: resolvedConfig.debug,
    debug_verbose: resolvedConfig.debug_verbose,
  });

  samsDebug.info('plugin', 'Initializing SAMS plugin', { projectPath });

  // CP-stm-094 A: one selection with its provenance from the same config merge.
  const federationSelection = selectFederationRoot({
    configRoot: resolvedConfig.federation_root,
    configSource: federationRootSource,
    startDir: projectPath,
    environment,
  });
  const workspaceRoot = federationSelection.kind === 'selected' ? federationSelection.root : null;
  samsDebug.info('plugin', 'Workspace root discovery', {
    selection: federationSelection.kind,
    workspaceRoot: workspaceRoot ?? 'null (single-project mode)',
    ...(federationSelection.kind === 'selected' || federationSelection.kind === 'unavailable' || federationSelection.kind === 'disabled'
      ? { selectedBy: describeFederationSource(federationSelection.source) } : {}),
  });

  // ─── Database paths ────────────────────────────
  const stateDir = join(projectPath, '.state');
  const dbPath = join(stateDir, 'sams.db');
  const host = options?.host;
  // Release item D, round 11 (review R10-01): under the v2 host, .state is created and written only where the host
  // admitted it (`admittedSource.resolved`).
  const admittedFolder = host?.admittedSource?.resolved ?? null;
  const stateFolderProblem = (): string | null => {
    if (admittedFolder === null) return null;
    const now = folderResolution(stateDir);
    return now === admittedFolder ? null
      : `${stateDir} now leads to ${now ?? 'a place that cannot be resolved'}, not to ${admittedFolder} where SAMS admitted it`;
  };
  // Round 12 (review R11-03): .state is bound, and everything this start creates, opens or writes there goes through
  // that binding (core/bound-fs.ts): under the v2 host the folder the host admitted (or, when it did not exist, the
  // project folder admitted, in which it is made now); otherwise the folder as it is now. A folder renamed or replaced
  // at the same name since admission is not the one admitted, and nothing is created or opened in it.
  const refuseFolder = (problem: string): never => {
    samsDebug.error('plugin', 'Database refused', { error: problem, code: 'SOURCE_MOVED', stateDir });
    throw new SAMSError('SOURCE_MOVED', `SAMS did not open ${stateDir}: ${problem}. Nothing was written. `
      + 'Restart OpenCode once .state is where it belongs.');
  };
  let stateFolder: BoundDir;
  {
    const boundAdmitted = host?.admittedSource?.folder ?? host?.admittedSource?.source?.folder ?? null;
    const admittedParent = host?.admittedSource?.parent ?? null;
    try {
      if (boundAdmitted) {
        stateFolder = BoundDir.of(boundAdmitted);
        const problem = stateFolder.problem();
        if (problem) refuseFolder(problem);
      } else if (!admittedParent && existsSync(stateDir)) {
        // No host binding (v1, direct callers): the folder as it is now.
        stateFolder = BoundDir.bind(stateDir, { pinned: true });
      } else {
        const problem = stateFolderProblem();
        if (problem) refuseFolder(problem);
        const parent = admittedParent ? BoundDir.of(admittedParent) : BoundDir.bind(projectPath, { pinned: true });
        const made = parent.ensureDir(basename(stateDir), { pinned: true });
        // Made, or found made meanwhile (another window of this project): a real folder in the admitted project folder.
        if (!samePath(made.dir.real, join(parent.real, basename(stateDir)))) {
          refuseFolder(`${stateDir} leads to ${made.dir.real}, not to a folder in ${parent.real}`);
        }
        stateFolder = made.dir;
      }
    } catch (err) {
      if (err instanceof SAMSError) throw err;
      refuseFolder(err instanceof Error ? err.message : String(err));
    }
  }
  const instanceOwner = host?.owner ?? createOwnerToken('sams-plugin');
  const backgroundAbort = host?.abort ?? new AbortController();
  const startupTimers = host ? new Set<ReturnType<typeof setTimeout>>() : undefined;
  const backgroundTasks = host ? new Set<Promise<unknown>>() : undefined;
  const acquired: Database[] = [];
  const track = (connection: Database): Database => { acquired.push(connection); host?.bindSearchCaches?.(connection); return connection; };
  const runOwned = <T>(kind: string, work: () => T | Promise<T>, leases: readonly string[] = []): Promise<T> => {
    const task = host?.run ? host.run(kind, work, leases) : Promise.resolve().then(work);
    backgroundTasks!.add(task);
    void task.then(() => backgroundTasks!.delete(task), () => backgroundTasks!.delete(task));
    return task;
  };
  const schedule = (kind: string, delay: number, work: () => void | Promise<unknown>, leases: readonly string[] = []) => {
    // v1 calls the original callback in the timer: no tracking, deferral or new catch.
    if (!host) return setTimeout(work, delay);
    if (host?.schedule) return host.schedule(kind, delay, work, leases);
    const timer = setTimeout(() => {
      startupTimers!.delete(timer);
      if (backgroundAbort.signal.aborted) return;
      void runOwned(kind, work, leases).catch(error => {
        if (!backgroundAbort.signal.aborted) samsDebug.warn('plugin', 'Background operation failed', { kind, error: String(error) });
      });
    }, delay);
    startupTimers!.add(timer);
    return timer;
  };
  if (host) backgroundAbort.signal.addEventListener('abort', () => {
    for (const timer of startupTimers!) clearTimeout(timer);
    startupTimers!.clear();
  }, { once: true });

  // No asynchronous work can run before this synchronous initializer returns. Record each
  // handle at acquisition so a health/metadata/constructor failure unwinds the partial setup.
  try {

  samsDebug.info('plugin', 'Database paths resolved', { stateDir, dbPath });

  // CP-stm-086 D9: the former startup compaction block (a temporary connection, its sqlite-vec
  // load, wal_checkpoint(TRUNCATE), the freelist read and VACUUM) is removed. VACUUM rewrote
  // the whole file (64 s on 1 GB) for no functional need - free pages are reused - and the
  // checkpoint only served its freelist count while it could wait on another window's reader.
  // WAL size stays managed by SQLite's automatic checkpoints, maintenance Task 3's PASSIVE
  // checkpoint and the shutdown TRUNCATE checkpoint.
  // ─── Open databases (3 connections — HM-01-004) ─
  // Release item D (round 5): the write connection is opened without its pragmas and the file is classified on it
  // first (core/migration-gate.ts). A database from a newer or other SAMS, one with tables but no stamps, or one below
  // this build's schema (upgraded only by the backup-and-upgrade sequence, lifecycle/premigration-upgrade.ts, which
  // the v2 host runs before this) is refused here, before any write-affecting pragma, the other connections or any
  // project write. Only then do the pragmas, the read and internal connections and .state/.gitignore follow.
  let db: Database;
  let readDb: Database;
  let internalDb: Database;
  // Release item D, round 10 (review R9-01): the database these connections are on, read before the first opens and
  // after the last. Under the v2 host it must be the one the host admitted (or, when there was none, be in the folder
  // admitted), checked on the write connection before its gate and pragmas and again once all three are open. The
  // periodic backup Worker later writes only to this same file (lifecycle/backup-job.ts).
  let source: SourceLocation | null = null;
  try {
    const admitted = host?.admittedSource;
    const before = sourceLocation(dbPath);
    let opened: SourceLocation | null = null;
    // Round 11 (review R10-01): which file the path leads to, checked after each connection opens and before that
    // connection runs anything that can write (its pragmas, the gate's own reads aside): the one this start found
    // first, and under the v2 host the one the host admitted (or, for a database created by this start, a file in the
    // folder admitted, not a link to elsewhere).
    const problemNow = (now: SourceLocation | null): string | null => {
      const reference = opened ?? before;
      if (!now || (reference && !sameSourceLocation(reference, now))) return `${dbPath} was moved or replaced while it was opened`;
      if (admitted?.source) return sourceProblem(admitted.source, now);
      if (admitted && now.resolved !== admitted.resolved) {
        return `${stateDir} now leads to ${now.resolved}, not to ${admitted.resolved} where SAMS admitted it`;
      }
      if (admitted && now.file !== canonicalFileIn(admitted.resolved, basename(dbPath))) {
        return `${dbPath} leads to ${now.file}, which is not in ${admitted.resolved} where SAMS admitted it`;
      }
      return null;
    };
    const bound = (what: string, tail: string): void => {
      const now = sourceLocation(dbPath);
      const problem = stateFolder.problem() ?? problemNow(now);
      if (problem) {
        samsDebug.error('plugin', 'Database refused', { error: problem, code: 'SOURCE_MOVED', dbPath, connection: what });
        throw new SAMSError('SOURCE_MOVED', `SAMS did not open ${dbPath} ${what}: it is not the database SAMS admitted for `
          + `this project (${problem}). ${tail} Restart OpenCode once .state is where it belongs.`);
      }
      opened = now;
      source = now;
    };
    // An auxiliary connection: opened on an existing file only, checked, then configured; closed on refusal.
    const auxiliary = (open: () => Database, what: string, configure: (connection: Database) => void): Database => {
      const connection = open();
      try {
        bound(what, 'Nothing was written to the database it now leads to.');
        configure(connection);
      } catch (err) {
        try { connection.close(); } catch { /* keep the refusal */ }
        throw err;
      }
      return track(connection);
    };
    // Round 12: a bound .state that is no longer the folder bound refuses the open itself; that is SOURCE_MOVED.
    const openThrough = (open: () => Database, what: string): Database => {
      try { return open(); } catch (err) {
        if (err instanceof BoundFsError) {
          samsDebug.error('plugin', 'Database refused', { error: err.message, code: 'SOURCE_MOVED', dbPath, connection: what });
          throw new SAMSError('SOURCE_MOVED', `SAMS did not open ${dbPath} ${what}: it is not the database SAMS admitted for `
            + `this project (${err.message}). Nothing was written to the database it now leads to. Restart OpenCode once `
            + '.state is where it belongs.');
        }
        throw err;
      }
    };
    // Round 11: a database this start (or the host's admission) found is opened as an existing file only; only a
    // fresh project's is created, in the admitted folder.
    const create = before === null && !admitted?.source;
    if (create) {
      const problem = stateFolderProblem();
      if (problem) {
        throw new SAMSError('SOURCE_MOVED', `SAMS did not create ${dbPath}: ${problem}. Nothing was written. `
          + 'Restart OpenCode once .state is where it belongs.');
      }
    }
    // Round 12: every connection is opened through the bound .state (core/bound-fs.ts checks it on both sides).
    const candidate = openThrough(() => stateFolder.openDatabase(basename(dbPath), { kind: 'project-write', create }),
      'for writing');
    try {
      bound('for writing', 'Nothing was written to it.');
      assertNoUnbackedUpgrade(candidate, dbPath);
      applyConnectionPragmas(candidate);
    } catch (err) {
      try { candidate.close(); } catch { /* keep the refusal */ }
      if (err instanceof SAMSError && MIGRATION_GATE_REFUSALS.has(err.code)) {
        samsDebug.error('plugin', 'Database refused', { error: err.message, code: err.code, dbPath });
      }
      throw err;
    }
    db = track(candidate);
    const readWhat = 'with all its connections (its read connection)';
    const internalWhat = 'with all its connections (its internal connection)';
    readDb = auxiliary(() => openThrough(() => stateFolder.openDatabase(basename(dbPath), { kind: 'project-read' }), readWhat),
      readWhat, applyReadonlyPragmas);
    internalDb = auxiliary(() => openThrough(() => stateFolder.openDatabase(basename(dbPath), { kind: 'project-internal' }),
      internalWhat), internalWhat, applyConnectionPragmas);
    // Once all three are open: still the same file (each connection was checked before it could write).
    bound('with all its connections', 'Each connection had been checked before it wrote; nothing was written to the '
      + 'database the path now leads to.');
    samsDebug.info('plugin', 'Database connections opened');
  } catch (err) {
    samsDebug.error('plugin', 'Failed to open databases', { error: err instanceof Error ? err.message : String(err), dbPath });
    throw err;
  }

  // ─── Keep .state/ out of Git (release item M, K-03 a) ──────────
  // SAMS never edits the user's own .gitignore. It owns .state/ and puts the ignore rule there:
  // a `*` .gitignore inside .state/ keeps the database, its backups and the rule file itself out
  // of Git. Exclusive create: an existing .state/.gitignore is never overwritten. After the database is admitted
  // (release item D): a refused start writes nothing into the project. Round 11: only while .state still resolves to
  // the folder of the database the connections are on.
  // Round 12: created through the bound .state (core/bound-fs.ts), so only in the folder the connections were checked in.
  const boundFolder = (source as SourceLocation | null)?.resolved ?? null;
  if (boundFolder !== null && folderResolution(stateDir) === boundFolder && stateFolder!.problem() === null) {
    try {
      stateFolder!.create('.gitignore', Buffer.from(STATE_DIR_GITIGNORE));
      samsDebug.info('plugin', '.state/.gitignore created');
    } catch {
      // Already present (EEXIST), not writable, or .state no longer the folder bound: non-fatal, as before.
    }
  } else {
    samsDebug.warn('plugin', '.state/.gitignore not written: .state no longer leads to the database folder', { stateDir });
  }

  // ─── Load sqlite-vec on ALL connections that interact with vec0 tables ─
  // sqlite-vec is per-connection in SQLite — each connection needs the module
  // loaded to read from or write to vec0 virtual tables.
  // internalDb: creates vec0 DDL (schema)
  // db: writes embeddings to vec0 (backfill, write pipeline)
  // readDb: reads vec0 for search queries (hybrid search, file_search)
  const { vecLoaded } = loadExtensions(internalDb);
  let dbVecLoaded = false;
  if (vecLoaded) {
    const { vecLoaded: dbLoaded } = loadExtensions(db);
    dbVecLoaded = dbLoaded;
    const { vecLoaded: readLoaded } = loadExtensions(readDb);
    if (!dbLoaded || !readLoaded) {
      samsDebug.error('plugin', 'sqlite-vec failed on write/read connections', { dbLoaded, readLoaded });
    }
  }
  samsDebug.info('plugin', 'Extensions loaded', { vecAvailable: vecLoaded });

  // ─── B1 index repair and migrations (core/project-migration.ts) ───
  // The gate above let through only a new database or one at this build's schema, so the runner here creates the
  // schema or applies nothing; an existing older database was upgraded by the backup-and-upgrade sequence, with the
  // same routine, before this ran.
  try {
    runProjectMigrations(db, { vecLoaded: dbVecLoaded, dbPath });
  } catch (err) {
    for (const connection of [db, readDb, internalDb]) { try { connection.close(); } catch { /* ignore close failure during abort */ } }
    throw err;
  }

  // CP-stm-106: full invalidation DEFINITIONS, not names. Repair and checking flags commit
  // together; only the affected table's background currency audit clears its withholding.
  prepareVectorRecoveryStartup(db);

  // ─── Apply vec schema if extension loaded ──────
  if (vecLoaded) {
    try {
      applyVecSchema(internalDb);
    } catch (err) {
      samsDebug.warn('plugin', 'Vec schema failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── Reset stuck in_progress rows from crashed prior runs (CP-025 §7.5) ───
  // Must run AFTER schema migrations (tables may not exist on first run)
  // and BEFORE any setTimeout backfill timers that would process these rows.
  ensureBootIndexes(db);
  try {
    // CP-stm-086 audit S2: index resets take the write lock with a short wait. When another
    // window holds it, the reset is skipped (logged below); stuck rows wait for a later start.
    const resetFiles = withShortBusyWait(db, () => host?.liveClaims
      ? db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE embedding_status = 'in_progress' AND id NOT IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(host.liveClaims(dbPath, 'project_files')))
      : db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE embedding_status = 'in_progress'").run());
    const resetSessions = withShortBusyWait(db, () => host?.liveClaims
      ? db.prepare("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status = 'in_progress' AND id NOT IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(host.liveClaims(dbPath, 'session_message_embeddings')))
      : db.prepare("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status = 'in_progress'").run());
    if (resetFiles.changes > 0 || resetSessions.changes > 0) {
      samsDebug.info('plugin', 'Reset stuck in_progress embeddings', { files: resetFiles.changes, sessions: resetSessions.changes });
    }
  } catch (err) {
    // Tables may not exist on first run; or the write lock was busy (audit S2).
    if (isSqliteBusy(err)) samsDebug.warn('plugin', 'Stuck in_progress reset skipped: write lock busy');
  }

  // Reset stuck/failed state entry embeddings — every startup is a fresh retry opportunity
  try {
    const resetStateEntries = host?.liveClaims ? db.prepare(
      `UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status IN ('in_progress', 'failed')
         AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
         AND id NOT IN (SELECT value FROM json_each(?))`
    ).run(JSON.stringify(host.liveClaims(dbPath, 'state_entries'))) : db.prepare(
      `UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status IN ('in_progress', 'failed')
         AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
    ).run();
    if (resetStateEntries.changes > 0) {
      samsDebug.info('plugin', 'Reset stuck/failed state entry embeddings', { count: resetStateEntries.changes });
    }
  } catch { /* column may not exist on first run before migration */ }

  // ─── Federation DB (CP-stm-094 A) ──────────────
  // Connection, active binding and refresh are separate facts. Only a selection/guard/open/
  // initialization failure leaves the endpoint null (`unavailable`, terminal for this window).
  // A failed registration refresh keeps the handles: an existing active own-ID/path row keeps
  // every ordinary operation; only a missing/unconfirmed binding restricts own-ID effects.
  let federationDb: Database | null = null;
  let federationReadDb: Database | null = null;
  const federation: FederationRuntime = runtimeFromSelection(federationSelection);
  let ownRegistration: OwnRegistration | null = null;
  if (federationSelection.kind === 'selected') {
    try {
      federationDb = track(openFederation(federationSelection.root));
      federation.current = {
        state: 'selected', root: federationSelection.root, dbPath: federationDb.filename, source: federationSelection.source,
        registration: { binding: 'unknown', refresh: 'refused', reason: 'Registration not yet attempted', cause: 'other' },
      };
    } catch (err) {
      markOpenFailed(federation, federationSelection, err);
      samsDebug.warn('plugin', 'Federation unavailable — local project state only', {
        root: federationSelection.root, error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (federationSelection.kind === 'unavailable') {
    samsDebug.warn('plugin', 'Selected federation workspace unavailable — local project state only, no fallback', {
      root: federationSelection.root, problem: federationSelection.problem,
      selectedBy: describeFederationSource(federationSelection.source),
    });
  }
  if (federationDb && workspaceRoot) {
    try { federationReadDb = track(openFederationReadonly(workspaceRoot)); }
    catch (error) { samsDebug.warn('plugin', 'Read-only federation connection unavailable', { error: String(error) }); }
    // Register this project using UUID (CP-028.07). The guard is bound first, so an
    // unresolvable identity leaves own-ID effects refused rather than unguarded.
    let projectUuid = '';
    try {
      // CP-stm-094 D8: recognize the reserved/fixed identity BEFORE any UUID generation or
      // default metadata, so the reserved folder never receives a random UUID, even transiently.
      const localIdentity = inspectLocalProjectIdentity(db, projectPath, resolvedConfig.dev_registry ? workspaceRoot : null);
      if (localIdentity.kind === 'fixed') {
        if (localIdentity.fresh) writeFixedRegistryIdentity(db);
        projectUuid = DEV_REGISTRY_PROJECT_ID;
        ownRegistration = { projectId: DEV_REGISTRY_PROJECT_ID, projectPath, projectName: DEV_REGISTRY_PROJECT_NAME };
      } else if (localIdentity.kind === 'conflict') {
        // Existing metadata stays exactly as it is; the named route resolves it (CP §3.D5).
        if (federation.current.state === 'selected') {
          federation.current.registration = {
            binding: 'absent', refresh: 'refused', cause: 'identity', reason: localIdentity.reason.slice(0, 240),
          };
        }
      } else {
        projectUuid = resolveProjectUuid(db);
        const projectName = resolveProjectName(db) ?? resolveProjectId(projectPath);
        ownRegistration = { projectId: projectUuid, projectPath, projectName };
      }
    } catch (err) {
      if (federation.current.state === 'selected') {
        federation.current.registration = {
          binding: 'unknown', refresh: 'refused', cause: 'other',
          reason: `Local project identity unreadable: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240),
        };
      }
    }
    bindFederationGuard(federationDb, {
      projectId: projectUuid, projectPath, onFact: fact => observeBindingFact(federation, fact),
    });
    if (ownRegistration) {
      const facts = refreshRegistration(federation, federationDb, ownRegistration);
      if (facts && facts.refresh !== 'current') {
        samsDebug.warn('plugin', 'Federation registration refresh failed', {
          binding: facts.binding, refresh: facts.refresh, reason: facts.reason,
        });
      }
    }

    // ─── Orphaned project cleanup (CP-028.06) ─
    try {
      const deactivated = deactivateStaleProjects(federationDb);
      if (deactivated > 0) {
        samsDebug.info('plugin', 'Deactivated stale federation projects', { count: deactivated });
      }
    } catch (err) {
      samsDebug.warn('plugin', 'Stale federation project check failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    }

    // ─── _dev-registry Pseudo-Project Registration (§8.6.6, §2.7 step 3) ─
    // Optional: its failure never disables a good ordinary connection.
    // Release item L (K-06): only when the home enables it (dev_registry); off by default.
    try {
      if (resolvedConfig.dev_registry) registerDevRegistryPseudoProject(federationDb, workspaceRoot);
    } catch (err) {
      samsDebug.warn('plugin', 'Dev-registry pseudo-project registration failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── Embedding Provider ────────────────────────
  // Production mode is fixed at startup: GPU by default, CPU-only by explicit global config.
  // A GPU outage leaves rows pending; it never changes device class.
  // Model downloads automatically on first use; graceful FTS5-only degradation if unavailable.
  // Tests can pass MockEmbeddingProvider via options.embeddingProvider.
  // ─── CP-062 §6.12 / C-08 — frozen initialization order, step (2) ───
  //
  // Validate the health singleton BEFORE constructing the provider. An
  // incompatible value at the health symbol establishes only that it fails
  // core/embedding-health.ts's contract; the usual cause is two copies of that
  // module at incompatible versions resident in one realm, but a foreign,
  // frozen, or malformed value is rejected identically. Either way it is a
  // BROKEN DEPLOYMENT, not a degradation to report gracefully. It is
  // never replaced, merged, or coerced. Throwing here means no provider is
  // built, so no factory, warmup, or inference work is reachable and there is
  // no semantic path left to degrade silently. CP-061 runtime readiness is
  // untouched - neither published, withheld, nor interpreted (V-22).
  //
  // Rev 33 / V-25: validation also returns the closed carrier observation. It
  // is disclosed on the EXISTING debug-gated `Init complete` call below - no
  // new diagnostic call site, no §7.2 census entry, no operational event.
  const healthCarrier = validateEmbeddingHealthSingleton();

  // ─── CP-063 §7.2c — ONE factory call, ONE pair, two frozen service classes ───
  //
  // Rev 48: `createEmbeddingProvider` returns the BROKER façades by default. The in-process
  // pair is reached only by an explicit `embedding_broker_enabled: false` (§14.2 rollback), and
  // a composition refusal degrades — all-null plus one typed availability event — rather than
  // silently loading ONNX Runtime into this process (DD-09, §4.10's no-automatic-fallback).
  //
  // Test injection is preserved and takes precedence. An injected provider serves BOTH classes:
  // a mock has no foreground/background distinction to make, and giving it both keeps every
  // existing test's behaviour byte-identical.
  const embeddingProviders: { foreground: EmbeddingProvider | null; background: EmbeddingProvider | null } =
    options?.embeddingProvider !== undefined
      ? { foreground: options.embeddingProvider, background: options.embeddingProvider }
      : createEmbeddingProvider(resolvedConfig, undefined, options?.onLocalBrokerNotice);
  // Named `embeddingProvider` deliberately: this is the FOREGROUND façade, and every
  // interactive/query/write consumer below keeps the identifier it already had, so §7.2c's
  // routing is expressed by which of the two a call site is handed — not by a call-shape change.
  const embeddingProvider = embeddingProviders.foreground;
  const backgroundEmbeddingProvider = embeddingProviders.background;

  // ─── Session DB Discovery (§2.7 step 5b) ─────────
  // ⚠ OpenCode session DB at {XDG_DATA_HOME}/opencode/opencode.db
  // ⚠ Read-only connection — SAMS never writes to OpenCode's session DB
  // ⚠ Session tools degrade to "session database not found" if unavailable
  let sessionDbPath: string | null = null;
  let sessionDb: Database | null = null;
  const sessionRuntime = host?.sessionRuntime?.({ db, dbPath, projectPath });
  let sessionSourceKey: string | null = null;
  // Align-B: honor OPENCODE_DB (via resolveOpenCodeDbPath) so SAMS reads the SAME
  // session DB the host writes — critical for the isolated v1.17.11 staging build
  // (OPENCODE_DB → opencode-migration.db) and correct at cutover (canonical opencode.db).
  const candidatePath = sessionRuntime ? null : resolveOpenCodeDbPath(environment);
  if (candidatePath && existsSync(candidatePath)) {
    try {
      sessionDb = track(watchStatements(new Database(candidatePath, { readonly: true }), 'opencode-v1-read')); // bound-fs: opencode-history
      sessionDb.exec('PRAGMA query_only = ON');
      sessionDb.exec('PRAGMA busy_timeout = 2000');
      sessionDbPath = candidatePath;
      // CP-stm-094 E2: the actual store address, captured at THIS open.
      sessionSourceKey = bindSessionSource(sessionDb, candidatePath);
      samsDebug.info('plugin', 'OpenCode session DB opened', { sessionDbPath, opencodeDbOverride: Boolean(environment.OPENCODE_DB) });
    } catch (err) {
      samsDebug.warn('plugin', 'Session DB open failed', { error: err instanceof Error ? err.message : String(err) });
      sessionDb = null;
      sessionDbPath = null;
    }
  } else {
    samsDebug.info('plugin', 'OpenCode session DB not found — session tools will report "session database not found"');
  }

  // ─── CP-040: Resolve OpenCode project ID for session scoping (fail-closed) ─
  let opencodeProjectId: string | null = null;
  if (sessionRuntime) {
    sessionDb = sessionRuntime.db;
    sessionDbPath = sessionRuntime.path;
    opencodeProjectId = sessionRuntime.projectId;
    if (sessionDb) track(sessionDb);
  }
  if (sessionDb && !sessionRuntime) {
    opencodeProjectId = resolveOpenCodeProjectId(sessionDb, projectPath);
    if (opencodeProjectId) {
      samsDebug.info('plugin', 'OpenCode project ID resolved', { opencodeProjectId });
    } else {
      samsDebug.warn('plugin', 'Could not resolve OpenCode project ID — session indexing will be skipped');
    }
  }

  // ─── CP-stm-094 E: session ownership (start directory, actual store, recorded tenure) ─
  // Replaces CP-040's repository-id scope for indexing, cleanup and the default/named session
  // scopes. Fail-closed: an unsupported start directory or an unknown store indexes nothing.
  const sessionOwnership: SessionOwnership | null = sessionDb
    ? new SessionOwnership({
      projectPath,
      sourceKey: sessionSourceKey,
      projectUuid: () => ownRegistration?.projectId ?? null,
      federation: () => federationReadDb ?? federationDb,
      // Audit M-E1/M-E4: a selected federation - even one unavailable now - means recorded tenure
      // is expected; only a disabled or unconfigured federation is the intentional local rule.
      // Current-project listing uses this same object (tools deps `sessionOwnership`).
      tenureExpected: () => federationTenureExpected(federation),
    })
    : null;
  const sessionScopeReady = !!(sessionOwnership?.currentKey && sessionOwnership.sourceKey);

  // ─── S3: V1/V2 liveness tripwire init + boot probe (best-effort) ─
  // Message-layer divergence detector. Fail-safe default 'v1-live'; dormant at
  // the v1.17.11 pin. The boot probe can never break init (fully swallowed).
  const sessionPipeline = sessionRuntime?.pipeline ?? createLivenessState();
  if (sessionDb && !sessionRuntime) {
    try {
      probeSessionPipeline(sessionPipeline, sessionDb);
    } catch {
      // Best-effort — the boot probe can never break init (matches I4's isolation).
    }
  }

  // ─── Session Indexing Pipeline Init (§2.7 step 5c) ─
  // ⚠ Seed cursor if first run; the session-index background run then catches up on
  //   messages from before this instance started (CP-stm-086 D12, stage A).
  // ⚠ Real-time indexing handles new messages via event-driven indexSessionPart().
  // ⚠ FTS5 indexing proceeds regardless of embedding model; vec0 requires model.
  // CP-stm-086 D14: one owner token and one disposal signal per plugin instance.
  // §7.2c: the session-index run is fire-and-forget behind a timer and maintenance's
  // starter, with no turn waiting on it → background class.
  const sessionIndexEmbedding = backgroundEmbeddingProvider;
  const sessionIndexRunner: SessionIndexRunner = sessionRuntime?.runner ?? createSessionIndexRunner({
    samsDb: db,
    sessionDb,
    dbPath,
    ownership: sessionOwnership,
    vecAvailable: vecLoaded,
    embeddingProvider: sessionIndexEmbedding,
    sessionPipeline,
    owner: instanceOwner,
    signal: backgroundAbort.signal,
  });
  // CP-stm-106 G1 R-1: the window-start run below (classification, catch-up, cleanup, then its own pending
  // drain) must not lose the 'session-index-run' key to the embedding recovery runtime's pending-only
  // session leg, which file startup can trigger within milliseconds (resume('startup')). A lost key made
  // start('startup') return 'background_running' with no retry, skipping this window's catch-up. Until the
  // startup run has been attempted, the recovery leg reports no progress, as it does while that run holds
  // the key. Without a session store no startup run is scheduled, so pending-only stays available at once.
  let startupSessionRunAttempted = !(sessionDb && db && !sessionRuntime);
  const recoverySessionRunner: SessionIndexRunner = {
    ...sessionIndexRunner,
    resumePending: () => startupSessionRunAttempted ? sessionIndexRunner.resumePending() : Promise.resolve(0),
  };
  if (sessionDb && db && !sessionRuntime) {
    try {
      const cursor = db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'session_embedding_cursor'"
      ).get();
      if (!cursor) {
        // First run — seed cursor
        db.query(
          "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('session_embedding_cursor', '0', datetime('now'))"
        ).run();
      }

      // CP-stm-086 D12/D7: start the background run (sliced batch catch-up, then the pending
      // drain) and await nothing. It replaces the former synchronous batch loop and the
      // CP-059 reconciliation is retired (CP-stm-086 B4); nothing replaces it in a window.
      schedule('session-startup', 100, () => {
        startupSessionRunAttempted = true;
        if (backgroundAbort.signal.aborted) return;
        const started = sessionIndexRunner.start('startup');
        if (started === 'skipped_no_session_scope') {
          samsDebug.warn('plugin', 'Session backfill skipped — no session scope (unsupported start directory or unknown session store)');
        } else if (started === 'skipped_v2_suspected') {
          if (!sessionPipeline.indexingSkipLogged) {
            sessionPipeline.indexingSkipLogged = true;
            samsDebug.warn('liveness', 'Skipping startup session backfill — V1/V2 pipeline divergence (v2-suspected)');
          }
        } else {
          samsDebug.debug('plugin', 'Startup session-index run', { started });
        }
        if (host) return sessionIndexRunner.whenIdle();
      }); // Small delay to let plugin init complete first
    } catch (err) {
      startupSessionRunAttempted = true; // no startup run was scheduled
      samsDebug.warn('plugin', 'Session indexing cursor init failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // CP-stm-106: the deferred state progress loop now belongs to the coalesced recovery runtime.
  // Its one-time reconciliation remains deferred too, not on the initialization thread.

  // ─── Session Manager ───────────────────────────
  const sessionManager = new SessionManager();

  // ─── Template File Installation (§2.7, installation.md) ───
  // Install/update SAMS template files (agents, skills, plugin) to OpenCode config dir.
  // Runs on every plugin load: compare-and-sync (missing → install, different → update, identical → skip).
  try {
    if (host?.installTemplates) host.installTemplates();
    else {
      const installResults = installTemplates(openCodeConfigDir, undefined, resolvedConfig.state_manager_definition);
      logInstallResults(installResults);
    }
  } catch (err) {
    samsDebug.warn('plugin', 'Template installation failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ─── Ensure project_meta has required keys ─────
  // CP-stm-094 D8: identity recognition precedes the defaults and UUID generation. A fixed
  // registry identity, or conflicting fixed/legacy metadata, never receives a random UUID.
  const localIdentity = inspectLocalProjectIdentity(db, projectPath, resolvedConfig.dev_registry ? workspaceRoot : null);
  if (localIdentity.kind === 'fixed' && localIdentity.fresh) writeFixedRegistryIdentity(db);
  // A conflict's identity bytes stay exactly as found: no ordinary project_id/project_name defaults beside them.
  ensureProjectMeta(db, projectPath, localIdentity.kind !== 'conflict');

  // ─── Ensure project UUID exists (CP-028.07) ─────
  if (localIdentity.kind === 'ordinary') resolveProjectUuid(db);

  // ─── Write effective config snapshot (CP-050 Change 2) ────
  // Portable, full-config mirror for cross-project/federated reads — NOT the local
  // authority (local consumers read the in-memory resolvedConfig threaded to them).
  writeEffectiveConfigSnapshot(db, resolvedConfig);

  // ─── Cleanup: remove dead CONFIG rows from project_meta (CP-050 Change 3) ────
  // MUST run AFTER writeEffectiveConfigSnapshot (the snapshot exists before the legacy
  // config rows are removed — closes the crash window, DD-N4) and AFTER ensureProjectMeta's
  // seed-strip above (so the deleted rows are not re-INSERT-OR-IGNORE'd this same startup).
  // Idempotent (explicit IN(...) list) — safe to run every startup.
  const prunedConfigRows = pruneConfigFromProjectMeta(db);
  if (prunedConfigRows > 0) {
    samsDebug.info('plugin', 'Pruned dead CONFIG rows from project_meta (CP-050)', { count: prunedConfigRows });
  }

  samsDebug.info('plugin', 'Config resolved', {
    hookEnabled: resolvedConfig.hook_enabled,
    activationMode: resolvedConfig.activation_mode,
    injectionMaxTokens: resolvedConfig.injection_max_tokens,
  });

  // ─── Message Handler ───────────────────────────
  const messageHandler = new MessageHandler({
    db,
    embeddingProvider,
    sessionManager,
    projectPath,
    federationDb,
    sessionDb,
    sessionPipeline,  // S3: liveness status for maintenance session-indexing skip
    vecAvailable: vecLoaded,
    // CP-050: resolvedConfig is the runtime authority for newly-threaded Class B/C reads
    // (injection budgets, decay, search limits). The pre-extracted activationMode/hookEnabled
    // below remain the live read sites for their existing uses (Opus F10).
    resolvedConfig,
    acquireConfiguredRoster: options?.acquireConfiguredRoster,
    activationMode: resolvedConfig.activation_mode,
    hookEnabled: resolvedConfig.hook_enabled,
    // CP-stm-094 E (replacing CP-040's project id): maintenance starts session work only with a scope.
    sessionScopeReady,
    backupConfig: {
      enabled: resolvedConfig.backup_enabled !== false,
      sessionInterval: resolvedConfig.backup_session_interval ?? BACKUP_SESSION_INTERVAL,
      maxAgeDays: resolvedConfig.backup_max_age_days ?? BACKUP_MAX_AGE_DAYS,
      maxCount: resolvedConfig.backup_max_count ?? BACKUP_MAX_COUNT,
      backupPath: resolvedConfig.backup_path ?? null,
      timeoutMs: BACKUP_TIMEOUT_MS,
      brotliMaxSize: BACKUP_BROTLI_MAX_SIZE,
    },
    projectRoot: projectPath,
    onRuntimeReady: () => host?.readiness ? host.readiness.publish(projectPath, 'admission') : publishSamsRuntimeReadiness(projectPath),
    // CP-stm-086 D7: maintenance Task 5 starts the background run; it receives no provider.
    startSessionIndexRun: (trigger, options) => sessionIndexRunner.start(trigger, options),
    // CP-stm-086 D8/D14: backup jobs belong to this instance; disposal terminates their Workers.
    backupOwner: instanceOwner,
    backgroundSignal: backgroundAbort.signal,
    backupLifetime: host?.backupLifetime,
    // Release item D, round 10 (review R9-01): the file this project's connections are on; the periodic backup
    // Worker writes to, copies and records only that file.
    source,
    // CP-stm-094 A8: the current work-blocking federation fault, recomputed (with a live binding
    // recheck) at each delivery opportunity, so a self-recovered condition is never reported.
    federationFault: () => {
      if (federationDb) ownFederationBinding(federationDb);
      const fault = federationFaultText(federation);
      return fault ? { key: `federation:${instanceOwner}:${fault.cause}`, text: fault.text } : null;
    },
    // CP-stm-094 A7: maintenance's lazy, nonblocking retry of a lock-deferred refresh.
    federationRefresh: () => retryDeferredRegistration(federation, federationDb, ownRegistration),
    // CP-stm-094 C: the one backup endpoint, fixed here with the handle it describes.
    federationEndpoint: federationDb && workspaceRoot ? { root: workspaceRoot, dbPath: federationDb.filename } : null,
  });

  // ─── System Instruction Handler (§2.6) ────────
  // CP-050: pass resolvedConfig so governance keys (state_update_agents/sams_excluded_agents)
  // are read from the in-memory config, not the (now config-free) project_meta. This is the
  // fix for the live state_update_agents staleness bug (DD-N5, 1b).
  const systemInstructionHandler = new SystemInstructionHandler(db, resolvedConfig);
  const stateUpdateAgentsConfig = systemInstructionHandler.getConfig();

  // ─── File Indexing Pipeline Init (§3.22, CP-018, Fix-3, CP-022.13) ───
  // CP-022.13: Defer file scan + watcher to avoid blocking OpenCode startup.
  // File indexing is supplementary — injection works without it.
  // The fileWatcher field is set asynchronously after the deferred init completes.
  // CP-stm-086 D15/N5 (files/startup.ts): yields between the scan, the initial flush and the
  // orphan cleanup, with disposal checks; once per project per process (D14 'file-index').
  let fileWatcher: FileWatcher | null = null;

  schedule('file-startup', 0, () => {
    if (backgroundAbort.signal.aborted) return;
    return runFileIndexStartup({
      db,
      projectPath,
      config: {
        // File config resolved from sams.json (§2.4)
        file_include_patterns: resolvedConfig.file_include_patterns,
        file_exclude_patterns: resolvedConfig.file_exclude_patterns,
        file_scope_exclude_patterns: resolvedConfig.file_scope_exclude_patterns,
        file_scope_allow_patterns: resolvedConfig.file_scope_allow_patterns,
        file_category_suffixes: resolvedConfig.file_category_suffixes,
        file_authority_patterns: resolvedConfig.file_authority_patterns,
        file_index_code_extensions: resolvedConfig.file_index_code_extensions,
        file_index_max_bytes: resolvedConfig.file_index_max_bytes,
      },
      embeddingProvider: backgroundEmbeddingProvider,
      vecAvailable: vecLoaded,
      owner: instanceOwner,
      signal: backgroundAbort.signal,
      embeddingLifetime: host ? { signal: backgroundAbort.signal, claim: host.claim } : undefined,
      runOwned: host ? (kind, work) => runOwned(kind, work, host.claimLease ? [host.claimLease(dbPath, 'project_files')] : []) : undefined,
      watchFiles: host?.watchFiles,
      schedule: host ? (kind, delay, work) => schedule(kind, delay, work, host.claimLease ? [host.claimLease(dbPath, 'project_files')] : []) : undefined,
      onPendingEmbeddings: () => getEmbeddingRecovery(db)?.resume('startup'),
      // Set on state asynchronously (mutable reference — CP-022.13)
      setWatcher: (watcher) => { state.fileWatcher = watcher; },
    }).then(async outcome => {
      if (!backgroundAbort.signal.aborted && outcome === 'completed') {
        void getEmbeddingRecovery(db)?.resume('startup');
      }
      // CP-stm-113: after file startup, off the plugin-init path; yield before bounded retention writes.
      await new Promise(resolve => setTimeout(resolve, 0));
      await retainFileSearchObservations(db, resolvedConfig, backgroundAbort.signal);
    });
  }, host?.claimLease ? [host.claimLease(dbPath, 'project_files')] : []);
  // ─── Assemble state ────────────────────────────
  const state: SAMSPluginState = {
    client: null, // Set by samsPlugin() after init (CP-022.08)
    workspaceRoot,
    projectPath,
    dbPath,
    db,
    readDb,
    internalDb,
    federationDb,
    federationReadDb,
    federation,
    vecAvailable: vecLoaded,
    embeddingProvider,
    backgroundEmbeddingProvider,
    sessionDbPath,
    sessionDb,
    // The host's repository id for this path: metadata only since CP-stm-094 E (not scope).
    opencodeProjectId,
    sessionOwnership,
    sessionManager,
    messageHandler,
    systemInstructionHandler,
    stateUpdateAgentsConfig,
    fileWatcher,
    resolvedConfig,
    sessionPipeline,
    openCodeConfigDir,
    initialized: true,
    owner: instanceOwner,
    backgroundAbort,
    sessionIndexRunner,
    host, startupTimers, backgroundTasks,
    sessionRuntimeUnavailable: sessionRuntime?.unavailable,
  };

  pluginState = state;
  if (host?.modelWork !== false) {
  const embeddingRecovery = createEmbeddingRecoveryRuntime({
    db, aliases: [readDb, internalDb], dbPath, owner: instanceOwner,
    provider: backgroundEmbeddingProvider, vecAvailable: dbVecLoaded,
    signal: backgroundAbort.signal, watcher: () => state.fileWatcher, sessionRunner: recoverySessionRunner,
    ...(host ? {
      runOwned: (kind: string, work: () => Promise<import('../lifecycle/embedding-drains.js').EmbeddingDrainResult>) =>
        runOwned(kind, work, host.claimLease ? [host.claimLease(dbPath, 'state_entries')] : []),
      claim: host.claim,
      schedule: host.schedule,
    } : {}),
    // CP-stm-108: the computer's space selection; servability is stream A's (S6), nomic-only until it is composed.
    spaceSwitch: { selection: { gpuSpace: resolvedConfig.embedding_gpu_space, retiredSpaces: resolvedConfig.embedding_retired_spaces },
      mode: resolvedConfig.embedding_mode ?? 'gpu', canServe: canServeHere(backgroundEmbeddingProvider), vecLoaded: dbVecLoaded,
      backstopFederation: federationSelection.kind === 'selected' || federationSelection.kind === 'unavailable'
        ? { kind: 'configured', root: federationSelection.root } : { kind: 'none' } },
  });
  embeddingRecovery.start();
  }
  samsDebug.info('plugin', 'Init complete', {
    dbPath,
    vecAvailable: vecLoaded,
    federationAvailable: !!federationDb,
    federationState: federation.current.state,
    sessionDbAvailable: !!sessionDb,
    embeddingDevice: resolvedConfig.embedding_device,
    // Rev 33 / V-25 - content-free closed observation. Advisory only: silence
    // with diagnostics disabled proves nothing, and code already controlling
    // the realm can suppress or falsify this line.
    healthCarrier,
  });
  // CP-stm-122: no startup probe. Windows GPU/default modes measure; Linux explicit modes still suppress it.
  // The existing background abort is first at shutdown; a pending import also observes it before doing work.
  if (host?.modelWork !== false && shouldReadGpuFacts(process.platform, { mode: resolvedConfig.embedding_mode ?? 'gpu', source: resolvedConfig.embedding_mode_source ?? 'default' })) {
    const measure = async () => {
      if (backgroundAbort.signal.aborted) return;
      const { measureCudaGpu, measureVulkanGpu } = await import('../embedding/gpu-detection.js');
      if (backgroundAbort.signal.aborted) return;
      await measureCudaGpu({ environment, signal: backgroundAbort.signal });
      if (backgroundAbort.signal.aborted) return;
      if (process.platform === 'win32') await measureVulkanGpu({ environment, signal: backgroundAbort.signal });
    };
    void (host ? runOwned('gpu-detection', measure) : Promise.resolve().then(measure))
      .catch(() => { /* selection remains immutable; a later plugin start retries */ });
  }
  return state;
  } catch (error) {
    // v1 keeps Build N+2.1's startup failure behavior. Owned v2 setup alone unwinds here.
    if (host) {
      backgroundAbort.abort();
      try { releaseSingleFlightOwner(instanceOwner); } catch { /* still unwind handles */ }
      for (const connection of acquired.reverse()) {
        try { connection.close(); } catch { /* isolate close failures */ }
      }
    }
    throw error;
  }
}

// ─── Plugin Shutdown ────────────────────────────────────────

/**
 * Graceful shutdown (§2.7 Plugin shutdown).
 * 1. Flush session data and set ended_at
 * 2. WAL checkpoint
 * 3. Close all database connections
 */
export function shutdownPlugin(state?: SAMSPluginState): void | Promise<void> {
  const s = state ?? pluginState;
  if (!s) return;
  // CP-stm-092 P4: closed on entry, so a second call (beforeExit after a signal, or a direct
  // call) is a no-op; this instance leaves the process-global signal record first.
  if (!s.initialized) return;
  s.initialized = false;
  try { s.signalDeregister?.(); } catch { /* ignore */ }

  samsDebug.info('plugin', 'Plugin shutdown starting');

  // CP-061 Partition C: readiness is process-local and root-scoped. A project
  // shutdown removes only its marker so other roots in the same process remain
  // isolated. Publication from successful hooks is intentionally a later phase.
  if (s.host?.readiness) s.host.readiness.release(s.projectPath);
  else clearSamsRuntimeReadiness(s.projectPath);

  // CP-stm-086 D14 shutdown order: (1) abort background runs — each stops at its next
  // slice, with nothing open; (2) the same abort terminates this instance's backup Workers
  // (backup-launcher.ts settles each job on it) and stops the file-index startup work at its
  // next yield; (3) release this instance's registry entries, so a surviving instance in the
  // process starts work at its next trigger; then the existing session flush, TRUNCATE
  // checkpoint and closes.
  try { s.backgroundAbort?.abort(); } catch { /* ignore */ }
  // Cancel timers and remove the DB adapter before release/checkpoint/close. Shutdown remains
  // synchronous; outstanding work rechecks the aborted signal before its next DB access.
  if (s.db) { try { getEmbeddingRecovery(s.db)?.dispose(); } catch { /* ignore */ } }
  try { flushQueryEmbeddingMisses(); } catch { /* logging cannot prevent shutdown */ }
  if (!s.host && s.owner) {
    try { releaseSingleFlightOwner(s.owner); } catch { /* ignore */ }
  }

  // 0. Stop file watcher
  if (s.fileWatcher) {
    try { s.fileWatcher.stop(); } catch { /* ignore */ }
  }

  const close = () => {
  if (s.host && s.owner) {
    try { releaseSingleFlightOwner(s.owner); } catch { /* ignore */ }
  }

  // 1. Flush active sessions. A failed flush no longer stops the checkpoint and closes (CP-stm-092 P4).
  if (s.db) {
    try {
      s.sessionManager.shutdownSessions(s.db);
    } catch (error) {
      samsDebug.warn('plugin', 'shutdown session flush failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  // 2. WAL checkpoint
  if (s.db) {
    try {
      if (s.host?.teardownCheckpointNoWait) s.db.exec('PRAGMA busy_timeout = 0');
      s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint errors during shutdown
    }
  }

  // 3. Close databases (including cached target DBs — CP-028.10)
  if (s.host?.releaseTargetCache) s.host.releaseTargetCache();
  else closeCachedTargetDbs();
  try { s.sessionDb?.close(); } catch { /* ignore */ }
  try { s.internalDb?.close(); } catch { /* ignore */ }
  try { s.readDb?.close(); } catch { /* ignore */ }
  try { s.db?.close(); } catch { /* ignore */ }
  try { s.federationDb?.close(); } catch { /* ignore */ }
  try { s.federationReadDb?.close(); } catch { /* ignore */ }

  if (s === pluginState) {
    pluginState = null;
  }
  };
  if (s.host && s.backgroundTasks?.size) {
    return Promise.allSettled([...s.backgroundTasks]).then(close);
  }
  close();
}

// ─── system.transform identity resolution (CP-051 C3.2 / DD-2) ──────

/**
 * Shared system.transform identity-resolution + exclusion/fail-closed gating.
 *
 * Single source of truth for BOTH the legacy registerHooks and the modern samsPlugin
 * system.transform handlers (CP-051 requires C3.2 on both registrations — sharing this
 * function guarantees they behave identically and makes the gating unit-testable).
 *
 * Returns the instruction string to push onto output.system, or null to push NOTHING —
 * which covers two distinct cases:
 *   1. identified + excluded  → getInstructions() returns null (excluded agent),
 *   2. unidentified + subagent → fail-closed (DD-2): withhold rather than risk
 *      re-injecting an excluded subagent under an identity-resolution failure.
 *
 * Identity (C3.2): the session-tree node holds the 'unknown'/'primary' placeholder until
 * tool.execute.after labels it (Defect B). When the tree only has the placeholder, recover
 * the real identity from the most recent persisted user message (getLatestUserAgent), making
 * the gate independent of messages.transform ↔ system.transform hook ordering.
 *
 * @degradation
 *   (a) state.sessionDb null (e.g. an in-process MCP definition-scaffold handler call, which has
 *       no transport and is not exposed by the deployed plugin): getLatestUserAgent is skipped,
 *       so identity falls back to the session tree only — an unlabeled subagent stays
 *       'unknown'/'primary' (unidentified) and is gated by the fail-closed branch below.
 *   (b) state.sessionDb AND state.db both null: isSubagentSession cannot use its
 *       sessions.parent_session_id DB fallback, so an unidentified session with no tree-node
 *       parent is treated as PRIMARY (fail-OPEN — consistent with DD-2 "unidentified+primary →
 *       inject"). Only the tree-node parentSessionId signal remains available.
 */
export function resolveSystemInstructions(
  state: SAMSPluginState,
  sessionID: string | undefined,
): string | null {
  // Compute the instructions FIRST (unchanged CP-051 identity/exclusion logic), then run
  // the S3 first-live-session pipeline reconfirm (I4) in an isolated try/catch that can
  // NEVER alter the returned instructions. Throttled to once per process, then latched.
  const instructions = computeSystemInstructions(state, sessionID);
  try {
    if (state.sessionPipeline && state.sessionDb && !state.sessionPipeline.firstSessionChecked) {
      // Set-before-probe is intentional: the reconfirm runs exactly once per process,
      // even if the probe below throws (the outer try/catch swallows it).
      state.sessionPipeline.firstSessionChecked = true;
      probeSessionPipeline(state.sessionPipeline, state.sessionDb);
    }
  } catch {
    // S3 observation must never affect system.transform output.
  }
  return instructions;
}

/**
 * CP-stm-077: record OpenCode's native-compaction completion and saved-history removal
 * events into the session-keyed pending-signal map. Synchronous by design: the plugin's
 * event hook calls it before any await, so the signal is recorded before the host's
 * publication returns. Returns true when the event was one of these signals (the caller
 * then stops); every other event family (session.created, message.part.updated, …) falls
 * through to its existing handler. No selection, context creation or DB write happens here.
 */
export function recordHostSignal(
  state: Pick<SAMSPluginState, 'resolvedConfig' | 'sessionManager'>,
  event: { type?: string; properties?: { sessionID?: string } } | undefined,
): boolean {
  if (!state.resolvedConfig.hook_enabled) return false;
  const type = event?.type;
  if (type !== 'session.compacted' && type !== 'message.removed' && type !== 'message.part.removed') {
    return false;
  }
  const sessionId = event?.properties?.sessionID;
  if (!sessionId) return true;
  if (type === 'session.compacted') {
    state.sessionManager.markCompactionCompleted(sessionId);
    samsDebug.info('plugin', 'Native compaction completed — fresh selection due at next ordinary transform', { sessionId });
  } else {
    state.sessionManager.markHistoryRemoval(sessionId);
    samsDebug.debug('plugin', 'Saved-history removal — undo sync due at next ordinary transform', { sessionId, type });
  }
  return true;
}

/**
 * CP-stm-077: `experimental.session.compacting` marks only the native summarizing request.
 * Fresh selection waits for `session.compacted`; a stopped or failed summary publishes none.
 */
export function recordCompactionRequest(
  state: Pick<SAMSPluginState, 'resolvedConfig' | 'sessionManager'>,
  input: { sessionID?: string } | undefined,
): void {
  if (!state.resolvedConfig.hook_enabled) return;
  const sessionId = input?.sessionID;
  if (!sessionId) return;
  state.sessionManager.markCompactionRequest(sessionId);
  samsDebug.info('plugin', 'Native compaction starting — next transform is the summarizing request', { sessionId });
}

/**
 * Run the production system.transform behavior shared by modern and legacy
 * registrations. Returns true only when an instruction block was pushed.
 *
 * Readiness is published after that successful push and only when the same
 * dynamic evaluation observed exact adopted lifecycle authority. Safe
 * onboarding instructions may still be pushed pre-adoption without readiness.
 */
export function handleSystemTransform(
  state: SAMSPluginState,
  input: { sessionID?: string } | undefined,
  output: { system?: string[] } | undefined,
): boolean {
  if (!state.resolvedConfig.hook_enabled
      || !state.systemInstructionHandler
      || !Array.isArray(output?.system)) {
    return false;
  }

  const instructions = resolveSystemInstructions(state, input?.sessionID);
  if (!instructions) return false;

  output.system.push(instructions);
  if (hasAdoptedLifecycleAuthority(state.systemInstructionHandler.getMigrationStatus())) {
    try {
      if (state.host?.readiness) state.host.readiness.publish(state.projectPath, 'authority');
      else publishSamsRuntimeReadiness(state.projectPath);
    } catch (err) {
      samsDebug.warn('plugin', 'Runtime readiness publication failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return true;
}

function computeSystemInstructions(
  state: SAMSPluginState,
  sessionID: string | undefined,
): string | null {
  if (!state.systemInstructionHandler) return null;

  // CP-022.04: input carries no agent name — resolve from the session tree first.
  let agentName = getAgentNameForSession(sessionID ?? '', state.sessionManager);
  let identified = agentName !== 'unknown' && agentName !== 'primary';

  // CP-051 C3.2: placeholder → recover the real identity from the persisted user message.
  if (!identified && sessionID && state.sessionDb) {
    const latest = getLatestUserAgent(state.sessionDb, sessionID);
    if (latest) { agentName = latest; identified = true; }
  }

  // CP-stm-079 C-B3: tree first; cold classification uses OpenCode's authoritative parent.
  let sessionIsSubagent: boolean | undefined;
  if (sessionID) {
    const node = state.sessionManager.getSessionTree().get(sessionID);
    if (node) { sessionIsSubagent = node.parentSessionId != null; }
    else {
      const parentStatus = getSessionParentStatus(state.sessionDb, sessionID);
      if (parentStatus === 'child') sessionIsSubagent = true;
      else if (parentStatus === 'root') sessionIsSubagent = false;
      else if (state.sessionManager.isSubagentSession(sessionID, state.db ?? undefined)) sessionIsSubagent = true;
      // Unknown with no positive mirror stays undefined: the existing name heuristic.
    }
  }

  // CP-051 DD-2: fail-closed for an UNIDENTIFIED subagent (tree + sessions.parent_session_id
  // DB fallback). An identified-but-excluded agent is withheld below by getInstructions()→null.
  if (!identified && state.sessionManager.isSubagentSession(sessionID ?? '', state.db ?? undefined)) {
    // CP-051 FIX-L3: retain agent/subagent context — the §6a empirical proof inspects exactly
    // "which agent got what" at each decision point.
    samsDebug.warn('plugin', 'system.transform: unresolved subagent identity — failing closed (no instructions)', {
      sessionID, agentName, sessionIsSubagent, identified,
    });
    return null;
  }

  // CP-037: pass sessionID for session-ID injection into agent system instructions.
  const instructions = state.systemInstructionHandler.getInstructions(agentName, sessionIsSubagent, sessionID);
  // CP-051 FIX-L3: observability at the push/exclude decision (debug-level, cheap).
  if (instructions === null) {
    samsDebug.debug('plugin', 'system.transform: instructions excluded for agent', { sessionID, agentName, sessionIsSubagent });
  } else {
    samsDebug.debug('plugin', 'system.transform: instructions resolved', {
      sessionID, agentName, sessionIsSubagent, identified, bytes: instructions.length,
    });
  }
  return instructions;
}

/**
 * CP-stm-086 GPT recheck F08: the real-time indexing gate the event hooks apply (CP-040
 * project ownership; pipeline not `v2-suspected`; instance not disposed), as a function a
 * delayed busy retry re-runs before it touches either database.
 */
function realtimeRetryGate(state: SAMSPluginState, sessionId: string): () => boolean {
  const sessionDb = state.sessionDb;
  if (!sessionDb) return () => false;
  const samsDb = state.db;
  if (!samsDb) return () => false;
  return createRealtimeIndexGate({
    sessionDb,
    samsDb,
    ownership: state.sessionOwnership,
    sessionId,
    isActive: () => !state.backgroundAbort?.signal.aborted
      && !!state.db
      && state.sessionPipeline.status !== 'v2-suspected',
  });
}

// ─── Hook Registration (shared between plugin formats) ──────

/**
 * Register all SAMS hooks on a context object.
 * Used by the legacy registerPlugin format.
 */
function registerHooks(
  state: SAMSPluginState,
  hooks: Record<string, (...args: any[]) => any>,
): void {
  if (hooks['experimental.chat.system.transform']) {
    hooks['experimental.chat.system.transform'](
      (input: any, output: any) => {
        handleSystemTransform(state, input, output);
        return output;
      }
    );
  }

  if (hooks['experimental.chat.messages.transform']) {
    hooks['experimental.chat.messages.transform'](
      async (input: any, output: TransformOutput) => {
        if (state.messageHandler) {
          return await state.messageHandler.handleTransform(input, output);
        }
        return output;
      }
    );
  }

  if (hooks['event']) {
    hooks['event'](
      (input: { event: any }) => {
        const event = input?.event;
        if (event?.type === 'session.created') {
          // CP-022.07: session ID is at event.properties.info.id
          const sessionId = event?.properties?.info?.id;
          const parentId = event?.properties?.info?.parentID;
          if (sessionId && state.db) {
            state.sessionManager.getOrCreateSession(state.db, sessionId, state.projectPath);
          if (parentId) {
              state.sessionManager.addToSessionTree(parentId, sessionId, 'unknown', 'unknown', state.db ?? undefined);
            }
          }
        }

        // ─── Real-time session indexing (message.part.updated) ────
        // Index non-empty text parts into FTS5 + vec0 as they're written to OpenCode's DB.
        // Role-specific completion logic lives in indexSessionPart(): user text may lack
        // time.end, while assistant text must be complete before indexing.
        // ICM never modifies the DB — only the in-memory array in messages.transform.
        // Fire-and-forget: don't block the event hook on indexing.
        if (event?.type === 'message.part.updated'
          && state.db && state.sessionDb && state.resolvedConfig.hook_enabled) {
          const part = event?.properties?.part;
          if (part?.type === 'text' && part?.text) {
            // S3: pipeline flip — stop feeding stale V1 parts into the index (log once).
            if (state.sessionPipeline.status === 'v2-suspected') {
              if (!state.sessionPipeline.indexingSkipLogged) {
                state.sessionPipeline.indexingSkipLogged = true;
                samsDebug.warn('liveness', 'Skipping real-time session indexing — V1/V2 pipeline divergence (v2-suspected)', {
                  sessionId: part.sessionID,
                });
              }
              return;
            }

            // CP-stm-094 E (replacing CP-040's project id): fail closed unless the session is
            // admitted here - this start directory under recorded tenure, or an own certificate.
            const gate = realtimeRetryGate(state, part.sessionID ?? '');
            if (!gate()) {
              samsDebug.debug('plugin', 'Skipping session part not admitted to this project (legacy hooks)', { sessionId: part.sessionID });
              return;
            }

            // Fire-and-forget — async indexing must not block the event loop
            indexSessionPart({
              samsDb: state.db,
              sessionDb: state.sessionDb,
              part: {
                id: part.id ?? '',
                sessionID: part.sessionID ?? '',
                messageID: part.messageID ?? '',
                type: part.type,
                text: part.text,
                time: part.time,
              },
              embeddingProvider: state.embeddingProvider,
              vecAvailable: state.vecAvailable,
              ownership: state.sessionOwnership,
              eligible: gate,
            }).catch((err: unknown) => {
              samsDebug.warn('plugin', 'Real-time session indexing error (non-fatal)', {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }
      }
    );
  }

  if (hooks['tool.execute.after']) {
    hooks['tool.execute.after'](
      (input: any, output: any) => {
        // CP-022.09: subagent_type is in input.args, not output.metadata
        // Only update for non-Task tools (Task's subagent_type refers to child, not current session)
        const subagentType = input?.args?.subagent_type;
        if (input?.sessionID && subagentType && input?.tool !== 'task') {
          state.sessionManager.updateAgentName(
            input.sessionID, subagentType, state.db ?? undefined,
          );
        }
        if (input?.tool === 'task' && output?.metadata) {
          const callerSessionId = input.sessionID;
          // CP-022.09: sessionId (camelCase) in output.metadata
          const childSessionId = output.metadata?.sessionId;
          const agentName = input?.args?.subagent_type ?? 'unknown';
          const model = output.metadata?.model ?? 'unknown';
        if (callerSessionId && childSessionId) {
            state.sessionManager.addToSessionTree(callerSessionId, childSessionId, agentName, model, state.db ?? undefined);
            if (state.db) {
              try {
                const delegationId = `del_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const callerNode = state.sessionManager.getSessionTree().get(callerSessionId);
                const callerAgentName = callerNode?.agentName ?? 'primary';
                state.db.query(
                  `INSERT OR IGNORE INTO delegation_events (
                    delegation_id, session_id, caller_agent_id, callee_agent_id,
                    output_mode, outcome_status
                  ) VALUES (?, ?, ?, ?, 'unknown', 'completed')`
                ).run(delegationId, callerSessionId, callerAgentName, agentName);
              } catch (err) {
                samsDebug.warn('plugin', 'delegation_events insert failed (legacy hooks)', {
                  error: err instanceof Error ? err.message : String(err),
                  callerSessionId,
                  agentName,
                });
              }
            }
          }
        }
      }
    );
  }
}

// ─── OpenCode Plugin Function (§2.7) ────────────────────────

/**
 * The OpenCode Plugin entry point.
 * Conforms to Plugin type: (input: PluginInput) => Promise<Hooks>
 *
 * Returns Hooks including:
 * - tool: All 13 SAMS tools registered for global ToolRegistry
 * - Lifecycle hooks: system.transform, messages.transform, event, tool.execute.after
 *
 * Per Decision 57 / item 9: All tools registered globally. Role-based access
 * enforced via system instructions, not per-agent tool filtering.
 * sams_get_context is absent from OpenCode's callable tools: it exists only in the retained
 * MCP definition scaffold, which has no transport and is not exposed by the deployed plugin.
 */
/**
 * CP-062 §6.14 / C-11 — the narrow toast adapter.
 *
 * This is the ONLY component with a route to the client, which is why the
 * dependency is injected downward rather than reached for upward: neither the
 * realm guard nor `core/embedding-health.ts` can obtain a handle (provider
 * construction passes only `embedding_device`, and `NomicEmbeddingProvider`
 * takes only a device). Opportunistically importing plugin state from the
 * health module is prohibited — it would create hidden coupling and a circular
 * ownership path between `core/` and `plugin/`.
 *
 * The signature accepts ONLY a closed frozen payload: no arbitrary text, no
 * template, no interpolation. It feature-detects `client.tui?.showToast`,
 * dispatches DETACHED and never awaits to settlement — a hung event loop must
 * never convert a notification into a second stall — absorbs both late success
 * and late failure with no state change and no retry, and is total.
 *
 * Absence of a client or TUI surface leaves dispatch a silent no-op, which is
 * an expected, non-exceptional outcome.
 *
 * Call shape VERIFIED from the SDK: `@opencode-ai/sdk`'s `TuiShowToastData` is
 * `{ body?: { title?, message, variant, duration? } }`, so `{ body: payload }`
 * is correct. §6.14's frozen warning/info variants and 16,000 ms outage / 8,000
 * ms recovery durations match the host schema. (An earlier note here said the
 * shape could not be verified because the SDK was not vendored; it is vendored,
 * and the shape was checked.)
 *
 * AUDIT FINDING MF-12 — the adapter is CLOSED at runtime, not merely typed.
 * `FrozenToastPayload` is now the union of the five constants, but a type
 * cannot protect a boundary untyped callers reach, and §6.14 makes the adapter
 * closed rather than well-typed. A payload that is not one of the five frozen
 * constants BY IDENTITY is dropped. Dropping rather than throwing preserves
 * totality: this must never throw into the health module or containment.
 *
 * Exported so tests can drive the REAL adapter. The committed V-17 observed
 * only that the health module happened to pass a frozen constant in ordinary
 * flow; it never attempted an arbitrary payload and never called this function.
 */
export function createToastAdapter(client: unknown): ToastAdapter | null {
  // AUDIT FINDING R-05, as adjudicated by Rev 28. This previously ALWAYS
  // returned a function and feature-detected at dispatch time, so `samsPlugin`
  // always registered something — a NO-OP adapter in a headless process. §6.14
  // requires that absence of a client or TUI leave NOTHING registered, which is
  // only achievable by detecting here rather than inside the closure.
  //
  // The defect is the registration, NOT the claim. An earlier reading of this
  // finding held that a headless process "burned" its one claim on a dispatch
  // that never happened; Rev 28 rejects that. `toastClaimed` records that an
  // eligible transition atomically consumed its one-shot dispatch entitlement
  // and asserts nothing about delivery, so consuming it is correct regardless
  // of whether an adapter exists. SAMS cannot observe delivery in any case.
  const detectedTui = (client as { tui?: { showToast?: (request: unknown) => unknown } } | null | undefined)?.tui;
  if (typeof detectedTui?.showToast !== 'function') return null;

  return (payload: FrozenToastPayload): void => {
    try {
      if (!isFrozenToastPayload(payload)) return;
      // Re-read at dispatch rather than closing over the detected reference:
      // the handle could be torn down between registration and dispatch, and
      // this path must remain total.
      const tui = (client as { tui?: { showToast?: (request: unknown) => unknown } } | null | undefined)?.tui;
      const showToast = tui?.showToast;
      if (typeof showToast !== 'function') return;
      const dispatched = showToast.call(tui, { body: payload });
      // Detached: dispatched and abandoned. Never awaited.
      void Promise.resolve(dispatched).catch(() => { /* absorbed */ });
    } catch {
      /* absorbed - total, never throws into the health module or containment */
    }
  };
}

/** A project-owned route, deliberately independent of the process-global adapter. */
export function createLocalBrokerNotice(client: unknown): LocalBrokerNotice | undefined {
  const adapter = createToastAdapter(client);
  if (adapter === null) return undefined;
  return kind => adapter(FROZEN_TOAST_PAYLOADS[kind === 'unavailable'
    ? 'entered:broker_may_recover' : 'cleared:broker_may_recover']);
}

export async function samsPlugin(input: PluginInput): Promise<Hooks> {
  // ─── CP-062 §6.14 / C-11 — frozen initialization order, step (1) ───
  //
  // Construct and register the toast adapter BEFORE initializePlugin, because
  // initializePlugin constructs the embedding provider (step 3) and a claimed
  // toast must have somewhere to go by then. Health validation is step (2) and
  // lives inside initializePlugin, immediately before provider construction, so
  // it guards every path that builds a provider.
  //
  // The client is taken from `input.client`, NOT from SAMSPluginState. §6.14
  // cites SAMSPluginState (:75–95) as the source, but that field is null until
  // after initializePlugin returns — it is assigned a few lines below, and the
  // field's own comment says "Set by samsPlugin() after init" — so sourcing it
  // there would make the frozen order unsatisfiable.
  // R-05 — register ONLY when a usable TUI exists (§6.14). Registering a no-op
  // adapter is itself the violation: §6.14 requires that nothing be registered
  // when no client or TUI is present. Per Rev 28 this is NOT about the toast
  // claim — entitlement consumption is intentional and delivery-agnostic.
  const toastAdapter = createToastAdapter(input.client);
  if (toastAdapter !== null) registerToastAdapter(toastAdapter);

  let state: SAMSPluginState;
  try {
    state = initializePlugin({
      projectPath: input.directory ?? process.cwd(),
      acquireConfiguredRoster: () => acquireConfiguredRoster(input.client),
      onLocalBrokerNotice: createLocalBrokerNotice(input.client),
    });
  } catch (err) {
    // AUDIT FINDING SF-03 — CP-062 added a throw path into this PRE-EXISTING
    // general startup catch, which logs a raw message, a stack slice, and the
    // project directory. Under SAMS debug — precisely the privacy-child
    // configuration — a V-22 incompatible-health failure would therefore write
    // an absolute source stack and the project path into the SAMS log
    // (§11.3 item 15; §16.1 criterion 23).
    //
    // The health path takes a typed, content-free diagnostic instead. Every
    // other startup error keeps the existing diagnostic unchanged: CP-062 must
    // not broaden its footprint into unrelated startup behaviour, and the raw
    // detail is genuinely useful for the failures that predate this CP.
    //
    // The rethrow is preserved either way — V-22 requires initialization to
    // FAIL loudly, before any provider is constructed. The loud failure is the
    // report; the log line is not.
    if (err instanceof EmbeddingHealthIncompatibleError) {
      samsDebug.error('plugin', 'embedding_health_singleton_incompatible');
    } else {
      samsDebug.error('plugin', 'Plugin initialization FAILED', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split('\n').slice(0, 5).join(' | ') : undefined,
        directory: input.directory,
      });
    }
    throw err;
  }

  // Store client in plugin state (CP-022.08)
  state.client = input.client;

  // CP-022.12: Register shutdown handlers (OpenCode has no shutdown hook).
  // 'beforeExit' for normal exit (allows async), per instance. SIGINT/SIGTERM go through one
  // process-global handler pair shared by every SAMS module copy (CP-stm-092 P4,
  // signal-registry.ts): it defers to any other listener; otherwise it shuts down every registered
  // instance and ends the process the platform's ordinary way (POSIX re-raise, Windows exit(0)).
  // Shutdown closes DB connections, stops the file watcher, runs the WAL checkpoint.
  process.on('beforeExit', () => {
    shutdownPlugin(state);
  });
  state.signalDeregister = registerSignalCleanup(() => shutdownPlugin(state));

  // Create OpenCode tool definitions
  const tools = createOpenCodeTools({
    db: state.db!,
    readDb: state.readDb!,
    embeddingProvider: state.embeddingProvider,
    sessionManager: state.sessionManager,
    federationDb: state.federationDb,
    federationReadDb: state.federationReadDb,
    federation: state.federation,  // CP-stm-094 A: live federation facts for sams_status
    projectPath: state.projectPath,
    sessionDb: state.sessionDb,
    sessionOwnership: state.sessionOwnership,  // CP-stm-094 E4 (audit M-E4): listing shares the indexer's ownership
    vecAvailable: state.vecAvailable,
    resolvedConfig: state.resolvedConfig,  // CP-050: config authority for search/file/session limits + decay
    sessionPipeline: state.sessionPipeline,  // S3: liveness annotation on session_* tools
  });

  const stateManagerConfigHook = createWriteToolConfigHook({
    definitionMode: state.resolvedConfig.state_manager_definition,
    configDir: state.openCodeConfigDir,
    onFailure: message => (input.client as any).tui?.showToast?.({ body: {
      title: 'SAMS state-manager unavailable', message, variant: 'error', duration: 10000,
    } }),
  });
  return {
    tool: tools,

    config: stateManagerConfigHook,

    'experimental.chat.system.transform': async (input: any, output: any) => {
      // A real current blocker remains visible even with behavioral hooks switched off.
      if (stateManagerConfigHook.failure) output.system.push(stateManagerConfigHook.failure);
      samsDebug.debug('plugin', 'system.transform hook fired', { sessionID: input?.sessionID });
      if (handleSystemTransform(state, input, output)) {
        samsDebug.info('plugin', 'System instructions pushed', {
          bytes: output.system[output.system.length - 1]?.length ?? 0,
        });
      } else {
        samsDebug.debug('plugin', 'System instructions excluded or withheld', { sessionID: input?.sessionID });
      }
    },

    'experimental.chat.messages.transform': async (input: any, output: TransformOutput) => {
      samsDebug.debug('plugin', 'messages.transform hook fired', { messageCount: output?.messages?.length });
      if (state.messageHandler) {
        // CP-022.02/CP-022.15: handleTransform mutates output in-place.
        // Return value discarded by OpenCode (void hook) — do not return.
        await state.messageHandler.handleTransform(input, output);
      }
    },

    // CP-stm-078 §4.2: on a host with stored notices (output.notices present, H10), supply the
    // session's start block at the admission of its first real user message. No-op elsewhere.
    'chat.message': async (input: any, output: any) => {
      if (state.messageHandler) {
        await state.messageHandler.handleChatMessage(input, output);
      }
    },

    // CP-stm-078 §4.6: copy the delivery records the forked history carries; awaited by OpenCode.
    'experimental.session.forked': async (input: any) => {
      if (state.messageHandler) {
        await state.messageHandler.handleSessionForked(input);
      }
    },

    event: async (input: { event: any }) => {
      if (!state.resolvedConfig.hook_enabled) return;
      const event = input?.event;

      // ─── CP-stm-077: native compaction completed / saved history removed ────
      // Recorded synchronously (before any await) into the session-keyed pending-signal map,
      // whether or not a SessionContext exists; the next transform for that session acts on
      // them behind its gates. No selection or DB write happens here.
      if (recordHostSignal(state, event)) return;

      if (event?.type === 'session.created') {
        // CP-022.07: session ID is at event.properties.info.id, not event.session_id
        const sessionId = event?.properties?.info?.id;
        const parentId = event?.properties?.info?.parentID;
        samsDebug.info('plugin', 'session.created event received', { sessionId, parentId: parentId ?? 'none' });
        if (sessionId && state.db) {
          state.sessionManager.getOrCreateSession(state.db, sessionId, state.projectPath);
          // If parentID exists, this is a subagent session — add to session tree
          if (parentId) {
            state.sessionManager.addToSessionTree(parentId, sessionId, 'unknown', 'unknown', state.db);
          }
        }
      }

      // ─── Real-time session indexing (message.part.updated) ────
      // Index non-empty text parts into FTS5 + vec0 as they're written to OpenCode's DB.
      // Role-specific completion logic lives in indexSessionPart(): user text may lack
      // time.end, while assistant text must be complete before indexing.
      // ICM never modifies the DB — only the in-memory array in messages.transform.
      // Fire-and-forget: don't block the event hook on indexing.
      if (event?.type === 'message.part.updated'
        && state.db && state.sessionDb) {
        const part = event?.properties?.part;
        if (part?.type === 'text' && part?.text) {
          // S3: pipeline flip — stop feeding stale V1 parts into the index (log once).
          if (state.sessionPipeline.status === 'v2-suspected') {
            if (!state.sessionPipeline.indexingSkipLogged) {
              state.sessionPipeline.indexingSkipLogged = true;
              samsDebug.warn('liveness', 'Skipping real-time session indexing — V1/V2 pipeline divergence (v2-suspected)', {
                sessionId: part.sessionID,
              });
            }
            return;
          }

          // CP-stm-094 E (replacing CP-040's project id): fail closed unless the session is
          // admitted here - this start directory under recorded tenure, or an own certificate.
          const gate = realtimeRetryGate(state, part.sessionID ?? '');
          if (!gate()) {
            samsDebug.debug('plugin', 'Skipping session part not admitted to this project', { sessionId: part.sessionID });
            return;
          }

          indexSessionPart({
            samsDb: state.db,
            sessionDb: state.sessionDb,
            part: {
              id: part.id ?? '',
              sessionID: part.sessionID ?? '',
              messageID: part.messageID ?? '',
              type: part.type,
              text: part.text,
              time: part.time,
            },
            embeddingProvider: state.embeddingProvider,
            vecAvailable: state.vecAvailable,
            ownership: state.sessionOwnership,
            eligible: gate,
          }).catch((err: unknown) => {
            samsDebug.warn('plugin', 'Real-time session indexing error (non-fatal)', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
    },

    // CP-stm-077: pre-compaction hook marks ONLY the summarizing request. Fresh selection
    // waits for session.compacted (completion); a stopped or failed summary publishes none.
    'experimental.session.compacting': async (input: { sessionID: string }) => {
      recordCompactionRequest(state, input);
    },

    'tool.execute.after': async (input: any, output: any) => {
      if (!state.resolvedConfig.hook_enabled) return;
      samsDebug.debug('plugin', 'tool.execute.after fired', { tool: input?.tool, sessionID: input?.sessionID });
      // CP-022.09: subagent_type is in input.args (task arguments), not output.metadata
      // Only update agent name for non-Task tools. For Task tool, subagent_type refers to
      // the CHILD agent — updating the parent session's name would be incorrect.
      const subagentType = input?.args?.subagent_type;
      if (input?.sessionID && subagentType && input?.tool !== 'task') {
        state.sessionManager.updateAgentName(
          input.sessionID, subagentType, state.db ?? undefined,
        );
      }
      if (input?.tool === 'task' && output?.metadata) {
        const callerSessionId = input.sessionID;
        // CP-022.09: child session ID is output.metadata.sessionId (camelCase), not task_id/session_id
        const childSessionId = output.metadata?.sessionId;
        // CP-022.09: agent name from input.args.subagent_type, not output.metadata
        const agentName = input?.args?.subagent_type ?? 'unknown';
        const model = output.metadata?.model ?? 'unknown';
        if (callerSessionId && childSessionId) {
          samsDebug.info('plugin', 'Delegation detected', {
            callerSessionId,
            childSessionId,
            agentName,
            model,
          });
          state.sessionManager.addToSessionTree(callerSessionId, childSessionId, agentName, model, state.db ?? undefined);
          if (state.db) {
            try {
              const delegationId = `del_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              // callee = agentName (subagent_type — the delegated-to agent)
              // caller = current agent identity from session tree, or 'primary'
              const callerNode = state.sessionManager.getSessionTree().get(callerSessionId);
              const callerAgentName = callerNode?.agentName ?? 'primary';
              state.db.query(
                `INSERT OR IGNORE INTO delegation_events (
                  delegation_id, session_id, caller_agent_id, callee_agent_id,
                  output_mode, outcome_status
                ) VALUES (?, ?, ?, ?, 'unknown', 'completed')`
              ).run(delegationId, callerSessionId, callerAgentName, agentName);
            } catch (err) {
              samsDebug.warn('plugin', 'delegation_events insert failed', {
                error: err instanceof Error ? err.message : String(err),
                callerSessionId,
                agentName,
              });
            }
          }
        }
      }
    },
  };
}

// ─── Legacy Plugin Object (backward compat / testing) ───────

/**
 * Legacy plugin registration format.
 * Returns { name, onLoad, onUnload } for backward compatibility with tests
 * and any existing integration that uses this format.
 * New integrations should use samsPlugin() directly.
 */
export function registerPlugin(): {
  name: string;
  onLoad: (context: any) => void;
  onUnload?: () => void;
} {
  return {
    name: 'sams',
    onLoad(context: any) {
      const state = initializePlugin({
        projectPath: context?.cwd ?? process.cwd(),
      });
      if (context?.hooks) {
        registerHooks(state, context.hooks);
      }
    },
    onUnload() {
      shutdownPlugin();
    },
  };
}

// ─── _dev-registry Pseudo-Project (§8.6.6) ─────────────────

/**
 * Register _dev-registry as a pseudo-project in federation.db (§8.6.6).
 * - project_id: 'dtd-dev-registry'
 * - path: {WORKSPACE_ROOT}/_dev-registry
 * - Only registers if the _dev-registry directory exists on disk
 * - Creates .state directory for file indexing if missing
 * - Idempotent — safe to call multiple times
 */
export function registerDevRegistryPseudoProject(fed: Database, workspaceRoot: string): void {
  const devRegistryPath = join(workspaceRoot, '_dev-registry');

  // Only register if the directory actually exists
  if (!existsSync(devRegistryPath)) {
    return;
  }

  // CP-stm-094 audit M-D1: recognize the reserved folder's database BEFORE registering the fixed
  // ID, with the same rule a window started there applies. A fresh (absent or identity-less)
  // database receives the fixed identity first - the unchanged bootstrap - so the registration
  // is bound to an identity the file actually carries; conflicting metadata takes the typed
  // identity route with no ledger change. resolveTargetProject() also needs the file (Fix-6).
  const stateDir = join(devRegistryPath, '.state');
  const devDbPath = join(stateDir, 'sams.db');
  let identity = readProjectIdentity(devDbPath);
  const refuse = (disposition: 'conflict' | 'deferred', observedId: string | null, reason: string) =>
    new FederationIdentityError(disposition, {
      path: devRegistryPath, claimedId: '(automatic pseudo-project registration)', requestingId: DEV_REGISTRY_PROJECT_ID,
      observedId, reason,
    });
  if (identity.state === 'unreadable') {
    throw refuse('deferred', null, `The reserved _dev-registry database is unreadable (${identity.detail}); not registered`);
  }
  if (identity.state === 'absent' || (identity.uuid === null && identity.legacyId === null)) {
    try {
      if (!existsSync(stateDir)) {
        mkdirSync(stateDir, { recursive: true }); // bound-fs: dev-registry
      }
      const devDb = openDatabaseUnconfigured(devDbPath); // bound-fs: dev-registry
      try {
        // Release item D: classified before any pragma or write. An existing registry database without an identity
        // below this build's schema is not upgraded here unbacked, and a newer or foreign one is not touched; the
        // gate refuses them (logged below, not registered). A new one is created.
        assertNoUnbackedUpgrade(devDb, devDbPath);
        applyConnectionPragmas(devDb);
        const { migrationResult } = initializeProjectDatabase(devDb);
        // Review round 4 (SHOULD): no identity is written into a database whose migrations failed.
        if (!migrationResult.success) throw new SAMSError('MIGRATION_FAILED', `the _dev-registry database's migrations failed: ${migrationResult.error}`);
        writeFixedRegistryIdentity(devDb);
        devDb.query(
          "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('entry_sequence', '0', datetime('now'))"
        ).run();
      } finally {
        devDb.close();
      }
    } catch (err) {
      samsDebug.warn('plugin', 'Failed to create _dev-registry DB (non-fatal); not registered', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    identity = readProjectIdentity(devDbPath);
    if (identity.state !== 'identity') {
      throw refuse('deferred', null, 'The reserved _dev-registry database could not be read back after creation; not registered');
    }
  }
  const recognized = reservedFolderIdentity(identity.uuid, identity.legacyId);
  if (recognized.kind === 'conflict') {
    throw refuse('conflict', identity.uuid ?? identity.legacyId, recognized.reason);
  }

  // CP-stm-094 D8: (re-)register the fixed row when it is absent, inactive or at another path,
  // not only when absent. A different active claim at this path is resolved by registerProject's
  // verified-identity rules; a conflict throws and stays for the named route.
  const existing = fed.query<{ id: string; path: string; active: number }, [string]>(
    'SELECT id, path, active FROM projects WHERE id = ?'
  ).get(DEV_REGISTRY_PROJECT_ID);

  if (!existing || existing.active !== 1 || federationPathKey(existing.path) !== federationPathKey(devRegistryPath)) {
    registerProject(
      fed,
      DEV_REGISTRY_PROJECT_ID,
      devRegistryPath,
      DEV_REGISTRY_PROJECT_NAME,
    );
  }
}

// ─── Local identity recognition (CP-stm-094 D8) ────────────

const DEV_REGISTRY_PROJECT_NAME = 'DTD Dev Registry';

/**
 * What this project's local metadata says it is, decided BEFORE UUID generation and defaults.
 * `fixed`: the reserved `<workspace>/_dev-registry` folder carrying (or, `fresh`, about to receive)
 * the fixed registry identity. `conflict`: fixed/legacy metadata that cannot be reconciled
 * automatically — left exactly as it is for the named route. Otherwise `ordinary` (an unrelated
 * folder with the same basename included).
 */
export type LocalProjectIdentity =
  | { kind: 'ordinary' }
  | { kind: 'fixed'; fresh: boolean }
  | { kind: 'conflict'; reason: string };

export function inspectLocalProjectIdentity(db: Database, projectPath: string, workspaceRoot: string | null): LocalProjectIdentity {
  const rows = db.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id')",
  ).all();
  const uuid = rows.find(row => row.key === 'project_uuid')?.value ?? null;
  const projectId = rows.find(row => row.key === 'project_id')?.value ?? null;
  const fixedMarker = projectId === DEV_REGISTRY_PROJECT_ID;
  const atReservedPath = workspaceRoot !== null
    && federationPathKey(projectPath) === federationPathKey(join(workspaceRoot, '_dev-registry'));
  if (atReservedPath) return reservedFolderIdentity(uuid, projectId);
  // Either stored shape of the fixed identity (the marker alone, or the fixed UUID) is the registry's; outside the
  // selected reserved folder (or with dev_registry off, when no folder is reserved) it is never registered as ordinary.
  if ((fixedMarker && uuid === null) || uuid === DEV_REGISTRY_PROJECT_ID) {
    return { kind: 'conflict', reason: 'The fixed registry identity was found outside the selected reserved folder; its metadata was left unchanged' };
  }
  return { kind: 'ordinary' };
}

/**
 * The reserved folder's rule, shared by a window started there and the automatic pseudo-project
 * registration: the fixed UUID or fixed marker is the registry; no identity at all is fresh;
 * anything else (an ordinary UUID, another legacy project_id) is a conflict left unchanged.
 */
function reservedFolderIdentity(uuid: string | null, projectId: string | null): LocalProjectIdentity {
  if (uuid !== null) {
    return uuid === DEV_REGISTRY_PROJECT_ID
      ? { kind: 'fixed', fresh: false }
      : { kind: 'conflict', reason: 'The reserved _dev-registry folder carries an ordinary project UUID; its metadata was left unchanged' };
  }
  if (projectId === DEV_REGISTRY_PROJECT_ID) return { kind: 'fixed', fresh: false };
  if (projectId === null) return { kind: 'fixed', fresh: true };
  return { kind: 'conflict', reason: `The reserved _dev-registry folder carries legacy project_id ${projectId}; its metadata was left unchanged` };
}

/** The pseudo-project's existing fixed-ID initialization, for a fresh reserved database. */
function writeFixedRegistryIdentity(db: Database): void {
  db.query(
    "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('project_id', ?, datetime('now'))",
  ).run(DEV_REGISTRY_PROJECT_ID);
  db.query(
    "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('project_name', ?, datetime('now'))",
  ).run(DEV_REGISTRY_PROJECT_NAME);
}

// ─── Helpers ────────────────────────────────────────────────

/** Generate a project ID from the path (display name / backward compat) */
function resolveProjectId(projectPath: string): string {
  // Use the last path component as a simple project ID
  const parts = projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'default';
}

/**
 * Resolve or generate the SAMS-owned project UUID (CP-028.07).
 * On first startup: generate UUID v4, store as project_meta.project_uuid.
 * On subsequent startups: read UUID from project_meta.
 * This is the permanent, authoritative project identity.
 */
function resolveProjectUuid(db: Database): string {
  const existing = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?'
  ).get('project_uuid');
  if (existing) return existing.value;

  const uuid = crypto.randomUUID();
  db.query(
    "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('project_uuid', ?, datetime('now'))"
  ).run(uuid);
  return uuid;
}

/** Get project name from project_meta if available */
function resolveProjectName(db: Database): string | undefined {
  try {
    const row = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_name'`
    ).get();
    return row?.value;
  } catch {
    return undefined;
  }
}

/** Ensure required project_meta keys exist */
function ensureProjectMeta(db: Database, projectPath: string, seedIdentity = true): void {
  const projectId = resolveProjectId(projectPath);

  const defaults: [string, string][] = [
    ...(seedIdentity ? [['project_id', projectId], ['project_name', projectId]] as [string, string][] : []),
    // CP-050: hook_enabled (CONFIG, Change 3) and schema_version (vestigial — real
    // authority is the schema_migrations table, Change 5) are no longer seeded here.
    ['session_counter', '0'],
    ['entry_sequence', '0'],
    ['migration_status', 'not_started'],
    // CP-027: Backup tracking keys
    ['backup_change_counter', '0'],
    ['backup_count', '0'],
    ['primary_session_counter', '0'],
  ];

  for (const [key, value] of defaults) {
    db.query(
      `INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))`
    ).run(key, value);
  }
}
