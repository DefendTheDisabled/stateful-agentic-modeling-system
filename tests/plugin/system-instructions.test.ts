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
import {
  parseStateUpdateAgents,
  parseExcludedAgents,
  determineAgentLayers,
  buildInstructions,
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

  describe('state-manager → { excluded: false, base: true, stateUpdate: true, setupPrompt: false }', () => {
    test('state-manager always gets stateUpdate regardless of config kind', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('state_manager (underscore variant) also gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('state_manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('state-manager gets stateUpdate even with unconfigured', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });
  });

  describe('state-update configured agent → { excluded: false, base: true, stateUpdate: true, setupPrompt: false }', () => {
    test('"all" config: any agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"primary" config: primary agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"subagents" config: subagent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"named" config: listed agent gets stateUpdate', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'named',
        agents: ['Principal-Opus', 'Associate-Gemini'],
      };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"mixed" config: primary keyword matches primary agent', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'mixed',
        includes: ['primary', 'Associate-Gemini'],
      };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });
  });

  describe('non-state-update agent → { excluded: false, base: true, stateUpdate: false, setupPrompt: false }', () => {
    test('"primary" config: subagent gets base only', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: true });
    });

    test('"subagents" config: principal gets base only', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: true });
    });

    test('"named" config: unlisted agent gets base only', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'named',
        agents: ['Principal-Opus'],
      };
      const result = determineAgentLayers('Associate-ChatGPT', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: true });
    });

    test('"all" config: associate-gemini gets stateUpdate (not base only)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'all' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });
  });

  describe('unconfigured + non-state-manager → { excluded: false, base: true, stateUpdate: false, setupPrompt: true }', () => {
    test('unconfigured principal gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: true });
    });

    test('unconfigured subagent gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: true });
    });

    test('unconfigured assistant gets setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('Assistant-Sonnet', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: true, onboarding: true });
    });
  });

  describe('unconfigured + state-manager → { excluded: false, base: true, stateUpdate: true, setupPrompt: false }', () => {
    test('unconfigured state-manager gets stateUpdate, not setupPrompt', () => {
      const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });
  });

  describe('sessionIsSubagent parameter (parentID-aware classification)', () => {
    test('"primary" config + sessionIsSubagent=false → stateUpdate (session says primary)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Agent name looks like a subagent, but session context says primary
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded, false);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"primary" config + sessionIsSubagent=true → no stateUpdate (session says subagent)', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Agent name looks like primary, but session context says subagent
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: true });
    });

    test('"subagents" config + sessionIsSubagent=true → stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"subagents" config + sessionIsSubagent=false → no stateUpdate', () => {
      const config: StateUpdateAgentsConfig = { kind: 'subagents' };
      const result = determineAgentLayers('Associate-Gemini', config, defaultExcluded, false);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: false, setupPrompt: false, onboarding: true });
    });

    test('sessionIsSubagent=undefined → falls back to name-based heuristic', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      // Without session context, uses name heuristic: Principal-Opus is primary
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, undefined);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('state-manager always gets stateUpdate regardless of sessionIsSubagent', () => {
      const config: StateUpdateAgentsConfig = { kind: 'primary' };
      const result = determineAgentLayers('state-manager', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: false });
    });

    test('"mixed" config + sessionIsSubagent respects session context for keywords', () => {
      const config: StateUpdateAgentsConfig = {
        kind: 'mixed',
        includes: ['subagents', 'Principal-Opus'],
      };
      // Name says Principal, but session says subagent → "subagents" keyword should match
      const result = determineAgentLayers('Principal-Partner', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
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
      expect(result1).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
      expect(result2).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });

    test('"named" config: sessionIsSubagent does not affect named matching', () => {
      const config: StateUpdateAgentsConfig = { kind: 'named', agents: ['Principal-Opus'] };
      // Named matching is by name, not by session context
      const result = determineAgentLayers('Principal-Opus', config, defaultExcluded, true);
      expect(result).toEqual({ excluded: false, base: true, stateUpdate: true, setupPrompt: false, onboarding: true });
    });
  });
});

