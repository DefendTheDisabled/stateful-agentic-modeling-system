import { expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { adaptTools, pendingObservationHost } from '../../../src/host/v2/tools.js';
import { setup } from '../../fixtures/native-setup.js';
import { fixture, deferred } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { world, call, text } from './p2-fixtures.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';

test('P2-T1: all nineteen direct definitions (the N+2.1 sixteen, CP-stm-126 sams_assessment, CP-stm-128 sams_links, release item M sams_adopt) share schemas/descriptions and round-trip text', async () => {
  const { host, definitions, activation } = await world();
  expect(host.directTools()).toHaveLength(19); // world() builds tools without the v2 setup host, so sams_model_setup is absent
  expect(host.tools.has('sams_assessment')).toBe(true);
  expect(host.tools.has('sams_links')).toBe(true);
  expect(host.tools.has('sams_citers')).toBe(true);
  expect(host.tools.has('sams_finding')).toBe(true);
  // Exercise the generic transport independently of handler business preconditions.
  const echo = Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [name, {
    ...definition, execute: async () => `round-trip:${name}:\n雪`,
  }]));
  const probe = fakeHost('/p2-fixture');
  await adaptTools(probe, activation, echo);
  expect(JSON.parse(text(await host.invoke('sams_sql', { query: 'SELECT 107 AS n' }, call()))).rows).toEqual([{ n: 107 }]);
  for (const [name, definition] of Object.entries(definitions)) {
    const adapted = probe.tools.get(name)!;
    expect(adapted.options?.codemode).toBe(false);
    expect(adapted.description).toBe(definition.description);
    expect((adapted.input as z.ZodObject).shape).toEqual(definition.args);
    expect(z.toJSONSchema(adapted.input).additionalProperties).not.toBe(false);
    const result = await adapted.execute({}, call());
    expect(result).toEqual({ content: [{ type: 'text', text: `round-trip:${name}:\n雪` }] });
    expect('output' in result).toBe(false);
  }
});

test('P2-T2: a confusable unknown key survives decode; no state/history/context/receipt effects', async () => {
  const { host, db, deps } = await world();
  const getSession = spyOn(deps.sessionManager, 'getOrCreateSession');
  const input = { type: 'observation', content: 'guard discrimination', compact_summmary: 'misspelt optional key' };
  const before = Buffer.from(db.serialize());
  const result = JSON.parse(text(await host.invoke('sams_write', input, call())));
  if (result.code !== 'UNKNOWN_PARAMETER') {
    // The strip control must prove execution, not merely a differently worded error.
    expect(result.entry_id).toBeDefined();
    expect(Buffer.from(db.serialize()).equals(before)).toBe(false);
    console.log('P2A_STRIP_EXECUTED: same unknown-key call wrote an entry');
  }
  expect(result.code).toBe('UNKNOWN_PARAMETER');
  expect(result.error).toContain('compact_summmary');
  expect(Buffer.from(db.serialize()).equals(before)).toBe(true);
  expect(getSession).not.toHaveBeenCalled();
  getSession.mockRestore();
  const { compact_summmary: _, ...valid } = input;
  expect(JSON.parse(text(await host.invoke('sams_write', valid, call()))).entry_id).toBeDefined();
  expect(Buffer.from(db.serialize()).equals(before)).toBe(false);
});

