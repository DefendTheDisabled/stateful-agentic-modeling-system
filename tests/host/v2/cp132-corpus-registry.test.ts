/**
 * CP-stm-132 Part D: the realm's registry of live activation OWL corpus caches and sams_status's all_activations total.
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 *   bun run test -- tests/host/v2/cp132-corpus-registry.test.ts
 */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { createOwlCorpusCache, getOwlCorpusRegistry, OwlCorpusCall, owlCorpusStatus, releaseOwlCorpusCache, bindOwlCorpusCache,
  type OwlNarrowRow } from '../../../src/read/search-owl-corpus.js';
import { owlEntryModel } from '../../../src/read/search-owl.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';

const SLOT = Symbol.for('dtd.sams.owl-corpus-registry.v1');
const realm = globalThis as unknown as Record<symbol, unknown>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function populate(db: Database, project: string, rows = 400) {
  const insert = db.query("INSERT INTO state_entries(entry_id,type,title,content,actor_type) VALUES (?,'working_model',?,?,'agent')");
  for (let i = 0; i < rows; i++) insert.run(`${project}:${i}`, `${project} ${i}`, Array.from({ length: 40 }, (_, j) => `token-${i}-${j}`).join(' '));
  const narrow = db.query<OwlNarrowRow, []>('SELECT id,entry_id,subject_id,section,tags,triggers,invalid_at FROM state_entries').all();
  const call = new OwlCorpusCall(db, db.filename, project, text => owlEntryModel(text, project));
  call.rows(narrow); call.idf(['corpus'], narrow.map(row => row.id)); call.finish();
}
function world(name: string) {
  const activation = new Activation(name), host = capabilities(activation, () => {});
  const db = createTestDb().db; seedProjectMeta(db); host.bindSearchCaches!(db);
  cleanups.push(async () => { await activation.cleanup(); db.close(); });
  return { activation, db };
}
const service = (db: Database) => owlCorpusStatus(db).all_activations as Record<string, any>;

test('two activations in one process are both counted; each Cleanup removes only its own entry', async () => {
  const a = world('cp132-a'), b = world('cp132-b');
  const registry = getOwlCorpusRegistry()!;
  expect(registry.entries.has(a.activation.owner)).toBe(true); expect(registry.entries.has(b.activation.owner)).toBe(true);
  populate(a.db, 'cp132-a'); populate(b.db, 'cp132-b', 200);
  const ownA = owlCorpusStatus(a.db), ownB = owlCorpusStatus(b.db), total = service(a.db);
  expect(Number(ownA.estimated_mib)).toBeGreaterThan(0); expect(Number(ownB.estimated_mib)).toBeGreaterThan(0);
  expect(total).toMatchObject({ scope: 'live_activations', measure: 'retained_corpus_estimate', activations: registry.entries.size });
  expect(service(b.db)).toEqual(total); // one figure, whichever activation reports it
  // Raw bytes summed, then rounded once: at least both activations' own figures (each rounded separately).
  expect(total.estimated_mib).toBeGreaterThanOrEqual(Number(ownA.estimated_mib) + Number(ownB.estimated_mib) - 0.02);
  expect(total.largest_activation_mib).toBeGreaterThanOrEqual(Math.max(Number(ownA.estimated_mib), Number(ownB.estimated_mib)) - 0.01);
  const before = registry.entries.size;
  await a.activation.cleanup();
  expect(registry.entries.has(a.activation.owner)).toBe(false); expect(registry.entries.has(b.activation.owner)).toBe(true);
  expect(registry.entries.size).toBe(before - 1);
  const after = service(b.db);
  expect(after.activations).toBe(before - 1);
  expect(after.estimated_mib).toBeLessThan(total.estimated_mib);
});

test('a project two activations both retain counts twice; an activation with no corpus adds zero', async () => {
  const a = world('cp132-dup-a'), b = world('cp132-dup-b');
  populate(a.db, 'cp132-dup'); populate(b.db, 'cp132-dup'); // the same project, retained once in each activation
  const ownA = owlCorpusStatus(a.db), ownB = owlCorpusStatus(b.db), total = service(a.db);
  expect(ownA.projects).toBe(1); expect(ownB.projects).toBe(1);
  const entries = [...getOwlCorpusRegistry()!.entries.values()];
  expect(total.projects).toBe(entries.reduce((n, entry) => n + entry.measure().projects, 0));
  expect(total.projects).toBeGreaterThanOrEqual(2); // both copies, not one per project name
  expect(total.estimated_mib).toBeGreaterThanOrEqual(Number(ownA.estimated_mib) + Number(ownB.estimated_mib) - 0.02);
  const empty = world('cp132-dup-empty'), withEmpty = service(empty.db);
  expect(withEmpty.activations).toBe(total.activations + 1);
  expect(withEmpty.projects).toBe(total.projects);
  expect(withEmpty.estimated_mib).toBe(total.estimated_mib);
});

