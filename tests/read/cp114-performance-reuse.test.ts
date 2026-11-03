/** CP114 behavior-preserving performance fixes: snapshot witnesses and explicit invocation-owned numeric reuse. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadExtensions } from '../../src/core/database.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { SearchLeaseDatabase } from '../../src/core/search-scope.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import type { StateVectorRead, StateVectors } from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { QWEN3_8B_ATTRIBUTION, storeVector } from '../../src/embedding/vector-space.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { drainSpaceFamilies, storePieceSet } from '../../src/lifecycle/space-migration.js';
import { collectOwlPhase1, hybridSearch, searchStateProject, type StateSearchPage } from '../../src/read/search.js';
import { OWL_CORPUS, OwlCorpusCall, owlCorpusEnsure, owlCorpusMemory, owlCorpusReset, type OwlNarrowRow } from '../../src/read/search-owl-corpus.js';
import { withSearchReadSnapshot } from '../../src/read/search-experiment.js';
import { owlEntryModel, owlNulls, type OwlEntryText } from '../../src/read/search-owl.js';
import * as production from '../../src/read/search-owl-production.js';
import { OwlCosineReuse, OWL_PRODUCTION_8B, owlUnitQuery, productionOwlCosines, type OwlProductionInput, type StateSearchPlan } from '../../src/read/search-owl-production.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, QWEN_MODEL_ID, resolverFor, set8b, sha } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const opened = new Set<Database>(), spies: { mockRestore(): void }[] = [];
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
const close = (db: Database) => { db.close(); opened.delete(db); };
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of opened) db.close(); opened.clear();
  accessor.resetStateVectorCache(); owlCorpusReset(); resetSpaceHealthForTests(); OWL_CORPUS.mode = 'token';
});

const textOf = (content: string): OwlEntryText => ({ entry_id: 'unit:1', title: 'quillon', summary: null,
  subject: null, section: null, tags: null, triggers: null, content });
const contentOf = (db: Database, id: number) => db.query<{ content: string }, [number]>('SELECT content FROM state_entries WHERE id=?').get(id)!.content;
function prepared(value: StateVectors | undefined, spaceId = 'unit-space', dims = 3): StateVectorRead {
  return { ok: true, spaceId, dims, get: () => value,
    counts: { requested: 1, lead: value?.lead ? 1 : 0, longWithPieces: value?.pieces ? 1 : 0, longWithoutPieces: 0, shaRefused: 0 } };
}
function unit() {
  const db = own(new Database(':memory:')), text = textOf(longText('quillon')), model = owlEntryModel(text, 'unit');
  const input: OwlProductionInput = { spaceId: 'unit-space', query: owlUnitQuery(Float32Array.of(1, 2, 3)) };
  const vectors = Float32Array.from(Array.from({ length: model.spans.length }, (_, i) => [...fakeVector(`piece ${i}`, 3)]).flat());
  const value: StateVectors = { contentSha256: sha(text.content), lead: fakeVector('lead', 3), pieces: {
    n: model.spans.length, vectors, spans: Uint32Array.from(model.spans.flatMap(s => [s.start, s.end])) } };
  const rows = [{ id: 1, contentSha256: value.contentSha256, model }];
  return { db, text, model, input, value, rows, read: prepared(value) };
}

test('prepared IDs-only read: matching caller SHA serves both arms; mismatching SHA withholds BOTH', () => {
  const f = unit(), reuse = new OwlCosineReuse();
  const good = productionOwlCosines(f.db, f.input, f.rows, f.read, reuse);
  expect(good.leads.size).toBe(1); expect(good.pieces.get(1)!.length).toBeGreaterThan(1);
  const bad = productionOwlCosines(f.db, f.input, [{ ...f.rows[0]!, contentSha256: sha('different raw body') }], f.read, reuse);
  expect(bad.leads.size).toBe(0); expect(bad.pieces.size).toBe(0);
  expect(bad.spanRefused).toBe(0);
  expect(productionOwlCosines(f.db, f.input, f.rows, f.read, reuse).pieces.get(1)).not.toBe(good.pieces.get(1));
});

test('valid cross-phase numeric reuse returns the same Float64 piece result; no opt-in means fresh equal values', () => {
  const f = unit(), reuse = new OwlCosineReuse();
  const vectorBytes = Buffer.from(f.value.pieces!.vectors.buffer).toString('hex');
  const first = productionOwlCosines(f.db, f.input, f.rows, f.read, reuse);
  const second = productionOwlCosines(f.db, f.input, f.rows, prepared(f.value), reuse);
  expect(second.pieces.get(1)).toBeInstanceOf(Float64Array);
  expect(second.pieces.get(1)).toBe(first.pieces.get(1)); expect(second.leads).toEqual(first.leads);
  const raw = productionOwlCosines(f.db, f.input, f.rows, f.read);
  expect(raw.pieces.get(1)).not.toBe(first.pieces.get(1)); expect(raw).toEqual(first);
  expect(Buffer.from(f.value.pieces!.vectors.buffer).toString('hex')).toBe(vectorBytes);
});

for (const change of ['model', 'query', 'db', 'row-id', 'space', 'lead', 'pieces', 'spans'] as const) {
  test(`numeric reuse rejects a changed ${change} identity despite equal SHA and bytes`, () => {
    const f = unit(), reuse = new OwlCosineReuse();
    const first = productionOwlCosines(f.db, f.input, f.rows, f.read, reuse);
    const db = change === 'db' ? own(new Database(':memory:')) : f.db;
    const input = change === 'query' ? { ...f.input, query: f.input.query!.slice() }
      : change === 'space' ? { ...f.input, spaceId: 'other-space' } : f.input;
    const rows = change === 'model' ? [{ ...f.rows[0]!, model: owlEntryModel(f.text, 'unit') }]
      : change === 'row-id' ? [{ ...f.rows[0]!, id: 2 }] : f.rows;
    const value = { ...f.value, ...(change === 'lead' ? { lead: f.value.lead!.slice() } : {}),
      pieces: { ...f.value.pieces!, ...(change === 'pieces' ? { vectors: f.value.pieces!.vectors.slice() } : {}),
        ...(change === 'spans' ? { spans: f.value.pieces!.spans.slice() } : {}) } };
    const second = productionOwlCosines(db, input, rows, prepared(value, input.spaceId), reuse);
    const id = rows[0]!.id;
    expect(second.pieces.get(id)).not.toBe(first.pieces.get(1)); expect(second.pieces.get(id)).toEqual(first.pieces.get(1));
    expect(second.leads.get(id)).toBe(first.leads.get(1)); expect(second.reason).toBeUndefined(); expect(second.spanRefused).toBe(0);
  });
}

for (const failure of ['refused', 'missing', 'space', 'dimensions', 'no-query'] as const) {
  test(`an intervening ${failure} read cannot resurrect an earlier phase's result`, () => {
    const f = unit(), reuse = new OwlCosineReuse();
    const first = productionOwlCosines(f.db, f.input, f.rows, f.read, reuse);
    const read = failure === 'refused' ? { ok: false as const, reason: 'checking' as const }
      : failure === 'missing' ? prepared(undefined) : failure === 'space' ? prepared(f.value, 'wrong-space')
      : failure === 'dimensions' ? prepared(f.value, f.input.spaceId, 4) : f.read;
    const bad = productionOwlCosines(f.db, failure === 'no-query' ? { ...f.input, query: null } : f.input, f.rows, read, reuse);
    expect(bad.leads.size).toBe(0); expect(bad.pieces.size).toBe(0);
    expect(productionOwlCosines(f.db, f.input, f.rows, f.read, reuse).pieces.get(1)).not.toBe(first.pieces.get(1));
  });
}

for (const invalid of ['count', 'vectors', 'spans-count', 'span-boundary'] as const) {
  test(`complete piece validation still refuses ${invalid} before any cached piece result`, () => {
    const f = unit(), reuse = new OwlCosineReuse();
    productionOwlCosines(f.db, f.input, f.rows, f.read, reuse);
    const p = f.value.pieces!, changed = { ...p };
    if (invalid === 'count') changed.n++;
    if (invalid === 'vectors') changed.vectors = p.vectors.slice(1);
    if (invalid === 'spans-count') changed.spans = p.spans.slice(2);
    if (invalid === 'span-boundary') { changed.spans = p.spans.slice(); changed.spans[0] = 1; }
    const result = productionOwlCosines(f.db, f.input, f.rows, prepared({ ...f.value, pieces: changed }), reuse);
    expect(result.leads.size).toBe(1); expect(result.pieces.size).toBe(0); expect(result.spanRefused).toBe(1);
  });
}

const UUID = 'c1140000-0000-4000-8000-0000000000e1', OTHER = 'c1140000-0000-4000-8000-0000000000e2';
const CTX = { project_id: 'owlperf', project_uuid: UUID, session_index: 25, current_phase: null };
async function home(path = ':memory:', uuid = UUID) {
  const db = own(migratedDb(path));
  for (const [key, value] of [['project_id', 'owlperf'], ['project_name', 'owlperf'], ['project_uuid', uuid]])
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
  const ids = Array.from({ length: 20 }, (_, i) => {
    const id = addEntry(db, i === 0 ? longText('quillon gantry') : `quillon ordinary fixture ${i}`);
    db.query('UPDATE state_entries SET entry_id=?, title=? WHERE id=?').run(`${uuid}:${i + 1}`, `note ${i}`, id); return id;
  });
  arrange(db, 'state', 'active'); const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'cp114-performance-test', resolver: resolverFor(provider) });
  const input = { spaceId: Q.spaceId, query: owlUnitQuery(fakeVector('quillon')) };
  const plan: StateSearchPlan = { regime: 'owl', query: { vector: fakeVector('quillon'), space: Q }, owl: input };
  return { db, ids, input, plan };
}
function reopen(path: string) {
  const db = own(new SearchLeaseDatabase(path, { readonly: true })); expect(loadExtensions(db).vecLoaded).toBe(true); return db;
}
/** Calls the real corpus + accessor in one actual snapshot. No witness is retained by this helper between calls. */
function corpusRows(db: Database, witness: 'live' | 'none' | 'invalid' | 'missing' = 'live') {
  owlCorpusEnsure(db);
  return withSearchReadSnapshot(db, () => {
    const rows = db.query<OwlNarrowRow, []>('SELECT id, entry_id, subject_id, section, tags, triggers FROM state_entries ORDER BY id').all();
    const meta = new Map(db.query<{ key: string; value: string }, []>("SELECT key,value FROM project_meta WHERE key IN ('project_uuid','project_id','project_name')").all().map(r => [r.key, r.value]));
    const project = meta.get('project_id') ?? meta.get('project_name')!;
    const read = accessor.readStateVectors(db, Q.spaceId, rows.map(({ id }) => ({ id })));
    const supplied = witness === 'none' ? undefined : read.ok && (witness === 'invalid' || witness === 'missing')
      ? { ...read, get: (id: number) => id === rows[0]!.id ? witness === 'missing' ? undefined : { ...read.get(id)!, contentSha256: '' } : read.get(id) } : read;
    const corpus = new OwlCorpusCall(db, db.filename, project, text => owlEntryModel(text, project), meta.get('project_uuid')!);
    try { return { rows: corpus.rows(rows, supplied), read, trusted: corpus.trusted, token: corpus.token }; }
    finally { corpus.finish(); }
  });
}
async function page(db: Database, plan: StateSearchPlan, mode: 'token' | 'off' = 'token') {
  OWL_CORPUS.mode = mode;
  const p: StateSearchPage = {};
  try {
    const out = await searchStateProject(db, { query: 'quillon gantry', max_results: 10 }, null, CTX, true, null, undefined, undefined,
      { family: 'b2c' }, { plan, page: p });
    return JSON.stringify({ out: { ...out, results: out.results.map(r => ({ ...r, staleness_days: undefined })) }, page: p.owl });
  } finally { OWL_CORPUS.mode = 'token'; }
}

