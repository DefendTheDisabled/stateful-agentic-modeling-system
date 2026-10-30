/**
 * CP-stm-102 G-CONTROL (suspension; CP v0.7 §3.3, §5.1, §7.4, §9, D-5, D-6, D-13): an entry whose current status is
 * `disputed` has none of its ratings, own or carried, counted at session start - not in the rated-useful list, not in the
 * lease, not in pin order - while its stored ratings and tags, its tag-only reservation, its eligibility for other index
 * reasons and read-feedback co-activation pairing are unchanged. The suspension is a read-time consequence of the current
 * row's status: clearing the status restores the ordinary fold at the original times (expired carried events do not regain
 * life), a content edit alone does not clear it, and supersede or merge restart the status as `asserted` unless the writer
 * passes `disputed` again.
 *
 * Timeline (all describes but the last two): selection T = 2026-10-14T12:00Z and one session start (10:00) on each of the
 * 71 UTC days up to T's day, so a rating dated k calendar days before T's day has exactly k subsequent active days.
 * Author: Assistant-Sonnet 2026-10-25T02:03-05:00 (ses_e8e2e0d17ffeKf0EwUnzma3o7r), for the CP-stm-102 implementer
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { StartIndexEntry, InjectionState } from '../../src/types.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { fixture, seed, body, tools, ctx } from '../fixtures/cp084.js';
import { readSnapshotData, readCarriedRatings, readActiveDays, suspendDisputed, isCurrentStartRow } from '../../src/injection/snapshot-data.js';
import { rankStartIndex, readStartIndexEvidence } from '../../src/injection/start-index.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { updateEntry } from '../../src/write/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { SessionManager } from '../../src/plugin/session.js';
import { __testOnlySetRatingCarry } from '../../src/constants.js';

const T = '2026-10-14T12:00:00.000Z';
let db: Database;
let seq = 0;

const day = (k: number): string => new Date(Date.UTC(2026, 9, 14 - k)).toISOString().slice(0, 10);
const at = (date: string, time: string): number => Date.parse(`${date}T${time}Z`);
const iso = (ms: number): string => new Date(ms).toISOString();

/** A fresh in-memory project at the fake clock T with one session start on each of the last 71 days. */
function setup(): void {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p'); seq = 0;
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
  for (let k = 70; k >= 0; k--) db.prepare('INSERT INTO sessions(id, started_at) VALUES (?, ?)').run(`s-${day(k)}`, `${day(k)} 10:00:00`);
}
function teardown(): void { __testOnlySetRatingCarry(null); cleanupDb(db); setSystemTime(); }

interface RowOptions {
  id?: string; supersedes?: number; retired?: boolean; status?: string; created?: string; tags?: string; body?: string;
  type?: string; priority?: string; summary?: string;
}
function row(options: RowOptions = {}): number {
  seq++;
  const created = options.created ?? '2026-10-01 00:00:00';
  return Number(db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, compact_summary, metadata, actor_type,
    created_at, modified_at, supersedes_id, invalid_at, epistemic_status, tags, injection_priority)
    VALUES (?, ?, ?, ?, ?, '{"compact_summary_source":"agent_generated"}', 'agent', ?, ?, ?, ?, ?, ?, ?)`).run(
    options.id ?? `p:${seq}`, options.type ?? 'observation', `Title ${seq}`, options.body ?? `Body ${seq}`, options.summary ?? `Summary ${seq}`,
    created, created, options.supersedes ?? null, options.retired ? '2026-10-02 00:00:00' : null,
    options.status ?? (options.retired ? 'superseded' : 'asserted'), options.tags ?? null, options.priority ?? 'SEARCH_AVAILABLE').lastInsertRowid);
}
function entryId(id: number): string { return (db.query('SELECT entry_id FROM state_entries WHERE id = ?').get(id) as { entry_id: string }).entry_id; }
function rate(id: number, when: string, score: number): void {
  db.prepare(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
    VALUES (?, 's', 'context', ?, ?, 'agent')`).run(id, score, when);
}
function fill(count: number): void { for (let i = 0; i < count; i++) row({ created: '2026-10-14 11:00:00' }); }
function setStatus(id: number, status: string): void { db.prepare('UPDATE state_entries SET epistemic_status = ? WHERE id = ?').run(status, id); }
/** A retired predecessor rated `ratedAgo` days before T's day (= active days) and its current successor created that day at 12:00. */
function carriedHead(ratedAgo: number, options: { number: number; status?: string }): { head: number; predecessor: number; ratedAt: number } {
  const predecessor = row({ id: `p:${options.number + 5000}`, retired: true, created: `${day(ratedAgo + 3)} 00:00:00` });
  rate(predecessor, `${day(ratedAgo)} 09:00:00`, 0.8);
  const head = row({ id: `p:${options.number}`, supersedes: predecessor, created: `${day(ratedAgo)} 12:00:00`, status: options.status });
  return { head, predecessor, ratedAt: at(day(ratedAgo), '09:00:00') };
}
async function start(options: { indexBudget?: number; modelBudget?: number } = {}): Promise<{ state: InjectionState; text: string }> {
  const state = await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T, sessionBoundary: null,
    modelBudget: options.modelBudget ?? 25000, indexBudget: options.indexBudget ?? 8000, notifications: [], roster: { status: 'unknown' } });
  return { state, text: formatStateBlock(state) };
}
const listedEntry = (state: InjectionState, id: number): StartIndexEntry | undefined => state.snapshot!.index.find(item => item.entry_id === entryId(id));
const storedRatingsAndTags = (): string => JSON.stringify([
  db.query('SELECT * FROM retrieval_feedback ORDER BY id').all(), db.query('SELECT id, tags FROM state_entries ORDER BY id').all()]);

