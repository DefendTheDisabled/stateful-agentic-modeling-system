/**
 * CP-stm-081 Phase 1 — C2 whole-query entry-ID lookup and C5 result status / successor fields,
 * exercised at the `hybridSearch` layer over output of the REAL writers.
 *
 * Author: Assistant-Sonnet 2026-10-11T22:19-05:00 — coauthored for Partner-GPT (ses_ed1ff25e2ffegFPSB7Vpu38kI3),
 * who directs the implementation for Principal-Opus (ses_ed2300fb8ffemtPE4o05VTgpCs). Written against the
 * CP-stm-081 v0.3.6 contract (§3 C2, C5, C6; DD7, DD9) and review reasons G10, G11 (Associate-GPT) and N6
 * (Associate-Fresh), test-first. Independent final audit of these tests belongs to Principal.
 *
 * What the fixtures are (the classification asked for by Partner-GPT):
 *   - ORDINARY WRITER HISTORY: every supersession, merge and derivation below is produced by
 *     `writeEntry` / `supersedeEntry` / `mergeEntries` themselves. The one fixture convention borrowed from
 *     tests/write/tools.test.ts is back-dating `created_at` so a source passes the writers' own 48-hour
 *     merge-protection window. No `state_history`, `state_lineage` or audit row is ever written by hand.
 *   - RAW ROWS (data states, not histories): a retired-type row and legacy name-prefixed rows are inserted
 *     directly, because no writer creates them today (writers reject the retired type; name-prefixed IDs
 *     predate UUID identity).
 *   - MALFORMED / TARGETED CORRUPTION, every one labelled "MALFORMED" in its test name and fixture comment:
 *     a second successor (lost supersede race), a cycle, a retired or invalidated tip, an invalidated entry
 *     with no replacement, a derivation source invalidated outside any ordinary writer, and a merged source
 *     that also has an explicit supersedes_id successor. Each is a small targeted UPDATE on rows an ordinary
 *     writer produced (columns of state_entries only); none invents a history, lineage or audit row.
 *
 * Decoys: ONE entry per project (`decoy`) carries every identity token that the ID-shaped queries below
 * contain, so an ordinary text search for any of them returns something. That keeps "equal to the same
 * build with recognition disabled" from being satisfied by two empty results.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/read/cp081-address-results.test.ts
 * Raw `bun test` fails closed.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import type { DeliveredEntryState, SearchTuning } from '../../src/read/search.js';
import { mergeEntries, supersedeEntry, writeEntry } from '../../src/write/tools.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import type {
  MergeInput, SearchInput, SearchOutput, SessionContext, SupersedeInput, WriteInput,
} from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── Identities ──────────────────────────────────────────────

const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000a001';
const LOCAL_ID = 'cp081-local'; // project_meta.project_id, and the search context's project_id
const LOCAL_NAME = 'cp081-local-name'; // project_meta.project_name — the display-form prefix
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000b002';
const REMOTE_NAME = 'cp081-remote';
const OTHER_UUID = 'c0810000-0000-4000-8000-00000000c003';
const OTHER_NAME = 'cp081-other';
const DUP_A_UUID = 'c0810000-0000-4000-8000-00000000d004';
const DUP_B_UUID = 'c0810000-0000-4000-8000-00000000d005';
const DUP_NAME = 'cp081-dup';
const INACTIVE_UUID = 'c0810000-0000-4000-8000-00000000e006';
const INACTIVE_NAME = 'cp081-inactive';
const GHOST_UUID = 'c0810000-0000-4000-8000-00000000f007';
const GHOST_NAME = 'cp081-ghost';
const CLASH_UUID = 'c0810000-0000-4000-8000-00000000a008';
const STALE_UUID = 'c0810000-0000-4000-8000-00000000a009';

const CONTEXT = { session_index: 25, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID };

/** Every identity token an ID-shaped query below contains, so the decoy answers any of them as text. */
const TOKEN_SOUP = [
  LOCAL_ID, LOCAL_NAME, REMOTE_NAME, OTHER_NAME, DUP_NAME, INACTIVE_NAME, GHOST_NAME,
  LOCAL_UUID, REMOTE_UUID, OTHER_UUID, DUP_A_UUID, DUP_B_UUID, INACTIVE_UUID, GHOST_UUID, CLASH_UUID,
].join(' ');

type Row = Record<string, unknown>;
/** `idLookup` is added by CP-stm-081 C1; widened here so this file typechecks before and after it lands. */
type Tuning = Partial<SearchTuning> & { idLookup?: boolean };
const OFF: Tuning = { idLookup: false };

const WRITER: SessionContext = {
  session_id: 'ses_cp081_fixture', project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-11T22:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

// ─── Result shapes (contract: CP §3 C2 / C5) ─────────────────

const QUERY_KEYS = ['entry_id', 'type', 'section', 'title', 'content', 'score', 'highlight', 'project_id', 'confidence', 'staleness_days'];
const METADATA_KEYS = ['entry_id', 'type', 'section', 'title', 'content', 'project_id', 'confidence', 'staleness_days'];
const C5_STATUS = ['epistemic_status'];
const C5_ARCHIVED = ['invalid_at'];
const C5_TIP = ['superseded_by'];

function expectKeys(row: Row, ...groups: string[][]): void {
  // A REMOTE metadata-only row has carried `score: undefined` since CP-029 (the merge writes `remoteScore || r.score`
  // over a row that has no score): a pre-existing key with no value, invisible once serialized, not a C5 matter.
  // CP-stm-087 A1: every result now ends with exactly `class`, `overlays`; the C2/C5 groups below cover the rest.
  expect(Object.keys(row).slice(-2)).toEqual(['class', 'overlays']);
  const keys = Object.keys(row).filter(key => !(key === 'score' && row[key] === undefined) && key !== 'class' && key !== 'overlays');
  expect(keys.sort()).toEqual([...new Set(groups.flat())].sort());
}

// ─── Fixture helpers ─────────────────────────────────────────

const seqOf = (entryId: string): string => entryId.slice(entryId.lastIndexOf(':') + 1);
const display = (entryId: string): string => `${LOCAL_NAME}:${seqOf(entryId)}`;
const byProjectId = (entryId: string): string => `${LOCAL_ID}:${seqOf(entryId)}`;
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

/** ORDINARY WRITER: sams_write. `skip_audn` so identical-ish content never reinforces instead of creating. */
async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, {
    type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input,
  } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}

/** ORDINARY WRITER: sams_supersede. Writes supersedes_id AND a state_lineage row to the one successor. */
async function supersede(db: Database, entryId: string, newContent: string): Promise<string> {
  const out = await supersedeEntry(
    db, { entry_id: entryId, new_content: newContent, reason: 'cp081 fixture supersession' } as SupersedeInput, null, WRITER,
  );
  return out.new_entry_id;
}

/** Fixture convention (tests/write/tools.test.ts): pass the writers' own 48-hour merge-protection window. */
function age(db: Database, ...entryIds: string[]): void {
  const stmt = db.prepare("UPDATE state_entries SET created_at = datetime('now', '-3 days'), modified_at = datetime('now', '-3 days') WHERE entry_id = ?");
  for (const id of entryIds) stmt.run(id);
}

/** ORDINARY WRITER: sams_merge (sources aged first). Leaves lineage rows and DELETE audit rows, no supersedes_id. */
async function merge(db: Database, entryIds: string[], content: string): Promise<string> {
  age(db, ...entryIds);
  const out = await mergeEntries(db, { content, source_entry_ids: entryIds } as MergeInput, null, WRITER);
  return out.new_entry_id;
}

function rowId(db: Database, entryId: string): number {
  const row = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId);
  if (!row) throw new Error(`fixture: no row ${entryId}`);
  return row.id;
}

