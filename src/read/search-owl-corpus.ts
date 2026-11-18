/**
 * CP-stm-114: in-process OWL corpus, derived from frozen R2b. Scoring is unchanged.
 * Author: Partner-Opus 2026-10-29T05:10-05:00
 * Edited by: Partner-Opus 2026-11-04T14:10-06:00 — CP-stm-120 M3: current rows retained, archived rows in an idle-released partition with its own budget, population-refresh pruning, no eviction between a cross-project call's phases.
 *
 * Each database/project holds header text, one typed array per row model (search-owl-model.ts), a
 * compressed term index (CSR postings by term ID, folded from the rows) and population document
 * frequencies by term ID. No raw body or piece string is retained. Structure only: every model,
 * presence array and frequency equals what the earlier Set/Map structures gave.
 * Project names are resolved by the caller per call. Revalidation compares actual raw
 * content SHA, version and all header fields; it does not presume version fixes content.
 *
 * The frozen trust token remains data_version | own TEMP-trigger counter | main/TEMP
 * schema versions, with the existing reserved-helper guards. An unowned/missing helper
 * makes the connection tokenless. A new handle or changed token revalidates the rows.
 * Replay, caller transactions and TEMP state_entries shadows bypass retained models.
 * Production phase 1 may prepare models; the legacy adapter phase 1 remains unchanged.
 *
 * finish() applies 96 MiB/project and 256 MiB/aggregate budgets to an estimate of resident
 * memory (typed-array bytes plus per-object and per-string costs calibrated against measured
 * working set; see fileBytes), evicting least-recently-used projects. In-flight query memory still
 * scales with its population; these are retention budgets, not a transient heap cap. A project
 * reached only remotely (a cross-project lease) is released after OWL_CORPUS_REMOTE_IDLE_MS idle.
 * TEMP objects are connection-local; this module creates no persistent table or migration.
 *
 * CP-stm-120 M3 (retention only; every model, presence array and frequency is unchanged): a project's retained corpus
 * holds its CURRENT rows (invalid_at null); archived rows a call needs (include_archived) live in the project's archived
 * partition, which has its own copy of the per-project budget and is released after OWL_CORPUS_REMOTE_IDLE_MS unused. A row
 * goes to the partition its row's live validity in this call names; each population refresh drops current-partition rows
 * that are no longer current (and archived-partition rows that are current again). A cross-project call's phase 1 defers
 * budget eviction (finish(false)); its own phase-2 pass or the dispatcher's owlCorpusSettle() applies it, so no budget drops
 * a corpus between the phases of one call while calls do not overlap. The pending flag is not owned by its call: an
 * overlapping call's settle clears every flag, and its pass on the same project clears that file's, so the first call can
 * then rebuild a corpus its phase 1 built (a cost, never a different result: a later opening validates its rows afresh).
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { Idf } from './search-coverage.js';
import type { OwlEntryModel, OwlEntryText, OwlPresence } from './search-owl.js';
import { compactOwlModel, OwlTermPool, type OwlCompactModel } from './search-owl-model.js';
import type { StateVectorRead } from '../embedding/state-vectors.js';

export type OwlCorpusMode = 'token' | 'validate' | 'off' | 'stale-control';
/**
 * Test seam. 'token' (default): trust an unchanged connection token; 'validate': always read and compare; 'off': the uncached 94b39ce3 path;
 * 'stale-control': NEGATIVE CONTROL ONLY - once a file has state, trust every cached row and the cached population whatever changed
 * (the freshness tests show it gives a different page after each write, so their equality checks can see staleness).
 */
export const OWL_CORPUS = {
  mode: 'token' as OwlCorpusMode,
  /** Test seam: presence strategy ('auto' chooses per call; both strategies give identical arrays). */
  presence: 'auto' as 'auto' | 'postings' | 'rows',
  stats: { trusted: 0, validated: 0, headRows: 0, contentRows: 0, dfBuilds: 0, dfDeltas: 0, tokenless: 0, narrowMismatch: 0, presenceRows: 0, bodyHashes: 0, witnessed: 0,
    folds: 0, probedRows: 0, remoteReleased: 0,
    /** CP-stm-120 M2: calls that found no retained corpus (rebuiltCalls: of those, after a budget eviction of that corpus), and whole corpora dropped over the project or total budget. */
    coldCalls: 0, rebuiltCalls: 0, evictedOverProject: 0, evictedOverTotal: 0,
    /** CP-stm-120 M3: archived partitions released after the idle interval, and dropped over the per-project budget. */
    archivedIdle: 0, archivedOverBudget: 0 },
};
export function owlCorpusReset(): void {
  FILES.clear();
  BUDGET_EVICTED.clear();
  if (DEFAULT_CACHE.timer) { clearTimeout(DEFAULT_CACHE.timer); DEFAULT_CACHE.timer = null; }
  for (const k of Object.keys(OWL_CORPUS.stats) as (keyof typeof OWL_CORPUS.stats)[]) OWL_CORPUS.stats[k] = 0;
}

/** A cached row as a call sees it (content empty; slot: its place in the file's term index). */
export interface OwlCorpusRow { readonly id: number; readonly text: OwlEntryText; readonly model: OwlCompactModel; readonly slot: number; readonly contentSha256: string; readonly version: number }
/**
 * The narrow columns a call already holds for its rows (B2_NARROW_COLUMNS). invalid_at (M3): the row's validity as the call's
 * own eligibility read it; a non-null value puts the row in the archived partition (absent or null: current).
 */
