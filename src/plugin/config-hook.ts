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

import { SAMS_WRITE_TOOLS } from '../constants.js';
import { isStateManager } from './system-instructions.js';
import { samsDebug } from '../core/debug.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTemplatesDir, resolveOpenCodeConfigDir } from './installer.js';
import { permissionObject, resolveStateManagerDefinition, StateManagerDefinitionError, type StateManagerDefinitionMode } from './state-manager-definition.js';

// Every SAMS_WRITE_TOOLS member is denied on failure, and since CP-stm-109 that role list includes the
// read-only sams_citers; the notice names the role's other tools so "read tools" does not overclaim.
export const STATE_MANAGER_DELIVERY_FAILURE = "SAMS could not load its state-manager definition. SAMS write tools and state-manager's other SAMS tools are disabled for this project in this OpenCode process. Repair the installation or configuration, then restart OpenCode; attaching a new window to the same running process is not enough. Other SAMS read tools still follow their normal permissions.";

/** Last-rule denials also replace stale per-agent allows/wildcards if projection fails. */
export function denyWriteTools(cfg: any): boolean {
  let malformed = false;
  const coerce = (value: unknown) => {
    try { return permissionObject(value); }
    catch { malformed = true; return { '*': 'deny' }; } // Invalid prior-plugin policy cannot leave stale allows.
  };
  cfg.permission = coerce(cfg.permission);
  for (const tool of SAMS_WRITE_TOOLS) {
    delete cfg.permission[tool];
    cfg.permission[tool] = 'deny';
  }
  cfg.agent ??= {};
  for (const [key, value] of Object.entries(cfg.agent) as [string, any][]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      malformed = true;
      cfg.agent[key] = { disable: true };
      continue;
    }
    value.permission = coerce(value.permission);
    for (const tool of SAMS_WRITE_TOOLS) {
      delete value.permission[tool];
      value.permission[tool] = 'deny';
    }
  }
  return malformed;
}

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
  cfg.permission = permissionObject(cfg.permission);
  for (const tool of SAMS_WRITE_TOOLS) {
    delete cfg.permission[tool];
    cfg.permission[tool] = 'deny';
  }

  // 2. State-manager override — re-enables write tools
  //    Fail-closed: if state-manager is not in cfg.agent, no override is applied.
  //    All agents (including state-manager) have write tools denied until the
  //    state-manager agent config exists (installed via template or opencode.json).
  cfg.agent = cfg.agent ?? {};
  const smKeys = findStateManagerKeys(cfg.agent).filter(key => cfg.agent[key].disable !== true);
  for (const smKey of smKeys) {
    const perm = cfg.agent[smKey].permission = permissionObject(cfg.agent[smKey].permission);
    // All write tools (including sams_sql) → allow for state-manager.
    for (const tool of SAMS_WRITE_TOOLS) {
      delete perm[tool];
      perm[tool] = 'allow';
    }
    // CP-stm-098: SAMS sets NO rule for the sams_sql maintenance permission key ('sams_sql:maintenance',
    // checked per-op by the handler's ctx.ask). CP-052 forced it to 'ask'; Sean retired that per-op
    // approval prompt on 2026-10-21. Leaving the key unset lets the user's permission rules and the
    // host default decide: OpenCode v1's default ('*': 'allow') runs maintenance without a prompt, a
    // user 'ask' (for the key, or a broader rule such as '*') restores per-op approval, and a user
    // 'deny' disables maintenance. Do not force a value here: forcing 'allow' would override a user's
    // own wildcard policy for the privileged path; forcing 'ask' would reinstate the retired prompt.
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
export function createWriteToolConfigHook(options: {
  definitionMode?: StateManagerDefinitionMode;
  configDir?: string;
  templatesDir?: string;
  /** Test seam for projection failures; the production path uses the bundled pure resolver. */
  resolve?: typeof resolveStateManagerDefinition;
  onFailure?: (message: string) => unknown;
} = {}): ((cfg: any) => Promise<void>) & { failure: string | null; failureCode: string | null } {
  const hook = Object.assign(async (cfg: any): Promise<void> => {
    let phase = 'permissions';
    try {
      // Host ignores thrown config-hook errors: install denials BEFORE any fallible projection.
      if (denyWriteTools(cfg)) throw new StateManagerDefinitionError('state_manager_permission_invalid');
      cfg.agent ??= {};
      if (options.definitionMode !== 'external') {
        phase = 'bundle_read';
        const bundle = readFileSync(join(options.templatesDir ?? getTemplatesDir(), 'agent/state-manager.md'), 'utf8');
        const target = join(options.configDir ?? resolveOpenCodeConfigDir(), 'agent/state-manager.md');
        phase = 'deployed_read';
        let deployed: string | undefined;
        try { deployed = readFileSync(target, 'utf8'); }
        catch (err: any) { if (err.code !== 'ENOENT') throw err; }
        phase = 'projection';
        cfg.agent['state-manager'] = (options.resolve ?? resolveStateManagerDefinition)(bundle, deployed, cfg.agent['state-manager']).agent;
      }
      applyWriteToolRestrictions(cfg);
      hook.failure = null;
      hook.failureCode = null;
    } catch (err: any) {
      // Never leave a stale canonical agent selectable after a failed bundled projection.
      cfg.agent ??= {};
      cfg.agent['state-manager'] = { disable: true };
      denyWriteTools(cfg);
      hook.failure = STATE_MANAGER_DELIVERY_FAILURE;
      const code = err instanceof StateManagerDefinitionError ? err.code
        : typeof err?.code === 'string' && /^E[A-Z0-9_]{2,24}$/.test(err.code)
          ? `state_manager_${phase}_${err.code}` : `state_manager_${phase}_failed`;
      hook.failureCode = code;
      samsDebug.error('plugin', 'state_manager_definition_delivery_failed', { code });
      console.error(`[SAMS code=${code}] ${STATE_MANAGER_DELIVERY_FAILURE}`); // debug-independent; no raw YAML text
      try {
        // A client request may itself await this instance's bootstrap. Never await it from a config hook.
        void Promise.resolve(options.onFailure?.(hook.failure)).catch(() => {});
      } catch { /* Denials and request-visible fault survive a toast failure. */ }
    }
  }, { failure: null as string | null, failureCode: null as string | null });
  return hook;
}
