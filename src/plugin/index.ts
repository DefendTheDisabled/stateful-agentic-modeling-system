/**
 * Module 8 — Plugin Entry Point (§2.7)
 * OpenCode plugin integration with hook registrations.
 *
 * ⚠ No onSessionStart/onSessionEnd hooks exist (HM-07-001)
 * ⚠ Hooks: system.transform, messages.transform, event→session.created, tool.execute.after
 * ⚠ messages.transform is self-sufficient for session detection (HM-07-002)
 * ⚠ DTD_ROOT discovery: SAMS_DTD_ROOT → walk parent dirs for .sams/ → single-project fallback
 * ⚠ Three database connections (HM-01-004)
 * ⚠ Plugin hooks are experimental and may change (HM-08-001)
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import {
  openDatabase,
  openReadonly,
  openInternal,
  loadExtensions,
} from '../core/database.js';
import { applySchema, applyVecSchema } from '../core/schema.js';
import { initializeProjectDatabase } from '../core/migrations.js';
import { openFederation, registerProject } from '../core/federation.js';
import {
  DEV_REGISTRY_PROJECT_ID,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INDEX_CODE_EXTENSIONS,
} from '../constants.js';
import { MockEmbeddingProvider } from '../write/embedding.js';
import { scanFilesystem, deleteFromManifest } from '../files/manifest.js';
import { FileWatcher } from '../files/watcher.js';
import type { EmbeddingProvider, SessionContext } from '../types.js';
import { SessionManager } from './session.js';
import { MessageHandler } from './message.js';
import type { TransformOutput } from './message.js';
import {
  SystemInstructionHandler,
} from './system-instructions.js';
import type { StateUpdateAgentsConfig } from './system-instructions.js';

// ─── Plugin State (Module-Level Singleton) ───────────────────

export interface SAMSPluginState {
  /** DTD root directory */
  dtdRoot: string | null;
  /** Project root (cwd) */
  projectPath: string;
  /** Project database path */
  dbPath: string;
  /** Write/internal connection */
  db: Database | null;
  /** Read-only connection for sams_sql read mode */
  readDb: Database | null;
  /** Internal connection for extension loading */
  internalDb: Database | null;
  /** Federation database */
  federationDb: Database | null;
  /** Whether sqlite-vec is available */
  vecAvailable: boolean;
  /** Embedding provider */
  embeddingProvider: EmbeddingProvider | null;
  /** Path to OpenCode session database */
  sessionDbPath: string | null;
  /** Read-only connection to OpenCode session DB (lazy, cached) */
  sessionDb: Database | null;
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

// ─── DTD_ROOT Discovery (§2.7) ──────────────────────────────

/**
 * Discover DTD root directory.
 * Precedence per §2.7:
 * 1. SAMS_DTD_ROOT env var
 * 2. Walk up from cwd looking for .sams/federation.db
 * 3. Walk up from cwd looking for .sams/ directory
 * 4. null (single-project mode, no federation)
 */