export interface OwlNarrowRow { id: number; entry_id: string; subject_id: string | null; section: string | null; tags: string | null; triggers: string | null; invalid_at?: string | null }
const archivedRow = (r: OwlNarrowRow): boolean => r.invalid_at !== null && r.invalid_at !== undefined;
/** A cached row: its header text (content left empty: every consumer of raw content reads it fresh, as 94b39ce3 did), its window model, the project name the model was built under, and the epoch that last confirmed it. */
interface RowState { readonly id: number; readonly version: number; readonly contentSha256: string; readonly bytes: number; readonly project: string; readonly text: OwlEntryText; readonly model: OwlCompactModel; stamp: number; slot: number }
/** Population frequencies by term ID (0: absent); the array may be longer than the pool. */
interface PopState { ids: number[]; states: RowState[]; df: Int32Array; stamp: number }
/**
 * Term index over the file's row states (for owlScoreCall's presence), folded from the rows' arrays: for term ID t, postings
 * off[t]..off[t+1]-1 give the slots of the row states whose whole holds t (slot[]) and owlOccurrence's mask (occ[]). Slots
 * [0, csr) are the folded rows; a row state built after the fold takes the next slot and is probed directly until the next
 * fold. A replaced row state's slot goes dead (never mapped again); a fold drops dead slots.
 */
interface TermIndex { off: Int32Array; slot: Int32Array; occ: Int32Array; csr: number; slots: number; dead: number; map: Int32Array; mark: Int32Array; gen: number }
/**
 * CP-stm-120 M3: a project's archived rows (invalid_at not null) that calls needed. Its row states share the file's term pool
 * and epochs (so presence and freshness are the current rows' own rules), take no slot in the file's postings (presence
 * probes them directly, as it does any row outside the postings) and never enter the population. Released after the idle
 * interval (used: last call that read it) or over its own copy of the per-project budget.
 */
interface ArchState { rows: Map<number, RowState>; bytes: number; used: number }
/**
 * home: reached at least once through a home (non-lease) call; used: last use (Date.now()), for remote idle release.
 * arch: the archived partition (M3). pending: a cross-project phase 1 deferred this file's budget check to its phase 2.
 */
interface FileState { rows: Map<number, RowState>; pop: PopState | null; epoch: number; idx: TermIndex; pool: OwlTermPool; bytes: number; home: boolean; used: number;
  arch: ArchState | null; pending: boolean }
const FILES = new Map<string, FileState>();
/** CP-stm-120 M2: keys whose corpus a budget dropped and no call has rebuilt since (telemetry only: never consulted for retention). */
const BUDGET_EVICTED = new Set<string>();
/** Optional v2 lifetime: one retained corpus/timer set per activation; v1 keeps its module scope. */
export interface OwlCorpusCache {
  files: Map<string, FileState>; evicted: Set<string>; timer: ReturnType<typeof setTimeout> | null;
  /** CP-stm-132 D: the owning activation's key in the realm registry; absent for a cache no activation registered. */
  readonly owner?: string;
}
/** CP-stm-132 D: one live cache's retained-corpus estimate, measured by the module copy that owns the cache. */
export interface OwlCorpusFigures { readonly projects: number; readonly estimatedBytes: number; readonly archivedBytes: number }
/**
 * CP-stm-132 D: the realm's registry of live activation corpus caches. On v2 every activation evaluates this module afresh,
 * so module state sees one activation; this guarded realm slot lets sams_status sum every live activation's retained-corpus
 * estimate. Each entry is the owning activation's (keyed by its owner), measured by its own module copy, and removed when that
 * activation's cache is released at its Cleanup ('search-caches'); a draining activation stays counted until then. No timer,
 * handler or import-time install: getOwlCorpusRegistry installs it only if absent, at activation setup or the co-tenancy probe.
 */
export interface OwlCorpusRegistry {
  readonly schema: 1;
  readonly entries: Map<string, { readonly cache: object; readonly measure: () => OwlCorpusFigures }>;
}
const REGISTRY_SLOT = Symbol.for('dtd.sams.owl-corpus-registry.v1');
const isRegistry = (value: unknown): value is OwlCorpusRegistry => typeof value === 'object' && value !== null
  && (value as { schema?: unknown }).schema === 1 && (value as { entries?: unknown }).entries instanceof Map;
/** The realm's registry, installed if the slot is empty. Null when the slot holds another value: it is never replaced, and
 * no figure is reported in its place (sams_status says the total is unknown). */
export function getOwlCorpusRegistry(): OwlCorpusRegistry | null {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const existing = realm[REGISTRY_SLOT];
  if (existing === undefined) {
    const fresh: OwlCorpusRegistry = { schema: 1, entries: new Map() };
    Object.defineProperty(realm, REGISTRY_SLOT, { value: fresh, writable: true, configurable: true });
    return fresh;
  }
  return isRegistry(existing) ? existing : null;
}
/** `owner`: the activation that owns the cache (v2 capabilities); registers it in the realm registry under that key. */
export function createOwlCorpusCache(owner?: string): OwlCorpusCache {
  const cache: OwlCorpusCache = { files: new Map(), evicted: new Set(), timer: null, ...(owner !== undefined ? { owner } : {}) };
  if (owner !== undefined) getOwlCorpusRegistry()?.entries.set(owner, { cache, measure: () => cacheFigures(cache) });
  return cache;
}
const DEFAULT_CACHE: OwlCorpusCache = { files: FILES, evicted: BUDGET_EVICTED, timer: null };
const OWNED_CACHE = new WeakMap<Database, OwlCorpusCache>();
export function bindOwlCorpusCache(db: Database, cache: OwlCorpusCache): void { OWNED_CACHE.set(db, cache); }
export function inheritOwlCorpusCache(source: Database | undefined | null, target: Database): void {
  const cache = source && OWNED_CACHE.get(source); if (cache) bindOwlCorpusCache(target, cache);
}
export function releaseOwlCorpusCache(cache: OwlCorpusCache): void {
  if (cache.timer) clearTimeout(cache.timer);
  cache.timer = null; cache.files.clear(); cache.evicted.clear();
  // Only this cache's own entry: a key reused by another cache is never removed by this release.
  if (cache.owner !== undefined) {
    const registry = getOwlCorpusRegistry();
    if (registry?.entries.get(cache.owner)?.cache === cache) registry.entries.delete(cache.owner);
  }
}
const cacheFor = (db?: Database): OwlCorpusCache => db && OWNED_CACHE.get(db) || DEFAULT_CACHE;
/** Retained cache budgets, applied to the resident estimate; in-flight query working memory is reported separately. */
export const OWL_CORPUS_BYTES_PER_PROJECT = 96 * 1024 * 1024;
export const OWL_CORPUS_BYTES_TOTAL = 256 * 1024 * 1024;
let projectBudget = OWL_CORPUS_BYTES_PER_PROJECT, totalBudget = OWL_CORPUS_BYTES_TOTAL;
/** Private test seam: exercise eviction without allocating hundreds of megabytes. */
export function __testOnlyOwlCorpusBudgets(project = OWL_CORPUS_BYTES_PER_PROJECT, total = OWL_CORPUS_BYTES_TOTAL): void {
  if (!Number.isSafeInteger(project) || project < 1 || !Number.isSafeInteger(total) || total < 1) throw new Error('CP114_INVALID_CACHE_BUDGET');
  projectBudget = project; totalBudget = total;
}
/**
 * A project reached only through cross-project leases is released after this long unused. Remote searches come in bursts
 * within one piece of work; ten minutes keeps a burst warm (a remote rebuild costs a cold first call) without holding other
 * projects' corpora for the rest of a long-lived window. The home project is not released on idle.
 * CP-stm-120 M3: a project's archived partition is released after the same interval unused, home or remote, for the same
 * reason: include_archived searches are rare and come within one piece of work, and a rebuild costs one cold archived pass.
 */
