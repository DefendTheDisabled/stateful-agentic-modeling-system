/**
 * SAMS code release, item M: first run and activation (design review K-11, K-03, K-04, K-10).
 *
 * K-11  a fresh project reaches adoption through sams_adopt, and its first entry is selected at the next start.
 * K-03  opt-in under projectRoots (the "without projectRoots" cases live in packet-c.test.ts); never a home folder
 *       or a filesystem root; the ignore rule lives in .state/.gitignore; an empty include list turns file indexing off.
 * K-04  maintenance leaves entry/file inference to a bound drain coordinator.
 * K-10  no stimulus is built per request while semantic activation is off; turns are built from the end; hashes lazily.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import type { SessionPrompt } from '@sams/opencode-v2';
import { setup } from '../../../src/host/v2/server.js';
import * as configModule from '../../../src/plugin/config.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import * as projectRoots from '../../../src/host/v2/project-roots.js';
import { projectRootsPolicy } from '../../../src/host/v2/project-roots.js';
import { outageToast } from '../../../src/host/v2/rpc.js';
import * as constants from '../../../src/constants.js';
import { closeCachedTargetDbs, resolveRegisteredReadProject } from '../../../src/core/federation.js';
import { executeFileSearchAsync } from '../../../src/files/search.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import { resetEmbeddingHealthForTests } from '../../../src/core/embedding-health.js';
import { readFileSourceReceipt } from '../../../src/files/source-state.js';
import * as scope from '../../../src/files/scope.js';
import { runProgrammaticMaintenance } from '../../../src/lifecycle/maintenance.js';
import { bindEmbeddingRecovery, emptyEmbeddingWork } from '../../../src/lifecycle/embedding-recovery.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import * as antiFeedback from '../../../src/injection/anti-feedback.js';
import { computeChangeList } from '../../../src/activation/change-monitor.js';
import { ACTIVATION_KEYWORD_WINDOW } from '../../../src/constants.js';
import { isAuthoredUserMessage } from '../../../src/session/notice-marker.js';
import { stripSAMSMarkers } from '../../../src/activation/stimulus.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { ProvenanceMockEmbeddingProvider } from '../../fixtures/cp106-writer-fixture.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { startWorld } from './p3-start-fixtures.js';

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeCachedTargetDbs(); setRemoteDatabaseAdmission(); resetEmbeddingHealthForTests();
});
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
/** A contained home whose XDG sams.json carries `homeConfig` over the defaults. */
function home(label: string, homeConfig: Record<string, unknown> = { file_include_patterns: ['**/__none__'] }) {
  const f = fixture(label), xdg = join(f.root, 'config');
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  const environment = { ...f.environment, XDG_CONFIG_HOME: xdg, SAMS_WORKSPACE_ROOT: f.root };
  const global = join(xdg, 'opencode/sams.json');
  json(global, { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, ...homeConfig });
  json(join(f.config, 'sams.json'), { backup_enabled: false });
  return { ...f, environment, global };
}
async function start(f: ReturnType<typeof home>, directory: string, options: object) {
  const h = fakeHost(directory); h.options = options as Record<string, unknown>;
  h.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }];
  let state: SAMSPluginState | undefined;
  const cleanup = await setup(h, { environment: f.environment, embeddingProvider: null, observe(_a, value) { state = value; } });
  cleanups.push(cleanup);
  return { h, state, cleanup };
}
const managerCall = (sessionID = 'ses_manager'): any => ({ id: `call-${sessionID}`, sessionID, messageID: `msg-${sessionID}`,
  agent: 'state-manager', signal: new AbortController().signal, progress: async () => {} });
async function invoke(h: ReturnType<typeof fakeHost>, name: string, args: object, call = managerCall()) {
  const result: any = await h.tools.get(name)!.execute(args, call);
  return result.content[0].text as string;
}
async function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return check();
}
async function admit(h: ReturnType<typeof fakeHost>, sessionID: string, text = 'Begin the work on this project') {
  h.sessions.set(sessionID, { id: sessionID, agent: 'ordinary-agent' });
  const prompt: SessionPrompt = { sessionID, messageID: `msg_${sessionID}`, delivery: 'steer', prompt: { text }, notices: [] };
  await h.dispatch('prompt', prompt); h.queuePrompt(prompt); h.promotePrompt(prompt.messageID);
  return prompt;
}
const status = (state: SAMSPluginState) => state.db!.query<{ value: string }, []>(
  "SELECT value FROM project_meta WHERE key='migration_status'").get()?.value;

// ─── K-11 ───────────────────────────────────────────────────

