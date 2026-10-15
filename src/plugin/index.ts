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
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { samsDebug } from '../core/debug.js';
import {
  openDatabase,
  openReadonly,
  openInternal,
  loadExtensions,
} from '../core/database.js';
import { applySchema, applyVecSchema } from '../core/schema.js';
import { initializeProjectDatabase } from '../core/migrations.js';
import { openFederation, openFederationReadonly, registerProject, deactivateStaleProjects, closeCachedTargetDbs } from '../core/federation.js';
import { SAMSError } from '../errors.js';
import {
  DEV_REGISTRY_PROJECT_ID,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INDEX_CODE_EXTENSIONS,
  EMBEDDING_BATCH_SIZE,
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  BACKUP_TIMEOUT_MS,
  BACKUP_BROTLI_MAX_SIZE,
} from '../constants.js';
import { MockEmbeddingProvider, createEmbeddingProvider } from '../write/embedding.js';
import {
  EmbeddingHealthIncompatibleError,
  isFrozenToastPayload,
  registerToastAdapter,
  validateEmbeddingHealthSingleton,
  type FrozenToastPayload,
  type ToastAdapter,
} from '../core/embedding-health.js';
import { scanFilesystem, deleteFromManifest } from '../files/manifest.js';
import { FileWatcher } from '../files/watcher.js';
import type { ConfiguredRoster, EmbeddingProvider, SessionContext } from '../types.js';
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
import { resolveConfig, writeEffectiveConfigSnapshot, pruneConfigFromProjectMeta } from './config.js';
import type { SamsConfig } from './config.js';
import { createOpenCodeTools } from './tools.js';
import { createWriteToolConfigHook } from './config-hook.js';
import { installTemplates, logInstallResults, resolveOpenCodeConfigDir } from './installer.js';
import { indexSessionPart, processSessionBatch, reconcileMissingSessionMessages, resolveOpenCodeProjectId, resolveOpenCodeDbPath, getLatestUserAgent, getSessionParentStatus } from '../session/index.js';
import { backfillFileEmbeddings, cleanupFileEmbeddingOrphans } from '../files/indexer.js';
import { backfillStateEntryEmbeddings, reconcileStateEntryEmbeddingStatus } from '../lifecycle/state-entry-backfill.js';
import { createLivenessState, probeSessionPipeline } from './liveness.js';
import type { SessionPipelineState } from './liveness.js';
import {
  clearSamsRuntimeReadiness,
  publishSamsRuntimeReadiness,
} from './runtime-readiness.js';
import { hasAdoptedLifecycleAuthority } from './lifecycle-authority.js';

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
  /** S3: V1/V2 session-pipeline liveness tripwire signal (plugin/liveness.ts) */
  sessionPipeline: SessionPipelineState;
  /** Plugin initialized flag */
  initialized: boolean;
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
 * Discover workspace root directory for federation.
 * Precedence per §2.7 / CP-028:
 * 1. Config-provided federation_root (already merged: project > global sams.json)
 * 2. SAMS_WORKSPACE_ROOT env var (+ deprecated SAMS_DTD_ROOT alias)
 * 3. Walk up from startDir looking for .sams/federation.db or .sams/
 * 4. null (single-project mode, no federation)
 */
export function discoverWorkspaceRoot(
  configFederationRoot?: string | null | false,
  startDir?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  // 1. Config-provided value (already merged: project > global) — trust explicit config
  if (configFederationRoot === null || configFederationRoot === false) return null;
  if (typeof configFederationRoot === 'string' && configFederationRoot.length > 0) {
    return resolve(configFederationRoot);  // Trust explicit config, don't require existsSync
  }

  // 2. Environment variable: SAMS_WORKSPACE_ROOT (+ deprecated SAMS_DTD_ROOT)
  const envRoot = environment.SAMS_WORKSPACE_ROOT ?? environment.SAMS_DTD_ROOT;
  if (envRoot && existsSync(envRoot)) {
    return resolve(envRoot);
  }

  // 3. Walk parent directories
  let current = resolve(startDir ?? process.cwd());
  const root = dirname(current) === current ? current : undefined; // filesystem root guard

  while (true) {
    const samsDir = join(current, '.sams');

    // Look for .sams/federation.db
    if (existsSync(join(samsDir, 'federation.db'))) {
      return current;
    }

    // Look for .sams/ directory
    if (existsSync(samsDir)) {
      return current;
    }

    // Move up
    const parent = dirname(current);
    if (parent === current) {
      // Reached filesystem root
      break;
    }
    current = parent;
  }

  // 4. Failure — single-project mode
  return null;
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
}

