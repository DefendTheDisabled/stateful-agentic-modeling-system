/**
 * CP-stm-081 Phase 1 — retrieval logging is UNCHANGED on the native tool and on the MCP bridge while
 * C2 (whole-query entry-ID lookup) and C5 (status / successor fields) change what `sams_search` returns.
 *
 * Author: Assistant-Sonnet 2026-10-11T22:19-05:00 — coauthored for Partner-GPT (ses_ed1ff25e2ffegFPSB7Vpu38kI3),
 * who directs the implementation for Principal-Opus (ses_ed2300fb8ffemtPE4o05VTgpCs). Written against the
 * CP-stm-081 v0.3.6 contract (§3 C2, C5, C6; §7 rows "MCP bridge retrieval records" and "CP-078 delivery map;
 * Mode 3 credit"; DD9) and review reason V32 (Associate-GPT), test-first. Independent final audit belongs to Principal.
 *
 * The contract being pinned (CP §3 C5, "Retrieval logging is unchanged on both routes"):
 *   - NATIVE TOOL: the tool records delivered state through its carrier (CP-078): a LOCAL result is logged with
 *     the assistant message as carrier and a revision computed from the status and validity READ WITH THE
 *     CONTENT (the delivery map), never from a later read and never from the new result fields. A remote
 *     result is logged in its HOME project's database with today's plain columns. Credit follows the SELECTED
 *     set: only returned entries are credited — an ID lookup credits the addressed entry and nothing else, and
 *     the `superseded_by` pointer is NOT a delivery.
 *   - MCP BRIDGE: calls logMode3Retrievals without a carrier message, so it takes the plain insert with no
 *     observed_revision. It keeps exactly that legacy record and credit for ACTIVE and INVALIDATED local
 *     results alike: the extra result fields must not turn it into a carrier.
 *
 * Everything runs through the REAL wrappers (`createOpenCodeTools(...).sams_search.execute`,
 * `createMCPTools(...).find('sams_search').handler`) over isolated databases (the package's isolation root,
 * created per test and removed after). Histories are produced by `writeEntry` / `supersedeEntry` only.
 * Nothing touches a production database. The `idLookup: false` tuning is used only to compute the
 * "same build, recognition disabled" expectation directly on hybridSearch; the wrappers expose no knob.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/plugin/cp081-retrieval.test.ts
 * Raw `bun test` fails closed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTuning } from '../../src/read/search.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
import type { SearchInput, SearchOutput, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { SEARCH_RANKING_FAMILY } from '../../src/constants.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── Identities ──────────────────────────────────────────────

const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000a101';
const LOCAL_ID = 'cp081-rl';
const LOCAL_NAME = 'cp081-rl-name';
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000b102';
const REMOTE_NAME = 'cp081-rr';
const TOKEN_SOUP = [LOCAL_ID, LOCAL_NAME, REMOTE_NAME, LOCAL_UUID, REMOTE_UUID].join(' ');

type Row = Record<string, unknown>;
type Tuning = Partial<SearchTuning> & { idLookup?: boolean };

const WRITER = (sessionId: string): SessionContext => ({
  session_id: sessionId, project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-11T22:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
});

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

async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, {
    type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input,
  } as WriteInput, null, WRITER('ses_cp081_fixture'));
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}

async function supersede(db: Database, entryId: string, newContent: string): Promise<string> {
  const out = await supersedeEntry(
    db, { entry_id: entryId, new_content: newContent, reason: 'cp081 fixture supersession' } as SupersedeInput,
    null, WRITER('ses_cp081_fixture'),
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

// ─── The world (rebuilt per test: retrieval credit mutates counters) ──

interface World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  localDb: Database;
  remoteDb: Database;
  fedDb: Database;
  tools: ReturnType<typeof createOpenCodeTools>;
  L: Record<string, string>;
  R: Record<string, string>;
}

let W: World;

async function buildWorld(): Promise<World> {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };

  const localDir = dir('cp081-rl-local-');
  const localDb = createTestDb().db;
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_NAME, 100);
  const L: Record<string, string> = {};
  L.decoy = await create(localDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });
  L.active = await create(localDb, { title: 'Omega ledger', section: 'omega', tags: ['omega'], epistemic_status: 'verified', content: 'Omega ledger reconciliation procedure' });
  L.other = await create(localDb, { title: 'Zulu note', section: 'zulu', tags: ['zulu'], content: 'Zulu unrelated note' });
  L.old0 = await create(localDb, { title: 'Delta original', section: 'delta', tags: ['delta'], confidence: 0.9, content: 'Delta original statement' });
  L.new1 = await supersede(localDb, L.old0, 'Delta replacement statement');

  const remoteDir = dir('cp081-rl-remote-');
  const remoteDb = openProjectDb(remoteDir);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  const R: Record<string, string> = {};
  R.decoy = await create(remoteDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });
  R.active = await create(remoteDb, { title: 'Beta ledger', section: 'beta', tags: ['beta'], epistemic_status: 'verified', content: 'Beta ledger settlement procedure' });
  R.other = await create(remoteDb, { title: 'Yankee note', section: 'yankee', tags: ['yankee'], content: 'Yankee unrelated note' });
  R.old0 = await create(remoteDb, { title: 'Gamma original', section: 'gamma', tags: ['gamma'], content: 'Gamma original statement' });
  R.new1 = await supersede(remoteDb, R.old0, 'Gamma replacement statement');

  const fedDb = openFederation(dir('cp081-rl-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_NAME);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);

  const tools = createOpenCodeTools({
    db: localDb, readDb: localDb, embeddingProvider: null, sessionManager: new SessionManager(),
    federationDb: fedDb, projectPath: localDir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
  });
  return { dirs, dbs, localDir, localDb, remoteDb, fedDb, tools, L, R };
}

beforeEach(async () => { W = await buildWorld(); });

afterEach(() => {
  for (const db of W.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or already closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  Bun.sleepSync(50);
  for (const d of W.dirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ─── The two real routes ─────────────────────────────────────

/** The native tool, exactly as the plugin registers it. `messageID` is the carrier. */
async function callTool(args: Record<string, unknown>, sessionID: string, messageID: string): Promise<{ results: Row[]; total_matches: number }> {
  const ctx = {
    sessionID, messageID, agent: 'build', directory: W.localDir, worktree: W.localDir,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  };
  return JSON.parse(await W.tools.sams_search.execute(args as never, ctx as never));
}

