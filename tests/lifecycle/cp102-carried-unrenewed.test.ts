/**
 * CP-stm-102 G-CONTROL (`carried_unrenewed`; CP v0.7 §5.2, §7.1 C-7, §7.4, §9): `sams_status`'s curation candidates list the
 * current entries that session start would show as rated useful ONLY through carried ratings (no own rating >= 0.4 within
 * 30 active days, at least one carried event inside its life) and that have no recorded local renewal event since they were
 * written (own rating >= 0.4, a later entry naming them, an indexed session mention). The count is uncapped; up to ten items
 * are listed, latest deciding carried rating first, each with entry ID, title and that rating's time. A mention-unreadable
 * index is flagged, a failure of the class is its own `{error}` and leaves the other classes intact, and with the carry
 * switch off the class is empty without reading anything. The class indexes, repairs and writes nothing.
 *
 * Timeline: the call time is T = 2026-10-14T12:00Z (fake clock) with one session start (10:00) on each of the 71 UTC days up
 * to T's day, so a rating dated k calendar days before T's day has exactly k subsequent active days.
 * Equal-time ties follow the rated-useful list: foundational first, then newest creation and highest numeric row ID.
 * Author: Assistant-Sonnet 2026-10-25T02:03-05:00 (ses_e8e2e0d17ffeKf0EwUnzma3o7r), for the CP-stm-102 implementer
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { snapshot } from '../fixtures/cp084.js';
import { getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { __testOnlySetRatingCarry } from '../../src/constants.js';

const T = '2026-10-14T12:00:00.000Z';
const UUID = 'c1020000-0000-4000-8000-0000000000cb';
let db: Database;
let seq = 0;
let mentionSeq = 0;

const day = (k: number): string => new Date(Date.UTC(2026, 9, 14 - k)).toISOString().slice(0, 10);
const at = (date: string, time: string): number => Date.parse(`${date}T${time}Z`);
const iso = (ms: number): string => new Date(ms).toISOString();

beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p'); seq = 0; mentionSeq = 0;
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
  db.prepare("INSERT INTO project_meta(key, value) VALUES ('project_uuid', ?)").run(UUID);
  for (let k = 70; k >= 0; k--) db.prepare('INSERT INTO sessions(id, started_at) VALUES (?, ?)').run(`s-${day(k)}`, `${day(k)} 10:00:00`);
});
afterEach(() => { __testOnlySetRatingCarry(null); cleanupDb(db); setSystemTime(); });

interface RowOptions { id?: string; supersedes?: number; retired?: boolean; status?: string; created?: string; body?: string }
function row(options: RowOptions = {}): number {
  seq++;
  const created = options.created ?? '2026-10-01 00:00:00';
  return Number(db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, compact_summary, metadata, actor_type,
    created_at, modified_at, supersedes_id, invalid_at, epistemic_status, injection_priority)
    VALUES (?, 'observation', ?, ?, ?, '{"compact_summary_source":"agent_generated"}', 'agent', ?, ?, ?, ?, ?, 'SEARCH_AVAILABLE')`).run(
    options.id ?? `p:${seq}`, `Title ${seq}`, options.body ?? `Body ${seq}`, `Summary ${seq}`, created, created, options.supersedes ?? null,
    options.retired ? '2026-10-02 00:00:00' : null, options.status ?? (options.retired ? 'superseded' : 'asserted')).lastInsertRowid);
}
function rate(id: number, when: string, score: number): void {
  db.prepare(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
    VALUES (?, 's', 'context', ?, ?, 'agent')`).run(id, score, when);
}
function indexMention(content: string, createdAt: string): void {
  const id = ++mentionSeq;
  db.prepare(`INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, embedding_status, created_at)
    VALUES (?, 'ses-mention', ?, 0, 'user', ?, 'complete', ?)`).run(id, id, `hash-${id}`, createdAt);
  db.prepare(`INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses-mention', ?, 0, ?)`).run(id, id, content);
}
const citingRow = (content: string, created: string): number => row({ created, body: content });
interface Head { head: number; predecessor: number; n: number; ratedAt: number }
/** A retired predecessor rated `ratedAgo` days (= active days at the call) before T's day, and its current successor. */
function carriedHead(ratedAgo: number, options: { number: number; createdAgo?: number; score?: number; status?: string }): Head {
  const createdAgo = options.createdAgo ?? ratedAgo;
  const predecessor = row({ id: `p:${options.number + 5000}`, retired: true, created: `${day(ratedAgo + 3)} 00:00:00` });
  rate(predecessor, `${day(ratedAgo)} 09:00:00`, options.score ?? 0.8);
  const head = row({ id: `p:${options.number}`, supersedes: predecessor, created: `${day(createdAgo)} 12:00:00`, status: options.status });
  return { head, predecessor, n: options.number, ratedAt: at(day(ratedAgo), '09:00:00') };
}
const titleOf = (id: number): string => (db.query('SELECT title FROM state_entries WHERE id = ?').get(id) as { title: string }).title;
const idOf = (id: number): string => (db.query('SELECT entry_id FROM state_entries WHERE id = ?').get(id) as { entry_id: string }).entry_id;