/** RAW ROW (a data state, not a history): inserted directly because no writer creates it. Neutral title/content. */
function rawInsert(db: Database, entryId: string, type: string, title: string, content: string, section = 'raw'): number {
  return db.query<{ id: number }, [string, string, string, string, string]>(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section, actor_type, confidence, epistemic_status, injection_priority,
      storage_strength, retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
      created_at, modified_at
    ) VALUES (?, ?, ?, ?, ?, 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 1.0, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
    RETURNING id`).get(entryId, type, title, content, section)!.id;
}

/** MALFORMED / TARGETED CORRUPTION: no ordinary writer invalidates an entry without a replacement. */
function invalidateWithoutReplacement(db: Database, entryId: string, status = 'superseded'): void {
  db.prepare(
    "UPDATE state_entries SET invalid_at = datetime('now'), expired_at = datetime('now'), epistemic_status = ?, injection_priority = 'ARCHIVE' WHERE entry_id = ?",
  ).run(status, entryId);
}

/** MALFORMED / TARGETED CORRUPTION: point one entry's supersedes_id at another's row. */
function setSupersedesId(db: Database, entryId: string, predecessorEntryId: string): void {
  db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?').run(rowId(db, predecessorEntryId), entryId);
}

interface StoredRow {
  entry_id: string; type: string; section: string | null; title: string | null; content: string;
  confidence: number; epistemic_status: string; invalid_at: string | null;
}
function stored(db: Database, entryId: string): StoredRow {
  const row = db.query<StoredRow, [string]>(
    'SELECT entry_id, type, section, title, content, confidence, epistemic_status, invalid_at FROM state_entries WHERE entry_id = ?',
  ).get(entryId);
  if (!row) throw new Error(`fixture: no stored row ${entryId}`);
  return row;
}

function count(db: Database, sql: string, ...params: Array<string | number>): number {
  return db.query<{ n: number }, Array<string | number>>(sql).get(...params)!.n;
}

// ─── The world (built once; every test below only reads it) ──

interface World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  localDb: Database;
  remoteDb: Database;
  otherDb: Database;
  dupADb: Database;
  dupBDb: Database;
  fedDb: Database;
  L: Record<string, string>; // local entry IDs, stored form
  R: Record<string, string>; // REMOTE project entry IDs, stored form
  O: Record<string, string>; // other projects' entry IDs
}

let W: World;

async function buildWorld(): Promise<World> {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };

  // ── local project (in-memory: the federation never needs its database path) ──
  const localDir = dir('cp081-local-');
  const localDb = createTestDb().db;
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_NAME, 100);
  const L: Record<string, string> = {};

  L.decoy = await create(localDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });

  // psi cluster: facets for the filter matrix, and one entry per epistemic status
  L.target = await create(localDb, {
    title: 'Psi ledger target', section: 'psi', tags: ['psi', 'ledger'], confidence: 0.9, epistemic_status: 'verified',
    subject_type: 'tool', subject_id: 'psi-ledger', on_behalf_of_actor_id: 'author-one',
    content: 'Psi ledger reconciliation procedure for the addressed entry',
  });
  L.hypothesis = await create(localDb, { title: 'Psi hypothesis', section: 'psi', tags: ['psi'], epistemic_status: 'hypothesis', content: 'Psi hypothesis body' });
  L.disputed = await create(localDb, { title: 'Psi disputed', section: 'psi', tags: ['psi'], epistemic_status: 'disputed', content: 'Psi disputed body' });
  L.decision = await create(localDb, { type: 'decision', title: 'Psi decision', section: 'psi', tags: ['psi'], content: 'Psi decision body' });

  // RAW ROWS (data states)
  L.retired = `${LOCAL_UUID}:900`;
  rawInsert(localDb, L.retired, 'context_consolidated', 'Retired row', 'Retired body');
  L.legacy = `${LOCAL_NAME}:700`; // pre-UUID name-prefixed physical entry_id, no UUID twin
  rawInsert(localDb, L.legacy, 'observation', 'Legacy row', 'Legacy physical row body');
  L.twin = await create(localDb, { title: 'Twin base', section: 'raw', tags: ['twin'], content: 'Twin base body' });
  L.twinLegacy = `${LOCAL_NAME}:${seqOf(L.twin)}`; // a legacy name-prefixed row claiming the SAME display ID
  rawInsert(localDb, L.twinLegacy, 'observation', 'Twin legacy row', 'Twin legacy body');

  // ── ORDINARY WRITER HISTORIES ──
  // direct supersession: supersedes_id AND a lineage row to the same successor
  L.d0 = await create(localDb, { title: 'Delta original', section: 'delta', tags: ['delta'], confidence: 0.9, content: 'Delta original statement' });
  L.d1 = await supersede(localDb, L.d0, 'Delta replacement statement');
  // chain: the first successor is itself superseded
  L.k0 = await create(localDb, { title: 'Kappa first', section: 'kappa', tags: ['kappa'], content: 'Kappa first statement' });
  L.k1 = await supersede(localDb, L.k0, 'Kappa second statement');
  L.k2 = await supersede(localDb, L.k1, 'Kappa third statement');
  // merge: lineage rows and DELETE audit rows, no supersedes_id
  L.m1 = await create(localDb, { title: 'Lambda one', section: 'lambda', tags: ['lambda'], content: 'Lambda part one statement' });
  L.m2 = await create(localDb, { title: 'Lambda two', section: 'lambda', tags: ['lambda'], content: 'Lambda part two statement' });
  L.mm = await merge(localDb, [L.m1, L.m2], 'Lambda combined statement');
  // merge, then the merged entry is superseded
  L.ms1 = await create(localDb, { title: 'Mu one', section: 'mu', tags: ['mu'], content: 'Mu part one statement' });
  L.ms2 = await create(localDb, { title: 'Mu two', section: 'mu', tags: ['mu'], content: 'Mu part two statement' });
  L.msm = await merge(localDb, [L.ms1, L.ms2], 'Mu combined statement');
  L.msn = await supersede(localDb, L.msm, 'Mu final statement');
  // supersession, then the successor is merged away
  L.nu0 = await create(localDb, { title: 'Nu original', section: 'nu', tags: ['nu'], content: 'Nu original statement' });
  L.nu1 = await supersede(localDb, L.nu0, 'Nu middle statement');
  L.nu2 = await create(localDb, { title: 'Nu sibling', section: 'nu', tags: ['nu'], content: 'Nu sibling statement' });
  L.num = await merge(localDb, [L.nu1, L.nu2], 'Nu merged statement');
  // derivation (sams_write with source_entry_id) from a source that is LATER superseded
  L.o0 = await create(localDb, { title: 'Omicron source', section: 'omicron', tags: ['omicron'], content: 'Omicron source statement' });
  L.oChild = await create(localDb, { title: 'Omicron derived', section: 'omicron', tags: ['omicron'], content: 'Omicron derived note', source_entry_id: L.o0 });
  L.o1 = await supersede(localDb, L.o0, 'Omicron replacement statement');
  // derivation from a source that is LATER merged
  L.p1 = await create(localDb, { title: 'Pi one', section: 'pi', tags: ['pi'], content: 'Pi source one statement' });
  L.pChild = await create(localDb, { title: 'Pi derived', section: 'pi', tags: ['pi'], content: 'Pi derived note', source_entry_id: L.p1 });
  L.p2 = await create(localDb, { title: 'Pi two', section: 'pi', tags: ['pi'], content: 'Pi source two statement' });
  L.pm = await merge(localDb, [L.p1, L.p2], 'Pi combined statement');

  // ── MALFORMED / TARGETED CORRUPTION (each is one UPDATE on a row an ordinary writer produced) ──
  // MALFORMED: a second successor — what a lost supersede race would leave (G10: no schema-backed one-successor invariant)
  L.f0 = await create(localDb, { title: 'Rho original', section: 'rho', tags: ['rho'], content: 'Rho original statement' });
  L.f1 = await supersede(localDb, L.f0, 'Rho first replacement statement');
  L.f2 = await create(localDb, { title: 'Rho rival', section: 'rho', tags: ['rho'], content: 'Rho second replacement statement' });
  setSupersedesId(localDb, L.f2, L.f0);
  // MALFORMED: ambiguity at the SECOND step of a chain g0 → g1 → {g3, g2}
  L.g0 = await create(localDb, { title: 'Sigma original', section: 'sigma', tags: ['sigma'], content: 'Sigma original statement' });
  L.g1 = await supersede(localDb, L.g0, 'Sigma middle statement');
  L.g3 = await supersede(localDb, L.g1, 'Sigma tip statement');
  L.g2 = await create(localDb, { title: 'Sigma rival', section: 'sigma', tags: ['sigma'], content: 'Sigma rival statement' });
  setSupersedesId(localDb, L.g2, L.g1);
  // MALFORMED: a cycle between two invalidated entries
  L.h0 = await create(localDb, { title: 'Tau one', section: 'tau', tags: ['tau'], content: 'Tau one statement' });
  L.h1 = await create(localDb, { title: 'Tau two', section: 'tau', tags: ['tau'], content: 'Tau two statement' });
  invalidateWithoutReplacement(localDb, L.h0);
  invalidateWithoutReplacement(localDb, L.h1);
  setSupersedesId(localDb, L.h1, L.h0);
  setSupersedesId(localDb, L.h0, L.h1);
  // MALFORMED: the replacement's type was later retired
  L.u0 = await create(localDb, { title: 'Upsilon original', section: 'upsilon', tags: ['upsilon'], content: 'Upsilon original statement' });
  L.u1 = await supersede(localDb, L.u0, 'Upsilon replacement statement');
  localDb.prepare("UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?").run(L.u1);
  // MALFORMED: the replacement was itself invalidated with no replacement of its own
  L.q0 = await create(localDb, { title: 'Phi original', section: 'phi', tags: ['phi'], content: 'Phi original statement' });
  L.q1 = await supersede(localDb, L.q0, 'Phi replacement statement');
  invalidateWithoutReplacement(localDb, L.q1);
  // MALFORMED: invalidated with no replacement and no lineage at all
  L.n0 = await create(localDb, { title: 'Chi orphan', section: 'chi', tags: ['chi'], content: 'Chi orphan statement' });
  invalidateWithoutReplacement(localDb, L.n0);
  // MALFORMED (invalidation only): a derivation source invalidated outside any ordinary writer.
  // The derivation lineage row itself is the writer's.
  L.x0 = await create(localDb, { title: 'Xi source', section: 'xi', tags: ['xi'], content: 'Xi source statement' });
  L.xChild = await create(localDb, { title: 'Xi derived', section: 'xi', tags: ['xi'], content: 'Xi derived note', source_entry_id: L.x0 });
  invalidateWithoutReplacement(localDb, L.x0);
  // MALFORMED: a source that was merged (proven by the writer's audit row) AND carries an explicit supersedes_id
  // successor. The CP walks supersedes_id first and lineage only when there is none.
  L.w1 = await create(localDb, { title: 'Omega one', section: 'omega', tags: ['omega'], content: 'Omega part one statement' });
  L.w2 = await create(localDb, { title: 'Omega two', section: 'omega', tags: ['omega'], content: 'Omega part two statement' });
  L.wm = await merge(localDb, [L.w1, L.w2], 'Omega combined statement');
  L.wy = await create(localDb, { title: 'Omega rival', section: 'omega', tags: ['omega'], content: 'Omega explicit successor statement' });
  setSupersedesId(localDb, L.wy, L.w1);

  // ── REMOTE project (file database; opened read-only by search) ──
  const remoteDir = dir('cp081-remote-');
  const remoteDb = openProjectDb(remoteDir);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  const R: Record<string, string> = {};
  // Retired-type filler rows (never surface in any search) align the next row's integer id with local d0's,
  // so a successor lookup run against the WRONG database would find d0's successor for a remote orphan.
  const collideId = rowId(localDb, L.d0);
  for (let i = 1; i < collideId; i += 1) rawInsert(remoteDb, `${REMOTE_UUID}:filler-${i}`, 'context_consolidated', 'Filler', 'Filler body', 'filler');
  R.collide = await create(remoteDb, { title: 'Eta orphan', section: 'eta', tags: ['eta'], content: 'Eta orphan statement' });
  invalidateWithoutReplacement(remoteDb, R.collide); // MALFORMED (targeted): remote orphan
  R.decoy = await create(remoteDb, { title: 'Decoy token soup', section: 'decoy', tags: ['decoy'], content: `Token soup for ordinary search: ${TOKEN_SOUP}` });
  R.active = await create(remoteDb, { title: 'Beta ledger', section: 'beta', tags: ['beta'], epistemic_status: 'verified', content: 'Beta ledger settlement procedure' });
  R.hypothesis = await create(remoteDb, { title: 'Beta hypothesis', section: 'beta', tags: ['beta'], epistemic_status: 'hypothesis', content: 'Beta hypothesis body' });
  R.s0 = await create(remoteDb, { title: 'Gamma original', section: 'gamma', tags: ['gamma'], content: 'Gamma original statement' });
  R.s1 = await supersede(remoteDb, R.s0, 'Gamma replacement statement');
  R.m1 = await create(remoteDb, { title: 'Theta one', section: 'theta', tags: ['theta'], content: 'Theta part one statement' });
  R.m2 = await create(remoteDb, { title: 'Theta two', section: 'theta', tags: ['theta'], content: 'Theta part two statement' });
  R.mm = await merge(remoteDb, [R.m1, R.m2], 'Theta combined statement');
  R.retired = `${REMOTE_UUID}:900`;
  rawInsert(remoteDb, R.retired, 'context_consolidated', 'Retired row', 'Retired body');

  // ── a second ordinary remote, two projects sharing one name, an inactive project, a ghost ──
  const O: Record<string, string> = {};
  const otherDb = openProjectDb(dir('cp081-other-'));
  dbs.push(otherDb);
  seedMeta(otherDb, OTHER_UUID, OTHER_NAME, OTHER_NAME, 0);
  O.a = await create(otherDb, { title: 'Epsilon note', section: 'epsilon', tags: ['epsilon'], content: 'Epsilon note body' });

  const dupADb = openProjectDb(dir('cp081-dup-a-'));
  dbs.push(dupADb);
  seedMeta(dupADb, DUP_A_UUID, DUP_NAME, DUP_NAME, 4);
  O.dupA = await create(dupADb, { title: 'Zeta first', section: 'zeta', tags: ['zeta'], content: 'Zeta first note' });
  const dupBDb = openProjectDb(dir('cp081-dup-b-'));
  dbs.push(dupBDb);
  seedMeta(dupBDb, DUP_B_UUID, DUP_NAME, DUP_NAME, 4);
  O.dupB = await create(dupBDb, { title: 'Zeta second', section: 'zeta', tags: ['zeta'], content: 'Zeta second note' });

  const inactiveDb = openProjectDb(dir('cp081-inactive-'));
  dbs.push(inactiveDb);
  seedMeta(inactiveDb, INACTIVE_UUID, INACTIVE_NAME, INACTIVE_NAME, 4);
  O.inactive = await create(inactiveDb, { title: 'Iota note', section: 'iota', tags: ['iota'], content: 'Iota note body' });

  // ── federation ──
  const fedDb = openFederation(dir('cp081-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_NAME);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);
  registerProject(fedDb, OTHER_UUID, dirs.find(d => d.includes('cp081-other-'))!, OTHER_NAME);
  registerProject(fedDb, DUP_A_UUID, dirs.find(d => d.includes('cp081-dup-a-'))!, DUP_NAME);
  registerProject(fedDb, DUP_B_UUID, dirs.find(d => d.includes('cp081-dup-b-'))!, DUP_NAME);
  registerProject(fedDb, INACTIVE_UUID, dirs.find(d => d.includes('cp081-inactive-'))!, INACTIVE_NAME);
  fedDb.prepare('UPDATE projects SET active = 0 WHERE id = ?').run(INACTIVE_UUID);
  registerProject(fedDb, GHOST_UUID, dir('cp081-ghost-'), GHOST_NAME); // registered, but its directory holds no database
  registerProject(fedDb, STALE_UUID, dir('cp081-stale-'), OTHER_NAME); // a RETIRED registry row sharing OTHER's name
  fedDb.prepare('UPDATE projects SET active = 0 WHERE id = ?').run(STALE_UUID);
  for (const [group, member] of [['cp081-group-remote', REMOTE_UUID], ['cp081-group-other', OTHER_UUID]] as const) {
    fedDb.prepare('INSERT INTO project_groups (name, description) VALUES (?, ?)').run(group, group);
    const groupId = fedDb.query<{ id: number }, [string]>('SELECT id FROM project_groups WHERE name = ?').get(group)!.id;
    fedDb.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(groupId, member);
  }

  return { dirs, dbs, localDir, localDb, remoteDb, otherDb, dupADb, dupBDb, fedDb, L, R, O };
}

beforeAll(async () => { W = await buildWorld(); });

afterAll(() => {
  for (const db of W.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or already closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  Bun.sleepSync(50);
  for (const d of W.dirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ─── Search harness ──────────────────────────────────────────

interface RunOpts { fed?: Database | null; tuning?: Tuning; provider?: MockEmbeddingProvider | null; vec?: boolean }
interface Run { out: SearchOutput; rows: Row[]; ids: string[]; delivery: Array<[string, DeliveredEntryState]> }

async function run(input: SearchInput, o: RunOpts = {}): Promise<Run> {
  const delivery = new Map<string, DeliveredEntryState>();
  const out = await hybridSearch(
    W.localDb, input, o.provider ?? null, CONTEXT, o.vec ?? false,
    o.fed === undefined ? W.fedDb : o.fed, undefined, delivery, o.tuning,
  );
  const rows = out.results as unknown as Row[];
  return { out, rows, ids: rows.map(r => r.entry_id as string), delivery: [...delivery.entries()] };
}

/** Recognized: exactly the addressed entry, score 1, total 1, no breakdown. Returns its row. */
async function expectAddressed(
  query: string, target: string, o: RunOpts & { input?: Partial<SearchInput> } = {},
): Promise<Row> {
  const r = await run({ query, ...(o.input ?? {}) } as SearchInput, o);
  expect(r.ids).toEqual([target]);
  expect(r.out.total_matches).toBe(1);
  expect(r.rows[0].score).toBe(1);
  expect(Object.keys(r.rows[0])).not.toContain('scoring_breakdown');
  return r.rows[0];
}

/**
 * Not recognized: output and delivery map EXACTLY equal the same build with `tuning.idLookup = false`,
 * the addressed entry is not among the results, and (unless told otherwise) the ordinary search found
 * something, so equality is not two empty results.
 */
async function expectOrdinary(
  input: SearchInput, o: RunOpts & { target?: string | string[]; nonEmpty?: boolean } = {},
): Promise<Run> {
  const enabled = await run(input, o);
  const disabled = await run(input, { ...o, tuning: { ...(o.tuning ?? {}), ...OFF } });
  expect(enabled.out).toEqual(disabled.out);
  expect(enabled.delivery).toEqual(disabled.delivery);
  if (o.nonEmpty !== false) expect(disabled.ids.length).toBeGreaterThan(0);
  for (const t of [o.target ?? []].flat()) expect(enabled.ids).not.toContain(t);
  return enabled;
}

// ═════════════════════════════════════════════════════════════
// Fixture controls — the histories are what the tests claim (no C2/C5 involved; these pass before the work)
// ═════════════════════════════════════════════════════════════

describe('fixture controls — ordinary writer histories', () => {
  const successors = (db: Database, entryId: string): number =>
    count(db, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?', rowId(db, entryId));
  const lineage = (db: Database, source: string, synthesized: string): number =>
    count(db, 'SELECT COUNT(*) AS n FROM state_lineage WHERE source_state_entry_id = ? AND synthesized_state_entry_id = ?', rowId(db, source), rowId(db, synthesized));
  const mergedInto = (db: Database, source: string, target: string): number =>
    count(db, "SELECT COUNT(*) AS n FROM write_audit_log WHERE action = 'DELETE' AND target_state_entry_id = ? AND decision_reason = ?", rowId(db, source), `Merged into ${target}`);
  const distinctLineageTargets = (db: Database, source: string): number =>
    count(db, 'SELECT COUNT(DISTINCT synthesized_state_entry_id) AS n FROM state_lineage WHERE source_state_entry_id = ?', rowId(db, source));

  test('direct supersession writes BOTH links to the one successor (supersedes_id and a lineage row), halves confidence, invalidates', () => {
    expect(successors(W.localDb, W.L.d0)).toBe(1);
    expect(lineage(W.localDb, W.L.d0, W.L.d1)).toBe(1);
    const old = stored(W.localDb, W.L.d0);
    expect(old.epistemic_status).toBe('superseded');
    expect(old.invalid_at).not.toBeNull();
    expect(old.confidence).toBeCloseTo(0.45, 10);
    expect(stored(W.localDb, W.L.d1).invalid_at).toBeNull();
  });

  test('a chain: k0 → k1 → k2, the first successor is itself invalidated', () => {
    expect(successors(W.localDb, W.L.k0)).toBe(1);
    expect(successors(W.localDb, W.L.k1)).toBe(1);
    expect(stored(W.localDb, W.L.k1).invalid_at).not.toBeNull();
    expect(stored(W.localDb, W.L.k2).invalid_at).toBeNull();
  });

  test('a merge leaves lineage rows and DELETE audit rows, and NO supersedes_id successor', () => {
    for (const source of [W.L.m1, W.L.m2]) {
      expect(successors(W.localDb, source)).toBe(0);
      expect(lineage(W.localDb, source, W.L.mm)).toBe(1);
      expect(mergedInto(W.localDb, source, W.L.mm)).toBe(1);
      expect(stored(W.localDb, source).epistemic_status).toBe('superseded');
      expect(stored(W.localDb, source).invalid_at).not.toBeNull();
    }
    expect(stored(W.localDb, W.L.mm).invalid_at).toBeNull();
  });

  test('merge → supersede and supersede → merge: each step uses its own mechanism', () => {
    for (const source of [W.L.ms1, W.L.ms2]) expect(mergedInto(W.localDb, source, W.L.msm)).toBe(1);
    expect(successors(W.localDb, W.L.msm)).toBe(1);
    expect(successors(W.localDb, W.L.nu0)).toBe(1);
    expect(successors(W.localDb, W.L.nu1)).toBe(0);
    expect(mergedInto(W.localDb, W.L.nu1, W.L.num)).toBe(1);
    expect(mergedInto(W.localDb, W.L.nu2, W.L.num)).toBe(1);
  });

  test('derivation (sams_write source_entry_id) leaves a lineage row and leaves the source ACTIVE', () => {
    expect(lineage(W.localDb, W.L.o0, W.L.oChild)).toBe(1);
    expect(lineage(W.localDb, W.L.p1, W.L.pChild)).toBe(1);
    expect(lineage(W.localDb, W.L.x0, W.L.xChild)).toBe(1);
  });

  test('derivation THEN supersede: the source has two DISTINCT lineage targets but ONE supersedes_id successor (N6)', () => {
    expect(distinctLineageTargets(W.localDb, W.L.o0)).toBe(2);
    expect(successors(W.localDb, W.L.o0)).toBe(1);
    expect(lineage(W.localDb, W.L.o0, W.L.o1)).toBe(1);
  });

  test('derivation THEN merge: two DISTINCT lineage targets, only one proven by a DELETE audit row', () => {
    expect(distinctLineageTargets(W.localDb, W.L.p1)).toBe(2);
    expect(successors(W.localDb, W.L.p1)).toBe(0);
    expect(mergedInto(W.localDb, W.L.p1, W.L.pm)).toBe(1);
    expect(mergedInto(W.localDb, W.L.p1, W.L.pChild)).toBe(0);
  });

  test('the remote world holds the same kinds of history in its own database', () => {
    expect(successors(W.remoteDb, W.R.s0)).toBe(1);
    expect(lineage(W.remoteDb, W.R.s0, W.R.s1)).toBe(1);
    for (const source of [W.R.m1, W.R.m2]) {
      expect(successors(W.remoteDb, source)).toBe(0);
      expect(mergedInto(W.remoteDb, source, W.R.mm)).toBe(1);
    }
  });

  test('the fixtures ids are unambiguous: local seqs sit above 100, remote seqs below, DUP projects share seq 5', () => {
    expect(Number(seqOf(W.L.target))).toBeGreaterThan(100);
    expect(Number(seqOf(W.R.active))).toBeLessThan(100);
    expect(seqOf(W.O.dupA)).toBe('5');
    expect(seqOf(W.O.dupB)).toBe('5');
    expect(count(W.remoteDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE entry_id IN (?, ?)', `${REMOTE_UUID}:${seqOf(W.L.target)}`, `${REMOTE_NAME}:${seqOf(W.L.target)}`)).toBe(0);
  });
});

describe('fixture controls — MALFORMED / targeted-corruption rows are what the tests name', () => {
  test('MALFORMED fork: f0 has two distinct supersedes_id successors', () => {
    expect(count(W.localDb, 'SELECT COUNT(DISTINCT id) AS n FROM state_entries WHERE supersedes_id = ?', rowId(W.localDb, W.L.f0))).toBe(2);
  });
  test('MALFORMED step-2 ambiguity: g0 has one successor (g1), g1 has two distinct successors', () => {
    expect(count(W.localDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?', rowId(W.localDb, W.L.g0))).toBe(1);
    expect(count(W.localDb, 'SELECT COUNT(DISTINCT id) AS n FROM state_entries WHERE supersedes_id = ?', rowId(W.localDb, W.L.g1))).toBe(2);
  });
  test('MALFORMED cycle: h0 and h1 are mutual successors and both invalidated', () => {
    expect(count(W.localDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ? AND invalid_at IS NOT NULL', rowId(W.localDb, W.L.h0))).toBe(1);
    expect(count(W.localDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ? AND invalid_at IS NOT NULL', rowId(W.localDb, W.L.h1))).toBe(1);
  });
  test('MALFORMED retired tip: u1 is valid but of the retired type', () => {
    const row = W.localDb.query<{ type: string; invalid_at: string | null }, [string]>('SELECT type, invalid_at FROM state_entries WHERE entry_id = ?').get(W.L.u1)!;
    expect(row).toEqual({ type: 'context_consolidated', invalid_at: null });
  });
  test('MALFORMED invalid tip and orphans: q1, n0, x0, and the remote orphan are invalidated with no replacement', () => {
    for (const [db, id] of [[W.localDb, W.L.q1], [W.localDb, W.L.n0], [W.localDb, W.L.x0], [W.remoteDb, W.R.collide]] as const) {
      expect(stored(db, id).invalid_at).not.toBeNull();
      expect(count(db, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?', rowId(db, id))).toBe(0);
      expect(count(db, "SELECT COUNT(*) AS n FROM write_audit_log WHERE action = 'DELETE' AND target_state_entry_id = ?", rowId(db, id))).toBe(0);
    }
  });
  test('MALFORMED explicit-beside-merge: w1 is merge-proven into wm AND has one explicit supersedes_id successor (wy)', () => {
    expect(count(W.localDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?', rowId(W.localDb, W.L.w1))).toBe(1);
    expect(count(
      W.localDb, "SELECT COUNT(*) AS n FROM write_audit_log WHERE action = 'DELETE' AND target_state_entry_id = ? AND decision_reason = ?",
      rowId(W.localDb, W.L.w1), `Merged into ${W.L.wm}`,
    )).toBe(1);
    expect(stored(W.localDb, W.L.wy).invalid_at).toBeNull();
    expect(stored(W.localDb, W.L.wm).invalid_at).toBeNull();
  });
  test('the remote orphan shares its integer row id with local d0, which HAS a successor locally (cross-database trap)', () => {
    expect(rowId(W.remoteDb, W.R.collide)).toBe(rowId(W.localDb, W.L.d0));
    expect(count(W.localDb, 'SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?', rowId(W.localDb, W.L.d0))).toBe(1);
  });
  test('raw rows: the retired rows are physically present, the legacy twin shares a display ID with a UUID row', () => {
    expect(stored(W.localDb, W.L.retired).type).toBe('context_consolidated');
    expect(stored(W.remoteDb, W.R.retired).type).toBe('context_consolidated');
    expect(stored(W.localDb, W.L.twinLegacy).entry_id).toBe(display(W.L.twin));
    expect(stored(W.localDb, W.L.twin).entry_id).toBe(W.L.twin);
  });
});

// ═════════════════════════════════════════════════════════════
// C2 — local whole-query ID
// ═════════════════════════════════════════════════════════════

describe('C2 — a whole-query local entry ID returns that entry alone', () => {
  const FORMS: Array<[string, (id: string) => string]> = [
    ['display form (project_name:seq)', display],
    ['project_id form (project_id:seq)', byProjectId],
    ['UUID form (the stored entry_id)', id => id],
  ];

  for (const [label, form] of FORMS) {
    test(`${label} → the entry alone, in stored form`, async () => {
      const row = await expectAddressed(form(W.L.target), W.L.target);
      expect(row.entry_id).toBe(W.L.target);
      expect(row.project_id).toBe(LOCAL_ID);
    });
  }

  test('control: with recognition disabled the three forms do NOT return the entry alone (the lookup is what changed)', async () => {
    for (const [, form] of FORMS) {
      const r = await run({ query: form(W.L.target) }, { tuning: OFF });
      expect(r.ids).not.toEqual([W.L.target]);
    }
  });

  const QUOTED: Array<[string, (q: string) => string]> = [
    ['double quotes', q => `"${q}"`],
    ['single quotes', q => `'${q}'`],
    ['surrounding whitespace', q => `  ${q}\t`],
    ['quotes inside whitespace', q => ` \n"${q}" `],
  ];
  for (const [label, wrap] of QUOTED) {
    test(`quote form: ${label}`, async () => {
      await expectAddressed(wrap(display(W.L.target)), W.L.target);
      await expectAddressed(wrap(W.L.target), W.L.target);
    });
  }

  test('the contracted result: score 1, total 1, no scoring_breakdown even when requested, exactly the listed fields', async () => {
    const r = await run({ query: display(W.L.target), include_scoring: true, max_results: 5 } as SearchInput);
    expect(r.ids).toEqual([W.L.target]);
    expect(Object.keys(r.out).sort()).toEqual(['results', 'total_matches']);
    expect(r.out.total_matches).toBe(1);
    const row = r.rows[0];
    const s = stored(W.localDb, W.L.target);
    expectKeys(row, QUERY_KEYS, C5_STATUS);
    expect(row).toMatchObject({
      entry_id: W.L.target, type: s.type, section: s.section, title: s.title, content: s.content,
      score: 1, project_id: LOCAL_ID, confidence: s.confidence, epistemic_status: 'verified',
    });
    expect(row.highlight).toBe(s.content); // generateHighlight as usual: short content, no term hit
    expect(typeof row.staleness_days).toBe('number');
  });

  test('local hits fill the delivery map with the status and validity read with the content', async () => {
    const r = await run({ query: display(W.L.target) });
    expect(r.delivery).toEqual([[W.L.target, { epistemic_status: 'verified', invalid_at: null }]]);
  });

  test('a recognized ID does no meaning search (cost contract §1.6); the same text beside other words does', async () => {
    const provider = new MockEmbeddingProvider();
    const hit = await run({ query: display(W.L.target) }, { provider, vec: true });
    expect(hit.ids).toEqual([W.L.target]);
    expect(provider.embedQueryCalls).toEqual([]);
    const miss = await run({ query: `see ${display(W.L.target)}` }, { provider, vec: true });
    expect(provider.embedQueryCalls).toEqual([`see ${display(W.L.target)}`]);
    expect(miss.ids).not.toEqual([W.L.target]);
  });

  test('no fan-out: a resolved local ID is the only result even when other projects could answer the same text', async () => {
    const query = display(W.L.target);
    const ordinary = await run({ query, cross_project: true }, { tuning: OFF });
    expect(new Set(ordinary.rows.map(r => r.project_id)).size).toBeGreaterThan(1); // control: ordinary search would fan out
    await expectAddressed(query, W.L.target, { input: { cross_project: true } });
    await expectAddressed(query, W.L.target, { input: { project_ids: [OTHER_NAME] } });
    await expectAddressed(query, W.L.target, { input: { project_ids: [] } });
    await expectAddressed(query, W.L.target, { input: { project_group: 'cp081-group-other' } });
  });

  test('C2 and the successor lookups only READ: no access count, injection_log row or other entry change in any database', async () => {
    const totals = (): unknown[] => [W.localDb, W.remoteDb, W.otherDb].map(db => ({
      access: db.query('SELECT COALESCE(SUM(access_count), 0) AS a, COALESCE(SUM(storage_strength), 0) AS s, COUNT(*) AS n, COALESCE(MAX(modified_at), \'\') AS m FROM state_entries').get(),
      log: db.query('SELECT COUNT(*) AS n FROM injection_log').get(),
      lineage: db.query('SELECT COUNT(*) AS n FROM state_lineage').get(),
      audit: db.query('SELECT COUNT(*) AS n FROM write_audit_log').get(),
    }));
    const before = totals();
    await run({ query: display(W.L.d0) });
    await run({ query: display(W.L.ms1) });
    await run({ query: remoteDisplay(W.R.s0), cross_project: true });
    await run({ query: remoteDisplay(W.R.m1), cross_project: true });
    await run({ query: 'delta', include_archived: true });
    await run({ section: 'gamma', cross_project: true, project_ids: [REMOTE_NAME], include_archived: true });
    expect(totals()).toEqual(before);
  });

  test('a local ID resolves with no federation database at all', async () => {
    await expectAddressed(display(W.L.target), W.L.target, { fed: null });
    await expectAddressed(display(W.L.target), W.L.target, { fed: null, input: { cross_project: true } });
  });

  test('a legacy name-prefixed physical row is addressed by its exact stored ID and returned in that stored form', async () => {
    const row = await expectAddressed(W.L.legacy, W.L.legacy);
    expect(row.entry_id).toBe(W.L.legacy);
  });
});

// ═════════════════════════════════════════════════════════════
// C2 — remote whole-query ID: in scope, uniquely resolved, active
// ═════════════════════════════════════════════════════════════

describe('C2 — a remote ID is addressed only when the request is cross-project, the project is in scope, and the name is unambiguous', () => {
  const SCOPES: Array<[string, Partial<SearchInput>]> = [
    ['cross_project: true (all active projects)', { cross_project: true }],
    ['project_ids naming the registry name', { project_ids: [REMOTE_NAME] }],
    ['project_ids naming the registry id', { project_ids: [REMOTE_UUID] }],
    ['project_group containing it', { project_group: 'cp081-group-remote' }],
  ];
  const FORMS: Array<[string, (id: string) => string]> = [
    ['registry name:seq', remoteDisplay],
    ['registry id:seq (the stored form)', id => id],
  ];

  for (const [scopeLabel, scope] of SCOPES) {
    for (const [formLabel, form] of FORMS) {
      test(`${formLabel} with ${scopeLabel} → that remote entry alone, project_id is the REGISTRY id`, async () => {
        const r = await run({ query: form(W.R.active), ...scope } as SearchInput);
        expect(r.ids).toEqual([W.R.active]);
        expect(r.out.total_matches).toBe(1);
        const row = r.rows[0];
        expectKeys(row, QUERY_KEYS, C5_STATUS);
        expect(row).toMatchObject({ score: 1, project_id: REMOTE_UUID, epistemic_status: 'verified' });
        expect(row.project_id).not.toBe(REMOTE_NAME);
        expect(r.delivery).toEqual([]); // the delivery map describes local reads only
      });
    }
  }

  test('quote forms resolve remotely too', async () => {
    await expectAddressed(`"${remoteDisplay(W.R.active)}"`, W.R.active, { input: { cross_project: true } });
    await expectAddressed(`'${W.R.active}'`, W.R.active, { input: { cross_project: true } });
  });

  test('the remote entry content, type, section, title and confidence are read from the REMOTE row', async () => {
    const row = await expectAddressed(remoteDisplay(W.R.active), W.R.active, { input: { cross_project: true } });
    const s = stored(W.remoteDb, W.R.active);
    expect(row).toMatchObject({ type: s.type, section: s.section, title: s.title, content: s.content, confidence: s.confidence });
  });

  test('no fan-out: the resolved remote ID is the only result, with the local decoy and the other project left out', async () => {
    const ordinary = await run({ query: remoteDisplay(W.R.active), cross_project: true }, { tuning: OFF });
    expect(ordinary.ids.length).toBeGreaterThan(1); // control: ordinary search would return the decoys
    await expectAddressed(remoteDisplay(W.R.active), W.R.active, { input: { cross_project: true } });
  });

  test('an INACTIVE registry row sharing a project\'s name is not a claimant: the name still resolves to the one active project', async () => {
    expect(count(W.fedDb, 'SELECT COUNT(*) AS n FROM projects WHERE name = ?', OTHER_NAME)).toBe(2); // control: the name IS shared
    expect(count(W.fedDb, 'SELECT COUNT(*) AS n FROM projects WHERE name = ? AND active = 1', OTHER_NAME)).toBe(1);
    const row = await expectAddressed(`${OTHER_NAME}:${seqOf(W.O.a)}`, W.O.a, { input: { cross_project: true } });
    expect(row.project_id).toBe(OTHER_UUID);
  });

  test('UUID addressing stays available for a name two registry projects share — and resolves only that project', async () => {
    const a = await expectAddressed(W.O.dupA, W.O.dupA, { input: { cross_project: true } });
    expect(a.project_id).toBe(DUP_A_UUID);
    const b = await expectAddressed(W.O.dupB, W.O.dupB, { input: { project_ids: [DUP_B_UUID] } });
    expect(b.project_id).toBe(DUP_B_UUID);
  });
});

// ═════════════════════════════════════════════════════════════
// C2 — negatives: exactly the same build with recognition disabled
// ═════════════════════════════════════════════════════════════

describe('C2 negatives — identical to the same build with tuning.idLookup = false', () => {
  const localSeq = (): string => seqOf(W.L.target);

  test('pid:0 and a nonexistent sequence number, in every local form', async () => {
    for (const prefix of [LOCAL_NAME, LOCAL_ID, LOCAL_UUID]) {
      await expectOrdinary({ query: `${prefix}:0` } as SearchInput, { target: W.L.target });
      await expectOrdinary({ query: `${prefix}:99999` } as SearchInput, { target: W.L.target });
    }
  });

  test('another project\'s name with a sequence number that exists LOCALLY must not resolve locally (unchecked resolveEntryIds would)', async () => {
    const cases: Array<[string, string, Partial<SearchInput>, Database | null | undefined]> = [
      ['registered, request is local', REMOTE_NAME, {}, undefined],
      ['registered, cross-project', REMOTE_NAME, { cross_project: true }, undefined],
      ['registered, no federation database', REMOTE_NAME, {}, null],
      ['unregistered, cross-project', 'cp081-nobody', { cross_project: true }, undefined],
      ['unregistered, no federation database', 'cp081-nobody', {}, null],
    ];
    for (const [label, prefix, extra, fed] of cases) {
      const r = await expectOrdinary({ query: `${prefix}:${localSeq()}`, ...extra } as SearchInput, { fed, target: W.L.target });
      expect({ label, wrong: r.ids.includes(W.L.target) }).toEqual({ label, wrong: false });
    }
  });

  const REMOTE_SEQ = (): string => seqOf(W.R.active);
  test('a remote ID outside the request\'s scope', async () => {
    const cases: Array<[string, Partial<SearchInput>, Database | null | undefined]> = [
      ['no cross_project flag', {}, undefined],
      ['cross_project: false', { cross_project: false }, undefined],
      ['project_ids names a different project', { project_ids: [OTHER_NAME] }, undefined],
      ['project_ids empty — explicitly no remote projects', { cross_project: true, project_ids: [] }, undefined],
      ['project_group that does not contain it', { project_group: 'cp081-group-other' }, undefined],
      ['project_group that does not exist', { project_group: 'cp081-no-such-group' }, undefined],
      ['no federation database at all', { cross_project: true }, null],
    ];
    for (const [label, extra, fed] of cases) {
      // CP-stm-083 no longer supplies a home decoy to an unrelated named/group scope.
      const nonEmpty = !extra.project_ids?.length && !extra.project_group;
      const r = await expectOrdinary({ query: `${REMOTE_NAME}:${REMOTE_SEQ()}`, ...extra } as SearchInput, { fed, target: W.R.active, nonEmpty });
      expect({ label, wrong: r.ids.includes(W.R.active) }).toEqual({ label, wrong: false });
      const byUuid = await expectOrdinary({ query: W.R.active, ...extra } as SearchInput, { fed, target: W.R.active, nonEmpty });
      expect({ label, wrong: byUuid.ids.includes(W.R.active) }).toEqual({ label, wrong: false });
    }
  });

  test('a remote ID the registry cannot serve: unregistered, inactive, unavailable, no such sequence, sequence 0, retired type', async () => {
    const cross = { cross_project: true };
    for (const query of [
      `cp081-nobody:${REMOTE_SEQ()}`,
      `${INACTIVE_NAME}:${seqOf(W.O.inactive)}`,
      `${INACTIVE_UUID}:${seqOf(W.O.inactive)}`,
      `${GHOST_NAME}:5`,
      `${GHOST_UUID}:5`,
      `${REMOTE_NAME}:99999`,
      `${REMOTE_NAME}:0`,
      `${REMOTE_NAME}:${seqOf(W.R.retired)}`,
      W.R.retired,
    ]) {
      await expectOrdinary({ query, ...cross } as SearchInput, { target: [W.R.retired, W.O.inactive] });
    }
  });

  test('a name claimed by two registry projects fails closed — even when the request scope would single one out', async () => {
    for (const extra of [{ cross_project: true }, { project_ids: [DUP_A_UUID] }, { project_ids: [DUP_NAME] }]) {
      const r = await expectOrdinary({ query: `${DUP_NAME}:5`, ...extra } as SearchInput,
        { target: [W.O.dupA, W.O.dupB], nonEmpty: 'cross_project' in extra });
      expect(r.out).toHaveProperty('sources'); // A rejected address is an ordinary reported search, never a second target lookup.
    }
  });

  test('the local project\'s own name also claimed by a different registry project fails closed; UUID and project_id forms still resolve', async () => {
    const clashDir = createIsolatedTestDir('cp081-clash-');
    W.dirs.push(clashDir);
    const clash = openFederation(clashDir);
    try {
      registerProject(clash, LOCAL_UUID, W.localDir, LOCAL_NAME);
      registerProject(clash, CLASH_UUID, createIsolatedTestDir('cp081-clash-project-'), LOCAL_NAME);
      await expectOrdinary({ query: display(W.L.target) } as SearchInput, { fed: clash, target: W.L.target });
      await expectAddressed(W.L.target, W.L.target, { fed: clash });
      await expectAddressed(byProjectId(W.L.target), W.L.target, { fed: clash });
    } finally {
      clash.close();
    }
  });

  test('a retired-type entry is never addressed (local, in every form)', async () => {
    for (const query of [W.L.retired, display(W.L.retired), byProjectId(W.L.retired)]) {
      await expectOrdinary({ query } as SearchInput, { target: W.L.retired });
    }
  });

  test('a display ID that names two physical local rows (legacy name-prefixed + UUID) fails closed; the UUID form still resolves', async () => {
    await expectOrdinary({ query: display(W.L.twin) } as SearchInput, { target: [W.L.twin, W.L.twinLegacy] });
    const row = await expectAddressed(W.L.twin, W.L.twin);
    expect(row.entry_id).toBe(W.L.twin);
  });

  test('mixed text and several IDs are an ordinary search', async () => {
    const id = display(W.L.target);
    const other = display(W.L.hypothesis);
    for (const query of [
      `see ${id} for details`, `${id} please`, `id ${id}`, `${id} and the rest`,
      `${id} ${other}`, `${id}, ${other}`, `${id}; ${other}`, `"${id}" "${other}"`,
    ]) {
      await expectOrdinary({ query } as SearchInput, { target: W.L.target });
    }
  });

  test('malformed shapes: mismatched or unbalanced quotes, a non-numeric or extra segment, an empty prefix', async () => {
    const id = display(W.L.target);
    for (const query of [
      `"${id}'`, `'${id}"`, `"${id}`, `${id}"`, `'${id}`,
      `" ${id}"`, `"${id} "`, // whitespace INSIDE the quotes is not the grammar's surrounding whitespace
      `${LOCAL_NAME}:abc`, `${LOCAL_NAME}:${seqOf(W.L.target)}:7`, `${LOCAL_NAME}:${seqOf(W.L.target)}x`,
      `${LOCAL_NAME}:`, `${LOCAL_NAME}: ${seqOf(W.L.target)}`, `${LOCAL_NAME} :${seqOf(W.L.target)}`,
    ]) {
      await expectOrdinary({ query } as SearchInput, { target: W.L.target });
    }
    await expectOrdinary({ query: `:${seqOf(W.L.target)}` } as SearchInput, { target: W.L.target, nonEmpty: false });
  });

  test('resolution is exact: a differently cased project name does not address the entry', async () => {
    await expectOrdinary({ query: `${LOCAL_NAME.toUpperCase()}:${seqOf(W.L.target)}` } as SearchInput, { target: W.L.target });
    await expectOrdinary({ query: `${LOCAL_UUID.toUpperCase()}:${seqOf(W.L.target)}` } as SearchInput, { target: W.L.target });
  });

  test('order of operations: a retired type filter returns nothing and an unparseable since still throws, with and without recognition', async () => {
    for (const tuning of [undefined, OFF]) {
      const retiredFilter = await run({ query: display(W.L.target), type: 'context_consolidated' } as unknown as SearchInput, { tuning });
      expect(retiredFilter.out).toEqual({ results: [], total_matches: 0 });
      await expect(run({ query: display(W.L.target), since: 'not a timestamp' } as SearchInput, { tuning })).rejects.toThrow();
    }
  });
});