test('M K-11: a fresh project adopts through sams_adopt and the next session start selects its first entry', async () => {
  const f = home('m-k11-fresh');
  // AGENTS.md alone does not adopt or create markdown state.
  writeFileSync(join(f.directory, 'AGENTS.md'), '# Existing project instructions\n');
  const { h, state } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(status(state!)).toBe('not_started');
  const first = await admit(h, 'ses_first');
  // Before adoption, a start carries no project state.
  expect(first.notices.map(notice => notice.text).join('\n')).not.toContain('Release M first entry');

  const adopted = JSON.parse(await invoke(h, 'sams_adopt', { classification: 'fresh-no-legacy', reason: 'user confirmed a new project' }));
  expect(adopted).toMatchObject({ adopted: true, previous_status: 'not_started' });
  expect(adopted.write_audit_id).toMatch(/^wlog:\d+$/);
  expect(status(state!)).toBe('adopted');
  for (const file of ['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md']) {
    expect(existsSync(join(f.directory, file))).toBe(false);
  }
  const audit = state!.db!.query<{ tool_name: string; target_table: string; reason: string; actor_id: string; session_id: string }, []>(
    "SELECT tool_name,target_table,reason,actor_id,session_id FROM tool_write_log WHERE tool_name='sams_adopt'").all();
  expect(audit).toEqual([{ tool_name: 'sams_adopt', target_table: 'project_meta', reason: 'user confirmed a new project',
    actor_id: 'state-manager', session_id: 'ses_manager' }]);

  const written = await invoke(h, 'sams_write', { type: 'decision', title: 'Release M first entry',
    content: 'Release M first entry: this project keeps its working notes in SAMS from the first session.', injection_priority: 'ALWAYS_LOADED' });
  expect(written).toContain('CREATE');

  const next = await admit(h, 'ses_next');
  expect(next.notices).toHaveLength(1);
  expect(next.notices[0].text).toContain('Release M first entry');

  // A second call reports, and changes nothing.
  expect(JSON.parse(await invoke(h, 'sams_adopt', { classification: 'fresh-no-legacy' }))).toEqual({ adopted: true, already: true });
  expect(state!.db!.query("SELECT COUNT(*) AS n FROM tool_write_log WHERE tool_name='sams_adopt'").get()).toEqual({ n: 1 });
});

