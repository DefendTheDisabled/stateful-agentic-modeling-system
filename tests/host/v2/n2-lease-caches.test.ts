/**
 * CP-stm-107 N2 F1: remote search leases inherit the activation's OWL-corpus and page-memo caches (source-wiring regression).
 * Author: Assistant-Sonnet (ses_e55bc6f48ffejfqL3MYY8Y29vR) 2026-11-05T01:32-06:00
 *
 * hybridSearch opens a per-call SearchLeaseDatabase for each other project it searches. The v2 activation owns the caches; a
 * lease reaches them only through a bind. The ordinary cross-project routes bind in search.ts's openSearchProject wrapper
 * (from the home connection); the exact-ID remote read binds its own lease from the federation handle. An unbound lease falls
 * to the process-wide default caches, which no activation's Cleanup releases and which the activation-scoped owl_corpus block
 * of sams_status does not show.
 *
 * The home and federation connections are bound with capabilities(Activation).bindSearchCaches, as initializePlugin's track()
 * binds them. The public hybridSearch then runs both routes, and the tests observe where the caches land: the lease-built OWL
 * corpus of the ordinary route (a real federated dispatch in the production OWL regime with a fake 8B provider: no model, GPU
 * or broker), and the closed lease wrapper's cache lookups for both routes (the exact-ID read builds no corpus or memo). The
 * wrapper is captured by passing Database.prototype.query through, as cp114-exact-lease.test.ts does.
 *
 * Source wiring only. This does not show native OpenCode ownership, and a closed handle is probed through the cache lookups a
 * later call on it would make. Negative controls (each restored exactly): deleting the wrapper's
 * `if (lease) bindSearchCaches(source, lease.db);` fails the two ordinary-route tests; deleting the exact-ID route's
 * `bindSearchCaches(federationDb, remoteDb);` fails the two exact-ID tests.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OwnProjectForms } from '../../../src/core/citations.js';
import { openFederation, registerProject } from '../../../src/core/federation.js';
import { SearchLeaseDatabase } from '../../../src/core/search-scope.js';
import * as querySpace from '../../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../../src/embedding/space-health.js';
import * as accessor from '../../../src/embedding/state-vectors.js';
import { QWEN3_8B_ATTRIBUTION } from '../../../src/embedding/vector-space.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { drainSpaceFamilies } from '../../../src/lifecycle/space-migration.js';
import { hybridSearch, type SearchCallObservation } from '../../../src/read/search.js';
import { OWL_CORPUS, OwlCorpusCall, owlCorpusReset, owlCorpusStatus, type OwlNarrowRow } from '../../../src/read/search-owl-corpus.js';
import { owlEntryModel } from '../../../src/read/search-owl.js';
import { PAGE_MEMO, pageMemoFor, pageMemoSizeOf } from '../../../src/read/search-page-memo.js';
import type { SearchOutput } from '../../../src/types.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, resolverFor } from '../../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';

const HOME = 'e5500000-0000-4000-8000-0000000000a1', REMOTE = 'e5500000-0000-4000-8000-0000000000a2';
const HCTX = { project_id: 'lease-home', project_uuid: HOME, session_index: 25, current_phase: null };
const FORMS: OwnProjectForms = { name: 'n2-probe', uuid: null, canonical: 'n2-probe', prefixes: ['n2-probe'] };

const opened = new Set<Database>(), spies: { mockRestore(): void }[] = [], activations: Activation[] = [];
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const activation of activations.splice(0)) await activation.cleanup();
  for (const db of opened) db.close();
  opened.clear();
  accessor.resetStateVectorCache(); owlCorpusReset(); resetSpaceHealthForTests(); OWL_CORPUS.mode = 'token';
  Bun.gc(true);
});

function identify(db: Database, uuid: string, name: string): void {
  for (const [key, value] of [['project_id', name], ['project_name', name], ['project_uuid', uuid]] as const) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key, value);
  }
}

/** The remote project: a migrated file database whose rows carry active 8B vectors (as cp114-owl-memory's vectorHome). */
async function remoteProject(path: string): Promise<void> {
  const db = migratedDb(path);
  try {
    identify(db, REMOTE, 'lease-remote');
    for (let i = 0; i < 12; i++) {
      const id = addEntry(db, i === 0 ? longText('quillon gantry') : `quillon ordinary fixture ${i}`);
      db.query('UPDATE state_entries SET entry_id=?, title=? WHERE id=?').run(`${REMOTE}:${i + 1}`, `note ${i}`, id);
    }
    arrange(db, 'state', 'active');
    const provider = fake8b();
    await drainSpaceFamilies(db, provider, { owner: 'n2-lease-caches', resolver: resolverFor(provider) });
  } finally { db.close(); }
}