/** The MCP definition scaffold's handler, wired to the same databases. It passes NO carrier message. */
async function callBridge(args: Record<string, unknown>, sessionId: string): Promise<SearchOutput> {
  const sessionContext: SessionContext = { ...WRITER(sessionId), session_index: 7 };
  const definition = createMCPTools({
    db: W.localDb, readDb: W.localDb, embeddingProvider: null, sessionContext,
    federationDb: W.fedDb, resolvedConfig: CONFIG_DEFAULTS,
  }).find(tool => tool.name === 'sams_search')!;
  return await definition.handler(args) as SearchOutput;
}

/** The same build with recognition disabled, called directly (the wrappers expose no tuning). */
async function ordinaryIds(input: SearchInput): Promise<string[]> {
  const tuning: Tuning = { idLookup: false };
  const out = await hybridSearch(
    W.localDb, input, null,
    { session_index: 7, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID },
    false, W.fedDb, undefined, undefined, tuning,
  );
  return out.results.map(r => r.entry_id);
}

// ─── The ledger ──────────────────────────────────────────────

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
function carrierRow(entryId: string, messageId: string): LedgerRow {
  const s = stored(W.localDb, entryId);
  return {
    entry_id: entryId, injection_type: 'mode3_retrieval', content_hash: computeContentHash(s.content), still_in_context: 1,
    carrier_message_id: messageId, observed_revision: computeObservedRevision(s.content, s.epistemic_status, s.invalid_at), carrier_saved: 1,
  };
}

/** Today's plain record: no carrier, no revision (the bridge, and every remote home). */
function plainRow(db: Database, entryId: string): LedgerRow {
  const s = stored(db, entryId);
  return {
    entry_id: entryId, injection_type: 'mode3_retrieval', content_hash: computeContentHash(s.content), still_in_context: 1,
    carrier_message_id: null, observed_revision: null, carrier_saved: null,
  };
}

