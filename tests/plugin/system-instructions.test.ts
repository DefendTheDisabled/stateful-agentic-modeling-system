/**
 * Module 8 — System Transform Handler Tests
 *
 * Tests for experimental.chat.system.transform hook:
 * - Configuration parsing (state_update_agents + sams_excluded_agents from project_meta)
 * - Agent injection layer determination (layered model)
 * - Instruction injection per layer
 * - Setup prompt when unconfigured
 * - SystemInstructionHandler class (DB integration)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  loadBaseInstructions,
  loadStateUpdateInstructions,
  loadSetupInstructions,
  loadSamsCheckInstructions,
  loadOnboardingInstructions,
} from '../../src/prompts/loader.js';
import {
  parseStateUpdateAgents,
  parseExcludedAgents,
  determineAgentLayers as determineAgentLayersRaw,
  buildInstructions as buildInstructionsRaw,
  getAgentNameForSession,
  readProjectMetaConfig,
  SystemInstructionHandler,
} from '../../src/plugin/system-instructions.js';
import type {
  StateUpdateAgentsConfig,
  AgentInjectionLayers,
} from '../../src/plugin/system-instructions.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';

// Suppress unused-import warning — AgentInjectionLayers is the return type of
// determineAgentLayers and is imported for documentation / type-narrowing clarity.
type _AgentInjectionLayersRef = AgentInjectionLayers;

// ─── Configuration Parsing: parseStateUpdateAgents ──────────

describe('parseStateUpdateAgents', () => {
  test('returns unconfigured for null', () => {
    const result = parseStateUpdateAgents(null);
    expect(result.kind).toBe('unconfigured');
  });

  test('returns unconfigured for undefined', () => {
    const result = parseStateUpdateAgents(undefined);
    expect(result.kind).toBe('unconfigured');
  });

  test('returns unconfigured for empty string', () => {
    const result = parseStateUpdateAgents('');
    expect(result.kind).toBe('unconfigured');
  });

  test('returns unconfigured for whitespace', () => {
    const result = parseStateUpdateAgents('   ');
    expect(result.kind).toBe('unconfigured');
  });

  test('parses "*" as all', () => {
    const result = parseStateUpdateAgents('*');
    expect(result.kind).toBe('all');
  });

  test('parses "primary" keyword', () => {
    const result = parseStateUpdateAgents('primary');
    expect(result.kind).toBe('primary');
  });

  test('parses "subagents" keyword', () => {
    const result = parseStateUpdateAgents('subagents');
    expect(result.kind).toBe('subagents');
  });

  test('parses JSON array of agent names', () => {
    const result = parseStateUpdateAgents('["Principal-Opus", "Associate-Gemini"]');
    expect(result.kind).toBe('named');
    if (result.kind === 'named') {
      expect(result.agents).toEqual(['Principal-Opus', 'Associate-Gemini']);
    }
  });

  test('parses mixed array with keywords and names', () => {
    const result = parseStateUpdateAgents('["primary", "Associate-Gemini"]');
    expect(result.kind).toBe('mixed');
    if (result.kind === 'mixed') {
      expect(result.includes).toContain('primary');
      expect(result.includes).toContain('Associate-Gemini');
    }
  });

  test('parses single-element keyword array as simple keyword', () => {
    const result = parseStateUpdateAgents('["primary"]');
    expect(result.kind).toBe('primary');
  });

  test('parses ["*"] array form as all (the sams.json all-agents form)', () => {
    const result = parseStateUpdateAgents('["*"]');
    expect(result.kind).toBe('all');
  });

  test('"*" supersedes other entries in the array', () => {
    const result = parseStateUpdateAgents('["*", "primary", "Some-Agent"]');
    expect(result.kind).toBe('all');
  });

  test('handles trimming of whitespace', () => {
    const result = parseStateUpdateAgents('  *  ');
    expect(result.kind).toBe('all');
  });

  test('returns unconfigured for invalid JSON', () => {
    const result = parseStateUpdateAgents('not-valid-json');
    expect(result.kind).toBe('unconfigured');
  });

  test('returns unconfigured for empty JSON array', () => {
    const result = parseStateUpdateAgents('[]');
    expect(result.kind).toBe('unconfigured');
  });
});

// ─── Configuration Parsing: parseExcludedAgents ─────────────

describe('parseExcludedAgents', () => {
  test('returns default excluded set for null', () => {
    const result = parseExcludedAgents(null);
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
    expect(result.size).toBe(2);
  });

  test('returns default excluded set for undefined', () => {
    const result = parseExcludedAgents(undefined);
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });

  test('returns default excluded set for empty string', () => {
    const result = parseExcludedAgents('');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });

  test('returns default excluded set for whitespace-only string', () => {
    const result = parseExcludedAgents('   ');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });

  test('parses valid JSON array and lowercases all names', () => {
    const result = parseExcludedAgents('["Associate-Fresh", "My-Custom-Agent"]');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('my-custom-agent')).toBe(true);
    expect(result.size).toBe(2);
  });

  test('parses single-element JSON array', () => {
    const result = parseExcludedAgents('["CustomExcluded"]');
    expect(result.has('customexcluded')).toBe(true);
    expect(result.size).toBe(1);
  });

  test('returns defaults for empty JSON array', () => {
    const result = parseExcludedAgents('[]');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });

  test('returns defaults for invalid JSON', () => {
    const result = parseExcludedAgents('not-json');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });

  test('returns defaults for malformed JSON', () => {
    const result = parseExcludedAgents('[unclosed');
    expect(result.has('associate-fresh')).toBe(true);
    expect(result.has('fresh')).toBe(true);
  });
});

// ─── Agent Layer Determination Tests ────────────────────────

describe('determineAgentLayers', () => {
  const defaultExcluded = new Set(['associate-fresh', 'fresh']);
  const emptyExcluded = new Set<string>();
  const determineAgentLayers = (
    agentName: string,
    config: StateUpdateAgentsConfig,
    excludedAgents: Set<string>,
    sessionIsSubagent?: boolean,
  ) => determineAgentLayersRaw(agentName, config, excludedAgents, sessionIsSubagent, 'adopted');

  describe('excluded agents → { excluded: true }', () => {
    test('associate-fresh is excluded by default set', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Associate-Fresh', config, defaultExcluded);
      expect(result).toEqual({ excluded: true });
    });

    test('excluded check is case-insensitive', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('ASSOCIATE-FRESH', config, defaultExcluded);
      expect(result).toEqual({ excluded: true });
    });

    test('"fresh" shorthand is excluded by default', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('fresh', config, defaultExcluded);
      expect(result).toEqual({ excluded: true });
    });

    test('custom excluded agent returns excluded', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const customExcluded = new Set(['my-custom-agent']);
      const result = determineAgentLayers('My-Custom-Agent', config, customExcluded);
      expect(result).toEqual({ excluded: true });
    });

    test('associate-fresh NOT excluded when set is empty', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Associate-Fresh', config, emptyExcluded);
      expect(result.excluded).toBe(false);
    });
  });

  // CP-stm-115 C12: the State-update layer tells callers how to task state-manager; state-manager
  // never takes it, under any config kind, even when named.
  describe('state-manager → { excluded: false, base: true, stateUpdate: false, setupPrompt: false }', () => {
    test('state-manager never gets stateUpdate, whatever the config kind', () => {
      for (const config of [{ kind: 'all' }, { kind: 'primary' }, { kind: 'subagents' }, { kind: 'named', agents: ['state-manager'] },
        { kind: 'mixed', includes: ['primary', 'state-manager'] }] as StateUpdateAgentsConfig[]) {
        const result = determineAgentLayers('state-manager', config, defaultExcluded);
        expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
      }
    });

    test('state_manager (underscore variant) does not get stateUpdate either', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('state_manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('name variants are excluded where an ordinary agent does get stateUpdate (audit A2)', () => {
      // Under "all" an ordinary agent receives the layer, so only state-manager handling can explain false.
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      expect(determineAgentLayers('ordinary-agent', config, defaultExcluded)).toMatchObject({ excluded: false, stateUpdate: true });
      for (const name of ['state_manager', 'State-Manager', 'STATE_MANAGER']) {
        expect(determineAgentLayers(name, config, defaultExcluded)).toMatchObject({ excluded: false, base: true, stateUpdate: false });
      }
    });

    test('state-manager gets neither stateUpdate nor the setup prompt with unconfigured', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });
  });

  describe('state-update configured agent → { excluded: false, base: true, stateUpdate: true, setupPrompt: false }', () => {
    test('"all" config: any agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"primary" config: primary agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"subagents" config: subagent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"named" config: listed agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'named',
        agents: ['Principal-Opus', 'Associate-Gemini'],
      };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"mixed" config: primary keyword matches primary agent', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'mixed',
        includes: ['primary', 'Associate-Gemini'],
      };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });
  });

  describe('non-state-update agent → { excluded: false, base: true, stateUpdate: false, setupPrompt: false }', () => {
    test('"primary" config: subagent gets base only', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('"subagents" config: principal gets base only', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('"named" config: unlisted agent gets base only', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'named',
        agents: ['Principal-Opus'],
      };
      const result = determineAgentLayers('Associate-ChatGPT', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('"all" config: associate-gemini gets stateUpdate (not base only)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });
  });

  describe('unconfigured + non-state-manager → { excluded: false, base: true, stateUpdate: false, setupPrompt: true }', () => {
    test('unconfigured principal gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: false });
    });

    test('unconfigured subagent gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: false });
    });

    test('unconfigured assistant gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Assistant-Sonnet', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: false });
    });
  });

  describe('unconfigured + state-manager → { excluded: false, base: true, stateUpdate: false, setupPrompt: false }', () => {
    test('unconfigured state-manager gets Base only: no stateUpdate (CP-stm-115 C12), no setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });
  });

  describe('sessionIsSubagent parameter (parentID-aware classification)', () => {
    test('"primary" config + sessionIsSubagent=false → stateUpdate (session says primary)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Agent name looks like a subagent, but session context says primary
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded, false);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"primary" config + sessionIsSubagent=true → no stateUpdate (session says subagent)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Agent name looks like primary, but session context says subagent
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('"subagents" config + sessionIsSubagent=true → stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"subagents" config + sessionIsSubagent=false → no stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded, false);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
    });

    test('sessionIsSubagent=undefined → falls back to name-based heuristic', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Without session context, uses name heuristic: Principal-Opus is primary
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, undefined);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('state-manager never gets stateUpdate, whatever sessionIsSubagent says (CP-stm-115 C12)', () => {
      for (const sub of [true, false, undefined]) {
        const result = determineAgentLayers('state-manager', { kind: 'all' }, defaultExcluded, sub);
        expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: false });
      }
    });

    test('"mixed" config + sessionIsSubagent respects session context for keywords', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'mixed',
        includes: ['subagents', 'Principal-Opus'],
      };
      // Name says Principal, but session says subagent → "subagents" keyword should match
      const result = determineAgentLayers('Principal-Partner', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('excluded agent remains excluded regardless of sessionIsSubagent', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Associate-Fresh', config, defaultExcluded, false);
      expect(result).toEqual({ excluded: true });
    });

    test('"all" config: sessionIsSubagent does not affect result (all agents get stateUpdate)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result1 = determineAgentLayers('SomeAgent', config, defaultExcluded, true);
      const result2 = determineAgentLayers('SomeAgent', config, defaultExcluded, false);
      expect(result1).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
      expect(result2).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"named" config: sessionIsSubagent does not affect named matching', () => {
      const config: StateUpdateAgentsConfig = { kind: 'named', agents: ['Principal-Opus'] };
      // Named matching is by name, not by session context
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });
  });
});

// ─── buildInstructions Tests ────────────────────────────────

describe('buildInstructions', () => {
  const defaultExcluded = new Set(['associate-fresh', 'fresh']);
  const buildInstructions = (
    agentName: string,
    config: StateUpdateAgentsConfig,
    excludedAgents: Set<string>,
    sessionIsSubagent?: boolean,
  ) => buildInstructionsRaw(agentName, config, excludedAgents, sessionIsSubagent, 'adopted');

  test('excluded agent: returns null', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('Associate-Fresh', config, defaultExcluded);
    expect(result).toBeNull();
  });

  test('excluded check is case-insensitive', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('ASSOCIATE-FRESH', config, defaultExcluded);
    expect(result).toBeNull();
  });

  test('base-only agent: returns SAMS instructions (not null)', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    const result = buildInstructions('Associate-Gemini', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).toContain('<sams:state>');
    expect(result).toContain('ICM');
    // Should NOT contain state-update or setup instructions
    expect(result).not.toContain('# SAMS State-Update Layer');
    expect(result).not.toContain('SAMS Setup Required');
  });

  // CP-070 A-01/A-11, as corrected by CP-stm-075 C05: the Base layer states the real
  // marker/ICM boundary. SAMS owns what it pushes (message text, not tool outputs); the
  // agent owns what it pulls (ordinary tool outputs judged by value to the work ahead).
  test('CP-070 A-01: Base layer states the true marker/ICM boundary', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    const base = buildInstructions('Associate-Gemini', config, defaultExcluded);

    expect(base).not.toBeNull();

    // Retained identifiers.
    expect(base).toContain('ICM');
    expect(base).toContain('sams_search');
    expect(base).toContain('sams_get_state');

    // Both injected surfaces are named as message text rather than tool outputs. The ICM
    // list handle the old sentence named is stale, so C05 no longer cites it.
    expect(base).toContain('SAMS supplies `<sams:state>` and `<sams:activation>` as message text, not tool outputs.');
    expect(base).not.toContain('manageable-outputs');

    // CP-stm-078 §5.2 C: on a notice host the start block and notices are stored history the
    // agent may manage, so the replay claim and "neither needs management" are gone; what
    // compression does (no re-send) and where current state lives replace them.
    expect(base).toContain(
      'Compressing a stored `<sams:state>` block or notice does not cause SAMS to send it again; current state remains available through `sams_search` and `sams_get_state`.',
    );
    expect(base).not.toContain('neither needs management or preservation from you');
    expect(base).not.toContain('SAMS replays or recomputes session-start state');

    // Pulled results are ordinary tool outputs judged by value, with only the
    // identified-state re-fetch licensing fact — not search-result reproducibility.
    expect(base).toContain('`sams_search` and `sams_get_state` results are ordinary tool outputs');
    expect(base).toContain('manage each by its value to the work ahead, not by its SAMS origin');
    expect(base).toContain('identified state can be retrieved again when needed');

    // CP-stm-115 B2: the write-authority sentence restated what the top role guard, the State-update
    // layer and write-tool visibility already say; it is gone from Base.
    expect(base).not.toContain('If you are not state-manager, do not write state entries directly');

    // Retired/false claims are gone.
    expect(base).not.toContain('<sams:retrieved>');
    expect(base).not.toContain('do_not_extract');
    expect(base).not.toContain('protected from all ICM');
    expect(base).not.toContain('do not target with ICM tools');
  });

  test('base-only agent: returned string does NOT contain caller system content', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    const result = buildInstructions('Associate-Gemini', config, defaultExcluded);

    // buildInstructions returns ONLY the SAMS portion — no base system prompt
    expect(result).not.toContain('You are a helpful assistant');
  });

  test('state-update agent: returns BASE + STATE_UPDATE instructions', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('Principal-Opus', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).toContain('/sams-state-update');
    expect(result).toContain('# SAMS State-Update Layer');
    expect(result).toContain('state-manager');
    expect(result).not.toContain('SAMS Setup Required');
  });

  test('state-manager: returns BASE only (NOT skipped; CP-stm-115 C12: no State-update layer)', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('state-manager', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toBe(loadBaseInstructions());
    expect(result).not.toContain('# SAMS State-Update Layer');
  });

  test('state-manager also injected with unconfigured config', () => {
    const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
    const result = buildInstructions('state-manager', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).not.toContain('# SAMS State-Update Layer');
    expect(result).not.toContain('SAMS Setup Required');
  });

  test('unconfigured non-state-manager: returns BASE + SETUP instructions', () => {
    const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
    const result = buildInstructions('Principal-Opus', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).toContain('state_update_agents');
    expect(result).toContain('discuss');
    // Should NOT contain state-update layer content
    expect(result).not.toContain('# SAMS State-Update Layer');
  });

  test('multi-layer instructions are joined with double newline separator', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('Principal-Opus', config, defaultExcluded);
    // Result should contain base and state-update joined by \n\n
    expect(result).not.toBeNull();
    expect(result!).toContain('\n\n');
  });

  test('custom excluded agent: returns null', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const customExcluded = new Set(['my-excluded-agent']);
    const result = buildInstructions('My-Excluded-Agent', config, customExcluded);
    expect(result).toBeNull();
  });

  test('state_manager underscore variant is also injected', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    const result = buildInstructions('state_manager', config, defaultExcluded);
    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).not.toContain('# SAMS State-Update Layer');
  });

  test('sessionIsSubagent=true + "subagents" config: gets state-update layer', () => {
    const config: StateUpdateAgentsConfig = { kind: 'subagents' };
    const result = buildInstructions('Principal-Opus', config, defaultExcluded, true);
    expect(result).not.toBeNull();
    expect(result).toContain('/sams-state-update');
  });

  test('sessionIsSubagent=false + "subagents" config: no state-update layer', () => {
    const config: StateUpdateAgentsConfig = { kind: 'subagents' };
    const result = buildInstructions('Principal-Opus', config, defaultExcluded, false);
    expect(result).not.toBeNull();
    // CP-036: base prompt mentions /sams-state-update (self-sufficiency), but state-update LAYER not applied
    expect(result).not.toContain('# SAMS State-Update Layer');  // state-update layer content
    expect(result).toContain('Stateful Agentic'); // Still gets base
  });

  test('sessionIsSubagent passed through to layer determination', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    // session says it's a subagent, so "primary" config should NOT match
    const result = buildInstructions('Principal-Opus', config, defaultExcluded, true);
    expect(result).not.toBeNull();
    // CP-036: base prompt mentions /sams-state-update (self-sufficiency), but state-update LAYER not applied
    expect(result).not.toContain('# SAMS State-Update Layer');  // state-update layer content
  });

  // ─── CP-stm-074 C6a: the reminder passage in the composed Base layer ───────
  //
  // The old passage promised that `todo` + ALWAYS_LOADED + foundational "ensures the entry
  // is injected at the start of every session until resolved". `injection/pipeline.ts`
  // CP085 A3 now renders every eligible pin full or listed, while still routing the
  // resolution/retirement METHOD to state-manager rather than restating it for everyone.
  const REMINDER_REQUEST = 'discuss its content and scope, then task state-manager to record it';
  const PINNED_FULL_OR_LISTED =
    'Session-start selection shows every pinned reminder — in full when it fits, otherwise as a listed line.';
  const HANDOFF = 'assess retirement under its Reminder resolution and retirement guidance';
  const RETIRED_GUARANTEE = 'This ensures the entry is injected at the start of every session until resolved.';

  // The single home of C6b's retirement method. Read from the canonical template rather than
  // restated here, so this cannot drift into asserting a copy of the text against itself.
  const RETIREMENT_HEADING = '### Reminder resolution and retirement';
  const TWO_FLAG_METHOD =
    'set both `injection_priority: \'ARCHIVE\'` and `foundational: false`';
  const ROLE_TEMPLATE = readFileSync(
    join(import.meta.dir, '..', '..', 'src', 'templates', 'agent', 'state-manager.md'),
    'utf8',
  );

  /** Present wherever the Base layer is composed; the detailed method never is. */
  const expectReminderPassage = (composed: string | null) => {
    expect(composed).not.toBeNull();
    expect(composed).toContain(REMINDER_REQUEST);
    expect(composed).toContain(PINNED_FULL_OR_LISTED);
    expect(composed).not.toContain('These settings give eligible reminders budgeted priority, not guaranteed delivery.');
    expect(composed).toContain(HANDOFF);

    // The retired unconditional guarantee must be gone, not merely reworded around.
    expect(composed).not.toContain(RETIRED_GUARANTEE);
    expect(composed).not.toContain('ensures the entry is injected');

    // C6b's retirement METHOD lives in the state-manager ROLE file, which the host loads as
    // the agent prompt — not via buildInstructions. Base names the guidance as a handoff; it
    // must not carry the two-flag operation itself.
    //
    // Asserted as a PAIR against the role template, deliberately. On their own, the two
    // `not.toContain` lines below are vacuous: neither string appears in the pre-C6a base.md
    // either, so they could not fail against the text this CP replaced, and a green run would
    // be no evidence that placement is correct. Reading the template establishes the positive
    // half, so the pair means "present in the canonical role, absent from the composed system
    // layers" rather than "absent from a file that never had it".
    //
    // Scope of that claim, precisely: this establishes presence in the role template and
    // absence from the composition. It does NOT establish that the role template is the only
    // home — a duplicate of C6b elsewhere in the canonical prompt set would still pass.
    expect(ROLE_TEMPLATE).toContain(RETIREMENT_HEADING);
    expect(ROLE_TEMPLATE).toContain(TWO_FLAG_METHOD);
    expect(composed).not.toContain(RETIREMENT_HEADING);
    expect(composed).not.toContain(TWO_FLAG_METHOD);

    // This one DOES discriminate against the replaced text: the old passage ended with
    // "update its `injection_priority` to `'ARCHIVE'`".
    expect(composed).not.toContain("'ARCHIVE'");
  };

  // CP-stm-115 B1/M2: the passage stays in Base, so every caller (including a Base-only one, CP-stm-074
  // §4.4) keeps the request; it asks for "an every-session reminder", and how that is stored (todo,
  // ALWAYS_LOADED, foundational) is state-manager's own item 6.
  const STORAGE_RECIPE =
    "Record a requested every-session reminder as a `todo` with `injection_priority: 'ALWAYS_LOADED'` and `foundational: true`.";

  test('C6a: a configured caller receives the reminder passage once, from Base', () => {
    const composed = buildInstructions('Principal-Opus', { kind: 'primary' }, defaultExcluded);
    expect(composed).toContain('# SAMS State-Update Layer');
    expectReminderPassage(composed);
    expect(occurrences(composed!, REMINDER_REQUEST)).toBe(1);
    expect(composed!.indexOf(REMINDER_REQUEST)).toBeLessThan(composed!.indexOf('# SAMS State-Update Layer'));
    expect(composed).toContain('task state-manager to record it as an every-session reminder');
    expect(composed).not.toContain("`injection_priority: 'ALWAYS_LOADED'`");
  });

  test('C6a: a base-only agent still carries the request, without storage fields (CP-stm-115 review R2)', () => {
    // Associate-Gemini under "primary" gets Base and NOT the state-update layer.
    const composed = buildInstructions('Associate-Gemini', { kind: 'primary' }, defaultExcluded);
    expect(composed).not.toContain('# SAMS State-Update Layer');
    expectReminderPassage(composed);
    expect(composed).not.toContain("`injection_priority: 'ALWAYS_LOADED'`");
  });

  test('C6a: state-manager holds the storage recipe and retirement method in its role file', () => {
    expect(occurrences(ROLE_TEMPLATE, STORAGE_RECIPE)).toBe(1);
    expect(ROLE_TEMPLATE).toContain(RETIREMENT_HEADING);
    expect(ROLE_TEMPLATE).toContain(TWO_FLAG_METHOD);
  });

  test('C6a: an ordinary configured caller with no ACF-specific name receives it too', () => {
    // CP-stm-074 SS2: SAMS core use must be serviceable to non-ACF callers. Nothing in the
    // reminder path may be gated on an ACF role name.
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    expectReminderPassage(buildInstructions('build', config, defaultExcluded));
  });

  test('C6a control: an excluded agent still receives nothing at all', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    expect(buildInstructions('Associate-Fresh', config, defaultExcluded)).toBeNull();
  });

  test('C6a control: a non-adopted project receives neither the passage nor the guarantee', () => {
    // Fails closed per CP-061: the normal Base layer is withheld entirely, so the reminder
    // passage is absent. Without this control the "absent" assertions above could be
    // satisfied by a build that emits no Base at all.
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const composed = buildInstructionsRaw('Principal-Opus', config, defaultExcluded, undefined, 'in_progress');
    expect(composed).not.toContain(REMINDER_REQUEST);
    expect(composed).not.toContain(PINNED_FULL_OR_LISTED);
    expect(composed).not.toContain(RETIRED_GUARANTEE);
  });

  // ─── CP-stm-075 composed-layer contracts (C01/C02/C03/C04/C11/C13) ───
  // These assert the emitted instruction text and branch selection only; recipient
  // execution is observed separately after deployment (CP-stm-075 §7.3(b)).
  const ROLE_GUARD =
    'Only state-manager writes SAMS state. Instructions below to task it apply to other agents; state-manager executes the corresponding operations directly and never self-tasks.';
  const COMPLEX_QUERY_ESCALATION =
    'For complex database queries (aggregates, joins, lineage traversal, telemetry analysis), task **state-manager** — it reasons about state evolution and has schema expertise via `sams_sql`.';
  const RETRIEVAL_TRIGGERS =
    'Search when the task gives a reason to expect relevant state beyond the injection:';
  const NARROWEST_PULL =
    'Prefer the narrowest pull (`sams_get_state` for a listed entry, `sams_search` for an area).';
  const PRE_TASK_LOAD =
    '**Make sure `/sams-state-update` is loaded** before tasking state-manager; it defines the request contract.';
  const REQUEST_OUTLINE =
    'Your request includes state entries to create/update, retrieval ratings for entries SAMS injected or you retrieved, agent assessments for new Session Performance entries, and your director attribution (your session ID, framework role, and agent identity) — concurrent parts of the same workflow.';
  const RECOVERY_BOUNDARY =
    "Ordinary state evolution goes through state-manager's governed write tools. Surface state errors you detect and request correction when warranted; state-manager's `sams_sql` maintenance mode is for genuine recovery/correction only. `/sams-state-update` supplies the boundary.";
  const QUALIFIED_MARKDOWN_LINE =
    '- Do not create markdown state without established `markdown_legacy`, `markdown_emergency`, or caller-explicit `explicit_dual_write` authority; infer neither legacy authority from file presence nor freshness from file absence.';

  const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;
  /** The nearest Markdown heading (levels 1–3) that precedes `index`. */
  const headingBefore = (text: string, index: number): string | undefined =>
    [...text.slice(0, index).matchAll(/^#{1,3} .+$/gmu)].at(-1)?.[0];

  test('CP-stm-075 C01/C11: retrieval escalation appears once, at the end of State Retrieval', () => {
    const base = buildInstructions('Associate-Gemini', { kind: 'primary' }, defaultExcluded)!;

    expect(base).not.toContain('### Available Tools');
    expect(occurrences(base, COMPLEX_QUERY_ESCALATION)).toBe(1);

    const escalation = base.indexOf(COMPLEX_QUERY_ESCALATION);
    expect(headingBefore(base, escalation)).toBe('### State Retrieval');

    // Final order inside State Retrieval: triggers, the C11 paragraph, then the escalation.
    const triggers = base.indexOf(RETRIEVAL_TRIGGERS);
    const pull = base.indexOf(NARROWEST_PULL);
    expect(triggers).toBeGreaterThan(base.indexOf('### State Retrieval'));
    expect(pull).toBeGreaterThan(triggers);
    expect(escalation).toBeGreaterThan(pull);
    expect(base).not.toContain("You don't need exact terms");
  });

  // ─── CP-stm-085 Stage 2 D1/D2: Base describes the session-start snapshot and its retrieval cue ───
  const SNAPSHOT_PARAGRAPH =
    "At session start SAMS places a snapshot of this project's state in your context, wrapped in `<sams:state>` markers — its opening line says what it holds. It is current as of its selection; SAMS may report later changes as notices (below). Read any entry it lists by ID with sams_get_state.";
  const SNAPSHOT_RETRIEVAL_CUE = '- an entry in the session-start snapshot bears on the issue in front of you;';

  test('CP-stm-085 D1/D2: Base describes the session-start snapshot and cues retrieval from its entries', () => {
    for (const composed of [
      buildInstructions('Associate-Gemini', { kind: 'primary' }, defaultExcluded),
      buildInstructions('state-manager', { kind: 'all' }, defaultExcluded),
    ]) {
      expect(composed).not.toBeNull();
      const base = composed!;
      expect(occurrences(base, SNAPSHOT_PARAGRAPH)).toBe(1);
      expect(occurrences(base, SNAPSHOT_RETRIEVAL_CUE)).toBe(1);
      expect(headingBefore(base, base.indexOf(SNAPSHOT_PARAGRAPH))).toBe('### Injected State');
      expect(headingBefore(base, base.indexOf(SNAPSHOT_RETRIEVAL_CUE))).toBe('### State Retrieval');
      // The replaced claims described a scored fill and a named index that the block no longer carries.
      for (const replaced of [
        'Each entry carries metadata',
        'Injection is partial by design',
        'highest-ranked entries',
        'Available State Index',
      ]) {
        expect(base).not.toContain(replaced);
      }
    }
  });

  test('CP-stm-075 C02: the composed caller layers carry the role guard once, from Base, before State-update', () => {
    const composed = buildInstructions('Principal-Opus', { kind: 'all' }, defaultExcluded)!;
    // Both layers are present, so a single guard is not an artefact of a missing layer.
    expect(composed).toContain('## SAMS — Stateful Agentic Modeling System');
    expect(composed).toContain('# SAMS State-Update Layer');
    expect(occurrences(composed, ROLE_GUARD)).toBe(1);
    expect(composed.indexOf(ROLE_GUARD)).toBeLessThan(composed.indexOf('# SAMS State-Update Layer'));
    // CP-stm-115 C12: state-manager receives Base, with its guard, and not the callers' layer, so the
    // layer's own "if you are state-manager" sentence is gone as well.
    const manager = buildInstructions('state-manager', { kind: 'all' }, defaultExcluded)!;
    expect(occurrences(manager, ROLE_GUARD)).toBe(1);
    expect(manager).not.toContain('# SAMS State-Update Layer');
    expect(composed).not.toContain('If you are state-manager, execute the governed operations directly');
  });

  // CP-stm-115 U2: How to Prepare, Maintenance Edit Boundary and Tasking State-Manager became one
  // Tasking section; the recovery boundary is state-manager's, and the caller is told to report errors.
  const TASKING_CONTRACT =
    'Task state-manager via the Task tool with one complete structured request: state entries to create or update, retrieval ratings for entries SAMS injected or you retrieved, agent assessments for new Session Performance entries, and your director attribution (your session ID, framework role, and agent identity).';
  const CORRECTION_ROUTE = 'When you find a state error, ask state-manager to correct it, with your evidence.';

  test('CP-stm-075 C03/C04 as revised by CP-stm-115 U2: one tasking section points to the skill contract and routes corrections', () => {
    const composed = buildInstructions('Principal-Opus', { kind: 'all' }, defaultExcluded)!;

    expect(occurrences(composed, '## Tasking State-Manager')).toBe(1);
    for (const gone of ['## How to Prepare', '## Maintenance Edit Boundary', '## What to Provide to State-Manager', REQUEST_OUTLINE, RECOVERY_BOUNDARY]) {
      expect(composed).not.toContain(gone);
    }
    expect(composed).toContain(PRE_TASK_LOAD);
    expect(composed).toContain(TASKING_CONTRACT);
    expect(composed).toContain(CORRECTION_ROUTE);
    // The detailed request contract is single-homed in /sams-state-update, not restated here.
    expect(composed).not.toContain('on_behalf_of_session_id');
    const tasking = composed.indexOf('## Tasking State-Manager');
    expect(composed.indexOf(PRE_TASK_LOAD)).toBeGreaterThan(tasking);
    expect(composed.indexOf(CORRECTION_ROUTE)).toBeGreaterThan(composed.indexOf(PRE_TASK_LOAD));

    // A Base-only recipient receives none of it.
    const baseOnly = buildInstructions('Associate-Gemini', { kind: 'primary' }, defaultExcluded)!;
    expect(baseOnly).not.toContain('## Tasking State-Manager');
    expect(baseOnly).not.toContain(PRE_TASK_LOAD);
  });

  test('CP-stm-075 C13: every non-adopted status carries the qualified markdown line between its unchanged neighbours', () => {
    const statuses: Array<string | null> = ['not_started', 'in_progress', 'opted_out', 'verified', 'malformed', '', null];
    for (const status of statuses) {
      for (const agent of ['Principal-Opus', 'state-manager']) {
        const composed = buildInstructionsRaw(agent, { kind: 'all' }, defaultExcluded, undefined, status)!;
        expect(composed).toContain('## SAMS Lifecycle Setup / Onboarding');
        const lines = composed.split('\n');
        const at = lines.indexOf(QUALIFIED_MARKDOWN_LINE);
        expect(at).toBeGreaterThan(0);
        expect(lines[at - 1]).toBe('- Treat explicit SAMS reads as migration/diagnostic evidence only, not authoritative project state.');
        // Release item M (K-11): the neighbouring bullet now names sams_adopt's one-step route for a new project.
        expect(lines[at + 1]).toBe('- A migrated project is set adopted only after the approved migration checks and the exclusive neutral-hold closeout in `/state-migration` are complete; `sams_adopt` is the one-step route only for a project starting empty.');
        expect(lines[at + 2]).toBe('- Route any approved lifecycle or state operation through state-manager.');
      }
    }
    // The adopted branch never carries the lifecycle block, and excluded agents receive nothing.
    expect(buildInstructions('Principal-Opus', { kind: 'all' }, defaultExcluded)).not.toContain(QUALIFIED_MARKDOWN_LINE);
    expect(buildInstructionsRaw('Associate-Fresh', { kind: 'all' }, defaultExcluded, undefined, 'not_started')).toBeNull();
  });
});

