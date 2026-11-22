/**
 * Write-tool visibility by agent name (CP-039), after the v1 config hook.
 *
 * Retired with the v1 plugin entry (release E1-B): src/plugin/config-hook.ts (findStateManagerKeys,
 * applyWriteToolRestrictions, createWriteToolConfigHook), which mutated the host's agent and permission config. What it
 * carried is live in v2, in other places:
 *   - what counts as a state-manager: isStateManager (src/plugin/system-instructions.ts), a case-insensitive substring
 *     match on "state-manager" or "state_manager";
 *   - who sees the SAMS write tools: registerShaping (src/host/v2/shaping.ts) deletes SAMS_WRITE_TOOLS from every
 *     request unless the agent is a state-manager that is also on the current configured roster, whether or not
 *     hook_enabled is set;
 *   - permissions: SAMS installs no rule (src/host/v2/permission.ts); the host evaluates the user's allow/ask/deny
 *     policy, so the CP-stm-098 override semantics have no SAMS-side surface left.
 *
 * Read by body, the native tests that already carry the rest: tests/host/v2/p2-shaping.test.ts ('P2-T4: all hooks filter
 * actual request identities against the current configured roster', 'P2-T4: manager visibility is deletion-only and
 * preserves host user deny/ask', 'P2-T4: disabling behavioral hooks never disables write-tool hiding') and
 * tests/host/v2/p2-permission.test.ts (P2-T7: no rule or forced prompt, exact ask metadata, deny/feedback/timeout, a
 * saved resource cannot grant another session). None of them pins the name-variant decision or its composition with the
 * roster for variants; this file does. Together with those tests it covers the four-state matrix the v1 hook test
 * covered: hooks on and off by manager present and absent.
 */

import { describe, expect, test } from 'bun:test';
import type { ShapingKind, ShapingRequest } from '@sams/opencode-v2';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { isStateManager } from '../../src/plugin/system-instructions.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { Activation } from '../../src/host/v2/activation.js';
import { registerShaping } from '../../src/host/v2/shaping.js';
import { fakeHost } from '../host/v2/fake-host.js';

describe('isStateManager: the name decision behind write-tool visibility', () => {
  test.each([
    'state-manager',
    'state_manager',
    'State-Manager',
    'STATE_MANAGER',
    'State_Manager',
    'my-state-manager',
    'clone-STATE_MANAGER-2',
  ])('%s is a state-manager', name => {
    expect(isStateManager(name)).toBe(true);
  });

  test.each([
    'principal-opus',
    'associate-chatgpt',
    'assistant-sonnet',
    'statemanager',
    'state manager',
    'state-mgr',
    'manager',
    'state',
  ])('%s is not', name => {
    expect(isStateManager(name)).toBe(false);
  });
});

describe('request shaping applies the name decision to the configured roster', () => {
  const kinds: ShapingKind[] = ['context', 'compaction', 'generate'];
  const writes = (tools: Record<string, unknown>) => SAMS_WRITE_TOOLS.filter(name => name in tools);

  async function shapedHost(roster: string[]) {
    const host = fakeHost('/cp039-variants');
    host.agents = roster.map(id => ({ id }));
    const activation = new Activation('cp039-variants');
    // Behavioral hooks are off: shaping still hides the write tools, then returns before it touches instructions,
    // so no instruction handler is needed.
    const state = {
      resolvedConfig: { ...CONFIG_DEFAULTS, hook_enabled: false },
      projectPath: '/cp039-variants',
    } as unknown as SAMSPluginState;
    await registerShaping(host, activation, state);
    async function request(kind: ShapingKind, agent: string) {
      const event = {
        sessionID: 'ses_cp039',
        agent,
        system: [{ type: 'text', text: 'native' }],
        messages: [],
        tail: [],
        tools: Object.fromEntries(['sams_search', ...SAMS_WRITE_TOOLS].map(name => [name, { description: name }])),
      };
      await host.request(kind, event as unknown as ShapingRequest);
      return event;
    }
    return { request, close: () => activation.cleanup() };
  }

  test('every name variant on the roster sees the write tools; a non-variant, and a variant missing from the roster, does not', async () => {
    const variants = ['state-manager', 'state_manager', 'State-Manager', 'my-STATE_MANAGER-clone'];
    const w = await shapedHost(['ordinary-agent', 'statemanager', ...variants]);
    try {
      for (const kind of kinds) {
        for (const agent of variants) {
          const event = await w.request(kind, agent);
          expect({ kind, agent, writes: writes(event.tools) }).toEqual({ kind, agent, writes: [...SAMS_WRITE_TOOLS] });
          expect(event.tools.sams_search).toBeDefined();
        }
        for (const agent of ['ordinary-agent', 'statemanager', 'stray-state-manager']) {
          const event = await w.request(kind, agent);
          expect({ kind, agent, writes: writes(event.tools) }).toEqual({ kind, agent, writes: [] });
          expect(event.tools.sams_search).toBeDefined();
        }
      }
    } finally {
      await w.close();
    }
  });

  test('hooks off and no state-manager on the roster: even a state-manager name sees no write tool (fail closed)', async () => {
    const w = await shapedHost(['ordinary-agent']);
    try {
      for (const kind of kinds) {
        expect(writes((await w.request(kind, 'state-manager')).tools)).toEqual([]);
      }
    } finally {
      await w.close();
    }
  });
});
