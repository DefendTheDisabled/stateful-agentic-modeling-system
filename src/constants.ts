/**
 * SAMS Tunable Parameters — All defaults from Appendix B of SPEC-SAMS
 * Grouped by module. Each constant includes JSDoc referencing the spec section.
 */

// ─── Tool Access Model (§2.5, CP-039) ────────────────────────

/** Tools restricted to state-manager agent role (§2.5).
 *  The config hook injects top-level permission denials for these tools,
 *  then adds allow overrides for state-manager agent(s). */
/** Release item M (K-03 a): the rule file SAMS writes inside the `.state/` folder it owns, never the user's .gitignore. */
export const STATE_DIR_GITIGNORE = '# Created by SAMS. This folder holds SAMS\'s database and backups; keep all of it out of Git.\n*\n';
/** Design audit SAMS-08: the same rule file in a workspace's `.sams/` folder, which SAMS names and creates. */
export const FEDERATION_DIR_GITIGNORE = '# Created by SAMS. This folder holds SAMS\'s cross-project registry and its backups; keep all of it out of Git.\n*\n';

export const SAMS_WRITE_TOOLS = [
  'sams_write',
  'sams_update',
  'sams_supersede',
  'sams_merge',
  'sams_sql',
  'sams_rate_retrieval',
  'sams_finding',
  // CP-stm-109 C2: the read-only citer lookup, state-manager's alone like sams_finding (cascade review is its duty).
  'sams_citers',
  // CP-stm-126 C3: assessment rows (session_agents), with the served model; ordinary sams_sql writes no longer reach the table.
  'sams_assessment',
  // Release item M (K-11): fresh adoption (not_started → adopted) for a project with no earlier state.
  'sams_adopt',
] as const;

/** Permission key for the sams_sql maintenance sub-mode (§5.1, CP-052 redesign, DD-2b; CP-stm-098).
 *  NOT a tool — maintenance is folded into sams_sql (mode='maintenance'). The handler raises
 *  ctx.ask under this key. SAMS sets no rule for it (CP-stm-098; CP-052 forced 'ask'), so the user's
 *  permission rules and the host default decide: OpenCode v1's default lets maintenance run without a
 *  prompt; a user 'ask' restores per-op approval; a user 'deny' disables maintenance. sams_sql
 *  itself stays 'allow' for ordinary writes. The colon form ('sams_sql:maintenance') reads as a sub-function of
 *  sams_sql and is a plain literal in OpenCode's Wildcard matcher (':' is neither escaped nor a regex
 *  metacharacter), so it matches cleanly and stays distinct from the 'sams_sql' tool key.
 *
 *  This is the permission KEY only. The handler builds a SESSION-SCOPED ctx.ask PATTERN —
 *  `sams_sql:maintenance:${ctx.sessionID}` (DD-2b) — for both `patterns` and `always`, so when the
 *  user's rules make it prompt, a TUI "Always allow" grant is scoped to the calling state-manager
 *  session: subsequent maintenance ops in that session are auto-allowed, while any other session
 *  re-prompts (fixes field-test Finding F). A
 *  fixed pattern equal to this key would be project/process-scoped, not session-scoped. */
export const SAMS_SQL_MAINTENANCE_PERMISSION = 'sams_sql:maintenance';
/** CP-stm-097 B: OpenCode's permission check for a model install; no default rule is shipped (D17). */
export const SAMS_MODEL_INSTALL_PERMISSION = 'sams_model_install';

/** Class-B state_entries columns allowed through sams_sql maintenance mode (§5.1, CP-052). */
export const STATE_ENTRIES_MAINTENANCE_SAFE_COLUMNS = new Set([
  'director_session_id',
  'actor_type',
  'actor_id',
  'valid_at',
  'invalid_at',
  'expired_at',
  'epistemic_status',
  'confidence',
  'confidence_source',
  'injection_priority',
  'foundational',
  'subject_type',
  'subject_id',
  'preserve_until',
  'storage_strength',
  'retrieval_strength',
  'access_count',
  'access_utility_sum',
  'times_derived',
  'twu',
  'twem',
  'last_twu_session_index',
  'last_accessed_at',
  'last_useful_accessed_at',
  'avg_access_spacing_days',
  'avg_useful_spacing_days',
  'negative_feedback_count',
  'created_session_index',
  'last_useful_accessed_session_index',
  'avg_session_gap',
] as const);

/** Tables sams_sql maintenance mode must never raw-edit (§5.1 Class C, CP-052). */
export const MAINTENANCE_HARD_FLOOR_TABLES = new Set([
  'write_audit_log',
  'tool_write_log',
  'schema_migrations',
  'state_history',
  'state_entries_fts',
  'state_entries_fts_vocab',
  'session_content_fts',
  'project_files_fts',
  'vec_state_entries',
  'vec_state_nodes',
  'vec_project_files',
  'vec_session_messages',
] as const);

/** Hard row ceiling for sams_sql maintenance-mode ad-hoc edits (§5.1 Class B, CP-052). */
export const MAX_MAINTENANCE_ROWS = 50;

// ─── Database / Schema Parameters (Module 0+1, §3.1) ─────────

/** SQLite page size, set ONCE before first schema creation */
export const PAGE_SIZE = 8192;

/** SQLite busy timeout in milliseconds */
export const BUSY_TIMEOUT = 5000;

/** SQLite cache size (negative = KB). -64000 = 64MB */
export const CACHE_SIZE = -64000;

/** Memory-mapped I/O size in bytes (256MB) */
export const MMAP_SIZE = 268435456;

/** WAL journal size limit in bytes (64MB) */
export const JOURNAL_SIZE_LIMIT = 67108864;

