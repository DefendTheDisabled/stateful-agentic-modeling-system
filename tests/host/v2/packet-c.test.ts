import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from '../../../src/host/v2/server.js';
import { getMigrationManifest } from '../../../src/core/migrations.js';
import * as admission from '../../../src/host/v2/admission.js';
import * as configModule from '../../../src/plugin/config.js';
import { CONFIG_DEFAULTS, HOME_PATH_CONFIG_KEYS, resolveConfig } from '../../../src/plugin/config.js';
import type { SamsConfig } from '../../../src/plugin/config.js';
import type { PermissionRule } from '@sams/opencode-v2';
import { projectRootsPolicy } from '../../../src/host/v2/project-roots.js';
import { migrateAgentTemplate } from '../../../src/host/v2/templates.js';
import { TOASTS, outageToast } from '../../../src/host/v2/rpc.js';
import { bindDatabaseAdmission, setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { closeCachedTargetDbs, openFederation, openTargetDb, registerProject } from '../../../src/core/federation.js';
import { rateRetrieval } from '../../../src/read/feedback.js';
import { logMode3Retrievals } from '../../../src/plugin/tools.js';
import { processFile } from '../../../src/files/indexer.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { federationFixture, seed, OTHER, tools as sharedTools, ctx as sharedContext } from '../../fixtures/cp084.js';

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeCachedTargetDbs(); setRemoteDatabaseAdmission(); resetEmbeddingHealthForTests();
});
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
function home(label: string) {
  const f = fixture(label), xdg = join(f.root, 'config');
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  const environment = { ...f.environment, XDG_CONFIG_HOME: xdg, SAMS_WORKSPACE_ROOT: f.root };
  json(join(xdg, 'opencode/sams.json'), { ...CONFIG_DEFAULTS, federation_root: false,
    backup_enabled: false, file_include_patterns: ['**/__none__'] });
  json(join(f.config, 'sams.json'), { backup_enabled: false });
  return { ...f, environment, global: join(xdg, 'opencode/sams.json') };
}
const cutoverOptions = (root: string) => ({ projectRoots: [root],
  projectRootsExclude: ['test-home', 'oc-home', 'home'].map(name => join(root, name)), federationRoot: root });
function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (existsSync(root)) for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) for (const [key, value] of Object.entries(tree(path))) result[entry.name + '/' + key] = value;
    else result[entry.name] = readFileSync(path).toString('hex');
  }
  return result;
}
const call: any = { id: 'packet-c-call', sessionID: 'packet-c-session', messageID: 'packet-c-message',
  agent: 'state-manager', signal: new AbortController().signal, progress: async () => {} };
async function invoke(host: ReturnType<typeof fakeHost>, name: string, args: object) {
  const result: any = await host.tools.get(name)!.execute(args, call);
  return JSON.parse(result.content[0].text);
}
async function start(f: ReturnType<typeof home>, directory: string, options: object) {
  const h = fakeHost(directory); h.options = options as Record<string, unknown>;
  let state: SAMSPluginState | undefined;
  cleanups.push(await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, value) { state = value; } }));
  return { h, state };
}

test('packet c inside root activates canonical templates and all tools', async () => {
  const f = home('packet-c-inside'), { h, state } = await start(f, f.directory, { projectRoots: [f.directory] });
  expect(state?.db).toBeDefined(); expect(h.tools.size).toBe(20); /* CP-stm-126 adds sams_assessment; CP-stm-128 sams_links; CP-stm-097 B sams_model_setup; release item M sams_adopt */
  expect(h.registeredAgents.has('state-manager')).toBe(true); expect(h.registeredSkills.size).toBe(6);
  expect(h.rpcEvents).toEqual([]);
});