test('reopened unchanged witness avoids body hashes; missing/invalid/unavailable witnesses take the calibrated raw path', async () => {
  const root = createIsolatedTestDir('cp114-witness-'), path = join(root, 'sams.db'), f = await home(path);
  const first = corpusRows(f.db); expect(OWL_CORPUS.stats.bodyHashes).toBeGreaterThan(0);
  for (const witness of ['live', 'none', 'invalid', 'missing'] as const) {
    const db = reopen(path), before = { ...OWL_CORPUS.stats }, got = corpusRows(db, witness);
    expect(got.trusted).toBe(false); expect(got.token).not.toBeNull();
    expect(got.rows.every((r, i) => r.model === first.rows[i]!.model)).toBe(true);
    const raw = witness === 'none' ? f.ids.length : witness === 'live' ? 0 : 1;
    expect(OWL_CORPUS.stats.bodyHashes - before.bodyHashes).toBe(raw);
    expect(OWL_CORPUS.stats.witnessed - before.witnessed).toBe(f.ids.length - raw);
    close(db);
  }
  f.db.exec(`DROP TRIGGER vp_${set8b('state').lead}_content`);
  const db = reopen(path), before = { ...OWL_CORPUS.stats }, got = corpusRows(db);
  expect(got.read).toEqual({ ok: false, reason: 'checking' });
  expect(OWL_CORPUS.stats.bodyHashes - before.bodyHashes).toBe(f.ids.length);
  expect(OWL_CORPUS.stats.witnessed).toBe(before.witnessed);
  expect(await page(db, f.plan)).toBe(await page(db, f.plan, 'off'));
});

