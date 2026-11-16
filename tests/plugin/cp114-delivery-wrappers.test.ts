/**
 * CP-stm-114 production delivery through the REAL native tool and MCP bridge handler, over a real database and the real
 * presenter, A2 recorder and route view. The ranker's OWL outputs are simulated: `hybridSearch` runs unchanged and a
 * spy then fills the delivery container (regime, OWL sink) and the observation facts the way the OWL regimes do, because
 * the 8B vector accessor is not in this checkout. What these tests establish is the wrappers' contract with the ranker:
 *  - both surfaces supply the container (12th argument) and present one page: ranked rows, then the lane rows;
 *  - A2 (payload v3) records the call's regime, exact outcome, window provenance and the lane's selected / delivered /
 *    omitted rows, and keeps holder rows out of `page` and therefore out of `search_fetch_routes`;
 *  - legacy regimes, an L1 fallback, errors, metadata and entry-ID routes keep their pages and records.
 *
 *   bun run test -- tests/plugin/cp114-delivery-wrappers.test.ts
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as searchModule from '../../src/read/search.js';
import * as visibility from '../../src/embedding/visibility.js';
import type { OwlLaneParent, OwlLaneRowOut, OwlSinkOut } from '../../src/read/search.js';
import { OWL_LANE_LABEL } from '../../src/read/search-owl.js';
import { withResultLabels } from '../../src/read/search-labels.js';
import type { EpistemicStatus } from '../../src/types.js';
import { projectConsole } from '../../src/console/console.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import { LOCAL_ID, LOCAL_UUID, buildCp099World, disposeCp099World, observations, type Cp099World } from '../fixtures/cp099-world.js';

const realSearch = searchModule.hybridSearch;
type SearchArgs = Parameters<typeof realSearch>;

let w: Cp099World;
const spies: Array<{ mockRestore(): void }> = [];
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); disposeCp099World(w); });

const filler = (n: number) => 'lorem filler words appear here '.repeat(Math.ceil(n / 31)).slice(0, n);
interface Seeded { ranked: string[]; holders: Array<{ id: string; content: string }> }
/** Three entries holding the query word; two long entries that do not (the lane's holders: late passage, never ranked). */
async function seed(): Promise<Seeded> {
  const ranked: string[] = [];
  for (let i = 1; i <= 3; i++) ranked.push(await w.create(w.localDb, { title: `Ranked ${i}`, content: `ledger settlement note ${i}. ${filler(900)}` }));
  const holders: Seeded['holders'] = [];
  for (let i = 1; i <= 2; i++) {
    const content = `${filler(2300)} holder passage ${i} closing balances reconcile. ${filler(500)}`;
    holders.push({ id: await w.create(w.localDb, { title: `Holder ${i}`, content }), content });
  }
  return { ranked, holders };
}
const holderRow = (h: Seeded['holders'][number], n: number): OwlLaneRowOut => ({
  entry_id: h.id, project_id: LOCAL_ID, title: `Holder ${n}`, summary: `Summary ${n}`, modified_at: '2026-10-31T00:00:00.000Z',
  start: 2300, end: 2360, text: h.content.slice(2300, 2360), lambda: 0.4 - n / 100, z_tilde: 3, z_r: 3.1, z_l: 1, cos_eff: 0.44, best_piece: 1, pieces: 2,
});
function holderParent(l: OwlLaneRowOut): OwlLaneParent {
  const stored = w.localDb.query<{ content: string; type: any; confidence: number; epistemic_status: EpistemicStatus; invalid_at: string | null; injection_priority: string | null }, [string]>(
    'SELECT content, type, confidence, epistemic_status, invalid_at, injection_priority FROM state_entries WHERE entry_id = ?').get(l.entry_id)!;
  return { row: withResultLabels({ entry_id: l.entry_id, type: stored.type, section: null, title: l.title,
    content: stored.content, score: l.lambda, project_id: l.project_id, confidence: stored.confidence,
    epistemic_status: stored.epistemic_status, staleness_days: 0,
    ...(stored.invalid_at !== null ? { invalid_at: stored.invalid_at } : {}) }, stored.epistemic_status, stored.invalid_at, stored.injection_priority),
    facts: { compact_summary: l.summary, summary_source: null }, state: { epistemic_status: stored.epistemic_status, invalid_at: stored.invalid_at } };
}