for (const [label, prepare, refused] of [
  ['legacy state files', (f: ReturnType<typeof home>) => writeFileSync(join(f.directory, 'project-state.md'), '# earlier state'), 'legacy_state_files'],
  ['an existing entry', null, 'entries_exist'],
  ['an in-progress migration', null, 'lifecycle_not_fresh'],
  ['only a migration manifest', null, 'migration_manifest_present'],
] as const) test(`M K-11: sams_adopt refuses, changing nothing, with ${label}`, async () => {
  const f = home(`m-k11-refuse-${refused}`);
  if (prepare) prepare(f);
  const { h, state } = await start(f, f.directory, { projectRoots: [f.root] });
  if (refused === 'entries_exist') state!.db!.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,content_hash)
    VALUES ('m:1','observation','imported','imported earlier content','agent',?)`).run(computeContentHash('imported earlier content'));
  if (refused === 'lifecycle_not_fresh') state!.db!.query("UPDATE project_meta SET value='in_progress' WHERE key='migration_status'").run();
  if (refused === 'migration_manifest_present') state!.db!.query(
    "INSERT OR REPLACE INTO project_meta(key,value) VALUES ('migration_manifest','{\"sources\":[]}')").run();
  const before = status(state!);
  const result = JSON.parse(await invoke(h, 'sams_adopt', { classification: 'fresh-no-legacy' }));
  expect(result).toMatchObject({ adopted: false, refused });
  expect(status(state!)).toBe(before);
  expect(state!.db!.query("SELECT COUNT(*) AS n FROM tool_write_log WHERE tool_name='sams_adopt'").get()).toEqual({ n: 0 });
});

test('M K-11: a failure after the lifecycle change rolls the whole adoption back', async () => {
  const f = home('m-k11-audit-fails'), { h, state } = await start(f, f.directory, { projectRoots: [f.root] });
  state!.db!.exec(`CREATE TRIGGER m_fail_audit BEFORE INSERT ON tool_write_log WHEN NEW.tool_name = 'sams_adopt'
    BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;`);
  const text = await invoke(h, 'sams_adopt', { classification: 'fresh-no-legacy' }).catch((error: unknown) => String(error));
  expect(text).toContain('injected audit failure');
  expect(status(state!)).toBe('not_started');
  expect(state!.db!.query("SELECT COUNT(*) AS n FROM tool_write_log WHERE tool_name='sams_adopt'").get()).toEqual({ n: 0 });
  expect(state!.db!.inTransaction).toBe(false);
});

test('M K-11: the adopting session keeps its not-started instructions; a new session gets the normal ones', async () => {
  const f = home('m-k11-same-session'), { h, state } = await start(f, f.directory, { projectRoots: [f.root] });
  const instructions = (sessionID: string) => state!.systemInstructionHandler!.getStableInstructions('ordinary-agent', false, sessionID)!;
  expect(instructions('ses_first')).toContain('Adoption has not started');
  const adopted = JSON.parse(await invoke(h, 'sams_adopt', { classification: 'fresh-no-legacy', reason: 'user chose an empty start' }));
  expect(adopted.note).toContain('still describe the project as not started');
  expect(instructions('ses_first')).toContain('Adoption has not started');
  expect(instructions('ses_after')).not.toContain('Adoption has not started');
  expect(instructions('ses_after')).not.toContain('Normal SAMS state instructions and payloads are withheld');
});

test('M K-11: sams_adopt is a state-manager tool, hidden from other agents like the other write tools', async () => {
  const f = home('m-k11-hidden'), { h } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(h.tools.has('sams_adopt')).toBe(true);
  const { SAMS_WRITE_TOOLS } = await import('../../../src/constants.js');
  expect(SAMS_WRITE_TOOLS).toContain('sams_adopt');
});

test('M K-11: not-started guidance tells the agent the one-step fresh route and keeps the migration route', async () => {
  const f = home('m-k11-guidance'), { state } = await start(f, f.directory, { projectRoots: [f.root] });
  const text = state!.systemInstructionHandler!.getStableInstructions('ordinary-agent', false, 'ses_guidance')!;
  expect(text).toContain('`sams_adopt`');
  expect(text).toContain('`fresh-no-legacy`');
  expect(text).toContain('`/state-migration`');
});

// ─── K-03 ───────────────────────────────────────────────────

test('M K-03 (b): the home folder is never a project, even as a named root, but a project inside it is', async () => {
  const f = home('m-k03-home'); // the fixture's HOME is f.root
  const resolve = spyOn(configModule, 'resolveConfig');
  try {
    const refused = await start(f, f.root, { projectRoots: [f.root] });
    expect(resolve).not.toHaveBeenCalled(); expect(refused.state).toBeUndefined(); expect(refused.h.tools.size).toBe(0);
    expect(existsSync(join(f.root, '.state'))).toBe(false); expect(existsSync(join(f.root, '.gitignore'))).toBe(false);
    expect(refused.h.rpcEvents.map(event => event.selector)).toEqual(['disabled:unsafe_project_location']);
    expect(outageToast(refused.h.rpcEvents[0]).message).toContain('home folder');
  } finally { resolve.mockRestore(); }
  const inside = await start(f, f.directory, { projectRoots: [f.root] });
  expect(inside.state?.db).toBeDefined(); expect(inside.h.rpcEvents).toEqual([]);
});

test('M K-03 (b): filesystem roots and homes are unsafe locations; their children are not', () => {
  const f = fixture('m-k03-roots');
  expect(projectRoots.isUnsafeProjectLocation(parse(f.root).root, [])).toBe(true);
  expect(projectRoots.isUnsafeProjectLocation(f.root, [f.root])).toBe(true);
  if (process.platform === 'win32') expect(projectRoots.isUnsafeProjectLocation(f.root.toUpperCase(), [f.root])).toBe(true);
  expect(projectRoots.isUnsafeProjectLocation(f.directory, [f.root])).toBe(false);
  expect(projectRoots.isUnsafeProjectLocation(join(f.directory, 'not-yet/created'), [f.root])).toBe(false);
  expect(projectRoots.isUnsafeProjectLocation(f.directory, ['', 'relative'])).toBe(false);
});

test('M K-03 (b): every home the process can see is protected, not only HOME', async () => {
  const f = home('m-k03-userprofile');
  const [h1, h2, h3] = ['h1', 'h2', 'h3'].map(name => join(f.root, name));
  const drive = parse(h3).root.replace(/[\\/]$/, ''), rest = h3.slice(drive.length);
  const homes = projectRoots.accountHomes({ HOME: h1, USERPROFILE: h2, HOMEDRIVE: drive, HOMEPATH: rest } as NodeJS.ProcessEnv);
  expect(homes).toContain(h1); expect(homes).toContain(h2);
  // HOMEDRIVE + HOMEPATH is a Windows pair (on POSIX the drive part is empty, so the pair is ignored).
  if (process.platform === 'win32') expect(homes).toContain(drive + rest);
  // A service whose HOME points elsewhere still refuses the profile folder named by USERPROFILE.
  const g = { ...f, environment: { ...f.environment, HOME: join(f.root, 'other-home'), USERPROFILE: f.root } };
  const refused = await start(g, f.root, { projectRoots: [f.root] });
  expect(refused.state).toBeUndefined();
  expect(refused.h.rpcEvents.map(event => event.selector)).toEqual(['disabled:unsafe_project_location']);
  expect(existsSync(join(f.root, '.state'))).toBe(false);
});

test('M K-03 (b): a registered federation peer in a home folder is refused; a peer under the same root is not', async () => {
  const f = home('m-k03-peer'), { state } = await start(f, f.directory, { projectRoots: [f.root], federationRoot: f.root });
  const fed = state!.federationDb!;
  expect(fed).toBeTruthy();
  fed.query('INSERT INTO projects(id, name, path) VALUES (?, ?, ?)').run('m-home-peer', 'home-peer', f.root);
  fed.query('INSERT INTO projects(id, name, path) VALUES (?, ?, ?)').run('m-near-peer', 'near-peer', join(f.root, 'near'));
  // The fixture's HOME is f.root: its .state/sams.db lies inside the named root but belongs to the home folder.
  expect(() => resolveRegisteredReadProject(fed, 'home-peer')).toThrow('home folder or at the top of a drive');
  // Control: admitted by root and location, then refused only because no database exists there.
  expect(() => resolveRegisteredReadProject(fed, 'near-peer')).toThrow('Project database not found');
});

test('M K-03 (b): a project whose .state is a junction into a home folder\'s .state is refused before SAMS writes', async () => {
  const f = home('m-k03-state-junction'); // the fixture's HOME is f.root
  const homeState = join(f.root, '.state'); mkdirSync(homeState);
  writeFileSync(join(homeState, 'keep.txt'), 'home state sentinel');
  symlinkSync(homeState, join(f.directory, '.state'), 'junction');
  const { h, state } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(state).toBeUndefined(); expect(h.tools.size).toBe(0);
  expect(h.rpcEvents.map(event => event.selector)).toEqual(['disabled:unsafe_project_location']);
  expect(readdirSync(homeState)).toEqual(['keep.txt']);
});

test('M K-03: off in a folder, SAMS offers no tool or hook there and logs one service-log line per folder; inside a root it works', async () => {
  // Dynamic import: the module is new in item M, and this file must still load on the base for the comparison run.
  const { SAMS_OFF_LOG, samsOffLogSettled } = await import('../../../src/host/v2/service-log.js');
  // Each fixture gets its own XDG data folder; the expected log file is written out by hand from Core's rule
  // (<XDG_DATA_HOME>/opencode/log, opencode.log off the local channel; the fake host's channel is 'test').
  const withData = (fixture: ReturnType<typeof home>) => ({ ...fixture, environment: { ...fixture.environment, XDG_DATA_HOME: join(fixture.root, 'xdg-data') } });
  const logOf = (fixture: ReturnType<typeof home>) => join(fixture.root, 'xdg-data', 'opencode', 'log', 'opencode.log');
  const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line.includes('run=sams')) : [];
  const f = withData(home('m-k03-off-log')), outside = join(f.root, 'outside-project'); mkdirSync(outside);
  for (let round = 0; round < 2; round++) {
    const off = await start(f, outside, { projectRoots: [f.directory] });
    // Tools and hooks are registered per Location; a refused Location registers none, so no SAMS tool can be called there.
    expect(off.state).toBeUndefined(); expect(off.h.tools.size).toBe(0); expect(off.h.hooks.size).toBe(0);
    await off.cleanup();
  }
  await samsOffLogSettled();
  const lines = read(logOf(f));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(JSON.stringify(SAMS_OFF_LOG.outside(outside)));
  expect(lines[0]).toMatch(/^timestamp=\S+ level=INFO run=sams service=sams message="SAMS is off in /);
  // Confusable negative: a folder inside the root activates, offers SAMS's tools and logs nothing.
  const inside = await start(f, f.directory, { projectRoots: [f.directory] });
  expect(inside.state?.db).toBeDefined(); expect(inside.h.tools.has('sams_search')).toBe(true);
  await samsOffLogSettled();
  expect(read(logOf(f))).toHaveLength(1);
  // The other reasons are named plainly, each for what the user has to change.
  const cases: Array<[string, (g: ReturnType<typeof withData>) => Promise<unknown>, (g: ReturnType<typeof withData>) => string]> = [
    ['unset', g => start(g, g.directory, {}), g => SAMS_OFF_LOG.unset(g.directory)],
    ['excluded', g => start(g, g.directory, { projectRoots: [g.root], projectRootsExclude: [g.directory] }), g => SAMS_OFF_LOG.excluded(g.directory)],
    ['home', g => start(g, g.root, { projectRoots: [g.root] }), g => SAMS_OFF_LOG.unsafe(g.root)],
  ];
  for (const [label, run, expected] of cases) {
    const g = withData(home(`m-k03-off-log-${label}`));
    await run(g); await samsOffLogSettled();
    expect({ label, lines: read(logOf(g)).map(line => line.includes(JSON.stringify(expected(g)))) }).toEqual({ label, lines: [true] });
  }
});

test('M K-03: the service-log line goes to the file Core logs to, by the rule Core uses, not by HOME', async () => {
  const { coreLogDirectory, serviceLogFile } = await import('../../../src/host/v2/service-log.js');
  const root = join(tmpdir(), 'sams-m-core-log');
  // Without XDG_DATA_HOME, Core uses the OS home (os.homedir()), which on Windows need not be HOME.
  const env = { HOME: join(root, 'home-variable'), USERPROFILE: join(root, 'profile-variable') };
  expect(coreLogDirectory(env)).toBe(join(homedir(), '.local', 'share', 'opencode', 'log'));
  expect(coreLogDirectory(env).startsWith(env.HOME)).toBe(false);
  expect(coreLogDirectory({ ...env, XDG_DATA_HOME: join(root, 'data') })).toBe(join(root, 'data', 'opencode', 'log'));
  // Core's file name: opencode-local.log on the local channel, which is also Core's default; opencode.log otherwise.
  expect(serviceLogFile(join(root, 'log'), undefined)).toBe(join(root, 'log', 'opencode-local.log'));
  expect(serviceLogFile(join(root, 'log'), 'local')).toBe(join(root, 'log', 'opencode-local.log'));
  expect(serviceLogFile(join(root, 'log'), 'next')).toBe(join(root, 'log', 'opencode.log'));
});

test('M K-03: a service-log line that fails to write is tried again at the next activation, and a written one is not repeated', async () => {
  const { logSamsOffOnce, samsOffLogSettled } = await import('../../../src/host/v2/service-log.js');
  const f = fixture('m-k03-log-retry'), blocker = join(f.root, 'not-a-folder');
  writeFileSync(blocker, 'a file where the log folder would go');
  const key = `outside\0${f.directory}`, good = join(f.root, 'log', 'opencode.log');
  logSamsOffOnce(join(blocker, 'log', 'opencode.log'), key, 'first'); await samsOffLogSettled();
  logSamsOffOnce(good, key, 'second'); await samsOffLogSettled();
  logSamsOffOnce(good, key, 'third'); await samsOffLogSettled();
  expect(readFileSync(good, 'utf8').trim().split('\n').map(line => line.replace(/^.* message=/, ''))).toEqual(['"second"']);
});

test('M K-03 (a): SAMS leaves the project .gitignore alone and writes .state/.gitignore once', async () => {
  const f = home('m-k03-gitignore');
  writeFileSync(join(f.directory, '.gitignore'), 'node_modules/\n');
  const { cleanup } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(readFileSync(join(f.directory, '.gitignore'), 'utf8')).toBe('node_modules/\n');
  expect(readFileSync(join(f.directory, '.state/.gitignore'), 'utf8')).toBe(constants.STATE_DIR_GITIGNORE);
  await cleanup();
  writeFileSync(join(f.directory, '.state/.gitignore'), 'my own rule\n');
  await start(f, f.directory, { projectRoots: [f.root] });
  expect(readFileSync(join(f.directory, '.state/.gitignore'), 'utf8')).toBe('my own rule\n');

  const g = home('m-k03-no-gitignore');
  await start(g, g.directory, { projectRoots: [g.root] });
  expect(existsSync(join(g.directory, '.gitignore'))).toBe(false);
  expect(existsSync(join(g.directory, '.state/.gitignore'))).toBe(true);
});

test('M K-03 (c): an empty file_include_patterns turns file indexing off and empties an earlier index', async () => {
  const f = home('m-k03-files', { file_include_patterns: ['**/*.md'] });
  writeFileSync(join(f.directory, 'notes.md'), '# Notes\n\nA line about the release-m off switch.\n');
  const manifests = (state: SAMSPluginState) => state.db!.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_file_manifest').get()!.n;
  const on = await start(f, f.directory, { projectRoots: [f.root] });
  expect(await waitFor(() => manifests(on.state!) === 1 && readFileSourceReceipt(on.state!.db!)?.state === 'ready')).toBe(true);
  // Off is enforced when search reads, not only once cleanup has emptied the index.
  const meta = (key: string) => on.state!.db!.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value;
  const home_ = { project_id: meta('project_id')!, project_uuid: meta('project_uuid'), root: f.directory };
  const read = (include: string[]) => executeFileSearchAsync(on.state!.db!, { query: 'off switch' } as any, null, home_, null,
    { ...on.state!.resolvedConfig, file_include_patterns: include });
  expect((await read(['**/*.md'])).results.length).toBeGreaterThan(0);
  expect((await read([])).results).toEqual([]);
  await on.cleanup();

  json(f.global, { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, file_include_patterns: [] });
  const off = await start(f, f.directory, { projectRoots: [f.root] });
  expect(off.state!.resolvedConfig.file_include_patterns).toEqual([]);
  expect(await waitFor(() => readFileSourceReceipt(off.state!.db!)?.state === 'ready' && manifests(off.state!) === 0)).toBe(true);
  expect(off.state!.fileWatcher ?? null).toBeNull();
  const searched = JSON.parse(await invoke(off.h, 'file_search', { query: 'off switch' }));
  expect(searched.file_indexing).toBe(scope.FILE_INDEXING_OFF_NOTE);
  await off.cleanup();

  // Turning it back on indexes the untouched file again.
  expect(readFileSync(join(f.directory, 'notes.md'), 'utf8')).toContain('release-m off switch');
  json(f.global, { ...CONFIG_DEFAULTS, federation_root: false, backup_enabled: false, file_include_patterns: ['**/*.md'] });
  const again = await start(f, f.directory, { projectRoots: [f.root] });
  expect(await waitFor(() => manifests(again.state!) === 1 && readFileSourceReceipt(again.state!.db!)?.state === 'ready')).toBe(true);
});

test('M K-03 (c): an empty include list selects no file, whatever file_index_code_extensions says', () => {
  const off = new scope.FileScope({ file_include_patterns: [], file_index_code_extensions: ['.ts'] });
  expect(off.classify('src/a.ts')).toMatchObject({ selected: false, reason: 'format' });
  expect(off.classify('notes.md')).toMatchObject({ selected: false, reason: 'format' });
  expect(scope.fileIndexingOff(off.config)).toBe(true);
  // Control: with an include list, code extensions still add code files.
  const on = new scope.FileScope({ file_include_patterns: ['**/*.md'], file_index_code_extensions: ['.ts'] });
  expect(on.classify('src/a.ts')).toMatchObject({ selected: true });
  expect(scope.fileIndexingOff(on.config)).toBe(false);
});

test('M K-03 (c): in a cross-project file search, a project with indexing off is reported off and its peers still answer', async () => {
  const f = home('m-k03-mixed', { file_include_patterns: ['**/*.md'] }), peerDir = join(f.root, 'peer');
  mkdirSync(peerDir);
  writeFileSync(join(f.directory, 'local-notes.md'), '# Local\n\nThe mixed scope marker lives here.\n');
  writeFileSync(join(peerDir, 'peer-notes.md'), '# Peer\n\nThe mixed scope marker lives here too.\n');
  const options = { projectRoots: [f.root], federationRoot: f.root };
  const indexed = (state: SAMSPluginState) => waitFor(() => readFileSourceReceipt(state.db!)?.state === 'ready'
    && state.db!.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_file_manifest').get()!.n === 1);
  const peer = await start(f, peerDir, options);
  expect(await indexed(peer.state!)).toBe(true);
  await peer.cleanup();
  const local = await start(f, f.directory, options);
  expect(await indexed(local.state!)).toBe(true);
  const db = local.state!.db!, meta = (key: string) => db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value;
  const search = (include: string[]) => executeFileSearchAsync(db, { query: 'mixed scope marker', cross_project: true } as any, null,
    { project_id: meta('project_id')!, project_uuid: meta('project_uuid'), root: f.directory }, local.state!.federationDb,
    { ...local.state!.resolvedConfig, file_include_patterns: include });
  const on = await search(['**/*.md']);
  expect(new Set(on.results.map(row => row.file_path))).toEqual(new Set(['local-notes.md', 'peer-notes.md']));
  const off = await search([]);
  expect(off.results.map(row => row.file_path)).toEqual(['peer-notes.md']);
  expect(off.sources!.not_searched).toContainEqual(expect.objectContaining({ project_id: meta('project_uuid') ?? meta('project_id'), reason: 'file_indexing_off' }));
  expect(off.sources!.searched.map(source => source.project_id)).not.toContain(meta('project_uuid') ?? meta('project_id'));
});

test('M K-03 (c): a project cannot turn indexing back on with code extensions when the home turns it off', async () => {
  const f = home('m-k03-code-ext', { file_include_patterns: [] });
  json(join(f.directory, 'sams.json'), { federation_root: false, file_index_code_extensions: ['.ts'] });
  writeFileSync(join(f.directory, 'tool.ts'), 'export const offSwitch = true;\n');
  const { state } = await start(f, f.directory, { projectRoots: [f.root] });
  expect(state!.resolvedConfig.file_index_code_extensions).toEqual(['.ts']);
  expect(await waitFor(() => readFileSourceReceipt(state!.db!)?.state === 'ready')).toBe(true);
  expect(state!.db!.query('SELECT COUNT(*) AS n FROM project_file_manifest').get()).toEqual({ n: 0 });
  expect(state!.fileWatcher ?? null).toBeNull();
});

/**
 * The DTD daily-config checks read a real service config, so they run only when SAMS_TEST_DTD_SERVICE_CONFIG names it
 * (DTD: C:/ai-work/DTD/home/service-config/a/service.jsonc). There is no default path: a public clone never reads a
 * production home. Unset, the two checks skip and say so; set to a missing file, they fail.
 */
const DTD_CONFIG = process.env.SAMS_TEST_DTD_SERVICE_CONFIG;
if (!DTD_CONFIG) console.warn('[SAMS internal-only] tests/host/v2/release-m.test.ts: DTD daily-config checks skipped: SAMS_TEST_DTD_SERVICE_CONFIG is not set');

/** The DTD daily home's SAMS plugin options and its projects (folders holding .state/sams.db), read-only. */
function dtdShape() {
  const configPath = DTD_CONFIG!;
  if (!existsSync(configPath)) throw new Error(`SAMS_TEST_DTD_SERVICE_CONFIG names ${configPath}, which does not exist`);
  const parsed = (Bun as unknown as { JSONC: { parse(text: string): any } }).JSONC.parse(readFileSync(configPath, 'utf8'));
  const options = parsed.plugins.find((plugin: { package?: string }) => /[\\/]plugins[\\/]sams[\\/]/.test(String(plugin.package))).options;
  const root: string = options.projectRoots[0];
  const projects = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()
    && existsSync(join(root, entry.name, '.state', 'sams.db'))).map(entry => join(root, entry.name));
  return { options, root, projects: [...projects, join(root, '_agent-worktrees/state-model/sams/some-task/worktree')] };
}

// Passes on the pre-item-M base too: the same decisions as before.
test.skipIf(!DTD_CONFIG)('M K-03: the DTD daily config shape (read-only) admits every DTD project and excludes its homes, as before', () => {
  const shape = dtdShape();
  const policy = projectRootsPolicy(shape.options);
  expect(policy.invalid).toBe(false);
  expect(shape.projects.length).toBeGreaterThan(5);
  for (const project of shape.projects) expect({ project, admitted: policy.allows(project) }).toEqual({ project, admitted: true });
  for (const excluded of shape.options.projectRootsExclude as string[]) {
    expect({ excluded, admitted: policy.allows(join(excluded, 'project')) }).toEqual({ excluded, admitted: false });
  }
  expect(policy.allows(join(parse(shape.root).root, 'elsewhere'))).toBe(false);
});

// Portable: the same option shape (one broad root, its homes excluded, an explicit federation root) on synthetic folders,
// through real activation. The two tests above are the internal comparison with the actual daily config.
test('M K-03: a DTD-shaped configuration activates its projects and refuses its excluded homes (portable)', async () => {
  const f = home('m-k03-dtd-shape'), root = join(f.root, 'workspace');
  const excluded = ['test-home.retired-x', 'oc-home', 'home'].map(name => join(root, name));
  for (const folder of [...excluded, join(root, 'project-a'), join(root, '_agent-worktrees/project-a/task/worktree')]) mkdirSync(folder, { recursive: true });
  const options = { projectRoots: [root], projectRootsExclude: excluded, federationRoot: root };
  for (const project of [join(root, 'project-a'), join(root, '_agent-worktrees/project-a/task/worktree')]) {
    const admitted = await start(f, project, options);
    expect({ project, admitted: !!admitted.state?.db, events: admitted.h.rpcEvents.length }).toEqual({ project, admitted: true, events: 0 });
    await admitted.cleanup();
  }
  for (const folder of excluded) {
    const refused = await start(f, join(folder, 'workspace-project'), options);
    expect(refused.state).toBeUndefined();
    expect(refused.h.rpcEvents.map(event => event.selector)).toEqual(['disabled:outside_project_roots']);
  }
  const outside = await start(f, f.directory, options);
  expect(outside.state).toBeUndefined();
});

test.skipIf(!DTD_CONFIG)('M K-03: no DTD project is a home folder or a filesystem root', () => {
  const shape = dtdShape();
  const homes = projectRoots.accountHomes(process.env);
  for (const project of shape.projects) {
    expect({ project, unsafe: projectRoots.isUnsafeProjectLocation(project, homes) }).toEqual({ project, unsafe: false });
  }
});

// ─── K-04 ───────────────────────────────────────────────────

test('M K-04: with a bound drain coordinator, maintenance Tasks 4 and 6b leave inference to it and keep the reconcile', async () => {
  const { db, vecAvailable } = createTestDb(); seedProjectMeta(db);
  try {
    expect(vecAvailable).toBe(true);
    db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,embedding_status)
      VALUES ('m:1','observation','pending','pending entry content','agent','pending'),
             ('m:2','observation','false complete','false complete content','agent','complete')`).run();
    const provider = new ProvenanceMockEmbeddingProvider();
    const resumed: string[] = [];
    const unbind = bindEmbeddingRecovery(db, { resume: async trigger => { resumed.push(trigger ?? ''); return {} as never; },
      status: () => ({ running: false, parked: emptyEmbeddingWork(), eligible: emptyEmbeddingWork() }),
      dispose: () => {}, whenIdle: async () => {} });
    try {
      const result = await runProgrammaticMaintenance(db, 20, { embeddingProvider: provider, vecAvailable: true, budgetMs: 10_000 });
      expect(result.tasks_run).toContain('embedding_backfill:coordinator');
      expect(result.tasks_run).toContain('file_embedding_backfill:coordinator');
      expect(provider.embedDocumentBatchCalls).toEqual([]);
      expect(resumed).toEqual(['maintenance']);
      // The reconcile still withdrew the false claim, for the coordinator to drain.
      expect(db.query("SELECT embedding_status AS s FROM state_entries WHERE entry_id='m:2'").get()).toEqual({ s: 'pending' });
    } finally { unbind(); }
    // Without a coordinator the maintenance turn embeds as before.
    const control = await runProgrammaticMaintenance(db, 40, { embeddingProvider: provider, vecAvailable: true, budgetMs: 10_000 });
    expect(control.tasks_run.some(task => /^embedding_backfill:\d+$/.test(task))).toBe(true);
    expect(provider.embedDocumentBatchCalls.length).toBeGreaterThan(0);
  } finally { cleanupDb(db); }
});

