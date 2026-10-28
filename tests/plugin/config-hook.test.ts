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
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SAMS_WRITE_TOOLS, SAMS_SQL_MAINTENANCE_PERMISSION } from '../../src/constants.js';
import {
  applyWriteToolRestrictions,
  createWriteToolConfigHook,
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

    // State-manager overrides present; all write tools (including sams_sql) → allow (CP-052)
    for (const tool of SAMS_WRITE_TOOLS) {
      expect(cfg.agent['state-manager'].permission[tool]).toBe('allow');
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
      expect(cfg.agent['state_manager'].permission[tool]).toBe('allow');
      expect(cfg.agent['State-Manager'].permission[tool]).toBe('allow');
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
      expect(cfg.agent['state-manager'].permission[tool]).toBe('allow');
      expect(cfg.agent['State_Manager'].permission[tool]).toBe('allow');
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
      expect(cfg.agent['state-manager'].permission[tool]).toBe('allow');
    }
  });

  // ─── CP-052 (T-02): sams_sql:maintenance permission gating ──

  test('CP-stm-098: SAMS sets no sams_sql:maintenance rule; sams_sql stays allow; no maintenance tool key', () => {
    const cfg: any = { agent: { 'state-manager': {} } };
    applyWriteToolRestrictions(cfg);
    const perm = cfg.agent['state-manager'].permission;
    // sams_sql tool itself → allow (ordinary writes silent); the maintenance key is left to the user and host
    expect(perm.sams_sql).toBe('allow');
    expect(Object.prototype.hasOwnProperty.call(perm, SAMS_SQL_MAINTENANCE_PERMISSION)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cfg.permission, SAMS_SQL_MAINTENANCE_PERMISSION)).toBe(false);
    // No separate sams_maintenance_sql tool key anywhere (folded into sams_sql)
    expect(cfg.permission.sams_maintenance_sql).toBeUndefined();
    expect(perm.sams_maintenance_sql).toBeUndefined();
  });

  test('CP-052/CP-stm-098: respects an explicit user sams_sql:maintenance rule (agent-level ask/deny/allow not overridden)', () => {
    const cfgAsk: any = { agent: { 'state-manager': { permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'ask' } } } };
    applyWriteToolRestrictions(cfgAsk);
    expect(cfgAsk.agent['state-manager'].permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBe('ask');
    expect(cfgAsk.agent['state-manager'].permission.sams_sql).toBe('allow'); // tool still allowed

    const cfgDeny: any = { agent: { 'state-manager': { permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' } } } };
    applyWriteToolRestrictions(cfgDeny);
    expect(cfgDeny.agent['state-manager'].permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBe('deny');
    expect(cfgDeny.agent['state-manager'].permission.sams_sql).toBe('allow'); // tool still allowed

    const cfgAllow: any = { agent: { 'state-manager': { permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'allow' } } } };
    applyWriteToolRestrictions(cfgAllow);
    expect(cfgAllow.agent['state-manager'].permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBe('allow');
  });

  test('CP-stm-098: user global "*" rules are left untouched and no maintenance key is added after them', () => {
    const cfg: any = { permission: { '*': 'ask' }, agent: { 'state-manager': { permission: { '*': 'deny' } } } };
    applyWriteToolRestrictions(cfg);
    expect(cfg.permission['*']).toBe('ask');
    const perm = cfg.agent['state-manager'].permission;
    expect(perm['*']).toBe('deny');
    expect(Object.prototype.hasOwnProperty.call(perm, SAMS_SQL_MAINTENANCE_PERMISSION)).toBe(false);
  });

  /**
   * CP-stm-098 effective-resolution matrix. Emulates OpenCode v1's evaluation of a plugin ctx.ask
   * (packages/opencode/src/agent/agent.ts:132-151 and :323; session/tools.ts:90-97;
   * permission/index.ts:72-89): rules in order — host defaults ('*': 'allow'), the user's top-level
   * permission, the agent's permission (after this hook), then session rules — and the LAST rule whose
   * permission is '*' or the exact key decides. Config rules carry pattern '*', so the session-scoped
   * ask pattern always matches them. This models the host; it is not the host.
   */
  function effectiveMaintenanceAction(cfg: any, sessionRules: Array<[string, string]> = []): string {
    applyWriteToolRestrictions(cfg);
    const rules: Array<[string, string]> = [
      ['*', 'allow'],
      ...(Object.entries(cfg.permission ?? {}) as Array<[string, string]>),
      ...(Object.entries(cfg.agent?.['state-manager']?.permission ?? {}) as Array<[string, string]>),
      ...sessionRules,
    ];
    const match = rules.filter(([key, action]) =>
      typeof action === 'string' && (key === '*' || key === SAMS_SQL_MAINTENANCE_PERMISSION));
    return match.length > 0 ? match[match.length - 1]![1] : 'ask';
  }

  test('CP-stm-098: effective maintenance permission follows host default and user policy', () => {
    // Default: no user rule → host default allows, no prompt.
    expect(effectiveMaintenanceAction({ agent: { 'state-manager': {} } })).toBe('allow');
    // A user's global policy governs the privileged path too.
    expect(effectiveMaintenanceAction({ permission: { '*': 'ask' }, agent: { 'state-manager': {} } })).toBe('ask');
    expect(effectiveMaintenanceAction({ permission: { '*': 'deny' }, agent: { 'state-manager': {} } })).toBe('deny');
    // Exact user rules for the key, top-level or agent-level.
    expect(effectiveMaintenanceAction({ permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'ask' }, agent: { 'state-manager': {} } })).toBe('ask');
    expect(effectiveMaintenanceAction({ permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' }, agent: { 'state-manager': {} } })).toBe('deny');
    expect(effectiveMaintenanceAction({ agent: { 'state-manager': { permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' } } } })).toBe('deny');
    // Host precedence: a later agent-level wildcard outranks an earlier top-level exact rule.
    expect(effectiveMaintenanceAction({
      permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' },
      agent: { 'state-manager': { permission: { '*': 'allow' } } },
    })).toBe('allow');
    // Session rules (e.g. inherited by a Task child) come last.
    expect(effectiveMaintenanceAction({ agent: { 'state-manager': {} } }, [[SAMS_SQL_MAINTENANCE_PERMISSION, 'deny']])).toBe('deny');
  });

  test('CP-052: respects an explicit user top-level sams_sql:maintenance rule (no agent-level force)', () => {
    const cfg: any = { permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' }, agent: { 'state-manager': {} } };
    applyWriteToolRestrictions(cfg);
    // Top-level user deny preserved; agent-level NOT force-set to 'ask' (so the top-level rule resolves)
    expect(cfg.permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBe('deny');
    expect(cfg.agent['state-manager'].permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBeUndefined();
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

  test('external-definition config hook enforces CP-039 for enabled/disabled × manager present/absent', async () => {
    // CP-stm-112 bundled mode now creates the absent canonical agent; external keeps this legacy no-create path.
    const hook = createWriteToolConfigHook({ definitionMode: 'external' });

    for (const hookEnabled of [true, false]) {
      for (const managerPresent of [true, false]) {
        const cfg: any = {
          // This field is deliberately irrelevant to authority: hook_enabled controls
          // behavioral hooks, not write-tool registration/permissions.
          hook_enabled: hookEnabled,
          agent: managerPresent
            ? { 'state-manager': {}, 'principal-opus': {} }
            : { 'principal-opus': {} },
        };
        await hook(cfg);

        for (const tool of SAMS_WRITE_TOOLS) {
          expect(cfg.permission[tool]).toBe('deny');
          if (managerPresent) {
            expect(cfg.agent['state-manager'].permission[tool]).toBe('allow');
          }
        }
        if (!managerPresent) {
          expect(cfg.agent['state-manager']).toBeUndefined();
        }
      }
    }
  });

  test('actual config hook preserves explicit maintenance override semantics while hooks are disabled', async () => {
    const hook = createWriteToolConfigHook({ configDir: join(mkdtempSync(join(tmpdir(), 'cp112-hook-policy-')), 'config') });
    const cfg: any = {
      hook_enabled: false,
      permission: { [SAMS_SQL_MAINTENANCE_PERMISSION]: 'deny' },
      agent: { 'state-manager': {} },
    };

    await hook(cfg);
    expect(cfg.agent['state-manager'].permission.sams_sql).toBe('allow');
    expect(cfg.permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBe('deny');
    expect(cfg.agent['state-manager'].permission[SAMS_SQL_MAINTENANCE_PERMISSION]).toBeUndefined();
  });
});
