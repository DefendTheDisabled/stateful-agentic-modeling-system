/**
 * CP-stm-126 v0.5.1: one model, one key, when a host's provider or model IDs change between versions.
 *
 * The home's `model_key_aliases` setting (plugin/config.ts) maps a `provider/model` key a host recorded to the key the
 * same model is counted under, so replies recorded under an older ID count with the replies under its current one.
 * Keys not listed pass through unchanged, and none is listed by default. A derived row carries the mapped key, and the
 * recorded key is kept in `model_evidence.served_as`.
 *
 * Each pair is an exact key, written by whoever knows that both keys name the same model; nothing is parsed from model
 * names. Aliases are not chained: the setting refuses a pair whose target is itself aliased, so one lookup is final.
 */

/** Recorded `provider/model` key -> the `provider/model` key that model is counted under. */
export type ModelKeyAliases = Readonly<Record<string, string>>;

/** No aliases: every key is counted as recorded. */
export const NO_MODEL_KEY_ALIASES: ModelKeyAliases = Object.freeze({});

/** The served key `provider/model` for one reply, after its alias; `servedAs` is the recorded key when aliased. */
export function servedModelKey(providerID: string, modelID: string, aliases: ModelKeyAliases): { key: string; servedAs: string | null } {
  const raw = `${providerID}/${modelID}`;
  const aliased = Object.hasOwn(aliases, raw) ? aliases[raw] : undefined;
  return aliased ? { key: aliased, servedAs: raw } : { key: raw, servedAs: null };
}

/** The same alias for a whole `provider/model` key (configured models, projections). */
export function routeModelKey(key: string, aliases: ModelKeyAliases): string {
  return Object.hasOwn(aliases, key) ? aliases[key] : key;
}