for (const sibling of [false, true]) test(`packet c outside ${sibling ? 'segment-confusable sibling' : 'folder'} is off before config or storage`, async () => {
  const f = home('packet-c-outside'), directory = sibling ? f.directory + '2' : join(f.root, 'outside'); mkdirSync(directory);
  const resolve = spyOn(configModule, 'resolveConfig');
  try {
    const { h, state } = await start(f, directory, { projectRoots: [f.directory] });
    expect(resolve).not.toHaveBeenCalled(); expect(state).toBeUndefined();
    expect(h.tools.size).toBe(0); expect(h.hooks.size).toBe(0); expect(h.registeredAgents.size).toBe(0); expect(h.registeredSkills.size).toBe(0);
    expect(existsSync(join(directory, '.state'))).toBe(false); expect(existsSync(join(directory, '.gitignore'))).toBe(false);
    expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
    expect(TOASTS[h.rpcEvents[0].selector]).toEqual({ title: 'SAMS: off for this folder',
      message: "SAMS is off here and has changed nothing. To use it here, add this folder or one above it to projectRoots in the SAMS plugin options of your OpenCode config, keep it out of projectRootsExclude, then restart OpenCode.", variant: 'info', duration: 8000 });
  } finally { resolve.mockRestore(); }
});

test('packet c planted outside database bytes and adjacent files stay exact', async () => {
  const f = home('packet-c-planted'), directory = join(f.root, 'outside'); mkdirSync(join(directory, '.state'), { recursive: true });
  const db = new Database(join(directory, '.state/sams.db')); db.exec('PRAGMA user_version = 7'); db.close();
  json(join(directory, 'sams.json'), { federation_root: join(f.root, 'named-federation') });
  const before = tree(directory), { h } = await start(f, directory, { projectRoots: [f.directory] });
  expect(h.tools.size).toBe(0); expect(tree(directory)).toEqual(before);
  expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
});

test('packet c case-variant inside root activates and nonexistent-prefix matching folds Windows case', async () => {
  const f = home('packet-c-case');
  const directory = process.platform === 'win32' ? f.directory.toUpperCase() : f.directory;
  const { h } = await start(f, directory, { projectRoots: [f.directory] }); expect(h.tools.size).toBe(20); /* CP-stm-126 adds sams_assessment; CP-stm-128 sams_links; CP-stm-097 B sams_model_setup; release item M sams_adopt */
  if (process.platform === 'win32') {
    const future = join(f.root, 'FutureRoot');
    expect(projectRootsPolicy({ projectRoots: [future.toLowerCase()] }).allows(join(future.toUpperCase(), 'child'))).toBe(true);
  }
});

for (const key of ['projectRoots', 'projectRootsExclude'] as const)
for (const value of [null, 'all', {}, ['relative'], [''], [1]]) test(`packet c malformed ${key} fail closed: ${JSON.stringify(value)}`, async () => {
  const f = home('packet-c-invalid'), { h, state } = await start(f, f.directory, { projectRoots: [f.directory], [key]: value });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0); expect(h.registeredAgents.size).toBe(0);
  expect(existsSync(join(f.directory, '.state'))).toBe(false);
  expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:invalid_options']);
  expect(h.rpcEvents[0].invalidOptions).toEqual([key]);
  expect(TOASTS[h.rpcEvents[0].selector]).toMatchObject({ variant: 'warning', duration: 16000 });
});
test('packet c empty roots are a valid off-everywhere choice with the info carrier', async () => {
  const f = home('packet-c-empty'), { h } = await start(f, f.directory, { projectRoots: [] });
  expect(h.tools.size).toBe(0); expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
});
// Release item M (K-03, publication lead's decision (b)): SAMS is opt-in. With no projectRoots, or
// with exclusions alone, it is off everywhere, before any config read or write, and says so once.
for (const options of [{}, { projectRootsExclude: [] as string[] }]) test(`packet c without projectRoots SAMS is off everywhere and says so: ${JSON.stringify(options)}`, async () => {
  const f = home('packet-c-default'), resolve = spyOn(configModule, 'resolveConfig');
  try {
    const { h, state } = await start(f, f.directory, options);
    expect(resolve).not.toHaveBeenCalled(); expect(state).toBeUndefined();
    expect(h.tools.size).toBe(0); expect(h.hooks.size).toBe(0); expect(h.registeredAgents.size).toBe(0);
    expect(existsSync(join(f.directory, '.state'))).toBe(false); expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
    expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
    expect(outageToast(h.rpcEvents[0]).message).toContain('projectRoots');
  } finally { resolve.mockRestore(); }
});