export const OWL_CORPUS_REMOTE_IDLE_MS = 10 * 60 * 1000;
let remoteIdleMs = OWL_CORPUS_REMOTE_IDLE_MS;
/** Private test seam: a short remote idle interval. */
export function __testOnlyOwlCorpusRemoteIdle(ms = OWL_CORPUS_REMOTE_IDLE_MS): void {
  if (!Number.isSafeInteger(ms) || ms < 1) throw new Error('CP114_INVALID_IDLE');
  remoteIdleMs = ms;
  if (DEFAULT_CACHE.timer) { clearTimeout(DEFAULT_CACHE.timer); DEFAULT_CACHE.timer = null; }
  armSweep();
}
/**
 * Release remote-only projects unused for the idle interval; returns how many were released. M3: also release every
 * archived partition unused for the interval (counted in stats.archivedIdle, not in the return value).
 */
export function owlCorpusSweep(now = Date.now(), cache = DEFAULT_CACHE): number {
  let released = 0;
  for (const [key, file] of cache.files) {
    if (!file.home && now - file.used >= remoteIdleMs) { cache.files.delete(key); released++; }
    else if (file.arch && now - file.arch.used >= remoteIdleMs) { file.arch = null; OWL_CORPUS.stats.archivedIdle++; }
  }
  OWL_CORPUS.stats.remoteReleased += released;
  return released;
}
function armSweep(cache = DEFAULT_CACHE): void {
  if (cache.timer) return;
  let due = Infinity;
  for (const file of cache.files.values()) {
    if (!file.home) due = Math.min(due, file.used + remoteIdleMs);
    if (file.arch) due = Math.min(due, file.arch.used + remoteIdleMs);
  }
  if (due === Infinity) return;
  cache.timer = setTimeout(() => { cache.timer = null; owlCorpusSweep(Date.now(), cache); armSweep(cache); }, Math.max(0, due - Date.now()) + 25);
  (cache.timer as { unref?: () => void }).unref?.(); // never keeps a process alive
}
/** Epochs are process-wide and only increase, so no connection's remembered epoch can equal a later file state's by accident (a reset included). */
let EPOCH = 0;
const CONNS = new WeakMap<Database, { token: string; epoch: number; key: string }>();
const ENSURED = new WeakMap<Database, boolean>();

const GEN = 'sams_owl114_gen', TRIGGERS = ['sams_owl114_ins', 'sams_owl114_upd', 'sams_owl114_del'] as const;
const GUARDS = ['sams_owl114_gen_ins', 'sams_owl114_gen_upd', 'sams_owl114_gen_del'] as const;
/**
 * Before the call's read snapshot: create this connection's TEMP counter, its watch triggers and its guards, once (token mode
 * only). Reserved objects already present on a connection this module has not set up were not created by it (contract (b)):
 * that connection is never trusted. A connection whose objects later go missing stays untrusted (validated every call).
 */
export function owlCorpusEnsure(db: Database): void {
  if (OWL_CORPUS.mode !== 'token' || ENSURED.has(db)) return;
  try {
    const found = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name LIKE 'sams\\_owl114\\_%' ESCAPE '\\'").get()!.n;
    if (found > 0) { ENSURED.set(db, false); return; }
    db.exec(`CREATE TEMP TABLE ${GEN} (g INTEGER NOT NULL);
      INSERT INTO ${GEN} (g) VALUES (0);
      CREATE TEMP TRIGGER ${GUARDS[0]} BEFORE INSERT ON ${GEN} BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${GUARDS[1]} BEFORE UPDATE ON ${GEN} WHEN NEW.g IS NOT OLD.g + 1 BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${GUARDS[2]} BEFORE DELETE ON ${GEN} BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${TRIGGERS[0]} AFTER INSERT ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;
      CREATE TEMP TRIGGER ${TRIGGERS[1]} AFTER UPDATE ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;
      CREATE TEMP TRIGGER ${TRIGGERS[2]} AFTER DELETE ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;`);
    ENSURED.set(db, true);
  } catch { ENSURED.set(db, false); }
}
function readToken(db: Database): string | null {
  if (OWL_CORPUS.mode !== 'token' || ENSURED.get(db) !== true) return null;
  try {
    const present = (db.query<{ n: number }, []>(
      `SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE type = 'trigger' AND ((tbl_name = 'state_entries' AND name IN ('${TRIGGERS.join("', '")}'))
        OR (tbl_name = '${GEN}' AND name IN ('${GUARDS.join("', '")}')))`).get())?.n;
    const gen = db.query<{ g: number }, []>(`SELECT g FROM temp.${GEN}`).get();
    if (present !== TRIGGERS.length + GUARDS.length || !gen) { ENSURED.set(db, false); return null; }
    const dv = db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version;
    const sv = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version;
    // Re-audit R2: the TEMP schema's own version moves on any TEMP DDL, so a helper trigger dropped and recreated between calls
    // (with writes it never saw in between) cannot reproduce the remembered token; current presence alone does not prove coverage.
    const tv = db.query<{ schema_version: number }, []>('PRAGMA temp.schema_version').get()!.schema_version;
    return `${dv}|${gen.g}|${sv}|${tv}`;
  } catch { ENSURED.set(db, false); return null; }
}