/** Embedding dimensions for nomic-embed-text-v1.5 (§3.9) */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * The embedding model identity, as `NomicEmbeddingProvider.modelId` reports it.
 *
 * Declared here rather than only on the class because CP-063 Phase D's host-facing provider
 * must answer `modelId` SYNCHRONOUSLY, before — and possibly without ever — loading the
 * ORT-resident core (`write/embedding-core.ts`). Importing the class to read its field would
 * put the model owner back in the host's static graph, which is the whole thing the
 * extraction removes.
 *
 * The class deliberately keeps its own literal rather than referencing this constant: its
 * body is the code A1/B1 measured bitwise parity against, and was moved byte-for-byte.
 * `tests/static/embedding-host-purity.test.ts` asserts the two agree, so a divergence fails a
 * test instead of silently making the host advertise a model it would not load.
 */
export const EMBEDDING_MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';

/**
 * Default embedding device — auto-detect best available:
 * WebGPU → DML/CUDA by platform → CPU.
 *
 * Authoritative chain, from `getDeviceChain()`: win32 `webgpu → dml → cpu`;
 * linux `webgpu → cuda → cpu`; macOS `webgpu → cpu`. The older "CUDA → DML →
 * CPU" description was wrong on every platform — CUDA is not reachable on
 * Windows through `onnxruntime-node` at all (AUDIT FINDING SF-02).
 */
export const DEFAULT_EMBEDDING_DEVICE = 'auto' as const;

/**
 * CP-063 Phase D — whether embedding compute runs in the out-of-process broker.
 *
 * Default ON. The broker is what keeps ONNX Runtime out of the OpenCode process; leaving it
 * off by default would mean the extraction pass 1 performed bought nothing for an ordinary
 * user. `false` selects `InProcessEmbeddingProvider` — §14.2's explicit rollback mode, whose
 * vectors are bitwise identical to the pre-CP-063 provider because that class was moved
 * byte-for-byte.
 */
export const DEFAULT_EMBEDDING_BROKER_ENABLED = true;

/**
 * CP-063 Phase D — the execution provider the broker expects, and starts a supervisor for.
 *
 * **Not the same vocabulary as {@link DEFAULT_EMBEDDING_DEVICE}.** `EmbeddingDevice` has five
 * members (`auto|webgpu|cuda|dml|cpu`); the broker's `ExecutionProvider` has **two**, because
 * only `cpu/q8` and `webgpu/fp16` are tabled in `PROFILE_BINDINGS`. There is no `auto`: a
 * client must state one exact compared core up front, since §4.4 compares it against the
 * peer's. Validation therefore goes through `parseExecutionProvider`, never through a copy of
 * `mergeEmbeddingDevice` — which would silently accept values the broker cannot run.
 *
 * `webgpu` rather than `cpu` because B1/B2 established fp16 parity and automatic GPU worker
 * replacement on real hardware. CP-stm-106 keeps this device during recovery, never CPU.
 * Declared as a bare literal, exactly as the device default above is, so this file
 * acquires no import from the broker area.
 */
export const DEFAULT_EMBEDDING_BROKER_EXECUTION_PROVIDER = 'webgpu' as const;
// CP-stm-106 G1 option 3: the per-platform default (GPU-only, or CPU-only where this build has no GPU
// binding) is derived from the single capability table in embedding/mode.ts, not from a Linux constant here.

/**
 * CP-063 Phase D — how long a broker supervisor stays resident with no accepted dispatch
 * before it exits and releases the model (§4.9).
 *
 * **Why this became configuration at Rev 48, having deliberately not been one before.** The
 * argv contract was closed at six flags on a stated rule: a supervisor must never start
 * *"configured differently than the elector believed"*. While the idle window was a fixed
 * constant compiled into both sides, an idle flag carried nothing an elector could disagree
 * with, and `embedding-broker-end-to-end.test.ts` asserted its absence for exactly that
 * reason. Making the window user-configurable **inverts that argument**: a host configured for
 * one window that spawned a supervisor using another would be the precise harm the closed set
 * exists to prevent — the same shape as B1's silent CPU supervisor. The seventh flag is
 * therefore what keeps the rule true, not an exception to it.
 *
 * Declared as a bare literal, exactly as the two defaults above are, so this file acquires no
 * import from the broker area. `tests/plugin/config.test.ts` pins it equal to the broker's own
 * `SUPERVISOR_IDLE_SHUTDOWN_MS`, so the two cannot drift.
 */
export const DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS = 300_000;

/**
 * CP-063 Phase D — the accepted range for {@link DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS}.
 *
 * Both are bare literals here and **pinned by test** against the broker's derived
 * `SUPERVISOR_IDLE_SHUTDOWN_MIN_MS` / `SUPERVISOR_IDLE_SHUTDOWN_MAX_MS`, which carry the
 * derivations: the minimum is §4.9's three 5,000-ms lease attempts, below which a retirement
 * can outlive the window that justified it; the maximum is `setTimeout`'s signed-32-bit delay,
 * past which a longer window fires *immediately* instead of waiting.
 *
 * A value outside the range is clamped rather than refused — a malformed `sams.json` degrades
 * to a working configuration, it does not stop SAMS from starting — and the clamped result is
 * rounded to an integer, because it is rendered onto a command line whose parser refuses a
 * non-integer.
 */
export const EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS = 15_000;
export const EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS = 2_147_483_647;

/** Session considered inactive after this duration (§3.16, Appendix B) */
export const SESSION_INACTIVITY_THRESHOLD_HOURS = 4;

/** Retrieval event logging sampling rate — 1.0 = log all (§3.4) */
export const RETRIEVAL_LOG_SAMPLE_RATE = 1.0;

// ─── Write Path Parameters (Module 2, §4) ────────────────────

/** Entries ≤ this token threshold use content as compact_summary (passthrough) (§4.2 Step 6, CP-026) */
export const COMPACT_SUMMARY_PASSTHROUGH_TOKENS = 50;

/** Maximum characters for agent-provided compact_summary; over-length text is refused. */
export const COMPACT_SUMMARY_MAX_CHARS = 600;

/** Minimum characters for agent-provided compact_summary. Shorter summaries rejected (§4.1, CP-026) */
export const COMPACT_SUMMARY_MIN_CHARS = 10;

/** AUDN MERGE_SUGGESTED threshold — cosine similarity (§4.3) */
export const AUDN_MERGE_THRESHOLD = 0.75;