/** One activation with its home and federation connections bound, a registered remote project and the fake 8B query space. */
async function world() {
  owlCorpusReset();
  const root = createIsolatedTestDir('n2-lease-caches-'), project = join(root, 'remote');
  mkdirSync(join(project, '.state'), { recursive: true });
  const dbPath = join(project, '.state', 'sams.db');
  await remoteProject(dbPath);
  Bun.gc(true); // the fixture's own handle is released before the dispatcher opens its lease
  const home = own(migratedDb());
  identify(home, HOME, 'lease-home');
  const fed = own(openFederation(root));
  registerProject(fed, REMOTE, project, 'lease-remote');
  const provider = fake8b();
  provider.embedQueryAttributed = async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
  tagSpaceProvider(provider, Q.spaceId);
  spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider }));
  const activation = new Activation('n2-lease-caches');
  activations.push(activation);
  const bind = capabilities(activation, () => {}).bindSearchCaches!;
  bind(home); bind(fed); // initializePlugin's track() binds the home and federation handles the same way
  return { activation, home, fed, provider, dbPath };
}

/** Every lease wrapper the call opens on the remote database (the endpoint resolver's own read handle is a plain Database). */
function captureLeases(dbPath: string): Set<SearchLeaseDatabase> {
  const same = (path: string) => path.replaceAll('\\', '/').toLowerCase() === dbPath.replaceAll('\\', '/').toLowerCase();
  const leases = new Set<SearchLeaseDatabase>(), query = Database.prototype.query;
  spies.push(spyOn(Database.prototype, 'query').mockImplementation(function (this: Database, sql: string, ...args: unknown[]) {
    if (this instanceof SearchLeaseDatabase && same(this.filename)) leases.add(this);
    return (query as (...a: unknown[]) => unknown).call(this, sql, ...args);
  } as never));
  return leases;
}

const observed = (): SearchCallObservation => ({ family: 'b2c', route: null, targets: [] });

/** The ordinary named-project call: a real federated dispatch whose remote project is reached through a lease. */
async function ordinary(w: Awaited<ReturnType<typeof world>>) {
  const observation = observed(), leases = captureLeases(w.dbPath), views = PAGE_MEMO.stats.views;
  const out = await hybridSearch(w.home, { query: 'quillon gantry', cross_project: true, project_ids: [REMOTE] }, w.provider, HCTX, true, w.fed,
    undefined, undefined, undefined, observation);
  // The call must really have searched the remote through a lease in the OWL regime, or every later observation is vacuous.
  expect(observation.route).toBe('ranked');
  expect(observation.regime).toBe('owl');
  expect(out.sources!.searched.map(source => source.project_id)).toEqual([REMOTE]);
  expect(out.sources!.not_searched).toBeUndefined();
  expect(out.results.length).toBeGreaterThan(0);
  expect(leases.size).toBeGreaterThan(0);
  expect(PAGE_MEMO.stats.views).toBeGreaterThan(views); // the lease's page phase opened its memo view inside the call
  return leases;
}

