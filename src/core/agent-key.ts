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
