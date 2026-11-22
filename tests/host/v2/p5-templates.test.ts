import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import { Activation } from '../../../src/host/v2/activation.js';
import { applyAgentTemplate, migrateAgentTemplate, registerTemplates } from '../../../src/host/v2/templates.js';
import { setup } from '../../../src/host/v2/server.js';
import { getTemplatesDir, resolveOpenCodeConfigDir } from '../../../src/plugin/installer.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { fakeHost } from './fake-host.js';
import { acquireConfiguredRoster } from '../../../src/host/v2/roster.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const template = () => readFileSync(join(getTemplatesDir(), 'agent/state-manager.md'), 'utf8');
const profiles = [
  { alias: 'gpt-6.2-sol', model: { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'xhigh' } },
  { alias: 'gpt-6.1-sol', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'xhigh' } },
  { alias: 'opus-5-5', model: { providerID: 'anthropic', id: 'opus-5-5', variant: 'high' } },
];
async function registered() {
  const host = fakeHost('/p5-template-fixture'), activation = new Activation('p5', () => {});
  cleanups.push(activation.cleanup);
  await registerTemplates(host, activation);
  return { host, activation, agent: host.registeredAgents.get('state-manager')! };
}

test('P5-T1 canonical frontmatter stays within the supported or explicitly retired migration subset', () => {
  const withinSubset = (data: Record<string, unknown>) => {
    const allowed = ['description', 'mode', 'model', 'variant', 'model_profiles', 'temperature', 'top_p', 'options', 'permission', 'hidden', 'steps', 'color'];
    // The canonical temperature field remains until master's three-tier change; v2 deliberately ignores it.
    if (Object.keys(data).some(key => !allowed.includes(key))) return false;
    const permissions = data.permission;
    return typeof permissions === 'object' && permissions !== null && !Array.isArray(permissions)
      && Object.values(permissions).every(rule => typeof rule === 'string' ? ['allow', 'ask', 'deny'].includes(rule)
        : typeof rule === 'object' && rule !== null && !Array.isArray(rule)
          && Object.entries(rule).every(([resource, effect]) => !/^(?:~|\$HOME)(?:[/\\]|$)/.test(resource)
            && ['allow', 'ask', 'deny'].includes(String(effect))));
  };
  const data = matter(template()).data;
  expect(withinSubset(data)).toBe(true);
  expect(withinSubset({ ...data, permission: 'deny' })).toBe(false);
  expect(withinSubset({ ...data, tools: { edit: false } })).toBe(false);
  expect(withinSubset({ ...data, permission: { read: { '$HOME/private/**': 'deny' } } })).toBe(false);
});

