/** CP-stm-107 §6.2 M2b: native tool routing with a real Worker and isolated SQLite fixtures. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../../src/core/federation.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { SearchReader, bindSearchReader } from '../../../src/host/v2/search-reader.js';
import type { SearchReaderRequest } from '../../../src/host/v2/search-reader-worker.js';
import { sessionOperations } from '../../../src/host/v2/session-tools.js';
import { adaptTools, registerTools } from '../../../src/host/v2/tools.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { createOpenCodeTools } from '../../../src/plugin/tools.js';
import { bindSessionSource, certifySession, directoryKey, SessionOwnership } from '../../../src/session/session-directory.js';
import { indexNormalizedSessionMessage } from '../../../src/session/session-embeddings.js';
import { P7_KEY } from '../../../src/session/session-index-progress.js';
import type { SessionSearchParams } from '../../../src/types.js';
import { attestTestVectors, AttributedMockEmbeddingProvider } from '../../fixtures/cp106-vectors.js';
import { unit } from '../../fixtures/cp106-writer-fixture.js';
import { migratedDb } from '../../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { ensureSessionFTS } from '../../session/session-test-helpers.js';
import { fakeHost } from './fake-host.js';
import { seedSession, v2Database } from './fixtures/v2-db.js';
import { call, text } from './p2-fixtures.js';

const QUERY = 'quillon';
const closes: Array<() => unknown> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

async function world(hooks?: {
  sent?: (job: SearchReaderRequest) => void | Promise<void>;
  replied?: (data: any) => void;
}) {
  const root = createIsolatedTestDir('cp107-m2b-session-');
  const bulk = v2Database(join(root, 'host.db')), fed = openFederation(root);
  const source = bindSessionSource(bulk, bulk.filename)!;
  const save = (db: Database, epoch = 'epoch1', published = {}, key = source, indexState = 'reconciled') => db.run(
    'INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)',
    [P7_KEY, JSON.stringify({ version: 1, state: indexState, source: key, epoch, excluded: published })]);
  function store(name: string, good = true) {
    const project = join(root, name); mkdirSync(join(project, '.state'), { recursive: true });
    const db = migratedDb(join(project, '.state', 'sams.db'));
    ensureSessionFTS(db);
    for (const [k, v] of [['project_uuid', `${name}-uuid`], ['project_name', name]])
      db.run('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)', [k!, v!]);
    save(db, 'epoch1', name === 'home' ? { withheld: 'not admitted' } : {}, source, good ? 'reconciled' : 'reconciling');
    const add = (id: string, i: number, marker: string) => {
      certifySession(db, id, directoryKey(project)!, source);
      return indexNormalizedSessionMessage({ samsDb: db, sessionId: id, messageIndex: i,
        fullText: `${QUERY} evidence ${marker}`, role: 'user', embeddingProvider: null, vecAvailable: true, mode: 'insert-ignore' }).rowIds;
    };
    const ids = add(name, 0, name);
    if (name === 'home') ids.push(...add('home', 2, 'second'), ...add('withheld', 1, 'excluded'));
    for (const id of ids) db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)').run(id, unit());
    attestTestVectors(db, 'vec_session_messages', ids);
    return { db, project };
  }
  const home = store('home');
  const peers = ['alpha', 'broken', 'zeta'];
  for (const name of peers) {
    const p = store(name, name !== 'broken'); p.db.close(); registerProject(fed, `${name}-uuid`, p.project, name);
  }
  const activation = new Activation(home.project), states: SearchReaderRequest[] = [];
  const service = new SearchReader(undefined, () => {
    const worker = new Worker(new URL('../../../src/host/v2/search-reader-worker.ts', import.meta.url).href, { ref: false });
    worker.addEventListener('message', event => hooks?.replied?.(event.data));
    return { addEventListener: worker.addEventListener.bind(worker), postMessage(value: SearchReaderRequest) {
      states.push(value);
      const wait = hooks?.sent?.(value);
      if (wait) void wait.then(() => worker.postMessage(value));
      else worker.postMessage(value);
    } };
  });
  const reader = bindSearchReader(activation, service);
  const native = fakeHost(home.project), baseline = fakeHost(home.project);
  const provider = new AttributedMockEmbeddingProvider(); provider.registerQueryEmbedding(QUERY, unit());
  const state = { db: home.db, readDb: home.db, sessionManager: new SessionManager(), projectPath: home.project,
    embeddingProvider: provider, resolvedConfig: CONFIG_DEFAULTS, federationDb: fed, federationReadDb: fed,
    // SAMS-02: a host opt-in rule that admits every folder, so the session tools' own-session reach is what is tested.
    host: { searchReader: reader, sessionDirectoryAdmits: () => true } } as unknown as SAMSPluginState;
  closes.push(() => { bulk.close(); fed.close(); home.db.close(); }, activation.cleanup);
  let bulkGets = 0;
  const get = () => { bulkGets++; return bulk; };
  await registerTools(native, activation, state, {}, undefined, { get, close() {} });
  await adaptTools(baseline, activation, createOpenCodeTools({ db: home.db, readDb: home.db,
    sessionManager: state.sessionManager, projectPath: home.project, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    embeddingProvider: provider, federationDb: fed, sessionOperations: sessionOperations(baseline, state, get) }));
  const invoke = async (params: SessionSearchParams, host = native, ctrl?: AbortController) =>
    text(await host.invoke('session_search', params, call('ses_a', 'state-manager', ctrl)));
  return { home, root, source, service, reader, activation, states, save, fed, bulk, native, baseline, state, provider, invoke, bulkGets: () => bulkGets };
}

function observeMainRank() {
  let count = 0;
  for (const key of ['query', 'prepare', 'exec', 'run'] as const) {
    const original = Database.prototype[key] as Function;
    const s = spyOn(Database.prototype, key).mockImplementation(function (this: Database, sql: string, ...args: unknown[]) {
      if (/\bsession_content_fts\b[\s\S]*\bMATCH\b|\bcontent_embedding\s+MATCH\s/i.test(sql)) count++;
      return original.call(this, sql, ...args);
    } as never);
    closes.push(() => s.mockRestore());
  }
  return () => count;
}

test('M2b T1/T5: local, named and all native tools match the service-thread control; only Worker ranks', async () => {
  const w = await world(), count = observeMainRank();
  for (const params of [{ query: QUERY }, { query: QUERY, session_id: 'home', limit: 1, offset: 1 },
    { query: QUERY, project: 'alpha' }, { query: QUERY, project: 'all' }]) {
    const before = count(), exact = await w.invoke(params, w.baseline);
    expect(count()).toBeGreaterThan(before);
    const held = count(), actual = await w.invoke(params);
    expect(actual).toBe(exact);
    expect(count()).toBe(held);
    const out = JSON.parse(actual);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.every((r: { session_id: string }) => r.session_id !== 'withheld')).toBe(true);
    if (params.project === 'all') {
      // The control already checks byte order above; registration enumeration need not be alphabetical.
      expect([...out.words_only_projects].sort()).toEqual(['alpha', 'zeta']);
      expect(out.partial_failures.map((r: { project: string }) => r.project)).toEqual(['broken']);
    } else if (!params.project && !params.session_id) expect(out.results[0].match_type).toBe('both');
  }
  expect(w.states.some(job => job.kind === 'session-home' && job.db.route === 'session-own' && job.input.vecLoaded)).toBe(true);
  expect(w.states.some(job => job.kind === 'session-home' && job.db.route === 'session-peer' && !job.input.vecLoaded)).toBe(true);
  const jobs = w.states.length;
  expect(JSON.parse(await w.invoke({ query: QUERY, session_id: 'withheld' }))).toMatchObject({ unavailable: true, error: 'session index unavailable' });
  const empty = JSON.parse(await w.invoke({ query: QUERY, session_id: 'no-such-session' }));
  expect(empty.results).toEqual([]);
  expect(w.states).toHaveLength(jobs); // Named membership and withheld gates stay on main.
});

test('M2b T1: a ranked peer failure keeps the exact SQLite error and other homes', async () => {
  const w = await world();
  const peer = new Database(join(w.root, 'alpha', '.state', 'sams.db'));
  // A missing FTS table degrades within its arm. Keep ranking and the P7 census working,
  // but force an actual SQLite error in the required metadata read after ranking.
  try { peer.exec('ALTER TABLE session_message_embeddings RENAME COLUMN content_preview TO unavailable_preview'); }
  finally { peer.close(); }
  const params = { query: QUERY, project: 'all' }, baseline = await w.invoke(params, w.baseline);
  const out = JSON.parse(baseline);
  expect(out.partial_failures.find((f: { project: string }) => f.project === 'alpha')?.error)
    .toMatch(/^SQLiteError: .*content_preview/);
  expect(out.words_only_projects).toEqual(['zeta']);
  expect(out.results.some((row: { project_name?: string }) => row.project_name === 'zeta')).toBe(true);
  expect(await w.invoke(params)).toBe(baseline); // Removing the Worker error name changes these bytes.
});

test('own project selectors keep native meaning search; a peer still searches by words only', async () => {
  const w = await world();
  registerProject(w.fed, 'home-uuid', w.home.project, 'home');
  const query = 'tungsten'; // Not a word in any indexed fixture text. This hit must use its vector.
  w.provider.registerQueryEmbedding(query, unit());
  const params = { query, session_id: 'home' };
  const omitted = await w.invoke(params);
  const local = JSON.parse(omitted);
  expect(local.results).toContainEqual(expect.objectContaining({ session_id: 'home', match_type: 'semantic' }));
  expect(local).not.toHaveProperty('words_only_projects');
  for (const project of ['home', w.home.project, 'home-uuid']) {
    expect(await w.invoke({ ...params, project })).toBe(omitted);
  }
  expect(w.states.map(job => job.kind === 'session-home' && [job.db.route, job.input.vecLoaded])).toEqual(
    Array.from({ length: 4 }, () => ['session-own', true]));

  const peer = JSON.parse(await w.invoke({ query: QUERY, project: 'alpha' }));
  expect(peer.words_only_projects).toEqual(['alpha']);
  expect(peer.results).toContainEqual(expect.objectContaining({ session_id: 'alpha', match_type: 'keyword' }));
  const last = w.states.at(-1);
  expect(last?.kind === 'session-home' && [last.db.route, last.input.vecLoaded]).toEqual(['session-peer', false]);
  const noPeerWord = JSON.parse(await w.invoke({ query, project: 'alpha' }));
  expect(noPeerWord).toMatchObject({ results: [], words_only_projects: ['alpha'] });

  w.state.federationDb = null;
  w.state.federationReadDb = null;
  for (const project of ['home', w.home.project, 'home-uuid']) {
    expect(await w.invoke({ ...params, project })).toBe(omitted);
  }
  expect(JSON.parse(await w.invoke({ query, project: 'alpha' }))).toMatchObject({
    reason: expect.stringContaining('Federation database not available'),
  });
});

test('native session_list preserves the locally certified ownership set for all own selectors', async () => {
  const w = await world();
  // The stale registry path must not be opened even when a name lookup finds the current UUID.
  registerProject(w.fed, 'home-uuid', join(w.root, 'registered-old-home'), 'home');
  w.state.sessionOwnership = new SessionOwnership({ projectPath: w.home.project, sourceKey: w.source, tenureExpected: () => false });
  seedSession(w.bulk, 'home', { directory: join(w.root, 'former-home') });
  seedSession(w.bulk, 'foreign', { directory: join(w.root, 'unowned') });
  const ops = sessionOperations(w.native, w.state, () => w.bulk);
  const omitted = await ops.list({});
  expect(omitted).toEqual([expect.objectContaining({ session_id: 'home', project_name: 'home' })]);
  for (const project of ['home', w.home.project, 'home-uuid']) expect(await ops.list({ project })).toEqual(omitted);
});

test('M2b T13/T5: tool limits and missing binding refuse before the bulk store, embedding or ranking', async () => {
  const w = await world(), count = observeMainRank();
  const provider = spyOn(w.state.embeddingProvider!, 'embedQueryAttributed'); closes.push(() => provider.mockRestore());
  for (const input of [{ limit: 201 }, { limit: 200, offset: 301 }, { limit: -1 }, { offset: -1 }, { limit: 2.5 }]) {
    expect(JSON.parse(await w.invoke({ query: QUERY, ...input })).error).toContain('SEARCH_REQUEST_UNSUPPORTED:');
  }
  const missing = fakeHost(w.home.project);
  await registerTools(missing, w.activation, { ...w.state, host: undefined }, {}, undefined, {
    get() { throw new Error('held bulk store must not be opened'); }, close() {},
  });
  const refusal = JSON.parse(await w.invoke({ query: QUERY, session_id: 'home' }, missing));
  expect(refusal).toMatchObject({ unavailable: true, error: 'session search reader unavailable' });
  expect(refusal.reason).toContain('native search reader binding is missing');
  expect(refusal).not.toHaveProperty('results'); expect(refusal).not.toHaveProperty('notice');
  expect(w.bulkGets()).toBe(0); expect(provider).not.toHaveBeenCalled(); expect(count()).toBe(0);
  for (const params of [{ limit: 0 }, { limit: 200, offset: 300, project: 'all' }])
    expect(JSON.parse(await w.invoke({ query: QUERY, ...params })).results).toEqual([]);
  expect(w.states.some(job => job.kind === 'session-home' && job.input.limit === 500 && job.input.offset === 0)).toBe(true);
  w.home.db.exec('BEGIN');
  try {
    expect(JSON.parse(await w.invoke({ query: QUERY })).reason).toContain('unexpected open transaction');
    expect(w.home.db.inTransaction).toBe(true);
  } finally { w.home.db.exec('ROLLBACK'); }
});

test.each(['epoch', 'published exclusions'] as const)('M2b T1m: changed %s at Worker BEGIN is refused even after restoration', async field => {
  let w!: Awaited<ReturnType<typeof world>>, changed = false;
  w = await world({ sent(job) {
    if (job.kind === 'session-home') {
      if (field === 'epoch') w.save(w.home.db, 'epoch2', { withheld: 'not admitted' });
      else w.save(w.home.db, 'epoch1', { home: 'not admitted' });
      changed = true;
    }
  }, replied(data) {
    if (changed && Number.isInteger(data?.id)) { w.save(w.home.db, 'epoch1', { withheld: 'not admitted' }); changed = false; }
  } });
  const out = JSON.parse(await w.invoke({ query: QUERY }));
  expect(out).toMatchObject({ unavailable: true, error: 'session index unavailable' });
  expect(out.reason).toContain('index changed'); expect(out).not.toHaveProperty('results');
  expect(w.states).toHaveLength(1); expect(w.service.status().state).toBe('ready');
});

test('M2b T1m: P7 source changes at acceptance are rejected even when epoch and exclusions are unchanged', async () => {
  let w!: Awaited<ReturnType<typeof world>>;
  // No indexed chunks: changing the source creates no derived exclusions; only the source condition distinguishes it.
  w = await world({ replied(data) {
    if (data?.ok === true) w.save(w.home.db, 'epoch1', { withheld: 'not admitted' }, 'other-source');
  } });
  w.home.db.run('DELETE FROM session_message_embeddings');
  const out = JSON.parse(await w.invoke({ query: QUERY }));
  expect(out).toMatchObject({ unavailable: true, error: 'session index unavailable' });
  expect(out.reason).toContain('index changed'); expect(out).not.toHaveProperty('results');
});

test('M2b T1m: a named peer whose registration is revoked during its Worker read returns no rows or empty hint', async () => {
  let w!: Awaited<ReturnType<typeof world>>;
  w = await world({ replied(data) {
    if (data?.ok === true) w.fed.run("UPDATE projects SET active=0 WHERE id='alpha-uuid'");
  } });
  const out = JSON.parse(await w.invoke({ query: QUERY, project: 'alpha', session_id: 'alpha' }));
  expect(out).toMatchObject({ unavailable: true, error: 'session search reader unavailable' });
  expect(out.reason).toContain('SEARCH_READER_STALE:'); expect(out).not.toHaveProperty('results'); expect(out).not.toHaveProperty('notice');
});

test('M2b T9: a native queued session abort removes only that job from the shared reader', async () => {
  let posted!: () => void, queued!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { posted = resolve; });
  const waiting = new Promise<void>(resolve => { queued = resolve; });
  // Hold delivery at the test transport, not by hoping a short sleep exceeds the test's scheduling latency.
  const delivery = new Promise<void>(resolve => { release = resolve; });
  const w = await world({ sent(job) { if (job.kind === 'test-hold') { posted(); return delivery; } } });
  const hold = w.reader.read({ kind: 'test-hold', db: { path: w.home.db.filename, route: 'file-own' },
    input: { projectId: 'home', ms: 0 } }, w.activation.abort.signal, () => {});
  await running;
  const originalSubmit = w.service.submit.bind(w.service);
  w.service.submit = (...args) => { const promise = originalSubmit(...args); queued(); return promise; };
  const controller = new AbortController();
  const search = w.invoke({ query: QUERY }, w.native, controller);
  try {
    await waiting;
    expect(w.service.queue).toHaveLength(1);
    controller.abort(new Error('queued request was cancelled'));
    await expect(search).rejects.toThrow('queued request was cancelled');
    expect(w.service.queue).toHaveLength(0);
    expect(w.states).toHaveLength(1);
  } finally { release(); await hold; w.service.submit = originalSubmit; }
  expect(w.service.status().state).toBe('ready');
  expect(JSON.parse(await w.invoke({ query: QUERY })).results.length).toBeGreaterThan(0);
});
