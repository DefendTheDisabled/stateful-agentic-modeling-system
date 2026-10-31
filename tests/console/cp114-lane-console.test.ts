/**
 * CP-stm-114 holder-lane rows (A2 payload v3) in the two console consumers that read search records, and the copied-DB
 * runtime fixture that reads their versions.
 *  - Q-empty, zero-match and Q-hidden are defined on the rows the ranked list owes (CP-stm-104 §3.2): lane rows enter none
 *    of them. What the output held of the lane is counted apart (`search.lane`), from each row's `delivered` flag; a row
 *    the ranker selected and the output omitted is not delivered; no figure carries a rank for a lane row.
 *  - A matching repair is `delivered` when a later working-agent page presented the target within the native limits
 *    (CP-stm-104 §3.7): a delivered lane row presents it; a selected-but-omitted one does not.
 *  - Version-1 and -2 records, and version-3 records with no OWL facts, give the figures they gave before.
 *
 *   bun run test -- tests/console/cp114-lane-console.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeEntry, updateEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { meta } from '../fixtures/cp084.js';
import { applySearchObservationSchema, SEARCH_OBSERVATION_PAYLOAD_VERSION } from '../../src/core/search-observation-schema.js';
import { projectConsole } from '../../src/console/console.js';
import { laneRowsOf, verifyRepair } from '../../src/console/verify.js';
import { executeFinding, parseNotes, readFinding, type FindingCaller } from '../../src/repair/findings.js';
import { resetOfferCache } from '../../src/repair/queue.js';
import { ownProjectForms } from '../../src/core/citations.js';

const UUID = '11440000-0000-4000-8000-000000000114';
const NAME = 'cp114l';
const ctxFor = (session_id: string, agent_name: string): SessionContext => ({
  session_id, project_path: 'cp114', session_index: 3, session_injected: true, agent_name, entries_created: 0,
  entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-31T12:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});
const AUTHOR = ctxFor('ses_author', 'principal-opus');
const SM = ctxFor('ses_sm', 'state-manager');
const SM_CALLER: FindingCaller = { session_id: 'ses_sm', agent: 'state-manager', director_session: 'ses_director' };

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { resetOfferCache(db); try { db.close(); } catch { /* closed */ } } });
function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, NAME);
  meta(db, 'project_uuid', UUID); meta(db, 'project_name', NAME);
  applySearchObservationSchema(db);
  db.query("INSERT OR REPLACE INTO sessions (id, started_at) VALUES ('ses_sm', datetime('now', '-1 minute'))").run();
  return db;
}

