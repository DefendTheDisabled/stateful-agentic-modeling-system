/**
 * CP-stm-102 G-CONTROL (mechanism; CP v0.7 §3.2-§3.4, §5.2, §7.4, §9): the carried life, its three renewal events, the
 * index marker, and the failure and fallback contracts of the dialogue-index read. Every expected value is derived by
 * hand from the CP's rules, not read from the implementation, and each positive case has a confusable negative that must
 * give the opposite result.
 *
 * Timeline: selection T = 2026-10-14T12:00Z and one session start (10:00) on each of the 71 UTC days up to T's day, so a
 * rating dated k calendar days before T's day has exactly k subsequent active days at selection (`day(k)` below).
 * The life is L = 15 active days after the later of the rating and the head's latest renewal (own rating >= 0.4, a later
 * entry naming the head, an indexed session mention), and never past the rating's own 30 active days.
 * The L = 7 alternative is checked on the shared production predicate; not covered here: the leases and pin
 * order (cp090-carry.test.ts), disputed suspension (cp102-suspension.test.ts) and the status class
 * (cp102-carried-unrenewed.test.ts).
 * Author: Assistant-Sonnet 2026-10-25T02:03-05:00 (ses_e8e2e0d17ffeKf0EwUnzma3o7r), for the CP-stm-102 implementer
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { StartIndexEntry } from '../../src/types.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { readSnapshotData, readCarriedRatings, readActiveDays, carriedRatingWithinLife, isCurrentStartRow, type RatingEvidence } from '../../src/injection/snapshot-data.js';
import { rankStartIndex, readStartIndexEvidence } from '../../src/injection/start-index.js';
import { formatStartIndexLine, formatStateBlock } from '../../src/injection/formatting.js';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { __testOnlySetRatingCarry, CARRIED_RATING_LIFE_ACTIVE_DAYS } from '../../src/constants.js';

const T = '2026-10-14T12:00:00.000Z';
const UUID = 'c1020000-0000-4000-8000-0000000000ca';
const FOREIGN_UUID = 'c1020000-0000-4000-8000-0000000000cb';
let db: Database;
let seq = 0;
let mentionSeq = 0;

/** The UTC date k days before T's day. */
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

// ─── fixtures ───────────────────────────────────────────────────────────────────────────────────────────────────

interface RowOptions {
  id?: string; supersedes?: number; retired?: boolean; status?: string; created?: string; tags?: string; body?: string;
  type?: string; priority?: string;
}
function row(options: RowOptions = {}): number {
  seq++;
  const created = options.created ?? '2026-10-01 00:00:00';
  return Number(db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, compact_summary, metadata, actor_type,
    created_at, modified_at, supersedes_id, invalid_at, epistemic_status, tags, injection_priority)
    VALUES (?, ?, ?, ?, ?, '{"compact_summary_source":"agent_generated"}', 'agent', ?, ?, ?, ?, ?, ?, ?)`).run(
    options.id ?? `p:${seq}`, options.type ?? 'observation', `Title ${seq}`, options.body ?? `Body ${seq}`, `Summary ${seq}`,
    created, created, options.supersedes ?? null, options.retired ? '2026-10-02 00:00:00' : null,
    options.status ?? (options.retired ? 'superseded' : 'asserted'), options.tags ?? null, options.priority ?? 'SEARCH_AVAILABLE').lastInsertRowid);
}
function entryId(id: number): string { return (db.query('SELECT entry_id FROM state_entries WHERE id = ?').get(id) as { entry_id: string }).entry_id; }
function rate(id: number, when: string, score: number, mode = 'context'): void {
  db.prepare(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
    VALUES (?, 's', ?, ?, ?, 'agent')`).run(id, mode, score, when);
}
/** One indexed dialogue chunk: its FTS row and its session_message_embeddings metadata row (either can be withheld). */
function indexMention(content: string, createdAt: string, options: { metadata?: boolean; chunk?: boolean; role?: 'user' | 'assistant' } = {}): void {
  const id = ++mentionSeq;
  if (options.metadata !== false) {
    db.prepare(`INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, embedding_status, created_at)
      VALUES (?, 'ses-mention', ?, 0, ?, ?, 'complete', ?)`).run(id, id, options.role ?? 'user', `hash-${id}`, createdAt);
  }
  if (options.chunk !== false) {
    db.prepare(`INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (?, 'ses-mention', ?, 0, ?)`)
      .run(id, id, content);
  }
}
/** A later entry that may name another entry in its stored content. */
function citingRow(content: string, created: string): number { return row({ created, body: content }); }
function fill(count: number): void { for (let i = 0; i < count; i++) row({ created: '2026-10-14 11:00:00' }); }
function dropDialogueIndex(): void { db.exec('DROP TABLE session_content_fts'); db.exec('DROP TABLE session_message_embeddings'); }

interface Head { head: number; predecessor: number; n: number; ratedAt: number }
/**
 * A retired predecessor rated `ratedAgo` days (= active days at selection) before T's day, and its current successor,
 * created `createdAgo` days before T's day at 12:00 (default: the day of the rating, after it).
 */
function carriedHead(ratedAgo: number, options: { number: number; createdAgo?: number; score?: number; status?: string; tags?: string }): Head {
  const createdAgo = options.createdAgo ?? ratedAgo;
  const predecessor = row({ id: `p:${options.number + 5000}`, retired: true, created: `${day(ratedAgo + 3)} 00:00:00`, tags: options.tags });
  rate(predecessor, `${day(ratedAgo)} 09:00:00`, options.score ?? 0.8);
  const head = row({ id: `p:${options.number}`, supersedes: predecessor, created: `${day(createdAgo)} 12:00:00`, status: options.status, tags: options.tags });
  return { head, predecessor, n: options.number, ratedAt: at(day(ratedAgo), '09:00:00') };
}

