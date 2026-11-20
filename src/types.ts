/**
 * SAMS Type Definitions
 * All types derived from SPEC-SAMS v0.21.1 §1.3, §3.2, §4.1, §5.1, Appendix A
 */

import { ValidationError } from './errors.js';
import type { LinksResult } from './core/entry-links.js';

// ─── Entry Types ───────────────────────────────────────────────

/** The 8 active SAMS application entry types. Physical DDL retains one retired compatibility value. */
export const ENTRY_TYPES = [
  'project_state', 'working_model', 'decision', 'constraint',
  'agent_state', 'todo', 'observation', 'guide',
] as const;

/** Active SAMS application entry type, derived from the runtime source of truth. */
export type EntryType = (typeof ENTRY_TYPES)[number];

/** Return whether an untrusted value belongs to the active application type set. */
export function isActiveEntryType(value: unknown): value is EntryType {
  return typeof value === 'string' && ENTRY_TYPES.some(type => type === value);
}

/** Fail closed when an untrusted or database-derived value is not an active entry type. */
export function assertActiveEntryType(
  value: unknown,
  field = 'type',
): asserts value is EntryType {
  if (!isActiveEntryType(value)) {
    throw new ValidationError(`Unsupported or inactive entry type: ${String(value)}`, field);
  }
}

// ─── Enums from CHECK constraints (Appendix A DDL) ────────────

/** Actor type enum — ACF roles map to 'agent' (Decision 45, HM-01-010) */
export type ActorType = 'agent' | 'user' | 'icm' | 'system';

export const ACTOR_TYPES: readonly ActorType[] = ['agent', 'user', 'icm', 'system'] as const;

/**
 * Framework role supplied at the tool boundary (`on_behalf_of_actor_type`).
 *
 * Deliberately an open string (CP-068 C-07): the directing actor's role vocabulary
 * belongs to its own agentic framework, which may be ACF or anything else. The value
 * is never stored as a role — it is translated to ActorType ('agent') before INSERT
 * (write/pipeline.ts, write/tools.ts). Widening from ACFRole, so existing callers
 * continue to compile.
 */
export type FrameworkRole = string;

/**
 * @deprecated — use FrameworkRole.
 *
 * Retained as a public export so removing it is not an unannounced TypeScript API
 * break. The tool boundary accepts any framework's role vocabulary, not only these
 * values. Vocabulary updated by CP-068: 'principal-partner' is retired in favour of
 * 'partner' (announced member change).
 */
export type ACFRole =
  | 'principal'
  | 'partner'
  | 'associate'
  | 'assistant'
  | 'state-manager'
  | 'acf-explorer';

/** Subject type for subject tracking (§3.2) */
export type SubjectType = 'agent' | 'tool' | 'subsystem' | 'concept' | 'external_system';

export const SUBJECT_TYPES: readonly SubjectType[] = [
  'agent', 'tool', 'subsystem', 'concept', 'external_system',
] as const;

/** Epistemic status (§3.2, §6.2) */
export type EpistemicStatus =
  | 'asserted'
  | 'hypothesis'
  | 'verified'
  | 'disputed'
  | 'eliminated'
  | 'superseded';

export const EPISTEMIC_STATUSES: readonly EpistemicStatus[] = [
  'asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded',
] as const;

/** Confidence source provenance (§3.2) */
export type ConfidenceSource = 'explicit' | 'inferred' | 'derived' | 'bayesian';

export const CONFIDENCE_SOURCES: readonly ConfidenceSource[] = [
  'explicit', 'inferred', 'derived', 'bayesian',
] as const;

/** Injection priority / tier (§1.6, §6.3) */
export type InjectionPriority = 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE';

export const INJECTION_PRIORITIES: readonly InjectionPriority[] = [
  'ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE',
] as const;

/** Injection type for injection_log (§3.11, Appendix A — 8 values, HM-01-009) */
export type InjectionType =
  | 'initial'
  | 'search_result'
  | 'explicit_get'
  | 'refresh'
  | 'activation'
  | 'mode3_retrieval'
  | 'critical_monitor'
  | 'reintroduction';

export const INJECTION_TYPES: readonly InjectionType[] = [
  'initial', 'search_result', 'explicit_get', 'refresh',
  'activation', 'mode3_retrieval', 'critical_monitor', 'reintroduction',
] as const;

/** AUDN audit action (§4.3, Appendix A) */
export type AUDNAction = 'ADD' | 'UPDATE' | 'DELETE' | 'NO_OP' | 'REINFORCE' | 'MERGE' | 'SUPERSEDE' | 'CREATE';

/** Processing tier for write_audit_log */
export type ProcessingTier = 'rule_based' | 'llm_assisted' | 'background_synthesis';

/** Edge type for state_edges (§3.7, Appendix A) */
export type EdgeType =
  | 'semantic' | 'causal' | 'temporal' | 'entity'
  | 'references' | 'depends_on' | 'contradicts' | 'supports';

/** State history action */
export type HistoryAction = 'WRITE';

/** Lineage contribution type */
export type ContributionType = 'primary' | 'supporting' | 'context' | 'migration_source';

/** Retrieval mode for retrieval_feedback (§3.19, §5.1) */
export type RetrievalMode = 'search' | 'context' | 'activation' | 'direct_get';

export const RETRIEVAL_MODES: readonly RetrievalMode[] = [
  'search', 'context', 'activation', 'direct_get',
] as const;

/** Delegation output mode (§3.18) */
export type OutputMode = 'unknown' | 'a2a' | 'relay_file' | 'direct_edit' | 'direct_tool' | 'none';

/** Delegation outcome status (§3.18) */
export type OutcomeStatus = 'completed' | 'partial' | 'aborted' | 'rejected' | 'superseded' | 'not_delegated';

/** Validation finding type (§3.20) */
export type FindingType =
  | 'factual_error' | 'citation_error' | 'logic_gap'
  | 'consistency_bug' | 'prompt_misalignment'
  | 'tool_failure' | 'process_failure' | 'schema_gap' | 'other';

/** Validation severity (§3.20) */
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

/** Validation disposition (§3.20) */
export type FindingDisposition = 'open' | 'corrected' | 'accepted' | 'deferred' | 'rejected';

/**
 * Agent role for session_agents (§3.17).
 *
 * CP-068 C-06 — ANNOUNCED public member change: `'principal-partner'` is removed and
 * `'partner'` added, matching the named CHECK in the canonical `session_agents` DDL
 * (`SESSION_AGENTS_ROLE_VALUES`, core/schema.ts). `AgentRole` is re-exported from
 * src/index.ts, so this is a deliberate, announced change to the public type surface
 * rather than a silent one.
 */
export type AgentRole = 'principal' | 'partner' | 'associate' | 'assistant' | 'state-manager' | 'acf-explorer';

/** Quality rating for session_agents (§3.17) */
export type QualityRating = 'exceptional' | 'excellent' | 'high' | 'good-high' | 'good' | 'medium-high' | 'medium' | 'low';

// ─── Registry Types (§8.6) ──────────────────────────────────

/** Registry entry types (§8.6.2) — 4 types, lowercase per v0.21.13 DDL */
export type RegistryEntryType = 'todo' | 'idea' | 'observation' | 'plan';

export const REGISTRY_ENTRY_TYPES: readonly RegistryEntryType[] = [
  'todo', 'idea', 'observation', 'plan',
] as const;

/** Registry entry status lifecycle (§8.6.2) */
export type RegistryStatus = 'open' | 'in_progress' | 'done' | 'deferred' | 'transferred';

export const REGISTRY_STATUSES: readonly RegistryStatus[] = [
  'open', 'in_progress', 'done', 'deferred', 'transferred',
] as const;

/** Registry entry priority (nullable — omit when not applicable) */
export type RegistryPriority = 'critical' | 'high' | 'medium' | 'low';

export const REGISTRY_PRIORITIES: readonly RegistryPriority[] = [
  'critical', 'high', 'medium', 'low',
] as const;

/** Registry source type provenance (§8.6.2, §8.6.3) */
export type RegistrySourceType = 'user_directed' | 'agent_suggested';

/** Cross-reference type between registry entries (§8.6.2) */
export type RegistryCrossRefType = 'related' | 'depends_on' | 'blocks' | 'spawned_from' | 'supersedes';

/** Display ID prefix mapping (§8.6.2) */
export const REGISTRY_DISPLAY_PREFIX: Record<RegistryEntryType, string> = {
  todo: 'TODO',
  idea: 'IDEA',
  observation: 'OBS',
  plan: 'PLAN',
};

/** Registry entry (§8.6.2, Appendix A) */
export interface RegistryEntry {
  id: number;
  entry_type: RegistryEntryType;
  type_seq: number;
  title: string;
  content: string;
  status: RegistryStatus;
  priority: RegistryPriority | null;
  source_type: RegistrySourceType;
  created_by_agent: string | null;
  created_in_session: string | null;
  created_in_project: string | null;
  completed_at: string | null;
  completion_note: string | null;
  deferred_until: string | null;
  transferred_to: string | null;
  created_at: string;
  modified_at: string;
}

/** Registry project association (§8.6.2) */
export interface RegistryProjectAssociation {
  id: number;
  registry_id: number;
  project_id: string;
}

/** Registry cross-reference (§8.6.2) */
export interface RegistryCrossRef {
  id: number;
  source_id: number;
  target_id: number;
  ref_type: RegistryCrossRefType;
}

/** Activation mode (§6.11.6) */
export type ActivationMode = 'trigger' | 'semantic' | 'hybrid' | 'disabled';

// ─── Turn Interface (§6.11.1 — Turn-Scoped Stimulus) ─────────

/** A turn is a user message + subsequent assistant/tool messages until next user message (§6.11.1) */
export interface Turn {
  turnIndex: number;
  userMessage: string;
  /** File paths, queries, patterns from assistant tool_use blocks */
  toolCallArgs: string[];
  /** Assistant text content, excluding tool-use blocks */
  assistantProse: string[];
  /** Content from whitelisted read-type tools */
  readToolOutputs: string[];
}

// ─── Core Data Interfaces ─────────────────────────────────────

/** A state entry as stored in the database (§3.2) */
export interface StateEntry {
  id: number;
  entry_id: string;
  type: EntryType;
  section: string | null;
  title: string | null;
  content: string;
  compact_summary: string | null;
  estimated_tokens: number | null;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  created_at: string;
  modified_at: string;
  executor_session_id: string | null;
  director_session_id: string | null;
  actor_type: ActorType;
  actor_id: string | null;
  subject_type: SubjectType | null;
  subject_id: string | null;
  epistemic_status: EpistemicStatus;
  foundational: 0 | 1;
  confidence: number;
  confidence_source: ConfidenceSource;
  merge_generation: number;
  injection_priority: InjectionPriority;
  version: number;
  supersedes_id: number | null;
  supersession_reason: string | null;
  times_derived: number;
  storage_strength: number;
  retrieval_strength: number;
  last_accessed_at: string | null;
  access_count: number;
  avg_access_spacing_days: number | null;
  access_utility_sum: number;
  twu: number;
  twem: number;
  last_twu_session_index: number | null;
  last_useful_accessed_at: string | null;
  avg_useful_spacing_days: number | null;
  negative_feedback_count: number;
  created_session_index: number | null;
  last_useful_accessed_session_index: number | null;
  avg_session_gap: number | null;
  preserve_until: string | null;
  tags: string | null;      // JSON array stored as TEXT
  triggers: string | null;  // JSON array stored as TEXT
  content_hash: string | null;
  metadata: string | null;  // JSON stored as TEXT
}

// ─── Embedding Provider Interface (§4.5, HM-01-007) ──────────

/**
 * Device selection for embedding inference.
 * - 'auto': WebGPU → DML/CUDA by platform → CPU. Authoritative chain, from
 *   `getDeviceChain()`: win32 `webgpu → dml → cpu`; linux `webgpu → cuda →
 *   cpu`; macOS `webgpu → cpu`. CUDA is NOT reachable on Windows through
 *   `onnxruntime-node`, so the older "CUDA-first" description was wrong on
 *   every platform (AUDIT FINDING SF-02).
 * - 'cuda': NVIDIA CUDA (requires CUDA Toolkit + cuDNN; Linux only in practice)
 * - 'webgpu': WebGPU via Dawn (cross-platform GPU — Windows, Linux, macOS)
 * - 'dml': DirectML (Windows only, works with Game Ready drivers)
 * - 'cpu': CPU via ONNX Runtime (always available with AVX2+)
 */