async function unrenewed() {
  const result = (await getMaintenanceCandidates(db)).carried_unrenewed;
  if (!result || 'error' in result) throw new Error(`carried_unrenewed is not a result: ${JSON.stringify(result)}`);
  return result;
}
const timeOf = (item: { carried_rating_at: string }): string => item.carried_rating_at;
const listing = (result: Awaited<ReturnType<typeof unrenewed>>) => result.items.map(item => [item.entry_id, timeOf(item)]);
const expectedItem = (head: Head) => [idOf(head.head), iso(head.ratedAt)];

type Prepare = (text: string, ...rest: unknown[]) => unknown;
function sqlLog(): { sql: string[]; stop(): void } {
  const sql: string[] = [];
  const prepare = db.prepare.bind(db) as unknown as Prepare; const query = db.query.bind(db) as unknown as Prepare;
  const prepareSpy = spyOn(db, 'prepare').mockImplementation(((text: string, ...rest: unknown[]) => { sql.push(text); return prepare(text, ...rest); }) as never);
  const querySpy = spyOn(db, 'query').mockImplementation(((text: string, ...rest: unknown[]) => { sql.push(text); return query(text, ...rest); }) as never);
  return { sql, stop() { prepareSpy.mockRestore(); querySpy.mockRestore(); } };
}

