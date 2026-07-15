/**
 * Module 8 — Config Hook: Write Tool Permission Injection (§2.5, CP-039)
 *
 * Injects top-level permission denials for SAMS write tools into the OpenCode
 * config, then adds per-agent allow overrides for state-manager agent(s).
 * OpenCode's PermissionNext.disabled() removes denied tools before the LLM
 * sees them — non-state-manager agents never see write tools.
 *
 * This is a cognitive-load optimization, not a security boundary.
 *
 * ⚠ Config hook receives a MUTABLE reference to the live OpenCode config.
 * ⚠ Agent.state() is lazy — resolves AFTER config hook, so mutations propagate.
 * ⚠ PermissionNext.merge() concatenates; findLast() means later rules win.
 */

import { SAMS_WRITE_TOOLS, SAMS_SQL_MAINTENANCE_PERMISSION } from '../constants.js';
import { isStateManager } from './system-instructions.js';
import { samsDebug } from '../core/debug.js';

/**
 * Find all agent keys in cfg.agent whose names match state-manager patterns.
 * Returns an array of matching keys (may be empty).
 */
export function findStateManagerKeys(agents: Record<string, any>): string[] {
  if (!agents || typeof agents !== 'object') return [];
  return Object.keys(agents).filter(key => isStateManager(key));
}

/**
 * Inject write tool permission denials into the OpenCode config.
 *
 * 1. Top-level deny — applies to ALL agents as baseline
 * 2. State-manager override — re-enables write tools (only for agents found in cfg.agent)
 *
 * Fail-closed: if no state-manager is configured, write tools are denied for everyone.
 */
export function applyWriteToolRestrictions(cfg: any): void {
  // 1. Top-level deny — applies to ALL agents as baseline
  //    delete-then-assign ensures SAMS rules are last in iteration order,
  //    which matters because PermissionNext.fromConfig() preserves Object.entries()
  //    order and findLast() picks the last matching rule.
  cfg.permission = cfg.permission ?? {};
  for (const tool of SAMS_WRITE_TOOLS) {
    delete cfg.permission[tool];
    cfg.permission[tool] = 'deny';
  }

  // 2. State-manager override — re-enables write tools
  //    Fail-closed: if state-manager is not in cfg.agent, no override is applied.
  //    All agents (including state-manager) have write tools denied until the
  //    state-manager agent config exists (installed via template or opencode.json).
  cfg.agent = cfg.agent ?? {};
  const smKeys = findStateManagerKeys(cfg.agent);
  for (const smKey of smKeys) {
    const perm = cfg.agent[smKey].permission = cfg.agent[smKey].permission ?? {};
    // All write tools (including sams_sql) → allow for state-manager.
    for (const tool of SAMS_WRITE_TOOLS) {
      delete perm[tool];
      perm[tool] = 'allow';
    }
    // CP-052 (C-03): the sams_sql maintenance sub-mode is gated per-op by ctx.ask under the permission
    // key 'sams_sql:maintenance' (a distinct key from the 'sams_sql' tool). Force it to 'ask' — set
    // LAST via delete-then-assign so it wins over a user global '*' rule under PermissionNext.findLast —
    // so the per-op human approval is never bypassed (sams_sql itself stays 'allow' for ordinary writes).
    // EXCEPTION: respect an explicit user rule for this exact key (agent-level OR top-level): 'deny'
    // disables maintenance for the project; 'allow' is the user's deliberate pre-approval. This restores
    // the user-control path the removed maintenance_gate config flag provided.
    const userSetMaintenance =
      Object.prototype.hasOwnProperty.call(perm, SAMS_SQL_MAINTENANCE_PERMISSION) ||
      Object.prototype.hasOwnProperty.call(cfg.permission, SAMS_SQL_MAINTENANCE_PERMISSION);
    if (!userSetMaintenance) {
      delete perm[SAMS_SQL_MAINTENANCE_PERMISSION];
      perm[SAMS_SQL_MAINTENANCE_PERMISSION] = 'ask';
    }
  }

  samsDebug.info('plugin', 'Config hook: write tools restricted to state-manager', {
    writeToolCount: SAMS_WRITE_TOOLS.length,
    stateManagerAgents: smKeys.length > 0 ? smKeys : ['none found — fail-closed'],
  });
}

/**
 * The real OpenCode config-hook shape. CP-061 deliberately makes this hook
 * independent of `hook_enabled`: that flag disables behavioral hooks, never
 * write-tool authority.
 */
export function createWriteToolConfigHook(): (cfg: any) => Promise<void> {
  return async (cfg: any): Promise<void> => {
    applyWriteToolRestrictions(cfg);
  };
}