interface Plan {
  regime: string;
  regimeReason?: { reason: string; detail?: string };
  sink?: (out: Awaited<ReturnType<typeof realSearch>>) => OwlSinkOut;
  fallback?: string;
  throwAfter?: boolean;
  /** The ranker's `space_metadata_unavailable` fault annotation, added to the search output as the OWL planner adds it. */
  fault?: Array<{ project_id: string; reason: string }>;
  /** CP-stm-132: the call's scope-space record, as the federated dispatcher fills it on a mixed scope. */
  scopeSpace?: NonNullable<searchModule.SearchCallObservation['scope_space']>;
}
const owlPlan = (seeded: Seeded, lane = seeded.holders.length, over: Partial<Plan> = {}): Plan => ({
  regime: 'owl',
  sink: out => ({ exact: 'none', lane_size: 2, N: 40, nulls: {} as never, counts: {},
    page_windows: [{ entry_id: out.results[0]!.entry_id, project_id: LOCAL_ID, kind: 'single', piece: 1, start: 10, end: 80 }],
    lane: seeded.holders.slice(0, lane).map((h, i) => holderRow(h, i + 1)) }),
  ...over,
});

/** Run the real search, then describe the call the way the OWL regimes would. */
function install(plan: Plan) {
  const spy = spyOn(searchModule, 'hybridSearch').mockImplementation((async (...args: SearchArgs) => {
    const out = await realSearch(...args);
    const observation = args[9], container = args[11];
    if (plan.fault) (out as unknown as Record<string, unknown>).space_metadata_unavailable = plan.fault;
    if (container) {
      container.regime = plan.regime as never;
      // The real core withholds a failed pass's part. This spy models the wrapper
      // input, not a second wrapper-level veto of healthy homes' OWL parts.
      if (plan.sink && !plan.fallback) {
        container.owl = plan.sink(out);
        container.laneParents = new Map([[LOCAL_ID, new Map(container.owl.lane.map(l => [l.entry_id, holderParent(l)]))]]);
      }
    }
    if (observation) {
      observation.regime = plan.regime as never;
      if (plan.regimeReason) observation.regime_reason = plan.regimeReason as never;
      if (plan.scopeSpace) observation.scope_space = plan.scopeSpace;
      const owl = plan.regime.startsWith('owl');
      if (owl) observation.family = 'owl';
      for (const target of observation.targets) {
        const o = target.observation;
        if (!o) continue;
        o.regime = plan.regime as never;
        if (owl) {
          o.family = 'owl';
          o.owl = { exact: 'none', space: 'test-8b', meaning: plan.regime === 'owl', span_refused: 0 };
          o.page.forEach((p, i) => { p.owl_window = i === 0 ? { kind: 'single', piece: 1 } : { kind: 'head', piece: 0 }; });
        }
        if (plan.fallback) o.fallback = plan.fallback;
      }
    }
    if (plan.throwAfter) throw new Error('boom after ranking');
    return out;
  }) as never);
  spies.push(spy);
  return spy;
}

const PASSAGES = { read_full_text_max_bytes: 200 }; // the 900-byte ranked rows become passages rows, which show window spans
const search = (config: Record<string, unknown>, args: Record<string, unknown> = { query: 'ledger' }, message = 'm-search') =>
  w.tools(config).sams_search.execute(args as never, w.ctx(message) as never) as Promise<string>;