/** FTS5 fallback MERGE threshold — Jaccard similarity (§4.3) */
export const AUDN_FTS5_MERGE_THRESHOLD = 0.60;

/** Pre-merge coherence threshold — cosine similarity (§4.1) */
export const MERGE_COHERENCE_THRESHOLD = 0.70;

/** Merge-eligible timeout in days (§4.7) */
export const MERGE_ELIGIBLE_TIMEOUT_DAYS = 30;

/** Default confidence for new entries (§4.4) */
export const DEFAULT_CONFIDENCE = 0.8;

/** Circuit breaker timeout for embedDocument() in ms (§4.5) */
export const EMBEDDING_DOCUMENT_TIMEOUT_MS = 2000;

/** Circuit breaker timeout for embedQuery() in ms (§4.5) */
export const EMBEDDING_QUERY_TIMEOUT_MS = 200;

/** Default batch size for bulk embedding operations (§4.5, CP-025) */
export const EMBEDDING_BATCH_SIZE = 64;

/**
 * Maximum batch size cap — safety limit regardless of configuration.
 * With nomic-embed-text-v1.5 fp16 (~274MB download, ~274MB model) on WebGPU:
 * - Model weights: ~274MB (loaded once, shared across batches)
 * - Batch activations: N × seq_len × hidden_dim × 4 bytes
 * - Attention scores: N × heads × seq_len × seq_len × 4 bytes
 * - At batch=128: activations ~48MB + attention ~96MB = ~144MB overhead
 * - Total at batch=128: ~418MB — comfortable even on 8GB cards
 * - Conservative ceiling at 128 for headroom (driver allocations, fragmentation)
 */
export const EMBEDDING_MAX_BATCH_SIZE = 128;

/**
 * CP-062 §6.15 — ownership-watchdog initialization deadline, armed at token
 * acquisition and covering the `factory` and `warmup` phases, for which no
 * timeout exists anywhere in SAMS.
 *
 * ⚠ PROVISIONAL. This value is an estimate, not a measurement. It reasons from
 * a ~137MB model download over an arbitrary link plus unbounded ORT session
 * construction. CP-062 §15.2 step 17a requires it to be replaced with a value
 * derived from measured cached and uncached cold starts, with recorded margin,
 * before release. Until then no document or report may present it as
 * evidence-derived.
 *
 * This is a NOTIFICATION deadline, not an operation deadline (DD-04): it never
 * cancels, resolves, or breaker-counts the operation it observes.
 */
export const EMBEDDING_INIT_UNAVAILABLE_MS = 1_800_000;

/**
 * CP-062 §6.15 — ownership-watchdog stall deadline, measured from the existing
 * first-stage inference timeout rather than from call start, so it never races
 * normal slow inference. Shorter than the initialization deadline because by
 * this point the operation is already known to be late, which is why the
 * reschedule shortens rather than extends (§6.6.1 step 3).
 */
export const EMBEDDING_STALL_UNAVAILABLE_MS = 120_000;

/**
 * CP-062 §7.4 — narrow operational-event log retention, frozen.
 *
 * The log sits at `join(samsLogRoot(), EMBEDDING_OPLOG_FILENAME)` — at the log
 * ROOT, one level above the debug logger's `daily/` subdirectory. XDG
 * resolution is never duplicated; `samsLogRoot()` comes from `core/debug.ts`
 * (C-14). Never a project or database directory.
 */
export const EMBEDDING_OPLOG_FILENAME = 'embedding-operational.log';

/** File-size ceiling; rotation is evaluated BEFORE an append, never after. */
export const EMBEDDING_OPLOG_MAX_BYTES = 65_536;

/**
 * Maximum encoded record size, measured as `byteLength(UTF8(JSON(record)))` —
 * i.e. EXCLUDING the `\n` terminator. An oversized record is rejected, never
 * truncated: a truncated record would be structurally invalid and could corrupt
 * the closed field set. Given the closed schema this is unreachable today; the
 * check exists so a future field addition fails visibly rather than silently
 * writing malformed lines.
 */
export const EMBEDDING_OPLOG_MAX_RECORD_BYTES = 512;

// ─── Read/Search Path Parameters (Module 4, §5) ─────────────

/** RRF K-constant for FTS5 keyword source (§5.2) */
export const K_FTS = 60;

/** RRF K-constant for vec0 semantic source (§5.2) */
export const K_VECTOR = 40;

/** RRF K-constant for importance_score source (§5.2) */
export const K_IMPORTANCE = 120;

/** FTS5 BM25 field weights [title, content, section, tags, triggers] (§5.2) */
export const FTS5_WEIGHTS = {
  title: 5.0,
  content: 1.0,
  section: 2.0,
  tags: 3.0,
  triggers: 4.0,
} as const;

/** Overfetch multiplier for search queries (§5.2) */
export const OVERFETCH_MULTIPLIER = 3;

/** sqlite-vec v0.1.9 maximum KNN k (CP-stm-080 C1c). */
export const VEC0_MAX_K = 4096;

/**
 * Search-only gate, on the true-cosine scale (unit vectors; vec0's default L2).
 * nomic-embed-text-v1.5, query embedded as written. 0.57 is CP-stm-080 C2's
 * separating value on the original calibration controls. The pooled rule gave
 * 0.63, which fails criterion 2 by rejecting one calibration control (0.6063).
 * Kept recall-first per DD19 (CP v0.6 §5.3); threshold redesign is CP-stm-081.
 * Evidence: Artifacts_Agents/evidence/cp080/CP-stm-080-calibration-evidence.md §4;
 * Artifacts_Agents/evidence/cp080/recalibration/CP-stm-080-recalibration-evidence.md
 */
export const RELEVANCE_GATEKEEPER_THRESHOLD = 0.57;