export function discoverDTDRoot(startDir?: string): string | null {
  // 1. Environment variable (highest priority)
  const envRoot = process.env.SAMS_DTD_ROOT;
  if (envRoot && existsSync(envRoot)) {
    return resolve(envRoot);
  }

  // 2-3. Walk parent directories
  let current = resolve(startDir ?? process.cwd());
  const root = dirname(current) === current ? current : undefined; // filesystem root guard

  while (true) {
    const samsDir = join(current, '.sams');

    // 2. Look for .sams/federation.db
    if (existsSync(join(samsDir, 'federation.db'))) {
      return current;
    }

    // 3. Look for .sams/ directory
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
 * 1. Discover DTD_ROOT
 * 2. Open/create federation DB
 * 3. Open 3 project database connections
 * 4. Load sqlite-vec extension
 * 5. Run migrations
 * 6. Initialize embedding provider
 * 7. Register project in federation
 * 8. Create message handler
 */
export function initializePlugin(options?: {
  projectPath?: string;
  embeddingProvider?: EmbeddingProvider | null;
}): SAMSPluginState {
  const projectPath = options?.projectPath ?? process.cwd();
  const dtdRoot = discoverDTDRoot(projectPath);

  // ─── Database paths ────────────────────────────
  const stateDir = join(projectPath, '.state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  const dbPath = join(stateDir, 'sams.db');

  // ─── Open databases (3 connections — HM-01-004) ─
  const db = openDatabase(dbPath);
  const readDb = openReadonly(dbPath);
  const internalDb = openInternal(dbPath);

  // ─── Load extensions on internal connection (HM-01-003) ─
  const { vecLoaded } = loadExtensions(internalDb);

  // ─── Run migrations (sets page_size if fresh) ──
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) {
    console.error('[SAMS] Migration failed:', migrationResult.error);
  }

  // ─── Apply vec schema if extension loaded ──────
  if (vecLoaded) {
    try {
      applyVecSchema(internalDb);
    } catch (err) {
      console.warn('[SAMS] Vec schema failed:', err instanceof Error ? err.message : String(err));
    }
  }

  // ─── Federation DB ─────────────────────────────
  let federationDb: Database | null = null;
  if (dtdRoot) {
    try {
      federationDb = openFederation(dtdRoot);
      // Register this project
      const projectId = resolveProjectId(projectPath);
      const projectName = resolveProjectName(db);
      registerProject(federationDb, projectId, projectPath, projectName);

      // ─── _dev-registry Pseudo-Project Registration (§8.6.6, §2.7 step 3) ─
      registerDevRegistryPseudoProject(federationDb, dtdRoot);
    } catch (err) {
      console.warn('[SAMS] Federation DB error:', err instanceof Error ? err.message : String(err));
    }
  }

  // ─── Embedding Provider ────────────────────────
  // Use provided provider or default to Mock for now
  // (NomicEmbeddingProvider requires model download — HM-08-006)
  const embeddingProvider = options?.embeddingProvider !== undefined
    ? options.embeddingProvider
    : new MockEmbeddingProvider();

  // ─── Session DB Discovery (§2.7 step 5b) ─────────
  // ⚠ OpenCode session DB at {XDG_DATA_HOME}/opencode/opencode.db
  // ⚠ Read-only connection — SAMS never writes to OpenCode's session DB
  // ⚠ Session tools degrade to "session database not found" if unavailable
  let sessionDbPath: string | null = null;
  let sessionDb: Database | null = null;
  const xdgDataHome = process.env.XDG_DATA_HOME
    || (process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? join(process.env.HOME ?? '', 'AppData', 'Local'))
      : join(process.env.HOME ?? '', '.local', 'share'));
  const candidatePath = join(xdgDataHome, 'opencode', 'opencode.db');
  if (existsSync(candidatePath)) {
    try {
      sessionDb = new Database(candidatePath, { readonly: true });
      sessionDb.exec('PRAGMA query_only = ON');
      sessionDb.exec('PRAGMA busy_timeout = 2000');
      sessionDbPath = candidatePath;
    } catch (err) {
      console.warn('[SAMS] Session DB open failed:', err instanceof Error ? err.message : String(err));
      sessionDb = null;
      sessionDbPath = null;
    }
  } else {
    console.info('[SAMS] OpenCode session DB not found — session tools will report "session database not found"');
  }

  // ─── Session Indexing Pipeline Init (§2.7 step 5c) ─
  // ⚠ Check session_embedding_cursor, queue background processing.
  // ⚠ Actual processing happens during maintenance cycles — just set the flag here.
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
    } catch (err) {
      console.warn('[SAMS] Session indexing cursor init failed:', err instanceof Error ? err.message : String(err));
    }
  }

  // ─── Session Manager ───────────────────────────
  const sessionManager = new SessionManager();

  // ─── Ensure project_meta has required keys ─────
  ensureProjectMeta(db, projectPath);

  // ─── Message Handler ───────────────────────────
  const messageHandler = new MessageHandler({
    db,
    embeddingProvider,
    sessionManager,
    projectPath,
    sessionDb,
    vecAvailable: vecLoaded,
  });

  // ─── System Instruction Handler (§2.6) ────────
  const systemInstructionHandler = new SystemInstructionHandler(db);
  const stateUpdateAgentsConfig = systemInstructionHandler.getConfig();

  // ─── File Indexing Pipeline Init (§3.22, CP-018, Fix-3) ───
  // Resolve file config from sams.json or use defaults
  // TODO: read sams.json overrides when config loading is implemented
  const fileIncludePatterns = DEFAULT_FILE_INCLUDE_PATTERNS;
  const fileExcludePatterns = DEFAULT_FILE_EXCLUDE_PATTERNS;
  const fileCategorySuffixes = DEFAULT_FILE_CATEGORY_SUFFIXES;
  const fileAuthorityPatterns = DEFAULT_FILE_AUTHORITY_PATTERNS;
  const fileCodeExtensions = DEFAULT_FILE_INDEX_CODE_EXTENSIONS;

  let fileWatcher: FileWatcher | null = null;
  try {
    // Run initial filesystem scan to populate manifest
    const scanResult = scanFilesystem(
      db, projectPath, fileIncludePatterns, fileExcludePatterns, fileCodeExtensions,
    );

    // Create and start file watcher
    fileWatcher = new FileWatcher({
      db,
      projectPath,
      excludePatterns: fileExcludePatterns,
      includePatterns: fileIncludePatterns,
      codeExtensions: fileCodeExtensions,
      embeddingProvider,
      categorySuffixes: fileCategorySuffixes,
      authorityPatterns: fileAuthorityPatterns,
    });

    // Remove deleted files from manifest (stale rows from offline deletions)
    for (const f of scanResult.deletedFiles) {
      deleteFromManifest(db, f);
    }

    // Queue dirty/new files for indexing
    for (const f of scanResult.newFiles) {
      fileWatcher.queueFile(f);
    }
    for (const f of scanResult.changedFiles) {
      fileWatcher.queueFile(f);
    }

    // Start watching for future changes
    fileWatcher.start();
  } catch (err) {
    console.warn(
      '[SAMS] File indexing pipeline init failed (non-fatal):',
      err instanceof Error ? err.message : String(err),
    );
    // File indexing is supplementary — continue without it
    fileWatcher = null;
  }

  // ─── Assemble state ────────────────────────────
  const state: SAMSPluginState = {
    dtdRoot,
    projectPath,
    dbPath,
    db,
    readDb,
    internalDb,
    federationDb,
    vecAvailable: vecLoaded,
    embeddingProvider,
    sessionDbPath,
    sessionDb,
    sessionManager,
    messageHandler,
    systemInstructionHandler,
    stateUpdateAgentsConfig,
    fileWatcher,
    initialized: true,
  };

  pluginState = state;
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

  // 3. Close databases
  try { s.sessionDb?.close(); } catch { /* ignore */ }
  try { s.internalDb?.close(); } catch { /* ignore */ }
  try { s.readDb?.close(); } catch { /* ignore */ }
  try { s.db?.close(); } catch { /* ignore */ }
  try { s.federationDb?.close(); } catch { /* ignore */ }

  s.initialized = false;
  if (s === pluginState) {
    pluginState = null;
  }
}