export type EmbeddingDevice = 'auto' | 'webgpu' | 'cuda' | 'dml' | 'cpu';

export type EmbeddingMode = 'gpu' | 'cpu_only';
/** Captured from the producing connection/result, never sampled after a call. */
export interface EmbeddingAttribution {
  readonly binding: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
}
export type QueryEmbeddingMiss = 'service_starting' | 'timeout' | 'queue_full' | 'refused' | 'input_too_long';
/** CP-stm-108: per-call options of a query embedding (only an additional space's provider honours them). */
export interface QueryCallOptions {
  /** Foreground establishment patience for this call, replacing the client's configured value. */
  readonly foregroundPatienceMs?: number;
}


/**
 * Pluggable embedding interface separating document from query embedding.
 * Implementations MUST prepend task prefixes (e.g., search_document:/search_query:).
 * All methods are async — model inference returns Promise (HM-01-007).
 */
export interface EmbeddingProvider {
  readonly embeddingMode?: EmbeddingMode;
  readonly embeddingModeSource?: string;
  readonly embeddingDefaultSelection?: import('./embedding/default-selection.js').DefaultSelectionSnapshot;
  /** Local platform fact, not a failed service or a global outage. */
  readonly platformUnavailable?: 'nomic has no GPU build on this platform';
  readonly embeddingModeAnomaly?: string;
  readonly embeddingModeConflict?: boolean;
  /** Metadata of a real successful result, or unknown; a read never starts work. */
  readonly lastProducedAttribution?: EmbeddingAttribution | null;
  readonly brokerRuntimeDirectory?: string;
  /** Broker-owned registration, cleared only by a real successful vector. */
  registerGpuRecoveryEpisode?(): void;
  /** Provider-local composition unavailability; no realm mirror or health ownership. */
  readonly localUnavailable?:
    | { readonly reason: 'broker_composition_refused'; readonly detail: 'realm_composition_conflict' }
    | { readonly reason: 'broker_composition_refused'; readonly detail: 'model_artifacts_missing';
        readonly explanation: string; readonly missing_artifacts: readonly string[] }
    | { readonly reason: 'broker_unavailable' };
  /**
   * CP-stm-092 P7: this provider's broker could not be built in this process, for a cause that
   * only a platform, installation or configuration change ends. Set at construction, so status
   * and search report it before the first embed.
   */
  readonly startRefusal?: { readonly reason: 'broker_cannot_start'; readonly cause: EmbeddingStartRefusalCause };
  /** Current recheckable Linux startup observation, never a static startRefusal. */
  readonly startup_detail?: EmbeddingStartupDetail;
  readonly setup_action?: string;
  /** Embed document text for indexing (prefix: search_document:) */
  embedDocument(text: string): Promise<Float32Array | null>;
  /** Embed query text for retrieval (prefix: search_query:) */
  embedQuery(text: string): Promise<Float32Array | null>;
  /** `options` (CP-stm-108): an additional space's per-kind foreground patience; nomic calls never pass it. */
  embedQueryAttributed?(text: string, options?: QueryCallOptions): Promise<ReportedEmbedding & { readonly miss?: QueryEmbeddingMiss }>;
  /** Output vector dimensions (768 for nomic-embed-text-v1.5) */
  readonly dimensions: number;
  /** Model identifier for project_meta */
  readonly modelId: string;

  /**
   * Batch embed multiple document texts in a single GPU dispatch (CP-025).
   * Returns array of same length as input — null entries indicate per-item failure
   * (though in practice, pipeline calls succeed or fail as a whole batch).
   * Falls back to sequential embedDocument() if not implemented.
   * This method handles prefixing internally — callers pass raw text.
   */
  embedDocumentBatch?(texts: string[]): Promise<(Float32Array | null)[]>;

  /**
   * {@link EmbeddingProvider.embedDocument} with the binding that produced the vector
   * (CP-063 §13.1a (I), §7.2c pass 3).
   *
   * OPTIONAL. A provider that does not implement it produces vectors whose binding is
   * genuinely unknown to the caller, and the durable writer then records nothing rather than
   * guessing — see {@link embedDocumentAttributed} in `write/embedding.ts`.
   */
  embedDocumentAttributed?(text: string): Promise<ReportedEmbedding>;

  /**
   * {@link EmbeddingProvider.embedDocumentBatch} with **each** vector's own binding.
   *
   * Per-item rather than per-call, because a batch may be split across partitions and a
   * GPU→CPU latch can land between them: one binding for the whole call would have to lie
   * about one of the halves.
   */
  embedDocumentBatchAttributed?(texts: string[]): Promise<ReportedEmbeddings>;
}

// ─── Vector attribution (CP-063 §13.1a (I), §7.2c pass 3) ─────────────────────

/**
 * The (execution provider, dtype) binding a durable vector was produced under.
 *
 * Closed producing vocabulary, not the provider/dtype Cartesian product. A known label records
 * provenance; numerical admission remains separate. CP-121's Linux label gained its VECTOR_BINDINGS
 * and BINDING_ADMISSIONS rows together, with G1 evidence. Historical vector_attribution CHECKs stay ONNX-only;
 * current vectors use vector_provenance, with no database binding CHECK to migrate.
 *
 * This module is host-pure by contract (`tests/static/embedding-host-purity.test.ts`), which
 * is why the vocabulary is repeated here rather than imported from the broker package.
 */
export type ExecutionBinding = 'cpu/q8' | 'webgpu/fp16' | 'llamacpp-cuda/q8_0' | 'llamacpp-cuda-linux/q8_0' | 'llamacpp-vulkan/q8_0';

/** Runtime form of {@link ExecutionBinding}, for validation and for the schema pin. */
export const EXECUTION_BINDINGS: readonly ExecutionBinding[] = Object.freeze(['cpu/q8', 'webgpu/fp16', 'llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-vulkan/q8_0']);

/**
 * Which inference path produced a durable vector.
 *
 * Closed by construction: SAMS embeds either one text at a time or a composed batch, and the
 * two measurably differ (CP-063 §13.1a (I): CPU/q8 scalar versus batch differs 18/18).
 */
export type EmbeddingPath = 'scalar' | 'batch';

/** Runtime form of {@link EmbeddingPath}. */
export const EMBEDDING_PATHS: readonly EmbeddingPath[] = Object.freeze(['scalar', 'batch']);

/** Narrow an arbitrary binding label to the tabled vocabulary. Never throws. */
export function isExecutionBinding(value: unknown): value is ExecutionBinding {
  return typeof value === 'string' && (EXECUTION_BINDINGS as readonly string[]).includes(value);
}

/**
 * What a PROVIDER reports: a vector and the binding label as that provider knows it.
 *
 * `binding` is a bare `string` here on purpose. The broker's own `BindingId` spans the whole
 * `${ExecutionProvider}/${Dtype}` product, of which only {@link EXECUTION_BINDINGS} are
 * tabled — so a provider is structurally able to report a label this project never
 * characterized. Typing the provider surface narrowly would either reject the broker façade
 * outright or, worse, launder an untabled label into the durable vocabulary by assertion.
 * The narrowing happens once, at `embedDocumentAttributed` in `write/embedding.ts`.
 */
export interface ReportedEmbedding {
  readonly miss?: QueryEmbeddingMiss;
  readonly failureClass?: EmbeddingFailureClass;
  readonly vector: Float32Array | null;
  readonly binding: string | null;
  readonly attribution?: EmbeddingAttribution | null;
}

/**
 * CP-stm-111 v0.5.1: why a call produced no vector, when the provider can tell. `model`: a live, ready model
 * produced none (broker `model_unavailable`), which one input can cause. `service`: the service was absent,
 * starting, full, timed out, failed or refused the request: CP-106's recovery owns it. Absent: not classified.
 */
export type EmbeddingFailureClass = 'model' | 'service' | 'input_too_long';

/** A batch as the provider reports it — `bindings` is expected to match `vectors` in length. */
export interface ReportedEmbeddings {
  readonly vectors: readonly (Float32Array | null)[];
  readonly bindings: readonly (string | null)[];
  readonly attributions?: readonly (EmbeddingAttribution | null)[];
  /** Set only when every vector is null. */
  readonly failureClass?: EmbeddingFailureClass;
}

/**
 * A vector and the tabled binding that produced it — what a DURABLE WRITER consumes.
 *
 * `binding` is `null` when the binding is not known to the writer: the vector itself is null,
 * or the provider does not report bindings. A provider reporting a non-null binding outside
 * {@link EXECUTION_BINDINGS} has its vector discarded and the defect counted by the narrowing boundary.
 */
export interface AttributedEmbedding {
  readonly miss?: QueryEmbeddingMiss;
  readonly failureClass?: EmbeddingFailureClass;
  readonly vector: Float32Array | null;
  readonly binding: ExecutionBinding | null;
  readonly attribution?: EmbeddingAttribution | null;
}

/** A batch's vectors with each one's tabled binding — always the same length as `vectors`. */
export interface AttributedEmbeddings {
  readonly vectors: readonly (Float32Array | null)[];
  readonly bindings: readonly (ExecutionBinding | null)[];
  readonly attributions?: readonly (EmbeddingAttribution | null)[];
  /** See {@link ReportedEmbeddings.failureClass}. */
  readonly failureClass?: EmbeddingFailureClass;
}

// ─── Scoring Interfaces (§6.2, §7.4) ─────────────────────────

/** Input parameters for computing base_score (§6.2) */
export interface ScoringInput {
  retrieval_strength: number;
  norm_storage_strength: number;
  norm_access_frequency: number;
  norm_times_derived: number;
  content_gate: number;
  effective_confidence: number;
  status_multiplier: number;
  phase_boost: number;
}

/** Parameters for raw_base_score computation */
export interface BaseScoreParams {
  retrieval_strength_weight: number;  // 0.40
  storage_strength_weight: number;    // 0.20
  access_frequency_weight: number;    // 0.25
  times_derived_weight: number;       // 0.15
}

/** CTE parameters for scoring SQL (§6.2) */
export interface CTEParams {
  current_session_index: number;
  current_phase: string | null;
  w_session: number;
  w_calendar: number;
  stability_base: number;
  stability_min: number;
  stability_max: number;
  spacing_bonus_factor: number;
  spacing_normalization: number;
  spacing_clamp: number;
  rs_floor: number;
  /** CP-042: Utility decay rate λ_u for TWU computation */
  utility_decay_rate: number;
  /** CP-042: Stability decay rate λ_s for TWEM computation */
  stability_decay_rate: number;
  /** CP-042: Bayesian prior strength κ₀ */
  utility_prior_strength: number;
  /** CP-042: Bayesian prior mean μ₀ */
  utility_prior_mean: number;
  /** CP-031.01: Optional weight overrides for Cold Start Scenario C (§6.6) */
  weight_overrides?: {
    retrieval_strength: number;
    storage_strength: number;
    access_frequency: number;
    times_derived: number;
  };
}

// ─── Session Interfaces (§3.16) ──────────────────────────────