/**
 * CP-stm-087: the ONE compiled main-search ranking family. Internal constant, never a tool,
 * config or sams.json setting; set from the final-test/integration record (production design §5):
 *   'b2c' — exhaustive gathering, score = (0.5·S + 0.5·coverage) × preferences^0.5 (B2c-0.5);
 *   'l1'  — R0's bounded lists without the importance list or its credit, raw-trigger admission;
 *   'r0f' — the CP-081 R0+F ranking, kept unreachable as CP-087's comparator. CP-stm-090 retired its
 *           +0.1 storage_strength retrieval increment and freezes the legacy inputs its importance list
 *           reads, so on live data it no longer reproduces historical R0+F (CP-stm-090 P5).
 * L2 (no +0.1 increment) ships with every family. The word-coverage store and its migration
 * are installed only with 'b2c'.
 */
export type SearchRankingFamily = 'b2c' | 'l1' | 'r0f';
export const SEARCH_RANKING_FAMILY: SearchRankingFamily = 'b2c';

/** package.json's version mirrored for copy-only delivery; packet-delivery.test.ts enforces parity. */
export const SAMS_PACKAGE_VERSION = '3.0.0';

/** CP-stm-087 B2c weights (frozen; not tuning). */
export const B2C_ALPHA = 0.5;

/** CP-stm-087: pending (dirty) coverage rows above which sams_status raises a backlog warning. A labelled heuristic, not a latency budget. */
export const SEARCH_COVERAGE_BACKLOG_WARNING_ROWS = 64;

/** CP-stm-087: external drain defaults (rows per short transaction; rows per CLI invocation). */
export const SEARCH_COVERAGE_BATCH_ROWS = 200;
export const SEARCH_COVERAGE_DEFAULT_MAX_ROWS = 5000;

/** CP-stm-087 A2: retained search/fetch observation payload review point (logical UTF-8 bytes). */
export const SEARCH_OBSERVATION_REVIEW_BYTES = 1024 * 1024 * 1024;

/**
 * CP-stm-099 (read tools deliver within the host output budget). The host keeps a tool result's whole lines while
 * they fit 2,000 lines (and `tool_output.max_bytes`, default 51,200; SAMS's byte budget is the
 * `read_output_max_bytes` setting). Every returned read-tool text has at most this many lines, header included.
 */
export const READ_OUTPUT_MAX_LINES = 2000;
/** CP-stm-099: default of the `read_output_max_bytes` setting (most UTF-8 bytes one native read-tool call returns). */
export const READ_OUTPUT_MAX_BYTES_DEFAULT = 49152;
/** CP-stm-099: default of the `read_full_text_max_bytes` setting (search entries up to this size are shown whole). */
export const READ_FULL_TEXT_MAX_BYTES_DEFAULT = 16384;
/** CP-stm-099: most UTF-8 bytes of a search passage's section label (H). */
export const PASSAGE_LABEL_BYTES = 80;
/** CP-stm-099: most UTF-8 bytes of one search passage's span (W). */
export const SEARCH_PASSAGE_WINDOW_BYTES = 600;
/** CP-stm-099: most passages on a search passage row (K). */
export const SEARCH_PASSAGES_PER_ROW = 3;
/** CP-stm-099: most UTF-8 bytes of a passage row's passages, labels included (P). */
export const SEARCH_PASSAGE_ROW_BYTES = 2000;
/** CP-stm-099: most UTF-8 bytes of a partial row's `opening` (shown when it has no summary). */
export const SEARCH_EXCERPT_BYTES = 300;
/**
 * CP-stm-120 M1: most UTF-8 bytes of an OWL lane row's `passage` when the page makes room for lane rows (an excerpt from
 * the span's start, its closing ellipsis included). The row keeps the whole span's coordinates and marks the passage partial.
 */
export const SEARCH_LANE_EXCERPT_BYTES = 600;
/** CP-stm-099 Part D: most UTF-8 bytes of a session-search excerpt's span (W). */
export const SESSION_EXCERPT_WINDOW_BYTES = 300;
/** CP-stm-099 Part D: most UTF-8 bytes of a session-search excerpt's section label (H). */
export const SESSION_EXCERPT_LABEL_BYTES = 60;

/** Token budget for available-state index (§5.5) */
export const INDEX_TOKEN_BUDGET = 8000;

/**
 * CP-stm-126 §6: a role:model pair has enough evidence when its rated, attributed rows here come from at least this many
 * distinct occasions (one director session's assessments on one UTC recording day). Below it a card ends `(<8)` and a
 * declared, disabled predecessor's card shows. An engineering default, adjustable from field evidence (SPEC Appendix B).
 */
export const PROFILE_SUFFICIENT_OCCASIONS = 8;

/**
 * CP-stm-090 B-S (U2-C): compiled rating-carry switch; rollback without checkout. When true, session start reads each
 * current entry's ratings together with those of the versions it superseded or merged (readCarriedRatings), unless a
 * different subject was declared. Read only through ratingCarryEnabled(); no module-level value is computed from it.
 */
export const RATING_CARRY: boolean = true;
let testOnlyRatingCarry: boolean | null = null;
/** Test-only; never called from src (pinned by tests/static/cp090-switch-seam.test.ts). null restores the compiled constant. */
export function __testOnlySetRatingCarry(value: boolean | null): void { testOnlyRatingCarry = value; }
export function ratingCarryEnabled(): boolean { return testOnlyRatingCarry ?? RATING_CARRY; }
/**
 * CP-stm-102 C-1: a carried rating (one taken from a version the entry replaced) counts in session start's rated-useful list
 * only while fewer than this many active project days have passed since the later of its own time and the entry's latest
 * renewal event (an own rating >= 0.4, a citation in a later-created entry, or an indexed session-text mention), and never
 * past the rating's own 30 active days.
 */
export const CARRIED_RATING_LIFE_ACTIVE_DAYS = 15;

/** sams_sql query timeout in ms (§5.1 Layer 5) */
export const SQL_QUERY_TIMEOUT_MS = 5000;

/** sams_sql max rows returned (§5.1 Layer 5) */
export const SQL_MAX_ROWS = 1000;

// ─── Scoring & Injection Parameters (Module 3+6, §6.2, §6.4) ─

