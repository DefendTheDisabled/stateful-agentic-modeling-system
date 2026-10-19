/**
 * CP-stm-090 B-C (8 T-B1-T-B7, T-B9, T-B10, T-B14, T-B15): ratings follow the subject across supersede and merge, at
 * their original times, into the session-start consumers that read them (rated-useful list, reservations, pin
 * order), unless a different subject was declared. Each case has a confusable negative requiring the opposite result.
 * The frozen hook's parity (T-B17, G-CARRY) is checked outside the suite against the hook itself.
 * Author: Partner-Opus 2026-10-19 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { readSnapshotData, readRatings, readCarriedRatings, readActiveDays, isCurrentStartRow, type RatingEvidence } from '../../src/injection/snapshot-data.js';
import { evaluateIndexLease, rankStartIndex, readStartIndexEvidence } from '../../src/injection/start-index.js';
import { formatStartIndexLine, formatStateBlock } from '../../src/injection/formatting.js';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { __testOnlySetRatingCarry, ratingCarryEnabled, RATING_CARRY } from '../../src/constants.js';

const T = '2026-10-14T12:00:00.000Z';
const UUID = 'c0900000-0000-4000-8000-0000000000ca';
const ms = (date: string) => Date.parse(date.includes('T') ? date : date.replace(' ', 'T') + 'Z');
let db: Database;
let seq = 0;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p'); seq = 0;
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
});
afterEach(() => { __testOnlySetRatingCarry(null); cleanupDb(db); setSystemTime(); });

interface RowOptions {
  id?: string; supersedes?: number; retired?: boolean; status?: string; metadata?: Record<string, unknown> | string;
  created?: string; tags?: string; type?: string; priority?: string; body?: string; summary?: string;
}
function row(options: RowOptions = {}): number {
  seq++;
  const metadata = typeof options.metadata === 'string' ? options.metadata
    : JSON.stringify({ compact_summary_source: 'agent_generated', ...(options.metadata ?? {}) });
  return Number(db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, compact_summary, metadata, actor_type,
    created_at, modified_at, supersedes_id, invalid_at, epistemic_status, tags, injection_priority)
    VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, ?)`).run(options.id ?? `p:${seq}`, options.type ?? 'observation',
    `Title ${seq}`, options.body ?? `Body ${seq}`, options.summary ?? `Summary ${seq}`, metadata, options.created ?? '2026-10-01 00:00:00',
    '2026-10-01 00:00:00', options.supersedes ?? null, options.retired ? '2026-10-02 00:00:00' : null,
    options.status ?? (options.retired ? 'superseded' : 'asserted'), options.tags ?? null, options.priority ?? 'SEARCH_AVAILABLE').lastInsertRowid);
}
function entryId(id: number): string { return (db.query('SELECT entry_id FROM state_entries WHERE id = ?').get(id) as { entry_id: string }).entry_id; }
function rate(id: number, at: string, score: number, mode = 'context'): number {
  return Number(db.prepare(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
    VALUES (?, 's', ?, ?, ?, 'agent')`).run(id, mode, score, at).lastInsertRowid);
}
function lineage(source: number, synthesized: number): void {
  db.prepare("INSERT INTO state_lineage(synthesized_state_entry_id, source_state_entry_id, contribution_type) VALUES (?, ?, 'primary')").run(synthesized, source);
}
function starts(days: string[]): void {
  for (const day of days) db.prepare('INSERT INTO sessions(id, started_at) VALUES (?, ?)').run(`s-${day}`, `${day} 10:00:00`);
}
/** Rows changed after the fixture's own rows, so that those fall outside the 25 recent-change lines and into the index. */
function fill(count: number): void { for (let i = 0; i < count; i++) row({ created: '2026-10-10 00:00:00' }); }
function lineFor(text: string, id: number): string | undefined {
  const display = entryId(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split('\n').find(line => new RegExp(`(^|[^\\w:])${display}(?!\\d)`).test(line) && line.startsWith('- '));
}
const carried = (at = T) => readCarriedRatings(db, readSnapshotData(db, at));
const own = (at = T) => readRatings(db, readSnapshotData(db, at).selectedMs);
const ev = (at: string, score: number): RatingEvidence => ({ at: ms(at), score });

describe('T-B1-T-B5 the carried view follows supersede and merge edges, and only them', () => {
  test('T-B1 a superseded predecessor\'s rating counts for the current successor; a derivation does not carry', () => {
    const a = row({ retired: true }); rate(a, '2026-10-01 10:00:00', 0.8);
    const b = row({ supersedes: a });
    const d = row(); lineage(a, d); // sams_write with source_entry_id: lineage row, no supersedes_id, no merge-source witness
    const view = carried();
    expect(view.get(b)).toEqual([ev('2026-10-01 10:00:00', 0.8)]);
    expect(view.get(a)).toEqual([ev('2026-10-01 10:00:00', 0.8)]); // ratings stay recorded on the version that received them
    expect(view.has(d)).toBe(false);
  });

  test('T-B2 a merge carries every listed source, by stored ID or display form; an unlisted lineage source or unparseable metadata carries nothing', () => {
    const a = row({ id: `${UUID}:21`, retired: true }); const b = row({ id: `${UUID}:22`, retired: true });
    const c = row({ retired: true });
    rate(a, '2026-10-03 10:00:00', 0.8); rate(b, '2026-10-02 10:00:00', 0.6); rate(c, '2026-10-04 10:00:00', 0.9);
    const h = row({ metadata: { merge_sources: [`${UUID}:21`, 'p:22'] } });
    lineage(a, h); lineage(b, h); lineage(c, h);
    const broken = row({ metadata: '{not json' }); lineage(a, broken);
    const view = carried();
    expect(view.get(h)).toEqual([ev('2026-10-02 10:00:00', 0.6), ev('2026-10-03 10:00:00', 0.8)]);
    expect(view.has(broken)).toBe(false);
  });

  test('T-B3 a diamond delivers each event once; equal (time, score) events on different versions both count', () => {
    const a = row({ retired: true }); const b = row({ supersedes: a, retired: true });
    rate(a, '2026-10-02 10:00:00', 0.7); rate(b, '2026-10-02 10:00:00', 0.7);
    const h = row({ metadata: { merge_sources: [entryId(a), entryId(b)] } }); lineage(a, h); lineage(b, h);
    expect(carried().get(h)).toEqual([ev('2026-10-02 10:00:00', 0.7), ev('2026-10-02 10:00:00', 0.7)]);
  });

  test('T-B4 a cycle terminates; a fork gives both successors the events; a chain ending at a non-current row carries nothing', () => {
    const x = row({ retired: true }); const y = row({ supersedes: x, retired: true });
    db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE id = ?').run(y, x); // a planted cycle x <-> y
    const c = row({ supersedes: y });
    rate(x, '2026-10-02 10:00:00', 0.5); rate(y, '2026-10-03 10:00:00', 0.6);
    expect(carried().get(c)).toEqual([ev('2026-10-02 10:00:00', 0.5), ev('2026-10-03 10:00:00', 0.6)]);
    const a = row({ retired: true }); rate(a, '2026-10-04 10:00:00', 0.9);
    const left = row({ supersedes: a }); const right = row({ metadata: { merge_sources: [entryId(a)] } }); lineage(a, right);
    const view = carried();
    expect(view.get(left)).toEqual([ev('2026-10-04 10:00:00', 0.9)]);
    expect(view.get(right)).toEqual([ev('2026-10-04 10:00:00', 0.9)]);
    // Confusable: the same shape ending at an eliminated (non-current) row carries nothing to it.
    const p = row({ retired: true }); rate(p, '2026-10-05 10:00:00', 0.9);
    const eliminated = row({ supersedes: p, status: 'eliminated' });
    expect(carried().has(eliminated)).toBe(false);
  });

  test('T-B5 a declared different subject cuts the edge into it; the declaration does not cut later edges', () => {
    const a = row({ retired: true }); rate(a, '2026-10-02 10:00:00', 0.9);
    const b = row({ supersedes: a, retired: true, metadata: { subject_continuity: 'different' } }); rate(b, '2026-10-03 10:00:00', 0.5);
    const c = row({ supersedes: b });
    expect(carried().get(c)).toEqual([ev('2026-10-03 10:00:00', 0.5)]);
    const lone = row({ retired: true }); rate(lone, '2026-10-02 10:00:00', 0.9);
    const declared = row({ supersedes: lone, metadata: { subject_continuity: 'different' } });
    expect(carried().has(declared)).toBe(false);
    // Confusable: the same writes without the declaration carry fully.
    const a2 = row({ retired: true }); rate(a2, '2026-10-02 10:00:00', 0.9);
    const b2 = row({ supersedes: a2, retired: true }); rate(b2, '2026-10-03 10:00:00', 0.5);
    const c2 = row({ supersedes: b2 });
    expect(carried().get(c2)).toEqual([ev('2026-10-02 10:00:00', 0.9), ev('2026-10-03 10:00:00', 0.5)]);
  });
});

/** The ranked index under the composer's ratings map (carried or own), over current rows. */
function ranked(at = T, view = carried(at)) {
  const data = readSnapshotData(db, at); const days = readActiveDays(db, data.selectedMs);
  const pool = data.rows.filter(isCurrentStartRow);
  return rankStartIndex(pool, data, readStartIndexEvidence(db, data, pool, [], 'p', null, view, days)).entries;
}

describe('T-B6, T-B7, T-B15 consumers: rated-useful list and reservations read carried ratings', () => {
  test('T-B6 a carried rating 10 calendar days old with 3 subsequent active days lists the successor as rated useful 10d ago', () => {
    const a = row({ retired: true }); rate(a, '2026-10-04 11:00:00', 0.8);
    const b = row({ supersedes: a });
    starts(['2026-10-06', '2026-10-09', '2026-10-13']);
    const entry = ranked().find(item => item.entry_id === entryId(b))!;
    expect(entry.heads['rated useful']).toBe(1);
    expect(formatStartIndexLine(entry, 'p', T)).toContain('rated useful 10d ago');
    // Carry off: the successor has no rating of its own, so it is not in the list.
    expect(ranked(T, own()).find(item => item.entry_id === entryId(b))!.heads['rated useful']).toBeUndefined();
  });

  test('T-B6 confusable: 30 subsequent active days drop a carried rating from the list; 29 keep it', () => {
    const a = row({ retired: true }); rate(a, '2026-08-01 11:00:00', 0.8);
    const b = row({ supersedes: a });
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10));
    starts(days.slice(0, 29));
    expect(ranked().find(item => item.entry_id === entryId(b))!.heads['rated useful']).toBe(1);
    starts(days.slice(29));
    expect(ranked().find(item => item.entry_id === entryId(b))!.heads['rated useful']).toBeUndefined();
  });

  test('T-B7 an inherited reservation is renewed by a predecessor rating after the tag, at that instant', () => {
    const tag = '["startindex-20261005T1000Z"]';
    const a = row({ retired: true, tags: tag }); rate(a, '2026-10-06 09:00:00', 0.8);
    const b = row({ supersedes: a, tags: tag });
    const lease = ranked().find(item => item.entry_id === entryId(b))!.lease;
    expect(lease).toMatchObject({ state: 'active', renewed_at: '2026-10-06T09:00:00.000Z' });
    expect(ranked(T, own()).find(item => item.entry_id === entryId(b))!.lease.renewed_at).toBe('2026-10-05T10:00:00.000Z');
  });

  test('T-B7 confusable: a pre-tag rating is ignored; seven active days lapse it; a later rating does not revive it', () => {
    const tag = '["startindex-20261005T1000Z"]';
    const a = row({ retired: true, tags: tag }); rate(a, '2026-10-04 09:00:00', 0.8);
    const b = row({ supersedes: a, tags: tag });
    expect(ranked().find(item => item.entry_id === entryId(b))!.lease).toMatchObject({ state: 'active', renewed_at: '2026-10-05T10:00:00.000Z' });
    starts(['2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12']);
    rate(a, '2026-10-12 11:00:00', 0.9); // after the seventh start: too late
    expect(ranked().find(item => item.entry_id === entryId(b))!.lease.state).toBe('lapsed');
  });

  test('T-B15 0.4 qualifies for the list and renewal; 0.3999 qualifies for neither', () => {
    const tag = '["startindex-20261005T1000Z"]';
    for (const [score, qualifies] of [[0.4, true], [0.3999, false]] as const) {
      const a = row({ retired: true, tags: tag }); rate(a, '2026-10-06 09:00:00', score);
      const b = row({ supersedes: a, tags: tag });
      const entry = ranked().find(item => item.entry_id === entryId(b))!;
      expect(entry.heads['rated useful'] !== undefined).toBe(qualifies);
      expect(entry.lease.renewed_at).toBe(qualifies ? '2026-10-06T09:00:00.000Z' : '2026-10-05T10:00:00.000Z');
    }
  });
});