const bridged = (config: Record<string, unknown>, args: Record<string, unknown> = { query: 'ledger' }) =>
  w.bridge(config).find(t => t.name === 'sams_search')!.handler(args) as Promise<Record<string, unknown>>;
const searchEvents = () => observations(w.localDb).filter(e => e.kind === 'search');
const noRef = (page: Record<string, any>) => { const copy = structuredClone(page); delete copy.search_ref; return copy; };

describe('CP-114 delivery: the native tool and the bridge present one page', () => {
  test('both supply the container; ranked rows come first, then the lane rows; native text and bridge value agree', async () => {
    const seeded = await seed();
    const spy = install(owlPlan(seeded));
    const native = JSON.parse(await search(PASSAGES));
    const bridge = JSON.parse(JSON.stringify(await bridged(PASSAGES)));
    expect(spy.mock.calls).toHaveLength(2);
    for (const call of spy.mock.calls) expect(call[11]).toMatchObject({ regime: 'owl', owl: { lane_size: 2 } }); // the 12th argument
    expect(noRef(native)).toEqual(noRef(bridge));
    expect(native).toMatchObject({ total_matches: 3, page: 'results 1-3 of 3 matching, best first; no more results' });
    const rows = native.results as Array<Record<string, any>>;
    expect(rows).toHaveLength(5);
    expect(rows.slice(0, 3).every(r => r.lane === undefined && seeded.ranked.includes(r.entry_id))).toBe(true);
    expect(rows[0]).toMatchObject({ shown: 'passages', passage_span: [10, 80] }); // the window the ranker reported for the first ranked row
    expect(rows.slice(3).map(r => [r.lane, r.entry_id, r.project_id, r.span])).toEqual(seeded.holders.map(h => [OWL_LANE_LABEL, h.id, LOCAL_ID, [2300, 2360]]));
    expect(rows[3]!.passage).toBe(seeded.holders[0]!.content.slice(2300, 2360));
  });

  test('space_metadata_unavailable reaches the caller on both surfaces, beside the lane', async () => {
    const seeded = await seed();
    const fault = [{ project_id: 'fixture-home', reason: 'unavailable' }]; // distinct from whatever the stubbed accessor reports in this checkout
    install(owlPlan(seeded, 2, { fault }));
    const native = JSON.parse(await search(PASSAGES));
    const bridge = JSON.parse(JSON.stringify(await bridged(PASSAGES)));
    expect(native.space_metadata_unavailable).toEqual(fault);
    expect(bridge.space_metadata_unavailable).toEqual(fault);
    expect(searchEvents().map(e => e.payload.space_metadata_unavailable)).toEqual([fault, fault]);
    expect(noRef(native)).toEqual(noRef(bridge));
    expect((native.results as Array<Record<string, unknown>>).filter(r => 'lane' in r)).toHaveLength(2);
  });

  test('owl-words: windows apply, the lane is empty; recorded with an empty lane', async () => {
    const seeded = await seed();
    install(owlPlan(seeded, 0, { regime: 'owl-words' }));
    const page = JSON.parse(await search(PASSAGES));
    expect((page.results as Array<Record<string, unknown>>).filter(r => 'lane' in r)).toEqual([]);
    expect(page.results[0]).toMatchObject({ passage_span: [10, 80] });
    const [event] = searchEvents();
    expect(event!.payload).toMatchObject({ regime: 'owl-words', owl: { exact: 'none', lane: { size: 2, selected: 0, delivered: 0, omitted: 0, rows: [] } } });
  });

  test('A2 records the selected fallback and query miss reason on native and MCP without putting it in ranked rows', async () => {
    const seeded = await seed();
    const reason = { reason: 'query_embedding_missed', detail: 'service_starting' };
    install(owlPlan(seeded, 0, { regime: 'owl-words', regimeReason: reason }));
    const native = JSON.parse(await search(PASSAGES));
    const bridge = await bridged(PASSAGES);
    expect(searchEvents().map(event => [event.payload.regime, event.payload.regime_reason]))
      .toEqual([['owl-words', reason], ['owl-words', reason]]);
    for (const output of [native, bridge]) {
      expect(output.regime_reason).toBeUndefined(); // call diagnostics are in A2, not a new tool-output field
      expect((output.results as Array<Record<string, unknown>>).every(row => !('regime_reason' in row))).toBe(true);
    }
  });

  test('served 8B wrappers do not consult the base nomic availability; legacy wrappers still do', async () => {
    const seeded = await seed();
    const annotation = spyOn(visibility, 'withSemanticUnavailable'); spies.push(annotation);
    const plan = owlPlan(seeded); install(plan);
    await search(PASSAGES); await bridged(PASSAGES);
    expect(annotation).not.toHaveBeenCalled();
    plan.regime = 'b2c-words'; plan.sink = undefined;
    await search(PASSAGES); await bridged(PASSAGES);
    expect(annotation).toHaveBeenCalledTimes(2); // confusable control through the same wrappers
  });

  test('legacy regimes: no OWL option; the page is the search\'s own, recorded with its regime and no OWL facts', async () => {
    const seeded = await seed();
    const reference = JSON.parse(await search(PASSAGES)); // the real search: regime b2c-words, container without an OWL part
    install({ regime: 'b2c-nomic' });
    const legacy = JSON.parse(await search(PASSAGES));
    expect(noRef(legacy)).toEqual(noRef(reference));
    expect(legacy.results).toHaveLength(3);
    const [real, simulated] = searchEvents();
    expect(real!.payload.regime).toBe('b2c-words'); // the real selection, with no embedding provider
    expect('owl' in real!.payload).toBe(false);
    expect(simulated!.payload.regime).toBe('b2c-nomic');
    expect('owl' in simulated!.payload).toBe(false);
    for (const p of simulated!.payload.page) expect('passage_span' in p || 'owl_window' in p).toBe(false);
    expect(seeded.holders).toHaveLength(2);
  });
});