/** raw_base_score component weights (§6.2) */
export const BASE_SCORE_WEIGHTS = {
  retrieval_strength: 0.40,
  storage_strength: 0.20,
  access_frequency: 0.25,
  times_derived: 0.15,
} as const;

/** Sigmoid content gate center — cosine similarity producing 0.50 gate value (§6.2) */
export const CONTENT_GATE_CENTER = 0.35;

/** Sigmoid content gate steepness (§6.2) */
export const CONTENT_GATE_STEEPNESS = 12.0;

/** Content gate floor for foundational entries (§6.2, F2) */
export const CONTENT_GATE_FOUNDATIONAL_FLOOR = 0.40;

/** Content gate floor for non-foundational entries (§6.2) */
export const CONTENT_GATE_DEFAULT_FLOOR = 0.10;

/** Phase boost multiplier when entry tags/section match current_phase (§6.2) */
export const PHASE_BOOST_MULTIPLIER = 1.3;

/** Tier 1 budget ratio — fraction of max_tokens reserved for Tier 1 (§6.4) */
export const TIER_1_BUDGET_RATIO = 0.25;

/** Tier 1 budget cap in tokens (§6.4) */
export const TIER_1_BUDGET_CAP = 6000;

/** Phase-reserved ratio — fraction of Tier 2 budget for current-phase entries (§6.4) */
export const PHASE_RESERVED_RATIO = 0.40;

/** MMR diversity reranking enabled by default (§6.5) */
export const INJECTION_DIVERSITY_ENABLED = true;

/** MMR lambda: relevance vs diversity balance (§6.5) */
export const INJECTION_DIVERSITY_LAMBDA = 0.7;

/** Subject dampening factor — 3rd+ entry per subject during budget fill (§6.4) */
export const SUBJECT_DAMPENING_FACTOR = 0.7;

/** Subject activation bonus for subject_id match in activation (§6.11.2) */
export const SUBJECT_ACTIVATION_BONUS = 0.05;

/** Default injection token budget (§5.1) */
export const DEFAULT_MAX_INJECTION_TOKENS = 25000;

// ─── Activation Engine Parameters (Module 6.11, §6.11) ───────

/** Activation threshold — effective_activation must meet or exceed this (§6.11.3) */
export const ACTIVATION_THRESHOLD = 0.45;

/** Sliding window: number of recent user messages for activation (§6.11.1, HM-06-002) */
export const ACTIVATION_KEYWORD_WINDOW = 5;

/** Novelty gate cosine threshold — suppress as redundant when exceeded (§6.11.3) */
export const NOVELTY_GATE_THRESHOLD = 0.90;

/** Per-notification token budget (§6.11.3) */
export const ACTIVATION_NOTIFICATION_TOKEN_BUDGET = 500;

/** Diagnostic warning threshold for activations per session (§6.11.3) */
export const ACTIVATION_OBSERVATION_THRESHOLD = 10;

/** Turns after notification for ignore detection (§6.11.3) */
export const ACTIVATION_IGNORE_WINDOW = 2;

/** Maximum vec ANN candidates in semantic/hybrid mode (§6.11.1) */
export const SEMANTIC_CANDIDATE_LIMIT = 20;

/** Activation performance budget in ms (§6.11.5) */
export const ACTIVATION_BUDGET_MS = 200;

/** Phase 1 activation weights (§6.11.2) — retained for backward compatibility */
export const ACTIVATION_WEIGHTS_PHASE1 = {
  trigger: 0.6,
  keyword: 0.4,
  semantic: 0.0,
} as const;

/** Phase 2 activation weights (§6.11.2) — retained for backward compatibility */
export const ACTIVATION_WEIGHTS_PHASE2 = {
  trigger: 0.3,
  keyword: 0.2,
  semantic: 0.5,
} as const;

/** Mode-based activation weight profiles (§6.11.2, CP-016) */
export const ACTIVATION_WEIGHT_PROFILES = {
  trigger:  { trigger: 0.6, keyword: 0.4, semantic: 0.0 },
  semantic: { trigger: 0.3, keyword: 0.2, semantic: 0.5 },
  hybrid:   { trigger: 0.3, keyword: 0.2, semantic: 0.5 },
} as const;

/** Default activation mode (§2.3, CP-016).
 *  CP-047: defaults to `'disabled'` — Mode 2 (automatic push-activation) is HIBERNATED
 *  (deactivated, not removed). Mode 1 (session-start injection) + Mode 3 (agent-initiated
 *  search) are the supported relevance path. Set `activation_mode` in sams.json to
 *  `'trigger'`/`'semantic'`/`'hybrid'` to re-enable Mode 2; revival is Phase 3. */
export const DEFAULT_ACTIVATION_MODE = 'disabled' as const;

/** Default for the critical-entry monitor (§6.11.0, CP-047 Rev 3).
 *  ORTHOGONAL to `activation_mode`: the critical-entry monitor is a structural mid-session
 *  freshness mechanism (it surfaces a `foundational`/`ALWAYS_LOADED` entry that CHANGES
 *  mid-session and isn't already in context) — NOT semantic/FTS5 relevance matching. It
 *  stays ON by default even though semantic Mode 2 (`activation_mode`) is hibernated
 *  (`'disabled'`). Set `critical_monitor_enabled` to `false` in sams.json to silence
 *  mid-session critical notices entirely (the all-off quadrant requires both
 *  `activation_mode:'disabled'` AND `critical_monitor_enabled:false`). */
export const DEFAULT_CRITICAL_MONITOR_ENABLED = true;

/** Default read-type tool whitelist for stimulus extraction (§6.11.1, CP-016) */
export const DEFAULT_ACTIVATION_READ_TOOLS = [
  'read', 'grep', 'glob', 'session_read', 'session_search', 'webfetch',
  'sams_search', 'sams_get_state', 'file_search',
] as const;

/** Cosine similarity threshold for semantic detection candidates (§6.11.1) */
export const SEMANTIC_COSINE_THRESHOLD = 0.40;

// ─── Accessibility Dynamics Parameters (Module 7, §7.4) ──────

