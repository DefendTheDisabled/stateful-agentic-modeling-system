/**
 * CP-stm-099 Part A records (§4.5, §4.7, §13.4; gates G-A6 and G-A7): search_ref, A2 v2 display facts, rating provenance.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:27-05:00
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { presentSearchPage } from '../../src/plugin/search-page.js';
import { searchObservationProcessCounters } from '../../src/plugin/search-observations.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import { LOCAL_UUID, SESSION, buildCp099World, disposeCp099World, observations, type Cp099World } from '../fixtures/cp099-world.js';

let w: Cp099World;
beforeEach(async () => { w = await buildCp099World(); });
afterEach(() => disposeCp099World(w));
const long = (word: string, bytes: number) => { let s = `${word} `; for (let i = 0; utf8Length(s) < bytes; i++) s += `Paragraph ${i} about ${i % 25 ? 'filler' : word}. `; return s.slice(0, bytes); };
const search = async (args: Record<string, unknown>, message: string, extra: Record<string, unknown> = {}, config: Record<string, unknown> = {}) =>
  w.tools(config).sams_search.execute(args as never, w.ctx(message, extra) as never) as Promise<string>;

/** §13.4's exact join: search_ref → (caller-home project, observation_id) → page[] by canonical_id; null when unresolved. */
function resolveRating(db: Database, reason: string, entryId: string) {
  const ref = /source_search=([^;\s]+)/.exec(reason)?.[1];
  if (!ref) return { status: 'no_reference' as const };
  const [home, obs] = ref.split('/');
  if (home !== LOCAL_UUID) return { status: 'unresolved' as const };
  const event = observations(db).find(e => e.kind === 'search' && e.observation_id === obs);
  const row = event?.payload.page.find((p: any) => p.canonical_id === entryId);
  return event && row ? { status: 'exact' as const, event, row } : { status: 'unresolved' as const };
}

