/**
 * Module 8 — OpenCode Tool Definitions (§2.5, §2.7)
 * Converts SAMS tool handlers into OpenCode ToolDefinition objects.
 *
 * Per SPEC §2.5 role-based access:
 *   All agents (except excluded): sams_search, sams_get_state, file_search,
 *                                 session_list, session_read, session_search, session_info
 *   State-manager only: sams_write, sams_update, sams_supersede, sams_merge,
 *                       sams_sql, sams_rate_retrieval
 *   Not callable here: sams_get_context — modeled only by the retained MCP tool-definition
 *                       scaffold, pending a transport that does not exist.
 *
 * All tools registered globally via Hooks.tool. Role-based filtering enforced by
 * the config hook (CP-039) which injects permission denials for write tools on
 * non-state-manager agents. OpenCode's PermissionNext.disabled() removes denied
 * tools before the LLM sees them.
 * sams_get_context is absent from OpenCode's callable tools. Its only current representation is
 * the in-process definition scaffold in plugin/mcp-bridge.ts; no MCP transport is implemented or
 * deployed, so there is no alternate route by which an agent could call it.
 *
 * ⚠ Tool.execute returns string (JSON) — OpenCode tool contract
 * ⚠ ToolContext.sessionID provides session identity for SessionContext resolution
 * ⚠ Zod schemas must match the inputSchema shapes from mcp-bridge.ts, EXCEPT sams_sql's maintenance-
 *   only fields (mode:'maintenance', max_rows, affected_entry_ids), which are plugin-only: the MCP
 *   sams_sql stays read/write and executeSamsSQL fail-closes any maintenance attempt there (CP-052).
 */

import type { ToolDefinition, ToolContext } from '@opencode-ai/plugin';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { watchStatements } from '../core/slow-statement.js';
// CP-070 B-04b: Mode-3 logging is a second side-effect boundary; DB-derived types are narrowed
// here before any log, accessibility, or counter effect.
import { isActiveEntryType } from '../types.js';
import { withSemanticUnavailable, meaningCue } from '../embedding/visibility.js';

/**
 * CP-062 C-10 / §6.13 — attach the additive `semantic_unavailable` key.
 *
 * A LOCAL-HEALTH annotation, not per-call forensics. It is sourced from the
 * §6.12 realm condition, or a provider's local composition refusal, never inferred from a result count, an empty
 * result, or an execution path (§11.3 item 37).
 *
 * Applied at the tool boundary deliberately: every early return inside
 * `hybridSearch` and `executeFileSearchAsync` — metadata-only, unsanitizable
 * query, prefilter-empty, zero-hit — still exits through this single point, so
 * the field lands on all of them without any path needing to report an
 * execution-path indicator back. That is what keeps C-10 additive-only.
 *
 * `scope` is always `'local_project'`: this is the caller's provider health,
 * not a per-project execution claim. `sources` reports those outcomes.
 * Absent whenever the condition does not hold.
 */
import type {
  EmbeddingProvider,
  SessionContext,
  WriteInput,
  UpdateInput,
  SupersedeInput,
  MergeInput,
  SearchInput,
  GetStateInput,
  SqlInput,
  MaintenanceSqlInput,
  RateRetrievalInput,
  SessionListParams,
  SessionReadParams,
  SessionSearchParams,
  SessionInfoParams,
  FileSearchParams,
  FileSearchOutput,
} from '../types.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../write/tools.js';
import { handlerObservationContext, observeWriteLinks } from '../write/link-observations.js';
import { parseMigrationSource } from '../write/migration-source.js';
import { LINK_RELATIONS, RELATION_TEXTS } from '../core/entry-links.js';
import { hybridSearch, searchOffset, type DeliveredEntryState, type EntryPresentationFacts, type OwlSinkOut, type SearchCallObservation, type StateSearchPage } from '../read/search.js';
import { owlRenderingOf, presentSearchPage, type SearchPage } from './search-page.js';
import {
  READ_FROM_CONTINUE_WITH, READ_HINT_CONTINUE_WITH, READ_HINT_NEXT_OFFSET, LINKS_PART_HEADER,
  SUMMARY_USE_SITES,
  FILE_SEARCH_DESCRIPTION, FILE_SEARCH_PATH_PATTERN_DESCRIPTION, FILE_SEARCH_SECTION_HEADING_DESCRIPTION,
} from './read-output-text.js';
import {
  READ_HOW_ENTRIES, READ_HOW_MESSAGES, clipTitle, describeItemRange, describeItems, fitToolOutput, itemRanges, overlapOf, readFullTextThreshold, readOutputBudget,
  lineCount, utf8Length,
} from './read-output.js';
import { followLinks, GAPS_FIELDS, LinksTimeLimitError, LINKS_TOOL_MESSAGES, type LinksQuery } from '../read/navigation.js';
import { formatLinedArray, formatLinedOutput } from './search-output.js';
import { presentSessionSearch } from './session-search-page.js';
import { presentFileSearchPage } from './file-search-page.js';
import {
  recordSearchObservation, recordFetchObservation, recordFileSearchObservation, fileSearchObservationProcessCounters,
  readObservationWatermark, observationErrorCode, observeNonfatally, owlDeliveryOf, searchTiming, type ObservationSite, type ObservationHost,
} from './search-observations.js';
import { fileSearchRegime } from './file-search-regime.js';
import { FILE_SEARCH_MAX_RESULTS, READ_OUTPUT_MAX_LINES } from '../constants.js';
import { getState, executeSamsSQL, executeMaintenanceSQL, resolveActiveStateEndpoint, serializeSqlParamsForAudit } from '../read/tools.js';
import { citedCurrencyNoteClauses } from '../read/cited-currency.js';
import { computeContentHash } from '../injection/anti-feedback.js';
import { computeObservedRevision } from '../injection/revision.js';
import { SAMS_MODEL_INSTALL_PERMISSION, SAMS_SQL_MAINTENANCE_PERMISSION, SEARCH_RANKING_FAMILY, SESSION_SEARCH_MAX_RESULTS } from '../constants.js';

/** CP-stm-097 B §8.1, verbatim. */
const MODEL_SETUP_DESCRIPTION = "Installs SAMS's embedding model files on this computer. check reads the graphics card (NVIDIA through nvidia-smi), the installed model files, the model selection and the configuration keys that control it, and free disk, and lists the options this computer can use: each option's download and disk size, what SAMS would run after installing it, any configuration change it needs, and a recommendation. It downloads and writes nothing. install downloads one option's files from their publishers (llama.cpp's GitHub release, Hugging Face), checks each against SAMS's pinned SHA-256, and only then places them in the shared model folder, replacing nothing. It passes OpenCode's permission check for sams_model_install, runs in the background and returns at once; progress appears in check and sams_status. An install uses up to 8.91 GB of the user's network and 9.08 GB of disk: the choice is the user's. cancel stops the install with the given job id and keeps its partial downloads for resuming. This tool does not change SAMS configuration. New files take effect after a coordinated OpenCode service restart; a model change re-embeds the projects that follow this computer's selection, in the background.";
import { rateRetrieval } from '../read/feedback.js';
import type { StatusHostView } from '../types.js';
import { admitDatabaseFrom, admitRemoteDatabase } from '../core/remote-admission.js';
import { executeFinding, type FindingArgs } from '../repair/findings.js';
import { adoptFreshProject } from '../migration/fresh-adoption.js';
import { FILE_INDEXING_OFF_NOTE, fileIndexingOff } from '../files/scope.js';
import { ADOPT_ARGS, ADOPT_DESCRIPTION, ADOPTED_NOTE } from './adopt-text.js';
import { executeAssessment, AssessmentRefusedError, ASSESSMENT_AGENT_ROLES, ASSESSMENT_QUALITY_RATINGS, ASSESSMENT_MAX_ITEMS,
  type AssessmentArgs } from '../session/assessment.js';
import type { HostSessionReader } from '../session/served-model.js';
import { ASSESSMENT_DESCRIPTION, ASSESSMENT_ARGS } from './assessment-text.js';
import { CITERS_ARGS, CITERS_DESCRIPTION, CITERS_MAX_PHRASES, CITERS_MAX_TARGETS, CITERS_MIN_PHRASE_CHARS, findCiters, type CitersInput } from '../read/citers.js';
import { FINDING_ARGS, FINDING_DESCRIPTION, STATUS_CONSOLE_DAYS, STATUS_CONSOLE_SENTENCE } from './finding-text.js';
import { getStatus, getConsole } from '../read/status.js';
import { listOwnershipSource, type FederationRuntime } from './federation-selection.js';
import {
  VersionConflictError,
  EntrySupersededError,
  ProtectedEntryError,
  ValidationError,
  FindingRefusedError,
  SqlSecurityError,
  SqlExecutionError,
  ContentEditError,
} from '../errors.js';
import { executeFileSearchAsync, type FileRequestSpace } from '../files/search.js';
import type { SearchReaderBinding } from '../host/v2/search-reader.js';
import {
  resolveOpenCodeProjectId,
  resolveProjectFilter,
  buildSessionListScope,
  sessionList,
  sessionRead,
  sessionSearch,
  sessionSearchWithProject,
  sessionSearchOffset,
  sessionInfo,
} from '../session/session-access.js';
import { ProjectLabeler, type SessionOwnership } from '../session/session-directory.js';
import type { SessionManager } from './session.js';
import type { SamsConfig } from './config.js';
import { annotateStale } from './liveness.js';
import type { SessionPipelineState } from './liveness.js';
import { formatSearchOutputText } from './search-output.js';
import { samsDebug } from '../core/debug.js';

// ─── Types ───────────────────────────────────────────────────

/** Host operations only; tool schemas, error handling and the parameter guard stay shared. */
export interface SessionOperations {
  list(params: SessionListParams): object | Promise<object>;
  read(params: SessionReadParams): object | Promise<object>;
  search(params: SessionSearchParams, signal?: AbortSignal): object | Promise<object>;
  info(params: SessionInfoParams): object | null | Promise<object | null>;
  homeHint(sessionId: string): string | undefined | Promise<string | undefined>;
}

/** Dependencies for creating OpenCode tool definitions */
export interface ToolRegistrationDeps {
  statusHostView?: StatusHostView;
  db: Database;
  readDb: Database;
  embeddingProvider: EmbeddingProvider | null;
  sessionManager: SessionManager;
  federationDb: Database | null;
  federationReadDb?: Database | null;
  /** CP-stm-094 A: live federation facts (by reference) for sams_status; omitted by test builders. */
  federation?: FederationRuntime;
  projectPath: string;
  sessionDb: Database | null;
  /**
   * CP-stm-094 E4 (audit M-E4): the indexer's session-ownership object. Current-project
   * `session_list` uses it, so listing and indexing take one tenure decision. Omitted by test
   * builders, which then get an object built with the runtime rule below.
   */
  sessionOwnership?: SessionOwnership | null;
  /** Whether sqlite-vec extension is available (gates vec0 search) */
  vecAvailable?: boolean;
  /**
   * CP-050 (REQUIRED — audit F1): Resolved in-memory config — runtime authority for
   * search/file/session result limits and decay. Required (not optional) for a compile-time
   * guarantee that the live decision path never silently falls through to
   * snapshot/legacy/constants. The live plugin supplies it at the createOpenCodeTools call
   * (index.ts, via state.resolvedConfig).
   */
  resolvedConfig: SamsConfig;
  /**
   * S3 (OPTIONAL — by-reference): V1/V2 liveness signal for session_* degradation
   * annotation. Omitted by test builders → annotateStale() is a no-op (v1-live).
   * The live plugin threads state.sessionPipeline so mutations are visible here.
   */
  sessionPipeline?: SessionPipelineState;
  sessionOperations?: SessionOperations;
  fileSearchReader?: SearchReaderBinding;
  /** CP-stm-107: native bulk reads for the console funnel, separate from legacy sessionDb. */
  funnelHost?: import('../console/funnel.js').FunnelInput['funnelHost'];
  /** Native parent fact for sams_finding attribution; not a legacy host DB handle. */
  hostSessionParent?: (sessionID: string) => Promise<string | null>;
  observationHost?: ObservationHost;
  /** CP-stm-126 C2: the host's read of an assessed session's replies (v2 native S9); absent elsewhere, so rows read unknown. */
  hostSessionReader?: HostSessionReader | null;
  /** CP-stm-097 B: supplied by the v2 host only; registers sams_model_setup. No v1 or MCP grant. */
  modelSetup?: ModelSetupHost;
}
export interface ModelSetupHost {
  readonly environment: NodeJS.ProcessEnv;
  /** A fresh read of the configuration layers the service resolves the embedding selection from. */
  readonly layers: () => import('../embedding/setup/plan.js').EmbeddingConfigLayers;
  /** The SAMS entry's projectRoots and projectRootsExclude options as this service loaded them (release K-03). */
  readonly projectRoots?: { readonly include: unknown; readonly exclude: unknown };
}

// CP-022.15: ToolContext and ToolDefinition imported from @opencode-ai/plugin
// Compile-time API drift detection — no local copies needed.

// ─── Session Context Resolution ─────────────────────────────

/**
 * Resolve SessionContext from ToolContext.sessionID.
 * Uses SessionManager to get or create session context.
 */
function resolveSessionContext(
  deps: ToolRegistrationDeps,
  ctx: ToolContext,
): SessionContext {
  const { context } = deps.sessionManager.getOrCreateSession(
    deps.db,
    ctx.sessionID,
    deps.projectPath,
    ctx.agent,
  );
  return context;
}

/**
 * Read project_id, project_uuid, project_name, and current_phase from project_meta.
 */
function readProjectMeta(db: Database): { projectId: string; projectUuid: string; projectName: string; currentPhase: string | null } {
  const projectRow = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?',
  ).get('project_id');
  const uuidRow = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?',
  ).get('project_uuid');
  const nameRow = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?',
  ).get('project_name');
  const phaseRow = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?',
  ).get('current_phase');
  return {
    projectId: projectRow?.value ?? 'local',
    projectUuid: uuidRow?.value ?? projectRow?.value ?? 'local',
    projectName: nameRow?.value ?? projectRow?.value ?? 'local',
    currentPhase: phaseRow?.value ?? null,
  };
}

/**
 * CP-stm-087 Appendix A: the model-visible ranking span follows the compiled family (B2c wording only when B2c ships;
 * L1/R0 keep the RRF wording), and the A1 label sentence is always appended to both search descriptions.
 *
 * CP-stm-114: the B2c wording states the OWL regime's ranking, which has no preference term (wP = 0), and the two
 * behaviors that exist only there — holder-lane rows (the presenter's `lane`-keyed rows, outside the ranked list) and the
 * whole-query literal route (search-owl.ts `owlExactNeedle`: one hyphenated CP identifier or one double-quoted phrase; no match
 * falls through to the ordinary path). The earlier ranking (`b2c-nomic`, `b2c-words`: whole-entry weighted coverage,
 * lead-vector similarity and the type / confidence / status preference product) is stated as the conditional
 * alternative in the original sentence's own words; each claim is scoped to the regime that implements it.
 */