test('packet c database junction escaping an allowed folder is refused before SQLite opens it', async () => {
  const f = home('packet-c-junction'), outside = join(f.root, 'outside'); mkdirSync(outside);
  const planted = new Database(join(outside, 'sams.db')); planted.exec('PRAGMA user_version = 7'); planted.close();
  symlinkSync(outside, join(f.directory, '.state'), 'junction');
  const before = tree(outside), { h, state } = await start(f, f.directory, { projectRoots: [f.directory] });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0); expect(tree(outside)).toEqual(before);
  expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
  expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
});

test('packet c federation false leaves the dev registry and workspace untouched', async () => {
  const f = home('packet-c-registry'), registry = join(f.root, '_dev-registry'); mkdirSync(registry);
  writeFileSync(join(registry, 'README.md'), 'Owned registry sentinel'); const before = tree(registry);
  const { state } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(state?.federationDb).toBeNull(); expect(tree(registry)).toEqual(before);
  expect(existsSync(join(registry, '.state'))).toBe(false); expect(existsSync(join(f.root, '.sams'))).toBe(false);
});

test('packet c home pins all path settings and reports ignored custom/project keys without external access', async () => {
  const f = home('packet-c-pins');
  const homeConfig: SamsConfig = { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, backup_path: null,
    file_include_patterns: ['**/home-only.md'], file_exclude_patterns: ['**/home-excluded.md'],
    file_authority_patterns: { user_authored: ['home/**'] },
    // CP-stm-126: the home's aliases apply; its one malformed pair is listed under invalid_entries.
    model_key_aliases: { 'oldprov/model-x': 'newprov/model-x', 'no-provider': 'newprov/model-y' } };
  json(f.global, homeConfig);
  const expectedHome = resolveConfig(f.directory, f.environment, { persist: false, homeOnlyPaths: true });
  const escaped = { federation_root: join(f.root, 'named-federation'), backup_path: join(f.root, 'outside-backups'),
    file_include_patterns: ['../outside/**'], file_exclude_patterns: ['../outside/**'], file_authority_patterns: { user_authored: ['../outside/**'] },
    // Release item L (K-02): a project cannot raise the shared service's per-file read bound.
    file_index_max_bytes: 512 * 1024 * 1024,
    // Release item L (K-06): nor enable the workspace-root registry pseudo-project.
    dev_registry: true,
    // CP-stm-126: nor alias the home's recorded model keys.
    model_key_aliases: { 'otherprov/model-y': 'newprov/model-y' } };
  json(join(f.config, 'sams.json'), { ...escaped, backup_enabled: false }); json(join(f.directory, 'sams.json'), escaped);
  const beforeGlobal = tree(join(f.root, 'config')), beforeCustom = tree(f.config);
  const original = admission.admitStoredSchemas;
  // Assert at the actual admission input BEFORE a control could touch the named real federation.
  const guard = spyOn(admission, 'admitStoredSchemas').mockImplementation((project, config, env, admit) => {
    expect(config.federation_root).toBe(false); return original(project, config, env, admit);
  });
  try {
    const { h, state } = await start(f, f.directory, { projectRoots: [f.directory], federationRoot: false });
    expect(state?.federationDb).toBeNull(); expect(h.tools.size).toBe(20); /* CP-stm-126 adds sams_assessment; CP-stm-128 sams_links; CP-stm-097 B sams_model_setup; release item M sams_adopt */
    expect(HOME_PATH_CONFIG_KEYS.slice().sort()).toEqual(['backup_path', 'dev_registry', 'federation_root', 'file_authority_patterns',
      'file_exclude_patterns', 'file_include_patterns', 'file_index_max_bytes', 'model_key_aliases']);
    expect(state!.resolvedConfig.file_index_max_bytes).toBe(4 * 1024 * 1024);
    expect(state!.resolvedConfig.dev_registry).toBe(false);
    expect(state!.resolvedConfig.model_key_aliases).toEqual({ 'oldprov/model-x': 'newprov/model-x' });
    for (const key of HOME_PATH_CONFIG_KEYS) expect(state!.resolvedConfig[key]).toEqual(expectedHome[key]);
    const report = (await invoke(h, 'sams_status', {})).projects[0];
    expect(report.configuration.ignored_keys).toEqual(HOME_PATH_CONFIG_KEYS.slice().sort());
    expect(report.configuration.ignored).toBe(`Ignored in this OpenCode home: ${HOME_PATH_CONFIG_KEYS.slice().sort().join(', ')} (set only by the home's SAMS configuration).`);
    expect(report.configuration.invalid_entries).toEqual([`${f.global}: model_key_aliases: "no-provider" ignored: it is not a "provider/model" key`]);
    expect(tree(join(f.root, 'config'))).toEqual(beforeGlobal); expect(tree(f.config)).toEqual(beforeCustom);
    expect(existsSync(join(f.root, 'outside-backups'))).toBe(false); expect(existsSync(join(f.root, '.sams'))).toBe(false);
  } finally { guard.mockRestore(); }
});

