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

import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { shouldReadGpuFacts } from '../embedding/mode.js';
import { samsDebug } from '../core/debug.js';
import { bindRootExclusions, rootExclusionsFrom } from '../core/root-exclusions.js';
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
  retryDeferredRegistration, federationFaultText, describeFederationSource,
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
import { validateEmbeddingHealthSingleton } from '../core/embedding-health.js';
import type { FileWatcher } from '../files/watcher.js';
import { runFileIndexStartup } from '../files/startup.js';
import { retainFileSearchObservations } from './file-search-retention.js';
import type { ConfiguredRoster, EmbeddingProvider } from '../types.js';
import type { LocalBrokerNotice } from '../embedding/broker/provider.js';
import { ENTRY_TYPES } from '../types.js';
import { SessionManager } from './session.js';
import { MessageHandler } from './message.js';
import { SystemInstructionHandler } from './system-instructions.js';
import type { StateUpdateAgentsConfig } from './system-instructions.js';
import { resolveConfigDetailed, writeEffectiveConfigSnapshot, pruneConfigFromProjectMeta } from './config.js';
import type { SamsConfig } from './config.js';
import { installTemplates, logInstallResults, resolveOpenCodeConfigDir } from './installer.js';
import type { SessionOwnership } from '../session/session-directory.js';
import type { SessionIndexRunner } from '../session/session-index-contract.js';
import { createOwnerToken, releaseSingleFlightOwner } from '../core/single-flight-registry.js';
import { createEmbeddingRecoveryRuntime, prepareVectorRecoveryStartup } from '../lifecycle/embedding-recovery-runtime.js';
import { canServeHere } from '../lifecycle/space-switch.js';
import { canonicalFileIn, folderResolution, sameSourceLocation, sourceLocation, sourceProblem, type SourceLocation } from '../lifecycle/backup.js';
import { getEmbeddingRecovery } from '../lifecycle/embedding-recovery.js';
import { flushQueryEmbeddingMisses } from '../core/embedding-operational-log.js';
import { createLivenessState } from './liveness.js';
import type { SessionPipelineState } from './liveness.js';
import {
  clearSamsRuntimeReadiness,
  publishSamsRuntimeReadiness,
} from './runtime-readiness.js';
import type { SamsHostCapabilities } from '../host/v2/capabilities.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Plugin State ───────────────────

export interface SAMSPluginState {
  /** Optional host client; the native adapters take capabilities directly. */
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
 * Called from native setup or directly for testing.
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
  const track = (connection: Database): Database => {
    acquired.push(connection); host?.bindSearchCaches?.(connection);
    // Design audit SAMS-03: file reads and quote checks through this connection withhold the home's excluded folders.
    if (host?.rootExclusions) bindRootExclusions(connection, host.rootExclusions);
    return connection;
  };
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

  // The v2 host supplies its own session reader/index runtime. Initializers
  // used without that capability have no session store or runner to start.
  const sessionRuntime = host?.sessionRuntime?.({ db, dbPath, projectPath });
  const sessionDb = sessionRuntime?.db ?? null;
  const sessionDbPath = sessionRuntime?.path ?? null;
  const opencodeProjectId = sessionRuntime?.projectId ?? null;
  if (sessionDb) track(sessionDb);
  const sessionPipeline = sessionRuntime?.pipeline ?? createLivenessState();
  const sessionIndexRunner: SessionIndexRunner = sessionRuntime?.runner ?? {
    start: () => 'skipped_no_session_db',
    whenIdle: () => Promise.resolve(),
    resumePending: () => Promise.resolve(0),
  };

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
    sessionScopeReady: false, // Native custody is established by the host, not at shared initialization.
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
    // Design audit SAMS-03: the home's excluded folders inside this project; unplaceable, the index is not walked.
    let rootExclusions: string[];
    try { rootExclusions = rootExclusionsFrom(db, projectPath); }
    catch (error) {
      samsDebug.warn('plugin', 'File indexing init failed (non-fatal): the excluded folders could not be placed', { error: String(error) });
      return;
    }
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
        file_root_exclusions: rootExclusions,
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
    client: null,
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
    sessionOwnership: null,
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

  if (host?.modelWork !== false) {
  const embeddingRecovery = createEmbeddingRecoveryRuntime({
    db, aliases: [readDb, internalDb], dbPath, owner: instanceOwner,
    provider: backgroundEmbeddingProvider, vecAvailable: dbVecLoaded,
    signal: backgroundAbort.signal, watcher: () => state.fileWatcher, sessionRunner: sessionIndexRunner,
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
export function shutdownPlugin(s: SAMSPluginState): void | Promise<void> {
  // Closed on entry: a repeated disposal is a no-op.
  if (!s.initialized) return;
  s.initialized = false;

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
  };
  if (s.host && s.backgroundTasks?.size) {
    return Promise.allSettled([...s.backgroundTasks]).then(close);
  }
  close();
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