/** In-memory session context (§3.16 — per-session Map, HM-07-003) */
export interface SessionContext {
  session_id: string;
  project_path: string;
  session_index: number;
  session_injected: boolean;
  /** Agent identity name (e.g., 'state-manager', 'Principal-Opus') for actor_id attribution */
  agent_name?: string;
  /** Running counters flushed periodically */
  entries_created: number;
  entries_modified: number;
  entries_accessed: number;
  queries_executed: number;
  entries_loaded: number;
  context_peak_pct: number | null;
  last_activity_at: string;
  /** Sliding window of recent user message terms for activation (HM-06-002) */
  recent_term_windows: Map<number, string[]>;
  /** Recent turns for turn-scoped stimulus detection (§6.11.1, CP-016) */
  recentTurns: Turn[];
  /** Last critical entry check timestamp */
  last_critical_check_at: string | null;
  /** Running count of messages.transform calls for this session (turn number) */
  message_count: number;
  /** Per-session activity flush counter (FIX-V9) */
  activityFlushCount?: number;
  /** Ignore tracking for undo-affected entries (§6.11.7) */
  ignoreTracking?: Set<string>;
  /** CP-027 Rev 5.3: True if session was resumed after process restart (DB lookup) */
  isResumed?: boolean;
  /** CP-035: Cached Mode 1 injection markdown for ephemeral replay on normal turns */
  cachedInjectionMarkdown?: string | null;
  // CP-stm-077: compaction/undo signals live in SessionManager's pending-signal map
  // (set from OpenCode's events), not on the context; the count/fingerprint detector
  // fields (compaction_pending, previousMessageCount, lastMessageFingerprint) are removed.
  /** CP-061: last dynamically observed lifecycle-authority state */
  samsLifecycleAdopted?: boolean;
  /** CP-061: session-once maintenance/backup orchestration already ran */
  samsSessionStartupCompleted?: boolean;
  /** CP-061: stale persistent injection awareness was cleared for the current lifecycle boundary */
  samsAwarenessResetCompleted?: boolean;
  /**
   * CP-stm-078 §4.2: on a notice host, whether stored history holds the session's current start,
   * the monitor's bound and the compaction epoch, cached for the life of the process. Null or
   * absent means read stored history (and reconcile) again; cleared when SAMS supplies or stores
   * a start and on CP-stm-077's removal and completion signals.
   */
  noticeHistory?: { present: boolean; boundMs: number | null; epochId: string } | null;
  /**
   * CP-stm-078: the start selection running for this session, if any. An admission and a
   * preparation can overlap; the second caller awaits this one rather than selecting again.
   */
  startSelection?: Promise<{ key: string; text: string; selectionMs: number } | null> | null;
  /**
   * CP-stm-078: the history generation `startSelection` began under. A caller shares a running
   * selection only at the same generation; one overtaken by a removal or completed compaction
   * finishes as obsolete (delivering nothing), and a caller that still finds a start due selects anew.
   */
  startSelectionGeneration?: number | null;
  /**
   * CP-stm-078: the session's pending start — selected (supplied at an admission through H10, or
   * offered to the writer through H2) and not yet seen in stored history. While set, SAMS selects
   * no other start: a later admission supplies it again and a preparation stores it under its own
   * key, so OpenCode keeps at most one copy. Cleared when its key is found in stored history, when
   * the writer answers "stored"/"existing", and on an undo (removal) signal. Process memory only:
   * after a restart an unsaved attempt's rows simply stay unheld.
   */
  pendingStart?: { key: string; text: string; selectionMs: number } | null;
  /**
   * CP-stm-078 (review R4): the start whose write SAMS has requested from OpenCode's writer (H2)
   * and whose answer it has not yet handled. A requested write cannot be withdrawn, and a removal
   * recorded meanwhile does not say whether that start will be saved, so while it is set it is the
   * only start SAMS supplies (an admission supplies the same key again: OpenCode keeps one copy)
   * and no second write is requested. After it settles, the next opportunity reads stored history
   * before deciding a start is due.
   */
  startWrite?: { key: string; text: string; selectionMs: number } | null;
  /**
   * CP-stm-078: session-once maintenance, started by whichever hook first contacts the session.
   * Every other hook awaits it before selecting, so maintenance always precedes the first selection.
   */
  samsStartupMaintenance?: Promise<void> | null;
}

/** Session node in the session tree (§2.7) */
export interface SessionNode {
  sessionId: string;
  parentSessionId: string | null;
  agentName: string;
  model: string;
  children: string[];
}

// ─── Injection Interfaces (§6.1, §6.4, §6.5) ────────────────

/** Injection tier entry in get_context response */
export interface InjectionEntry {
  entry_id: string;
  type: EntryType;
  section: string | null;
  title: string | null;
  /** Raw stored body when full; legacy reintroduction_reference supplies navigation text. */
  content: string;
  confidence: number;
  /** CP-stm-085: presentation qualifications, separate from the raw observed revision. */
  epistemic_status?: EpistemicStatus;
  compact_summary?: string | null;
  compact_summary_source?: string | null;
  /** UTC creation/content/status event age; search staleness stays modification-based. */
  staleness_days?: number;
  relevance_score?: number;
  injection_reason?: string;
  /** FIX-V2: Hash of canonical entry content (before reintroduction transforms) for injection_log */
  canonical_hash?: string;
  /** FIX-V3: 'initial' for first injection, 'reintroduction' for REFERENCE/DELTA re-injections */
  injection_type?: 'initial' | 'reintroduction';
  /** CP-stm-078 §4.3: revision of the stored entry (body text, status, validity) at selection */
  observed_revision?: string;
}

/** Result of the injection pipeline (§6.5) */
export interface InjectionState {
  tier_1_content: InjectionEntry[];
  tier_2_content: InjectionEntry[];
  /** CP-stm-085 A3: navigation only, never passed to delivery logging. */
  listed_pins?: ListedInjectionEntry[];
  delta_summary: DeltaSummary | null;
  notifications: CrossProjectNotification[];
  available_state_index: AvailableStateEntry[];
  top_tags: string;
  metadata: InjectionMetadata;
  /** CP-stm-085: the ordered model plan. Navigation carries no hidden full bodies. */
  snapshot?: SessionStartSnapshot;
}

export type ListedInjectionEntry = Pick<InjectionEntry,
  'entry_id' | 'type' | 'section' | 'title' | 'confidence' | 'epistemic_status' |
  'compact_summary' | 'compact_summary_source' | 'staleness_days'>;

/** Host acquisition is outside core selection; unknown is not an empty configured list. */
export type ConfiguredRoster =
  | { status: 'known'; agents: Array<ConfiguredAgent> }
  | { status: 'unknown'; reason?: string };

/** CP-stm-126 C4: one declared model of a roster agent, as a structured key beside its display string. */
export interface RosterModelKey { model: string; alias?: string; variant?: string }

export interface ConfiguredAgent {
  name: string; models: string[];
  /**
   * CP-stm-126 C4: the agent's declared models (profiles in order, else its scalar model) as `provider/modelID` keys.
   * Absent when the host supplied none (older test builders); empty when the agent inherits the session's model.
   */
  keys?: RosterModelKey[];
}

export interface StartCompositionContext { roster: ConfiguredRoster }

export type SnapshotRepresentation =
  | { kind: 'full'; entry_id: string }
  | { kind: 'summary'; entry: ListedInjectionEntry };

export interface SnapshotProfile {
  /** Before CP-stm-126: the agent name. With the collaborators plan: the pair key `role:provider/model`. */
  name: string;
  models: string[];
  representation: SnapshotRepresentation;
  also: ListedInjectionEntry[];
}

/**
 * CP-stm-126 §7: one line of an agent heading's Collaborators block. Cards, predecessor lines and not-yet-assessed lines
 * are fixed text (session 4's 1(a)); a `profile` line renders its pair's written profile (a shortenable unit in
 * `profiles`, matched by `pair`) with `agent_line` as its Agent: line; a predecessor's `summary` is a held summary unit.
 */
export type CollaboratorLine =
  | { kind: 'text'; text: string }
  | { kind: 'profile'; pair: string; agent_line: string }
  | { kind: 'predecessor'; text: string; summary?: ListedInjectionEntry };

export interface SnapshotCollaborators {
  headings: Array<{ agent: string; lines: CollaboratorLine[] }>;
  /** Unknown roster (§7.5): one compact line per mapped role; no bodies, no predecessor cards. */
  unknown_roster?: string[];
}

export type RecordedEventKind = 'created' | 'revised' | 'status changed' | 'superseded' | 'merged' | 'invalidated';

export interface SnapshotEvent extends ListedInjectionEntry {
  event_at: string;
  /**
   * CP-stm-117 C2: `'changed'` is snapshot-only — a line describing a current endpoint together with the entries it
   * replaced. Recorded events (the producer's kinds) are unchanged.
   */
  event_kind: RecordedEventKind | 'changed';
  event_count: number;
  /** CP-stm-117 C2: on a `'changed'` line only, how many replaced source entries it counts (K >= 1); not events. */
  replaced_entries?: number;
  /** Current projection, not the destination's historical text at the event's time. */
  current_replacement: ListedInjectionEntry | null;
  has_replacement_route: boolean;
}

export type StartIndexHead = 'match' | 'cited' | 'revised' | 'rated useful';

export interface IndexLease {
  state: 'unendorsed' | 'active' | 'lapsed';
  tag_at: string | null;
  renewed_at: string | null;
}

export interface StartIndexEntry extends ListedInjectionEntry {
  heads: Partial<Record<StartIndexHead, number>>;
  fused_score: number;
  revision_at: string | null;
  rated_useful_at: string | null;
  /** CP-stm-102 C-4: the deciding rated-useful rating was carried from a replaced version. */
  rated_useful_carried?: boolean;
  lease: IndexLease;
  reserved: boolean;
}

/** CP-stm-088 B2: a limit's recorded origin, read from exactly one `origin-*` tag. */
export type LimitOrigin = 'user' | 'user-approved' | 'agent-derived';

/** CP-stm-088 r2: the sections that share the held allowance, in priority order. */
export type HeldSection = 'project' | 'limits' | 'backbone' | 'collaborators' | 'pins' | 'recent';

/** CP-stm-088 r2: how one held section fared in the allowance plan; sizes in rendered tokens. */
export interface HeldSectionAccount {
  section: HeldSection;
  share: number;
  /** Its guaranteed amount: its share of the room, or its floor when larger, and no more than it needs; when the never-shortened sections leave too little, lowered (recent changes first, then the others in proportion to their shares) but never below the floor. For never-shortened sections, their share. */
  minimum: number;
  allotted: number;
  need: number;
  floor: number;
  used: number;
  /** Entries (recent changes: lines) the section has, and how many were shortened (lines: cut). */
  entries: number;
  shortened: number;
  /** What the section would need to show its last-shortened entry in full again (or one more line); 0 if none. */
  next_restore: number;
}

/** CP-stm-100 §3.1: what a cited own-project ID is at selection. */
export type CitedCurrencyState = 'current' | 'record' | 'superseded' | 'merged' | 'replaced' | 'retired' | 'ruled_out' | 'not_found';

export interface CitedCurrency {
  state: CitedCurrencyState;
  /** Stored entry ID of the current successor (superseded or merged only). */
  current_successor: string | null;
}

/**
 * CP-stm-100 A-start: the selection's resolution of every own-project entry number that held text can cite, keyed by
 * the number as written (`1397`). `checked: false` means resolution failed: no cue lines, and the footer says so.
 */
export interface SnapshotCurrency {
  checked: boolean;
  uuid: string | null;
  states: Record<string, CitedCurrency>;
}

/** CP-stm-100 Part B: the rendered named-entry block (lines after its heading), or none. */
export interface SnapshotTaskBlock {
  lines: string[];
}

export interface SessionStartSnapshot {
  /** CP-stm-100 Part B: present only when the block has lines. */
  task?: SnapshotTaskBlock;
  /** CP-stm-100 A-start: present on every new composition; absent on plans built before CP-100. */
  currency?: SnapshotCurrency;
  project: string[];
  /**
   * In render order: full limits (oldest first, promoted ones included), then pointer limits, then open questions.
   * CP-stm-118: `pointer` marks a limit represented by its pointer line (not held; its body is not shown); `promoted`
   * marks a scoped limit shown in full because the opening message names it.
   */
  limits: Array<{ entry_id: string; open_question: boolean; source_checks: string[]; origin: LimitOrigin | null;
    pointer?: { title: string | null; triggers: string[]; confidence: number; epistemic_status: EpistemicStatus };
    promoted?: true }>;
  backbone: SnapshotRepresentation[];
  roster_status: ConfiguredRoster['status'];
  profiles: SnapshotProfile[];
  without_profiles: Array<{ name: string; models: string[] }>;
  /** CP-stm-126: present on compositions that group by agent and model; absent on plans built before it. */
  collaborators?: SnapshotCollaborators;
  session_performance_count: number;
  pins: SnapshotRepresentation[];
  recent: SnapshotEvent[];
  changed_last_seven_days: number;
  index: StartIndexEntry[];
  index_state: 'rendered' | 'disabled' | 'below_floor' | 'empty';
}

