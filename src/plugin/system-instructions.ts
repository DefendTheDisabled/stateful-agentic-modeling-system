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
 *   State-update layer: Configured caller agents get data gathering directives
 *
 * ⚠ Excluded agents (sams_excluded_agents config) get NO injection and NO tools
 * ⚠ State-manager receives the Base layer through injection and its own instructions through
 *   its agent config file; the callers' State-update layer is not sent to it (CP-stm-115 C12)
 * ⚠ Instruction text is placeholder — refined during deployment config phase
 */

import { Database } from 'bun:sqlite';
import {
  loadBaseInstructions,
  loadStateUpdateInstructions,
  loadSetupInstructions,
  loadSamsCheckInstructions,
} from '../prompts/loader.js';
import type { SessionManager } from './session.js';
import type { SamsConfig } from './config.js';
import { samsDebug } from '../core/debug.js';
import { PENDING_SUMMARY_WHERE } from '../core/summary.js';
import { START_FIT_KEY, parseStartFit, startFitNoticeDue, readStartFitAssessments, formatStartFitNotice } from '../injection/start-fit.js';
import { offerFor } from '../repair/queue.js';
import { maintenanceNoticeFor } from '../lifecycle/maintenance-notice.js';
import { ENTRY_TYPES } from '../types.js';
import {
  hasAdoptedLifecycleAuthority,
  readMigrationStatus,
  readMigrationStatusResult,
  type MigrationStatusResult,
} from './lifecycle-authority.js';

// ─── Types ───────────────────────────────────────────────────

/**
 * Parsed state_update_agents configuration.
 * Source: the in-memory resolvedConfig (CP-050); legacy/test path reads project_meta.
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
  base: boolean;
  stateUpdate: boolean;
  setupPrompt: boolean;
  onboarding: boolean;
};

// ─── Configuration Parsing ───────────────────────────────────

/**
 * Parse the state_update_agents raw value (a JSON string or keyword).
 * Source under CP-050 is the in-memory resolvedConfig (via JSON.stringify); legacy/test
 * path passes the raw project_meta value. The parser is agnostic to the source.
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

      // "*" anywhere in the array → all agents. This is the array form of the "*" keyword
      // (consistent with ["primary"] → primary and ["subagents"] → subagents) and is the
      // canonical way sams.json expresses "all agents": state_update_agents is a string[],
      // bridged to this parser via JSON.stringify (CP-050), so the bare "*" keyword is only
      // reachable as ["*"]. "*" supersedes any other entries.
      if (items.includes('*')) return { kind: 'all' };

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
      // Pure names array — but check if it's ONLY state-manager (the implicit default).
      // ["state-manager"] alone means "nobody beyond the implicit default" — user hasn't
      // actually configured which agents participate. Setup prompt should still fire.
      const onlyStateManager = items.every(name =>
        name.toLowerCase().includes('state-manager') || name.toLowerCase().includes('state_manager'),
      );
      if (onlyStateManager) return { kind: 'unconfigured' };

      return { kind: 'named', agents: items };
    }
  } catch {
    // Not valid JSON — treat as unconfigured
  }

  return { kind: 'unconfigured' };
}

/**
 * Parse the sams_excluded_agents raw value (a JSON string).
 * Source under CP-050 is the in-memory resolvedConfig (via JSON.stringify); legacy/test
 * path passes the raw project_meta value.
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
export function isStateManager(agentName: string): boolean {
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
 * State-manager never is: the State-update layer tells callers how to task it, and its
 * own agent file carries everything it needs from that layer (CP-stm-115 C12).
 * sessionIsSubagent is passed through from session.parentID context when available.
 */
function isStateUpdateAgent(
  agentName: string,
  config: StateUpdateAgentsConfig,
  sessionIsSubagent?: boolean,
): boolean {
  // State-manager executes state requests; it does not take the callers' layer, even when named.
  if (isStateManager(agentName)) return false;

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
      return false;
  }
}

/**
 * Determine which injection layers apply to an agent.
 * Per SPEC §2.6:
 * - Excluded agents (sams_excluded_agents): no injection, no tools
 * - Exact adopted agents: Base layer (context awareness, read tools)
 * - State-update agents (state_update_agents; never state-manager): Base + State-update layer
 * - Unconfigured + not excluded: Base + setup prompt
 * - Every non-exact lifecycle value: lifecycle-safe setup/onboarding only
 */
