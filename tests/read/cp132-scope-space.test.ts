/**
 * CP-stm-132 minimum Part A: the scope-space record (state payload 6, file payload 3). Diagnostics only: every regime,
 * request space and page is decided exactly as before; these tests pin the record and its confusable negatives.
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 *   bun run test -- tests/read/cp132-scope-space.test.ts
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { majorityQualifiedSpace, mixedScopeSpace, type ScopeSpaceHome } from '../../src/core/scope-space.js';
import * as scopeModule from '../../src/core/search-scope.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { requestSpaceFor, requestSpaceWithScope } from '../../src/embedding/space-readers.js';
import { QWEN3_8B_ATTRIBUTION, LLAMA_SPACES } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { hybridSearch, type SearchCallObservation, type StateSearchPage } from '../../src/read/search.js';
import { owlCorpusReset } from '../../src/read/search-owl-corpus.js';
import * as production from '../../src/read/search-owl-production.js';
import { classifyStateSearch, type StateSearchHomeStatus } from '../../src/read/search-owl-production.js';
import type { StateSpaceStatus } from '../../src/embedding/state-vectors.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { addEntry, arrange, fake8b, fakeVector, migratedDb, Q, QWEN_MODEL_ID, resolverFor } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { executeFileSearchAsync, type FileRequestSpace } from '../../src/files/search.js';
import { fileSearchRegime } from '../../src/plugin/file-search-regime.js';
import { FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION } from '../../src/core/file-search-observation-schema.js';

const LOCAL = 'c1320000-0000-4000-8000-0000000000a1';
const OTHER = 'c1320000-0000-4000-8000-0000000000a2';
const GOOD = 'c1320000-0000-4000-8000-0000000000a3';
const CTX = { project_id: LOCAL, project_uuid: LOCAL, session_index: 1, current_phase: null };
const opened = new Set<Database>(), spies: { mockRestore(): void }[] = [];
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of opened) db.close(); opened.clear();
  accessor.resetStateVectorCache(); resetSpaceHealthForTests(); owlCorpusReset();
});

// ─── The pure record ─────────────────────────────────────────────────────────

const S8 = Q.spaceId, S4 = LLAMA_SPACES.find(space => space.spaceId !== Q.spaceId)?.spaceId ?? 'Qwen3-Embedding-4B/q8_0/tq1@other';
const NOMIC = 'nomic-embed-text-v1.5/fp16/tp1@0000000000000000';
const home = (projectId: string, active: string | null, qualified: boolean, unreadable?: string): ScopeSpaceHome =>
  ({ projectId, active, qualified, ...(unreadable !== undefined ? { unreadable } : {}) });

describe('CP-132 mixedScopeSpace: decision table', () => {
  test('null: one home, a shared qualified space, or a uniform pre-model scope', () => {
    expect(mixedScopeSpace([])).toBeNull();
    expect(mixedScopeSpace([home('a', NOMIC, false)])).toBeNull();
    expect(mixedScopeSpace([home('a', null, false, 'unavailable')])).toBeNull(); // one home is never a mixed scope
    expect(mixedScopeSpace([home('a', S8, true), home('b', S8, true), home('c', S8, true)])).toBeNull(); // all-8B
    expect(mixedScopeSpace([home('a', NOMIC, false), home('b', null, false)])).toBeNull(); // nomic/legacy only
  });
  test('an off-space home: the majority space, the homes that set it and the one that did not', () => {
    expect(mixedScopeSpace([home('a', S8, true), home('cli', NOMIC, false), home('c', S8, true)])).toEqual({
      space: S8, set_by: ['a', 'c'], off_space: [{ project_id: 'cli', space: NOMIC }], unreadable: [] });
    expect(mixedScopeSpace([home('a', S8, true), home('b', null, false)])).toEqual({
      space: S8, set_by: ['a'], off_space: [{ project_id: 'b', space: null }], unreadable: [] });
  });
  test('an unreadable home makes a mixed record even when every readable home shares the space', () => {
    expect(mixedScopeSpace([home('a', S8, true), home('x', null, false, 'unavailable')])).toEqual({
      space: S8, set_by: ['a'], off_space: [], unreadable: [{ project_id: 'x', reason: 'unavailable' }] });
    // No readable qualified home: the space is null and the readable home is listed with its own space.
    expect(mixedScopeSpace([home('a', NOMIC, false), home('x', null, false, 'error')])).toEqual({
      space: null, set_by: [], off_space: [{ project_id: 'a', space: NOMIC }], unreadable: [{ project_id: 'x', reason: 'error' }] });
    // An unreadable home is never in the space, whatever its flags say: listed unreadable, not set_by.
    expect(mixedScopeSpace([home('a', S8, true), home('x', S8, true, 'checking')])).toEqual({
      space: S8, set_by: ['a'], off_space: [], unreadable: [{ project_id: 'x', reason: 'checking' }] });
  });
  test('two qualified spaces: the majority sets it; a tie goes to the lower space ID; unqualified 8B does not count', () => {
    expect(mixedScopeSpace([home('a', S4, true), home('b', S8, true), home('c', S8, true)])).toMatchObject({
      space: S8, set_by: ['b', 'c'], off_space: [{ project_id: 'a', space: S4 }] });
    const low = [S8, S4].sort()[0]!, high = [S8, S4].sort()[1]!;
    expect(majorityQualifiedSpace([home('a', high, true), home('b', low, true)])).toBe(low);
    expect(majorityQualifiedSpace([home('a', low, true), home('b', high, true)])).toBe(low);
    // An 8B space recorded active but not qualified for this reader is off-space, and does not vote.
    expect(mixedScopeSpace([home('a', S8, false), home('b', S4, true)])).toEqual({
      space: S4, set_by: ['b'], off_space: [{ project_id: 'a', space: S8 }], unreadable: [] });
    // An unreadable home never votes, whatever its flags say.
    expect(majorityQualifiedSpace([home('a', S4, true, 'error'), home('b', S8, true)])).toBe(S8);
  });
});

// ─── classifyStateSearch: the record beside an unchanged regime ──────────────

const space = (spaceId: string, role: 'active' | 'retained', qualified = true): StateSpaceStatus =>
  ({ spaceId, label: spaceId.split('@')[0]!, dims: spaceId === NOMIC ? 768 : 1024, role, qualified, hasPieces: spaceId !== NOMIC,
    leadPending: 0, longWithoutPieces: 0 });
const status = (projectId: string, spaces: StateSpaceStatus[] | null, reason: 'unavailable' | 'error' = 'unavailable'): StateSearchHomeStatus =>
  spaces ? { projectId, metadata: { ok: true, spaces }, availability: { available: true } }
    : { projectId, metadata: { ok: false, reason }, availability: { available: false } };
const on8b = (id: string) => status(id, [space(S8, 'active'), space(NOMIC, 'retained')]);
const onNomic = (id: string, retained8b = false) => status(id, [space(NOMIC, 'active'), ...(retained8b ? [space(S8, 'retained')] : [])]);

describe('CP-132 classifyStateSearch: scopeSpace is reported, never decides', () => {
  for (const queries of [{ owl: true, nomic: true }, { owl: false, nomic: true }, { owl: false, nomic: false }]) {
    test(`queries ${JSON.stringify(queries)}: regimes as before; the record only on a mixed scope`, () => {
      // All-8B homes that also keep a retained nomic family: an OWL scope, never mixed (the retained family is not off-space).
      const all8b = classifyStateSearch([on8b('a'), on8b('b')], queries);
      expect(all8b.scopeSpace).toBeUndefined(); expect(all8b.owlSpaceId).toBe(S8);
      // The cli case: one home active only in nomic.
      const cli = classifyStateSearch([on8b('a'), onNomic('cli'), on8b('c')], queries);
      expect(cli.regime).toBe(queries.nomic ? 'b2c-nomic' : 'b2c-words');
      expect(cli.scopeSpace).toEqual({ space: S8, set_by: ['a', 'c'], off_space: [{ project_id: 'cli', space: NOMIC }], unreadable: [] });
      // Active nomic with a retained 8B family still sets no OWL scope today, so it is off-space with its active space.
      expect(classifyStateSearch([on8b('a'), onNomic('r', true)], queries).scopeSpace)
        .toEqual({ space: S8, set_by: ['a'], off_space: [{ project_id: 'r', space: NOMIC }], unreadable: [] });
      // An unopenable home: the metadata placeholder is listed with its reason; space_metadata_unavailable is unchanged.
      const lost = classifyStateSearch([on8b('a'), status('x', null)], queries);
      expect(lost.regime).toBe(queries.nomic ? 'b2c-nomic' : 'b2c-words');
      expect(lost.metadataUnavailable).toEqual([{ project_id: 'x', reason: 'unavailable' }]);
      expect(lost.scopeSpace).toEqual({ space: S8, set_by: ['a'], off_space: [], unreadable: [{ project_id: 'x', reason: 'unavailable' }] });
      // Uniform nomic and a single home are not mixed.
      expect(classifyStateSearch([onNomic('a'), onNomic('b')], queries).scopeSpace).toBeUndefined();
      expect(classifyStateSearch([onNomic('a')], queries).scopeSpace).toBeUndefined();
      expect(classifyStateSearch([status('x', null)], queries).scopeSpace).toBeUndefined();
    });
  }
  test('an unqualified active 8B home is off-space with its 8B ID', () => {
    const unqualified = status('u', [space(S8, 'active', false), space(NOMIC, 'retained')]);
    expect(classifyStateSearch([on8b('a'), unqualified], { owl: true, nomic: true }).scopeSpace)
      .toEqual({ space: S8, set_by: ['a'], off_space: [{ project_id: 'u', space: S8 }], unreadable: [] });
  });
});

// ─── Real dispatch over a real federation ───────────────────────────────────

type Role = '8b' | 'nomic' | 'retained-8b';
function identity(db: Database, id: string, name: string) {
  for (const [key, value] of [['project_uuid', id], ['project_id', name], ['project_name', name]])
    db.query('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key!, value!);
}
async function world(roles: Record<string, Role>) {
  const root = createIsolatedTestDir('cp132-scope-space-'), fed = own(openFederation(root));
  const homes = new Map<string, { db: Database; path: string }>();
  for (const [id, name] of [[LOCAL, 'local'], [OTHER, 'other'], [GOOD, 'good']] as const) {
    const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
    const path = join(dir, '.state', 'sams.db'), db = own(migratedDb(path)); identity(db, id, name);
    for (let i = 0; i < 20; i++) {
      const rowid = addEntry(db, `quillon fixture ${name} entry ${i}`);
      db.query('UPDATE state_entries SET entry_id=? WHERE id=?').run(`${id}:${rowid}`, rowid);
    }
    const role = roles[id] ?? '8b';
    if (role !== 'nomic') {
      arrange(db, 'state', role === '8b' ? 'active' : 'retained');
      const documents = fake8b();
      await drainSpaceFamilies(db, documents, { owner: 'cp132-scope-test', resolver: resolverFor(documents) });
    }
    homes.set(id, { db, path });
    if (id !== LOCAL) registerProject(fed, id, dir, name);
  }
  return { fed, homes, local: homes.get(LOCAL)!.db };
}
function queryProvider() {
  const p: EmbeddingProvider = { embeddingMode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID,
    embedDocument: async () => null, embedQuery: async () => null,
    embedQueryAttributed: async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION }) };
  tagSpaceProvider(p, Q.spaceId);
  spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
  return p;
}
async function invoke(w: Awaited<ReturnType<typeof world>>, p: EmbeddingProvider, input: Record<string, unknown> = {}) {
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] }, page: StateSearchPage = {};
  const plan = spyOn(production, 'prepareStateSearch'); spies.push(plan);
  const out = await hybridSearch(w.local, { query: 'quillon', cross_project: true, max_results: 100, ...input }, p, CTX,
    true, w.fed, undefined, undefined, undefined, observation, undefined, page);
  const selected = plan.mock.results.length ? await (plan.mock.results[0]!.value as ReturnType<typeof production.prepareStateSearch>) : undefined;
  return { out, observation, page, plan: selected };
}

describe('CP-132 dispatch: the call record on real homes', () => {
  test('all-8B homes keeping a retained nomic family: OWL, no record and no call reason', async () => {
    const w = await world({}), v = await invoke(w, queryProvider());
    expect(v.page.regime).toBe('owl');
    expect(v.observation.scope_space).toBeUndefined(); expect(v.observation.regime_reason).toBeUndefined();
    expect(v.plan!.scopeSpace).toBeUndefined();
  });

  for (const role of ['nomic', 'retained-8b'] as const) {
    test(`an off-space home (${role}): unchanged regime and target reasons; the call carries scope_space_mixed and the record`, async () => {
      const w = await world({ [OTHER]: role }), v = await invoke(w, queryProvider());
      // The 8B provider cannot serve the nomic query (space_mismatch): today's whole-call words fallback, unchanged.
      expect(v.page.regime).toBe('b2c-words'); expect(v.plan!.regime).toBe('b2c-words');
      expect(v.plan!.regimeReason).toEqual({ reason: 'space_mismatch' });
      expect(v.observation.regime).toBe('b2c-words');
      expect(v.observation.regime_reason).toEqual({ reason: 'scope_space_mixed' });
      const active = (accessor.stateSpaces(w.homes.get(OTHER)!.db) as StateSpaceStatus[]).find(s => s.role === 'active')?.spaceId ?? null;
      expect(v.observation.scope_space).toEqual({ space: Q.spaceId, set_by: [LOCAL, GOOD], off_space: [{ project_id: OTHER, space: active }], unreadable: [] });
      for (const target of v.observation.targets) expect(target.observation!.regime_reason).toEqual({ reason: 'space_mismatch' });
      expect(v.out.results.length).toBe(60);
    });
  }

  test('an unopenable home: listed unreadable; space_metadata_unavailable and the not-searched source are unchanged', async () => {
    const w = await world({}), p = queryProvider();
    const original = scopeModule.openSearchProject;
    spies.push(spyOn(scopeModule, 'openSearchProject').mockImplementation(project => project.id === OTHER ? null : original(project)));
    const v = await invoke(w, p);
    expect(v.page.regime).toBe('b2c-words');
    expect(v.out.space_metadata_unavailable).toEqual([{ project_id: OTHER, reason: 'unavailable' }]);
    expect(v.out.sources!.not_searched).toEqual([{ given: 'other', project_id: OTHER, project: 'other', reason: 'unavailable' }]);
    expect(v.observation.regime_reason).toEqual({ reason: 'scope_space_mixed' });
    expect(v.observation.scope_space).toEqual({ space: Q.spaceId, set_by: [LOCAL, GOOD], off_space: [], unreadable: [{ project_id: OTHER, reason: 'unavailable' }] });
  });

  test('a one-home federated call and a local call never carry the record', async () => {
    const w = await world({ [OTHER]: 'nomic' }), p = queryProvider();
    const named = await invoke(w, p, { project_ids: [LOCAL] });
    expect(named.page.regime).toBe('owl'); expect(named.observation.scope_space).toBeUndefined();
    const offOnly = await invoke(w, p, { project_ids: [OTHER] });
    expect(offOnly.observation.scope_space).toBeUndefined(); expect(offOnly.observation.regime_reason).not.toEqual({ reason: 'scope_space_mixed' });
    const local = await invoke(w, p, { cross_project: false });
    expect(local.observation.scope_space).toBeUndefined();
  });

  test('a reused observation holder drops an earlier call\'s record', async () => {
    const w = await world({ [OTHER]: 'nomic' }), p = queryProvider();
    const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] };
    await hybridSearch(w.local, { query: 'quillon', cross_project: true }, p, CTX, true, w.fed, undefined, undefined, undefined, observation);
    expect(observation.scope_space).toBeDefined();
    await hybridSearch(w.local, { query: 'quillon', cross_project: false }, p, CTX, true, w.fed, undefined, undefined, undefined, observation);
    expect(observation.scope_space).toBeUndefined(); expect(observation.regime_reason).toBeUndefined();
  });
});

// ─── Files: the request space and its record ────────────────────────────────

describe('CP-132 files: requestSpaceWithScope', () => {
  test('same answer as requestSpaceFor; a record only when the homes differ and one is on a llama space', () => {
    const a = own(migratedDb()), b = own(migratedDb()), c = own(migratedDb());
    arrange(a, 'files', 'active'); arrange(b, 'files', 'active'); arrange(c, 'files', 'retained');
    const homes = (...dbs: Array<[Database, string]>) => dbs.map(([db, projectId]) => ({ db, projectId }));
    const legacy = c.query<{ active_space: string | null }, []>("SELECT active_space FROM vector_consumers WHERE consumer='files'").get()!.active_space;
    for (const set of [homes([a, 'a']), homes([a, 'a'], [b, 'b']), homes([a, 'a'], [c, 'c']), homes([c, 'c']), homes([a, 'a'], [b, 'b'], [c, 'c'])]) {
      expect(requestSpaceWithScope(set, 'files').space).toBe(requestSpaceFor(set.map(h => h.db), 'files'));
    }
    expect(requestSpaceWithScope(homes([a, 'a'], [b, 'b']), 'files').scope).toBeNull(); // all on the 8B (nomic retained)
    expect(requestSpaceWithScope(homes([c, 'c'], [own(migratedDb()), 'd']), 'files').scope).toBeNull(); // nomic only
    expect(requestSpaceWithScope(homes([a, 'a'], [c, 'c'], [b, 'b']), 'files').scope).toEqual({
      space: Q.spaceId, set_by: ['a', 'b'], off_space: [{ project_id: 'c', space: legacy }], unreadable: [] });
  });

  test('executeFileSearchAsync reports off_space only on a mixed scope; the request space is unchanged; payload 3 keeps it', async () => {
    const w = await world({});
    arrange(w.homes.get(LOCAL)!.db, 'files', 'active'); arrange(w.homes.get(GOOD)!.db, 'files', 'active'); // OTHER stays on its legacy files table
    const p = queryProvider(), seen: FileRequestSpace[] = [];
    const run = (input: Record<string, unknown>) => executeFileSearchAsync(w.local, { query: 'quillon', cross_project: true, ...input } as never, p,
      { project_id: LOCAL }, w.fed, undefined, undefined, request => seen.push(request));
    await run({});
    const legacy = w.homes.get(OTHER)!.db.query<{ s: string | null }, []>("SELECT active_space AS s FROM vector_consumers WHERE consumer='files'").get()!.s;
    expect(seen.at(-1)).toEqual({ space: 'nomic', off_space: [{ project_id: OTHER, space: legacy }] });
    await run({ project_ids: [LOCAL, GOOD] });
    expect(seen.at(-1)!.off_space).toBeUndefined(); expect(seen.at(-1)!.space).toBe('qwen3-8b');
    // The recorder keeps `request` (with off_space) even where no searched home is active in the 8B.
    const regime = fileSearchRegime(w.homes.get(OTHER)!.db, w.fed, OTHER, null, { space: 'nomic', off_space: [{ project_id: 'x', space: null }] });
    expect(regime.request).toEqual({ space: 'nomic', off_space: [{ project_id: 'x', space: null }] });
    expect('request' in fileSearchRegime(w.homes.get(OTHER)!.db, w.fed, OTHER, null, { space: 'nomic' })).toBe(false);
    expect(FILE_SEARCH_OBSERVATION_PAYLOAD_VERSION).toBe(3);
  });

  test('an off-space home in scope sets nothing when the call\'s filters exclude its files (the status files sentence\'s condition)', async () => {
    const w = await world({});
    arrange(w.homes.get(LOCAL)!.db, 'files', 'active'); arrange(w.homes.get(GOOD)!.db, 'files', 'active'); // OTHER: legacy files table
    const file = (id: string, category: string) => w.homes.get(id)!.db.query(
      "INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,file_category) VALUES (?, 'h', 0, 1, ?)").run(`${category}.md`, category);
    file(LOCAL, 'spec'); file(GOOD, 'spec'); file(OTHER, 'config');
    const p = queryProvider(), seen: FileRequestSpace[] = [];
    const run = (input: Record<string, unknown>) => executeFileSearchAsync(w.local, { query: 'quillon', cross_project: true, ...input } as never, p,
      { project_id: LOCAL }, w.fed, undefined, undefined, request => seen.push(request));
    await run({ file_category: 'spec' }); // OTHER is in scope but has no matching file: the 8B request, no off_space
    expect(seen.at(-1)).toEqual({ space: 'qwen3-8b' });
    await run({}); // the same scope, OTHER's file now matches: nomic, with OTHER off-space
    expect(seen.at(-1)!.space).toBe('nomic'); expect(seen.at(-1)!.off_space!.map(h => h.project_id)).toEqual([OTHER]);
  });
});
