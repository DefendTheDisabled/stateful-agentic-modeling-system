/** CP-stm-112: pure resolution shared by disk delivery and host-config projection. */
import matter from 'gray-matter';

export type StateManagerDefinitionMode = 'bundled' | 'external';
type AgentDefinition = Record<string, any>;
const owns = (x: object, k: string) => Object.prototype.hasOwnProperty.call(x, k);
const record = (x: unknown): x is AgentDefinition => !!x && typeof x === 'object' && !Array.isArray(x);
const otherUserControls = ['disable', 'hidden', 'color', 'steps', 'task_budget'];
const userControls = new Set(['model', 'variant', 'model_profiles', ...otherUserControls]);
/**
 * Top-level fields an earlier bundle declared and the current bundle does not. While declared, the bundle
 * owns such a field over deployed and effective values (CP-stm-112 §2.1); that ownership survives the
 * removal, so the definition's absence reaches disk and runtime as a declared value would. Otherwise the old
 * managed default, which the pre-CP-112 installer rewrote onto disk at every start, would become an
 * apparently user-owned undeclared field indefinitely. This is an ownership choice, not lossless
 * preservation: it also drops an effective custom value, such as a winning project definition's
 * temperature, that the pre-CP-112 runtime would have used. A deliberate value for the canonical agent
 * needs `state_manager_definition: "external"`. CP-stm-109 removed `temperature: 0.3`.
 * Add a field here when a bundle stops declaring it; a field the bundle declares again is owned anyway.
 */
export const RETIRED_BUNDLE_FIELDS: readonly string[] = ['temperature'];
const withoutBom = (text: string) => text.replace(/^\uFEFF/u, '');

/** Only content-free codes cross the parser boundary; YAML exception messages can contain source text. */
export class StateManagerDefinitionError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'StateManagerDefinitionError'; }
}

function parsed(text: string, input: 'bundle' | 'deployed'): { data: AgentDefinition; content: string } {
  text = withoutBom(text);
  if (!/^---\r?\n/.test(text)) throw new StateManagerDefinitionError('state_manager_frontmatter_missing');
  let p: ReturnType<typeof matter>;
  try { p = matter(text, {}); } // No gray-matter cache: it caches before parsing, including failed parses.
  catch { throw new StateManagerDefinitionError(`state_manager_${input}_yaml_invalid`); }
  if (!record(p.data)) throw new StateManagerDefinitionError('state_manager_frontmatter_invalid');
  return { data: structuredClone(p.data), content: p.content.trim() };
}