// ─── K-10 ───────────────────────────────────────────────────

test('M K-10: with semantic activation off, a change-notice request builds no turns or stimulus', async () => {
  const f = await startWorld();
  const policy = { requestOnly: 'refuse', source: 'user' } as const;
  try {
    await f.admit(); await f.prepare('ses_root', true, [], policy);
    // The v2 notice path runs on a per-history handler (forHistory), so spy on the class, not one instance.
    const turns = spyOn(MessageHandler.prototype, 'getRecentTurns');
    const latest = spyOn(MessageHandler.prototype, 'findLatestUserMessage');
    f.edit();
    await f.prepare('ses_root', true, [], policy);
    // The notice path ran: this request formed the held entry's change notice.
    expect(f.host.waiting.get('ses_root')![0].payload.text).toContain('test-project:1');
    expect(turns).not.toHaveBeenCalled(); expect(latest).not.toHaveBeenCalled();
    turns.mockRestore(); latest.mockRestore();
  } finally { await f.close(); }
});

/** The pre-item-M forward walk, kept as the reference the backward walk must equal. */
function referenceTurns(handler: any, messages: any[]) {
  const turns: any[] = []; let current: any = null;
  for (const msg of messages) {
    const role = msg?.info?.role;
    if (role === 'user') {
      if (!isAuthoredUserMessage(msg.info)) continue;
      if (current) turns.push(current);
      const text = handler.getMessageText(msg) ?? '';
      current = { turnIndex: turns.length, userMessage: text.length >= 10 ? stripSAMSMarkers(text) : text,
        toolCallArgs: [], assistantProse: [], readToolOutputs: [] };
    } else if (role === 'assistant' && current) {
      for (const part of (msg.parts ?? [])) {
        if (part.type === 'text' && part.text) { const s = stripSAMSMarkers(part.text); if (s.length >= 10) current.assistantProse.push(s); }
        else if (part.type === 'tool') {
          if (part.state?.input) { const args = Object.values(part.state.input).filter(v => typeof v === 'string').join(' '); if (args) current.toolCallArgs.push(args); }
          if (part.state?.status === 'completed' && part.state?.output && handler.isReadTypeTool(part.tool ?? '') && part.state.output.length >= 10)
            current.readToolOutputs.push(stripSAMSMarkers(part.state.output));
        }
      }
    }
  }
  if (current) turns.push(current);
  return turns.slice(-ACTIVATION_KEYWORD_WINDOW);
}

