/**
 * CP-stm-087 A2 (BD7) through the REAL native wrappers: one caller-home observation per accepted sams_search /
 * sams_get_state call, host-parent root evidence, fetch watermark and the derived route view, nonfatal loss,
 * backup counter, and sams_status's word-match-index and observation report. Also L2 (no +0.1 under b2c).
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:40-05:00
 * Edited by: Partner-Opus 2026-10-24T00:38-05:00 - CP-stm-099: search answers carry search_ref (stripped before comparison); a fetch over the output budget arrives in parts, so the 60 KB case records in_part begins/ends with visibility unknown; fault spies target the entry object and producedTextFacts.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { appendSearchObservation, recordFetchObservation, resolveRootSession, searchObservationProcessCounters } from '../../src/plugin/search-observations.js';
import { writeEntry } from '../../src/write/tools.js';
import type { SessionContext, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const UUID = 'c0870000-0000-4000-8000-0000000000a2';
const WRITER: SessionContext = {
  session_id: 'ses_cp087_obs', project_path: 'cp087-obs', session_index: 7, session_injected: true,
  agent_name: 'cp087-obs', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-16T18:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

async function world() {
  const dir = createIsolatedTestDir('cp087-obs');
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of [['project_id', 'cp087-obs'], ['project_uuid', UUID], ['project_name', 'cp087-obs'], ['entry_sequence', '0'],
    ['session_counter', '25'], ['backup_change_counter', '0']]) stmt.run(k, v);
  const ids: string[] = [];
  for (const content of ['alpha ledger settlement', 'beta ledger closing', 'gamma unrelated note']) {
    ids.push((await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', content } as WriteInput, null, WRITER)).entry_id);
  }
  // A host session database: root <- parent <- child (the executor).
  const host = new Database(':memory:');
  open.push(host);
  host.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)');
  host.exec("INSERT INTO session VALUES ('ses_root', NULL), ('ses_parent', 'ses_root'), ('ses_child', 'ses_parent'), ('ses_loop_a', 'ses_loop_b'), ('ses_loop_b', 'ses_loop_a')");
  const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
    projectPath: dir, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS });
  const ctx = (sessionID: string, messageID: string) => ({ sessionID, messageID, agent: 'partner-opus', directory: dir, worktree: dir,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {} });
  return { db, host, tools, ctx, ids };
}
type Obs = { event_seq: number; kind: string; observed_agent_id: string | null; observed_agent_role: string | null; root_session_id: string | null;
  root_evidence_json: string; executor_message_id: string | null; payload_json: string; stored_payload_bytes: number };
const events = (db: Database) => db.query<Obs, []>('SELECT * FROM search_observations ORDER BY event_seq').all();

describe('CP-087 A2 search/fetch observations', () => {
  test('one caller-home event per call, after the output; root from complete host ancestry; counters and backup counter move together', async () => {
    const { db, tools, ctx } = await world();
    const before = db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get()!.value;
    const text = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_child', 'msg_1') as never);
    const out = JSON.parse(text);
    expect(out.results.length).toBe(2);
    const [e] = events(db);
    expect(e).toMatchObject({ kind: 'search', observed_agent_id: 'partner-opus', observed_agent_role: null, root_session_id: 'ses_root', executor_message_id: 'msg_1' });
    expect(JSON.parse(e!.root_evidence_json)).toMatchObject({ status: 'root', hops: 2, chain: ['ses_child', 'ses_parent', 'ses_root'] });
    const payload = JSON.parse(e!.payload_json);
    expect(payload).toMatchObject({ family: 'b2c', route: 'ranked', surface: 'native', total_matches: out.total_matches,
      produced: { utf8_bytes: Buffer.byteLength(text, 'utf8') } });
    expect(payload.page.map((p: { canonical_id: string; rank: number }) => [p.canonical_id, p.rank])).toEqual(out.results.map((r: { entry_id: string }, i: number) => [r.entry_id, i + 1]));
    expect(payload.request).toEqual({ supplied_keys: ['query'], values: { query: 'ledger' } });
    expect(e!.stored_payload_bytes).toBe(Buffer.byteLength(e!.payload_json, 'utf8'));
    expect(db.query<{ events: number; searches: number; fetches: number; payload_bytes: number }, []>('SELECT events, searches, fetches, payload_bytes FROM search_observation_meta').get())
      .toEqual({ events: 1, searches: 1, fetches: 0, payload_bytes: e!.stored_payload_bytes });
    expect(Number(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get()!.value)).toBeGreaterThan(Number(before));
  });

  test('exact-ID, metadata and error routes are each one event; an error keeps its output and records only a code', async () => {
    const { db, tools, ctx, ids } = await world();
    await tools.sams_search.execute({ query: ids[0] } as never, ctx('ses_root', 'm1') as never);
    await tools.sams_search.execute({ type: 'observation' } as never, ctx('ses_root', 'm2') as never);
    const bad = await tools.sams_search.execute({ query: 'ledger', since: 'not a date' } as never, ctx('ses_root', 'm3') as never);
    expect(JSON.parse(bad).error).toBeDefined();
    const rows = events(db).map(e => JSON.parse(e.payload_json));
    expect(rows.map(r => r.route)).toEqual(['exact_id', 'metadata', null]);
    expect(rows[2].error_code).toBe('Error');
    expect(JSON.stringify(rows[2])).not.toContain(JSON.parse(bad).error); // the message stays out; the request it came from is recorded
  });

  test('fetch: requested order/duplicates/outcomes, watermark at fetch start, and the route view joins earlier listings in the same root', async () => {
    const { db, tools, ctx, ids } = await world();
    await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_child', 'm1') as never);
    await tools.sams_get_state.execute({ entry_ids: [ids[1], ids[1], 'cp087-obs:999'] } as never, ctx('ses_parent', 'm2') as never);
    const [, fetch] = events(db);
    const payload = JSON.parse(fetch!.payload_json);
    expect(fetch!.root_session_id).toBe('ses_root');
    expect(payload.watermark_event_seq).toBe(events(db)[0]!.event_seq);
    expect(payload.requested.map((r: { outcome: string }) => r.outcome)).toEqual(['returned', 'returned', 'error']);
    const routes = db.query<{ entry_id: string; search_rank: number }, []>('SELECT entry_id, search_rank FROM search_fetch_routes ORDER BY request_position').all();
    expect(routes.map(r => r.entry_id)).toEqual([ids[1], ids[1]]);
  });

  test('loss is nonfatal: the original output is returned unchanged and the process-local loss counter moves', async () => {
    const { db, tools, ctx } = await world();
    const reference = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'm1') as never);
    db.exec('DROP VIEW search_fetch_routes');
    db.exec('DROP TABLE search_observations');
    const lost = searchObservationProcessCounters.lost;
    const again = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'm2') as never);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    // CP-stm-099: each call returns its own search_ref (drawn before the page is built); a lost append leaves the
    // text otherwise unchanged and the reference unresolved.
    const strip = (s: string) => { const o = JSON.parse(s); expect(o.search_ref).toMatch(/^c0870000-0000-4000-8000-0000000000a2\/[0-9a-f-]{36}$/); delete o.search_ref; for (const r of o.results) delete r.staleness_days; return o; };
    expect(strip(again)).toEqual(strip(reference));
  });

  test('BD10: another writer holding the lock costs one zero-wait attempt: output unchanged, counted loss, caller timeout restored', async () => {
    const { db, tools, ctx } = await world();
    const reference = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'm1') as never);
    const timeout = () => Number(Object.values(db.query('PRAGMA busy_timeout').get() as Record<string, unknown>)[0]);
    db.exec('PRAGMA busy_timeout = 5000');
    const holder = new Database(db.filename);
    holder.exec('BEGIN IMMEDIATE');
    const lost = searchObservationProcessCounters.lost;
    const t0 = performance.now();
    let again: string;
    // A zero-result search: ordinary Mode-3 logging has nothing to credit, so only the observation append needs the lock.
    try { again = await tools.sams_search.execute({ query: 'zzzqqq unmatched' } as never, ctx('ses_root', 'm2') as never); }
    finally { holder.exec('ROLLBACK'); holder.close(); }
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(JSON.parse(again).results.length).toBe(0);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    expect(searchObservationProcessCounters.last_loss_code).toBe('SQLITE_BUSY');
    expect(timeout()).toBe(5000);
    expect(db.inTransaction).toBe(false);
    expect(events(db).length).toBe(1);
    expect(JSON.parse(reference).results.length).toBe(2);
  });

  test('root evidence: cycle, missing parent and unavailable host are unknown (null), never the last ancestor', () => {
    const host = new Database(':memory:');
    host.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)');
    host.exec("INSERT INTO session VALUES ('a', 'b'), ('b', 'a'), ('orphan', 'gone')");
    expect(resolveRootSession(host, 'a')).toMatchObject({ root: null, evidence: { status: 'cycle' } });
    expect(resolveRootSession(host, 'orphan')).toMatchObject({ root: null, evidence: { status: 'missing_parent' } });
    expect(resolveRootSession(null, 'a')).toMatchObject({ root: null, evidence: { status: 'host_unavailable' } });
    const deep = new Database(':memory:');
    deep.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)');
    const ins = deep.prepare('INSERT INTO session VALUES (?, ?)');
    for (let i = 0; i < 80; i++) ins.run(`s${i}`, i === 79 ? null : `s${i + 1}`);
    expect(resolveRootSession(deep, 's0')).toMatchObject({ root: null, evidence: { status: 'depth_exhausted', hops: 64 } });
    host.close(); deep.close();
  });

  test('the MCP bridge records the same facts with its own surface and NULL message/agent', async () => {
    const { db, host } = await world();
    const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: { ...WRITER, session_id: 'ses_child' }, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS });
    await bridge.find(t => t.name === 'sams_search')!.handler({ query: 'ledger' });
    const [e] = events(db);
    expect(e).toMatchObject({ kind: 'search', root_session_id: 'ses_root', executor_message_id: null, observed_agent_id: null });
    expect(JSON.parse(e!.payload_json).produced).toMatchObject({ native_truncation: null, serialization: 'json_stringify_of_handler_result' });
  });
});

// Gate (g) M1. CP-stm-087 §2 Part A2: "records, per ID, whether it was requested and whether it was returned; a
// truncated or partly failed fetch counts as \"unknown\"". Production design §3: "Truncated/partial/serialization
// failure is unknown, not non-use." Visibility is true only for a whole, untruncated fetch that returned every ID.
describe('CP-087 A2 fetch visibility follows the approved unknown rule (gate g M1)', () => {
  type Requested = { requested: string; canonical_id: string | null; outcome: string; returned_visible: unknown };
  const lastFetch = (db: Database) => JSON.parse(events(db).filter(e => e.kind === 'fetch').at(-1)!.payload_json) as
    { fetch_status: string; requested: Requested[]; error_code: string | null };
  const shape = (p: ReturnType<typeof lastFetch>) => ({ status: p.fetch_status, outcomes: p.requested.map(r => r.outcome),
    visible: p.requested.map(r => r.returned_visible) });

  test('every requested ID returned, output untruncated: each is visibly returned (true), duplicates kept in order', async () => {
    const { db, tools, ctx, ids } = await world();
    const text = await tools.sams_get_state.execute({ entry_ids: [ids[0], ids[1], ids[0]] } as never, ctx('ses_root', 'f1') as never);
    expect(JSON.parse(text).entries.every((e: Record<string, unknown>) => !('error' in e))).toBe(true);
    const p = lastFetch(db);
    expect(shape(p)).toEqual({ status: 'all_returned', outcomes: ['returned', 'returned', 'returned'], visible: [true, true, true] });
    expect(p.requested.map(r => r.canonical_id)).toEqual([ids[0], ids[1], ids[0]]);
  });

  test('partly failed fetch: outcomes stay per ID, and visibility is unknown for EVERY ID, including the returned one', async () => {
    const { db, tools, ctx, ids } = await world();
    const text = await tools.sams_get_state.execute({ entry_ids: [ids[0], 'cp087-obs:999'] } as never, ctx('ses_root', 'f2') as never);
    expect(JSON.parse(text).entries[1].error).toBeDefined();
    expect(shape(lastFetch(db))).toEqual({ status: 'partial', outcomes: ['returned', 'error'], visible: ['unknown', 'unknown'] });
  });

  test('total failure: every ID failed, or the call threw before any entry: unknown, never a return', async () => {
    const { db, tools, ctx } = await world();
    await tools.sams_get_state.execute({ entry_ids: ['cp087-obs:998', 'cp087-obs:999'] } as never, ctx('ses_root', 'f3') as never);
    expect(shape(lastFetch(db))).toEqual({ status: 'failed', outcomes: ['error', 'error'], visible: ['unknown', 'unknown'] });
    db.exec('ALTER TABLE state_entries RENAME TO cp087_hidden_entries');
    let text: string;
    try { text = await tools.sams_get_state.execute({ entry_ids: ['cp087-obs:1'] } as never, ctx('ses_root', 'f4') as never); }
    finally { db.exec('ALTER TABLE cp087_hidden_entries RENAME TO state_entries'); }
    expect(JSON.parse(text).error).toBeDefined();
    const thrown = lastFetch(db);
    expect(shape(thrown)).toEqual({ status: 'failed', outcomes: ['unknown'], visible: ['unknown'] });
    expect(thrown.error_code).not.toBeNull();
  });

  test('an entry delivered only in part (CP-stm-099 byte parts) is unknown even when every ID was returned', async () => {
    const { db, tools, ctx, ids } = await world();
    db.query('UPDATE state_entries SET content = ? WHERE entry_id = ?').run('x'.repeat(60 * 1024), ids[0]);
    const text = await tools.sams_get_state.execute({ entry_ids: [ids[0]] } as never, ctx('ses_root', 'f5') as never);
    // The 60 KiB entry no longer reaches the host whole-or-nothing: part 1 is within the budget and the entry begins there.
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(CONFIG_DEFAULTS.read_output_max_bytes);
    const head = JSON.parse(text.split('\n')[0]).output_part;
    expect(head.complete).toBe(false);
    expect(shape(lastFetch(db))).toEqual({ status: 'all_returned', outcomes: ['returned'], visible: ['unknown'] });
    expect((lastFetch(db) as unknown as { requested: Array<{ in_part: string }> }).requested.map(r => r.in_part)).toEqual(['begins']);
    const rest = await tools.sams_get_state.execute(head.continue_with as never, ctx('ses_root', 'f5b') as never);
    expect(JSON.parse(rest.split('\n')[0]).output_part.complete).toBe(true);
    expect((lastFetch(db) as unknown as { requested: Array<{ in_part: string; returned_visible: unknown }> }).requested)
      .toMatchObject([{ in_part: 'ends', returned_visible: 'unknown' }]);
  });

  test('an entry list that does not align with the request is not attributed positionally (incomplete: unknown)', async () => {
    const { db, ids } = await world();
    const site = { db, sessionDb: null, ownerProjectUuid: UUID, executorSessionId: 'ses_root', executorMessageId: 'f6', observedAgentId: 'a', surface: 'native' as const };
    recordFetchObservation(site, { args: { entry_ids: [ids[0], ids[1]] }, entries: [{ entry_id: ids[0] }], watermark: null,
      text: '{}', errorCode: null, startedAtMs: Date.now() });
    expect(shape(lastFetch(db))).toEqual({ status: 'incomplete', outcomes: ['unknown', 'unknown'], visible: ['unknown', 'unknown'] });
  });

  test('the MCP bridge has no host truncation fact: outcomes recorded, visibility unknown for a whole, partial or failed fetch', async () => {
    const { db, host, ids } = await world();
    const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: { ...WRITER, session_id: 'ses_child' }, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS });
    const getState = bridge.find(t => t.name === 'sams_get_state')!;
    await getState.handler({ entry_ids: [ids[0], ids[1]] });
    expect(shape(lastFetch(db))).toEqual({ status: 'all_returned', outcomes: ['returned', 'returned'], visible: ['unknown', 'unknown'] });
    await getState.handler({ entry_ids: [ids[0], 'cp087-obs:999'] });
    expect(shape(lastFetch(db))).toEqual({ status: 'partial', outcomes: ['returned', 'error'], visible: ['unknown', 'unknown'] });
  });
});

// Gate (g) delta M1-a / M1-b (fault injection, modelled on the auditor's reproductions). One JSON.stringify call that
// matches the target value throws once; JSON.stringify is restored in `finally`. Each test first runs the successful
// serializer as its control. Principle: A2 never changes a tool's outcome, and an error response establishes no return.
describe('CP-087 A2 under serialization faults (gate g delta M1-a, M1-b)', () => {
  type Requested = { outcome: string; returned_visible: unknown; canonical_id: string | null };
  const lastPayload = (db: Database, kind: string) => JSON.parse(events(db).filter(e => e.kind === kind).at(-1)!.payload_json);
  function faultOnce(match: (value: any) => boolean, message: string) {
    const original = JSON.stringify;
    const state = { injected: 0 };
    const spy = spyOn(JSON, 'stringify').mockImplementation(((value: any, replacer: any, space: any) => {
      if (state.injected === 0 && value && typeof value === 'object' && match(value)) { state.injected++; throw new TypeError(message); }
      return original(value, replacer, space);
    }) as typeof JSON.stringify);
    return { state, restore: () => spy.mockRestore() };
  }

  test('M1-a native fetch: serialization fails after getState succeeds -> error response; A2 records failed/unknown, never returned', async () => {
    const { db, tools, ctx, ids } = await world();
    const good = await tools.sams_get_state.execute({ entry_ids: [ids[0]] } as never, ctx('ses_root', 'serial-good') as never);
    expect(JSON.parse(good).entries[0].entry_id).toBe(ids[0]);
    expect(lastPayload(db, 'fetch')).toMatchObject({ fetch_status: 'all_returned', requested: [{ outcome: 'returned', returned_visible: true }] });
    // CP-stm-099: the lined layout serializes each entry on its own line, so the fault targets the entry object.
    const fault = faultOnce(v => v.entry_id === ids[0] && 'version' in v, 'gate-g serializer fault');
    let text: string;
    try { text = await tools.sams_get_state.execute({ entry_ids: [ids[0]] } as never, ctx('ses_root', 'serial-bad') as never); }
    finally { fault.restore(); }
    expect(fault.state.injected).toBe(1);
    expect(JSON.parse(text!).error).toBe('gate-g serializer fault'); // the tool's own outcome is unchanged
    const p = lastPayload(db, 'fetch');
    expect(p.error_code).toBe('TypeError');
    expect(p.fetch_status).toBe('failed');
    expect(p.requested.map((r: Requested) => [r.outcome, r.returned_visible])).toEqual([['unknown', 'unknown']]);
    expect(p.requested[0].canonical_id).toBe(ids[0]); // the attempted identity stays evidenced
  });

  test('M1-a native search: formatting fails after ranking -> error response; the computed page is undelivered, never a listing', async () => {
    const { db, tools, ctx, ids } = await world();
    await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 's-good') as never);
    expect(lastPayload(db, 'search').page.length).toBe(2);
    const fault = faultOnce(v => typeof v.entry_id === 'string' && 'class' in v, 'gate-g format fault');
    let text: string;
    try { text = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 's-bad') as never); }
    finally { fault.restore(); }
    expect(fault.state.injected).toBe(1);
    expect(JSON.parse(text!).error).toBe('gate-g format fault');
    const p = lastPayload(db, 'search');
    expect(p.error_code).toBe('TypeError');
    expect(p.page).toEqual([]);
    expect(p.undelivered_page.length).toBe(2);
    await tools.sams_get_state.execute({ entry_ids: [ids[0]] } as never, ctx('ses_root', 'f-after') as never);
    const joined = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM search_fetch_routes WHERE search_seq = (SELECT MAX(event_seq) FROM search_observations WHERE kind = 'search')").get()!.n;
    expect(joined).toBe(0);
  });

  test('M1-b bridge fetch: the observation-size serialization fails -> same handler result, no event, one counted loss with a code', async () => {
    const { db, host, ids } = await world();
    const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: { ...WRITER, session_id: 'ses_child' }, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS });
    const get = bridge.find(t => t.name === 'sams_get_state')!;
    const control = await get.handler({ entry_ids: [ids[0]] }) as { entries: any[] };
    expect(control.entries[0].entry_id).toBe(ids[0]);
    const count = events(db).length, lost = searchObservationProcessCounters.lost;
    const fault = faultOnce(v => Array.isArray(v.entries), 'gate-g bridge serializer fault');
    let result: unknown = null, error: unknown = null;
    try { result = await get.handler({ entry_ids: [ids[0]] }); } catch (e) { error = e; } finally { fault.restore(); }
    expect(fault.state.injected).toBe(1);
    expect(error).toBeNull();
    expect((result as { entries: any[] }).entries.map(e => e.entry_id)).toEqual(control.entries.map(e => e.entry_id));
    expect(events(db).length).toBe(count);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    expect(searchObservationProcessCounters.last_loss_code).toBe('prepare:TypeError');
  });

  test('M1-b bridge search: the observation-size serialization fails -> same handler result, no event, one counted loss with a code', async () => {
    const { db, host } = await world();
    const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: { ...WRITER, session_id: 'ses_child' }, sessionDb: host, resolvedConfig: CONFIG_DEFAULTS });
    const search = bridge.find(t => t.name === 'sams_search')!;
    const control = await search.handler({ query: 'ledger' }) as { results: any[] };
    expect(control.results.length).toBe(2);
    const count = events(db).length, lost = searchObservationProcessCounters.lost;
    const fault = faultOnce(v => Array.isArray(v.results) && 'total_matches' in v, 'gate-g bridge search fault');
    let result: unknown = null, error: unknown = null;
    try { result = await search.handler({ query: 'ledger' }); } catch (e) { error = e; } finally { fault.restore(); }
    expect(fault.state.injected).toBe(1);
    expect(error).toBeNull();
    expect((result as { results: any[] }).results.map(r => r.entry_id)).toEqual(control.results.map(r => r.entry_id));
    expect(events(db).length).toBe(count);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    expect(searchObservationProcessCounters.last_loss_code).toBe('prepare:TypeError');
  });

  test('native boundary: a fault while preparing the observation leaves the tool output unchanged and is a counted loss', async () => {
    const { db, tools, ctx } = await world();
    const control = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'b-good') as never);
    const count = events(db).length, lost = searchObservationProcessCounters.lost;
    const original = Buffer.byteLength;
    let injected = 0;
    // CP-stm-099 (§11): the presenter now measures the page with Buffer.byteLength before A2 runs, so the fault is
    // retargeted to the observation's own preparation (producedTextFacts), not the first global call.
    const spy = spyOn(Buffer, 'byteLength').mockImplementation(((...a: Parameters<typeof Buffer.byteLength>) => {
      if (injected === 0 && /producedTextFacts/.test(new Error().stack ?? '')) { injected++; throw new RangeError('gate-g prepare fault'); }
      return original(...a);
    }) as typeof Buffer.byteLength);
    let text: string;
    try { text = await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'b-bad') as never); }
    finally { spy.mockRestore(); }
    expect(injected).toBeGreaterThan(0);
    const strip = (s: string) => { const o = JSON.parse(s); delete o.search_ref; for (const r of o.results) delete r.staleness_days; return o; };
    expect(strip(text!)).toEqual(strip(control));
    expect(events(db).length).toBe(count);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    expect(searchObservationProcessCounters.last_loss_code).toBe('prepare:RangeError');
  });
});

describe('CP-087 BD10 conditions (Principal-Opus approval): timeout, caller transaction, visible loss', () => {
  const record = (db: Database | null) => appendSearchObservation(db as Database, null, { kind: 'search', ownerProjectUuid: UUID, executorSessionId: 'ses_root',
    executorMessageId: 'm', observedAgentId: 'a', startedAtMs: 1, producedAtMs: 2, payload: { probe: true } });
  const timeoutOf = (db: Database) => Number(Object.values(db.query('PRAGMA busy_timeout').get() as Record<string, unknown>)[0]);

  test("the caller connection's busy_timeout is unchanged after every outcome: success, busy, open transaction, thrown error", async () => {
    const { db } = await world();
    db.exec('PRAGMA busy_timeout = 4321');
    const outcomes: Record<string, [boolean, number, string | null]> = {};
    const lost0 = searchObservationProcessCounters.lost;
    outcomes.success = [record(db), timeoutOf(db), null];
    const holder = new Database(db.filename);
    holder.exec('BEGIN IMMEDIATE');
    try { outcomes.busy = [record(db), timeoutOf(db), searchObservationProcessCounters.last_loss_code]; }
    finally { holder.exec('ROLLBACK'); holder.close(); }
    db.exec('BEGIN');
    try { outcomes.open_transaction = [record(db), timeoutOf(db), searchObservationProcessCounters.last_loss_code]; }
    finally { db.exec('ROLLBACK'); }
    // A failure AFTER the lock was taken (the event table is gone): rolled back, timeout restored.
    db.exec('ALTER TABLE search_observations RENAME TO search_observations_away');
    outcomes.thrown_after_begin = [record(db), timeoutOf(db), searchObservationProcessCounters.last_loss_code];
    expect(db.inTransaction).toBe(false);
    db.exec('ALTER TABLE search_observations_away RENAME TO search_observations');
    // BEGIN itself throws a non-busy error: a read-only connection.
    const readonly = new Database(db.filename, { readonly: true });
    readonly.exec('PRAGMA busy_timeout = 777');
    outcomes.begin_throws = [record(readonly), timeoutOf(readonly), searchObservationProcessCounters.last_loss_code];
    readonly.close();
    expect(outcomes.success).toEqual([true, 4321, null]);
    expect(outcomes.busy).toEqual([false, 4321, 'SQLITE_BUSY']);
    expect(outcomes.open_transaction).toEqual([false, 4321, 'in_transaction']);
    expect(outcomes.thrown_after_begin[0]).toBe(false);
    expect(outcomes.thrown_after_begin[1]).toBe(4321);
    expect(outcomes.begin_throws[0]).toBe(false);
    expect(outcomes.begin_throws[1]).toBe(777);
    expect(searchObservationProcessCounters.lost).toBe(lost0 + 4);
    expect(events(db).length).toBe(1);
  });

  test("never inside a caller's open transaction: skipped as a counted loss; the caller's own uncommitted writes are untouched", async () => {
    const { db } = await world();
    db.exec('BEGIN');
    db.exec("UPDATE state_entries SET confidence = 0.11");
    const lost = searchObservationProcessCounters.lost;
    expect(record(db)).toBe(false);
    expect(searchObservationProcessCounters.lost).toBe(lost + 1);
    expect(searchObservationProcessCounters.last_loss_code).toBe('in_transaction');
    expect(db.inTransaction).toBe(true); // still the caller's transaction: not committed, not rolled back
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_entries WHERE confidence = 0.11').get()!.n).toBe(3);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_observations').get()!.n).toBe(0);
    db.exec('ROLLBACK');
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_entries WHERE confidence = 0.11').get()!.n).toBe(0);
  });

  test('sams_status shows the process-local loss counter and its last code, so contention losses are visible in the field', async () => {
    const { db, tools, ctx } = await world();
    const holder = new Database(db.filename);
    holder.exec('BEGIN IMMEDIATE');
    try { await tools.sams_search.execute({ query: 'zzzqqq unmatched' } as never, ctx('ses_root', 'm1') as never); }
    finally { holder.exec('ROLLBACK'); holder.close(); }
    const status = JSON.parse(await tools.sams_status.execute({} as never, ctx('ses_root', 'm2') as never)).projects[0].search;
    expect(status.this_process).toMatchObject({ lost: searchObservationProcessCounters.lost, last_loss_code: 'SQLITE_BUSY',
      appended: searchObservationProcessCounters.appended });
    expect(status.this_process.lost).toBeGreaterThan(0);
  });
});

describe('CP-087 L2 and status', () => {
  test('a retrieval changes neither access count/time nor storage_strength (CP-087 L2, then CP-stm-090 A-W1)', async () => {
    const { db, tools, ctx, ids } = await world();
    const before = db.query<{ s: number; c: number }, [string]>('SELECT storage_strength AS s, access_count AS c FROM state_entries WHERE entry_id = ?').get(ids[0]!)!;
    await tools.sams_get_state.execute({ entry_ids: [ids[0]] } as never, ctx('ses_root', 'm1') as never);
    const after = db.query<{ s: number; c: number }, [string]>('SELECT storage_strength AS s, access_count AS c FROM state_entries WHERE entry_id = ?').get(ids[0]!)!;
    expect(after).toEqual({ s: before.s, c: before.c });
  });

  test('sams_status reports ready, then degraded with pending rows, and the observation counts against the 1 GB review point', async () => {
    const { db, tools, ctx } = await world();
    await tools.sams_search.execute({ query: 'ledger' } as never, ctx('ses_root', 'm1') as never);
    const ready = JSON.parse(await tools.sams_status.execute({} as never, ctx('ses_root', 'm2') as never)).projects[0].search;
    expect(ready).toMatchObject({ ranking_family: 'b2c', word_match_index: { mode: 'ready', pending_rows: 0 },
      observations: { events: 1, searches: 1, fetches: 0, review_bytes: 1024 ** 3, review_reached: false } });
    expect(ready.this_process).toMatchObject({ appended: expect.any(Number) });
    // CP-stm-120 M2: this process's OWL corpora (none retained by a B2c call), with the retention budgets
    expect(ready.this_process.owl_corpus).toMatchObject({ budgets: { project_mib: 96, total_mib: 256 },
      evictions: { over_project_budget: expect.any(Number), over_total_budget: expect.any(Number), remote_idle: expect.any(Number) } });
    db.exec("UPDATE state_entries SET content = content || ' edited'");
    const degraded = JSON.parse(await tools.sams_status.execute({} as never, ctx('ses_root', 'm3') as never)).projects[0].search;
    expect(degraded.word_match_index).toMatchObject({ mode: 'degraded', pending_rows: 3 });
    expect(degraded.word_match_index.backlog_warning).toBeUndefined();
    db.exec('DROP TRIGGER search_cov_mark_insert');
    const broken = JSON.parse(await tools.sams_status.execute({} as never, ctx('ses_root', 'm4') as never)).projects[0];
    expect(broken.search.word_match_index).toEqual({ mode: 'needs-build', reason: 'hook search_cov_mark_insert missing' });
    expect(broken.anomalies.some((a: string) => a.includes('needs reinstall'))).toBe(true);
  });
});
