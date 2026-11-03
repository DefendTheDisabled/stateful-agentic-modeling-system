/**
 * CP-stm-081 K1 + K3 — the replacement pointer (`superseded_by`) is best-effort, and a metadata-only search
 * reads each row's id with the page.
 *
 * Author: Assistant-Sonnet (ses_ed0ce571effekaCt7I8H6rUfpH) 2026-10-13T04:28-05:00 — coauthored for Partner-GPT
 * (ses_ed1ff25e2ffegFPSB7Vpu38kI3), who directs the implementation for Principal-Opus (ses_ed2300fb8ffemtPE4o05VTgpCs).
 * Independent audit of these tests belongs to Principal.
 *
 * K1. `resultLifecycle` (src/read/search.ts) adds `superseded_by` by walking the entry's replacements. When that
 * walk throws for ONE row, only that row's `superseded_by` is omitted: the row, its `epistemic_status`, its
 * `invalid_at`, every other row, the delivery map and the credit are untouched. Before the change one throwing
 * walk lost the whole page (local: the call failed; a remote project: every row of that project vanished, because
 * the remote keyword search's own catch returns an empty page).
 *
 * K3. The metadata-only search selects `se.id` with the page and passes it on, so no per-row `SELECT id ...`
 * reselect runs; the id is never added to the result row.
 *
 * Forcing a real failure without a module mock.
 *   - Local: an interposition on the test's OWN local Database object (`query` and `prepare`, both, because
 *     bun:sqlite routes `query()` through `prepare()` and caches what `query()` returns) that wraps only the two
 *     statements of interest and throws from the replacement walk's first forward lookup for ONE row id. It is
 *     disarmed by a flag and both spies are restored in a `finally`; statements it wrapped stay in Bun's cache
 *     but pass straight through once disarmed. Controls: unarmed it fires nothing; armed for a row that is not on
 *     the page it fires nothing; armed for the target it fires exactly once; a direct call of the exact reselect
 *     statement is counted through both entry points.
 *   - Remote: the remote database is reopened by the search itself, so the test-owned remote file is changed
 *     instead: its `state_lineage` table is dropped. The replacement walk ends by reading that table for the tip
 *     (every walk that finds a replacement does), so every invalidated remote row's walk throws a real SQLite
 *     "no such table" error; the page is built so that exactly one row is invalidated. A fresh read-only handle
 *     proves the walk throws, and the control call before the drop proves the pointer was there.
 * Histories are produced by the ordinary writers (`writeEntry`, `supersedeEntry`); nothing is written by hand.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/read/cp081-lifecycle-fault.test.ts
 * Raw `bun test` fails closed.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { REPLACEMENT_CHILDREN_SQL } from '../../src/core/replacement.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import { pageMemoReset } from '../../src/read/search-page-memo.js';
import { findLatestSearchSuccessor } from '../../src/read/search-successor.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
import type { SearchInput, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── Identities, terms, fixtures ─────────────────────────────

const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000e401';
const LOCAL_ID = 'cp081-lf-local';
const LOCAL_NAME = 'cp081-lf-local-name';
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000e402';
const REMOTE_NAME = 'cp081-lf-remote';
const TERM = 'lanthorn';
const SESSION = 'ses_cp081_lf_tool';

type Row = Record<string, unknown>;

const WRITER: SessionContext = {
  session_id: 'ses_cp081_lf_fixture', project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-13T04:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

function seedMeta(db: Database, uuid: string, id: string, name: string, seqBase: number): void {
  const rows: Array<[string, string]> = [
    ['project_id', id], ['project_uuid', uuid], ['project_name', name], ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'], ['embedding_dimensions', '768'],
    ['entry_sequence', String(seqBase)], ['session_counter', '25'], ['primary_session_counter', '0'],
    ['migration_status', 'adopted'], ['hook_enabled', 'true'], ['backup_change_counter', '0'], ['backup_count', '0'],
  ];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of rows) stmt.run(key, value);
}

function openProjectDb(dir: string): Database {
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  return db;
}

async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, {
    type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input,
  } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}

async function supersede(db: Database, entryId: string, newContent: string, title: string): Promise<string> {
  const out = await supersedeEntry(
    db, { entry_id: entryId, new_content: newContent, title, reason: 'cp081 fixture supersession' } as SupersedeInput, null, WRITER,
  );
  return out.new_entry_id;
}

function rowId(db: Database, entryId: string): number {
  const row = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId);
  if (!row) throw new Error(`fixture: no row ${entryId}`);
  return row.id;
}

interface World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  remoteDir: string;
  localDb: Database;
  remoteDb: Database;
  fedDb: Database;
  sessions: SessionManager;
  /** local: two invalidated entries (each replaced by its tip) and one active entry, all in section 'glass' */
  x: { old: string; tip: string };
  y: { old: string; tip: string };
  z: string;
  /** remote: exactly one invalidated entry (replaced by its tip) and two active entries */
  r: { old: string; tip: string; a: string; b: string };
}