export interface DeltaSummary {
  since: string;
  new_entries: number;
  updated_entries: number;
  superseded_entries: number;
  merged_entries?: number;
  invalidated_entries?: number;
  details: DeltaDetail[];
}

export interface DeltaDetail {
  entry_id: string;
  change_type: 'NEW' | 'UPDATED' | 'SUPERSEDED' | 'MERGED' | 'INVALIDATED';
  type: EntryType;
  title: string | null;
  fields_changed?: string[];
  superseded_by?: string;
  /** Numeric predecessor identity is not the display-ID suffix. */
  state_entry_id?: number;
  event_at?: string;
  immediate_replacement?: { id: number; entry_id: string; via: 'supersede' | 'merge' } | null;
  current_replacement?: string | null;
}

export interface CrossProjectNotification {
  from_project: string;
  type: 'info' | 'action_required' | 'fyi';
  content: string;
  created_at: string;
}

export interface AvailableStateEntry {
  entry_id: string;
  section: string | null;
  title: string | null;
  preview: string;
  estimated_tokens: number | null;
  staleness_days: number | null;
  relevance_score: number;
  compact_summary: string | null;
  compact_summary_source: string | null;
}

export interface InjectionMetadata {
  project_id: string;
  project_name: string;
  /** Frozen selection instant for rendering, ages, and new wrapper attributes. */
  selected_at?: string;
  status_entry_id?: string | null;
  /** A6 tokens_used measures the paired block; these allocation estimates are separate. */
  selection_max_tokens?: number;
  full_pin_estimated_tokens?: number;
  listed_pins_tokens?: number;
  scored_allowance?: number;
  allocation_overage?: number;
  tokens_used: number;
  tokens_remaining: number;
  tier_1_entries: number;
  tier_2_entries: number;
  entries_available: number;
  session_boundary: string | null;
  cold_start: boolean;
  scoring_mode: 'query_aware' | 'base';
  /** CP-031.01: Set to 'C' when project resumes after >14 days inactivity (§6.6) */
  cold_start_scenario?: 'C' | null;
  /** CP-stm-085: evaluation of a usable query vector is distinct from head admission. */
  match_list_enabled?: boolean;
  /** CP-stm-106: frozen, non-live notice after an actually failed/refused start match attempt. */
  embedding_notice?: string;
  held_model_token_budget?: number;
  held_model_tokens?: number;
  held_model_overage?: number;
  /**
   * CP-stm-088 r3: about what everything except the index would take with nothing shortened (rendered tokens).
   * CP-stm-118: each entry in its declared form — a pointer limit counts as its line, never its body.
   */
  held_model_full_tokens?: number;
  /** CP-stm-118: limits shown as pointer lines, and scoped limits shown in full because the opening names them; present when non-zero. */
  limit_pointer_count?: number;
  limit_promoted_count?: number;
  index_token_budget?: number;
  index_tokens?: number;
  /** Sections with at least one entry shortened to its summary line (legacy names kept for diagnostics). */
  yielded_sections?: string[];
  /** CP-stm-088 r2: each held section's share-based minimum, allotment, need, floor and use (rendered tokens). */
  held_sections?: HeldSectionAccount[];
  /** CP-stm-088 r2: rendered tokens by which standing decisions exceed their share; 0 when within it. */
  standing_decisions_over_share?: number;
  missing_model_sections?: Array<'identity' | 'status' | 'standing decisions'>;
  current_entries_by_type?: Partial<Record<EntryType, number>>;
  represented_entry_ids?: string[];
  held_entry_ids?: string[];
  index_pool_count?: number;
  index_candidate_count?: number;
  index_omitted_count?: number;
  index_active_curated_count?: number;
  index_reserved_count?: number;
  index_unserved_curated_count?: number;
  /** CP-stm-100 §3.2 (H-stale): marked citations after the §3.1 exclusions, distinct marked IDs, occurrences by state. */
  held_cited_not_current?: { citations: number; entries: number; by_state: Partial<Record<CitedCurrencyState, number>>; checked: boolean };
  /** CP-stm-104 3.6: held units' redirect triples [unit, field, cited] from the same render, deduplicated and sorted (stored IDs). */
  held_stale_pointers?: Array<[string, 'content' | 'summary', string]>;
  /** CP-stm-100 §3.2: the status entry's stored content in UTF-16 code units ÷ 4, rounded up; absent without a status. */
  status_tokens?: number;
  /** CP-stm-100 Part B: the named-entry block's outcome, named-ID count and characters charged to the index allotment. */
  task_state?: 'none' | 'disabled' | 'no_room' | 'empty' | 'rendered';
  task_named_count?: number;
  task_block_chars?: number;
  /** CP-stm-102 C-3: the dialogue index could not be read, so mention renewals were not observed. */
  carry_mentions_unobserved?: true;
  /** CP-stm-102 C-3: reserved (curated) lines whose deciding rated-useful rating is carried. */
  carried_reserved?: number;
}

// ─── Tool Input/Output Interfaces (§4.1, §5.1) ──────────────

/** sams_get_context input (§5.1) */
export interface GetContextInput {
  project_id?: string;
  max_tokens?: number;
  user_prompt?: string;
  session_id?: string;
  include_archived?: boolean;
}

/** sams_get_context output (§5.1) */
export type GetContextOutput = InjectionState;

/** sams_search input (§5.1, CP-012: query optional, new filter params) */
export interface SearchInput {
  query?: string;
  type?: EntryType;
  section?: string;
  subject_type?: SubjectType;
  subject_id?: string;
  epistemic_status?: EpistemicStatus[];
  include_archived?: boolean;
  since?: string;
  max_results?: number;
  /** CP-stm-099: list position of the page's first result (0-based; default 0). Ignored by an entry-ID lookup. */
  offset?: number;
  cross_project?: boolean;
  project_group?: string;
  include_scoring?: boolean;
  /** Filter by author type (e.g., 'agent', 'system', 'user') — CP-012.01 */
  actor_type?: ActorType;
  /** Filter by author identity (e.g., 'Principal-Opus', 'state-manager') — CP-012.01 */
  actor_id?: string;
  /** Minimum confidence threshold (0.0-1.0) — CP-012.01 */
  confidence_min?: number;
  /** Filter by tags. Returns entries where tags JSON array contains ALL specified tags (AND semantics) — CP-012.05 */
  tags?: string[];
  /** Search exactly these names/UUIDs; home only if named. Empty means home only. */
  project_ids?: string[];
}

/** Individual search result (CP-012: score/highlight optional — absent in query-omitted mode) */
export interface SearchResult {
  entry_id: string;
  type: EntryType;
  section: string | null;
  title: string | null;
  content: string;
  /** Present only when query is provided (search mode) */
  score?: number;
  /** Present only when query is provided (search mode) */
  highlight?: string;
  project_id: string;
  confidence: number;
  /** Stored status of the delivered entry (including an archived entry addressed by ID). */
  epistemic_status: EpistemicStatus;
  /** Present only on an invalidated result. */
  invalid_at?: string;
  /** Current replacement in stored ID form; absent when no unique valid tip is known. */
  superseded_by?: string;
  staleness_days: number;
  /** Present only when query is provided AND include_scoring=true */
  scoring_breakdown?: ScoringBreakdown;
  /** CP-stm-087 A1, always the last two keys: current | record (ARCHIVE priority) | ruled_out | retired. Advisory; not relevance or rank. */
  class?: 'current' | 'record' | 'ruled_out' | 'retired';
  /** CP-stm-087 A1: ordered disputed, status_inconsistent ((status = superseded) XOR invalid_at set); [] when neither. */
  overlays?: Array<'disputed' | 'status_inconsistent'>;
}

/**
 * CP-stm-081 Stage 2 hook only: the components a CC-scored result actually used (§4.3). Absent on every production call and on every
 * call without the internal `cc` tuning profile. `final` equals the result's final_score.
 */
export interface CcScoringBreakdown {
  /** S = clip((cos - 0.40) / (0.80 - 0.40), 0, 1) for a meaning-list member; 0 for every other candidate. */
  similarity_s: number;
  /** b = -raw_bm25 for a keyword-list member; 0 for every other candidate. */
  keyword_b: number;
  /** L = 1 - exp(-b / kappa). */
  keyword_l: number;
  kappa: number;
  alpha: number;
  lambda: number;
  /** alpha x S + (1 - alpha) x L */
  relevance: number;
  /** Type setting x negative-feedback dampening x effective confidence x status: the base that lambda raises. */
  preference_product: number;
  /** preference_product ^ lambda */
  preference_power: number;
  /** relevance x preference_power */
  final: number;
}

export interface ScoringBreakdown {
  /** True cosine for vector-arm candidates only; null means not measured. */
  semantic_similarity: number | null;
  /** Keyword admission: the entry is in the FTS5 keyword candidate list (not rank credit). */
  keyword_match: boolean;
  /** A non-empty declared trigger phrase occurred in the raw query. */
  trigger_match: boolean;
  /** The three rank-fusion contributions and phase_boost below are null under the internal CC profile (CP-stm-081 Stage 2): none is computed. */
  fts_contribution: number | null;
  vector_contribution: number | null;
  importance_score_contribution: number | null;
  confidence_multiplier: number;
  status_multiplier: number;
  type_boost: number;
  phase_boost: number | null;
  content_gate: number | null;
  project_multiplier: number;
  final_score: number;
  /** Present only under the internal CC profile (CP-stm-081 Stage 2): the components behind final_score. */
  cc?: CcScoringBreakdown;
}

// ─── CP-062 embedding availability and degradation (§6.12, §6.13, §7.4) ─────

/**
 * Closed operation-phase discriminator (§6.6.1 step 1). No other value is
 * representable. Declared here rather than in `write/` so that `core/` and
 * `plugin/` consumers share one declaration without importing from `write/`.
 */
export type EmbeddingOperationPhase = 'factory' | 'warmup' | 'inference';

/**
 * Finite §6.8 classifier signal IDs. These are IDs, never inspected text: no
 * inspected string or substring is ever returned, persisted, or logged.
 */
export type EmbeddingClassifierSignalId =
  | 'device_lost_bracketed'
  | 'webgpu_device_lost'
  | 'dxgi_error_device_hung'
  | 'dxgi_error_device_removed'
  | 'dxgi_error_device_reset'
  | 'hresult_887a0005'
  | 'hresult_887a0006'
  | 'hresult_887a0007';

/**
 * Content-free reason emitted by the broker-private availability seam.
 *
 * Declared in this shared layer so the broker can retain its precise reason in
 * the core operational record without making `core/` import from
 * `embedding/broker/`. This is deliberately finer than
 * {@link EmbeddingUnavailableReason}: the realm condition tells consumers what
 * ends the outage, while this value records what the broker actually observed.
 */
export type EmbeddingBrokerReason =
  | 'unavailable'
  | 'profile_mismatch'
  | 'invalid_request'
  | 'queue_full'
  | 'timeout'
  | 'worker_failed'
  | 'model_unavailable'
  | 'unreachable'
  | 'refused_profile'
  | 'broker_absent_join_only'
  | 'broker_join_only_invalid';