// ─── getAgentNameForSession Tests ───────────────────────────

describe('getAgentNameForSession', () => {
  test('returns agent name from session tree when node exists', () => {
    const mockSessionManager = {
      getSessionTree: () => new Map([
        ['ses_abc', { sessionId: 'ses_abc', parentSessionId: null, agentName: 'Principal-Opus', model: 'opus', children: [] }],
      ]),
    };
    const result = getAgentNameForSession('ses_abc', mockSessionManager as any);
    expect(result).toBe('Principal-Opus');
  });

  test('returns "primary" when session not in tree', () => {
    const mockSessionManager = {
      getSessionTree: () => new Map(),
    };
    const result = getAgentNameForSession('ses_unknown', mockSessionManager as any);
    expect(result).toBe('primary');
  });

  test('returns agent name for subagent session', () => {
    const mockSessionManager = {
      getSessionTree: () => new Map([
        ['ses_parent', { sessionId: 'ses_parent', parentSessionId: null, agentName: 'Principal-Opus', model: 'opus', children: ['ses_child'] }],
        ['ses_child', { sessionId: 'ses_child', parentSessionId: 'ses_parent', agentName: 'Associate-Gemini', model: 'gemini', children: [] }],
      ]),
    };
    const result = getAgentNameForSession('ses_child', mockSessionManager as any);
    expect(result).toBe('Associate-Gemini');
  });
});

