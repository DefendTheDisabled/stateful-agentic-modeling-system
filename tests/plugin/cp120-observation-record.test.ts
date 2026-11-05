/**
 * CP-stm-120 M1/M2: what the A2 search observation records (payload version 4), at the recorder.
 * Author: Partner-Opus (ses_e5fe16f8affeDudFhH2t2B66Za) 2026-11-03T07:05-06:00
 *
 * Audit r1 (Associate-GPT ses_e5ead96ffffeI5Mw4Hf61z1S35) F3 and F4, plus the end-to-end transfer of the per-row
 * `displaced_for_lane` marker the field watch reads:
 *  - `timing: null` (ranking threw) is recorded as null; an unmeasured call records no `timing` key; a measured one its value;
 *  - a ranked row stepped down for the lane carries `displaced_for_lane: true` in the payload's page, and only that row;
 *  - a reused observation container does not carry an earlier call's query-vector wait into a call that made none.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { recordSearchObservation, searchTiming } from '../../src/plugin/search-observations.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';
import { hybridSearch } from '../../src/read/search.js';

function withDb(run: (db: Database) => void): void {
  const db = new Database(':memory:');
  try {
    applySearchObservationSchema(db);
    db.exec('CREATE TABLE project_meta(key TEXT PRIMARY KEY,value TEXT,modified_at TEXT)');
    run(db);
  } finally { db.close(); }
}

const site = (db: Database) => ({ db, sessionDb: null, ownerProjectUuid: 'cp120', executorSessionId: null, executorMessageId: null,
  observedAgentId: null, surface: 'native' as const });

function payloads(db: Database): Record<string, any>[] {
  return (db.query('SELECT payload_json FROM search_observations ORDER BY rowid').all() as Array<{ payload_json: string }>)
    .map(r => JSON.parse(r.payload_json));
}

describe('CP-stm-120 A2 recorder', () => {
  test('timing: null is recorded on a ranking error; absent when unmeasured; the value when measured', () => {
    withDb(db => {
      const base = { args: {}, effectiveMaxResults: 10, family: 'b2c', route: null, targets: [], results: null, totalMatches: null,
        text: '{"error":"fixture"}', errorCode: 'Error', startedAtMs: Date.now() };
      expect(recordSearchObservation(site(db), { ...base, timing: null })).toBe(true);
      expect(recordSearchObservation(site(db), { ...base })).toBe(true);
      const measured = searchTiming(12.5, 4.25, 1.125);
      expect(recordSearchObservation(site(db), { ...base, errorCode: null, results: [], totalMatches: 0, text: '{"results":[]}', timing: measured })).toBe(true);
      const [errored, unmeasured, ok] = payloads(db);
      expect(Object.hasOwn(errored, 'timing')).toBe(true);
      expect(errored.timing).toBeNull();
      expect(Object.hasOwn(unmeasured, 'timing')).toBe(false);
      expect(ok.timing).toEqual(measured);
    });
  });

  test('only the ranked rows stepped for the lane carry displaced_for_lane in the payload page', () => {
    withDb(db => {
      const results = [0, 1, 2].map(i => ({ entry_id: `e${i}`, project_id: 'p' }));
      const presentation = {
        rows: [
          { shown: 'full' as const, content_bytes: 900, displayed_bytes: 1000 },
          { shown: 'passages' as const, content_bytes: 20_000, displayed_bytes: 2_100, displaced_for_lane: true as const },
          { shown: 'summary' as const, content_bytes: 30_000, displayed_bytes: 600, displaced_for_lane: true as const },
        ],
        next_offset: null, read_output_max_bytes: 49_152, read_full_text_max_bytes: 16_384,
        shortened_to_passages: 0, reduced_to_summary: 0, deferred_to_next_page: 0, displaced_for_lane: 2,
      };
      expect(recordSearchObservation(site(db), { args: {}, effectiveMaxResults: 10, family: 'owl', route: 'ranked', targets: [],
        results, totalMatches: 3, text: '{"results":[]}', errorCode: null, startedAtMs: Date.now(), presentation })).toBe(true);
      const [payload] = payloads(db);
      expect(payload.page.map((r: any) => r.displaced_for_lane ?? false)).toEqual([false, true, true]);
      expect(payload.presentation.displaced_for_lane).toBe(2);
      // The confusable twin: the same rows unmarked (the fitter's own shortening) record no marker.
      const plain = { ...presentation, rows: presentation.rows.map(({ shown, content_bytes, displayed_bytes }) => ({ shown, content_bytes, displayed_bytes })), displaced_for_lane: 0 };
      recordSearchObservation(site(db), { args: {}, effectiveMaxResults: 10, family: 'owl', route: 'ranked', targets: [],
        results, totalMatches: 3, text: '{"results":[]}', errorCode: null, startedAtMs: Date.now(), presentation: plain });
      expect(payloads(db)[1].page.some((r: any) => 'displaced_for_lane' in r)).toBe(false);
    });
  });

  test('a reused observation container drops an earlier query-vector wait', async () => {
    const db = new Database(':memory:');
    try {
      const observation: any = { family: 'owl', route: 'ranked', targets: [], query_vector_ms: 80.25 };
      await hybridSearch(db, { type: 'retired-unsupported-type' } as any, null, undefined, false, undefined, undefined, undefined, undefined, observation);
      expect(observation.route).not.toBe('ranked');
      expect('query_vector_ms' in observation).toBe(false);
      expect(searchTiming(1, observation.query_vector_ms, 0.1)).toEqual({ query_vector_ms: null, rank_ms: 1, present_ms: 0.1 });
    } finally { db.close(); }
  });
});