/**
 * Closed unavailability reason set (§6.12). There is no
 * `health_subsystem_unavailable` reason, because an incompatible health
 * singleton is an initialization outcome, not a runtime condition.
 *
 * CP-063 B3 adds `broker_unavailable`; Rev 51 D-7 adds
 * `broker_composition_refused`. Since CP-stm-092 P7 the latter names only the
 * local realm conflict (a second, incompatible initialization in one process,
 * `LocalUnavailableEmbeddingProvider`), whose truthful ending is replacing the
 * process with consistent versions; it keeps the `replace_realm` class and adds
 * no toast.
 *
 * CP-stm-092 P7 adds `broker_cannot_start`: the factory could not build the
 * broker in this process at all ({@link EmbeddingStartRefusalCause}). Restarting
 * with the same platform, installation and configuration changes nothing, so
 * neither "replace the process" nor "when the service returns" is true; it has
 * its own `operator_change` class. The cause is reported in `sams_status`, not
 * as separate reasons, because every cause ends the same way.
 *
 * `broker_unavailable` means: the model owner is a **separate process** (the
 * CP-063 broker) that is not currently returning vectors to this realm. It is
 * one member rather than nine because CP-062's own rule for splitting reasons
 * is *"the only statement that varies with reason is what ENDS the
 * condition"* — and every §4.6 broker reason ends the same way, with a later
 * successful embed, without user action and without replacing this process.
 * Coercing it into either existing member would make a **false** statement to
 * an agent: `terminal_device_loss` promises the condition ends only when this
 * OpenCode/Bun process is replaced (it does not), and `ownership_stall` states
 * that an embedding operation in this realm has not settled (there is none —
 * the operation is in another process).
 *
 * **Known limit, recorded rather than implied away.** A broker that has hit
 * §4.11.5's failure bound, or that is holding §4.11.6's GPU posture, genuinely
 * *does* require an operator action to clear, and at this seam it is
 * indistinguishable from an ordinary `unavailable`. Distinguishing it needs the
 * bound/posture facts to reach the client's availability vocabulary, which is
 * B5 work (§5.2), not B3's.
 */
export type EmbeddingUnavailableReason =
  | 'terminal_device_loss'
  | 'ownership_stall'
  | 'broker_unavailable'
  | 'broker_composition_refused'
  | 'broker_cannot_start';

/**
 * CP-stm-092 P7: why the broker could not be built in this process. Single-homed here so
 * `types.ts` keeps its no-`embedding/` dependency direction; the broker's
 * `BrokerCompositionRefusal` (`embedding/broker/production.ts`) is an alias of it.
 *
 * - `embedding_root_invalid`: a supplied runtime/model root is not a valid absolute address.
 * - `in_process_embedding_unsupported`: the shared v2 host requires the separate broker.
 * - `broker_join_only_invalid`: the join-only setting is neither absent, empty nor `1`.
 * - `unsupported_platform`: no broker for this platform in this SAMS release.
 * - `unsupported_architecture`: `process.arch` is neither `x64` nor `arm64`.
 * - `untabled_provider`: `embedding_broker_execution_provider` has no unique tabled binding.
 * - `model_artifacts_absent`: the model files are not in the cache; nothing in broker mode
 *   downloads them.
 * - `dependency_manifest_unreadable`: the installed model packages' manifests were unreadable.
 */
export type EmbeddingStartRefusalCause =
  | 'embedding_root_invalid'
  | 'in_process_embedding_unsupported'
  | 'broker_join_only_invalid'
  | 'gpu_unsupported_platform'
  | 'unsupported_platform'
  | 'unsupported_architecture'
  | 'untabled_provider'
  | 'model_artifacts_absent'
  | 'dependency_manifest_unreadable'
  | 'linux_kernel_capability_unavailable'
  | 'linux_worker_sandbox_unavailable'
  | 'linux_runtime_directory_unavailable'
  | 'linux_provider_unqualified'
  | 'linux_interpreter_unavailable';

export interface EmbeddingStartupDetail {
  readonly cause: 'linux_kernel_capability_unavailable' | 'linux_worker_sandbox_unavailable'
    | 'linux_runtime_directory_unavailable' | 'linux_interpreter_unavailable';
  readonly retryable: boolean;
  readonly source: 'this_provider';
  readonly setup_action: string;
}

/**
 * Closed recovery class (§6.12). Reasons collapse to classes because the only
 * statement that varies with reason is what ENDS the condition, and that is
 * constant within each class.
 *
 * `broker_may_recover` is CP-063 B3's third class, and it exists because the
 * *ending statement* is genuinely a third one: neither "replace this process"
 * nor "if the operation settles", but "when the separate embedding service
 * serves again". Reusing `may_self_clear` would have carried the toast's
 * false cause clause into a broker outage. D-7's composition-refusal reason
 * reuses `replace_realm` because replacing this host process is its truthful
 * ending condition.
 *
 * `operator_change` is CP-stm-092 P7's fourth class: a broker that cannot be
 * built ends only with a change of platform support, installation or
 * configuration. Restarting alone does not end it.
 */
export type EmbeddingRecoveryClass =
  | 'replace_realm'
  | 'may_self_clear'
  | 'broker_may_recover'
  | 'operator_change';

/**
 * Total recovery-class selector (§6.12), **exhaustive by switch** (CP-063
 * §7.2b, §6 item 7).
 *
 * The prior form was `reason === 'terminal_device_loss' ? 'replace_realm' :
 * 'may_self_clear'`, in which *every* future reason silently became
 * `may_self_clear` — and therefore silently acquired the "may clear on its own
 * if the operation settles" toast. §7.2b requires replacing that
 * binary conditional *"so a new reason cannot silently fall through to
 * `may_self_clear`"*.
 *
 * The `never` binding below is the enforcement: under `strict`, adding a member
 * to {@link EmbeddingUnavailableReason} without adding its case here is a
 * **compile error**, not a runtime surprise. The unreachable return is the
 * conservative class rather than a throw — this function is on the
 * toast display path, where throwing would convert a degraded
 * condition into a broken turn, and `replace_realm` is the only class that
 * promises no self-recovery it cannot deliver.
 */
export function embeddingRecoveryClass(
  reason: EmbeddingUnavailableReason,
): EmbeddingRecoveryClass {
  switch (reason) {
    case 'terminal_device_loss': return 'replace_realm';
    case 'ownership_stall': return 'may_self_clear';
    case 'broker_unavailable': return 'broker_may_recover';
    case 'broker_composition_refused': return 'replace_realm';
    case 'broker_cannot_start': return 'operator_change';
    default: {
      const exhaustive: never = reason;
      void exhaustive;
      return 'replace_realm';
    }
  }
}

/** The realm-local availability condition (§6.12), as read by consumers. */
export type EmbeddingAvailabilityCondition =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason: EmbeddingUnavailableReason;
      readonly enteredAtMs: number;
      readonly episodeEpoch: number;
      /**
       * The episode key `clearUnavailable` matches on. Present for every
       * non-terminal reason — `ownership_stall`, CP-063 B3's
       * `broker_unavailable`, `broker_composition_refused` and CP-stm-092's
       * `broker_cannot_start` — and `null` for
       * `terminal_device_loss`, which is absorbing and is never cleared.
       */
      readonly token: number | null;
      /** The second coordinate of the episode key above. Same presence rule. */
      readonly generation: number | null;
    };

/**
 * §6.13 search-result degradation metadata.
 *
 * A LOCAL-HEALTH annotation, not per-call forensics: it asserts exactly that
 * the current model-owning realm cannot perform semantic computation. It does
 * NOT assert that this particular invocation would otherwise have run a vector
 * query, and no consumer may read it that way.
 *
 * `scope` is a closed single value: this describes the caller's provider health,
 * not each project's search outcome (reported separately in sources).
 * Carries no time value of any kind (§6.13).
 */
export interface SemanticUnavailableInfo {
  readonly gpu?: { state: 'recovering' | 'needs_attention' };
  readonly startup_detail?: EmbeddingStartupDetail;
  readonly setup_action?: string;
  reason: EmbeddingUnavailableReason;
  scope: 'local_project';
}

export interface SearchNotSearched {
  given: string;
  project_id?: string;
  project?: string;
  /** file_indexing_off (release item M): file_search only, this project's file_include_patterns is empty. */
  reason: 'unresolved' | 'unavailable' | 'error' | 'no_federation' | 'file_indexing_off' | 'search_reader';
  detail?: string;
}

/** CP-stm-106: table refusals are not realm outages or failed search lists. No clocks or payloads. */
export type MeaningSkipReason = import('./embedding/vector-space.js').MeaningSkipReason;
export type QueryEmbeddingMissDetail = QueryEmbeddingMiss;
export interface MeaningSkipped {
  reason: MeaningSkipReason;
  scope?: 'entries' | 'files' | 'sessions';
  partial?: true;
  detail?: QueryEmbeddingMissDetail;
}

export interface SearchIgnored {
  given: string;
  reason: 'cross_project_false' | 'project_ids_given';
}

/** CP-stm-083: scope and list outcomes, not result completeness or an absence check. */
export interface SearchSources<K extends string, L extends string> {
  mode: 'named' | 'all' | 'local';
  searched: Array<{ project: string; project_id: string; search: K; failed?: L[]; root?: string;
    meaning?: { status: 'skipped' | 'partial'; reason: MeaningSkipReason } }>;
  not_searched?: SearchNotSearched[];
  ignored?: SearchIgnored[];
}
export type StateSearchSources = SearchSources<'hybrid' | 'keyword' | 'metadata', 'keyword' | 'meaning' | 'importance' | 'trigger'>;
export type FileSearchSources = SearchSources<'hybrid' | 'keyword', 'keyword' | 'meaning'>;

export interface SpaceMetadataUnavailable {
  project_id: string;
  reason: MeaningSkipReason | 'unavailable' | 'error';
}
/** sams_search output; every project's query-mode rows support scoring breakdowns. */
export interface SearchOutput {
  /** The request used the legacy regime because this home's role/qualification could not be read. */
  space_metadata_unavailable?: readonly SpaceMetadataUnavailable[];
  meaning_skipped?: MeaningSkipped;
  sources?: StateSearchSources;
  results: SearchResult[];
  total_matches: number;
  /**
   * CP-062 §6.13 — present only while the local realm's semantic capability is
   * unavailable. Optional, so every existing construction site stays valid.
   */
  semantic_unavailable?: SemanticUnavailableInfo;
}

/** Closed Markdown migration provenance contract for sams_write (§4.1, CP-065). */
export interface MigrationSource {
  file_path: string;
  heading_path: string[];
  line_range: [number, number];
  migrated_at: string;
  migration_run_id: string;
}

/** One source-file assertion in the closed CP-066 migration manifest. */
export interface MigrationManifestSourceFileV1 {
  file_path: string;
  sha256: string;
  expected_segments: number;
}

/**
 * Insert-once declaration of the complete approved Markdown source universe
 * for one initial migration run (CP-066). This is an internal runtime
 * contract carried through sams_sql; it is not a new public SqlInput field.
 */
export interface MigrationManifestV1 {
  version: 1;
  migration_run_id: string;
  started_at: string;
  source_kind: 'markdown_state_files';
  segmentation_contract: 'state-migration-h1-h3-v1';
  source_files: MigrationManifestSourceFileV1[];
}

/** sams_write input (§4.1) */
export interface WriteInput {
  type: EntryType;
  content: string;
  compact_summary?: string;
  title?: string;
  section?: string;
  tags?: string[];
  triggers?: string[];
  confidence?: number;
  confidence_source?: ConfidenceSource;
  injection_priority?: InjectionPriority;
  subject_type?: SubjectType;
  subject_id?: string;
  epistemic_status?: EpistemicStatus;
  valid_at?: string;
  preserve_until?: string;
  foundational?: boolean;
  skip_audn?: boolean;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  /** Optional Markdown source coordinates; validated by the shared strict parser. */
  migration_source?: MigrationSource;
  /** Target project ID for cross-project writes (§8.5, CP-017) */
  target_project?: string;
  /**
   * Optional. When set, records a state_lineage edge from this new entry
   * (synthesized) back to the named source entry — the lineage-preserving
   * Defragmentation-Split workflow (§7.6.2). Accepts name- or UUID-prefixed
   * entry IDs. Intra-project only.
   */
  source_entry_id?: string;
  /** CP-stm-128: the entry's links, its whole set (§3.1). Validated in core, whatever a host's schema says. */
  links?: LinkInputItem[];
}