describe('G-CONTROL U: membership', () => {
  test('U-1 only entries shown as rated useful through carried ratings alone, with no recorded local renewal, are listed', async () => {
    const young = carriedHead(4, { number: 601 });
    const lowOwn = carriedHead(2, { number: 602, createdAgo: 3 }); rate(lowOwn.head, `${day(1)} 13:00:00`, 0.3); // an own rating below 0.4 renews nothing
    const fetchedOnly = carriedHead(6, { number: 612 });
    for (const type of ['explicit_get', 'search_result']) {
      db.prepare(`INSERT INTO injection_log(session_id, state_entry_id, content_hash, injected_at, injection_type) VALUES ('s', ?, 'h', ?, ?)`)
        .run(fetchedOnly.head, `${day(1)} 13:00:00`, type);
    }
    // Excluded, each with its reason:
    const cited = carriedHead(3, { number: 603 }); citingRow('See p:603 for the current account.', `${day(1)} 13:00:00`);
    const mentioned = carriedHead(3, { number: 604 }); indexMention('we looked at p:604 again', `${day(1)} 13:00:00`);
    const ownRated = carriedHead(3, { number: 605, createdAgo: 4 }); rate(ownRated.head, `${day(1)} 13:00:00`, 0.8); // listed through its own rating, not only carried
    const disputed = carriedHead(3, { number: 606, status: 'disputed' }); // suspended
    const expired = carriedHead(20, { number: 607, createdAgo: 2 }); // beyond its life: not shown in the rated-useful list at all
    const expiredRenewed = carriedHead(20, { number: 608, createdAgo: 2 }); citingRow('See p:608.', `${day(1)} 13:00:00`); // shown, but renewed
    const lowCarried = carriedHead(3, { number: 609, score: 0.3 }); // a carried 0.3 shows nothing
    const plainRated = row({ id: 'p:610' }); rate(plainRated, `${day(3)} 09:00:00`, 0.8); // no earlier version
    row({ id: 'p:611' }); // nothing at all
    const retiredHead = row({ id: 'p:613', supersedes: young.predecessor, retired: true }); // not current
    void [cited, mentioned, ownRated, disputed, expired, expiredRenewed, lowCarried, plainRated, retiredHead];

    const result = await unrenewed();
    expect(listing(result)).toEqual([expectedItem(lowOwn), expectedItem(young), expectedItem(fetchedOnly)]); // latest deciding carried rating first
    expect(result.count).toBe(3);
    expect(result.mentions_unobserved).toBeUndefined();
  });

  test('U-2 each item is entry ID, title and exactly one more value: the deciding carried rating\'s time', async () => {
    const head = carriedHead(5, { number: 621 });
    const result = await unrenewed();
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(Object.keys(item)).toHaveLength(3);
    expect(item.entry_id).toBe(idOf(head.head));
    expect(item.title).toBe(titleOf(head.head));
    expect(timeOf(item)).toBe(iso(head.ratedAt));
  });

  test('U-3 a young carried head with a citation is excluded and the same head without it is included; the citation must come from a later entry', async () => {
    const withCitation = carriedHead(5, { number: 631 }); const without = carriedHead(5, { number: 632 });
    citingRow('See p:631.', `${day(1)} 13:00:00`);
    expect(listing(await unrenewed())).toEqual([expectedItem(without)]);
    // Confusable: a row created before the head that is edited later to name it does not renew it.
    const older = citingRow('Placeholder.', `${day(9)} 00:00:00`);
    db.prepare('UPDATE state_entries SET content = ?, modified_at = ? WHERE id = ?').run('Now cites p:632.', `${day(1)} 13:00:00`, older);
    expect(listing(await unrenewed())).toEqual([expectedItem(without)]);
    void withCitation;
  });

  test('U-4 a review mention in the dialogue index renews (and so removes) the entry; a mention in the call\'s own second does not', async () => {
    const renewed = carriedHead(3, { number: 641 }); const sameSecond = carriedHead(4, { number: 642 });
    expect(listing(await unrenewed())).toEqual([expectedItem(renewed), expectedItem(sameSecond)]);
    indexMention('reviewed p:641 and found it current', '2026-10-14 11:30:00');
    indexMention('reviewed p:642 and found it current', '2026-10-14 12:00:00');
    expect(listing(await unrenewed())).toEqual([expectedItem(sameSecond)]);
  });
});

describe('G-CONTROL U: order, cap and count', () => {
  test('U-5 order is by the latest qualifying carried rating, later than any below-0.4 carried rating', async () => {
    const oldest = carriedHead(9, { number: 701 });
    const newest = carriedHead(2, { number: 702 });
    const middle = carriedHead(6, { number: 703 });
    const twoRatings = carriedHead(8, { number: 704 }); rate(twoRatings.predecessor, `${day(4)} 09:00:00`, 0.7); // deciding: the 4-day rating
    const lowNewer = carriedHead(7, { number: 705 }); rate(lowNewer.predecessor, `${day(1)} 09:00:00`, 0.3); // the newer rating is below 0.4: deciding stays 7 days
    expect(listing(await unrenewed())).toEqual([
      [idOf(newest.head), iso(newest.ratedAt)],
      [idOf(twoRatings.head), iso(at(day(4), '09:00:00'))],
      [idOf(middle.head), iso(middle.ratedAt)],
      [idOf(lowNewer.head), iso(lowNewer.ratedAt)],
      [idOf(oldest.head), iso(oldest.ratedAt)],
    ]);
  });

  test('U-6 the count is uncapped and at most ten items are listed, the ten latest', async () => {
    const heads = Array.from({ length: 12 }, (_, i) => carriedHead(i + 1, { number: 800 + i + 1 }));
    const result = await unrenewed();
    expect(result.count).toBe(12);
    expect(result.items).toHaveLength(10);
    expect(listing(result)).toEqual(heads.slice(0, 10).map(expectedItem));
  });

  test('equal deciding instants use the rated-useful list ties, not lexicographic entry ID or ascending row ID', async () => {
    const first = carriedHead(4, { number: 898 }), second = carriedHead(4, { number: 897 });
    expect(listing(await unrenewed())).toEqual([expectedItem(second), expectedItem(first)]);
    db.prepare('UPDATE state_entries SET foundational=1 WHERE id=?').run(first.head);
    expect(listing(await unrenewed())).toEqual([expectedItem(first), expectedItem(second)]);
  });
});

