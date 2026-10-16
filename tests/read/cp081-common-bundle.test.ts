/**
 * CP-stm-081 Phase 4a — C6 completion for the common bundle (R0, defaults): the C2 fall-through when a remote
 * project cannot be opened at the lookup, the C4 contract at the default K_FTS, and C4's merged output and
 * credit through the real native wrapper.
 *
 * Author: Assistant-Sonnet 2026-10-12T17:44-05:00 — coauthored for Partner-GPT (ses_ed1ff25e2ffegFPSB7Vpu38kI3), who directs
 * the implementation for Principal-Opus (ses_ed2300fb8ffemtPE4o05VTgpCs). Written against CP-stm-081 v0.4.2
 * (§3 C2 "Routing", C4, C6). Independent audit of these tests belongs to Principal.
 *
 * What this file adds, and what it deliberately does not repeat. Every other C2 and C5 case in C6 already has
 * a test in tests/read/cp081-address-results.test.ts (hybridSearch layer) and tests/plugin/cp081-retrieval.test.ts
 * (the native tool and the MCP bridge: carrier rows, plain NULL-revision rows, credit). Those are reused as
 * they are; the exact inventory is in Artifacts_Agents/evidence/cp081/phase4/coverage/. Added here:
 *
 *   1. C2: a remote project that the real resolver accepted but that cannot be opened by the lookup's own read
 *      falls through to the ordinary search (the Database constructor throws before any handle exists), and a
 *      failure reading the LOCAL addressed row is still thrown.
 *   2. CP-stm-083 deliberately replaces transitional C4: each project's keyword rank r earns 1/(60+r),
 *      with its own importance and preferences. A wrong-K confusable fails the same credit check.
 *   3. CP-stm-083 through the real wrapper: own-score merging, credit in each final row's database,
 *      and no credit for candidates cut from the final page, including a full home candidate set. The remote is searched
 *      under ITS OWN stored phase and counter, which differ from the caller's; the expected pages are built from the
 *      remote's stored context, and each is shown to differ from the page a borrowed caller context would give.
 *
 * Fixtures. Every history is produced by `writeEntry` / `supersedeEntry`; no row, lineage or audit record is
 * written by hand. Keyword rank is fixed by construction: documents of EQUAL token length (title, content,
 * section, tags) whose term frequency alone orders BM25. The one interposition (test group 1) is a `spyOn` of the
 * test's OWN federation Database object, restored in a `finally`; there is no module mock.
 *
 * Assumption, stated: wrapper fixtures run without a provider, so every project carries keyword and
 * importance points but no meaning points. CP-stm-083 gives remote rows the same applicable pipeline.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/read/cp081-common-bundle.test.ts
 * Raw `bun test` fails closed.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import type { DeliveredEntryState, SearchTrace, SearchTuning } from '../../src/read/search.js';
import { resolveActiveStateEndpoint } from '../../src/read/tools.js';
import { K_FTS } from '../../src/constants.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
import type { SearchInput, SearchOutput, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { SEARCH_RANKING_FAMILY } from '../../src/constants.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

// ─── Identities and terms ────────────────────────────────────

const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000a201';
const LOCAL_ID = 'cp081-cb-local';
const LOCAL_NAME = 'cp081-cb-local-name';
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000b202';
const REMOTE_NAME = 'cp081-cb-remote';
const TOKEN_SOUP = [LOCAL_ID, LOCAL_NAME, REMOTE_NAME, LOCAL_UUID, REMOTE_UUID].join(' ');
const CONTEXT = { session_index: 25, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID };

/** Rare single words: no filler, noise or title token below shares a stem with any of them. */
const NUM_TERM = 'quillon'; //      C4 numeric relation
const SPLIT_TERM = 'marlinspike'; // wrapper fixture: remote rows are delivered
const FULL_TERM = 'bulwark'; //      wrapper fixture: a full local page delivers none

/**
 * Wrapper fixtures run the remote under ITS OWN stored context, which differs from the caller's. The caller's phase (home's
 * project_meta) tags only the SPLIT series and the remote's stored phase only the FULL series, so each query's remote rows take very
 * different importance ranks under the two phases: a remote search that borrowed the caller's context could not reproduce the pages.
 */
const SPLIT_PHASE = 'phase-split'; // caller (home) current_phase
const FULL_PHASE = 'phase-full'; //   remote's own stored current_phase

type Row = Record<string, unknown>;

const WRITER: SessionContext = {
  session_id: 'ses_cp081_cb_fixture', project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-12T17:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

// ─── Fixture helpers (ordinary writers only) ─────────────────

const seqOf = (entryId: string): string => entryId.slice(entryId.lastIndexOf(':') + 1);
const display = (entryId: string): string => `${LOCAL_NAME}:${seqOf(entryId)}`;
const remoteDisplay = (entryId: string): string => `${REMOTE_NAME}:${seqOf(entryId)}`;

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

/** ORDINARY WRITER: sams_write. `skip_audn` so near-identical fixture text never reinforces instead of creating. */
async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, {
    type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input,
  } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}

