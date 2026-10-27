import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionCompaction, SessionCompactionSummary } from '@sams/opencode-v2';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerCompaction, selectCompactionPrompt } from '../../../src/host/v2/compaction.js';
import * as prompts from '../../../src/host/v2/compaction-prompts.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { fakeHost } from './fake-host.js';
import { registerShaping } from '../../../src/host/v2/shaping.js';
import { startWorld } from './p3-start-fixtures.js';
import { SAMS_WRITE_TOOLS } from '../../../src/constants.js';
import { setup } from '../../../src/host/v2/server.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const source = () => readFileSync(join(import.meta.dir, '../../../src/templates/plugin/acf-compaction.ts'), 'utf8').replaceAll('\r\n', '\n');
function fixture(status?: string, legacy = false) {
  const root = createIsolatedTestDir('cp107-p5-k1');
  if (status !== undefined) {
    mkdirSync(join(root, '.state'), { recursive: true });
    const db = new Database(join(root, '.state/sams.db'));
    db.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
    db.query("INSERT INTO project_meta VALUES ('migration_status', ?)").run(status); db.close();
  }
  if (legacy) writeFileSync(join(root, 'working-model.md'), 'not read by the selector');
  return root;
}
function event(kind: SessionCompactionSummary['kind'] = 'initial'): SessionCompaction {
  return { sessionID: 'ses_k1', agent: 'ordinary-agent', model: { providerID: 'fixture', id: 'fake' },
    system: [], messages: [], tail: [], options: {}, tools: {},
    summary: { kind, instruction: 'native', accept: { lines: ['## Objective'] }, nudge: 'native nudge' } };
}

