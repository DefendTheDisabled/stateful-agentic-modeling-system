/**
 * Module 8 — Config Hook Tests (§2.5, CP-039)
 *
 * Tests for write tool permission injection via the config hook:
 * - Top-level deny for all write tools
 * - State-manager override (allow)
 * - Name variant matching (state-manager, state_manager, State-Manager)
 * - Multiple state-manager matches
 * - Fail-closed when no state-manager configured
 * - hook_enabled=false bypass
 * - Existing permissions preserved
 * - Permission chain integration (PermissionNext emulation)
 */

import { describe, test, expect } from 'bun:test';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import {
  applyWriteToolRestrictions,
  findStateManagerKeys,
} from '../../src/plugin/config-hook.js';

// ─── findStateManagerKeys Tests ─────────────────────────────

describe('findStateManagerKeys', () => {
  test('finds standard state-manager key', () => {
    const agents = { 'state-manager': {}, 'principal-opus': {} };
    expect(findStateManagerKeys(agents)).toEqual(['state-manager']);
  });

  test('finds underscore variant', () => {
    const agents = { 'state_manager': {}, 'associate-chatgpt': {} };
    expect(findStateManagerKeys(agents)).toEqual(['state_manager']);
  });

  test('finds case-insensitive match', () => {
    const agents = { 'State-Manager': {}, 'principal-opus': {} };
    expect(findStateManagerKeys(agents)).toEqual(['State-Manager']);
  });

  test('finds multiple state-manager variants', () => {
    const agents = { 'state-manager': {}, 'State_Manager': {}, 'principal-opus': {} };
    const keys = findStateManagerKeys(agents);
    expect(keys).toContain('state-manager');
    expect(keys).toContain('State_Manager');
    expect(keys).toHaveLength(2);
  });

  test('returns empty array when no state-manager present', () => {
    const agents = { 'principal-opus': {}, 'associate-chatgpt': {} };
    expect(findStateManagerKeys(agents)).toEqual([]);
  });

  test('handles null/undefined input gracefully', () => {
    expect(findStateManagerKeys(null as any)).toEqual([]);
    expect(findStateManagerKeys(undefined as any)).toEqual([]);
  });

  test('handles empty object', () => {
    expect(findStateManagerKeys({})).toEqual([]);
  });
});

// ─── applyWriteToolRestrictions Tests ───────────────────────