describe('T-B14 temporal bounds: events at or before selection; edges follow the rows present (D12, as the hook)', () => {
  test('a post-retirement rating of the predecessor before selection is carried; a rating after selection is not', () => {
    const a = row({ retired: true }); rate(a, '2026-10-03 10:00:00', 0.7); // after a's retirement (10-02), before selection
    const b = row({ supersedes: a });
    rate(a, '2026-10-20 10:00:00', 0.9); // after the selection instant
    expect(carried().get(b)).toEqual([ev('2026-10-03 10:00:00', 0.7)]);
    const entry = ranked().find(item => item.entry_id === entryId(b))!;
    expect(entry.rated_useful_at).toBe('2026-10-03T10:00:00.000Z');
  });

  test('an edge into a row created after the selection instant is still traversed (no edge time filter, hook parity)', () => {
    const a = row({ retired: true }); rate(a, '2026-10-03 10:00:00', 0.7);
    const b = row({ supersedes: a, created: '2026-10-20 00:00:00' });
    expect(carried().get(b)).toEqual([ev('2026-10-03 10:00:00', 0.7)]);
  });
});

describe('D14 event times: production reads stored times as UTC, with their full precision (audit S4)', () => {
  // Report 70's hook parses an offset-less ISO time as machine-local and truncates digits below the millisecond;
  // production keeps eventTimeMs. Every stored feedback time today is SQLite's second-resolution UTC text, on which
  // the two agree; G-CARRY fails on any actual divergence. These controls pin the production side.
  const utc = Date.UTC(2026, 9, 1, 12, 0, 0);
  test('SQLite UTC text, a Z time and an explicit-offset time give one instant, in the carried and the own view', () => {
    const a = row({ retired: true });
    rate(a, '2026-10-01 12:00:00', 0.8); rate(a, '2026-10-01T12:00:00Z', 0.7); rate(a, '2026-10-01T17:00:00+05:00', 0.6);
    const b = row({ supersedes: a });
    expect(carried().get(b)!.map(event => event.at)).toEqual([utc, utc, utc]);
    expect(own().get(a)!.map(event => event.at)).toEqual([utc, utc, utc]);
  });

  test('confusable: an offset-less ISO time is read as UTC, not local; a sub-millisecond fraction is kept, not truncated', () => {
    const a = row({ retired: true });
    rate(a, '2026-10-01T12:00:00', 0.8); rate(a, '2026-10-01T12:00:00.123456Z', 0.7);
    const b = row({ supersedes: a });
    const [offsetless, fraction] = carried().get(b)!.map(event => event.at);
    expect(offsetless).toBe(utc);
    if (new Date(utc).getTimezoneOffset() !== 0) expect(offsetless).not.toBe(new Date('2026-10-01T12:00:00').getTime());
    expect(Math.abs(fraction - (utc + 123.456))).toBeLessThan(0.01);
    expect(fraction).not.toBe(utc + 123);
  });
});