test('a separately opened writer commits same-version content: old model/vector refused, output equals uncached', async () => {
  const root = createIsolatedTestDir('cp114-foreign-content-'), path = join(root, 'sams.db'), f = await home(path);
  const first = corpusRows(f.db), beforePage = await page(f.db, f.plan);
  const unchanged = reopen(path); expect(corpusRows(unchanged).rows[0]!.model).toBe(first.rows[0]!.model); close(unchanged);
  const writer = own(new Database(path)); expect(loadExtensions(writer).vecLoaded).toBe(true);
  const version = writer.query<{ version: number }, [number]>('SELECT version FROM state_entries WHERE id=?').get(f.ids[0]!)!.version;
  writer.query('UPDATE state_entries SET content=? WHERE id=?').run('entirely different nonmatching body', f.ids[0]!);
  expect(writer.query<{ version: number }, [number]>('SELECT version FROM state_entries WHERE id=?').get(f.ids[0]!)!.version).toBe(version);
  close(writer);
  const db = reopen(path), got = corpusRows(db);
  expect(got.rows[0]!.model).not.toBe(first.rows[0]!.model);
  expect(got.read.ok && got.read.get(f.ids[0]!)!.lead).toBeNull();
  expect(got.read.ok && got.read.get(f.ids[0]!)!.pieces).toBeNull();
  expect(got.rows[0]!.contentSha256).toBe(sha('entirely different nonmatching body'));
  const currentPage = await page(db, f.plan); expect(currentPage).not.toBe(beforePage);
  expect(currentPage).toBe(await page(db, f.plan, 'off'));
});