describe('G-CONTROL U: failure, fallback and read-only', () => {
  test('U-7 an unreadable dialogue index is flagged and the class is computed from ratings and citations alone', async () => {
    const mentionOnly = carriedHead(3, { number: 901 }); indexMention('we looked at p:901 again', `${day(1)} 13:00:00`);
    const cited = carriedHead(3, { number: 902 }); citingRow('See p:902.', `${day(1)} 13:00:00`);
    const healthy = await unrenewed();
    expect(listing(healthy)).toEqual([]); // calibration: both are renewed while the index is readable
    expect(healthy.mentions_unobserved).toBeUndefined();
    db.exec('DROP TABLE session_content_fts'); db.exec('DROP TABLE session_message_embeddings');
    const broken = await unrenewed();
    expect(listing(broken)).toEqual([expectedItem(mentionOnly)]); // the citation still renews, the unobservable mention cannot
    expect(broken.count).toBe(1);
    expect(broken.mentions_unobserved).toBe(true);
    void cited;
  });

  test('U-8 a failure of the class is its own error and leaves the other classes intact', async () => {
    carriedHead(3, { number: 911 });
    const oversized = row({ id: 'p:912' });
    db.prepare('UPDATE state_entries SET estimated_tokens = 3000 WHERE id = ?').run(oversized);
    db.exec('DROP TABLE retrieval_feedback');
    const report = await getMaintenanceCandidates(db);
    expect(typeof (report.carried_unrenewed as { error?: unknown }).error).toBe('string');
    if ('error' in report.oversized || 'error' in report.awaiting_summary) throw new Error('the other classes must not fail with the new one');
    expect(report.oversized.items.map(item => item.entry_id)).toContain('p:912');
    expect(report.awaiting_summary).toEqual({ count: 0, items: [] });
  });

  test('U-9 with the carry switch off the class is empty and reads nothing; with it on the same call reads the ratings', async () => {
    carriedHead(3, { number: 921 });
    const on = sqlLog(); try { expect((await unrenewed()).count).toBe(1); } finally { on.stop(); }
    expect(on.sql.some(text => /retrieval_feedback/.test(text))).toBe(true); // calibration: this instrument sees the read
    __testOnlySetRatingCarry(false);
    const off = sqlLog(); let report: Awaited<ReturnType<typeof getMaintenanceCandidates>>;
    try { report = await getMaintenanceCandidates(db); } finally { off.stop(); }
    expect(report.carried_unrenewed).toEqual({ count: 0, items: [] });
    expect(off.sql.some(text => /retrieval_feedback|session_content_fts|session_message_embeddings/.test(text))).toBe(false);
  });

  test('U-10 the class indexes, repairs and writes nothing', async () => {
    carriedHead(3, { number: 931 }); const cited = carriedHead(3, { number: 932 }); citingRow('See p:932.', `${day(1)} 13:00:00`);
    indexMention('we looked at p:931 again', '2026-10-14 12:00:00');
    const before = snapshot(db);
    expect((await unrenewed()).count).toBe(1);
    expect(snapshot(db)).toBe(before);
    void cited;
  });
});
