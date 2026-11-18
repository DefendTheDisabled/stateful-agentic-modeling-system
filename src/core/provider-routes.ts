/**
 * CP-stm-126 v0.5.1: one model, one key across the v1 -> v2 provider-route rename.
 *
 * v1 served the gateway Gemini models under provider `google` (the vendored gateway plugin added them to
 * v1's `google` provider); the v2 home registers the same models, over the same gateway route, under provider
 * `google-gateway` (reviewed plugin `google-gateway`). Same model, same route, two provider IDs: without this
 * table one model's evidence would split across two agent:model keys. The director's ruling (session 5, phase-1 record
 * section 11 item 4): ported and derived rows carry the v2 served key; the original key is kept in `model_evidence`.
 *
 * The table is explicit and frozen. Each pair is one that BOTH configurations confirm: the model ID appears under
 * provider `google` in the v1 configuration history (test-home config, master) and in the v2 home configuration's
 * `google-gateway` model catalogue (config branch v2). The port's timeline builder re-checks every pair against both
 * configurations and the port refuses to plan if a pair is not confirmed (src/migration/served-model-port.ts).
 * A key not in the table is left exactly as served and reported by the port. Nothing is parsed from model names.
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