async function buildWorld(): Promise<World> {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };
  const localDir = dir('cp081-lf-local-');
  const localDb = createTestDb().db;
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_NAME, 100);
  for (let i = 0; i < 4; i += 1) {
    await create(localDb, { title: `Noise ${i}`, section: 'noise', tags: ['noise'], content: `Unrelated harbor note number ${i} about gulls and nets` });
  }
  const glass = { section: 'glass', tags: ['glass'], confidence: 0.9 };
  const xOld = await create(localDb, { ...glass, title: 'Lantern X old', content: `${TERM} x original statement` });
  const xTip = await supersede(localDb, xOld, `${TERM} x replacement statement`, 'Lantern X tip');
  const yOld = await create(localDb, { ...glass, title: 'Lantern Y old', content: `${TERM} y original statement` });
  const yTip = await supersede(localDb, yOld, `${TERM} y replacement statement`, 'Lantern Y tip');
  const z = await create(localDb, { ...glass, title: 'Lantern Z standing', content: `${TERM} z standing note` });

  const remoteDir = dir('cp081-lf-remote-');
  const remoteDb = openProjectDb(remoteDir);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  for (let i = 0; i < 4; i += 1) {
    await create(remoteDb, { title: `Remote noise ${i}`, section: 'noise', tags: ['noise'], content: `Unrelated remote harbor note number ${i} about tides` });
  }
  const rOld = await create(remoteDb, { ...glass, title: 'Remote lantern old', content: `${TERM} remote original statement` });
  const rTip = await supersede(remoteDb, rOld, `${TERM} remote replacement statement`, 'Remote lantern tip');
  const rA = await create(remoteDb, { ...glass, title: 'Remote lantern A', content: `${TERM} remote note alpha` });
  const rB = await create(remoteDb, { ...glass, title: 'Remote lantern B', content: `${TERM} remote note beta` });

  const fedDb = openFederation(dir('cp081-lf-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_NAME);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);

  const sessions = new SessionManager();
  sessions.getOrCreateSession(localDb, SESSION, localDir, 'build');
  return { dirs, dbs, localDir, remoteDir, localDb, remoteDb, fedDb, sessions, x: { old: xOld, tip: xTip }, y: { old: yOld, tip: yTip }, z, r: { old: rOld, tip: rTip, a: rA, b: rB } };
}

function disposeWorld(w: World): void {
  for (const db of w.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or already closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  Bun.gc(true);
  Bun.sleepSync(50);
  for (const d of w.dirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ }
  }
}

// ─── The interposition ───────────────────────────────────────

/** Both the legacy forward lookup and the page memo's children read, plus the lifecycle id reselect. */
const FORWARD_SQL = /^\s*SELECT DISTINCT id FROM state_entries WHERE supersedes_id = \?\s*$/;
const RESELECT_SQL = /^\s*SELECT id FROM state_entries WHERE entry_id = \?\s*$/;

interface Interposition {
  stats: { fired: number; forwardCalls: number; reselects: number };
  restore(): void;
}

/**
 * Wraps, on the test's own Database object, the forward/reselect statements above and nothing else. The wrapped statement
 * counts its executions; the forward lookup throws when its argument is `faultRowId`. `restore()` disarms the
 * counters and the throw (a statement wrapped while armed may stay in Bun's query cache) and removes both spies.
 */
function interpose(db: Database, faultRowId: number | null): Interposition {
  const stats = { fired: 0, forwardCalls: 0, reselects: 0 };
  let active = true;
  const wrapped = new WeakSet<object>();
  const wrap = (statement: object, sql: string): object => {
    if (wrapped.has(statement)) return statement;
    const forward = FORWARD_SQL.test(sql) || sql === REPLACEMENT_CHILDREN_SQL;
    const reselect = RESELECT_SQL.test(sql);
    if (!forward && !reselect) return statement;
    const proxy = new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target) as unknown;
        if (typeof member !== 'function') return member;
        const method = member as (...args: unknown[]) => unknown;
        if (property !== 'all' && property !== 'get') return method.bind(target);
        return (...args: unknown[]) => {
          if (active) {
            if (reselect) stats.reselects += 1;
            if (forward) {
              stats.forwardCalls += 1;
              if (faultRowId !== null && args[0] === faultRowId) { stats.fired += 1; throw new Error('cp081 forced pointer failure'); }
            }
          }
          return method.apply(target, args);
        };
      },
    });
    wrapped.add(proxy);
    return proxy;
  };
  const originalQuery = db.query.bind(db) as unknown as (sql: string) => object;
  const originalPrepare = db.prepare.bind(db) as unknown as (sql: string, ...rest: unknown[]) => object;
  const querySpy = spyOn(db, 'query').mockImplementation(((sql: string) => wrap(originalQuery(sql), sql)) as never);
  const prepareSpy = spyOn(db, 'prepare').mockImplementation(((sql: string, ...rest: unknown[]) => wrap(originalPrepare(sql, ...rest), sql)) as never);
  return { stats, restore() { active = false; querySpy.mockRestore(); prepareSpy.mockRestore(); } };
}