// ─── readProjectMetaConfig (DB reader) Tests ────────────────

describe('readProjectMetaConfig', () => {
  let db: Database;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db, 'test-project');
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('returns null when key does not exist', () => {
    const result = readProjectMetaConfig(db, 'nonexistent_key');
    expect(result).toBeNull();
  });

  test('returns value for state_update_agents key', () => {
    db.query(
      `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'primary')`,
    ).run();

    const result = readProjectMetaConfig(db, 'state_update_agents');
    expect(result).toBe('primary');
  });

  test('returns value for sams_excluded_agents key', () => {
    db.query(
      `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["Custom-Agent"]')`,
    ).run();

    const result = readProjectMetaConfig(db, 'sams_excluded_agents');
    expect(result).toBe('["Custom-Agent"]');
  });

  test('returns null for sams_excluded_agents when not set', () => {
    const result = readProjectMetaConfig(db, 'sams_excluded_agents');
    expect(result).toBeNull();
  });

  test('returns correct value when multiple keys exist', () => {
    db.query(
      `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
    ).run();
    db.query(
      `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["Bot"]')`,
    ).run();

    expect(readProjectMetaConfig(db, 'state_update_agents')).toBe('*');
    expect(readProjectMetaConfig(db, 'sams_excluded_agents')).toBe('["Bot"]');
  });
});