/** The composer's ratings view at a selection instant: carried events within their life. */
function life(selectedAt = T): Map<number, RatingEvidence[]> {
  const data = readSnapshotData(db, selectedAt);
  return readCarriedRatings(db, data, readActiveDays(db, data.selectedMs));
}
const carriedOf = (view: Map<number, RatingEvidence[]>, head: number): RatingEvidence[] => (view.get(head) ?? []).filter(event => event.carried === true);
const survives = (view: Map<number, RatingEvidence[]>, head: number): boolean => carriedOf(view, head).length > 0;

function ranked(): StartIndexEntry[] {
  const data = readSnapshotData(db, T); const days = readActiveDays(db, data.selectedMs);
  const pool = data.rows.filter(isCurrentStartRow);
  return rankStartIndex(pool, data, readStartIndexEvidence(db, data, pool, [], 'p', null, readCarriedRatings(db, data, days), days)).entries;
}
const rankedEntry = (id: number): StartIndexEntry | undefined => ranked().find(entry => entry.entry_id === entryId(id));

async function start(options: { indexBudget?: number } = {}) {
  const state = await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T, sessionBoundary: null,
    modelBudget: 25000, indexBudget: options.indexBudget ?? 8000, notifications: [], roster: { status: 'unknown' } });
  return { state, text: formatStateBlock(state) };
}
function lineFor(text: string, id: number): string | undefined {
  const display = entryId(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split('\n').find(line => new RegExp(`(^|[^\\w:])${display}(?!\\d)`).test(line) && line.startsWith('- '));
}

type Prepare = (text: string, ...rest: unknown[]) => unknown;
/** Records the text of every statement prepared or queried on the test database until stop() is called. */
function sqlLog(): { sql: string[]; stop(): void } {
  const sql: string[] = [];
  const prepare = db.prepare.bind(db) as unknown as Prepare; const query = db.query.bind(db) as unknown as Prepare;
  const prepareSpy = spyOn(db, 'prepare').mockImplementation(((text: string, ...rest: unknown[]) => { sql.push(text); return prepare(text, ...rest); }) as never);
  const querySpy = spyOn(db, 'query').mockImplementation(((text: string, ...rest: unknown[]) => { sql.push(text); return query(text, ...rest); }) as never);
  return { sql, stop() { prepareSpy.mockRestore(); querySpy.mockRestore(); } };
}
/** Makes every statement that touches the dialogue index fail, as an unreadable index would, until restore() is called. */
function breakDialogueIndex(): { restore(): void } {
  const prepare = db.prepare.bind(db) as unknown as Prepare; const query = db.query.bind(db) as unknown as Prepare;
  const guard = (text: string) => { if (/session_content_fts|session_message_embeddings/.test(text)) throw new Error('fixture: dialogue index unreadable'); };
  const prepareSpy = spyOn(db, 'prepare').mockImplementation(((text: string, ...rest: unknown[]) => { guard(text); return prepare(text, ...rest); }) as never);
  const querySpy = spyOn(db, 'query').mockImplementation(((text: string, ...rest: unknown[]) => { guard(text); return query(text, ...rest); }) as never);
  return { restore() { prepareSpy.mockRestore(); querySpy.mockRestore(); } };
}
/**
 * A dialogue-index read that dies part way: the first execution of a statement on session_content_fts succeeds, every later
 * one throws. `executions()` counts the attempts, so a test can show the failure really was reached.
 */
function breakDialogueIndexAfterFirstRead(): { restore(): void; executions(): number } {
  const prepare = db.prepare.bind(db) as unknown as (text: string, ...rest: unknown[]) => any;
  const query = db.query.bind(db) as unknown as (text: string, ...rest: unknown[]) => any;
  let executions = 0;
  const wrap = (statement: any): any => new Proxy(statement, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (['all', 'get', 'values', 'iterate', 'run'].includes(String(property))) {
          executions++;
          if (executions > 1) throw new Error('fixture: dialogue index read died part way');
        }
        return value.apply(target, args);
      };
    },
  });
  const prepareSpy = spyOn(db, 'prepare').mockImplementation(((text: string, ...rest: unknown[]) => {
    const statement = prepare(text, ...rest); return /session_content_fts/.test(text) ? wrap(statement) : statement;
  }) as never);
  const querySpy = spyOn(db, 'query').mockImplementation(((text: string, ...rest: unknown[]) => {
    const statement = query(text, ...rest); return /session_content_fts/.test(text) ? wrap(statement) : statement;
  }) as never);
  return { restore() { prepareSpy.mockRestore(); querySpy.mockRestore(); }, executions: () => executions };
}

/** The three renewal events (CP §3.2) as fixture writers: each lands `when` and names the head `n` (or is its own rating). */
const RENEWALS: Array<{ name: string; renew: (head: Head, when: string) => void }> = [
  { name: '(r) the head\'s own rating >= 0.4', renew: (h, when) => rate(h.head, when, 0.9) },
  { name: '(c) a later entry naming the head', renew: (h, when) => { citingRow(`Follow-up on p:${h.n}.`, when); } },
  { name: '(t) an indexed session mention', renew: (h, when) => indexMention(`we revisited p:${h.n} with the user`, when) },
];

// ─── L: the life ────────────────────────────────────────────────────────────────────────────────────────────────