test('M K-10: building turns from the end gives exactly the forward walk\'s last turns', async () => {
  const f = await startWorld('allow');
  try {
    const handler: any = f.state.messageHandler;
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 200; round++) {
      const messages: any[] = [];
      const count = Math.floor(random() * 30);
      for (let i = 0; i < count; i++) {
        const r = random();
        if (r < 0.3) messages.push({ info: { role: 'user', id: `u${i}` }, parts: [{ type: 'text', text: `user message number ${i} with words` }] });
        else if (r < 0.38) messages.push({ info: { role: 'user', id: `n${i}`, notice: { producer: 'sams', key: 'k', kind: 'event' } }, parts: [{ type: 'text', text: 'stored notice text here' }] });
        else if (r < 0.42) messages.push({ info: { role: 'user', id: `s${i}`, agent: 'sams' }, parts: [{ type: 'text', text: 'sams own injected text' }] });
        else if (r < 0.45) messages.push(undefined);
        else messages.push({ info: { role: 'assistant', id: `a${i}` }, parts: [
          { type: 'text', text: random() < 0.5 ? 'short' : `assistant prose for message ${i}` },
          { type: 'tool', tool: random() < 0.5 ? 'read' : 'bash', state: { status: random() < 0.7 ? 'completed' : 'running',
            input: { filePath: `file-${i}.md`, n: 3 }, output: `tool output text number ${i}` } },
        ] });
      }
      expect(handler.getRecentTurns(messages)).toEqual(referenceTurns(handler, messages));
    }
  } finally { await f.close(); }
});

test('M K-10: an unchanged held entry is compared by one hash, not two', async () => {
  const f = await startWorld('allow');
  try {
    await f.admit(); await f.prepare();
    expect(f.logs().some(row => row.still_in_context === 1)).toBe(true); // a held, unchanged entry
    const hashes = spyOn(antiFeedback, 'computeContentHash');
    expect(computeChangeList(f.db, 'ses_root', null)).toEqual([]);
    expect(hashes).not.toHaveBeenCalled();
    hashes.mockRestore();
  } finally { await f.close(); }
});