/** The same freshness evidence serves every ranker's page memo, independently of window scoring. */
export function owlPageMemoToken(db: Database): string | null { return owlCorpusUsable(db) ? readToken(db) : null; }

/**
 * Private test seam (M3): each retained corpus's key, current and archived row ids (null: no archived partition), pending flag,
 * and the two partitions' resident estimates in bytes.
 */
export function __testOnlyOwlCorpusPartitions(): { key: string; current: number[]; archived: number[] | null; pending: boolean; currentBytes: number; archivedBytes: number }[] {
  const ids = (m: Map<number, RowState>) => [...m.keys()].sort((a, b) => a - b);
  return [...FILES].map(([key, f]) => ({ key, current: ids(f.rows), archived: f.arch ? ids(f.arch.rows) : null, pending: f.pending,
    currentBytes: fileBytes(f), archivedBytes: archBytes(f) }));
}
/** Retained estimate of every project, archived partitions included. */
export function owlCorpusMemory(cache = DEFAULT_CACHE): { projects: number; estimatedBytes: number } {
  let estimatedBytes = 0;
  for (const file of cache.files.values()) estimatedBytes += retainedBytes(file);
  return { projects: cache.files.size, estimatedBytes };
}

const MIB = 1024 * 1024;
const mib = (bytes: number): number => Math.round(bytes / MIB * 100) / 100;
/** CP-stm-120 M2: what one call did with its project's retained corpus (search observation, per target). */
export interface OwlCorpusCallTelemetry {
  /**
   * cold: no retained corpus (every row built); rebuilt: cold because a budget dropped this corpus earlier in the process;
   * trusted: the connection's token proved it current; revalidated: rows compared. (An OWL pass that ran without the corpus
   * reports { state: 'uncached' } alone: see OwlCorpusUncached.)
   */
  state: 'cold' | 'rebuilt' | 'trusted' | 'revalidated';
  /** This database connection had no corpus binding before the call (a new or reopened handle, or a tokenless store). */
  new_handle: boolean;
  rows_built: number;
  /** The corpus's resident estimate after the call (MiB, two decimals): its current rows plus any retained archived partition (M3). */
  est_mib: number;
  /** The corpus (its current rows) was not retained after the call (over a budget): the project's next call starts cold. */
  evicted: boolean;
}
/** CP-stm-120 M2: an OWL pass that ranked without the retained corpus (replay, a caller's transaction, a shadowing TEMP table, mode off). */
export interface OwlCorpusUncached { state: 'uncached' }
function cacheFigures(cache: OwlCorpusCache): OwlCorpusFigures {
  let estimatedBytes = 0, archivedBytes = 0;
  for (const file of cache.files.values()) { estimatedBytes += retainedBytes(file); archivedBytes += archBytes(file); }
  return { projects: cache.files.size, estimatedBytes, archivedBytes };
}
/**
 * CP-stm-132 D: every live registered activation's retained-corpus estimate, summed from raw bytes and rounded once. A corpus
 * two activations both retain (one as its home, one as a remote) counts twice: both copies are resident. An estimate of
 * retained corpus bytes, not measured process memory (RSS). An entry whose measurement throws makes the total unknown.
 */
function allActivations(cache: OwlCorpusCache): Record<string, unknown> | undefined {
  if (cache === DEFAULT_CACHE || cache.owner === undefined) return undefined;
  const registry = getOwlCorpusRegistry();
  if (!registry) return { unknown: 'registry_slot_incompatible' };
  if (registry.entries.get(cache.owner)?.cache !== cache) return { unknown: 'activation_not_registered' };
  let projects = 0, estimated = 0, archived = 0, largest = 0;
  try {
    for (const entry of registry.entries.values()) {
      const figures = entry.measure();
      projects += figures.projects; estimated += figures.estimatedBytes; archived += figures.archivedBytes;
      largest = Math.max(largest, figures.estimatedBytes);
    }
  } catch { return { unknown: 'measure_failed' }; }
  return { scope: 'live_activations', measure: 'retained_corpus_estimate', activations: registry.entries.size, projects,
    estimated_mib: mib(estimated), archived_mib: mib(archived), largest_activation_mib: mib(largest) };
}
/** CP-stm-120 M2: this process's retained OWL corpora, for sams_status (estimates, not measured memory). */
export function owlCorpusStatus(db?: Database): Record<string, unknown> {
  const cache = cacheFor(db), files = cache.files;
  let total = 0, largest = 0, archived = 0;
  for (const file of files.values()) { const b = retainedBytes(file); total += b; largest = Math.max(largest, b); archived += archBytes(file); }
  const s = OWL_CORPUS.stats;
  const service = allActivations(cache);
  return { ...(cache === DEFAULT_CACHE ? {} : { retention_scope: 'activation', counters_scope: 'loaded_module' }),
    ...(service ? { all_activations: service } : {}),
    projects: files.size, estimated_mib: mib(total), largest_mib: mib(largest), archived_mib: mib(archived),
    budgets: { project_mib: mib(projectBudget), total_mib: mib(totalBudget) },
    // A cold call is never trusted (its file's epoch is 0), so `validated` counts cold and revalidated calls.
    calls: { cold: s.coldCalls - s.rebuiltCalls, rebuilt: s.rebuiltCalls, trusted: s.trusted, revalidated: s.validated - s.coldCalls }, rows_built: s.contentRows,
    evictions: { over_project_budget: s.evictedOverProject, over_total_budget: s.evictedOverTotal, remote_idle: s.remoteReleased,
      archived_idle: s.archivedIdle, archived_over_budget: s.archivedOverBudget } };
}
/**
 * Resident-memory estimate (memory F3). Typed arrays (row term data, the term pool, the postings index, frequencies) count
 * their byteLength. Rows add per-item costs: EST.row per row (its state, text, model, views, SHA string and map entry),
 * EST.piece per piece (view and span), EST.char per header character. The total takes a resident factor (allocator and page
 * slack). Calibrated against the working set released when corpora are dropped, on five workloads at 60f8c2d1 (ordinary day x2,
 * 3,000-call run, C9-like, all-rows build): 1.4 read 4-22% low on all five, so 1.6 centres them within about +/-10%
 * (Artifacts_Agents/evidence/cp114/memory/, F3 calibration).
 */