export function determineAgentLayers(
  agentName: string,
  config: StateUpdateAgentsConfig,
  excludedAgents: Set<string>,
  sessionIsSubagent?: boolean,
  migrationStatus?: string | null,
): AgentInjectionLayers {
  // Excluded agents get nothing
  if (excludedAgents.has(agentName.toLowerCase())) {
    return { excluded: true };
  }

  // CP-061: lifecycle authority is exact. Undefined, malformed, stale
  // `verified`, and every other value fail closed as non-adopted.
  if (!hasAdoptedLifecycleAuthority(migrationStatus)) {
    return {
      excluded: false,
      base: false,
      stateUpdate: false,
      // CP-stm-094 B: the existing installation setup reaches the initial pre-adoption path
      // (exact `not_started`, unconfigured installation settings) so its federation choice is
      // reachable. Other non-adopted statuses keep lifecycle-only diagnosis; no payload
      // authority changes, and completing `state_update_agents` ends the layer as before.
      setupPrompt: migrationStatus === 'not_started' && config.kind === 'unconfigured' && !isStateManager(agentName),
      onboarding: true,
    };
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
    onboarding: false,
  };
}

// ─── Instruction Text ────────────────────────────────────────
// Loaded from .md files in sams/src/prompts/system-instructions/ via loader.ts.
// Wrapped in try/catch to prevent missing .md files from crashing OpenCode at import time.
// Fallback strings provide minimal functionality if prompt files are unavailable.

let BASE_INSTRUCTIONS: string;
let STATE_UPDATE_INSTRUCTIONS: string;
let SETUP_INSTRUCTIONS: string;

try {
  BASE_INSTRUCTIONS = loadBaseInstructions();
  STATE_UPDATE_INSTRUCTIONS = loadStateUpdateInstructions();
  SETUP_INSTRUCTIONS = loadSetupInstructions();
} catch (err) {
  samsDebug.warn('system-instructions', 'Failed to load system instruction prompts — using minimal fallbacks', {
    error: err instanceof Error ? err.message : String(err),
  });
  BASE_INSTRUCTIONS = "[SAMS] Session-start state (<sams:state>) and activation notices (<sams:activation>) are message text, not tool outputs. Compressing a stored <sams:state> block or notice does not cause SAMS to send it again; current state remains available through sams_search and sams_get_state. Results from sams_search and sams_get_state are ordinary tool outputs; manage each by its value to the work ahead, not by its SAMS origin; identified state can be retrieved again when needed.";
  STATE_UPDATE_INSTRUCTIONS = '[SAMS State Updates] Load /sams-state-update before tasking state-manager. Task state-manager after major decisions, working-model changes, before delegation, approaching compaction.';
  SETUP_INSTRUCTIONS = '[SAMS Setup] state_update_agents is not configured. The primary director discusses state-update agents and, if sams_status reports an unconfigured federation, offers one consent-based federation choice with this installation setup. Valid selections or isolation need no question; unavailable selections need repair, not silent fallback. Subagents return setup needs to their caller. Configuration and restart do not establish project adoption.';
}