/** CP-stm-128: one link as a caller gives it; core validates every field and names any it does not define. */
export interface LinkInputItem {
  rel?: string; entry?: string; file?: string; citation?: string;
  at?: string; quote?: string; checked?: string; note?: string;
  [field: string]: unknown;
}
/** CP-stm-128: a `links_change.remove` item: one target, optionally narrowed by `rel`, `at` or `quote`. */
export interface LinkRemoveItem {
  entry?: string; file?: string; citation?: string; rel?: string; at?: string; quote?: string;
  [field: string]: unknown;
}
/** CP-stm-128: links to add and remove, saying nothing about the others. */
export interface LinksChange {
  add?: LinkInputItem[];
  remove?: LinkRemoveItem[];
  [field: string]: unknown;
}
/** CP-stm-128: the two link arguments of the revision tools; never both. */
export interface LinkArguments {
  links?: LinkInputItem[];
  links_change?: LinksChange;
}

/** CP-stm-106: only a saved entry without a stored vector carries this note. */
export interface WriteEmbeddingNote {
  status: 'pending';
  reason: 'gpu_recovering' | 'gpu_needs_attention' | 'space_mismatch' | 'model_files_differ'
    | 'mode_conflict' | 'binding_not_admitted' | 'query_embedding_missed' | 'invalid_vector' | 'vector_write_failed' | 'embedding_unavailable';
  note: string;
  detail?: 'unknown_binding' | 'binding_not_admitted' | 'invalid_vector' | 'vector_write_failed'
    | QueryEmbeddingMiss;
}
export interface WriteDuplicateCheckNote {
  route: 'hash_and_words';
  note: 'exact text and shared words only; a reworded duplicate would not be caught';
}
/** The document production call's actual miss, only when AUDN needed meaning. */
export interface WriteMeaningSkipped {
  reason: 'query_embedding_missed';
  detail: QueryEmbeddingMiss;
}
export interface WriteEmbeddingNotes {
  embedding?: WriteEmbeddingNote;
  duplicate_check?: WriteDuplicateCheckNote;
  meaning_skipped?: WriteMeaningSkipped;
  semantic_unavailable?: SemanticUnavailableInfo;
}

/** sams_write output (§4.1) */
export interface WriteOutput extends WriteEmbeddingNotes {
  entry_id: string;
  action: 'CREATE' | 'REINFORCE' | 'MERGE_SUGGESTED';
  similar_entry: SimilarEntry | null;
  /** Present only when action='CREATE'. Indicates whether agent summary is needed (CP-026). */
  compact_summary_status?: CompactSummaryStatus;
  warnings?: string[];
  similar_entries?: SimilarEntrySuggestion[];
  /** CP-stm-128: present only when there is something to report about links (§3.3). */
  links?: LinksResult;
}

export type CompactSummaryStatus = 'content_passthrough' | 'agent_generated' | 'pending';
export interface SimilarEntrySuggestion extends SimilarEntry {
  type: EntryType;
  section: string | null;
  epistemic_status: string;
  modified_at: string;
  arm: 'cosine' | 'jaccard';
  compact_summary: string | null;
}

export interface SimilarEntry {
  entry_id: string;
  title: string | null;
  similarity: number;
  version: number;
}

/** CP-stm-096: one exact edit of an entry's content, matched against the text of the version the caller read. */
export type ContentEditOp = 'replace' | 'insert_after' | 'insert_before' | 'append';
export interface ContentEdit { op: ContentEditOp; old_text?: string; new_text?: string; anchor?: string; text?: string }
/** CP-stm-096 P9: lengths are UTF-16 code units (JavaScript string length). */
export interface ContentEditReceipt { applied: number; chars_before: number; chars_after: number; line_endings_normalized?: true }

/** sams_update input (§4.1) */
export interface UpdateInput extends LinkArguments {
  entry_id: string;
  version: number;
  valid_at?: string;
  type?: EntryType;
  content?: string;
  /** CP-stm-096: edits to the stored content at `version`, instead of the complete text in `content`. */
  content_edits?: ContentEdit[];
  title?: string;
  section?: string;
  tags?: string[];
  triggers?: string[];
  subject_type?: SubjectType;
  subject_id?: string;
  epistemic_status?: EpistemicStatus;
  confidence?: number;
  confidence_source?: ConfidenceSource;
  foundational?: boolean;
  injection_priority?: InjectionPriority;
  preserve_until?: string;
  reason?: string;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  /** Target project ID for cross-project writes (§8.5, CP-017) */
  target_project?: string;
  /** Agent-generated compact summary. May be provided independently of content changes (CP-026). */
  compact_summary?: string;
}

/** sams_update output (§4.1) */
export interface UpdateOutput extends Pick<WriteEmbeddingNotes, 'embedding'> {
  entry_id: string;
  version: number;
  fields_changed: string[];
  history_id: number;
  warnings?: string[];
  /** CP-stm-128: present only when there is something to report about links (§3.3). */
  links?: LinksResult;
  /** CP-stm-096 P9: present only when content_edits changed the stored body. */
  content_edits?: ContentEditReceipt;
}

/** sams_supersede input (§4.1) */
export interface SupersedeInput extends LinkArguments {
  entry_id: string;
  /** Exactly one of new_content and content_edits is given (CP-stm-096 P3). */
  new_content?: string;
  /** CP-stm-096 P6: the old entry's version as read. Required with content_edits; optional otherwise. */
  version?: number;
  /** CP-stm-096: the successor's content, built by editing the old entry's content at `version`. */
  content_edits?: ContentEdit[];
  reason: string;
  tags?: string[];
  triggers?: string[];
  valid_at?: string;
  foundational?: boolean;
  compact_summary?: string;
  type?: EntryType;
  title?: string;
  section?: string;
  injection_priority?: InjectionPriority;
  preserve_until?: string;
  confidence?: number;
  confidence_source?: ConfidenceSource;
  epistemic_status?: EpistemicStatus;
  subject_type?: SubjectType;
  subject_id?: string;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  /** Target project ID for cross-project writes (§8.5, CP-017) */
  target_project?: string;
  /** CP-stm-090 B-D: true only when the successor answers a different topic or question; its predecessors' ratings then stop counting for it. */
  different_subject?: boolean;
}

/** sams_supersede output (§4.1) */
export interface SupersedeOutput extends Pick<WriteEmbeddingNotes, 'embedding'> {
  new_entry_id: string;
  old_entry_id: string;
  old_entry_invalidated_at: string;
  successor_metadata?: {
    title: SuccessorField<string | null>;
    section: SuccessorField<string | null>;
    tags: SuccessorField<string[] | null>;
    triggers: SuccessorField<string[] | null>;
    subject_type: SuccessorField<string | null>;
    subject_id: SuccessorField<string | null>;
    confidence: SuccessorField<number>;
    confidence_source: SuccessorField<string>;
    epistemic_status: SuccessorField<string>;
    valid_at: SuccessorField<string | null>;
    type: { value: EntryType; source: 'explicit' | 'inherited' | 'preserved' | 're-derived' };
    injection_priority: { value: InjectionPriority; source: 'explicit' | 'inherited' | 'preserved' | 're-derived' };
    foundational: { value: boolean; source: 'explicit' | 'inherited' | 'preserved' | 're-derived' };
    preserve_until: { value: string | null; source: 'explicit' | 'inherited' | 'preserved' | 're-derived' };
  };
  /** Whether the new entry needs an agent-generated summary (CP-026). */
  compact_summary_status: CompactSummaryStatus;
  /** CP-stm-090 B-D: present only when different_subject was supplied; false when it was true, so the old entry's ratings do not count for the successor. */
  subject_continues?: boolean;
  warnings?: string[];
  /** CP-stm-128: present only when there is something to report about links (§3.3). */
  links?: LinksResult;
  /** CP-stm-096 P9: present whenever content_edits built the successor. */
  content_edits?: ContentEditReceipt;
}

export interface SuccessorField<T> {
  value: T;
  source: 'explicit' | 'inherited' | 'default' | 'preserved' | 're-derived';
}

/** sams_merge input (§4.1) */
export interface MergeInput extends LinkArguments {
  content: string;
  source_entry_ids: string[];
  compact_summary?: string;
  tags?: string[];
  triggers?: string[];
  session_id?: string;
  title?: string;
  type?: EntryType;
  section?: string;
  subject_type?: SubjectType;
  subject_id?: string;
  epistemic_status?: EpistemicStatus;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  /** CP-stm-090 B-D: true only when the merged entry answers a different topic or question than its sources. */
  different_subject?: boolean;
}

/** sams_merge output (§4.1) */
export interface MergeOutput extends Pick<WriteEmbeddingNotes, 'embedding'> {
  new_entry_id: string;
  source_entries_invalidated: string[];
  merge_generation: number;
  lineage_ids: number[];
  warning?: { type: string; details: string; low_pairs?: { entry_a: string; entry_b: string; similarity: number }[] };
  /** Whether the merged entry needs an agent-generated summary (CP-026). */
  compact_summary_status: CompactSummaryStatus;
  /** CP-stm-090 B-D: present only when different_subject was supplied; false when it was true, so the sources' ratings do not count for the merged entry. */
  subject_continues?: boolean;
  warnings?: string[];
  /** CP-stm-128: present only when there is something to report about links (§3.3). */
  links?: LinksResult;
}

/** sams_get_state input (§5.1) */
export interface GetStateInput {
  entry_ids: string[];
  include_history?: boolean;
  include_lineage?: boolean;
  include_related?: boolean;
  include_scoring?: boolean;
}

/** sams_sql input (§5.1, CP-019: federation target; CP-052: maintenance mode).
 *  mode='maintenance' is the privileged maintenance sub-function folded into sams_sql (CP-052
 *  redesign): the handler raises a per-op ctx.ask (permission key 'sams_sql:maintenance', session-
 *  scoped pattern) and routes to executeMaintenanceSQL with the Class A/B/C policy.
 *  max_rows/affected_entry_ids apply only to maintenance mode. */
export interface SqlInput {
  query: string;
  project?: string;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  params?: (string | number | boolean | null | bigint)[];
  target?: 'project' | 'federation';
  mode?: 'read' | 'write' | 'maintenance';
  write_tables?: string[];
  reason?: string;
  max_rows?: number;
  affected_entry_ids?: string[];
}

/** Internal maintenance input (§5.1, CP-052). Constructed by the sams_sql handler from a
 *  mode='maintenance' SqlInput and passed to executeMaintenanceSQL. No longer a distinct tool
 *  (CP-052 redesign folds the capability into sams_sql). */
export interface MaintenanceSqlInput {
  query: string;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
  params?: (string | number | boolean | null | bigint)[];
  write_tables: string[];
  reason: string;
  max_rows?: number;
  affected_entry_ids?: string[];
}

/** sams_rate_retrieval input (§5.1) */
export interface RateRetrievalInput {
  entry_id: string;
  useful_score: number;
  retrieval_mode: RetrievalMode;
  reason?: string;
  on_behalf_of_session_id?: string;
  on_behalf_of_actor_type?: FrameworkRole;
  on_behalf_of_actor_id?: string;
}

/** sams_rate_retrieval output (§5.1). CP-stm-090 P4: no legacy counter before/after fields; nothing computes them. */
export interface RateRetrievalOutput {
  entry_id: string;
  useful_score: number;
  /** 'high_utility' ≥ 0.7, 'moderate_utility' ≥ 0.4, 'marginal_utility' ≥ 0.1, 'low_utility' below. */
  rating_zone: string;
  reason_logged: boolean;
  feedback_id: number;
}

// ─── Activation Interfaces (§6.11) ──────────────────────────

/** Result of activation check */
export interface ActivationResult {
  activated: boolean;
  entries: ActivationCandidate[];
  notification_text: string | null;
  tokens_used: number;
}

export interface ActivationCandidate {
  entry_id: string;
  title: string | null;
  type?: string;
  content?: string;
  compact_summary?: string | null;
  /** Entry's epistemic confidence (from state_entries.confidence) */
  confidence: number;
  activation_score: number;
  effective_activation: number;
  match_sources: ('trigger' | 'keyword' | 'semantic' | 'subject')[];
}

// ─── Maintenance Interfaces (§7.6) ──────────────────────────