const EST = { row: 1130, piece: 130, char: 1, resident: 1.6 };
function rowBytes(model: OwlCompactModel, headerChars: number): number {
  return model.data.byteLength + EST.row + EST.piece * model.pieces.length + EST.char * headerChars;
}
/** The current rows' corpus: rows, the term pool (shared with the archived partition), postings and frequencies. */
function fileBytes(file: FileState): number {
  const ix = file.idx;
  const raw = file.bytes + file.pool.bytes
    + ix.off.byteLength + ix.slot.byteLength + ix.occ.byteLength + ix.map.byteLength + ix.mark.byteLength
    + (file.pop ? file.pop.df.byteLength + file.pop.ids.length * 16 : 0);
  return Math.round(raw * EST.resident);
}
/** M3: the archived partition's rows, by the same per-row estimate and resident factor (its terms are in the file's pool). */
function archBytes(file: FileState): number { return file.arch ? Math.round(file.arch.bytes * EST.resident) : 0; }
function retainedBytes(file: FileState): number { return fileBytes(file) + archBytes(file); }
/**
 * Budget eviction. A file over the per-project budget is dropped whole; an archived partition over its own copy of it is
 * dropped alone (M3); then least-recently-used files go while the aggregate is over. A file a cross-project phase 1 left
 * pending is skipped (counted, never dropped) until its own phase 2 or a settle (M3: no eviction between phases; see the
 * header for overlapping calls).
 */
function trimFiles(cache = DEFAULT_CACHE): void {
  const FILES = cache.files, BUDGET_EVICTED = cache.evicted;
  let total = 0;
  for (const [key, file] of FILES) {
    if (file.pending) { total += retainedBytes(file); continue; }
    if (fileBytes(file) > projectBudget) { FILES.delete(key); BUDGET_EVICTED.add(key); OWL_CORPUS.stats.evictedOverProject++; continue; }
    if (file.arch && archBytes(file) > projectBudget) { file.arch = null; OWL_CORPUS.stats.archivedOverBudget++; }
    total += retainedBytes(file);
  }
  for (const [key, file] of FILES) {
    if (total <= totalBudget) break;
    if (file.pending) continue;
    FILES.delete(key); BUDGET_EVICTED.add(key); total -= retainedBytes(file); OWL_CORPUS.stats.evictedOverTotal++;
  }
}
/**
 * M3: the end of a cross-project call: apply the budgets its phase 1 deferred (every pending file). Called by the dispatcher
 * after phase 2, whether or not each project's phase 2 ran.
 */
export function owlCorpusSettle(db?: Database): void {
  const cache = cacheFor(db);
  for (const file of cache.files.values()) file.pending = false;
  trimFiles(cache);
  armSweep(cache);
}

/**
 * Whether this call may use the cache at all, read inside its snapshot (audit M2): a TEMP table or view named state_entries would
 * shadow the main table for the call's unqualified reads, while the token watches main.state_entries; such a call takes the
 * uncached path. (Calls inside a caller's open transaction are excluded by the caller before the snapshot: audit M1.)
 */