// ═════════════════════════════════════════════════════════════
// C2 — eligibility: request filters apply; archive state and supersession do not
// ═════════════════════════════════════════════════════════════

describe('C2 eligibility — metadata filters apply, archived rows are permitted, supersession is not a bar', () => {
  const MATCHING = {
    type: 'observation', section: 'psi', subject_type: 'tool', subject_id: 'psi-ledger',
    epistemic_status: ['verified', 'asserted'], actor_type: 'agent', actor_id: 'author-one',
    confidence_min: 0.5, tags: ['psi', 'ledger'], since: '2000-01-01',
  } as Partial<SearchInput>;

  test('with every filter matching, the entry is returned', async () => {
    await expectAddressed(display(W.L.target), W.L.target, { input: MATCHING });
  });

  const EXCLUDING: Array<[string, Partial<SearchInput>]> = [
    ['type', { type: 'decision' }],
    ['section', { section: 'delta' }],
    ['subject_type', { subject_type: 'agent' }],
    ['subject_id', { subject_id: 'some-other-subject' }],
    ['epistemic_status', { epistemic_status: ['hypothesis'] }],
    ['actor_type', { actor_type: 'user' }],
    ['actor_id', { actor_id: 'nobody' }],
    ['confidence_min', { confidence_min: 0.95 }],
    ['tags', { tags: ['psi', 'missing-tag'] }],
    ['since', { since: '2999-01-01' }],
  ];
  for (const [label, filter] of EXCLUDING) {
    test(`a ${label} filter that excludes the entry sends the ID to ordinary search`, async () => {
      await expectOrdinary({ query: display(W.L.target), ...filter } as SearchInput, { target: W.L.target, nonEmpty: false });
    });
  }

  test('a filter-excluded remote entry is not addressed either', async () => {
    await expectOrdinary(
      { query: remoteDisplay(W.R.active), cross_project: true, type: 'decision' } as SearchInput,
      { target: W.R.active, nonEmpty: false },
    );
  });

  test('a superseded (invalidated) entry is returned with no include_archived, and true/false change nothing', async () => {
    const base = await run({ query: display(W.L.d0) });
    expect(base.ids).toEqual([W.L.d0]);
    expect(base.out.total_matches).toBe(1);
    for (const flag of [true, false]) {
      const again = await run({ query: display(W.L.d0), include_archived: flag });
      expect(again.out).toEqual(base.out);
    }
  });

  test('request filters still apply to an invalidated entry', async () => {
    await expectAddressed(display(W.L.d0), W.L.d0, { input: { epistemic_status: ['superseded'] } });
    await expectAddressed(display(W.L.d0), W.L.d0, { input: { confidence_min: 0.4, section: 'delta', type: 'observation' } });
    await expectOrdinary({ query: display(W.L.d0), epistemic_status: ['asserted'] } as SearchInput, { target: W.L.d0, nonEmpty: false });
    await expectOrdinary({ query: display(W.L.d0), confidence_min: 0.5 } as SearchInput, { target: W.L.d0, nonEmpty: false }); // 0.9 × 0.5 = 0.45
    await expectOrdinary({ query: display(W.L.d0), section: 'kappa' } as SearchInput, { target: W.L.d0, nonEmpty: false });
  });

  test('a remote invalidated entry is returned the same way', async () => {
    const r = await run({ query: remoteDisplay(W.R.s0), cross_project: true });
    expect(r.ids).toEqual([W.R.s0]);
    expect(r.rows[0].project_id).toBe(REMOTE_UUID);
  });
});