test('a draining activation stays counted until its owned resources close', async () => {
  const activation = new Activation('cp132-drain', () => {}, 5), host = capabilities(activation, () => {});
  const db = createTestDb().db; seedProjectMeta(db); host.bindSearchCaches!(db);
  let finish!: () => void;
  const work = activation.run('cp132-slow', () => new Promise<void>(resolve => { finish = resolve; }));
  const cleanup = activation.cleanup();
  await cleanup; // drain bound passed with the operation still running: resources are retained, not closed
  expect(getOwlCorpusRegistry()!.entries.has(activation.owner)).toBe(true);
  finish(); await work; await Bun.sleep(20);
  expect(getOwlCorpusRegistry()!.entries.has(activation.owner)).toBe(false);
  db.close();
});

test('a second module copy reads the same slot and creates no second registry', async () => {
  const before = realm[SLOT];
  const specifier = '../../../src/read/search-owl-corpus.ts?cp132-copy=2';
  const copy = await import(specifier) as typeof import('../../../src/read/search-owl-corpus.js');
  expect(copy.getOwlCorpusRegistry).not.toBe(getOwlCorpusRegistry); // it really is a second evaluation of the module
  expect(copy.getOwlCorpusRegistry()).toBe(getOwlCorpusRegistry()!);
  expect(realm[SLOT]).toBe(before ?? getOwlCorpusRegistry());
  // A cache created by the copy is counted by this copy's status, and its release by the copy removes it.
  const viaCopy = copy.createOwlCorpusCache('cp132-copy-owner');
  const local = createOwlCorpusCache('cp132-local-owner'), db = createTestDb().db; seedProjectMeta(db); bindOwlCorpusCache(db, local);
  try {
    expect(getOwlCorpusRegistry()!.entries.has('cp132-copy-owner')).toBe(true);
    expect(service(db).activations).toBe(getOwlCorpusRegistry()!.entries.size);
    copy.releaseOwlCorpusCache(viaCopy);
    expect(getOwlCorpusRegistry()!.entries.has('cp132-copy-owner')).toBe(false);
  } finally { releaseOwlCorpusCache(local); db.close(); }
});

test('an incompatible slot value is never replaced, and the total is unknown rather than a per-activation figure', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, SLOT);
  const foreign = { schema: 2, entries: new Map() };
  Object.defineProperty(globalThis, SLOT, { value: foreign, writable: true, configurable: true });
  try {
    expect(getOwlCorpusRegistry()).toBeNull();
    const cache = createOwlCorpusCache('cp132-foreign'), db = createTestDb().db; seedProjectMeta(db); bindOwlCorpusCache(db, cache);
    expect(foreign.entries.size).toBe(0); expect(realm[SLOT]).toBe(foreign);
    expect(service(db)).toEqual({ unknown: 'registry_slot_incompatible' });
    releaseOwlCorpusCache(cache); db.close();
  } finally {
    if (original) Object.defineProperty(globalThis, SLOT, original); else Reflect.deleteProperty(globalThis, SLOT);
  }
});

test('release removes only its own entry; a failing measure makes the total unknown; v1 reports none', () => {
  const first = createOwlCorpusCache('cp132-shared-key'), second = createOwlCorpusCache('cp132-shared-key');
  const registry = getOwlCorpusRegistry()!;
  releaseOwlCorpusCache(first); // the key now belongs to `second`
  expect(registry.entries.get('cp132-shared-key')?.cache).toBe(second);
  releaseOwlCorpusCache(second); expect(registry.entries.has('cp132-shared-key')).toBe(false);
  const db = createTestDb().db; seedProjectMeta(db);
  const mine = createOwlCorpusCache('cp132-measure'); bindOwlCorpusCache(db, mine);
  registry.entries.set('cp132-broken', { cache: {}, measure: () => { throw new Error('broken peer'); } });
  try { expect(service(db)).toEqual({ unknown: 'measure_failed' }); }
  finally { registry.entries.delete('cp132-broken'); releaseOwlCorpusCache(mine); }
  // An activation cache absent from the registry does not report a total that omits itself.
  const unregistered = createOwlCorpusCache(); bindOwlCorpusCache(db, unregistered);
  expect('all_activations' in owlCorpusStatus(db)).toBe(false);
  const orphan = createOwlCorpusCache('cp132-orphan'); registry.entries.delete('cp132-orphan'); bindOwlCorpusCache(db, orphan);
  expect(service(db)).toEqual({ unknown: 'activation_not_registered' });
  expect('all_activations' in owlCorpusStatus()).toBe(false); // v1's module-scope cache: unchanged report
  db.close();
});