/** Primary decay weight — session distance (§7.4) */
export const W_SESSION = 1.0;

/** Secondary decay weight — log calendar days (§7.4) */
export const W_CALENDAR = 0.3;

/** Stability base multiplier (§7.4, session units) */
export const STABILITY_BASE = 8.0;

/** Stability spacing bonus factor (§7.4) */
export const SPACING_BONUS_FACTOR = 0.5;

/** Stability spacing normalization center (§7.4) */
export const SPACING_NORMALIZATION = 3.0;

/** Minimum stability in session units (§7.4) */
export const STABILITY_MIN = 3.0;

/** Maximum stability in session units (§7.4) */
export const STABILITY_MAX = 100.0;

/** Retrieval strength floor — no entry fully disappears (§7.4) */
export const RS_FLOOR = 0.05;

/** Spacing TANH input clamp (§7.4) — lossless */
export const SPACING_CLAMP = 10.0;

/** Pre-migration fallback: estimated days per session (§7.4) */
export const SESSION_ESTIMATE_DAYS_PER_SESSION = 1.0;

/** Storage strength increments (§7.4) */
export const STORAGE_STRENGTH_INCREMENTS = {
  retrieval: 0.1,
  reference: 0.2,
  confirmed: 0.5,
} as const;

/** Storage strength cap (§7.4) */
export const STORAGE_STRENGTH_CAP = 5.0;

// ─── Confidence Dynamics Parameters (§7.4.1) ─────────────────

/** Bayesian REINFORCE rate (§7.4.1) */
export const CONFIDENCE_REINFORCE_RATE = 0.15;

/** Bayesian contradiction factor (§7.4.1) */
export const CONFIDENCE_CONTRADICTION_FACTOR = 0.5;

/** Bayesian merge penalty (§7.4.1) */
export const CONFIDENCE_MERGE_PENALTY = 0.9;

/** Bayesian access boost rate (§7.4.1) */
export const CONFIDENCE_ACCESS_BOOST_RATE = 0.02;

/** Explicit confirmation floor (§7.4.1) */
export const CONFIDENCE_EXPLICIT_FLOOR = 0.95;

/** Laplace smoothing alpha — minimum effective confidence (§7.4.1, §6.2) */
export const LAPLACE_SMOOTHING_ALPHA = 0.025;

/** Laplace smoothing scale (§7.4.1, §6.2) */
export const LAPLACE_SMOOTHING_SCALE = 0.95;

/** The marginal_utility rating zone's lower bound (§5.1); below it a rating reports 'low_utility'.
 * CP-stm-090: no state_entries metric reads or writes it; the negative-feedback threshold and
 * dampening constants were removed with the negative category. */
export const UTILITY_THRESHOLD = 0.1;

// ─── Epistemic Status Multipliers (§6.2) ─────────────────────

/** Status multiplier map — used in base_score, final_score, and activation scoring */
export const STATUS_MULTIPLIERS = {
  verified: 1.00,
  asserted: 1.00,
  hypothesis: 0.75,
  disputed: 0.60,
  eliminated: 0.25,
  superseded: 0.10,
} as const;

// ─── Type Boost Parameters (Search Path, §5.2) ──────────────

/** Per-entry-type boost for search ranking (§5.2) */
export const TYPE_BOOSTS = {
  working_model: 1.20,
  decision: 1.15,
  constraint: 1.15,
  agent_state: 1.00,
  project_state: 1.00,
  observation: 1.00,
  guide: 1.05,
  todo: 0.90,
} as const;

// ─── Tier Management Parameters (§6.3, §6.6) ────────────────

/** Demotion timeout in days (§6.3) */
export const DEMOTION_TIMEOUT_DAYS = 30;

/** Resume-after-inactivity threshold in days (§6.6) */
export const INACTIVITY_RESUME_THRESHOLD_DAYS = 14;

/** Inactivity weight adjustments (§6.6) */
export const INACTIVITY_WEIGHTS = {
  retrieval_strength: 0.25,
  storage_strength: 0.35,
  access_frequency: 0.25,
  times_derived: 0.15,
} as const;

// ─── Maintenance Parameters (§7.6) ──────────────────────────

/** Sessions between programmatic maintenance runs (§7.6.1) */
export const MAINTENANCE_INTERVAL = 20;

/** Maximum time for Tier 1 maintenance in ms (§7.6.1) */
export const MAINTENANCE_BUDGET_MS = 200;

/** Co-activation pair TTL in days (§3.12, §7.6.1) */
export const COACTIVATION_TTL_DAYS = 180;

/** Oversized-entry review threshold in tokens (§7.6.2). */
export const OVERSIZED_ENTRY_TOKENS = 2000;

/** Exact curated sections whose designed length is counted, not oversized debt. */
export const LONG_BY_DESIGN_SECTIONS = [
  'project-identity', 'project-status', 'standing-decisions',
] as const;

/**
 * CP-stm-118: a standing limit's reach tags. A limit holding exactly one of them, and that one scoped, applies to
 * particular work; every other limit, including one with neither or both, applies to all work and shows in full.
 */
export const LIMIT_REACH_ALL_TAG = 'limit-reach-all';
export const LIMIT_REACH_SCOPED_TAG = 'limit-reach-scoped';

/** CP-stm-118 §2.3: an all-reach or untagged limit above this many tokens is listed for a tidy (provisional review aid). */
export const LONG_LIMIT_TOKENS = 600;

/** Fragment entry count threshold (§7.6.2) */
export const FRAGMENT_ENTRY_COUNT_THRESHOLD = 5;

/** Fragment average token threshold (§7.6.2) */
export const FRAGMENT_AVG_TOKEN_THRESHOLD = 150;

/** Defragmentation split threshold in tokens (§7.6) */
export const DEFRAGMENTATION_SPLIT_THRESHOLD = 2000;

// ─── Co-Activation Parameters (Phase 2, §7.5.1) ─────────────

/** Base co-activation factor — Phase 2 scoring boost (§7.5.1) */
export const BASE_COACTIVATION_FACTOR = 0.003;