test('same-content foreign reembedding returns fresh immutable arrays and different cosines, despite unchanged model/SHA', async () => {
  const root = createIsolatedTestDir('cp114-reembed-'), path = join(root, 'sams.db'), f = await home(path);
  const first = corpusRows(f.db), reuse = new OwlCosineReuse(), id = f.ids[0]!;
  const request = [{ id, model: first.rows[0]!.model, contentSha256: first.rows[0]!.contentSha256 }];
  const before = productionOwlCosines(f.db, f.input, request, first.read, reuse);
  if (!first.read.ok) throw new Error('fixture read refused');
  const old = first.read.get(id)!, oldLead = old.lead!.slice(), oldPieces = old.pieces!.vectors.slice();
  const writer = own(new Database(path)); expect(loadExtensions(writer).vecLoaded).toBe(true);
  const content = contentOf(writer, id), spans = splitBalancedSpans(content, 2048);
  writer.transaction(() => {
    expect(storeVector(writer, { table: set8b('state').lead, rowid: id, sourceText: content, vector: fakeVector('new lead'), attribution: QWEN3_8B_ATTRIBUTION,
      path: 'scalar', replace: true, mode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID }).stored).toBe(true);
    expect(storePieceSet(writer, set8b('state'), id, content, spans.map((_, i) => fakeVector(`new piece ${i}`)), spans.map(() => QWEN3_8B_ATTRIBUTION))).toEqual({ stored: true });
  })(); close(writer);
  const now = corpusRows(f.db); if (!now.read.ok) throw new Error('fixture read refused');
  expect(now.rows[0]!.model).toBe(first.rows[0]!.model); expect(now.read.get(id)!.contentSha256).toBe(old.contentSha256);
  expect(now.read.get(id)!.lead).not.toBe(old.lead); expect(now.read.get(id)!.pieces!.vectors).not.toBe(old.pieces!.vectors);
  const after = productionOwlCosines(f.db, f.input, request, now.read, reuse);
  expect(after.leads.get(id)).not.toBe(before.leads.get(id)); expect(after.pieces.get(id)).not.toEqual(before.pieces.get(id));
  expect(after).toEqual(productionOwlCosines(f.db, f.input, request, now.read));
  expect(old.lead).toEqual(oldLead); expect(old.pieces!.vectors).toEqual(oldPieces);
});

for (const column of ['version', 'title', 'compact_summary', 'entry_id', 'subject_id', 'section', 'tags', 'triggers', 'project_id', 'project_name', 'project_uuid'] as const) {
  test(`live ${column} is not hidden by an unchanged content witness`, async () => {
    const root = createIsolatedTestDir('cp114-live-header-'), path = join(root, 'sams.db'), f = await home(path);
    if (column === 'project_name') f.db.exec("DELETE FROM project_meta WHERE key='project_id'"); // exercise the live name fallback
    const first = corpusRows(f.db), oldSha = first.rows[0]!.contentSha256;
    if (column.startsWith('project_')) f.db.query('UPDATE project_meta SET value=? WHERE key=?').run(column === 'project_uuid' ? OTHER : 'renamed', column);
    else if (column === 'version') f.db.query('UPDATE state_entries SET version=version+1 WHERE id=?').run(f.ids[0]!);
    else f.db.query(`UPDATE state_entries SET ${column}=? WHERE id=?`).run(column === 'entry_id' ? `${UUID}:999` : 'quillon altered', f.ids[0]!);
    const db = reopen(path), got = corpusRows(db);
    expect(got.rows[0]!.contentSha256).toBe(oldSha); expect(got.rows[0]!.model).not.toBe(first.rows[0]!.model);
    if (column.startsWith('project_')) expect(owlCorpusMemory().projects).toBe(2);
    expect(await page(db, f.plan)).toBe(await page(db, f.plan, 'off'));
  });
}