describe('T-B10 with no edge the carried view is the own view; the composer switch selects it', () => {
  test('no edges: deep-equal to readRatings, inactive-type keys included; carry on and off render identically', async () => {
    const plain = row(); rate(plain, '2026-10-03 10:00:00', 0.8); rate(plain, '2026-10-03 10:00:00', 0.5);
    const inactive = row({ type: 'context_consolidated' }); rate(inactive, '2026-10-04 10:00:00', 0.6);
    expect(carried()).toEqual(own());
    expect(carried().has(inactive)).toBe(true);
    const block = async () => formatStateBlock(await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T,
      sessionBoundary: null, modelBudget: 25000, indexBudget: 8000, notifications: [], roster: { status: 'unknown' } }));
    __testOnlySetRatingCarry(false); const off = await block();
    __testOnlySetRatingCarry(true); const on = await block();
    expect(on).toBe(off);
  });

  test('confusable: one supersede edge with a rated predecessor changes exactly that head, and the rendering', async () => {
    const a = row({ retired: true }); rate(a, '2026-10-03 10:00:00', 0.8);
    const b = row({ supersedes: a }); const other = row(); rate(other, '2026-10-04 10:00:00', 0.6);
    fill(30);
    const view = carried(); const plainView = own();
    expect([...view.keys()].filter(key => JSON.stringify(view.get(key)) !== JSON.stringify(plainView.get(key)))).toEqual([b]);
    const block = async () => formatStateBlock(await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T,
      sessionBoundary: null, modelBudget: 25000, indexBudget: 8000, notifications: [], roster: { status: 'unknown' } }));
    __testOnlySetRatingCarry(false); const off = await block();
    __testOnlySetRatingCarry(true); const on = await block();
    expect(on).not.toBe(off);
    expect(lineFor(on, b)).toContain('rated useful');
    expect(lineFor(off, b) ?? '').not.toContain('rated useful');
  });

  test('the switch is read per selection: false -> true -> false in one module instance gives each its rendering', async () => {
    const a = row({ retired: true }); rate(a, '2026-10-03 10:00:00', 0.8); row({ supersedes: a }); fill(30);
    const block = async () => formatStateBlock(await composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T,
      sessionBoundary: null, modelBudget: 25000, indexBudget: 8000, notifications: [], roster: { status: 'unknown' } }));
    expect(RATING_CARRY).toBe(true); expect(ratingCarryEnabled()).toBe(true);
    __testOnlySetRatingCarry(false); const off1 = await block();
    __testOnlySetRatingCarry(true); const on = await block();
    __testOnlySetRatingCarry(false); const off2 = await block();
    __testOnlySetRatingCarry(null); expect(ratingCarryEnabled()).toBe(true); const compiled = await block();
    expect(off1).toBe(off2); expect(on).not.toBe(off1); expect(compiled).toBe(on);
  });
});

