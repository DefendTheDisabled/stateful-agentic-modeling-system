/** CP-stm-108 stream C, C-b/C-c: the cheaper status forms of stream B's data functions. spaceSwitchStatus's 'progress'
 * counts (sams_status) count a target always, the active family only while it catches up and a retained family never; the
 * default ('all') is unchanged for its other callers. familyCounts' piecesPendingTexts comes from its existing long-row
 * loop; familyUnembeddable reads refusals from the work table alone. Test databases only. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { consumerFamilies, PIECE_THRESHOLD_UNITS } from '../../src/embedding/space-families.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, familyCounts, familyUnembeddable, pinSpace, spaceSwitchStatus, type ConsumerSwitchStatus,
  type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { addEntry, fake8b, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
beforeEach(() => __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} }));
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
});
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const env = (): SpaceSwitchEnvironment => ({ backstopFederation: { kind: 'none' }, selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
  canServe: () => true, vecLoaded: true });
const STATE = ['state'] as const;
const REFUSED = JSON.stringify({ reason: 'input_too_long' });
const state = (statuses: ConsumerSwitchStatus[] | null) => statuses!.find(s => s.consumer === 'state')!;
/** Everything but the counts: the 'progress' form must change nothing else. */
const withoutCounts = (statuses: ConsumerSwitchStatus[] | null) => JSON.stringify(statuses, (key, value) => key === 'counts' ? undefined : value);

async function switched() {
  const db = fresh();
  for (const text of ['alpha entry', 'beta entry', longText('gamma'), 'delta entry']) addEntry(db, text);
  pinSpace(db, Q.spaceId, 'counts test', env(), STATE);
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  expect((await createSpaceSwitchSupervisor(db, env(), resolverFor(provider)).advance()).switched).toEqual(['state']);
  return db;
}

test("'progress' counts: active only while catching up, retained never, target always; 'all' (the default) counts every family", async () => {
  const db = await switched();
  const all = spaceSwitchStatus(db), progress = spaceSwitchStatus(db, undefined, { counts: 'progress' });
  expect(state(all).active.counts).toMatchObject({ current: 4, complete: 4, pending: 0 });
  expect(state(all).retained!.counts).toMatchObject({ current: 4, pending: 4 });
  for (const s of all!) expect(s.active.counts).not.toBeNull(); // files and sessions' nomic families too
  expect(state(progress).active.counts).toBeNull();
  expect(state(progress).retained!.counts).toBeNull();
  for (const s of progress!) expect(s.active.counts).toBeNull();
  expect(withoutCounts(progress)).toBe(withoutCounts(all));
  // Catching up: the active family is counted, with the same counts as the default form; the retained family still is not.
  db.exec("UPDATE vector_consumers SET catching_up_since=datetime('now') WHERE consumer='state'");
  const catching = spaceSwitchStatus(db, undefined, { counts: 'progress' });
  expect(state(catching).active.counts).toEqual(state(spaceSwitchStatus(db)).active.counts);
  expect(state(catching).retained!.counts).toBeNull();
  // A target is always counted.
  const fill = fresh();
  for (const text of ['alpha', longText('beta')]) addEntry(fill, text);
  pinSpace(fill, Q.spaceId, 'target test', env(), STATE);
  const target = state(spaceSwitchStatus(fill, undefined, { counts: 'progress' })).target!;
  expect(target.counts).toEqual(state(spaceSwitchStatus(fill)).target!.counts);
  expect(target.counts).toMatchObject({ current: 2, complete: 0, pending: 3 });
});

test('piecesPendingTexts is the chunker count of the pending piece sets; a refused long row adds none (control)', () => {
  const db = fresh();
  const longs = [longText('gamma'), longText('delta', 9_000), longText('epsilon', 20_000)];
  const ids = [addEntry(db, 'alpha'), ...longs.map(text => addEntry(db, text))];
  pinSpace(db, Q.spaceId, 'texts test', env(), STATE);
  const target = () => consumerFamilies(db, 'state').find(f => f.role === 'target')!;
  const chunks = longs.map(text => splitBalancedSpans(text, PIECE_THRESHOLD_UNITS).length);
  expect(chunks).toEqual(longs.map(text => Math.ceil(text.length / PIECE_THRESHOLD_UNITS))); // the starting k held for each
  const counts = familyCounts(db, 'state', target());
  expect(counts).toEqual({ current: 4, complete: 0, pending: 7, unembeddable: 0, piecesComplete: 0, piecesPending: 3,
    piecesPendingTexts: chunks.reduce((a, b) => a + b, 0) });
  // A piece-set refusal marks the row: neither a pending piece set nor its texts.
  db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable',?)").run(set8b('state').pieces!, ids[3]!, REFUSED);
  expect(familyCounts(db, 'state', target())).toMatchObject({ piecesPending: 2, piecesPendingTexts: chunks[0]! + chunks[1]!, unembeddable: 1 });
});

test('familyUnembeddable equals familyCounts.unembeddable: distinct rows across lead and pieces, population rows only', async () => {
  const db = await switched();
  const active = () => consumerFamilies(db, 'state').find(f => f.role === 'active')!;
  const set = set8b('state');
  const rows = db.query<{ id: number }, []>('SELECT id FROM state_entries ORDER BY id').all().map(row => row.id);
  const mark = (table: string, rowid: number) =>
    db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable',?)").run(table, rowid, REFUSED);
  expect(familyUnembeddable(db, 'state', active())).toBe(0);
  mark(set.lead, rows[0]!); mark(set.pieces!, rows[0]!); // one row refused on both tables: one row
  mark(set.lead, rows[1]!);
  mark(set.lead, 999_999); // no such row: outside the population (the confusable negative)
  db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,retry_after,state) VALUES (?,?,3,0,'waiting')").run(set.lead, rows[2]!); // retrying, not refused
  expect(familyCounts(db, 'state', active()).unembeddable).toBe(2);
  expect(familyUnembeddable(db, 'state', active())).toBe(2);
  // Nomic's legacy refusals are embedding_status 'failed', which status counts separately.
  expect(familyUnembeddable(db, 'state', consumerFamilies(db, 'state').find(f => f.role === 'retained')!)).toBe(0);
});