// ═════════════════════════════════════════════════════════════
// C5 — status on every result kind (additive only)
// ═════════════════════════════════════════════════════════════

describe('C5 — epistemic_status on every result kind, and nothing else changes on an active result', () => {
  const dbFor = (row: Row): Database =>
    ({ [LOCAL_ID]: W.localDb, [REMOTE_UUID]: W.remoteDb } as Record<string, Database>)[row.project_id as string];

  function expectStatuses(rows: Row[], legacy: string[], extra: string[] = []): Set<string> {
    expect(rows.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const row of rows) {
      const s = stored(dbFor(row), row.entry_id as string);
      expect(s.invalid_at).toBeNull(); // these lists are active-only
      expect(row.epistemic_status).toBe(s.epistemic_status);
      expectKeys(row, legacy, C5_STATUS, extra);
      seen.add(row.epistemic_status as string);
    }
    return seen;
  }

  test('local query-mode results', async () => {
    const r = await run({ query: 'psi', max_results: 20 });
    expect(r.ids.sort()).toEqual([W.L.target, W.L.hypothesis, W.L.disputed, W.L.decision].sort());
    expect(expectStatuses(r.rows, QUERY_KEYS)).toEqual(new Set(['verified', 'hypothesis', 'disputed', 'asserted']));
  });

  test('local query-mode results with include_scoring', async () => {
    const r = await run({ query: 'psi', max_results: 20, include_scoring: true });
    expectStatuses(r.rows, QUERY_KEYS, ['scoring_breakdown']);
  });

  test('remote query-mode results (keyword search in the remote database)', async () => {
    const r = await run({ query: 'beta', cross_project: true, project_ids: [REMOTE_NAME], max_results: 20 });
    expect(r.ids.sort()).toEqual([W.R.active, W.R.hypothesis].sort());
    for (const row of r.rows) expect(row.project_id).toBe(REMOTE_UUID);
    expect(expectStatuses(r.rows, QUERY_KEYS)).toEqual(new Set(['verified', 'hypothesis']));
  });

  test('local metadata-only results', async () => {
    const r = await run({ section: 'psi', max_results: 20 });
    expect(r.ids.sort()).toEqual([W.L.target, W.L.hypothesis, W.L.disputed, W.L.decision].sort());
    expect(expectStatuses(r.rows, METADATA_KEYS)).toEqual(new Set(['verified', 'hypothesis', 'disputed', 'asserted']));
  });

  test('remote metadata-only results', async () => {
    const r = await run({ section: 'beta', cross_project: true, project_ids: [REMOTE_NAME], max_results: 20 });
    expect(r.ids.sort()).toEqual([W.R.active, W.R.hypothesis].sort());
    expect(expectStatuses(r.rows, METADATA_KEYS)).toEqual(new Set(['verified', 'hypothesis']));
  });

  test('C2 results, local and remote, carry the stored status of the addressed entry', async () => {
    const local = await expectAddressed(display(W.L.hypothesis), W.L.hypothesis);
    expect(local.epistemic_status).toBe('hypothesis');
    expectKeys(local, QUERY_KEYS, C5_STATUS);
    const remote = await expectAddressed(remoteDisplay(W.R.hypothesis), W.R.hypothesis, { input: { cross_project: true } });
    expect(remote.epistemic_status).toBe('hypothesis');
    expectKeys(remote, QUERY_KEYS, C5_STATUS);
  });
});

