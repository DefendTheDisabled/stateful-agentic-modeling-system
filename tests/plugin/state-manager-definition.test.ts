import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStateManagerDefinition as resolve } from '../../src/plugin/state-manager-definition.js';
import { createWriteToolConfigHook, STATE_MANAGER_DELIVERY_FAILURE } from '../../src/plugin/config-hook.js';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { installTemplates } from '../../src/plugin/installer.js';
import { resolveConfig } from '../../src/plugin/config.js';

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

describe('CP-stm-112 config hook delivery and failure', () => {
  test('registers absent canonical agent, preserves clone prompt and denies non-role writes', async () => {
    const w = world();
    const cfg: any = { permission: 'allow', agent: { ordinary: { permission: { '*': 'allow', sams_write: 'allow' } }, 'my-state-manager': { prompt: 'CLONE', permission: 'allow' } } };
    const hook = createWriteToolConfigHook({ configDir: w.config, templatesDir: w.templates });
    await hook(cfg);
    expect(hook.failure).toBeNull();
    expect(cfg.agent['state-manager'].prompt).toBe('NEW-MARKER');
    expect(cfg.agent['my-state-manager'].prompt).toBe('CLONE');
    for (const t of SAMS_WRITE_TOOLS) {
      expect(cfg.agent['state-manager'].permission[t]).toBe('allow');
      expect(cfg.agent.ordinary.permission[t]).toBe('deny');
    }
    expect(cfg.agent['state-manager'].permission['sams_sql:maintenance']).toBeUndefined();
  });
  test('disable remains deliberate; external canonical prompt is not replaced or installed', async () => {
    const w = world();
    const cfg: any = { agent: { 'state-manager': { prompt: 'LOCAL', disable: true } } };
    await createWriteToolConfigHook({ configDir: w.config, templatesDir: w.templates })(cfg);
    expect(cfg.agent['state-manager'].disable).toBe(true);
    expect(cfg.agent['state-manager'].permission.sams_write).toBe('deny');
    const external: any = { agent: { 'state-manager': { prompt: 'LOCAL', mode: 'subagent', permission: { 'sams_sql:maintenance': 'deny' } } } };
    installTemplates(w.config, w.templates, 'external');
    await createWriteToolConfigHook({ definitionMode: 'external', configDir: w.config, templatesDir: w.templates })(external);
    expect(external.agent['state-manager'].prompt).toBe('LOCAL');
    expect(external.agent['state-manager'].permission['sams_sql:maintenance']).toBe('deny');
  });
  test.each(['missing', 'exception'])('projection failure %s denies stale allows and publishes a debug-independent fault', async failure => {
    const w = world();
    const cfg: any = { permission: { '*': 'allow' }, agent: { 'state-manager': { prompt: 'OLD', permission: { '*': 'allow', sams_write: 'allow' } }, 'clone-state-manager': { permission: 'allow' } } };
    const hook = createWriteToolConfigHook({ configDir: w.config, templatesDir: failure === 'missing' ? join(w.root, 'missing') : w.templates,
      ...(failure === 'exception' ? { resolve: () => { throw Error('injected'); } } : {}) });
    await hook(cfg); // No exception is needed for fail-closed; host would swallow one.
    expect(hook.failure).toBe(STATE_MANAGER_DELIVERY_FAILURE);
    expect(cfg.agent['state-manager'].disable).toBe(true);
    for (const t of SAMS_WRITE_TOOLS) {
      expect(cfg.permission[t]).toBe('deny');
      expect(cfg.agent['clone-state-manager'].permission[t]).toBe('deny');
    }
  });
  test('failure notification never blocks bootstrap, even when a client request never settles', async () => {
    const w = world();
    const hook = createWriteToolConfigHook({ templatesDir: join(w.root, 'absent'), onFailure: () => new Promise(() => {}) });
    const cfg: any = {};
    const settled = await Promise.race([hook(cfg).then(() => true), Bun.sleep(100).then(() => false)]);
    expect(settled).toBe(true);
    expect(cfg.agent['state-manager'].disable).toBe(true);
  });
  test('config mode is global/custom/project scoped and defaults to bundled', () => {
    const w = world();
    const env = { XDG_CONFIG_HOME: join(w.root, 'xdg') };
    expect(resolveConfig(w.root, env).state_manager_definition).toBe('bundled');
    writeFileSync(join(w.root, 'sams.json'), JSON.stringify({ state_manager_definition: 'external' }));
    expect(resolveConfig(w.root, env).state_manager_definition).toBe('external');
  });
});
