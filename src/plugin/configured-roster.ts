/** CP-stm-085 B5: bounded SDK acquisition at the host boundary, never in core selection. */
import type { ConfiguredAgent, ConfiguredRoster, RosterModelKey } from '../types.js';

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue { return typeof value === 'object' && value !== null; }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }

function modelName(value: unknown): string | null {
  if (nonempty(value)) return value;
  if (record(value) && nonempty(value.providerID) && nonempty(value.modelID)) return `${value.providerID}/${value.modelID}`;
  return null;
}

function normalize(envelope: unknown): ConfiguredRoster {
  if (!record(envelope) || envelope.error != null || !record(envelope.response) || !Array.isArray(envelope.data)) {
    return { status: 'unknown', reason: 'invalid_response' };
  }
  const response = envelope.response;
  if (response.ok !== true || typeof response.status !== 'number' || response.status < 200 || response.status >= 300) {
    return { status: 'unknown', reason: 'http_error' };
  }
  const agents: ConfiguredAgent[] = [];
  for (const value of envelope.data) {
    if (!record(value) || !nonempty(value.name) || (value.native !== undefined && typeof value.native !== 'boolean')) {
      return { status: 'unknown', reason: 'invalid_agent' };
    }
    if (value.native === true) continue;
    const models: string[] = [];
    // CP-stm-126 C4: structured keys beside the display strings, with the same all-or-unknown validation.
    const keys: RosterModelKey[] = [];
    if (value.model_profiles !== undefined) {
      if (!Array.isArray(value.model_profiles)) return { status: 'unknown', reason: 'invalid_profiles' };
      for (const profile of value.model_profiles) {
        const model = record(profile) ? modelName(profile.model) : null;
        if (!record(profile) || !nonempty(profile.alias) || model === null ||
            (profile.variant !== undefined && typeof profile.variant !== 'string')) {
          return { status: 'unknown', reason: 'invalid_profile' };
        }
        // CP-stm-088 r2 (F23): name the variant as one, so "(xhigh)" is not an unexplained suffix.
        models.push(`${profile.alias}: ${model}${profile.variant ? ` (variant ${profile.variant})` : ''}`);
        keys.push({ model, alias: profile.alias, ...(profile.variant ? { variant: profile.variant as string } : {}) });
      }
    }
    if (!models.length && value.model !== undefined) {
      const model = modelName(value.model);
      if (model === null) return { status: 'unknown', reason: 'invalid_model' };
      models.push(model);
      keys.push({ model });
    }
    if (!models.length) models.push("inherits the session's model");
    agents.push({ name: value.name, models, keys });
  }
  return { status: 'known', agents };
}

export async function acquireConfiguredRoster(client: unknown, timeoutMs = 2000): Promise<ConfiguredRoster> {
  if (!record(client) || !record(client.app) || typeof client.app.agents !== 'function') {
    return { status: 'unknown', reason: 'missing_method' };
  }
  const app = client.app;
  const method = app.agents as (options: { signal: AbortSignal }) => unknown;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ConfiguredRoster>(resolve => {
    timer = setTimeout(() => { abort.abort(); resolve({ status: 'unknown', reason: 'timeout' }); }, timeoutMs);
  });
  // The SDK's promise includes fetch and body parsing. Catch late failures too: a timeout
  // returns unknown permanently and no delayed result can mutate the frozen start.
  const request = Promise.resolve().then(() => method.call(app, { signal: abort.signal }))
    .then(normalize).catch((): ConfiguredRoster => ({ status: 'unknown', reason: 'request_failed' }));
  try { return await Promise.race([request, timeout]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