// ─── the pure suspension step ───────────────────────────────────────────────────────────────────────────────────

describe('S-0 suspendDisputed (CP §5.1): a current disputed entry gets an empty list; every other entry keeps its list', () => {
  beforeEach(setup); afterEach(teardown);

  test('own and carried lists are emptied for a disputed entry only; other statuses keep theirs', () => {
    const ownDisputed = row({ status: 'disputed' }); rate(ownDisputed, `${day(3)} 09:00:00`, 0.8);
    const carriedDisputed = carriedHead(5, { number: 101, status: 'disputed' });
    const asserted = row(); rate(asserted, `${day(3)} 09:00:00`, 0.8);
    const hypothesis = row({ status: 'hypothesis' }); rate(hypothesis, `${day(3)} 09:00:00`, 0.8);
    const verified = row({ status: 'verified' }); rate(verified, `${day(3)} 09:00:00`, 0.8);
    const carriedAsserted = carriedHead(5, { number: 102 });
    const data = readSnapshotData(db, T);
    const input = readCarriedRatings(db, data, readActiveDays(db, data.selectedMs));
    expect(input.get(carriedDisputed.head)!.length).toBeGreaterThan(0); // calibration: there is something to suspend
    const output = suspendDisputed(input, data.rows);
    for (const id of [ownDisputed, carriedDisputed.head]) expect(output.get(id) ?? []).toEqual([]);
    for (const id of [asserted, hypothesis, verified, carriedAsserted.head]) expect(output.get(id)).toEqual(input.get(id));
  });
});

// ─── at session start ───────────────────────────────────────────────────────────────────────────────────────────