describe('G-CONTROL L: the carried life at L = 15 active days, capped by the rating\'s own 30', () => {
  test('the life constant is 15', () => { expect(CARRIED_RATING_LIFE_ACTIVE_DAYS).toBe(15); });

  test('L = 7 uses the same production predicate: active ages 6/7 survive/fail, with the original 30-day cap', () => {
    const t = Date.parse(T), days = readActiveDays(db, t);
    const event = (age: number) => ({ at: at(day(age), '09:00:00'), score: .8, carried: true as const });
    expect(carriedRatingWithinLife(event(6), -Infinity, days, t, 7)).toBe(true);
    expect(carriedRatingWithinLife(event(7), -Infinity, days, t, 7)).toBe(false);
    expect(carriedRatingWithinLife(event(29), at(day(6), '13:00:00'), days, t, 7)).toBe(true);
    expect(carriedRatingWithinLife(event(29), at(day(7), '13:00:00'), days, t, 7)).toBe(false);
    expect(carriedRatingWithinLife(event(30), at(day(1), '13:00:00'), days, t, 7)).toBe(false);
  });

  test('L-1 without renewal a carried rating survives at age 1 and 14 and does not at 15, 29, 30 or 45; creating the head renews nothing', () => {
    const ages = [1, 14, 15, 29, 30, 45];
    const heads = ages.map(age => [age, carriedHead(age, { number: 100 + age, createdAgo: 1 })] as const);
    const view = life();
    expect(heads.map(([age, h]) => [age, survives(view, h.head)]))
      .toEqual([[1, true], [14, true], [15, false], [29, false], [30, false], [45, false]]);
  });

  test('L-1 a surviving carried event keeps its original time, score and the mark', () => {
    const h = carriedHead(14, { number: 114 });
    expect(life().get(h.head)).toEqual([{ at: h.ratedAt, score: 0.8, carried: true }]);
  });

  for (const renewal of RENEWALS) {
    test(`L-2 ${renewal.name} renews a stale carried rating: ages 15 and 29 survive, 30 does not; 14 survives with or without`, () => {
      const heads = [14, 15, 29, 30].map(age => [age, carriedHead(age, { number: 200 + age, createdAgo: 2 })] as const);
      for (const [, h] of heads) renewal.renew(h, `${day(1)} 13:00:00`);
      const view = life();
      expect(heads.map(([age, h]) => [age, survives(view, h.head)])).toEqual([[14, true], [15, true], [29, true], [30, false]]);
    });

    test(`L-3 ${renewal.name}: the renewal itself must be younger than 15 active days (14 keeps the rating, 15 does not)`, () => {
      const keeps = carriedHead(22, { number: 301, createdAgo: 21 }); const lapses = carriedHead(22, { number: 302, createdAgo: 21 });
      renewal.renew(keeps, `${day(14)} 13:00:00`); renewal.renew(lapses, `${day(15)} 13:00:00`);
      const view = life();
      expect([survives(view, keeps.head), survives(view, lapses.head)]).toEqual([true, false]);
    });
  }

  test('L-4 repeated renewal by every source never extends a carried rating past its own 30 active days', () => {
    const heads = [29, 30, 31, 45].map(age => [age, carriedHead(age, { number: 400 + age, createdAgo: 2 })] as const);
    for (const [, h] of heads) for (const renewal of RENEWALS) renewal.renew(h, `${day(1)} 13:00:00`);
    const view = life();
    expect(heads.map(([age, h]) => [age, survives(view, h.head)])).toEqual([[29, true], [30, false], [31, false], [45, false]]);
  });

  test('L-5 renewal changes neither the rating\'s date nor its order: the line keeps the original age, the event list keeps time order', () => {
    const cited = carriedHead(20, { number: 501, createdAgo: 2 }); citingRow('Follow-up on p:501.', `${day(1)} 13:00:00`);
    const rated = carriedHead(20, { number: 502, createdAgo: 2 }); rate(rated.head, `${day(1)} 13:00:00`, 0.9);
    expect(life().get(rated.head)).toEqual([{ at: rated.ratedAt, score: 0.8, carried: true }, { at: at(day(1), '13:00:00'), score: 0.9 }]);
    const entry = rankedEntry(cited.head)!;
    expect(entry.rated_useful_at).toBe(iso(cited.ratedAt));
    expect(entry.rated_useful_carried).toBe(true);
    expect(formatStartIndexLine(entry, 'p', T)).toContain('earlier version rated useful 20d ago');
  });

  test('L-6 non-renewals: an own rating of 0.3999, a fetch and a later rating of the replaced version leave a stale rating dead; 0.4 renews', () => {
    const low = carriedHead(20, { number: 601, createdAgo: 2 }); rate(low.head, `${day(1)} 13:00:00`, 0.3999);
    const boundary = carriedHead(20, { number: 602, createdAgo: 2 }); rate(boundary.head, `${day(1)} 13:00:00`, 0.4);
    const fetched = carriedHead(20, { number: 603, createdAgo: 2 });
    for (const type of ['explicit_get', 'search_result', 'mode3_retrieval']) {
      db.prepare(`INSERT INTO injection_log(session_id, state_entry_id, content_hash, injected_at, injection_type) VALUES ('s', ?, 'h', ?, ?)`)
        .run(fetched.head, `${day(1)} 13:00:00`, type);
    }
    db.prepare('UPDATE state_entries SET access_count = 5, last_accessed_at = ? WHERE id = ?').run(`${day(1)} 13:00:00`, fetched.head);
    const replaced = carriedHead(22, { number: 604, createdAgo: 21 });
    rate(replaced.predecessor, `${day(5)} 09:00:00`, 0.8); // the replaced version is rated again 5 days ago: not a rating of the head
    const view = life();
    expect(survives(view, low.head)).toBe(false);
    expect(survives(view, boundary.head)).toBe(true);
    expect(survives(view, fetched.head)).toBe(false);
    // The 22-day-old rating is dead; the fresh one lives by its own age, and only it remains.
    expect(carriedOf(view, replaced.head).map(event => event.at)).toEqual([at(day(5), '09:00:00')]);
  });

  test('L-7 an own rating dated before the head\'s creation is not a renewal; the same rating dated after it is', () => {
    const before = carriedHead(20, { number: 701, createdAgo: 2 }); rate(before.head, `${day(4)} 13:00:00`, 0.9);
    const after = carriedHead(20, { number: 702, createdAgo: 2 }); rate(after.head, `${day(1)} 13:00:00`, 0.9);
    const view = life();
    expect(survives(view, before.head)).toBe(false);
    expect(survives(view, after.head)).toBe(true);
    // The early rating is still the head's own rating: it stays in the list, unmarked.
    expect((view.get(before.head) ?? []).filter(event => event.carried !== true).map(event => event.score)).toEqual([0.9]);
  });

  test('L-8 carried events below 0.4 are kept whatever their age; carried events of 0.4 or more are dropped beyond their life', () => {
    const lows = [3, 20, 35].map(age => [age, carriedHead(age, { number: 800 + age, score: 0.3, createdAgo: 1 })] as const);
    const highs = [3, 20, 35].map(age => [age, carriedHead(age, { number: 850 + age, score: 0.8, createdAgo: 1 })] as const);
    const view = life();
    expect(lows.map(([age, h]) => [age, carriedOf(view, h.head).length])).toEqual([[3, 1], [20, 1], [35, 1]]);
    expect(highs.map(([age, h]) => [age, carriedOf(view, h.head).length])).toEqual([[3, 1], [20, 0], [35, 0]]);
  });

  test('L-9 without the days argument no life applies: every carried event is kept and marked (the older callers and tests)', () => {
    const old = carriedHead(35, { number: 901, createdAgo: 1 });
    expect(readCarriedRatings(db, readSnapshotData(db, T)).get(old.head)).toEqual([{ at: old.ratedAt, score: 0.8, carried: true }]);
    expect(survives(life(), old.head)).toBe(false);
  });

  test('L-10 the life counts active project days, not calendar days: 100 calendar days with 3 session days keep a rating; 15 session days end it', () => {
    db.exec('DELETE FROM sessions');
    for (const date of ['2026-10-12', '2026-10-13', '2026-10-14']) db.prepare('INSERT INTO sessions(id, started_at) VALUES (?, ?)').run(`s-${date}`, `${date} 10:00:00`);
    const old = carriedHead(100, { number: 1001, createdAgo: 99 });
    expect(survives(life(), old.head)).toBe(true);
    expect(formatStartIndexLine(rankedEntry(old.head)!, 'p', T)).toContain('earlier version rated useful 100d ago');
    // Twelve more session days spread over the quiet months after the rating make 15 subsequent active days.
    for (let i = 0; i < 12; i++) {
      const date = new Date(Date.UTC(2026, 6, 10 + 7 * i)).toISOString().slice(0, 10);
      db.prepare('INSERT INTO sessions(id, started_at) VALUES (?, ?)').run(`s-${date}`, `${date} 10:00:00`);
    }
    expect(survives(life(), old.head)).toBe(false);
  });
});