test('P5-T1 runtime: canonical body, model ref, request and appended Ruleset preserve Info.default', async () => {
  const { host, agent } = await registered();
  expect((await host.agent.list()).data).toContainEqual(agent);
  const parsed = matter(template());
  expect(agent.system).toBe(parsed.content.trim());
  expect(agent.model).toEqual({ providerID: 'openai', id: 'gpt-6.2-sol', variant: 'xhigh' });
  expect(migrateAgentTemplate(template()).modelProfiles).toEqual(profiles);
  expect(agent.modelProfiles).toEqual(profiles);
  expect(agent.request).toEqual({ settings: {}, headers: {}, body: {} });
  expect(agent.mode).toBe('subagent'); expect(agent.hidden).toBe(false); expect(agent.name).toBe('state-manager');
  expect(agent.description).toBe(parsed.data.description);
  expect(agent.permissions).toEqual([
    { action: '*', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
    { action: 'edit', resource: '*', effect: 'allow' },
    { action: 'shell', resource: '*', effect: 'allow' },
    { action: 'webfetch', resource: '*', effect: 'deny' },
  ]);
});

test('P5-T1 profiles replace prior profiles; scalar templates preserve native profile precedence and request defaults', async () => {
  const { agent } = await registered();
  const profile = { providerID: 'configured', id: 'profile', variant: 'medium' };
  agent.modelProfiles = [{ alias: 'first', model: profile }]; agent.model = profile;
  agent.request.headers.keep = 'header'; agent.request.body.keep = 'body'; agent.request.settings.keep = 'settings';
  applyAgentTemplate(agent, migrateAgentTemplate(template()));
  expect(agent.modelProfiles).toEqual(profiles);
  expect(agent.model).toEqual(profiles[0].model);
  // A later native transform may mutate its Info; it must not edit the reusable template declaration.
  const reusable = migrateAgentTemplate(template());
  applyAgentTemplate(agent, reusable);
  agent.modelProfiles![0].model = { providerID: 'mutated', id: 'mutated' };
  applyAgentTemplate(agent, reusable);
  expect(agent.modelProfiles).toEqual(profiles);
  expect(agent.model).toEqual(profiles[0].model);
  expect(agent.request).toEqual({ headers: { keep: 'header' }, settings: { keep: 'settings' }, body: { keep: 'body' } });
  const migration = migrateAgentTemplate('---\nmodel: fixture/model\nvariant: high\ntemperature: 0.3\noptions:\n  seed: 7\ntop_p: 0.8\npermission:\n  bash:\n    "*": deny\n    "git *": allow\n  task: ask\n---\nbody');
  expect(migration.model).toEqual({ providerID: 'fixture', model: 'model', variant: 'high' });
  expect(migration.modelProfiles).toBeUndefined();
  applyAgentTemplate(agent, migration);
  expect(agent.model).toEqual(profiles[0].model);
  expect(agent.modelProfiles).toEqual(profiles);
  delete agent.modelProfiles;
  applyAgentTemplate(agent, migration);
  expect(agent.model).toEqual({ providerID: 'fixture', id: 'model', variant: 'high' });
  expect(migration.request.body).toEqual({ seed: 7, top_p: 0.8 });
  expect(migration.permissions).toEqual([{ action: 'shell', resource: '*', effect: 'deny' },
    { action: 'shell', resource: 'git *', effect: 'allow' }, { action: 'subagent', resource: '*', effect: 'ask' }]);
});

test('P5-T1 profile migration uses the scalar provider normalization', () => {
  for (const [provider, normalized] of [['azure-cognitive-services', 'azure'], ['google-vertex-anthropic', 'google-vertex']]) {
    const selection = migrateAgentTemplate(`---\nmodel: ${provider}/scalar\nvariant: high\nmodel_profiles:\n  - alias: normalized\n    model: ${provider}/profile\n    variant: high\n---\nbody`);
    expect(selection.model).toEqual({ providerID: normalized, model: 'scalar', variant: 'high' });
    expect(selection.modelProfiles).toEqual([{ alias: 'normalized', model: { providerID: normalized, id: 'profile', variant: 'high' } }]);
  }
});

test('P5-T1 configured roster lists all three bundled state-manager profiles in order', async () => {
  const { host } = await registered();
  const roster = await acquireConfiguredRoster(host);
  expect(roster).toEqual({ status: 'known', agents: [{ name: 'state-manager', models: [
    'gpt-6.2-sol: openai/gpt-6.2-sol (variant xhigh)',
    'gpt-6.1-sol: openai/gpt-6.1-sol (variant xhigh)', 'opus-5-5: anthropic/opus-5-5 (variant high)',
  ], keys: [
    { alias: 'gpt-6.2-sol', model: 'openai/gpt-6.2-sol', variant: 'xhigh' },
    { alias: 'gpt-6.1-sol', model: 'openai/gpt-6.1-sol', variant: 'xhigh' },
    { alias: 'opus-5-5', model: 'anthropic/opus-5-5', variant: 'high' },
  ] }] });
});

test('P5-T2 six canonical skills keep the real base directory and reference file', async () => {
  const { host } = await registered();
  expect([...host.registeredSkills.keys()].sort()).toEqual(['fallback-state-update', 'sams-backup-restore',
    'sams-calibrated-sqlite-migration', 'sams-schema', 'sams-state-update', 'state-migration']);
  for (const skill of host.registeredSkills.values()) {
    expect(skill.path).toBe(join(getTemplatesDir(), 'skills', skill.id, 'SKILL.md'));
    const source = matter(readFileSync(skill.path, 'utf8'));
    expect(skill.content).toBe(source.content.trim()); expect(skill.description).toBe(source.data.description);
  }
  const update = host.registeredSkills.get('sams-state-update')!;
  expect(existsSync(join(update.path, '..', 'references/working-model-curation.md'))).toBe(true);
  expect(existsSync(join(update.path, '..', 'references/evolving-state.md'))).toBe(true); // CP-stm-131
});

test('P5-T3 duplicate IDs use the native Map add semantics; native post-config precedence is walked', async () => {
  const { host } = await registered();
  await host.skill.transform(editor => editor.add({ id: 'sams-state-update', name: 'override', path: '/fixture/SKILL.md', content: 'override' }));
  expect((await host.skill.list()).data.filter(item => item.id === 'sams-state-update')).toHaveLength(1);
  expect(host.registeredSkills.get('sams-state-update')!.content).toBe('override');
});

test('P5 template disposer rejections are contained in activation diagnostics', async () => {
  const host = fakeHost('/p5-disposal-fixture'), records: string[] = [];
  const activation = new Activation('p5', type => { records.push(type); });
  for (const domain of [host.agent, host.skill]) {
    const transform = domain.transform.bind(domain);
    domain.transform = async (callback: any) => { const registration = await transform(callback);
      return { async dispose() { await registration.dispose(); throw new Error('expected fixture rejection'); } }; };
  }
  await registerTemplates(host, activation); await activation.cleanup(); await Bun.sleep(0);
  expect(records).toContain('agent-template-dispose-failed'); expect(records).toContain('skill-template-dispose-failed');
  expect(host.registeredAgents.size).toBe(0); expect(host.registeredSkills.size).toBe(0);
});

test('P5-T4 real setup/registration writes no host config or deployed artifacts; disposal withdraws transforms', async () => {
  for (const resolution of ['xdg', 'fallback'] as const) {
    const root = createIsolatedTestDir(`cp107-p5-template-boundary-${resolution}`), project = join(root, 'project'), config = join(root, 'selected-config');
    const environment: NodeJS.ProcessEnv = {
      ...buildCurrentIsolatedChildEnvironment(), HOME: root, APPDATA: join(root, 'roaming'), OPENCODE_CONFIG_DIR: config,
    };
    if (resolution === 'xdg') environment.XDG_CONFIG_HOME = join(root, 'xdg');
    else delete environment.XDG_CONFIG_HOME;
    const installerConfig = resolveOpenCodeConfigDir(environment);
    expect(installerConfig).not.toBe(config);
    mkdirSync(project, { recursive: true });
    for (const dir of [config, installerConfig]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'opencode.json'), '{"sentinel":"unchanged"}\n');
    }
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false }));
    const host = fakeHost(project);
    const cleanup = await setup(host, { embeddingProvider: null, environment });
    cleanups.push(cleanup);
    expect(host.registeredAgents.has('state-manager')).toBe(true); expect(host.registeredSkills.size).toBe(6);
    for (const dir of [config, installerConfig]) {
      expect(readFileSync(join(dir, 'opencode.json'), 'utf8')).toBe('{"sentinel":"unchanged"}\n');
      const prohibited = readdirSync(dir).filter(name => !['opencode.json', 'sams.json', 'logs'].includes(name));
      expect(prohibited).toEqual([]);
      for (const name of ['agent', 'agents', 'skill', 'skills', 'plugin', 'plugins']) expect(existsSync(join(dir, name))).toBe(false);
    }
    await cleanup(); expect(host.registeredAgents.size).toBe(0); expect(host.registeredSkills.size).toBe(0);
  }
});
