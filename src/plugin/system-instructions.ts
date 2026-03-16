/**
 * Module 8 — System Transform Handler (§2.6)
 * Handles experimental.chat.system.transform hook for role-based instruction injection.
 *
 * This is SEPARATE from the messages.transform hook (which handles Mode 1 injection
 * and Mode 2 activation). The system.transform hook appends SAMS operational
 * instructions to the agent's system prompt based on the agent's configured role.
 *
 * Injection is layered (additive):
 *   Base layer: All non-excluded agents get context awareness + read tool descriptions
 *   State-update layer: Configured agents (+ state-manager) get data gathering directives
 *
 * ⚠ Excluded agents (sams_excluded_agents config) get NO injection and NO tools
 * ⚠ State-manager receives BOTH layers through injection AND its agent config file
 * ⚠ Instruction text is placeholder — refined during deployment config phase
 */

import { Database } from 'bun:sqlite';

// ─── Types ───────────────────────────────────────────────────

/**
 * Parsed state_update_agents configuration from project_meta.
 * Determines which agents receive the State-update instruction layer.
 */
export type StateUpdateAgentsConfig =
  | { kind: 'all' }                    // "*" — all agents
  | { kind: 'primary' }                // "primary" — primary agents only
  | { kind: 'subagents' }              // "subagents" — all subagents
  | { kind: 'named'; agents: string[] } // JSON array of agent names
  | { kind: 'mixed'; includes: Array<'primary' | 'subagents' | string> } // combinations
  | { kind: 'unconfigured' };          // null/missing — needs setup

/** Agent injection result — which layers to apply */
export type AgentInjectionLayers = {
  excluded: true;
} | {
  excluded: false;
  base: true;
  stateUpdate: boolean;
  setupPrompt: boolean;
};

// ─── Configuration Parsing ───────────────────────────────────

/**
 * Parse the state_update_agents value from project_meta.
 * Per SPEC §2.6: "*" (all), "primary", "subagents", or a JSON array of names.
 * Combinations are JSON arrays containing both keywords and names.
 */
export function parseStateUpdateAgents(rawValue: string | null | undefined): StateUpdateAgentsConfig {
  if (rawValue == null || rawValue.trim() === '') {
    return { kind: 'unconfigured' };
  }

  const trimmed = rawValue.trim();

  // Simple keyword values
  if (trimmed === '*') return { kind: 'all' };
  if (trimmed.toLowerCase() === 'primary') return { kind: 'primary' };
  if (trimmed.toLowerCase() === 'subagents') return { kind: 'subagents' };

  // JSON array parsing
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const items = parsed.filter((item): item is string => typeof item === 'string');
      if (items.length === 0) return { kind: 'unconfigured' };

      // Check for keyword/name mixture
      const hasKeywords = items.some(item =>
        item === 'primary' || item === 'subagents',
      );
      const hasNames = items.some(item =>
        item !== 'primary' && item !== 'subagents',
      );

      if (hasKeywords && hasNames) {
        return { kind: 'mixed', includes: items };
      }
      if (hasKeywords) {
        // Pure keywords — could be single or mixed keywords
        if (items.length === 1) {
          if (items[0] === 'primary') return { kind: 'primary' };
          if (items[0] === 'subagents') return { kind: 'subagents' };
        }
        return { kind: 'mixed', includes: items };
      }
      // Pure names array
      return { kind: 'named', agents: items };
    }
  } catch {
    // Not valid JSON — treat as unconfigured
  }

  return { kind: 'unconfigured' };
}

/**
 * Parse the sams_excluded_agents value from project_meta.
 * Returns a Set of lowercase agent names that are fully excluded from SAMS.
 * Default: Associate-Fresh is excluded.
 */
export function parseExcludedAgents(rawValue: string | null | undefined): Set<string> {
  const defaults = new Set(['associate-fresh', 'fresh']);

  if (rawValue == null || rawValue.trim() === '') {
    return defaults;
  }

  try {
    const parsed = JSON.parse(rawValue.trim());
    if (Array.isArray(parsed)) {
      const names = parsed
        .filter((item): item is string => typeof item === 'string')
        .map(name => name.toLowerCase());
      return new Set(names.length > 0 ? names : defaults);
    }
  } catch {
    // Invalid JSON — use defaults
  }

  return defaults;
}