// ─── R: renewal evidence matching ──────────────────────────────────────────────────────────────────────────────

const FORMS: Array<{ label: string; text: (n: number) => string; renews: boolean }> = [
  { label: 'display form', text: n => `Builds on p:${n}.`, renews: true },
  { label: 'display form, upper case', text: n => `Builds on P:${n}.`, renews: true },
  { label: 'stored UUID form', text: n => `Builds on ${UUID}:${n}.`, renews: true },
  { label: 'stored UUID form, upper case', text: n => `Builds on ${UUID.toUpperCase()}:${n}.`, renews: true },
  { label: 'inside punctuation', text: n => `(see p:${n}), and p:${n}.`, renews: true },
  { label: 'a longer number (appended 1)', text: n => `Builds on p:${n}1.`, renews: false },
  { label: 'a longer number (appended 0)', text: n => `Builds on p:${n}0.`, renews: false },
  { label: 'a shorter number', text: n => `Builds on p:${Math.floor(n / 10)}.`, renews: false },
  { label: 'another project name', text: n => `Builds on q:${n}.`, renews: false },
  { label: 'another project UUID', text: n => `Builds on ${FOREIGN_UUID}:${n}.`, renews: false },
  { label: 'letters before the name', text: n => `Builds on xp:${n}.`, renews: false },
  { label: 'a letter after the number', text: n => `Builds on p:${n}a.`, renews: false },
  { label: 'an underscore after the number', text: n => `Builds on p:${n}_x.`, renews: false },
  { label: 'a hyphen before the name', text: n => `Builds on -p:${n}.`, renews: false },
  { label: 'a leading zero', text: n => `Builds on p:0${n}.`, renews: false },
  { label: 'the bare number without an ID', text: n => `Builds on ${n}.`, renews: false },
];

