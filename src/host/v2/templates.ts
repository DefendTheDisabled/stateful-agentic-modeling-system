import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import type { AgentInfo, Context, PermissionRule, SkillInfo } from '@sams/opencode-v2';
import { getTemplatesDir, TEMPLATE_MANIFEST } from '../../plugin/installer.js';
import type { Activation } from './activation.js';
import { ValidationError } from '../../errors.js';

export interface StateManagerOverrides { model?: string; variant?: string; permissions?: PermissionRule[] }
export function validateStateManagerOverrides(raw: unknown): StateManagerOverrides | undefined {
  if (raw === undefined) return;
  const value = raw as StateManagerOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['model', 'variant', 'permissions'].includes(key))
    || value.model !== undefined && (typeof value.model !== 'string' || !/^[^/#]+\/[^#]+$/.test(value.model))
    || value.variant !== undefined && (typeof value.variant !== 'string' || !value.variant.length || value.variant.includes('#'))
    || value.permissions !== undefined && (!Array.isArray(value.permissions) || value.permissions.some(rule => !rule
      || typeof rule.action !== 'string' || typeof rule.resource !== 'string' || !['allow', 'deny', 'ask'].includes(rule.effect)))) {
    throw new ValidationError('SAMS stateManager accepts only model, variant and native permissions overrides.', 'stateManager');
  }
  if (value.model === undefined && value.variant !== undefined) {
    throw new ValidationError('SAMS stateManager variant requires a model to replace the bundled model profiles.', 'stateManager');
  }
  return value;
}
function applyHomeOverrides(agent: AgentInfo, value: StateManagerOverrides | undefined): void {
  if (!value) return;
  if (value.model !== undefined) {
    const slash = value.model.indexOf('/');
    delete agent.modelProfiles;
    agent.model = { providerID: value.model.slice(0, slash), id: value.model.slice(slash + 1) };
  }
  if (value.variant !== undefined && agent.model) agent.model = { ...agent.model, variant: value.variant };
  agent.permissions.push(...value.permissions ?? []);
}

/** R6 step 1: the consumed v1 ConfigMigrateV1.migrateAgent fields (Core 8408fe5178).
 * Keep config's `model` distinct from Agent.Info's `id`; no host runtime import. */
export function migrateAgentTemplate(source: string) {
  const { data, content } = matter(source);
  const normalize = (action: string) => ['write', 'patch', 'apply_patch'].includes(action) ? 'edit'
    : action === 'task' ? 'subagent' : action === 'bash' ? 'shell' : action;
  const permissions: PermissionRule[] = Object.entries(data.permission ?? {}).flatMap(([key, rule]) =>
    typeof rule === 'string'
      ? [{ action: normalize(key), resource: '*', effect: rule as PermissionRule['effect'] }]
      : Object.entries(rule as Record<string, PermissionRule['effect']>)
        .map(([resource, effect]) => ({ action: normalize(key), resource, effect })));
  // Temperature is retired by the maintainers' decision (ISC 12077); do not map the top-level template field.
  const body = { ...data.options,
    ...(data.top_p === undefined ? {} : { top_p: data.top_p }) };
  const selection = (value: unknown, variant: unknown) => {
    const separator = typeof value === 'string' && /^[^/#]+\/[^#]+$/.test(value) ? value.indexOf('/') : -1;
    if (separator < 0 || typeof value !== 'string') return;
    const provider = value.slice(0, separator);
    return {
      providerID: provider === 'azure-cognitive-services' ? 'azure' : provider === 'google-vertex-anthropic' ? 'google-vertex' : provider,
      model: value.slice(separator + 1),
      ...(typeof variant === 'string' && variant.length && !variant.includes('#') ? { variant } : {}),
    };
  };
  const model = selection(data.model, data.variant);
  const modelProfiles: AgentInfo['modelProfiles'] = data.model_profiles?.map((profile: { alias: string; model: string; variant?: string }) => {
    const model = selection(profile.model, profile.variant);
    if (!model) throw new ValidationError('SAMS template model profile requires a provider/model selection.', 'stateManager');
    return { alias: profile.alias, model: { providerID: model.providerID, id: model.model,
      ...(model.variant === undefined ? {} : { variant: model.variant }) } };
  });
  return { model, modelProfiles, request: { body, headers: {} }, system: content.trim(), permissions,
    description: data.description as string | undefined, mode: data.mode as AgentInfo['mode'] | undefined,
    hidden: data.hidden as boolean | undefined, steps: data.steps as number | undefined,
    color: data.color === undefined ? undefined : String(data.color).startsWith('#') ? String(data.color) : '#aaaaaa' };
}

/** R6 step 2: mutate the editor-supplied Info.default, as the native config plugin does. */
export function applyAgentTemplate(agent: AgentInfo, item: ReturnType<typeof migrateAgentTemplate>): void {
  if (item.modelProfiles !== undefined) {
    agent.modelProfiles = item.modelProfiles.map(profile => ({ alias: profile.alias, model: { ...profile.model } }));
    agent.model = { ...agent.modelProfiles[0].model };
  }
  if (item.model !== undefined && agent.modelProfiles === undefined) agent.model = {
    providerID: item.model.providerID, id: item.model.model, ...(item.model.variant === undefined ? {} : { variant: item.model.variant }),
  };
  Object.assign(agent.request.body, item.request.body);
  Object.assign(agent.request.headers, item.request.headers);
  agent.system = item.system;
  for (const key of ['description', 'mode', 'hidden', 'steps', 'color'] as const) {
    if (item[key] !== undefined) Object.assign(agent, { [key]: item[key] });
  }
  agent.permissions.push(...item.permissions);
}

/** Read canonical bytes at setup. No deployed tier, config write, installer call or reload. */
export async function registerTemplates(context: Context, activation: Activation, overrides?: unknown,
  definition: 'bundled' | 'external' = 'bundled'): Promise<void> {
  const root = getTemplatesDir();
  const skills: SkillInfo[] = TEMPLATE_MANIFEST.filter(item => /^skills\/[^/]+\/SKILL\.md$/.test(item.source)).map(item => {
    const path = join(root, item.source);
    const { data, content } = matter(readFileSync(path, 'utf8'));
    return { id: data.name, name: data.name, description: data.description, path, content: content.trim() };
  });
  if (definition === 'bundled') {
    const agent = migrateAgentTemplate(readFileSync(join(root, 'agent/state-manager.md'), 'utf8'));
    const home = validateStateManagerOverrides(overrides);
    const agentRegistration = await context.agent.transform(editor => editor.update('state-manager', current => {
      applyAgentTemplate(current, agent);
      applyHomeOverrides(current, home);
    }));
    activation.register(() => { void agentRegistration.dispose().catch(error => {
      try { activation.record('agent-template-dispose-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
    }); });
  }
  const skillRegistration = await context.skill.transform(editor => { for (const skill of skills) editor.add(skill); });
  activation.register(() => { void skillRegistration.dispose().catch(error => {
    try { activation.record('skill-template-dispose-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
  }); });
}