for (const change of ['content', 'reembedding'] as const) {
  test(`actual phase 2 rechecks a foreign ${change} commit after phase 1; no stale numeric reuse`, async () => {
    const root = createIsolatedTestDir('cp114-between-phases-'), path = join(root, 'sams.db'), f = await home(path), id = f.ids[0]!;
    const consumer = spyOn(production, 'productionOwlCosines'); spies.push(consumer);
    const tuning = { family: 'b2c' as const, owl: { params: OWL_PRODUCTION_8B, production: f.input, cosineReuse: new OwlCosineReuse(), meaning: true } };
    const p1 = collectOwlPhase1(f.db, { query: 'quillon gantry' }, tuning, null, undefined);
    const first = consumer.mock.results[0]!.value as production.OwlCosines;
    expect(first.pieces.get(id)).toBeDefined();
    const writer = own(new Database(path)); expect(loadExtensions(writer).vecLoaded).toBe(true);
    if (change === 'content') writer.query('UPDATE state_entries SET content=? WHERE id=?').run(longText('different body'), id);
    else {
      const content = contentOf(writer, id), spans = splitBalancedSpans(content, 2048);
      expect(storePieceSet(writer, set8b('state'), id, content, spans.map((_, i) => fakeVector(`phase two piece ${i}`)), spans.map(() => QWEN3_8B_ATTRIBUTION))).toEqual({ stored: true });
    }
    close(writer);
    const pooled = { nulls: owlNulls(p1.rows, OWL_PRODUCTION_8B.reference), N: p1.n };
    const run = async (mode: 'token' | 'off') => {
      OWL_CORPUS.mode = mode; const p: StateSearchPage = {};
      try {
        const out = await searchStateProject(f.db, { query: 'quillon gantry', max_results: 10 }, null, CTX, true, null, undefined, undefined,
          { ...tuning, owl: { ...tuning.owl, pooled } }, { plan: f.plan, page: p });
        return JSON.stringify({ out: { ...out, results: out.results.map(r => ({ ...r, staleness_days: undefined })) }, page: p.owl });
      } finally { OWL_CORPUS.mode = 'token'; }
    };
    const actual = await run('token'), second = consumer.mock.results[1]!.value as production.OwlCosines;
    if (change === 'content') { expect(second.leads.has(id)).toBe(false); expect(second.pieces.has(id)).toBe(false); }
    else { expect(second.pieces.get(id)).not.toBe(first.pieces.get(id)); expect(second.pieces.get(id)).not.toEqual(first.pieces.get(id)); }
    expect(actual).toBe(await run('off'));
  });
}

test('tokenless helper exclusion remains raw even with a valid accessor witness', async () => {
  const f = await home();
  f.db.exec('CREATE TEMP TABLE sams_owl114_gen (g INTEGER NOT NULL); INSERT INTO sams_owl114_gen VALUES(0)');
  corpusRows(f.db); const before = { ...OWL_CORPUS.stats }, got = corpusRows(f.db);
  expect(got.token).toBeNull(); expect(got.trusted).toBe(false);
  expect(OWL_CORPUS.stats.witnessed).toBe(before.witnessed);
  expect(OWL_CORPUS.stats.bodyHashes - before.bodyHashes).toBe(f.ids.length);
});

test('words-only production does not call the accessor just to optimize corpus words', async () => {
  const f = await home(), read = spyOn(accessor, 'readStateVectors'); spies.push(read);
  const plan: StateSearchPlan = { ...f.plan, regime: 'owl-words', query: { vector: null, space: null }, owl: { spaceId: Q.spaceId, query: null } };
  expect(JSON.parse(await page(f.db, plan)).out.results.length).toBeGreaterThan(0);
  expect(read).not.toHaveBeenCalled();
});

