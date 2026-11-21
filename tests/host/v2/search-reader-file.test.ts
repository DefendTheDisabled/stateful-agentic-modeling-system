/** CP-stm-107 §6.2 M2a: small synthetic file-search tool worlds, not real-copy or timing qualification. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerProject } from '../../../src/core/federation.js';
import * as scope from '../../../src/core/search-scope.js';
import { LOOP_YIELD } from '../../../src/core/loop-yield.js';
import { setup } from '../../../src/host/v2/server.js';
import { adaptTools, registerTools } from '../../../src/host/v2/tools.js';
import { SearchReader, bindSearchReader } from '../../../src/host/v2/search-reader.js';
import { SEARCH_READER_CLOSURE } from '../../../src/host/v2/search-reader-identity.js';
import type { Activation } from '../../../src/host/v2/activation.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { createOpenCodeTools } from '../../../src/plugin/tools.js';
import { markFileWatchLost } from '../../../src/files/source-state.js';
import { seedReadyFiles, unit } from '../../fixtures/cp106-writer-fixture.js';
import { attestTestVectors, AttributedMockEmbeddingProvider } from '../../fixtures/cp106-vectors.js';
import { migratedDb } from '../../fixtures/cp108-families.js';
import { fixture } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { call, text } from './p2-fixtures.js';

const PEER = 'c1070000-0000-4000-8000-0000000000a2';
const QUERY = 'quillon', LOCAL_TEXT = 'quillon local synthetic marker', PEER_TEXT = 'quillon peer synthetic marker';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Install before any connections open: the Worker has another realm, so these records are main-thread only.
 * Both methods matter: Bun 1.4.2 query() bypasses prepare(); exec/run catch alternate SQL entry points. */
