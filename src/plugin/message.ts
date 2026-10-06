/**
 * Module 8 — Message Handler (§2.7)
 * Handles messages.transform hook for Mode 1 injection and Mode 2 activation.
 *
 * CP-022: Rewritten for correct OpenCode message format:
 *   Messages are { info: Message; parts: Part[] }[]
 *   - info has: sessionID, role ('user'|'assistant'), id, agent
 *   - parts is a discriminated union: TextPart (type:'text'), ToolPart (type:'tool'), etc.
 *   - NO role:'system', NO role:'tool', NO tool_use/tool_result part types
 *
 * ⚠ MUTATION PATTERN (CP-022.02): Only in-place mutations are visible.
 *   output.messages.unshift(msg) — NOT output.messages = [msg, ...old]
 *   output.messages.push(msg) — NOT output.messages = [...old, msg]
 *
 * ⚠ messages.transform is self-sufficient for session detection (HM-07-002)
 * ⚠ Idempotency — check for existing injection before adding (HM-08-002)
 * ⚠ First call → Mode 1 injection. Subsequent → Mode 2 activation.
 * ⚠ Compaction and undo come from OpenCode's events (CP-stm-077): session.compacted →
 *   reset → re-select → re-inject; message.removed/message.part.removed → undo sync.
 *   Neither is inferred from markers or from the request array's length (ICM shortens it).
 * ⚠ Mode 2 is notification, NOT injection (HM-05-008)
 */

import { Database } from 'bun:sqlite';
import { samsDebug } from '../core/debug.js';
import type {
  EmbeddingProvider,
  SessionContext,
  ActivationResult,
  GetContextOutput,
  InjectionEntry,
  Turn,
  ActivationMode,
} from '../types.js';
import {
  ACTIVATION_KEYWORD_WINDOW,
  DEFAULT_ACTIVATION_MODE,
  DEFAULT_ACTIVATION_READ_TOOLS,
} from '../constants.js';
import type { BackupConfig } from '../lifecycle/backup.js';
import {
  incrementPrimarySessionCounter,
  checkAndRunBackup,
  checkCalendarCeiling,
  shouldBootstrapBackup,
  performBackup,
  checkFederationBackup,
} from '../lifecycle/backup.js';
import { stripSAMSMarkers } from '../activation/stimulus.js';
import { getContext } from '../injection/pipeline.js';
import { formatInjection } from '../injection/formatting.js';
import { checkActivation, resetInjectionLogForCompaction } from '../activation/engine.js';
import { shouldRunMaintenance, runProgrammaticMaintenance } from '../lifecycle/maintenance.js';
import { SessionManager } from './session.js';
import { parseExcludedAgents } from './system-instructions.js';
import type { SamsConfig } from './config.js';
import type { SessionPipelineState } from './liveness.js';
import {
  hasAdoptedLifecycleAuthority,
  readMigrationStatus,
} from './lifecycle-authority.js';
import { isAuthoredUserMessage, isUserWrittenTextPart } from '../session/notice-marker.js';

/** CP-stm-076: per-process sequence that makes injection message IDs unique. */
let injectionMessageSequence = 0;

// ─── Types ───────────────────────────────────────────────

/**
 * OpenCode message shape from messages.transform hook.
 * Messages are { info: Message; parts: Part[] }
 */
export interface OpenCodeMessage {
  info: {
    sessionID: string;
    role: 'user' | 'assistant';
    id: string;
    agent?: string;
    [key: string]: unknown;
  };
  parts: OpenCodePart[];
}

/**
 * Part discriminated union — covers TextPart, ToolPart, and catch-all.
 */