export const SEARCH_RANKING_DESCRIPTION = SEARCH_RANKING_FAMILY === 'b2c'
  ? 'word, meaning and declared-trigger matches, ranked by query words found together in one passage and by meaning similarity of the entry\'s opening. With the current embedding model, a long entry that matched in a later passage can follow the ranked rows as an unranked `lane` row, and a query that is only one hyphenated CP identifier or one double-quoted phrase returns only the entries containing it, else is ranked as above. Otherwise the earlier ranking can apply: meaning similarity, weighted query-term coverage and entry type, confidence and status.'
  : 'hybrid FTS5+vector search with RRF fusion ranking.';
export const SEARCH_LABEL_DESCRIPTION = ' class is current, record (ARCHIVE priority), ruled_out or retired; overlays lists disputed and/or status_inconsistent when superseded status and invalid_at disagree. Labels describe the entry, not its relevance or rank.';

/**
 * CP-stm-099 Part B (§5.1, D-22): what a part header says about one entry it overlaps — status, validity and, for a
 * replaced entry, its successor — so an agent that stops after one part still knows whether the entry is current.
 * `version` is deliberately absent. Successor keys appear exactly when `invalid_at` is not null (processEntryRow's
 * predicate).
 */
export function getStateEntryDescriptor(entry: Record<string, unknown>, bytes: number): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(entry, 'error')) return { entry_id: entry.entry_id ?? null, error: true, bytes };
  const invalidAt = entry.invalid_at ?? null;
  return {
    entry_id: entry.entry_id ?? null, title: clipTitle(entry.title), bytes,
    epistemic_status: entry.epistemic_status ?? null, invalid_at: invalidAt,
    ...(invalidAt !== null ? { superseded_by: entry.superseded_by ?? null, current_successor: entry.current_successor ?? null } : {}),
  };
}

/**
 * CP-stm-099 Part C (CP §6.1): a `session_read` answer within the output budget. The message array (or the stale
 * envelope around it) is laid out one message per line; a text over the budget or line limit arrives in byte parts
 * whose first line names the messages it overlaps by ID and 1-based position in this call's array.
 */
export function sessionReadOutput(
  value: unknown, callArgs: Record<string, unknown>, outputCursor: unknown, budget: number,
): string {
  const enveloped = !Array.isArray(value);
  const messages = enveloped ? (value as { data?: unknown } | null)?.data : value;
  const lined = enveloped ? formatLinedOutput(value, ['data']) : formatLinedArray(value as unknown[]);
  const list = Array.isArray(messages) ? messages as Array<Record<string, unknown> | null> : [];
  const ranges = itemRanges(lined, enveloped ? 1 : 0);
  const aligned = Array.isArray(messages) && ranges.length === list.length;
  return fitToolOutput(lined, {
    budget, args: callArgs, outputCursor, how: READ_HOW_MESSAGES,
    describe: aligned
      ? describeItems(ranges, i => ({ message_id: list[i]?.message_id ?? null, position: i + 1, bytes: ranges[i].end - ranges[i].start }), 'messages')
      : undefined,
  }).text;
}

/** CP-stm-087 A2: where this wrapper's observation is recorded (the caller-home database file). */
function observationSite(deps: ToolRegistrationDeps, ctx: { sessionID?: string; messageID?: string; agent?: string; id?: string }, surface: ObservationSite['surface']): ObservationSite {
  let ownerProjectUuid = 'local';
  try { ownerProjectUuid = readProjectMeta(deps.db).projectUuid; } catch { /* recorded as 'local' */ }
  // CP-stm-099 (C-0.8): the OpenCode host spreads its tool context, including an optional callID, into plugin calls;
  // the plugin's public ToolContext type does not declare it, so it is read structurally and kept only as a string.
  const callID = (ctx as { callID?: unknown }).callID;
  return {
    db: deps.db,
    sessionDb: deps.sessionDb, ownerProjectUuid,
    executorSessionId: ctx.sessionID ?? null, executorMessageId: ctx.messageID ?? null, observedAgentId: ctx.agent ?? null, surface,
    hostCallId: deps.observationHost ? ctx.id : typeof callID === 'string' ? callID : null,
    ...deps.observationHost,
  };
}

/** The page size the search applied (input, then config, then 10), as hybridSearch resolves it. */
function effectiveSearchMaxResults(args: unknown, config: { sams_search_max_results?: number } | undefined): number {
  const raw = (args as { max_results?: unknown } | null)?.max_results;
  let n = typeof raw === 'number' ? raw : config?.sams_search_max_results ?? 10;
  if (isNaN(n) || n < 1) n = 10;
  return n;
}

// ─── Mode 3 Injection Logging ────────────────────────────────

/**
 * Log Mode 3 (direct retrieval) entries to injection_log.
 *
 * SPEC §5.1 MUST: when sams_search or sams_get_state return entries, SAMS MUST insert
 * injection_log rows with injection_type='mode3_retrieval', still_in_context=1 (the change
 * monitor reads them). CP-stm-090 A-W1: state_entries is not updated; the access_count,
 * last_accessed_at and r0f-only storage_strength bumps were retired.
 *
 * CP-029.07: When federationDb is provided, routes each cross-project entry's injection_log
 * row to its home project DB.
 *
 * Non-fatal: wrapped in try/catch — logging failure MUST NOT break search/retrieval.
 *
 * @param db       Primary write database connection
 * @param entries  Entries returned to the agent (must have entry_id + content)
 * @param sessionId OpenCode session ID from ToolContext
 * @param federationDb Federation database for cross-project routing (CP-029.07)
 */
export function logMode3Retrievals(
  db: Database,
  entries: Array<Mode3ReturnedEntry>,
  sessionId: string,
  federationDb?: Database | null,
  executionHooks?: Mode3ExecutionHooks,
  carrierMessageId?: string,
): void {
  if (!entries.length || !sessionId) return;

  // ── Phase 1: whole-call preflight (CP-070 B-04b) ──
  // Snapshot the complete returned set and route/read-only-validate EVERY target across local and
  // all remote projects before the first local write, writable remote open, journal-mode change,
  // sidecar creation, log/accessibility/counter mutation, or transaction.
  let plan: Mode3Plan;
  try {
    plan = preflightMode3Retrievals(db, [...entries], federationDb);
  } catch (err) {
    // An inactive/unresolved target anywhere in the original set yields ZERO Mode-3 effect in
    // every project — including local entries earlier in input order. Non-fatal by contract.
    samsDebug.warn('tools', 'logMode3Retrievals preflight rejected the call; no Mode-3 effect applied', {
      error: err instanceof Error ? err.message : String(err),
      entryCount: entries.length,
      sessionId,
    });
    return;
  }

  // Internal deterministic race seam used only by focused tests. Production callers omit it.
  executionHooks?.afterPreflight?.();

  // ── Phase 2: per-project execution ──
  // Each batch revalidates after its writable open and again inside its own transaction, then
  // applies wholly or not at all. This is NOT distributed atomicity: an out-of-band race after a
  // clean preflight fails that batch closed without rolling back independently committed batches.
  if (plan.local.length > 0) {
    try {
      // CP-stm-078 §4.3: local retrievals record their carrier message and delivery revision.
      // Remote batches keep today's columns: under U1 (answered A) another project's entries are
      // not monitored, and a remote home this plugin never opened may not have the columns.
      writeMode3Batch(db, plan.local, sessionId, 'local', executionHooks, carrierMessageId);
    } catch (err) {
      samsDebug.warn('tools', 'logMode3Retrievals local batch failed', {
        error: err instanceof Error ? err.message : String(err),
        targetCount: plan.local.length,
        sessionId,
      });
    }
  }

  for (const batch of plan.remote) {
    try {
      applyRemoteMode3Batch(batch, sessionId, executionHooks, federationDb);
    } catch (err) {
      samsDebug.warn('tools', 'logMode3Retrievals remote batch failed', {
        projectId: batch.projectId,
        error: err instanceof Error ? err.message : String(err),
        targetCount: batch.targets.length,
        sessionId,
      });
    }
  }
}

/**
 * An entry as returned to the agent. CP-stm-078 §4.3: `epistemic_status` and `invalid_at`, when
 * present, are the values read together with `content`, so a carrier row's revision describes what
 * the agent was given. When they are absent the revision is unknown and is stored as NULL.
 */
export interface Mode3ReturnedEntry {
  entry_id: string;
  content: string;
  epistemic_status?: string;
  invalid_at?: string | null;
  /**
   * The home the caller read this result from, when it knows (sams_search: the result's
   * project_id). A result whose ID routes to a different home than it was read from is
   * mismatched provenance: the whole call is rejected without effect, as for any unresolved
   * target, rather than recording one home's body against the other's entry.
   */
  home?: 'local' | 'remote';
}

/** A Mode-3 target routed to exactly one database and validated active during preflight. */
interface Mode3Target {
  entry_id: string;
  content: string;
  /** Delivered status and validity (local targets only; see Mode3ReturnedEntry). */
  delivered?: { epistemic_status: string; invalid_at: string | null };
}

function deliveredState(entry: Mode3ReturnedEntry): Mode3Target['delivered'] {
  if (typeof entry.epistemic_status !== 'string' || entry.invalid_at === undefined) return undefined;
  return { epistemic_status: entry.epistemic_status, invalid_at: entry.invalid_at };
}

/** One remote project's validated Mode-3 batch. */
interface Mode3RemoteBatch {
  projectId: string;
  projectName: string;
  dbPath: string;
  targets: Mode3Target[];
}

/** The complete routed plan for one Mode-3 call. */
interface Mode3Plan {
  local: Mode3Target[];
  remote: Mode3RemoteBatch[];
}

/**
 * @internal Deterministic test seams for the three Mode-3 race boundaries. Ordinary production
 * callers omit this argument; the callbacks exist so the required revalidation behavior can be
 * proved without weakening or mocking any database check.
 */
export interface Mode3ExecutionHooks {
  afterPreflight?: () => void;
  afterRemoteWritableOpen?: (projectId: string, db: Database) => void;
  afterBatchBegin?: (label: string, db: Database) => void;
}

/** Whole-call preflight rejection — aborts every project's Mode-3 effect before any write. */
class Mode3PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Mode3PreflightError';
  }
}

/**
 * CP-070 B-04b phase 1. Route every returned ID to exactly one local or ACTIVE federation project
 * and validate its raw type through READ-ONLY access only. Unresolved, multiply routed, malformed,
 * unavailable, or inactive targets reject the whole call.
 */
function preflightMode3Retrievals(
  db: Database,
  entries: Array<Mode3ReturnedEntry>,
  federationDb?: Database | null,
): Mode3Plan {
  const local: Mode3Target[] = [];
  const remoteGroups = new Map<string, { projectName: string; dbPath: string; targets: Mode3Target[] }>();

  for (const entry of entries) {
    const endpoint = resolveActiveStateEndpoint(db, entry.entry_id, federationDb);
    if (!endpoint) {
      throw new Mode3PreflightError(
        `target ${entry.entry_id} is malformed, unavailable, inactive, unresolved, or multiply routed`,
      );
    }
    const routedHome = endpoint.project_id === null ? 'local' : 'remote';
    if (entry.home !== undefined && entry.home !== routedHome) {
      throw new Mode3PreflightError(
        `target ${entry.entry_id} was read from the ${entry.home} home but routes to the ${routedHome} home`,
      );
    }
    if (endpoint.project_id === null) {
      local.push({ entry_id: endpoint.entry_id, content: entry.content, delivered: deliveredState(entry) });
      continue;
    }

    if (!federationDb) {
      throw new Mode3PreflightError(`target ${entry.entry_id} resolved remotely without a federation registry`);
    }

    const projects = federationDb.query<{ id: string; path: string; name: string; db_relative: string }, [string]>(
      'SELECT id, path, name, db_relative FROM projects WHERE id = ? AND active = 1',
    ).all(endpoint.project_id);
    if (projects.length !== 1) {
      throw new Mode3PreflightError(
        `target ${entry.entry_id} resolved to ${projects.length} exact active federation identities`,
      );
    }

    const project = projects[0];
    const dbPath = join(project.path, project.db_relative);
    if (!existsSync(dbPath)) {
      throw new Mode3PreflightError(`federation project ${project.name} database is unavailable`);
    }

    const group = remoteGroups.get(project.id) ?? { projectName: project.name, dbPath, targets: [] };
    group.targets.push({ entry_id: endpoint.entry_id, content: entry.content });
    remoteGroups.set(project.id, group);
  }

  // Validate remote targets through READ-ONLY connections: no writable open, no
  // `PRAGMA journal_mode` change, no -wal/-shm sidecar creation during preflight.
  const remote: Mode3RemoteBatch[] = [];
  for (const [projectId, group] of remoteGroups) {
    admitDatabaseFrom(federationDb, group.dbPath);
    const readOnlyDb = watchStatements(new Database(group.dbPath, { readonly: true }), 'project-tool-read');
    try {
      readOnlyDb.exec('PRAGMA busy_timeout = 2000');
      // Cached statements belong to this transient handle and finalize even on preflight errors.
      const lookup = readOnlyDb.query<{ id: number; type: string }, [string]>(
        'SELECT id, type FROM state_entries WHERE entry_id = ?',
      );
      for (const target of group.targets) {
        const row = lookup.get(target.entry_id);
        if (!row) {
          throw new Mode3PreflightError(`target ${target.entry_id} not found in project ${group.projectName}`);
        }
        if (!isActiveEntryType(row.type)) {
          throw new Mode3PreflightError(
            `target ${target.entry_id} is a retired (inactive) state entry in project ${group.projectName}`,
          );
        }
      }
    } finally {
      try { readOnlyDb.close(); } catch { /* ignore close failure */ }
    }
    remote.push({ projectId, projectName: group.projectName, dbPath: group.dbPath, targets: group.targets });
  }

  return { local, remote };
}

/**
 * Apply one validated batch inside a single transaction, revalidating the complete target set
 * before the first write. Applies wholly or not at all (CP-070 B-04b phase 2).
 */