export function initializePlugin(options?: InitializePluginOptions): SAMSPluginState {
  const projectPath = options?.projectPath ?? process.cwd();
  const environment = options?.environment ?? process.env;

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
  const resolvedConfig = resolveConfig(projectPath, environment);

  // ─── Upgrade debug logger from config (OR with SAMS_DEBUG env var) ─
  // Must happen before ANY samsDebug calls to avoid losing early messages.
  samsDebug.configure({
    debug: resolvedConfig.debug,
    debug_verbose: resolvedConfig.debug_verbose,
  });

  samsDebug.info('plugin', 'Initializing SAMS plugin', { projectPath });

  const workspaceRoot = discoverWorkspaceRoot(resolvedConfig.federation_root, projectPath, environment);
  samsDebug.info('plugin', 'Workspace root discovery', { workspaceRoot: workspaceRoot ?? 'null (single-project mode)' });

  // ─── Database paths ────────────────────────────
  const stateDir = join(projectPath, '.state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  const dbPath = join(stateDir, 'sams.db');

  // ─── Ensure .state/ is in .gitignore ──────────
  // Standard plugin hygiene: don't commit database files to git.
  try {
    const gitignorePath = join(projectPath, '.gitignore');
    if (existsSync(gitignorePath)) {
      const content = readFileSync(gitignorePath, 'utf-8');
      if (!content.includes('.state/') && !content.includes('.state\\')) {
        appendFileSync(gitignorePath, '\n# SAMS database (auto-added by SAMS plugin)\n.state/\n');
        samsDebug.info('plugin', '.state/ added to .gitignore');
      }
    } else {
      // No .gitignore exists — create one with .state/
      writeFileSync(gitignorePath, '# SAMS database (auto-added by SAMS plugin)\n.state/\n');
      samsDebug.info('plugin', '.gitignore created with .state/');
    }
  } catch {
    // Non-fatal — .gitignore management is best-effort
  }
  samsDebug.info('plugin', 'Database paths resolved', { stateDir, dbPath });

  // ─── Startup compaction — BEFORE opening persistent connections ─
  // VACUUM requires exclusive access to truncate the file. The 3 persistent
  // connections held for SAMS's lifetime prevent runtime VACUUM from shrinking
  // the file. By running VACUUM on a temporary exclusive connection at startup
  // (before any persistent connections exist), we reclaim dead space from
  // prior sessions — deleted vec0 data, migration rebuilds, etc.
  //
  // This is the standard pattern for persistent-connection SQLite applications.
  // Maintenance WAL checkpoints (PASSIVE) run during Tier 1 maintenance, and
  // a TRUNCATE checkpoint runs at shutdown. Startup VACUUM handles file compaction.
  if (existsSync(dbPath)) {
    try {
      const tempDb = new Database(dbPath);
      try {
        // busy_timeout lets the checkpoint/VACUUM retry briefly if another
        // process (e.g. a second OpenCode instance) holds a lock.
        tempDb.exec('PRAGMA busy_timeout = 3000');

        // Load sqlite-vec on temp connection — VACUUM fails without it if vec0 tables exist
        try {
          const sqliteVec = require('sqlite-vec');
          tempDb.loadExtension(sqliteVec.getLoadablePath());
        } catch { /* vec0 may not be in use — proceed anyway */ }

        // Checkpoint FIRST — merge WAL into main file before measuring freelist.
        // Inspect result: [busy, log, checkpointed]. If busy > 0, WAL wasn't
        // fully merged — freelist measurement may undercount reclaimable space.
        const cpResult = tempDb.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as any;
        if (cpResult?.busy > 0) {
          samsDebug.warn('plugin', 'WAL checkpoint partially blocked — freelist may undercount', {
            busy: cpResult.busy, log: cpResult.log, checkpointed: cpResult.checkpointed,
          });
        }

        const beforePages = (tempDb.query('PRAGMA page_count').get() as any).page_count;
        const freePages = (tempDb.query('PRAGMA freelist_count').get() as any).freelist_count;

        if (freePages > 100) {
          // Only VACUUM if meaningful space to reclaim (>100 pages × 8KB = ~800KB)
          tempDb.exec('VACUUM');
          const afterPages = (tempDb.query('PRAGMA page_count').get() as any).page_count;
          samsDebug.info('plugin', 'Startup VACUUM complete', {
            beforePages,
            afterPages,
            freedPages: beforePages - afterPages,
          });
        }
      } finally {
        tempDb.close();
      }
    } catch (err) {
      samsDebug.warn('plugin', 'Startup compaction failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ─── Open databases (3 connections — HM-01-004) ─
  let db: Database;
  let readDb: Database;
  let internalDb: Database;
  try {
    db = openDatabase(dbPath);
    readDb = openReadonly(dbPath);
    internalDb = openInternal(dbPath);
    samsDebug.info('plugin', 'Database connections opened');
  } catch (err) {
    samsDebug.error('plugin', 'Failed to open databases', { error: err instanceof Error ? err.message : String(err), dbPath });
    throw err;
  }

  // ─── Load sqlite-vec on ALL connections that interact with vec0 tables ─
  // sqlite-vec is per-connection in SQLite — each connection needs the module
  // loaded to read from or write to vec0 virtual tables.
  // internalDb: creates vec0 DDL (schema)
  // db: writes embeddings to vec0 (backfill, write pipeline)
  // readDb: reads vec0 for search queries (hybrid search, file_search)
  const { vecLoaded } = loadExtensions(internalDb);
  if (vecLoaded) {
    const { vecLoaded: dbLoaded } = loadExtensions(db);
    const { vecLoaded: readLoaded } = loadExtensions(readDb);
    if (!dbLoaded || !readLoaded) {
      samsDebug.error('plugin', 'sqlite-vec failed on write/read connections', { dbLoaded, readLoaded });
    }
  }
  samsDebug.info('plugin', 'Extensions loaded', { vecAvailable: vecLoaded });

  // ─── Run migrations (sets page_size if fresh) ──
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) {
    samsDebug.error('plugin', 'Migration failed', { error: migrationResult.error });
    try { db.close(); } catch { /* ignore close failure during abort */ }
    try { readDb.close(); } catch { /* ignore close failure during abort */ }
    try { internalDb.close(); } catch { /* ignore close failure during abort */ }
    throw new SAMSError(
      'MIGRATION_FAILED',
      `SAMS database migration failed for ${dbPath}: ${migrationResult.error}`,
    );
  } else {
    samsDebug.debug('plugin', 'Migrations applied', { version: migrationResult.current_version, applied: migrationResult.applied });
  }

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
  try {
    const resetFiles = db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE embedding_status = 'in_progress'").run();
    const resetSessions = db.prepare("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status = 'in_progress'").run();
    if (resetFiles.changes > 0 || resetSessions.changes > 0) {
      samsDebug.info('plugin', 'Reset stuck in_progress embeddings', { files: resetFiles.changes, sessions: resetSessions.changes });
    }
  } catch { /* tables may not exist on first run */ }

  // Reset stuck/failed state entry embeddings — every startup is a fresh retry opportunity
  try {
    const resetStateEntries = db.prepare(
      `UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status IN ('in_progress', 'failed')
         AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
    ).run();
    if (resetStateEntries.changes > 0) {
      samsDebug.info('plugin', 'Reset stuck/failed state entry embeddings', { count: resetStateEntries.changes });
    }
  } catch { /* column may not exist on first run before migration */ }

  // ─── Federation DB ─────────────────────────────
  let federationDb: Database | null = null;
  let federationReadDb: Database | null = null;
  if (workspaceRoot) {
    try {
      federationDb = openFederation(workspaceRoot);
      try { federationReadDb = openFederationReadonly(workspaceRoot); }
      catch (error) { samsDebug.warn('plugin', 'Read-only federation connection unavailable', { error: String(error) }); }
      // Register this project using UUID (CP-028.07)
      const projectUuid = resolveProjectUuid(db);
      const projectName = resolveProjectName(db) ?? resolveProjectId(projectPath);
      registerProject(federationDb, projectUuid, projectPath, projectName);

      // ─── Orphaned project cleanup (CP-028.06) ─
      const deactivated = deactivateStaleProjects(federationDb);
      if (deactivated > 0) {
        samsDebug.info('plugin', 'Deactivated stale federation projects', { count: deactivated });
      }

      // ─── _dev-registry Pseudo-Project Registration (§8.6.6, §2.7 step 3) ─
      registerDevRegistryPseudoProject(federationDb, workspaceRoot);
    } catch (err) {
      samsDebug.warn('plugin', 'Federation DB error', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── Embedding Provider ────────────────────────
  // Production: NomicEmbeddingProvider with device auto-detection. `auto` is
  // WebGPU-first, then the platform GPU, then CPU: Windows webgpu → dml → cpu,
  // Linux webgpu → cuda → cpu, macOS webgpu → cpu (see getDeviceChain).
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
      : createEmbeddingProvider(resolvedConfig);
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
  // Align-B: honor OPENCODE_DB (via resolveOpenCodeDbPath) so SAMS reads the SAME
  // session DB the host writes — critical for the isolated v1.17.11 staging build
  // (OPENCODE_DB → opencode-migration.db) and correct at cutover (canonical opencode.db).
  const candidatePath = resolveOpenCodeDbPath(environment);
  if (candidatePath && existsSync(candidatePath)) {
    try {
      sessionDb = new Database(candidatePath, { readonly: true });
      sessionDb.exec('PRAGMA query_only = ON');
      sessionDb.exec('PRAGMA busy_timeout = 2000');
      sessionDbPath = candidatePath;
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
  if (sessionDb) {
    opencodeProjectId = resolveOpenCodeProjectId(sessionDb, projectPath);
    if (opencodeProjectId) {
      samsDebug.info('plugin', 'OpenCode project ID resolved', { opencodeProjectId });
    } else {
      samsDebug.warn('plugin', 'Could not resolve OpenCode project ID — session indexing will be skipped');
    }
  }

  // ─── S3: V1/V2 liveness tripwire init + boot probe (best-effort) ─
  // Message-layer divergence detector. Fail-safe default 'v1-live'; dormant at
  // the v1.17.11 pin. The boot probe can never break init (fully swallowed).
  const sessionPipeline = createLivenessState();
  if (sessionDb) {
    try {
      probeSessionPipeline(sessionPipeline, sessionDb);
    } catch {
      // Best-effort — the boot probe can never break init (matches I4's isolation).
    }
  }

  // ─── Session Indexing Pipeline Init (§2.7 step 5c) ─
  // ⚠ Seed cursor if first run, then run initial backfill to catch up on historical sessions.
  // ⚠ Real-time indexing handles new messages via event-driven indexSessionPart().
  // ⚠ This startup backfill catches sessions from before this OpenCode instance started.
  // ⚠ FTS5 indexing proceeds regardless of embedding model; vec0 requires model.
  if (sessionDb && db) {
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

      // Startup backfill: process ALL pending session messages from before this instance started.
      // CP-040: Full drain loop (not single-batch) with project scoping and fail-closed guard.
      // Deferred to avoid blocking plugin init — same pattern as file indexing (CP-022.13).
      const backfillDb = db;
      const backfillSessionDb = sessionDb;
      // §7.2c: STARTUP session drain → background. Fire-and-forget behind a setTimeout, with
      // no turn waiting on it, so it must not consume the foreground reservation §4.7 keeps
      // for interactive work.
      const backfillEmbedding = backgroundEmbeddingProvider;
      const backfillVec = vecLoaded;
      setTimeout(async () => {
        // CP-040: Fail-closed — no project ID means no session indexing
        if (!opencodeProjectId) {
          samsDebug.warn('plugin', 'Session backfill skipped — no OpenCode project ID');
          return;
        }
        // S3: skip startup session backfill when the V1/V2 pipeline has diverged (log once).
        if (sessionPipeline.status === 'v2-suspected') {
          if (!sessionPipeline.indexingSkipLogged) {
            sessionPipeline.indexingSkipLogged = true;
            samsDebug.warn('liveness', 'Skipping startup session backfill — V1/V2 pipeline divergence (v2-suspected)');
          }
          return;
        }
        try {
          const MAX_BATCHES = 200; // Safety cap — mirrors state entry backfill pattern
          let totalProcessed = 0;
          let totalFts = 0;
          let totalEmbedded = 0;
          let batchCount = 0;
          let batch;
          do {
            batch = await processSessionBatch({
              sessionDb: backfillSessionDb,
              samsDb: backfillDb,
              embeddingProvider: backfillEmbedding,
              batchSize: 128,
              vecAvailable: backfillVec,
              projectId: opencodeProjectId,
            });
            totalProcessed += batch.processed;
            totalFts += batch.ftsIndexed;
            totalEmbedded += batch.embedded;
            batchCount++;
            // Yield between batches to avoid monopolizing DB
            if (batch.fetched > 0) await new Promise(r => setTimeout(r, 50));
          } while (batch.fetched > 0 && batchCount < MAX_BATCHES);

          // CP-059: cursor-independent bounded repair for messages that may have
          // been skipped behind session_embedding_cursor (e.g. user text without
          // time.end or text parts that appeared after a cursor-advancing batch).
          const repaired = await reconcileMissingSessionMessages({
            sessionDb: backfillSessionDb,
            samsDb: backfillDb,
            embeddingProvider: backfillEmbedding,
            batchSize: 128,
            scanLimit: 2000,
            vecAvailable: backfillVec,
            projectId: opencodeProjectId,
          });

          if (totalProcessed > 0 || repaired.indexed > 0) {
            samsDebug.info('plugin', 'Startup session backfill complete', {
              processed: totalProcessed,
              ftsIndexed: totalFts,
              embedded: totalEmbedded + repaired.embedded,
              batches: batchCount,
              hitCap: batchCount >= MAX_BATCHES,
              repaired: repaired.indexed,
              repairScanned: repaired.scanned,
              repairFtsIndexed: repaired.ftsIndexed,
            });
          }
        } catch (err) {
          samsDebug.warn('plugin', 'Startup session backfill failed (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, 100); // Small delay to let plugin init complete first
    } catch (err) {
      samsDebug.warn('plugin', 'Session indexing cursor init failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ─── Startup state entry embedding backfill (Decision 72 — highest priority) ───
  // State entries get priority over sessions and files per Decision 72.
  // Deferred to avoid blocking plugin init — 200ms delay (after sessions at 100ms, before files at 500ms).
  if (backgroundEmbeddingProvider && vecLoaded) {
    const stateBackfillDb = db;
    // §7.2c: STARTUP state-entry drain → background. The guard reads the SAME façade the drain
    // uses, so a null provider cannot be checked on one handle and used on the other.
    const stateBackfillEmbed = backgroundEmbeddingProvider;
    setTimeout(async () => {
      try {
        // CP-stm-080 Part C: the drain claims only 'pending' rows, so a row claiming 'complete'
        // with no physical vector is re-queued here, immediately before it. Never throws.
        reconcileStateEntryEmbeddingStatus(stateBackfillDb, 'startup');
        let totalEmbedded = 0;
        let batchCount = 0;
        const BATCH_SIZE = EMBEDDING_BATCH_SIZE;
        const MAX_BATCHES = 200; // Safety cap

        while (batchCount < MAX_BATCHES) {
          const embedded = await backfillStateEntryEmbeddings(stateBackfillDb, stateBackfillEmbed, BATCH_SIZE);

          if (embedded === 0) {
            // Check if genuinely done or transient failure
            const pendingCount = stateBackfillDb.prepare(
              `SELECT COUNT(*) as c FROM state_entries
               WHERE embedding_status = 'pending' AND invalid_at IS NULL
                 AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
            ).get() as { c: number };
            // No more pending — done
            if (pendingCount.c === 0) break;
            // Pending remain but batch failed — stop (circuit breaker)
            samsDebug.warn('lifecycle', 'State entry backfill stopping — batch returned 0', {
              totalEmbedded,
              pendingRemaining: pendingCount.c,
            });
            break;
          }

          totalEmbedded += embedded;
          batchCount++;

          // Yield event loop between batches
          await new Promise(resolve => setTimeout(resolve, 50));
        }

        if (totalEmbedded > 0) {
          samsDebug.info('lifecycle', 'Startup state entry embedding backfill complete', {
            totalEmbedded,
            batchesCompleted: batchCount,
          });
        }
      } catch (err) {
        samsDebug.warn('lifecycle', 'Startup state entry embedding backfill failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, 200);
  }

  // ─── Session Manager ───────────────────────────
  const sessionManager = new SessionManager();

  // ─── Template File Installation (§2.7, installation.md) ───
  // Install/update SAMS template files (agents, skills, plugin) to OpenCode config dir.
  // Runs on every plugin load: compare-and-sync (missing → install, different → update, identical → skip).
  try {
    const installResults = installTemplates(resolveOpenCodeConfigDir(environment));
    logInstallResults(installResults);
  } catch (err) {
    samsDebug.warn('plugin', 'Template installation failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ─── Ensure project_meta has required keys ─────
  ensureProjectMeta(db, projectPath);

  // ─── Ensure project UUID exists (CP-028.07) ─────
  resolveProjectUuid(db);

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
    opencodeProjectId,  // CP-040: for session scoping in maintenance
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
    onRuntimeReady: () => publishSamsRuntimeReadiness(projectPath),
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
  let fileWatcher: FileWatcher | null = null;

  setTimeout(() => {
    try {
      // File config resolved from sams.json (§2.4)
      const fileIncludePatterns = resolvedConfig.file_include_patterns;
      const fileExcludePatterns = resolvedConfig.file_exclude_patterns;
      const fileCategorySuffixes = resolvedConfig.file_category_suffixes;
      const fileAuthorityPatterns = resolvedConfig.file_authority_patterns;
      const fileCodeExtensions = resolvedConfig.file_index_code_extensions;

      // Run initial filesystem scan to populate manifest
      const scanResult = scanFilesystem(
        db, projectPath, fileIncludePatterns, fileExcludePatterns, fileCodeExtensions,
      );
      samsDebug.info('files', 'Initial file scan complete', { newFiles: scanResult.newFiles.length, changedFiles: scanResult.changedFiles.length, deletedFiles: scanResult.deletedFiles.length });

      // Create and start file watcher
      const watcher = new FileWatcher({
        db,
        projectPath,
        excludePatterns: fileExcludePatterns,
        includePatterns: fileIncludePatterns,
        codeExtensions: fileCodeExtensions,
        // §7.2c: the WATCHER drain → background. Fire-and-forget on a 5 s interval with no
        // turn waiting on it, so it takes the background class rather than competing for the
        // foreground reservation §4.7 holds for interactive work.
        embeddingProvider: backgroundEmbeddingProvider,
        categorySuffixes: fileCategorySuffixes,
        authorityPatterns: fileAuthorityPatterns,
        vecAvailable: vecLoaded,           // CP-049 C-05 — gate the embed drain
      });

      // Remove deleted files from manifest (stale rows from offline deletions)
      for (const f of scanResult.deletedFiles) {
        deleteFromManifest(db, f);
      }

      // Queue dirty/new files for indexing
      for (const f of scanResult.newFiles) {
        watcher.queueFile(f);
      }
      for (const f of scanResult.changedFiles) {
        watcher.queueFile(f);
      }

      // Start watching for future changes
      watcher.start();

      // Set on state asynchronously (mutable reference — CP-022.13)
      state.fileWatcher = watcher;

      // Process the startup scan batch immediately so project_files chunks exist
      // before the deferred embedding backfill starts. Ongoing filesystem changes
      // still use the normal watcher debounce/interval pipeline.
      const initialFlushCount = watcher.flushPendingFiles();
      if (initialFlushCount > 0) {
        samsDebug.info('files', 'Initial file indexing flush complete', {
          processedFiles: initialFlushCount,
        });
      }

      // CP-049 C-06: drain ALL startup vec0 orphans in one pass — offline deletions
      // (purged above), section re-chunks/removals from edited files, and re-chunks from
      // the startup flushPendingFiles() itself all orphan virtual vec_project_files rows
      // (no FK cascade). Unconditional: one cheap SELECT…NOT IN, returns 0 when clean.
      const removedOrphans = cleanupFileEmbeddingOrphans(db);
      if (removedOrphans > 0) {
        samsDebug.info('files', 'Startup vec0 orphan drain', { removed: removedOrphans });
      }

      // ─── Startup file embedding backfill (Decision 72 priority) ───
      if (backgroundEmbeddingProvider && vecLoaded) {
        const backfillDb = db;
        // §7.2c: STARTUP file drain → background. Same guard/use pairing as the state drain.
        const backfillEmbed = backgroundEmbeddingProvider;
        setTimeout(async () => {
          try {
            let totalEmbedded = 0;
            let batchCount = 0;
            let consecutiveEmpty = 0;
            const BATCH_SIZE = EMBEDDING_BATCH_SIZE;
            const MAX_BATCHES = 500; // Safety cap: 64 × 500 = 32K chunks max
            const MAX_EMPTY_RETRIES = 3; // Stop after 3 consecutive zero-success batches
            const RETRY_DELAY_MS = 5000; // Wait 5s between retries (circuit breaker cooldown)

            // Process in batches until no more pending or cap reached
            while (batchCount < MAX_BATCHES) {
              const embedded = await backfillFileEmbeddings(backfillDb, backfillEmbed, BATCH_SIZE);

              if (embedded === 0) {
                // Check if there are actually pending items left
                const pendingCount = backfillDb.prepare(
                  "SELECT COUNT(*) as c FROM project_files WHERE embedding_status = 'pending'"
                ).get() as { c: number };

                if (pendingCount.c === 0) {
                  // Genuinely done — no more pending items
                  break;
                }

                // Items remain but batch failed (circuit breaker, timeout, etc.)
                consecutiveEmpty++;
                if (consecutiveEmpty >= MAX_EMPTY_RETRIES) {
                  samsDebug.warn('files', 'Startup backfill stopping — too many consecutive failures', {
                    totalEmbedded,
                    pendingRemaining: pendingCount.c,
                    consecutiveEmpty,
                  });
                  break;
                }

                // Wait for circuit breaker cooldown before retrying
                samsDebug.info('files', 'Batch returned 0 — waiting before retry', {
                  pendingRemaining: pendingCount.c,
                  retryIn: RETRY_DELAY_MS,
                  attempt: consecutiveEmpty,
                });
                await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
                continue;
              }

              // Successful batch — reset empty counter
              consecutiveEmpty = 0;
              totalEmbedded += embedded;
              batchCount++;

              // Log progress every 5 batches
              if (batchCount % 5 === 0) {
                samsDebug.info('files', 'Embedding backfill progress', {
                  totalEmbedded,
                  batchesCompleted: batchCount,
                });
              }

              // Yield event loop between batches — let message handlers and hooks
              // run without competing with the backfill. Without this, the backfill
              // monopolizes the event loop and causes noticeable latency on prompts.
              await new Promise(resolve => setTimeout(resolve, 50));
            }

            // Always log final status
            const finalPending = backfillDb.prepare(
              "SELECT COUNT(*) as c FROM project_files WHERE embedding_status = 'pending'"
            ).get() as { c: number };
            samsDebug.info('files', 'Startup embedding backfill complete', {
              totalEmbedded,
              batchesCompleted: batchCount,
              pendingRemaining: finalPending.c,
            });
          } catch (err) {
            samsDebug.warn('files', 'Startup embedding backfill failed (non-fatal)', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }, 500); // Delay: let file scan and session backfill settle first
      }
    } catch (err) {
      samsDebug.warn('plugin', 'File indexing init failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
      // File indexing is supplementary — continue without it
    }
  }, 0);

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
    vecAvailable: vecLoaded,
    embeddingProvider,
    backgroundEmbeddingProvider,
    sessionDbPath,
    sessionDb,
    opencodeProjectId,  // CP-040: for session scoping
    sessionManager,
    messageHandler,
    systemInstructionHandler,
    stateUpdateAgentsConfig,
    fileWatcher,
    resolvedConfig,
    sessionPipeline,
    initialized: true,
  };

  pluginState = state;
  samsDebug.info('plugin', 'Init complete', {
    dbPath,
    vecAvailable: vecLoaded,
    federationAvailable: !!federationDb,
    sessionDbAvailable: !!sessionDb,
    embeddingDevice: resolvedConfig.embedding_device,
    // Rev 33 / V-25 - content-free closed observation. Advisory only: silence
    // with diagnostics disabled proves nothing, and code already controlling
    // the realm can suppress or falsify this line.
    healthCarrier,
  });
  return state;
}

// ─── Plugin Shutdown ────────────────────────────────────────

/**
 * Graceful shutdown (§2.7 Plugin shutdown).
 * 1. Flush session data and set ended_at
 * 2. WAL checkpoint
 * 3. Close all database connections
 */
export function shutdownPlugin(state?: SAMSPluginState): void {
  const s = state ?? pluginState;
  if (!s) return;

  samsDebug.info('plugin', 'Plugin shutdown starting');

  // CP-061 Partition C: readiness is process-local and root-scoped. A project
  // shutdown removes only its marker so other roots in the same process remain
  // isolated. Publication from successful hooks is intentionally a later phase.
  clearSamsRuntimeReadiness(s.projectPath);

  // 0. Stop file watcher
  if (s.fileWatcher) {
    try { s.fileWatcher.stop(); } catch { /* ignore */ }
  }

  // 1. Flush active sessions
  if (s.db) {
    s.sessionManager.shutdownSessions(s.db);
  }

  // 2. WAL checkpoint
  if (s.db) {
    try {
      s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint errors during shutdown
    }
  }

  // 3. Close databases (including cached target DBs — CP-028.10)
  closeCachedTargetDbs();
  try { s.sessionDb?.close(); } catch { /* ignore */ }
  try { s.internalDb?.close(); } catch { /* ignore */ }
  try { s.readDb?.close(); } catch { /* ignore */ }
  try { s.db?.close(); } catch { /* ignore */ }
  try { s.federationDb?.close(); } catch { /* ignore */ }
  try { s.federationReadDb?.close(); } catch { /* ignore */ }

  s.initialized = false;
  if (s === pluginState) {
    pluginState = null;
  }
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
      publishSamsRuntimeReadiness(state.projectPath);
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

            // CP-040: Fail-closed — no project ID means no indexing
            if (!state.opencodeProjectId) return;

            // CP-040: Defensive — verify session belongs to current project (fail-closed)
            try {
              const sessionRow = state.sessionDb.query<{ project_id: string }, [string]>(
                'SELECT project_id FROM session WHERE id = ?'
              ).get(part.sessionID);
              if (!sessionRow || sessionRow.project_id !== state.opencodeProjectId) {
                samsDebug.debug('plugin', 'Skipping non-current-project session part (legacy hooks)', {
                  sessionId: part.sessionID,
                  sessionProject: sessionRow?.project_id,
                  currentProject: state.opencodeProjectId,
                });
                return;
              }
            } catch (err) {
              samsDebug.debug('plugin', 'Session ownership check failed — skipping indexing (legacy hooks)', {
                error: err instanceof Error ? err.message : String(err),
              });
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
  // Use 'beforeExit' for normal exit (allows async), plus SIGINT/SIGTERM for manual termination.
  // Closes DB connections, stops file watcher, runs WAL checkpoint.
  process.on('beforeExit', () => {
    shutdownPlugin(state);
  });
  const cleanup = () => {
    shutdownPlugin(state);
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // Create OpenCode tool definitions
  const tools = createOpenCodeTools({
    db: state.db!,
    readDb: state.readDb!,
    embeddingProvider: state.embeddingProvider,
    sessionManager: state.sessionManager,
    federationDb: state.federationDb,
    federationReadDb: state.federationReadDb,
    projectPath: state.projectPath,
    sessionDb: state.sessionDb,
    vecAvailable: state.vecAvailable,
    resolvedConfig: state.resolvedConfig,  // CP-050: config authority for search/file/session limits + decay
    sessionPipeline: state.sessionPipeline,  // S3: liveness annotation on session_* tools
  });

  return {
    tool: tools,

    config: createWriteToolConfigHook(),

    'experimental.chat.system.transform': async (input: any, output: any) => {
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

          // CP-040: Fail-closed — no project ID means no indexing
          if (!state.opencodeProjectId) return;

          // CP-040: Defensive — verify session belongs to current project (fail-closed)
          try {
            const sessionRow = state.sessionDb.query<{ project_id: string }, [string]>(
              'SELECT project_id FROM session WHERE id = ?'
            ).get(part.sessionID);
            if (!sessionRow || sessionRow.project_id !== state.opencodeProjectId) {
              samsDebug.debug('plugin', 'Skipping non-current-project session part', {
                sessionId: part.sessionID,
                sessionProject: sessionRow?.project_id,
                currentProject: state.opencodeProjectId,
              });
              return;
            }
          } catch (err) {
            samsDebug.debug('plugin', 'Session ownership check failed — skipping indexing', {
              error: err instanceof Error ? err.message : String(err),
            });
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

  // Check if already registered
  const existing = fed.query<{ id: string }, [string]>(
    'SELECT id FROM projects WHERE id = ?'
  ).get(DEV_REGISTRY_PROJECT_ID);

  if (!existing) {
    registerProject(
      fed,
      DEV_REGISTRY_PROJECT_ID,
      devRegistryPath,
      'DTD Dev Registry',
    );
  }

  // Ensure the .state directory and sams.db exist for file indexing
  // and resolveTargetProject() which requires the DB file to exist (Fix-6)
  const stateDir = join(devRegistryPath, '.state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  const devDbPath = join(stateDir, 'sams.db');
  if (!existsSync(devDbPath)) {
    try {
      const devDb = openDatabase(devDbPath);
      initializeProjectDatabase(devDb);
      // Set project_id in project_meta for this pseudo-project
      devDb.query(
        "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('project_id', ?, datetime('now'))"
      ).run(DEV_REGISTRY_PROJECT_ID);
      devDb.query(
        "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('project_name', 'DTD Dev Registry', datetime('now'))"
      ).run();
      devDb.query(
        "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES ('entry_sequence', '0', datetime('now'))"
      ).run();
      devDb.close();
    } catch (err) {
      samsDebug.warn('plugin', 'Failed to create _dev-registry DB (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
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
function ensureProjectMeta(db: Database, projectPath: string): void {
  const projectId = resolveProjectId(projectPath);

  const defaults: [string, string][] = [
    ['project_id', projectId],
    ['project_name', projectId],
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