function watchMain() {
  const records: Array<{ method: string; path: string; sql: string }> = [];
  let enabled = false;
  const originals = { prepare: Database.prototype.prepare, query: Database.prototype.query,
    exec: Database.prototype.exec, run: Database.prototype.run };
  for (const method of ['prepare', 'query', 'exec', 'run'] as const) {
    const original = originals[method];
    const spy = spyOn(Database.prototype, method).mockImplementation(function (this: Database, ...args: unknown[]) {
      if (enabled && typeof args[0] === 'string') records.push({ method, path: this.filename, sql: args[0] });
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    cleanups.push(() => spy.mockRestore());
  }
  return { records, start() { records.length = 0; enabled = true; }, stop() { enabled = false; return [...records]; } };
}
const heavy = (sql: string) => /\bproject_files_fts\b[\s\S]*\bMATCH\s|\b(?:chunk_embedding|content_embedding)\s+MATCH\s/i.test(sql);
const samePath = (a: string, b: string) => a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase();

function seed(db: Database, content: string) {
  const ids = seedReadyFiles(db, [content]);
  db.query('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES (?,?)').run(ids[0]!, unit());
  attestTestVectors(db, 'vec_project_files', ids);
}

async function world(file_include_patterns = ['**/*.md']) {
  const f = fixture('cp107-m2a-file-'), watch = watchMain();
  const environment = { ...f.environment, XDG_CONFIG_HOME: join(f.root, 'config') };
  mkdirSync(join(environment.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
  writeFileSync(join(environment.XDG_CONFIG_HOME, 'opencode', 'sams.json'), JSON.stringify({ file_include_patterns, backup_enabled: false }));
  const native = fakeHost(f.directory);
  native.options = { projectRoots: [f.root], federationRoot: f.root };
  let activation!: Activation, state!: SAMSPluginState;
  const cleanup = await setup(native, { environment, embeddingProvider: null, observe(a, s) {
    activation = a; state = s;
    // Freeze only this fixture's deferred scans; the registered tool and reader binding are production setup's.
    for (const timer of a.timers) clearTimeout(timer);
    a.timers.clear();
  } });
  cleanups.push(cleanup);
  expect(state.db).toBeDefined(); expect(state.federationDb).toBeTruthy(); expect(state.vecAvailable).toBe(true);
  expect(state.embeddingProvider).toBeNull(); expect(state.host?.searchReader).toBeDefined();
  seed(state.db!, LOCAL_TEXT);
  const peerDir = join(f.root, 'peer'), peerPath = join(peerDir, '.state', 'sams.db');
  mkdirSync(join(peerDir, '.state'), { recursive: true });
  const peer = migratedDb(peerPath);
  try {
    for (const [key, value] of [['project_id', 'peer'], ['project_name', 'peer'], ['project_uuid', PEER]]) {
      peer.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
    }
    seed(peer, PEER_TEXT);
  } finally { peer.close(); }
  registerProject(state.federationDb!, PEER, peerDir, 'peer');

  // Setup is genuinely provider-null; a second native registration injects a deterministic query provider
  // without starting the model/GPU background pipeline. The binding still comes from real setup.
  const provider = new AttributedMockEmbeddingProvider();
  provider.registerQueryEmbedding(QUERY, unit());
  const nativeProvider = fakeHost(f.directory);
  await registerTools(nativeProvider, activation, { ...state, embeddingProvider: provider }, environment);
  const legacy = async (embeddingProvider: typeof provider | null) => {
    const host = fakeHost(f.directory);
    await adaptTools(host, activation, createOpenCodeTools({ db: state.db!, readDb: state.readDb!,
      embeddingProvider, sessionManager: state.sessionManager, federationDb: state.federationDb,
      federationReadDb: state.federationReadDb, federation: state.federation, projectPath: state.projectPath,
      sessionDb: state.sessionDb, vecAvailable: state.vecAvailable, resolvedConfig: state.resolvedConfig,
      sessionPipeline: state.sessionPipeline })); // deliberately host-absent: no fileSearchReader
    return host;
  };
  return { ...f, environment, native, nativeProvider, legacyNull: await legacy(null), legacyProvider: await legacy(provider),
    activation, state, provider, peerPath, watch };
}
type Host = ReturnType<typeof fakeHost>;
const invoke = async (host: Host, args: object) => text(await host.invoke('file_search', args, call()));
const observationSequence = (db: Database) => db.query<{ n: number }, []>(
  'SELECT coalesce(max(event_seq),0) AS n FROM file_search_observations').get()!.n;
const latestObservation = (db: Database) => JSON.parse(db.query<{ payload_json: string }, []>(
  'SELECT payload_json FROM file_search_observations ORDER BY event_seq DESC LIMIT 1').get()!.payload_json);

test('M2a T1/T5: real native file routes equal the host-absent tool; no main-thread FTS/KNN', async () => {
  const w = await world();
  // Instrument calibration: both paths on the already-open source see a real FTS query; a confusable SELECT does not.
  w.watch.start();
  const prepared = w.state.db!.prepare('SELECT count(*) AS n FROM project_files_fts WHERE project_files_fts MATCH ?');
  try { prepared.get(QUERY); } finally { prepared.finalize(); }
  w.state.db!.query('SELECT count(*) AS n FROM project_files_fts WHERE project_files_fts MATCH ?').get(QUERY);
  w.state.db!.query('SELECT 1').get();
  const calibrated = w.watch.stop();
  expect(calibrated.filter(r => heavy(r.sql)).map(r => r.method)).toEqual(expect.arrayContaining(['prepare', 'query']));
  expect(calibrated.some(r => r.sql === 'SELECT 1' && !heavy(r.sql))).toBe(true);

  for (const [native, legacy, provider] of [[w.native, w.legacyNull, false], [w.nativeProvider, w.legacyProvider, true]] as const) {
    for (const input of [{ query: QUERY }, { query: QUERY, project_ids: [PEER] }, { query: QUERY, cross_project: true }]) {
      const before = observationSequence(w.state.db!);
      w.watch.start();
      const actual = await invoke(native, input);
      const nativeSql = w.watch.stop();
      const nativeSequence = observationSequence(w.state.db!);
      expect(nativeSequence).toBeGreaterThan(before);
      const nativeObservation = latestObservation(w.state.db!);
      const result = JSON.parse(actual);
      expect(result.error).toBeUndefined();
      expect(result.results.length).toBe('cross_project' in input ? 2 : 1);
      expect(result.results.map((row: any) => row.chunk_content)).toEqual(expect.arrayContaining(
        'project_ids' in input ? [PEER_TEXT] : 'cross_project' in input ? [LOCAL_TEXT, PEER_TEXT] : [LOCAL_TEXT]));
      if (provider) expect(result.results.every((row: any) => row.match_type === 'hybrid')).toBe(true);
      expect(nativeSql.some(r => samePath(r.path, w.state.dbPath))).toBe(true);
      if ('project_ids' in input || 'cross_project' in input) expect(nativeSql.some(r => samePath(r.path, w.peerPath))).toBe(true);
      expect(nativeSql.filter(r => heavy(r.sql))).toEqual([]);

      w.watch.start();
      const control = await invoke(legacy, input);
      const controlSql = w.watch.stop();
      expect(observationSequence(w.state.db!)).toBeGreaterThan(nativeSequence);
      const controlObservation = latestObservation(w.state.db!);
      expect(actual).toBe(control); // complete formatted tool output, including order, scores and sources
      // Host output-limit facts differ; compare the search's recorded page, source and result facts, not host facts.
      for (const key of ['request', 'effective', 'sources', 'meaning_skipped', 'file_index', 'page', 'total_matches', 'truncated', 'error_code']) {
        expect(nativeObservation[key]).toEqual(controlObservation[key]);
      }
      expect(controlSql.some(r => heavy(r.sql) && /project_files_fts/i.test(r.sql))).toBe(true);
      if ('project_ids' in input || 'cross_project' in input) {
        expect(controlSql.some(r => samePath(r.path, w.peerPath) && heavy(r.sql))).toBe(true);
      }
      if (provider) expect(controlSql.some(r => /\bchunk_embedding\s+MATCH\s/i.test(r.sql))).toBe(true);
    }
  }
}, 30000);

test('M2a with release M: indexing off never reads or dispatches the home leg, but searches an eligible peer', async () => {
  const w = await world([]);
  // Keep actual indexed rows on both homes, so a missing off gate would produce a local result.
  expect(w.state.db!.query('SELECT id FROM project_files LIMIT 1').get()).toBeTruthy();
  const read = spyOn(w.state.host!.searchReader!, 'read');
  cleanups.push(() => { read.mockRestore(); });
  for (const input of [{ query: QUERY }, { query: QUERY, cross_project: true }] as const) {
    read.mockClear();
    w.watch.start();
    const raw = await invoke(w.nativeProvider, input);
    const statements = w.watch.stop();
    expect(raw).toBe(await invoke(w.legacyProvider, input));
    const output = JSON.parse(raw);
    expect(output.error).toBeUndefined();
    expect(output.file_indexing).toMatch(/File indexing is off/);
    expect(statements.filter(r => samePath(r.path, w.state.dbPath)
      && /\b(?:FROM|JOIN)\s+(?:project_file_manifest|project_files(?:_fts)?|vec_project_files\w*)\b/i.test(r.sql))).toEqual([]);
    if ('cross_project' in input) {
      expect(output.results.map((row: any) => row.chunk_content)).toEqual([PEER_TEXT]);
      expect(output.sources.not_searched).toEqual([expect.objectContaining({ reason: 'file_indexing_off' })]);
      expect(read.mock.calls.map(([job]) => job.db.route)).toEqual(['file-peer']);
    } else {
      expect(output.results).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    }
  }
});

test('L-13.3: a valid filtered miss keeps recorded watch loss on its own target without ranking or inference', async () => {
  const w = await world();
  const infer = spyOn(w.provider, 'embedQueryAttributed');
  const submit = spyOn(w.state.host!.searchReader!, 'read');
  cleanups.push(() => { infer.mockRestore(); submit.mockRestore(); });
  const input = { query: QUERY, file_path_pattern: 'new-unseen-note.md' };
  const since = '2026-11-20T18:00:00.000Z', reason = 'root_watch_error';
  expect(w.state.db!.query('SELECT 1 FROM project_file_manifest WHERE file_path=?').get(input.file_path_pattern)).toBeNull();
  const expected = { phase: 'ready', incomplete_source: true, exception_files: null, unresolved_scopes: 0,
    watch_lost: { since, reason }, note: expect.stringContaining('file changes since then may have been missed') };
  for (const lost of [false, true]) {
    if (lost) expect(markFileWatchLost(w.state.db!, reason, since)).toBe(true);
    for (const [native, control] of [[w.native, w.legacyNull], [w.nativeProvider, w.legacyProvider]] as const) {
      for (const args of [input, { ...input, cross_project: true }, { ...input, project_ids: [PEER] }]) {
        submit.mockClear();
        const actual = await invoke(native, args);
        if (native === w.native && args === input) expect(submit).toHaveBeenCalledTimes(1); // Word-only local precheck inside the Worker.
        else expect(submit).not.toHaveBeenCalled();
        w.watch.start();
        const baseline = await invoke(control, args);
        const sql = w.watch.stop();
        expect(actual).toBe(baseline);
        expect(sql.filter(r => /\b(?:FROM|JOIN)\s+(?:project_file_manifest|project_files(?:_fts)?|vec_project_files\w*)\b/i.test(r.sql))
          .every(r => /^SELECT EXISTS\(SELECT m\.id FROM project_file_manifest m WHERE m\.file_path GLOB \?\) AS found$/.test(r.sql))).toBe(true);
        expect(sql.some(r => /SELECT EXISTS\(SELECT m\.id FROM project_file_manifest/.test(r.sql))).toBe(true);
        const out = JSON.parse(actual);
        expect(out.results).toEqual([]);
        expect(out.total_matches).toBe(0);
        expect(out.sources?.not_searched).toBeUndefined();
        const homeCoverage = out.sources ? out.sources.searched.find((p: { project_id: string }) => p.project_id !== PEER)?.file_index : out.file_index;
        if (lost && !('project_ids' in args)) expect(homeCoverage).toEqual(expected);
        else expect(homeCoverage).toBeUndefined();
        if (out.sources) expect(out.sources.searched.find((p: { project_id: string }) => p.project_id === PEER)?.file_index).toBeUndefined();
      }
    }
  }
  expect(infer).not.toHaveBeenCalled();
}, 30000);

test('M2a T5: registerTools with state.host absent refuses local, named and all; no synchronous fallback', async () => {
  const w = await world();
  for (const embeddingProvider of [null, w.provider]) {
    const missing = fakeHost(w.directory);
    await registerTools(missing, w.activation, { ...w.state, host: undefined, embeddingProvider }, w.environment);
    w.provider.embedQueryCalls = [];
    for (const input of [{ query: QUERY }, { query: QUERY, project_ids: [PEER] }, { query: QUERY, cross_project: true }]) {
      w.watch.start();
      const result = JSON.parse(await invoke(missing, input));
      const statements = w.watch.stop();
      expect(result.error).toContain('SEARCH_READER_UNAVAILABLE: native search reader binding is missing');
      expect(result.results).toBeUndefined();
      expect(statements.filter(r => heavy(r.sql))).toEqual([]);
    }
    expect(w.provider.embedQueryCalls).toEqual([]);
  }
  expect(JSON.parse(await invoke(w.native, { query: QUERY })).results[0].chunk_content).toBe(LOCAL_TEXT);
}, 30000);

test('M2a T13: envelope rejects before inference and scope; category remains a healthy string filter', async () => {
  const w = await world(), resolveScope = spyOn(scope, 'resolveSearchScope');
  cleanups.push(() => resolveScope.mockRestore());
  // Positive control for the scope and inference instruments, and the inclusive upper edge.
  const upper = { query: QUERY, cross_project: true, max_results: 200 };
  const actualUpper = await invoke(w.nativeProvider, upper);
  expect(resolveScope).toHaveBeenCalled(); expect(w.provider.embedQueryCalls.length).toBeGreaterThan(0);
  expect(JSON.parse(actualUpper).results).toHaveLength(2);
  expect(actualUpper).toBe(await invoke(w.legacyProvider, upper));
  const lower = { query: QUERY, max_results: 1 };
  const actualLower = await invoke(w.nativeProvider, lower);
  expect(JSON.parse(actualLower).results).toHaveLength(1);
  expect(actualLower).toBe(await invoke(w.legacyProvider, lower));
  for (const max_results of [201, 0, -1, 2.5]) {
    resolveScope.mockClear(); w.provider.embedQueryCalls = [];
    const result = JSON.parse(await invoke(w.nativeProvider, { query: QUERY, cross_project: true, max_results }));
    expect(result.error).toContain('SEARCH_REQUEST_UNSUPPORTED: max_results must be a whole number from 1 to 200');
    expect(resolveScope).not.toHaveBeenCalled(); expect(w.provider.embedQueryCalls).toEqual([]);
  }
  const oldZero = JSON.parse(await invoke(w.legacyNull, { query: QUERY, max_results: 0 }));
  expect(oldZero.error).toBeUndefined(); expect(oldZero.results).toEqual([]);
  for (const [native, legacy] of [[w.native, w.legacyNull], [w.nativeProvider, w.legacyProvider]] as const) {
    w.provider.embedQueryCalls = [];
    const input = { query: QUERY, file_category: 'not-a-real-category' };
    const actual = await invoke(native, input);
    expect(actual).toBe(await invoke(legacy, input));
    const result = JSON.parse(actual);
    expect(result.error).toBeUndefined(); expect(result.results).toEqual([]);
    expect(w.provider.embedQueryCalls).toEqual([]);
  }
}, 30000);

/** Controlled-reader integration, not a real Worker: real registration/scope/merge with a manually queued reply. */
class FakeWorker {
  listeners = new Map<string, Array<(event: any) => void>>();
  posts: any[] = [];
  addEventListener(name: string, callback: (event: any) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), callback]);
  }
  postMessage(job: unknown) { this.posts.push(job); }
  unref() {}
  emit(data: unknown) { for (const callback of this.listeners.get('message') ?? []) callback({ data }); }
  ready() { this.emit({ protocol: 1, closure: SEARCH_READER_CLOSURE, ready: true }); }
  reply(id: number, result: object, collect = false) {
    this.emit({ id, ok: true, ms: 0, output: { result, ...(collect ? { outcomes: [['keyword', true]] } : {}) } });
  }
}
async function microtasksUntil(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) await Promise.resolve();
  expect(condition()).toBe(true);
}

test('M2a observation projection: keep a Worker error for the caller but never in storage', async () => {
  const w = await world();
  const home = JSON.parse(await invoke(w.legacyNull, { query: QUERY }));
  expect(home.results[0].chunk_content).toBe(LOCAL_TEXT);
  const worker = new FakeWorker(), reader = new SearchReader(SEARCH_READER_CLOSURE, () => worker as unknown as Worker);
  const binding = bindSearchReader(w.activation, reader), host = fakeHost(w.directory);
  await registerTools(host, w.activation, { ...w.state, host: { ...w.state.host!, searchReader: binding } }, w.environment);
  const before = observationSequence(w.state.db!), priorSlice = LOOP_YIELD.sliceMs;
  LOOP_YIELD.sliceMs = 1e9;
  const canary = 'SYNTHETIC_PRIVATE_WORKER_ERROR_CANARY';
  const controller = new AbortController();
  const request = host.invoke('file_search', { query: QUERY, cross_project: true }, call('ses_worker_detail', 'state-manager', controller)).then(text);
  try {
    await microtasksUntil(() => reader.status().state === 'starting'); worker.ready();
    await microtasksUntil(() => worker.posts.length === 1);
    expect(worker.posts[0].db.route).toBe('file-own'); worker.reply(worker.posts[0].id, home, true);
    await microtasksUntil(() => worker.posts.length === 2);
    expect(worker.posts[1].db.route).toBe('file-peer');
    worker.emit({ id: worker.posts[1].id, ok: false, code: 'SEARCH_READER_FAILED', message: canary });
    const answer = JSON.parse(await request);
    expect(answer.results.map((r: any) => r.chunk_content)).toEqual([LOCAL_TEXT]);
    const { detail, ...disclosed } = answer.sources.not_searched[0];
    expect(disclosed).toMatchObject({ project_id: PEER, reason: 'search_reader' });
    expect(detail).toBe(`SEARCH_READER_FAILED: ${canary}`);
    expect(observationSequence(w.state.db!)).toBe(before + 1);
    const retained = latestObservation(w.state.db!);
    // The storage-only strip mutation must fail here: the fixture has already proved the text reached the caller.
    expect(JSON.stringify(retained)).not.toContain(canary);
    expect(retained.sources.not_searched).toEqual([disclosed]);
  } finally {
    LOOP_YIELD.sliceMs = priorSlice; controller.abort();
    if (reader.status().state === 'starting') worker.ready();
    if (reader.running) worker.reply(reader.running.id, { results: [], total_matches: 0, truncated: false });
    await Promise.allSettled([request]);
  }
}, 30000);

test.each(['queued', 'running'] as const)('M2a T1m: %s peer registration change refuses stale work but preserves searched home (controlled reader)', async phase => {
  const w = await world();
  const homeResult = JSON.parse(await invoke(w.native, { query: QUERY }));
  expect(homeResult.results[0].chunk_content).toBe(LOCAL_TEXT);
  const peerResult = JSON.parse(await invoke(w.legacyNull, { query: QUERY, project_ids: [PEER] }));
  expect(peerResult.results[0].chunk_content).toBe(PEER_TEXT);
  const worker = new FakeWorker(), reader = new SearchReader(SEARCH_READER_CLOSURE, () => worker as unknown as Worker);
  const binding = bindSearchReader(w.activation, reader), host = fakeHost(w.directory);
  await registerTools(host, w.activation, { ...w.state, host: { ...w.state.host!, searchReader: binding } }, w.environment);
  const priorSlice = LOOP_YIELD.sliceMs; LOOP_YIELD.sliceMs = 1e9;
  const controller = new AbortController(), blockerController = new AbortController();
  let request: Promise<string> | undefined, blocker: Promise<unknown> | undefined;
  try {
    request = host.invoke('file_search', { query: QUERY, cross_project: true }, call('ses_race', 'state-manager', controller)).then(text);
    await microtasksUntil(() => reader.status().state === 'starting');
    worker.ready();
    await microtasksUntil(() => worker.posts.length === 1);
    expect(worker.posts[0].db.route).toBe('file-own');
    worker.reply(worker.posts[0].id, homeResult, true);
    if (phase === 'queued') {
      // Occupy the single reader before the all-scope continuation can dispatch its peer.
      blocker = binding.read({ kind: 'test-hold', db: { path: w.state.dbPath, route: 'file-own' },
        input: { projectId: 'fixture-blocker', ms: 0 } }, blockerController.signal, () => {});
      await microtasksUntil(() => reader.queue.length === 1 && worker.posts.length === 2);
      expect(reader.queue[0]!.job.db.route).toBe('file-peer');
      w.state.federationDb!.query('UPDATE projects SET active=0 WHERE id=?').run(PEER);
      worker.reply(worker.posts[1].id, { results: [], total_matches: 0, truncated: false });
      await blocker;
    } else {
      await microtasksUntil(() => worker.posts.length === 2);
      expect(worker.posts[1].db.route).toBe('file-peer');
      // Another registration now points to a different file while the old lease is still held.
      w.state.federationDb!.query("UPDATE projects SET db_relative='replacement.db' WHERE id=?").run(PEER);
      worker.reply(worker.posts[1].id, peerResult, true);
    }
    const result = JSON.parse(await request);
    expect(worker.posts).toHaveLength(2); // queued: no revoked dispatch; running: no replay
    expect(result.results.map((row: any) => row.chunk_content)).toEqual([LOCAL_TEXT]);
    expect(result.sources.searched).toHaveLength(1);
    expect(result.sources.not_searched).toEqual([expect.objectContaining({ project_id: PEER, reason: 'search_reader',
      detail: expect.stringContaining('SEARCH_READER_STALE') })]);
  } finally {
    LOOP_YIELD.sliceMs = priorSlice;
    controller.abort(); blockerController.abort();
    if (reader.status().state === 'starting') worker.ready();
    if (reader.running) worker.reply(reader.running.id, { results: [], total_matches: 0, truncated: false });
    await Promise.allSettled([...(request ? [request] : []), ...(blocker ? [blocker] : [])]);
  }
}, 30000);