function writeMode3Batch(
  target: Database,
  targets: Mode3Target[],
  sessionId: string,
  label: string,
  executionHooks?: Mode3ExecutionHooks,
  carrierMessageId?: string,
): void {
  const carrier = typeof carrierMessageId === 'string' && carrierMessageId.length > 0 ? carrierMessageId : null;
  const lookup = target.query<{ id: number; type: string }, [string]>(
    'SELECT id, type FROM state_entries WHERE entry_id = ?',
  );
  const plainInsert = target.query(`
    INSERT INTO injection_log
      (session_id, state_entry_id, injection_type, content_hash, still_in_context, injected_at)
    VALUES (?, ?, 'mode3_retrieval', ?, 1, datetime('now'))
  `);
  // CP-stm-078 §4.3: the carrying assistant message exists while its tool runs, so the row
  // starts held and saved; reconciliation corrects both after undo, fork or compaction.
  const carrierInsert = carrier === null ? null : target.query(`
    INSERT INTO injection_log
      (session_id, state_entry_id, injection_type, content_hash, still_in_context, injected_at,
       carrier_message_id, observed_revision, carrier_saved)
    VALUES (?, ?, 'mode3_retrieval', ?, 1, datetime('now'), ?, ?, 1)
  `);
  // CP-stm-090 A-W1: no state_entries counter is updated by a retrieval (access_count, last_accessed_at
  // and, under r0f, storage_strength were exposure, not use; nothing that selects or orders reads them).


  let inTransaction = false;
  try {
    target.exec('BEGIN IMMEDIATE');
    inTransaction = true;

    executionHooks?.afterBatchBegin?.(label, target);

    // Revalidate the whole batch inside the transaction, before the first side effect.
    const resolved: Array<{ id: number; content: string; delivered: Mode3Target['delivered'] }> = [];
    for (const t of targets) {
      const row = lookup.get(t.entry_id);
      if (!row) {
        throw new Error(`${label} batch: ${t.entry_id} disappeared before its Mode-3 write`);
      }
      if (!isActiveEntryType(row.type)) {
        throw new Error(`${label} batch: ${t.entry_id} became inactive before its Mode-3 write`);
      }
      resolved.push({ id: row.id, content: t.content, delivered: t.delivered });
    }

    for (const r of resolved) {
      if (carrierInsert) {
        // The revision describes what the agent was given: the returned body with the status and
        // validity read alongside it. A later read here could mix in a change made after the
        // agent's copy was produced, so without the delivered values the revision is unknown
        // (NULL) and the monitor compares this row by content hash.
        const revision = r.delivered
          ? computeObservedRevision(r.content, r.delivered.epistemic_status, r.delivered.invalid_at)
          : null;
        carrierInsert.run(sessionId, r.id, computeContentHash(r.content), carrier, revision);
      } else {
        plainInsert.run(sessionId, r.id, computeContentHash(r.content));
      }
    }

    target.exec('COMMIT');
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      try { target.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    }
    throw err;
  }
}

/**
 * CP-029.07 + CP-070 B-04b: apply one remote project's Mode-3 batch. The writable open and
 * journal-mode change happen only AFTER the whole-call preflight passed; the batch is then
 * revalidated after the writable open and again inside its transaction.
 */
function applyRemoteMode3Batch(
  batch: Mode3RemoteBatch,
  sessionId: string,
  executionHooks?: Mode3ExecutionHooks,
  source?: Database | null,
): void {
  admitDatabaseFrom(source, batch.dbPath);
  admitRemoteDatabase(batch.dbPath);
  const remoteDb = watchStatements(new Database(batch.dbPath), 'project-tool-write');
  try {
    remoteDb.exec('PRAGMA busy_timeout = 2000');
    remoteDb.exec('PRAGMA journal_mode = WAL');

    executionHooks?.afterRemoteWritableOpen?.(batch.projectId, remoteDb);

    // Revalidate after the writable open, before the transaction.
    const lookup = remoteDb.query<{ id: number; type: string }, [string]>(
      'SELECT id, type FROM state_entries WHERE entry_id = ?',
    );
    for (const target of batch.targets) {
      const row = lookup.get(target.entry_id);
      if (!row || !isActiveEntryType(row.type)) {
        throw new Error(
          `remote batch ${batch.projectName}: ${target.entry_id} failed revalidation after writable open`,
        );
      }
    }

    writeMode3Batch(remoteDb, batch.targets, sessionId, `remote ${batch.projectName}`, executionHooks);
  } finally {
    remoteDb.close();
  }
}

// ─── Business Error Detection (CP-022.11) ───────────────────

/**
 * Check if an error is a known business-logic error that should be returned
 * as a JSON string to the agent (not thrown to crash the tool).
 *
 * Business errors: version conflict, superseded entry, protected entry,
 * validation failure, SQL security violation, refused content edits (CP-stm-096).
 *
 * Unexpected errors (DB corruption, null pointer, etc.) should propagate
 * so OpenCode's tool framework handles them correctly.
 */
function isBusinessError(e: unknown): boolean {
  return (
    e instanceof VersionConflictError ||
    e instanceof EntrySupersededError ||
    e instanceof ProtectedEntryError ||
    e instanceof ValidationError ||
    e instanceof SqlSecurityError ||
    e instanceof SqlExecutionError ||
    e instanceof ContentEditError ||
    e instanceof FindingRefusedError ||
    e instanceof LinksTimeLimitError
  );
}

export function serializeBusinessError(e: unknown): Record<string, unknown> {
  const error = e instanceof Error ? e.message : String(e);
  if (e instanceof VersionConflictError) return { error, code: 'VERSION_CONFLICT', current_version: e.actual_version };
  if (e instanceof EntrySupersededError) return { error, code: 'ENTRY_SUPERSEDED', superseded_by: e.superseded_by, superseded_via: e.superseded_via };
  if (e instanceof ProtectedEntryError) return { error, code: 'ENTRY_PROTECTED', protected_entries: e.protected_entries };
  if (e instanceof ValidationError) return { error, code: 'VALIDATION', field: e.field };
  if (e instanceof SqlSecurityError) return { error, code: 'SQL_REFUSED', violation: e.violation };
  if (e instanceof SqlExecutionError) return { error, code: 'SQL_ERROR' };
  if (e instanceof FindingRefusedError) return { error, code: 'FINDING_REFUSED' };
  if (e instanceof LinksTimeLimitError) return { error, code: e.code };
  if (e instanceof ContentEditError) {
    return {
      error, code: 'CONTENT_EDIT', problem: e.problem, edit: e.edit,
      ...(e.other_edit !== undefined ? { other_edit: e.other_edit } : {}),
      ...(e.matches !== undefined ? { matches: e.matches } : {}),
      ...(e.occurrences !== undefined ? { occurrences: e.occurrences } : {}),
      ...(e.near_match !== undefined ? { near_match: e.near_match } : {}),
      ...(e.failed_edits !== undefined ? { failed_edits: e.failed_edits } : {}),
    };
  }
  throw e;
}

function maintenanceStatementType(sql: string): string {
  const trimmed = sql.trim().toUpperCase();
  if (trimmed.startsWith('WITH')) {
    return trimmed.match(/\b(INSERT|UPDATE|DELETE|SELECT)\b/)?.[1] ?? 'WITH';
  }
  return trimmed.split(/\s+/)[0] ?? 'UNKNOWN';
}

function maintenanceTargetTable(sql: string): string {
  const upper = sql.trim().toUpperCase();
  const insertMatch = upper.match(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(\w+)/);
  if (insertMatch) return insertMatch[1].toLowerCase();
  const updateMatch = upper.match(/UPDATE\s+(?:OR\s+\w+\s+)?(\w+)\s+SET/);
  if (updateMatch) return updateMatch[1].toLowerCase();
  const deleteMatch = upper.match(/DELETE\s+FROM\s+(\w+)/);
  if (deleteMatch) return deleteMatch[1].toLowerCase();
  return 'unknown';
}

// ─── Tool Definitions ───────────────────────────────────────

export const CREATION_SUMMARY_DESCRIPTION = 'Your summary of the entry, used where the entry itself is not shown ' + SUMMARY_USE_SITES + '. After trimming, 10–600 characters and shorter than the content. When the entry is created: a short entry is its own summary and yours is not stored; otherwise valid text is stored, and invalid text is neither stored nor shortened - SAMS stores an extract awaiting your summary, with a warning saying why. A declined write (REINFORCE, MERGE_SUGGESTED) stores no summary.';
export const UPDATE_SUMMARY_DESCRIPTION = 'Your summary of the entry, used where the entry itself is not shown ' + SUMMARY_USE_SITES + '. After trimming, 10–600 characters and shorter than the content. Rejected text is not stored or shortened. On rejection, unchanged content keeps its previous summary; changed long content gets an extract awaiting an agent summary; changed short content is its own summary and needs no agent summary. The warning reports which result was kept.';
export const ENTRY_ID_DESCRIPTION = 'Entry ID as SAMS shows it (project-name:number) or as stored (project-uuid:number). An entry of another project also needs target_project naming that project.';
export const SUPERSEDE_DESCRIPTION = "Replace an entry with a successor when the understanding itself has changed. The old entry is marked superseded and linked to its successor; nothing is deleted. Fields you omit carry over from the old entry: title, type, section, tags, triggers, subject, confidence, confidence_source and preserve_until. epistemic_status starts as 'asserted' and valid_at is unset unless you supply them; injection_priority and foundational are re-derived unless supplied or deliberately pinned. successor_metadata reports each of these fields' value and source; compact_summary_status says whether an agent summary is pending. The old entry's ratings can count for the successor unless different_subject is true.";
export const WRITE_DESCRIPTION = "Create a new state entry, unless SAMS's duplicate check returns another action. If your content matches an existing entry's after ignoring dates (YYYY-MM-DD, with optional THH:MM) and whitespace, SAMS returns REINFORCE: the existing entry is strengthened, and your content and metadata are not stored. Otherwise, a closely similar entry of the same type (and section) returns MERGE_SUGGESTED with up to three similar entries and their summaries, and nothing is created; agent_state entries in section 'Session Performance' skip this similarity check. Check action before reporting what was stored.";
export const SKIP_AUDN_DESCRIPTION = 'Create the entry without any duplicate check, including the date- and whitespace-insensitive match. Use when you have established that a separate entry is warranted, for example an intentional provenance-preserving split; similar wording alone does not mean the state is the same.';
export const SQL_PROJECT_DESCRIPTION = "Read mode only, with target:'project': a registered project's name or UUID; omit for this project. SAMS opens that database read-only with the vector extension loaded. Writes and maintenance cannot use project.";
export const UPDATE_VALID_AT_DESCRIPTION = 'When this entry\'s state became true (ISO 8601; no offset means UTC); replaces the stored value. Omit to leave it unchanged.';
export const SUCCESSOR_VALID_AT_DESCRIPTION = 'When the successor\'s state became true (ISO 8601; no offset means UTC). Omit to record no start time: an unset valid_at has no lower bound in point-in-time queries; it does not mean "now". The old entry\'s valid_at is not copied.';
export const SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION = "Set true when the successor answers a different question than the entry it replaces, so that an agent that found that entry useful would not find the successor useful for the same question or work. The old entry's ratings then stop counting for the successor. The subject is the question an entry answers, not the claim made about it and not subject_id: omit this for corrections, refutations, narrowing, broadening and consolidation that continue the old entry's question, for a closure or retirement record about the same subject, for the summary successor of a decomposition, and whenever you are unsure. Written once; it cannot be changed afterwards.";
export const MERGE_DIFFERENT_SUBJECT_DESCRIPTION = "Set true when the merged entry answers a different question than the entries it merges, so that an agent that found them useful would not find it useful for the same question or work. The sources' ratings then stop counting for the merged entry. The subject is the question an entry answers, not the claim made about it and not subject_id; omit this whenever you are unsure. Written once; it cannot be changed afterwards.";
// CP-stm-109 C2: what a rating does, single-homed here (it was /sams-schema Rating Effects); the bridge publishes it too.
export const RATE_DESCRIPTION = "Record how useful an entry was in one use (state-manager only). Every rating is stored as a `retrieval_feedback` row. A score of 0.4 or above also counts, for the rated entry itself, for the session-start rated-useful list (fewer than 30 active project days), endorsement renewal and pin order, and pairs the entry for co-activation with entries rated useful in the same session within 60 seconds (version-keyed); a lower score is the row only. An entry that replaced others through `sams_supersede` or `sams_merge` also counts the ratings of 0.4 or above of every entry it replaced, directly or through earlier replacements, at their original times; a write that declared `different_subject: true` (stored as `metadata.subject_continuity = 'different'`) stops this carry at that write. These carried ratings count only for the rated-useful list, not endorsement renewal or pin order, and each only while it is fewer than 30 active project days old and fewer than 15 have passed since the later of the rating's time and the entry's latest renewal: a rating of 0.4 or above on the entry itself, a later-created entry citing it, or an indexed session-text mention after the entry was written. A fetch is not a renewal. While an entry is `disputed`, none of its ratings, own or carried, count at session start; the rows remain. This build updates no `state_entries` column when a rating is recorded; older builds still do.";
export const GET_STATE_CORE_DESCRIPTION = "Get full entries by ID (project-name:number or project-uuid:number; other projects' entries are read through federation). Each requested ID returns the entry or an error saying why not. For an entry that is no longer current, superseded_by names its immediate replacement when available, and superseded_via says whether by supersession or merge. current_successor names a current entry only if following replacements reaches one. A null pointer means that lookup did not establish its target; it does not prove that no replacement was recorded or that the original entry still holds. Retrieve a named entry and inspect its validity before treating it as current. SAMS-generated times are UTC; times you supplied are returned as supplied.";
// CP-stm-096 §5.6: content_edits on sams_update and sams_supersede. The bridge (mcp-bridge.ts) publishes the same strings.
export const CONTENT_DESCRIPTION = "The entry's complete new text. To change only part of it, give content_edits instead.";
export const NEW_CONTENT_DESCRIPTION = "The successor's complete text. Give this or content_edits.";
export const CONTENT_EDIT_RULES = "Quote text exactly as the entry stores it, whitespace and punctuation included; CRLF line ends match LF, and an entry stored with CRLF is saved with LF throughout. Every quote is matched against the text you read, not against another edit's result. Edits may not overlap, and an insertion may not touch a replaced span or share its point with another insertion; combine such edits into one. All edits apply or none does: if a quote is missing or occurs more than once, the entry is not written; the error names each failing edit and, for the first, shows the stored text around a repeated quote or may show text that differs from a missing quote only in whitespace. The result is stored as the same complete text would be: summary rules, keyword index, embedding and change history are unchanged.";
export const UPDATE_CONTENT_EDITS_DESCRIPTION = "Changes to the entry's content at the version you name, instead of its complete text in content (give at most one of the two). " + CONTENT_EDIT_RULES;
export const SUPERSEDE_CONTENT_EDITS_DESCRIPTION = "The successor's content, built by changing the old entry's content at the version you name (version is then required), instead of its complete text in new_content (give one of the two). " + CONTENT_EDIT_RULES;
export const SUPERSEDE_VERSION_DESCRIPTION = "The old entry's version as you read it (sams_get_state). Required with content_edits; recommended with new_content. When given, the supersede is refused with VERSION_CONFLICT if the entry's version has changed since.";
export const EDIT_OP_DESCRIPTION = "replace, insert_after, insert_before or append";
export const EDIT_OLD_TEXT_DESCRIPTION = "replace: the exact text to replace, occurring exactly once";
export const EDIT_NEW_TEXT_DESCRIPTION = "replace: the text that takes its place; required, and empty deletes";
export const EDIT_ANCHOR_DESCRIPTION = "insert_after, insert_before: exact text occurring exactly once; text goes immediately after or before it, and it stays";
export const EDIT_TEXT_DESCRIPTION = "insert_after, insert_before: the text to add. append: the text to add at the end as a new paragraph; SAMS adds line breaks until a blank line separates it";