test('packet c uncontained and v1 config retain ordinary project/custom precedence', () => {
  const f = home('packet-c-config-default'); json(join(f.directory, 'sams.json'), { federation_root: f.root, backup_path: 'local-backups' });
  for (const persist of [false, true]) expect(resolveConfig(f.directory, f.environment, { persist })).toMatchObject({ federation_root: f.root, backup_path: 'local-backups' });
});

test('packet c home state-manager overrides preserve canonical body, mode and description', async () => {
  const f = home('packet-c-agent'), permissions: PermissionRule[] = [{ action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'edit', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'allow' }, { action: 'webfetch', resource: '*', effect: 'deny' }];
  const { h } = await start(f, f.directory, { projectRoots: [f.directory], stateManager: { model: 'fixture/home-model', variant: 'home-variant', permissions } });
  const agent = h.registeredAgents.get('state-manager')!, canonical = migrateAgentTemplate(readFileSync(new URL('../../../src/templates/agent/state-manager.md', import.meta.url), 'utf8'));
  expect(agent.system).toBe(canonical.system); expect(canonical.mode).toBe('subagent'); expect(agent.mode).toBe('subagent'); expect(agent.description).toBe(canonical.description);
  expect(agent.model).toEqual({ providerID: 'fixture', id: 'home-model', variant: 'home-variant' });
  expect(agent.modelProfiles).toBeUndefined();
  expect(agent.permissions.slice(-permissions.length)).toEqual(permissions);
});

test('packet c home model without a variant clears bundled profiles and inherits no profile variant', async () => {
  const f = home('packet-c-agent-model-only');
  const { h } = await start(f, f.directory, { projectRoots: [f.directory], stateManager: { model: 'openai/gpt-6.1-sol' } });
  const agent = h.registeredAgents.get('state-manager')!;
  expect(agent.modelProfiles).toBeUndefined();
  expect(agent.model).toEqual({ providerID: 'openai', id: 'gpt-6.1-sol' });
});

test('packet c permissions-only home preserves all three bundled profiles and appends its rules', async () => {
  const f = home('packet-c-agent-permissions-only'), permissions: PermissionRule[] = [
    { action: 'subagent', resource: '*', effect: 'deny' },
  ];
  const { h } = await start(f, f.directory, { projectRoots: [f.directory], stateManager: { permissions } });
  const agent = h.registeredAgents.get('state-manager')!;
  expect(agent.modelProfiles).toEqual([
    { alias: 'gpt-6.2-sol', model: { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'xhigh' } },
    { alias: 'gpt-6.1-sol', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'xhigh' } },
    { alias: 'opus-5-5', model: { providerID: 'anthropic', id: 'opus-5-5', variant: 'high' } },
  ]);
  expect(agent.model).toEqual(agent.modelProfiles![0].model);
  expect(agent.permissions.at(-1)).toEqual(permissions[0]);
});