for (const route of ['transaction', 'replay', 'temp-shadow'] as const) {
  test(`production ${route} still bypasses retained corpus witnesses and equals the raw path`, async () => {
    const f = await home(); await page(f.db, f.plan);
    if (route === 'transaction') { f.db.exec('BEGIN'); f.db.query('UPDATE state_entries SET title=? WHERE id=?').run('changed quillon', f.ids[0]!); }
    if (route === 'temp-shadow') {
      f.db.exec('CREATE TEMP TABLE State_Entries AS SELECT * FROM main.state_entries');
      f.db.query('UPDATE temp.State_Entries SET title=? WHERE id=?').run('changed quillon', f.ids[0]!);
    }
    const before = { ...OWL_CORPUS.stats };
    const run = async (mode: 'token' | 'off') => {
      OWL_CORPUS.mode = mode; const p: StateSearchPage = {};
      try {
        const out = await searchStateProject(f.db, { query: 'quillon gantry', max_results: 10 }, null, CTX, true, null, undefined, undefined,
          { family: 'b2c', ...(route === 'replay' ? { asOf: '2099-01-01T00:00:00Z' } : {}) }, { plan: f.plan, page: p });
        expect(out.results.length).toBeGreaterThan(0);
        return JSON.stringify({ out: { ...out, results: out.results.map(r => ({ ...r, staleness_days: undefined })) }, page: p.owl });
      } finally { OWL_CORPUS.mode = 'token'; }
    };
    expect(await run('token')).toBe(await run('off'));
    expect(OWL_CORPUS.stats.witnessed).toBe(before.witnessed);
    expect(OWL_CORPUS.stats.trusted).toBe(before.trusted); expect(OWL_CORPUS.stats.validated).toBe(before.validated);
    if (route === 'transaction') { f.db.exec('ROLLBACK'); expect(await page(f.db, f.plan)).toBe(await page(f.db, f.plan, 'off')); }
  });
}

test('real federated dispatch revalidates each phase, reuses numbers only within its invocation, and immediately releases remote files', async () => {
  const root = createIsolatedTestDir('cp114-real-reuse-'), project = join(root, 'remote'); mkdirSync(join(project, '.state'), { recursive: true });
  const path = join(project, '.state', 'sams.db'), remote = await home(path, OTHER), local = own(migratedDb()), fed = own(openFederation(root));
  registerProject(fed, OTHER, project, 'owlperf'); close(remote.db); Bun.gc(true);
  const move = () => { renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path); }; move(); // fixture released before observation
  const p = fake8b(); p.embedQueryAttributed = async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
  tagSpaceProvider(p, Q.spaceId);
  spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
  const inSnapshot: boolean[] = [], original = accessor.readStateVectors;
  const consumer = spyOn(production, 'productionOwlCosines'), reader = spyOn(accessor, 'readStateVectors').mockImplementation((db, space, rows) => {
    if (rows.length) inSnapshot.push(db.inTransaction);
    return original(db, space, rows);
  }); spies.push(consumer, reader);
  const invoke = () => hybridSearch(local, { query: 'quillon gantry', cross_project: true, project_ids: [OTHER] }, p, CTX, true, fed);
  const first = await invoke(); move(); // no GC, sleep or retry between the call and real Windows move/restore
  expect(first.results.length).toBeGreaterThan(0); expect(first.sources!.not_searched).toBeUndefined();
  expect(consumer).toHaveBeenCalledTimes(2);
  const outputs = () => consumer.mock.results.map(r => r.value as production.OwlCosines);
  const one = outputs(); expect(one[0]!.pieces.size).toBe(1);
  expect(one[1]!.pieces.get(remote.ids[0]!)).toBe(one[0]!.pieces.get(remote.ids[0]!));
  const rankingReads = () => reader.mock.calls.filter(call => call[2].length > 0);
  expect(rankingReads()).toHaveLength(2);
  expect(inSnapshot).toEqual([true, true]);
  expect(rankingReads().every(call => call[2].every(row => row.contentSha256 === undefined))).toBe(true);
  const hashes = OWL_CORPUS.stats.bodyHashes, witnessed = OWL_CORPUS.stats.witnessed;
  const second = await invoke(); move();
  expect(second).toEqual(first); expect(rankingReads()).toHaveLength(4);
  expect(OWL_CORPUS.stats.bodyHashes).toBe(hashes); expect(OWL_CORPUS.stats.witnessed - witnessed).toBe(remote.ids.length);
  const two = outputs(); expect(two[3]!.pieces.get(remote.ids[0]!)).toBe(two[2]!.pieces.get(remote.ids[0]!));
  expect(two[2]!.pieces.get(remote.ids[0]!)).not.toBe(one[0]!.pieces.get(remote.ids[0]!));
});