type Counters = Record<string, { access_count: number; storage_strength: number }>;
function snapshot(db: Database, entryIds: string[]): Counters {
  return Object.fromEntries(entryIds.map(id => {
    const s = stored(db, id);
    return [id, { access_count: s.access_count, storage_strength: s.storage_strength }];
  }));
}
/** Credit follows the SELECTED set: exactly these entries gained one access and 0.1 storage strength. */
function expectCredit(db: Database, before: Counters, credited: string[]): void {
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

const allLocal = (): string[] => Object.values(W.L);
const allRemote = (): string[] => Object.values(W.R);
const ids = (rows: Row[]): string[] => rows.map(r => r.entry_id as string);

// ═════════════════════════════════════════════════════════════
// Native tool — the carrier path, as today
// ═════════════════════════════════════════════════════════════

describe('native tool — local results keep their carrier records; credit follows the selected set', () => {
  test('an ordinary search of an ACTIVE entry: carrier row, revision of the delivered status (never NULL), only that entry credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callTool({ query: 'omega' }, 'ses_n1', 'msg_n1');
    expect(ids(out.results)).toEqual([W.L.active]);
    const row = ledger(W.localDb, 'ses_n1');
    expect(row).toEqual([carrierRow(W.L.active, 'msg_n1')]);
    expect(row[0].observed_revision).not.toBeNull(); // C5 adds result fields; an active result has no invalid_at key, yet the revision must still be computed
    expectCredit(W.localDb, before, [W.L.active]);
  });

  test('C5: the wire result of that search carries epistemic_status and, being active, no invalid_at or superseded_by', async () => {
    const out = await callTool({ query: 'omega' }, 'ses_n1b', 'msg_n1b');
    expect(out.results[0].epistemic_status).toBe('verified');
    expect(Object.keys(out.results[0])).not.toContain('invalid_at');
    expect(Object.keys(out.results[0])).not.toContain('superseded_by');
  });

  test('an include_archived search that returns an INVALIDATED local entry: its carrier row keeps the delivered (superseded, invalid) revision', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callTool({ query: 'delta', include_archived: true }, 'ses_n2', 'msg_n2');
    expect(ids(out.results).sort()).toEqual([W.L.old0, W.L.new1].sort());
    expect(ledger(W.localDb, 'ses_n2').sort(byEntry)).toEqual([carrierRow(W.L.old0, 'msg_n2'), carrierRow(W.L.new1, 'msg_n2')].sort(byEntry));
    // non-vacuity: the invalidated entry's revision differs from the same body logged as if still valid
    const s = stored(W.localDb, W.L.old0);
    expect(carrierRow(W.L.old0, 'm').observed_revision).not.toBe(computeObservedRevision(s.content, s.epistemic_status, null));
    expectCredit(W.localDb, before, [W.L.old0, W.L.new1]);
  });

  test('C5: the same wire result flags the invalidated entry (invalid_at, superseded_by) and leaves the active one unflagged', async () => {
    const out = await callTool({ query: 'delta', include_archived: true }, 'ses_n2b', 'msg_n2b');
    const old = out.results.find(r => r.entry_id === W.L.old0)!;
    const tip = out.results.find(r => r.entry_id === W.L.new1)!;
    expect(old.epistemic_status).toBe('superseded');
    expect(old.invalid_at).toBe(stored(W.localDb, W.L.old0).invalid_at);
    expect(old.superseded_by).toBe(W.L.new1);
    expect(Object.keys(tip)).not.toContain('invalid_at');
    expect(Object.keys(tip)).not.toContain('superseded_by');
  });

  test('C2: an ID query for an ACTIVE entry returns it alone; one carrier row; only it is credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callTool({ query: display(W.L.active) }, 'ses_n3', 'msg_n3');
    expect(ids(out.results)).toEqual([W.L.active]);
    expect(out.total_matches).toBe(1);
    expect(out.results[0].score).toBe(1);
    expect(ledger(W.localDb, 'ses_n3')).toEqual([carrierRow(W.L.active, 'msg_n3')]);
    expectCredit(W.localDb, before, [W.L.active]);
  });

  test('C2: an ID query for a SUPERSEDED entry returns it flagged; its carrier row revision is the delivered superseded/invalid one; the successor is NOT credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callTool({ query: display(W.L.old0) }, 'ses_n4', 'msg_n4');
    expect(ids(out.results)).toEqual([W.L.old0]);
    expect(out.results[0]).toMatchObject({
      epistemic_status: 'superseded', invalid_at: stored(W.localDb, W.L.old0).invalid_at, superseded_by: W.L.new1, score: 1,
    });
    expect(ledger(W.localDb, 'ses_n4')).toEqual([carrierRow(W.L.old0, 'msg_n4')]);
    expect(ledger(W.localDb, 'ses_n4')[0].observed_revision).not.toBeNull();
    expectCredit(W.localDb, before, [W.L.old0]); // superseded_by is a pointer, not a delivery
  });

  test('C2: a REMOTE ID query is credited in its HOME database with today\'s plain columns; the local database is untouched', async () => {
    const beforeLocal = snapshot(W.localDb, allLocal());
    const beforeRemote = snapshot(W.remoteDb, allRemote());
    const out = await callTool({ query: remoteDisplay(W.R.active), cross_project: true }, 'ses_n5', 'msg_n5');
    expect(ids(out.results)).toEqual([W.R.active]);
    expect(out.results[0].project_id).toBe(REMOTE_UUID);
    expect(ledger(W.remoteDb, 'ses_n5')).toEqual([plainRow(W.remoteDb, W.R.active)]);
    expect(ledger(W.localDb, 'ses_n5')).toEqual([]);
    expectCredit(W.remoteDb, beforeRemote, [W.R.active]);
    expectCredit(W.localDb, beforeLocal, []);
  });

  test('C2: a REMOTE superseded entry is flagged from the remote database and credited at home only; its remote successor is not credited', async () => {
    const beforeRemote = snapshot(W.remoteDb, allRemote());
    const out = await callTool({ query: remoteDisplay(W.R.old0), cross_project: true }, 'ses_n6', 'msg_n6');
    expect(ids(out.results)).toEqual([W.R.old0]);
    expect(out.results[0]).toMatchObject({
      project_id: REMOTE_UUID, epistemic_status: 'superseded', invalid_at: stored(W.remoteDb, W.R.old0).invalid_at, superseded_by: W.R.new1,
    });
    expect(ledger(W.remoteDb, 'ses_n6')).toEqual([plainRow(W.remoteDb, W.R.old0)]);
    expect(ledger(W.localDb, 'ses_n6')).toEqual([]);
    expectCredit(W.remoteDb, beforeRemote, [W.R.old0]);
  });

  test('an ID that does not resolve behaves exactly like the same build without the lookup: same results, same credit', async () => {
    const query = `${LOCAL_NAME}:99999`;
    const expected = await ordinaryIds({ query });
    expect(expected).toEqual([W.L.decoy]); // non-vacuity: the ordinary search found the decoy
    const before = snapshot(W.localDb, allLocal());
    const out = await callTool({ query }, 'ses_n7', 'msg_n7');
    expect(ids(out.results)).toEqual(expected);
    expect(ledger(W.localDb, 'ses_n7')).toEqual([carrierRow(W.L.decoy, 'msg_n7')]);
    expectCredit(W.localDb, before, [W.L.decoy]);
  });

  test('cross-project include_archived: the local invalidated entry keeps its carrier revision; the remote ones are plain rows at home', async () => {
    const beforeLocal = snapshot(W.localDb, allLocal());
    const beforeRemote = snapshot(W.remoteDb, allRemote());
    // CP-stm-083 U1: this mixed-home credit fixture must name both projects explicitly.
    const out = await callTool({ query: 'delta gamma', cross_project: true, project_ids: [LOCAL_NAME, REMOTE_NAME], include_archived: true }, 'ses_n8', 'msg_n8');
    expect(ids(out.results).sort()).toEqual([W.L.old0, W.L.new1, W.R.old0, W.R.new1].sort());
    expect(ledger(W.localDb, 'ses_n8').sort(byEntry)).toEqual([carrierRow(W.L.old0, 'msg_n8'), carrierRow(W.L.new1, 'msg_n8')].sort(byEntry));
    expect(ledger(W.remoteDb, 'ses_n8').sort(byEntry)).toEqual([plainRow(W.remoteDb, W.R.old0), plainRow(W.remoteDb, W.R.new1)].sort(byEntry));
    expectCredit(W.localDb, beforeLocal, [W.L.old0, W.L.new1]);
    expectCredit(W.remoteDb, beforeRemote, [W.R.old0, W.R.new1]);
  });
});