/** ORDINARY WRITER: sams_supersede (writes supersedes_id and a lineage row; invalidates the old entry). */
async function supersede(db: Database, entryId: string, newContent: string, title: string): Promise<string> {
  const out = await supersedeEntry(
    db, { entry_id: entryId, new_content: newContent, title, reason: 'cp081 fixture supersession' } as SupersedeInput, null, WRITER,
  );
  return out.new_entry_id;
}

interface StoredRow { content: string; epistemic_status: string; invalid_at: string | null; access_count: number; storage_strength: number }
function stored(db: Database, entryId: string): StoredRow {
  const row = db.query<StoredRow, [string]>(
    'SELECT content, epistemic_status, invalid_at, access_count, storage_strength FROM state_entries WHERE entry_id = ?',
  ).get(entryId);
  if (!row) throw new Error(`fixture: no stored row ${entryId}`);
  return row;
}

const allEntryIds = (db: Database): string[] =>
  db.query<{ entry_id: string }, []>('SELECT entry_id FROM state_entries').all().map(row => row.entry_id);

// ─── Controlled keyword rank ─────────────────────────────────

const FILLER = ['amber', 'brook', 'cedar', 'dune', 'ember', 'fjord', 'grove', 'heath', 'inlet', 'juniper', 'knoll', 'lichen'];
const SERIES_TITLES = ['Series alpha', 'Series bravo', 'Series charlie', 'Series delta', 'Series echo', 'Series foxtrot'];

/** Twelve tokens, `n` of them the term: every document has the same length, so term frequency alone orders BM25. */
const doc = (term: string, n: number): string => [...Array<string>(n).fill(term), ...FILLER.slice(0, 12 - n)].join(' ');

interface Series { ranked: string[]; invalid: string }

/**
 * Six ACTIVE documents whose keyword rank is 1..6 by construction (term frequency 6..1), written by the
 * ordinary writers, plus a seventh with frequency 7 that would take rank 1 if it were counted: the writer
 * supersedes it with the rank-6 document, so it is invalidated and holds no rank slot. `tags` adds the same extra tags to every
 * document of the series (every document keeps one length, so term frequency still alone orders BM25); the supersession successor
 * inherits them. `confidence` defaults to 0.9.
 */
async function writeSeries(db: Database, term: string, options: { tags?: string[]; confidence?: number } = {}): Promise<Series> {
  const tags = ['series', ...(options.tags ?? [])], confidence = options.confidence ?? 0.9;
  const invalid = await create(db, { title: 'Series zulu', section: 'series', tags, confidence, content: doc(term, 7) });
  const ranked: string[] = [];
  for (let n = 6; n >= 2; n -= 1) {
    ranked.push(await create(db, { title: SERIES_TITLES[6 - n], section: 'series', tags, confidence, content: doc(term, n) }));
  }
  ranked.push(await supersede(db, invalid, doc(term, 1), SERIES_TITLES[5]));
  return { ranked, invalid };
}

/** Unrelated entries so the inverse document frequency of every term above is positive. */
async function writeNoise(db: Database, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await create(db, { title: `Noise ${i}`, section: 'noise', tags: ['noise'], content: `Unrelated harbor note number ${i} about gulls and nets` });
  }
}

// ─── The world: a local project, one remote project, one federation database ──

interface World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  remoteDir: string;
  localDb: Database;
  remoteDb: Database;
  fedDb: Database;
}