// ─── SystemInstructionHandler (DB Integration) Tests ────────

describe('SystemInstructionHandler', () => {
  let db: Database;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db, 'test-project');
  });

  afterEach(() => {
    cleanupDb(db);
  });

  // CP-050 (F1): governance config comes from the required in-memory config, NOT project_meta.
  // mk() builds the handler from CONFIG_DEFAULTS + overrides. "All agents" is expressed via
  // sams.json as the array form ['*'] (parallel to ['primary']/['subagents']); the bridge
  // JSON.stringify(['*']) -> '["*"]' -> parseStateUpdateAgents -> kind:'all'.
  const mk = (over: Partial<SamsConfig> = {}): SystemInstructionHandler =>
    new SystemInstructionHandler(db, { ...CONFIG_DEFAULTS, ...over });

  describe('constructor reads governance from config', () => {
    test('reads unconfigured for the default ["state-manager"] config', () => {
      const handler = mk(); // default state_update_agents: ['state-manager']
      expect(handler.getConfig().kind).toBe('unconfigured');
    });

    test('reads default excluded agents when sams_excluded_agents is default ([])', () => {
      const handler = mk();
      expect(handler.getExcludedAgents().has('associate-fresh')).toBe(true);
      expect(handler.getExcludedAgents().has('fresh')).toBe(true);
    });

    test('reads "primary" keyword config', () => {
      const handler = mk({ state_update_agents: ['primary'] });
      expect(handler.getConfig().kind).toBe('primary');
    });

    test('reads "subagents" keyword config', () => {
      const handler = mk({ state_update_agents: ['subagents'] });
      expect(handler.getConfig().kind).toBe('subagents');
    });

    test('reads ["*"] (the array form of the "*" keyword) → all', () => {
      // CP-050 audit T1: the canonical sams.json "all agents" form. Bare "*" resolves to
      // ['*'] (mergeAgentList), then parseStateUpdateAgents maps items.includes('*') → all.
      const handler = mk({ state_update_agents: ['*'] });
      expect(handler.getConfig().kind).toBe('all');
    });

    test('reads named-array config', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus', 'Associate-Gemini'] });
      const config = handler.getConfig();
      expect(config.kind).toBe('named');
      if (config.kind === 'named') {
        expect(config.agents).toContain('Principal-Opus');
        expect(config.agents).toContain('Associate-Gemini');
      }
    });

    test('reads ["*"] config as all-agents (sams.json all form, CP-050)', () => {
      const handler = mk({ state_update_agents: ['*'] });
      expect(handler.getConfig().kind).toBe('all');
    });

    test('reads custom excluded agents from config', () => {
      const handler = mk({ sams_excluded_agents: ['Custom-Excluded'] });
      expect(handler.getExcludedAgents().has('custom-excluded')).toBe(true);
    });

    test('reads both governance keys independently on construction', () => {
      const handler = mk({ state_update_agents: ['primary'], sams_excluded_agents: ['Blocked-Agent'] });
      expect(handler.getConfig().kind).toBe('primary');
      expect(handler.getExcludedAgents().has('blocked-agent')).toBe(true);
    });
  });

  describe('isExcluded()', () => {
    test('default: associate-fresh is excluded', () => {
      const handler = mk();
      expect(handler.isExcluded('Associate-Fresh')).toBe(true);
    });

    test('default: exclusion check is case-insensitive', () => {
      const handler = mk();
      expect(handler.isExcluded('ASSOCIATE-FRESH')).toBe(true);
    });

    test('default: "fresh" shorthand is excluded', () => {
      const handler = mk();
      expect(handler.isExcluded('fresh')).toBe(true);
    });

    test('default: non-excluded agent returns false', () => {
      const handler = mk();
      expect(handler.isExcluded('Principal-Opus')).toBe(false);
    });

    test('custom excluded set: custom agent is excluded', () => {
      const handler = mk({ sams_excluded_agents: ['My-Bot'] });
      expect(handler.isExcluded('My-Bot')).toBe(true);
      // associate-fresh not in custom list — not excluded
      expect(handler.isExcluded('Associate-Fresh')).toBe(false);
    });

    test('state-manager is not in default excluded set', () => {
      const handler = mk();
      expect(handler.isExcluded('state-manager')).toBe(false);
    });
  });

  describe('getInstructions method', () => {
    test('state-update agent gets base + state-update instructions', () => {
      // Named config including Principal-Opus → it is a state-update agent.
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Principal-Opus');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      expect(result).toContain('/sams-state-update');
    });

    test('non-state-update agent gets base instructions only', () => {
      const handler = mk({ state_update_agents: ['primary'] });
      const result = handler.getInstructions('Associate-Gemini');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      // CP-036: base prompt mentions /sams-state-update (self-sufficiency), but state-update LAYER not applied
      expect(result).not.toContain('# SAMS State-Update Layer');  // state-update layer content
    });

    test('excluded agent: returns null', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Associate-Fresh');

      expect(result).toBeNull();
    });

    test('state-manager gets injection (not skipped)', () => {
      // CP-stm-115 C12: state-manager receives Base, never the callers' State-update layer.
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('state-manager');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      expect(result).not.toContain('# SAMS State-Update Layer');
    });

    test('unconfigured: returns instructions with setup prompt', () => {
      // Default ['state-manager'] → unconfigured (setup gate fires for non-state-manager).
      const handler = mk();
      const result = handler.getInstructions('Principal-Opus');

      expect(result).not.toBeNull();
      expect(result).toContain('state_update_agents');
      expect(result).toContain('discuss');
    });

    test('returned instructions do not contain caller system content', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Principal-Opus');

      // getInstructions returns ONLY the SAMS portion
      expect(result).not.toContain('Base system prompt');
      expect(result).not.toContain('You are a helpful assistant');
    });

    test('sessionIsSubagent=true overrides name-based classification', () => {
      const handler = mk({ state_update_agents: ['primary'] });
      // Name says Principal (primary), but session says subagent
      const result = handler.getInstructions('Principal-Opus', true);

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic'); // Gets base layer
      // CP-036: base prompt mentions /sams-state-update, but state-update LAYER not applied
      expect(result).not.toContain('# SAMS State-Update Layer');
    });

    test('sessionIsSubagent=false with "subagents" config: no state-update', () => {
      const handler = mk({ state_update_agents: ['subagents'] });
      // Session says primary (not subagent), so "subagents" config should NOT match
      const result = handler.getInstructions('Associate-Gemini', false);

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      // CP-036: base prompt mentions /sams-state-update, but state-update LAYER not applied
      expect(result).not.toContain('# SAMS State-Update Layer');
    });

    test('sessionIsSubagent=undefined: falls back to name-based heuristic', () => {
      const handler = mk({ state_update_agents: ['primary'] });
      // No session context — falls back to name heuristic
      const result = handler.getInstructions('Principal-Opus', undefined);

      expect(result).not.toBeNull();
      expect(result).toContain('/sams-state-update'); // Name says primary
    });

    // ─── CP-037: Session ID Injection ──────────────────────────

    test('session ID injected when provided', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Principal-Opus', false, 'ses_test_abc123');

      expect(result).not.toBeNull();
      expect(result).toContain('Your session ID: ses_test_abc123');
    });

    test('session ID NOT injected when undefined', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Principal-Opus', false, undefined);

      expect(result).not.toBeNull();
      expect(result!).not.toContain('Your session ID:');
    });

    test('session ID NOT injected when empty string', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Principal-Opus', false, '');

      expect(result).not.toBeNull();
      expect(result!).not.toContain('Your session ID:');
    });

    test('excluded agent returns null even with session ID', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('Associate-Fresh', false, 'ses_test_abc123');

      expect(result).toBeNull();
    });

    test('state-manager receives session ID even with pending summaries', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      // state-manager gets session ID regardless of pending summary path
      const result = handler.getInstructions('state-manager', false, 'ses_test_sm001');

      expect(result).not.toBeNull();
      expect(result).toContain('Your session ID: ses_test_sm001');
    });

    test('pending-summary output includes active entries and quarantines physical inactive rows', () => {
      const insert = db.query<null, [string, string, string]>(`
        INSERT INTO state_entries (
          entry_id, type, title, content, actor_type, estimated_tokens, metadata
        ) VALUES (?, ?, ?, 'summary source content', 'agent', 9000,
          '{"compact_summary_source":"extractive"}')
      `);
      insert.run('active-summary-entry', 'working_model', 'Active summary');
      insert.run('inactive-summary-entry', 'context_consolidated', 'Inactive summary');

      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('state-manager') ?? '';

      expect(result).toContain('Pending compact_summary Generation');
      expect(result).toContain('active-summary-entry');
      expect(result).toContain('Active summary');
      expect(result).not.toContain('inactive-summary-entry');
      expect(result).not.toContain('Inactive summary');
    });

    test('re-reads migration_status on every call and exposes normal layers only for exact adopted', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });

      const adopted = handler.getInstructions('Principal-Opus');
      expect(adopted).toContain('Stateful Agentic');
      expect(adopted).toContain('# SAMS State-Update Layer');

      db.query(`UPDATE project_meta SET value = 'in_progress' WHERE key = 'migration_status'`).run();
      const migrating = handler.getInstructions('Principal-Opus');
      expect(migrating).toContain('SAMS Lifecycle Setup / Onboarding');
      expect(migrating).not.toContain('Stateful Agentic');
      expect(migrating).not.toContain('# SAMS State-Update Layer');

      db.query(`UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'`).run();
      const readopted = handler.getInstructions('Principal-Opus');
      expect(readopted).toContain('Stateful Agentic');
      expect(readopted).toContain('# SAMS State-Update Layer');
    });

    test('treats every non-exact lifecycle value as non-adopted', () => {
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const negativeStatuses: Array<string | null> = [
        'not_started', 'in_progress', 'opted_out', 'verified',
        '"adopted"', "'adopted'", ' adopted ', 'unknown', '', null,
      ];

      for (const status of negativeStatuses) {
        if (status === null) {
          db.query(`DELETE FROM project_meta WHERE key = 'migration_status'`).run();
        } else {
          db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', ?)`).run(status);
        }
        const instructions = handler.getInstructions('Principal-Opus') ?? '';
        expect(instructions).not.toContain('Stateful Agentic');
        expect(instructions).not.toContain('# SAMS State-Update Layer');
        expect(instructions).toContain('SAMS Lifecycle Setup / Onboarding');
        expect(instructions).not.toContain('This project has SAMS installed but no state data has been migrated yet');
      }

      db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', 'opted_out')`).run();
      const optedOut = handler.getInstructions('Principal-Opus') ?? '';
      expect(optedOut).toContain('This project is opted out');
      expect(optedOut).not.toContain('Start fresh');
    });

    test('withholds state-manager Base/State-update and pending-state payload pre-adoption while preserving session telemetry', () => {
      db.query(`UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'`).run();
      const handler = mk({ state_update_agents: ['Principal-Opus'] });
      const result = handler.getInstructions('state-manager', false, 'ses_pre_adoption') ?? '';

      expect(result).not.toContain('Stateful Agentic');
      expect(result).not.toContain('# SAMS State-Update Layer');
      expect(result).not.toContain('Pending compact_summary Generation');
      expect(result).toContain('Your session ID: ses_pre_adoption');
    });
  });

  describe('refreshConfig() (CP-050: governance config no longer re-read)', () => {
    test('does NOT re-read state_update_agents from project_meta (config authority)', () => {
      const handler = mk(); // default ['state-manager'] → unconfigured
      expect(handler.getConfig().kind).toBe('unconfigured');

      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      // CP-050 1b: refreshConfig drops the governance config re-reads. Re-reading them would
      // re-introduce a project_meta config read and flip to 'unconfigured' once Change 3
      // deletes those keys (Kimi FM-3.3). Config is authoritative from construction.
      handler.refreshConfig();
      expect(handler.getConfig().kind).toBe('unconfigured'); // UNCHANGED — not re-read
    });

    test('does NOT re-read sams_excluded_agents from project_meta', () => {
      const handler = mk();
      expect(handler.isExcluded('Associate-Fresh')).toBe(true);

      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["Custom-Bot"]')`,
      ).run();

      handler.refreshConfig();
      // Excluded set unchanged from construction-time default — not re-read from project_meta.
      expect(handler.getExcludedAgents().has('custom-bot')).toBe(false);
      expect(handler.isExcluded('Associate-Fresh')).toBe(true);
    });

    test('DOES refresh migration_status (STATE) from project_meta', () => {
      db.query(
        `INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', 'not_started')`,
      ).run();
      const handler = mk();
      expect(handler.getMigrationStatus()).toBe('not_started');

      db.query(`UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'`).run();
      handler.refreshConfig();
      expect(handler.getMigrationStatus()).toBe('adopted'); // STATE is still refreshed
    });

    test('refreshConfig is idempotent when nothing changes', () => {
      const handler = mk({ state_update_agents: ['primary'] });
      expect(handler.getConfig().kind).toBe('primary');

      handler.refreshConfig();
      expect(handler.getConfig().kind).toBe('primary'); // governance unchanged (not re-read)
      expect(handler.getExcludedAgents().has('associate-fresh')).toBe(true);
    });
  });
});