for (const [overrides, message] of [
  [{ federationRoot: 'relative' }, 'SAMS federationRoot must be false or an absolute folder path.'],
  [{ stateManager: { system: 'Do not replace the canonical role.' } }, 'SAMS stateManager accepts only model, variant and native permissions overrides.'],
  [{ stateManager: { modelProfiles: [] } }, 'no new modelProfiles home option'],
  [{ stateManager: { variant: 'low' } }, 'variant-only cannot override bundled profiles'],
] as const) test(`packet c invalid companion option refuses before project writes: ${message}`, async () => {
  const f = home('packet-c-companion'), h = fakeHost(f.directory);
  h.options = { projectRoots: [f.directory], ...overrides };
  const configRead = spyOn(configModule, 'resolveConfig'), schemas = spyOn(admission, 'admitStoredSchemas');
  try {
    cleanups.push(await setup(h, { environment: f.environment, embeddingProvider: null }));
    const names = 'federationRoot' in overrides ? ['federationRoot'] : ['stateManager'];
    expect(h.rpcEvents[0]).toMatchObject({ selector: 'disabled:invalid_options', invalidOptions: names });
    expect(outageToast(h.rpcEvents[0]).message).toContain(`invalid (${names.join(', ')})`);
    expect(configRead).not.toHaveBeenCalled(); expect(schemas).not.toHaveBeenCalled();
    expect(h.tools.size).toBe(0); expect(h.registeredAgents.size).toBe(0);
    expect(existsSync(join(f.directory, '.state'))).toBe(false); expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
  } finally { configRead.mockRestore(); schemas.mockRestore(); }
});

for (const key of ['projectRoots', 'projectRootsExclude'] as const)
test(`C1 unresolvable ${key} is a configuration warning, not an outside-folder info`, async () => {
  const f = home('v2fix-unresolvable'), original = realpathSync.native;
  const probe = spyOn(realpathSync, 'native').mockImplementation(() => { throw Object.assign(new Error('Owned EACCES fixture'), { code: 'EACCES' }); });
  try {
    const { h, state } = await start(f, f.directory, { [key]: [f.directory] });
    expect(state).toBeUndefined(); expect(h.tools.size).toBe(0);
    expect(h.rpcEvents[0]).toMatchObject({ selector: 'disabled:invalid_options', invalidOptions: [key] });
    expect(outageToast(h.rpcEvents[0]).variant).toBe('warning');
    expect(existsSync(join(f.directory, '.state'))).toBe(false);
  } finally { probe.mockRestore(); expect(realpathSync.native).toBe(original); }
});
test('C3 include and exclude validation joins the same sorted option-name carrier before config reads', async () => {
  const f = home('cutover-invalid-all'), resolve = spyOn(configModule, 'resolveConfig');
  try {
    const { h, state } = await start(f, f.directory, { projectRoots: null, projectRootsExclude: 'all',
      federationRoot: 'relative', stateManager: { system: 'invalid override' } });
    expect(state).toBeUndefined(); expect(resolve).not.toHaveBeenCalled(); expect(h.tools.size).toBe(0);
    expect(h.rpcEvents[0]).toMatchObject({ selector: 'disabled:invalid_options',
      invalidOptions: ['federationRoot', 'projectRoots', 'projectRootsExclude', 'stateManager'] });
    expect(outageToast(h.rpcEvents[0]).message).toContain('(federationRoot, projectRoots, projectRootsExclude, stateManager)');
    expect(existsSync(join(f.directory, '.state'))).toBe(false);
  } finally { resolve.mockRestore(); }
});

for (const name of ['test-home', 'oc-home', 'home']) test(`C3 parent coverage excludes ${name} before config or storage`, async () => {
  const f = home('cutover-excluded-home'), directory = join(f.root, name);
  mkdirSync(join(directory, '.state'), { recursive: true });
  const planted = new Database(join(directory, '.state/sams.db')); planted.exec('PRAGMA user_version=7'); planted.close();
  const before = tree(directory), resolve = spyOn(configModule, 'resolveConfig');
  try {
    const { h, state } = await start(f, directory, cutoverOptions(f.root));
    expect(resolve).not.toHaveBeenCalled(); expect(state).toBeUndefined(); expect(tree(directory)).toEqual(before);
    expect(h.tools.size).toBe(0); expect(h.hooks.size).toBe(0); expect(h.registeredAgents.size).toBe(0); expect(h.registeredSkills.size).toBe(0);
    expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
    expect(outageToast(h.rpcEvents[0]).title).toBe('SAMS: off for this folder');
    expect(existsSync(join(directory, '.gitignore'))).toBe(false);
  } finally { resolve.mockRestore(); }
});