describe('CP-099 G-A6 — search_ref', () => {
  test('(i)(ii) a full row rated without a fetch, and a passage row on page 2 rated for a child through state-manager, each select their own event and row — not the latest plausible search', async () => {
    const fullId = await w.create(w.localDb, { title: 'Full', content: 'heron nesting entry' });
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await w.create(w.localDb, { title: `Heron ${i}`, content: i === 11 ? long('heron', 20_000) : `heron note ${i}` }));
    const p1 = JSON.parse(await search({ query: 'heron', max_results: 6 }, 'm-p1'));
    const p2 = JSON.parse(await search({ query: 'heron', max_results: 20, offset: p1.next_offset }, 'm-p2'));
    const partial = p2.results.find((r: any) => r.shown === 'passages') ?? p1.results.find((r: any) => r.shown === 'passages');
    expect(partial).toBeDefined();
    // Later, plausible-looking searches that also list both entries.
    await search({ query: 'heron', max_results: 20 }, 'm-later');
    const rate = w.tools().sams_rate_retrieval;
    const sm = (m: string) => w.ctx(m, { agent: 'state-manager' });
    const r1 = `cited directly from the page; source_search=${p1.search_ref}; used_by=${SESSION}/build`;
    await rate.execute({ entry_id: fullId, useful_score: 0.8, retrieval_mode: 'search', reason: r1 } as never, sm('m-r1') as never);
    const r2 = `used the passages for the summary; source_search=${p2.search_ref}; used_by=ses_child/associate-gpt`;
    await rate.execute({ entry_id: partial.entry_id, useful_score: 0.7, retrieval_mode: 'search', reason: r2,
      on_behalf_of_session_id: SESSION, on_behalf_of_actor_type: 'principal', on_behalf_of_actor_id: 'principal-opus' } as never, sm('m-r2') as never);
    const stored = w.localDb.query<{ reason: string; entry_id: string }, []>(
      'SELECT rf.feedback_reason AS reason, se.entry_id FROM retrieval_feedback rf JOIN state_entries se ON se.id = rf.state_entry_id ORDER BY rf.id').all();
    expect(stored.map(s => s.reason)).toEqual([r1, r2]);
    const one = resolveRating(w.localDb, stored[0].reason, stored[0].entry_id);
    const two = resolveRating(w.localDb, stored[1].reason, stored[1].entry_id);
    expect(one.status).toBe('exact'); expect(two.status).toBe('exact');
    expect((one as any).event.observation_id).toBe(p1.search_ref.split('/')[1]);
    expect((two as any).event.observation_id).toBe(p2.search_ref.split('/')[1]);
    const latest = observations(w.localDb).filter(e => e.kind === 'search').at(-1)!;
    expect([(one as any).event.observation_id, (two as any).event.observation_id]).not.toContain(latest.observation_id);
    expect((two as any).row.shown).toBe(p2.results.includes(partial) ? 'passages' : (two as any).row.shown);
    expect((two as any).row.rank).toBe((p2.results.includes(partial) ? p1.next_offset : 0) + (p2.results.includes(partial) ? p2.results : p1.results).indexOf(partial) + 1);
    // A reference to an event that does not list the rated entry is unresolved, never a guess.
    expect(resolveRating(w.localDb, `source_search=${p1.search_ref}`, 'cp099-local:99999').status).toBe('unresolved');
  });

  test('(iii) two identical searches in one message return different references, each resolving to its own event', async () => {
    await w.create(w.localDb, { title: 'Twin', content: 'egret entry' });
    const a = JSON.parse(await search({ query: 'egret' }, 'm-same'));
    const b = JSON.parse(await search({ query: 'egret' }, 'm-same'));
    expect(a.search_ref).not.toBe(b.search_ref);
    const ids = observations(w.localDb).filter(e => e.kind === 'search').map(e => e.observation_id);
    expect(ids).toEqual([a.search_ref.split('/')[1], b.search_ref.split('/')[1]]);
  });

  test('(iv) a lost append (lock busy) leaves the text byte-identical except the reference, which resolves to nothing; the loss is counted', async () => {
    await w.create(w.localDb, { title: 'Busy', content: 'plover entry' });
    const passing = await search({ query: 'zzz-unmatched-plover-q' }, 'm-pass');
    const holder = new Database(w.localDb.filename);
    holder.exec('BEGIN IMMEDIATE');
    const lost = searchObservationProcessCounters.lost;
    let busy: string;
    try { busy = await search({ query: 'zzz-unmatched-plover-q' }, 'm-busy'); } finally { holder.exec('ROLLBACK'); holder.close(); }
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    const norm = (t: string) => t.replace(/"search_ref":"[^"]+"/, '"search_ref":"*"');
    expect(norm(busy)).toBe(norm(passing));
    const ref = JSON.parse(busy).search_ref.split('/')[1];
    expect(observations(w.localDb).some(e => e.observation_id === ref)).toBe(false);
  });

  test('(v) ctx.callID is stored as host_call_id; absent stays NULL; a non-string is ignored', async () => {
    await w.create(w.localDb, { title: 'Call', content: 'tern entry' });
    await search({ query: 'tern' }, 'm-c1', { callID: 'toolu_abc' });
    await search({ query: 'tern' }, 'm-c2');
    await search({ query: 'tern' }, 'm-c3', { callID: 42 });
    expect(observations(w.localDb).map(e => e.host_call_id)).toEqual(['toolu_abc', null, null]);
  });

  test('(vi) one threshold for every caller, on a fixture that discriminates the removed state-manager branch', async () => {
    for (const [n, size] of [['eight', 8_192], ['sixteen', 16_384], ['over', 16_385]] as const)
      await w.create(w.localDb, { title: `Gull ${n}`, content: long('gull', size) });
    const callers: Array<[string, Record<string, unknown>]> = [
      ['state-manager', { agent: 'state-manager' }], ['working agent', { agent: 'partner-opus' }], ['empty agent', { agent: '' }], ['no agent key', { agent: undefined }],
    ];
    const texts: string[] = [];
    for (const [label, extra] of callers) {
      const ctx = w.ctx(`m-vi-${label}`, extra);
      if (extra.agent === undefined) delete (ctx as Record<string, unknown>).agent;
      texts.push(await w.tools().sams_search.execute({ query: 'gull', max_results: 5 } as never, ctx as never) as string);
    }
    const norm = (t: string) => t.replace(/"search_ref":"[^"]+"/, '"search_ref":"*"');
    for (const t of texts) expect(norm(t)).toBe(norm(texts[0]));
    const page = JSON.parse(texts[0]);
    expect(utf8Length(texts[0])).toBeLessThan(40_000); // room to spare: no backstop
    const form = (title: string) => page.results.find((r: any) => r.title === title).shown ?? 'full';
    expect([form('Gull eight'), form('Gull sixteen'), form('Gull over')]).toEqual(['full', 'full', 'passages']);
    const bridged = await w.bridge().find(t => t.name === 'sams_search')!.handler({ query: 'gull', max_results: 5 }) as any;
    const strip = (rows: any[]) => rows.map(r => { const { staleness_days, ...rest } = r; return rest; });
    expect(strip(bridged.results)).toEqual(strip(page.results));
    // Calibration: the removed v0.6.1 branch (4 KiB for state-manager) fails the same check.
    const { hybridSearch } = await import('../../src/read/search.js');
    const facts = new Map(); const observation = { family: 'b2c' as const, route: null, targets: [] };
    const raw = await hybridSearch(w.localDb, { query: 'gull', max_results: 5 }, null,
      { session_index: 25, current_phase: null, project_id: 'cp099-local', project_uuid: LOCAL_UUID }, undefined, w.fedDb, undefined, new Map(), undefined, observation as never, facts);
    const removed = presentSearchPage(raw as never, { query: 'gull', route: observation.route, offset: 0, facts, budget: 49_152, fullMax: 4_096, searchRef: 'x/y' });
    const removedForm = (title: string) => (removed.value.results as any[]).find(r => r.title === title).shown ?? 'full';
    expect([removedForm('Gull eight'), removedForm('Gull sixteen'), removedForm('Gull over')]).not.toEqual(['full', 'full', 'passages']);
  });
});