describe('S-1 to S-4 a current disputed entry has none of its ratings counted at session start', () => {
  beforeEach(setup); afterEach(teardown);

  test('S-1 the rated-useful list: own and carried ratings of a disputed entry do not list it; the asserted controls are listed; the disputed entry stays eligible for its other reasons', async () => {
    const ownDisputed = row({ status: 'disputed' }); rate(ownDisputed, `${day(3)} 09:00:00`, 0.8);
    const ownAsserted = row(); rate(ownAsserted, `${day(3)} 09:00:00`, 0.8);
    const carriedDisputed = carriedHead(5, { number: 201, status: 'disputed' });
    const carriedAsserted = carriedHead(5, { number: 202 });
    fill(30);
    const { state } = await start();
    expect(listedEntry(state, ownAsserted)!.heads['rated useful']).toBeDefined();
    expect(listedEntry(state, carriedAsserted.head)!.heads['rated useful']).toBeDefined();
    for (const id of [ownDisputed, carriedDisputed.head]) {
      const entry = listedEntry(state, id);
      expect(entry).toBeDefined(); // still listed: eligibility and its other index reasons are unchanged
      expect(entry!.heads.revised).toBeDefined();
      expect(entry!.heads['rated useful']).toBeUndefined();
      expect(entry!.rated_useful_at).toBeNull();
    }
  });

  test('S-2 leases: a disputed entry\'s own rating renews nothing, but a freshly tagged disputed entry still holds its reservation', async () => {
    const tag = '["startindex-20261005T1000Z"]';
    const asserted = row({ tags: tag }); const disputed = row({ tags: tag, status: 'disputed' });
    rate(asserted, '2026-10-09 09:00:00', 0.8); rate(disputed, '2026-10-09 09:00:00', 0.8);
    const tagOnly = row({ tags: '["startindex-20261012T1000Z"]', status: 'disputed' });
    fill(30);
    const { state } = await start();
    expect(listedEntry(state, asserted)).toMatchObject({ reserved: true, lease: { state: 'active', renewed_at: '2026-10-09T09:00:00.000Z' } });
    expect(listedEntry(state, disputed)).toMatchObject({ reserved: false, lease: { state: 'lapsed', renewed_at: '2026-10-05T10:00:00.000Z' } });
    expect(listedEntry(state, tagOnly)).toMatchObject({ reserved: true, lease: { state: 'active', renewed_at: '2026-10-12T10:00:00.000Z' } });
  });

  describe('S-3 pin order', () => {
    const pinned = (summary: string) => ({ priority: 'ALWAYS_LOADED', type: 'decision', body: 'Pinned decision text. '.repeat(120), summary,
      created: '2026-07-01 00:00:00' });
    async function shortenedPin(budgetFor: (need: number) => number, indexBudget: number): Promise<string[]> {
      const compose = (modelBudget: number) => composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T,
        sessionBoundary: null, modelBudget, indexBudget, notifications: [], roster: { status: 'unknown' } });
      const full = await compose(100000);
      const state = await compose(budgetFor(full.metadata.held_model_full_tokens ?? 0));
      return state.snapshot!.pins.flatMap(pin => pin.kind === 'summary' ? [pin.entry.entry_id] : []);
    }
    async function oneShortened(indexBudget: number): Promise<string> {
      // Lower the allowance until exactly one of the two pins is shortened; the planner shortens the least important first.
      for (let cut = 50; cut < 3000; cut += 50) {
        const ids = await shortenedPin(need => need - cut, indexBudget);
        if (ids.length === 1) return ids[0];
        if (ids.length > 1) break;
      }
      throw new Error('no allowance shortened exactly one pin');
    }

    test('a disputed pin\'s own rating does not make it more important, with the index on or off and the switch on or off; clearing restores the order', async () => {
      const rated = row(pinned('Rated pin summary.')); // p:1
      const plain = row(pinned('Plain pin summary.')); // p:2
      rate(rated, '2026-10-09 10:00:00', 0.9);
      for (const indexBudget of [0, 8000]) expect(await oneShortened(indexBudget)).toBe(entryId(plain)); // the own rating makes p:1 more important
      setStatus(rated, 'disputed');
      // Suspended: a tie on latest events, so entry ID order shortens p:1 first.
      for (const indexBudget of [0, 8000]) expect(await oneShortened(indexBudget)).toBe(entryId(rated));
      __testOnlySetRatingCarry(false);
      expect(await oneShortened(8000)).toBe(entryId(rated)); // suspension is independent of the carry switch
      __testOnlySetRatingCarry(null);
      setStatus(rated, 'asserted');
      for (const indexBudget of [0, 8000]) expect(await oneShortened(indexBudget)).toBe(entryId(plain));
    });
  });

  test('S-4 suspension is independent of the carry switch: with carry off a disputed entry\'s own rating still lists nothing, the asserted control still lists', async () => {
    const disputed = row({ status: 'disputed' }); rate(disputed, `${day(3)} 09:00:00`, 0.8);
    const asserted = row(); rate(asserted, `${day(3)} 09:00:00`, 0.8);
    fill(30);
    __testOnlySetRatingCarry(false);
    const { state } = await start();
    expect(listedEntry(state, asserted)!.heads['rated useful']).toBeDefined();
    expect(listedEntry(state, disputed)!.heads['rated useful']).toBeUndefined();
  });
});