for (const path of ['new-sibling-project', '_agent-worktrees/repo/task/worktree'])
test(`C3 parent coverage activates ${path} with the separately pinned federation`, async () => {
  const f = home('cutover-parent-project'), directory = join(f.root, path); mkdirSync(directory, { recursive: true });
  const { h, state } = await start(f, directory, cutoverOptions(f.root));
  expect(state?.db).toBeDefined(); expect(h.tools.size).toBe(20); /* CP-stm-128 adds sams_links; CP-stm-097 B sams_model_setup; release item M sams_adopt */
  expect(h.registeredAgents.has('state-manager')).toBe(true); expect(h.registeredSkills.size).toBe(6);
  expect(state!.federationDb?.filename).toBe(join(f.root, '.sams/federation.db')); expect(h.rpcEvents).toEqual([]);
});

test('C3 exclusion wins over explicit inclusion, folds case, and matches whole realpath segments', () => {
  const f = home('cutover-exclusion-policy'), excluded = join(f.root, 'FutureHome');
  const policy = projectRootsPolicy({ projectRoots: [f.root, excluded], projectRootsExclude: [excluded] });
  expect(policy.invalid).toBe(false); expect(policy.invalidOptions).toEqual([]);
  expect(policy.allows(excluded)).toBe(false); expect(policy.allows(join(excluded, 'child/.state/sams.db'))).toBe(false);
  expect(policy.allows(excluded + '2')).toBe(true); expect(policy.allows(f.directory)).toBe(true);
  if (process.platform === 'win32') expect(policy.allows(join(excluded.toUpperCase(), 'child'))).toBe(false);
  // Release item M (K-03): opt-in, so exclusions alone admit nothing.
  const alone = projectRootsPolicy({ projectRootsExclude: [excluded] });
  expect(alone.contained).toBe(true); expect(alone.allows(excluded)).toBe(false); expect(alone.allows(f.directory)).toBe(false);
  expect(projectRootsPolicy({ projectRoots: [], projectRootsExclude: [] }).allows(f.directory)).toBe(false);
  expect(projectRootsPolicy({ projectRoots: [f.root], projectRootsExclude: [] }).allows(f.directory)).toBe(true);
});
test('C3 absent and empty-include decisions (off everywhere) need no target realpath probe', () => {
  const probe = spyOn(realpathSync, 'native').mockImplementation(() => { throw new Error('No target probe needed'); });
  try {
    // Release item M (K-03): no projectRoots means off everywhere, decided without probing the target.
    expect(projectRootsPolicy().allows('unprobed')).toBe(false);
    expect(projectRootsPolicy({ projectRootsExclude: [] }).allows('unprobed')).toBe(false);
    expect(projectRootsPolicy({ projectRoots: [] }).allows('unprobed')).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  } finally { probe.mockRestore(); }
});

test('C3 a Location junction into an excluded home is off before project initialization', async () => {
  const f = home('cutover-excluded-location'), target = join(f.root, 'oc-home/project'), alias = join(f.root, 'allowed-looking-alias');
  mkdirSync(target, { recursive: true }); symlinkSync(target, alias, 'junction'); const before = tree(target);
  const { h, state } = await start(f, alias, cutoverOptions(f.root));
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0); expect(tree(target)).toEqual(before);
  expect(h.rpcEvents[0].selector).toBe('disabled:outside_project_roots');
  expect(existsSync(join(target, '.state'))).toBe(false); expect(existsSync(join(target, '.gitignore'))).toBe(false);
});

