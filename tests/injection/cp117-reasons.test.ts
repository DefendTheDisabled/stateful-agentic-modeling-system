/**
 * CP-stm-117 C3 (§7 Reasons): the index line shows the match head's own ordinal; legend charged; ranking unchanged.
 * Author: Partner-Opus 2026-11-01T20:30-06:00 (CP-stm-117 implementation owner)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { formatStartIndexLine, formatStartIndexSection, startIndexOverhead, formatStartIndexOmission, START_INDEX_LEGEND } from '../../src/injection/formatting.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { rankStartIndex, fitStartIndex, START_INDEX_MATCH_GATE, type StartIndexEvidence } from '../../src/injection/start-index.js';

const T = '2026-10-14T12:00:00.000Z';
const P = 'state-model';
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, P);
  db.exec(`UPDATE project_meta SET value = '${P}' WHERE key = 'project_name'`);
  for (let n = 1; n <= 12; n++) db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,compact_summary,metadata,epistemic_status,
    injection_priority,created_at,modified_at,actor_type) VALUES (?,'observation',?,?,?,?,'asserted','SEARCH_AVAILABLE',?,?,'agent')`).run(
    `${P}:${n}`, `Title ${n}`, `Body ${n}`, `Summary ${n}`, JSON.stringify({ compact_summary_source: 'agent_generated' }),
    `2026-10-${String(n).padStart(2, '0')} 00:00:00`, `2026-10-${String(n).padStart(2, '0')} 00:00:00`);
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

describe('CP-stm-117 C3 - opening #N', () => {
  test('the legend states the rank and its limit; the old label is gone; its full length is charged to the firm index', () => {
    expect(START_INDEX_LEGEND).toStartWith('Each line ends with why it is listed: opening #N (meaning rank N for the opening among index-eligible entries; not a relevance check), cited (');
    expect(START_INDEX_LEGEND).not.toContain('similar to this session');
    expect(startIndexOverhead(37)).toBe(`\n\n## Index\n${START_INDEX_LEGEND}\n`.length + formatStartIndexOmission(37).length);
  });

  test('each displayed ordinal is the stored match rank; ranks, fusion and the gate are unchanged; curated stays curated', () => {
    const data = readSnapshotData(db, T);
    const pool = data.rows;
    // Cosines descending with the entry number, the first above the gate so the lane is enabled.
    const cosines = new Map(pool.map(row => [row.id, START_INDEX_MATCH_GATE + 0.2 - Number(row.entry_id.split(':')[1]) / 100]));
    const evidence: StartIndexEvidence = { queryEvaluated: true, cosines, cited: new Map([[`${P}:5`, 1]]), ratings: new Map(), days: [] };
    const ranked = rankStartIndex(pool, data, evidence);
    expect(ranked.matchEnabled).toBe(true);
    for (const entry of ranked.entries) {
      const n = Number(entry.entry_id.split(':')[1]);
      expect(entry.heads.match).toBe(n);   // rank by cosine: the n-th closest
      const line = formatStartIndexLine(entry, P, T);
      const reasons = /\(([^()]*)\)$/.exec(line)![1].split(', ');
      expect(reasons[0]).toBe(`opening #${entry.heads.match}`);
      expect(reasons).not.toContain('match');
      expect(reasons.includes('cited')).toBe(n === 5);
    }
    // A curated (reserved) line names only its reservation.
    expect(formatStartIndexLine({ ...ranked.entries[0], reserved: true }, P, T)).toEndWith('(curated)');
    // No lane, no ordinal: below the gate every entry loses its match head, not just its label.
    const off = rankStartIndex(pool, data, { ...evidence, cosines: new Map(pool.map(row => [row.id, 0.1])) });
    expect(off.matchEnabled).toBe(false);
    expect(off.entries.every(entry => entry.heads.match === undefined)).toBe(true);
    expect(off.entries.some(entry => formatStartIndexLine(entry, P, T).includes('opening #'))).toBe(false);
  });

  test('longer labels change only how many lines fit, never their order; the section stays within the firm allotment', () => {
    const data = readSnapshotData(db, T);
    const cosines = new Map(data.rows.map(row => [row.id, 0.9 - Number(row.entry_id.split(':')[1]) / 100]));
    const ranked = rankStartIndex(data.rows, data, { queryEvaluated: true, cosines, cited: new Map(), ratings: new Map(), days: [] });
    for (const budget of [130, 160, 200, 400]) {
      const fitted = fitStartIndex(ranked.entries, data.rows.length, budget, P, T);
      if (fitted.state !== 'rendered') continue;
      expect(fitted.entries.map(entry => entry.entry_id)).toEqual(ranked.entries.slice(0, fitted.entries.length).map(entry => entry.entry_id));
      expect(formatStartIndexSection(fitted.entries, fitted.omitted, P, T).length).toBeLessThanOrEqual(budget * 4);
    }
  });
});
