/**
 * Tests for sams.json config resolution (§2.4).
 */

import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  resolveConfig,
  writeEffectiveConfigSnapshot,
  getDecayConfig,
  pruneConfigFromProjectMeta,
  CONFIG_PROJECT_META_KEYS,
  CONFIG_DEFAULTS,
} from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import {
  UTILITY_DECAY_RATE,
  STABILITY_DECAY_RATE,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS,
  DEFAULT_FILE_SCOPE_ALLOW_PATTERNS,
  DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS,
  EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS,
  EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS,
  INDEX_TOKEN_BUDGET,
} from '../../src/constants.js';
// CP-063: the broker-side values these host-safe literals are pinned against, plus the parser
// the clamped result must satisfy. Importing them is what makes the drift guard real.
import {
  SUPERVISOR_IDLE_SHUTDOWN_MAX_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MIN_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MS,
} from '../../src/embedding/broker/constants.js';
import { parseSupervisorArguments } from '../../src/embedding/broker/supervisor.js';
import { samsDebug } from '../../src/core/debug.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { Database } from 'bun:sqlite';

// ─── Helpers ────────────────────────────────────────────────

function createTempDir(suffix: string): string {
  const dir = join(tmpdir(), `sams-config-test-${suffix}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function removeTempDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function resolveTestConfig(projectPath: string, xdgConfigHome = join(projectPath, 'fake-config'), platform?: string): SamsConfig {
  return resolveConfig(projectPath, {
    XDG_CONFIG_HOME: xdgConfigHome,
    HOME: join(xdgConfigHome, 'home'),
  }, platform);
}

// ─── resolveConfig Tests ────────────────────────────────────

describe('resolveConfig', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  test('returns defaults when no config files exist', () => {
    tempDir = createTempDir('no-config');
    // Point XDG_CONFIG_HOME to a non-existent path to prevent global file interference
    const config = resolveTestConfig(tempDir);

    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('disabled'); // CP-047: default hibernates Mode 2
    expect(config.critical_monitor_enabled).toBe(true); // CP-047 Rev 3: monitor default-ON (orthogonal)
    expect(config.injection_max_tokens).toBe(25000);
    expect(config.tier1_budget_ratio).toBe(0.25);
    expect(config.tier1_budget_cap).toBe(6000);
    // CP-stm-085 B14: the index allotment default rose from 5,000 to 8,000 in BOTH homes
    // (constants.ts and this resolver); tier1_budget_ratio/cap above remain parsed only for
    // compatibility — Stage 2 selection no longer reads them.
    expect(config.index_token_budget).toBe(8000);
    expect(CONFIG_DEFAULTS.index_token_budget).toBe(INDEX_TOKEN_BUDGET);
    expect(INDEX_TOKEN_BUDGET).toBe(8000);
    expect(config.sams_excluded_agents).toEqual([]);
    expect(config.state_update_agents).toEqual(['state-manager']);
    expect(config.sams_search_max_results).toBe(10);
    expect(config.file_search_max_results).toBe(8);
  });

  test("accepts and round-trips activation_mode 'disabled' (CP-047, Test Spec 4)", () => {
    tempDir = createTempDir('disabled-mode');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      activation_mode: 'disabled',
    }));

    const config = resolveTestConfig(tempDir);
    expect(config.activation_mode).toBe('disabled');
  });

  test('reads project sams.json overrides', () => {
    tempDir = createTempDir('project-config');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: false,
      activation_mode: 'trigger',
      injection_max_tokens: 50000,
      index_token_budget: 5000,
      sams_excluded_agents: ['associate-fresh', 'associate-kimi'],
    }));

    const config = resolveTestConfig(tempDir);

    expect(config.hook_enabled).toBe(false);
    expect(config.activation_mode).toBe('trigger');
    expect(config.injection_max_tokens).toBe(50000);
    expect(config.index_token_budget).toBe(5000); // CP-stm-085: an explicit 5,000 stays 5,000, not the new 8,000 default
    expect(config.sams_excluded_agents).toEqual(['associate-fresh', 'associate-kimi']);
    // Non-overridden keys should retain defaults
    expect(config.tier1_budget_ratio).toBe(0.25);
    expect(config.state_update_agents).toEqual(['state-manager']);
  });

  test('reads global sams.json overrides', () => {
    tempDir = createTempDir('global-config');
    const configDir = join(tempDir, 'config', 'opencode');
    mkdirSync(configDir, { recursive: true });

    writeFileSync(join(configDir, 'sams.json'), JSON.stringify({
      activation_mode: 'semantic',
      sams_search_max_results: 20,
      index_token_budget: 50000,
    }));

    const projectDir = join(tempDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    const config = resolveTestConfig(projectDir, join(tempDir, 'config'));

    expect(config.activation_mode).toBe('semantic');
    expect(config.sams_search_max_results).toBe(20);
    expect(config.index_token_budget).toBe(50000); // explicit ceiling value from the global layer
    expect(config.hook_enabled).toBe(true); // default
  });

  test('project overrides global overrides defaults', () => {
    tempDir = createTempDir('merge-order');
    const configDir = join(tempDir, 'config', 'opencode');
    mkdirSync(configDir, { recursive: true });

    // Global: set activation_mode to 'semantic'
    writeFileSync(join(configDir, 'sams.json'), JSON.stringify({
      activation_mode: 'semantic',
      injection_max_tokens: 30000,
      index_token_budget: 50000,
    }));

    // Project: override activation_mode to 'trigger' (overrides global)
    const projectDir = join(tempDir, 'project');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'sams.json'), JSON.stringify({
      activation_mode: 'trigger',
      index_token_budget: 0, // explicit off: a falsy value is still an explicit value
    }));

    const config = resolveTestConfig(projectDir, join(tempDir, 'config'));

    expect(config.activation_mode).toBe('trigger');     // project wins
    expect(config.injection_max_tokens).toBe(30000);    // global applies
    expect(config.index_token_budget).toBe(0);          // project's explicit 0 wins over global 50000 and the 8000 default
    expect(config.hook_enabled).toBe(true);             // default
  });

  test('handles malformed JSON gracefully', () => {
    tempDir = createTempDir('malformed');
    writeFileSync(join(tempDir, 'sams.json'), 'this is not json {{{');

    const config = resolveTestConfig(tempDir);

    // Should get defaults
    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('disabled'); // CP-047
  });

  test('handles partial/invalid types gracefully', () => {
    tempDir = createTempDir('bad-types');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: 'not-a-bool',          // invalid: not boolean or 'true'/'false'
      activation_mode: 'invalid_mode',     // invalid enum
      injection_max_tokens: 'not-a-number', // invalid type
      index_token_budget: 'eight thousand', // invalid type
      sams_excluded_agents: 'not-an-array', // invalid type
    }));

    const config = resolveTestConfig(tempDir);

    // All should fall back to defaults
    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('disabled'); // CP-047
    expect(config.injection_max_tokens).toBe(25000);
    expect(config.index_token_budget).toBe(8000); // the Stage 2 default, not the old 5000
    expect(config.sams_excluded_agents).toEqual([]);
  });

  test('clamps numeric values to valid ranges', () => {
    tempDir = createTempDir('clamp');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      injection_max_tokens: 999999,  // above max 200000
      tier1_budget_ratio: 5.0,       // above max 1.0
      index_token_budget: 60000,     // above max 50000
      sams_search_max_results: 0,    // below min 1
    }));

    const config = resolveTestConfig(tempDir);

    expect(config.injection_max_tokens).toBe(200000);
    expect(config.tier1_budget_ratio).toBe(1.0);
    expect(config.index_token_budget).toBe(50000); // CP-stm-085 B14: parser range 0–50,000 unchanged
    expect(config.sams_search_max_results).toBe(1);
  });

  test('accepts string booleans "true"/"false"', () => {
    tempDir = createTempDir('string-bool');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: 'false',
    }));

    const config = resolveTestConfig(tempDir);
    expect(config.hook_enabled).toBe(false);
  });

  test('merges file_category_suffixes as record', () => {
    tempDir = createTempDir('record-merge');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_category_suffixes: {
        todo_registry: '.custom-registry',
        roadmap: '.custom-roadmap',
      },
    }));

    const config = resolveTestConfig(tempDir);
    expect(config.file_category_suffixes.todo_registry).toBe('.custom-registry');
    expect(config.file_category_suffixes.roadmap).toBe('.custom-roadmap');
  });
});

// ─── CP-047 Rev 3: critical_monitor_enabled config (Test Spec 6) ─────────────

describe('CP-047 Rev 3 — critical_monitor_enabled config', () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  function resolveWith(json: Record<string, unknown> | null): SamsConfig {
    tempDir = createTempDir('crit-monitor');
    if (json) writeFileSync(join(tempDir, 'sams.json'), JSON.stringify(json));
    return resolveTestConfig(tempDir);
  }

  test('defaults to true when unset; activation_mode default stays disabled (orthogonal)', () => {
    const config = resolveWith(null);
    expect(config.critical_monitor_enabled).toBe(true);
    expect(config.activation_mode).toBe('disabled'); // semantic stays hibernated independently
  });

  test('explicit false from sams.json is honored', () => {
    expect(resolveWith({ critical_monitor_enabled: false }).critical_monitor_enabled).toBe(false);
  });

  test('string-boolean "false" coerces to false (mergeBoolean)', () => {
    expect(resolveWith({ critical_monitor_enabled: 'false' }).critical_monitor_enabled).toBe(false);
  });

  test('string-boolean "true" coerces to true (mergeBoolean)', () => {
    expect(resolveWith({ critical_monitor_enabled: 'true' }).critical_monitor_enabled).toBe(true);
  });

  test('invalid type falls back to the default (true)', () => {
    expect(resolveWith({ critical_monitor_enabled: 'not-a-bool' }).critical_monitor_enabled).toBe(true);
  });

  test('appears in the effective_config_snapshot (auto-carried via Object.entries)', () => {
    const { db } = createTestDb();
    try {
      writeEffectiveConfigSnapshot(db, { ...CONFIG_DEFAULTS, critical_monitor_enabled: false });
      const row = db.query<{ value: string }, [string]>(
        'SELECT value FROM effective_config_snapshot WHERE key = ?',
      ).get('critical_monitor_enabled');
      expect(row?.value).toBe('false'); // boolean serialized via String() → "false"
    } finally {
      cleanupDb(db);
    }
  });

  test('NOT added to CONFIG_PROJECT_META_KEYS (brand-new field was never seeded — count stays 20)', () => {
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('critical_monitor_enabled');
    expect(CONFIG_PROJECT_META_KEYS.length).toBe(20);
  });
});

// ─── CP-063 Phase D: the three flat embedding_broker_* keys ──────────────────

describe('CP-063 §7.2c — flat embedding_broker_* config', () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  function resolveWith(json: Record<string, unknown> | null): SamsConfig {
    tempDir = createTempDir('broker-config');
    if (json) {
      const global = join(tempDir, 'fake-config', 'opencode');
      mkdirSync(global, { recursive: true });
      writeFileSync(join(global, 'sams.json'), JSON.stringify(json));
    }
    return resolveTestConfig(tempDir, undefined, 'win32');
  }

  test('defaults: broker ON, webgpu binding, 300,000 ms idle window', () => {
    const config = resolveWith(null);
    expect(config.embedding_broker_enabled).toBe(true);
    expect(config.embedding_broker_execution_provider).toBe('webgpu');
    expect(config.embedding_broker_idle_shutdown_ms).toBe(300_000);
    // Orthogonal, and asserted so the scoping in §7.2c stays visible: `embedding_device`
    // controls ONLY the explicit disabled-broker fallback and keeps its own five-valued
    // default. A change that fused the two vocabularies would show up here.
    expect(config.embedding_device).toBe('auto');
  });

  test('the defaults are the SOURCE constants, not a second copy in this file', () => {
    // Pins the host-safe literals in `src/constants.ts` against the broker's own values, which
    // is the drift guard for declaring them twice. `src/constants.ts` deliberately imports
    // nothing from the broker area, so equality has to be asserted rather than typed.
    expect(CONFIG_DEFAULTS.embedding_broker_idle_shutdown_ms)
      .toBe(DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS);
    expect(DEFAULT_EMBEDDING_BROKER_IDLE_SHUTDOWN_MS).toBe(SUPERVISOR_IDLE_SHUTDOWN_MS);
    expect(EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS).toBe(SUPERVISOR_IDLE_SHUTDOWN_MIN_MS);
    expect(EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS).toBe(SUPERVISOR_IDLE_SHUTDOWN_MAX_MS);
  });

  test('explicit values from sams.json are honored', () => {
    const config = resolveWith({
      embedding_broker_enabled: false,
      embedding_broker_execution_provider: 'cpu',
      embedding_broker_idle_shutdown_ms: 60_000,
    });
    expect(config.embedding_broker_enabled).toBe(false);
    expect(config.embedding_broker_execution_provider).toBe('cpu');
    expect(config.embedding_broker_idle_shutdown_ms).toBe(60_000);
  });

  test('the provider is validated against the TWO tabled values, not the five devices', () => {
    // The concrete defect this guards: `dml` passes an `EmbeddingDevice` check, would become a
    // typed `ExecutionProvider` no branch matches, and would produce a client whose declared
    // compared core no peer can satisfy — a broker that connects and serves nothing.
    expect(resolveWith({ embedding_broker_execution_provider: 'dml' })
      .embedding_broker_execution_provider).toBe('webgpu');
    expect(resolveWith({ embedding_broker_execution_provider: 'cuda' })
      .embedding_broker_execution_provider).toBe('webgpu');
    expect(resolveWith({ embedding_broker_execution_provider: 'auto' })
      .embedding_broker_execution_provider).toBe('webgpu');
    // POSITIVE CONTROL — both tabled values are genuinely accepted, so a merger that refused
    // everything would fail here rather than pass the negatives above by accident.
    expect(resolveWith({ embedding_broker_execution_provider: 'cpu' })
      .embedding_broker_execution_provider).toBe('cpu');
    expect(resolveWith({ embedding_broker_execution_provider: 'webgpu' })
      .embedding_broker_execution_provider).toBe('webgpu');
  });

  test('the idle window is CLAMPED and ROUNDED, because it is rendered onto a command line', () => {
    // Each case is a value the supervisor's own parser would REFUSE. Refusal there is a
    // supervisor that does not start, so this layer degrades instead — which is only correct
    // if what it produces is inside the parser's accepted language. That is the property here.
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: 1 })
      .embedding_broker_idle_shutdown_ms).toBe(EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS);
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: -5_000 })
      .embedding_broker_idle_shutdown_ms).toBe(EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS);
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: 99_999_999_999 })
      .embedding_broker_idle_shutdown_ms).toBe(EMBEDDING_BROKER_IDLE_SHUTDOWN_MAX_MS);
    // Fractional — `mergeNumber` would have passed this through unchanged, and `String(...)`
    // would then have rendered "300000.5" onto the command line for the parser to refuse.
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: 300_000.5 })
      .embedding_broker_idle_shutdown_ms).toBe(300_001);
    // Wrong type and non-finite fall back to the default rather than to 0 or NaN.
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: 'soon' })
      .embedding_broker_idle_shutdown_ms).toBe(300_000);
    expect(resolveWith({ embedding_broker_idle_shutdown_ms: null })
      .embedding_broker_idle_shutdown_ms).toBe(300_000);
  });

  test('every clamped result is a value the SUPERVISOR PARSER accepts', () => {
    // The two layers are wired together here rather than trusted to agree. Without this, the
    // clamp arm above could pass against bounds the parser refuses, and the failure would
    // appear only as a broker that never starts on a host with an odd sams.json.
    for (const input of [1, -5_000, 99_999_999_999, 300_000.5, 0, 14_999]) {
      const resolved = resolveWith({ embedding_broker_idle_shutdown_ms: input })
        .embedding_broker_idle_shutdown_ms;
      const parsed = parseSupervisorArguments([
        '--runtime-dir', 'R', '--endpoint', 'E', '--worker-entry', 'W',
        '--cache-root', 'C', '--build-identity', 'B', '--execution-provider', 'cpu',
        '--idle-shutdown-ms', String(resolved),
      ]);
      expect(parsed.ok, `resolved ${resolved} from ${input} must be parseable`).toBe(true);
      if (parsed.ok) expect(parsed.value.idleShutdownMs).toBe(resolved);
    }
  });

  test('all three appear in the effective_config_snapshot', () => {
    const { db } = createTestDb();
    try {
      writeEffectiveConfigSnapshot(db, {
        ...CONFIG_DEFAULTS,
        embedding_broker_enabled: false,
        embedding_broker_execution_provider: 'cpu',
        embedding_broker_idle_shutdown_ms: 45_000,
      });
      const read = (key: string): string | undefined => db.query<{ value: string }, [string]>(
        'SELECT value FROM effective_config_snapshot WHERE key = ?',
      ).get(key)?.value;
      expect(read('embedding_broker_enabled')).toBe('false');
      expect(read('embedding_broker_execution_provider')).toBe('cpu');
      expect(read('embedding_broker_idle_shutdown_ms')).toBe('45000');
    } finally {
      cleanupDb(db);
    }
  });

  test('NONE of the three joins CONFIG_PROJECT_META_KEYS — the frozen count stays 20', () => {
    // CP-050 froze that list at twenty historical keys. These are brand-new and were never
    // seeded, so they must not extend it.
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('embedding_broker_enabled');
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('embedding_broker_execution_provider');
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('embedding_broker_idle_shutdown_ms');
    expect(CONFIG_PROJECT_META_KEYS.length).toBe(20);
  });
});

// ─── CP-050 audit (T1): bare-keyword state_update_agents from sams.json ──────
// The documented bare keyword forms ("*"/"primary"/"subagents"/bare name) must reach the
// behavior. Previously mergeStringArray dropped a bare string → default → unconfigured →
// unescapable setup loop. mergeAgentList normalizes a bare string to a single-element array.

describe('resolveConfig — bare-keyword state_update_agents', () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  function resolveWithProjectSamsJson(json: Record<string, unknown>): SamsConfig {
    tempDir = createTempDir('bare-keyword');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify(json));
    return resolveTestConfig(tempDir);
  }

  test('bare "*" normalizes to ["*"]', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: '*' }).state_update_agents).toEqual(['*']);
  });

  test('bare "primary" normalizes to ["primary"]', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: 'primary' }).state_update_agents).toEqual(['primary']);
  });

  test('bare "subagents" normalizes to ["subagents"]', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: 'subagents' }).state_update_agents).toEqual(['subagents']);
  });

  test('bare agent name normalizes to a single-element named array', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: 'Principal-Opus' }).state_update_agents).toEqual(['Principal-Opus']);
  });

  test('array forms still work (regression)', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: ['*'] }).state_update_agents).toEqual(['*']);
    expect(resolveWithProjectSamsJson({ state_update_agents: ['primary', 'Associate-Gemini'] }).state_update_agents)
      .toEqual(['primary', 'Associate-Gemini']);
  });

  test('empty / whitespace-only bare string falls back to the default', () => {
    expect(resolveWithProjectSamsJson({ state_update_agents: '' }).state_update_agents).toEqual(['state-manager']);
    expect(resolveWithProjectSamsJson({ state_update_agents: '   ' }).state_update_agents).toEqual(['state-manager']);
  });

  test('sams_excluded_agents keeps REPLACE semantics — a bare string falls back to default []', () => {
    // sams_excluded_agents has no keyword scalars; a bare string is invalid input (NOT normalized).
    expect(resolveWithProjectSamsJson({ sams_excluded_agents: 'Associate-Fresh' }).sams_excluded_agents).toEqual([]);
  });

  // End-to-end: sams.json bare keyword → resolveConfig → SystemInstructionHandler kind.
  test('end-to-end: bare "*" in sams.json → handler kind:all (no setup loop)', () => {
    const resolved = resolveWithProjectSamsJson({ state_update_agents: '*' });
    expect(resolved.state_update_agents).toEqual(['*']);
    const { db } = createTestDb();
    try {
      const handler = new SystemInstructionHandler(db, resolved);
      expect(handler.getConfig().kind).toBe('all');
    } finally {
      cleanupDb(db);
    }
  });

  test('end-to-end: bare "primary"/"subagents" → handler primary/subagents', () => {
    const { db } = createTestDb();
    try {
      expect(new SystemInstructionHandler(db, resolveWithProjectSamsJson({ state_update_agents: 'primary' })).getConfig().kind).toBe('primary');
      expect(new SystemInstructionHandler(db, resolveWithProjectSamsJson({ state_update_agents: 'subagents' })).getConfig().kind).toBe('subagents');
    } finally {
      cleanupDb(db);
    }
  });
});

// ─── CP-050: writeEffectiveConfigSnapshot ───────────────────

describe('writeEffectiveConfigSnapshot (CP-050)', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db; // applies CORE_DDL incl. effective_config_snapshot
  });
  afterEach(() => { cleanupDb(db); });

  test('writes the full effective config (programmatic key-set), excluding undefined fields', () => {
    writeEffectiveConfigSnapshot(db, CONFIG_DEFAULTS);

    const snapKeys = db.query<{ key: string }, []>(
      'SELECT key FROM effective_config_snapshot',
    ).all().map(r => r.key).sort();
    // Programmatic iteration: every serializable SamsConfig key (federation_root is
    // undefined by default → skipped). Asserts no field is silently omitted.
    const expectedKeys = Object.entries(CONFIG_DEFAULTS)
      .filter(([, v]) => v !== undefined && typeof v !== 'function')
      .map(([k]) => k).sort();
    expect(snapKeys).toEqual(expectedKeys);
  });

  test('full-replace: a key removed from the config leaves no stale snapshot row', () => {
    // Pre-insert an obsolete row not present in any SamsConfig.
    db.prepare(
      "INSERT INTO effective_config_snapshot (key, value) VALUES ('obsolete_removed_key', 'stale')",
    ).run();
    writeEffectiveConfigSnapshot(db, CONFIG_DEFAULTS);
    const obsolete = db.query("SELECT value FROM effective_config_snapshot WHERE key = 'obsolete_removed_key'").get();
    expect(obsolete).toBeNull(); // full-replace, not UPSERT-only
  });

  test('array/record fields round-trip as JSON; scalars as strings', () => {
    writeEffectiveConfigSnapshot(db, { ...CONFIG_DEFAULTS, state_update_agents: ['primary', 'principal-partner'] });
    const arr = db.query<{ value: string }, [string]>(
      'SELECT value FROM effective_config_snapshot WHERE key = ?',
    ).get('state_update_agents');
    expect(JSON.parse(arr!.value)).toEqual(['primary', 'principal-partner']);

    const scalar = db.query<{ value: string }, [string]>(
      'SELECT value FROM effective_config_snapshot WHERE key = ?',
    ).get('utility_decay_rate');
    expect(scalar!.value).toBe(String(CONFIG_DEFAULTS.utility_decay_rate));
  });
});

// ─── CP-050: getDecayConfig dual-mode ───────────────────────

describe('getDecayConfig dual-mode (CP-050 DD-N3)', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db;
  });
  afterEach(() => { cleanupDb(db); });

  test('config provided → returns config decay fields (no DB read)', () => {
    const cfg: SamsConfig = { ...CONFIG_DEFAULTS, utility_decay_rate: 0.123, stability_decay_rate: 0.077 };
    const decay = getDecayConfig(db, cfg);
    expect(decay.utility_decay_rate).toBe(0.123);
    expect(decay.stability_decay_rate).toBe(0.077);
  });

  // THE invisible-fallback catch test (Opus F2 / Kimi FM-4.1). The local snapshot holds
  // the SAME values as resolvedConfig in production, so a forgotten config thread silently
  // falls through to the snapshot with "correct" values. This test makes the snapshot
  // DIVERGE from the passed config and asserts the local path returns the CONFIG value —
  // proving it did NOT read the snapshot.
  test('snapshot-divergence: LOCAL path returns config value, NOT the snapshot value', () => {
    writeEffectiveConfigSnapshot(db, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.19 });
    const snapRow = db.query<{ value: string }, [string]>(
      'SELECT value FROM effective_config_snapshot WHERE key = ?',
    ).get('utility_decay_rate');
    expect(snapRow?.value).toBe('0.19'); // snapshot diverges

    // LOCAL (config provided 0.04) must win over the divergent snapshot (0.19).
    const local = getDecayConfig(db, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.04 });
    expect(local.utility_decay_rate).toBe(0.04);

    // REMOTE/no-config path reads the snapshot → 0.19 (confirms the snapshot IS the carrier).
    const remote = getDecayConfig(db);
    expect(remote.utility_decay_rate).toBe(0.19);
  });

  test('no-config fallback chain: snapshot → legacy project_meta → constants', () => {
    // (a) No snapshot rows, no legacy rows → constants.
    expect(getDecayConfig(db).utility_decay_rate).toBe(UTILITY_DECAY_RATE);

    // (b) Legacy project_meta row present (pre-CP-050), no snapshot row → legacy value.
    db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('utility_decay_rate', '0.11', datetime('now'))").run();
    expect(getDecayConfig(db).utility_decay_rate).toBe(0.11);

    // (c) Snapshot row present → snapshot wins over legacy.
    writeEffectiveConfigSnapshot(db, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.07 });
    expect(getDecayConfig(db).utility_decay_rate).toBe(0.07);
  });

  test('tolerates a missing effective_config_snapshot table (pre-CP-050 remote DB) — no throw', () => {
    const bare = new Database(':memory:');
    bare.exec("CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, modified_at TEXT)");
    // No effective_config_snapshot table — SQLite throws "no such table" on SELECT;
    // getDecayConfig must catch and fall through, not propagate (Kimi FM-2.2).
    expect(() => getDecayConfig(bare)).not.toThrow();
    expect(getDecayConfig(bare).stability_decay_rate).toBe(STABILITY_DECAY_RATE); // constants

    // Legacy project_meta decay row is still honored for a non-migrated remote project.
    bare.exec("INSERT INTO project_meta (key, value) VALUES ('stability_decay_rate', '0.05')");
    expect(getDecayConfig(bare).stability_decay_rate).toBe(0.05);
    bare.close();
  });

  // L-01: the silent-wrong-decay window must be observable.
  test('warns when falling back to constants; does NOT warn when snapshot supplies decay', () => {
    const warnSpy = spyOn(samsDebug, 'warn');
    try {
      // (a) empty snapshot + no legacy decay rows → constants → warn fires.
      warnSpy.mockClear();
      getDecayConfig(db);
      const warnedOnConstants = warnSpy.mock.calls.some(
        c => String(c[1] ?? '').includes('fell back to compiled constants'),
      );
      expect(warnedOnConstants).toBe(true);

      // (b) snapshot supplies all decay keys → no constants warn.
      writeEffectiveConfigSnapshot(db, CONFIG_DEFAULTS);
      warnSpy.mockClear();
      getDecayConfig(db);
      const warnedWithSnapshot = warnSpy.mock.calls.some(
        c => String(c[1] ?? '').includes('fell back to compiled constants'),
      );
      expect(warnedWithSnapshot).toBe(false);

      // (c) config provided (local authority) → no DB read, no warn.
      warnSpy.mockClear();
      getDecayConfig(db, CONFIG_DEFAULTS);
      const warnedWithConfig = warnSpy.mock.calls.some(
        c => String(c[1] ?? '').includes('fell back to compiled constants'),
      );
      expect(warnedWithConfig).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ─── CP-050: pruneConfigFromProjectMeta ─────────────────────

describe('pruneConfigFromProjectMeta (CP-050 Change 3)', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db;
  });
  afterEach(() => { cleanupDb(db); });

  test('non-vacuous: removes the 20 config keys + multiplier + schema_version; keeps STATE', () => {
    db.exec('DELETE FROM project_meta'); // clean slate (deterministic count)
    const ins = db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))");
    for (const k of CONFIG_PROJECT_META_KEYS) ins.run(k, 'cfg');
    ins.run('cross_project_score_multiplier', '0.5');
    ins.run('schema_version', '1');
    const stateKeys = ['migration_status', 'current_phase', 'session_counter', 'entry_sequence', 'backup_change_counter', 'project_uuid'];
    for (const k of stateKeys) ins.run(k, 'state');

    const deleted = pruneConfigFromProjectMeta(db);
    expect(deleted).toBe(CONFIG_PROJECT_META_KEYS.length + 2); // 20 config + multiplier + schema_version

    // Every config key gone.
    for (const k of CONFIG_PROJECT_META_KEYS) {
      expect(db.query('SELECT value FROM project_meta WHERE key = ?').get(k)).toBeNull();
    }
    expect(db.query("SELECT value FROM project_meta WHERE key = 'cross_project_score_multiplier'").get()).toBeNull();
    expect(db.query("SELECT value FROM project_meta WHERE key = 'schema_version'").get()).toBeNull();

    // Every STATE key survives (zero collateral damage).
    for (const k of stateKeys) {
      expect(db.query('SELECT value FROM project_meta WHERE key = ?').get(k)).not.toBeNull();
    }
  });

  test('idempotent — second run deletes nothing', () => {
    db.exec('DELETE FROM project_meta');
    const ins = db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))");
    for (const k of CONFIG_PROJECT_META_KEYS) ins.run(k, 'cfg');
    expect(pruneConfigFromProjectMeta(db)).toBe(CONFIG_PROJECT_META_KEYS.length);
    expect(pruneConfigFromProjectMeta(db)).toBe(0);
  });

  test('CONFIG_PROJECT_META_KEYS contains exactly the 20 Category-A keys', () => {
    expect(CONFIG_PROJECT_META_KEYS.length).toBe(20);
    // Cross-check zero overlap with STATE/lifecycle keys never to be deleted.
    const stateKeys = ['migration_status', 'current_phase', 'session_counter', 'entry_sequence', 'project_uuid', 'project_id', 'project_name', 'primary_session_counter', 'backup_change_counter', 'backup_count'];
    for (const s of stateKeys) expect(CONFIG_PROJECT_META_KEYS).not.toContain(s);
  });
});

// ─── CP-050: threading static-check (invisible-fallback gate) ──
// The optional-with-fallback strategy means a forgotten config thread silently falls
// through to the snapshot/constants. These source-level assertions make a regression
// visible: removing a config arg from any local site fails the build's test run.

describe('CP-050 threading static-check', () => {
  const srcDir = join(import.meta.dir, '..', '..', 'src');
  const read = (rel: string): string => readFileSync(join(srcDir, ...rel.split('/')), 'utf-8');

  test('the one remaining local getDecayConfig call site (r0f search) passes a config arg; ratings and maintenance read none (CP-stm-090); the start path no longer scores (B12)', () => {
    // CP-stm-085 B12: getContext stops calling the injection scoring query, so pipeline.ts has
    // no decay-config consumer at all - neither a threaded nor a bare one - and no phase or
    // tag aggregation survives through a compatibility field.
    expect(read('injection/pipeline.ts')).not.toMatch(/getDecayConfig/);
    expect(read('injection/pipeline.ts')).not.toMatch(/scoring\/cte\.js|json_each|current_phase/);
    expect(read('read/search.ts')).toMatch(/getDecayConfig\(db,\s*config\)/);
    // CP-stm-090 B-L1: TWU/TWEM rating writes and passive decay were retired with their decay reads.
    expect(read('read/feedback.ts')).not.toMatch(/getDecayConfig/);
    expect(read('lifecycle/maintenance.ts')).not.toMatch(/getDecayConfig/);
  });

  test('no bare single-arg getDecayConfig(db) remains in the 3 local consumers', () => {
    for (const f of ['read/search.ts', 'read/feedback.ts', 'lifecycle/maintenance.ts']) {
      expect(read(f)).not.toMatch(/getDecayConfig\(db\)/);
    }
  });

  test('message.ts threads resolvedConfig to each specific call site (precise, not count)', () => {
    const m = read('plugin/message.ts');
    // getContext ×3: config right after federationDb (handleFirstCall + handleCompaction, and
    // CP-stm-078's selectStartBlock, where the start's notice key follows as the last argument).
    const getContextThreads = m.match(/this\.deps\.federationDb,\s*\n\s*this\.deps\.resolvedConfig,/g) ?? [];
    expect(getContextThreads.length).toBe(3);
    // checkActivation: activation_notification_budget threaded.
    expect(m).toMatch(/this\.deps\.resolvedConfig\?\.activation_notification_budget/);
    // CP-047 Rev 3: checkActivation also threads critical_monitor_enabled (the 11th arg).
    expect(m).toMatch(/this\.deps\.resolvedConfig\?\.critical_monitor_enabled/);
    // maintenance options: passive-decay config threaded.
    expect(m).toMatch(/config:\s*this\.deps\.resolvedConfig/);
  });

  test('tools.ts threads deps.resolvedConfig to each of the 4 handlers (precise, not count)', () => {
    const t = read('plugin/tools.ts');
    // hybridSearch / rateRetrieval / executeFileSearchAsync / sessionSearchWithProject each
    // pass deps.resolvedConfig as the trailing arg immediately after deps.federationDb.
    const handlerThreads = t.match(/deps\.federationDb,[^\n]*\n\s*deps\.resolvedConfig,/g) ?? [];
    expect(handlerThreads.length).toBe(4);
  });

  test('mcp-bridge.ts threads resolvedConfig to its 5 handlers (forward-consistency)', () => {
    const b = read('plugin/mcp-bridge.ts');
    // 5 handler calls (hybridSearch, getContext, rateRetrieval, executeFileSearchAsync,
    // sessionSearchWithProject) each pass resolvedConfig as the trailing arg + the destructure
    // + the deps field ⇒ ≥7 occurrences. Assert ≥6 to allow for harmless drift.
    expect((b.match(/resolvedConfig/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });

  test('feedback.ts remote recursion stays config-free and clock-free (FROZEN federation boundary; CP-stm-090)', () => {
    // CP-stm-084 H1 kept the public five-argument API. CP-stm-090 B-N1 removed the private target clock
    // with the coordinates it fed, and the core takes no config: a remote rating cannot read local config.
    const remoteCall = /rateRetrievalCore\(remoteDb,\s*\{\s*\.\.\.input,\s*entry_id:\s*canonicalEntryId\s*\},\s*sessionContext,\s*null\)/;
    const source = read('read/feedback.ts');
    expect(source).toMatch(remoteCall);
    expect(source).not.toMatch(/readSessionCounter/);
    const core = source.match(/function rateRetrievalCore\(([\s\S]*?)\):/)?.[1] ?? '';
    expect(core).toContain('federationDb');
    expect(core).not.toMatch(/config|ratingClock/);
  });

  test('CP-056: update/supersede Zod and MCP schemas expose the same reclassification params', () => {
    const zod = read('plugin/tools.ts');
    const mcp = read('plugin/mcp-bridge.ts');
    const zodUpdate = zod.match(/tools\.sams_update =[\s\S]*?tools\.sams_supersede =/)?.[0] ?? '';
    const zodSupersede = zod.match(/tools\.sams_supersede =[\s\S]*?tools\.sams_merge =/)?.[0] ?? '';
    const mcpUpdate = mcp.match(/name: 'sams_update',[\s\S]*?name: 'sams_supersede',/)?.[0] ?? '';
    const mcpSupersede = mcp.match(/name: 'sams_supersede',[\s\S]*?name: 'sams_merge',/)?.[0] ?? '';

    for (const block of [zodUpdate, mcpUpdate]) {
      expect(block).toContain('type');
    }

    for (const block of [zodSupersede, mcpSupersede]) {
      expect(block).toContain('type');
      expect(block).toContain('injection_priority');
      expect(block).toContain('preserve_until');
      // CP-stm-084 B3 deliberately extends CP-056's successor schema in both families.
      // Keep the original reclassification fields above and require the new declarations.
      expect(block).toContain('valid_at:');
      expect(block).toContain('tags:');
      expect(block).toContain('triggers:');
      expect(block).toContain('foundational:');
    }
    for (const block of [zodUpdate, mcpUpdate]) expect(block).toContain('valid_at:');
  });

  test('CP-058: sams_write Zod and MCP schemas expose source_entry_id', () => {
    const zod = read('plugin/tools.ts');
    const mcp = read('plugin/mcp-bridge.ts');
    const zodWrite = zod.match(/tools\.sams_write =[\s\S]*?tools\.sams_update =/)?.[0] ?? '';
    const mcpWrite = mcp.match(/name: 'sams_write',[\s\S]*?name: 'sams_update',/)?.[0] ?? '';

    expect(zodWrite).toContain('source_entry_id');
    expect(mcpWrite).toContain('source_entry_id');
    expect(mcpWrite).toContain("required: ['type', 'content']");
  });

  test('CP-070 B-02: OpenCode Zod and MCP definition enums stay in EIGHT-value parity', () => {
    const zod = read('plugin/tools.ts');
    const mcp = read('plugin/mcp-bridge.ts');

    // Four state-write surfaces in each family: write / update / supersede / merge.
    const zodEnums = zod.match(/z\.enum\(\[\s*'project_state'[\s\S]*?\]\)/g) ?? [];
    const mcpEnums = mcp.match(/enum:\s*\[\s*'project_state'[\s\S]*?\]/g) ?? [];
    expect(zodEnums.length).toBe(4);
    expect(mcpEnums.length).toBe(4);

    const ACTIVE = [
      'project_state', 'working_model', 'decision', 'constraint',
      'agent_state', 'todo', 'observation', 'guide',
    ];
    for (const block of [...zodEnums, ...mcpEnums]) {
      for (const value of ACTIVE) expect(block).toContain(`'${value}'`);
      // The retired compatibility value is absent from every supported write schema.
      expect(block).not.toContain('context_consolidated');
      expect((block.match(/'/g) ?? []).length).toBe(ACTIVE.length * 2);
    }
  });

  test('CP-070 B-02: the four MCP state-write handlers validate explicit type before casting', () => {
    const mcp = read('plugin/mcp-bridge.ts');
    // sams_write's type is required → unconditional assertion; the other three are conditional.
    expect(mcp).toContain("assertActiveEntryType(params.type, 'type');");
    expect((mcp.match(/if \(params\.type !== undefined\) assertActiveEntryType\(params\.type, 'type'\);/g) ?? []).length).toBe(3);
    expect(mcp).toContain("import { assertActiveEntryType } from '../types.js';");
  });

  test('CP-070 C-01: the scaffold makes no transport or server claim', () => {
    const mcp = read('plugin/mcp-bridge.ts');
    expect(mcp).toContain('Transport-neutral SAMS tool-definition scaffold');
    expect(mcp).toContain('@deprecated Compatibility alias for the MCP definition scaffold.');
    expect(mcp).toContain('it does not start a server or create a transport');
    // No present-tense availability claims survive.
    expect(mcp).not.toContain('Start the MCP Bridge server');
    expect(mcp).not.toContain('Transport: stdio');
    // The definition set, its handlers, and the compatibility export all remain.
    expect(mcp).toContain('export function createMCPTools(');
    expect(mcp).toContain('export function startMCPBridge(');
    expect(mcp).toContain('return createMCPTools(deps);');
  });

  test('CP-065: sams_write schemas expose the same generic transform-free migration_source boundary', () => {
    const zod = read('plugin/tools.ts');
    const mcp = read('plugin/mcp-bridge.ts');
    const zodWrite = zod.match(/tools\.sams_write =[\s\S]*?tools\.sams_update =/)?.[0] ?? '';
    const mcpWrite = mcp.match(/name: 'sams_write',[\s\S]*?name: 'sams_update',/)?.[0] ?? '';
    const zodField = zodWrite.match(/migration_source:\s*z\.object\(\{\}\)[\s\S]*?\r?\n\s*target_project:/)?.[0] ?? '';
    const mcpField = mcpWrite.match(/migration_source:\s*\{[\s\S]*?\r?\n\s*\},\r?\n\s*target_project:/)?.[0] ?? '';

    expect(zodField).toContain('z.object({}).passthrough().optional().describe(');
    expect(zodField).not.toContain('.transform(');
    expect(zodField).toContain('Load `/state-migration` for the closed contract.');
    expect(mcpField).toContain("type: 'object'");
    expect(mcpField).toContain('additionalProperties: true');
    expect(mcpField).toContain('Load `/state-migration` for the closed contract.');
    expect(mcpField).not.toContain('properties:');
    expect(mcpField).not.toContain('required:');
    expect(mcpWrite).toContain("required: ['type', 'content']");
  });

  test('DD-L8: search.ts no longer reads the cross_project_score_multiplier override', () => {
    // CP-stm-083 retires the discount as well as its previously removed override.
    // Match the actual single-quoted string-literal read (the explanatory comment uses
    // backticks, so this regex targets code, not prose).
    expect(read('read/search.ts')).not.toMatch(/\.get\('cross_project_score_multiplier'\)/);
    expect(read('read/search.ts')).not.toContain('STATE_CROSS_PROJECT_MULTIPLIER');
  });

  test('config.ts no longer exports seedConfigToProjectMeta (retired in Change 3)', () => {
    expect(read('plugin/config.ts')).not.toMatch(/export function seedConfigToProjectMeta/);
    expect(read('plugin/config.ts')).toMatch(/export function writeEffectiveConfigSnapshot/);
    expect(read('plugin/config.ts')).toMatch(/export function pruneConfigFromProjectMeta/);
  });
});

// ─── CP-049: additive file_exclude_patterns merge (DD-1) ─────

describe('CP-049 — file_exclude_patterns additive merge (DD-1)', () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  test('no override → resolved excludes equal the built-in defaults', () => {
    tempDir = createTempDir('excl-default');
    expect(resolveTestConfig(tempDir).file_exclude_patterns).toEqual([...DEFAULT_FILE_EXCLUDE_PATTERNS]);
  });

  test('override UNIONS onto the defaults — every safety default still present (DD-1)', () => {
    tempDir = createTempDir('excl-additive');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_exclude_patterns: ['**/sams-spec-archive/**'],
    }));
    const config = resolveTestConfig(tempDir);
    for (const def of DEFAULT_FILE_EXCLUDE_PATTERNS) {
      expect(config.file_exclude_patterns).toContain(def); // safety rails preserved
    }
    expect(config.file_exclude_patterns).toContain('**/sams-spec-archive/**'); // custom added
  });

  test('file_include_patterns keeps REPLACE semantics (DD-2 regression guard)', () => {
    tempDir = createTempDir('incl-replace');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_include_patterns: ['**/*.md'], // drops the default '**/*.txt'
    }));
    expect(resolveTestConfig(tempDir).file_include_patterns).toEqual(['**/*.md']); // REPLACE, not union
  });

  test('de-duplicates: an override repeating a default adds no duplicate', () => {
    tempDir = createTempDir('excl-dedup');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_exclude_patterns: ['**/node_modules/**', '**/custom/**'], // node_modules already a default
    }));
    const config = resolveTestConfig(tempDir);
    expect(config.file_exclude_patterns.filter(p => p === '**/node_modules/**')).toHaveLength(1);
    expect(config.file_exclude_patterns).toContain('**/custom/**');
  });

  test('multi-layer union: resolved = defaults ∪ global ∪ project', () => {
    tempDir = createTempDir('excl-layers');
    const configDir = join(tempDir, 'config', 'opencode');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'sams.json'), JSON.stringify({ file_exclude_patterns: ['**/global-only/**'] }));
    const projectDir = join(tempDir, 'project');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'sams.json'), JSON.stringify({ file_exclude_patterns: ['**/project-only/**'] }));

    const config = resolveTestConfig(projectDir, join(tempDir, 'config'));
    for (const def of DEFAULT_FILE_EXCLUDE_PATTERNS) expect(config.file_exclude_patterns).toContain(def);
    expect(config.file_exclude_patterns).toContain('**/global-only/**');
    expect(config.file_exclude_patterns).toContain('**/project-only/**');
  });

  test('empty / invalid override → defaults unchanged', () => {
    tempDir = createTempDir('excl-empty');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({ file_exclude_patterns: [] }));
    expect(resolveTestConfig(tempDir).file_exclude_patterns).toEqual([...DEFAULT_FILE_EXCLUDE_PATTERNS]);
    removeTempDir(tempDir);

    tempDir = createTempDir('excl-invalid');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({ file_exclude_patterns: 'not-an-array' }));
    expect(resolveTestConfig(tempDir).file_exclude_patterns).toEqual([...DEFAULT_FILE_EXCLUDE_PATTERNS]);
  });
});

// ─── CP-049: collection configs keep REPLACE semantics (DD-10 / Fresh F3) ──

describe('CP-049 — collection configs keep REPLACE semantics (DD-10)', () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
  });

  test('file_category_suffixes REPLACES the default map (a different key drops defaults)', () => {
    tempDir = createTempDir('cat-replace');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_category_suffixes: { spec: '.myspec' }, // does NOT include the default keys
    }));
    const config = resolveTestConfig(tempDir);
    expect(config.file_category_suffixes).toEqual({ spec: '.myspec' });
    expect(config.file_category_suffixes.todo_registry).toBeUndefined(); // default dropped (REPLACE)
    expect(config.file_category_suffixes.roadmap).toBeUndefined();
  });

  test('file_authority_patterns REPLACES the default map', () => {
    tempDir = createTempDir('auth-replace');
    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_authority_patterns: { user_authored: ['custom/**'] }, // omits the default sams_export key
    }));
    const config = resolveTestConfig(tempDir);
    expect(config.file_authority_patterns).toEqual({ user_authored: ['custom/**'] });
    expect(config.file_authority_patterns.sams_export).toBeUndefined(); // default dropped (REPLACE)
  });
});

// ─── CP-stm-111 §2.3: soft file-scope settings ───────────────

describe('CP-stm-111 §2.3 — file_scope_exclude_patterns (UNION) and file_scope_allow_patterns (REPLACE, [] included)', () => {
  let root: string;
  afterEach(() => {
    if (root) removeTempDir(root);
  });

  /** Resolve through the real layer order; every path is private to `root`, so no real sams.json is read or created. */
  function resolveLayers(spec: { global?: object; custom?: object; project?: object }): SamsConfig {
    root = createTempDir('scope-layers');
    const xdg = join(root, 'xdg');
    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    const projectDir = join(root, 'project');
    mkdirSync(projectDir, { recursive: true });
    const environment: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: xdg, HOME: join(root, 'home') };
    if (spec.global) writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify(spec.global));
    if (spec.custom) {
      const customDir = join(root, 'custom');
      mkdirSync(customDir, { recursive: true });
      writeFileSync(join(customDir, 'sams.json'), JSON.stringify(spec.custom));
      environment.OPENCODE_CONFIG_DIR = customDir;
    }
    if (spec.project) writeFileSync(join(projectDir, 'sams.json'), JSON.stringify(spec.project));
    return resolveConfig(projectDir, environment);
  }

  // Release item L (K-06): 15 since the two DTD globs (tui-captures, evidence/oc-migrations runs) moved to DTD's home.
  test('no sams.json value: the 15 compiled soft exclusions and no allows, as copies of the constants', () => {
    const config = resolveLayers({});
    expect(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS).toHaveLength(15);
    expect(config.file_scope_exclude_patterns).toEqual([...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS]);
    expect(config.file_scope_allow_patterns).toEqual([...DEFAULT_FILE_SCOPE_ALLOW_PATTERNS]);
    expect(config.file_scope_allow_patterns).toEqual([]);
    expect(config.file_scope_exclude_patterns).not.toBe(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS);
    expect(CONFIG_DEFAULTS.file_scope_exclude_patterns).not.toBe(DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS);
    expect(CONFIG_DEFAULTS.file_scope_allow_patterns).not.toBe(DEFAULT_FILE_SCOPE_ALLOW_PATTERNS);
  });

  test('soft exclusions are the UNION defaults ∪ global ∪ custom ∪ project: layer order, duplicates dropped, defaults kept', () => {
    const config = resolveLayers({
      global: { file_scope_exclude_patterns: ['global/**', 'shared/**'] },
      custom: { file_scope_exclude_patterns: ['custom/**', '**/raw/**'] }, // '**/raw/**' repeats a default
      project: { file_scope_exclude_patterns: ['project/**', 'shared/**'] }, // 'shared/**' repeats the global entry
    });
    expect(config.file_scope_exclude_patterns).toEqual([
      ...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, 'global/**', 'shared/**', 'custom/**', 'project/**',
    ]);
  });

  test('empty or malformed soft-exclusion values leave the accumulated list unchanged', () => {
    const base = [...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, 'global/**'];
    for (const bad of [[], 'not-an-array', null, 7, { a: 1 }, [1, 2], [null]]) {
      const config = resolveLayers({ global: { file_scope_exclude_patterns: ['global/**'] }, project: { file_scope_exclude_patterns: bad } });
      expect(config.file_scope_exclude_patterns).toEqual(base);
      removeTempDir(root);
    }
    // a valid array that also holds a non-string keeps its strings
    expect(resolveLayers({ project: { file_scope_exclude_patterns: ['kept/**', 5] } }).file_scope_exclude_patterns)
      .toEqual([...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, 'kept/**']);
  });

  test('allow patterns are REPLACED by each layer that supplies an array: the last layer wins, no union', () => {
    expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] } }).file_scope_allow_patterns).toEqual(['g/**']);
    removeTempDir(root);
    expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] }, custom: { file_scope_allow_patterns: ['c/**'] } })
      .file_scope_allow_patterns).toEqual(['c/**']);
    removeTempDir(root);
    expect(resolveLayers({
      global: { file_scope_allow_patterns: ['g/**'] }, custom: { file_scope_allow_patterns: ['c/**'] },
      project: { file_scope_allow_patterns: ['p/a.md', 'p/b.md'] },
    }).file_scope_allow_patterns).toEqual(['p/a.md', 'p/b.md']);
    removeTempDir(root);
    // a layer that does not mention the key inherits the one below it
    expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] }, project: { debug: false } }).file_scope_allow_patterns)
      .toEqual(['g/**']);
  });

  test("an explicit [] REPLACES inherited allows (it clears them); ['**'] is kept as written", () => {
    expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] }, project: { file_scope_allow_patterns: [] } })
      .file_scope_allow_patterns).toEqual([]);
    removeTempDir(root);
    expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] }, custom: { file_scope_allow_patterns: [] } })
      .file_scope_allow_patterns).toEqual([]);
    removeTempDir(root);
    expect(resolveLayers({ project: { file_scope_allow_patterns: ['**'] } }).file_scope_allow_patterns).toEqual(['**']);
  });

  test('malformed allow values keep the inherited list; non-string members of an array are dropped', () => {
    for (const bad of ['p/**', null, 7, { a: 1 }, [1, 2], [null, false]]) {
      expect(resolveLayers({ global: { file_scope_allow_patterns: ['g/**'] }, project: { file_scope_allow_patterns: bad } })
        .file_scope_allow_patterns).toEqual(['g/**']);
      removeTempDir(root);
    }
    expect(resolveLayers({ project: { file_scope_allow_patterns: ['a/**', 3, 'b/**'] } }).file_scope_allow_patterns).toEqual(['a/**', 'b/**']);
  });

  test('the two soft keys are not cross-wired with the hard exclusion set or with each other', () => {
    const config = resolveLayers({ project: {
      file_exclude_patterns: ['hard-only/**'], file_scope_exclude_patterns: ['soft-only/**'], file_scope_allow_patterns: ['allow-only/**'],
    } });
    expect(config.file_exclude_patterns).toEqual([...DEFAULT_FILE_EXCLUDE_PATTERNS, 'hard-only/**']);
    expect(config.file_scope_exclude_patterns).toEqual([...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, 'soft-only/**']);
    expect(config.file_scope_allow_patterns).toEqual(['allow-only/**']);
  });

  test('unchanged by CP-111: hard exclusions still UNION across layers; include patterns and both maps still REPLACE', () => {
    const config = resolveLayers({
      global: { file_exclude_patterns: ['g-hard/**'], file_include_patterns: ['**/*.rst'],
        file_category_suffixes: { spec: '.global-spec' }, file_authority_patterns: { project: ['global/**'] } },
      custom: { file_exclude_patterns: ['c-hard/**'] },
      project: { file_exclude_patterns: ['p-hard/**'], file_include_patterns: ['**/*.md'],
        file_category_suffixes: { roadmap: '.p-roadmap', todo_registry: '.p-registry' },
        file_authority_patterns: { user_authored: ['p/**'], project: ['q/**'] } },
    });
    expect(config.file_exclude_patterns).toEqual([...DEFAULT_FILE_EXCLUDE_PATTERNS, 'g-hard/**', 'c-hard/**', 'p-hard/**']);
    expect(config.file_include_patterns).toEqual(['**/*.md']);
    expect(config.file_category_suffixes).toEqual({ roadmap: '.p-roadmap', todo_registry: '.p-registry' });
    expect(config.file_authority_patterns).toEqual({ user_authored: ['p/**'], project: ['q/**'] });
  });

  test("the winning layer's map order is kept (first-match-wins maps are ordered); an earlier layer's order does not leak", () => {
    const config = resolveLayers({
      global: { file_authority_patterns: { zeta: ['z/**'], alpha: ['a/**'] }, file_category_suffixes: { spec: '.g' } },
      project: { file_authority_patterns: { sams_export: ['x/**'], user_authored: ['u/**'], project: ['p/**'] },
        file_category_suffixes: { todo_registry: '.t', roadmap: '.r', config: '.c' } },
    });
    expect(Object.keys(config.file_authority_patterns)).toEqual(['sams_export', 'user_authored', 'project']);
    expect(Object.keys(config.file_category_suffixes)).toEqual(['todo_registry', 'roadmap', 'config']);
    removeTempDir(root);
    const inherited = resolveLayers({ global: { file_authority_patterns: { zeta: ['z/**'], alpha: ['a/**'] } } });
    expect(Object.keys(inherited.file_authority_patterns)).toEqual(['zeta', 'alpha']);
  });

  test('both keys are carried to effective_config_snapshot as JSON arrays; an explicit [] allow is carried as []', () => {
    const { db } = createTestDb();
    try {
      const config = resolveLayers({ project: { file_scope_exclude_patterns: ['ref/**'], file_scope_allow_patterns: [] } });
      writeEffectiveConfigSnapshot(db, config);
      const read = (key: string) => db.query<{ value: string }, [string]>('SELECT value FROM effective_config_snapshot WHERE key = ?').get(key)?.value;
      expect(JSON.parse(read('file_scope_exclude_patterns')!)).toEqual([...DEFAULT_FILE_SCOPE_EXCLUDE_PATTERNS, 'ref/**']);
      expect(read('file_scope_allow_patterns')).toBe('[]');
    } finally {
      cleanupDb(db);
    }
  });

  test('neither key joins CONFIG_PROJECT_META_KEYS (frozen at 20) or the written default sams.json; backfill adds neither', () => {
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('file_scope_exclude_patterns');
    expect(CONFIG_PROJECT_META_KEYS).not.toContain('file_scope_allow_patterns');
    expect(CONFIG_PROJECT_META_KEYS.length).toBe(20);
    // A fresh install writes the default global file; existing global and custom files are backfilled from it.
    root = createTempDir('scope-default-json');
    const xdg = join(root, 'xdg');
    const customDir = join(root, 'custom');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, 'sams.json'), JSON.stringify({ debug: false })); // exists, lacks most default keys
    const fresh = join(root, 'fresh');
    resolveConfig(join(root, 'project'), { XDG_CONFIG_HOME: fresh, HOME: join(root, 'home') });
    const written = JSON.parse(readFileSync(join(fresh, 'opencode', 'sams.json'), 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(written).length).toBeGreaterThan(5); // the default file was written, so the absence below is meaningful
    expect(Object.keys(written).filter(key => key.startsWith('file_scope_'))).toEqual([]);
    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ file_scope_allow_patterns: ['g/**'] }));
    const config = resolveConfig(join(root, 'project'), { XDG_CONFIG_HOME: xdg, HOME: join(root, 'home'), OPENCODE_CONFIG_DIR: customDir });
    const backfilled = JSON.parse(readFileSync(join(customDir, 'sams.json'), 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(backfilled).length).toBeGreaterThan(5); // the custom file really was backfilled
    expect(Object.keys(backfilled).filter(key => key.startsWith('file_scope_'))).toEqual([]);
    // so the global allow list survives the backfilled custom layer instead of being replaced by a planted []
    expect(config.file_scope_allow_patterns).toEqual(['g/**']);
  });
});
