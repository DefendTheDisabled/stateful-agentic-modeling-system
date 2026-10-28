/** CP-stm-112 prototype: pure resolution shared by disk delivery and host-config projection. */
import matter from 'gray-matter';

export type StateManagerDefinitionMode = 'bundled' | 'external';
type AgentDefinition = Record<string, any>;
const owns = (x: object, k: string) => Object.prototype.hasOwnProperty.call(x, k);
const record = (x: unknown): x is AgentDefinition => !!x && typeof x === 'object' && !Array.isArray(x);

function parsed(text: string): { data: AgentDefinition; content: string } {
  if (!/^---\r?\n/.test(text)) throw new Error('state_manager_frontmatter_missing');
  const p = matter(text);
  if (!record(p.data)) throw new Error('state_manager_frontmatter_invalid');
  return { data: structuredClone(p.data), content: p.content.trim() };
}

function validateSelection(x: AgentDefinition): void {
  if (x.model !== undefined && (typeof x.model !== 'string' || !/^[^/\s]+\/.+$/.test(x.model))) {
    throw new Error('state_manager_model_invalid');
  }
  if (x.variant !== undefined && (typeof x.variant !== 'string' || !x.variant.trim())) {
    throw new Error('state_manager_variant_invalid');
  }
  if (x.disable !== undefined && typeof x.disable !== 'boolean') throw new Error('state_manager_disable_invalid');
  if (x.model_profiles !== undefined) {
    if (!Array.isArray(x.model_profiles) || !x.model_profiles.length || x.model_profiles.length > 32) {
      throw new Error('state_manager_profiles_invalid');
    }
    const aliases = new Set();
    for (const p of x.model_profiles) {
      if (!record(p) || Object.keys(p).some(k => !['alias', 'model', 'variant'].includes(k))
          || typeof p.alias !== 'string' || !/^[a-z][a-z0-9._-]{0,31}$/.test(p.alias)
          || aliases.has(p.alias) || typeof p.model !== 'string' || p.model !== p.model.trim()
          || !/^[^/]+\/.+$/.test(p.model) || typeof p.variant !== 'string'
          || !p.variant || p.variant !== p.variant.trim() || p.variant === 'default') {
        throw new Error('state_manager_profile_invalid');
      }
      aliases.add(p.alias);
    }
  }
}

/** Selection is a tuple: profiles replace scalars; a changed model without a variant inherits none. */
function selection(base: AgentDefinition, user: AgentDefinition): AgentDefinition {
  validateSelection(user);
  const next = { ...base };
  if (user.model_profiles !== undefined) {
    delete next.model;
    delete next.variant;
    next.model_profiles = structuredClone(user.model_profiles);
  } else if (user.model !== undefined) {
    delete next.model_profiles;
    next.model = user.model;
    if (owns(user, 'variant')) next.variant = user.variant;
    else if (user.model !== base.model) delete next.variant;
  } else if (user.variant !== undefined) {
    next.variant = user.variant;
  }
  for (const k of ['disable', 'hidden', 'color', 'steps', 'task_budget']) {
    if (owns(user, k)) next[k] = structuredClone(user[k]);
  }
  return next;
}

export function permissionObject(value: unknown): AgentDefinition {
  if (typeof value === 'string' && ['allow', 'ask', 'deny'].includes(value)) return { '*': value };
  if (value === undefined) return {};
  if (!record(value)) throw new Error('state_manager_permission_invalid');
  return { ...value };
}

function renderControls(bundle: string, original: AgentDefinition, data: AgentDefinition): string {
  const match = bundle.match(/^(---\r?\n)([\s\S]*?)(\r?\n---[\s\S]*)$/)!;
  const newline = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  let yaml = match[2] + newline;
  for (const k of new Set([...Object.keys(original), ...Object.keys(data)])) {
    if (JSON.stringify(original[k]) === JSON.stringify(data[k])) continue;
    const line = new RegExp(`^${k}:[^\\n]*(?:\\n[ \\t]+[^\\n]*)*\\n?`, 'm');
    const replacement = data[k] === undefined ? '' : (matter.stringify('', { [k]: data[k] }).match(/^---\n([\s\S]*?)\n---/u)![1] + '\n').replace(/\n/g, newline);
    yaml = line.test(yaml) ? yaml.replace(line, () => replacement) : yaml + replacement;
  }
  return match[1] + yaml.replace(/\r?\n$/, '') + match[3];
}

/**
 * Bundle owns prompt/description/mode/sampling/options; user owns selection, disable and UI/budget controls.
 * Effective-config permission refinements survive; the caller applies SAMS's role grants afterwards.
 * `markdown` preserves only deployed-file controls, not project-scoped effective overrides.
 */
export function resolveStateManagerDefinition(
  bundle: string, deployed?: string, effective?: AgentDefinition,
): { markdown: string; agent: AgentDefinition } {
  const source = parsed(bundle);
  if (!source.content || typeof source.data.description !== 'string' || !source.data.description.trim()
      || source.data.mode !== 'subagent') throw new Error('state_manager_bundle_invalid');
  validateSelection(source.data);
  for (const k of ['temperature', 'top_p']) {
    if (source.data[k] !== undefined && !Number.isFinite(source.data[k])) throw new Error('state_manager_sampling_invalid');
  }
  const prior = deployed === undefined ? undefined : parsed(deployed);
  const disk = prior ? selection(source.data, prior.data) : source.data;
  // No-change bundle delivery stays byte-identical; custom controls get a deterministic YAML representation.
  const markdown = JSON.stringify(disk) === JSON.stringify(source.data)
    ? bundle : renderControls(bundle, source.data, disk);
  const agent = effective ? selection(disk, effective) : { ...disk };
  agent.permission = { ...permissionObject(source.data.permission), ...permissionObject(effective?.permission) };
  agent.prompt = source.content;
  delete agent.name;
  return { markdown, agent };
}
