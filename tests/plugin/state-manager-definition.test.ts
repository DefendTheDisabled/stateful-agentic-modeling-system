import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStateManagerDefinition as resolve } from '../../src/plugin/state-manager-definition.js';
import { installTemplates, syncFile } from '../../src/plugin/installer.js';
import { resolveConfig } from '../../src/plugin/config.js';
import matter from 'gray-matter';

const bundle = '---\ndescription: New manager\nmode: subagent\nmodel: test/default\nvariant: high\ntemperature: 0.3\noptions:\n  source: bundle\npermission:\n  bash: allow\n---\n\nNEW-MARKER\n';
const old = (fields = '') => `---\ndescription: Older manager\nmode: subagent\n${fields}---\n\nOLD-MARKER\n`;

describe('CP-stm-112 pure definition resolution', () => {
  test('first install uses complete bundle, not YAML in the prompt', () => {
    const r = resolve(bundle);
    expect(r.markdown).toBe(bundle);
    expect(r.agent.prompt).toBe('NEW-MARKER');
    expect(r.agent.description).toBe('New manager');
    expect(r.agent.mode).toBe('subagent');
  });
  test('old prompt/sampling/options replaced while model+variant remain', () => {
    const r = resolve(bundle, old('model: test/custom\nvariant: low\n'), {
      prompt: 'OLD-MARKER', description: 'old', mode: 'primary', model: 'test/custom', variant: 'low',
      temperature: 1, options: { source: 'old' }, permission: { bash: 'deny', 'sams_sql:maintenance': 'ask' },
    });
    expect(r.agent).toMatchObject({ prompt: 'NEW-MARKER', mode: 'subagent', model: 'test/custom', variant: 'low', temperature: 0.3, options: { source: 'bundle' } });
    expect(r.agent.permission).toEqual({ bash: 'deny', 'sams_sql:maintenance': 'ask' });
    expect(resolve(bundle, r.markdown).markdown).toBe(r.markdown);
  });
  test('changed model without variant inherits none; same model inherits bundle variant', () => {
    expect(resolve(bundle, old('model: test/custom\n')).agent.variant).toBeUndefined();
    expect(resolve(bundle, old('model: test/default\n')).agent.variant).toBe('high');
    expect(resolve(bundle, undefined, { model: 'test/custom' }).agent.variant).toBeUndefined();
    expect(resolve(bundle, old('model: test/prior\nvariant: low\n'), { model: 'test/different' }).agent.variant).toBeUndefined();
  });
  test('effective user selectors beat managed-file selectors without leaking into disk', () => {
    const r = resolve(bundle, old('model: test/disk\nvariant: disk\n'), { model: 'test/project', variant: 'project', disable: true });
    expect(r.agent).toMatchObject({ model: 'test/project', variant: 'project', disable: true });
    expect(r.markdown).toContain('model: test/disk');
    expect(r.markdown).not.toContain('test/project');
  });
  test('profiles replace inherited scalar selectors and survive disk resolution', () => {
    const profiles = [{ alias: 'one', model: 'test/one', variant: 'high' }];
    const r = resolve(bundle, old('model_profiles:\n  - alias: one\n    model: test/one\n    variant: high\ndisable: true\n'));
    expect(r.agent.model_profiles).toEqual(profiles);
    expect(r.agent.model).toBeUndefined();
    expect(r.agent.variant).toBeUndefined();
    expect(r.agent.disable).toBe(true);
    expect(resolve(bundle, r.markdown).agent).toEqual(r.agent);
    expect(resolve(bundle, undefined, { model: 'test/stale', variant: 'stale', model_profiles: profiles }).agent.model).toBeUndefined();
  });
  test.each(['not yaml', '---\nmode: primary\n---\nbody', bundle.replace('0.3', 'invalid')])('invalid bundle refuses: %s', (text) => {
    expect(() => resolve(text)).toThrow();
  });
  test('invalid user controls refuse rather than resetting to defaults', () => {
    expect(() => resolve(bundle, old('disable: invalid\n'))).toThrow();
    expect(() => resolve(bundle, undefined, { model_profiles: [] })).toThrow();
  });
  test('undeclared user options/top_p survive runtime and disk, while a declared option is bundle-owned', () => {
    const withoutOptions = bundle.replace('options:\n  source: bundle\n', '');
    const r = resolve(withoutOptions, old('options:\n  reasoningEffort: high\ntop_p: 0.8\n'), {
      options: { reasoningEffort: 'high' }, top_p: 0.8,
    });
    expect(r.agent.options).toEqual({ reasoningEffort: 'high' });
    expect(r.agent.top_p).toBe(0.8);
    expect(resolve(withoutOptions, r.markdown).agent.options).toEqual({ reasoningEffort: 'high' });
    expect(resolve(withoutOptions, r.markdown).agent.top_p).toBe(0.8);
    expect(resolve(bundle, r.markdown, { options: { source: 'user' } }).agent.options).toEqual({ source: 'bundle' });
  });
  test('native-winning undeclared values beat disk without resetting disk selectors or disabling', () => {
    const withoutOptions = bundle.replace('options:\n  source: bundle\n', '');
    const r = resolve(withoutOptions, old('model: test/disk\nvariant: low\ndisable: true\noptions:\n  reasoningEffort: low\ntop_p: 0.5\n'), {
      options: { reasoningEffort: 'high', extra: 1 }, top_p: 0.9, temperature: 0.8,
    });
    expect(r.agent).toMatchObject({ model: 'test/disk', variant: 'low', disable: true, options: { reasoningEffort: 'high', extra: 1 }, top_p: 0.9, temperature: 0.3 });
    expect(r.markdown).toContain('reasoningEffort: low');
    expect(r.markdown).toContain('top_p: 0.5');
  });
  test('a field the bundle stopped declaring stays bundle-owned: its removal reaches disk and runtime', () => {
    // CP-stm-109 removed `temperature: 0.3`. The pre-CP-112 installer rewrote it onto disk at every start,
    // so a deployed value is normally that old managed default. Undeclared-and-never-declared top_p is the
    // confusable control: same position in the file and the effective object, opposite outcome.
    const retired = bundle.replace('temperature: 0.3\n', '');
    const deployed = old('model: test/disk\nvariant: low\ntemperature: 0.3\ntop_p: 0.5\n');
    const r = resolve(retired, deployed, { prompt: 'OLD-MARKER', model: 'test/disk', variant: 'low', temperature: 0.3, top_p: 0.5 });
    expect(r.agent.temperature).toBeUndefined();
    expect(r.agent.top_p).toBe(0.5);
    expect(r.agent).toMatchObject({ prompt: 'NEW-MARKER', model: 'test/disk', variant: 'low' });
    expect(r.markdown).not.toMatch(/^temperature:/m);
    expect(r.markdown).toContain('top_p: 0.5');
    expect(resolve(retired, r.markdown).markdown).toBe(r.markdown);
    // A project-level value is no exception while the definition is bundled: the bundle's absence wins, as
    // under this CP's ownership rule its declared 0.3 wins over a project 0.9 (line below). This deliberately
    // drops an effective custom value the pre-CP-112 runtime would have used; external mode keeps it.
    expect(resolve(retired, deployed, { temperature: 0.9 }).agent.temperature).toBeUndefined();
    // A bundle that declares the field again owns its value as before.
    expect(resolve(bundle, deployed, { temperature: 0.9 }).agent.temperature).toBe(0.3);
  });
  test('the shipped bundle: a pre-CP-109 deployed file loses temperature and keeps its selection', () => {
    const shipped = readFileSync(join(import.meta.dir, '../../src/templates/agent/state-manager.md'), 'utf8');
    expect(shipped).not.toMatch(/^temperature:/m);
    const prior = shipped.replace(/^model_profiles:\r?\n(?:[ \t]+[^\n]*\n)*/m,
      'model: test/custom\r\nvariant: xhigh\r\ntemperature: 0.3\r\n');
    expect(prior).toMatch(/^temperature: 0\.3\r?$/m);
    const r = resolve(shipped, prior, { temperature: 0.3, model: 'test/custom', variant: 'xhigh' });
    expect(r.agent.temperature).toBeUndefined();
    expect(r.agent.model).toBe('test/custom');
    expect(r.agent.model_profiles).toBeUndefined();
    expect(r.markdown).not.toMatch(/^temperature:/m);
    expect(r.markdown).toMatch(/^model: test\/custom\r?$/m);
  });
  test('the shipped profiled bundle preserves CRLF bytes against the same deployed profiles', () => {
    const shipped = readFileSync(join(import.meta.dir, '../../src/templates/agent/state-manager.md'), 'utf8');
    // The bundle's frontmatter is CRLF; its unchanged body has historical mixed newlines.
    expect(shipped.slice(0, shipped.indexOf('\r\n---', 3)).replace(/\r\n/g, '')).not.toContain('\n');
    const expected = [
      { alias: 'gpt-6.2-sol', model: 'openai/gpt-6.2-sol', variant: 'xhigh' },
      { alias: 'gpt-6.1-sol', model: 'openai/gpt-6.1-sol', variant: 'xhigh' },
      { alias: 'opus-5-5', model: 'anthropic/opus-5-5', variant: 'high' },
    ];
    const r = resolve(shipped, shipped, { model_profiles: expected });
    expect(r.markdown).toBe(shipped);
    expect(r.agent.model_profiles).toEqual(expected);
    expect(r.agent.model).toBeUndefined(); expect(r.agent.variant).toBeUndefined();
    const w = world(), path = join(w.config, 'agent/state-manager.md');
    writeFileSync(path, shipped);
    expect(syncFile(shipped, path, true)).toBe('skipped');
    expect(readFileSync(path, 'utf8')).toBe(shipped);
  });
  test('the shipped profiled bundle yields to old deployed scalars, with byte-stable repeat resolution and installer', () => {
    const shipped = readFileSync(join(import.meta.dir, '../../src/templates/agent/state-manager.md'), 'utf8');
    const prior = shipped.replace(/^model_profiles:\r?\n(?:[ \t]+[^\n]*\n)*/m,
      'model: openai/gpt-6.1-sol\r\nvariant: xhigh\r\n');
    const r = resolve(shipped, prior, { model: 'openai/gpt-6.1-sol', variant: 'xhigh' });
    expect(r.agent.model).toBe('openai/gpt-6.1-sol'); expect(r.agent.variant).toBe('xhigh');
    expect(r.agent.model_profiles).toBeUndefined();
    expect(matter(r.markdown).data.model_profiles).toBeUndefined();
    expect(matter(r.markdown).content).toBe(matter(shipped).content);
    expect(r.markdown.slice(0, r.markdown.indexOf('\r\n---', 3)).replace(/\r\n/g, '')).not.toContain('\n');
    expect(resolve(shipped, r.markdown).markdown).toBe(r.markdown);
    const w = world(), path = join(w.config, 'agent/state-manager.md');
    writeFileSync(path, prior);
    syncFile(shipped, path, true);
    expect(readFileSync(path, 'utf8')).toBe(r.markdown);
    expect(syncFile(shipped, path, true)).toBe('skipped');
  });
  test('UTF-8 BOM is not missing frontmatter, and a BOM bundle retains its bytes', () => {
    const r = resolve('\uFEFF' + bundle, '\uFEFF' + old('model: test/custom\nvariant: low\ndisable: true\n'));
    expect(r.agent).toMatchObject({ model: 'test/custom', variant: 'low', disable: true, prompt: 'NEW-MARKER' });
    expect(r.markdown.startsWith('\uFEFF---')).toBe(true);
    expect(resolve('\uFEFF' + bundle, r.markdown).markdown).toBe(r.markdown);
  });
  test.each(['allow', 'ask'])('host-ordered wildcard %s remains before the native specifics', action => {
    const withPolicies = bundle.replace('  bash: allow', '  edit: allow\n  bash: allow\n  webfetch: deny');
    const permission = { '*': action, edit: 'allow', bash: 'allow', webfetch: 'deny' };
    const r = resolve(withPolicies, undefined, { permission });
    expect(Object.entries(r.agent.permission)).toEqual(Object.entries(permission));
    const matches = Object.entries(r.agent.permission).filter(([key]) => key === '*' || key === 'webfetch');
    expect(matches.at(-1)).toEqual(['webfetch', 'deny']);
  });
  test('a variant-only override of profiles refuses before the host can construct an invalid Agent map', () => {
    const prior = old('model_profiles:\n  - alias: one\n    model: test/one\n    variant: high\n');
    expect(() => resolve(bundle, prior, { variant: 'low' })).toThrow('state_manager_selection_conflict');
  });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), 'cp112-unit-'));
  const templates = join(root, 'templates');
  const config = join(root, 'config');
  mkdirSync(join(templates, 'agent'), { recursive: true });
  mkdirSync(join(config, 'agent'), { recursive: true });
  writeFileSync(join(templates, 'agent/state-manager.md'), bundle);
  return { root, templates, config };
}