// ─── CP-050: SystemInstructionHandler config authority (DD-N5, 1b) ──────────

describe('SystemInstructionHandler — CP-050 config authority', () => {
  let db: Database;
  const cfg = (over: Partial<SamsConfig>): SamsConfig => ({ ...CONFIG_DEFAULTS, ...over });

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db, 'test-project');
  });
  afterEach(() => { cleanupDb(db); });

  test('reads state_update_agents from config, NOT project_meta (divergence proof)', () => {
    // project_meta '*' would resolve to 'all' on the legacy path. Config ['primary'] → 'primary'.
    db.query(`INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`).run();
    const handler = new SystemInstructionHandler(db, cfg({ state_update_agents: ['primary'] }));
    expect(handler.getConfig().kind).toBe('primary'); // config wins — project_meta NOT consulted
  });

  test('reads sams_excluded_agents from config, NOT project_meta', () => {
    db.query(`INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["from-db"]')`).run();
    const handler = new SystemInstructionHandler(db, cfg({ sams_excluded_agents: ['from-config'] }));
    expect(handler.getExcludedAgents().has('from-config')).toBe(true);
    expect(handler.getExcludedAgents().has('from-db')).toBe(false);
  });

  test('JSON.stringify bridge: config ["state-manager"] → unconfigured (setup gate preserved, DD-N5)', () => {
    const handler = new SystemInstructionHandler(db, cfg({ state_update_agents: ['state-manager'] }));
    expect(handler.getConfig().kind).toBe('unconfigured');
    // A non-state-manager agent still receives a (base + setup) instruction block.
    expect(handler.getInstructions('Principal-Opus', false)).not.toBeNull();
  });

  test('migration_status still read from project_meta (STATE) when config provided', () => {
    db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', 'adopted')`).run();
    const handler = new SystemInstructionHandler(db, cfg({}));
    expect(handler.getMigrationStatus()).toBe('adopted');
  });

  test('state_update_agents staleness self-heals (the live CP-050 bug)', () => {
    // Live bug: project_meta holds the stale write-once ['primary']; sams.json resolves
    // ['primary','principal-partner']. Pre-CP-050 the handler read the stale project_meta
    // value and Principal-Partner did NOT receive the state-update layer after restart.
    db.query(`INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '["primary"]')`).run();
    const handler = new SystemInstructionHandler(db, cfg({ state_update_agents: ['primary', 'principal-partner'] }));

    const config = handler.getConfig();
    expect(config.kind).toBe('mixed'); // 'primary' keyword + 'principal-partner' name
    if (config.kind === 'mixed') {
      expect(config.includes).toContain('principal-partner');
    }

    // Behavior: Principal-Partner now receives the state-update layer (base + state-update),
    // which is strictly longer than an unlisted subagent's base-only instructions.
    const partner = handler.getInstructions('principal-partner', true) ?? '';
    const unlisted = handler.getInstructions('unlisted-subagent', true) ?? '';
    expect(partner.length).toBeGreaterThan(unlisted.length);
  });
});

