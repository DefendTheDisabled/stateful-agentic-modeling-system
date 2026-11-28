/**
 * Module 8 — Configuration Resolution (§2.4)
 * Reads sams.json config files and merges: defaults → global → project.
 *
 * Config locations:
 * - Global: {XDG_CONFIG_HOME}/opencode/sams.json
 * - Project: {projectPath}/sams.json
 *
 * ⚠ Missing or malformed JSON files are silently ignored (defaults used)
 * ⚠ Project config overrides global, global overrides defaults
 * ⚠ CP-050: The resolved config is the runtime authority (the in-memory SamsConfig,
 *   threaded to consumers). project_meta holds NO authoritative config — only runtime
 *   STATE. A full, portable mirror of the effective config is written to
 *   effective_config_snapshot each startup, used ONLY for cross-project/federated reads
 *   against a remote DB (and for portability if sams.json is lost).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { samsDebug } from '../core/debug.js';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { Database } from 'bun:sqlite';
import type { ActivationMode, EmbeddingDevice } from '../types.js';
import type { ModelKeyAliases } from '../core/provider-routes.js';
import {
  DEFAULT_MAX_INJECTION_TOKENS,
  DEFAULT_ACTIVATION_MODE,
  DEFAULT_CRITICAL_MONITOR_ENABLED,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_SCOPE_ALLOW_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INDEX_CODE_EXTENSIONS,
  DEFAULT_FILE_INDEX_MAX_BYTES,
  FILE_INDEX_MAX_BYTES_MIN,
  FILE_INDEX_MAX_BYTES_MAX,
  ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  SESSION_SEARCH_MAX_RESULTS,
  READ_OUTPUT_MAX_BYTES_DEFAULT,
  READ_FULL_TEXT_MAX_BYTES_DEFAULT,
  FILE_SEARCH_OBSERVATION_ACTIVE_DAYS,
  FILE_SEARCH_OBSERVATION_MIN_ROWS,
  DEFAULT_EMBEDDING_DEVICE,
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  UTILITY_DECAY_RATE,
  STABILITY_DECAY_RATE,
  UTILITY_PRIOR_MEAN,
  UTILITY_PRIOR_STRENGTH,
  PASSIVE_DECAY_INTERVAL,
  DEFAULT_EMBEDDING_BROKER_ENABLED,
  DEFAULT_EMBEDDING_BROKER_EXECUTION_PROVIDER,
  DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS,
  EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS,
  EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS,
} from '../constants.js';
// CP-063 Phase D: the broker's provider vocabulary and its ONE validator. This is a type plus
// a pure function over two string literals — `execution-profile.ts` imports only node
// builtins, so config resolution acquires no model code, no FFI and no broker runtime.
import { parseExecutionProvider, type ExecutionProvider } from '../embedding/broker/execution-profile.js';
import { resolveEmbeddingMode, platformDefaultEmbeddingMode, shouldReadGpuFacts, type EmbeddingModeResolution } from '../embedding/mode.js';
import { resolveEmbeddingSpaceSelectionDetail, DEFAULT_EMBEDDING_GPU_SPACE } from '../embedding/space-selection.js';
import { defaultEmbeddingSelection, readDefaultSelectionFacts, type DefaultSelectionSnapshot } from '../embedding/default-selection.js';
import type { EmbeddingConfigLayers } from '../embedding/setup/plan.js';

// ─── SamsConfig Interface ────────────────────────────────────

/** Resolved SAMS configuration (§2.4). All fields have defaults. */
export interface SamsConfig {
  /** Runtime-only, resolved once from computer layers; not user config keys. */
  readonly embedding_mode?: EmbeddingModeResolution['mode'];
  readonly embedding_mode_source?: EmbeddingModeResolution['source'];
  /** A valid computer embedding_gpu_space set the space (global or custom layer), so detection cannot move it. */
  readonly embedding_gpu_space_explicit?: boolean;
  readonly embedding_mode_anomaly?: string;
  /** Running default, not a configurable key. Never adopted in place after a later measurement. */
  readonly embedding_default_selection?: DefaultSelectionSnapshot;
  /** CP-stm-106 G1 M3: the computer key that controls the mode here, named by the CPU-only setup action. */
  readonly embedding_mode_key?: EmbeddingModeResolution['key'];
  /** CP-stm-106 G1 M3-L: the computer configuration file whose layer set the mode (custom when it won, else global). */
  readonly embedding_mode_config_file?: string;
  /** Enable debug logging (default: false). Also enabled by SAMS_DEBUG env var. */
  debug: boolean;
  /** Enable verbose (DEBUG-level) logging (default: false). Also enabled by SAMS_DEBUG=verbose. */
  debug_verbose: boolean;
  /** Master switch for SAMS hooks (default: true) */
  hook_enabled: boolean;
  /** CP-stm-112: bundled canonical definition, or explicit user-owned external definition. */
  state_manager_definition: 'bundled' | 'external';
  /** Activation detection mode (default: 'disabled' — Mode 2 hibernated, CP-047) */
  activation_mode: ActivationMode;
  /** CP-047 Rev 3: critical-entry monitor enable flag (default: true). Orthogonal to
   *  activation_mode — keeps the structural mid-session foundational-change notice ON even
   *  while semantic Mode 2 (activation_mode) is hibernated ('disabled'). */
  critical_monitor_enabled: boolean;
  /** Max tokens for Mode 1 injection (default: 25000) */
  injection_max_tokens: number;
  /** Tier 1 fraction of injection budget (default: 0.25) */
  tier1_budget_ratio: number;
  /** Tier 1 hard cap in tokens (default: 6000) */
  tier1_budget_cap: number;
  /** Available-state index token budget (default: 5000) */
  index_token_budget: number;
  /** Per-notification token budget for Mode 2 (default: 500) */
  activation_notification_budget: number;
  /** File include patterns (default: ['**\/*.md', '**\/*.txt']) */
  file_include_patterns: string[];
  /** File exclude patterns: hard exclusions. Every layer's list is added to the built-in set, never removed from it. */
  file_exclude_patterns: string[];
  /**
   * CP-stm-111 §2.3: soft retrieval-scope exclusions, tested after file_include_patterns and file_index_code_extensions.
   * Every layer's list is added to the built-in DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS (defaults, then global, custom, project;
   * duplicates dropped); a layer cannot remove an entry. They do not delete source files and never override the hard
   * exclusions above; file_scope_allow_patterns opts matching paths back in.
   */
  file_scope_exclude_patterns: string[];
  /**
   * CP-stm-111 §2.3: exceptions to file_scope_exclude_patterns only. A layer that supplies an array replaces the list it
   * inherits, an empty array included (that is how a later layer clears allows an earlier layer set). `['**']` disables
   * every soft exclusion. An allow pattern neither selects a file that file_include_patterns/file_index_code_extensions
   * do not, nor bypasses file_exclude_patterns or the secret and database name refusals.
   */
  file_scope_allow_patterns: string[];
  /** File category suffix mappings */
  file_category_suffixes: Record<string, string>;
  /** File authority patterns */
  file_authority_patterns: Record<string, string[]>;
  /** Code file extensions to index (default: []) */
  file_index_code_extensions: string[];
  /**
   * Release item L (K-02): largest source file the file index reads, in bytes (default 4 MiB, clamped to 64 KiB-512 MiB).
   * A larger file is recorded as omitted and disclosed in file_search coverage; its earlier chunks are hidden, not deleted.
   * Home-owned when the home contains its projects: indexing one file runs on the shared service thread.
   */
  file_index_max_bytes: number;
  /** Agents excluded from all SAMS functionality (default: []) */
  sams_excluded_agents: string[];
  /**
   * CP-stm-126 C7: declared model replacements, `{ role: { "provider/successor": "provider/predecessor" } }` (default {}).
   * Merged per role and successor across layers; a malformed pair is ignored with a diagnostic, the rest apply.
   * Written by whoever changes a role's model, in the same change set; nothing is parsed from model names.
   */
  model_predecessors: ModelPredecessors;
  /**
   * CP-stm-126 v0.5.1: `{ "provider/recorded": "provider/counted" }` (default {}): a key the host recorded for a model,
   * mapped to the key the same model is counted under when a provider renames IDs between host versions
   * (core/provider-routes.ts). Exact keys; merged per pair across layers; home-owned when the home contains its projects.
   * A malformed or chained pair is ignored with a diagnostic (mergeModelKeyAliases, unchainModelKeyAliases); the rest apply.
   */
  model_key_aliases: ModelKeyAliases;
  /** Agents with state-update write privilege (default: ['state-manager']) */
  state_update_agents: string[];
  /** Max results for sams_search (default: 10) */
  sams_search_max_results: number;
  /** Max results for file_search (default: 8) */
  file_search_max_results: number;
  /** CP-stm-113: keep this many project-active UTC dates of file-call observations (minimum 1). */
  file_search_observation_active_days: number;
  /** CP-stm-113: always keep at least this many newest file-call rows (minimum 1). */
  file_search_observation_min_rows: number;
  /** CP-stm-099: most UTF-8 bytes one native call of a SAMS read tool returns (default 49152; keep below OpenCode's tool_output.max_bytes) */
  read_output_max_bytes: number;
  /** CP-stm-099: sams_search shows entries of at most this many bytes whole, when the page has room (default 16384) */
  read_full_text_max_bytes: number;
  /** CP-stm-104: offer state-manager one "Item to check" after its request (default true). An emergency off for the one CP-104 part that writes what no caller asked for; false removes only the notice. */
  repair_offers: boolean;
  /** CP-stm-119: add the Maintenance notice to state-manager's instructions at session start (default true). Controls the notice only; it does not stop upkeep, which a hold line in project status stops. */
  maintenance_notice: boolean;
  /** Max results for session_search (default: 20) */
  session_search_max_results: number;
  /** In-process device preference; CPU-only requires an explicit computer-layer CPU key. */
  embedding_device: EmbeddingDevice;
  /** CP-108: label nomination or exact full ID, from global/custom layers only. Default remains nomic during rollout. */
  embedding_gpu_space: string;
  /** CP-108: user-finalised move-off spaces on this computer. Exact full IDs only; labels are never expanded. */
  embedding_retired_spaces: string[];
  /**
   * CP-063: run embedding compute in the out-of-process broker (default: true).
   *
   * `false` is §14.2's explicit rollback mode — the in-process provider, whose vectors are
   * bitwise identical to the pre-CP-063 ones. `embedding_device` still governs that path;
   * it does NOT reach the broker, which has its own two-member vocabulary below.
   */
  embedding_broker_enabled: boolean;
  /**
   * CP-stm-106 (G1 option 3): an absent key takes this build's platform default, GPU-only where the
   * build has a GPU binding and CPU-only where it has none (embedding/mode.ts GPU_EMBEDDING_PLATFORMS).
   * Otherwise the mode is an explicit global/custom choice, never a project override or failure fallback.
   *
   * `cpu | webgpu` only — the two tabled `PROFILE_BINDINGS`. An unrecognised value falls back
   * to the current value rather than being accepted, because a client that declares an
   * untabled profile is refused by every peer (§4.4) and would degrade silently to all-null.
   */
  embedding_broker_execution_provider: ExecutionProvider;
  /**
   * CP-063: how long a broker supervisor stays resident with no accepted dispatch before it
   * exits and releases the model (default: 300,000 ms).
   *
   * Carried onto the supervisor command line as the seventh flag, so a value outside
   * `[EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS, EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS]` — or a
   * fractional one — is clamped and rounded here rather than refused there. The parser owning
   * the command line refuses both, and a refused command line is a supervisor that does not
   * start; degrading a malformed `sams.json` to a working value is this layer's job.
   */
  embedding_broker_idle_shutdown_ms: number;
  /** Federation root path. String = path, null/false = disabled, undefined = use env/walk-up (CP-028) */
  federation_root: string | null | false | undefined;
  /**
   * Release item L (K-06): register `<workspace root>/_dev-registry` as the fixed-identity registry pseudo-project
   * (§8.6.6; ID dtd-dev-registry) and recognise that reserved folder (default false). Home-owned when the home
   * contains its projects. Off, a folder of that name is an ordinary project, and a database already carrying the
   * fixed identity outside an enabled registry is left unchanged and unregistered (the existing conflict route).
   */
  dev_registry: boolean;
  /** CP-027: Enable/disable automated backup (default: true) */
  backup_enabled: boolean;
  /** CP-027: Primary sessions between backups (default: 5) */
  backup_session_interval: number;
  /** CP-027: Calendar ceiling in days (default: 7) */
  backup_max_age_days: number;
  /** CP-027: Maximum retained backup files (default: 10) */
  backup_max_count: number;
  /** CP-027: Custom backup directory path (null = default .state/backups/) */
  backup_path: string | null;
  /** CP-stm-090 Q11: the five decay keys below stay accepted so existing sams.json files still load. They affect only the unreachable r0f comparator's query-time decay; no rating or maintenance path reads them (passive_decay_interval is inert). */
  /** CP-042: Utility decay rate λ_u — half-life ≈ 17 sessions (§7.4) */
  utility_decay_rate: number;
  /** CP-042: Stability decay rate λ_s — half-life ≈ 35 sessions (§7.4) */
  stability_decay_rate: number;
  /** CP-042: Bayesian prior mean μ₀ — conservative baseline for unrated entries (§7.4) */
  utility_prior_mean: number;
  /** CP-042: Bayesian prior strength κ₀ — weight of 2 pseudo-observations (§7.4) */
  utility_prior_strength: number;
  /** CP-042: Sessions between passive decay maintenance updates (§7.6) */
  passive_decay_interval: number;
}

