import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { StartIndexEntry } from '../../src/types.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { evaluateIndexLease, fitStartIndex, rankStartIndex, readStartIndexEvidence, validQueryVector } from '../../src/injection/start-index.js';
import { readSnapshotData, readRatings, readActiveDays, subsequentActiveDays } from '../../src/injection/snapshot-data.js';
import { formatStartIndexLine, formatStartIndexSection, formatStateBlock, startIndexOverhead, START_INDEX_LEGEND, formatStartIndexOmission } from '../../src/injection/formatting.js';
import { getContext } from '../../src/injection/pipeline.js';
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

const T = '2026-10-14T12:00:00.000Z';
// CP-stm-088 C2: the legend line (and its newline) is part of the fixed heading overhead. The calibrated arithmetic
// cases below keep their original line capacities by adding exactly this many characters to each budget.
// CP-stm-088 r2 (F6): the omission footer, reserved at pool width in the same overhead, grew by this many characters;
// counting it here keeps every calibrated capacity unchanged.
const OMISSION_GROWTH = formatStartIndexOmission(0).length - '(0 more current entries not listed; search with sams_search.)'.length;
const LEGEND = START_INDEX_LEGEND.length + 1 + OMISSION_GROWTH;
const ms = (date: string) => Date.parse(date);
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });
function seed(n: number, options: { created?: string; foundational?: number; tags?: string; body?: string } = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,compact_summary,metadata,actor_type,
    created_at,modified_at,foundational,tags) VALUES (?,'observation',?,?,?,'{"compact_summary_source":"agent_generated"}',
    'agent',?,'2026-10-13 00:00:00',?,?)`).run(`p:${n}`, `Title ${n}`, options.body ?? `Body ${n}`,
    `Summary ${n}`, options.created ?? '2026-10-01 00:00:00', options.foundational ?? 0, options.tags ?? null).lastInsertRowid);
}
function rating(row: number, date: string, score: number, mode = 'context'): void {
  db.prepare(`INSERT INTO retrieval_feedback(state_entry_id,session_id,retrieval_mode,useful_score,created_at,feedback_actor_type)
    VALUES (?,'s',?,?,?,'agent')`).run(row, mode, score, date);
}
function starts(first: number, last: number, month = '2026-10'): void {
  for (let day = first; day <= last; day++) db.prepare('INSERT INTO sessions(id,started_at) VALUES (?,?)')
    .run(`${month}-${day}`, `${month}-${String(day).padStart(2, '0')} 10:00:00`);
}
function rank() {
  const data = readSnapshotData(db, T); const ratings = readRatings(db, data.selectedMs); const days = readActiveDays(db, data.selectedMs);
  const evidence = readStartIndexEvidence(db, data, data.rows, [], 'p', null, ratings, days);
  return rankStartIndex(data.rows, data, evidence).entries;
}
function item(n: number, curated = false, summary = 'A useful summary'): StartIndexEntry {
  return { entry_id: `p:${n}`, type: 'observation', title: `Title ${n}`, section: null, confidence: 0.8,
    epistemic_status: 'asserted', compact_summary: summary, compact_summary_source: 'agent_generated', staleness_days: 1,
    heads: { revised: n }, fused_score: 1 / (60 + n), revision_at: '2026-10-13T00:00:00.000Z',
    rated_useful_at: null, lease: { state: curated ? 'active' : 'unendorsed', tag_at: null, renewed_at: null }, reserved: false };
}

function counterItem(n: number, size: number, curated = false): StartIndexEntry {
  return { ...item(n, curated, 'x'.repeat(size)), type: 'decision', title: `T${n}` };
}

describe('CP085 B4/L1-L4 — explicit useful ratings and chronological lease clock', () => {
  test('six subsequent active dates remain active; seventh lapses; same day/dormancy/resume add nothing', () => {
    starts(2, 8); const days = readActiveDays(db, ms('2026-10-08T12:00Z'));
    const tag = '["startindex-20261001T1000Z"]';
    expect(evaluateIndexLease(tag, [], days, ms('2026-10-07T12:00Z')).state).toBe('active');
    expect(evaluateIndexLease(tag, [], days, ms('2026-10-08T09:59Z')).state).toBe('active');
    expect(evaluateIndexLease(tag, [], days, ms('2026-10-08T10:00Z')).state).toBe('lapsed');
    db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('duplicate','2026-10-08 11:00:00','2026-12-31 00:00:00')");
    const all = readActiveDays(db, ms('2026-12-31T12:00Z'));
    expect(all).toHaveLength(7); expect(subsequentActiveDays(all, ms('2026-10-01T10:00Z'), ms('2026-12-31T12:00Z'))).toBe(7);
    expect(evaluateIndexLease(tag, [], [], ms('2026-12-31T12:00Z')).state).toBe('active');
  });

  test('useful rating before the seventh start renews; one after lapse cannot revive', () => {
    starts(2, 8); const days = readActiveDays(db, ms('2026-10-08T12:00Z')); const tag = '["startindex-20261001T1000Z"]';
    expect(evaluateIndexLease(tag, [{ at: ms('2026-10-08T09:59Z'), score: 0.4 }], days, ms('2026-10-08T12:00Z')).state).toBe('active');
    expect(evaluateIndexLease(tag, [{ at: ms('2026-10-08T10:01Z'), score: 1 }], days, ms('2026-10-08T12:00Z')).state).toBe('lapsed');
  });

  // CP-stm-090 B-N3 (T-B8): a rating below 0.1 no longer ends a reservation; it is ordinary usefulness data, so it
  // neither renews nor ends. An equal-time useful rating still renews at that instant; marginal scores do nothing.
  test('a low rating neither ends nor renews; an equal-time useful rating renews in either insertion order', () => {
    const at = ms('2026-10-03T12:00Z'); const low = { at, score: 0.09 }; const positive = { at, score: 1 };
    for (const ratings of [[low, positive], [positive, low]]) {
      expect(evaluateIndexLease('["startindex-20261001T1000Z"]', ratings, [], ms(T)))
        .toMatchObject({ state: 'active', renewed_at: '2026-10-03T12:00:00.000Z' });
    }
    // A low rating alone leaves the reservation active and unrenewed; a later useful rating still renews it.
    expect(evaluateIndexLease('["startindex-20261001T1000Z"]', [low], [], ms(T)))
      .toMatchObject({ state: 'active', renewed_at: '2026-10-01T10:00:00.000Z' });
    const lease = evaluateIndexLease('["startindex-20261001T1000Z"]', [low, { at: at + 1000, score: 1 }], [], ms(T));
    expect(lease.state).toBe('active'); expect(lease.renewed_at).toBe('2026-10-03T12:00:01.000Z');
    for (const score of [0, 0.0999, 0.1, 0.399]) expect(evaluateIndexLease('["startindex-20261001T1000Z"]', [{ at, score }], [], ms(T)))
      .toMatchObject({ state: 'active', renewed_at: '2026-10-01T10:00:00.000Z' });
  });

  test('T-B8 confusable negatives: lapse, withdrawal and no revival are unchanged by removing the low-rating end', () => {
    starts(2, 8); const days = readActiveDays(db, ms('2026-10-08T12:00Z')); const tag = '["startindex-20261001T1000Z"]';
    // No useful rating and seven subsequent active days: lapsed, whether or not a low rating came in between.
    for (const ratings of [[], [{ at: ms('2026-10-05T12:00Z'), score: 0.05 }]]) {
      expect(evaluateIndexLease(tag, ratings, days, ms('2026-10-08T12:00Z')).state).toBe('lapsed');
    }
    // A useful rating after the lapse does not revive it.
    expect(evaluateIndexLease(tag, [{ at: ms('2026-10-08T10:01Z'), score: 0.9 }], days, ms('2026-10-08T12:00Z')).state).toBe('lapsed');
    // Removing the tag withdraws the endorsement.
    expect(evaluateIndexLease('[]', [{ at: ms('2026-10-03T12:00Z'), score: 0.05 }], days, ms('2026-10-08T12:00Z')).state).toBe('unendorsed');
  });

  test('T-B8 through the ranker: a stored low rating after the tag leaves the entry reserved', () => {
    const tagged = seed(1, { tags: '["startindex-20261001T1000Z"]' }); seed(2);
    rating(tagged, '2026-10-05 12:00:00', 0.05);
    const ranked = rank();
    expect(ranked.find(entry => entry.entry_id === 'p:1')!.lease).toMatchObject({ state: 'active', renewed_at: '2026-10-01T10:00:00.000Z' });
    const fitted = fitStartIndex(ranked, 2, 8000, 'p', T);
    expect(fitted.entries.find(entry => entry.entry_id === 'p:1')!.reserved).toBe(true);
    expect(fitted).toMatchObject({ activeCurated: 1, reserved: 1, unserved: 0 });
  });

  test('latest valid minute tag ignores future/malformed values and resets only its own feedback epoch', () => {
    const tags = JSON.stringify(['startindex-20261001T1000Z', 'startindex-20261014T1201Z', 'startindex-20260230T1200Z',
      'startindex-20261014T2400Z', 'startindex-20261014T1160Z', 'startindex-20261014', 'STARTINDEX-20261014T1100Z',
      42, { tag: 'startindex-20261014T1100Z' }, 'startindex-20261014T1200Z']);
    expect(evaluateIndexLease(tags, [{ at: ms('2026-10-14T11:59Z'), score: 0 }], [], ms(T)))
      .toMatchObject({ state: 'active', tag_at: T });
    // CP-stm-090 B-N3: a post-tag low rating at the tag instant is counted (not ignored as pre-tag) but has no effect.
    expect(evaluateIndexLease(tags, [{ at: ms(T), score: 0 }, { at: ms(T), score: 0.4 }], [], ms(T)))
      .toMatchObject({ state: 'active', tag_at: T, renewed_at: T });
    expect(evaluateIndexLease(tags, [{ at: ms(T), score: 0 }], [], ms(T))).toMatchObject({ state: 'active', tag_at: T });
    expect(evaluateIndexLease('not json', [], [], ms(T)).state).toBe('unendorsed');
    expect(evaluateIndexLease('{"tag":"startindex-20261014T1100Z"}', [], [], ms(T)).state).toBe('unendorsed');
    expect(evaluateIndexLease('["startindex-20240229T1200Z"]', [], [], ms(T)).state).toBe('active');
  });

  test('successor inherits tag time, never creation freshness or predecessor feedback', () => {
    starts(2, 8);
    const parent = seed(1, { tags: '["startindex-20261001T1000Z"]' });
    const successor = seed(2, { created: '2026-10-08 11:00:00', tags: '["startindex-20261001T1000Z"]' });
    rating(parent, '2026-10-07 11:00:00', 1);
    const ranked = rank();
    expect(ranked.find(entry => entry.entry_id === 'p:1')!.lease.state).toBe('active');
    expect(ranked.find(entry => entry.entry_id === 'p:2')!.lease.state).toBe('lapsed');
    rating(successor, '2026-10-08 11:30:00', 1);
    expect(rank().find(entry => entry.entry_id === 'p:2')!.lease.state).toBe('lapsed');
  });

  test('rated-useful uses the latest qualifying recorded time, not a newer low score or display/fetch history', () => {
    const a = seed(1000); const b = seed(99); // Numeric row IDs do not equal either display suffix.
    rating(a, '2026-10-10 00:00:00', 0.4); rating(a, '2026-10-13 00:00:00', 0.0);
    rating(b, '2026-10-09 00:00:00', 0.399);
    db.prepare(`INSERT INTO injection_log(session_id,state_entry_id,injection_type,content_hash,still_in_context)
      VALUES ('s',?,'mode3_retrieval','hash',1)`).run(b);
    const ranked = rank();
    expect(ranked.find(entry => entry.entry_id === 'p:1000')!.heads['rated useful']).toBe(1);
    expect(ranked.find(entry => entry.entry_id === 'p:1000')!.rated_useful_at).toBe('2026-10-10T00:00:00.000Z');
    expect(ranked.find(entry => entry.entry_id === 'p:99')!.heads['rated useful']).toBeUndefined();
    expect(formatStartIndexLine(ranked.find(entry => entry.entry_id === 'p:1000')!, 'p', T)).toContain('rated useful 4d ago');
  });

  test('29 subsequent local start dates qualify;30 do not; future ratings never qualify', () => {
    for (let day = 1; day <= 30; day++) db.prepare('INSERT INTO sessions(id,started_at) VALUES (?,?)')
      .run(`sep${day}`, `2026-09-${String(day).padStart(2, '0')} 10:00:00`);
    const a = seed(1); const b = seed(2); const future = seed(3);
    rating(a, '2026-09-01 12:00:00', 1); rating(b, '2026-08-31 12:00:00', 1); rating(future, '2026-10-14 12:00:00.001Z', 1);
    const ranked = rank();
    expect(ranked.find(entry => entry.entry_id === 'p:1')!.heads['rated useful']).toBe(1);
    expect(ranked.find(entry => entry.entry_id === 'p:2')!.heads['rated useful']).toBeUndefined();
    expect(ranked.find(entry => entry.entry_id === 'p:3')!.heads['rated useful']).toBeUndefined();
  });
});

describe('CP085 B4/B8/L5 — ordinal head union and exact whole-section fitting', () => {
  test('head150 has a vote,151 has none; foundational/newest/numeric ties give ordinal distinct ranks', () => {
    for (let n = 1; n <= 151; n++) seed(n, { foundational: n === 1 ? 1 : 0 });
    const ranked = rank(); expect(ranked).toHaveLength(150);
    expect(ranked[0].entry_id).toBe('p:1'); expect(ranked[0].heads.revised).toBe(1);
    expect(ranked[1].entry_id).toBe('p:151'); expect(ranked[1].heads.revised).toBe(2);
    expect(ranked.some(entry => entry.entry_id === 'p:2')).toBe(false);
    expect(ranked[0].fused_score).toBe(1 / 61);
  });

  test('cited list is whole beyond150; repeated raw-owner citations count once and exclude foreign/UUID/summary text', () => {
    for (let n = 1; n <= 151; n++) seed(n);
    const owner = seed(900, { body: Array.from({ length: 151 }, (_, i) => `p:${i + 1}`).join(' ') + ' p:1 p:1 other:2 :3' });
    const second = seed(901, { body: 'p:1 p:1' });
    const data = readSnapshotData(db, T); const pool = data.rows.filter(row => row.id !== owner && row.id !== second);
    const evidence = readStartIndexEvidence(db, data, pool, data.rows.filter(row => row.id === owner || row.id === second),
      'p', null, new Map(), []);
    expect(evidence.cited.get('p:1')).toBe(2); expect(evidence.cited.get('p:2')).toBe(1);
    const ranked = rankStartIndex(pool, data, evidence).entries;
    expect(ranked).toHaveLength(151); expect(ranked.every(entry => entry.heads.cited !== undefined)).toBe(true);
    expect(new Set(ranked.map(entry => entry.heads.cited)).size).toBe(151);
  });

  test('exact one-line floor renders; one character less omits and zero disables without an over-budget stub', () => {
    const entry = item(1); const floor = formatStartIndexSection([entry], 0, 'p', T).length / 4;
    const exact = fitStartIndex([entry], 1, floor, 'p', T);
    expect(exact.state).toBe('rendered'); expect(exact.entries).toHaveLength(1);
    expect(fitStartIndex([entry], 1, floor - 0.25, 'p', T)).toMatchObject({ state: 'below_floor', entries: [] });
    expect(fitStartIndex([entry], 1, 0, 'p', T)).toMatchObject({ state: 'disabled', entries: [] });
  });

  test('curated reserve is half AFTER overhead; overflow still competes generally and unserved is not non-use', () => {
    const entries = [item(1, true), item(2, true), item(3), item(4)];
    const oneReserved = { ...entries[0], reserved: true };
    const general = entries.slice(1).map(entry => ({ ...entry, reserved: false }));
    const budget = formatStartIndexSection([oneReserved, ...general], 0, 'p', T).length / 4;
    const fitted = fitStartIndex(entries, entries.length, budget, 'p', T);
    const section = formatStartIndexSection(fitted.entries, fitted.omitted, 'p', T);
    const overhead = startIndexOverhead(entries.length);
    const reserveCost = fitted.entries.filter(entry => entry.reserved).reduce((sum, entry) => sum + formatStartIndexLine(entry, 'p', T).length + 1, 0);
    expect(reserveCost).toBeLessThanOrEqual((budget * 4 - overhead) / 2);
    expect(section.length / 4).toBeLessThanOrEqual(budget);
    expect(new Set(fitted.entries.map(entry => entry.entry_id)).size).toBe(fitted.entries.length);
    expect(fitted.unserved).toBe(2 - fitted.reserved);
  });

  test('fixed pool-size footer reservation resolves the valid pool12/115 former 9↔10 cycle', () => {
    const ranked = [counterItem(1, 47), counterItem(2, 47), counterItem(3, 47), counterItem(4, 150, true),
      ...Array.from({ length: 8 }, (_, i) => counterItem(i + 5, 600))];
    expect(formatStartIndexLine(ranked[0], 'p', T).length + 1).toBe(98);
    expect(formatStartIndexLine({ ...ranked[3], reserved: true }, 'p', T).length + 1).toBe(194);
    expect(startIndexOverhead(12)).toBe(73 + LEGEND);
    const fitted = fitStartIndex(ranked, 12, 115 + LEGEND / 4, 'p', T);
    expect(fitted).toMatchObject({ state: 'rendered', reserved: 0, activeCurated: 1, unserved: 1, omitted: 9 });
    expect(fitted.entries.map(entry => entry.entry_id)).toEqual(['p:1', 'p:2', 'p:3']);
    expect(formatStartIndexSection(fitted.entries, fitted.omitted, 'p', T).length).toBe(366 + LEGEND);
    const control = fitStartIndex(ranked.map(entry => ({ ...entry, lease: { ...entry.lease, state: 'unendorsed' } })),
      12, 115 + LEGEND / 4, 'p', T);
    expect(control.entries.map(entry => entry.entry_id)).toEqual(['p:1', 'p:2', 'p:3']);
  });

  test('10/100/1000 floors use fixed pool-width charge, never shrink it to the actual omitted count', () => {
    for (const [i, count] of [10, 100, 1000].entries()) {
      const ranked = [counterItem(1, 13 - i), ...Array.from({ length: Math.min(count, 150) - 1 }, (_, n) => counterItem(n + 2, 600))];
      const actual = formatStartIndexSection([ranked[0]], count - 1, 'p', T).length;
      const fixedFloor = (startIndexOverhead(count) + formatStartIndexLine(ranked[0], 'p', T).length + 1) / 4;
      expect(actual).toBe(136 + LEGEND);
      expect(fixedFloor).toBe(34.25 + LEGEND / 4);
      expect(fitStartIndex(ranked, count, fixedFloor - 0.25, 'p', T))
        .toMatchObject({ state: 'below_floor', entries: [], omitted: count });
      const exact = fitStartIndex(ranked, count, fixedFloor, 'p', T);
      expect(exact).toMatchObject({ state: 'rendered', omitted: count - 1 });
      expect(exact.entries.map(entry => entry.entry_id)).toEqual(['p:1']);
      // The shipping footer is one digit shorter, but that does not change the fixed floor.
      expect(formatStartIndexSection(exact.entries, exact.omitted, 'p', T).length).toBe(fixedFloor * 4 - 1);
      expect(fitStartIndex(ranked, count + 1, fixedFloor, 'p', T).state).toBe('rendered');
      if (count === 10) expect(fitStartIndex(ranked.slice(0, 9), 9, 34 + LEGEND / 4, 'p', T).state).toBe('rendered');
    }
  });

  test('a curated whole line equal to half the fixed remaining capacity is admitted', () => {
    const ranked = [counterItem(1, 47), counterItem(2, 47), counterItem(3, 47), counterItem(4, 150, true),
      ...Array.from({ length: 5 }, (_, i) => counterItem(i + 5, 600))];
    const reserveCost = formatStartIndexLine({ ...ranked[3], reserved: true }, 'p', T).length + 1;
    expect(startIndexOverhead(9)).toBe(72 + LEGEND);
    expect(reserveCost).toBe(194);
    expect(((115 + LEGEND / 4) * 4 - startIndexOverhead(9)) / 2).toBe(reserveCost);
    const fitted = fitStartIndex(ranked, 9, 115 + LEGEND / 4, 'p', T);
    expect(fitted).toMatchObject({ state: 'rendered', reserved: 1, activeCurated: 1, unserved: 0, omitted: 7 });
    expect(fitted.entries.map(entry => [entry.entry_id, entry.reserved])).toEqual([['p:4', true], ['p:1', false]]);
    expect(formatStartIndexSection(fitted.entries, fitted.omitted, 'p', T).length).toBeLessThanOrEqual((115 + LEGEND / 4) * 4);
  });

  test('fixed-charge fitting never overruns across a seeded width/line/curation/qualification sweep', () => {
    let random = 0x6b84593;
    const next = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0);
    const sizes = [1, 2, 9, 10, 11, 99, 100, 101, 999, 1000];
    for (let sample = 0; sample < 800; sample++) {
      const pool = sizes[sample % sizes.length];
      const ranked = Array.from({ length: Math.min(pool, 150) }, (_, n) => {
        const entry = counterItem(n + 1, next() % 601, next() % 3 === 0);
        if (next() % 4 === 0) { entry.confidence = 0.6; entry.epistemic_status = 'hypothesis'; }
        return entry;
      });
      const budget = sample % 13 === 0 ? 0 : (next() % 4801) / 4;
      const fitted = fitStartIndex(ranked, pool, budget, 'p', T);
      const rendered = formatStartIndexSection(fitted.entries, fitted.omitted, 'p', T);
      const reservedCost = fitted.entries.filter(entry => entry.reserved)
        .reduce((sum, entry) => sum + formatStartIndexLine(entry, 'p', T).length + 1, 0);
      expect(rendered.length).toBeLessThanOrEqual(budget * 4);
      expect(reservedCost).toBeLessThanOrEqual(Math.max(0, budget * 4 - startIndexOverhead(pool)) / 2);
      expect(new Set(fitted.entries.map(entry => entry.entry_id)).size).toBe(fitted.entries.length);
      expect(fitted.omitted).toBe(pool - fitted.entries.length);
      expect(fitted.unserved).toBe(ranked.filter(entry => entry.lease.state === 'active').length - fitted.reserved);
      expect(ranked.every(entry => !entry.reserved)).toBe(true);
    }
  });

  test('a real active endorsement with no head vote is not promoted into the reserved half', () => {
    for (let n = 1; n <= 151; n++) seed(n, { tags: n === 1 ? '["startindex-20261014T1100Z"]' : undefined });
    const ranked = rank();
    expect(ranked).toHaveLength(150);
    expect(ranked.some(entry => entry.entry_id === 'p:1')).toBe(false);
    const fitted = fitStartIndex(ranked, 151, 50000, 'p', T);
    expect(fitted).toMatchObject({ state: 'rendered', omitted: 1, activeCurated: 0, reserved: 0 });
    expect(fitted.entries.some(entry => entry.entry_id === 'p:1')).toBe(false);
  });

  test('zero-vote endorsements cannot be promoted; no best-fit reorder skips a first oversized line', () => {
    const ranked = [item(1, true, 'x'.repeat(600)), item(2, false, 'short')];
    const budget = formatStartIndexSection([ranked[1]], 1, 'p', T).length / 4;
    expect(fitStartIndex(ranked, 3, budget, 'p', T)).toMatchObject({ state: 'below_floor', omitted: 3 });
    const empty = fitStartIndex([], 1, 8000, 'p', T);
    expect(empty).toMatchObject({ state: 'empty', omitted: 1, activeCurated: 0 });
  });

  test('query vector validation copies exact subranges and rejects bad dimensions/nonfinite/zero components', () => {
    const source = new Float32Array([99, 3, 4, 88]);
    expect([...validQueryVector(source.subarray(1, 3))!]).toEqual([3, 4]);
    const bytes = new Uint8Array(source.buffer, 4, 8);
    expect([...validQueryVector(bytes)!]).toEqual([3, 4]);
    for (const bad of [new Uint8Array(3), new Float32Array(2), new Float32Array([NaN]), new Float32Array([Infinity])])
      expect(validQueryVector(bad)).toBeNull();
  });

  test('real selection .65 pool gate enables a weaker match tail; represented best cannot enable it; provider once/failure local', async () => {
    for (let n = 1; n <= 25; n++) seed(n, { created: '2026-10-13 00:00:00' });
    const target = seed(100); const weak = seed(101);
    const padded = (head: number[]) => new Float32Array([...head, ...Array(768 - head.length).fill(0)]);
    const q = padded([1]);
    db.prepare('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(target, padded([13, 15, 2, 1, 1]));
    db.prepare('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(weak, padded([1, 2]));
    attestTestVectors(db, 'vec_state_entries');
    let calls = 0; const provider = new MockEmbeddingProvider();
    provider.embedQuery = async () => { calls++; return q; };
    const select = () => getContext(db, { user_prompt: 'task', max_tokens: 100000 }, provider, undefined, undefined,
      CONFIG_DEFAULTS, undefined, { roster: { status: 'known', agents: [] } });
    const exact = await select(); expect(calls).toBe(1); expect(exact.metadata.match_list_enabled).toBe(true);
    expect(exact.snapshot!.index.find(entry => entry.entry_id === 'p:101')!.heads.match).toBe(2);
    db.prepare('UPDATE vec_state_entries SET content_embedding=? WHERE rowid=?').run(padded([13, 15, 2, 1, 2]), target);
    attestTestVectors(db, 'vec_state_entries', [target]);
    const below = await select(); expect(below.metadata.match_list_enabled).toBe(false); expect(below.metadata.scoring_mode).toBe('query_aware');
    db.prepare('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(1, q);
    attestTestVectors(db, 'vec_state_entries', [1]);
    expect((await select()).metadata.match_list_enabled).toBe(false); // The perfect vector belongs to a shown recent row.
    provider.embedQuery = async () => { throw new Error('provider failed'); };
    const failed = await select(); expect(failed.metadata.scoring_mode).toBe('base');
    expect(failed.snapshot!.index.length).toBeGreaterThan(0); expect(formatStateBlock(failed)).toContain('## Index');
  });
});