for (const includes of [true, false]) test(`C3 project storage cannot junction into an excluded home; includes=${includes}`, async () => {
  const f = home('cutover-excluded-storage'), target = join(f.root, 'test-home/storage'); mkdirSync(target, { recursive: true });
  const planted = new Database(join(target, 'sams.db')); planted.exec('PRAGMA user_version=7'); planted.close();
  symlinkSync(target, join(f.directory, '.state'), 'junction'); const before = tree(target);
  const options: Record<string, unknown> = cutoverOptions(f.root); if (!includes) delete options.projectRoots;
  const { h, state } = await start(f, f.directory, options);
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0); expect(tree(target)).toEqual(before);
  expect(h.rpcEvents[0].selector).toBe('disabled:outside_project_roots');
  expect(existsSync(join(f.directory, '.gitignore'))).toBe(false);
});
test('C1 all invalid companion names are signposted before an outside-folder decision or config read', async () => {
  const f = home('v2fix-options'), resolve = spyOn(configModule, 'resolveConfig');
  try {
    const { h } = await start(f, f.directory, { projectRoots: [], federationRoot: 'relative', stateManager: { system: 'invalid override' } });
    expect(resolve).not.toHaveBeenCalled(); expect(h.hooks.size).toBe(0);
    expect(h.rpcEvents[0]).toMatchObject({ selector: 'disabled:invalid_options', invalidOptions: ['federationRoot', 'stateManager'] });
    expect(outageToast(h.rpcEvents[0]).message).toContain('(federationRoot, stateManager)');
    expect(existsSync(join(f.directory, '.state'))).toBe(false);
  } finally { resolve.mockRestore(); }
});
for (const exists of [true, false]) test(`C3 explicit sibling federation is its own endpoint grant; root exists=${exists}`, async () => {
  const f = home('cutover-federation-sibling'), root = join(f.root, 'federation');
  if (exists) mkdirSync(root);
  const { h, state } = await start(f, f.directory, { projectRoots: [f.directory], federationRoot: root });
  expect(state?.db).toBeDefined(); expect(h.tools.size).toBe(20); /* CP-stm-128 adds sams_links; CP-stm-097 B sams_model_setup; release item M sams_adopt */
  expect(state!.resolvedConfig.federation_root).toBe(root);
  if (exists) {
    expect(state!.federationDb?.filename).toBe(join(root, '.sams', 'federation.db'));
    expect(state!.federationDb!.query('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 0 });
  } else {
    expect(state!.federationDb).toBeNull(); expect(existsSync(root)).toBe(false);
  }
  expect(h.rpcEvents.some(event => event.selector === 'disabled:invalid_options')).toBe(false);
});

test('C3 a project .state junction into the explicitly granted federation folder still refuses before project writes', async () => {
  const f = home('cutover-federation-junction'), fed = openFederation(f.root); fed.close();
  const storage = join(f.root, '.sams');
  symlinkSync(storage, join(f.directory, '.state'), 'junction');
  const before = tree(storage), { h, state } = await start(f, f.directory,
    { projectRoots: [f.directory], federationRoot: f.root });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0);
  expect(h.rpcEvents[0].selector).toBe('disabled:outside_project_roots');
  expect(existsSync(join(f.directory, '.gitignore'))).toBe(false); expect(tree(storage)).toEqual(before);
});

test('C3 the registry project remains subject to project roots even when the federation endpoint is granted', async () => {
  const f = home('cutover-registry-roots'), registry = join(f.root, '_dev-registry'); mkdirSync(registry);
  // Release item L (K-06): the registry pseudo-project exists only where the home enables it, as DTD's does.
  json(f.global, { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, file_include_patterns: ['**/__none__'], dev_registry: true });
  const before = tree(registry), { h, state } = await start(f, f.directory,
    { projectRoots: [f.directory], federationRoot: f.root });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0);
  expect(h.rpcEvents[0].selector).toBe('disabled:outside_project_roots');
  expect(tree(registry)).toEqual(before); expect(existsSync(join(f.directory, '.state'))).toBe(false);
});