/** Resolve once, below all config layers, from this build's platform capability (embedding/mode.ts):
 * GPU-only where the build has a GPU binding, the CPU-only single space where it has none (CP-stm-106 G1
 * option 3). Unsupported platforms are still refused by composition, never given Linux custody. */
export function defaultEmbeddingBrokerExecutionProvider(platform: string = process.platform): ExecutionProvider {
  return platformDefaultEmbeddingMode(platform) === 'cpu_only' ? 'cpu' : DEFAULT_EMBEDDING_BROKER_EXECUTION_PROVIDER;
}

// ─── Defaults ────────────────────────────────────────────────

const CONFIG_DEFAULTS: SamsConfig = {
  debug: false,
  debug_verbose: false,
  hook_enabled: true,
  state_manager_definition: 'bundled',
  activation_mode: DEFAULT_ACTIVATION_MODE,
  critical_monitor_enabled: DEFAULT_CRITICAL_MONITOR_ENABLED,
  injection_max_tokens: DEFAULT_MAX_INJECTION_TOKENS,
  tier1_budget_ratio: 0.25,
  tier1_budget_cap: 6000,
  index_token_budget: 8000,
  activation_notification_budget: ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  file_include_patterns: [...DEFAULT_FILE_INCLUDE_PATTERNS],
  file_exclude_patterns: [...DEFAULT_FILE_EXCLUDE_PATTERNS],
  file_scope_exclude_patterns: [...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS],
  file_scope_allow_patterns: [...DEFAULT_FILE_SCOPE_ALLOW_PATTERNS],
  file_category_suffixes: { ...DEFAULT_FILE_CATEGORY_SUFFIXES },
  file_authority_patterns: { ...DEFAULT_FILE_AUTHORITY_PATTERNS },
  file_index_code_extensions: [...DEFAULT_FILE_INDEX_CODE_EXTENSIONS],
  file_index_max_bytes: DEFAULT_FILE_INDEX_MAX_BYTES,
  sams_excluded_agents: [],
  model_predecessors: {},
  model_key_aliases: {},
  state_update_agents: ['state-manager'],
  sams_search_max_results: 10,
  file_search_max_results: 8,
  file_search_observation_active_days: FILE_SEARCH_OBSERVATION_ACTIVE_DAYS,
  file_search_observation_min_rows: FILE_SEARCH_OBSERVATION_MIN_ROWS,
  read_output_max_bytes: READ_OUTPUT_MAX_BYTES_DEFAULT,
  read_full_text_max_bytes: READ_FULL_TEXT_MAX_BYTES_DEFAULT,
  repair_offers: true,
  maintenance_notice: true,
  session_search_max_results: SESSION_SEARCH_MAX_RESULTS,
  embedding_device: DEFAULT_EMBEDDING_DEVICE,
  embedding_gpu_space: DEFAULT_EMBEDDING_GPU_SPACE,
  embedding_retired_spaces: [],
  embedding_broker_enabled: DEFAULT_EMBEDDING_BROKER_ENABLED,
  embedding_broker_execution_provider: defaultEmbeddingBrokerExecutionProvider(),
  embedding_broker_idle_shutdown_ms: DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS,
  federation_root: undefined,
  dev_registry: false,
  backup_enabled: true,
  backup_session_interval: BACKUP_SESSION_INTERVAL,
  backup_max_age_days: BACKUP_MAX_AGE_DAYS,
  backup_max_count: BACKUP_MAX_COUNT,
  backup_path: null,
  // CP-042: Utility decay configuration
  utility_decay_rate: UTILITY_DECAY_RATE,
  stability_decay_rate: STABILITY_DECAY_RATE,
  utility_prior_mean: UTILITY_PRIOR_MEAN,
  utility_prior_strength: UTILITY_PRIOR_STRENGTH,
  passive_decay_interval: PASSIVE_DECAY_INTERVAL,
};