describe('CP-114 delivery: A2 payload version 3', () => {
  test('regime, exact outcome, window provenance and the lane\'s own rows; lane rows are not page rows', async () => {
    const seeded = await seed();
    install(owlPlan(seeded));
    const page = JSON.parse(await search(PASSAGES));
    const [event] = searchEvents();
    expect(event!.payload_version).toBe(6); // CP-stm-120 v4, CP-stm-125 v5 and CP-stm-132 v6 are additive over v3
    expect(event!.payload).toMatchObject({ regime: 'owl', family: 'owl', route: 'ranked', surface: 'native', total_matches: 3, error_code: null });
    expect(event!.payload.owl).toEqual({ exact: 'none', lane: { size: 2, selected: 2, delivered: 2, omitted: 0, rows: [
       { lane: true, canonical_id: seeded.holders[0]!.id, target: LOCAL_ID, lane_rank: 1, span: [2300, 2360], delivered: true, form: 'span', score: 0.39, cos_eff: 0.44, piece: 1, pieces: 2 },
       { lane: true, canonical_id: seeded.holders[1]!.id, target: LOCAL_ID, lane_rank: 2, span: [2300, 2360], delivered: true, form: 'span', score: 0.38, cos_eff: 0.44, piece: 1, pieces: 2 },
    ] } });
    // the main list is exactly the ranked rows, in rank order; no holder is a page row
    expect(event!.payload.page.map((p: any) => [p.canonical_id, p.rank])).toEqual(page.results.slice(0, 3).map((r: any, i: number) => [r.entry_id, i + 1]));
    expect(event!.payload.page.some((p: any) => seeded.holders.some(h => h.id === p.canonical_id))).toBe(false);
    expect(event!.payload.page[0]).toMatchObject({ shown: 'passages', owl_window: { kind: 'single', piece: 1 }, passage_span: [10, 80] });
    expect('passage_partial' in event!.payload.page[0]).toBe(false);
    expect(event!.payload.page[1]).toMatchObject({ owl_window: { kind: 'head', piece: 0 } });
    expect('passage_span' in event!.payload.page[1]).toBe(false);
    expect(event!.payload.targets[0]).toMatchObject({ project_id: LOCAL_ID, regime: 'owl', owl: { exact: 'none', space: 'test-8b' } });
  });

  test('CP-132 A-W: both surfaces carry scope_space and the call reason of a mixed scope; a plain call carries neither', async () => {
    const seeded = await seed();
    const record = { space: 'Qwen3-Embedding-8B/q8_0/tq1@test', set_by: [LOCAL_ID], off_space: [{ project_id: 'cli-uuid', space: null }],
      unreadable: [{ project_id: 'gone-uuid', reason: 'unavailable' }] };
    install({ regime: 'b2c-nomic', regimeReason: { reason: 'scope_space_mixed' }, scopeSpace: record });
    const native = JSON.parse(await search(PASSAGES)), bridge = JSON.parse(JSON.stringify(await bridged(PASSAGES)));
    expect(noRef(native)).toEqual(noRef(bridge)); // the record is A2 only: neither page shows it
    expect(JSON.stringify(native)).not.toContain('scope_space');
    for (const surface of ['native', 'mcp_bridge']) {
      const event = searchEvents().find(e => e.payload.surface === surface)!;
      expect(event.payload_version).toBe(6);
      expect(event.payload).toMatchObject({ regime: 'b2c-nomic', regime_reason: { reason: 'scope_space_mixed' }, scope_space: record });
    }
    spies.splice(0).forEach(spy => spy.mockRestore());
    install({ regime: 'b2c-nomic' });
    await search(PASSAGES); await bridged(PASSAGES);
    for (const event of searchEvents().slice(2)) {
      expect('scope_space' in event.payload).toBe(false); expect('regime_reason' in event.payload).toBe(false);
    }
  });

  test('the bridge records the same facts with its own surface', async () => {
    const seeded = await seed();
    install(owlPlan(seeded));
    await bridged(PASSAGES);
    const [event] = searchEvents();
    expect(event!.payload).toMatchObject({ surface: 'mcp_bridge', regime: 'owl' });
    expect(event!.payload.owl.lane).toMatchObject({ selected: 2, delivered: 2, omitted: 0 });
    expect(event!.payload.page.map((p: any) => p.canonical_id).some((id: string) => seeded.holders.some(h => h.id === id))).toBe(false);
  });

  test('selected, delivered and omitted come from the rendered output: a tight budget omits lane rows, never ranked rows', async () => {
    const seeded = await seed();
    install(owlPlan(seeded, 0));
    const lean = await search(PASSAGES);
    install(owlPlan(seeded, 1));
    const oneRow = await search(PASSAGES);
    install(owlPlan(seeded, 2));
    const fits = (budget: number) => search({ ...PASSAGES, read_output_max_bytes: budget });
    w.localDb.exec('DELETE FROM injection_log');
    const tight = JSON.parse(await fits(utf8Length(oneRow)));
    expect((tight.results as Array<Record<string, unknown>>).filter(r => 'lane' in r)).toHaveLength(1);
    expect(tight.results.slice(0, 3)).toEqual(JSON.parse(lean).results);
    const loggedHolders = () => w.localDb.query<{ entry_id: string }, [string, string]>(
      `SELECT se.entry_id FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
       WHERE il.injection_type = 'mode3_retrieval' AND se.entry_id IN (?, ?)`).all(seeded.holders[0]!.id, seeded.holders[1]!.id).map(r => r.entry_id);
    expect(loggedHolders()).toEqual([seeded.holders[0]!.id]);
    w.localDb.exec('DELETE FROM injection_log');
    const none = JSON.parse(await fits(utf8Length(lean)));
    expect(none.results).toEqual(JSON.parse(lean).results);
    expect(loggedHolders()).toEqual([]);
    const [, , tightEvent, noneEvent] = searchEvents(); // lean, one row, tight, none
    expect(tightEvent!.payload.owl.lane).toMatchObject({ selected: 2, delivered: 1, omitted: 1 });
    expect(tightEvent!.payload.owl.lane.rows.map((r: any) => [r.lane_rank, r.delivered])).toEqual([[1, true], [2, false]]);
    expect(noneEvent!.payload.owl.lane).toMatchObject({ selected: 2, delivered: 0, omitted: 2 });
    expect(noneEvent!.payload.page).toHaveLength(3);
  });

  test('search_fetch_routes joins ranked rows at their rank, never a holder; the lane exposure stays joinable by its own JSON path', async () => {
    const seeded = await seed();
    const [holder] = seeded.holders;
    // an earlier-version record (payload v2) is still joined as before
    const v2 = { surface: 'native', page: [{ canonical_id: seeded.ranked[2]!, target: LOCAL_ID, rank: 7 }] };
    w.localDb.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid, executor_session_id, root_session_id, root_evidence_json,
      started_at_ms, payload_version, payload_json, stored_payload_bytes) VALUES ('old-v2', 'search', ?, 'ses_old', 'ses_root', '{}', ?, 2, ?, 1)`)
      .run(LOCAL_UUID, Date.now() - 1000, JSON.stringify(v2));
    install(owlPlan(seeded));
    const page = JSON.parse(await search(PASSAGES));
    const rankedId = page.results[0].entry_id as string;
    await w.tools().sams_get_state.execute({ entry_ids: [rankedId, holder!.id, seeded.ranked[2]!] } as never, w.ctx('m-fetch') as never);
    const routes = w.localDb.query<{ entry_id: string; search_rank: number }, []>(
      'SELECT entry_id, search_rank FROM search_fetch_routes ORDER BY request_position, search_seq').all();
    expect(routes.some(r => r.entry_id === holder!.id)).toBe(false); // a holder is not a main-list route
    expect(routes.find(r => r.entry_id === rankedId)).toEqual({ entry_id: rankedId, search_rank: 1 });
    expect(routes.filter(r => r.entry_id === seeded.ranked[2]!).map(r => r.search_rank).sort()).toEqual([3, 7]); // the new page's rank and the v2 record's
    const lane = w.localDb.query<{ entry_id: string; lane_rank: number; delivered: number }, []>(
      `SELECT json_extract(r.value, '$.canonical_id') AS entry_id, json_extract(l.value, '$.lane_rank') AS lane_rank, json_extract(l.value, '$.delivered') AS delivered
         FROM search_observations f
         JOIN json_each(f.payload_json, '$.requested') r
         JOIN search_observations s ON s.kind = 'search' AND s.root_session_id = f.root_session_id AND s.event_seq <= json_extract(f.payload_json, '$.watermark_event_seq')
         JOIN json_each(s.payload_json, '$.owl.lane.rows') l ON json_extract(l.value, '$.canonical_id') = json_extract(r.value, '$.canonical_id')
        WHERE f.kind = 'fetch' AND f.root_session_id IS NOT NULL`).all();
    expect(lane).toEqual([{ entry_id: holder!.id, lane_rank: 1, delivered: 1 }]);
  });

  test('older records stay readable by the console, beside a version-3 record', async () => {
    const seeded = await seed();
    const insert = (id: string, version: number, payload: object) => w.localDb.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid,
      executor_session_id, observed_agent_id, root_session_id, root_evidence_json, started_at_ms, payload_version, payload_json, stored_payload_bytes)
      VALUES (?, 'search', ?, 'ses_old', 'partner-opus', 'ses_root', '{}', ?, ?, ?, 1)`).run(id, LOCAL_UUID, Date.now(), version, JSON.stringify(payload));
    insert('old-v1', 1, { surface: 'native', total_matches: 1, page: [{ canonical_id: seeded.ranked[0]!, rank: 1 }] });
    insert('old-v2', 2, { surface: 'native', effective: { offset: 0 }, total_matches: 1, page: [{ canonical_id: seeded.ranked[0]!, rank: 1 }],
      produced: { utf8_bytes: 10, lines: 3, native_truncation: { bytes: 51200, lines: 2000 } } });
    install(owlPlan(seeded));
    await search(PASSAGES);
    const body = projectConsole(w.localDb, {}, 7);
    expect(body.search).toMatchObject({ searches: 3, v1_searches: 1, v2_searches: 2 });
    expect(body.search.q_empty.count).toBe(0); // the version-3 record's ranked page is counted as before
  });
});

