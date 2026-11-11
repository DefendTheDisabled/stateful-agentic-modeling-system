/**
 * CP-stm-126 §3 / C4: the fixed function that groups assessment evidence and roster entries by the agent a director
 * tasks. A frozen SAMS projection of CP-ocp-102 §4.2's ordinary-replacement table (the v1 set is closed, so the
 * projection is frozen, not maintained). It is performance-evidence grouping only: assessment rows keep their exact
 * agent IDs, derivation matches that exact ID before any grouping, and native agent IDs stay m(old)=old.
 *
 * Parity source: opencode-pr Artifacts_Agents/proposal/pending/CP-ocp-102-v2-role-model-profile-foundation.md v0.7.6
 * (f9b2ac8f) §4.2 lines 211–215 (the candidate table). Re-check against the final post-ENV §4.2 receipt at
 * consolidated-role activation (CP-ocp-102 line 233); the projection must survive removal of live compatibility
 * definitions, so it is never read from the host.
 */

/** v1 ID → v2 role, for exactly the ordinary replacements CP-ocp-102 §4.2 names. */
export const ORDINARY_REPLACEMENTS: Readonly<Record<string, string>> = Object.freeze({
  'principal-opus': 'principal', 'principal-gpt': 'principal', 'principal-fable': 'principal',
  'partner-opus': 'partner', 'partner-gpt': 'partner',
  'associate-opus': 'associate', 'associate-gpt': 'associate', 'associate-gemini': 'associate', 'associate-fable': 'associate',
  'associate-kimi': 'associate', 'associate-glm': 'associate', 'associate-deep': 'associate',
  'assistant-sonnet': 'assistant', 'assistant-flash': 'assistant',
});

/** v2 role IDs that ordinary replacements map to. */
export const V2_ROLES: readonly string[] = Object.freeze(['principal', 'partner', 'associate', 'assistant']);
/** Specialist IDs that remain themselves (not collapsed into an ordinary role). */
export const RETAINED_SPECIALISTS: readonly string[] = Object.freeze(['associate-fresh', 'acf-explorer', 'state-manager']);

/**
 * The agent a row's or roster entry's evidence is grouped under. Every ID not named as an ordinary replacement stays
 * itself — retired `principal-gemini`, `associate-chatgpt`, `state-updater`, odd spellings — and joins no v2 pair.
 * Independent of which agents are enabled today, so disabling a specialist never moves its evidence.
 */
export function keyOf(agentId: string): string {
  return Object.hasOwn(ORDINARY_REPLACEMENTS, agentId) ? ORDINARY_REPLACEMENTS[agentId] : agentId;
}

/**
 * Agents with no Collaborators card and no written per-model profile (session 5's 2026-11-11 decision on Sean's
 * direction). A card helps a director choose and brief a collaborator. Nobody chooses state-manager by its record:
 * it is SAMS's only writer, and its model profiles serve availability and cross-model review. Principals are opened
 * by the user rather than tasked by a director, and their rows are mostly self-ratings; a same-model partner card,
 * where there is one, is evidence from related work, an inference rather than a measure of Principal work. Rows are
 * kept and attributed as before; only automatic presentation changes (a profile named in an opening can still show
 * as a navigation line). Revisit when a Principal-specific selection or briefing need appears.
 */
export const UNPRESENTED_ROLES: readonly string[] = Object.freeze(['principal', 'state-manager']);
/** Retired Principal IDs that map to no role; exact IDs only, since a tasked agent may carry a `principal-` prefix. */
export const RETIRED_PRINCIPAL_IDS: readonly string[] = Object.freeze(['principal-gemini', 'principal-chatgpt']);
/** True for those roles under v2 or mapped v1 IDs, and for the exact retired Principal IDs. */
export function isUnpresented(agentId: string): boolean {
  return UNPRESENTED_ROLES.includes(keyOf(agentId)) || RETIRED_PRINCIPAL_IDS.includes(agentId);
}

/** The IDs whose evidence pools under `key`: the key itself and every v1 ID mapped to it (sams-schema pattern 10). */
export function idsFor(key: string): string[] {
  return [key, ...Object.keys(ORDINARY_REPLACEMENTS).filter(id => ORDINARY_REPLACEMENTS[id] === key)];
}

/**
 * CP §7.1: a hidden roster definition whose exact ID is an ordinary replacement is a compatibility definition, not a
 * roster agent. An unmapped hidden ID (a hidden specialist) stays a roster agent. A role is never inferred from rows.
 */
export function isCompatibilityDefinition(agentId: string, hidden: boolean): boolean {
  return hidden && Object.hasOwn(ORDINARY_REPLACEMENTS, agentId);
}