describe('G-CONTROL R: which text renews (display and stored forms, case, token boundaries, the actual FTS query)', () => {
  for (const [channel, put] of [
    ['(c) the stored content of a later entry', (text: string, when: string) => { citingRow(text, when); }],
    ['(t) the session_content_fts chunk with its metadata row', (text: string, when: string) => indexMention(text, when)],
  ] as const) {
    test(`R-1 ${channel}: forms and boundaries, one stale head per case`, () => {
      const cases = FORMS.map((form, i) => ({ form, h: carriedHead(20, { number: 1000 + 100 * i, createdAgo: 2 }) }));
      for (const { form, h } of cases) put(form.text(h.n), `${day(1)} 13:00:00`);
      const view = life();
      expect(cases.map(({ form, h }) => [form.label, survives(view, h.head)])).toEqual(FORMS.map(form => [form.label, form.renews]));
    });
  }

  test('R-2 a renewal is identified by the head\'s number, whichever form its own stored entry ID takes, and never by the replaced version\'s number', () => {
    const stored = carriedHead(20, { number: 2001, createdAgo: 2 });
    db.prepare('UPDATE state_entries SET entry_id = ? WHERE id = ?').run(`${UUID}:2001`, stored.head);
    citingRow('Follow-up on p:2001.', `${day(1)} 13:00:00`); // display form names a head stored under its UUID form
    const predecessorNamed = carriedHead(20, { number: 2002, createdAgo: 2 });
    citingRow(`Follow-up on p:${2002 + 5000}.`, `${day(1)} 13:00:00`); // names the replaced version, not the head
    const view = life();
    expect(survives(view, stored.head)).toBe(true);
    expect(survives(view, predecessorNamed.head)).toBe(false);
  });

  test('R-3 (c) a citing entry must be another entry created after the head: older rows edited later, the head\'s own text and rows after t do not count', () => {
    const edited = carriedHead(20, { number: 2101, createdAgo: 2 });
    const older = citingRow('Placeholder text.', `${day(9)} 00:00:00`); // created before the head...
    db.prepare('UPDATE state_entries SET content = ?, modified_at = ? WHERE id = ?').run('Now cites p:2101.', `${day(1)} 13:00:00`, older); // ...edited to name it later
    const self = carriedHead(20, { number: 2102, createdAgo: 2 });
    db.prepare('UPDATE state_entries SET content = ? WHERE id = ?').run('This entry is p:2102.', self.head);
    const view = life();
    expect(survives(view, edited.head)).toBe(false); // an in-place addition is dated to the row's creation
    expect(survives(view, self.head)).toBe(false);
  });

  test('R-4 (c) boundaries: after the head\'s creation, at or before t', () => {
    const rows = [
      ['at the head\'s creation instant', `${day(2)} 12:00:00`, false],
      ['one second after the head\'s creation', `${day(2)} 12:00:01`, true],
      ['exactly at t', '2026-10-14 12:00:00', true],
      ['one second after t', '2026-10-14 12:00:01', false],
    ] as const;
    const cases = rows.map(([label, created, renews], i) => ({ label, renews, h: carriedHead(20, { number: 2200 + i, createdAgo: 2 }), created }));
    for (const { h, created } of cases) citingRow(`Follow-up on p:${h.n}.`, created);
    const view = life();
    expect(cases.map(({ label, h }) => [label, survives(view, h.head)])).toEqual(cases.map(({ label, renews }) => [label, renews]));
  });

  test('R-5 (r) boundaries: recorded after the head\'s creation, at or before t (a rating after t is not read at all)', () => {
    const rows = [
      ['at the head\'s creation instant', `${day(2)} 12:00:00`, false],
      ['one second after the head\'s creation', `${day(2)} 12:00:01`, true],
      ['exactly at t', '2026-10-14 12:00:00', true],
      ['one second after t', '2026-10-14 12:00:01', false],
    ] as const;
    const cases = rows.map(([label, when, renews], i) => ({ label, renews, h: carriedHead(20, { number: 2300 + i, createdAgo: 2 }), when }));
    for (const { h, when } of cases) rate(h.head, when, 0.9);
    const view = life();
    expect(cases.map(({ label, h }) => [label, survives(view, h.head)])).toEqual(cases.map(({ label, renews }) => [label, renews]));
  });

  test('R-6 (t) boundaries: after the head\'s creation and strictly before t\'s second', () => {
    const rows = [
      ['at the head\'s creation instant', `${day(2)} 12:00:00`, false],
      ['one second after the head\'s creation', `${day(2)} 12:00:01`, true],
      ['one second before t', '2026-10-14 11:59:59', true],
      ['in t\'s own second', '2026-10-14 12:00:00', false],
      ['after t', '2026-10-14 12:00:01', false],
    ] as const;
    const cases = rows.map(([label, when, renews], i) => ({ label, renews, h: carriedHead(20, { number: 2400 + i, createdAgo: 2 }), when }));
    for (const { h, when } of cases) indexMention(`p:${h.n} came up again`, when);
    const view = life();
    expect(cases.map(({ label, h }) => [label, survives(view, h.head)])).toEqual(cases.map(({ label, renews }) => [label, renews]));
  });

  test('R-7 (t) a selection instant inside a second excludes that whole second, not just the instants after it', () => {
    const inSecond = carriedHead(20, { number: 2501, createdAgo: 2 }); const before = carriedHead(20, { number: 2502, createdAgo: 2 });
    indexMention('p:2501 came up again', '2026-10-14 12:00:00'); indexMention('p:2502 came up again', '2026-10-14 11:59:59');
    const view = life('2026-10-14T12:00:00.500Z');
    expect([survives(view, inSecond.head), survives(view, before.head)]).toEqual([false, true]);
  });

  test('R-8 (t) either role counts, and a chunk counts only with both its FTS row and its metadata row', () => {
    const user = carriedHead(20, { number: 2601, createdAgo: 2 }); const assistant = carriedHead(20, { number: 2602, createdAgo: 2 });
    const noMetadata = carriedHead(20, { number: 2603, createdAgo: 2 }); const noChunk = carriedHead(20, { number: 2604, createdAgo: 2 });
    indexMention('p:2601 came up again', `${day(1)} 13:00:00`, { role: 'user' });
    indexMention('p:2602 came up again', `${day(1)} 13:00:00`, { role: 'assistant' });
    indexMention('p:2603 came up again', `${day(1)} 13:00:00`, { metadata: false }); // an orphan FTS chunk
    indexMention('p:2604 came up again', `${day(1)} 13:00:00`, { chunk: false }); // metadata without its chunk
    const view = life();
    expect([user, assistant, noMetadata, noChunk].map(h => survives(view, h.head))).toEqual([true, true, false, false]);
  });
});