function validateSelection(x: AgentDefinition): void {
  if (x.model !== undefined && (typeof x.model !== 'string' || !/^[^/\s]+\/.+$/.test(x.model))) {
    throw new StateManagerDefinitionError('state_manager_model_invalid');
  }
  if (x.variant !== undefined && (typeof x.variant !== 'string' || !x.variant.trim())) {
    throw new StateManagerDefinitionError('state_manager_variant_invalid');
  }
  if (x.disable !== undefined && typeof x.disable !== 'boolean') throw new StateManagerDefinitionError('state_manager_disable_invalid');
  if (x.model_profiles !== undefined) {
    if (!Array.isArray(x.model_profiles) || !x.model_profiles.length || x.model_profiles.length > 32) {
      throw new StateManagerDefinitionError('state_manager_profiles_invalid');
    }
    const aliases = new Set();
    for (const p of x.model_profiles) {
      if (!record(p) || Object.keys(p).some(k => !['alias', 'model', 'variant'].includes(k))
          || typeof p.alias !== 'string' || !/^[a-z][a-z0-9._-]{0,31}$/.test(p.alias)
          || aliases.has(p.alias) || typeof p.model !== 'string' || p.model !== p.model.trim()
          || !/^[^/]+\/.+$/.test(p.model) || typeof p.variant !== 'string'
          || !p.variant || p.variant !== p.variant.trim() || p.variant === 'default') {
        throw new StateManagerDefinitionError('state_manager_profile_invalid');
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
    if (next.model_profiles !== undefined) throw new StateManagerDefinitionError('state_manager_selection_conflict');
    next.variant = user.variant;
  }
  for (const k of otherUserControls) {
    if (owns(user, k)) next[k] = structuredClone(user[k]);
  }
  return next;
}

export function permissionObject(value: unknown): AgentDefinition {
  if (typeof value === 'string' && ['allow', 'ask', 'deny'].includes(value)) return { '*': value };
  if (value === undefined) return {};
  if (!record(value)) throw new StateManagerDefinitionError('state_manager_permission_invalid');
  return { ...value };
}

function renderControls(bundle: string, original: AgentDefinition, data: AgentDefinition): string {
  const bom = bundle.startsWith('\uFEFF') ? '\uFEFF' : '';
  const match = withoutBom(bundle).match(/^(---\r?\n)([\s\S]*?)(\r?\n---[\s\S]*)$/)!;
  const newline = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  let yaml = match[2] + newline;
  for (const k of new Set([...Object.keys(original), ...Object.keys(data)])) {
    if (JSON.stringify(original[k]) === JSON.stringify(data[k])) continue;
    const line = new RegExp(`^${k}:[^\\n]*(?:\\n[ \\t]+[^\\n]*)*\\n?`, 'm');
    const replacement = data[k] === undefined ? '' : (matter.stringify('', { [k]: data[k] }).match(/^---\n([\s\S]*?)\n---/u)![1] + '\n').replace(/\n/g, newline);
    yaml = line.test(yaml) ? yaml.replace(line, () => replacement) : yaml + replacement;
  }
  return bom + match[1] + yaml.replace(/\r?\n$/, '') + match[3];
}

/**
 * Bundle owns prompt and declared frontmatter; user controls and undeclared effective fields survive.
 * Effective-config permission refinements survive; the caller applies SAMS's role grants afterwards.
 * `markdown` preserves only deployed-file controls, not project-scoped effective overrides.
 */
export function resolveStateManagerDefinition(
  bundle: string, deployed?: string, effective?: AgentDefinition,
): { markdown: string; agent: AgentDefinition } {
  const source = parsed(bundle, 'bundle');
  if (!source.content || typeof source.data.description !== 'string' || !source.data.description.trim()
      || source.data.mode !== 'subagent') throw new StateManagerDefinitionError('state_manager_bundle_invalid');
  validateSelection(source.data);
  if (source.data.model_profiles !== undefined && (source.data.model !== undefined || source.data.variant !== undefined)) {
    throw new StateManagerDefinitionError('state_manager_selection_conflict');
  }
  for (const k of ['temperature', 'top_p']) {
    if (source.data[k] !== undefined && !Number.isFinite(source.data[k])) throw new StateManagerDefinitionError('state_manager_sampling_invalid');
  }
  // No frontmatter means no controls to preserve (including an interrupted zero-byte disk write).
  // A present but malformed block is different: refuse, rather than silently losing a disable/model setting.
  const prior = deployed === undefined || !/^---\r?\n/.test(withoutBom(deployed)) ? undefined : parsed(deployed, 'deployed');
  const bundleOwns = (key: string) => owns(source.data, key) || RETIRED_BUNDLE_FIELDS.includes(key);
  const kept = prior ? Object.fromEntries(Object.entries(prior.data).filter(([key]) => !RETIRED_BUNDLE_FIELDS.includes(key))) : {};
  const disk = prior ? selection({ ...kept, ...source.data }, prior.data) : source.data;
  // No-change bundle delivery stays byte-identical; custom controls get a deterministic YAML representation.
  const markdown = JSON.stringify(disk) === JSON.stringify(source.data)
    ? bundle : renderControls(bundle, source.data, disk);
  const runtime = { ...disk };
  for (const [key, value] of Object.entries(effective ?? {})) {
    // Native winners override undeclared fields; selection tuples must retain their pre-override base.
    if (!bundleOwns(key) && !userControls.has(key)) runtime[key] = structuredClone(value);
  }
  const agent = effective ? selection(runtime, effective) : runtime;
  // Preserve native Object.entries order: a late wildcard changes the host's findLast result.
  agent.permission = permissionObject(effective?.permission);
  for (const [key, value] of Object.entries(permissionObject(source.data.permission))) {
    if (!owns(agent.permission, key)) agent.permission[key] = value;
  }
  agent.prompt = source.content;
  delete agent.name;
  return { markdown, agent };
}