test('P2-T3: concurrent identities/signals are per-call; cancellation A leaves B running', async () => {
  const { host, activation } = await world();
  const gateA = deferred(), gateB = deferred();
  const seen: Array<{ sessionID: string; agent: string; messageID: string; id: string; signal: AbortSignal }> = [];
  await adaptTools(host, activation, { probe: { description: 'Identity probe', args: {}, execute: async (_args, context) => {
    const ctx = context as typeof context & { id: string; signal: AbortSignal };
    seen.push(ctx);
    ctx.abort.addEventListener('abort', () => gateA.resolve(), { once: true });
    await (ctx.sessionID === 'ses_a' ? gateA.promise : gateB.promise);
    ctx.abort.throwIfAborted();
    return JSON.stringify({ sessionID: ctx.sessionID, agent: ctx.agent, messageID: ctx.messageID, id: ctx.id });
  } } });
  const cancelA = new AbortController();
  const a = host.invoke('probe', {}, call('ses_a', 'agent-a', cancelA));
  const b = host.invoke('probe', {}, call('ses_b', 'agent-b'));
  try {
  expect(seen.map(({ sessionID, agent, messageID, id }) => ({ sessionID, agent, messageID, id }))).toEqual([
    { sessionID: 'ses_a', agent: 'agent-a', messageID: 'msg_ses_a', id: 'call_ses_a' },
    { sessionID: 'ses_b', agent: 'agent-b', messageID: 'msg_ses_b', id: 'call_ses_b' },
  ]);
  cancelA.abort(new Error('cancel A'));
  await expect(a).rejects.toThrow('cancel A');
  expect(seen[1]!.signal.aborted).toBe(false);
  gateB.resolve();
  expect(JSON.parse(text(await b)).sessionID).toBe('ses_b');
  } finally { gateA.resolve(); gateB.resolve(); }
  const retained = host.tools.get('probe')!;
  await activation.cleanup();
  await expect(retained.execute({}, call('ses_c'))).rejects.toThrow('closing');
  expect(host.tools.size).toBe(0);
});

test('P2-T3: a committed result survives activation disposal while admitted work drains', async () => {
  const { host, activation, db } = await world();
  const gate = deferred();
  let commits = 0;
  await adaptTools(host, activation, { finish: { description: 'Drain result probe', args: {}, execute: async () => {
    await gate.promise;
    db.exec("UPDATE project_meta SET value = 'committed' WHERE key = 'project_name'");
    commits++;
    return 'committed once';
  } } });
  const caller = call();
  const result = host.invoke('finish', {}, caller);
  const closing = activation.cleanup();
  expect(caller.signal.aborted).toBe(false);
  gate.resolve();
  expect(text(await result)).toBe('committed once');
  expect(commits).toBe(1);
  await closing;
});

test('P2: session tools explicitly report unavailable, never empty-success; observation facts are unknown', async () => {
  const { host, db, deps } = await world();
  let legacyQueries = 0;
  deps.sessionDb = { query() { legacyQueries++; throw new Error('v1 SQL attempted on v2 handle'); } } as never;
  for (const [name, args] of Object.entries({ session_list: {}, session_read: { session_id: 'absent' },
    session_search: { query: 'x', session_id: 'absent' }, session_info: { session_id: 'absent' } })) {
    const result = JSON.parse(text(await host.invoke(name, args, call())));
    expect(result.unavailable).toBe(true);
    expect(result.error).toBe('SAMS session history is unavailable: no native session operations were supplied.');
    expect(result.reason).toBe(result.error);
    expect(result.results).toBeUndefined();
  }
  expect(pendingObservationHost.ancestry!('absent')).toEqual({ status: 'unknown',
    reason: 'SAMS ancestry is unknown: no native observation host was supplied.' });
  expect(pendingObservationHost.outputLimits!()).toEqual({ status: 'unknown',
    reason: 'SAMS output limits are unknown: no native observation host was supplied.' });
  await host.invoke('sams_get_state', { entry_ids: ['p2-fixture:999'] }, call());
  const row = db.query<{ host_call_id: string; root_session_id: null; root_evidence_json: string; payload_json: string }, []>(
    'SELECT host_call_id, root_session_id, root_evidence_json, payload_json FROM search_observations').get()!;
  expect(row.host_call_id).toBe('call_ses_a');
  expect(row.root_session_id).toBeNull();
  expect(JSON.parse(row.root_evidence_json)).toMatchObject({ method: 'host_capability', status: 'host_unavailable' });
  expect(JSON.parse(row.payload_json).produced).toMatchObject({ native_truncation: null, output_limits: { status: 'unknown' } });
  expect(legacyQueries).toBe(0);
  deps.sessionOperations = { ...deps.sessionOperations, search: () => [], homeHint: () => 'native home hint, no SQL' };
  const hinted = JSON.parse(text(await host.invoke('session_search', { query: 'x', session_id: 'absent' }, call())));
  expect(hinted.notice).toBe('native home hint, no SQL');
  expect(legacyQueries).toBe(0);
});