// ─── M: the marker ─────────────────────────────────────────────────────────────────────────────────────────────

function listed(overrides: Partial<StartIndexEntry> = {}): StartIndexEntry {
  return { entry_id: 'p:9', type: 'observation', title: 'Title 9', section: null, confidence: 0.8, epistemic_status: 'asserted',
    compact_summary: 'A summary', compact_summary_source: 'agent_generated', staleness_days: 1, heads: { 'rated useful': 1 },
    fused_score: 0.01, revision_at: '2026-10-13T00:00:00.000Z', rated_useful_at: '2026-10-10T09:00:00.000Z',
    lease: { state: 'unendorsed', tag_at: null, renewed_at: null }, reserved: false, ...overrides };
}

describe('G-CONTROL M: the rated-useful marker (CP §3.4)', () => {
  test('M-1 a carried deciding rating prints "earlier version rated useful Nd ago"; an own one prints "rated useful Nd ago"', () => {
    const c = carriedHead(10, { number: 1101 });
    const own = row({ id: 'p:1102' }); rate(own, `${day(5)} 09:00:00`, 0.8);
    const carriedEntry = rankedEntry(c.head)!; const ownEntry = rankedEntry(own)!;
    expect(carriedEntry.rated_useful_carried).toBe(true);
    expect(formatStartIndexLine(carriedEntry, 'p', T)).toContain('earlier version rated useful 10d ago');
    expect(ownEntry.rated_useful_carried).toBeFalsy();
    expect(formatStartIndexLine(ownEntry, 'p', T)).toContain('rated useful 5d ago');
    expect(formatStartIndexLine(ownEntry, 'p', T)).not.toContain('earlier version');
  });

  test('M-2 the marker adds exactly 16 characters to an unreserved line and changes nothing else in it', () => {
    const entry = rankedEntry(carriedHead(10, { number: 1111 }).head)!;
    const { rated_useful_carried, ...unmarked } = entry; void rated_useful_carried;
    const marked = formatStartIndexLine(entry, 'p', T); const plain = formatStartIndexLine(unmarked, 'p', T);
    expect(marked.length - plain.length).toBe(16);
    expect(marked.replace('earlier version ', '')).toBe(plain);
  });

  test('M-3 an own rating at the same instant wins whatever the scores and whichever was recorded first; an own rating below 0.4 does not', () => {
    const X = `${day(5)} 09:00:00`;
    const tie = (number: number, carriedScore: number, ownScore: number, ownFirst: boolean): number => {
      const predecessor = row({ id: `p:${number + 5000}`, retired: true });
      const head = row({ id: `p:${number}`, supersedes: predecessor, created: `${day(6)} 12:00:00` });
      if (ownFirst) { rate(head, X, ownScore); rate(predecessor, X, carriedScore); } else { rate(predecessor, X, carriedScore); rate(head, X, ownScore); }
      return head;
    };
    const cases = [
      ['carried higher, carried recorded first', tie(1201, 0.9, 0.4, false)], ['carried higher, own recorded first', tie(1202, 0.9, 0.4, true)],
      ['own higher, carried recorded first', tie(1203, 0.4, 0.9, false)], ['own higher, own recorded first', tie(1204, 0.4, 0.9, true)],
    ] as const;
    for (const [label, head] of cases) {
      const entry = rankedEntry(head)!;
      expect([label, entry.rated_useful_at, entry.rated_useful_carried === true]).toEqual([label, iso(at(day(5), '09:00:00')), false]);
      expect(formatStartIndexLine(entry, 'p', T)).not.toContain('earlier version');
    }
    // Confusable: an own rating that does not qualify (0.3) cannot win the tie, so the carried rating decides and is marked.
    const lowOwn = rankedEntry(tie(1205, 0.8, 0.3, false))!;
    expect(lowOwn.rated_useful_carried).toBe(true);
    expect(formatStartIndexLine(lowOwn, 'p', T)).toContain('earlier version rated useful 5d ago');
  });

  test('M-4 when the own rating is older than a surviving carried one the carried rating decides and the line is marked (accepted limitation)', () => {
    const predecessor = row({ id: 'p:6301', retired: true });
    const head = row({ id: 'p:1301', supersedes: predecessor, created: `${day(9)} 12:00:00` });
    rate(head, `${day(8)} 09:00:00`, 0.8); rate(predecessor, `${day(5)} 09:00:00`, 0.8);
    const entry = rankedEntry(head)!;
    expect(entry.rated_useful_at).toBe(iso(at(day(5), '09:00:00')));
    expect(entry.rated_useful_carried).toBe(true);
    expect(formatStartIndexLine(entry, 'p', T)).toContain('earlier version rated useful 5d ago');
  });

  test('M-5 a newer carried event beyond its life does not decide over an older surviving own rating; within its life it does', () => {
    const expired = row({ id: 'p:6401', retired: true });
    const dead = row({ id: 'p:1401', supersedes: expired, created: `${day(25)} 12:00:00` });
    rate(dead, `${day(22)} 09:00:00`, 0.8); rate(expired, `${day(18)} 09:00:00`, 0.9); // carried and newer, but 18 active days old
    const deadEntry = rankedEntry(dead)!;
    expect(deadEntry.rated_useful_at).toBe(iso(at(day(22), '09:00:00')));
    expect(deadEntry.rated_useful_carried).toBeFalsy();
    expect(formatStartIndexLine(deadEntry, 'p', T)).toContain('rated useful 22d ago');
    expect(formatStartIndexLine(deadEntry, 'p', T)).not.toContain('earlier version');
    // Confusable: the same shape with the carried rating inside its life: it is the newer rating and decides.
    const fresh = row({ id: 'p:6402', retired: true });
    const alive = row({ id: 'p:1402', supersedes: fresh, created: `${day(25)} 12:00:00` });
    rate(alive, `${day(22)} 09:00:00`, 0.8); rate(fresh, `${day(10)} 09:00:00`, 0.9);
    const aliveEntry = rankedEntry(alive)!;
    expect(aliveEntry.rated_useful_at).toBe(iso(at(day(10), '09:00:00')));
    expect(aliveEntry.rated_useful_carried).toBe(true);
  });

  test('M-6 a reserved (curated) line shows only "curated", never the marker', () => {
    const base = listed({ rated_useful_carried: true });
    expect(formatStartIndexLine(base, 'p', T)).toContain('earlier version rated useful 4d ago');
    const reserved = formatStartIndexLine({ ...base, reserved: true }, 'p', T);
    expect(reserved.endsWith('(curated)')).toBe(true);
    expect(reserved).not.toContain('earlier version');
    expect(reserved).not.toContain('rated useful');
    expect(formatStartIndexLine(listed({ rated_useful_carried: true, heads: {} }), 'p', T)).not.toContain('earlier version');
  });

  test('M-7 at a start the marker shows on an unreserved line, a reserved line stays "curated", and the start counts the reserved lines resting on a carried rating', async () => {
    const tag = '["startindex-20261012T1000Z"]';
    const reservedCarried = carriedHead(2, { number: 1411, tags: tag });
    const reservedOwn = carriedHead(5, { number: 1412, tags: tag }); rate(reservedOwn.head, `${day(1)} 13:00:00`, 0.8);
    const unreserved = carriedHead(2, { number: 1413 });
    fill(30);
    const { state, text } = await start();
    const line = (head: Head) => lineFor(text, head.head) ?? '';
    expect(line(reservedCarried)).toMatch(/\(curated\)$/);
    expect(line(reservedCarried)).not.toContain('earlier version');
    expect(line(reservedOwn)).toMatch(/\(curated\)$/);
    expect(line(unreserved)).toContain('earlier version rated useful 2d ago');
    expect(state.metadata.carried_reserved).toBe(1); // only the reserved line whose deciding rating is carried
    expect(state.snapshot!.index.find(entry => entry.entry_id === entryId(reservedCarried.head))!.reserved).toBe(true);
  });

  test('M-8 at a start a carried head is marked, an own-rated head is not, and with the switch off neither carried line appears', async () => {
    const c = carriedHead(10, { number: 1421 });
    const own = row({ id: 'p:1422' }); rate(own, `${day(5)} 09:00:00`, 0.8);
    fill(30);
    const on = await start();
    expect(lineFor(on.text, c.head)).toContain('earlier version rated useful 10d ago');
    expect(lineFor(on.text, own)).toContain('rated useful 5d ago');
    expect(lineFor(on.text, own)).not.toContain('earlier version');
    __testOnlySetRatingCarry(false);
    const off = await start();
    expect(lineFor(off.text, c.head) ?? '').not.toContain('rated useful');
    expect(lineFor(off.text, own)).toContain('rated useful 5d ago');
    expect(off.state.metadata.carried_reserved ?? 0).toBe(0);
  });
});

