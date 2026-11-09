import type { ModelRef } from '@sams/opencode-v2';
import type { ConfiguredRoster, RosterModelKey } from '../../types.js';
import { record } from './normalize.js';
import { isCompatibilityDefinition } from '../../core/agent-key.js';

/** CP107 R7; core/plugin/agent.ts at 8408fe5178. IDs, never display names. */
export const HOST_BUILTIN_IDS = ['build', 'general', 'explore', 'compaction', 'title', 'summary'] as const;
const builtins: ReadonlySet<string> = new Set(HOST_BUILTIN_IDS);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export interface RosterAgent {
  readonly id: string;
  /** Agent.Info.hidden (CP-stm-126 §7.1 membership); absent in older fixtures, read as not hidden. */
  readonly hidden?: boolean;
  readonly model?: ModelRef;
  readonly modelProfiles?: ReadonlyArray<{ readonly alias: string; readonly model: ModelRef }>;
}
export type AgentRoster = { status: 'known'; agents: readonly RosterAgent[] } | { status: 'unknown'; reason: string };
export interface RosterContext { readonly agent?: { readonly list?: () => Promise<unknown> } }

export function modelRef(value: unknown): ModelRef | undefined {
  const model = record(value);
  if (!model || !text(model.providerID) || !text(model.id)
    || (model.variant !== undefined && typeof model.variant !== 'string')) return;
  return { providerID: model.providerID, id: model.id,
    ...(model.variant === undefined ? {} : { variant: model.variant }) };
}
export const modelText = (model: ModelRef): string =>
  `${model.providerID}/${model.id}${model.variant ? ` (variant ${model.variant})` : ''}`;

function normalize(value: unknown): AgentRoster {
  const envelope = record(value);
  if (!envelope || !Array.isArray(envelope.data)) return { status: 'unknown', reason: 'invalid_response' };
  const agents: RosterAgent[] = [], ids = new Set<string>();
  for (const value of envelope.data) {
    const agent = record(value);
    if (!agent || !text(agent.id) || ids.has(agent.id)) return { status: 'unknown', reason: 'invalid_agent_id' };
    ids.add(agent.id);
    const model = modelRef(agent.model);
    if (agent.model !== undefined && !model) return { status: 'unknown', reason: 'invalid_model' };
    const profiles: Array<{ alias: string; model: ModelRef }> = [];
    if (agent.modelProfiles !== undefined) {
      if (!Array.isArray(agent.modelProfiles)) return { status: 'unknown', reason: 'invalid_profiles' };
      for (const value of agent.modelProfiles) {
        const profile = record(value), ref = modelRef(profile?.model);
        if (!profile || !text(profile.alias) || !ref) return { status: 'unknown', reason: 'invalid_profile' };
        profiles.push({ alias: profile.alias, model: ref });
      }
    }
    if (agent.hidden !== undefined && typeof agent.hidden !== 'boolean') return { status: 'unknown', reason: 'invalid_hidden' };
    agents.push({ id: agent.id, ...(agent.hidden === true ? { hidden: true } : {}), ...(model ? { model } : {}),
      ...(agent.modelProfiles === undefined ? {} : { modelProfiles: profiles }) });
  }
  // The service list, unlike editor.list(), puts the selected default first. Preserve it.
  return { status: 'known', agents };
}

/** agent.list has no cancellation argument. Bound our wait and consume late failures. */
export async function readRosterAgents(context: RosterContext, timeoutMs = 2000, signal?: AbortSignal): Promise<AgentRoster> {
  if (!context.agent?.list) return { status: 'unknown', reason: 'missing_method' };
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return { status: 'unknown', reason: 'invalid_timeout' };
  if (signal?.aborted) return { status: 'unknown', reason: 'aborted' };
  let timer: ReturnType<typeof setTimeout> | undefined, cancel: (() => void) | undefined;
  const bound = new Promise<AgentRoster>(resolve => {
    cancel = () => resolve({ status: 'unknown', reason: 'aborted' });
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => resolve({ status: 'unknown', reason: 'timeout' }), timeoutMs);
  });
  const request = Promise.resolve().then(() => context.agent!.list!()).then(normalize)
    .catch((): AgentRoster => ({ status: 'unknown', reason: 'request_failed' }));
  try { return await Promise.race([request, bound]); }
  finally { clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel); }
}

/** CP-stm-126 C4: declared models as keys — profiles in order (the first sets `model`), else the scalar; none inherits. */
export function rosterKeys(agent: RosterAgent): RosterModelKey[] {
  const key = (model: ModelRef, alias?: string): RosterModelKey => ({ model: `${model.providerID}/${model.id}`,
    ...(alias !== undefined ? { alias } : {}), ...(model.variant ? { variant: model.variant } : {}) });
  if (agent.modelProfiles?.length) return agent.modelProfiles.map(profile => key(profile.model, profile.alias));
  return agent.model ? [key(agent.model)] : [];
}

export async function acquireConfiguredRoster(context: RosterContext, timeoutMs = 2000, signal?: AbortSignal): Promise<ConfiguredRoster> {
  const roster = await readRosterAgents(context, timeoutMs, signal);
  if (roster.status === 'unknown') return roster;
  // CP-stm-126 §7.1 (lead's Q5): a hidden ID in the frozen ordinary-replacement projection is a compatibility
  // definition, not a roster agent; an unmapped hidden ID (a hidden specialist) stays. No blanket hidden filtering.
  return { status: 'known', agents: roster.agents
    .filter(agent => !builtins.has(agent.id) && !isCompatibilityDefinition(agent.id, agent.hidden === true)).map(agent => ({
      name: agent.id, models: agent.modelProfiles?.length
        ? agent.modelProfiles.map(profile => `${profile.alias}: ${modelText(profile.model)}`)
        : [agent.model ? modelText(agent.model) : "inherits the session's model"],
      keys: rosterKeys(agent),
    })) };
}