// ═════════════════════════════════════════════════════════════
// C5 — invalid_at and superseded_by, ORDINARY WRITER HISTORIES
// ═════════════════════════════════════════════════════════════

describe('C5 successor — ordinary writer histories (G10, N6)', () => {
  /** Address by display ID and return the one row; an invalidated entry needs no include_archived. */
  async function addressed(entryId: string): Promise<Row> {
    const r = await run({ query: display(entryId) });
    expect(r.ids).toEqual([entryId]);
    return r.rows[0];
  }
  function expectReplacedBy(row: Row, db: Database, entryId: string, tip: string): void {
    const s = stored(db, entryId);
    expect(s.invalid_at).not.toBeNull();
    expectKeys(row, QUERY_KEYS, C5_STATUS, C5_ARCHIVED, C5_TIP);
    expect(row.epistemic_status).toBe(s.epistemic_status);
    expect(row.invalid_at).toBe(s.invalid_at);
    expect(row.superseded_by).toBe(tip); // the CURRENT entry, in stored ID form
  }

  test('direct supersession, with its duplicate links: superseded_by is the one successor, once', async () => {
    expectReplacedBy(await addressed(W.L.d0), W.localDb, W.L.d0, W.L.d1);
  });

  test('the active successor carries neither invalid_at nor superseded_by', async () => {
    expectKeys(await addressed(W.L.d1), QUERY_KEYS, C5_STATUS);
  });

  test('a chain: the first successor is itself superseded, so the CURRENT entry is named, not the immediate one', async () => {
    expectReplacedBy(await addressed(W.L.k0), W.localDb, W.L.k0, W.L.k2);
    expectReplacedBy(await addressed(W.L.k1), W.localDb, W.L.k1, W.L.k2);
    expectKeys(await addressed(W.L.k2), QUERY_KEYS, C5_STATUS);
  });

  test('a merge: every proven source names the merged entry (no supersedes_id exists)', async () => {
    expectReplacedBy(await addressed(W.L.m1), W.localDb, W.L.m1, W.L.mm);
    expectReplacedBy(await addressed(W.L.m2), W.localDb, W.L.m2, W.L.mm);
    expectKeys(await addressed(W.L.mm), QUERY_KEYS, C5_STATUS);
  });

  test('merge, then the merged entry is superseded: the walk crosses lineage then supersedes_id to the current entry', async () => {
    expectReplacedBy(await addressed(W.L.ms1), W.localDb, W.L.ms1, W.L.msn);
    expectReplacedBy(await addressed(W.L.ms2), W.localDb, W.L.ms2, W.L.msn);
    expectReplacedBy(await addressed(W.L.msm), W.localDb, W.L.msm, W.L.msn);
  });

  test('supersession, then the successor is merged away: the walk crosses supersedes_id then lineage', async () => {
    expectReplacedBy(await addressed(W.L.nu0), W.localDb, W.L.nu0, W.L.num);
    expectReplacedBy(await addressed(W.L.nu1), W.localDb, W.L.nu1, W.L.num);
    expectReplacedBy(await addressed(W.L.nu2), W.localDb, W.L.nu2, W.L.num);
  });

  test('N6: a derivation source later SUPERSEDED has two distinct lineage targets but one supersedes_id successor — superseded_by is that successor, not omitted', async () => {
    expectReplacedBy(await addressed(W.L.o0), W.localDb, W.L.o0, W.L.o1);
    expectKeys(await addressed(W.L.oChild), QUERY_KEYS, C5_STATUS); // the derived note is active and untouched
  });

  test('N6: a derivation source later MERGED names the merge target only — the derivation link is not a replacement', async () => {
    expectReplacedBy(await addressed(W.L.p1), W.localDb, W.L.p1, W.L.pm);
    expectReplacedBy(await addressed(W.L.p2), W.localDb, W.L.p2, W.L.pm);
    expectKeys(await addressed(W.L.pChild), QUERY_KEYS, C5_STATUS);
  });

  test('include_archived text search: the superseded hit carries invalid_at and superseded_by, its active successor neither', async () => {
    const r = await run({ query: 'delta', include_archived: true, max_results: 20 });
    const old = r.rows.find(x => x.entry_id === W.L.d0)!;
    const tip = r.rows.find(x => x.entry_id === W.L.d1)!;
    expect(old).toBeDefined();
    expect(tip).toBeDefined();
    expectReplacedBy(old, W.localDb, W.L.d0, W.L.d1);
    expectKeys(tip, QUERY_KEYS, C5_STATUS);
  });

  test('without include_archived the superseded entry is not a text-search hit at all (unchanged)', async () => {
    const r = await run({ query: 'delta', max_results: 20 });
    expect(r.ids).toEqual([W.L.d1]);
    expectKeys(r.rows[0], QUERY_KEYS, C5_STATUS);
  });

  test('metadata-only with include_archived: the same fields, on the metadata shape', async () => {
    const r = await run({ section: 'delta', include_archived: true, max_results: 20 });
    const old = r.rows.find(x => x.entry_id === W.L.d0)!;
    const tip = r.rows.find(x => x.entry_id === W.L.d1)!;
    expect(old).toBeDefined();
    expect(tip).toBeDefined();
    expectKeys(old, METADATA_KEYS, C5_STATUS, C5_ARCHIVED, C5_TIP);
    expect(old.superseded_by).toBe(W.L.d1);
    expect(old.invalid_at).toBe(stored(W.localDb, W.L.d0).invalid_at);
    expectKeys(tip, METADATA_KEYS, C5_STATUS);
  });

  test('metadata-only without include_archived: the active successor only (unchanged)', async () => {
    const r = await run({ section: 'delta', max_results: 20 });
    expect(r.ids).toEqual([W.L.d1]);
  });

  test('the delivery map describes an invalidated C2 result by its stored status and invalid_at', async () => {
    const r = await run({ query: display(W.L.d0) });
    expect(r.delivery).toEqual([[W.L.d0, { epistemic_status: 'superseded', invalid_at: stored(W.localDb, W.L.d0).invalid_at }]]);
  });
});