describe('T-B9 pin shortening order reads carried useful times, with no 30-day window', () => {
  const pinned = (summary: string) => ({ priority: 'ALWAYS_LOADED', type: 'decision', body: 'Pinned decision text. '.repeat(120), summary,
    created: '2026-07-01 00:00:00' });
  async function shortenedPin(budgetFor: (need: number) => number): Promise<string[]> {
    const compose = (modelBudget: number) => composeSessionStart(db, { projectId: 'p', projectName: 'p', selectedAt: T,
      sessionBoundary: null, modelBudget, indexBudget: 0, notifications: [], roster: { status: 'unknown' } });
    const full = await compose(100000);
    const state = await compose(budgetFor(full.metadata.held_model_full_tokens ?? 0));
    return state.snapshot!.pins.flatMap(pin => pin.kind === 'summary' ? [pin.entry.entry_id] : []);
  }
  async function oneShortened(): Promise<string> {
    // Lower the allowance until exactly one of the two pins is shortened; the planner shortens the least important first.
    for (let cut = 50; cut < 3000; cut += 50) {
      const ids = await shortenedPin(need => need - cut);
      if (ids.length === 1) return ids[0];
      if (ids.length > 1) break;
    }
    throw new Error('no allowance shortened exactly one pin');
  }

  test('carry reverses a tie order with a rating more than 30 active days old; declaring a different subject restores it', async () => {
    const old = row({ retired: true, ...pinned('Old version summary.') }); rate(old, '2026-08-01 10:00:00', 0.9);
    const rated = row({ supersedes: old, ...pinned('Rated successor summary.') }); // p:2
    const plain = row(pinned('Plain pin summary.')); // p:3
    starts(Array.from({ length: 40 }, (_, i) => new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10)));
    __testOnlySetRatingCarry(false);
    expect(await oneShortened()).toBe(entryId(rated)); // tie on latest events: entry ID order shortens p:2 first
    __testOnlySetRatingCarry(true);
    expect(await oneShortened()).toBe(entryId(plain)); // p:2 now has a useful time; the plain pin is least important
    db.prepare("UPDATE state_entries SET metadata = json_set(metadata, '$.subject_continuity', 'different') WHERE id = ?").run(rated);
    expect(await oneShortened()).toBe(entryId(rated));
  });
});