describe('applyWriteToolRestrictions', () => {

  test('denies all write tools at top level for non-state-manager agents', () => {
    const cfg: any = {
      agent: {
        'principal-opus': {},
        'associate-chatgpt': {},
        'assistant-sonnet': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    // Top-level denials present for all write tools
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(cfg.permission[tool]).toBe('deny');
    }
  });

  test('applies state-manager allow overrides', () => {
    const cfg: any = {
      agent: {
        'state-manager': {},
        'principal-opus': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    // Top-level denials present
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(cfg.permission[tool]).toBe('deny');
    }

    // State-manager overrides present; maintenance gate is forced to ask
    for (const tool of SAMS_WRITE_TOOLS) {
      const expected = tool === 'sams_maintenance_sql' ? 'ask' : 'allow';
      expect(cfg.agent['state-manager'].permission[tool]).toBe(expected);
    }

    // Non-state-manager agents do NOT get permission overrides
    expect(cfg.agent['principal-opus'].permission).toBeUndefined();
  });

  test('handles state-manager name variants (underscore, mixed case)', () => {
    const cfg: any = {
      agent: {
        'state_manager': {},
        'State-Manager': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    for (const tool of SAMS_WRITE_TOOLS) {
      const expected = tool === 'sams_maintenance_sql' ? 'ask' : 'allow';
      expect(cfg.agent['state_manager'].permission[tool]).toBe(expected);
      expect(cfg.agent['State-Manager'].permission[tool]).toBe(expected);
    }
  });

  test('applies overrides to multiple state-manager matches', () => {
    const cfg: any = {
      agent: {
        'state-manager': {},
        'State_Manager': {},
        'principal-opus': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    // Both state-manager agents get allow overrides
    for (const tool of SAMS_WRITE_TOOLS) {
      const expected = tool === 'sams_maintenance_sql' ? 'ask' : 'allow';
      expect(cfg.agent['state-manager'].permission[tool]).toBe(expected);
      expect(cfg.agent['State_Manager'].permission[tool]).toBe(expected);
    }
  });

  test('fail-closed: no state-manager in config — denials applied, no agent created', () => {
    const cfg: any = {
      agent: {
        'principal-opus': {},
        'associate-chatgpt': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    // Top-level denials present (fail-closed)
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(cfg.permission[tool]).toBe('deny');
    }

    // No state-manager agent was defensively created
    expect(cfg.agent['state-manager']).toBeUndefined();
    expect(cfg.agent['state_manager']).toBeUndefined();

    // Only original agents present
    expect(Object.keys(cfg.agent)).toEqual(['principal-opus', 'associate-chatgpt']);
  });

  test('preserves existing permissions on other agents', () => {
    const cfg: any = {
      permission: {
        'some_other_tool': 'ask',
      },
      agent: {
        'principal-opus': {
          permission: {
            'edit': 'ask',
            'bash': 'allow',
          },
        },
        'state-manager': {
          permission: {
            'edit': 'allow',
          },
        },
      },
    };

    applyWriteToolRestrictions(cfg);

    // Existing top-level permission preserved
    expect(cfg.permission['some_other_tool']).toBe('ask');

    // Existing agent permissions preserved
    expect(cfg.agent['principal-opus'].permission['edit']).toBe('ask');
    expect(cfg.agent['principal-opus'].permission['bash']).toBe('allow');

    // State-manager existing permissions preserved alongside new ones
    expect(cfg.agent['state-manager'].permission['edit']).toBe('allow');

    // Write tool overrides added to state-manager
    for (const tool of SAMS_WRITE_TOOLS) {
      const expected = tool === 'sams_maintenance_sql' ? 'ask' : 'allow';
      expect(cfg.agent['state-manager'].permission[tool]).toBe(expected);
    }
  });

  test('forces sams_maintenance_sql to ask for state-manager (never bulk allow)', () => {
    const cfg: any = { agent: { 'state-manager': {} } };
    applyWriteToolRestrictions(cfg);
    expect(cfg.permission.sams_maintenance_sql).toBe('deny');
    expect(cfg.agent['state-manager'].permission.sams_maintenance_sql).toBe('ask');
    expect(cfg.agent['state-manager'].permission.sams_sql).toBe('allow');
  });

  test('handles empty config object gracefully', () => {
    const cfg: any = {};

    applyWriteToolRestrictions(cfg);

    // Should initialize permission and agent objects
    expect(cfg.permission).toBeDefined();
    expect(cfg.agent).toBeDefined();

    // Top-level denials present
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(cfg.permission[tool]).toBe('deny');
    }
  });
});

// ─── Permission Chain Integration Test ──────────────────────

/**
 * Emulates OpenCode's PermissionNext resolution chain to verify that
 * the config hook's mutations produce the correct final permission state.
 *
 * OpenCode's actual chain:
 *   Agent.state() → PermissionNext.fromConfig() → merge(defaults, user, agent)
 *   findLast() → last matching rule wins
 *   llm.ts resolveTools() → PermissionNext.disabled() → removes denied tools
 *
 * We emulate the essential behavior: merge top-level + agent-level, last wins.
 */
describe('Permission chain integration', () => {

  /**
   * Emulates PermissionNext resolution: merges top-level (cfg.permission)
   * with agent-level (cfg.agent[name].permission). Agent-level wins (last rule).
   *
   * Returns the set of tool names that would be disabled for the given agent.
   */
  function resolveDisabledTools(cfg: any, agentName: string, allToolNames: string[]): Set<string> {
    const disabled = new Set<string>();
    const topLevel = cfg.permission ?? {};
    const agentLevel = cfg.agent?.[agentName]?.permission ?? {};

    for (const tool of allToolNames) {
      // Build rule sequence: top-level first, agent-level second
      const rules: string[] = [];
      if (topLevel[tool]) rules.push(topLevel[tool]);
      if (agentLevel[tool]) rules.push(agentLevel[tool]);

      // findLast(): last rule wins. 'deny' means disabled.
      const lastRule = rules.length > 0 ? rules[rules.length - 1] : undefined;
      if (lastRule === 'deny') {
        disabled.add(tool);
      }
    }

    return disabled;
  }

  test('principal-opus sees zero write tools after config hook', () => {
    const cfg: any = {
      agent: {
        'principal-opus': {},
        'state-manager': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    const allTools = [
      'sams_search', 'sams_get_state', 'file_search',
      'session_list', 'session_read', 'session_search', 'session_info',
      ...SAMS_WRITE_TOOLS,
    ];

    const principalDisabled = resolveDisabledTools(cfg, 'principal-opus', allTools);

    // All 6 write tools disabled for principal
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(principalDisabled.has(tool)).toBe(true);
    }

    // Read + session tools NOT disabled
    expect(principalDisabled.has('sams_search')).toBe(false);
    expect(principalDisabled.has('sams_get_state')).toBe(false);
    expect(principalDisabled.has('file_search')).toBe(false);
    expect(principalDisabled.has('session_list')).toBe(false);
  });

  test('state-manager sees all tools (write overrides win)', () => {
    const cfg: any = {
      agent: {
        'principal-opus': {},
        'state-manager': {},
      },
    };

    applyWriteToolRestrictions(cfg);

    const allTools = [
      'sams_search', 'sams_get_state', 'file_search',
      'session_list', 'session_read', 'session_search', 'session_info',
      ...SAMS_WRITE_TOOLS,
    ];

    const smDisabled = resolveDisabledTools(cfg, 'state-manager', allTools);

    // Zero tools disabled for state-manager
    expect(smDisabled.size).toBe(0);
  });
});