/** CP-stm-104 §9.1: the SAMS check block; loaded on its own so a missing file leaves it out rather than substituting text. */
let SAMS_CHECK_INSTRUCTIONS: string | null;
try {
  SAMS_CHECK_INSTRUCTIONS = loadSamsCheckInstructions();
} catch (err) {
  SAMS_CHECK_INSTRUCTIONS = null;
  samsDebug.warn('system-instructions', 'SAMS check instructions unavailable (left out)', {
    error: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Minimal lifecycle-safe guidance until Partition E synchronizes the canonical
 * setup/onboarding prompt copies. It never infers freshness, adoption, legacy
 * authority, or an opt-out reversal from an ambiguous status.
 */
function buildLifecycleSafeGuidance(migrationStatus: string | null | undefined): string {
  const observed = migrationStatus == null ? 'missing' : JSON.stringify(migrationStatus);
  const statusSpecific = migrationStatus === 'opted_out'
    ? 'This project is opted out. Preserve that state unless the user explicitly authorizes a restart-verified lifecycle change.'
    : migrationStatus === 'in_progress'
      ? 'A migration is in progress. Continue only the already-approved migration path through state-manager.'
      : migrationStatus === 'not_started'
        ? 'Adoption has not started. SAMS is not yet this project\'s state authority, and the user decides how it starts. '
          + 'With the user, account for every source of earlier project state (state or notes files from ACF or another system, other stores, and OpenCode sessions in this project before this one whose content should carry into SAMS), then ask whether to start SAMS empty or bring that state in. '
          + 'If the user chooses to start empty with nothing to bring in, task state-manager to run `sams_adopt` with classification `fresh-no-legacy`, giving the user\'s decision as its reason. '
          + 'If there is state to bring in, adoption goes through state-manager and the `/state-migration` skill. Until the user has answered, leave the lifecycle as it is. '
          + 'A subagent not directed to settle this returns the question to its caller; state-manager runs `sams_adopt` itself when its caller relays the user\'s decision. '
          + 'Once `sams_adopt` reports adoption, the withholding above and the diagnostic-only rule below no longer apply: SAMS state is authoritative from the next request, although this session keeps these instructions; new sessions start with the normal ones.'
        : migrationStatus === 'verified'
          ? 'The stale verified status is not adoption. Diagnose and complete the current adoption checks before authority changes.'
          : 'Lifecycle status is missing or malformed. Diagnose it; do not guess a backend or repair metadata implicitly.';

  return `## SAMS Lifecycle Setup / Onboarding\n\n` +
    `Normal SAMS state instructions and payloads are withheld because migration_status is ${observed}, not exact adopted.\n\n` +
    `${statusSpecific}\n\n` +
    `- Treat explicit SAMS reads as migration/diagnostic evidence only, not authoritative project state.\n` +
    `- Do not create markdown state without established \`markdown_legacy\`, \`markdown_emergency\`, or caller-explicit \`explicit_dual_write\` authority; infer neither legacy authority from file presence nor freshness from file absence.\n` +
    `- A migrated project is set adopted only after the approved migration checks and the exclusive neutral-hold closeout in \`/state-migration\` are complete; \`sams_adopt\` is the one-step route only for a project starting empty.\n` +
    `- Route any approved lifecycle or state operation through state-manager.`;
}

// ─── Agent Name Resolution ───────────────────────────────────

/**
 * Resolve agent name from the session tree.
 * The session tree is populated by messages.transform (which fires before
 * system.transform on subsequent calls) and by tool.execute.after (delegation tracking).
 *
 * Returns the agent name if found in the session tree, or 'primary' as fallback.
 * Exported for use by the plugin index.ts hook handler.
 */
export function getAgentNameForSession(
  sessionId: string,
  sessionManager: SessionManager,
): string {
  const node = sessionManager.getSessionTree().get(sessionId);
  return node?.agentName ?? 'primary';
}

// ─── System Transform Handler ────────────────────────────────

/**
 * Build the SAMS instruction string for a given agent.
 * Returns the complete SAMS instruction block (base + optionally state-update or setup,
 * joined with newlines), or null if the agent is excluded.
 *
 * The caller (hook handler in index.ts) is responsible for pushing the returned string
 * onto the output.system array — this function does NOT receive or modify existing
 * system content. This aligns with the OpenCode plugin mutation pattern (CP-022.02)
 * where output.system is string[] and must be mutated in-place via push().
 */
export function buildInstructions(
  agentName: string,
  config: StateUpdateAgentsConfig,
  excludedAgents: Set<string>,
  sessionIsSubagent?: boolean,
  migrationStatus?: string | null,
): string | null {
  const layers = determineAgentLayers(agentName, config, excludedAgents, sessionIsSubagent, migrationStatus);

  if (layers.excluded) {
    return null; // No injection for excluded agents
  }

  const parts: string[] = [];

  // Base layer — exact-adopted only (CP-061).
  if (layers.base) {
    parts.push(BASE_INSTRUCTIONS);
    // CP-stm-104 §9.1: every non-excluded adopted agent except state-manager, which records the lines it receives.
    if (SAMS_CHECK_INSTRUCTIONS && !isStateManager(agentName)) parts.push(SAMS_CHECK_INSTRUCTIONS);
  }

  // State-update layer — additive
  if (layers.stateUpdate) {
    parts.push(STATE_UPDATE_INSTRUCTIONS);
  }

  // Setup prompt — when unconfigured
  if (layers.setupPrompt) {
    parts.push(SETUP_INSTRUCTIONS);
  }

  // Onboarding prompt — when migration_status is not_started (CP-024)
  if (layers.onboarding) {
    parts.push(buildLifecycleSafeGuidance(migrationStatus));
  }

  return parts.join('\n\n');
}

// ─── SystemInstructionHandler Class ──────────────────────────

type InstructionParts = { stable: string; facts: string };

/**
 * Stateful handler for the system.transform hook.
 *
 * CP-050 (DD-L3, DD-N5; required by audit F1): governance config keys
 * (state_update_agents, sams_excluded_agents) come ONLY from the in-memory resolvedConfig.
 * They are NEVER read from project_meta — Change 3 deletes those keys, so any project_meta
 * fallback would silently re-arm the state_update_agents staleness bug this CP fixes. The
 * `config` parameter is therefore REQUIRED (compile-time DD-L3 enforcement). migration_status
 * is STATE and is always read from project_meta (gates onboarding, §9.2).
 */
export class SystemInstructionHandler {
  private config: StateUpdateAgentsConfig;
  private excludedAgents: Set<string>;
  private migrationStatus: string | null;
  private readonly db: Database;
  /** CP-stm-104: repair offers on (the default) or off (the emergency off), from the resolved config at load. */
  private readonly repairOffers: boolean;
  /** CP-stm-119: the Maintenance notice on (the default) or off, from the resolved config at load. */
  private readonly maintenanceNotice: boolean;

  /** Text only, never lifecycle authority. Inactivity bookkeeping cannot retire a resumption. */
  private readonly sessionSnapshots = new Map<string, InstructionParts & { agentName: string }>();

  constructor(db: Database, config: SamsConfig) {
    this.db = db;
    this.repairOffers = config.repair_offers !== false;
    this.maintenanceNotice = config.maintenance_notice !== false;
    // Bridge the resolved string arrays through the EXISTING raw-string parsers via
    // JSON.stringify. The default ['state-manager'] stringifies to '["state-manager"]',
    // which parseStateUpdateAgents maps to 'unconfigured', so the setup-prompt gate fires
    // exactly as before (DD-N5).
    this.config = parseStateUpdateAgents(JSON.stringify(config.state_update_agents));
    this.excludedAgents = parseExcludedAgents(JSON.stringify(config.sams_excluded_agents));
    // migration_status is STATE — always from project_meta.
    this.migrationStatus = readMigrationStatus(db);
  }

  /**
   * Get the SAMS instruction string for an agent.
   * Returns the complete instruction block to push onto output.system, or null if excluded.
   * sessionIsSubagent: derived from session.parentID !== undefined when available.
   */
  getInstructions(agentName: string, sessionIsSubagent?: boolean, sessionId?: string): string | null {
    const parts = this.getInstructionParts(agentName, sessionIsSubagent, sessionId);
    return parts === null ? null : parts.stable + parts.facts;
  }

  /**
   * Rules for the v2 system part, with no session facts. Uses the same CP-stm-079
   * snapshot and eligibility rules as v1; live authority is sampled even on hits.
   */
  getStableInstructions(agentName: string, sessionIsSubagent?: boolean, sessionId?: string): string | null {
    return this.getInstructionParts(agentName, sessionIsSubagent, sessionId)?.stable ?? null;
  }

  /**
   * The v1 fact suffix, including its leading separators, for P3's stored start.
   * Reuses an eligible snapshot if present. Without a known role this does not
   * capture a new snapshot; call the stable getter with known ancestry to do so.
   */
  getSessionStartFacts(agentName: string, sessionId: string): string | null {
    return this.getInstructionParts(agentName, undefined, sessionId)?.facts ?? null;
  }

  private getInstructionParts(agentName: string, sessionIsSubagent?: boolean, sessionId?: string): InstructionParts | null {
    // CP-stm-079 amends CP-061 for TEXT only. Keep the authority sample live,
    // including on snapshot hits and read failures: readiness and payload gates
    // never take authority from cached prompt bytes.
    const statusRead = this.refreshConfig();
    if (this.isExcluded(agentName)) return null; // gates precede lookup; null is never captured
    if (sessionId) {
      const snapshot = this.sessionSnapshots.get(sessionId);
      if (snapshot?.agentName === agentName) return snapshot;
    }
    const stable = buildInstructions(agentName, this.config, this.excludedAgents, sessionIsSubagent, this.migrationStatus);
    if (stable === null) return null; // excluded
    let facts = '';

    // Session ID injection — all non-excluded agents, BEFORE state-manager blocks
    // This is the OpenCode session ID — the same one stored in SAMS sessions table
    if (sessionId) {
      facts += `\n\nYour session ID: ${sessionId}`;
    }

    // Pending-summary table is part of the first eligible session snapshot (C-B2).
    if (hasAdoptedLifecycleAuthority(this.migrationStatus) && isStateManager(agentName)) {
      try {
        const pending = this.db.query<{ entry_id: string; estimated_tokens: number; title: string | null }, string[]>(`
          SELECT entry_id, estimated_tokens, title
          FROM state_entries
          WHERE ${PENDING_SUMMARY_WHERE}
            AND injection_priority != 'ARCHIVE'
          ORDER BY estimated_tokens DESC
          LIMIT 50
        `).all(...ENTRY_TYPES);

        if (pending.length > 0) {
          const rows = pending
            .map(r => `| ${r.entry_id} | ${r.estimated_tokens} | ${r.title ?? '(untitled)'} |`)
            .join('\n');
          facts += '\n\n' +
            `## Pending compact_summary Generation\n\n` +
            `At the start of this session, the following entries needed concise summaries. Read each via \`sams_get_state\`; ` +
            `skip any that has been invalidated or superseded, or whose \`metadata.compact_summary_source\` is no longer \`extractive\` (another session has already summarized it). ` +
            `Otherwise write its summary as your Summaries instructions describe, and set it with \`sams_update\`'s \`compact_summary\` parameter.\n\n` +
            `| entry_id | tokens | title |\n|----------|--------|-------|\n${rows}\n\n` +
            `If you don't complete all entries, the remaining will be presented to the next state-manager session.`;
        }
      } catch (err) {
        samsDebug.warn('system-instructions', 'Pending summary query failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // CP-stm-088 r3 B1: the Start fit notice, frozen with the same snapshot and read independently of the summary
      // backlog. Shown while the project's start-fit pattern holds and no current assessment covers its condition;
      // the assessment entries are read only when the pattern holds.
      try {
        const parsed = parseStartFit(readProjectMetaConfig(this.db, START_FIT_KEY));
        const { pattern, due } = startFitNoticeDue(parsed.state === 'ok' ? parsed.record : null, () => readStartFitAssessments(this.db));
        const notice = due ? formatStartFitNotice(pattern) : null;
        if (notice) facts += '\n\n' + notice;
      } catch (err) {
        samsDebug.warn('system-instructions', 'Start fit notice skipped (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // CP-stm-104 §3.5: at most one Item to check, or the suspension notice, frozen with the same snapshot after the
      // Start fit notice; only for a state-manager session with a session ID, while repair offers are on.
      if (this.repairOffers && sessionId) {
        try {
          const offer = offerFor(this.db, sessionId);
          if (offer) facts += '\n\n' + offer.notice;
        } catch (err) {
          samsDebug.warn('system-instructions', 'Repair offer skipped (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // CP-stm-119 C2: the Maintenance notice, frozen with the same snapshot after the Item to check, while the
      // maintenance_notice switch is on (the switch controls the notice only).
      if (this.maintenanceNotice) {
        try {
          const notice = maintenanceNoticeFor(this.db, sessionId);
          if (notice) facts += '\n\n' + notice;
        } catch (err) {
          samsDebug.warn('system-instructions', 'Maintenance notice skipped (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const parts = { stable, facts };
    // The role and lifecycle sample must be known. Identity placeholders are
    // not real agent identities (T-B5c), so their per-call guesses are not held.
    if (sessionId && statusRead.ok && sessionIsSubagent !== undefined
      && agentName !== 'unknown' && agentName !== 'primary') {
      this.sessionSnapshots.set(sessionId, { agentName, ...parts });
      if (this.sessionSnapshots.size > 512) {
        const oldest = this.sessionSnapshots.keys().next().value;
        if (oldest !== undefined) this.sessionSnapshots.delete(oldest);
      }
    }
    return parts;
  }

  /** Check if an agent is excluded from all SAMS functionality */
  isExcluded(agentName: string): boolean {
    return this.excludedAgents.has(agentName.toLowerCase());
  }

  /** Get current configs (for testing/debugging) */
  getConfig(): StateUpdateAgentsConfig { return this.config; }
  getExcludedAgents(): Set<string> { return this.excludedAgents; }

  /** Latest LIVE authority sample, not the status under which a text snapshot was built. */
  getMigrationStatus(): string | null { return this.migrationStatus; }

  /**
   * Refresh STATE from DB. CP-050: config governance keys (state_update_agents,
   * sams_excluded_agents) are sourced from the in-memory resolvedConfig at construction
   * (DD-L3) and are NOT re-read from project_meta — re-reading them would re-introduce a
   * project_meta config read after Change 3 deletes those keys, flipping the handler to
   * 'unconfigured' (Kimi FM-3.3). Only migration_status (STATE) is refreshed. This method
   * Called by every instruction/facts getter evaluation under CP-061.
   */
  refreshConfig(): MigrationStatusResult {
    const result = readMigrationStatusResult(this.db);
    this.migrationStatus = result.ok ? result.value : null;
    return result;
  }
}