// ─── clearing ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('S-5 to S-7 the suspension ends when the current row is no longer disputed, and only then', () => {
  beforeEach(setup); afterEach(teardown);

  test('S-5 a metadata-only clear restores the ordinary fold at the original times; the dispute never touched a stored rating or tag', async () => {
    const tag = '["startindex-20261005T1000Z"]';
    const entry = row({ status: 'disputed', tags: tag }); rate(entry, '2026-10-09 09:00:00', 0.8);
    fill(30);
    const stored = storedRatingsAndTags();
    const while_ = listedEntry((await start()).state, entry)!;
    expect(while_.heads['rated useful']).toBeUndefined();
    expect(while_.lease.state).toBe('lapsed');
    setStatus(entry, 'asserted');
    const cleared = listedEntry((await start()).state, entry)!;
    expect(cleared.heads['rated useful']).toBeDefined();
    expect(cleared.rated_useful_at).toBe('2026-10-09T09:00:00.000Z');
    expect(cleared.lease).toMatchObject({ state: 'active', renewed_at: '2026-10-09T09:00:00.000Z' });
    expect(storedRatingsAndTags()).toBe(stored);
  });

  test('S-6 clearing restores only unexpired evidence: a carried rating beyond its life stays dead, one inside its life returns', async () => {
    const head = carriedHead(5, { number: 301, status: 'disputed' }); // a rating 5 active days old, inside its life
    rate(head.predecessor, `${day(20)} 09:00:00`, 0.9); // a second carried rating, 20 active days old and never renewed
    fill(30);
    expect(listedEntry((await start()).state, head.head)!.heads['rated useful']).toBeUndefined();
    setStatus(head.head, 'asserted');
    const entry = listedEntry((await start()).state, head.head)!;
    expect(entry.rated_useful_at).toBe(iso(head.ratedAt)); // the 5-day rating decides; the 20-day one did not regain life
    expect(entry.rated_useful_carried).toBe(true);
    const data = readSnapshotData(db, T);
    const view = readCarriedRatings(db, data, readActiveDays(db, data.selectedMs));
    expect((view.get(head.head) ?? []).filter(event => event.carried === true).map(event => event.at)).toEqual([head.ratedAt]);
  });

  test('S-7 a content edit alone does not clear the dispute', async () => {
    const entry = row({ id: 'p:401', status: 'disputed' }); rate(entry, `${day(3)} 09:00:00`, 0.8);
    fill(30);
    const result = await updateEntry(db, { entry_id: 'p:401', version: 1, content: 'A revised account that is still contested.', title: 'Revised title' }, null);
    expect(result.fields_changed).toContain('content');
    expect(db.query('SELECT epistemic_status FROM state_entries WHERE id = ?').get(entry)).toEqual({ epistemic_status: 'disputed' });
    const { state } = await start();
    expect(listedEntry(state, entry)!.heads['rated useful']).toBeUndefined();
  });
});