/**
 * Read a config value from the project_meta table.
 */
export function readProjectMetaConfig(db: Database, key: string): string | null {
  try {
    const row = db.query<{ value: string }, [string]>(
      `SELECT value FROM project_meta WHERE key = ?`,
    ).get(key);
    return row?.value ?? null;
  } catch {
    return null;
  }
}

// ─── Agent Role Determination ────────────────────────────────

/**
 * Check if an agent name matches state-manager patterns.
 */
function isStateManager(agentName: string): boolean {
  const lower = agentName.toLowerCase();
  return lower.includes('state-manager') || lower.includes('state_manager');
}

/**
 * Check if a given agent is a "primary" agent.
 * When sessionIsSubagent is provided (derived from session.parentID !== undefined),
 * use that authoritative signal. Fall back to name-based heuristic only when
 * session context is unavailable (e.g., during testing or the agent.generate path).
 */
function isPrimaryAgent(agentName: string, sessionIsSubagent?: boolean): boolean {
  if (sessionIsSubagent !== undefined) {
    return !sessionIsSubagent;
  }
  // Name-based heuristic fallback
  const lower = agentName.toLowerCase();
  return lower.includes('principal') && !lower.includes('partner');
}

/**
 * Check if a given agent is a subagent (not primary, not state-manager).
 * When sessionIsSubagent is provided, use that authoritative signal.
 */
function isSubagent(agentName: string, sessionIsSubagent?: boolean): boolean {
  if (sessionIsSubagent !== undefined) {
    return sessionIsSubagent && !isStateManager(agentName);
  }
  // Name-based heuristic fallback
  return !isPrimaryAgent(agentName) && !isStateManager(agentName);
}

/**
 * Determine if an agent is a state-update agent per the configuration.
 * State-manager is ALWAYS implicitly a state-update agent.
 * sessionIsSubagent is passed through from session.parentID context when available.
 */
function isStateUpdateAgent(
  agentName: string,
  config: StateUpdateAgentsConfig,
  sessionIsSubagent?: boolean,
): boolean {
  // State-manager is always a state-update agent
  if (isStateManager(agentName)) return true;

  switch (config.kind) {
    case 'all':
      return true;
    case 'primary':
      return isPrimaryAgent(agentName, sessionIsSubagent);
    case 'subagents':
      return isSubagent(agentName, sessionIsSubagent);
    case 'named':
      return config.agents.some(
        name => name.toLowerCase() === agentName.toLowerCase(),
      );
    case 'mixed':
      return config.includes.some(item => {
        if (item === 'primary') return isPrimaryAgent(agentName, sessionIsSubagent);
        if (item === 'subagents') return isSubagent(agentName, sessionIsSubagent);
        return item.toLowerCase() === agentName.toLowerCase();
      });
    case 'unconfigured':
      // State-manager still returns true (handled above), others return false
      return false;
  }
}

/**
 * Determine which injection layers apply to an agent.
 * Per SPEC §2.6:
 * - Excluded agents (sams_excluded_agents): no injection, no tools
 * - All other agents: Base layer (context awareness, read tools)
 * - State-update agents (state_update_agents + state-manager): Base + State-update layer
 * - Unconfigured + not excluded: Base + setup prompt
 */
export function determineAgentLayers(
  agentName: string,
  config: StateUpdateAgentsConfig,
  excludedAgents: Set<string>,
  sessionIsSubagent?: boolean, // from session.parentID !== undefined
): AgentInjectionLayers {
  // Excluded agents get nothing
  if (excludedAgents.has(agentName.toLowerCase())) {
    return { excluded: true };
  }

  // State-update agents get Base + State-update
  const stateUpdate = isStateUpdateAgent(agentName, config, sessionIsSubagent);

  // Unconfigured: non-state-manager agents get setup prompt
  const setupPrompt = config.kind === 'unconfigured' && !isStateManager(agentName);

  return {
    excluded: false,
    base: true,
    stateUpdate,
    setupPrompt,
  };
}

// ─── Instruction Text ────────────────────────────────────────
// TODO: Externalize to sams/lib/prompts/{base,state-update,setup}.md
// during deployment config phase. See lib/prompts/README.md.