// ═════════════════════════════════════════════════════════════
// C5 — invalid_at and superseded_by, REMOTE (lookups run in the remote database, read-only)
// ═════════════════════════════════════════════════════════════

describe('C5 successor — remote results use the remote database', () => {
  async function remoteAddressed(entryId: string): Promise<Row> {
    const r = await run({ query: remoteDisplay(entryId), cross_project: true });
    expect(r.ids).toEqual([entryId]);
    expect(r.rows[0].project_id).toBe(REMOTE_UUID);
    return r.rows[0];
  }
  function expectRemoteReplacedBy(row: Row, entryId: string, tip: string): void {
    const s = stored(W.remoteDb, entryId);
    expectKeys(row, QUERY_KEYS, C5_STATUS, C5_ARCHIVED, C5_TIP);
    expect(row.epistemic_status).toBe(s.epistemic_status);
    expect(row.invalid_at).toBe(s.invalid_at);
    expect(row.superseded_by).toBe(tip);
  }

  test('remote direct supersession names the remote successor in the remote\'s stored ID form', async () => {
    expectRemoteReplacedBy(await remoteAddressed(W.R.s0), W.R.s0, W.R.s1);
    expectKeys(await remoteAddressed(W.R.s1), QUERY_KEYS, C5_STATUS);
  });

  test('remote merge names the remote merged entry', async () => {
    expectRemoteReplacedBy(await remoteAddressed(W.R.m1), W.R.m1, W.R.mm);
    expectRemoteReplacedBy(await remoteAddressed(W.R.m2), W.R.m2, W.R.mm);
  });

  test('MALFORMED (targeted) cross-database trap: a remote orphan whose integer row id equals a local entry\'s that HAS a successor omits superseded_by', async () => {
    const row = await remoteAddressed(W.R.collide);
    expectKeys(row, QUERY_KEYS, C5_STATUS, C5_ARCHIVED);
    expect(row.invalid_at).toBe(stored(W.remoteDb, W.R.collide).invalid_at);
    expect(Object.keys(row)).not.toContain('superseded_by');
    expect(JSON.stringify(row)).not.toContain(W.L.d1);
  });

  test('include_archived remote text search carries the fields for the invalidated hit and not the active one', async () => {
    const r = await run({ query: 'gamma', cross_project: true, project_ids: [REMOTE_NAME], include_archived: true, max_results: 20 });
    const old = r.rows.find(x => x.entry_id === W.R.s0)!;
    const tip = r.rows.find(x => x.entry_id === W.R.s1)!;
    expect(old).toBeDefined();
    expect(tip).toBeDefined();
    expectRemoteReplacedBy(old, W.R.s0, W.R.s1);
    expectKeys(tip, QUERY_KEYS, C5_STATUS);
  });

  test('include_archived remote metadata-only carries the fields on the metadata shape', async () => {
    const r = await run({ section: 'gamma', cross_project: true, project_ids: [REMOTE_NAME], include_archived: true, max_results: 20 });
    const old = r.rows.find(x => x.entry_id === W.R.s0)!;
    expect(old).toBeDefined();
    expectKeys(old, METADATA_KEYS, C5_STATUS, C5_ARCHIVED, C5_TIP);
    expect(old.superseded_by).toBe(W.R.s1);
    expect(old.invalid_at).toBe(stored(W.remoteDb, W.R.s0).invalid_at);
  });

  test('the remote delivery map stays empty for a remote invalidated C2 result', async () => {
    const r = await run({ query: remoteDisplay(W.R.s0), cross_project: true });
    expect(r.delivery).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════
// C5 — MALFORMED relationships (deliberate targeted corruption; absent means "not determined")
// ═════════════════════════════════════════════════════════════

describe('C5 successor — MALFORMED relationships omit superseded_by, keep invalid_at (targeted corruption; no history invented)', () => {
  async function addressedInvalidated(entryId: string): Promise<Row> {
    const r = await run({ query: display(entryId) });
    expect(r.ids).toEqual([entryId]);
    const row = r.rows[0];
    const s = stored(W.localDb, entryId);
    expect(s.invalid_at).not.toBeNull();
    expectKeys(row, QUERY_KEYS, C5_STATUS, C5_ARCHIVED); // NO superseded_by key at all
    expect(row.epistemic_status).toBe(s.epistemic_status);
    expect(row.invalid_at).toBe(s.invalid_at);
    return row;
  }

  test('MALFORMED: more than one distinct successor (fork) → omitted', async () => {
    await addressedInvalidated(W.L.f0);
    // the two rivals are ordinary active entries
    expectKeys((await run({ query: display(W.L.f1) })).rows[0], QUERY_KEYS, C5_STATUS);
    expectKeys((await run({ query: display(W.L.f2) })).rows[0], QUERY_KEYS, C5_STATUS);
  });

  test('MALFORMED: more than one distinct successor at the SECOND step → omitted for the entry and for the chain\'s start', async () => {
    await addressedInvalidated(W.L.g0);
    await addressedInvalidated(W.L.g1);
  });

  test('MALFORMED: a cycle between invalidated entries → omitted', async () => {
    await addressedInvalidated(W.L.h0);
    await addressedInvalidated(W.L.h1);
  });

  test('MALFORMED: the current tip is of a retired type → omitted', async () => {
    await addressedInvalidated(W.L.u0);
    await expectOrdinary({ query: display(W.L.u1) } as SearchInput, { target: W.L.u1 }); // and the retired tip itself is not addressable
  });

  test('MALFORMED: the chain ends at an invalidated entry with no successor → omitted (for the start and for the end)', async () => {
    await addressedInvalidated(W.L.q0);
    await addressedInvalidated(W.L.q1);
  });

  test('MALFORMED: an invalidated entry with no replacement and no lineage → omitted', async () => {
    await addressedInvalidated(W.L.n0);
  });

  test('MALFORMED (invalidation only): a derivation source with only a derivation link is not a replacement → omitted', async () => {
    await addressedInvalidated(W.L.x0);
    expectKeys((await run({ query: display(W.L.xChild) })).rows[0], QUERY_KEYS, C5_STATUS); // the derived note is untouched and active
  });

  test('MALFORMED: a merge-proven source that ALSO has an explicit supersedes_id successor names the explicit one (supersedes_id first, lineage only when there is none)', async () => {
    const r = await run({ query: display(W.L.w1) });
    expect(r.ids).toEqual([W.L.w1]);
    expectKeys(r.rows[0], QUERY_KEYS, C5_STATUS, C5_ARCHIVED, C5_TIP);
    expect(r.rows[0].superseded_by).toBe(W.L.wy); // not wm (the merge target), and not omitted as "two"
    // the other merge source has only the merge
    const w2 = await run({ query: display(W.L.w2) });
    expect(w2.rows[0].superseded_by).toBe(W.L.wm);
  });

  test('the omission holds through include_archived text search and metadata-only too', async () => {
    const text = await run({ query: 'rho', include_archived: true, max_results: 20 });
    const metadata = await run({ section: 'rho', include_archived: true, max_results: 20 });
    for (const r of [text, metadata]) {
      const f0 = r.rows.find(x => x.entry_id === W.L.f0)!;
      expect(f0).toBeDefined();
      expect(f0.invalid_at).toBe(stored(W.localDb, W.L.f0).invalid_at);
      expect(Object.keys(f0)).not.toContain('superseded_by');
    }
  });
});