// ─── buildInstructions Tests ────────────────────────────────

describe('buildInstructions', () => {
  const defaultExcluded = new Set(['associate-fresh', 'fresh']);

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
    expect(result).not.toContain('Five Principles');
    expect(result).not.toContain('SAMS Setup Required');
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
    expect(result).toContain('Five Principles');
    expect(result).toContain('state-manager');
    expect(result).not.toContain('SAMS Setup Required');
  });

  test('state-manager: returns BASE + STATE_UPDATE instructions (NOT skipped)', () => {
    const config: StateUpdateAgentsConfig = { kind: 'all' };
    const result = buildInstructions('state-manager', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).toContain('/sams-state-update');
  });

  test('state-manager also injected with unconfigured config', () => {
    const config: StateUpdateAgentsConfig = { kind: 'unconfigured' };
    const result = buildInstructions('state-manager', config, defaultExcluded);

    expect(result).not.toBeNull();
    expect(result).toContain('Stateful Agentic');
    expect(result).toContain('/sams-state-update');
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
    expect(result).not.toContain('Five Principles');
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
    expect(result).toContain('/sams-state-update');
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
    expect(result).not.toContain('Five Principles');  // state-update layer content
    expect(result).toContain('Stateful Agentic'); // Still gets base
  });

  test('sessionIsSubagent passed through to layer determination', () => {
    const config: StateUpdateAgentsConfig = { kind: 'primary' };
    // session says it's a subagent, so "primary" config should NOT match
    const result = buildInstructions('Principal-Opus', config, defaultExcluded, true);
    expect(result).not.toBeNull();
    // CP-036: base prompt mentions /sams-state-update (self-sufficiency), but state-update LAYER not applied
    expect(result).not.toContain('Five Principles');  // state-update layer content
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

  describe('constructor reads both configs', () => {
    test('reads unconfigured when state_update_agents not in DB', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.getConfig().kind).toBe('unconfigured');
    });

    test('reads default excluded agents when sams_excluded_agents not in DB', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.getExcludedAgents().has('associate-fresh')).toBe(true);
      expect(handler.getExcludedAgents().has('fresh')).toBe(true);
    });

    test('reads "*" config from DB', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      expect(handler.getConfig().kind).toBe('all');
    });

    test('reads JSON array config from DB', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '["Principal-Opus", "Associate-Gemini"]')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const config = handler.getConfig();
      expect(config.kind).toBe('named');
      if (config.kind === 'named') {
        expect(config.agents).toContain('Principal-Opus');
        expect(config.agents).toContain('Associate-Gemini');
      }
    });

    test('reads custom excluded agents from DB', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["Custom-Excluded"]')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      expect(handler.getExcludedAgents().has('custom-excluded')).toBe(true);
    });

    test('reads both configs independently on construction', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'primary')`,
      ).run();
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["Blocked-Agent"]')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      expect(handler.getConfig().kind).toBe('primary');
      expect(handler.getExcludedAgents().has('blocked-agent')).toBe(true);
    });
  });

  describe('isExcluded()', () => {
    test('default: associate-fresh is excluded', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('Associate-Fresh')).toBe(true);
    });

    test('default: exclusion check is case-insensitive', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('ASSOCIATE-FRESH')).toBe(true);
    });

    test('default: "fresh" shorthand is excluded', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('fresh')).toBe(true);
    });

    test('default: non-excluded agent returns false', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('Principal-Opus')).toBe(false);
    });

    test('custom excluded set: custom agent is excluded', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('sams_excluded_agents', '["My-Bot"]')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('My-Bot')).toBe(true);
      // associate-fresh not in custom list — not excluded
      expect(handler.isExcluded('Associate-Fresh')).toBe(false);
    });

    test('state-manager is not in default excluded set', () => {
      const handler = new SystemInstructionHandler(db);
      expect(handler.isExcluded('state-manager')).toBe(false);
    });
  });

  describe('getInstructions method', () => {
    test('state-update agent gets base + state-update instructions', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      expect(result).toContain('/sams-state-update');
    });

    test('non-state-update agent gets base instructions only', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'primary')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Associate-Gemini');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      // CP-036: base prompt mentions /sams-state-update (self-sufficiency), but state-update LAYER not applied
      expect(result).not.toContain('Five Principles');  // state-update layer content
    });

    test('excluded agent: returns null', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Associate-Fresh');

      expect(result).toBeNull();
    });

    test('state-manager gets injection (not skipped)', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('state-manager');

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      expect(result).toContain('/sams-state-update');
    });

    test('unconfigured: returns instructions with setup prompt', () => {
      // No state_update_agents in DB
      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus');

      expect(result).not.toBeNull();
      expect(result).toContain('state_update_agents');
      expect(result).toContain('discuss');
    });

    test('returned instructions do not contain caller system content', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus');

      // getInstructions returns ONLY the SAMS portion
      expect(result).not.toContain('Base system prompt');
      expect(result).not.toContain('You are a helpful assistant');
    });

    test('sessionIsSubagent=true overrides name-based classification', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'primary')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      // Name says Principal (primary), but session says subagent
      const result = handler.getInstructions('Principal-Opus', true);

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic'); // Gets base layer
      // CP-036: base prompt mentions /sams-state-update, but state-update LAYER not applied
      expect(result).not.toContain('Five Principles');
    });

    test('sessionIsSubagent=false with "subagents" config: no state-update', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'subagents')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      // Session says primary (not subagent), so "subagents" config should NOT match
      const result = handler.getInstructions('Associate-Gemini', false);

      expect(result).not.toBeNull();
      expect(result).toContain('Stateful Agentic');
      // CP-036: base prompt mentions /sams-state-update, but state-update LAYER not applied
      expect(result).not.toContain('Five Principles');
    });

    test('sessionIsSubagent=undefined: falls back to name-based heuristic', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', 'primary')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      // No session context — falls back to name heuristic
      const result = handler.getInstructions('Principal-Opus', undefined);

      expect(result).not.toBeNull();
      expect(result).toContain('/sams-state-update'); // Name says primary
    });

    // ─── CP-037: Session ID Injection ──────────────────────────

    test('session ID injected when provided', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus', false, 'ses_test_abc123');

      expect(result).not.toBeNull();
      expect(result).toContain('Your session ID: ses_test_abc123');
    });

    test('session ID NOT injected when undefined', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus', false, undefined);

      expect(result).not.toBeNull();
      expect(result!).not.toContain('Your session ID:');
    });

    test('session ID NOT injected when empty string', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Principal-Opus', false, '');

      expect(result).not.toBeNull();
      expect(result!).not.toContain('Your session ID:');
    });

    test('excluded agent returns null even with session ID', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      const result = handler.getInstructions('Associate-Fresh', false, 'ses_test_abc123');

      expect(result).toBeNull();
    });

    test('state-manager receives session ID even with pending summaries', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      // state-manager gets session ID regardless of pending summary path
      const result = handler.getInstructions('state-manager', false, 'ses_test_sm001');

      expect(result).not.toBeNull();
      expect(result).toContain('Your session ID: ses_test_sm001');
    });
  });

  describe('refreshConfig() (CP-050: governance config no longer re-read)', () => {
    test('does NOT re-read state_update_agents from project_meta (config authority)', () => {
      const handler = new SystemInstructionHandler(db); // legacy path: reads project_meta at construction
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
      const handler = new SystemInstructionHandler(db);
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
      const handler = new SystemInstructionHandler(db);
      expect(handler.getMigrationStatus()).toBe('not_started');

      db.query(`UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'`).run();
      handler.refreshConfig();
      expect(handler.getMigrationStatus()).toBe('adopted'); // STATE is still refreshed
    });

    test('refreshConfig is idempotent when nothing changes', () => {
      db.query(
        `INSERT INTO project_meta (key, value) VALUES ('state_update_agents', '*')`,
      ).run();

      const handler = new SystemInstructionHandler(db);
      expect(handler.getConfig().kind).toBe('all');

      handler.refreshConfig();
      expect(handler.getConfig().kind).toBe('all');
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
