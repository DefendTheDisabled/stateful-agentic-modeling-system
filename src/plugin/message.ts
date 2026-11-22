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
  ConfiguredRoster,
} from '../types.js';
import {
  ACTIVATION_KEYWORD_WINDOW,
  ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  DEFAULT_ACTIVATION_MODE,
  DEFAULT_ACTIVATION_READ_TOOLS,
} from '../constants.js';
import type { BackupConfig } from '../lifecycle/backup.js';
import {
  incrementPrimarySessionCounter,
  evaluateProjectBackupTriggers,
  evaluateFederationBackupDue,
} from '../lifecycle/backup.js';
import { launchBackupJob, type BackupLaunch, type BackupWorkerFactory } from '../lifecycle/backup-launcher.js';
import { createOwnerToken } from '../core/single-flight-registry.js';
import { stripSAMSMarkers } from '../activation/stimulus.js';
import { getContext } from '../injection/pipeline.js';
import { formatStateBlock, hasInjectionSections } from '../injection/formatting.js';
import { checkActivation, collectSemanticCandidates, resetInjectionLogForCompaction } from '../activation/engine.js';
import {
  acknowledgeChanges,
  changeNoticeKey,
  computeChangeList,
  formatChangeNotice,
  snapshotSemanticCandidates,
} from '../activation/change-monitor.js';
import {
  applyReconciliation,
  clearUnkeyedDeliveries,
  confirmNoticeRows,
  copyForkRows,
  readRecordedCarriers,
  readSessionView,
} from '../injection/held-state.js';
import { SAMS_NOTICE_PRODUCER, readHistoryView, type HistoryView } from '../session/stored-history.js';
import { shouldRunMaintenance, runProgrammaticMaintenance } from '../lifecycle/maintenance.js';
import { SessionManager } from './session.js';
import { parseExcludedAgents } from './system-instructions.js';
import type { SamsConfig } from './config.js';
import type { SessionPipelineState } from './liveness.js';
import {
  hasAdoptedLifecycleAuthority,
  readMigrationStatus,
} from './lifecycle-authority.js';
import { isAuthoredUserMessage, isStoredNotice, isUserWrittenTextPart } from '../session/notice-marker.js';
import type { SessionIndexRunStarter } from '../session/session-index-contract.js';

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

// ─── CP-stm-078: stored-notice host interface (CP-ctx-065 H2/H4/H10; CP-ocp-048 §3) ───

export interface NoticeStoreInput {
  producer: string;
  key: string;
  text: string;
  kind?: 'event' | 'context';
}

export type NoticeStoreResult = 'stored' | 'existing' | 'refused' | 'pending';

/** What SAMS reads from a notice host's transform input. Every field may be absent. */
export interface NoticeHostTransform {
  purpose: 'prompt' | 'compaction';
  requestOnly: 'allow' | 'refuse';
  store: ((input: NoticeStoreInput) => Promise<NoticeStoreResult>) | null;
}

/**
 * CP-stm-078 §4.1: a notice host gives the transform `purpose` (H4); an older host passes `{}`.
 * Read defensively; a missing `notices.requestOnly` means `"allow"`. `store` is absent on
 * compaction requests, so its absence does not make the host an older one.
 */
export function readNoticeHostTransform(input: unknown): NoticeHostTransform | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  const purpose = record.purpose;
  if (purpose !== 'prompt' && purpose !== 'compaction') return null;
  const notices = record.notices && typeof record.notices === 'object'
    ? record.notices as Record<string, unknown>
    : null;
  const requestOnly = notices?.requestOnly === 'refuse' ? 'refuse' : 'allow';
  const rawStore = notices?.store;
  const store = typeof rawStore === 'function'
    ? (arg: NoticeStoreInput) => (rawStore as (a: NoticeStoreInput) => Promise<NoticeStoreResult>).call(notices, arg)
    : null;
  return { purpose, requestOnly, store };
}

/** `chat.message` hook input (subset SAMS reads). */
export interface ChatMessageInput {
  sessionID?: string;
  agent?: string;
  messageID?: string;
  [key: string]: unknown;
}

/** `chat.message` hook output; `notices` is present (as `[]`) only on a notice host (H10). */
export interface ChatMessageOutput {
  message?: { role?: unknown; agent?: unknown; notice?: unknown; [key: string]: unknown };
  parts?: OpenCodePart[];
  notices?: unknown;
  [key: string]: unknown;
}

/** `experimental.session.forked` hook input (OpenCode `SessionForkInfo`). */
export interface SessionForkInput {
  sourceSessionID?: unknown;
  targetSessionID?: unknown;
  messageIDMap?: unknown;
  [key: string]: unknown;
}

