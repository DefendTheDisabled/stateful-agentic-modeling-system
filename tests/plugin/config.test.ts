/**
 * Tests for sams.json config resolution (§2.4).
 */

import { describe, test, expect, afterEach, beforeEach } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  resolveConfig,
  seedConfigToProjectMeta,
  CONFIG_DEFAULTS,
} from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';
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

// ─── resolveConfig Tests ────────────────────────────────────

describe('resolveConfig', () => {
  let tempDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    if (tempDir) removeTempDir(tempDir);
    // Restore env
    if (savedEnv.XDG_CONFIG_HOME !== undefined) {
      process.env.XDG_CONFIG_HOME = savedEnv.XDG_CONFIG_HOME;
    } else {
      delete process.env.XDG_CONFIG_HOME;
    }
  });

  test('returns defaults when no config files exist', () => {
    tempDir = createTempDir('no-config');
    // Point XDG_CONFIG_HOME to a non-existent path to prevent global file interference
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    const config = resolveConfig(tempDir);

    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('hybrid');
    expect(config.injection_max_tokens).toBe(25000);
    expect(config.tier1_budget_ratio).toBe(0.25);
    expect(config.tier1_budget_cap).toBe(6000);
    expect(config.index_token_budget).toBe(5000);
    expect(config.sams_excluded_agents).toEqual([]);
    expect(config.state_update_agents).toEqual(['state-manager']);
    expect(config.sams_search_max_results).toBe(10);
    expect(config.file_search_max_results).toBe(8);
  });

  test('reads project sams.json overrides', () => {
    tempDir = createTempDir('project-config');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: false,
      activation_mode: 'trigger',
      injection_max_tokens: 50000,
      sams_excluded_agents: ['associate-fresh', 'associate-kimi'],
    }));

    const config = resolveConfig(tempDir);

    expect(config.hook_enabled).toBe(false);
    expect(config.activation_mode).toBe('trigger');
    expect(config.injection_max_tokens).toBe(50000);
    expect(config.sams_excluded_agents).toEqual(['associate-fresh', 'associate-kimi']);
    // Non-overridden keys should retain defaults
    expect(config.tier1_budget_ratio).toBe(0.25);
    expect(config.state_update_agents).toEqual(['state-manager']);
  });

  test('reads global sams.json overrides', () => {
    tempDir = createTempDir('global-config');
    const configDir = join(tempDir, 'config', 'opencode');
    mkdirSync(configDir, { recursive: true });
    process.env.XDG_CONFIG_HOME = join(tempDir, 'config');

    writeFileSync(join(configDir, 'sams.json'), JSON.stringify({
      activation_mode: 'semantic',
      sams_search_max_results: 20,
    }));

    const projectDir = join(tempDir, 'project');
    mkdirSync(projectDir, { recursive: true });

    const config = resolveConfig(projectDir);

    expect(config.activation_mode).toBe('semantic');
    expect(config.sams_search_max_results).toBe(20);
    expect(config.hook_enabled).toBe(true); // default
  });

  test('project overrides global overrides defaults', () => {
    tempDir = createTempDir('merge-order');
    const configDir = join(tempDir, 'config', 'opencode');
    mkdirSync(configDir, { recursive: true });
    process.env.XDG_CONFIG_HOME = join(tempDir, 'config');

    // Global: set activation_mode to 'semantic'
    writeFileSync(join(configDir, 'sams.json'), JSON.stringify({
      activation_mode: 'semantic',
      injection_max_tokens: 30000,
    }));

    // Project: override activation_mode to 'trigger' (overrides global)
    const projectDir = join(tempDir, 'project');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'sams.json'), JSON.stringify({
      activation_mode: 'trigger',
    }));

    const config = resolveConfig(projectDir);

    expect(config.activation_mode).toBe('trigger');     // project wins
    expect(config.injection_max_tokens).toBe(30000);    // global applies
    expect(config.hook_enabled).toBe(true);             // default
  });

  test('handles malformed JSON gracefully', () => {
    tempDir = createTempDir('malformed');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), 'this is not json {{{');

    const config = resolveConfig(tempDir);

    // Should get defaults
    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('hybrid');
  });

  test('handles partial/invalid types gracefully', () => {
    tempDir = createTempDir('bad-types');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: 'not-a-bool',          // invalid: not boolean or 'true'/'false'
      activation_mode: 'invalid_mode',     // invalid enum
      injection_max_tokens: 'not-a-number', // invalid type
      sams_excluded_agents: 'not-an-array', // invalid type
    }));

    const config = resolveConfig(tempDir);

    // All should fall back to defaults
    expect(config.hook_enabled).toBe(true);
    expect(config.activation_mode).toBe('hybrid');
    expect(config.injection_max_tokens).toBe(25000);
    expect(config.sams_excluded_agents).toEqual([]);
  });

  test('clamps numeric values to valid ranges', () => {
    tempDir = createTempDir('clamp');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      injection_max_tokens: 999999,  // above max 200000
      tier1_budget_ratio: 5.0,       // above max 1.0
      sams_search_max_results: 0,    // below min 1
    }));

    const config = resolveConfig(tempDir);

    expect(config.injection_max_tokens).toBe(200000);
    expect(config.tier1_budget_ratio).toBe(1.0);
    expect(config.sams_search_max_results).toBe(1);
  });

  test('accepts string booleans "true"/"false"', () => {
    tempDir = createTempDir('string-bool');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      hook_enabled: 'false',
    }));

    const config = resolveConfig(tempDir);
    expect(config.hook_enabled).toBe(false);
  });

  test('merges file_category_suffixes as record', () => {
    tempDir = createTempDir('record-merge');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'fake-config');

    writeFileSync(join(tempDir, 'sams.json'), JSON.stringify({
      file_category_suffixes: {
        todo_registry: '.custom-registry',
        roadmap: '.custom-roadmap',
      },
    }));

    const config = resolveConfig(tempDir);
    expect(config.file_category_suffixes.todo_registry).toBe('.custom-registry');
    expect(config.file_category_suffixes.roadmap).toBe('.custom-roadmap');
  });
});