/** Cold-miss SQL probes: reset verified page facts so a prior control cannot hide the armed read; keep F1 enabled. */
async function withInterposition<T>(db: Database, faultRowId: number | null, fn: (i: Interposition) => Promise<T> | T): Promise<T> {
  pageMemoReset();
  const i = interpose(db, faultRowId);
  try { return await fn(i); } finally { i.restore(); }
}

// ─── Search harness ──────────────────────────────────────────

function contextOf(w: World) {
  const sessionIndex = w.sessions.getOrCreateSession(w.localDb, SESSION, w.localDir, 'build').context.session_index;
  return { session_index: sessionIndex, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID };
}

async function search(w: World, input: Partial<SearchInput>): Promise<{ rows: Row[]; byId: Map<string, Row>; total: number }> {
  const out = await hybridSearch(w.localDb, input as SearchInput, null, contextOf(w), undefined, w.fedDb, CONFIG_DEFAULTS, new Map());
  const rows = out.results as unknown as Row[];
  return { rows, byId: new Map(rows.map(r => [r.entry_id as string, r])), total: out.total_matches };
}

const METADATA = { section: 'glass', include_archived: true } as const;
const QUERY = { query: TERM, include_archived: true } as const;

function ids(w: World): string[] {
  return [w.x.old, w.x.tip, w.y.old, w.y.tip, w.z];
}

function expectPointers(byId: Map<string, Row>, w: World, expected: { x: boolean; y: boolean }): void {
  const x = byId.get(w.x.old)!;
  const y = byId.get(w.y.old)!;
  expect(x.invalid_at).toEqual(expect.any(String));
  expect(y.invalid_at).toEqual(expect.any(String));
  expect(x.epistemic_status).toBe('superseded');
  expect(y.epistemic_status).toBe('superseded');
  if (expected.x) expect(x.superseded_by).toBe(w.x.tip); else expect('superseded_by' in x).toBe(false);
  if (expected.y) expect(y.superseded_by).toBe(w.y.tip); else expect('superseded_by' in y).toBe(false);
  // active rows carry neither field
  for (const active of [w.x.tip, w.y.tip, w.z]) {
    const row = byId.get(active)!;
    expect('invalid_at' in row).toBe(false);
    expect('superseded_by' in row).toBe(false);
    expect(row.epistemic_status).toBeDefined();
  }
}

// ═════════════════════════════════════════════════════════════
// K1
// ═════════════════════════════════════════════════════════════