// ═════════════════════════════════════════════════════════════
// MCP bridge — no carrier: the legacy plain record, with or without the new fields (V32)
// ═════════════════════════════════════════════════════════════

describe('MCP bridge — no carrier, no revision: the legacy plain record for active and invalidated results alike', () => {
  test('an ordinary search of an ACTIVE entry: plain row (carrier, revision and saved all NULL); only that entry credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callBridge({ query: 'omega' }, 'ses_b1');
    expect(ids(out.results as unknown as Row[])).toEqual([W.L.active]);
    expect(ledger(W.localDb, 'ses_b1')).toEqual([plainRow(W.localDb, W.L.active)]);
    expectCredit(W.localDb, before, [W.L.active]);
  });

  test('an include_archived search that returns an INVALIDATED local entry: still a plain row — NULL revision, no carrier', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callBridge({ query: 'delta', include_archived: true }, 'ses_b2');
    expect(ids(out.results as unknown as Row[]).sort()).toEqual([W.L.old0, W.L.new1].sort());
    const rows = ledger(W.localDb, 'ses_b2').sort(byEntry);
    expect(rows).toEqual([plainRow(W.localDb, W.L.old0), plainRow(W.localDb, W.L.new1)].sort(byEntry));
    for (const row of rows) expect([row.carrier_message_id, row.observed_revision, row.carrier_saved]).toEqual([null, null, null]);
    expectCredit(W.localDb, before, [W.L.old0, W.L.new1]);
  });

  test('C5: the raw bridge results DO carry the status and validity fields — so the plain rows above are not a vacuous "nothing to record"', async () => {
    const out = await callBridge({ query: 'delta', include_archived: true }, 'ses_b3');
    const rows = out.results as unknown as Row[];
    const old = rows.find(r => r.entry_id === W.L.old0)!;
    const tip = rows.find(r => r.entry_id === W.L.new1)!;
    expect(old).toMatchObject({ epistemic_status: 'superseded', invalid_at: stored(W.localDb, W.L.old0).invalid_at, superseded_by: W.L.new1 });
    expect(tip.epistemic_status).toBe('asserted');
    expect(Object.keys(tip)).not.toContain('invalid_at');
    // and the ledger still holds no revision for either
    expect(ledger(W.localDb, 'ses_b3').every(row => row.observed_revision === null && row.carrier_message_id === null)).toBe(true);
  });

  test('C2: an ID query for an ACTIVE entry returns it alone; plain row; only it credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callBridge({ query: display(W.L.active) }, 'ses_b4');
    expect(ids(out.results as unknown as Row[])).toEqual([W.L.active]);
    expect(out.total_matches).toBe(1);
    expect(ledger(W.localDb, 'ses_b4')).toEqual([plainRow(W.localDb, W.L.active)]);
    expectCredit(W.localDb, before, [W.L.active]);
  });

  test('C2: an ID query for a SUPERSEDED entry returns it flagged with its raw status fields — and still logs a plain row with a NULL revision; the successor is not credited', async () => {
    const before = snapshot(W.localDb, allLocal());
    const out = await callBridge({ query: display(W.L.old0) }, 'ses_b5');
    const rows = out.results as unknown as Row[];
    expect(ids(rows)).toEqual([W.L.old0]);
    expect(rows[0]).toMatchObject({ epistemic_status: 'superseded', invalid_at: stored(W.localDb, W.L.old0).invalid_at, superseded_by: W.L.new1 });
    const logged = ledger(W.localDb, 'ses_b5');
    expect(logged).toEqual([plainRow(W.localDb, W.L.old0)]);
    expect(logged[0].observed_revision).toBeNull(); // the extra fields must not make the bridge a carrier
    expect(logged[0].carrier_message_id).toBeNull();
    expectCredit(W.localDb, before, [W.L.old0]);
  });

  test('C2: a REMOTE ID query through the bridge is credited at home with the plain columns; the local database is untouched', async () => {
    const beforeLocal = snapshot(W.localDb, allLocal());
    const beforeRemote = snapshot(W.remoteDb, allRemote());
    const out = await callBridge({ query: remoteDisplay(W.R.old0), cross_project: true }, 'ses_b6');
    const rows = out.results as unknown as Row[];
    expect(ids(rows)).toEqual([W.R.old0]);
    expect(rows[0]).toMatchObject({ project_id: REMOTE_UUID, epistemic_status: 'superseded', superseded_by: W.R.new1 });
    expect(ledger(W.remoteDb, 'ses_b6')).toEqual([plainRow(W.remoteDb, W.R.old0)]);
    expect(ledger(W.localDb, 'ses_b6')).toEqual([]);
    expectCredit(W.remoteDb, beforeRemote, [W.R.old0]);
    expectCredit(W.localDb, beforeLocal, []);
  });

  test('an ID that does not resolve behaves exactly like the same build without the lookup: same results, same plain credit', async () => {
    const query = `${LOCAL_NAME}:99999`;
    const expected = await ordinaryIds({ query });
    expect(expected).toEqual([W.L.decoy]);
    const before = snapshot(W.localDb, allLocal());
    const out = await callBridge({ query }, 'ses_b7');
    expect(ids(out.results as unknown as Row[])).toEqual(expected);
    expect(ledger(W.localDb, 'ses_b7')).toEqual([plainRow(W.localDb, W.L.decoy)]);
    expectCredit(W.localDb, before, [W.L.decoy]);
  });

  test('cross-project include_archived: every row, local and remote, is plain', async () => {
    const beforeLocal = snapshot(W.localDb, allLocal());
    const beforeRemote = snapshot(W.remoteDb, allRemote());
    const out = await callBridge({ query: 'delta gamma', cross_project: true, project_ids: [LOCAL_NAME, REMOTE_NAME], include_archived: true }, 'ses_b8');
    expect(ids(out.results as unknown as Row[]).sort()).toEqual([W.L.old0, W.L.new1, W.R.old0, W.R.new1].sort());
    expect(ledger(W.localDb, 'ses_b8').sort(byEntry)).toEqual([plainRow(W.localDb, W.L.old0), plainRow(W.localDb, W.L.new1)].sort(byEntry));
    expect(ledger(W.remoteDb, 'ses_b8').sort(byEntry)).toEqual([plainRow(W.remoteDb, W.R.old0), plainRow(W.remoteDb, W.R.new1)].sort(byEntry));
    expectCredit(W.localDb, beforeLocal, [W.L.old0, W.L.new1]);
    expectCredit(W.remoteDb, beforeRemote, [W.R.old0, W.R.new1]);
  });
});