/** Maintenance result */
export interface MaintenanceResult {
  tasks_run: string[];
  tasks_skipped: string[];
  duration_ms: number;
  budget_exceeded: boolean;
}

export type EntryAddressResult = { stored_id: string } | {
  error: 'not_found' | 'foreign_project' | 'malformed'; project?: string;
};
export interface StateReplacementInfo {
  superseded_by: string | null;
  superseded_via: 'supersede' | 'merge' | null;
  current_successor: string | null;
}
/** Optional host projection; omitted by v1. No legacy liveness fields are implied. */
export interface StatusHostView {
  searchReader?: () => import('./host/v2/search-reader.js').SearchReaderStatus;
  sessionPipeline: { host: 'v2'; indexing: 'inactive' | 'active'; observation: string };
  sessionIndexing: { active: boolean; existing_indexes: 'read-only' | 'writable'; observation: string };
  sessionReconciliation?: (db: import('bun:sqlite').Database) => unknown;
  configuration: { mode: 'read-only'; observation: string;
    sources: Array<{ layer: string; path: string; state: string; missing_keys?: string[] }>;
    ignored_keys?: string[]; ignored?: string };
}
export interface StatusInput {
  projects?: string[];
  /** CP-stm-104: with a value (1-42), sams_status returns the Search Console for that many days instead. */
  console_days?: number;
}
/** A recorded session-index run summary as `sams_status` projects it (CP-stm-086). */
export type SessionIndexRunHealth = 'unknown' | {
  trigger: 'startup' | 'maintenance' | 'on_demand' | 'unknown'; steps: 'full' | 'cleanup_only' | 'pending_only' | 'unknown';
  /** Normalized UTC timestamp, or the literal 'unknown'. */
  finished_at: string; outcome: 'complete' | 'error' | 'deferred_busy';
  drain: { ran: true; write_failed: boolean; claims_stranded: number }
    | { ran: false; write_failed: 'not run'; claims_stranded: 'not run' };
  /** Normal partial-run scope, not an anomaly or a reconstruction of an earlier full run. */
  observation?: string;
};
/** CP-stm-094 E: the session-history scope reported by sams_status (counts only, no store addresses). */
export type SessionScopeStatus =
  | { catalog: 'missing' | 'incompatible' }
  | { catalog: 'unknown'; error: string }
  | {
    catalog: 'present';
    own_sessions: number;
    withheld_sessions: number;
    source_absent_legacy_sessions: number;
    unclassified_sessions: number;
    progress: Record<string, unknown> | 'no record' | 'unknown';
  };

export interface ProjectStatusReport {
  identity: { name: string; uuid: string | null; path: string; registry_match: unknown };
  state_entries: { by_embedding_status: Record<string, number>;
    /** CP-stm-108: 'not_applicable' once nomic's state family is purged; `embedding_status_of` names the family these
     * nomic statuses describe when it is not the active one. */
    complete_without_vector: number | 'unknown' | 'not_applicable'; embedding_status_of?: string; vector_error?: string;
    session_numbers_ahead: number | 'unknown'; session_numbers_error?: string };
  maintenance: Record<string, unknown> | 'no record';
  session_index: {
    indexing?: StatusHostView['sessionIndexing'];
    session_embedding_cursor: string | null; by_embedding_status: Record<string, number>;
    /** The legacy counts do not describe active embedding progress when sessions are off nomic. */
    embedding_status_of?: string;
    /** Recorded health of the last run of any kind, not a claim about a run currently in progress. */
    last_run: SessionIndexRunHealth;
    /**
     * CP-stm-086 B3: the last FULL run's own health (`project_meta.session_index_last_full_run`,
     * written only by full runs), so a later cleanup-only run cannot hide its failure.
     */
    last_full_run: SessionIndexRunHealth;
    /** CP-stm-094 E: own/withheld/source-absent/unclassified session counts and classification progress. */
    scope?: SessionScopeStatus;
  };
  /**
   * CP-stm-086 B1: the last time startup re-created (or deferred) the regenerable index tables
   * after a restore, from `project_meta.index_tables_recreated`: an event record, not proof the
   * rebuild finished. `session_rebuild` is `in_progress` until a full run completes after it.
   */
  index_tables_recreated: 'none' | 'unknown' | {
    at: string; created: string[]; deferred: string[]; session_index_reset: boolean;
    session_rebuild: 'in_progress' | 'completed' | 'not_reset';
  };
  notifications: Record<string, unknown>;
  curation: CurationReport;
  /**
   * CP-stm-092 P7 adds `source` (whose fact this is), `detail` (this provider's start-refusal
   * cause) and `detail_unknown` (a realm `broker_cannot_start` entered by another provider, whose
   * cause this provider cannot know). All three are additive.
   */
  embedding_service?: 'unknown' | {
    available: boolean; reason?: string; since?: string;
    explanation?: string; model_id?: string; dimensions?: number; missing_artifacts?: readonly string[];
    source?: 'this_provider' | 'realm'; detail?: string; detail_unknown?: string;
    startup_detail?: EmbeddingStartupDetail; setup_action?: string;
    /** CP-stm-106: computer policy and observed service are different facts. */
    mode?: EmbeddingMode; mode_source?: string; mode_anomaly?: string; mode_conflict?: true;
    gpu?: Record<string, unknown>;
    /** CP-stm-108 C17: one line per embedding model in play, once a second model is (2.14). */
    models?: string[];
    /** CP-stm-121: immutable running default, latest check and next-start qualification (Linux only). */
    default_selection?: string;
    /** CP-stm-097 B §5.10: the model folder, the option this activation's selection needs with its files' states, and
     * the newest setup job; metadata only, local reports on the v2 host. */
    model_setup?: import('./embedding/setup/status.js').ModelSetupStatus | { readonly error: string };
  };
  /** CP-stm-106: project data, compared with this process's actually observed space, if any. */
  vector_provenance?: Record<string, unknown>;
  configuration?: StatusHostView['configuration'];
  search_reader?: ReturnType<NonNullable<StatusHostView['searchReader']>>;
  session_pipeline?: unknown;
  /**
   * CP-stm-094 A (local project only): the selected federation (`selected`, `disabled`,
   * `unconfigured` or `unavailable`) and this project's registration binding/refresh facts, or
   * 'unknown' when no live record was supplied. Bounded descriptors only, never handles.
   */
  federation?: 'unknown' | Record<string, unknown>;
  /** CP-stm-087: observed search ranking, word-match index and search/fetch observation state (unknown is not zero). */
  search?: Record<string, unknown>;
  anomalies: string[];
}

export type CandidateClassReport<T> = { count: number; items: T[] } | { error: string };
export interface CurationEntry { entry_id: string; title: string | null; estimated_tokens: number | null }
export interface CurationReport {
  awaiting_summary: CandidateClassReport<CurationEntry>;
  oversized: CandidateClassReport<CurationEntry>;
  long_by_design: number | { error: string };
  identical_content: CandidateClassReport<{ content_hash: string; member_count: number; entry_ids: string[] }>;
  fragment_cluster: CandidateClassReport<{ subject_type: string; subject_id: string | null; member_count: number; avg_tokens: number; entry_ids: string[] }>;
  high_merge_generation: CandidateClassReport<{ entry_id: string; title: string | null; merge_generation: number }>;
  /** CP-stm-102 C-7: entries session start would list as rated useful only through carried ratings, with no recorded renewal. */
  carried_unrenewed?: ({ count: number; items: Array<{ entry_id: string; title: string | null; carried_rating_at: string }>; mentions_unobserved?: true }) | { error: string };
  /** CP-stm-088 r3 D1: session-start fit, from the project's start_fit record and its latest assessment entry. */
  start_fit?: StartFitStatusReport;
  /**
   * CP-stm-118 §2.3: current all-reach or untagged standing limits above LONG_LIMIT_TOKENS (tidy candidates, not
   * decomposition candidates; LONG_BY_DESIGN still counts those above 2,000), the count of limits with no single reach
   * tag, and the count tagged scoped with no trigger phrase (shown in full).
   */
  long_limits: CandidateClassReport<CurationEntry>;
  untagged_limits: number | { error: string };
  scoped_without_triggers: number | { error: string };
  /** CP-stm-119 C3: the items the state-manager Maintenance notice lists, and its switch. */
  maintenance: MaintenanceCurationReport;
}

/** CP-stm-119 C3: one notice kind — every eligible item counted, the first ten IDs in stable order (display form). */
export type MaintenanceKindReport = { count: number; ids: string[] } | { error: string };
/**
 * CP-stm-119 C3: open to-dos unchanged for 30 days or more; standing limits without a reach tag or scoped without
 * triggers; `notice` is the resolved `maintenance_notice` switch for the own project, 'unknown' for a foreign one.
 */
export interface MaintenanceCurationReport { todos: MaintenanceKindReport; limits: MaintenanceKindReport; notice: boolean | 'unknown' }

/**
 * CP-stm-088 r3 D1: a project's sampled session-start fit and the assessments of it. Sizes are rendered tokens.
 * 'no record': no recording start yet (an older build, or no plugin start with a known roster); unreadable and error
 * are unknown, not a fit.
 */
export type StartFitStatusReport = 'no record' | { unreadable: string } | { error: string } | {
  pattern_holds: boolean;
  /** The pattern holds and no current assessment covers the latest sample's condition: the notice is due. */
  notice_due: boolean;
  /** Misfit days among the kept days at the latest day's allowance. */
  misfit_days: number;
  observed_days: number;
  /** The latest sample's condition tag, e.g. `startfit-a25000-b4-c11-p12-h25990` (held size last, CP-stm-117 C4). */
  condition: string | null;
  latest: {
    day: string; at: string; session: string; notice_key: string | null;
    allowance: number; held_tokens: number; full_fit_tokens: number; over_share: number;
    shortened: Record<'backbone' | 'collaborators' | 'pins', number>;
    entries: Record<'backbone' | 'collaborators' | 'pins', number>;
    ids: string[]; ids_total: number;
  } | null;
  /** Kept observed days, newest first. */
  days: Array<{ day: string; allowance: number; shortened: Record<'backbone' | 'collaborators' | 'pins', number> }>;
  /** Current assessment entries, newest first, with the condition tags they carry. */
  assessments: Array<{ entry_id: string; created_at: string; conditions: string[] }>;
  /** More current assessment entries exist than the twenty shown (coverage still reads one more). */
  assessments_clipped: boolean;
  /** The current assessment covering the latest condition (whether or not the pattern holds), or null. */
  covered_by: string | null;
};

// ─── Federation Interfaces (§3.10, §8) ──────────────────────

/** Project registration in federation DB */
export interface ProjectRegistration {
  id: string;
  name: string;
  path: string;
  db_relative: string;
  git_remote: string | null;
  schema_version: number;
  entry_count: number;
  last_accessed: string | null;
  active: boolean;
  /** CP-stm-094 D: first observed unavailability in the current absence episode (UTC), or null. */
  missing_since: string | null;
}

// ─── Schema Status ──────────────────────────────────────────

/** Result of schema verification */
export interface SchemaStatus {
  tables_present: string[];
  tables_missing: string[];
  fts_tables_present: string[];
  vec_tables_present: string[];
  triggers_present: string[];
  views_present: string[];
  indexes_present: string[];
  is_complete: boolean;
}

/** Result of migration */
export interface MigrationResult {
  applied: number[];
  current_version: number;
  success: boolean;
  error?: string;
}

// ─── Session Access Layer Types (§5.8) ──────────────────────

/** Input for session_list tool */
export interface SessionListParams {
  limit?: number;
  from_date?: string;
  to_date?: string;
  /** Project filter: name, path, UUID, or 'all'. Defaults to current project. (CP-037) */
  project?: string;
  /** Filter by session origin. 'all' (or omit) = no filter. (CP-037) */
  origin?: 'all' | 'direct' | 'delegated';
}

/** Single result from session_list */
export interface SessionListResult {
  session_id: string;
  title: string;
  message_count: number;
  /** Native listing counts stored row types, not the public transcript. */
  message_count_basis?: string;
  first_date: string;
  last_date: string;
  agents: string[];
  /** SAMS project name for this session (CP-037) */
  project_name: string;
  /** Session origin: direct (top-level) or delegated (via Task tool) (CP-037) */
  origin: 'direct' | 'delegated';
  /** Parent session ID when delegated (CP-037) */
  parent_id?: string;
}

