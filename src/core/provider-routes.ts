/**
 * CP-stm-126 v0.5.1: one model, one key across a provider rename between OpenCode v1 and v2.
 *
 * Maps model keys recorded before a provider was renamed for OpenCode v2 to their v2 keys, so history imported from v1
 * counts each model under one key; keys not listed pass through unchanged. Ported and derived rows carry the v2 served
 * key, and the original key is kept in `model_evidence`.
 *
 * The table is explicit and frozen: each pair was confirmed in both the v1 and the v2 configuration when it was made,
 * and nothing is parsed from model names.
 */

/**
 * v1 served key -> v2 served key. Confirmed 2026-11-09 by the port's timeline builder: config master ced30a4e (231
 * commits of agent/ and opencode.json history) and config v2 59b1933a (reviewed-plugins/google-gateway MODELS and
 * service.jsonc). Not confirmed, so left as served: v1-only `google/gateway-claude-*` and
 * `google/gateway-gemini-3.1-pro-high|low` (absent from the v2 catalogue).
 */
export const PROVIDER_ROUTE_RENAMES: Readonly<Record<string, string>> = Object.freeze({
  'google/gateway-gemini-3-flash': 'google-gateway/gateway-gemini-3-flash',
  'google/gateway-gemini-3-pro': 'google-gateway/gateway-gemini-3-pro',
  'google/gateway-gemini-3.1-pro': 'google-gateway/gateway-gemini-3.1-pro',
  'google/gateway-gemini-3.5-flash': 'google-gateway/gateway-gemini-3.5-flash',
  'google/gateway-gemini-3.6-flash-tiered': 'google-gateway/gateway-gemini-3.6-flash-tiered',
  'google/gateway-gemini-3.7-flash-high': 'google-gateway/gateway-gemini-3.7-flash-high',
  'google/gateway-gemini-3.8-flash-high': 'google-gateway/gateway-gemini-3.8-flash-high',
  'google/gateway-gemini-4-argon-high': 'google-gateway/gateway-gemini-4-argon-high',
});

/** The served key `provider/model` for one reply, after the frozen rename; `servedAs` is the original when renamed. */
export function servedModelKey(providerID: string, modelID: string): { key: string; servedAs: string | null } {
  const raw = `${providerID}/${modelID}`;
  const renamed = PROVIDER_ROUTE_RENAMES[raw];
  return renamed ? { key: renamed, servedAs: raw } : { key: raw, servedAs: null };
}

/** The same rename for a whole `provider/model` key (configured models, projections). */
export function routeModelKey(key: string): string {
  return PROVIDER_ROUTE_RENAMES[key] ?? key;
}