test('CP-stm-097 B T-BOOT (run time): a fresh composed activation registers sams_model_setup and loads no setup module', () => {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', fileURLToPath(new URL('../../fixtures/cp097b/boot-child.ts', import.meta.url))],
    { stdout: 'pipe', stderr: 'pipe', env: buildCurrentIsolatedChildEnvironment() });
  const line = child.stdout.toString().trim().split('\n').at(-1) ?? '';
  expect(child.exitCode, child.stderr.toString().slice(-2000)).toBe(0);
  expect(JSON.parse(line)).toEqual({ before: false, after: false, tool: true, tools: 20, control: true });
});

test('CP-stm-097 B T-PERM-1 (composed): install asserts sams_model_install with its plan; a denial starts nothing', async () => {
  const f = fixture('cp097b-perm');
  const host = fakeHost(f.directory);
  const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null });
  try {
    const { resolveModelsRoot } = await import('../../../src/embedding/broker/constants.js');
    const M = resolveModelsRoot();
    // The isolation harness's model folder (under its own XDG cache), never a live one.
    expect(process.env.XDG_CACHE_HOME).toBeTruthy();
    expect(M.toLowerCase().startsWith(process.env.XDG_CACHE_HOME!.toLowerCase())).toBe(true);
    const denial = new Error('deny');
    let seen: Record<string, unknown> | undefined;
    host.permission.assert = async input => { seen = input as unknown as Record<string, unknown>; throw denial; };
    await expect(host.invoke('sams_model_setup', { action: 'install', option: 'nomic-cpu' }, call())).rejects.toBe(denial);
    expect(seen).toMatchObject({ action: 'sams_model_install', resources: ['nomic-cpu'], metadata: { option: 'nomic-cpu', model_folder: M } });
    expect(existsSync(join(M, '.sams-setup'))).toBe(false);
  } finally { await cleanup(); }
});

test('CP-stm-097 B / release K-03 (composed): check reports the projectRoots this service loaded', async () => {
  const f = fixture('cp097b-roots');
  const host = fakeHost(f.directory);
  (host as { options: Record<string, unknown> }).options = { projectRoots: [f.directory], projectRootsExclude: [] };
  const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null });
  try {
    const text = (await host.invoke('sams_model_setup', { action: 'check' }, call())).content.map(part => part.text).join('');
    expect(text).toContain(`Project roots (this service): projectRoots ${JSON.stringify(f.directory)}; projectRootsExclude none.`);
  } finally { await cleanup(); }
});

test('P2-T8: setup exposes only the native twenty tools and never constructs MCP bridge', async () => {
  const f = fixture('cp107-p2-tools');
  const host = fakeHost(f.directory);
  const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null });
  try {
    // N+2.1's sixteen, CP-stm-126's sams_assessment, CP-stm-128's sams_links, release item M's sams_adopt and
    // CP-stm-097 B's sams_model_setup
    expect(host.directTools()).toHaveLength(20);
    expect(host.tools.has('sams_adopt')).toBe(true);
    expect(host.tools.has('sams_model_setup')).toBe(true);
    expect(host.tools.has('sams_get_context')).toBe(false);
    const root = new URL('../../../src/host/v2/', import.meta.url);
    for (const file of readdirSync(root).filter(name => name.endsWith('.ts'))) {
      expect(readFileSync(join(fileURLToPath(root), file), 'utf8')).not.toMatch(/mcp-bridge|createMCPTools/);
    }
  } finally { await cleanup(); }
});