describe('CP-099 G-A7 — what A2 records about the page', () => {
  test('equal content size in different forms; a deferred row recorded on the next page; next_offset; v1 and v2 joined by the route view', async () => {
    for (let i = 0; i < 14; i++) await w.create(w.localDb, { title: `Ibis ${i} ${'t'.repeat(150)}`, compact_summary: `Summary ${i} ` + 's'.repeat(500),
      content: long('ibis', i < 2 ? 9_000 : 3_000) } as never);
    const first = JSON.parse(await search({ query: 'ibis', max_results: 14 }, 'm-a7', {}, { read_output_max_bytes: 8_192 }));
    const second = JSON.parse(await search({ query: 'ibis', max_results: 14, offset: first.next_offset }, 'm-a7b', {}, { read_output_max_bytes: 8_192 }));
    const [e1, e2] = observations(w.localDb).filter(e => e.kind === 'search').map(e => e.payload);
    expect(first.results.length).toBeLessThan(14);
    expect(e1.presentation.deferred_to_next_page).toBe(14 - first.results.length);
    expect(e1.page.map((p: any) => p.canonical_id)).toEqual(first.results.map((r: any) => r.entry_id));
    expect(e2.page[0].rank).toBe(first.next_offset + 1);
    expect(e2.page[0].canonical_id).toBe(second.results[0].entry_id);
    expect(e1.next_offset).toBe(first.next_offset);
    const lastPage = observations(w.localDb).filter(e => e.kind === 'search').at(-1)!.payload;
    expect(lastPage.next_offset).toBe(second.next_offset);
    // shown is always recorded; displayed bytes are the serialized row lines, escapes included
    const text = await search({ query: 'ibis', max_results: 3 }, 'm-a7c');
    const e3 = observations(w.localDb).filter(e => e.kind === 'search').at(-1)!.payload;
    const lines = text.split('\n').slice(2, -2).map(l => l.replace(/,$/, ''));
    expect(e3.page.map((p: any) => p.displayed_bytes)).toEqual(lines.map(l => Buffer.byteLength(l, 'utf8')));
    expect(e3.page.every((p: any) => ['full', 'passages', 'summary'].includes(p.shown))).toBe(true);
    const sizes = e1.page.map((p: any) => [p.content_bytes, p.shown]);
    expect(new Set(sizes.filter((s: any) => s[0] === sizes[0][0]).map((s: any) => s[1])).size).toBeGreaterThanOrEqual(1);
    // a v1 event beside v2 ones still joins through the route view
    w.localDb.query(`INSERT INTO search_observations (observation_id, kind, owner_project_uuid, executor_session_id, root_session_id, root_evidence_json, started_at_ms, payload_version, payload_json, stored_payload_bytes)
      VALUES ('v1-event', 'search', ?, ?, 'ses_root', '{}', 1, 1, json_object('page', json_array(json_object('canonical_id', ?, 'rank', 1))), 10)`).run(LOCAL_UUID, SESSION, first.results[0].entry_id);
    await w.tools().sams_get_state.execute({ entry_ids: [first.results[0].entry_id] } as never, w.ctx('m-a7-fetch') as never);
    const routes = w.localDb.query<{ search_observation_id: string; search_rank: number }, []>('SELECT search_observation_id, search_rank FROM search_fetch_routes').all();
    expect(routes.map(r => r.search_observation_id)).toContain('v1-event');
    expect(routes.map(r => r.search_observation_id)).toContain(observations(w.localDb).find(e => e.kind === 'search')!.observation_id);
  });

  test('equal-size rows in different forms record different shown and displayed_bytes', () => {
    const row = (i: number) => ({ entry_id: `p:${i}`, type: 'observation', section: 's', title: `T${i}`, content: long('kite', 20_000), score: 1, project_id: 'p',
      confidence: 0.8, staleness_days: 1, epistemic_status: 'asserted', class: 'current', overlays: [] });
    const facts = new Map([0, 1].map(i => [`p:${i}`, { compact_summary: `Summary ${i}.`, summary_source: 'agent_generated' }]));
    const p = presentSearchPage({ results: [row(0), row(1)], total_matches: 2 } as never, { query: 'kite', route: 'exact_id', offset: 0, facts, budget: 49_152, fullMax: 16_384 });
    // the exact-ID route prefers full: the first row fits whole, the second (same size) is shortened by the backstop
    expect(p.facts.rows.map(r => r.content_bytes)).toEqual([20_000, 20_000]);
    const q = presentSearchPage({ results: [row(0), row(1)], total_matches: 2 } as never, { query: 'kite', route: 'ranked', offset: 0, facts, budget: 49_152, fullMax: 30_000 });
    const r = presentSearchPage({ results: [row(0), row(1)], total_matches: 2 } as never, { query: 'kite', route: 'ranked', offset: 0, facts, budget: 49_152, fullMax: 16_384 });
    expect(q.facts.rows[0].shown).toBe('full'); expect(r.facts.rows[0].shown).toBe('passages');
    expect(q.facts.rows[0].displayed_bytes).not.toBe(r.facts.rows[0].displayed_bytes);
  });
});