describe('CP081 K1 — a failing replacement-pointer lookup costs that row\'s superseded_by and nothing else', () => {
  let w: World;
  beforeEach(async () => { w = await buildWorld(); });
  afterEach(() => disposeWorld(w));

  test('control: unarmed, and armed for a row that is not on the page, both routes give every invalidated row its pointer and nothing fires', async () => {
    for (const input of [METADATA, QUERY]) {
      const plain = await withInterposition(w.localDb, null, async i => ({ page: await search(w, input), stats: { ...i.stats } }));
      expect(plain.page.byId.size).toBe(5);
      expectPointers(plain.page.byId, w, { x: true, y: true });
      expect(plain.stats.fired).toBe(0);
      // the instrument sees the walks: x walks old -> tip (2 forward lookups), y likewise
      expect(plain.stats.forwardCalls).toBeGreaterThanOrEqual(4);

      const elsewhere = await withInterposition(w.localDb, 987654321, async i => ({ page: await search(w, input), stats: { ...i.stats } }));
      expectPointers(elsewhere.page.byId, w, { x: true, y: true });
      expect(elsewhere.stats.fired).toBe(0);
      expect(elsewhere.stats.forwardCalls).toBeGreaterThanOrEqual(4);
    }
  });

  test('metadata route: a failure for one row removes only that row\'s superseded_by; the page, the other pointer, the statuses and the counts are those of the control', async () => {
    const control = await search(w, METADATA);
    expectPointers(control.byId, w, { x: true, y: true });

    const faulted = await withInterposition(w.localDb, rowId(w.localDb, w.x.old), async i => ({ page: await search(w, METADATA), stats: { ...i.stats } }));
    expect(faulted.stats.fired).toBe(1); // the failure really happened, and was absorbed
    expect(new Set(faulted.page.rows.map(r => r.entry_id))).toEqual(new Set(ids(w)));
    expect(faulted.page.total).toBe(control.total);
    expectPointers(faulted.page.byId, w, { x: false, y: true });
    // every other field of every row is exactly the control's
    for (const [id, row] of faulted.page.byId) {
      const { superseded_by: _gone, ...rest } = row;
      const { superseded_by: _was, ...controlRest } = control.byId.get(id)!;
      expect({ id, rest }).toEqual({ id, rest: controlRest });
    }
  });

  test('query route with include_archived: the same, for the row the failure targets', async () => {
    const control = await search(w, QUERY);
    expect(control.byId.size).toBe(5);
    expectPointers(control.byId, w, { x: true, y: true });

    const faulted = await withInterposition(w.localDb, rowId(w.localDb, w.y.old), async i => ({ page: await search(w, QUERY), stats: { ...i.stats } }));
    expect(faulted.stats.fired).toBe(1);
    expect(new Set(faulted.page.rows.map(r => r.entry_id))).toEqual(new Set(ids(w)));
    expect(faulted.page.total).toBe(control.total);
    expectPointers(faulted.page.byId, w, { x: true, y: false });
    // the ranking and every score are those of the control: the failure touched no ranking input
    expect(faulted.page.rows.map(r => r.entry_id)).toEqual(control.rows.map(r => r.entry_id));
    expect(faulted.page.rows.map(r => r.score)).toEqual(control.rows.map(r => r.score));
  });

  test('through the native tool: the faulted page is delivered whole and exactly the returned rows are credited, as in the control call', async () => {
    const tools = createOpenCodeTools({
      db: w.localDb, readDb: w.localDb, embeddingProvider: null, sessionManager: w.sessions,
      federationDb: w.fedDb, projectPath: w.localDir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    });
    const call = async (messageID: string): Promise<{ rows: Row[]; byId: Map<string, Row> }> => {
      const ctx = { sessionID: SESSION, messageID, agent: 'build', directory: w.localDir, worktree: w.localDir, abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
      const parsed = JSON.parse(await tools.sams_search.execute({ ...METADATA } as never, ctx as never)) as { results: Row[]; error?: string };
      expect(parsed.error).toBeUndefined();
      return { rows: parsed.results, byId: new Map(parsed.results.map(r => [r.entry_id as string, r])) };
    };
    const carrierRows = (messageID: string): string[] => w.localDb.query<{ entry_id: string }, [string]>(`
      SELECT se.entry_id FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
      WHERE il.carrier_message_id = ? ORDER BY se.entry_id`).all(messageID).map(r => r.entry_id);

    const control = await call('msg_lf_control');
    expectPointers(control.byId, w, { x: true, y: true });
    expect(carrierRows('msg_lf_control')).toEqual([...ids(w)].sort());

    const before = new Map(ids(w).map(id => [id, w.localDb.query<{ access_count: number }, [string]>('SELECT access_count FROM state_entries WHERE entry_id = ?').get(id)!.access_count]));
    const faulted = await withInterposition(w.localDb, rowId(w.localDb, w.x.old), async i => {
      const result = await call('msg_lf_faulted');
      expect(i.stats.fired).toBe(1);
      return result;
    });
    expect(new Set(faulted.rows.map(r => r.entry_id))).toEqual(new Set(ids(w)));
    expectPointers(faulted.byId, w, { x: false, y: true });
    // each returned row has exactly one new carrier record for the faulted call; no access is counted (CP-stm-090 A-W1)
    expect(carrierRows('msg_lf_faulted')).toEqual([...ids(w)].sort());
    for (const id of ids(w)) {
      const now = w.localDb.query<{ access_count: number }, [string]>('SELECT access_count FROM state_entries WHERE entry_id = ?').get(id)!.access_count;
      expect({ id, access_count: now }).toEqual({ id, access_count: before.get(id)! });
    }
  });

  test('remote: a failing lookup in the remote database costs only that row\'s pointer; every remote row is still delivered and credited', async () => {
    const tools = createOpenCodeTools({
      db: w.localDb, readDb: w.localDb, embeddingProvider: null, sessionManager: w.sessions,
      federationDb: w.fedDb, projectPath: w.localDir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    });
    const call = async (messageID: string): Promise<Row[]> => {
      const ctx = { sessionID: SESSION, messageID, agent: 'build', directory: w.localDir, worktree: w.localDir, abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
      const parsed = JSON.parse(await tools.sams_search.execute({ query: TERM, cross_project: true, include_archived: true } as never, ctx as never)) as { results: Row[]; error?: string };
      expect(parsed.error).toBeUndefined();
      return parsed.results;
    };
    const remoteOf = (rows: Row[]): Map<string, Row> => new Map(rows.filter(r => r.project_id === REMOTE_UUID).map(r => [r.entry_id as string, r]));
    const remoteEntries = [w.r.old, w.r.tip, w.r.a, w.r.b];
    const credit = (id: string): number => w.remoteDb.query<{ n: number }, [string]>(`
      SELECT COUNT(*) AS n FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id WHERE se.entry_id = ?`).get(id)!.n;

    // positive control: before the drop the pointer is there
    const control = remoteOf(await call('msg_lf_remote_control'));
    expect(new Set(control.keys())).toEqual(new Set(remoteEntries));
    expect(control.get(w.r.old)!.invalid_at).toEqual(expect.any(String));
    expect(control.get(w.r.old)!.superseded_by).toBe(w.r.tip);

    // the fault: the remote file loses the table the walk ends by reading
    w.remoteDb.exec('DROP TABLE state_lineage');
    const remotePath = join(w.remoteDir, '.state', 'sams.db');
    const probe = new Database(remotePath, { readonly: true });
    try {
      // the failure is a real exception in the replacement walk, not a graceful null
      expect(() => findLatestSearchSuccessor(probe, rowId(probe, w.r.old))).toThrow(/state_lineage/);
    } finally { probe.close(); }

    const creditBefore = new Map(remoteEntries.map(id => [id, credit(id)]));
    const faulted = remoteOf(await call('msg_lf_remote_faulted'));
    expect(new Set(faulted.keys())).toEqual(new Set(remoteEntries)); // before the change this was empty
    const gone = faulted.get(w.r.old)!;
    expect(gone.invalid_at).toBe(control.get(w.r.old)!.invalid_at);
    expect(gone.epistemic_status).toBe('superseded');
    expect('superseded_by' in gone).toBe(false);
    for (const id of [w.r.tip, w.r.a, w.r.b]) {
      expect('superseded_by' in faulted.get(id)!).toBe(false);
      expect('invalid_at' in faulted.get(id)!).toBe(false);
    }
    // every other field of every remote row is the control's
    for (const id of remoteEntries) {
      const { superseded_by: _a, ...rest } = faulted.get(id)!;
      const { superseded_by: _b, score: _s1, ...controlRest } = control.get(id)!;
      const { score: _s2, ...restNoScore } = rest;
      expect({ id, row: restNoScore }).toEqual({ id, row: controlRest });
    }
    // each returned remote row was credited once more in its own database, exactly as in the control call
    for (const id of remoteEntries) expect({ id, credited: credit(id) }).toEqual({ id, credited: creditBefore.get(id)! + 1 });
  });

  test('remote, metadata-only route (no query): the same — the remote page is delivered and only the invalidated row\'s pointer is missing', async () => {
    const input = { section: 'glass', include_archived: true, cross_project: true };
    const remotePage = async (): Promise<Map<string, Row>> => {
      const out = await hybridSearch(w.localDb, input as SearchInput, null, contextOf(w), undefined, w.fedDb, CONFIG_DEFAULTS, new Map());
      return new Map((out.results as unknown as Row[]).filter(r => r.project_id === REMOTE_UUID).map(r => [r.entry_id as string, r]));
    };
    const remoteEntries = [w.r.old, w.r.tip, w.r.a, w.r.b];

    const control = await remotePage();
    expect(new Set(control.keys())).toEqual(new Set(remoteEntries));
    expect(control.get(w.r.old)!.superseded_by).toBe(w.r.tip);

    w.remoteDb.exec('DROP TABLE state_lineage');
    const faulted = await remotePage();
    expect(new Set(faulted.keys())).toEqual(new Set(remoteEntries)); // before the change the whole remote project dropped out
    const gone = faulted.get(w.r.old)!;
    expect(gone.invalid_at).toBe(control.get(w.r.old)!.invalid_at);
    expect(gone.epistemic_status).toBe('superseded');
    expect('superseded_by' in gone).toBe(false);
    for (const id of remoteEntries) {
      const { superseded_by: _a, ...rest } = faulted.get(id)!;
      const { superseded_by: _b, ...controlRest } = control.get(id)!;
      expect({ id, row: rest }).toEqual({ id, row: controlRest });
    }
  });
});

// ═════════════════════════════════════════════════════════════
// K3
// ═════════════════════════════════════════════════════════════

describe('CP081 K3 — the metadata-only search reads each row\'s id with the page; the id is not a result field', () => {
  let w: World;
  beforeEach(async () => { w = await buildWorld(); });
  afterEach(() => disposeWorld(w));

  test('the instrument counts the reselect statement through both entry points, and counts nothing it was not asked about', async () => {
    const oldId = rowId(w.localDb, w.x.old), tipId = rowId(w.localDb, w.x.tip);
    await withInterposition(w.localDb, null, i => {
      expect(i.stats.reselects).toBe(0);
      w.localDb.query('SELECT id FROM state_entries WHERE entry_id = ?').get(w.z);
      expect(i.stats.reselects).toBe(1);
      w.localDb.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get(w.z);
      expect(i.stats.reselects).toBe(2);
      // a different statement, even over the same table, is not the reselect
      w.localDb.query('SELECT id, entry_id FROM state_entries WHERE entry_id = ?').get(w.z);
      expect(i.stats.reselects).toBe(2);
      expect(i.stats.forwardCalls).toBe(0);
      // Both production forward reads are observed through both entry points and return the actual successor.
      for (const sql of ['SELECT DISTINCT id FROM state_entries WHERE supersedes_id = ?', REPLACEMENT_CHILDREN_SQL]) {
        expect(w.localDb.query<{ id: number }, [number]>(sql).all(oldId).map(row => row.id)).toEqual([tipId]);
        expect(w.localDb.prepare<{ id: number }, [number]>(sql).all(oldId).map(row => row.id)).toEqual([tipId]);
      }
      expect(i.stats.forwardCalls).toBe(4);
      // Confusable: same relation and parameter, but neither statement the instrument targets.
      expect(w.localDb.query<{ id: number }, [number]>('SELECT id, entry_id FROM state_entries WHERE supersedes_id = ?')
        .all(oldId).map(row => row.id)).toEqual([tipId]);
      expect(i.stats.forwardCalls).toBe(4);
      expect(i.stats.reselects).toBe(2);
    });
  });

  test('a metadata-only search over invalidated rows runs no id reselect and returns the same pointers; the query route (which always had the id) is the same', async () => {
    for (const input of [METADATA, QUERY]) {
      const run = await withInterposition(w.localDb, null, async i => ({ page: await search(w, input), stats: { ...i.stats } }));
      expect(run.page.byId.size).toBe(5);
      expectPointers(run.page.byId, w, { x: true, y: true });
      expect(run.stats.forwardCalls).toBeGreaterThanOrEqual(4); // the pointers were really walked
      expect(run.stats.reselects).toBe(0);
    }
  });

  test('the metadata result rows have exactly their wire fields: epistemic_status for every row, invalid_at and superseded_by only where they apply, and no id', async () => {
    const page = await search(w, METADATA);
    // CP-stm-087 A1 adds class/overlays (always the last two keys) to every result row.
    const base = ['class', 'confidence', 'content', 'entry_id', 'epistemic_status', 'overlays', 'project_id', 'section', 'staleness_days', 'title', 'type'];
    for (const [id, row] of page.byId) {
      expect(Object.keys(row).slice(-2)).toEqual(['class', 'overlays']);
      const expected = id === w.x.old || id === w.y.old ? [...base, 'invalid_at', 'superseded_by'] : base;
      expect({ id, keys: Object.keys(row).sort() }).toEqual({ id, keys: expected.sort() });
    }
  });
});