// ─── OpenCode Plugin Object ─────────────────────────────────

/**
 * The OpenCode plugin export.
 * Register hooks: system.transform, messages.transform, event (session.created), tool.execute.after
 */
export function registerPlugin(): {
  name: string;
  onLoad: (context: any) => void;
  onUnload?: () => void;
} {
  return {
    name: 'sams',

    onLoad(context: any) {
      // Initialize SAMS
      const state = initializePlugin({
        projectPath: context?.cwd ?? process.cwd(),
      });

      // Register hooks
      if (context?.hooks) {
        // system.transform — role-based SAMS instructions (§2.6)
        if (context.hooks['experimental.chat.system.transform']) {
          context.hooks['experimental.chat.system.transform'](
            (input: any, output: any) => {
              if (state.systemInstructionHandler && output?.system != null) {
                // Extract agent name from input metadata or default to 'primary'
                const agentName: string =
                  input?.agentName ??
                  input?.agent_name ??
                  input?.metadata?.agentName ??
                  'primary';

                // Derive sessionIsSubagent from session context when available.
                // OpenCode passes { sessionID, model } in the main chat path.
                // Check session tree for parent relationship (populated by
                // tool.execute.after hook and session.created event).
                let sessionIsSubagent: boolean | undefined;
                const sessionID: string | undefined = input?.sessionID;
                if (sessionID) {
                  const node = state.sessionManager.getSessionTree().get(sessionID);
                  if (node) {
                    sessionIsSubagent = node.parentSessionId != null;
                  }
                  // If node not found in tree, leave undefined → name-based fallback
                }

                output.system = state.systemInstructionHandler.transform(
                  String(output.system),
                  agentName,
                  sessionIsSubagent,
                );
              }
              return output;
            }
          );
        }

        // messages.transform — injection + activation (§2.6, §2.7)
        if (context.hooks['experimental.chat.messages.transform']) {
          context.hooks['experimental.chat.messages.transform'](
            async (input: any, output: TransformOutput) => {
              if (state.messageHandler) {
                return await state.messageHandler.handleTransform(input, output);
              }
              return output;
            }
          );
        }

        // event → session.created — confirmation (fire-and-forget async)
        if (context.hooks['event']) {
          context.hooks['event'](
            (event: any) => {
              if (event?.type === 'session.created' && event?.session_id && state.db) {
                // Idempotency-guarded — getOrCreateSession checks map membership
                state.sessionManager.getOrCreateSession(
                  state.db,
                  event.session_id,
                  state.projectPath,
                );
              }
            }
          );
        }

        // tool.execute.after — session tree detection + agent name update (§2.7, FIX-V4)
        if (context.hooks['tool.execute.after']) {
          context.hooks['tool.execute.after'](
            (result: any) => {
              // Update agent name when tool execution provides agent identity (FIX-V4)
              if (result?.sessionId && result?.metadata?.subagent_type) {
                state.sessionManager.updateAgentName(
                  result.sessionId,
                  result.metadata.subagent_type,
                  state.db ?? undefined,
                );
              }

              if (result?.tool?.name === 'task' && result?.metadata) {
                const callerSessionId = result.sessionId;
                const childSessionId = result.metadata?.task_id ?? result.metadata?.session_id;
                const agentName = result.metadata?.subagent_type ?? 'unknown';
                const model = result.metadata?.model ?? 'unknown';

                if (callerSessionId && childSessionId) {
                  state.sessionManager.addToSessionTree(
                    callerSessionId,
                    childSessionId,
                    agentName,
                    model,
                  );

                  // Write delegation_event to DB (HM-08-004)
                  if (state.db) {
                    try {
                      state.db.query(
                        `INSERT OR IGNORE INTO delegation_events (
                          session_id, child_session_id, agent_name,
                          output_mode, delegated_at
                        ) VALUES (?, ?, ?, 'unknown', datetime('now'))`
                      ).run(callerSessionId, childSessionId, agentName);
                    } catch {
                      // Non-critical — delegation tracking is informational
                    }
                  }
                }
              }
            }
          );
        }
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
 * - path: {DTD_ROOT}/_dev-registry
 * - Only registers if the _dev-registry directory exists on disk
 * - Creates .state directory for file indexing if missing
 * - Idempotent — safe to call multiple times
 */
export function registerDevRegistryPseudoProject(fed: Database, dtdRoot: string): void {
  const devRegistryPath = join(dtdRoot, '_dev-registry');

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
      console.warn(
        '[SAMS] Failed to create _dev-registry DB (non-fatal):',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ─── Helpers ────────────────────────────────────────────────

/** Generate a project ID from the path */
function resolveProjectId(projectPath: string): string {
  // Use the last path component as a simple project ID
  const parts = projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? 'default';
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
    ['schema_version', '1'],
    ['session_counter', '0'],
    ['entry_sequence', '0'],
    ['hook_enabled', 'true'],
  ];

  for (const [key, value] of defaults) {
    db.query(
      `INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))`
    ).run(key, value);
  }
}