test('C3 explicit sibling federation still requires the known schema before a writable project open', async () => {
  const f = home('cutover-federation-schema'), fed = openFederation(f.root);
  fed.query('INSERT INTO schema_migrations(version,name) VALUES(23,?)').run('future-federation'); fed.close();
  const path = join(f.root, '.sams/federation.db'), before = readFileSync(path), { h, state } = await start(f, f.directory,
    { projectRoots: [f.directory], federationRoot: f.root });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0);
  expect(h.rpcEvents[0].selector).toBe('disabled:newer_database');
  // Read-only SQLite may create empty WAL/SHM coordination files; the stored database must stay exact.
  expect(readFileSync(path)).toEqual(before); expect(existsSync(join(f.directory, '.state'))).toBe(false);
  expect(!existsSync(path + '-wal') || statSync(path + '-wal').size === 0).toBe(true);
});

for (const excluded of [false, true]) test(`packet c caller-bound remote reads and writes cannot escape, including cached targets; excluded=${excluded}`, async () => {
  const f = home('packet-c-remote'), foreign = federationFixture(), outside = foreign.project('outside', OTHER, { stamped: false });
  const id = seed(outside.db, 1, { entry_id: `${OTHER}:1`, title: 'ROOTCBOUNDARY', content: 'ROOTCBOUNDARY evidence' });
  writeFileSync(join(outside.path, 'remote.md'), '# ROOTCBOUNDARY\n\nOwned searchable evidence');
  processFile(outside.db, outside.path, 'remote.md', {}, {}, [], null);
  const reference = sharedTools(outside.db, { projectPath: outside.path });
  for (const name of ['sams_search', 'file_search'] as const) {
    const result = JSON.parse(await reference[name].execute({ query: 'ROOTCBOUNDARY' }, sharedContext));
    expect(result.results).toHaveLength(1); // a denied zero is not an unindexed-corpus zero
  }
  // Release item D: stamped as a SAMS-made database is (the fixture's applySchema adds none). The migration gate refuses
  // a write target with tables but no stamps; this test's subject is the project-roots boundary.
  for (const m of getMigrationManifest()) outside.db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  outside.db.close(); foreign.close();
  const ledger = openFederation(f.root); registerProject(ledger, OTHER, outside.path, 'outside'); ledger.close();
  const { h, state } = await start(f, f.directory, { projectRoots: [f.directory, ...(excluded ? [foreign.root] : [])],
    ...(excluded ? { projectRootsExclude: [outside.path] } : {}), federationRoot: f.root });
  const before = tree(outside.path);
  const fetched = await invoke(h, 'sams_get_state', { entry_ids: [id] });
  expect(typeof fetched.entries[0]?.error).toBe('string'); expect(fetched.entries[0].error).toContain('projectRoots');
  expect((await invoke(h, 'sams_search', { query: 'ROOTCBOUNDARY', cross_project: true })).results).toEqual([]);
  expect((await invoke(h, 'file_search', { query: 'ROOTCBOUNDARY', cross_project: true })).results).toEqual([]);
  expect((await invoke(h, 'sams_status', { projects: ['outside'] })).projects[0].error).toContain('projectRoots');
  await expect(invoke(h, 'sams_sql', { query: 'SELECT COUNT(*) AS n FROM state_entries', project: 'outside' })).rejects.toThrow('projectRoots');
  expect(() => rateRetrieval(state!.db!, { entry_id: id, useful_score: 0.8, retrieval_mode: 'direct_get' }, null, state!.federationDb!)).toThrow('not a uniquely active state entry');
  logMode3Retrievals(state!.db!, [{ entry_id: id, content: 'remote' }], 'packet-c-session', state!.federationDb);
  expect(tree(outside.path)).toEqual(before);
  const broad = new Database(':memory:'); cleanups.push(() => broad.close());
  bindDatabaseAdmission(broad, projectRootsPolicy({ projectRoots: [foreign.root] }).admit);
  expect(() => openTargetDb(outside.dbPath, broad)).not.toThrow();
  const cachedBefore = tree(outside.path);
  expect(() => openTargetDb(outside.dbPath, state!.federationDb)).toThrow('projectRoots');
  expect(tree(outside.path)).toEqual(cachedBefore);
});