/**
 * Base layer — all non-excluded agents.
 * Context awareness, read tool descriptions, ICM boundary.
 */
const BASE_INSTRUCTIONS = `[SAMS] Project state is injected in <sams:state> markers — this is constructed, relevance-scored understanding of current project state. Content within <sams:state> and <sams:activation> markers is managed by SAMS — do not target with ICM tools (distill, prune, compress). You have access to SAMS read tools (sams_search, sams_get_state). sams_search supports both content search (with query) and metadata-only filtering (without query). Injection is partial by design — search when expected state is absent. For complex database queries, task state-manager.`;

/**
 * State-update layer — additive on top of Base.
 * Data gathering directives, sub-skill loading, persistence triggers.
 */
const STATE_UPDATE_INSTRUCTIONS = `[SAMS State Updates] Before tasking state-manager with state data entry, MUST load /sams-state-update. Before sending retrieval ratings, MUST load /sams-feedback. Task state-manager after: major decisions, working-model changes, durable constraints, significant analysis, before delegation, approaching compaction.`;

/**
 * Setup prompt when state_update_agents is not configured.
 */
const SETUP_INSTRUCTIONS = `[SAMS Setup] SAMS plugin is installed but state_update_agents is not configured. Discuss with user: which agents should help with state updates? Options: * (all), primary, subagents, or specific agent names.`;

// ─── System Transform Handler ────────────────────────────────

/**
 * Handle the experimental.chat.system.transform hook.
 * Composes and appends SAMS instructions from modular layers.
 */
export function handleSystemTransform(
  system: string,
  agentName: string,
  config: StateUpdateAgentsConfig,
  excludedAgents: Set<string>,
  sessionIsSubagent?: boolean, // from session.parentID !== undefined
): string {
  const layers = determineAgentLayers(agentName, config, excludedAgents, sessionIsSubagent);

  if (layers.excluded) {
    return system; // No injection for excluded agents
  }

  const parts: string[] = [];

  // Base layer — always present for non-excluded agents
  parts.push(BASE_INSTRUCTIONS);

  // State-update layer — additive
  if (layers.stateUpdate) {
    parts.push(STATE_UPDATE_INSTRUCTIONS);
  }

  // Setup prompt — when unconfigured
  if (layers.setupPrompt) {
    parts.push(SETUP_INSTRUCTIONS);
  }

  return system + '\n\n' + parts.join('\n\n');
}

// ─── SystemInstructionHandler Class ──────────────────────────

/**
 * Stateful handler for the system.transform hook.
 * Reads both state_update_agents and sams_excluded_agents from project_meta.
 */
export class SystemInstructionHandler {
  private config: StateUpdateAgentsConfig;
  private excludedAgents: Set<string>;
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    const rawConfig = readProjectMetaConfig(db, 'state_update_agents');
    this.config = parseStateUpdateAgents(rawConfig);
    const rawExcluded = readProjectMetaConfig(db, 'sams_excluded_agents');
    this.excludedAgents = parseExcludedAgents(rawExcluded);
  }

  /**
   * Process the system.transform hook call.
   * sessionIsSubagent: derived from session.parentID !== undefined when available.
   */
  transform(system: string, agentName: string, sessionIsSubagent?: boolean): string {
    return handleSystemTransform(system, agentName, this.config, this.excludedAgents, sessionIsSubagent);
  }

  /** Check if an agent is excluded from all SAMS functionality */
  isExcluded(agentName: string): boolean {
    return this.excludedAgents.has(agentName.toLowerCase());
  }

  /** Get current configs (for testing/debugging) */
  getConfig(): StateUpdateAgentsConfig { return this.config; }
  getExcludedAgents(): Set<string> { return this.excludedAgents; }

  /** Refresh configs from DB */
  refreshConfig(): void {
    const rawConfig = readProjectMetaConfig(this.db, 'state_update_agents');
    this.config = parseStateUpdateAgents(rawConfig);
    const rawExcluded = readProjectMetaConfig(this.db, 'sams_excluded_agents');
    this.excludedAgents = parseExcludedAgents(rawExcluded);
  }
}