/** Co-activation reference count for normalization (§7.5.1) */
export const COACTIVATION_REFERENCE_COUNT = 10;

/** Maximum co-activation boost (§7.5.1) */
export const MAX_COACTIVATION_BOOST = 0.005;

// ─── Utility Decay (§7.4, CP-042) ───────────────────────────

/** Utility decay rate λ_u — half-life ≈ 17 sessions (CP-042, §7.4) */
export const UTILITY_DECAY_RATE = 0.04;

/** Stability decay rate λ_s — half-life ≈ 35 sessions (CP-042, §7.4) */
export const STABILITY_DECAY_RATE = 0.02;

/** Bayesian prior mean μ₀ — conservative baseline for unrated entries (CP-042, §7.4) */
export const UTILITY_PRIOR_MEAN = 0.30;

/** Bayesian prior strength κ₀ — weight of 2 pseudo-observations (CP-042, §7.4) */
export const UTILITY_PRIOR_STRENGTH = 2.0;

/** Sessions between passive decay maintenance updates (CP-042, §7.6) */
export const PASSIVE_DECAY_INTERVAL = 5;

// ─── Utility Feedback (§7.4) ────────────────────────────────

/** Utility boost thresholds and increments */
export const UTILITY_BOOSTS = {
  high: { threshold: 0.7, increment: 0.1 },
  moderate: { threshold: 0.4, increment: 0.05 },
  marginal: { threshold: 0.1, increment: 0.0 },
} as const;

/** Historical CP-041 export only; CP-stm-085 removes all start-delivery reinforcement. */
export const MODE1_INJECTION_SS_INCREMENT = 0.02;

/** Marginal rating threshold — ratings below this do not refresh RS timing (CP-041, §7.4) */
export const MARGINAL_THRESHOLD = 0.4;

// ─── Session Access Layer Parameters (§3.21, §5.8, Appendix B) ─

/** Number of session messages to index per background batch (§3.21) */
export const SESSION_EMBED_BATCH_SIZE = 32;

/** Target chunk size in tokens for session message indexing (§3.21).
 *  All messages are chunked at this size for retrieval optimization —
 *  focused embeddings score higher than diluted whole-message embeddings. */
export const SESSION_EMBED_CHUNK_SIZE = 512;

/** Token overlap between adjacent chunks (~10% of chunk size) (§3.21) */
export const SESSION_EMBED_CHUNK_OVERLAP = 50;

/** RRF K parameter for session search fusion (§5.8).
 *  Same initial value as state entry search. May need independent calibration —
 *  session content (long, conversational) has different characteristics from
 *  state entries (short, structured). */
export const SESSION_SEARCH_RRF_K = 60;

/** Default max results for session_search tool (§5.8, Appendix B).
 *  Overridable per-call via limit parameter.
 *  Configurable via sams.json key session_search_max_results. */
export const SESSION_SEARCH_MAX_RESULTS = 20;

/** Maximum characters for content_preview field (§5.8) */
export const SESSION_CONTENT_PREVIEW_LENGTH = 200;

// ─── File Ingestion Pipeline Parameters (§3.22, §5.9, Appendix B) ─

/** Per-file retriggerable debounce interval in ms (§3.22, Appendix B).
 *  Each subsequent file change resets the timer. After this quiet period,
 *  processing begins. Range 10000–120000. */
export const FILE_INDEX_DEBOUNCE_MS = 30000;

/** Default max results for file_search tool (§5.9, Appendix B).
 *  Overridable per-call via max_results parameter.
 *  Configurable via sams.json key file_search_max_results. */
export const FILE_SEARCH_MAX_RESULTS = 8;

/** Target chunk size in tokens for file content (§3.22, Appendix B).
 *  Oversized sections split at paragraph boundaries.
 *  Range 256–1024. Same default as SESSION_EMBED_CHUNK_SIZE. */
export const FILE_CHUNK_TARGET_TOKENS = 512;

/** RRF K parameter for file search FTS5 fusion (§5.9, Appendix B).
 *  Same default as state entry search. */
export const FILE_SEARCH_RRF_K = 60;

/** RRF K parameter for file search vec0 fusion (§5.9, Appendix B).
 *  Same default as state entry search. */
export const FILE_SEARCH_VEC_K = 40;

/** FTS5 BM25 field weights for project_files_fts (§5.9).
 *  chunk_content weight 1.0, section_heading weight 3.0. */
export const FILE_FTS5_WEIGHTS = {
  chunk_content: 1.0,
  section_heading: 3.0,
} as const;

/** File include patterns — default files to index (§3.22, §2.4) */
export const DEFAULT_FILE_INCLUDE_PATTERNS = ['**/*.md', '**/*.txt'];

/** File exclude patterns — default files to skip (§3.22, §2.4): generic safety exclusions only.
 *  Users can add custom exclusions via file_exclude_patterns in sams.json (a union; never removed).
 *  Release item L (K-06): ACF's legacy root state files (project-state.md, project-state-archive.md,
 *  agent-state.md, working-model.md, state-archive-index.md) are no longer public defaults; an ACF home
 *  lists them in its own sams.json, which keeps its effective set and scope fingerprint unchanged. */
export const DEFAULT_FILE_EXCLUDE_PATTERNS = [
  '**/.git/**', '**/node_modules/**', '**/.state/**', '**/*.sams-export.md', '**/.env',
];

/** Default code file extensions — empty by default, code is opt-in (§3.22) */
export const DEFAULT_FILE_INDEX_CODE_EXTENSIONS: string[] = [];

/** CP-stm-111: model-free file recipe, separate from state-entry chunker versions. */
export const FILE_INDEX_LAYOUT_VERSION = 2;

/**
 * Release item L (K-02): the largest source file the file index reads. One file is read, chunked and published
 * in one synchronous step on the service thread, at about 120-200 ms per MB, so 4 MiB bounds that step near
 * 0.5-0.8 s. A larger file is recorded as omitted (error kind 'size'), never read, and its earlier chunks are
 * hidden from reads and claims without being deleted. Not part of the scope fingerprint: it applies per file.
 */