// CP-stm-128: the link arguments of the write tools, as shipped (stage6-texts/final/strings.json, toolTexts; session 5's
// final `checked` field text, ISC 19341). tests/static/cp128-shipped-strings.test.ts holds every CP-128 string to that file.
export const WRITE_LINKS_DESCRIPTION = "What this entry relies on, and what conflicts with it: your judgment, recorded, not inferred by SAMS. Each link has `rel` — `relies_on`, or `conflicts_with` for a source that does not fit with a claim the entry still makes, or counts against it — and exactly one target: `entry` (`<project>:<n>`), `file` (a path in this project), or `citation` (a source outside the project, written as you would cite it). Optional: `at`, where in the target (a page, section, line, paragraph or timestamp); `quote`, words taken from the target; `checked`, when the target was verified to say this, by you or in a verification the request reports (whose it was goes in `note`): a time with its UTC offset or `Z`, as that verification gave it; leave `checked` out if it gave no time or no offset; `note`, a few words on why it bears. SAMS records them, reports whether a quote is present in the file and whether a cited entry is still current, and never judges that a source supports the entry.";
export const UPDATE_LINKS_DESCRIPTION = "Each link as on `sams_write`; the whole set, as on `sams_supersede`.";
export const SUPERSEDE_LINKS_DESCRIPTION = "Each link as on `sams_write`. This list is the entry's whole set of links, so it must hold every one you are keeping, not only the one you are adding, and the result names each link it removed. Giving it says the links hold for the text you are writing, so judge each one you keep against that text. To add or remove a link without saying anything about the others, use `links_change` instead. Omit both and the entry keeps the links it has; where the text changed, they are shown as carried. Declaring a different subject carries nothing.";
export const SUPERSEDE_LINKS_CHANGE_DESCRIPTION = "Add or remove links without saying anything about the others. `add`: links to add, replacing any link with the same relation, target, place and quote. `remove`: links to drop, each named by its target; add `rel`, `at` or `quote` to drop only the links to that target that match, otherwise every link to it goes. Any you do not hold are reported. Removals apply first, so to correct a link, remove it and add the corrected one. Links you do not name keep their dates, and where the text changed they are shown as carried. Cannot be given together with `links`.";
export const AS_ON_SUPERSEDE_DESCRIPTION = "As on `sams_supersede`.";

// CP-stm-128 C9: `sams_links` (§3.5 item 13) and session 3's clause on `sams_search` (§3.5 item 8, ISC 18323). Each
// text is defined once here and used by both registrations (this file and the dormant scaffold, plugin/mcp-bridge.ts).
export const LINKS_DESCRIPTION = 'Follow the links agents record on entries, `relies_on` and `conflicts_with`. Ask one of: `entry_id`, what that entry relies on, and with `depth`, what those sources rely on in turn; `target`, which entries rely on or conflict with a given entry or project file; `gaps`, entries in a scope that record nothing they rely on, that record a conflict, or whose links were carried through a revision without being given again. Every result states what it covered and what it left out.';
export const LINKS_ARGS = {
  entry_id: "An entry, '<project>:<n>'. Returns what it relies on and what it conflicts with.",
  target: 'An entry or a path in the project. Returns the entries whose links name it.',
  quote: 'Words to narrow a target lookup: links whose own quote contains them or lies within them, and links that quote nothing.',
  gaps: 'A scope to look through: type, section, tags, as on sams_search. With problems: true it also reads the files and lists entries whose links report a problem — a quote not found, a target missing, an entry replaced since it was checked.',
  depth: 'Steps to follow along relies_on, 1 to 8, default 1. Works forward from entry_id and backward from target. Each step is listed with its level.',
  check_files: 'With entry_id or target, read the files now to check quoted words. Default false: links are returned without a file check, reported as not checked.',
  project_ids: 'As on sams_search.',
  project_group: 'As on sams_search.',
  cross_project: 'As on sams_search.',
  output_cursor: READ_FROM_CONTINUE_WITH,
} as const;
export const SEARCH_LINKS_CLAUSE = 'Search does not read the links agents record on entries; `sams_links` lists them.';

/**
 * CP-stm-128 §3.1: flat objects, a `rel` enum and optional strings, as CP-096 P12. Unlike CONTENT_EDIT_ITEM they pass
 * unknown keys through: a host that parses arguments (v2) would otherwise strip a key such as `lines` before core can
 * name it, and the link would be stored without the place the agent gave. Core validates every field.
 *
 * The enum stays (ruling 3 of 2026-11-16: a listed pair prevents most wrong relations), and carries core's own
 * sentences: a host that validates the schema (v2) refuses a wrong or missing `rel` with the schema's message under its
 * own path prefix, so without them the agent would see only the validator's default text.
 */
const RELATION = z.enum(LINK_RELATIONS, {
  error: issue => issue.input === undefined ? RELATION_TEXTS.missing()
    : RELATION_TEXTS.unknown(typeof issue.input === 'string' ? issue.input : JSON.stringify(issue.input)),
});
const LINK_ITEM = z.object({
  rel: RELATION,
  entry: z.string().optional(),
  file: z.string().optional(),
  citation: z.string().optional(),
  at: z.string().optional(),
  quote: z.string().optional(),
  checked: z.string().optional(),
  note: z.string().optional(),
}).passthrough();
const LINK_REMOVE_ITEM = z.object({
  entry: z.string().optional(),
  file: z.string().optional(),
  citation: z.string().optional(),
  rel: RELATION.optional(),
  at: z.string().optional(),
  quote: z.string().optional(),
}).passthrough();
const LINKS_CHANGE = z.object({
  add: z.array(LINK_ITEM).optional(),
  remove: z.array(LINK_REMOVE_ITEM).optional(),
}).passthrough();

/** CP-stm-096 P12: a flat object with an op enum and optional strings (no union, no passthrough); core enforces per-op fields. */
const CONTENT_EDIT_ITEM = z.object({
  op: z.enum(['replace', 'insert_after', 'insert_before', 'append']).describe(EDIT_OP_DESCRIPTION),
  old_text: z.string().optional().describe(EDIT_OLD_TEXT_DESCRIPTION),
  new_text: z.string().optional().describe(EDIT_NEW_TEXT_DESCRIPTION),
  anchor: z.string().optional().describe(EDIT_ANCHOR_DESCRIPTION),
  text: z.string().optional().describe(EDIT_TEXT_DESCRIPTION),
});


/**
 * Create all SAMS OpenCode tool definitions.
 * Returns a record keyed by tool name — ready for Hooks.tool.
 *
 * All 14 tools registered. sams_get_context is not among them: it exists only in the retained
 * MCP definition scaffold, which has no transport and is not exposed by the deployed plugin.
 */