export type OpenCodePart =
  | { type: 'text'; text: string; [key: string]: unknown }
  | { type: 'tool'; tool: string; callID?: string; state?: { status?: string; input?: Record<string, unknown>; output?: string; [key: string]: unknown }; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

/** Transform output as passed by the hook system */
export interface TransformOutput {
  messages: OpenCodeMessage[];
  [key: string]: unknown;
}

// Keep legacy type alias for any external references
export type TransformMessage = OpenCodeMessage;

/** Core dependencies injected into the MessageHandler */
export interface MessageHandlerDeps {
  db: Database;
  embeddingProvider: EmbeddingProvider | null;
  sessionManager: SessionManager;
  projectPath: string;
  /** Federation database for cross-project notifications (§6.5 Step 3) */
  federationDb?: Database | null;
  /** Read-only connection to OpenCode session DB (for session indexing maintenance) */
  sessionDb?: Database | null;
  /** Whether sqlite-vec extension is available */
  vecAvailable?: boolean;
  /** Configured activation mode (default: 'disabled' — Mode 2 hibernated, CP-047; CP-016) */
  activationMode?: ActivationMode;
  /** Read-type tool whitelist for stimulus extraction (CP-016) */
  readToolWhitelist?: Set<string>;
  /** OpenCode project ID for session scoping (CP-040) */
  opencodeProjectId?: string | null;
  /** Master switch for SAMS hooks (§2.4 hook_enabled config key) */
  hookEnabled?: boolean;
  /** CP-027: Backup configuration */
  backupConfig?: BackupConfig;
  /** Project root directory (for backup path resolution) */
  projectRoot?: string;
  /**
   * CP-050 (REQUIRED — audit F1): Resolved in-memory config — the runtime authority for
   * newly-threaded Class B/C reads (injection budgets, decay, activation notification
   * budget). Required (not optional) for a compile-time guarantee that the live decision
   * path never silently falls through to snapshot/legacy/constants. The pre-extracted
   * activationMode/hookEnabled above remain the live read sites for their existing uses
   * (Opus F10).
   */
  resolvedConfig: SamsConfig;
  /**
   * S3 (OPTIONAL — by-reference): V1/V2 liveness signal. Its `.status` is read when
   * building MaintenanceOptions to gate ONLY the maintenance session-indexing task when
   * the pipeline has diverged (v2-suspected). By-reference so the status is live at
   * maintenance time.
   */
  sessionPipeline?: SessionPipelineState;
  /** Publish process-local readiness only after a successful adopted hook. */
  onRuntimeReady?: () => void;
}

// ─── MessageHandler ─────────────────────────────────────────

/**
 * Handles the messages.transform hook — injection, activation, post-compaction re-injection.
 *
 * Flow per §2.7:
 * 1. Extract sessionId from output.messages[0]?.info?.sessionID
 * 2. Get/create session context (self-sufficient — HM-07-002)
 * 3. Update last_activity_at
 * 4. First call (session_injected === false):
 *    a. Run injection (Mode 1 — internal getContext() context-assembly pipeline)
 *    b. Check maintenance: shouldRunMaintenance(sessionIndex) → runProgrammaticMaintenance
 *    c. Mark session_injected = true
 *    d. Prepend injection content via unshift (CP-022.02)
 * 5. Subsequent calls:
 *    a. Check for post-compaction re-injection need
 *    b. Run activation: checkActivation(db, message, role, sessionContext, recentMessages)
 *    c. If activation fires: append notification via push (CP-022.02)
 * 6. Return modified output (though callers use the mutated original)
 */
export class MessageHandler {
  private readonly deps: MessageHandlerDeps;
  private readonly readToolWhitelist: Set<string>;

  private readonly hookEnabled: boolean;

  /**
   * CP-051 C1.1: lowercase set of agents excluded from ALL SAMS injection/activation
   * (Defect A fix). Mirrors SystemInstructionHandler's exclusion source — both bridge the
   * resolved string[] config through parseExcludedAgents via JSON.stringify. Default set
   * ({associate-fresh, fresh}) applies when sams_excluded_agents is empty.
   */
  private readonly excludedAgents: Set<string>;

  constructor(deps: MessageHandlerDeps) {
    this.deps = deps;
    this.readToolWhitelist = deps.readToolWhitelist ?? new Set(DEFAULT_ACTIVATION_READ_TOOLS);
    this.hookEnabled = deps.hookEnabled ?? true;
    this.excludedAgents = parseExcludedAgents(JSON.stringify(this.deps.resolvedConfig.sams_excluded_agents));
  }

  /**
   * Process messages.transform: Mode 1 injection (first call) + Mode 2 activation (subsequent).
   * Mutates output.messages in-place (CP-022.02).
   */
  async handleTransform(
    _input: Record<string, unknown>,
    output: TransformOutput,
  ): Promise<TransformOutput> {
    // ─── Guard: hook_enabled master switch (§2.4) ──
    if (!this.hookEnabled) {
      return output;
    }

    const messages = output.messages;

    // ─── Guard: empty messages ──────────────────────
    if (!messages || messages.length === 0) {
      return output;
    }

    // ─── Extract sessionId (HM-07-002) ─────────────
    const sessionId = this.extractSessionId(messages);
    if (!sessionId) {
      // No sessionId available — cannot manage session context
      return output;
    }

    // ─── CP-stm-077: take the native-summary request marker ─────────
    // Taken as soon as the session is known and BEFORE the exclusion/lifecycle gates, and
    // kept for this invocation only: a summarizing transform that a gate withholds must not
    // leave the marker armed for the next ordinary request after a stopped summary.
    const summarizing = this.deps.sessionManager.takeCompactionRequest(sessionId);

    // ─── Get or create session context ─────────────
    let context: SessionContext;
    try {
      ({ context } = this.deps.sessionManager.getOrCreateSession(
        this.deps.db,
        sessionId,
        this.deps.projectPath,
      ));
    } catch (err) {
      // A missing/corrupt lifecycle store cannot establish SAMS authority.
      samsDebug.warn('message', 'Session/lifecycle lookup failed — failing closed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return output;
    }

    // Update last_activity_at (with periodic DB flush).
    // CP-051 FIX-M1: this MUST run BEFORE the exclusion / fail-closed gate. The excluded and
    // unidentified-subagent branches early-return below, but their transforms are still firing —
    // freezing last_activity_at would let a co-running closeOrphanSessions (4h inactivity
    // threshold) prematurely close the still-active session and mislabel its duration
    // (ended_at = started_at + 1h, since excluded sessions have zero injection_log evidence).
    // Advancing activity is correct (the session IS active) and reintroduces NO injection/activation.
    this.deps.sessionManager.updateLastActivity(sessionId, this.deps.db);

    // ─── CP-051: Identity resolution + exclusion / fail-closed gate ──────────
    // Defect A fix: the inject/activate path previously had NO exclusion gate, so excluded
    // agents (e.g. Associate-Fresh) received full Mode 1 + Mode 2. Resolve the real agent
    // identity from the messages (C1.2), label the session for EVERY identified agent (C2.1,
    // including excluded ones — fixes the primary_agent forensic mislabel and preserves
    // CP-034 join integrity), then gate BEFORE updateLastActivity + routing. One gate covers
    // Mode 1 + Mode 2 + compaction.
    const agentName = this.resolveAgentName(messages);                                   // C1.2
    if (agentName) {
      this.deps.sessionManager.setResolvedAgentName(sessionId, agentName, this.deps.db);  // C2.1
      if (this.excludedAgents.has(agentName.toLowerCase())) {
        // identified + excluded → withhold injection AND activation (no injection_log rows)
        samsDebug.info('message', 'Excluded agent — skipping Mode 1 + Mode 2', { sessionId, agentName });
        return output;
      }
      // identified + not excluded → fall through to routing.
    } else {
      // Identity unresolved (should never happen in production — DD-1). isSubagentSession (C1.4)
      // is computed lazily here only, so the common identified path skips its DB fallback query.
      if (this.deps.sessionManager.isSubagentSession(sessionId, this.deps.db)) {
        // DD-2: fail-closed for an UNIDENTIFIED subagent — a loud warning beats silently
        // re-contaminating an excluded subagent under message-shape drift.
        samsDebug.warn('message', 'UNRESOLVED subagent identity — failing CLOSED (no injection). Likely OpenCode message-shape drift; investigate resolveAgentName.', { sessionId });
        return output;
      }
      // unidentified + no subagent evidence → treat as primary (inject) + warn.
      samsDebug.warn('message', 'UNRESOLVED identity, no subagent evidence — treating as primary (injecting).', { sessionId });
    }

    // Increment message count (turn telemetry survives lifecycle suppression).
    context.message_count = (context.message_count ?? 0) + 1;

    // ─── CP-061: dynamic lifecycle authority gate ─────────────
    // Read on every transform after identity/session telemetry but before every
    // Mode 1/replay/compaction/Mode 2/critical path.
    const migrationStatus = readMigrationStatus(this.deps.db);
    const adopted = hasAdoptedLifecycleAuthority(migrationStatus);

    // ─── CP-stm-077: native summarizing request ─────────────
    // Precedes the lifecycle/resume awareness-reset side effect as well as selection: the
    // summary replays an already-cached block byte-identically (or adds none) and runs no
    // selection, awareness reset, activation or startup work. A non-adopted summary adds
    // nothing; the next ordinary transform handles the lifecycle boundary.
    if (summarizing) {
      if (adopted && context.cachedInjectionMarkdown) {
        output.messages.unshift(this.createInjectionMessage(context.cachedInjectionMarkdown, context.session_id));
      }
      samsDebug.info('message', 'Native summarizing request — cached block replayed unchanged, no selection or activation', {
        sessionId,
        adopted,
        replayed: Boolean(adopted && context.cachedInjectionMarkdown),
      });
      return output;
    }

    if (!adopted) {
      this.clearAuthoritativePayloadState(context);
      samsDebug.debug('message', 'Non-adopted lifecycle — authoritative SAMS payloads withheld', {
        sessionId,
        migrationStatus,
      });
      return output;
    }
    if (!this.ensureLifecycleAwarenessReset(context)) {
      // Exact lifecycle status cannot safely authorize a partial Mode 1 while
      // durable awareness still describes context from a prior process or a
      // withdrawn-authority interval. Retry on the next transform.
      context.samsLifecycleAdopted = false;
      this.clearAuthoritativePayloadMemory(context);
      samsDebug.warn('message', 'Adopted lifecycle blocked until awareness reset succeeds', {
        sessionId,
      });
      return output;
    }
    context.samsLifecycleAdopted = true;

    // ─── CP-stm-077: host signals, read only past the gates ─────────
    // Native compaction and saved-history removal come from OpenCode's own events
    // (session.compacted, message.removed, message.part.removed). Message-count changes are
    // not evidence of either: ICM shortens the request view without touching saved history.
    const pending = this.deps.sessionManager.peekPendingSignals(sessionId);

    // ─── First call: Mode 1 injection ──────────────
    // CP-035: Also treat as first call if session was resumed but cache is missing.
    // CP-051 C5.1: STRICT null check (not falsy). handleFirstCall now always assigns
    // cachedInjectionMarkdown a string — possibly '' when injection produces no content
    // (empty/degenerate DB) or on injection failure. An empty-string sentinel must NOT
    // re-route here every turn: doing so would re-run the pipeline + maintenance + the
    // CP-027 backup block, inflating primary_session_counter and corrupting backup
    // telemetry. Only a genuinely-absent cache (null) re-routes.
    // CP-stm-077: first-call precedes a pending completion or removal (undo → restart →
    // admission must not send one request without the block and prepend it later); the
    // first-call/resume path's own awareness reset covers both, so they are consumed here.
    if (!context.session_injected || (context.session_injected && context.cachedInjectionMarkdown == null)) {
      samsDebug.debug('message', 'Routing to handleFirstCall (Mode 1)', { sessionId });
      this.deps.sessionManager.consumePendingSignals(sessionId, { compactionRefresh: true, historyRemoval: true });
      return await this.handleFirstCall(output, context);
    }

    // ─── Subsequent calls ────
    // CP-stm-077: native compaction COMPLETED (session.compacted) → one awareness reset,
    // fresh Mode 1, activation. A removal pending in the same batch is covered by that reset.
    if (pending.compactionRefresh) {
      samsDebug.info('message', 'Native compaction completed — resetting awareness and selecting fresh state', { sessionId });
      this.deps.sessionManager.consumePendingSignals(sessionId, { compactionRefresh: true, historyRemoval: true });
      return await this.handleCompaction(output, context);
    }

    // CP-stm-077: saved messages/parts removed (undo cleanup) → existing coarse undo
    // synchronization once, then normal replay; activation skipped for this invocation.
    if (pending.historyRemoval) {
      this.deps.sessionManager.consumePendingSignals(sessionId, { historyRemoval: true });
      return this.handleHistoryRemoval(output, context);
    }

    // CP-035: Normal turn — replay cached Mode 1 injection + run Mode 2 activation.
    // Includes every ICM compression, large or small: neither is a compaction nor an undo.
    return await this.handleNormalTurn(output, context, messages);
  }

  /** Clear all state that could replay or suppress an authoritative payload later. */
  private clearAuthoritativePayloadState(context: SessionContext): void {
    // Each adopted→non-adopted boundary invalidates persistent awareness. A
    // freshly resumed process also needs this reset because its ephemeral Mode 1
    // cache no longer exists even when lifecycle status remains adopted.
    if (context.samsLifecycleAdopted === true
        || (context.samsLifecycleAdopted == null && context.isResumed)) {
      context.samsAwarenessResetCompleted = false;
    }
    this.ensureLifecycleAwarenessReset(context);
    context.samsLifecycleAdopted = false;
    this.clearAuthoritativePayloadMemory(context);
  }

  /**
   * Reset stale durable awareness once per lifecycle/process boundary.
   *
   * Failure is deliberately not latched: non-adopted turns retry, and an exact
   * adopted turn fails closed until this prerequisite succeeds.
   */
  private ensureLifecycleAwarenessReset(context: SessionContext): boolean {
    if (context.samsAwarenessResetCompleted == null) {
      context.samsAwarenessResetCompleted = !context.isResumed;
    }
    if (context.samsAwarenessResetCompleted) return true;

    try {
      resetInjectionLogForCompaction(this.deps.db, context.session_id);
      context.samsAwarenessResetCompleted = true;
      return true;
    } catch (err) {
      samsDebug.warn('message', 'Lifecycle awareness reset failed; authoritative payload remains blocked', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** Clear only ephemeral payload/activation state; preserve reset retry state. */
  private clearAuthoritativePayloadMemory(context: SessionContext): void {
    context.session_injected = false;
    context.cachedInjectionMarkdown = null;
    context.entries_loaded = 0;
    context.recentTurns = [];
    context.recent_term_windows.clear();
    context.last_critical_check_at = null;
    context.ignoreTracking?.clear();
  }

  /** Readiness publication is best-effort and must never break the host hook. */
  private signalRuntimeReady(): void {
    try {
      this.deps.onRuntimeReady?.();
    } catch (err) {
      samsDebug.warn('message', 'Runtime readiness publication failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Extract session ID from messages.
   * Per §2.7: `output.messages[0].info.sessionID`
   */
  extractSessionId(messages: OpenCodeMessage[]): string | null {
    if (messages.length === 0) return null;

    const firstMessage = messages[0];
    const sessionID = firstMessage?.info?.sessionID;
    if (sessionID) {
      return String(sessionID);
    }

    return null;
  }

  /**
   * CP-051 C1.2: Resolve the real agent identity for the current transform from the
   * messages array — the last user message's `info.agent`. This is OpenCode's own
   * lastUser mechanism (prompt.ts:326-332): the Task tool persists the child's first user
   * message carrying `agent = <agent name>` before the prompt loop, so the real subagent
   * name is present on output.messages at the FIRST transform (fixing Defect B at the
   * inject/activate path). Iterates from the end; skips SAMS's own injected blocks
   * (agent = 'sams', createInjectionMessage) and, CP-stm-078 §4.9, stored notices of any
   * producer. Returns null when no qualifying user message exists — a should-never-happen
   * tripwire in production (DD-1) that drives the fail-closed-for-subagents gate (DD-2).
   */
  private resolveAgentName(messages: OpenCodeMessage[]): string | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messages[i]?.info;
      const agent = info?.agent;
      if (isAuthoredUserMessage(info) && agent) {
        return agent;
      }
    }
    return null;
  }

  /**
   * Handle first messages.transform call for a session — Mode 1 injection.
   * Steps per §2.7, §6.5, and §3.16 step 1c:
   * 1. Check/run maintenance (BEFORE injection per SPEC §3.16 step 1c)
   * 2. Run injection pipeline (getContext)
   * 3. Mark session_injected = true
   * 4. Prepend injection to messages via unshift (CP-022.02)
   */
  private async handleFirstCall(
    output: TransformOutput,
    context: SessionContext,
  ): Promise<TransformOutput> {
    samsDebug.info('message', 'First call detected — starting injection pipeline', {
      sessionId: context.session_id,
      sessionIndex: context.session_index,
    });

    let runtimeSucceeded = false;
    try {
      // 1. Check/run maintenance BEFORE injection (§3.16 step 1c), but only
      // once per session. Lifecycle re-adoption rehydrates context; it is not a
      // second session start and must not duplicate maintenance/backup counters.
      if (!context.samsSessionStartupCompleted && shouldRunMaintenance(context.session_index)) {
        try {
           await runProgrammaticMaintenance(
            this.deps.db,
            context.session_index,
            {
              embeddingProvider: this.deps.embeddingProvider,
              sessionDb: this.deps.sessionDb,
              vecAvailable: this.deps.vecAvailable,
              federationDb: this.deps.federationDb,
              opencodeProjectId: this.deps.opencodeProjectId,  // CP-040
              sessionOrphanCloser: this.deps.sessionManager,  // CP-044
              config: this.deps.resolvedConfig,  // CP-050: passive decay authority
              sessionPipelineStatus: this.deps.sessionPipeline?.status,  // S3: skip session indexing if v2-suspected
            },
          );
        } catch (err) {
          samsDebug.warn('message', 'Maintenance error (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
        }
      }

      // 2. Run injection pipeline (Mode 1)
      const projectId = this.resolveProjectId();
      const injectionResult = await getContext(
        this.deps.db,
        {
          project_id: projectId,
          session_id: context.session_id,
          user_prompt: this.extractLatestUserPrompt(output.messages),
        },
        this.deps.embeddingProvider ?? undefined,
        context,
        this.deps.federationDb,
        this.deps.resolvedConfig,  // CP-050: injection budgets + decay authority
      );

      const tier1Count = injectionResult.metadata.tier_1_entries;
      const tier2Count = injectionResult.metadata.tier_2_entries;
      const tokensUsed = injectionResult.metadata.tokens_used;
      samsDebug.info('message', 'Entries selected for injection', {
        tier1: tier1Count,
        tier2: tier2Count,
        tokensUsed,
      });

      // 3. Mark session_injected
      context.session_injected = true;

      // Update session counters
      context.entries_loaded = tier1Count + tier2Count;

      // 4. Prepend injection content to messages via unshift (CP-022.02)
      const injectionMarkdown = this.formatInjectionPayload(injectionResult);
      if (injectionMarkdown) {
        // CP-035: Cache the formatted injection for ephemeral replay on normal turns
        context.cachedInjectionMarkdown = injectionMarkdown;

        const samsMsg = this.createInjectionMessage(injectionMarkdown, context.session_id);
        output.messages.unshift(samsMsg);
        samsDebug.info('message', 'Injection message unshifted and cached', { bytes: injectionMarkdown.length });
      } else {
        // CP-051 C5.1: empty-injection cold-start. Cache the empty-string sentinel so the
        // routing condition (strict null check) does NOT re-route every subsequent turn back
        // to handleFirstCall (re-running the pipeline + maintenance + the CP-027 backup block).
        context.cachedInjectionMarkdown = '';
        samsDebug.info('message', 'No injection content produced (empty or cold start) — caching empty sentinel');
      }
      runtimeSucceeded = true;
    } catch (err) {
      samsDebug.error('message', 'Injection pipeline failed', { error: err instanceof Error ? err.message : String(err) });
      // Even on error, mark injected to prevent repeated failures
      context.session_injected = true;
      // CP-051 C5.1: also set the empty-string sentinel here. Without it, an exception thrown
      // after session_injected=true but before the cache assignment leaves cachedInjectionMarkdown
      // null, perpetuating the cold-start re-route loop on every later turn (Kimi). Conditional
      // so a cache successfully set before a later throw is preserved.
      if (context.cachedInjectionMarkdown == null) {
        context.cachedInjectionMarkdown = '';
      }
    }

    // ─── CP-027: Primary session detection + backup check (fire-and-forget) ─
    // Runs AFTER injection so it doesn't delay session start.
    // Non-blocking — errors caught and logged.
    // CP-027 Rev 5.3: Resumed sessions skip counter increment and modulo trigger,
    // but still run calendar ceiling and bootstrap (time-based, not count-based).
    const backupConfig = this.deps.backupConfig;
    if (backupConfig && !context.samsSessionStartupCompleted) {
      try {
        const sessionTree = this.deps.sessionManager.getSessionTree();
        const treeNode = sessionTree.get(context.session_id);
        const isPrimary = !treeNode?.parentSessionId;

        if (isPrimary) {
          if (!context.isResumed) {
            // Genuinely new primary session — full backup logic
            const primaryCount = incrementPrimarySessionCounter(this.deps.db);
            samsDebug.debug('backup', 'Primary session detected', {
              sessionId: context.session_id,
              primaryCount,
              backupEnabled: backupConfig.enabled,
            });

            if (backupConfig.enabled) {
              const projectRoot = this.deps.projectRoot ?? this.deps.projectPath;
              const vecAvailable = this.deps.vecAvailable ?? false;

              // Bootstrap check (first backup ever for a DB with entries)
              if (shouldBootstrapBackup(this.deps.db)) {
                samsDebug.info('backup', 'Bootstrap backup triggered — first backup for existing DB');
                await performBackup(
                  this.deps.db, context.session_index, backupConfig,
                  projectRoot, vecAvailable, true,
                );
              }

              // Modulo trigger
              if (primaryCount % backupConfig.sessionInterval === 0) {
                await checkAndRunBackup(
                  this.deps.db, context.session_index, primaryCount,
                  backupConfig, projectRoot, vecAvailable,
                );
              }

              // Calendar ceiling trigger (independent of modulo)
              await checkCalendarCeiling(
                this.deps.db, context.session_index, backupConfig,
                projectRoot, vecAvailable,
              );

              // Federation piggyback
              if (this.deps.federationDb && this.deps.projectRoot) {
                const fedRoot = this.resolveFederationRoot();
                if (fedRoot) {
                  await checkFederationBackup(
                    this.deps.federationDb, backupConfig, fedRoot,
                  );
                }
              }
            }
          } else {
            // CP-027 Rev 5.3: Resumed session — skip counter increment and modulo trigger
            // BUT still run calendar ceiling and bootstrap (time-based, not count-based)
            samsDebug.debug('backup', 'Resumed primary session — skipping counter increment', {
              sessionId: context.session_id,
            });

            if (backupConfig.enabled) {
              const projectRoot = this.deps.projectRoot ?? this.deps.projectPath;
              const vecAvailable = this.deps.vecAvailable ?? false;

              // Bootstrap check still runs on resumes
              if (shouldBootstrapBackup(this.deps.db)) {
                samsDebug.info('backup', 'Bootstrap backup triggered on resumed session');
                await performBackup(
                  this.deps.db, context.session_index, backupConfig,
                  projectRoot, vecAvailable, true,
                );
              }

              // Calendar ceiling trigger still runs (time-based)
              await checkCalendarCeiling(
                this.deps.db, context.session_index, backupConfig,
                projectRoot, vecAvailable,
              );

              // Federation piggyback still runs
              if (this.deps.federationDb && this.deps.projectRoot) {
                const fedRoot = this.resolveFederationRoot();
                if (fedRoot) {
                  await checkFederationBackup(
                    this.deps.federationDb, backupConfig, fedRoot,
                  );
                }
              }
            }
          }
        }
      } catch (err) {
        samsDebug.warn('message', 'Backup check failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    context.samsSessionStartupCompleted = true;
    if (runtimeSucceeded) {
      this.signalRuntimeReady();
    }
    return output;
  }

  /**
   * Handle the first ordinary transform after a COMPLETED native compaction — reset the
   * awareness gate, re-select Mode 1, replay it, activate.
   * CP-stm-077: called only on OpenCode's `session.compacted` event (via the pending-signal
   * map), never from the pre-compaction hook (that marks the summarizing request) and never
   * from a message-count drop (ICM compression is not compaction).
   */
  private async handleCompaction(
    output: TransformOutput,
    context: SessionContext,
  ): Promise<TransformOutput> {
    let runtimeSucceeded = false;
    try {
      // Step 1: Reset injection_log — correct here because real compaction wipes context
      resetInjectionLogForCompaction(this.deps.db, context.session_id);

      // Step 2: Re-run Mode 1 injection (fresh getContext)
      const projectId = this.resolveProjectId();
      const injectionResult = await getContext(
        this.deps.db,
        {
          project_id: projectId,
          session_id: context.session_id,
          user_prompt: this.extractLatestUserPrompt(output.messages),
        },
        this.deps.embeddingProvider ?? undefined,
        context,
        this.deps.federationDb,
        this.deps.resolvedConfig,  // CP-050: injection budgets + decay authority
      );

      // Step 3: Update cache and prepend via unshift (CP-022.02)
      const injectionMarkdown = this.formatInjectionPayload(injectionResult);
      if (injectionMarkdown) {
        context.cachedInjectionMarkdown = injectionMarkdown;
        const samsMsg = this.createInjectionMessage(injectionMarkdown, context.session_id);
        output.messages.unshift(samsMsg);
        samsDebug.info('message', 'Post-compaction re-injection complete — cache updated', {
          bytes: injectionMarkdown.length,
        });
      }

      runtimeSucceeded = true;
    } catch (err) {
      samsDebug.error('message', 'Post-compaction re-injection failed', { error: err instanceof Error ? err.message : String(err) });
    }

    // Step 4: Run Mode 2 activation. output.messages is the same array SAMS just unshifted
    // into (not a pre-unshift snapshot); latest-user scans read from the end.
    const activation = await this.handleActivation(output, context, output.messages);
    if (runtimeSucceeded) {
      this.signalRuntimeReady();
    }
    return activation.output;
  }

  /**
   * CP-035: Handle normal turn — replay cached Mode 1 injection + run Mode 2 activation.
   * No getContext() call, no injection_log reset. The cached injection from first call
   * (or last compaction) is replayed ephemerally via unshift.
   */
  private async handleNormalTurn(
    output: TransformOutput,
    context: SessionContext,
    messages: OpenCodeMessage[],
  ): Promise<TransformOutput> {
    // Step 1: Replay cached Mode 1 injection (0ms — no DB interaction)
    const replayedAuthoritativePayload = Boolean(context.cachedInjectionMarkdown);
    if (context.cachedInjectionMarkdown) {
      const samsMsg = this.createInjectionMessage(
        context.cachedInjectionMarkdown,
        context.session_id,
      );
      output.messages.unshift(samsMsg);
    }

    // Step 2: Run Mode 2 activation. `messages` aliases output.messages, which now holds the
    // replayed block at index 0 (not a pre-unshift snapshot); latest-user scans read from the end.
    const activation = await this.handleActivation(output, context, messages);
    if (replayedAuthoritativePayload || activation.succeeded) {
      this.signalRuntimeReady();
    }
    return activation.output;
  }

  /**
   * CP-stm-077: saved history lost messages or parts (OpenCode `message.removed` /
   * `message.part.removed`, i.e. undo cleanup in ordinary use). Replay the cached block
   * unchanged, run the existing coarse undo synchronization once, and skip activation for
   * this invocation (today's policy). No Mode 1 re-selection.
   */
  private handleHistoryRemoval(
    output: TransformOutput,
    context: SessionContext,
  ): TransformOutput {
    const replayed = Boolean(context.cachedInjectionMarkdown);
    if (context.cachedInjectionMarkdown) {
      output.messages.unshift(this.createInjectionMessage(context.cachedInjectionMarkdown, context.session_id));
    }
    this.handleUndo(context);
    if (replayed) {
      this.signalRuntimeReady();
    }
    return output;
  }

  /**
   * Handle Mode 2 activation check on subsequent messages.transform calls.
   * CP-016: Builds Turn objects. Per §6.11: Runs activation check, appends notification if
   * triggered. CP-stm-077: undo is no longer inferred here from a shrinking array.
   */
  private async handleActivation(
    output: TransformOutput,
    context: SessionContext,
    messages: OpenCodeMessage[],
  ): Promise<{ output: TransformOutput; succeeded: boolean }> {
    samsDebug.debug('message', 'Activation check (subsequent call)', {
      sessionId: context.session_id,
      turnCount: context.message_count,
    });

    // Find the latest user message
    const latestUserMessage = this.findLatestUserMessage(messages);
    if (!latestUserMessage) {
      return { output, succeeded: false };
    }

    const messageText = this.getMessageText(latestUserMessage);
    if (!messageText) {
      return { output, succeeded: false };
    }

    // Build recent turns for turn-scoped detection (CP-016)
    const turns = this.getRecentTurns(messages);

    // Also build legacy recent messages for backward compat
    const recentMessages = this.getRecentUserMessages(messages);

    // Store turns in session context
    context.recentTurns = turns;

    try {
      const result = await checkActivation(
        this.deps.db,
        messageText,
        'user',
        context,
        recentMessages,
        turns,
        this.deps.embeddingProvider,
        this.deps.activationMode ?? DEFAULT_ACTIVATION_MODE,
        this.deps.vecAvailable ?? false,
        this.deps.resolvedConfig?.activation_notification_budget,  // CP-050 (1e): constant fallback in engine
        this.deps.resolvedConfig?.critical_monitor_enabled ?? true,  // CP-047 Rev 3: critical monitor (default ON)
      );

      if (result?.activated && result.notification_text) {
        samsDebug.info('message', 'Activation fired — notification pushed', {
          entryCount: result.entries?.length ?? 0,
          bytes: result.notification_text.length,
        });
        // Append activation notification via push (CP-022.02 — Mode 2 notification, HM-05-008)
        const notifMsg = this.createInjectionMessage(
          result.notification_text,
          context.session_id,
        );
        output.messages.push(notifMsg);
      } else {
        samsDebug.debug('message', 'Activation check — no notification', {
          activated: result?.activated ?? false,
          entryCount: result?.entries?.length ?? 0,
        });
      }
      return { output, succeeded: true };
    } catch (err) {
      samsDebug.warn('message', 'Activation error', { error: err instanceof Error ? err.message : String(err) });
      return { output, succeeded: false };
    }
  }

  /**
   * @deprecated CP-035: Replaced by event-based compaction detection + count heuristic.
   * Marker scanning was structurally broken — injections are ephemeral (never persisted
   * in OpenCode's session store), so markers are always absent, causing every turn to
   * route to handlePostCompaction and shredding the awareness gate.
   */
  // needsReInjection — REMOVED (CP-035)

  /**
   * The selection prompt: the latest user-written text (CP-stm-078 §4.9). Scans back over
   * authored user messages — not stored notices, not SAMS's own messages — and returns the
   * text of the first one that has user-written parts (non-synthetic, non-ignored), so a
   * notice, a synthetic Task return or a compaction continuation never ranks state.
   */
  extractLatestUserPrompt(messages: OpenCodeMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!isAuthoredUserMessage(msg?.info)) continue;
      const text = this.getUserWrittenText(msg);
      if (text) return text;
    }
    return undefined;
  }

  /**
   * Find the latest user message for activation. Skips stored notices and SAMS's own
   * messages (CP-stm-078 §4.9).
   */
  findLatestUserMessage(messages: OpenCodeMessage[]): OpenCodeMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isAuthoredUserMessage(messages[i]?.info)) {
        return messages[i];
      }
    }
    return null;
  }

  /**
   * Get recent user message texts for activation sliding window (legacy). Stored notices and
   * SAMS's own messages are not user messages here (CP-stm-078 §4.9).
   */
  getRecentUserMessages(messages: OpenCodeMessage[]): string[] {
    const userMessages: string[] = [];
    for (const msg of messages) {
      if (isAuthoredUserMessage(msg?.info)) {
        const text = this.getMessageText(msg);
        if (text) {
          userMessages.push(text);
        }
      }
    }
    return userMessages;
  }

  /**
   * Build Turn objects from the message array (§6.11.1, CP-016).
   * A turn starts with a user message and includes all subsequent messages
   * until the next user message. Returns the last ACTIVATION_KEYWORD_WINDOW turns.
   *
   * CP-022.03: Uses msg.info.role, iterates msg.parts for text/tool extraction.
   * CP-stm-078 §4.9: a stored notice or a SAMS message neither starts a turn nor joins one;
   * replies after a notice stay in the turn of the user message they answer.
   */
  getRecentTurns(messages: OpenCodeMessage[]): Turn[] {
    const turns: Turn[] = [];
    let currentTurn: Turn | null = null;

    for (const msg of messages) {
      const role = msg?.info?.role;

      if (role === 'user') {
        if (!isAuthoredUserMessage(msg.info)) continue;
        if (currentTurn) turns.push(currentTurn);
        const text = this.getMessageText(msg) ?? '';
        currentTurn = {
          turnIndex: turns.length,
          userMessage: text.length >= 10 ? stripSAMSMarkers(text) : text,
          toolCallArgs: [],
          assistantProse: [],
          readToolOutputs: [],
        };
      } else if (role === 'assistant' && currentTurn) {
        // Extract text and tool info from parts
        for (const part of (msg.parts ?? [])) {
          if (part.type === 'text' && 'text' in part && (part as any).text) {
            const stripped = stripSAMSMarkers((part as any).text);
            if (stripped.length >= 10) {
              currentTurn.assistantProse.push(stripped);
            }
          } else if (part.type === 'tool' && 'tool' in part) {
            const toolPart = part as { type: 'tool'; tool: string; state?: { status?: string; input?: Record<string, unknown>; output?: string } };
            const toolName = toolPart.tool ?? '';

            // Extract tool call args from input
            if (toolPart.state?.input) {
              const args = Object.values(toolPart.state.input)
                .filter((v): v is string => typeof v === 'string')
                .join(' ');
              if (args) {
                currentTurn.toolCallArgs.push(args);
              }
            }

            // Extract read-type tool outputs
            if (
              toolPart.state?.status === 'completed' &&
              toolPart.state?.output &&
              this.isReadTypeTool(toolName)
            ) {
              const output = toolPart.state.output;
              if (output.length >= 10) {
                currentTurn.readToolOutputs.push(stripSAMSMarkers(output));
              }
            }
          }
        }
      }
    }
    if (currentTurn) turns.push(currentTurn);

    return turns.slice(-ACTIVATION_KEYWORD_WINDOW);
  }

  /**
   * Check if a tool name is in the read-type whitelist (CP-016).
   */
  private isReadTypeTool(toolName: string): boolean {
    return this.readToolWhitelist.has(toolName);
  }

  /**
   * Undo synchronization: roll back activation awareness and clear stimulus state (§6.11.7).
   * CP-stm-077: triggered by OpenCode's removal events, not by a shrinking request array.
   * Coarse by design: the predicate does not know which removed messages carried which
   * notices, so it clears every activation/critical-monitor row of the session.
   */
  private handleUndo(context: SessionContext): void {
    // Coarse rollback of activation/critical-monitor awareness for the session
    this.deps.db.prepare(`
      UPDATE injection_log
      SET still_in_context = 0
      WHERE session_id = ?
        AND injection_type IN ('activation', 'critical_monitor')
    `).run(context.session_id);

    // Clear recent turns (will be rebuilt on next call)
    context.recentTurns = [];

    // Clear ignore tracking
    if (context.ignoreTracking) {
      context.ignoreTracking.clear();
    }

    samsDebug.info('message', 'Saved-history removal: activation awareness rolled back, stimulus window cleared', {
      sessionId: context.session_id,
    });
  }

  /**
   * Extract text content from an OpenCode message.
   * Iterates msg.parts, filters for type === 'text', joins text fields.
   * CP-022.03: No more msg.content access.
   */
  getMessageText(msg: OpenCodeMessage): string | null {
    const parts = msg?.parts;
    if (!parts || !Array.isArray(parts)) return null;

    const textParts = parts
      .filter(part => part.type === 'text' && 'text' in part && (part as any).text)
      .map(part => (part as any).text as string);

    if (textParts.length === 0) return null;
    return textParts.join('\n');
  }

  /**
   * CP-stm-078 §4.9: text a person or agent wrote — non-synthetic, non-ignored text parts,
   * joined. Null when the message has none.
   */
  getUserWrittenText(msg: OpenCodeMessage): string | null {
    const parts = msg?.parts;
    if (!parts || !Array.isArray(parts)) return null;
    const textParts = parts
      .filter(part => isUserWrittenTextPart(part))
      .map(part => (part as { text: string }).text);
    if (textParts.length === 0) return null;
    return textParts.join('\n');
  }

  /**
   * Format injection payload as markdown with <sams:state> wrapping (Contract C).
   * Per HM-04-001: Only Contract C does XML wrapping.
   *
   * Uses the formal formatter (formatting.ts:formatInjection) for spec-compliant
   * type grouping, confidence display, and entry truncation. Then wraps in
   * <sams:state> markers with project/session metadata attributes.
   */
  private formatInjectionPayload(result: GetContextOutput): string | null {
    const entries = [
      ...(result.tier_1_content || []),
      ...(result.tier_2_content || []),
    ];

    if (entries.length === 0 && !result.metadata.cold_start) {
      return null;
    }

    // Use the formal formatter for spec-compliant markdown rendering
    const markdownBody = formatInjection(result);

    // Wrap in <sams:state> markers with metadata attributes
    const openTag = `<sams:state project="${result.metadata.project_name}" session="${result.metadata.session_boundary ?? 'new'}" entries="${entries.length}">`;
    return `${openTag}\n${markdownBody}\n</sams:state>`;
  }

  /**
   * CP-027: Resolve federation root directory by walking up from project path.
   * Federation root contains the .sams/ directory.
   */
  private resolveFederationRoot(): string | null {
    const projectRoot = this.deps.projectRoot ?? this.deps.projectPath;
    // Walk up from project to find .sams/ directory (federation root is its parent)
    const { dirname, join } = require('node:path');
    const { existsSync } = require('node:fs');
    let current = projectRoot;
    while (true) {
      const parent = dirname(current);
      if (parent === current) break; // Filesystem root
      if (existsSync(join(parent, '.sams'))) {
        return parent;
      }
      current = parent;
    }
    return null;
  }

  /**
   * Resolve a clean project identifier for injection metadata.
   * Looks up project_name from project_meta, falls back to directory name from path.
   */
  private resolveProjectId(): string {
    try {
      const row = this.deps.db.query<{ value: string }, []>(
        `SELECT value FROM project_meta WHERE key = 'project_name'`
      ).get();
      if (row?.value) return row.value;
    } catch { /* fall through to path extraction */ }

    // Fallback: extract directory name from project path
    const parts = this.deps.projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts[parts.length - 1] ?? 'unknown';
  }

  /**
   * Create a SAMS injection/notification message in the correct OpenCode format.
   * CP-022.03: Uses { info, parts } format with role: 'user' (no 'system' role in messages.transform).
   * Tags with agent: 'sams' for identification.
   */
  createInjectionMessage(content: string, sessionId: string = ''): OpenCodeMessage {
    return {
      info: {
        role: 'user',
        sessionID: sessionId,
        // CP-stm-076: the millisecond stamp alone collided when one hook pass minted two
        // messages (replayed block + notification); OpenCode's appendedTailCount then
        // declined on the duplicate and marked no request-only tail. The per-process
        // sequence makes every mint unique while keeping the readable shape.
        id: `sams-injection-${Date.now()}-${++injectionMessageSequence}`,
        agent: 'sams',
      },
      parts: [
        {
          type: 'text',
          text: content,
        },
      ],
    };
  }
}