test('a separate Bun PROCESS commits: no-op witnesses hit, same-content reembedding refreshes arrays, same-version content refuses old model/vectors', async () => {
  const root = createIsolatedTestDir('cp114-cross-process-'), path = join(root, 'sams.db'), f = await home(path), id = f.ids[0]!;
  const cwd = join(root, 'writer'); mkdirSync(cwd);
  const binding = { path, id, entryId: `${UUID}:1`, uuid: UUID,
    version: f.db.query<{ version: number }, [number]>('SELECT version FROM state_entries WHERE id=?').get(id)!.version,
    contentSha256: sha(contentOf(f.db, id)) };
  // A standalone writer, not another test runner. Imports resolve to this exact checkout, while its cwd and
  // ownership marker are inside the supervisor's isolated Temp root. It never creates/migrates a database.
  const writer = `
import { createHash } from 'node:crypto';
import { SearchLeaseDatabase } from ${JSON.stringify(new URL('../../src/core/search-scope.ts', import.meta.url).href)};
import { loadExtensions } from ${JSON.stringify(new URL('../../src/core/database.ts', import.meta.url).href)};
import { QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE, storeVector } from ${JSON.stringify(new URL('../../src/embedding/vector-space.ts', import.meta.url).href)};
import { spaceFamilySet } from ${JSON.stringify(new URL('../../src/embedding/space-families.ts', import.meta.url).href)};
import { splitBalancedSpans } from ${JSON.stringify(new URL('../../src/embedding/text-spans.ts', import.meta.url).href)};
import { storePieceSet } from ${JSON.stringify(new URL('../../src/lifecycle/space-migration.ts', import.meta.url).href)};
const { binding, operation } = JSON.parse(process.argv[2]);
const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
const db = new SearchLeaseDatabase(binding.path, { readwrite: true, create: false });
let receipt;
try {
  db.exec('PRAGMA busy_timeout=2000');
  if (!loadExtensions(db).vecLoaded) throw new Error('writer sqlite-vec unavailable');
  const row = () => db.query('SELECT entry_id, version, content FROM state_entries WHERE id=?').get(binding.id);
  const before = row(), uuid = db.query("SELECT value FROM project_meta WHERE key='project_uuid'").get()?.value;
  if (uuid !== binding.uuid || before?.entry_id !== binding.entryId || before.version !== binding.version
    || sha(before.content) !== binding.contentSha256) throw new Error('writer fixture binding mismatch');
  db.transaction(() => {
    if (operation === 'noop') db.query('UPDATE state_entries SET title=title WHERE id=?').run(binding.id);
    else if (operation === 'content') db.query('UPDATE state_entries SET content=? WHERE id=?').run('entirely different cross-process body', binding.id);
    else if (operation === 'reembed') {
      const set = spaceFamilySet('state', QWEN3_8B_SPACE.spaceId), spans = splitBalancedSpans(before.content, 2048);
      const vector = k => { const v = new Float32Array(1024); v[k] = 1; return v; };
      if (!storeVector(db, { table: set.lead, rowid: binding.id, sourceText: before.content, vector: vector(0), attribution: QWEN3_8B_ATTRIBUTION,
        path: 'scalar', replace: true, mode: 'gpu', dimensions: 1024, modelId: ${JSON.stringify(QWEN_MODEL_ID)} }).stored) throw new Error('writer lead refused');
      if (!storePieceSet(db, set, binding.id, before.content, spans.map((_, k) => vector(k + 1)), spans.map(() => QWEN3_8B_ATTRIBUTION)).stored)
        throw new Error('writer pieces refused');
    } else throw new Error('unknown writer operation');
  })();
  const after = row();
  receipt = { operation, pid: process.pid, parentPid: process.ppid, cwd: process.cwd(), database: db.filename, binding,
    committed: true, beforeSha: sha(before.content), afterSha: sha(after.content), afterVersion: after.version };
} finally { db.close(); }
console.log(JSON.stringify({ ...receipt, closed: true }));
`;
  const script = join(cwd, 'writer.ts'), writerSha = sha(writer);
  writeFileSync(script, writer, { flag: 'wx' });
  writeFileSync(join(cwd, 'owner.json'), JSON.stringify({ owner: 'cp114-performance-reuse', parentPid: process.pid, binding, writerSha }), { flag: 'wx' });
  const invoke = async (operation: 'noop' | 'reembed' | 'content') => {
    const child = Bun.spawn([process.execPath, '--no-env-file', script, JSON.stringify({ binding, operation })], { cwd, stdout: 'pipe', stderr: 'pipe' });
    let stdout = '', stderr = '', exitCode: number;
    try { [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); }
    finally { if (child.exitCode === null) { child.kill(); await child.exited; } }
    const evidence = { operation, parentPid: process.pid, childPid: child.pid, cwd, script, writerSha, binding, exitCode: exitCode!, signalCode: child.signalCode, stdout, stderr };
    writeFileSync(join(cwd, `${operation}.receipt.json`), JSON.stringify(evidence), { flag: 'wx' });
    // The supervisor removes its temporary fixture after process exit; preserve the exact binding/child receipt
    // in the package test capture, including failed attempts, rather than writing outside its isolation boundary.
    console.log(`CP114_CROSS_PROCESS_WRITER ${JSON.stringify(evidence)}`);
    expect(exitCode!).toBe(0); expect(child.exitCode).toBe(0); expect(child.signalCode).toBeNull(); expect(stderr).toBe('');
    const receipt = JSON.parse(stdout);
    expect(receipt.pid).toBe(child.pid); expect(receipt.pid).not.toBe(process.pid); expect(receipt.parentPid).toBe(process.pid);
    expect(receipt).toMatchObject({ operation, cwd, database: binding.path, committed: true, closed: true, binding,
      beforeSha: binding.contentSha256, afterVersion: binding.version });
    return receipt as { afterSha: string };
  };
  const first = corpusRows(f.db), beforePage = await page(f.db, f.plan);
  if (!first.read.ok) throw new Error('fixture read refused');
  const old = first.read.get(id)!;
  expect(old.lead).not.toBeNull(); expect(old.pieces).not.toBeNull();
  expect((await invoke('noop')).afterSha).toBe(binding.contentSha256);
  const unchanged = reopen(path), counters = { ...OWL_CORPUS.stats }, same = corpusRows(unchanged);
  if (!same.read.ok) throw new Error('no-op read refused');
  expect(same.trusted).toBe(false); expect(same.token).not.toBeNull();
  expect(same.rows[0]!.model).toBe(first.rows[0]!.model);
  expect(same.read.get(id)!.lead).toBe(old.lead); expect(same.read.get(id)!.pieces!.vectors).toBe(old.pieces!.vectors);
  expect(OWL_CORPUS.stats.bodyHashes).toBe(counters.bodyHashes); expect(OWL_CORPUS.stats.witnessed - counters.witnessed).toBe(f.ids.length);
  expect(await page(unchanged, f.plan)).toBe(beforePage); close(unchanged);

  expect((await invoke('reembed')).afterSha).toBe(binding.contentSha256);
  const reembedded = reopen(path), now = corpusRows(reembedded);
  if (!now.read.ok) throw new Error('reembedded read refused');
  expect(now.rows[0]!.model).toBe(first.rows[0]!.model); expect(now.read.get(id)!.contentSha256).toBe(binding.contentSha256);
  expect(now.read.get(id)!.lead).not.toBe(old.lead); expect(now.read.get(id)!.pieces!.vectors).not.toBe(old.pieces!.vectors);
  const request = [{ id, model: first.rows[0]!.model, contentSha256: binding.contentSha256 }];
  const oldNumbers = productionOwlCosines(f.db, f.input, request, first.read), newNumbers = productionOwlCosines(reembedded, f.input, request, now.read);
  expect(newNumbers.leads.get(id)).not.toBe(oldNumbers.leads.get(id)); expect(newNumbers.pieces.get(id)).not.toEqual(oldNumbers.pieces.get(id));
  const reembeddedPage = await page(reembedded, f.plan); expect(reembeddedPage).toBe(await page(reembedded, f.plan, 'off')); close(reembedded);

  expect((await invoke('content')).afterSha).toBe(sha('entirely different cross-process body'));
  const changed = reopen(path), beforeChanged = { ...OWL_CORPUS.stats }, current = corpusRows(changed);
  if (!current.read.ok) throw new Error('changed-content read refused');
  expect(current.rows[0]!.model).not.toBe(first.rows[0]!.model);
  expect(current.rows[0]!.version).toBe(binding.version); expect(current.rows[0]!.contentSha256).toBe(sha('entirely different cross-process body'));
  expect(current.read.get(id)!.lead).toBeNull(); expect(current.read.get(id)!.pieces).toBeNull();
  expect(OWL_CORPUS.stats.bodyHashes).toBeGreaterThan(beforeChanged.bodyHashes);
  expect(OWL_CORPUS.stats.witnessed - beforeChanged.witnessed).toBe(f.ids.length - 1);
  const currentPage = await page(changed, f.plan); expect(currentPage).not.toBe(reembeddedPage); expect(currentPage).toBe(await page(changed, f.plan, 'off'));
  close(changed);
});