/** The exact-ID remote call: one whole-query `<project>:<n>` endpoint, read through its own lease. */
async function exact(w: Awaited<ReturnType<typeof world>>) {
  const observation = observed(), leases = captureLeases(w.dbPath);
  const out: SearchOutput = await hybridSearch(w.home, { query: `${REMOTE}:1`, cross_project: true, project_ids: [REMOTE] }, null, HCTX, false, w.fed,
    undefined, undefined, undefined, observation);
  expect(observation.route).toBe('exact_id');
  expect(out.results.map(row => row.entry_id)).toEqual([`${REMOTE}:1`]);
  expect(leases.size).toBeGreaterThan(0);
  return leases;
}

/** A corpus built on the bound home connection, so the activation's cache holds a count the default cache does not. */
function warm(db: Database): void {
  addEntry(db, 'lease cache warm-up content');
  const rows = db.query<OwlNarrowRow, []>('SELECT id,entry_id,subject_id,section,tags,triggers,invalid_at FROM state_entries').all();
  const call = new OwlCorpusCall(db, 'n2-lease-warm', 'lease-home', text => owlEntryModel(text, 'lease-home'), HOME);
  call.rows(rows); call.finish();
}

/** A tiny computation-only memo on the lease (no SQL, so a closed handle serves), registered in whichever set the lease is bound to. */
function memoize(lease: Database): void {
  const view = pageMemoFor(lease, 'n2-lease-token');
  expect(view).not.toBeNull();
  view!.numbers('n2-probe:1', FORMS, 'probe content', () => ['1']);
  expect(pageMemoSizeOf(lease)).toBe(1);
}

const defaultCache = () => {
  const status = owlCorpusStatus();
  expect(status).toMatchObject({ projects: 0 });
  expect(status).not.toHaveProperty('retention_scope');
};

/** Where the corpora are retained: the activation's cache (what its bound connection reports) and the process-wide default cache. */
const retained = (bound: Database) => ({ activation: owlCorpusStatus(bound).projects, default: owlCorpusStatus().projects });

test('ordinary named-project route: the corpus its remote lease builds is the activation\'s, not the default cache\'s', async () => {
  const w = await world(), leases = await ordinary(w);
  expect(retained(w.home)).toEqual({ activation: 1, default: 0 });
  expect(owlCorpusStatus(w.home)).toHaveProperty('retention_scope', 'activation');
  expect(owlCorpusStatus()).not.toHaveProperty('retention_scope');
  for (const lease of leases) expect(owlCorpusStatus(lease)).toMatchObject({ retention_scope: 'activation', projects: 1 });
  await w.activation.cleanup();
  expect(retained(w.home)).toEqual({ activation: 0, default: 0 });
});

test('ordinary named-project route: the page memo of its remote lease belongs to the activation and goes with its Cleanup', async () => {
  const w = await world(), leases = await ordinary(w);
  for (const lease of leases) memoize(lease);
  await w.activation.cleanup();
  for (const lease of leases) expect(pageMemoSizeOf(lease)).toBe(0);
});

test('exact-ID remote route: its lease shares the activation\'s OWL corpus cache', async () => {
  const w = await world();
  warm(w.home);
  expect(owlCorpusStatus(w.home)).toMatchObject({ retention_scope: 'activation', projects: 1 });
  const leases = await exact(w);
  const seen = (lease: Database) => { const status = owlCorpusStatus(lease); return { scope: status.retention_scope, projects: status.projects }; };
  for (const lease of leases) expect(seen(lease)).toEqual({ scope: 'activation', projects: 1 });
  defaultCache();
  await w.activation.cleanup();
  for (const lease of leases) expect(seen(lease)).toEqual({ scope: 'activation', projects: 0 });
  defaultCache();
});

test('exact-ID remote route: the page memo of its lease belongs to the activation and goes with its Cleanup', async () => {
  const w = await world(), leases = await exact(w);
  for (const lease of leases) memoize(lease);
  await w.activation.cleanup();
  for (const lease of leases) expect(pageMemoSizeOf(lease)).toBe(0);
});