// ─── JSON Reading ────────────────────────────────────────────

/**
 * Safely read and parse a JSON file. Returns null on any error.
 */
function readJsonFile(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch (err) {
    samsDebug.warn('config', 'Malformed sams.json — using defaults', {
      path: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ─── Default Config Auto-Creation (CP-022.01) ──────────────

/** User-facing default sams.json content. Minimal subset of SamsConfig. */
const DEFAULT_SAMS_JSON = {
  debug: false,
  hook_enabled: true,
  // activation_mode intentionally omitted (CP-047) — rely on the source default
  // (DEFAULT_ACTIVATION_MODE = 'disabled'; Mode 2 hibernated). Single source of truth =
  // the constant. Set explicitly here or in a user sams.json to re-enable Mode 2.
  // state_update_agents intentionally omitted — triggers setup prompt on first run.
  // State-manager is always implicitly included regardless of this setting.
  // NOTE: `[]` (and absence) means "apply the DEFAULT exclusions" — Associate-Fresh plus the
  // internal `fresh` shorthand alias (parseExcludedAgents). It does NOT mean "exclude nobody".
  // A non-empty array fully REPLACES the default set.
  sams_excluded_agents: [] as string[],
  injection_max_tokens: 25000,
  // CP-stm-111: file_scope_exclude_patterns and file_scope_allow_patterns are deliberately not listed.
  // backfillConfigDefaults writes missing keys into the global file and the OPENCODE_CONFIG_DIR file, and an
  // allow list REPLACES what an earlier layer set (mergeAllowPatterns, `[]` included): a backfilled `[]` in the
  // later file would clear allows the earlier one holds. A listed copy of the soft defaults could not be retired
  // by a later code change, because the exclude set is a union.
  // CP-063: embedding broker. Listed here — not only in CONFIG_DEFAULTS — so
  // backfillConfigDefaults surfaces them in EXISTING sams.json files, exactly as
  // CP-027's backup keys were: a knob nobody can see is a knob nobody can turn.
  // These deliberately do NOT join CONFIG_PROJECT_META_KEYS, which CP-050 froze at
  // twenty historical keys and a test pins at that count.
  embedding_broker_enabled: true,
  // Provider omitted: resolve per OS, preserve any present/historical pin.
  embedding_broker_idle_shutdown_ms: 300_000,
  // Backup settings (CP-027)
  backup_enabled: true,
  backup_session_interval: 5,
  backup_max_age_days: 7,
  backup_max_count: 10,
  backup_path: null as string | null,
  // CP-042: Utility decay defaults
  utility_decay_rate: 0.04,
  stability_decay_rate: 0.02,
  utility_prior_mean: 0.30,
  utility_prior_strength: 2.0,
  passive_decay_interval: 5,
};

/**
 * Create a default global sams.json if none exists.
 * Creates parent directories as needed. Silently ignores write failures
 * (e.g., read-only filesystem).
 *
 * @param globalPath - Full path to the global sams.json
 */
export function createDefaultSamsConfig(globalPath: string): void {
  try {
    const dir = dirname(globalPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(globalPath, JSON.stringify(DEFAULT_SAMS_JSON, null, 2) + '\n', 'utf-8');
  } catch {
    // Silently ignore — config creation is best-effort
  }
}

/**
 * Backfill missing default keys into an existing sams.json file.
 * Adds keys from DEFAULT_SAMS_JSON that are absent in the file without
 * overwriting any user-configured values. This ensures new config options
 * (e.g., backup settings added in CP-027) become visible and adjustable
 * in existing installations without requiring manual editing.
 *
 * Best-effort: silently ignores read/write failures.
 */
export function backfillConfigDefaults(configPath: string): void {
  try {
    if (!existsSync(configPath)) return;
    const raw = readFileSync(configPath, 'utf-8');
    const existing = JSON.parse(raw);
    if (typeof existing !== 'object' || existing === null) return;

    let changed = false;
    for (const [key, value] of Object.entries(DEFAULT_SAMS_JSON)) {
      if (!(key in existing)) {
        existing[key] = value;
        changed = true;
      }
    }

    if (changed) {
      writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
    }
  } catch {
    // Silently ignore — backfill is best-effort
  }
}

// ─── Type-Safe Merging ──────────────────────────────────────

function mergeBoolean(base: boolean, override: unknown): boolean {
  if (typeof override === 'boolean') return override;
  if (override === 'true') return true;
  if (override === 'false') return false;
  return base;
}

function mergeNumber(base: number, override: unknown, min?: number, max?: number): number {
  if (typeof override === 'number' && isFinite(override)) {
    let val = override;
    if (min !== undefined) val = Math.max(min, val);
    if (max !== undefined) val = Math.min(max, val);
    return val;
  }
  return base;
}

function mergeStringArray(base: string[], override: unknown): string[] {
  if (Array.isArray(override)) {
    const filtered = override.filter((v): v is string => typeof v === 'string');
    if (filtered.length > 0) return filtered;
  }
  return base;
}

/**
 * Release item M (K-03 c): like mergeStringArray, except that an explicitly empty array is kept.
 * `file_include_patterns: []` is the file-indexing off switch, not a request for the defaults.
 * An array with no string members is still invalid and keeps the base.
 */
function mergeIncludePatterns(base: string[], override: unknown): string[] {
  if (Array.isArray(override) && override.length === 0) return [];
  return mergeStringArray(base, override);
}

/**
 * Additive merge for the exclude safety-set (CP-049, DD-1) and, since CP-stm-111 §2.3, the soft
 * file_scope_exclude_patterns set.
 * Unlike mergeStringArray (REPLACE), this UNIONS the override onto the base, so the built-in
 * defaults (DEFAULT_FILE_EXCLUDE_PATTERNS, DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS) stay in the resolved
 * list. Because applyOverrides is called per layer (defaults → global → custom → project) with the
 * accumulated config as base, a union here accumulates exclusions across all layers.
 * De-duplicates; preserves order (defaults first, then added patterns).
 * An empty or non-array override leaves the base unchanged.
 */
function mergeExcludePatterns(base: string[], override: unknown): string[] {
  if (Array.isArray(override)) {
    const filtered = override.filter((v): v is string => typeof v === 'string');
    if (filtered.length > 0) return [...new Set([...base, ...filtered])];
  }
  return base;
}

/**
 * REPLACE merge for file_scope_allow_patterns (CP-stm-111 §2.3).
 * Unlike mergeStringArray, an explicit empty array replaces the base: it is how a later layer clears allow
 * patterns an earlier layer set. A value that is not an array, or a non-empty array without a single string
 * member, is malformed and keeps the base, as every other merger here does. Non-string members of an
 * otherwise valid array are dropped. Order is preserved.
 */
function mergeAllowPatterns(base: string[], override: unknown): string[] {
  if (!Array.isArray(override)) return base;
  if (override.length === 0) return [];
  const strings = override.filter((v): v is string => typeof v === 'string');
  return strings.length > 0 ? strings : base;
}

/**
 * Merge the state_update_agents config field (bare keyword OR array form).
 * Unlike mergeStringArray, this ALSO accepts a bare string and normalizes it to a
 * single-element array, so the documented scalar keyword forms work from sams.json:
 * "state_update_agents": "*" / "primary" / "subagents" (and bare agent names) are
 * equivalent to ["*"] / ["primary"] / ["subagents"]. SPEC §2.6 and the setup prompt
 * document these bare keyword values; without this normalization mergeStringArray
 * silently dropped a bare string (non-array → base), reverting to the default and causing
 * an unescapable setup loop when the user followed the setup prompt's own example (CP-050 audit).
 * Applied ONLY to state_update_agents (which has documented keyword scalars); sams_excluded_agents
 * keeps mergeStringArray REPLACE semantics — it has no keyword values, so a bare string there is
 * genuinely invalid input that should fall back to the default.
 */
function mergeAgentList(base: string[], override: unknown): string[] {
  if (typeof override === 'string') {
    const trimmed = override.trim();
    return trimmed.length > 0 ? [trimmed] : base;
  }
  return mergeStringArray(base, override);
}

/** CP-stm-126 C7: `{ role: { "provider/successor": "provider/predecessor" } }`. */
export type ModelPredecessors = Readonly<Record<string, Readonly<Record<string, string>>>>;

const MODEL_REF_PATTERN = /^[^/\s]+\/\S+$/;

/**
 * Merge one layer's `model_predecessors` onto the earlier layers', per role and successor: a later layer's pair replaces
 * the same role and successor, other pairs stay. A malformed role block or pair is ignored with the config diagnostic;
 * the rest still apply. A successor equal to its predecessor is malformed (a model cannot replace itself).
 */
export function mergeModelPredecessors(base: ModelPredecessors, override: unknown): ModelPredecessors {
  if (override === undefined) return base;
  const warn = (detail: Record<string, unknown>) => samsDebug.warn('config', 'model_predecessors: malformed entry ignored', detail);
  if (!override || typeof override !== 'object' || Array.isArray(override)) { warn({ value: typeof override }); return base; }
  const result: Record<string, Record<string, string>> = Object.fromEntries(
    Object.entries(base).map(([role, pairs]) => [role, { ...pairs }]));
  for (const [role, pairs] of Object.entries(override as Record<string, unknown>)) {
    if (!role.trim() || !pairs || typeof pairs !== 'object' || Array.isArray(pairs)) { warn({ role }); continue; }
    for (const [successor, predecessor] of Object.entries(pairs as Record<string, unknown>)) {
      if (!MODEL_REF_PATTERN.test(successor) || typeof predecessor !== 'string' || !MODEL_REF_PATTERN.test(predecessor)
        || predecessor === successor) { warn({ role, successor }); continue; }
      (result[role] ??= {})[successor] = predecessor;
    }
  }
  return result;
}

/** A rejected `model_key_aliases` entry's message to the caller; without a receiver it is logged as a `config` warning. */
const aliasProblem = (note: ((message: string) => void) | undefined, message: string) => {
  const line = `model_key_aliases: ${message}`;
  if (note) note(line); else samsDebug.warn('config', line);
};

/**
 * Merge one layer's `model_key_aliases` onto the earlier layers', per recorded key: a later layer's pair replaces the
 * same recorded key, other pairs stay. Rejected, each with a message: a value that is not an object, and a pair whose key
 * or target is not shaped `provider/model` or that maps a key to itself. The other pairs still apply. Chains are checked
 * once, on the merged map of every layer ({@link unchainModelKeyAliases}).
 */
export function mergeModelKeyAliases(base: ModelKeyAliases, override: unknown, note?: (message: string) => void): ModelKeyAliases {
  if (override === undefined) return base;
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    aliasProblem(note, 'ignored: the value is not an object of "provider/model": "provider/model" pairs');
    return base;
  }
  const merged: Record<string, string> = { ...base };
  for (const [recorded, counted] of Object.entries(override as Record<string, unknown>)) {
    if (!MODEL_REF_PATTERN.test(recorded)) aliasProblem(note, `"${recorded}" ignored: it is not a "provider/model" key`);
    else if (typeof counted !== 'string' || !MODEL_REF_PATTERN.test(counted)) aliasProblem(note, `"${recorded}" ignored: its target is not a "provider/model" key`);
    else if (counted === recorded) aliasProblem(note, `"${recorded}" ignored: it maps to itself`);
    else merged[recorded] = counted;
  }
  return merged;
}

/**
 * Aliases are not chained: remove every pair whose target is itself a recorded key, found on the whole map before any
 * removal, so a cycle loses every pair in it whatever the key order or the layers its pairs came from. `note` receives
 * the removed pair's recorded key with its message. Returns `aliases` itself when nothing is chained.
 */
export function unchainModelKeyAliases(aliases: ModelKeyAliases, note?: (recorded: string, message: string) => void): ModelKeyAliases {
  const chained = Object.entries(aliases).filter(([, counted]) => Object.hasOwn(aliases, counted));
  if (chained.length === 0) return aliases;
  const kept: Record<string, string> = { ...aliases };
  for (const [recorded, counted] of chained) {
    delete kept[recorded];
    aliasProblem(note && (message => note(recorded, message)),
      `"${recorded}" ignored: its target "${counted}" is itself aliased; aliases are not chained, so map "${recorded}" to the final key`);
  }
  return kept;
}

function mergeStringRecord(base: Record<string, string>, override: unknown): Record<string, string> {
  if (override && typeof override === 'object' && !Array.isArray(override)) {
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(override)) {
      if (typeof v === 'string') result[k] = v;
    }
    if (Object.keys(result).length > 0) return result;
  }
  return base;
}

function mergeStringArrayRecord(
  base: Record<string, string[]>,
  override: unknown,
): Record<string, string[]> {
  if (override && typeof override === 'object' && !Array.isArray(override)) {
    const result: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(override)) {
      if (Array.isArray(v)) {
        const filtered = v.filter((s): s is string => typeof s === 'string');
        if (filtered.length > 0) result[k] = filtered;
      }
    }
    if (Object.keys(result).length > 0) return result;
  }
  return base;
}

const VALID_ACTIVATION_MODES: ActivationMode[] = ['trigger', 'semantic', 'hybrid', 'disabled'];

function mergeActivationMode(base: ActivationMode, override: unknown): ActivationMode {
  if (typeof override === 'string' && VALID_ACTIVATION_MODES.includes(override as ActivationMode)) {
    return override as ActivationMode;
  }
  return base;
}

const VALID_EMBEDDING_DEVICES: EmbeddingDevice[] = ['auto', 'webgpu', 'cuda', 'dml', 'cpu'];

function mergeEmbeddingDevice(base: EmbeddingDevice, override: unknown): EmbeddingDevice {
  if (typeof override === 'string' && VALID_EMBEDDING_DEVICES.includes(override as EmbeddingDevice)) {
    return override as EmbeddingDevice;
  }
  return base;
}

/**
 * CP-063 — the broker's execution provider, validated by the broker's OWN parser.
 *
 * **Deliberately not modelled on {@link mergeEmbeddingDevice}.** That function checks against
 * `VALID_EMBEDDING_DEVICES`, a five-member list; the broker accepts **two**. Copying the
 * pattern against the wrong array is the concrete defect this avoids: `"dml"` would pass a
 * device check, become a typed `ExecutionProvider` no branch matches, and produce a client
 * whose declared compared core no peer can satisfy — a broker that connects and serves
 * nothing, with no wrong vector and no obvious cause.
 *
 * {@link parseExecutionProvider} is the single source of that vocabulary. It does two checks,
 * and the second earns its place: the union check rejects a typo, and a `bindingForProvider`
 * check rejects a provider that is a valid member yet still has no unique tabled binding.
 * Invalid input keeps the base value rather than throwing, matching every other merger here —
 * a malformed sams.json degrades to defaults, it does not stop SAMS from starting.
 */
function mergeExecutionProvider(base: ExecutionProvider, override: unknown): ExecutionProvider {
  if (typeof override !== 'string') return base;
  return parseExecutionProvider(override) ?? base;
}

/**
 * CP-063 — the broker's idle window, clamped **and rounded**.
 *
 * **Deliberately not plain {@link mergeNumber}**, which is the defect this avoids rather than a
 * style preference. `mergeNumber` clamps but does not round, and this value is unlike every
 * other number in this file: it is rendered onto a **command line** and parsed back by
 * `parseSupervisorArguments`, which refuses a non-integer. A `sams.json` carrying
 * `300000.5` would survive `mergeNumber` unchanged, render as `"300000.5"`, and be refused by
 * the supervisor it was meant to configure — so the observable failure would be a broker that
 * cannot start, from a config value that looked accepted.
 *
 * Rounding after clamping is safe because both bounds are integers, so the rounded result
 * cannot leave the range it was just clamped into.
 *
 * The bounds themselves are pinned by test against the broker's own derived
 * `SUPERVISOR_IDLE_SHUTDOWN_MIN_MS`/`MAX_MS`, so this layer cannot drift into accepting a value
 * the parser refuses — which would reintroduce exactly the failure described above.
 */
function mergeIdleShutdownMs(base: number, override: unknown): number {
  if (typeof override !== 'number' || !isFinite(override)) return base;
  return Math.round(Math.min(
    EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS,
    Math.max(EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS, override),
  ));
}

// ─── Config Resolution ──────────────────────────────────────

/**
 * Apply a single JSON override layer onto a config object.
 */
/**
 * Merge federation_root with special semantics (CP-028):
 * - null or false = explicitly disabled (not "use default")
 * - string = the path
 * - undefined = keep base value (not configured in this layer)
 */
function mergeFederationRoot(
  base: string | null | false | undefined,
  override: unknown,
): string | null | false | undefined {
  if (override === null || override === false) return override;
  if (typeof override === 'string' && override.length > 0) return override;
  // undefined or invalid type → keep base
  return base;
}

function applyOverrides(config: SamsConfig, overrides: Record<string, unknown>, note?: (message: string) => void): SamsConfig {
  return {
    debug: mergeBoolean(config.debug, overrides.debug),
    debug_verbose: mergeBoolean(config.debug_verbose, overrides.debug_verbose),
    hook_enabled: mergeBoolean(config.hook_enabled, overrides.hook_enabled),
    state_manager_definition: overrides.state_manager_definition === 'bundled' || overrides.state_manager_definition === 'external'
      ? overrides.state_manager_definition : config.state_manager_definition,
    activation_mode: mergeActivationMode(config.activation_mode, overrides.activation_mode),
    critical_monitor_enabled: mergeBoolean(config.critical_monitor_enabled, overrides.critical_monitor_enabled),
    injection_max_tokens: mergeNumber(config.injection_max_tokens, overrides.injection_max_tokens, 1000, 200000),
    tier1_budget_ratio: mergeNumber(config.tier1_budget_ratio, overrides.tier1_budget_ratio, 0.0, 1.0),
    tier1_budget_cap: mergeNumber(config.tier1_budget_cap, overrides.tier1_budget_cap, 0, 100000),
    index_token_budget: mergeNumber(config.index_token_budget, overrides.index_token_budget, 0, 50000),
    activation_notification_budget: mergeNumber(config.activation_notification_budget, overrides.activation_notification_budget, 100, 5000),
    file_include_patterns: mergeIncludePatterns(config.file_include_patterns, overrides.file_include_patterns),
    file_exclude_patterns: mergeExcludePatterns(config.file_exclude_patterns, overrides.file_exclude_patterns),
    file_scope_exclude_patterns: mergeExcludePatterns(config.file_scope_exclude_patterns, overrides.file_scope_exclude_patterns),
    file_scope_allow_patterns: mergeAllowPatterns(config.file_scope_allow_patterns, overrides.file_scope_allow_patterns),
    file_category_suffixes: mergeStringRecord(config.file_category_suffixes, overrides.file_category_suffixes),
    file_authority_patterns: mergeStringArrayRecord(config.file_authority_patterns, overrides.file_authority_patterns),
    file_index_code_extensions: mergeStringArray(config.file_index_code_extensions, overrides.file_index_code_extensions),
    file_index_max_bytes: Math.floor(mergeNumber(config.file_index_max_bytes, overrides.file_index_max_bytes,
      FILE_INDEX_MAX_BYTES_MIN, FILE_INDEX_MAX_BYTES_MAX)),
    sams_excluded_agents: mergeStringArray(config.sams_excluded_agents, overrides.sams_excluded_agents),
    model_predecessors: mergeModelPredecessors(config.model_predecessors, overrides.model_predecessors),
    model_key_aliases: mergeModelKeyAliases(config.model_key_aliases, overrides.model_key_aliases, note),
    state_update_agents: mergeAgentList(config.state_update_agents, overrides.state_update_agents),
    sams_search_max_results: mergeNumber(config.sams_search_max_results, overrides.sams_search_max_results, 1, 100),
    file_search_max_results: mergeNumber(config.file_search_max_results, overrides.file_search_max_results, 1, 100),
    file_search_observation_active_days: Math.floor(mergeNumber(config.file_search_observation_active_days,
      overrides.file_search_observation_active_days, 1, Number.MAX_SAFE_INTEGER)),
    file_search_observation_min_rows: Math.floor(mergeNumber(config.file_search_observation_min_rows,
      overrides.file_search_observation_min_rows, 1, Number.MAX_SAFE_INTEGER)),
    read_output_max_bytes: Math.floor(mergeNumber(config.read_output_max_bytes, overrides.read_output_max_bytes, 8192, 1048576)),
    read_full_text_max_bytes: Math.floor(mergeNumber(config.read_full_text_max_bytes, overrides.read_full_text_max_bytes, 0, 1048576)),
    repair_offers: mergeBoolean(config.repair_offers, overrides.repair_offers),
    maintenance_notice: mergeBoolean(config.maintenance_notice, overrides.maintenance_notice),
    session_search_max_results: mergeNumber(config.session_search_max_results, overrides.session_search_max_results, 1, 100),
    embedding_device: mergeEmbeddingDevice(config.embedding_device, overrides.embedding_device),
    // Computer-only values are resolved from their original layers below, never merged from a project.
    embedding_gpu_space: config.embedding_gpu_space,
    embedding_retired_spaces: config.embedding_retired_spaces,
    // CP-063: broker selection and its binding
    embedding_broker_enabled: mergeBoolean(config.embedding_broker_enabled, overrides.embedding_broker_enabled),
    embedding_broker_execution_provider: mergeExecutionProvider(
      config.embedding_broker_execution_provider, overrides.embedding_broker_execution_provider),
    embedding_broker_idle_shutdown_ms: mergeIdleShutdownMs(
      config.embedding_broker_idle_shutdown_ms, overrides.embedding_broker_idle_shutdown_ms),
    federation_root: mergeFederationRoot(config.federation_root, overrides.federation_root),
    dev_registry: mergeBoolean(config.dev_registry, overrides.dev_registry),
    // CP-027: Backup configuration
    backup_enabled: mergeBoolean(config.backup_enabled, overrides.backup_enabled),
    backup_session_interval: mergeNumber(config.backup_session_interval, overrides.backup_session_interval, 1, 100),
    backup_max_age_days: mergeNumber(config.backup_max_age_days, overrides.backup_max_age_days, 1, 365),
    backup_max_count: mergeNumber(config.backup_max_count, overrides.backup_max_count, 1, 100),
    backup_path: typeof overrides.backup_path === 'string' ? overrides.backup_path : config.backup_path,
    // CP-042: Utility decay configuration
    utility_decay_rate: mergeNumber(config.utility_decay_rate, overrides.utility_decay_rate, 0.01, 0.20),
    // CP-042: stability must decay ≤ utility rate (evidence is more durable than recency)
    stability_decay_rate: Math.min(
      mergeNumber(config.stability_decay_rate, overrides.stability_decay_rate, 0.01, 0.20),
      mergeNumber(config.utility_decay_rate, overrides.utility_decay_rate, 0.01, 0.20),
    ),
    utility_prior_mean: mergeNumber(config.utility_prior_mean, overrides.utility_prior_mean, 0.10, 0.50),
    utility_prior_strength: mergeNumber(config.utility_prior_strength, overrides.utility_prior_strength, 0.5, 10.0),
    passive_decay_interval: mergeNumber(config.passive_decay_interval, overrides.passive_decay_interval, 1, 20),
  };
}

/**
 * The host's XDG base directory (CP-stm-092 P6). OpenCode resolves these with xdg-basedir:
 * `XDG_CONFIG_HOME || <home>/.config` and `XDG_DATA_HOME || <home>/.local/share`, on every
 * platform; `||`, so an empty variable counts as unset. SAMS follows the same rule so that it
 * installs its agent and skills where the host reads them and finds the host's session database.
 */
export function hostXdgDir(
  kind: 'config' | 'data',
  environment: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return kind === 'config'
    ? (environment.XDG_CONFIG_HOME || join(home, '.config'))
    : (environment.XDG_DATA_HOME || join(home, '.local', 'share'));
}

/**
 * Resolve SAMS configuration by merging: defaults → global sams.json → project sams.json.
 *
 * @param projectPath - The project root directory
 * @returns Fully resolved SamsConfig with all fields populated
 */
export interface ConfigSource {
  layer: 'global' | 'custom' | 'project'; path: string;
  state: 'absent' | 'unreadable' | 'read'; missing_keys?: string[];
}

/** Retained contained-home keys. New file_scope_* globs only select within the admitted physical project; they keep ordinary layer precedence.
 * file_index_max_bytes (release item L, K-02) bounds work on the shared service thread, so one project cannot raise it for every window.
 * dev_registry (K-06) creates and registers a database at the workspace root, outside any one project.
 * model_key_aliases (CP-stm-126) describes the host's own provider and model IDs, which every project in the home reads. */
export const HOME_PATH_CONFIG_KEYS = ['federation_root', 'backup_path', 'file_include_patterns',
  'file_exclude_patterns', 'file_authority_patterns', 'file_index_max_bytes', 'dev_registry',
  'model_key_aliases'] as const satisfies readonly (keyof SamsConfig)[];

export interface ConfigResolveOptions {
  persist?: boolean; sources?: ConfigSource[]; homeOnlyPaths?: boolean; ignoredKeys?: string[];
  /** Receives one message per present entry the merge ignored as malformed (today `model_key_aliases` only), with its file. */
  invalidEntries?: string[];
  /** CP-stm-097 B: receives the embedding-selection layers this resolution used, for model setup's outcome preview. */
  embeddingLayers?: { value?: EmbeddingConfigLayers };
}

export function resolveConfig(
  projectPath: string,
  environment: NodeJS.ProcessEnv = process.env,
  platformOrOptions: string | ConfigResolveOptions = process.platform,
): SamsConfig {
  return typeof platformOrOptions === 'string'
    ? resolveConfigDetailed(projectPath, environment, platformOrOptions).config
    : resolveConfigDetailed(projectPath, environment, process.platform, platformOrOptions).config;
}

/** CP-stm-094 A: the config layer whose accepted `federation_root` value won the merge. */
export interface FederationRootProvenance {
  layer: 'installation' | 'custom' | 'project';
  file: string;
}

/**
 * CP-stm-094 A: {@link resolveConfig}'s single merge pass plus the provenance of its
 * `federation_root`. Provenance is carried beside the config, never as a fabricated config key,
 * so effective-config snapshots and the public return are unchanged.
 */
export function resolveConfigDetailed(
  projectPath: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  options: ConfigResolveOptions = {},
): { config: SamsConfig; federationRootSource: FederationRootProvenance | null } {
  let federationRootSource: FederationRootProvenance | null = null;
  // Mirrors mergeFederationRoot: only null/false or a nonempty string replaces the base value.
  const noteFederationRoot = (overrides: Record<string, unknown>, layer: FederationRootProvenance['layer'], file: string) => {
    const value = overrides.federation_root;
    if (value === null || value === false || (typeof value === 'string' && value.length > 0)) {
      federationRootSource = { layer, file };
    }
  };
  // One message and one `config` warning per rejected entry and file: a file read as two layers (custom equal to
  // global, in any spelling of its path) reports it once.
  const reported = new Set<string>();
  const noteInvalid = (file: string) => (message: string) => {
    const key = `${process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file)}\0${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    samsDebug.warn('config', message, { file });
    options.invalidEntries?.push(`${file}: ${message}`);
  };
  let config: SamsConfig = { ...CONFIG_DEFAULTS,
    embedding_broker_execution_provider: defaultEmbeddingBrokerExecutionProvider(platform) };
  // The last file to declare each accepted `model_key_aliases` pair, a repeated identical pair included, for the single
  // chain check after all layers have merged.
  const aliasSource = new Map<string, string>();
  const apply = (overrides: Record<string, unknown>, file: string) => {
    config = applyOverrides(config, overrides, noteInvalid(file));
    const declared = overrides.model_key_aliases;
    if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return;
    for (const [recorded, counted] of Object.entries(declared as Record<string, unknown>)) {
      if (Object.hasOwn(config.model_key_aliases, recorded) && config.model_key_aliases[recorded] === counted) aliasSource.set(recorded, file);
    }
  };
  let customLayer: Record<string, unknown> | null = null;
  let customPath: string | null = null;
  let projectOverrides: Record<string, unknown> | null = null;

  // 1. Global config: {XDG_CONFIG_HOME || <home>/.config}/opencode/sams.json, as the host resolves it
  const xdgConfigHome = hostXdgDir('config', environment);
  const globalConfigDir = join(xdgConfigHome, 'opencode');
  const globalPath = join(globalConfigDir, 'sams.json');
  let globalOverrides = readJsonFile(globalPath);

  // CP-022.14: Use OPENCODE_CONFIG_DIR when available for auto-creation target
  const opencodeConfigDir = environment.OPENCODE_CONFIG_DIR;
  const autoCreateDir = opencodeConfigDir ?? globalConfigDir;
  const autoCreatePath = join(autoCreateDir, 'sams.json');

  // Native hosts keep reviewed config read-only. Virtual create/backfill matches v1
  // when its best-effort writes succeed; malformed files and project overrides stay raw.
  if (options.persist === false) {
    const layer = (name: ConfigSource['layer'], path: string, create: boolean, fill: boolean) => {
      const raw = readJsonFile(path), present = existsSync(path);
      options.sources?.push({ layer: name, path, state: raw ? 'read' : present ? 'unreadable' : 'absent',
        ...(raw ? { missing_keys: Object.keys(CONFIG_DEFAULTS).filter(key => !(key in raw)) } : {}) });
      const overrides = raw ? (fill ? { ...DEFAULT_SAMS_JSON, ...raw } : raw)
        : !present && create ? DEFAULT_SAMS_JSON : null;
      if (overrides) {
        const effective = { ...overrides };
        if (options.homeOnlyPaths && name !== 'global') for (const key of HOME_PATH_CONFIG_KEYS) {
          const homePath = (file: string) => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
          if (raw && homePath(path) !== homePath(globalPath) && Object.hasOwn(raw, key)
            && !options.ignoredKeys?.includes(key)) options.ignoredKeys?.push(key);
          delete (effective as Record<string, unknown>)[key];
        }
         apply(effective, path);
         noteFederationRoot(effective, name === 'global' ? 'installation' : name, path);
         return effective;
       }
       return null;
     };
    globalOverrides = layer('global', globalPath, !opencodeConfigDir, true);
    if (opencodeConfigDir) {
      customPath = autoCreatePath;
      customLayer = layer('custom', autoCreatePath, true, true);
    }
    projectOverrides = layer('project', join(projectPath, 'sams.json'), false, false);
  } else {

  if (!globalOverrides && !opencodeConfigDir) {
    // No global config and no custom dir — auto-create at XDG location (CP-022.01)
    // CRITICAL: Only create if file genuinely doesn't exist. If readJsonFile returned
    // null for an EXISTING file (malformed JSON, transient I/O error), never overwrite
    // the user's config with defaults — that would silently disable debug logging etc.
    if (!existsSync(globalPath)) {
      createDefaultSamsConfig(globalPath);
      globalOverrides = readJsonFile(globalPath);
    }
  } else if (globalOverrides) {
    // Existing config — backfill any missing default keys (e.g., backup settings added in CP-027)
    backfillConfigDefaults(globalPath);
    globalOverrides = readJsonFile(globalPath); // Re-read after backfill
  }
  if (globalOverrides) {
    apply(globalOverrides, globalPath);
    noteFederationRoot(globalOverrides, 'installation', globalPath);
  }

  // 2. CP-022.14: OPENCODE_CONFIG_DIR/sams.json (overrides global, below project)
  if (opencodeConfigDir) {
    customPath = join(opencodeConfigDir, 'sams.json');
    let customOverrides = readJsonFile(customPath);
    if (!customOverrides && !existsSync(customPath)) {
      // Auto-create only if file truly doesn't exist (same protection as global path)
      createDefaultSamsConfig(customPath);
      customOverrides = readJsonFile(customPath);
    } else if (customOverrides) {
      // Existing config — backfill missing default keys
      backfillConfigDefaults(customPath);
      customOverrides = readJsonFile(customPath);
    }
    if (customOverrides) {
      customLayer = customOverrides;
      apply(customOverrides, customPath);
      noteFederationRoot(customOverrides, 'custom', customPath);
    }
  }

  // 3. Project config: {projectPath}/sams.json (highest priority)
  const projectJsonPath = join(projectPath, 'sams.json');
  projectOverrides = readJsonFile(projectJsonPath);
  if (projectOverrides) {
    apply(projectOverrides, projectJsonPath);
    noteFederationRoot(projectOverrides, 'project', projectJsonPath);
  }
  }
  config = { ...config, model_key_aliases: unchainModelKeyAliases(config.model_key_aliases,
    (recorded, message) => noteInvalid(aliasSource.get(recorded) ?? globalPath)(message)) };

  const modeLayers = { global: globalOverrides, custom: customLayer,
    project: projectOverrides, brokerEnabled: config.embedding_broker_enabled, platform };
  if (options.embeddingLayers) options.embeddingLayers.value = Object.freeze({ ...modeLayers, globalPath, customPath });
  const initialMode = resolveEmbeddingMode(modeLayers);
  const facts = shouldReadGpuFacts(platform, initialMode)
    ? readDefaultSelectionFacts(platform, { environment }) : undefined;
  const defaults = defaultEmbeddingSelection(platform, facts);
  const mode = resolveEmbeddingMode({ ...modeLayers, defaultSelection: defaults });
  const { selection: spaces, gpuSpaceExplicit } = resolveEmbeddingSpaceSelectionDetail({ global: globalOverrides, custom: customLayer }, platform, defaults);
  // The merged project's CPU key must not leak back into provider selection.
  config = { ...config, embedding_gpu_space: spaces.gpuSpace, embedding_retired_spaces: spaces.retiredSpaces,
    embedding_gpu_space_explicit: gpuSpaceExplicit,
    embedding_mode: mode.mode, embedding_mode_source: mode.source,
    embedding_mode_anomaly: mode.anomaly, embedding_mode_key: mode.key,
    ...(facts ? { embedding_default_selection: Object.freeze({ selection: defaults, facts }) } : {}),
    embedding_mode_config_file: mode.source === 'custom' && customPath ? customPath : globalPath,
    embedding_broker_execution_provider: config.embedding_broker_enabled
      ? mode.mode === 'cpu_only' ? 'cpu' : 'webgpu' : config.embedding_broker_execution_provider,
    embedding_device: config.embedding_broker_enabled ? config.embedding_device
      : mode.mode === 'cpu_only' ? 'cpu' : 'webgpu' };

  return { config, federationRootSource };
}

/**
 * CONFIG keys that were formerly seeded into project_meta (CP-050 Change 3).
 *
 * These are the 20 Category-A "CONFIG-MIRROR" keys (the user authors them by editing
 * sams.json — the Authorship Test, SPEC §2.4). Under CP-050 they are NO LONGER stored
 * in project_meta; runtime authority is the in-memory resolvedConfig threaded to
 * consumers (DD-L1/DD-L3). A portable mirror lives in effective_config_snapshot.
 *
 * Single source of truth so the cleanup-DELETE list, the (removed) seed list, and the
 * verification gate cannot drift (DD-N4 / Opus F8).
 */
export const CONFIG_PROJECT_META_KEYS: readonly string[] = [
  'hook_enabled',
  'activation_mode',
  'injection_max_tokens',
  'tier1_budget_ratio',
  'tier1_budget_cap',
  'index_token_budget',
  'activation_notification_budget',
  'sams_search_max_results',
  'file_search_max_results',
  'session_search_max_results',
  'sams_excluded_agents',
  'state_update_agents',
  'file_include_patterns',
  'file_exclude_patterns',
  'embedding_device',
  'utility_decay_rate',
  'stability_decay_rate',
  'utility_prior_mean',
  'utility_prior_strength',
  'passive_decay_interval',
] as const;

/**
 * Non-config keys also swept from project_meta by the CP-050 cleanup:
 * - `cross_project_score_multiplier`: unused override seam; now constant-only (DD-L8).
 * - `schema_version`: vestigial — real version authority is the schema_migrations table
 *   via getCurrentVersion(); project_meta.schema_version has zero readers (Change 5).
 */
const CLEANUP_EXTRA_PROJECT_META_KEYS: readonly string[] = [
  'cross_project_score_multiplier',
  'schema_version',
];

/**
 * Write the full effective config to the effective_config_snapshot table (CP-050 Change 2).
 *
 * This is a DIAGNOSTIC / PORTABILITY MIRROR — regenerated every startup. It is
 * authoritative ONLY for cross-project reads against a remote DB (getDecayConfig's
 * no-config path); it is NEVER read by the local decision path (local reads the
 * in-memory resolvedConfig). Carrying the whole config makes sams.db self-contained and
 * federatable even if sams.json is lost (SPEC §8.2 portability).
 *
 * FULL-REPLACE semantics (DD-N2): the table is cleared and rewritten in one transaction,
 * so a key removed from a future SamsConfig leaves no stale row. Keys are iterated
 * programmatically from the resolved config (NOT a manual list) so a new SamsConfig field
 * cannot be silently omitted. Non-scalar values (arrays/records) are JSON-encoded;
 * `undefined` fields (e.g. an unset federation_root) and functions are skipped.
 *
 * Serialization note (CP-050 audit F13/Kimi): `null` scalars serialize to the string
 * `"null"`. Today's only remote reader (getDecayConfig) reads numeric decay fields —
 * `Number("null")` is NaN, so it correctly falls through. A FUTURE remote reader of a
 * nullable string field (e.g. `backup_path`) would receive the string `"null"`, not the
 * value `null`, and must handle that.
 *
 * The transaction wrapper is LOAD-BEARING for concurrent-remote-read safety (INFO-1): a
 * cross-project rater opening this DB while it is being rewritten sees the last committed
 * (complete) snapshot under WAL, never an empty/torn table. Do NOT unwrap.
 */
export function writeEffectiveConfigSnapshot(db: Database, config: SamsConfig): void {
  // M-1 (CP-050 audit): make the writer self-sufficient. A failed migration v8 is non-fatal
  // (index.ts logs and continues), but the DELETE below would then throw "no such table"
  // and kill plugin init. CREATE IF NOT EXISTS decouples the writer from migration
  // ordering/success. Same DDL as core/schema.ts CORE_DDL.
  db.exec(`
    CREATE TABLE IF NOT EXISTS effective_config_snapshot (
        key            TEXT PRIMARY KEY,
        value          TEXT NOT NULL,
        regenerated_at TEXT NOT NULL DEFAULT (datetime('now'))
    ) STRICT;
  `);
  const insert = db.prepare(
    `INSERT INTO effective_config_snapshot (key, value, regenerated_at) VALUES (?, ?, datetime('now'))`,
  );
  const replaceAll = db.transaction(() => {
    db.exec('DELETE FROM effective_config_snapshot');
    for (const [key, value] of Object.entries(config)) {
      if (value === undefined || typeof value === 'function') continue; // non-serializable
      const serialized = value !== null && typeof value === 'object'
        ? JSON.stringify(value) // arrays + records
        : String(value);        // scalars (string/number/boolean); null → "null" (see note above)
      insert.run(key, serialized);
    }
  });
  replaceAll();
}

/**
 * Remove CONFIG keys (and swept extras) from project_meta (CP-050 Change 3 cleanup-DELETE).
 *
 * After Change 1 threads resolvedConfig to all local consumers, these keys are no longer
 * read from project_meta, so the rows are dead. This removes them from existing databases.
 *
 * CRITICAL sequencing (DD-N4): in initializePlugin this MUST run AFTER
 * writeEffectiveConfigSnapshot (the portable snapshot must exist before the legacy rows
 * are removed — closes the crash window) and AFTER the seed-strip (so the deleted rows are
 * not re-INSERT-OR-IGNORE'd on the same startup). It is NOT part of the additive migration.
 * Idempotent (explicit IN(...) list, never LIKE/prefix) — safe to run every startup.
 * Identity / counter / cursor / lifecycle (migration_status) keys are never touched.
 *
 * @returns number of rows deleted
 */
export function pruneConfigFromProjectMeta(db: Database): number {
  const keys = [...CONFIG_PROJECT_META_KEYS, ...CLEANUP_EXTRA_PROJECT_META_KEYS];
  const placeholders = keys.map(() => '?').join(', ');
  const result = db.prepare(
    `DELETE FROM project_meta WHERE key IN (${placeholders})`,
  ).run(...keys);
  return result.changes;
}

// ─── Runtime Decay Config Reader ────────────────────────────

/** Resolved decay configuration (CP-042). Sourced from the in-memory resolvedConfig
 *  locally; from effective_config_snapshot / legacy project_meta for remote reads (CP-050). */
export interface DecayConfig {
  utility_decay_rate: number;
  stability_decay_rate: number;
  utility_prior_mean: number;
  utility_prior_strength: number;
  passive_decay_interval: number;
}

/**
 * Read CP-042 decay configuration — dual-mode (CP-050 DD-N3).
 *
 * LOCAL authority (config provided): return the decay fields directly from the in-memory
 * resolvedConfig — NO DB read. This is the true sams.json-authoritative path; all four
 * local consumers MUST pass `config` (pipeline.ts, read/search.ts, read/feedback.ts,
 * lifecycle/maintenance.ts).
 *
 * REMOTE / legacy (config absent — only the cross-project rating recursion at
 * feedback.ts and test paths): resolve per key through the fallback chain
 *   effective_config_snapshot → project_meta (legacy pre-CP-050 rows) → compiled constants.
 * The snapshot read is wrapped in try/catch because a pre-CP-050 / fresh remote DB has no
 * such table (SQLite throws "no such table", it does not return null — Kimi FM-2.2). The
 * project_meta legacy layer preserves a non-migrated remote project's real decay config
 * (Rev 3 fix #2). A samsDebug.warn fires whenever the chain reaches the constants fallback
 * so the silent-wrong-decay window is observable (Kimi FM-2.1).
 *
 * NOTE (CP-050): config is NEVER sourced from project_meta on the local decision path.
 */
export function getDecayConfig(db: Database, config?: SamsConfig): DecayConfig {
  // LOCAL authority path — in-memory config, no DB read (DD-L3).
  if (config) {
    return {
      utility_decay_rate: config.utility_decay_rate,
      stability_decay_rate: config.stability_decay_rate,
      utility_prior_mean: config.utility_prior_mean,
      utility_prior_strength: config.utility_prior_strength,
      passive_decay_interval: config.passive_decay_interval,
    };
  }

  // REMOTE / legacy path — snapshot → project_meta (legacy) → constants.
  const readKey = (table: string, key: string): number | null => {
    const row = db.query<{ value: string }, [string]>(
      `SELECT value FROM ${table} WHERE key = ?`,
    ).get(key);
    if (row) {
      const parsed = Number(row.value);
      if (isFinite(parsed)) return parsed;
    }
    return null;
  };

  // Layer 1: effective_config_snapshot (the portable CP-050 carrier). A pre-CP-050 /
  // fresh remote DB lacks the table → SQLite throws; treat as "snapshot unavailable".
  let snapshotAvailable = true;
  const fromSnapshot = (key: string): number | null => {
    if (!snapshotAvailable) return null;
    try {
      return readKey('effective_config_snapshot', key);
    } catch {
      snapshotAvailable = false; // "no such table" — stop probing the snapshot
      return null;
    }
  };

  let reachedConstants = false;
  const resolve = (key: string, fallback: number): number => {
    const fromSnap = fromSnapshot(key);
    if (fromSnap !== null) return fromSnap;
    const fromLegacy = readKey('project_meta', key); // legacy pre-CP-050 config rows
    if (fromLegacy !== null) return fromLegacy;
    reachedConstants = true;
    return fallback;
  };

  const decay: DecayConfig = {
    utility_decay_rate: resolve('utility_decay_rate', UTILITY_DECAY_RATE),
    stability_decay_rate: resolve('stability_decay_rate', STABILITY_DECAY_RATE),
    utility_prior_mean: resolve('utility_prior_mean', UTILITY_PRIOR_MEAN),
    utility_prior_strength: resolve('utility_prior_strength', UTILITY_PRIOR_STRENGTH),
    passive_decay_interval: resolve('passive_decay_interval', PASSIVE_DECAY_INTERVAL),
  };

  if (reachedConstants) {
    samsDebug.warn('config', 'getDecayConfig fell back to compiled constants (no snapshot/legacy decay config) — silent-wrong-decay window for this DB', {
      dbFilename: (db as { filename?: string }).filename ?? 'unknown',
      snapshotAvailable,
    });
  }

  return decay;
}

/** Re-export defaults for testing */
export { CONFIG_DEFAULTS };