/** Input for session_read tool */
export interface SessionReadParams {
  session_id: string;
  limit?: number;
  offset?: number;
  /** When true, omit messages whose returned content has no text after applicable
   *  filtering (e.g., tool-only or synthetic-only messages).
   *  session_read always returns only text content — tool-call/tool-result payloads
   *  are never included. Mixed text+tool messages include only their text parts. */
  exclude_textless_messages?: boolean;
  /** Restrict the source-message window to one stored role. Omit for both.
   *  Offset counts role-matched source rows before part filtering. Any filtered
   *  result-array position must not be treated as session_search `message_index`. */
  role?: 'user' | 'assistant';
  /** When true, omit non-empty text parts whose stored `synthetic` value is exactly
   *  true. Part-level: mixed messages retain their non-synthetic text. Combine with
   *  role:'user' and exclude_textless_messages for non-synthetic user-role text. */
  exclude_synthetic?: boolean;
}

/** Single message from session_read */
export interface SessionMessage {
  message_id: string;
  role: 'user' | 'assistant';
  timestamp: string;
  content: string;
  agent?: string;
  /** Model ID from the stored role's canonical path: user `model.modelID`,
   *  assistant top-level `modelID`. */
  model?: string;
  /** True when the message carried at least one non-empty text part whose stored
   *  `synthetic` value was exactly true. Emitted only when exclude_synthetic is true. */
  has_synthetic?: boolean;
}

/** Input for session_search tool */
export interface SessionSearchParams {
  query: string;
  session_id?: string;
  limit?: number;
  /** Project filter: name, path, UUID, or 'all'. Defaults to current project. (CP-037) */
  project?: string;
  /** CP-stm-099 Part D: list position of the page's first result (0-based; default 0). */
  offset?: number;
}

/** Single result from session_search */
export interface SessionSearchResult {
  session_id: string;
  /** 0-based chronological position of the message within the session.
   *  Maps to session_read offset only for an unfiltered read. Any read that changes
   *  the returned result set can omit or renumber result-array positions; do not treat
   *  those positions as message_index.
   *  NOT an OpenCode message UUID. */
  message_index: number;
  role: string;
  /** CP-stm-099 Part D: the passage of the matched chunk that shows the query's words (marks `… ` / ` …` where it is cut),
   *  or, when neither retained chunk shows one, the chunk's stored preview. */
  content_excerpt: string;
  /** CP-stm-099 Part D: the section label (heading) of the passage in content_excerpt, when it has one. */
  excerpt_heading?: string;
  score: number;
  match_type: 'keyword' | 'semantic' | 'both';
  /** Project name for cross-project disambiguation (CP-037) */
  project_name?: string;
}

/** Input for session_info tool */
export interface SessionInfoParams {
  session_id: string;
}

/** Result from session_info */
export interface SessionInfoResult {
  session_id: string;
  title: string;
  message_count: number;
  date_range: { first: string; last: string };
  agents_used: string[];
  has_todos: boolean;
  /** SAMS project name (CP-037) */
  project_name: string;
  /** Filesystem path of the project (CP-037) */
  project_path: string;
  /** SAMS-owned project UUID (CP-037) */
  sams_project_uuid: string;
  /** OpenCode internal project ID (CP-037) */
  opencode_project_id: string;
  /** Session origin: direct (top-level) or delegated (via Task tool) (CP-037) */
  origin: 'direct' | 'delegated';
  /** Parent session ID when delegated (CP-037) */
  parent_id?: string;
}

/** Result of resolving a project filter parameter for session tools (CP-037 C-15) */
export type ResolvedProject =
  | { scope: 'current' | 'single'; projectPath: string; samsDbPath: string; samsProjectUuid: string; opencodeProjectId: string | null; projectName: string }
  | { scope: 'all' }
  | { error: string };

/** Row shape from session_message_embeddings table */
export interface SessionEmbeddingRow {
  id: number;
  session_id: string;
  message_index: number;
  chunk_index: number;
  role: 'user' | 'assistant';
  content_hash: string;
  content_preview: string | null;
  embedding_status: 'pending' | 'in_progress' | 'complete' | 'failed' | 'skipped';
  created_at: string;
}

// ─── File Ingestion Types (§3.22, §5.9) ──────────────────────

/** Parser type for file chunking (§3.22 extension→parser mapping) */
export type ParserType = 'markdown' | 'typescript' | 'python' | 'plaintext';

export const PARSER_TYPES: readonly ParserType[] = [
  'markdown', 'typescript', 'python', 'plaintext',
] as const;

/** File category — fixed by DDL CHECK constraint (§3.22, Decision 70) */
export type FileCategory = 'project_file' | 'todo_registry' | 'roadmap' | 'spec' | 'config';

export const FILE_CATEGORIES: readonly FileCategory[] = [
  'project_file', 'todo_registry', 'roadmap', 'spec', 'config',
] as const;

/** Write authority for agent edit jurisdiction (§3.22) */
export type WriteAuthority = 'user_authored' | 'project' | 'sams_export';

export const WRITE_AUTHORITIES: readonly WriteAuthority[] = [
  'user_authored', 'project', 'sams_export',
] as const;

/** File manifest indexing status (§3.22) */
export type IndexStatus = 'pending' | 'indexed' | 'dirty' | 'error';

export const INDEX_STATUSES: readonly IndexStatus[] = [
  'pending', 'indexed', 'dirty', 'error',
] as const;

/** File chunk embedding status — aligned with session_message_embeddings convention.
 *  4 values for project files: 'in_progress' added by CP-025 for row claiming. */
export type FileEmbeddingStatus = 'pending' | 'in_progress' | 'complete' | 'failed';

/** File manifest entry — one row per tracked file (§3.22) */
export interface FileManifestEntry {
  id: number;
  file_path: string;
  file_hash: string;
  file_mtime: number;       // REAL — seconds since epoch
  file_size: number;
  parser_type: ParserType;
  file_category: FileCategory;
  write_authority: WriteAuthority;
  index_status: IndexStatus;
  chunk_count: number;
  last_indexed_at: string | null;
  error_message: string | null;
}

/** A parsed section before chunking — output from parseSections() */
export interface FileSection {
  sectionKey: string;        // Tagged key kind:SHA-256(full label):occurrence (CP-stm-111 3.1); hand-built legacy fixtures may hold a literal
  sectionHeading: string;    // Bounded label: at most 512 UTF-16 units, surrogate-safe
  content: string;           // Exact slice [sourceStartUtf16, sourceEndUtf16) of the decoded source text
  lineStart: number;
  lineEnd: number;
  /** Half-open interval into the decoded text, in UTF-16 units. Parser output always carries it; hand-built legacy fixtures may omit it. */
  sourceStartUtf16?: number;
  sourceEndUtf16?: number;
  /** Length in UTF-16 units of the full label before bounding, and whether sectionHeading is a truncation of it. */
  labelFullLength?: number;
  labelTruncated?: boolean;
}

/** A file chunk — one row in project_files (§3.22) */
export interface FileChunk {
  id: number;
  file_id: number;
  section_key: string;
  section_hash: string;
  chunk_index: number;
  chunk_content: string;
  line_start: number | null;
  line_end: number | null;
  section_heading: string | null;
  embedding_status: FileEmbeddingStatus;
  last_indexed_at: string;
}

/**
 * CP-stm-111 §6.1: why a returned file_search row may differ from the file as it is now. A row carries `index_state`
 * only when one applies; the file-search read path decides which, this type only names the closed set.
 */
export type FileSearchIndexState = 'source_changed' | 'source_error' | 'source_unverified';

export const FILE_SEARCH_INDEX_STATES: readonly FileSearchIndexState[] = [
  'source_changed', 'source_error', 'source_unverified',
] as const;

/** file_search result item (§5.9) */
export interface FileSearchResult {
  project_id: string;
  file_path: string;
  section_heading: string | null;
  line_start: number | null;
  line_end: number | null;
  /**
   * CP-stm-111 §3.3: the half-open interval [start, end) of chunk_content in the decoded source text, in UTF-16 units.
   * Both set on a rebuilt-layout row, both null on a legacy row; optional so constructions that predate them stay valid.
   * Several chunks on one long line share a line range and differ here.
   */
  source_start_utf16?: number | null;
  source_end_utf16?: number | null;
  chunk_content: string;
  file_category: FileCategory;
  write_authority: WriteAuthority;
  score: number;
  match_type: 'keyword' | 'semantic' | 'hybrid';
  /** CP-stm-111 §6.1: present only when the partition this row came from may no longer match the file on disk. */
  index_state?: FileSearchIndexState;
  /** CP-stm-111 §3.1: present (true) only when the file's bytes were not valid UTF-8 and were indexed with replacement characters. */
  decode_lossy?: true;
  /** CP-stm-111 §6.1: present (true) only on a row from the legacy layout: scope rules not applied, line range approximate, meaning may cover only a long chunk's first 2,048 units. */
  legacy_layout?: true;
}

/** CP-stm-111 §5.2/§6.1: the phase of the file index a file_search ran against; `legacy_layout` is an index not yet rebuilt. */
export type FileIndexPhase = 'pending' | 'reconciling' | 'ready' | 'error' | 'legacy_layout';

/**
 * CP-stm-111 §6.1: the `file_index` member of a file_search output, how complete the file index was when the search
 * ran. The file-search read path fills it and owns its shape, so it may add members; the presenters relay it unchanged.
 */
export interface FileIndexQualification {
  phase: FileIndexPhase;
  /** True when the index is on the legacy layout; its rows carry `legacy_layout` too. */
  legacy_layout?: true;
  /** True when selected files are not all covered yet. */
  incomplete_source?: true;
  /** Selected files with a recorded source exception; null when not known. */
  exception_files: number | null;
  /** Folders that could not be enumerated: files under them are neither indexed nor known to be absent. */
  unresolved_scopes: number;
  /** The producer's own text about this qualification. */
  note?: string;
  /** Members the producer adds later. */
  [member: string]: unknown;
}

/** file_search output (§5.9) */
export interface FileSearchOutput {
  meaning_skipped?: MeaningSkipped;
  sources?: FileSearchSources;
  /** CP-stm-111 §6.1: how complete the file index was for this search (legacy layout, rebuild phase, uncovered files). */
  file_index?: FileIndexQualification;
  results: FileSearchResult[];
  total_matches: number;
  truncated: boolean;
  /**
   * CP-062 §6.13 — present only while the local realm's semantic capability is
   * unavailable. Optional, so every existing construction site stays valid.
   */
  semantic_unavailable?: SemanticUnavailableInfo;
}

/** file_search input parameters (§5.9) */
export interface FileSearchParams {
  query: string;
  file_path_pattern?: string;
  file_category?: FileCategory;
  section_heading?: string;
  max_results?: number;
  cross_project?: boolean;
  /** Search exactly these names/UUIDs; home only if named. Empty means home only. */
  project_ids?: string[];
  /** Search the group's active members when project_ids is not given. */
  project_group?: string;
}

/** Dirty file entry for debounce queue (in-memory) */
export interface DirtyFileEntry {
  filePath: string;
  lastChangeAt: number;     // Date.now()
  timerHandle: ReturnType<typeof setTimeout> | null;
}

/** FileChunker interface — implemented per parser type */
export interface FileChunker {
  parserType: ParserType;
  /** Parse decoded file text into exact, adjacent source sections; filename (optional) supplies the basename label fallback */
  parseSections(content: string, filename?: string): FileSection[];
  /** Split a section into exact, adjacent pieces of at most 2,048 UTF-16 units (the embedding input bound) */
  chunkSection(section: FileSection): Array<{
    chunkContent: string;
    lineStart: number;
    lineEnd: number;
    chunkIndex: number;
    /** Absolute half-open interval into the decoded text; present when the section carries sourceStartUtf16. */
    sourceStartUtf16?: number;
    sourceEndUtf16?: number;
  }>;
}