// ─── writes ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('S-8 supersede and merge restart status as asserted unless the writer passes disputed again (CP §5.1, D-8)', () => {
  let wdb: Database;
  beforeEach(() => { wdb = fixture().db; });
  afterEach(() => wdb.close());
  const supersede = async (args: Record<string, unknown>) => JSON.parse(await tools(wdb).sams_supersede.execute(
    { new_content: 'A changed account of the same question, with its new evidence.', reason: 'cp102 test', ...args } as never, ctx));
  const merge = async (args: Record<string, unknown>) => JSON.parse(await tools(wdb).sams_merge.execute(
    { content: 'One coherent entry about the subject both sources answer.', ...args } as never, ctx));
  const rateAgo = (entry: string, hours: number, score: number): void => {
    wdb.prepare(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
      VALUES (?, 's', 'context', ?, datetime('now', ?), 'agent')`).run(body(wdb, entry).id, score, `-${hours} hours`);
  };
  /** Whether the entry is listed as rated useful under the composer's ratings view (suspension applied), and whether through a carried rating. */
  function ratedUseful(entry: string): { listed: boolean; carried: boolean } {
    const data = readSnapshotData(wdb, new Date(Date.now() + 86_400_000).toISOString());
    const days = readActiveDays(wdb, data.selectedMs);
    const view = suspendDisputed(readCarriedRatings(wdb, data, days), data.rows);
    const pool = data.rows.filter(isCurrentStartRow);
    const found = rankStartIndex(pool, data, readStartIndexEvidence(wdb, data, pool, [], 'own-name', null, view, days))
      .entries.find(item => item.entry_id === entry);
    return { listed: found?.heads['rated useful'] !== undefined, carried: found?.rated_useful_carried === true };
  }

  test('W-1 supersede: the default successor is asserted and listed through the disputed predecessor\'s ratings; passing disputed keeps it suspended', async () => {
    const a = seed(wdb, 1, { epistemic_status: 'disputed' }); rateAgo(a, 30, 0.8);
    expect(ratedUseful(a)).toEqual({ listed: false, carried: false }); // suspended while disputed
    const restarted = await supersede({ entry_id: a });
    expect(body(wdb, restarted.new_entry_id).epistemic_status).toBe('asserted');
    expect(ratedUseful(restarted.new_entry_id)).toEqual({ listed: true, carried: true });
    const b = seed(wdb, 2, { epistemic_status: 'disputed' }); rateAgo(b, 30, 0.8);
    const kept = await supersede({ entry_id: b, epistemic_status: 'disputed' });
    expect(body(wdb, kept.new_entry_id).epistemic_status).toBe('disputed');
    expect(ratedUseful(kept.new_entry_id)).toEqual({ listed: false, carried: false });
  });

  test('W-2 merge: the default merged entry is asserted and listed through its sources\' ratings; passing disputed keeps it suspended', async () => {
    const c = seed(wdb, 3, { epistemic_status: 'disputed' }); const d = seed(wdb, 4);
    rateAgo(c, 30, 0.8); rateAgo(d, 30, 0.7);
    const merged = await merge({ source_entry_ids: [c, d] });
    expect(body(wdb, merged.new_entry_id).epistemic_status).toBe('asserted');
    expect(ratedUseful(merged.new_entry_id)).toEqual({ listed: true, carried: true });
    const e = seed(wdb, 5, { epistemic_status: 'disputed' }); const f = seed(wdb, 6);
    rateAgo(e, 30, 0.8); rateAgo(f, 30, 0.7);
    const kept = await merge({ source_entry_ids: [e, f], epistemic_status: 'disputed' });
    expect(body(wdb, kept.new_entry_id).epistemic_status).toBe('disputed');
    expect(ratedUseful(kept.new_entry_id)).toEqual({ listed: false, carried: false });
  });
});

// ─── read-feedback co-activation ────────────────────────────────────────────────────────────────────────────────

describe('S-9 read-feedback co-activation pairing is not suspended (real clock: SQLite stamps the ratings)', () => {
  beforeEach(() => { db = createTestDb().db; seedProjectMeta(db, 'p'); seq = 0; db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'"); });
  afterEach(() => cleanupDb(db));
  const pairs = () => db.query('SELECT a_entry_id, b_entry_id, coactivation_count FROM coactivation_pairs ORDER BY a_entry_id, b_entry_id').all();
  function ratePair(statusOfFirst: string): void {
    row({ id: 'p:1', status: statusOfFirst }); row({ id: 'p:2' });
    const session = new SessionManager().getOrCreateSession(db, 'cp102-session', '/isolated/cp102').context;
    rateRetrieval(db, { entry_id: 'p:1', useful_score: 0.8, retrieval_mode: 'context' }, session);
    rateRetrieval(db, { entry_id: 'p:2', useful_score: 0.6, retrieval_mode: 'context' }, session);
  }

  test('two ratings of 0.4 or more in one session pair the entries whether or not one is disputed', () => {
    ratePair('asserted');
    const expected = [{ a_entry_id: 'p:1', b_entry_id: 'p:2', coactivation_count: 1 }];
    expect(pairs()).toEqual(expected);
    cleanupDb(db); db = createTestDb().db; seedProjectMeta(db, 'p'); seq = 0; db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
    ratePair('disputed');
    expect(pairs()).toEqual(expected);
  });

  test('composing a start over a disputed entry writes neither a rating nor a pair', async () => {
    ratePair('disputed');
    const before = JSON.stringify([db.query('SELECT * FROM retrieval_feedback ORDER BY id').all(), pairs()]);
    await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: new Date(Date.now() + 60_000).toISOString(), sessionBoundary: null,
      modelBudget: 25000, indexBudget: 8000, notifications: [], roster: { status: 'unknown' } });
    expect(JSON.stringify([db.query('SELECT * FROM retrieval_feedback ORDER BY id').all(), pairs()])).toBe(before);
  });
});