// ═════════════════════════════════════════════════════════════
// The two routes deliver the same rows; they differ only in what they record
// ═════════════════════════════════════════════════════════════

describe('tool and bridge return the same result rows for the same request', () => {
  // A ranked text search scores with the caller's session index (importance decay), which the two routes
  // derive differently, so its `score` is compared by neither; every other field is. ID and metadata
  // results have fixed or absent scores and are compared whole.
  const CASES: Array<[string, boolean, () => Record<string, unknown>]> = [
    ['C2 active local', false, () => ({ query: display(W.L.active) })],
    ['C2 superseded local', false, () => ({ query: display(W.L.old0) })],
    ['C2 remote superseded', false, () => ({ query: remoteDisplay(W.R.old0), cross_project: true })],
    ['ordinary include_archived (score aside)', true, () => ({ query: 'delta', include_archived: true })],
    ['metadata-only include_archived', false, () => ({ section: 'delta', include_archived: true })],
  ];
  const view = (rows: Row[], ranked: boolean): Row[] =>
    rows.map(row => { const { score, ...rest } = row; return ranked ? rest : row; })
      .sort((a, b) => ((a.entry_id as string) < (b.entry_id as string) ? -1 : 1));
  for (const [label, ranked, args] of CASES) {
    test(label, async () => {
      const viaTool = await callTool(args(), `ses_p_tool_${label}`, `msg_p_${label}`);
      const viaBridge = JSON.parse(JSON.stringify(await callBridge(args(), `ses_p_bridge_${label}`))) as { results: Row[]; total_matches: number };
      expect(viaTool.results.length).toBeGreaterThan(0);
      expect(view(viaBridge.results, ranked)).toEqual(view(viaTool.results, ranked));
      expect(viaBridge.total_matches).toBe(viaTool.total_matches);
    });
  }
});