export const DEFAULT_FILE_INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const FILE_INDEX_MAX_BYTES_MIN = 64 * 1024;
export const FILE_INDEX_MAX_BYTES_MAX = 512 * 1024 * 1024;

/** CP-stm-113: independent file-observation retention; active days are UTC dates with a SAMS session. */
export const FILE_SEARCH_OBSERVATION_ACTIVE_DAYS = 180;
export const FILE_SEARCH_OBSERVATION_MIN_ROWS = 500;
export const FILE_SEARCH_OBSERVATION_REVIEW_BYTES = 1_000_000_000;
export const FILE_INDEX_RECIPE = 'utf8-utf16bom-lossy-v1/sections-greedy-tail2-v1/label512-v1';

/** Reversible retrieval scope, not deletion/retention or Gitignore policy.
 *  Release item L (K-06): DTD's '**\/tui-captures/**' and '**\/{evidence,oc-migrations}/**\/runs/**\/*.txt'
 *  moved to DTD's home sams.json (file_scope_exclude_patterns is a union, so its effective set is unchanged). */
export const DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS = [
  '**/raw/**', '**/logs/**', '**/run-output/**', '**/captures/**',
  '**/screenshots/**', '**/tmp/**', '**/temp/**', '**/.cache/**',
  '**/dist/**', '**/build/**', '**/coverage/**',
  '**/{stdout,stderr,test-output,suite-output,run-output}.txt',
  '**/{stdout,stderr,test-output,suite-output,run-output}[-_.]*.txt',
  '**/*[-_.]{stdout,stderr,test-output,suite-output,run-output}.txt',
  '**/*[-_.]{stdout,stderr,test-output,suite-output,run-output}[-_.]*.txt',
];
export const DEFAULT_FILE_SCOPE_ALLOW_PATTERNS: string[] = [];

/** Default file category suffix mappings (§2.4, §3.22).
 *  ⚠ Maps suffixes to PREDEFINED categories only — does NOT create new ones.
 *  ⚠ The 5 file_category values are fixed by DDL CHECK constraint (Decision 70). */
export const DEFAULT_FILE_CATEGORY_SUFFIXES: Record<string, string> = {
  todo_registry: '.sams-registry',
  roadmap: '.sams-roadmap',
};

/** Default file authority patterns (§2.4, §3.22). A layer's map replaces this one whole.
 *  Release item L (K-06): DTD's folder patterns '_dev-registry/**' and 'sams-roadmap/**' are no longer
 *  defaults; DTD's home sams.json already supplies its full map, in this key order. */
export const DEFAULT_FILE_AUTHORITY_PATTERNS: Record<string, string[]> = {
  user_authored: [
    '**/*.sams-registry.*', '*.sams-registry.*',
    '**/*.sams-roadmap.*', '*.sams-roadmap.*',
  ],
  sams_export: ['**/*.sams-export.*', '*.sams-export.*'],
};

/** Extension → parser_type mapping (§3.22 table) */
export const EXTENSION_PARSER_MAP: Record<string, string> = {
  '.md': 'markdown',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'typescript',     // JS/TS family uses same parser
  '.jsx': 'typescript',
  '.py': 'python',
  '.txt': 'plaintext',
};

/** Watcher check interval in ms — how often to scan the dirty-file map */
export const FILE_WATCHER_CHECK_INTERVAL_MS = 5000;

/** Max embedding batches the live watcher drains per check cycle (CP-049 §3.22). */
export const FILE_WATCHER_EMBED_DRAIN_MAX_BATCHES = 8;

/** Consecutive zero-progress watcher embed-drain cycles before backing off (CP-049 Phase 5;
 *  mirrors the startup backfill MAX_EMPTY_RETRIES breaker). On sustained embedding failure the
 *  pump stops auto-triggering; backed-off chunks recover via the next real edit, maintenance
 *  Task 6b, or restart. */
export const FILE_WATCHER_EMBED_DRAIN_MAX_FAILURES = 3;

// ─── DTD Registry Parameters (§8.6, Appendix B) ────────────

/** Whether OPEN/IN_PROGRESS registry entries are eligible for Mode 2 activation (§8.6.7) */
export const DEFAULT_ACTIVATION_INCLUDE_REGISTRY = false;

/** Pseudo-project ID for _dev-registry directory (§8.6.6) */
export const DEV_REGISTRY_PROJECT_ID = 'dtd-dev-registry';

// ─── Backup Parameters (§9.9, CP-027) ──────────────────────
/** Primary sessions between backups (only when changes exist) (§9.9) */
export const BACKUP_SESSION_INTERVAL = 5;

/** Calendar ceiling — maximum days between backups (§9.9) */
export const BACKUP_MAX_AGE_DAYS = 7;

/** Maximum retained backup files — rotation limit (§9.9) */
export const BACKUP_MAX_COUNT = 10;

/**
 * Carried in BackupConfig.timeoutMs; NOT enforced - no code reads it as a deadline (§9.9).
 * CP-stm-086 D8 keeps it so: a backup Worker has no whole-job timeout.
 */
export const BACKUP_TIMEOUT_MS = 5000;

/**
 * CP-stm-086 D8 (GPT A3): a `backup_started_at` marker younger than this counts as a job in
 * flight in some process, and an attempt younger than this with no success recorded since
 * blocks a new attempt (failure back-off).
 */
export const BACKUP_MARKER_MAX_AGE_MS = 30 * 60 * 1000;

/** CP-stm-086 D8: backup temp files older than this are removed, unless their job is known active. */
export const BACKUP_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Brotli compression quality for backup files (§9.9, CP-027 Rev 5) */
export const BACKUP_BROTLI_QUALITY = 6;

/** Maximum uncompressed backup size for in-memory Brotli compression (CP-027 Rev 5.2).
 *  Files exceeding this threshold skip compression and are stored as uncompressed .db.
 *  If exceeded routinely, migrate to streaming compression. */
export const BACKUP_BROTLI_MAX_SIZE = 100 * 1024 * 1024; // 100MB