export function owlCorpusUsable(db: Database): boolean {
  if (OWL_CORPUS.mode === 'off') return false;
  // Re-audit R1: SQLite resolves identifiers case-insensitively, so STATE_ENTRIES or State_Entries shadows as well
  try { return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name = 'state_entries' COLLATE NOCASE AND type IN ('table', 'view')").get()!.n === 0; }
  catch { return false; }
}

const sameNarrow = (st: RowState, r: OwlNarrowRow) => st.text.entry_id === r.entry_id && st.text.subject === r.subject_id
  && st.text.section === r.section && st.text.tags === r.tags && st.text.triggers === r.triggers;
type Header = { id: number; version: number; title: string | null; compact_summary: string | null };
type Head = Header & { content: string };
type FullHead = Head & OwlNarrowRow;

/** One OWL call's view of the cache, opened inside its read snapshot after the first table read. */
export class OwlCorpusCall {
  private readonly cache: OwlCorpusCache;
  private readonly file: FileState;
  private readonly epoch: number;
  readonly trusted: boolean;
  /**
   * CP-stm-114 I1: this connection's token as read inside the call's snapshot (null: none). The search page phase's memo
   * (search-page-memo.ts) borrows it as its only freshness evidence; no token, no memo.
   */
  readonly token: string | null;
  private readonly stale = OWL_CORPUS.mode === 'stale-control';
  /** CP-stm-120 M2: this call's retained-corpus key, whether it found none (and why), whether its connection was unbound, and the rows it built. */
  private readonly key: string;
  private readonly cold: boolean;
  private readonly rebuilt: boolean;
  private readonly newHandle: boolean;
  private built = 0;
  /** M3: this call read or built an archived row (its finish marks the partition used). */
  private archUsed = false;
  /** retention 'remote': reached through a cross-project lease (released after OWL_CORPUS_REMOTE_IDLE_MS unused, unless ever 'home'). */
  constructor(private readonly db: Database, key: string, private readonly project: string, private readonly modelOf: (text: OwlEntryText, version: number) => OwlEntryModel,
    projectIdentity = project, retention: 'home' | 'remote' = 'home') {
    const cache = this.cache = cacheFor(db), FILES = cache.files, BUDGET_EVICTED = cache.evicted;
    key = JSON.stringify([key, projectIdentity, project]);
    this.key = key;
    trimFiles(cache);
    let file = FILES.get(key);
    this.cold = !file;
    this.rebuilt = !file && BUDGET_EVICTED.delete(key);
    if (!file) { file = { rows: new Map(), pop: null, epoch: 0, idx: newIndex(), pool: new OwlTermPool(), bytes: 0, home: false, used: 0, arch: null, pending: false }; OWL_CORPUS.stats.coldCalls++; }
    if (this.rebuilt) OWL_CORPUS.stats.rebuiltCalls++;
    FILES.delete(key); FILES.set(key, file); // least-recently-used projects leave first
    if (retention === 'home') file.home = true;
    file.used = Date.now();
    armSweep(cache);
    this.file = file;
    const token = readToken(db), conn = CONNS.get(db);
    this.token = token;
    this.newHandle = !conn;
    this.trusted = this.stale ? file.epoch > 0 : token !== null && !!conn && conn.key === key && conn.token === token && conn.epoch === file.epoch;
    if (!this.trusted) {
      file.epoch = ++EPOCH;
      if (token !== null) CONNS.set(db, { token, epoch: file.epoch, key }); else { CONNS.delete(db); OWL_CORPUS.stats.tokenless++; }
      OWL_CORPUS.stats.validated++;
    } else OWL_CORPUS.stats.trusted++;
    this.epoch = file.epoch;
  }

  /** Texts (content empty) and models for the call's rows (aligned with `rows`); header fields are the rows' own (non-replay: applied = stored). */
  rows(rows: readonly OwlNarrowRow[], witnesses?: StateVectorRead): OwlCorpusRow[] {
    const out = new Array<RowState>(rows.length);
    let need: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!, st = this.stateOf(r);
      if (st && (this.stale || st.stamp === this.epoch)) { if (this.stale || (sameNarrow(st, r) && st.project === this.project)) { out[i] = st; continue; } OWL_CORPUS.stats.narrowMismatch++; }
      need.push(i);
    }
    // A reopened connection cannot borrow another handle's token. Its snapshot-validated per-row accessor
    // SHA can, however, certify unchanged content while these headers are still read live. Tokenless/helper-
    // excluded calls keep the original raw path; a refusal is not a witness or a page-memo token.
    if (need.length && this.token !== null && witnesses?.ok) {
      const heads = new Map<number, Header>();
      for (const h of this.db.query<Header, [string]>('SELECT id, version, title, compact_summary FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
        .all(JSON.stringify(need.map(i => rows[i]!.id)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const raw: number[] = [];
      for (const i of need) {
        const r = rows[i]!, h = heads.get(r.id), st = this.stateOf(r);
        if (!h) throw new Error(`CP114 OWL: row ${r.id} unreadable`);
        const witness = witnesses.get(r.id)?.contentSha256;
        if (st && witness && /^[a-f0-9]{64}$/.test(witness) && st.contentSha256 === witness && st.version === h.version
          && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, r) && st.project === this.project) {
          st.stamp = this.epoch; out[i] = st; OWL_CORPUS.stats.witnessed++;
        } else raw.push(i);
      }
      need = raw;
    }
    if (need.length) {
      const heads = new Map<number, Head>();
      for (const h of this.db.query<Head, [string]>('SELECT id, version, title, compact_summary, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
        .all(JSON.stringify(need.map(i => rows[i]!.id)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { i: number; h: FullHead }[] = [];
      for (const i of need) {
        const r = rows[i]!, h = heads.get(r.id);
        if (!h) throw new Error(`CP114 OWL: row ${r.id} unreadable`);
        const st = this.stateOf(r);
        if (st && st.version === h.version && st.contentSha256 === sha(h.content) && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, r) && st.project === this.project) { st.stamp = this.epoch; out[i] = st; }
        else rebuild.push({ i, h: { ...h, entry_id: r.entry_id, subject_id: r.subject_id, section: r.section, tags: r.tags, triggers: r.triggers } });
      }
      const built = this.build(rebuild.map(x => x.h), rebuild.map(x => archivedRow(rows[x.i]!)));
      rebuild.forEach((x, k) => { out[x.i] = built[k]!; });
    }
    return out;
  }

  /** M3: the row's retained state in the partition its live validity names (archived rows never read the current partition). */
  private stateOf(r: OwlNarrowRow): RowState | undefined {
    if (!archivedRow(r)) return this.file.rows.get(r.id);
    this.archUsed = true;
    return this.file.arch?.rows.get(r.id);
  }

  /**
   * owlScoreCall's presence for rows returned by rows() in this call: each row's present query terms (ascending term index) with
   * owlOccurrence masks. Two strategies give the same arrays (the index stores owlOccurrence for every token of a row's whole):
   * walking the query terms' postings, or probing each row's whole for each term. 'auto' takes the rows strategy when its probes
   * (weighted 8x a posting step) are fewer than the postings, so the work is bounded by the call's rows, not the cached population
   * (re-audit S2). Marking the rows is per row (a call stamp), not a sweep of every slot. `strategy` is a test seam.
   */
  presence(rows: readonly OwlCorpusRow[], terms: readonly string[], strategy: 'auto' | 'postings' | 'rows' = OWL_CORPUS.presence): OwlPresence {
    const file = this.file;
    let ix = file.idx;
    // Fold when many rows wait outside the postings, or dead slots outnumber live ones (the earlier rebuild rule).
    if (ix.slots - ix.csr > Math.max(256, ix.csr >> 3) || ix.dead > Math.max(2000, ix.slots - ix.dead)) { ix = foldIndex(file, ix); file.idx = ix; }
    const n = rows.length, nT = terms.length, start = new Int32Array(n + 1), ids = new Int32Array(nT), off = ix.off, folded = off.length - 1;
    let total = 0;
    for (let j = 0; j < nT; j++) {
      const id = file.pool.id(terms[j]!);
      ids[j] = id === undefined ? -1 : id;
      if (id !== undefined && id < folded) total += off[id + 1]! - off[id]!;
    }
    if (strategy === 'rows' || (strategy === 'auto' && 8 * n * nT < total)) {
      OWL_CORPUS.stats.presenceRows++;
      const tj: number[] = [], oc: number[] = [];
      for (let i = 0; i < n; i++) {
        const m = rows[i]!.model;
        for (let j = 0; j < nT; j++) { const id = ids[j]!; if (id < 0) continue; const k = m.find(id); if (k >= 0) { tj.push(j); oc.push(m.data[m.width + k]!); } }
        start[i + 1] = tj.length;
      }
      return { start, term: Int32Array.from(tj), occ: Int32Array.from(oc) };
    }
    if (ix.map.length < ix.slots) { const cap = Math.max(ix.slots, 2 * ix.map.length, 1024); ix.map = new Int32Array(cap); ix.mark = new Int32Array(cap); ix.gen = 0; }
    if (++ix.gen > 0x3fffffff) { ix.mark.fill(0); ix.gen = 1; }
    const g = ix.gen, map = ix.map, mark = ix.mark, slot = ix.slot, po = ix.occ, csr = ix.csr;
    // Rows outside the postings (built since the fold, or - defensively - not the file's current state) are probed directly.
    let probed: number[] | null = null;
    for (let i = 0; i < n; i++) {
      const r = rows[i]!, s = r.slot;
      if (s < csr && file.rows.get(r.id) === r) { mark[s] = g; map[s] = i; } else (probed ??= []).push(i);
    }
    for (let j = 0; j < nT; j++) {
      const id = ids[j]!; if (id < 0 || id >= folded) continue;
      for (let e = off[id]!, end = off[id + 1]!; e < end; e++) { const s = slot[e]!; if (mark[s] === g) start[map[s]! + 1]!++; }
    }
    if (probed) OWL_CORPUS.stats.probedRows += probed.length;
    if (probed) for (const i of probed) { const m = rows[i]!.model; let c = 0; for (let j = 0; j < nT; j++) if (ids[j]! >= 0 && m.find(ids[j]!) >= 0) c++; start[i + 1] = c; }
    for (let i = 0; i < n; i++) start[i + 1]! += start[i]!;
    const term = new Int32Array(start[n]!), occ = new Int32Array(start[n]!), pos = start.slice(0, n);
    for (let j = 0; j < nT; j++) {
      const id = ids[j]!; if (id < 0 || id >= folded) continue;
      for (let e = off[id]!, end = off[id + 1]!; e < end; e++) { const s = slot[e]!; if (mark[s] === g) { const q = pos[map[s]!]!++; term[q] = j; occ[q] = po[e]!; } }
    }
    if (probed) for (const i of probed) {
      const m = rows[i]!.model; let q = pos[i]!;
      for (let j = 0; j < nT; j++) { const id = ids[j]!; if (id < 0) continue; const k = m.find(id); if (k >= 0) { term[q] = j; occ[q] = m.data[m.width + k]!; q++; } }
    }
    return { start, term, occ };
  }

  /** IDF over the population P (its ids from the call's population query), as owlIdf over P's models, from the cached frequencies. */
  idf(terms: readonly string[], popIds: readonly number[]): Idf {
    let pop = this.file.pop;
    if (!(pop && (this.stale || (pop.stamp === this.epoch && sameIds(pop.ids, popIds))))) pop = this.refreshPop(popIds);
    const df = new Map<string, number>(), counts = pop.df, pool = this.file.pool;
    for (const t of terms) { const id = pool.id(t), n = id === undefined || id >= counts.length ? 0 : counts[id]!; if (n > 0 && !df.has(t)) df.set(t, n); }
    return { n: popIds.length, df };
  }

  private refreshPop(popIds: readonly number[]): PopState {
    const states = new Array<RowState>(popIds.length), need: number[] = [];
    for (let k = 0; k < popIds.length; k++) {
      const st = this.file.rows.get(popIds[k]!);
      if (st && st.stamp === this.epoch && st.project === this.project) states[k] = st; else need.push(k);
    }
    if (need.length) {
      const heads = new Map<number, FullHead>();
      for (const h of this.db.query<FullHead, [string]>(`SELECT id, entry_id, version, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries
          WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).all(JSON.stringify(need.map(k => popIds[k]!)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { k: number; h: FullHead }[] = [];
      for (const k of need) {
        const id = popIds[k]!, h = heads.get(id);
        if (!h) throw new Error(`CP114 OWL: population row ${id} unreadable`);
        const st = this.file.rows.get(id);
        if (st && st.version === h.version && st.contentSha256 === sha(h.content) && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, h) && st.project === this.project) { st.stamp = this.epoch; states[k] = st; }
        else rebuild.push({ k, h });
      }
      const built = this.build(rebuild.map(x => x.h));
      rebuild.forEach((x, j) => { states[x.k] = built[j]!; });
    }
    const old = this.file.pop, nT = this.file.pool.size;
    const add = (df: Int32Array, st: RowState, by: number) => { const d = st.model.data; for (let i = 0, w = st.model.width; i < w; i++) df[d[i]!]! += by; };
    let df: Int32Array;
    if (!old) {
      df = new Int32Array(nT);
      for (const st of states) add(df, st, 1);
      OWL_CORPUS.stats.dfBuilds++;
    } else {
      // updated in place (the old state is replaced below); grown, with slack, when the pool has outgrown it
      df = old.df.length >= nT ? old.df : (() => { const g = new Int32Array(Math.max(nT, Math.ceil(old.df.length * 1.25) + 1024)); g.set(old.df); return g; })();
      const was = new Map<number, RowState>(), now = new Map<number, RowState>();
      old.ids.forEach((id, k) => was.set(id, old.states[k]!));
      popIds.forEach((id, k) => now.set(id, states[k]!));
      for (const [id, st] of was) { const n = now.get(id); if (n !== st) add(df, st, -1); }
      for (const [id, st] of now) { const w = was.get(id); if (w !== st) add(df, st, 1); }
      OWL_CORPUS.stats.dfDeltas++;
    }
    const pop: PopState = { ids: [...popIds], states, df, stamp: this.epoch };
    this.file.pop = pop;
    this.retainCurrent(pop.ids);
    return pop;
  }

  /**
   * M3: the population is every current row of the project (validity at call time, independent of the request), so after its
   * refresh the current partition keeps exactly those rows: a row superseded, archived or deleted since it was built leaves
   * (its postings slot goes dead, as a replaced row's does), and the archived partition drops rows that are current again.
   * Retention only: this call's rows are population rows or archived-partition rows, and a dropped state is never consulted.
   */
  private retainCurrent(popIds: readonly number[]): void {
    const file = this.file, arch = file.arch;
    // refreshPop has just put a state for every population row in file.rows, so equal sizes mean nothing else is there.
    if (file.rows.size === popIds.length && !arch) return;
    const live = new Set(popIds);
    for (const [id, st] of file.rows) if (!live.has(id)) { file.rows.delete(id); file.bytes -= st.bytes; file.idx.dead++; }
    if (arch) for (const [id, st] of arch.rows) if (live.has(id)) { arch.rows.delete(id); arch.bytes -= st.bytes; }
  }

  /** Build row states into the current partition, or (archived[k], M3) into the archived partition: no postings slot there. */
  private build(heads: readonly FullHead[], archived?: readonly boolean[]): RowState[] {
    if (!heads.length) return [];
    OWL_CORPUS.stats.contentRows += heads.length;
    this.built += heads.length;
    return heads.map((h, k) => {
      const text: OwlEntryText = { entry_id: h.entry_id, title: h.title, summary: h.compact_summary, subject: h.subject_id, section: h.section, tags: h.tags,
        triggers: h.triggers, content: h.content ?? '' };
      const model = compactOwlModel(this.modelOf(text, h.version), this.file.pool);
      const bytes = rowBytes(model, [text.entry_id, text.title, text.summary, text.subject, text.section, text.tags, text.triggers].reduce((n, s) => n + (s?.length ?? 0), 0));
      const st: RowState = { id: h.id, version: h.version, contentSha256: sha(text.content), bytes, project: this.project, text: { ...text, content: '' }, model, stamp: this.epoch, slot: -1 };
      if (archived?.[k]) {
        const arch = this.file.arch ??= { rows: new Map(), bytes: 0, used: Date.now() };
        const old = arch.rows.get(h.id);
        if (old) arch.bytes -= old.bytes;
        arch.bytes += bytes;
        arch.rows.set(h.id, st);
        return st;
      }
      const old = this.file.rows.get(h.id);
      if (old) { this.file.idx.dead++; this.file.bytes -= old.bytes; }
      this.file.bytes += bytes;
      indexRow(this.file.idx, st);
      this.file.rows.set(h.id, st);
      return st;
    });
  }
  /**
   * Call after scoring. Eviction never invalidates objects held by this synchronous call. trim false (M3: a cross-project
   * phase 1) leaves this file's budget check pending for its phase 2 or the call's owlCorpusSettle().
   */
  finish(trim = true): void {
    const now = Date.now();
    this.file.used = now;
    if (this.archUsed && this.file.arch) this.file.arch.used = now;
    this.file.pending = !trim;
    if (trim) trimFiles(this.cache);
    armSweep(this.cache);
  }
  /** CP-stm-120 M2: read after finish(): the call's cache state, rows built, the corpus's estimate and whether it was kept. */
  telemetry(): OwlCorpusCallTelemetry {
    return { state: this.rebuilt ? 'rebuilt' : this.cold ? 'cold' : this.trusted ? 'trusted' : 'revalidated', new_handle: this.newHandle,
      rows_built: this.built, est_mib: mib(retainedBytes(this.file)), evicted: this.cache.files.get(this.key) !== this.file };
  }
}

const sha = (content: string): string => { OWL_CORPUS.stats.bodyHashes++; return createHash('sha256').update(content, 'utf8').digest('hex'); };
function newIndex(): TermIndex {
  return { off: new Int32Array(1), slot: new Int32Array(0), occ: new Int32Array(0), csr: 0, slots: 0, dead: 0, map: new Int32Array(0), mark: new Int32Array(0), gen: 0 };
}
/** A row state built after the last fold: the next slot, probed directly until the next fold. */
function indexRow(idx: TermIndex, st: RowState): void { st.slot = idx.slots++; }
/** Postings for every current row state, from the rows' arrays (sorted whole IDs and their stored masks), exact-sized. */
function foldIndex(file: FileState, old: TermIndex): TermIndex {
  OWL_CORPUS.stats.folds++;
  const nT = file.pool.size, off = new Int32Array(nT + 1);
  for (const st of file.rows.values()) { const d = st.model.data; for (let i = 0, w = st.model.width; i < w; i++) off[d[i]! + 1]!++; }
  for (let t = 0; t < nT; t++) off[t + 1]! += off[t]!;
  const slot = new Int32Array(off[nT]!), occ = new Int32Array(off[nT]!), pos = off.slice(0, nT);
  let s = 0;
  for (const st of file.rows.values()) {
    const d = st.model.data, w = st.model.width;
    st.slot = s;
    for (let i = 0; i < w; i++) { const q = pos[d[i]!]!++; slot[q] = s; occ[q] = d[w + i]!; }
    s++;
  }
  return { off, slot, occ, csr: s, slots: s, dead: 0, map: old.map, mark: old.mark, gen: old.gen };
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