function newWorld(): World {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };
  const localDir = dir('cp081-cb-local-');
  const localDb = createTestDb().db;
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_NAME, 100);
  const remoteDir = dir('cp081-cb-remote-');
  const remoteDb = openProjectDb(remoteDir);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  const fedDb = openFederation(dir('cp081-cb-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_NAME);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);
  return { dirs, dbs, localDir, remoteDir, localDb, remoteDb, fedDb };
}

function disposeWorld(w: World): void {
  for (const db of w.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or already closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  // Read-only fan-out statements can retain Windows file handles until finalization; the supervisor owns the
  // final bounded-root cleanup, so this housekeeping is best effort and is not an assertion.
  Bun.gc(true);
  Bun.sleepSync(50);
  for (const d of w.dirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ }
  }
}

// ─── hybridSearch harness ────────────────────────────────────

interface Run { out: SearchOutput; rows: Row[]; ids: string[]; delivery: Array<[string, DeliveredEntryState]> }

async function run(w: World, input: Partial<SearchInput>, tuning?: Partial<SearchTuning>): Promise<Run> {
  const delivery = new Map<string, DeliveredEntryState>();
  const out = await hybridSearch(w.localDb, input as SearchInput, null, CONTEXT, false, w.fedDb, undefined, delivery, tuning);
  const rows = out.results as unknown as Row[];
  return { out, rows, ids: rows.map(r => r.entry_id as string), delivery: [...delivery.entries()] };
}

// ═════════════════════════════════════════════════════════════
// 1. C2 — a remote ID that cannot be opened at the lookup falls through; a local read error does not
// ═════════════════════════════════════════════════════════════

/** The resolver's registry read (read/tools.ts resolveActiveStateEndpoint): the only `query` of this shape. */
const RESOLVER_READ = /WHERE \(id = \? OR name = \?\) AND active = 1/;
/**
 * The registry read that supplies the path the lookup opens, now the CP-stm-083 shared resolver.
 * Match its exact SQL, not the endpoint resolver's differently filtered read.
 */
const REGISTRY_FANOUT_READ = /^\s*SELECT id, name, path, db_relative FROM projects WHERE active = 1 ORDER BY id\s*$/;

/**
 * Interposes on the test's OWN federation Database object, with the real implementation underneath:
 *   - `query` passes through and records the resolver's registry read;
 *   - the FIRST shared-scope registry query has its rows' `db_relative` replaced, so the lookup's
 *     second read of the registry names a different path than the resolver just opened; later reads (the
 *     ordinary search that follows a fall-through) are untouched.
 * The spy is restored in a `finally`. The endpoint resolver is never altered, so it succeeds for real first.
 * Callers prove the lookup really ran by the recorded event sequence and by a control that keeps the real path.
 */
async function withSecondRegistryRead<T>(
  fed: Database, relative: string, fn: () => Promise<T>,
): Promise<{ result: T; events: string[] }> {
  const events: string[] = [];
  const originalQuery = fed.query.bind(fed);
  let rewritten = false;
  const querySpy = spyOn(fed, 'query').mockImplementation(((sql: string) => {
    if (RESOLVER_READ.test(sql)) events.push('resolver-read');
    // CP-stm-083's shared resolver uses query(), which can reuse a cached statement;
    // interpose on that execution path rather than relying on a new prepare each time.
    const statement = originalQuery(sql);
    if (!REGISTRY_FANOUT_READ.test(sql)) return statement;
    if (rewritten) { events.push('registry-read-untouched'); return statement; }
    rewritten = true;
    events.push('registry-read-rewritten');
    return {
      all: (...params: unknown[]) =>
        (statement.all(...(params as never[])) as Array<Record<string, unknown>>).map(row => ({ ...row, db_relative: relative })),
    } as never;
  }) as never);
  try {
    return { result: await fn(), events };
  } finally {
    querySpy.mockRestore();
  }
}

describe('C2 — a remote ID whose project cannot be opened at the lookup falls through to the ordinary search', () => {
  let w: World;
  let L: Record<string, string>;
  let R: Record<string, string>;
  let query: string;

  beforeEach(async () => {
    w = newWorld();
    L = {};
    R = {};
    L.decoy = await create(w.localDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });
    L.target = await create(w.localDb, { title: 'Local target', section: 'psi', tags: ['psi'], epistemic_status: 'verified', content: 'Psi ledger reconciliation procedure for the local addressed entry' });
    R.decoy = await create(w.remoteDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });
    R.active = await create(w.remoteDb, { title: 'Beta ledger', section: 'beta', tags: ['beta'], epistemic_status: 'verified', content: 'Beta ledger settlement procedure' });
    query = remoteDisplay(R.active);
  });
  afterEach(() => disposeWorld(w));

  /** The interposed lookup equals the same build with recognition disabled, and the ordinary search was not empty. */
  async function expectFallThrough(relative: string): Promise<void> {
    const baseline = await run(w, { query, cross_project: true }, { idLookup: false });
    expect(baseline.rows.some(r => r.project_id === REMOTE_UUID)).toBe(true); // the fallback reaches the remote through an intact registry
    expect(baseline.rows.some(r => r.project_id === LOCAL_ID)).toBe(true);
    expect(baseline.ids).not.toContain(R.active);

    const { result, events } = await withSecondRegistryRead(w.fedDb, relative, () => run(w, { query, cross_project: true }));
    // The real resolver read the registry and accepted the endpoint, then the LOOKUP's own read of the registry was
    // rewritten, then - after the fall-through - the ordinary search's fan-out read the intact registry. Had the
    // resolver refused (so the lookup never ran), the rewrite would have landed on the ordinary fan-out instead:
    // there would be no third event, and the remote rows below would be missing.
    expect(events).toEqual(['resolver-read', 'registry-read-rewritten', 'registry-read-untouched']);
    expect(result.out).toEqual(baseline.out);
    expect(result.delivery).toEqual(baseline.delivery);
    expect(result.ids).not.toContain(R.active);
  }

  test('control: with the registry intact the real resolver accepts the remote ID and the lookup returns that entry alone', async () => {
    expect(resolveActiveStateEndpoint(w.localDb, query, w.fedDb)).toEqual({ entry_id: R.active, project_id: REMOTE_UUID });
    const hit = await run(w, { query, cross_project: true });
    expect(hit.ids).toEqual([R.active]);
    expect(hit.out.total_matches).toBe(1);
    expect(hit.rows[0].score).toBe(1);
  });

  test('control: the same interposition with the registry\'s REAL path leaves the lookup working, so the rewritten read is the one the lookup uses', async () => {
    const { result, events } = await withSecondRegistryRead(w.fedDb, join('.state', 'sams.db'), () => run(w, { query, cross_project: true }));
    expect(events).toEqual(['resolver-read', 'registry-read-rewritten']); // the lookup's own read happened; no ordinary search followed
    expect(result.ids).toEqual([R.active]);
    expect(result.out.total_matches).toBe(1);
  });

  test('the lookup\'s registry read names a path that does not exist: the open fails in the Database constructor and the ID falls through', async () => {
    const relative = join('.state', 'vanished', 'sams.db');
    const missing = join(w.remoteDir, relative);
    expect(existsSync(missing)).toBe(false);
    // the constructor itself throws, so no handle exists and no later statement (busy_timeout included) can be where this fails
    expect(() => new Database(missing, { readonly: true })).toThrow();
    await expectFallThrough(relative);
  });

  test('the registry names a database that opens but has no state schema: the lookup\'s own read fails after a successful open and the ID falls through the same way', async () => {
    const relative = join('.state', 'no-schema', 'sams.db');
    mkdirSync(join(w.remoteDir, '.state', 'no-schema'), { recursive: true });
    const bare = new Database(join(w.remoteDir, relative), { create: true });
    bare.exec('CREATE TABLE unrelated (x INTEGER)');
    bare.close();
    const probe = new Database(join(w.remoteDir, relative), { readonly: true }); // the constructor succeeds ...
    try {
      expect(() => probe.query('SELECT * FROM state_entries WHERE entry_id = ?').get(R.active)).toThrow(); // ... and the first state read is where it fails
    } finally {
      probe.close();
    }
    await expectFallThrough(relative);
  });

  test('a failure reading the LOCAL addressed row is not swallowed: the search rejects with that error', async () => {
    const localQuery = display(L.target);
    const control = await run(w, { query: localQuery });
    expect(control.ids).toEqual([L.target]); // without injection the local lookup returns the entry alone

    const original = w.localDb.query.bind(w.localDb);
    let injected = 0;
    const spy = spyOn(w.localDb, 'query').mockImplementation(((sql: string) => {
      if (/^\s*SELECT \* FROM state_entries WHERE entry_id = \?\s*$/.test(sql)) {
        injected += 1;
        throw new Error('cp081 injected local read failure');
      }
      return original(sql);
    }) as never);
    try {
      // the injected failure is specific to the lookup's own read: the ordinary search never issues that statement
      const ordinary = await run(w, { query: localQuery }, { idLookup: false });
      expect(ordinary.ids.length).toBeGreaterThan(0);
      expect(injected).toBe(0);
      await expect(run(w, { query: localQuery })).rejects.toThrow('cp081 injected local read failure');
      expect(injected).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// ═════════════════════════════════════════════════════════════
// 2. C4 — the numeric relation at the default K_FTS, from a real local run
// ═════════════════════════════════════════════════════════════

interface LocalRow {
  title: string; rank: number; score: number; ftsContribution: number; vectorContribution: number;
  importanceContribution: number; typeBoost: number; confidenceMultiplier: number; statusMultiplier: number;
}
interface RankedRun {
  remote: LocalRow[]; // CP-stm-083: remote rows carry their own full breakdown.
  local: LocalRow[]; //                               by local keyword rank 1, 2, ...
  localFtsByRank: Map<number, number>;
  keywordCandidates: number;
}

/** The default ranker reports every rank-fusion contribution as a number (only the internal CC profile reports null). */
const contribution = (value: number | null, what: string): number => {
  if (value === null) throw new Error(`fixture: ${what} is null in a default-ranker run`);
  return value;
};

/** One cross-project search of the numeric corpus with the breakdown and the trace, under the given hook settings. */
async function rankedRun(w: World, tuning: Partial<SearchTuning>): Promise<RankedRun> {
  const traces: SearchTrace[] = [];
  const out = await hybridSearch(
    w.localDb, { query: NUM_TERM, cross_project: true, max_results: 20, include_scoring: true } as SearchInput, null,
    CONTEXT, false, w.fedDb, undefined, undefined, { ...tuning, trace: t => { traces.push(t); } },
  );
  const trace = traces[0];
  if (!trace || traces.length !== 1) throw new Error(`fixture: expected exactly one trace, got ${traces.length}`);
  const keywordRank = new Map<string, number>();
  for (const candidate of trace.candidates) if (candidate.fts_rank !== null) keywordRank.set(candidate.entry_id, candidate.fts_rank);
  const local: LocalRow[] = [];
  const remote: LocalRow[] = [];
  const remoteRanks = new Map(trace.project_traces![REMOTE_UUID].candidates.map(c => [c.entry_id, c.fts_rank]));
  for (const row of out.results) {
    const breakdown = row.scoring_breakdown!;
    (row.project_id === REMOTE_UUID ? remote : local).push({
      title: row.title as string, rank: (row.project_id === REMOTE_UUID ? remoteRanks.get(row.entry_id) : keywordRank.get(row.entry_id))!, score: row.score as number,
      ftsContribution: contribution(breakdown.fts_contribution, 'fts_contribution'), vectorContribution: contribution(breakdown.vector_contribution, 'vector_contribution'),
      importanceContribution: contribution(breakdown.importance_score_contribution, 'importance_score_contribution'), typeBoost: breakdown.type_boost,
      confidenceMultiplier: breakdown.confidence_multiplier, statusMultiplier: breakdown.status_multiplier,
    });
  }
  local.sort((a, b) => a.rank - b.rank);
  remote.sort((a, b) => a.rank - b.rank);
  return { remote, local, localFtsByRank: new Map(local.map(row => [row.rank, row.ftsContribution])), keywordCandidates: keywordRank.size };
}

interface RankCheck { rank: number; literal: boolean; relation: boolean }

/**
 * The C4 relation, stated two ways, per remote keyword rank r:
 *   literal  — the remote keyword contribution is exactly 1/(literalK + r);
 *   relation — it equals the keyword contribution a LOCAL run gave the candidate of that rank
 *              (no K appears in this part: it compares two observed numbers).
 */
function c4Check(remote: ReadonlyArray<{ ftsContribution: number }>, localFtsByRank: ReadonlyMap<number, number>, literalK: number): RankCheck[] {
  return remote.map((row, i) => {
    const rank = i + 1;
    const local = localFtsByRank.get(rank);
    return { rank, literal: row.ftsContribution === 1 / (literalK + rank), relation: local !== undefined && row.ftsContribution === local };
  });
}
const everyRank = (literal: boolean, relation: boolean, count = 6): RankCheck[] =>
  Array.from({ length: count }, (_, i) => ({ rank: i + 1, literal, relation }));

describe('CP-stm-083 — each project uses the same keyword rank credit and its own preferences/importance', () => {
  let w: World;

  beforeEach(async () => {
    w = newWorld();
    await writeNoise(w.localDb, 12);
    await writeNoise(w.remoteDb, 12);
    await writeSeries(w.localDb, NUM_TERM);
    await writeSeries(w.remoteDb, NUM_TERM);
  });
  afterEach(() => disposeWorld(w));

  test('at default K_FTS both projects earn exactly 1/(60+r) keyword credit, without a remote discount', async () => {
    expect(K_FTS).toBe(60); // the R0 values this relation is stated for
    const dflt = await rankedRun(w, {});
    // rank is fixed by construction and observed twice: the same six documents, in the same order, in both projects
    expect(dflt.remote.map(row => row.title)).toEqual(SERIES_TITLES);
    expect(dflt.local.map(row => row.title)).toEqual(SERIES_TITLES);
    expect(dflt.local.map(row => row.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(dflt.keywordCandidates).toBe(6); // the writer-superseded frequency-7 row held no rank slot, locally or remotely
    for (let rank = 1; rank <= 6; rank += 1) expect(dflt.localFtsByRank.get(rank)).toBe(1 / (60 + rank));
    expect(c4Check(dflt.remote, dflt.localFtsByRank, 60)).toEqual(everyRank(true, true));
    for (const row of dflt.remote) {
      expect(row.importanceContribution).toBeGreaterThan(0);
      expect(row.score).toBeCloseTo((row.ftsContribution + row.importanceContribution) * row.typeBoost * row.confidenceMultiplier * row.statusMultiplier, 12);
    }
  });

  test('with importance credit off, both projects apply their own real preferences to keyword credit', async () => {
    const off = await rankedRun(w, { importanceCredit: false });
    expect(off.local).toHaveLength(6);
    off.local.forEach((row, i) => {
      expect(row.importanceContribution).toBe(0); // no other list's points ...
      expect(row.vectorContribution).toBe(0); //     ... in either list
      expect(row.confidenceMultiplier).toBeLessThan(1); // the local preference is real (0.95 x 0.9 + 0.025), not a unit factor
      const neutral = row.score / (row.typeBoost * row.confidenceMultiplier * row.statusMultiplier);
      expect(neutral).toBeCloseTo(row.ftsContribution, 12);
      const remote = off.remote[i];
      expect(remote.importanceContribution).toBe(0);
      expect(remote.vectorContribution).toBe(0);
      expect(remote.confidenceMultiplier).toBeLessThan(1);
      expect(remote.score).toBeCloseTo(neutral * remote.typeBoost * remote.confidenceMultiplier * remote.statusMultiplier, 12);
    });
  });

  test('confusable: the same check fails a wrong K, and its literal and relation parts say which input was wrong', async () => {
    const dflt = await rankedRun(w, {});
    const wrong = await rankedRun(w, { kFts: 40 });
    expect(wrong.remote.map(row => row.score)).not.toEqual(dflt.remote.map(row => row.score)); // K = 40 really reached the remote rows
    // positive, for contrast: the default run against the right literal K passes both parts
    expect(c4Check(dflt.remote, dflt.localFtsByRank, 60)).toEqual(everyRank(true, true));
    // the right observations against a wrong oracle K: only the literal part fails
    expect(c4Check(dflt.remote, dflt.localFtsByRank, 40)).toEqual(everyRank(false, true));
    // remote rows scored at K = 40 against local contributions observed at K = 60: both parts fail
    expect(c4Check(wrong.remote, dflt.localFtsByRank, 60)).toEqual(everyRank(false, false));
    // a run that is consistently at K = 40 satisfies the relation and is caught only by the literal pin ...
    expect(c4Check(wrong.remote, wrong.localFtsByRank, 60)).toEqual(everyRank(false, true));
    // ... and passes both when the literal K is the one the run used
    expect(c4Check(wrong.remote, wrong.localFtsByRank, 40)).toEqual(everyRank(true, true));
  });
});

// ═════════════════════════════════════════════════════════════
// 3. C4 through the real native wrapper — merged output and credit
// ═════════════════════════════════════════════════════════════

interface Bundle {
  w: World;
  tools: ReturnType<typeof createOpenCodeTools>;
  strongA: string[]; // two high-confidence local rows for the strong-remote query
  weakA: string; //     one low-confidence, hypothesis local row for it
  strongB: string[]; // seven high-confidence local rows for the full-page query
  remoteA: Series;
  remoteB: Series;
}

async function buildBundle(): Promise<Bundle> {
  const w = newWorld();
  await writeNoise(w.localDb, 8);
  await writeNoise(w.remoteDb, 8);
  const strongA = [
    await create(w.localDb, { title: 'Local ridge one', section: 'ridge', tags: ['ridge'], confidence: 0.95, epistemic_status: 'verified', content: doc(SPLIT_TERM, 4) }),
    await create(w.localDb, { title: 'Local ridge two', section: 'ridge', tags: ['ridge'], confidence: 0.95, epistemic_status: 'verified', content: doc(SPLIT_TERM, 3) }),
  ];
  const weakA = await create(w.localDb, { title: 'Local scrap', section: 'ridge', tags: ['ridge'], confidence: 0.05, epistemic_status: 'hypothesis', content: doc(SPLIT_TERM, 1) });
  const strongB: string[] = [];
  for (let n = 7; n >= 1; n -= 1) {
    strongB.push(await create(w.localDb, { title: `Local bastion ${n}`, section: 'bastion', tags: ['bastion'], confidence: 0.95, epistemic_status: 'verified', content: doc(FULL_TERM, n) }));
  }
  const remoteA = await writeSeries(w.remoteDb, SPLIT_TERM, { tags: [SPLIT_PHASE] });
  // The FULL series is the remote's stronger one (0.97 against home's 0.95), so a remote row leads that page under the remote's own context.
  const remoteB = await writeSeries(w.remoteDb, FULL_TERM, { tags: [FULL_PHASE], confidence: 0.97 });
  // Distinct stored contexts: home's phase tags only the SPLIT series, the remote's own phase only the FULL series, and its counter differs.
  const setMeta = (db: Database, key: string, value: string): void => { db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(key, value); };
  setMeta(w.localDb, 'current_phase', SPLIT_PHASE);
  setMeta(w.remoteDb, 'current_phase', FULL_PHASE);
  setMeta(w.remoteDb, 'session_counter', '50');
  const tools = createOpenCodeTools({
    db: w.localDb, readDb: w.localDb, embeddingProvider: null, sessionManager: new SessionManager(),
    federationDb: w.fedDb, projectPath: w.localDir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
  });
  return { w, tools, strongA, weakA, strongB, remoteA, remoteB };
}

/** The native tool, exactly as the plugin registers it. `messageID` is the carrier. */
async function callTool(b: Bundle, args: Record<string, unknown>, sessionID: string, messageID: string): Promise<{ results: Row[]; total_matches: number }> {
  const ctx = {
    sessionID, messageID, agent: 'build', directory: b.w.localDir, worktree: b.w.localDir,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  };
  return JSON.parse(await b.tools.sams_search.execute(args as never, ctx as never));
}

interface LedgerRow {
  entry_id: string; injection_type: string; content_hash: string; still_in_context: number;
  carrier_message_id: string | null; observed_revision: string | null; carrier_saved: number | null;
}

function ledger(db: Database, sessionId: string): LedgerRow[] {
  return db.query<LedgerRow, [string]>(`
    SELECT se.entry_id, il.injection_type, il.content_hash, il.still_in_context,
           il.carrier_message_id, il.observed_revision, il.carrier_saved
    FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
    WHERE il.session_id = ? ORDER BY il.id`).all(sessionId);
}

const byEntry = (a: LedgerRow, b: LedgerRow): number => (a.entry_id < b.entry_id ? -1 : a.entry_id > b.entry_id ? 1 : 0);

/** A LOCAL result logged through the native tool: carrier message, revision of what was delivered, saved. */
function carrierRow(db: Database, entryId: string, messageId: string): LedgerRow {
  const s = stored(db, entryId);
  return {
    entry_id: entryId, injection_type: 'mode3_retrieval', content_hash: computeContentHash(s.content), still_in_context: 1,
    carrier_message_id: messageId, observed_revision: computeObservedRevision(s.content, s.epistemic_status, s.invalid_at), carrier_saved: 1,
  };
}

/** A REMOTE result: the plain record in its own project's database, no carrier, no revision. */
function plainRow(db: Database, entryId: string): LedgerRow {
  const s = stored(db, entryId);
  return {
    entry_id: entryId, injection_type: 'mode3_retrieval', content_hash: computeContentHash(s.content), still_in_context: 1,
    carrier_message_id: null, observed_revision: null, carrier_saved: null,
  };
}

type Counters = Record<string, { access_count: number; storage_strength: number }>;
function snapshot(db: Database): Counters {
  return Object.fromEntries(allEntryIds(db).map(id => {
    const s = stored(db, id);
    return [id, { access_count: s.access_count, storage_strength: s.storage_strength }];
  }));
}
/** Credit follows the RETURNED set: exactly these entries gained one access and 0.1 storage strength, every other entry in the database none. */
function expectCredit(db: Database, before: Counters, credited: string[]): void {
  expect(Object.keys(before).length).toBeGreaterThan(credited.length);
  for (const [id, was] of Object.entries(before)) {
    const now = stored(db, id);
    if (credited.includes(id)) {
      expect({ id, access_count: now.access_count }).toEqual({ id, access_count: was.access_count + 1 });
      // CP-stm-087 L2: only an R0+F release keeps the +0.1 retrieval increment; access count/time stay for every family.
      expect(now.storage_strength).toBeCloseTo(was.storage_strength + (SEARCH_RANKING_FAMILY === 'r0f' ? 0.1 : 0), 10);
    } else {
      expect({ id, access_count: now.access_count }).toEqual({ id, access_count: was.access_count });
      expect(now.storage_strength).toBeCloseTo(was.storage_strength, 10);
    }
  }
}

const idsOf = (rows: Array<{ entry_id?: unknown }>): string[] => rows.map(r => r.entry_id as string);
const scoresOf = (rows: Array<{ score?: unknown }>): number[] => rows.map(r => r.score as number);
/** A project's stored current_phase / session_counter, as its own search reads them. */
const storedMeta = (db: Database, key: string): string | null =>
  db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(key)?.value ?? null;
/** The caller's context as the native tool builds it: home's stored phase (home keeps its own context, as always). */
const callerContext = (b: Bundle) => ({ ...CONTEXT, current_phase: storedMeta(b.w.localDb, 'current_phase') });
/** The remote's OWN context, read from the remote: never the caller's. */
const remoteOwnContext = (b: Bundle) => ({ session_index: Number(storedMeta(b.w.remoteDb, 'session_counter')),
  current_phase: storedMeta(b.w.remoteDb, 'current_phase'), project_id: REMOTE_UUID, project_uuid: REMOTE_UUID });
/** The CP-stm-083 merge of each project's own search: score, then scope position, then the project's own order. */
async function mergedBundlePage(b: Bundle, query: string, max_results: number, remoteContext: ReturnType<typeof remoteOwnContext>) {
  const local = await hybridSearch(b.w.localDb, { query, max_results }, null, callerContext(b), false);
  const remote = await hybridSearch(b.w.remoteDb, { query, max_results }, null, remoteContext, false);
  const rows = [...local.results.map((row, order) => ({ row, position: 0, order })),
    ...remote.results.map((row, order) => ({ row, position: 1, order }))]
    .sort((x, y) => y.row.score! - x.row.score! || x.position - y.position || x.order - y.order)
    .slice(0, max_results).map(candidate => candidate.row);
  return { rows, total_matches: local.total_matches + remote.total_matches };
}
async function expectedBundlePage(b: Bundle, query: string, max_results: number) {
  const expected = await mergedBundlePage(b, query, max_results, remoteOwnContext(b));
  // The fixture discriminates: the remote searched under the CALLER's context (a borrowed phase and counter) gives another page, so
  // a page that equals `expected` could not have been produced from a borrowed context.
  const borrowed = await mergedBundlePage(b, query, max_results, { ...callerContext(b), project_id: REMOTE_UUID, project_uuid: REMOTE_UUID });
  expect(scoresOf(borrowed.rows)).not.toEqual(scoresOf(expected.rows));
  return expected;
}

describe('CP-stm-083 through the real native wrapper — own-score pages and final-page credit', () => {
  let b: Bundle;
  beforeEach(async () => { b = await buildBundle(); });
  afterEach(() => disposeWorld(b.w));

  test('room for every candidate: the page merges each project\'s full scores, and credits all returned rows', async () => {
    const beforeLocal = snapshot(b.w.localDb);
    const beforeRemote = snapshot(b.w.remoteDb);
    const expected = await expectedBundlePage(b, SPLIT_TERM, 10);
    const out = await callTool(b, { query: SPLIT_TERM, cross_project: true, max_results: 10 }, 'ses_cb_room', 'msg_cb_room');
    const rows = out.results;
    const ids = idsOf(rows);

    // merged order: by score across both projects, not local-then-remote and not remote-then-local
    expect(ids).toEqual(idsOf(expected.rows));
    expect(ids).toHaveLength(9);
    expect(out.total_matches).toBe(9);
    const scores = scoresOf(rows);
    expect([...scores].sort((x, y) => y - x)).toEqual(scores);
    expect(scores).toEqual(scoresOf(expected.rows));

    // credit lands in each returned row's own project database; the local rows carry the carrier, the remote rows are plain
    expect(ledger(b.w.localDb, 'ses_cb_room').sort(byEntry))
      .toEqual([...b.strongA, b.weakA].map(id => carrierRow(b.w.localDb, id, 'msg_cb_room')).sort(byEntry));
    expect(ledger(b.w.remoteDb, 'ses_cb_room').sort(byEntry))
      .toEqual(b.remoteA.ranked.map(id => plainRow(b.w.remoteDb, id)).sort(byEntry));
    expectCredit(b.w.localDb, beforeLocal, [...b.strongA, b.weakA]);
    expectCredit(b.w.remoteDb, beforeRemote, b.remoteA.ranked); // the writer-superseded frequency-7 row and everything unreturned: none
  });

  test('strong remote, page of five: only the returned rows are credited; the weak local row and the remote rows cut from the page get no log row and no counter change', async () => {
    const beforeLocal = snapshot(b.w.localDb);
    const beforeRemote = snapshot(b.w.remoteDb);
    const expected = await expectedBundlePage(b, SPLIT_TERM, 5);
    const out = await callTool(b, { query: SPLIT_TERM, cross_project: true, max_results: 5 }, 'ses_cb_cut', 'msg_cb_cut');
    const ids = idsOf(out.results);
    expect(ids).toEqual(idsOf(expected.rows));
    const deliveredLocal = out.results.filter(row => row.project_id === LOCAL_ID).map(row => row.entry_id as string);
    const deliveredRemote = out.results.filter(row => row.project_id === REMOTE_UUID).map(row => row.entry_id as string);
    expect(out.results).toHaveLength(5);
    expect(out.total_matches).toBe(9); // Sum of bounded admitted candidates, not per-project page lengths.
    expect(ids).not.toContain(b.weakA);
    for (const cut of b.remoteA.ranked.filter(id => !deliveredRemote.includes(id))) expect(ids).not.toContain(cut);

    expect(ledger(b.w.localDb, 'ses_cb_cut').sort(byEntry))
      .toEqual(deliveredLocal.map(id => carrierRow(b.w.localDb, id, 'msg_cb_cut')).sort(byEntry));
    expect(ledger(b.w.remoteDb, 'ses_cb_cut').sort(byEntry))
      .toEqual(deliveredRemote.map(id => plainRow(b.w.remoteDb, id)).sort(byEntry));
    expectCredit(b.w.localDb, beforeLocal, deliveredLocal);
    expectCredit(b.w.remoteDb, beforeRemote, deliveredRemote);
  });

  test('a full home candidate set still competes by own scores; only final rows receive logs and credit', async () => {
    // non-vacuity: the remote project does hold six ACTIVE matches for this query (an independent FTS count), so the
    // absence below is the merge order, not the absence of matches
    const remoteMatches = b.w.remoteDb.query<{ n: number }, [string]>(`
      SELECT COUNT(*) AS n FROM state_entries_fts fts JOIN state_entries se ON se.id = fts.rowid
      WHERE state_entries_fts MATCH ? AND se.invalid_at IS NULL`).get(FULL_TERM)!.n;
    expect(remoteMatches).toBe(6);

    const beforeLocal = snapshot(b.w.localDb);
    const beforeRemote = snapshot(b.w.remoteDb);
    const expected = await expectedBundlePage(b, FULL_TERM, 5);
    const out = await callTool(b, { query: FULL_TERM, cross_project: true, max_results: 5 }, 'ses_cb_full', 'msg_cb_full');
    const ids = idsOf(out.results);
    expect(out.results).toHaveLength(5);
    expect(ids).toEqual(idsOf(expected.rows));
    const deliveredLocal = out.results.filter(row => row.project_id === LOCAL_ID).map(row => row.entry_id as string);
    const deliveredRemote = out.results.filter(row => row.project_id === REMOTE_UUID).map(row => row.entry_id as string);
    // CP-stm-083 counts admitted bounded candidates, not the two projects' page lengths.
    expect(out.total_matches).toBe(13);

    const cutLocal = b.strongB.filter(id => !ids.includes(id));
    expect(cutLocal.length).toBeGreaterThanOrEqual(2);
    expect(ledger(b.w.remoteDb, 'ses_cb_full').sort(byEntry)).toEqual(deliveredRemote.map(id => plainRow(b.w.remoteDb, id)).sort(byEntry));
    expect(ledger(b.w.localDb, 'ses_cb_full').sort(byEntry))
      .toEqual(deliveredLocal.map(id => carrierRow(b.w.localDb, id, 'msg_cb_full')).sort(byEntry));
    expectCredit(b.w.remoteDb, beforeRemote, deliveredRemote);
    expectCredit(b.w.localDb, beforeLocal, deliveredLocal);
  });
});