// ─── F: failure and fallback ───────────────────────────────────────────────────────────────────────────────────

describe('G-CONTROL F: the dialogue-index read fails closed and flagged; the start is never failed', () => {
  test('F-1 an unreadable index: mention renewals are unobserved and flagged, rating and citation renewals still count, the start completes', async () => {
    const mentionOnly = carriedHead(20, { number: 1501, createdAgo: 2 });
    const cited = carriedHead(20, { number: 1502, createdAgo: 2 }); citingRow('Follow-up on p:1502.', `${day(1)} 13:00:00`);
    const rated = carriedHead(20, { number: 1503, createdAgo: 2 }); rate(rated.head, `${day(1)} 13:00:00`, 0.9);
    indexMention('p:1501 came up again', `${day(1)} 13:00:00`);
    fill(30);
    const healthy = await start();
    expect(healthy.state.metadata.carry_mentions_unobserved).toBeUndefined();
    expect(lineFor(healthy.text, mentionOnly.head)).toContain('earlier version rated useful 20d ago'); // calibration: the mention renews when readable
    dropDialogueIndex();
    const broken = await start();
    expect(broken.state.metadata.carry_mentions_unobserved).toBe(true);
    expect(lineFor(broken.text, cited.head)).toContain('earlier version rated useful 20d ago');
    expect(lineFor(broken.text, rated.head)).toContain('rated useful');
    expect(lineFor(broken.text, mentionOnly.head) ?? '').not.toContain('rated useful');
  });

  test('F-2 the flag appears only where a lookup was needed: with no head between 15 and 30 active days old, a missing index is not even touched', async () => {
    carriedHead(3, { number: 1511 }); carriedHead(40, { number: 1512 }); // neither needs a renewal lookup
    dropDialogueIndex();
    fill(30);
    const young = carriedHead(2, { number: 1513 });
    const { state, text } = await start();
    expect(state.metadata.carry_mentions_unobserved).toBeUndefined();
    expect(lineFor(text, young.head)).toContain('earlier version rated useful 2d ago');
  });

  test('F-3 partial, orphan and metadata-less index rows are ordinary reads: nothing is counted for them and nothing is flagged', async () => {
    const complete = carriedHead(20, { number: 1521, createdAgo: 2 }); const orphanChunk = carriedHead(20, { number: 1522, createdAgo: 2 });
    const noChunk = carriedHead(20, { number: 1523, createdAgo: 2 });
    indexMention('p:1521 came up again', `${day(1)} 13:00:00`);
    indexMention('p:1522 came up again', `${day(1)} 13:00:00`, { metadata: false });
    indexMention('p:1523 came up again', `${day(1)} 13:00:00`, { chunk: false });
    fill(30);
    const { state, text } = await start();
    expect(state.metadata.carry_mentions_unobserved).toBeUndefined();
    expect(lineFor(text, complete.head)).toContain('earlier version rated useful 20d ago');
    expect(lineFor(text, orphanChunk.head) ?? '').not.toContain('rated useful');
    expect(lineFor(text, noChunk.head) ?? '').not.toContain('rated useful');
  });

  test('F-4 a read that fails some other way than a missing table is treated the same: flagged, renewals by rating and citation survive', async () => {
    const mentionOnly = carriedHead(20, { number: 1531, createdAgo: 2 });
    const cited = carriedHead(20, { number: 1532, createdAgo: 2 }); citingRow('Follow-up on p:1532.', `${day(1)} 13:00:00`);
    indexMention('p:1531 came up again', `${day(1)} 13:00:00`);
    fill(30);
    const broken = breakDialogueIndex();
    let result: Awaited<ReturnType<typeof start>>;
    try { result = await start(); } finally { broken.restore(); }
    expect(result.state.metadata.carry_mentions_unobserved).toBe(true);
    expect(lineFor(result.text, cited.head)).toContain('earlier version rated useful 20d ago');
    expect(lineFor(result.text, mentionOnly.head) ?? '').not.toContain('rated useful');
  });

  test('F-5 a read that dies part way contributes no earlier mention result; ratings and citations still renew; the condition is flagged', async () => {
    const first = carriedHead(20, { number: 1541, createdAgo: 2 }); const second = carriedHead(20, { number: 1542, createdAgo: 2 });
    const cited = carriedHead(20, { number: 1543, createdAgo: 2 }); citingRow('Follow-up on p:1543.', `${day(1)} 13:00:00`);
    const rated = carriedHead(20, { number: 1544, createdAgo: 2 }); rate(rated.head, `${day(1)} 13:00:00`, 0.9);
    indexMention('p:1541 came up again', `${day(1)} 13:00:00`); indexMention('p:1542 came up again', `${day(1)} 13:00:00`);
    fill(30);
    // Calibration: with a healthy index both mention-renewed heads are listed.
    const healthy = await start();
    expect([first, second].map(h => lineFor(healthy.text, h.head) ?? '')).toEqual([expect.stringContaining('earlier version rated useful 20d ago'), expect.stringContaining('earlier version rated useful 20d ago')]);
    const broken = breakDialogueIndexAfterFirstRead();
    let result: Awaited<ReturnType<typeof start>>;
    try { result = await start(); } finally { broken.restore(); }
    expect(broken.executions()).toBeGreaterThan(1); // the failure really was reached after a successful read
    expect(result.state.metadata.carry_mentions_unobserved).toBe(true);
    for (const h of [first, second]) expect(lineFor(result.text, h.head) ?? '').not.toContain('rated useful'); // the successful read counts for nothing
    expect(lineFor(result.text, cited.head)).toContain('earlier version rated useful 20d ago');
    expect(lineFor(result.text, rated.head)).toContain('rated useful');
  });

  test('F-6 an index-disabled (pins-only) selection and a switch-off selection do no carry or dialogue-index work; the lookup is visible when it happens', async () => {
    carriedHead(20, { number: 1551, createdAgo: 2 }); // a head that needs a mention lookup when the index is on
    row({ priority: 'ALWAYS_LOADED', type: 'decision', body: 'A pinned decision.', created: '2026-07-01 00:00:00' });
    fill(30);
    const touchesDialogueIndex = (sql: string[]) => sql.some(text => /session_content_fts|session_message_embeddings/.test(text));
    const indexOn = sqlLog(); try { await start({ indexBudget: 8000 }); } finally { indexOn.stop(); }
    expect(touchesDialogueIndex(indexOn.sql)).toBe(true); // calibration: this instrument sees the lookup
    const pinsOnly = sqlLog(); let pinsOnlyState: Awaited<ReturnType<typeof start>>;
    try { pinsOnlyState = await start({ indexBudget: 0 }); } finally { pinsOnly.stop(); }
    expect(touchesDialogueIndex(pinsOnly.sql)).toBe(false);
    expect(pinsOnlyState.state.metadata.carry_mentions_unobserved).toBeUndefined();
    __testOnlySetRatingCarry(false);
    const switchOff = sqlLog(); try { await start({ indexBudget: 8000 }); } finally { switchOff.stop(); }
    expect(touchesDialogueIndex(switchOff.sql)).toBe(false);
  });

  test('F-7 with the switch off ratings are own-only and no flag or reserved count is produced, even over a missing index', async () => {
    const stale = carriedHead(20, { number: 1561, createdAgo: 2 });
    dropDialogueIndex();
    fill(30);
    __testOnlySetRatingCarry(false);
    const { state, text } = await start();
    expect(state.metadata.carry_mentions_unobserved).toBeUndefined();
    expect(state.metadata.carried_reserved ?? 0).toBe(0);
    expect(lineFor(text, stale.head) ?? '').not.toContain('rated useful');
  });
});