/** CP107: admission has no served model and must not assert model-view membership. */
export type HistoryRequestView = { served: { providerID: string; id: string; variant?: string } } | { storeOnly: true };
/** Stored existence/obligation and reconstructed membership; never a delivery receipt. */
export type HistoryReadResult = { status: 'available'; storedSnapshot: HistoryView; membership: 'served' | 'none' }
  | { status: 'stale' | 'unavailable'; reason: string };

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
  /** CP107 P3: synchronous readers over THIS hook entry's already-materialized host history. */
  readHistory?: (sessionId: string, carrierIds: readonly string[], view?: HistoryRequestView) => HistoryReadResult;
  historyAvailable?: (sessionId: string) => boolean;
  presenceEpoch?: (sessionId: string) => string | null;
  /** Facts include their own leading separators; an empty-state start still carries them. */
  startFacts?: (sessionId: string, agent: string | null) => string;
  /** Whether sqlite-vec extension is available */
  vecAvailable?: boolean;
  /** Configured activation mode (default: 'disabled' — Mode 2 hibernated, CP-047; CP-016) */
  activationMode?: ActivationMode;
  /** Read-type tool whitelist for stimulus extraction (CP-016) */
  readToolWhitelist?: Set<string>;
  /**
   * CP-stm-094 E (replacing CP-040's OpenCode project id): the session ownership scope is
   * resolved (supported start directory and known store); maintenance's session work fails closed without it.
   */
  sessionScopeReady?: boolean;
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
  /** CP-stm-085: host adapter, invoked only inside an already-due eligible selection. */
  acquireConfiguredRoster?: () => Promise<ConfiguredRoster>;
  /**
   * CP-stm-086 D7: starts the session-index background run. `plugin/index.ts` binds it to the
   * BACKGROUND embedding provider; maintenance receives the starter, never a provider.
   */
  startSessionIndexRun?: SessionIndexRunStarter | null;
  /**
   * CP-stm-086 D8/D14: the plugin instance's owner token and disposal signal. Backup jobs
   * this handler launches are registered under the owner; aborting the signal terminates
   * their Workers. Absent (direct construction in tests): a handler-local owner, no signal.
   */
  backupOwner?: string;
  backgroundSignal?: AbortSignal | null;
  /** CP107: a v2 Worker retains leases until close, and joins the activation drain. */
  backupLifetime?: import('../host/v2/capabilities.js').SamsHostCapabilities['backupLifetime'];
  /**
   * Release item D, round 10 (review R9-01): the project database as this plugin's connections opened it (and, under the
   * v2 host, as the host admitted it). The periodic backup Worker writes only to that file; without it, none is made.
   */
  source?: import('../lifecycle/backup.js').SourceLocation | null;
  /** CP-stm-086 D8 test seam: replaces the backup Worker factory. */
  backupWorkerFactory?: BackupWorkerFactory | null;
  /**
   * CP-stm-094 A8: the current work-blocking federation fault (connection unavailable, or no
   * confirmed own registration), recomputed live; null when healthy, deferred-with-binding or
   * self-recovered. Reported once per instance in adopted ordinary primary conversations.
   */
  federationFault?: (() => { key: string; text: string } | null) | null;
  /** CP-stm-094 A7: maintenance's lazy nonblocking retry of a lock-deferred registration refresh. */
  federationRefresh?: (() => string) | null;
  /**
   * CP-stm-094 C: the one federation backup endpoint, fixed at initialization — the opened
   * federation handle's database path and the selected workspace root. Absent: no federation
   * backup part (there is no backup-time walk or config re-read).
   */
  federationEndpoint?: { root: string; dbPath: string } | null;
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

  /** CP-stm-086 D8: owner of the backup jobs this handler launches. */
  private readonly backupOwner: string;
  /** CP-stm-086 D8: the most recent backup launch (observability and tests; never awaited). */
  private lastBackupLaunch: BackupLaunch | null = null;
  /** CP-stm-094 A8: the federation fault event is reported at most once per instance, on confirmed insertion. */
  private federationFault = { reported: false, inFlight: false };
  private historyBound = false;

  constructor(deps: MessageHandlerDeps) {
    this.deps = deps;
    this.backupOwner = deps.backupOwner ?? createOwnerToken('sams-message-handler');
    this.readToolWhitelist = deps.readToolWhitelist ?? new Set(DEFAULT_ACTIVATION_READ_TOOLS);
    this.hookEnabled = deps.hookEnabled ?? true;
    this.excludedAgents = parseExcludedAgents(JSON.stringify(this.deps.resolvedConfig.sams_excluded_agents));
  }

  /** CP107: bind one immutable history entry without replacing another invocation's deps. */
  forHistory(history: Pick<MessageHandlerDeps, 'readHistory' | 'historyAvailable' | 'presenceEpoch' | 'startFacts' | 'onRuntimeReady'>): MessageHandler {
    const handler = new MessageHandler({ ...this.deps, ...history });
    handler.federationFault = this.federationFault;
    handler.historyBound = true;
    return handler;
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
        // Exclusion withholds cognitive work, not ordinary adopted-session housekeeping.
        if (!summarizing && readNoticeHostTransform(_input)?.purpose !== 'compaction') {
          await this.runExcludedStartupMaintenance(context);
        }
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

    // ─── CP-stm-078 §4.1: notice host (H4 `purpose` present) ─────────────
    // The start block is stored history and change notices are stored or request-only by the
    // model's policy; nothing is unshifted or replayed, and no resume or lifecycle awareness
    // reset runs. An older host (input `{}`) continues below unchanged apart from the guard.
    const noticeHost = readNoticeHostTransform(_input);
    if (noticeHost) {
      return await this.handleNoticeHostTransform(output, context, messages, noticeHost, summarizing, adopted);
    }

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
      // CP-stm-078 §4.1 older-host guard: an OpenCode without stored notices serving a session
      // whose history already holds a current SAMS start (rolled back after conversion) gets no
      // request-only start, now or by replay; the session is marked started so this path is not
      // re-entered, and session-once work still runs once.
      if (this.storedStartPresentOnOlderHost(context)) {
        this.deps.sessionManager.consumePendingSignals(sessionId, { compactionRefresh: true, historyRemoval: true });
        context.session_injected = true;
        context.cachedInjectionMarkdown = '';
        if (!context.samsSessionStartupCompleted) {
          await this.awaitStartupMaintenance(context);
          await this.finishStartup(context);
        }
        samsDebug.info('message', 'Older host: stored SAMS start present — no request-only start', { sessionId });
        return output;
      }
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

  // ─── CP-stm-078: notice host ─────────────────────────────────────

  /**
   * CP-stm-078 §4.1–§4.8: a messages-transform on a host with stored notices. Runs after the
   * hook, identity/exclusion and session gates. Under `"refuse"` nothing in `output.messages` is
   * added, changed or removed; under `"allow"` the only change is a request-only change notice.
   */
  private async handleNoticeHostTransform(
    output: TransformOutput,
    context: SessionContext,
    messages: OpenCodeMessage[],
    host: NoticeHostTransform,
    summarizing: boolean,
    adopted: boolean,
  ): Promise<TransformOutput> {
    // §4.7: nothing runs in a compaction-purpose transform (H4, or CP-stm-077's request marker).
    if (host.purpose === 'compaction' || summarizing) {
      samsDebug.debug('message', 'Notice host: compaction request — no SAMS work', { sessionId: context.session_id });
      return output;
    }
    // §4.8: lifecycle gates govern new selection and new notices, not stored history; no
    // awareness reset. On re-adoption the next read reconciles and the monitor catches up.
    if (!adopted) {
      context.samsLifecycleAdopted = false;
      context.noticeHistory = null;
      return output;
    }
    context.samsLifecycleAdopted = true;

    // A throw here would fail the request (host contract), so every failure is logged instead.
    let maintenanceReady = false;
    try {
      await this.awaitStartupMaintenance(context);
      maintenanceReady = true;
      this.absorbHostSignals(context);
      // Captured with the history read below: work that awaits a host call checks it afterwards.
      const generation = this.historyGeneration(context);
      const history = this.readNoticeHistory(context);
      if (!history) return output;

      if (!history.present) {
        // §4.2: a start that falls due with no admission in progress is stored through H2.
        if (host.store) await this.storeStartThroughWriter(context, messages, host, history, generation);
        return output;
      }

      await this.deliverChangeNotice(output, context, messages, host, history, generation);
      await this.deliverFederationFault(output, context, host);
      this.signalRuntimeReady();
      return output;
    } catch (err) {
      samsDebug.error('message', 'Notice host: transform work failed (request continues unchanged)', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return output;
    } finally {
      if (maintenanceReady) {
        try {
          await this.finishStartup(context);
        } catch (err) {
          samsDebug.warn('message', 'Notice host: session-once backup failed (non-fatal)', {
            sessionId: context.session_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  /**
   * CP-stm-078 §4.2 (H10): at an eligible admission on a notice host, supply a due start block,
   * selected from the admitted message's user-written text. OpenCode stores it after any date
   * marker and before the user message; SAMS confirms it from stored history later.
   */
  async handleChatMessage(input: ChatMessageInput, output: ChatMessageOutput): Promise<void> {
    // A throw from chat.message would fail the admission; SAMS never does that.
    try {
      await this.supplyAdmissionStart(input, output);
    } catch (err) {
      samsDebug.error('message', 'Admission: SAMS work failed (admission continues without a start)', {
        sessionId: input?.sessionID,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async supplyAdmissionStart(input: ChatMessageInput, output: ChatMessageOutput): Promise<void> {
    if (!this.hookEnabled) return;
    const notices = output?.notices;
    if (!Array.isArray(notices)) return; // older host: no H10 capability
    const info = output.message;
    const sessionId = typeof input?.sessionID === 'string' && input.sessionID
      ? input.sessionID
      : (typeof info?.sessionID === 'string' ? info.sessionID : null);
    if (!sessionId || !info) return;
    // Eligibility: a real user message with user-written text, not a notice (ICM's no-reply echo
    // messages carry none and so never carry a start).
    if (isStoredNotice(info) || info.agent === 'sams') return;
    const parts = Array.isArray(output.parts) ? output.parts : [];
    const promptText = parts
      .filter(part => isUserWrittenTextPart(part))
      .map(part => (part as { text: string }).text)
      .join('\n');
    if (!promptText) return;

    let context: SessionContext;
    try {
      ({ context } = this.deps.sessionManager.getOrCreateSession(this.deps.db, sessionId, this.deps.projectPath));
    } catch (err) {
      samsDebug.warn('message', 'Admission: session/lifecycle lookup failed — no start supplied', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    this.deps.sessionManager.updateLastActivity(sessionId, this.deps.db);

    const agentName = typeof info.agent === 'string' && info.agent
      ? info.agent
      : (typeof input.agent === 'string' && input.agent ? input.agent : null);
    if (agentName) {
      this.deps.sessionManager.setResolvedAgentName(sessionId, agentName, this.deps.db);
      if (this.excludedAgents.has(agentName.toLowerCase())) {
        await this.runExcludedStartupMaintenance(context);
        return;
      }
    } else if (this.deps.sessionManager.isSubagentSession(sessionId, this.deps.db)) {
      samsDebug.warn('message', 'Admission: UNRESOLVED subagent identity — failing closed (no start)', { sessionId });
      return;
    }

    let adopted = false;
    try {
      adopted = hasAdoptedLifecycleAuthority(readMigrationStatus(this.deps.db));
    } catch {
      adopted = false;
    }
    if (!adopted) {
      context.samsLifecycleAdopted = false;
      context.noticeHistory = null;
      return;
    }
    context.samsLifecycleAdopted = true;

    let maintenanceReady = false;
    try {
      await this.awaitStartupMaintenance(context);
      maintenanceReady = true;
      this.absorbHostSignals(context);
      const generation = this.historyGeneration(context);
      const history = this.readNoticeHistory(context, { storeOnly: true });
      if (!history || history.present) return;

      // A start whose write is in flight, or a pending start (selected, not yet seen in stored
      // history), is supplied again rather than selected anew: OpenCode stores a key once, so
      // whichever write lands first is the only copy. A requested write cannot be withdrawn, so
      // while one is in flight its key is the only one supplied, even after a removal (review R4).
      const reused = context.startWrite != null || context.pendingStart != null;
      const selected = context.startWrite
        ?? context.pendingStart
        ?? await this.selectStartBlock(context, promptText, history.epochId !== 'none');
      if (!selected) return;
      // A removal or completed compaction while selecting may have made a start no longer due
      // (undo back to an earlier start) or this one stale: supply nothing; the next opportunity
      // reads stored history again.
      if (this.historyChangedSince(context, generation, 'Admission: stored history changed during selection — no start supplied')) return;
      const start = context.startWrite ?? selected;
      context.pendingStart = start;
      notices.push({ producer: SAMS_NOTICE_PRODUCER, key: start.key, text: start.text, kind: 'context' });
      context.noticeHistory = null;
      samsDebug.info('message', 'Admission: start block supplied for storage (H10)', {
        sessionId,
        key: start.key,
        reused,
        bytes: start.text.length,
      });
      this.signalRuntimeReady();
    } catch (err) {
      samsDebug.error('message', 'Admission: start selection failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (maintenanceReady) await this.finishStartup(context);
    }
  }

  /**
   * CP-stm-078 §4.6: after OpenCode forks a session, copy to the target the source's rows that
   * the copied history carries — notice-keyed rows whose key the target holds, and retrieval rows
   * whose carrier was copied (rewritten to the new ID) — then reconcile the target. Needs only
   * the hook switch and adopted lifecycle; sends nothing; no accessibility effect.
   */
  async handleSessionForked(info: SessionForkInput): Promise<void> {
    if (!this.hookEnabled) return;
    const source = info?.sourceSessionID;
    const target = info?.targetSessionID;
    if (typeof source !== 'string' || !source || typeof target !== 'string' || !target) return;
    const rawMap = info.messageIDMap;
    const messageIDMap: Record<string, string> = {};
    if (rawMap && typeof rawMap === 'object') {
      for (const [from, to] of Object.entries(rawMap as Record<string, unknown>)) {
        if (typeof to === 'string' && to) messageIDMap[from] = to;
      }
    }
    try {
      if (!hasAdoptedLifecycleAuthority(readMigrationStatus(this.deps.db))) return;
    } catch {
      return;
    }
    const sessionDb = this.readableSessionDb();
    if (!this.deps.readHistory && !sessionDb) {
      samsDebug.warn('message', 'Fork: OpenCode session store unavailable — no rows copied', { source, target });
      return;
    }
    try {
      const targetView = this.deps.readHistory ? this.readInjectedHistory(target, [])?.storedSnapshot : readHistoryView(sessionDb!, target);
      if (!targetView) return;
      const copied = copyForkRows(this.deps.db, source, target, new Set(targetView.noticeKeys.keys()), messageIDMap);
      const injected = this.deps.readHistory ? this.readInjectedHistory(target, readRecordedCarriers(this.deps.db, target).carrierIds) : null;
      const view = this.deps.readHistory ? injected?.storedSnapshot : readSessionView(this.deps.db, sessionDb!, target);
      if (!view) return;
      const changed = !this.deps.readHistory || injected?.membership === 'served' ? applyReconciliation(this.deps.db, target, view) : 0;
      const targetContext = this.deps.sessionManager.getSession(target);
      if (targetContext) targetContext.noticeHistory = null;
      samsDebug.info('message', 'Fork: delivery records copied and reconciled', { source, target, copied, changed });
    } catch (err) {
      samsDebug.warn('message', 'Fork: copying delivery records failed (non-fatal)', {
        source,
        target,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The OpenCode session store, or null when unavailable or the V1/V2 latch has tripped. */
  private readableSessionDb(): Database | null {
    if (!this.deps.sessionDb) return null;
    if (this.deps.sessionPipeline?.status === 'v2-suspected') return null;
    return this.deps.sessionDb;
  }

  /**
   * CP-stm-077 signals on a notice host (§4.5, §4.7): a completed native compaction clears every
   * row with neither key nor carrier; either signal clears stimulus and ignore tracking and the
   * presence cache, so the next read reconciles.
   */
  private absorbHostSignals(context: SessionContext): void {
    const pending = this.deps.sessionManager.peekPendingSignals(context.session_id);
    if (!pending.compactionRefresh && !pending.historyRemoval) return;
    if (pending.compactionRefresh) {
      try {
        clearUnkeyedDeliveries(this.deps.db, context.session_id, true);
      } catch (err) {
        samsDebug.warn('message', 'Notice host: post-compaction reset failed', {
          sessionId: context.session_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Undo discards a pending start: never saved, or saved and now removed, the next opportunity
    // selects afresh (§4.5: a removed later start falls due again). Undo cleanup runs before the
    // next admission, so it cannot remove an admission still being saved.
    // v2's boundary reader reconciles the whole store. A late committed event must not
    // discard a post-commit pending key: re-store it and let native per-key dedupe decide.
    if (pending.historyRemoval && !this.deps.readHistory) context.pendingStart = null;
    context.recentTurns = [];
    context.ignoreTracking?.clear();
    context.noticeHistory = null;
    this.deps.sessionManager.consumePendingSignals(context.session_id, { compactionRefresh: true, historyRemoval: true });
  }

  /**
   * CP-stm-078 §4.2/§4.5: whether stored history holds the session's current start, the monitor's
   * bound and the epoch. A present start is cached for the process; otherwise the store is read
   * (and the session reconciled) on every call. Returns null — selecting and sending nothing —
   * when the store cannot be read; an unreadable store is never treated as an empty one.
   */
  private readNoticeHistory(context: SessionContext, requested?: HistoryRequestView): NonNullable<SessionContext['noticeHistory']> | null {
    if (this.deps.readHistory) {
      if (this.deps.historyAvailable && !this.deps.historyAvailable(context.session_id)) {
        context.noticeHistory = null;
        samsDebug.warn('message', 'Notice host: OpenCode session store unavailable or stale — deferring', { sessionId: context.session_id });
        return null;
      }
      const epoch = this.deps.presenceEpoch?.(context.session_id);
      const cached = context.noticeHistory;
      const cachedEpoch = this.presenceEpochs.get(context.session_id);
      if (epoch == null || cachedEpoch !== epoch) context.noticeHistory = null;
      const result = this.readInjectedHistory(context.session_id, readRecordedCarriers(this.deps.db, context.session_id).carrierIds, requested);
      if (!result) { context.noticeHistory = null; return null; }
      const view = result.storedSnapshot;
      // Admission only proves saved/existing and the start obligation, not held membership.
      if (result.membership === 'served') applyReconciliation(this.deps.db, context.session_id, view);
      if (context.pendingStart && view.noticeKeys.has(context.pendingStart.key)) context.pendingStart = null;
      if (view.presence.present) {
        context.pendingStart = null; // same pending-start reset as the v1 branch below
        context.session_injected = true;
        context.noticeHistory = epoch != null && cachedEpoch === epoch && cached?.present ? cached : view.presence;
        if (epoch != null) this.presenceEpochs.set(context.session_id, epoch);
      } else context.noticeHistory = null;
      return context.noticeHistory ?? view.presence;
    }
    const sessionDb = this.readableSessionDb();
    if (!sessionDb) {
      samsDebug.warn('message', 'Notice host: OpenCode session store unavailable — no start and no notice this call', {
        sessionId: context.session_id,
        latch: this.deps.sessionPipeline?.status ?? null,
      });
      return null;
    }
    if (context.noticeHistory?.present) return context.noticeHistory;
    try {
      const view = readSessionView(this.deps.db, sessionDb, context.session_id);
      applyReconciliation(this.deps.db, context.session_id, view);
      // A pending start whose key is now anywhere in stored history has been saved; it is no
      // longer pending (after a native compaction it may no longer be current, and a fresh one is due).
      if (context.pendingStart && view.noticeKeys.has(context.pendingStart.key)) {
        context.pendingStart = null;
      }
      // A requested start write (`startWrite`) is NOT released here when its key is seen: an
      // admission saves the same key, so seeing it does not show that this request has run, and if
      // that copy is undone the queued request can still store it (review R4). Only the request's
      // own answer releases it (storeStartThroughWriter's `finally`).
      const presence = view.presence;
      if (presence.present) {
        context.pendingStart = null;
        context.session_injected = true;
        context.noticeHistory = presence;
      } else {
        context.noticeHistory = null;
      }
      return presence;
    } catch (err) {
      samsDebug.warn('message', 'Notice host: reading stored history failed — no start and no notice this call', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** Tokens validate presence ONLY. Membership is read and reconciled for each served model. */
  private readonly presenceEpochs = new Map<string, string>();

  private readInjectedHistory(sessionId: string, carrierIds: readonly string[], requested?: HistoryRequestView): Extract<HistoryReadResult, { status: 'available' }> | null {
    const result = this.deps.readHistory!(sessionId, carrierIds, requested);
    if (result.status === 'available') return result;
    samsDebug.warn('message', 'Notice host: OpenCode session store unavailable or stale — deferring', { sessionId, ...result });
    return null;
  }

  /**
   * Select a start block (§4.2), once at a time per session: a caller that arrives while a
   * selection is running awaits that same selection and gets the same start (one key, so
   * OpenCode keeps one copy). `afterCompaction` is true when the session has a completed native
   * compaction and no start after it (§4.7: clear every unkeyed row); otherwise only SAMS's
   * request-only rows are cleared (§4.2).
   */
  private selectStartBlock(
    context: SessionContext,
    prompt: string | undefined,
    afterCompaction: boolean,
  ): Promise<{ key: string; text: string; selectionMs: number } | null> {
    const generation = this.historyGeneration(context);
    // Shared only while stored history is as it was when the running selection began; one
    // overtaken by a removal or completion finishes as obsolete, so a caller selects afresh.
    if (context.startSelection && context.startSelectionGeneration === generation) return context.startSelection;
    const run: Promise<{ key: string; text: string; selectionMs: number } | null> = this
      .runStartSelection(context, prompt, afterCompaction, generation)
      .finally(() => {
        if (context.startSelection === run) {
          context.startSelection = null;
          context.startSelectionGeneration = null;
        }
      });
    context.startSelection = run;
    context.startSelectionGeneration = generation;
    return run;
  }

  private async runStartSelection(
    context: SessionContext,
    prompt: string | undefined,
    afterCompaction: boolean,
    generation: number,
  ): Promise<{ key: string; text: string; selectionMs: number } | null> {
    clearUnkeyedDeliveries(this.deps.db, context.session_id, afterCompaction);
    const selectionMs = Date.now();
    const key = `start:${selectionMs}:${crypto.randomUUID()}`;
    const roster = await this.readConfiguredRoster();
    const result = await getContext(
      this.deps.db,
      {
        project_id: this.resolveProjectId(),
        session_id: context.session_id,
        user_prompt: prompt,
      },
      this.deps.embeddingProvider ?? undefined,
      context,
      this.deps.federationDb,
      this.deps.resolvedConfig,
      { noticeKey: key },
      { roster },
    );
    context.entries_loaded = result.metadata.tier_1_entries + result.metadata.tier_2_entries;
    // A selection overtaken by a removal or completed compaction is obsolete: it is neither
    // pending nor delivered. Its rows carry a key no stored notice has, so they never count as
    // held (the accepted residual of §4.2's bookkeeping); the next opportunity selects again.
    if (this.historyChangedSince(context, generation, 'Start selection overtaken by a history change — discarded')) return null;
    const start = { key, text: this.formatStartBlock(result) + (this.deps.startFacts?.(context.session_id,
      context.agent_name ?? null) ?? ''), selectionMs };
    // Pending until stored history shows its key; reused by every later supply or store.
    context.pendingStart = start;
    return start;
  }

  private async readConfiguredRoster(): Promise<ConfiguredRoster> {
    try { return await this.deps.acquireConfiguredRoster?.() ?? { status: 'unknown' }; }
    catch { return { status: 'unknown', reason: 'adapter_failed' }; }
  }

  /** CP-stm-078: the session's history generation (advanced when a removal or completion is recorded). */
  private historyGeneration(context: SessionContext): number {
    return this.deps.sessionManager.historyGeneration?.(context.session_id) ?? 0;
  }

  /**
   * True — after clearing the presence cache so the next call reads and reconciles — when a
   * removal or completed native compaction was recorded since `generation` was captured. A result
   * produced on the earlier premise (a selection, a writer's answer) is then not installed or
   * confirmed: a successful store describes its write, not whether its notice survived the change.
   */
  private historyChangedSince(context: SessionContext, generation: number, message: string): boolean {
    if (this.historyGeneration(context) === generation
        && (!this.deps.historyAvailable || this.deps.historyAvailable(context.session_id))) return false;
    context.noticeHistory = null;
    samsDebug.info('message', message, { sessionId: context.session_id });
    return true;
  }

  /** §4.2: a due start with no admission in progress is stored through the writer (H2). */
  private async storeStartThroughWriter(
    context: SessionContext,
    messages: OpenCodeMessage[],
    host: NoticeHostTransform,
    history: NonNullable<SessionContext['noticeHistory']>,
    generation: number,
  ): Promise<void> {
    // One start write at a time (review R4): another preparation's requested write is not yet
    // seen in stored history, so no second one is requested.
    if (context.startWrite) return;
    // A pending start (supplied at an admission or refused by an earlier store, not yet seen in
    // stored history) is stored under its own key; no second start is selected. If its admission
    // is still being saved, OpenCode keeps one copy of the key.
    let start: { key: string; text: string; selectionMs: number } | null = context.pendingStart ?? null;
    try {
      start ??= await this.selectStartBlock(context, this.extractLatestUserPrompt(messages), history.epochId !== 'none');
    } catch (err) {
      samsDebug.error('message', 'Notice host: start selection failed', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!start || !host.store || context.startWrite) return;
    if (this.historyChangedSince(context, generation, 'Notice host: stored history changed during selection — no start stored')) return;
    context.noticeHistory = null;
    // From the request until its answer is handled, this start is the session's only start: an
    // admission meanwhile supplies its key again, even after a removal, because the write cannot
    // be withdrawn (review R4). Cleared only when this request's answer is handled: a copy of the
    // key saved by an admission does not show that this request has run.
    const write = start;
    context.startWrite = write;
    context.pendingStart = write;
    let result: NoticeStoreResult;
    try {
      result = await host.store({ producer: SAMS_NOTICE_PRODUCER, key: start.key, text: start.text, kind: 'context' });
    } catch (err) {
      samsDebug.error('message', 'Notice host: storing the start failed', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    } finally {
      if (context.startWrite === write) context.startWrite = null;
    }
    if (result === 'refused') {
      samsDebug.warn('message', 'Notice host: start store refused — the same start is due again at the next preparation', {
        sessionId: context.session_id,
      });
      return;
    }
    // v2 CP-060 may have admitted only a waiting inbox item. A later history read alone
    // confirms it; keep the same pending key for racing admission and the R5 fallback.
    if (result === 'pending') return;
    // The store answered for its write; a removal recorded meanwhile may have removed it. Leave
    // the flags to the next read's reconciliation against what stored history actually holds.
    if (this.historyChangedSince(context, generation, 'Notice host: stored history changed while the start was stored — reconciling at the next call')) return;
    confirmNoticeRows(this.deps.db, context.session_id, start.key);
    context.pendingStart = null;
    context.session_injected = true;
    context.noticeHistory = {
      present: true,
      boundMs: history.boundMs ?? start.selectionMs,
      epochId: history.epochId,
    };
    samsDebug.info('message', 'Notice host: start block stored (H2)', {
      sessionId: context.session_id,
      key: start.key,
      result,
      bytes: start.text.length,
    });
    this.signalRuntimeReady();
  }

  /**
   * §4.4/§5: at most one notice — changes of held and critical entries, then any opt-in semantic
   * candidates. Stored under `"refuse"` (acknowledged once `"stored"` or `"existing"`); added to
   * this request under `"allow"`, as today.
   */
  private async deliverChangeNotice(
    output: TransformOutput,
    context: SessionContext,
    messages: OpenCodeMessage[],
    host: NoticeHostTransform,
    history: NonNullable<SessionContext['noticeHistory']>,
    generation: number,
  ): Promise<void> {
    const monitorEnabled = this.deps.resolvedConfig?.critical_monitor_enabled ?? true;
    const lines = monitorEnabled ? computeChangeList(this.deps.db, context.session_id, history.boundMs) : [];

    // Release item M (K-10): with semantic activation (Mode 2) configured off, collectSemanticCandidates
    // returns nothing, so build no stimulus: no latest-text, turn or recent-message walk per request.
    const activationMode = this.deps.activationMode ?? DEFAULT_ACTIVATION_MODE;
    let semantic: ReturnType<typeof snapshotSemanticCandidates> = [];
    if (activationMode !== 'disabled') {
      const latest = this.findLatestUserMessage(messages);
      const latestText = latest ? this.getMessageText(latest) : null;
      const turns = this.getRecentTurns(messages);
      context.recentTurns = turns;
      const listed = new Set(lines.flatMap(line => [line.entry.entryId, line.successor?.entryId ?? '']));
      semantic = latestText
        ? snapshotSemanticCandidates(this.deps.db, (await collectSemanticCandidates(
          this.deps.db, latestText, context, this.getRecentUserMessages(messages), turns,
          this.deps.embeddingProvider, activationMode, this.deps.vecAvailable ?? false,
        )).filter(candidate => !listed.has(candidate.entry_id)))
        : [];
    }
    // The list was computed from held rows that a removal recorded during the await above may
    // have changed: deliver nothing this call; the next call reconciles and recomputes.
    if (this.historyChangedSince(context, generation, 'Notice host: stored history changed while forming a notice — deferred')) return;

    const notice = formatChangeNotice(
      lines,
      semantic,
      this.resolveProjectId(),
      this.deps.resolvedConfig?.activation_notification_budget ?? ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
      context.message_count,
    );
    if (!notice) return;

    if (host.requestOnly === 'refuse') {
      if (!host.store) return;
      const key = changeNoticeKey(history.epochId, notice);
      let result: NoticeStoreResult;
      try {
        result = await host.store({ producer: SAMS_NOTICE_PRODUCER, key, text: notice.text, kind: 'event' });
      } catch (err) {
        samsDebug.warn('message', 'Notice host: storing a change notice failed — changes stay pending', {
          sessionId: context.session_id,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (result === 'refused') return;
      if (result === 'pending') {
        // Native inbox acceptance is not delivery. Keep the exact revisions under its
        // key, unheld/unsaved, so ordinary reconciliation confirms the promoted row.
        if (this.historyBound) acknowledgeChanges(this.deps.db, context.session_id, notice, key, false);
        return;
      }
      // Not acknowledged if a removal was recorded meanwhile (it may have removed this notice):
      // the changes stay pending, and recomputing the same list answers "existing" if it survived.
      if (this.historyChangedSince(context, generation, 'Notice host: stored history changed while the notice was stored — not acknowledged')) return;
      acknowledgeChanges(this.deps.db, context.session_id, notice, key);
      samsDebug.info('message', 'Notice host: change notice stored', {
        sessionId: context.session_id, key, result, lines: notice.included.length, semantic: notice.semantic.length,
      });
    } else {
      output.messages.push(this.createInjectionMessage(notice.text, context.session_id));
      acknowledgeChanges(this.deps.db, context.session_id, notice, null);
      samsDebug.info('message', 'Notice host: change notice added to this request (allow)', {
        sessionId: context.session_id, lines: notice.included.length, semantic: notice.semantic.length,
      });
    }
    context.entries_accessed += notice.included.length + notice.semantic.length;
  }

  /**
   * CP-stm-094 A8: report a still-current federation connection failure or missing/unconfirmed
   * registration once per initialized instance, at its first eligible ordinary primary
   * opportunity. Callers sit past the hook, exclusion, lifecycle (adopted) and compaction gates;
   * subagent sessions are skipped here. On a notice host under `"refuse"` the event is stored and
   * counts as reported only when the store answers `stored`/`existing`; otherwise it is added to
   * this request, as change notices are. A refused store leaves it pending for a later
   * opportunity; a recovered condition (`federationFault()` → null) is never delivered.
   */
  private async deliverFederationFault(
    output: TransformOutput,
    context: SessionContext,
    host: NoticeHostTransform | null,
  ): Promise<void> {
    if (this.federationFault.reported || (this.historyBound && this.federationFault.inFlight) || !this.deps.federationFault) return;
    try {
      if (this.deps.sessionManager.isSubagentSession(context.session_id, this.deps.db)) return;
      const fault = this.deps.federationFault();
      if (!fault) return;
      if (this.historyBound) this.federationFault.inFlight = true;
      if (host && host.requestOnly === 'refuse') {
        if (!host.store) return;
        const result = await host.store({ producer: SAMS_NOTICE_PRODUCER, key: fault.key, text: fault.text, kind: 'event' });
        if (result === 'refused' || (this.historyBound && result === 'pending')) return;
      } else {
        output.messages.push(this.createInjectionMessage(fault.text, context.session_id));
      }
      this.federationFault.reported = true;
      samsDebug.info('message', 'Federation fault event reported', { sessionId: context.session_id, key: fault.key });
    } catch (err) {
      samsDebug.warn('message', 'Federation fault event not delivered (stays pending)', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (this.historyBound) this.federationFault.inFlight = false;
    }
  }

  /**
   * Session-once maintenance before the first selection (§4.2), whichever hook contacts the
   * session first, including an excluded agent's ordinary hook. Every caller awaits the same
   * run before selecting. Cognitive startup/backup completion remains separate: an excluded
   * caller does not select state or claim the normal hook's backup checks.
   */
  private async awaitStartupMaintenance(context: SessionContext): Promise<void> {
    if (context.samsSessionStartupCompleted) return;
    if (context.samsStartupMaintenance) {
      await context.samsStartupMaintenance;
      return;
    }
    const run = this.runStartupMaintenance(context);
    context.samsStartupMaintenance = run;
    await run;
  }

  /** Maintenance only: no selection, history, activation, startup backup or completion flag. */
  private async runExcludedStartupMaintenance(context: SessionContext): Promise<void> {
    try {
      // Once a run exists, later excluded turns await it without re-reading authority.
      if (!context.samsStartupMaintenance && !hasAdoptedLifecycleAuthority(readMigrationStatus(this.deps.db))) return;
      await this.awaitStartupMaintenance(context);
    } catch (err) {
      samsDebug.warn('message', 'Excluded-session maintenance failed (non-fatal)', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Normal hooks alone finish startup; an overlapping hook cannot duplicate backup checks. */
  private async finishStartup(context: SessionContext): Promise<void> {
    if (context.samsSessionStartupCompleted) return;
    // A different normal hook may still be selecting the first block. Backup stays after
    // that selection even when this hook returned early (for example, unreadable history).
    if (context.startSelection) {
      try { await context.startSelection; } catch { /* the selecting hook reports the error */ }
    }
    if (context.samsSessionStartupCompleted) return;
    context.samsSessionStartupCompleted = true;
    // CP-stm-086 D8: launches a backup Worker when one is due; never awaited.
    this.runStartupBackup(context);
  }

  /**
   * CP-stm-078 §4.1 older-host guard: stored history already holds a current SAMS start (an
   * OpenCode rolled back after conversion). False when the store cannot be read.
   */
  private storedStartPresentOnOlderHost(context: SessionContext): boolean {
    if (this.deps.readHistory) return this.readInjectedHistory(context.session_id, [])?.storedSnapshot.presence.present ?? false;
    const sessionDb = this.readableSessionDb();
    if (!sessionDb) return false;
    try {
      return readHistoryView(sessionDb, context.session_id).presence.present;
    } catch (err) {
      samsDebug.warn('message', 'Older-host guard: reading stored history failed — proceeding as today', {
        sessionId: context.session_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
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
      if (!context.samsSessionStartupCompleted) {
        await this.awaitStartupMaintenance(context);
      }

      // 2. Run injection pipeline (Mode 1)
      const projectId = this.resolveProjectId();
      const roster = await this.readConfiguredRoster();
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
        undefined,
        { roster },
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

    if (!context.samsSessionStartupCompleted) {
      await this.finishStartup(context);
    }
    await this.deliverFederationFault(output, context, null);
    if (runtimeSucceeded) {
      this.signalRuntimeReady();
    }
    return output;
  }

  /**
   * Session-once maintenance before the first selection (§3.16 step 1c). Callers own the
   * once-per-session gate; errors are logged and never block the hook.
   */
  private async runStartupMaintenance(context: SessionContext): Promise<void> {
    if (!shouldRunMaintenance(context.session_index)) return;
    try {
      await runProgrammaticMaintenance(
        this.deps.db,
        context.session_index,
        {
          embeddingProvider: this.deps.embeddingProvider,
          sessionDb: this.deps.sessionDb,
          vecAvailable: this.deps.vecAvailable,
          federationDb: this.deps.federationDb,
          sessionScopeReady: this.deps.sessionScopeReady,  // CP-stm-094 E
          sessionOrphanCloser: this.deps.sessionManager,  // CP-044
          config: this.deps.resolvedConfig,  // CP-050: passive decay authority
          sessionPipelineStatus: this.deps.sessionPipeline?.status,  // S3: skip session indexing if v2-suspected
          startSessionIndexRun: this.deps.startSessionIndexRun,  // CP-stm-086 D7
          federationRefresh: this.deps.federationRefresh,  // CP-stm-094 A7
        },
      );
    } catch (err) {
      samsDebug.warn('message', 'Maintenance error (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Session-once backup checks after the first selection. Callers own the once-per-session gate.
   *
   * CP-stm-086 D8: nothing here waits for a backup. The primary-session counter is still
   * incremented synchronously; the project triggers (bootstrap, modulo, calendar ceiling,
   * duplicate guard, change detection) and, independently, the federation triggers (its own
   * change counter and ceiling) are evaluated from cheap metadata reads; if any part is due,
   * a non-awaited launcher starts one backup Worker for the due parts (a federation-only job
   * is possible). CP-027 Rev 5.3: a resumed primary skips the counter increment and the
   * modulo trigger but keeps bootstrap, the calendar ceiling and federation.
   */
  private runStartupBackup(context: SessionContext): void {
    const backupConfig = this.deps.backupConfig;
    if (!backupConfig) return;
    try {
      const sessionTree = this.deps.sessionManager.getSessionTree();
      const treeNode = sessionTree.get(context.session_id);
      const isPrimary = !treeNode?.parentSessionId;
      if (!isPrimary) return;

      let primaryCount: number | null = null;
      if (!context.isResumed) {
        // Genuinely new primary session — count it
        primaryCount = incrementPrimarySessionCounter(this.deps.db);
        samsDebug.debug('backup', 'Primary session detected', {
          sessionId: context.session_id,
          primaryCount,
          backupEnabled: backupConfig.enabled,
        });
      } else {
        samsDebug.debug('backup', 'Resumed primary session — skipping counter increment', {
          sessionId: context.session_id,
        });
      }
      if (!backupConfig.enabled) return;

      const projectRoot = this.deps.projectRoot ?? this.deps.projectPath;
      const vecAvailable = this.deps.vecAvailable ?? false;
      const project = evaluateProjectBackupTriggers(this.deps.db, context.session_index, primaryCount, backupConfig);

      // Federation piggyback, evaluated independently of the project triggers. CP-stm-094 C:
      // source and destination come from the ONE endpoint fixed at initialization (the actual
      // federation handle's database and its selected workspace root) — no second walk.
      let federation: { dbPath: string; root: string } | null = null;
      const endpoint = this.deps.federationEndpoint ?? null;
      if (this.deps.federationDb && endpoint && evaluateFederationBackupDue(this.deps.federationDb, backupConfig).due) {
        federation = { dbPath: endpoint.dbPath, root: endpoint.root };
      }
      if (!project.due && !federation) return;

      const launch = launchBackupJob({
        db: this.deps.db,
        owner: this.backupOwner,
        signal: this.deps.backgroundSignal ?? null,
        lifetime: this.deps.backupLifetime,
        config: backupConfig,
        project: project.due ? {
          dbPath: this.deps.db.filename,
          sessionIndex: context.session_index,
          force: project.force,
          projectRoot,
          vecAvailable,
          triggers: project.triggers,
          source: this.deps.source ?? null,
        } : null,
        federation,
        workerFactory: this.deps.backupWorkerFactory ?? null,
      });
      this.lastBackupLaunch = launch;
      samsDebug.info('backup', 'Backup launch', {
        sessionId: context.session_id,
        status: launch.status,
        jobId: launch.jobId,
        parts: launch.parts,
        triggers: project.triggers,
      });
    } catch (err) {
      samsDebug.warn('message', 'Backup check failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  /**
   * CP-stm-078 §4.2: format a stored start block. Unlike the request-only payload, a block is
   * produced even when no entry was selected (P5): it then carries the Available State Index or
   * cold-start text, and its key gives the monitor its bound.
   */
  private formatStartBlock(result: GetContextOutput): string {
    return formatStateBlock(result);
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
        undefined,
        { roster: await this.readConfiguredRoster() },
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
    await this.deliverFederationFault(activation.output, context, null);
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
   * @deprecated CP-035: Replaced by event-based compaction detection (CP-stm-077 removed the count heuristic).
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
    // Release item M (K-10): find the last ACTIVATION_KEYWORD_WINDOW turn starts from the end and
    // build only those turns. Earlier authored user messages are counted, not processed, so each
    // kept turn's turnIndex is unchanged: earlier message headers are still read for that count,
    // but no part before the window is stripped or scanned.
    const starts: number[] = [];
    for (let i = messages.length - 1; i >= 0 && starts.length < ACTIVATION_KEYWORD_WINDOW; i--) {
      const info = messages[i]?.info;
      if (info?.role === 'user' && isAuthoredUserMessage(info)) starts.push(i);
    }
    if (starts.length === 0) return [];
    const first = starts[starts.length - 1]!;
    let earlier = 0;
    for (let i = 0; i < first; i++) {
      const info = messages[i]?.info;
      if (info?.role === 'user' && isAuthoredUserMessage(info)) earlier++;
    }
    const turns: Turn[] = [];
    let currentTurn: Turn | null = null;

    for (let m = first; m < messages.length; m++) {
      const msg = messages[m];
      const role = msg?.info?.role;

      if (role === 'user') {
        if (!isAuthoredUserMessage(msg.info)) continue;
        if (currentTurn) turns.push(currentTurn);
        const text = this.getMessageText(msg) ?? '';
        currentTurn = {
          turnIndex: earlier + turns.length,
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

    return turns;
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
   * Uses the shared deterministic wrapper for addressed entries, navigation and whole size.
   * Saved, pending and cached payloads keep their existing bytes instead of being rewrapped.
   */
  private formatInjectionPayload(result: GetContextOutput): string | null {
    if (!hasInjectionSections(result) && !result.metadata.cold_start) {
      return null;
    }
    return formatStateBlock(result);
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
