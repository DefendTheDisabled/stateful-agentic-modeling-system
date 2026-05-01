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
 * ⚠ Resolved config is seeded into project_meta for runtime access
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { samsDebug } from '../core/debug.js';
import { join, dirname } from 'node:path';
import { Database } from 'bun:sqlite';
import type { ActivationMode, EmbeddingDevice } from '../types.js';
import {
  DEFAULT_MAX_INJECTION_TOKENS,
  DEFAULT_ACTIVATION_MODE,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INDEX_CODE_EXTENSIONS,
  ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  SESSION_SEARCH_MAX_RESULTS,
  DEFAULT_EMBEDDING_DEVICE,
  BACKUP_SESSION_INTERVAL,
  BACKUP_MAX_AGE_DAYS,
  BACKUP_MAX_COUNT,
  UTILITY_DECAY_RATE,
  STABILITY_DECAY_RATE,
  UTILITY_PRIOR_MEAN,
  UTILITY_PRIOR_STRENGTH,
  PASSIVE_DECAY_INTERVAL,
} from '../constants.js';

// ─── SamsConfig Interface ────────────────────────────────────

/** Resolved SAMS configuration (§2.4). All fields have defaults. */
export interface SamsConfig {
  /** Enable debug logging (default: false). Also enabled by SAMS_DEBUG env var. */
  debug: boolean;
  /** Enable verbose (DEBUG-level) logging (default: false). Also enabled by SAMS_DEBUG=verbose. */
  debug_verbose: boolean;
  /** Master switch for SAMS hooks (default: true) */
  hook_enabled: boolean;
  /** Activation detection mode (default: 'hybrid') */
  activation_mode: ActivationMode;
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
  /** File exclude patterns */
  file_exclude_patterns: string[];
  /** File category suffix mappings */
  file_category_suffixes: Record<string, string>;
  /** File authority patterns */
  file_authority_patterns: Record<string, string[]>;
  /** Code file extensions to index (default: []) */
  file_index_code_extensions: string[];
  /** Agents excluded from all SAMS functionality (default: []) */
  sams_excluded_agents: string[];
  /** Agents with state-update write privilege (default: ['state-manager']) */
  state_update_agents: string[];
  /** Max results for sams_search (default: 10) */
  sams_search_max_results: number;
  /** Max results for file_search (default: 8) */
  file_search_max_results: number;
  /** Max results for session_search (default: 20) */
  session_search_max_results: number;
  /** Embedding inference device (default: 'auto' → CUDA → DML → CPU) */
  embedding_device: EmbeddingDevice;
  /** Federation root path. String = path, null/false = disabled, undefined = use env/walk-up (CP-028) */
  federation_root: string | null | false | undefined;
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

// ─── Defaults ────────────────────────────────────────────────

const CONFIG_DEFAULTS: SamsConfig = {
  debug: false,
  debug_verbose: false,
  hook_enabled: true,
  activation_mode: DEFAULT_ACTIVATION_MODE,
  injection_max_tokens: DEFAULT_MAX_INJECTION_TOKENS,
  tier1_budget_ratio: 0.25,
  tier1_budget_cap: 6000,
  index_token_budget: 5000,
  activation_notification_budget: ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  file_include_patterns: [...DEFAULT_FILE_INCLUDE_PATTERNS],
  file_exclude_patterns: [...DEFAULT_FILE_EXCLUDE_PATTERNS],
  file_category_suffixes: { ...DEFAULT_FILE_CATEGORY_SUFFIXES },
  file_authority_patterns: { ...DEFAULT_FILE_AUTHORITY_PATTERNS },
  file_index_code_extensions: [...DEFAULT_FILE_INDEX_CODE_EXTENSIONS],
  sams_excluded_agents: [],
  state_update_agents: ['state-manager'],
  sams_search_max_results: 10,
  file_search_max_results: 8,
  session_search_max_results: SESSION_SEARCH_MAX_RESULTS,
  embedding_device: DEFAULT_EMBEDDING_DEVICE,
  federation_root: undefined,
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
  activation_mode: 'hybrid',
  // state_update_agents intentionally omitted — triggers setup prompt on first run.
  // State-manager is always implicitly included regardless of this setting.
  sams_excluded_agents: [] as string[],
  injection_max_tokens: 25000,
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

function applyOverrides(config: SamsConfig, overrides: Record<string, unknown>): SamsConfig {
  return {
    debug: mergeBoolean(config.debug, overrides.debug),
    debug_verbose: mergeBoolean(config.debug_verbose, overrides.debug_verbose),
    hook_enabled: mergeBoolean(config.hook_enabled, overrides.hook_enabled),
    activation_mode: mergeActivationMode(config.activation_mode, overrides.activation_mode),
    injection_max_tokens: mergeNumber(config.injection_max_tokens, overrides.injection_max_tokens, 1000, 200000),
    tier1_budget_ratio: mergeNumber(config.tier1_budget_ratio, overrides.tier1_budget_ratio, 0.0, 1.0),
    tier1_budget_cap: mergeNumber(config.tier1_budget_cap, overrides.tier1_budget_cap, 0, 100000),
    index_token_budget: mergeNumber(config.index_token_budget, overrides.index_token_budget, 0, 50000),
    activation_notification_budget: mergeNumber(config.activation_notification_budget, overrides.activation_notification_budget, 100, 5000),
    file_include_patterns: mergeStringArray(config.file_include_patterns, overrides.file_include_patterns),
    file_exclude_patterns: mergeStringArray(config.file_exclude_patterns, overrides.file_exclude_patterns),
    file_category_suffixes: mergeStringRecord(config.file_category_suffixes, overrides.file_category_suffixes),
    file_authority_patterns: mergeStringArrayRecord(config.file_authority_patterns, overrides.file_authority_patterns),
    file_index_code_extensions: mergeStringArray(config.file_index_code_extensions, overrides.file_index_code_extensions),
    sams_excluded_agents: mergeStringArray(config.sams_excluded_agents, overrides.sams_excluded_agents),
    state_update_agents: mergeStringArray(config.state_update_agents, overrides.state_update_agents),
    sams_search_max_results: mergeNumber(config.sams_search_max_results, overrides.sams_search_max_results, 1, 100),
    file_search_max_results: mergeNumber(config.file_search_max_results, overrides.file_search_max_results, 1, 100),
    session_search_max_results: mergeNumber(config.session_search_max_results, overrides.session_search_max_results, 1, 100),
    embedding_device: mergeEmbeddingDevice(config.embedding_device, overrides.embedding_device),
    federation_root: mergeFederationRoot(config.federation_root, overrides.federation_root),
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
 * Resolve SAMS configuration by merging: defaults → global sams.json → project sams.json.
 *
 * @param projectPath - The project root directory
 * @returns Fully resolved SamsConfig with all fields populated
 */
export function resolveConfig(projectPath: string): SamsConfig {
  let config: SamsConfig = { ...CONFIG_DEFAULTS };

  // 1. Global config: {XDG_CONFIG_HOME}/opencode/sams.json
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
    || (process.platform === 'win32'
      ? (process.env.APPDATA ?? join(process.env.HOME ?? '', 'AppData', 'Roaming'))
      : join(process.env.HOME ?? '', '.config'));
  const globalConfigDir = join(xdgConfigHome, 'opencode');
  const globalPath = join(globalConfigDir, 'sams.json');
  let globalOverrides = readJsonFile(globalPath);

  // CP-022.14: Use OPENCODE_CONFIG_DIR when available for auto-creation target
  const opencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const autoCreateDir = opencodeConfigDir ?? globalConfigDir;
  const autoCreatePath = join(autoCreateDir, 'sams.json');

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
    config = applyOverrides(config, globalOverrides);
  }

  // 2. CP-022.14: OPENCODE_CONFIG_DIR/sams.json (overrides global, below project)
  if (opencodeConfigDir) {
    const customPath = join(opencodeConfigDir, 'sams.json');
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
      config = applyOverrides(config, customOverrides);
    }
  }

  // 3. Project config: {projectPath}/sams.json (highest priority)
  const projectJsonPath = join(projectPath, 'sams.json');
  const projectOverrides = readJsonFile(projectJsonPath);
  if (projectOverrides) {
    config = applyOverrides(config, projectOverrides);
  }

  return config;
}

/**
 * Seed resolved config values into project_meta table.
 * Only seeds keys that affect runtime behavior and aren't already set.
 */
export function seedConfigToProjectMeta(db: Database, config: SamsConfig): void {
  const configEntries: [string, string][] = [
    ['hook_enabled', String(config.hook_enabled)],
    ['activation_mode', config.activation_mode],
    ['injection_max_tokens', String(config.injection_max_tokens)],
    ['tier1_budget_ratio', String(config.tier1_budget_ratio)],
    ['tier1_budget_cap', String(config.tier1_budget_cap)],
    ['index_token_budget', String(config.index_token_budget)],
    ['activation_notification_budget', String(config.activation_notification_budget)],
    ['sams_search_max_results', String(config.sams_search_max_results)],
    ['file_search_max_results', String(config.file_search_max_results)],
    ['session_search_max_results', String(config.session_search_max_results)],
    ['sams_excluded_agents', JSON.stringify(config.sams_excluded_agents)],
    ['state_update_agents', JSON.stringify(config.state_update_agents)],
    ['file_include_patterns', JSON.stringify(config.file_include_patterns)],
    ['file_exclude_patterns', JSON.stringify(config.file_exclude_patterns)],
    ['embedding_device', config.embedding_device],
    // CP-042: Utility decay configuration — runtime callers read from project_meta
    ['utility_decay_rate', String(config.utility_decay_rate)],
    ['stability_decay_rate', String(config.stability_decay_rate)],
    ['utility_prior_mean', String(config.utility_prior_mean)],
    ['utility_prior_strength', String(config.utility_prior_strength)],
    ['passive_decay_interval', String(config.passive_decay_interval)],
  ];

  const stmt = db.prepare(
    `INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))`,
  );

  for (const [key, value] of configEntries) {
    stmt.run(key, value);
  }
}

// ─── Runtime Decay Config Reader ────────────────────────────

/** Resolved decay configuration from project_meta (CP-042 audit fix). */
export interface DecayConfig {
  utility_decay_rate: number;
  stability_decay_rate: number;
  utility_prior_mean: number;
  utility_prior_strength: number;
  passive_decay_interval: number;
}

/**
 * Read CP-042 decay configuration from project_meta at runtime.
 * Falls back to compiled constants if keys are missing.
 *
 * This is the ONLY correct way to read decay config — importing constants
 * directly bypasses sams.json overrides seeded into project_meta.
 */
export function getDecayConfig(db: Database): DecayConfig {
  const get = (key: string, fallback: number): number => {
    const row = db.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get(key);
    if (row) {
      const parsed = Number(row.value);
      if (isFinite(parsed)) return parsed;
    }
    return fallback;
  };
  return {
    utility_decay_rate: get('utility_decay_rate', UTILITY_DECAY_RATE),
    stability_decay_rate: get('stability_decay_rate', STABILITY_DECAY_RATE),
    utility_prior_mean: get('utility_prior_mean', UTILITY_PRIOR_MEAN),
    utility_prior_strength: get('utility_prior_strength', UTILITY_PRIOR_STRENGTH),
    passive_decay_interval: get('passive_decay_interval', PASSIVE_DECAY_INTERVAL),
  };
}

/** Re-export defaults for testing */
export { CONFIG_DEFAULTS };