// The v1 config hook (createWriteToolConfigHook) that projected this definition into host config, denied non-role writes
// and published a debug-independent delivery failure is retired with the v1 plugin entry (release E1-B). Its predicates
// live in v2: the canonical agent is registered natively (src/host/v2/templates.ts registerTemplates; tests/host/v2/
// p5-templates.test.ts P5-T1), skipped under state_manager_definition 'external' with the skills still registered
// (tests/host/v2/n2-resources.test.ts 'N2 CP112 external definition skips only the bundled agent; canonical skills stay
// natively registered'), and write tools are hidden from non-role agents in request shaping (tests/host/v2/
// p2-shaping.test.ts P2-T4). What stays here is the shared deployed-tier repair path (src/plugin/installer.ts syncFile
// and installTemplates) and the config selection.
describe('CP-stm-112 deployed-tier repair and config selection', () => {
  test('external mode: the installer neither installs nor touches the canonical agent file; bundled mode installs it', () => {
    const bundled = world(), external = world();
    expect(installTemplates(bundled.config, bundled.templates, 'bundled'))
      .toEqual([{ target: 'agent/state-manager.md', action: 'installed' }]);
    expect(readFileSync(join(bundled.config, 'agent/state-manager.md'), 'utf8')).toBe(bundle);

    const target = join(external.config, 'agent/state-manager.md');
    expect(installTemplates(external.config, external.templates, 'external')).toEqual([]);
    expect(existsSync(target)).toBe(false);
    const local = old('model: test/mine\n');
    writeFileSync(target, local);
    expect(installTemplates(external.config, external.templates, 'external')).toEqual([]);
    expect(readFileSync(target, 'utf8')).toBe(local);
  });
  test('malformed disabled YAML is refused by the installer with a content-free code, and the deployed file is left untouched', () => {
    const w = world();
    const path = join(w.config, 'agent/state-manager.md');
    const invalid = old('disable: true\nmodel: test/custom\nmode: subagent\ndescription: CP112_PRIVATE_CANARY\n');
    writeFileSync(path, invalid);
    let refusal: unknown;
    try { syncFile(bundle, path, true); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe('state_manager_deployed_yaml_invalid');
    expect(String(refusal)).not.toContain('CP112_PRIVATE_CANARY');
    expect(readFileSync(path, 'utf8')).toBe(invalid);
  });
  test('the installer preserves BOM-file disabling even without an effective agent key', () => {
    const w = world();
    const path = join(w.config, 'agent/state-manager.md');
    writeFileSync(path, '\uFEFF' + old('model: test/custom\nvariant: low\ndisable: true\n'));
    expect(syncFile(bundle, path, true)).toBe('updated');
    expect(readFileSync(path, 'utf8')).toContain('disable: true');
    expect(syncFile(bundle, path, true)).toBe('skipped');
  });
  test.each(['', 'body without frontmatter'])('a managed file with no controls repairs: %s', text => {
    const w = world();
    const path = join(w.config, 'agent/state-manager.md');
    writeFileSync(path, text);
    expect(syncFile(bundle, path, true)).toBe('updated');
    expect(readFileSync(path, 'utf8')).toBe(bundle);
  });
  test('config mode is global/custom/project scoped and defaults to bundled', () => {
    const w = world();
    const env = { XDG_CONFIG_HOME: join(w.root, 'xdg') };
    expect(resolveConfig(w.root, env).state_manager_definition).toBe('bundled');
    writeFileSync(join(w.root, 'sams.json'), JSON.stringify({ state_manager_definition: 'external' }));
    expect(resolveConfig(w.root, env).state_manager_definition).toBe('external');
  });
});