// ─── CP-stm-094 G-B: the delivered installation setup reaches initial not_started ─────

describe('CP-stm-094 G-B - installation setup reaches the initial pre-adoption path', () => {
  const excluded = new Set(['associate-fresh', 'fresh']);
  const UNCONFIGURED: StateUpdateAgentsConfig = { kind: 'unconfigured' };
  const CONFIGURED: StateUpdateAgentsConfig = { kind: 'primary' };
  const SETUP = loadSetupInstructions();
  const BASE = loadBaseInstructions();
  const STATE_UPDATE = loadStateUpdateInstructions();
  const SAMS_CHECK = loadSamsCheckInstructions();
  const LIFECYCLE_HEADING = '## SAMS Lifecycle Setup / Onboarding';
  const FEDERATION_HEADING = '### Federation — workspace';
  // The whole existing setup, not only the new paragraph: agent choice, model choice, restart.
  const WHOLE_SETUP = [
    '## SAMS Setup Required',
    'Subagents return setup needs to their caller',
    '### Project roots',
    'With no roots, SAMS is off.',
    FEDERATION_HEADING,
    '### Embedding model',
    '### Directors — `state_update_agents`',
    '### State-manager and applying changes',
    'Configuring `state_update_agents` ends this setup layer',
  ];

  test('initial unconfigured not_started gets the whole existing setup, then lifecycle withholding, and no payload layers', () => {
    expect(determineAgentLayersRaw('Principal-Opus', UNCONFIGURED, excluded, false, 'not_started'))
      .toEqual({ excluded: false, base: false, stateUpdate: false, setupPrompt: true, onboarding: true });
    const text = buildInstructionsRaw('Principal-Opus', UNCONFIGURED, excluded, false, 'not_started')!;
    expect(text.startsWith(SETUP)).toBe(true);
    for (const part of WHOLE_SETUP) expect(text).toContain(part);
    // Installation and restart precede the adoption diagnosis (restart-before-adoption order).
    expect(text.indexOf('**OpenCode service restart**')).toBeLessThan(text.indexOf(LIFECYCLE_HEADING));
    expect(text).toContain('Adoption has not started.');
    expect(text).toContain('Normal SAMS state instructions and payloads are withheld because migration_status is "not_started"');
    expect(text).not.toContain(BASE);
    expect(text).not.toContain(STATE_UPDATE);
    // Consent, deferral and isolation are distinct actions; no implicit write.
    expect(text).toContain('obtain consent before writing');
    expect(text).toContain('If it reports `unconfigured`');
    expect(text).toContain('Leave a deferred choice unchanged');
    expect(text).toContain('`false` for isolation');
    expect(text).toContain('Diagnose an unavailable explicit choice rather than substituting a workspace.');
  });

  test('a subagent session receives the same text, whose first instruction returns setup needs to its caller', () => {
    const child = buildInstructionsRaw('Associate-Gemini', UNCONFIGURED, excluded, true, 'not_started')!;
    expect(child).toBe(buildInstructionsRaw('Principal-Opus', UNCONFIGURED, excluded, false, 'not_started')!);
    expect(child).toContain('Subagents return setup needs to their caller');
  });

  test('configured not_started, state-manager and excluded agents receive no new setup question', () => {
    const configured = buildInstructionsRaw('Principal-Opus', CONFIGURED, excluded, false, 'not_started')!;
    expect(configured).not.toContain('SAMS Setup Required');
    expect(configured).not.toContain(FEDERATION_HEADING);
    expect(configured.startsWith(LIFECYCLE_HEADING)).toBe(true);
    const all = buildInstructionsRaw('Principal-Opus', { kind: 'all' }, excluded, false, 'not_started')!;
    expect(all).toBe(configured); // any configured installation: lifecycle-only, identical text
    const sm = buildInstructionsRaw('state-manager', UNCONFIGURED, excluded, true, 'not_started')!;
    expect(sm).not.toContain('SAMS Setup Required');
    expect(sm.startsWith(LIFECYCLE_HEADING)).toBe(true);
    expect(buildInstructionsRaw('Associate-Fresh', UNCONFIGURED, excluded, true, 'not_started')).toBeNull();
  });

  test('every other non-adopted status keeps lifecycle-only diagnosis even when unconfigured', () => {
    for (const status of ['in_progress', 'opted_out', 'verified', 'malformed', '', null, undefined, 'Not_Started', ' not_started']) {
      expect(determineAgentLayersRaw('Principal-Opus', UNCONFIGURED, excluded, false, status))
        .toEqual({ excluded: false, base: false, stateUpdate: false, setupPrompt: false, onboarding: true });
      const text = buildInstructionsRaw('Principal-Opus', UNCONFIGURED, excluded, false, status)!;
      expect(text).not.toContain('SAMS Setup Required');
      expect(text.startsWith(LIFECYCLE_HEADING)).toBe(true);
    }
  });

  test('adopted behaviour: unconfigured keeps base + setup; configured text is exactly base + state-update (CP-stm-104: SAMS check after base)', () => {
    // CP-stm-104 §9.1 adds the SAMS check block after the Base layer for every non-excluded agent except state-manager.
    expect(buildInstructionsRaw('Principal-Opus', UNCONFIGURED, excluded, false, 'adopted')).toBe([BASE, SAMS_CHECK, SETUP].join('\n\n'));
    const configured = buildInstructionsRaw('Principal-Opus', CONFIGURED, excluded, false, 'adopted')!;
    expect(configured).toBe([BASE, SAMS_CHECK, STATE_UPDATE].join('\n\n'));
    expect(configured).not.toContain(FEDERATION_HEADING);
    expect(buildInstructionsRaw('Associate-Gemini', CONFIGURED, excluded, true, 'adopted')).toBe([BASE, SAMS_CHECK].join('\n\n'));
    expect(buildInstructionsRaw('state-manager', CONFIGURED, excluded, true, 'adopted')).not.toContain(SAMS_CHECK);
  });

  test('the real SystemInstructionHandler delivers the setup on a fresh not_started project with default (unconfigured) settings', () => {
    const { db } = createTestDb();
    try {
      seedProjectMeta(db);
      db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('migration_status', 'not_started')`).run();
      const handler = new SystemInstructionHandler(db, { ...CONFIG_DEFAULTS });
      const text = handler.getInstructions('Principal-Opus', false, 'ses_cp094_gb') ?? '';
      expect(text.startsWith(SETUP)).toBe(true);
      expect(text).toContain(LIFECYCLE_HEADING);
      expect(text.endsWith('Your session ID: ses_cp094_gb')).toBe(true);
      // Completing installation settings suppresses the layer for every later project/session.
      const done = new SystemInstructionHandler(db, { ...CONFIG_DEFAULTS, state_update_agents: ['primary'] });
      expect(done.getInstructions('Principal-Opus', false, 'ses_cp094_gb2') ?? '').not.toContain('SAMS Setup Required');
    } finally {
      cleanupDb(db);
    }
  });

  test('the onboarding prompt points to the setup paragraph instead of restating a federation method', () => {
    const onboarding = loadOnboardingInstructions();
    expect(onboarding).toContain('During initial `not_started` setup with unconfigured installation settings, use the federation section in SAMS Setup Required.');
    expect(onboarding).not.toContain('ask the user to approve the proposed workspace root');
  });

  // Forced prompt-load failure in a child process: the minimal fallback keeps the distinctions.
  // The same probe without the preload is the positive control (real setup.md text).
  function probe(preload: boolean): Record<string, string | null> {
    const moduleUrl = pathToFileURL(join(import.meta.dir, '..', '..', 'src', 'plugin', 'system-instructions.ts')).href;
    const script = `import(${JSON.stringify(moduleUrl)}).then(m => { const ex = new Set(['associate-fresh']);` +
      ` const b = (cfg, status) => m.buildInstructions('Principal-Opus', cfg, ex, false, status);` +
      ` console.log('CP094_PROBE ' + JSON.stringify({ initial: b({ kind: 'unconfigured' }, 'not_started'),` +
      ` configured: b({ kind: 'primary' }, 'not_started'), inProgress: b({ kind: 'unconfigured' }, 'in_progress'),` +
      ` adopted: b({ kind: 'unconfigured' }, 'adopted') })); });`;
    const args = preload
      ? ['--preload', join(import.meta.dir, '..', 'fixtures', 'cp094-prompt-load-failure.preload.ts'), '-e', script]
      : ['-e', script];
    const run = spawnSync(process.execPath, args, { cwd: join(import.meta.dir, '..', '..'), encoding: 'utf8', timeout: 60_000 });
    const line = (run.stdout ?? '').split(/\r?\n/).find(l => l.startsWith('CP094_PROBE '));
    if (!line) throw new Error(`probe produced no result (status ${run.status}): ${run.stderr}`);
    return JSON.parse(line.slice('CP094_PROBE '.length));
  }

  test('prompt-load failure: the fallback setup keeps consent/skip/repair/subagent/non-adoption distinctions on the same gate', () => {
    const real = probe(false);
    expect(real.initial).toContain('## SAMS Setup Required');
    expect(real.initial).not.toContain('[SAMS Setup]');

    const fallback = probe(true);
    expect(fallback.initial).not.toContain('## SAMS Setup Required');
    expect(fallback.initial).toContain('[SAMS Setup] state_update_agents is not configured.');
    for (const phrase of [
      'offers one consent-based federation choice with this installation setup',
      'if sams_status reports an unconfigured federation',
      'Valid selections or isolation need no question',
      'unavailable selections need repair, not silent fallback',
      'Subagents return setup needs to their caller',
      'Configuration and restart do not establish project adoption',
    ]) expect(fallback.initial).toContain(phrase);
    expect(fallback.initial).toContain(LIFECYCLE_HEADING);
    expect(fallback.configured).not.toContain('[SAMS Setup]');
    expect(fallback.inProgress).not.toContain('[SAMS Setup]');
    expect(fallback.adopted).toContain('[SAMS Setup]');
  }, 120_000);
});