export function createOpenCodeTools(deps: ToolRegistrationDeps): Record<string, ToolDefinition> {
  const tools: Record<string, ToolDefinition> = {};

  // ─── Write Tools (state-manager only via system instructions) ─

  tools.sams_write = {
    description: WRITE_DESCRIPTION,
    args: {
      type: z.enum(['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide']).describe('Entry type'),
      content: z.string().describe('Entry content'),
      compact_summary: z.string().optional().describe(CREATION_SUMMARY_DESCRIPTION),
      title: z.string().optional().describe('Entry title'),
      section: z.string().optional().describe('Section path'),
      tags: z.array(z.string()).optional().describe('Tags array'),
      triggers: z.array(z.string()).optional().describe('Trigger phrases'),
      links: z.array(LINK_ITEM).optional().describe(WRITE_LINKS_DESCRIPTION),
      confidence: z.number().optional().describe('Confidence (0-1)'),
      confidence_source: z.enum(['explicit', 'inferred', 'derived', 'bayesian']).optional().describe('Confidence source'),
      injection_priority: z.enum(['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE']).optional().describe('Injection priority tier'),
      subject_type: z.enum(['agent', 'tool', 'subsystem', 'concept', 'external_system']).optional().describe('Subject type'),
      subject_id: z.string().optional().describe('Subject identifier'),
      epistemic_status: z.enum(['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded']).optional().describe('Epistemic status'),
      valid_at: z.string().optional().describe('Valid-at timestamp'),
      preserve_until: z.string().optional().describe('Preserve-until timestamp'),
      foundational: z.boolean().optional().describe('Foundational flag'),
      skip_audn: z.boolean().optional().describe(SKIP_AUDN_DESCRIPTION),
      on_behalf_of_session_id: z.string().optional().describe('Delegation: original session ID'),
      on_behalf_of_actor_type: z.string().optional().describe('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.'),
      on_behalf_of_actor_id: z.string().optional().describe('Delegation: original actor ID'),
      migration_source: z.object({}).passthrough().optional().describe(
        'Optional Markdown migration source. Load `/state-migration` for the closed contract.',
      ),
      target_project: z.string().optional().describe('Cross-project target'),
      source_entry_id: z.string().optional().describe('Optional. Records provenance lineage from this new entry back to the named source entry (lineage-preserving split, §7.6.2). Accepts name- or UUID-prefixed entry IDs.'),
    },
    execute: async (args, ctx) => {
      try {
        const migrationSource = parseMigrationSource((args as { migration_source?: unknown }).migration_source);
        const writeInput = migrationSource === undefined
          ? args as unknown as WriteInput
          : { ...args, migration_source: migrationSource } as unknown as WriteInput;
        const sessionContext = resolveSessionContext(deps, ctx);
        const { projectUuid } = readProjectMeta(deps.db);
        const result = await writeEntry(
          deps.db,
          writeInput,
          deps.embeddingProvider,
          sessionContext,
          deps.federationDb,
          projectUuid,
        );
        // CP-stm-128 §3.2: observations on the links this write gave; never fails the stored write.
        return JSON.stringify(await observeWriteLinks(result,
          () => handlerObservationContext(deps, (args as { target_project?: string }).target_project)));
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors; let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  tools.sams_update = {
    description: 'Update an existing state entry (optimistic locking via version)',
    args: {
      entry_id: z.string().describe(ENTRY_ID_DESCRIPTION),
      version: z.number().describe('Current version for optimistic lock'),
      valid_at: z.string().optional().describe(UPDATE_VALID_AT_DESCRIPTION),
      type: z.enum(['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide']).optional().describe('New entry type; re-derives injection priority/foundational unless deliberately pinned'),
      content: z.string().optional().describe(CONTENT_DESCRIPTION),
      content_edits: z.array(CONTENT_EDIT_ITEM).optional().describe(UPDATE_CONTENT_EDITS_DESCRIPTION),
      title: z.string().optional().describe('New title'),
      section: z.string().optional().describe('New section'),
      tags: z.array(z.string()).optional().describe('New tags'),
      triggers: z.array(z.string()).optional().describe('New triggers'),
      links: z.array(LINK_ITEM).optional().describe(UPDATE_LINKS_DESCRIPTION),
      links_change: LINKS_CHANGE.optional().describe(AS_ON_SUPERSEDE_DESCRIPTION),
      subject_type: z.enum(['agent', 'tool', 'subsystem', 'concept', 'external_system']).optional().describe('Subject type'),
      subject_id: z.string().optional().describe('Subject ID'),
      epistemic_status: z.enum(['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded']).optional().describe('Epistemic status'),
      confidence: z.number().optional().describe('Confidence (0-1)'),
      confidence_source: z.enum(['explicit', 'inferred', 'derived', 'bayesian']).optional().describe('Confidence source'),
      foundational: z.boolean().optional().describe('Foundational flag'),
      injection_priority: z.enum(['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE']).optional().describe('Injection priority'),
      preserve_until: z.string().optional().describe('Preserve-until timestamp'),
      reason: z.string().optional().describe('Update reason'),
      on_behalf_of_session_id: z.string().optional().describe('Delegation: original session ID'),
      on_behalf_of_actor_type: z.string().optional().describe('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.'),
      on_behalf_of_actor_id: z.string().optional().describe('Delegation: original actor ID'),
      target_project: z.string().optional().describe('Cross-project target'),
      compact_summary: z.string().optional().describe(UPDATE_SUMMARY_DESCRIPTION),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const result = await updateEntry(
          deps.db,
          args as unknown as UpdateInput,
          deps.embeddingProvider,
          sessionContext,
          deps.federationDb,
        );
        // CP-stm-128 §3.2: observations on the links this write gave; never fails the stored write.
        return JSON.stringify(await observeWriteLinks(result,
          () => handlerObservationContext(deps, (args as { target_project?: string }).target_project)));
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors; let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  tools.sams_supersede = {
    description: SUPERSEDE_DESCRIPTION,
    args: {
      entry_id: z.string().describe(ENTRY_ID_DESCRIPTION),
      new_content: z.string().optional().describe(NEW_CONTENT_DESCRIPTION),
      content_edits: z.array(CONTENT_EDIT_ITEM).optional().describe(SUPERSEDE_CONTENT_EDITS_DESCRIPTION),
      version: z.number().optional().describe(SUPERSEDE_VERSION_DESCRIPTION),
      compact_summary: z.string().optional().describe(CREATION_SUMMARY_DESCRIPTION),
      tags: z.array(z.string()).optional().describe("Successor tags; replaces the inherited set. Omit to keep the old entry's tags."),
      triggers: z.array(z.string()).optional().describe("Successor trigger phrases (words that bring the entry up in activation); replaces the inherited set. Omit to keep the old entry's."),
      links: z.array(LINK_ITEM).optional().describe(SUPERSEDE_LINKS_DESCRIPTION),
      links_change: LINKS_CHANGE.optional().describe(SUPERSEDE_LINKS_CHANGE_DESCRIPTION),
      valid_at: z.string().optional().describe(SUCCESSOR_VALID_AT_DESCRIPTION),
      foundational: z.boolean().optional().describe('Successor foundational flag; overrides re-derivation.'),
      reason: z.string().describe('Supersession reason'),
      type: z.enum(['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide']).optional().describe('Successor entry type; re-derives injection priority/foundational unless deliberately pinned'),
      title: z.string().optional().describe("Successor title. Omit to keep the old entry's title; give a new one if the old title states a status that no longer holds."),
      section: z.string().optional().describe('New section'),
      injection_priority: z.enum(['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE']).optional().describe('Explicit successor injection priority; overrides re-derivation'),
      preserve_until: z.string().optional().describe('Successor preserve-until timestamp; defaults to inheriting old entry value'),
      confidence: z.number().optional().describe('Confidence (0-1)'),
      confidence_source: z.enum(['explicit', 'inferred', 'derived', 'bayesian']).optional().describe('Confidence source'),
      epistemic_status: z.enum(['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded']).optional().describe('Epistemic status'),
      subject_type: z.enum(['agent', 'tool', 'subsystem', 'concept', 'external_system']).optional().describe('Subject type'),
      subject_id: z.string().optional().describe('Subject ID'),
      on_behalf_of_session_id: z.string().optional().describe('Delegation: original session ID'),
      on_behalf_of_actor_type: z.string().optional().describe('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.'),
      on_behalf_of_actor_id: z.string().optional().describe('Delegation: original actor ID'),
      target_project: z.string().optional().describe('Cross-project target'),
      different_subject: z.boolean().optional().describe(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const { projectUuid } = readProjectMeta(deps.db);
        const result = await supersedeEntry(
          deps.db,
          args as unknown as SupersedeInput,
          deps.embeddingProvider,
          sessionContext,
          deps.federationDb,
          projectUuid,
        );
        // CP-stm-128 §3.2: observations on the links this write gave; never fails the stored write.
        return JSON.stringify(await observeWriteLinks(result,
          () => handlerObservationContext(deps, (args as { target_project?: string }).target_project)));
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors; let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  tools.sams_merge = {
    description: 'Merge multiple entries into a single synthesized entry',
    args: {
      content: z.string().describe('Merged content'),
      compact_summary: z.string().optional().describe(CREATION_SUMMARY_DESCRIPTION),
      tags: z.array(z.string()).optional().describe("Merged entry tags; replaces the default union of the sources' tags."),
      triggers: z.array(z.string()).optional().describe("Merged entry trigger phrases; replaces the default union of the sources' triggers."),
      links: z.array(LINK_ITEM).optional().describe(AS_ON_SUPERSEDE_DESCRIPTION),
      links_change: LINKS_CHANGE.optional().describe(AS_ON_SUPERSEDE_DESCRIPTION),
      source_entry_ids: z.array(z.string()).min(2).describe("IDs of this project's entries to merge (project-name:number or project-uuid:number)."),
      different_subject: z.boolean().optional().describe(MERGE_DIFFERENT_SUBJECT_DESCRIPTION),
      title: z.string().optional().describe('Merged entry title'),
      type: z.enum(['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide']).optional().describe('Entry type for merged entry'),
      section: z.string().optional().describe('Section path'),
      subject_type: z.enum(['agent', 'tool', 'subsystem', 'concept', 'external_system']).optional().describe('Subject type'),
      subject_id: z.string().optional().describe('Subject ID'),
      epistemic_status: z.enum(['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded']).optional().describe('Epistemic status'),
      on_behalf_of_session_id: z.string().optional().describe('Delegation: original session ID'),
      on_behalf_of_actor_type: z.string().optional().describe('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.'),
      on_behalf_of_actor_id: z.string().optional().describe('Delegation: original actor ID'),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const result = await mergeEntries(
          deps.db,
          args as unknown as MergeInput,
          deps.embeddingProvider,
          sessionContext,
          deps.federationDb, // CP-stm-128: link addresses naming another project
        );
        // CP-stm-128 §3.2: observations on the links this write gave; never fails the stored write.
        return JSON.stringify(await observeWriteLinks(result, () => handlerObservationContext(deps, undefined)));
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors; let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  tools.sams_sql = {
    description: "Execute governed SQL against SAMS databases. mode:'read' (default) runs one statement on a read-only connection to this project's database, another registered project's (project), or the federation database (target:'federation'); at most 1,000 rows are returned. There is no enforced time limit: a query over five seconds is noted afterwards only when debug logging is enabled. mode:'write' uses the primary connection with a table allowlist and rejects malformed non-scalar bind values before SQL. Ordinary project_meta writes use a closed single-key value UPDATE grammar, plus one exact insert-once migration_manifest exception; generic project_meta INSERT remains forbidden. Assessment rows (session_agents) are written with sams_assessment, not ordinary writes. mode:'maintenance' is the state-manager-only privileged recovery/correction path for this project: Class A content/derived/metadata edits are refused and redirected to sams_update/sams_supersede; Class B safe columns + recoverable tables are permitted (audited, before-images captured); Class C audit/identity/schema/FTS floors are refused.",
    args: {
      query: z.string().describe('SQL query to execute'),
      project: z.string().optional().describe(SQL_PROJECT_DESCRIPTION),
      on_behalf_of_session_id: z.string().optional().describe("Maintenance mode: the directing agent's session ID, recorded in the audit row; ignored in read and write modes."),
      on_behalf_of_actor_type: z.string().optional().describe("Maintenance mode: the directing agent's framework role, recorded in the audit row; ignored in read and write modes."),
      on_behalf_of_actor_id: z.string().optional().describe("Maintenance mode: the directing agent's identity, recorded in the audit row; ignored in read and write modes."),
      mode: z.enum(['read', 'write', 'maintenance']).optional().describe("Query mode: 'read' (default), 'write', or 'maintenance' (privileged recovery/correction — requires reason + write_tables)"),
      target: z.enum(['project', 'federation']).optional().describe("Query target: 'project' (default) or 'federation' (maintenance mode is project-only)"),
      write_tables: z.array(z.string()).optional().describe('Tables to allow writes (required for write AND maintenance modes)'),
      params: z.array(z.unknown()).optional().describe('Positional bind parameters. Governed write and maintenance values must be string, finite number, boolean, null, or signed 64-bit bigint; objects, arrays, and binary values are rejected by the shared core.'),
      reason: z.string().optional().describe('Audit reason (recommended for write mode; REQUIRED for maintenance mode)'),
      max_rows: z.number().optional().describe("Maintenance mode only: maximum logical rows allowed; defaults to 1, hard-capped at 50"),
      affected_entry_ids: z.array(z.string()).optional().describe('Maintenance mode only: entry IDs believed affected; stored in audit context'),
    },
    execute: async (args, ctx) => {
      try {
        const input = args as unknown as SqlInput;
        if (input.mode === 'maintenance' && input.project !== undefined) {
          throw new ValidationError("project cannot be used with sams_sql mode:'maintenance'; corrections stay local", 'project');
        }
        if (input.project !== undefined && ((input.mode ?? 'read') !== 'read' || (input.target ?? 'project') !== 'project')) {
          throw new ValidationError("project is valid only with mode:'read' and target:'project'", 'project');
        }
        const sessionContext = resolveSessionContext(deps, ctx);

        // CP-052: maintenance-mode dispatch folded into sams_sql. The flat Zod schema keeps reason /
        // write_tables optional at the schema level (MCP-bridge parity + better LLM rendering), so the
        // handler enforces them fail-closed here. DD-9: federation maintenance is refused. DD-2b: the
        // per-op ctx.ask uses a SESSION-SCOPED pattern so "Always allow" is scoped to this state-manager
        // session. Then executeMaintenanceSQL applies the preserved Class A/B/C edit-safety policy.
        if (input.mode === 'maintenance') {
          if (!input.reason || input.reason.trim().length === 0) {
            return JSON.stringify({ error: "reason is required for sams_sql mode:'maintenance'" });
          }
          if (!input.write_tables || input.write_tables.length === 0) {
            return JSON.stringify({ error: "write_tables is required for sams_sql mode:'maintenance'" });
          }
          if (input.target === 'federation') {
            return JSON.stringify({ error: "sams_sql mode:'maintenance' does not support target:'federation' (local DB only; DD-9)" });
          }

          const maintenanceInput: MaintenanceSqlInput = {
            query: input.query,
            // Maintenance shares the core signed-int64 scalar bind contract. The governed core rejects
            // unsafe numbers, non-scalar values, and out-of-range bigint before policy or DML.
            params: input.params as MaintenanceSqlInput['params'],
            write_tables: input.write_tables,
            reason: input.reason,
            max_rows: input.max_rows,
            affected_entry_ids: input.affected_entry_ids,
            on_behalf_of_session_id: input.on_behalf_of_session_id,
            on_behalf_of_actor_type: input.on_behalf_of_actor_type,
            on_behalf_of_actor_id: input.on_behalf_of_actor_id,
          };
          const targetTable = maintenanceTargetTable(maintenanceInput.query);
          const operation = maintenanceStatementType(maintenanceInput.query);
          const expectedRows = String(maintenanceInput.max_rows ?? 1);

          // DD-2b: session-scoped "Always allow" via the auto-detected ctx.sessionID. SAMS submits the
          // pattern; the agent submits nothing. Empty-sessionID fallback → a per-op unique pattern so
          // "Always allow" can never over-grant across sessions when no session id is available.
          const sid = ctx.sessionID;
          const pattern = sid
            ? `${SAMS_SQL_MAINTENANCE_PERMISSION}:${sid}`
            // Empty-sessionID fallback (should not occur for an interactive tool call): a genuinely
            // per-op unique pattern (randomUUID) so a TUI "Always allow" can never over-grant across
            // operations when no session id is available — it degrades to allow-once.
            : `${SAMS_SQL_MAINTENANCE_PERMISSION}:nosession:${randomUUID()}`;

          await ctx.ask({
            permission: SAMS_SQL_MAINTENANCE_PERMISSION,
            patterns: [pattern],
            always: [pattern],
            metadata: {
              // CP-004 §10: plain keys/values for the OpenCode permission renderer, which shows metadata
              // verbatim (no markdown — markdown would mangle SQL). Keys align with the renderer's
              // reserved aliases; it orders reason → operation → target → expected_rows → query → extras.
              reason: maintenanceInput.reason,
              operation,
              target_table: targetTable,
              expected_rows: expectedRows,
              query: maintenanceInput.query,
              params: serializeSqlParamsForAudit(maintenanceInput.params ?? []),
              write_tables: JSON.stringify(maintenanceInput.write_tables ?? []),
              affected_entry_ids: JSON.stringify(maintenanceInput.affected_entry_ids ?? []),
            },
          });

          // CP-070 B-04f: federationDb enables exact observation-time endpoint resolution for
          // `transition_counts` INSERT / endpoint-changing UPDATE.
          const result = executeMaintenanceSQL(deps.db, maintenanceInput, sessionContext, deps.federationDb);
          return JSON.stringify(result);
        }

        const result = executeSamsSQL(
          deps.db,
          deps.readDb,
          input,
          sessionContext,
          deps.federationDb,
          deps.federationReadDb,
        );
        return JSON.stringify(result);
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors (SQL security violations); let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  tools.sams_rate_retrieval = {
    description: RATE_DESCRIPTION,
    args: {
      entry_id: z.string().describe('Entry ID to rate'),
      useful_score: z.number().describe('Usefulness score (0.0-1.0)'),
      retrieval_mode: z.enum(['context', 'activation', 'search', 'direct_get']).describe('How the entry was retrieved'),
      reason: z.string().optional().describe('Rating reason'),
      on_behalf_of_session_id: z.string().optional().describe('Delegation: original session ID'),
      on_behalf_of_actor_type: z.string().optional().describe('Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.'),
      on_behalf_of_actor_id: z.string().optional().describe('Delegation: original actor ID'),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const result = rateRetrieval(
          deps.db,
          args as unknown as RateRetrievalInput,
          sessionContext,
          deps.federationDb,  // CP-029.06: cross-project rating routing
          deps.resolvedConfig,  // CP-050: local decay authority (remote recursion stays config-free)
        );
        return JSON.stringify(result);
      } catch (e: unknown) {
        // CP-022.11: Only catch business errors; let unexpected errors propagate
        if (isBusinessError(e)) {
          return JSON.stringify(serializeBusinessError(e));
        }
        throw e;
      }
    },
  };

  // CP-stm-104 §3.6: the Search Console loop's record (state-manager only, through SAMS_WRITE_TOOLS).
  tools.sams_finding = {
    description: FINDING_DESCRIPTION,
    args: {
      action: z.enum(['record', 'resolve']).describe(FINDING_ARGS.action),
      item: z.string().optional().describe(FINDING_ARGS.item),
      kind: z.enum(['stale', 'unfindable']).optional().describe(FINDING_ARGS.kind),
      entry_id: z.string().optional().describe(FINDING_ARGS.entry_id),
      line: z.string().optional().describe(FINDING_ARGS.line),
      reported_by_agent: z.string().optional().describe(FINDING_ARGS.reported_by_agent),
      reported_by_session: z.string().optional().describe(FINDING_ARGS.reported_by_session),
      forwarded_by: z.string().optional().describe(FINDING_ARGS.forwarded_by),
      outcome: z.enum(['repaired', 'no_change', 'routed', 'deferred', 'owner_repaired', 'owner_no_change']).optional().describe(FINDING_ARGS.outcome),
      diagnosis: z.enum(['stale_pointer', 'historical', 'matching', 'content', 'structural', 'no_defect', 'insufficient_evidence']).optional().describe(FINDING_ARGS.diagnosis),
      reason: z.string().optional().describe(FINDING_ARGS.reason),
      repaired_entry: z.string().optional().describe(FINDING_ARGS.repaired_entry),
      trigger: z.enum(['notice', 'request']).optional().describe(FINDING_ARGS.trigger),
      correction: z.string().optional().describe(FINDING_ARGS.correction),
      caller_request: z.enum(['completed', 'not_completed', 'unknown']).optional().describe(FINDING_ARGS.caller_request),
      tool_calls: z.number().int().nonnegative().optional().describe(FINDING_ARGS.tool_calls),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        // The host's parent session is this state-manager session's director (CP-stm-104 §3.6 binding); unknown without the host store.
        let directorSession: string | null = null;
        try {
          directorSession = deps.hostSessionParent ? await deps.hostSessionParent(sessionContext.session_id)
            : deps.sessionDb?.query<{ parent_id: string | null }, [string]>('SELECT parent_id FROM session WHERE id = ?')
            .get(sessionContext.session_id)?.parent_id ?? null;
        } catch { directorSession = null; }
        const result = executeFinding(deps.db, args as FindingArgs,
          { session_id: sessionContext.session_id, agent: sessionContext.agent_name ?? ctx.agent ?? 'state-manager', director_session: directorSession });
        return JSON.stringify(result);
      } catch (e: unknown) {
        if (isBusinessError(e)) return JSON.stringify(serializeBusinessError(e));
        throw e;
      }
    },
  };

  // CP-stm-126 C3: assessment rows, with the served model read from the assessed session (state-manager only, through SAMS_WRITE_TOOLS).
  const assessmentRole = z.enum(ASSESSMENT_AGENT_ROLES).nullable().optional().describe(ASSESSMENT_ARGS.agent_role);
  const assessmentRating = z.enum(ASSESSMENT_QUALITY_RATINGS).nullable().optional().describe(ASSESSMENT_ARGS.quality_rating);
  tools.sams_assessment = {
    description: ASSESSMENT_DESCRIPTION,
    args: {
      action: z.enum(['record', 'correct', 'delete']).describe(ASSESSMENT_ARGS.action),
      assessments: z.array(z.object({
        session_id: z.string().describe(ASSESSMENT_ARGS.session_id),
        agent_id: z.string().describe(ASSESSMENT_ARGS.agent_id),
        agent_role: assessmentRole,
        task_type: z.string().nullable().optional().describe(ASSESSMENT_ARGS.task_type),
        task_description: z.string().nullable().optional().describe(ASSESSMENT_ARGS.task_description),
        quality_rating: assessmentRating,
        notes: z.string().nullable().optional().describe(ASSESSMENT_ARGS.notes),
        assessed_session_id: z.string().nullable().optional().describe(ASSESSMENT_ARGS.assessed_session_id),
      })).min(1).max(ASSESSMENT_MAX_ITEMS).optional().describe(ASSESSMENT_ARGS.assessments),
      id: z.number().int().positive().optional().describe(ASSESSMENT_ARGS.id),
      reason: z.string().optional().describe(ASSESSMENT_ARGS.reason),
      agent_id: z.string().optional().describe(ASSESSMENT_ARGS.agent_id),
      agent_role: assessmentRole,
      task_type: z.string().nullable().optional().describe(ASSESSMENT_ARGS.task_type),
      task_description: z.string().nullable().optional().describe(ASSESSMENT_ARGS.task_description),
      quality_rating: assessmentRating,
      notes: z.string().nullable().optional().describe(ASSESSMENT_ARGS.notes),
      assessed_session_id: z.string().nullable().optional().describe(ASSESSMENT_ARGS.assessed_session_id),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const result = await executeAssessment(deps.db, deps.hostSessionReader, args as unknown as AssessmentArgs,
          { session_id: sessionContext.session_id, agent: sessionContext.agent_name ?? ctx.agent ?? 'state-manager' });
        return result.text;
      } catch (e: unknown) {
        if (e instanceof AssessmentRefusedError) return `sams_assessment refused: ${e.message}`;
        if (isBusinessError(e)) return JSON.stringify(serializeBusinessError(e));
        throw e;
      }
    },
  };

  // Release item M (K-11): fresh adoption, state-manager's alone through SAMS_WRITE_TOOLS.
  tools.sams_adopt = {
    description: ADOPT_DESCRIPTION,
    args: {
      classification: z.literal('fresh-no-legacy').describe(ADOPT_ARGS.classification),
      reason: z.string().optional().describe(ADOPT_ARGS.reason),
    },
    execute: async (args, ctx) => {
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const result = adoptFreshProject(deps.db, deps.projectPath, { session_id: sessionContext.session_id,
          agent: sessionContext.agent_name ?? ctx.agent ?? 'state-manager', reason: typeof args.reason === 'string' ? args.reason : undefined });
        return JSON.stringify(result.adopted && !('already' in result) ? { ...result, note: ADOPTED_NOTE } : result);
      } catch (e: unknown) {
        if (isBusinessError(e)) return JSON.stringify(serializeBusinessError(e));
        throw e;
      }
    },
  };

  // CP-stm-109 C2: state-manager's citer lookup for Cascade review; read-only, state-manager's alone through SAMS_WRITE_TOOLS.
  tools.sams_citers = {
    description: CITERS_DESCRIPTION,
    args: {
      entry_ids: z.array(z.string()).min(1).max(CITERS_MAX_TARGETS).describe(CITERS_ARGS.entry_ids),
      phrases: z.array(z.string().min(CITERS_MIN_PHRASE_CHARS)).max(CITERS_MAX_PHRASES).optional().describe(CITERS_ARGS.phrases),
      output_cursor: z.string().optional().describe(READ_FROM_CONTINUE_WITH),
    },
    execute: async args => {
      try {
        const { output_cursor: outputCursor, ...callArgs } = args;
        const result = findCiters(deps.db, callArgs as unknown as CitersInput);
        // CP-stm-099 Part 0: one entry per line, delivered in parts when over the read budget.
        const lined = formatLinedOutput(result, ['entries']);
        const ranges = itemRanges(lined, 1);
        const fit = fitToolOutput(lined, {
          budget: readOutputBudget(deps.resolvedConfig), args: callArgs, outputCursor, how: READ_HOW_ENTRIES,
          describe: ranges.length === result.entries.length
            ? describeItems(ranges, i => ({ entry_id: result.entries[i].entry_id, refers: result.entries[i].refers }), 'entries')
            : undefined,
        });
        return fit.text;
      } catch (e: unknown) {
        if (isBusinessError(e)) return JSON.stringify(serializeBusinessError(e));
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  // ─── Read Tools (all non-excluded agents) ──────────────────
  // CP-stm-128 C9: follows the links recorded on entries (§3.4). Every agent's, as sams_search is; not a write tool.
  const linksDepth = z.number().int({ error: LINKS_TOOL_MESSAGES.depthRange })
    .min(1, { error: LINKS_TOOL_MESSAGES.depthRange }).max(8, { error: LINKS_TOOL_MESSAGES.depthRange });
  tools.sams_links = {
    description: LINKS_DESCRIPTION,
    args: {
      entry_id: z.string().optional().describe(LINKS_ARGS.entry_id),
      target: z.string().optional().describe(LINKS_ARGS.target),
      quote: z.string().optional().describe(LINKS_ARGS.quote),
      // Open in the schema the host sends (no `additionalProperties: false`, which v2's input repair would answer by
      // deleting the key unseen), and refused here by name: a misspelt filter must not widen the answer silently.
      gaps: z.object({
        type: z.string().optional(),
        section: z.string().optional(),
        tags: z.array(z.string()).optional(),
        problems: z.boolean().optional(),
      }).passthrough().superRefine((value, ctx) => {
        const unknown = Object.keys(value).find(key => !(GAPS_FIELDS as readonly string[]).includes(key));
        if (unknown !== undefined) ctx.addIssue({ code: 'custom', message: LINKS_TOOL_MESSAGES.gapsUnknownField(unknown) });
      }).optional().describe(LINKS_ARGS.gaps),
      depth: linksDepth.optional().describe(LINKS_ARGS.depth),
      check_files: z.boolean().optional().describe(LINKS_ARGS.check_files),
      project_ids: z.array(z.string()).optional().describe(LINKS_ARGS.project_ids),
      project_group: z.string().optional().describe(LINKS_ARGS.project_group),
      cross_project: z.boolean().optional().describe(LINKS_ARGS.cross_project),
      output_cursor: z.string().optional().describe(LINKS_ARGS.output_cursor),
    },
    execute: async args => {
      try {
        const { output_cursor: outputCursor, ...callArgs } = args;
        const outcome = await followLinks({ db: deps.db, projectPath: deps.projectPath, federationDb: deps.federationDb }, callArgs as LinksQuery);
        // One row per line, paged through every row of the first step (§3.4), as sams_citers pages.
        const lined = formatLinedOutput(outcome.result, ['rows']);
        const budget = readOutputBudget(deps.resolvedConfig);
        // Ruling H: a time cut stands only on a result that fits one part and was not asked for from a cursor.
        const onePart = outputCursor === undefined && utf8Length(lined) <= budget && lineCount(lined) <= READ_OUTPUT_MAX_LINES;
        if (outcome.cutByTime && !onePart) throw new LinksTimeLimitError();
        const rows = outcome.result.rows;
        const ranges = itemRanges(lined, 1);
        // A part names its rows by range (its first and last row, and how many came before and remain), so that the
        // header stays the same size however many short rows a part holds.
        const { how, rows: items, first, last, earlier, later, linkRowsLater } = LINKS_PART_HEADER;
        const range = ranges.length === rows.length
          ? describeItemRange(ranges, i => ({
            ...(rows[i].level !== undefined ? { level: rows[i].level } : {}), from: rows[i].from,
            ...(rows[i].gap !== undefined ? { gap: rows[i].gap } : {}),
            ...(rows[i].target !== undefined ? { target: clipTitle(rows[i].target) } : {}),
          }), { items, first, last, earlier, later })
          : undefined;
        // Gaps: the rows naming a link come first (navigation.ts); a non-final part says how many of them are still to
        // come, zero included, so a reader after conflicts, carried links or problems knows when it can stop.
        const linkRows = outcome.result.operation === 'gaps' ? rows.filter(row => row.gap !== 'no relies_on').length : null;
        const total = utf8Length(lined);
        const fit = fitToolOutput(lined, {
          budget, args: callArgs, outputCursor, how,
          describe: range && (linkRows === null ? range : (o, e) => ({
            ...range(o, e),
            ...(e < total ? { [linkRowsLater]: ranges.slice(0, linkRows).filter(r => r.start >= e).length } : {}),
          })),
        });
        return fit.text;
      } catch (e: unknown) {
        if (isBusinessError(e)) return JSON.stringify(serializeBusinessError(e));
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  if (deps.modelSetup) {
    const host = deps.modelSetup;
    tools.sams_model_setup = {
      description: MODEL_SETUP_DESCRIPTION,
      args: {
        action: z.enum(['check', 'install', 'cancel']).describe('"check" | "install" | "cancel". check is read-only.'),
        option: z.string().optional().describe("An option id from check's output. Required for install; with check, also lists that option's exact files, URLs, sizes and SHA-256."),
        job: z.string().optional().describe('For cancel: the job id that install or check reported.'),
        from: z.string().optional().describe("For install: absolute path, on the computer running OpenCode, of a folder holding the option's files under their published names. They are copied into the model folder's staging, verified and used without network access; the folder is not changed."),
      },
      execute: async (args, ctx) => {
        let permissionError: unknown;
        try {
          // Loaded on first call: plugin initialization does no setup work (T-BOOT).
          const setup = await import('../embedding/setup/tool.js');
          const context = { platform: process.platform, arch: process.arch, environment: host.environment, layers: host.layers,
            ...(host.projectRoots ? { projectRoots: host.projectRoots } : {}) };
          const option = args.option as string | undefined, job = args.job as string | undefined, from = args.from as string | undefined;
          if (args.action === 'check') return await setup.checkText(context, option);
          if (args.action === 'cancel') return setup.cancelText(context, job);
          return await setup.installText(context, option, from, async approval => {
            try {
              await ctx.ask({ permission: SAMS_MODEL_INSTALL_PERMISSION, patterns: [approval.option], always: [approval.option], metadata: approval.metadata });
            } catch (error) { permissionError = error; throw error; }
          }, ctx.abort);
        } catch (error) {
          // A deny, decline or cancellation propagates unchanged (no job, claim or write follows); anything else is
          // reported with a fixed code, never raw text that could carry a path or a proxy URL.
          if (error === permissionError || ctx.abort?.aborted) throw error;
          return `sams_model_setup failed: ${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name ?? 'error'}.`;
        }
      },
    };
  }

  tools.sams_status = {
    description: "Inspect SAMS's recorded integrity and progress for this project or named registered projects: entries by embedding status and how many marked complete lack a stored vector, how many carry a session number ahead of the project's session count, the last recorded maintenance run and what it skipped, session-index cursors, status counts and the last run's outcome and write/claim failures, and cross-project notification counts. For this project only, it also reports the selected federation, this project's registration or their failure, this process's recorded embedding-service condition and session-pipeline status, not other running instances'. Read-only; lists anomalies found. An unreadable vector table gives an unknown count, not zero. A missing or unreadable session-index run record is unknown, not evidence of health. For cleanup-only runs or an embedding drain that did not run, indexing health is not established and undrained fields say 'not run'. These checks do not certify search completeness, index freshness or notification delivery. Also reports observed word-match-index mode (ready, degraded, needs-build, disabled, not-used-by-this-release or unknown), pending-row counts, retained search/fetch size against its 1 GB review point and degraded reads/record-write losses known to this process. Unavailable figures are unknown, not zero. It also lists curation candidates per project (entries awaiting a summary, oversized entries, groups identical after ignoring dates and whitespace, fragment clusters, entries merged three or more times, entries whose rated-useful evidence comes only from earlier versions' ratings, not renewed since written), up to ten each with counts; candidates are for review, not defects. Long entries in exact sections project-identity, project-status and standing-decisions are counted separately as long_by_design, not listed as oversized candidates. Each project's curation report also gives its sampled session-start fit (start_fit): whether recent starts showed model entries as summary lines for lack of room, the latest sample and its condition tag, and the current start-fit assessments and whether one covers it. Samples are compositions on observed start days, not every start; 'no record' means nothing has been sampled, not that the start fits. " + STATUS_CONSOLE_SENTENCE
      // CP-stm-097 B §9: the local v2 report's model_setup block, named only where it is reported.
      + (deps.modelSetup ? " On this host it also reports, for this project, embedding_service.model_setup: the model folder, the setup option this computer's selection needs, its files' state and the newest setup job; when files are missing it names sams_model_setup." : ''),
    args: {
      projects: z.array(z.string()).optional().describe('Registered project names or UUIDs to report on; omit for this project only.'),
      console_days: z.number().int().min(1).max(42).optional().describe(STATUS_CONSOLE_DAYS),
    },
    execute: async args => {
      // CP-stm-104: with console_days, only the console; ordinary output is unchanged without it.
      try { return JSON.stringify(args.console_days !== undefined ? await getConsole(deps, args) : await getStatus(deps, args)); }
      catch (error) { return JSON.stringify({ error: error instanceof Error ? error.message : String(error) }); }
    },
  };

  tools.sams_search = {
    description: 'Search and filter state entries. With query: ' + SEARCH_RANKING_DESCRIPTION + ' A query that is exactly one entry ID (name:number or UUID:number) returns that entry alone, including an invalidated entry without include_archived, when the ID resolves unambiguously in this project or in a project the cross-project parameters select and the entry matches the metadata filters; otherwise it is an ordinary search, so confirm the result is the entry you named (its entry_id may use the project\'s UUID). A successful ID lookup returns no entries that cite the ID; to search for them, query the ID with subject or claim terms from the named entry, but those ranked results may be incomplete. ' + SEARCH_LINKS_CLAUSE + ' project_ids (or project_group when project_ids is not given) searches exactly those projects, this project only if named; cross_project alone searches every active project, this one included; cross_project: false keeps the search in this project. Query ranking is selected for the whole request, and results are merged by score; an entry-ID query for this project still returns that entry. Searches that ask for other projects return sources: each project searched and how, and any that could not be searched or were searched only in part; a successful entry-ID lookup returns without sources. sources records what was searched, not what exists: a searched project with no rows on the page may still hold relevant entries beyond the top results. Without query: structured metadata filter returning entries by modified_at DESC. Each result carries epistemic_status; an invalidated result also carries invalid_at and, when its current replacement can be determined, superseded_by: the ID of that replacement (absent means none was determined).' + SEARCH_LABEL_DESCRIPTION,
    args: {
      query: z.string().optional().describe('Search query (natural language or keywords)'),
      type: z.string().optional().describe('Filter by entry type'),
      section: z.string().optional().describe('Filter by section path'),
      subject_type: z.string().optional().describe('Filter by subject type'),
      subject_id: z.string().optional().describe('Filter by subject ID'),
      epistemic_status: z.array(z.string()).optional().describe('Filter by epistemic status'),
      include_archived: z.boolean().optional().describe('Include archived entries'),
      since: z.string().optional().describe('ISO 8601 — entries modified at or after this time; no offset means UTC'),
      max_results: z.number().optional().describe('Maximum results (default from sams.json sams_search_max_results; 10 if unset)'),
      offset: z.number().optional(),
      cross_project: z.boolean().optional().describe('Search every active federated project, this one included, unless project_ids or project_group selects projects.'),
      project_group: z.string().optional().describe('Search this group\'s member projects; this project only if a member. Used only when project_ids is not given.'),
      project_ids: z.array(z.string()).optional().describe('Search exactly these projects (names or UUIDs); this project only if named. An empty list searches this project only; ignored when cross_project is false.'),
      include_scoring: z.boolean().optional().describe('Include scoring breakdown'),
      actor_type: z.enum(['agent', 'user', 'icm', 'system']).optional().describe('Filter by author type'),
      actor_id: z.string().optional().describe('Filter by author identity'),
      confidence_min: z.number().optional().describe('Minimum confidence threshold'),
      tags: z.array(z.string()).optional().describe('Filter by tags (AND semantics)'),
    },
    execute: async (args, ctx) => {
      // CP-stm-087 A2: one caller-home observation per accepted call, appended after the output is produced.
      // CP-stm-099 (§3.7): its ID is drawn first and returned as the page's search_ref; the append never gates the answer.
      const startedAtMs = Date.now();
      const observationId = randomUUID();
      const observation: SearchCallObservation = { family: SEARCH_RANKING_FAMILY, route: null, targets: [] };
      let observed: Awaited<ReturnType<typeof hybridSearch>> | null = null;
      let page: SearchPage | null = null;
      // CP-stm-114: the ranker's delivery container (selected regime, OWL window spans, holder lane) — rendered by the
      // presenter, recorded by A2; `owlSink` is its OWL part when it describes the rows this call returned.
      const stateSearchPage: StateSearchPage = {};
      let owlSink: OwlSinkOut | undefined;
      let text: string;
      let errorCode: string | null = null;
      // CP-stm-120 M2: the search's and the page's own time (performance clock); null until measured.
      let searchMs: number | null = null;
      let presentMs = 0;
      try {
        const sessionContext = resolveSessionContext(deps, ctx);
        const { projectId, projectUuid, currentPhase } = readProjectMeta(deps.db);
        const searchContext = {
          session_index: sessionContext.session_index,
          current_phase: currentPhase,
          project_id: projectId,
          project_uuid: projectUuid,
        };
        // CP-stm-078 §4.3: the search fills each local result's status and validity, read with
        // its content, so the carrier row's revision describes what this call returned.
        const delivery = new Map<string, DeliveredEntryState>();
        const presentationFacts = new Map<string, EntryPresentationFacts>();  // CP-stm-099: summaries of the returned rows
        const searchStarted = performance.now();
        const result = await hybridSearch(
          deps.db,
          args as unknown as SearchInput,
          deps.embeddingProvider,
          searchContext,
          deps.vecAvailable,
          deps.federationDb,  // CP-029.01: federation for cross-project fan-out
          deps.resolvedConfig,  // CP-050 (1d): sams_search_max_results + decay authority
          delivery,
          undefined,
          observation,
          presentationFacts,
          stateSearchPage,
        );
        searchMs = performance.now() - searchStarted;
        observed = result;
        owlSink = stateSearchPage.owl;
        // CP-stm-099 §4.4: the presented page (every row, within the output budget). Mode 3 logs the raw rows it shows.
        // CP-stm-114: `facts` is the whole presentation map (cited currency included); the OWL rendering adds window spans and lane rows.
        // An OWL call's query result already describes the selected 8B provider. The tool-layer
        // provider is nomic and must not overwrite a healthy 8B result with nomic's realm outage.
        const annotated = stateSearchPage.regime?.startsWith('owl') ? result : withSemanticUnavailable(result, deps.embeddingProvider);
        const presentStarted = performance.now();
        page = presentSearchPage(annotated as typeof result & Record<string, unknown>, {
          query: typeof (args as { query?: unknown }).query === 'string' ? (args as { query: string }).query : '',
          route: observation.route, offset: searchOffset(args as unknown as SearchInput), facts: presentationFacts,
          budget: readOutputBudget(deps.resolvedConfig), fullMax: readFullTextThreshold(deps.resolvedConfig),
          searchRef: `${projectUuid}/${observationId}`,
          noteClauses: rows => ({ ...citedCurrencyNoteClauses(rows), meaning_cue: meaningCue(annotated) }),
          owl: owlRenderingOf(owlSink, stateSearchPage.laneParents),
        });
        presentMs = performance.now() - presentStarted;
        // The map holds local reads only, keyed by entry ID: apply it only to results read from
        // this project (local results carry the search context's project_id; remote ones their
        // federation ID), so a remote result sharing an ID string never takes local status.
        const returned: Mode3ReturnedEntry[] = page.returnedRows.map(r => {
          const local = r.project_id === searchContext.project_id;
          return {
            entry_id: r.entry_id,
            content: r.content,
            home: local ? 'local' as const : 'remote' as const,
            ...(local ? delivery.get(r.entry_id) ?? {} : {}),
          };
        });
        for (const parent of page.returnedLaneParents ?? []) {
          const r = parent.row, local = r.project_id === searchContext.project_id;
          returned.push({ entry_id: r.entry_id, content: r.content, home: local ? 'local' : 'remote',
            ...(local ? parent.state : {}) });
        }
        logMode3Retrievals(deps.db, returned, ctx.sessionID, deps.federationDb, undefined, ctx.messageID);  // CP-029.07; CP-stm-078 carrier
        const formatStarted = performance.now();
        text = formatSearchOutputText(page.value);
        presentMs += performance.now() - formatStarted;
      } catch (e: unknown) {
        samsDebug.warn('tools', 'sams_search failed', { error: e instanceof Error ? e.message : String(e) });
        errorCode = observationErrorCode(e);
        text = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
      // A2 never changes the outcome: site, request and payload are computed inside the nonfatal boundary.
      observeNonfatally(() => recordSearchObservation(observationSite(deps, ctx, 'native'), {
        args, effectiveMaxResults: effectiveSearchMaxResults(args, deps.resolvedConfig), family: observation.family, route: observation.route,
        targets: observation.targets, results: page && errorCode === null ? page.returnedRows : observed?.results ?? null,
        totalMatches: observed?.total_matches ?? null, text, errorCode, startedAtMs,
        effectiveOffset: page?.effectiveOffset ?? (observation.route === 'exact_id' ? 0 : searchOffset(args as unknown as SearchInput)),
        presentation: errorCode === null ? page?.facts ?? null : null, observationId,
        regime: observation.regime ?? null,
        regimeReason: observation.regime_reason,
        scopeSpace: observation.scope_space,
        spaceMetadataUnavailable: observed?.space_metadata_unavailable,
        owl: page && errorCode === null ? owlDeliveryOf(owlSink, Array.isArray(page.value.results) ? page.value.results : []) : null,
        timing: searchMs === null ? null : searchTiming(searchMs, observation.query_vector_ms, page && errorCode === null ? presentMs : null),
      }));
      return text;
    },
  };

  tools.sams_get_state = {
    description: GET_STATE_CORE_DESCRIPTION + ' Scoring counters are omitted unless include_scoring is true.',
    args: {
      entry_ids: z.array(z.string()).describe('Entry IDs to retrieve'),
      include_history: z.boolean().optional().describe('Include version history'),
      include_lineage: z.boolean().optional().describe('Include merge lineage'),
      include_related: z.boolean().optional().describe('Include related entries'),
      include_scoring: z.boolean().optional().describe('Include the legacy scoring counters otherwise omitted (storage and retrieval strength, access and utility statistics, negative feedback count, TWU/TWEM and their session anchors), which this build no longer updates, and the content hash. merge_generation and times_derived are always returned.'),
      output_cursor: z.string().optional().describe(READ_FROM_CONTINUE_WITH),
    },
    execute: async (args, ctx) => {
      // CP-stm-087 A2: fetch observation; the watermark is read at fetch start, best effort.
      const startedAtMs = Date.now();
      const watermark = readObservationWatermark(deps.readDb);
      let fetched: Record<string, unknown>[] | null = null;
      let errorCode: string | null = null;
      let delivery: Parameters<typeof recordFetchObservation>[1]['delivery'] = null;
      let text: string;
      try {
        text = await executeGetState();
      } catch (e: unknown) {
        samsDebug.warn('tools', 'sams_get_state failed', { error: e instanceof Error ? e.message : String(e) });
        errorCode = observationErrorCode(e);
        text = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
      observeNonfatally(() => recordFetchObservation(observationSite(deps, ctx, 'native'), { args, entries: fetched, watermark, text, errorCode, startedAtMs, delivery }));
      return text;

      async function executeGetState(): Promise<string> {
        const input = args as unknown as GetStateInput & { output_cursor?: unknown };
        const result = getState(deps.db, input, deps.federationDb);  // CP-029.04
        fetched = result.entries;
        // CP-stm-090 A-W2: transitions between fetched entries are no longer recorded.
        if (!(args as unknown as GetStateInput).include_scoring) {
          delete result.legacy_counters;  // CP-stm-090 Q16: the note travels with the counters
          for (const entry of result.entries) {
            for (const field of ['storage_strength', 'retrieval_strength', 'last_accessed_at', 'access_count',
              'avg_access_spacing_days', 'access_utility_sum', 'last_useful_accessed_at', 'avg_useful_spacing_days',
              'negative_feedback_count', 'created_session_index', 'last_useful_accessed_session_index', 'avg_session_gap',
              'content_hash', 'twu', 'twem', 'last_twu_session_index']) delete entry[field];
          }
        }
        // CP-stm-099 Part B (§5.1): one entry per line; a result over the budget arrives in byte parts, each led by a
        // line naming the entries it overlaps (with their status, validity and replacement) and the next call.
        const lined = formatLinedOutput(result, ['entries']);
        const ranges = itemRanges(lined, 1);
        const aligned = ranges.length === result.entries.length;
        const { output_cursor: outputCursor, ...callArgs } = input;
        const fit = fitToolOutput(lined, {
          budget: readOutputBudget(deps.resolvedConfig), args: callArgs, outputCursor, how: READ_HOW_ENTRIES,
          describe: aligned ? describeItems(ranges, i => getStateEntryDescriptor(result.entries[i], ranges[i].end - ranges[i].start), 'entries') : undefined,
        });
        if (fit.refused) {
          // §5.1 (R3): no entry was delivered; a failed response, with no Mode-3 rows.
          errorCode = 'output_part_refused';
          return fit.text;
        }
        const part = fit.part;
        const inPart = ranges.map(r => (part === null ? 'whole' as const : overlapOf(r, part.start, part.end) ?? 'not_in_part' as const));
        delivery = {
          part: part && { start: part.start, end: part.end, total: part.total, restarted: part.restarted, cursor_offset: part.cursorOffset, cursor_fingerprint: part.cursorFingerprint, next_fingerprint: part.nextFingerprint },
          inPart: aligned ? inPart : [],
        };
        // §5.2: every entry whose line overlaps this part is logged with this call's message as carrier (error entries
        // excluded, as before); entries fetched internally but outside the part are not.
        const shownHere = result.entries.filter((entry, i) => !Object.prototype.hasOwnProperty.call(entry, 'error')
          && (part === null || !aligned || inPart[i] !== 'not_in_part'));
        logMode3Retrievals(deps.db, shownHere, ctx.sessionID, deps.federationDb, undefined, ctx.messageID);  // CP-029.07; CP-stm-078 carrier
        return fit.text;
      }
    },
  };

  tools.file_search = {
    description: deps.fileSearchReader ? `${FILE_SEARCH_DESCRIPTION} max_results must be a whole number from 1 to 200.` : FILE_SEARCH_DESCRIPTION,
    args: {
      query: z.string().describe('Search query (natural language or keywords)'),
      file_category: z.string().optional().describe('Filter by file category'),
      file_path_pattern: z.string().optional().describe(FILE_SEARCH_PATH_PATTERN_DESCRIPTION),
      section_heading: z.string().optional().describe(FILE_SEARCH_SECTION_HEADING_DESCRIPTION),
      cross_project: z.boolean().optional().describe('Search every active federated project, this one included, unless project_ids or project_group selects projects.'),
      project_ids: z.array(z.string()).optional().describe('Search exactly these projects (names or UUIDs); this project only if named. An empty list searches this project only; ignored when cross_project is false.'),
      project_group: z.string().optional().describe('Search this group\'s member projects; this project only if a member. Used only when project_ids is not given.'),
      max_results: z.number().optional().describe('Maximum results (default from sams.json file_search_max_results; 8 if unset)'),
    },
    execute: async (args, ctx) => {
      const startedAtMs = Date.now();
      let observed: FileSearchOutput | null = null;
      let requestSpace: FileRequestSpace | undefined; // CP-stm-108: the call's query space, for the regime
      let presentation: Parameters<typeof recordFileSearchObservation>[1]['presentation'] = null;
      let errorCode: string | null = null;
      let text: string;
      try {
        const result = await executeFileSearchAsync(
          deps.db,
          args as unknown as FileSearchParams,
          deps.embeddingProvider,
          () => {
            const { projectId, projectUuid } = readProjectMeta(deps.db);
            return { project_id: projectId, project_uuid: projectUuid, root: deps.projectPath };
          },
          deps.federationDb,
          deps.resolvedConfig,  // CP-050 (1e): file_search_max_results authority
          undefined, request => { requestSpace = request; },
          deps.fileSearchReader && { reader: deps.fileSearchReader, signal: ctx.abort },
        );
        // CP-stm-099 Part E (§8): an oversized chunk is shown by its location, so it cannot hide the rows below it.
        const annotated = withSemanticUnavailable(result, deps.embeddingProvider) as typeof result & Record<string, unknown>;
        // Release item M (K-03 c): an empty include list is the off switch; say so rather than return a silent empty page.
        if (fileIndexingOff(deps.resolvedConfig)) annotated.file_indexing = FILE_INDEXING_OFF_NOTE;
        observed = annotated;
        const budget = readOutputBudget(deps.resolvedConfig);
        const page = presentFileSearchPage(annotated, { budget });
        presentation = { locations: page.locations, residual: page.residual, budget };
        text = formatSearchOutputText(page.value);
      } catch (e: unknown) {
        samsDebug.warn('tools', 'file_search failed', { error: e instanceof Error ? e.message : String(e) });
        errorCode = observationErrorCode(e);
        text = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
      observeNonfatally(() => {
        const site = observationSite(deps, ctx, 'native');
        return recordFileSearchObservation(site, { args,
          effectiveMaxResults: (args as unknown as FileSearchParams).max_results ?? deps.resolvedConfig.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS,
          result: observed, presentation, text, errorCode, startedAtMs,
          regime: fileSearchRegime(deps.db, deps.federationDb, site.ownerProjectUuid, observed, requestSpace) });
      }, fileSearchObservationProcessCounters);
      return text;
    },
  };

  // ─── Session Tools (all non-excluded agents) ──────────────

  tools.session_list = {
    description: deps.sessionOperations
      ? "List sessions, most recently updated first. Date bounds select sessions whose creation-to-last-update span overlaps the window. "
        + "message_count counts stored user, assistant, synthetic and compaction rows, including copied messages and non-public compactions, so it can exceed session_info's count. "
        + "first_date and last_date span all stored rows. agents lists the current agent, agents recorded in switches and compaction when present. Times are UTC."
      : 'List OpenCode sessions with metadata (message count, date range, agents used). Times are UTC.',
    args: {
      limit: z.number().optional().describe(deps.sessionOperations ? 'Maximum sessions to return (integer 0–200; default 50)' : 'Maximum sessions to return'),
      from_date: z.string().optional().describe(deps.sessionOperations
        ? 'Session last updated on or after this bound (ISO 8601; no offset means UTC)'
        : 'Filter sessions from this date (ISO 8601; no offset means UTC)'),
      to_date: z.string().optional().describe(deps.sessionOperations
        ? 'Session created on or before this bound (ISO 8601; no offset means UTC; date-only includes the whole day)'
        : 'Filter sessions until this date (ISO 8601; no offset means UTC)'),
      project: z.string().optional().describe("Project filter: name, path, UUID, or 'all'. Defaults to current project."),
      origin: z.enum(['all', 'direct', 'delegated']).optional().describe("Filter by session origin: 'direct' (no parent session), 'delegated' (created via Task tool), 'all' or omit for no filter"),
    },
    execute: async (args) => {
      try {
        if (deps.sessionOperations) return JSON.stringify(annotateStale(deps.sessionPipeline,
          await deps.sessionOperations.list(args as unknown as SessionListParams)));
        if (!deps.sessionDb) {
          return JSON.stringify({ error: 'Session database not found' });
        }
        const params = args as unknown as SessionListParams;
        const { projectName, projectUuid } = readProjectMeta(deps.db);

        // CP-037: Resolve project filter
        const resolved = resolveProjectFilter(
          params.project,
          { projectPath: deps.projectPath, projectName, samsProjectUuid: projectUuid },
          deps.federationDb,
          deps.sessionDb,
        );

        if ('error' in resolved) {
          return JSON.stringify({ error: resolved.error });
        }

        if (resolved.scope === 'all') {
          // Fan-out: list all sessions across projects. CP-stm-094 E4: each is labelled by its own
          // directory and recorded tenure; unknown history stays unlabelled.
          const labeler = deps.federationDb ? new ProjectLabeler(deps.federationDb) : null;
          const result = sessionList(deps.sessionDb, params, null, { labeler });
          return JSON.stringify(annotateStale(deps.sessionPipeline, result));
        }

        // current or single scope — CP-stm-094 E4: the target's directory (tenure-checked) union its
        // own-certified ids present in this host store; never an unscoped fallback.
        const scope = buildSessionListScope(resolved, deps.sessionDb, deps.db, deps.federationDb, listOwnershipSource(deps));
        if ('error' in scope) return JSON.stringify({ error: scope.error });

        const result = sessionList(
          deps.sessionDb,
          params,
          scope,
          { projectName: resolved.projectName },
        );
        return JSON.stringify(annotateStale(deps.sessionPipeline, result));
      } catch (e: unknown) {
        samsDebug.warn('tools', 'session_list failed', { error: e instanceof Error ? e.message : String(e) });
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  tools.session_read = {
    description: 'Read messages and history from an OpenCode session. Times are UTC.',
    args: {
      session_id: z.string().describe('Session ID to read'),
      limit: z.number().optional().describe('Maximum messages to return'),
      offset: z.number().optional().describe('Message offset (0-based)'),
      exclude_textless_messages: z.boolean().optional().describe('When true, omit messages whose returned content has no text after applicable filtering. session_read returns text only — tool payloads are never included.'),
      role: z.enum(['user', 'assistant']).optional().describe('Restrict the source-message window to one stored role. Offset counts role-matched source rows before part filtering; filtered result positions are not session_search message_index.'),
      exclude_synthetic: z.boolean().optional().describe("When true, omit non-empty text parts whose stored `synthetic` value is exactly true. Current non-exhaustive examples include file/@ expansions, reminders, compaction and branch-closure notices, shell notices, and task-return envelopes; the flag, not the examples, controls. Combine with role:'user' and exclude_textless_messages for non-synthetic user-role text."),
      output_cursor: z.string().optional().describe(READ_FROM_CONTINUE_WITH),
    },
    execute: async (args) => {
      try {
        if (!deps.sessionOperations && !deps.sessionDb) {
          return JSON.stringify({ error: 'Session database not found' });
        }
        // CP-stm-099 Part C: the same message window is read on every part; output_* select the part.
        const { output_cursor: outputCursor, ...callArgs } = args as Record<string, unknown>;
        const result = deps.sessionOperations ? await deps.sessionOperations.read(callArgs as unknown as SessionReadParams) : sessionRead(
          deps.sessionDb!,
          callArgs as unknown as SessionReadParams,
        );
        return sessionReadOutput(annotateStale(deps.sessionPipeline, result), callArgs, outputCursor, readOutputBudget(deps.resolvedConfig));
      } catch (e: unknown) {
        samsDebug.warn('tools', 'session_read failed', { error: e instanceof Error ? e.message : String(e) });
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  tools.session_search = {
    description: "Search for content within OpenCode session messages: by words and, when available, meaning in this project's sessions; by words only in other projects' sessions. Times are UTC."
      + (deps.fileSearchReader ? ' On v2, limit is an integer from 0 to 200 and offset + limit must not exceed 500.' : ''),
    args: {
      query: z.string().describe('Search query string'),
      session_id: z.string().optional().describe('Search within specific session only'),
      limit: z.number().optional().describe('Maximum results (default from sams.json session_search_max_results; 20 if unset)'
        + (deps.fileSearchReader ? '; integer 0–200, with offset + limit at most 500' : '')),
      project: z.string().optional().describe("Project filter: name, path, UUID, or 'all'. Routes to that project's session indexes."),
      offset: z.number().optional(),
    },
    execute: async (args, ctx) => {
      try {
        if (deps.sessionOperations) {
          const params = args as unknown as SessionSearchParams;
          const results = await deps.sessionOperations.search(params, ctx.abort);
          const hits = Array.isArray(results) ? results : 'results' in results ? results.results : undefined;
          let notice: string | undefined;
          if (params.session_id && Array.isArray(hits) && hits.length === 0 && sessionSearchOffset(params) === 0) {
            notice = await deps.sessionOperations.homeHint(params.session_id)
              ?? `No indexed content found for session ${params.session_id}. The session may exist but its content has not been indexed yet.`;
          }
          if (!Array.isArray(hits)) return JSON.stringify(annotateStale(deps.sessionPipeline, results));
          return presentSessionSearch(hits, { ...(Array.isArray(results) ? {} : results), ...(notice ? { notice } : {}) }, {
            offset: sessionSearchOffset(params),
            limit: params.limit ?? deps.resolvedConfig?.session_search_max_results ?? SESSION_SEARCH_MAX_RESULTS,
            budget: readOutputBudget(deps.resolvedConfig),
            finish: value => {
              const annotated = withSemanticUnavailable(value, deps.embeddingProvider);
              const outer = annotateStale(deps.sessionPipeline, annotated);
              return outer === annotated ? formatLinedOutput(outer, ['results']) : formatLinedOutput(outer, ['data', 'results']);
            },
          }).text;
        }
        if (!deps.sessionDb) {
          return JSON.stringify({ error: 'Session database not found' });
        }
        const params = args as unknown as SessionSearchParams;
        const { projectName, projectUuid } = readProjectMeta(deps.db);

        // CP-037: Resolve project filter for database routing
        const resolved = resolveProjectFilter(
          params.project,
          { projectPath: deps.projectPath, projectName, samsProjectUuid: projectUuid },
          deps.federationDb,
          deps.sessionDb,
        );

        if ('error' in resolved) {
          return JSON.stringify({ error: resolved.error });
        }

        const results = await sessionSearchWithProject(
          deps.sessionDb,
          deps.db,
          deps.embeddingProvider,
          params,
          resolved,
          deps.federationDb,
          deps.resolvedConfig,  // CP-050 (1e): session_search_max_results authority
        );

        // CP-037: Notice when session_id given but no indexed content found. CP-stm-099 (code audit 2): only on the first
        // page; an empty later page is past the end of the results, which its page line says.
        const hits = Array.isArray(results) ? results : results.results;
        let emptyNotice: string | undefined;
        if (params.session_id && hits.length === 0 && sessionSearchOffset(params) === 0) {
          let notice = `No indexed content found for session ${params.session_id}. The session may exist but its content has not been indexed yet.`;
          if (resolved.scope === 'current' && deps.federationDb) {
            // CP-stm-094 E4: the session's own directory and recorded tenure name its project.
            const session = deps.sessionDb.query<{ directory: string | null; time_created: number | null }, [string]>(
              'SELECT directory, time_created FROM session WHERE id = ?',
            ).get(params.session_id);
            if (session) {
              const project = new ProjectLabeler(deps.federationDb).label(session.directory, session.time_created);
              if (project && project.uuid !== projectUuid) notice = `No indexed content for session ${params.session_id} in this project's index. The session belongs to project ${project.name}; search with project:'${project.name}'.`;
            }
          }
          emptyNotice = notice;
        }

        // CP-stm-099 Part D (CP §7): always an object with page, next_offset and, when non-empty, the excerpt note;
        // one result per line (inside the stale envelope when present); the final text is measured.
        return presentSessionSearch(results, emptyNotice !== undefined ? { notice: emptyNotice } : {}, {
          offset: sessionSearchOffset(params),
          limit: params.limit ?? deps.resolvedConfig?.session_search_max_results ?? SESSION_SEARCH_MAX_RESULTS,
          budget: readOutputBudget(deps.resolvedConfig),
          finish: (value) => {
            const annotated = withSemanticUnavailable(value, deps.embeddingProvider);
            const outer = annotateStale(deps.sessionPipeline, annotated);
            return outer === annotated ? formatLinedOutput(outer, ['results']) : formatLinedOutput(outer, ['data', 'results']);
          },
        }).text;
      } catch (e: unknown) {
        samsDebug.warn('tools', 'session_search failed', { error: e instanceof Error ? e.message : String(e) });
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  tools.session_info = {
    description: 'Get metadata and statistics about an OpenCode session. Times are UTC.',
    args: {
      session_id: z.string().describe('Session ID to inspect'),
    },
    execute: async (args) => {
      try {
        if (deps.sessionOperations) {
          const result = await deps.sessionOperations.info(args as unknown as SessionInfoParams);
          return result === null ? JSON.stringify({ error: `Session not found: ${(args as unknown as SessionInfoParams).session_id}` })
            : JSON.stringify(annotateStale(deps.sessionPipeline, result));
        }
        if (!deps.sessionDb) {
          return JSON.stringify({ error: 'Session database not found' });
        }
        // CP-037 C-14c: Pass federationDb for project metadata enrichment
        const result = sessionInfo(
          deps.sessionDb,
          args as unknown as SessionInfoParams,
          deps.federationDb,
        );
        if (result === null) return JSON.stringify({ error: `Session not found: ${(args as unknown as SessionInfoParams).session_id}` });
        return JSON.stringify(annotateStale(deps.sessionPipeline, result));
      } catch (e: unknown) {
        samsDebug.warn('tools', 'session_info failed', { error: e instanceof Error ? e.message : String(e) });
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  };

  // Use the final registered schema, including additions composed by other CPs. Refuse
  // before dispatch: not even session-context creation or read bookkeeping may run.
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition.execute;
    definition.execute = async (args, ctx) => {
      const accepted = Object.keys(definition.args);
      const unknown = Object.keys(args).filter(key => !accepted.includes(key));
      if (unknown.length) {
        const hints: Record<string, string> = {};
        if (name === 'sams_supersede') {
          for (const key of ['content', 'replacement_content']) if (unknown.includes(key)) hints[key] = 'new_content';
        }
        // CP-stm-099 (C-0.7): continuation and paging fields copied into the wrong place.
        if (unknown.includes('continue_with') && accepted.includes('output_cursor')) hints.continue_with = READ_HINT_CONTINUE_WITH;
        if (unknown.includes('next_offset') && (name === 'sams_search' || name === 'session_search')) hints.next_offset = READ_HINT_NEXT_OFFSET;
        // CP-stm-096: the likely misnaming of the edit list.
        if ((name === 'sams_update' || name === 'sams_supersede') && unknown.includes('edits')) hints.edits = 'content_edits';
        return JSON.stringify({ error: `Unknown parameter(s) for ${name}: ${unknown.join(', ')}. Accepted: ${accepted.join(', ')}.`, code: 'UNKNOWN_PARAMETER', hints });
      }
      return execute(args, ctx);
    };
  }
  return tools;
}