test('K1 drift: every copied prompt equals the v1 shipping template literal, not stale prompt Markdown', () => {
  const names = [...source().matchAll(/\bconst ([A-Z_]+_COMPACTION_PROMPT) = `/g)].map(match => match[1]);
  expect(Object.keys(prompts).sort()).toEqual(names.sort());
  for (const [name, text] of Object.entries(prompts)) {
    const match = source().match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'));
    expect(match, name).not.toBeNull(); expect(text, name).toBe(match![1]);
  }
  // Calibrates extraction: changing a different constant cannot masquerade as this prompt.
  expect(prompts.SAMS_ACF_COMPACTION_PROMPT).not.toBe(prompts.STANDARD_ACF_COMPACTION_PROMPT);
});

test('K1 selection: v1 lifecycle/readiness/legacy/fresh/applicability distinctions', () => {
  const adopted = fixture('adopted');
  expect(selectCompactionPrompt(adopted, '/', 'ordinary', () => true)).toBe(prompts.SAMS_ACF_COMPACTION_PROMPT);
  expect(selectCompactionPrompt(adopted, '/', 'ordinary', () => false)).toBe(prompts.NEUTRAL_ACF_COMPACTION_PROMPT);
  expect(selectCompactionPrompt(adopted, '/', 'associate-fresh', () => true)).toBe(prompts.FRESH_PERSPECTIVE_COMPACTION_PROMPT);
  for (const status of ['not_started', 'in_progress', 'verified']) {
    expect(selectCompactionPrompt(fixture(status, true), '/', 'ordinary', () => true)).toBe(prompts.STANDARD_ACF_COMPACTION_PROMPT);
  }
  for (const status of ['"adopted"', ' adopted ', 'opted_out', '', 'unknown']) {
    expect(selectCompactionPrompt(fixture(status, true), '/', 'ordinary', () => true)).toBe(prompts.DIAGNOSTIC_ACF_COMPACTION_PROMPT);
    expect(selectCompactionPrompt(fixture(status), '/', 'ordinary', () => true)).toBe(prompts.NEUTRAL_ACF_COMPACTION_PROMPT);
  }
  expect(selectCompactionPrompt(fixture(undefined, true), '/', 'ordinary', () => false)).toBe(prompts.STANDARD_ACF_COMPACTION_PROMPT);
  expect(selectCompactionPrompt(fixture(), '/', 'associate-fresh', () => true)).toBeUndefined();
});

test('K1 selection: directory precedes worktree, live WAL status is seen, no new sidecars or state writes', () => {
  const directory = fixture('adopted'), parent = fixture('not_started', true);
  expect(selectCompactionPrompt(directory, parent, 'ordinary', () => false)).toBe(prompts.NEUTRAL_ACF_COMPACTION_PROMPT);
  const wal = new Database(join(directory, '.state/sams.db'));
  cleanups.push(() => wal.close()); wal.exec('PRAGMA journal_mode = WAL');
  wal.query("UPDATE project_meta SET value = 'opted_out'").run();
  const before = readdirSync(join(directory, '.state')).sort();
  expect(selectCompactionPrompt(directory, parent, 'ordinary', () => true)).toBe(prompts.NEUTRAL_ACF_COMPACTION_PROMPT);
  expect(readdirSync(join(directory, '.state')).sort()).toEqual(before);
});

test('K1 kind: initial/update use v1 text, text acceptance and no inherited nudge; no plugin tail/result', async () => {
  const root = fixture('adopted'), host = fakeHost(root), activation = new Activation(root, () => {});
  cleanups.push(activation.cleanup); activation.ready = true;
  await registerCompaction(host, activation);
  for (const kind of ['initial', 'update'] as const) {
    const request = event(kind); request.messages.push({ role: 'user', content: 'consumed state blocks are historical text' });
    const before = structuredClone(request.messages);
    await host.dispatch('compaction', request);
    expect(request.summary).toEqual({ kind, instruction: prompts.SAMS_ACF_COMPACTION_PROMPT, accept: 'text' });
    expect(request.messages).toEqual(before); expect(request.tail).toEqual([]); expect(request.result).toBeUndefined();
    expect(host.waiting.size).toBe(0); expect(host.wakes).toBe(0); // no parser/automatic forwarding exists in v1
  }
});

test('K1 checkout fallback: use the current checkout root, never the main canonical checkout', async () => {
  const root = fixture(), checkout = fixture(undefined, true), canonical = fixture('adopted');
  const host = fakeHost(root), activation = new Activation(root, () => {}); cleanups.push(activation.cleanup);
  await registerCompaction({ ...host, location: { ...host.location,
    project: { ...host.location.project, directory: checkout, canonical } } }, activation);
  const request = event(); await host.dispatch('compaction', request);
  expect(request.summary!.instruction).toBe(prompts.STANDARD_ACF_COMPACTION_PROMPT);
});

test('K1 disposal rejection is contained in activation diagnostics', async () => {
  const root = fixture(), host = fakeHost(root), records: string[] = [];
  const activation = new Activation(root, type => { records.push(type); });
  const hook = host.session.hook.bind(host.session);
  host.session.hook = async (name, callback) => { const registration = await hook(name, callback);
    return { async dispose() { await registration.dispose(); throw new Error('expected fixture rejection'); } }; };
  await registerCompaction(host, activation); await activation.cleanup(); await Bun.sleep(0);
  expect(records).toContain('compaction-dispose-failed'); expect(host.hooks.get('compaction')?.length ?? 0).toBe(0);
});

test('K1 untouched: native-provider, ordinary project, disposed activation and later plugin composition', async () => {
  const root = fixture(), host = fakeHost(root), activation = new Activation(root, () => {});
  cleanups.push(activation.cleanup); await registerCompaction(host, activation);
  const ordinary = event(), before = structuredClone(ordinary);
  await host.dispatch('compaction', ordinary); expect(ordinary).toEqual(before);
  const native = event(); delete native.summary;
  await host.dispatch('compaction', native); expect(native.summary).toBeUndefined();
  writeFileSync(join(root, 'sams.json'), '{}');
  await host.session.hook('compaction', request => { if (request.summary) request.summary.instruction = 'later plugin'; });
  const composed = event(); await host.dispatch('compaction', composed); expect(composed.summary!.instruction).toBe('later plugin');
  await activation.cleanup();
  const disposed = event(); // only the separately registered later plugin remains
  await host.dispatch('compaction', disposed); expect(disposed.summary!.accept).toEqual({ lines: ['## Objective'] });
});

test('P5-T5 integrated: native hook shaping + K1 selection, then event-first post-compaction start, once', async () => {
  const root = fixture('adopted'), w = await startWorld('allow', { directory: root });
  cleanups.push(w.close);
  await registerShaping(w.host, w.activation, w.state); await registerCompaction(w.host, w.activation);
  await w.admit();
  const request = { ...event(), sessionID: 'ses_root' };
  request.tools = Object.fromEntries(SAMS_WRITE_TOOLS.map(name => [name, {}]));
  await w.host.dispatch('compaction', request);
  expect(request.system).toHaveLength(1);
  expect(SAMS_WRITE_TOOLS.filter(name => name in request.tools)).toEqual([]);
  expect(request.summary!.instruction).toBe(prompts.SAMS_ACF_COMPACTION_PROMPT);
  const before = w.starts().length;
  w.compact(); await w.events.handle(w.event('session.compaction.ended'));
  w.host.promoteSynthetics('ses_root');
  expect(w.starts().length).toBe(before + 1);
  const prepared = await w.prepare(); expect(prepared.tail).toEqual([]);
  expect(w.starts().length).toBe(before + 1);
  expect(w.db.query('SELECT count(*) AS n FROM state_entries').get()).toEqual({ n: 1 }); // no automatic summary forwarding
});

test('P5-T5 server wiring: real setup registers both shaping and the K1 policy', async () => {
  const root = fixture(), project = join(root, 'project'), config = join(root, 'config');
  mkdirSync(project); mkdirSync(config); writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false }));
  const host = fakeHost(project); host.agents = [{ id: 'ordinary-agent' }];
  host.sessions.set('ses_k1', { id: 'ses_k1', agent: 'ordinary-agent' });
  const cleanup = await setup(host, { embeddingProvider: null,
    environment: { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config },
    observe(_activation, state) { state.db!.exec("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'"); } });
  cleanups.push(cleanup);
  const request = event(); await host.dispatch('compaction', request);
  expect(request.system).toHaveLength(1);
  expect(request.summary).toEqual({ kind: 'initial', instruction: prompts.SAMS_ACF_COMPACTION_PROMPT, accept: 'text' });
});

test('K1 consumed blocks: no summary parser or automatic state-forwarding is added to the v1-only mechanism', () => {
  expect(source()).not.toMatch(/\.match\([^\n]*(?:PROJECT_STATE_UPDATE|AGENT_STATE_UPDATE)/);
  expect(source()).toContain('// PHASE 2 REMOVED');
  const v2 = readFileSync(join(import.meta.dir, '../../../src/host/v2/compaction.ts'), 'utf8');
  expect(v2).not.toContain('PROJECT_STATE_UPDATE'); expect(v2).not.toContain('synthetic(');
});