// ─── seedConfigToProjectMeta Tests ──────────────────────────

describe('seedConfigToProjectMeta', () => {
  let db: Database;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('seeds all config keys into project_meta', () => {
    seedConfigToProjectMeta(db, CONFIG_DEFAULTS);

    const getValue = (key: string): string | null => {
      const row = db.query<{ value: string }, [string]>(
        'SELECT value FROM project_meta WHERE key = ?',
      ).get(key);
      return row?.value ?? null;
    };

    expect(getValue('hook_enabled')).toBe('true');
    expect(getValue('activation_mode')).toBe('hybrid');
    expect(getValue('injection_max_tokens')).toBe('25000');
    expect(getValue('tier1_budget_ratio')).toBe('0.25');
    expect(getValue('tier1_budget_cap')).toBe('6000');
    expect(getValue('sams_search_max_results')).toBe('10');
    expect(getValue('file_search_max_results')).toBe('8');
    expect(getValue('sams_excluded_agents')).toBe('[]');
    expect(getValue('state_update_agents')).toBe('["state-manager"]');
  });

  test('preserves existing keys with INSERT OR IGNORE (§2.4)', () => {
    // First seed
    seedConfigToProjectMeta(db, CONFIG_DEFAULTS);

    // Second seed with modified config — should NOT overwrite
    const modified: SamsConfig = {
      ...CONFIG_DEFAULTS,
      hook_enabled: false,
      injection_max_tokens: 50000,
    };
    seedConfigToProjectMeta(db, modified);

    // Values should be preserved from the first seed, not overwritten
    const hookEnabled = db.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?',
    ).get('hook_enabled');
    expect(hookEnabled?.value).toBe('true');

    const maxTokens = db.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?',
    ).get('injection_max_tokens');
    expect(maxTokens?.value).toBe('25000');
  });
});