// --- search records -------------------------------------------------------------------------------------------------
let seq = 0;
const LIMITS = { bytes: 51200, lines: 2000 };
function record(db: Database, payload: unknown, opts: { version?: number; agent?: string; session?: string; at?: number } = {}) {
  const json = JSON.stringify(payload);
  db.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid, executor_session_id, observed_agent_id, root_session_id,
      root_evidence_json, started_at_ms, payload_version, payload_json, stored_payload_bytes) VALUES (?, 'search', ?, ?, ?, 'ses_root', '{}', ?, ?, ?, ?)`)
    .run(`rec-${++seq}`, UUID, opts.session ?? 'ses_reader', opts.agent ?? 'partner-gpt', opts.at ?? Date.now(), opts.version ?? 3, json, json.length);
}
const ranked = (n: number) => Array.from({ length: n }, (_, i) => ({ canonical_id: `${UUID}:${i + 1}`, rank: i + 1 }));
/** The `owl` block the recorder writes (payload v3): one entry per flag, in lane order. */
const owl = (id: (i: number) => string, ...flags: boolean[]) => ({ exact: 'none', lane: {
  size: 2, selected: flags.length, delivered: flags.filter(Boolean).length, omitted: flags.filter(f => !f).length,
  rows: flags.map((delivered, i) => ({ canonical_id: id(i), target: NAME, lane_rank: i + 1, span: [2300, 2360], delivered, score: 0.4, cos_eff: 0.44, piece: 1, pieces: 2 })) } });
const holders = (i: number) => `${UUID}:${900 + i}`;
const search = (over: Record<string, unknown>): Record<string, any> => ({ surface: 'native', effective: { offset: 0 }, total_matches: 3, page: ranked(3),
  produced: { utf8_bytes: 900, lines: 7, native_truncation: LIMITS }, error_code: null, ...over });

describe('CP-114 console: lane delivery is counted apart from the ranked list', () => {
  test('delivered, selected-but-omitted and ranked figures; Q-empty, zero-match and rows at risk stay ranked-list figures', () => {
    const db = project();
    record(db, search({ owl: owl(holders, true, false) }));                                                    // 1: ranked page + one delivered, one omitted
    record(db, search({ total_matches: 0, page: [], owl: owl(holders, true) }));                              // 2: zero-match, still showed a lane row
    record(db, search({ total_matches: 5, page: [], owl: owl(holders, true) }), { session: 'ses_b' });         // 3: owed rows, none presented
    record(db, search({ total_matches: 9, page: ranked(4), produced: { utf8_bytes: 60000, lines: 7, native_truncation: LIMITS },
      owl: owl(holders, true) }), { session: 'ses_c' });                                                      // 4: output crossed the host limit
    record(db, search({ page: ranked(2) }));                                                                   // 5: version 3, a legacy regime (no OWL facts)
    record(db, search({ owl: owl(holders, true) }), { version: 3, agent: 'partner-gpt' });                     // 6: an ordinary OWL search
    record(db, search({ error_code: 'Error', page: [], total_matches: 4, owl: owl(holders, true) }));         // 7: an error never counts
    record(db, search({ surface: 'mcp_bridge', owl: owl(holders, true) }));                                    // 8: bridge records are reported apart
    const body = projectConsole(db, {}, 7);
    // the ranked-list figures are those of the same records without any lane
    expect(body.search.q_empty).toMatchObject({ count: 2, zero_match: 1, errors_excluded: 1 });
    expect(body.search.q_hidden.rows_at_risk).toBe(4);
    expect(body.search.bridge_searches).toBe(1);
    // the lane figures: five OWL searches (the error and the bridge record are not counted), six rows selected, five delivered, one omitted
    expect(body.search.lane).toMatchObject({ owl_searches: 5, rows_selected: 6, rows_delivered: 5, rows_omitted: 1, searches_delivering: 5,
      zero_match_searches_delivering: 1, q_empty_searches_delivering: 2, rows_at_risk: 1 });
    // no rank is carried for a lane row
    expect(Object.keys(body.search.lane).some(key => /rank/i.test(key) && key !== 'unit')).toBe(false);
    const line = body.headline.find(l => l.startsWith('Lane'));
    expect(line).toContain('5 rows delivered by 5 of 5 OWL searches; selected but omitted 1');
    expect(line).toContain('unranked');
  });

  test('a selected row the output omitted is not delivered; the recorded flags decide, not the aggregate beside them', () => {
    const db = project();
    const record1 = search({ owl: owl(holders, false, false) });
    record1.owl.lane.delivered = 2; // an aggregate that disagrees with the rows
    record(db, record1);
    const { lane } = projectConsole(db, {}, 7).search;
    expect(lane).toMatchObject({ owl_searches: 1, rows_selected: 2, rows_delivered: 0, rows_omitted: 2, searches_delivering: 0 });
  });

  test('records with no OWL facts give the figures they gave before: no lane rows, no lane headline line', () => {
    const db = project();
    record(db, { surface: 'native', effective: { offset: 0 }, total_matches: 90, page: [], produced: { utf8_bytes: 100, lines: 3, native_truncation: LIMITS } }, { version: 2 });
    record(db, { surface: 'native', effective: { offset: 0 }, total_matches: 3, page: ranked(3), produced: { utf8_bytes: 900, lines: 7, native_truncation: LIMITS } }, { version: 2 });
    record(db, { surface: 'native', total_matches: 1, page: ranked(1) }, { version: 1 });
    record(db, search({ page: ranked(2) }));
    const body = projectConsole(db, {}, 7);
    expect(body.search).toMatchObject({ v1_searches: 1, v2_searches: 3 });
    expect(body.search.q_empty.count).toBe(1);
    expect(body.search.lane).toMatchObject({ owl_searches: 0, rows_selected: 0, rows_delivered: 0, rows_omitted: 0, searches_delivering: 0 });
    expect(body.headline.some(l => l.startsWith('Lane'))).toBe(false);
    expect(body.headline).toHaveLength(6);
  });
});

describe('CP-114 repair verification: a lane row presents the target only when the output held it', () => {
  /** An unfindable report repaired by a tags write; the verification is of that repair. */
  async function matchingRepair() {
    const db = project();
    const target = (await writeEntry(db, { type: 'decision', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Entry hard to find',
      content: 'An entry hard to find.', compact_summary: 'A faithful agent summary of this entry for the tests.' } as WriteInput, null, AUTHOR)).entry_id;
    const other = (await writeEntry(db, { type: 'decision', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Another entry',
      content: 'Another entry.', compact_summary: 'A faithful agent summary of another entry.' } as WriteInput, null, AUTHOR)).entry_id;
    const rec = executeFinding(db, { action: 'record', kind: 'unfindable', entry_id: target, line: 'unfindable: x - searched "a"; reached it via a file',
      reported_by_agent: 'a', reported_by_session: 's' }, SM_CALLER);
    const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(target)!.version;
    await updateEntry(db, { entry_id: target, version, tags: ['findable'], reason: 'tags' } as never, null, SM);
    executeFinding(db, { action: 'resolve', item: rec.finding_id, outcome: 'repaired', diagnosis: 'matching', reason: 'tags', trigger: 'request' }, SM_CALLER);
    const status = () => {
      const notes = parseNotes(readFinding(db, rec.finding_id)!.notes)!;
      return verifyRepair({ db, forms: ownProjectForms(db), nowMs: Date.now() }, rec.finding_id, notes, notes.outcomes.at(-1)!);
    };
    return { db, target, other, status };
  }
  const witness = (over: Record<string, unknown>) => ({ surface: 'native', page: [], total_matches: 0,
    produced: { utf8_bytes: 900, lines: 7, native_truncation: LIMITS }, error_code: null, ...over });
  /** A witness is a later search: the repair's own write is within this second, so the record is a moment after it. */
  const later = () => Date.now() + 2000;

  test('a delivered holder presents the target; the status is the one a ranked presentation gives', async () => {
    const { db, target, status } = await matchingRepair();
    expect(status()).not.toBe('delivered');
    record(db, witness({ owl: owl(() => target, true) }), { at: later() });
    expect(status()).toBe('delivered');
    // the control: a version-2 record that ranked the target gives the same status
    const control = await matchingRepair();
    record(control.db, witness({ page: [{ canonical_id: control.target, rank: 1 }], total_matches: 1 }), { version: 2, at: later() });
    expect(control.status()).toBe('delivered');
  });

  test('a selected-but-omitted holder, another entry\'s holder, a state-manager search and an over-limit output are not delivery', async () => {
    const omitted = await matchingRepair();
    record(omitted.db, witness({ owl: owl(() => omitted.target, false) }), { at: later() });
    expect(omitted.status()).toBe('pending');
    const wrongEntry = await matchingRepair();
    record(wrongEntry.db, witness({ owl: owl(() => wrongEntry.other, true) }), { at: later() });
    expect(wrongEntry.status()).toBe('pending');
    const manager = await matchingRepair();
    record(manager.db, witness({ owl: owl(() => manager.target, true) }), { at: later(), agent: 'state-manager' });
    expect(manager.status()).toBe('pending');
    const over = await matchingRepair();
    record(over.db, witness({ owl: owl(() => over.target, true), produced: { utf8_bytes: 60000, lines: 7, native_truncation: LIMITS } }), { at: later() });
    expect(over.status()).toBe('pending');
  });

  test('laneRowsOf reads the recorded flags only: no OWL facts, no rows; a lane row carries no rank', () => {
    expect(laneRowsOf({ page: ranked(2) })).toEqual({ owl: false, rows: [] });
    expect(laneRowsOf(null)).toEqual({ owl: false, rows: [] });
    expect(laneRowsOf({ owl: { exact: 'none' } })).toEqual({ owl: true, rows: [] });
    const read = laneRowsOf({ page: ranked(2), owl: owl(holders, true, false) });
    expect(read.rows).toEqual([{ canonical_id: holders(0), delivered: true }, { canonical_id: holders(1), delivered: false }]);
    expect(Object.keys(read.rows[0]!).sort()).toEqual(['canonical_id', 'delivered']);
    // a truthy but non-boolean flag is not delivery
    expect(laneRowsOf({ owl: { lane: { rows: [{ canonical_id: 'x:1', delivered: 'true' }, { canonical_id: 3, delivered: true }] } } }).rows)
      .toEqual([{ canonical_id: 'x:1', delivered: false }, { canonical_id: null, delivered: true }]);
  });
});

describe('CP-114 copied-DB runtime fixture: the payload versions it accepts', () => {
  /** The versions `tests/fixtures/cp106-runtime/prepare.ts` accepts for a search record (its `[...].includes(row.payload_version)`). */
  const accepted = (text: string): number[] | null => {
    const m = /\[([0-9,\s]+)\]\.includes\(row\.payload_version\)/.exec(text);
    return m ? m[1]!.split(',').map(v => Number(v.trim())) : null;
  };
  const supported = Array.from({ length: SEARCH_OBSERVATION_PAYLOAD_VERSION }, (_, i) => i + 1);

  test('it accepts every supported payload version, v3 included, with no schema stamp', () => {
    const text = readFileSync(join(import.meta.dir, '../fixtures/cp106-runtime/prepare.ts'), 'utf8');
    expect(accepted(text)).toEqual(supported);
    expect(text).not.toMatch(/search_observation_meta/);
  });

  test('the check discriminates: the earlier list [1, 2] does not cover the supported versions', () => {
    expect(accepted('assert([1, 2].includes(row.payload_version) && ok);')).toEqual([1, 2]);
    expect(accepted('assert([1, 2].includes(row.payload_version) && ok);')).not.toEqual(supported);
    expect(accepted('no list here')).toBeNull();
  });
});
