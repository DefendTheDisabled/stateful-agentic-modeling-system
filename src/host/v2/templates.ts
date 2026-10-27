import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import type { AgentInfo, Context, PermissionRule, SkillInfo } from '@sams/opencode-v2';
import { getTemplatesDir, TEMPLATE_MANIFEST } from '../../plugin/installer.js';
import type { Activation } from './activation.js';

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
  // Temperature retired by Sean's decision (ISC 12077); Core 8408 does not consume agent request parameters.
  const body = { ...data.options,
    ...(data.top_p === undefined ? {} : { top_p: data.top_p }) };
  const separator = typeof data.model === 'string' && /^[^/#]+\/[^#]+$/.test(data.model) ? data.model.indexOf('/') : -1;
  const provider = separator < 0 ? undefined : data.model.slice(0, separator);
  const model = separator < 0 ? undefined : {
    providerID: provider === 'azure-cognitive-services' ? 'azure' : provider === 'google-vertex-anthropic' ? 'google-vertex' : provider,
    model: data.model.slice(separator + 1),
    ...(typeof data.variant === 'string' && data.variant.length && !data.variant.includes('#') ? { variant: data.variant } : {}),
  };
  return { model, request: { body, headers: {} }, system: content.trim(), permissions,
    description: data.description as string | undefined, mode: data.mode as AgentInfo['mode'] | undefined,
    hidden: data.hidden as boolean | undefined, steps: data.steps as number | undefined,
    color: data.color === undefined ? undefined : String(data.color).startsWith('#') ? String(data.color) : '#aaaaaa' };
}

/** R6 step 2: mutate the editor-supplied Info.default, as the native config plugin does. */
export function applyAgentTemplate(agent: AgentInfo, item: ReturnType<typeof migrateAgentTemplate>): void {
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
export async function registerTemplates(context: Context, activation: Activation): Promise<void> {
  const root = getTemplatesDir();
  const agent = migrateAgentTemplate(readFileSync(join(root, 'agent/state-manager.md'), 'utf8'));
  const skills: SkillInfo[] = TEMPLATE_MANIFEST.filter(item => /^skills\/[^/]+\/SKILL\.md$/.test(item.source)).map(item => {
    const path = join(root, item.source);
    const { data, content } = matter(readFileSync(path, 'utf8'));
    return { id: data.name, name: data.name, description: data.description, path, content: content.trim() };
  });
  const agentRegistration = await context.agent.transform(editor => editor.update('state-manager', current => applyAgentTemplate(current, agent)));
  activation.register(() => { void agentRegistration.dispose().catch(error => {
    try { activation.record('agent-template-dispose-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
  }); });
  const skillRegistration = await context.skill.transform(editor => { for (const skill of skills) editor.add(skill); });
  activation.register(() => { void skillRegistration.dispose().catch(error => {
    try { activation.record('skill-template-dispose-failed', { owner: activation.owner, error: String(error) }); } catch { /* nonfatal */ }
  }); });
}