describe('CP-114 delivery: calls the OWL facts must not touch', () => {
  test('a core-cleared L1 fallback carries no lane/window part to either wrapper or A2', async () => {
    const seeded = await seed();
    const reference = JSON.parse(await search(PASSAGES));
    install(owlPlan(seeded, 2, { fallback: 'embedding: boom' }));
    const page = JSON.parse(await search(PASSAGES));
    expect(noRef(page)).toEqual(noRef(reference));
    const [, event] = searchEvents();
    expect('owl' in event!.payload).toBe(false);
    expect(event!.payload.regime).toBe('owl'); // the regime the search selected; the target records the fallback
    expect(event!.payload.targets[0].fallback).toBe('embedding: boom');
    for (const p of event!.payload.page) expect('passage_span' in p).toBe(false);
  });

  test('an error keeps its record (regime, no page, no lane) and its output', async () => {
    const seeded = await seed();
    install(owlPlan(seeded, 2, { throwAfter: true }));
    const text = await search(PASSAGES);
    expect(JSON.parse(text).error).toBe('boom after ranking');
    await expect(bridged(PASSAGES)).rejects.toThrow('boom after ranking');
    const events = searchEvents();
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.payload).toMatchObject({ regime: 'owl', error_code: 'Error', page: [] });
      expect('owl' in e.payload).toBe(false);
    }
  });

  test('metadata and entry-ID routes rank nothing: no regime, no OWL facts, version-3 shape otherwise unchanged', async () => {
    const seeded = await seed();
    await search({}, { type: 'observation' }, 'm-meta');
    await search({}, { query: seeded.ranked[1]! }, 'm-id');
    const [meta, byId] = searchEvents();
    expect(meta!.payload).toMatchObject({ route: 'metadata', error_code: null });
    expect(byId!.payload).toMatchObject({ route: 'exact_id', error_code: null });
    expect(byId!.payload.page.map((p: any) => [p.canonical_id, p.rank])).toEqual([[seeded.ranked[1]!, 1]]);
    for (const e of [meta!, byId!]) { expect(e.payload_version).toBe(6); expect('regime' in e.payload || 'owl' in e.payload).toBe(false); }
  });

  test('the database objects are unchanged: version 3 adds no table, column or view', () => {
    const objects = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'search_observation%' OR name = 'search_fetch_routes' ORDER BY name").all().map(r => r.name);
    expect(objects(w.localDb)).toEqual(['search_fetch_routes', 'search_observation_meta', 'search_observations', 'search_observations_root_seq']);
    const columns = w.localDb.query<{ name: string }, []>("PRAGMA table_info('search_observations')").all().map(c => c.name);
    expect(columns).toEqual(['event_seq', 'observation_id', 'kind', 'owner_project_uuid', 'executor_session_id', 'executor_message_id', 'observed_agent_id',
      'observed_agent_role', 'host_call_id', 'root_session_id', 'root_evidence_json', 'started_at_ms', 'produced_at_ms', 'payload_version', 'payload_json', 'stored_payload_bytes']);
  });
});
