/** CP-stm-108 C13 (§2.5.2, §2.5.4, §2.5.5 as amended by §12): which family each consumer should be in, the pre-switch
 * checks and the commit, pin/follow/rollback, retention and purge, rebuild and restore handling, and status data.
 *
 * Wanted space: the project's pin, else the computer's embedding_gpu_space on a GPU-mode computer (a label nominates
 * this computer's binding for it; a full ID constrains it). CPU-only computers never retarget automatically; a pin is
 * explicit and is followed anywhere. A consumer still on nomic's legacy family already satisfies a nomic selection: no
 * target, no fill, no write (G-REGRESS).
 *
 * Reconciliation (§2.5.2's table, first matching row) runs at every open, after every command and inside the commit. It
 * first purges a retained family, and drops a parked target, whose space is retired on this computer or whose 90-day
 * backstop has passed. Retained nomic's automatic backstop also needs a readable federation census with no nomic-active
 * peer for that consumer. Every structural action takes BEGIN IMMEDIATE and re-plans under the lock; an unchanged consumer is only read.
 *
 * Checks run outside any lock at a recorded generation: coverage (leads and complete piece sets), unembeddable rows
 * (at most 10 and 0.1 % of current rows), a 32-vector integrity sample re-embedded one at a time (cosine ≥ 0.999), the
 * space's calibration record and, for files, CP-111's source state (a deferral, not a failure). The commit re-verifies
 * the generation, the wanted space, CP-111's state and an exact recount in BEGIN IMMEDIATE. A failed check re-runs at
 * each open and on a generation change (S4).
 *
 * Every change writes one operational-log line (S3); the operator's reason stays in vector_consumers.
 */
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { watchStatements } from '../core/slow-statement.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ENTRY_TYPES, type EmbeddingProvider } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { getRegisteredProjects, openFederationReadonly } from '../core/federation.js';
import { recordVectorSpaceChange, type VectorSpaceChangeAction, type VectorSpaceChangeCause } from '../core/embedding-operational-log.js';
import { REQUIRED_FILE_LAYOUT_VERSION } from '../core/file-layout-schema.js';
import { createLegacyVecTable, INDEX_TABLES_RECREATED_KEY } from '../core/schema.js';
import { embedDrainBatch } from '../embedding/drain-batch.js';
import { spaceServableHere } from '../embedding/space-query.js';
import { gpuSpaceSelectionMatches, type EmbeddingSpaceSelection } from '../embedding/space-selection.js';
import { calibrationForSpace } from '../embedding/space-calibration.js';
import {
  consumerFamilies, consumerRowsSql, createSpaceFamilySet, currentPredicateSql, dropSpaceFamilySet, installSpaceFamilyTriggers,
  LEGACY_CONSUMER_TABLES, PIECE_THRESHOLD_UNITS, PIECES_CHUNKER_VERSION, readVectorConsumer, SPACE_FAMILY_SPACES,
  spaceFamilySet, spaceFamilySets, VECTOR_CONSUMERS, vectorConsumersAvailable,
  type ConsumerFamily, type SpaceFamilySet, type VectorConsumer, type VectorConsumerRow,
} from '../embedding/space-families.js';
import { splitBalancedSpans } from '../embedding/text-spans.js';
import { clearVectorFamilyProvenance, physicalVectorRowidsSql, vectorFamily } from '../embedding/vector-family.js';
import { NO_ELIGIBLE_ROWIDS_SQL } from '../embedding/vector-coverage.js';
import {
  eligibleRowidsSql, FAMILY_REBUILD_SEEN_KEY, familyRebuildPending, getEligibleVectors, labelFor, tableActiveSpace,
} from '../embedding/vector-space.js';
import { fileSourceState } from '../files/source-state.js';
import { FAMILY_CLAIM_EXPIRY_MS, type SpaceProviderResolver } from './space-migration.js';

export const RETENTION_BACKSTOP_DAYS = 90;
export const CHECK_UNEMBEDDABLE_MAX = 10;
export const CHECK_UNEMBEDDABLE_SHARE = 0.001;
export const CHECK_SAMPLE_SIZE = 32;
export const CHECK_SAMPLE_COSINE = 0.999;
/** Rows listed in status as having failed three or more times (S2). */
export const STATUS_ATTEMPT_ROWS = 20;

const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
const LEGACY_NOMIC_LABELS: readonly string[] = Object.freeze([labelFor('webgpu/fp16'), labelFor('cpu/q8')]
  .filter((label): label is string => typeof label === 'string'));
const LEGACY_SOURCE: Readonly<Record<VectorConsumer, string>> = Object.freeze({
  state: 'state_entries', files: 'project_files', sessions: 'session_message_embeddings',
});
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const tableExists = (db: Database, table: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

// ─── Environment ───────────────────────────────────────────────────────────

export type BackstopFederation =
  | { readonly kind: 'none' }
  | { readonly kind: 'configured'; readonly root: string }
  | { readonly kind: 'unknown' };

export interface SpaceSwitchEnvironment {
  /** embedding_gpu_space and embedding_retired_spaces, from computer configuration only (mode.ts). */
  readonly selection: EmbeddingSpaceSelection;
  readonly mode: 'gpu' | 'cpu_only';
  /** Whether this computer can serve a space a new target would be filled in (a full ID or a label). Stream A owns the
   * answer: an admitted binding, the broker, and S6's total-memory need. Asked only before creating a target. */
  readonly canServe: (space: string) => boolean;
  /** sqlite-vec is loaded on the connection: structural actions (create, drop, purge) need it. */
  readonly vecLoaded: boolean;
  /** Explicit caller fact: none has no peers; configured roots must be readable before nomic expires;
   * unknown (intent-only commands) permits no automatic backstop. Read only when due, once per project open. */
  readonly backstopFederation: BackstopFederation;
  readonly now?: () => Date;
}
/** Without stream A's broker context: nomic's legacy space can be re-made (its drains exist); no per-space family is
 * servable, so no fill starts toward one. */
export function defaultCanServe(space: string): boolean { return LEGACY_NOMIC_LABELS.includes(space) || isLegacyNomicSpaceId(space); }
/** Production servability for reconciliation (asked only before creating a target): nomic's legacy labels as before;
 * any other space through stream A's spaceServableHere on this database's provider, which composes and starts nothing.
 * A setup or capacity refusal becomes known only after this computer's first 8B start reports it (stream A, ISC 14068).
 * No provider (no broker composition) leaves defaultCanServe's answer. */
export function canServeHere(base: EmbeddingProvider | null): (space: string) => boolean {
  return space => defaultCanServe(space) || (base !== null && spaceServableHere(base, space).servable);
}
function isLegacyNomicSpaceId(space: string): boolean {
  const label = space.split('@')[0] ?? '';
  return space.includes('@') && LEGACY_NOMIC_LABELS.includes(label);
}

const sqlNow = (env: SpaceSwitchEnvironment) => (env.now?.() ?? new Date()).toISOString().replace('T', ' ').slice(0, 19);
function projectDigest(db: Database): string { return createHash('sha256').update(db.filename || ':memory:', 'utf8').digest('hex').slice(0, 16); }
function log(db: Database, consumer: VectorConsumer, action: VectorSpaceChangeAction, cause: VectorSpaceChangeCause,
  from: string | null, to: string | null, reason?: string): void {
  const generation = readVectorConsumer(db, consumer)?.generation ?? 0;
  recordVectorSpaceChange({ project: projectDigest(db), consumer, action, cause, from, to, generation, ...(reason === undefined ? {} : { reason }) });
}

// ─── Spaces of families ───────────────────────────────────────────────────

function spaceLabel(db: Database, spaceId: string): string | null {
  return db.query<{ label: string | null }, [string]>('SELECT label FROM vector_spaces WHERE space_id=?').get(spaceId)?.label ?? null;
}
/** The family's space: compiled sets carry theirs; a legacy family's is CP-106's declaration (null before its first
 * vector), or, for a re-made legacy target, the selection it was created for. */
export function familySpace(db: Database, family: ConsumerFamily): string | null {
  if (family.set) return family.set.space.spaceId;
  return (family.legacy ? tableActiveSpace(db, family.table) : null) ?? family.spaceId ?? null;
}
function familyMatches(db: Database, family: ConsumerFamily, selection: string): boolean {
  if (family.set) return gpuSpaceSelectionMatches(selection, family.set.space);
  if (!family.legacy) return false;
  const id = familySpace(db, family);
  if (!id) return LEGACY_NOMIC_LABELS.includes(selection);
  return selection === id || selection === spaceLabel(db, id) || selection === id.split('@')[0];
}
function retiredSpace(db: Database, env: SpaceSwitchEnvironment, family: ConsumerFamily): boolean {
  const id = familySpace(db, family);
  return !!id && env.selection.retiredSpaces.includes(id);
}
/** A selection naming a retired space is never filled toward (finalisation is the move off it). */
function selectionRetired(db: Database, env: SpaceSwitchEnvironment, selection: string): boolean {
  return env.selection.retiredSpaces.some(id => id === selection || spaceLabel(db, id) === selection || id.split('@')[0] === selection);
}
function backstopPassed(at: string | null, env: SpaceSwitchEnvironment): boolean {
  if (!at) return false;
  const then = Date.parse(`${at.replace(' ', 'T')}${/Z|[+-]\d\d:\d\d$/.test(at) ? '' : 'Z'}`);
  return Number.isFinite(then) && (env.now?.() ?? new Date()).getTime() - then >= RETENTION_BACKSTOP_DAYS * 86_400_000;
}

// A blocked backstop is retried at the next open, not on every background recovery turn in this one.
const backstopChecks = new WeakMap<SpaceSwitchEnvironment, WeakMap<Database, Map<VectorConsumer, string | null>>>();
function readNomicBackstopBlocker(consumer: VectorConsumer, context: BackstopFederation): string | null {
  if (context.kind === 'none') return null;
  if (context.kind === 'unknown') return 'federation_context_unknown';
  let fed: Database | undefined;
  try {
    fed = openFederationReadonly(context.root);
    for (const project of getRegisteredProjects(fed).filter(project => project.active)) {
      let peer: Database | undefined;
      try {
        peer = watchStatements(new Database(join(project.path, project.db_relative), { readonly: true }), 'project-space-peer');
        peer.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000');
        const row = readVectorConsumer(peer, consumer);
        if (!row) return `project=${project.id}:unreadable`;
        if (row.active_table === LEGACY_CONSUMER_TABLES[consumer]
          || (row.active_space && isLegacyNomicSpaceId(row.active_space))) return `project=${project.id}:active_nomic`;
        const set = spaceFamilySet(consumer, row.active_space ?? '');
        if (!set || set.lead !== row.active_table) return `project=${project.id}:unreadable`;
      } catch { return `project=${project.id}:unreadable`; }
      finally { try { peer?.close(); } catch { /* read-only handle */ } }
    }
    return null;
  } catch { return 'federation_unreadable'; }
  finally { try { fed?.close(); } catch { /* read-only handle */ } }
}
function retainedBackstopAllowed(db: Database, consumer: VectorConsumer, env: SpaceSwitchEnvironment, retained: ConsumerFamily): boolean {
  if (!retained.legacy && env.backstopFederation.kind !== 'unknown') return true;
  let perDatabase = backstopChecks.get(env);
  if (!perDatabase) { perDatabase = new WeakMap(); backstopChecks.set(env, perDatabase); }
  let checks = perDatabase.get(db);
  if (!checks) { checks = new Map(); perDatabase.set(db, checks); }
  if (!checks.has(consumer)) {
    const blocker = readNomicBackstopBlocker(consumer, env.backstopFederation);
    checks.set(consumer, blocker);
    if (blocker) {
      const space = familySpace(db, retained);
      log(db, consumer, 'retained_kept', 'backstop', space, space, blocker);
    }
  }
  return checks.get(consumer) === null;
}
export function wantedSelection(row: VectorConsumerRow, env: Pick<SpaceSwitchEnvironment, 'selection' | 'mode'>): string | null {
  return row.pinned_space ?? (env.mode === 'gpu' ? env.selection.gpuSpace : null);
}
type NewTarget = { readonly set: SpaceFamilySet; readonly legacy: null } | { readonly set: null; readonly legacy: string };
function newTargetFor(consumer: VectorConsumer, selection: string, families: readonly ConsumerFamily[]): NewTarget | null {
  const space = SPACE_FAMILY_SPACES.find(candidate => gpuSpaceSelectionMatches(selection, candidate));
  if (space) return { set: spaceFamilySet(consumer, space.spaceId)!, legacy: null };
  // Re-making nomic (after its purge): only while no role holds the legacy table.
  if (!families.some(f => f.legacy) && (LEGACY_NOMIC_LABELS.includes(selection) || isLegacyNomicSpaceId(selection))) return { set: null, legacy: selection };
  return null;
}

// ─── Reconciliation ────────────────────────────────────────────────────────

type Action =
  | { readonly kind: 'purge_retained'; readonly cause: 'retired' | 'backstop' }
  | { readonly kind: 'drop_target'; readonly cause: 'retired' | 'backstop' }
  | { readonly kind: 'park' } | { readonly kind: 'resume' }
  | { readonly kind: 'create_target'; readonly next: NewTarget; readonly replace: boolean };

function plan(db: Database, consumer: VectorConsumer, env: SpaceSwitchEnvironment): Action[] {
  const row = readVectorConsumer(db, consumer);
  if (!row) return [];
  const families = consumerFamilies(db, consumer, row);
  const active = families.find(f => f.role === 'active')!;
  let target = families.find(f => f.role === 'target') ?? null;
  let retained = families.find(f => f.role === 'retained') ?? null;
  const actions: Action[] = [];
  if (retained && env.vecLoaded) {
    const retired = retiredSpace(db, env, retained);
    if (retired || (backstopPassed(row.retained_at, env) && retainedBackstopAllowed(db, consumer, env, retained))) {
      actions.push({ kind: 'purge_retained', cause: retired ? 'retired' : 'backstop' }); retained = null;
    }
  }
  if (target?.parked && env.vecLoaded && (retiredSpace(db, env, target)
    || (env.backstopFederation.kind !== 'unknown' && backstopPassed(row.parked_at, env)))) {
    actions.push({ kind: 'drop_target', cause: retiredSpace(db, env, target) ? 'retired' : 'backstop' }); target = null;
  }
  const wanted = wantedSelection(row, env);
  if (!wanted) return actions;
  const park = () => { if (target && !target.parked) actions.push({ kind: 'park' }); };
  if (familyMatches(db, active, wanted)) park();
  else if (retained && familyMatches(db, retained, wanted)) park(); // returning to a retained space takes rollback
  else if (target && familyMatches(db, target, wanted)) { if (target.parked) actions.push({ kind: 'resume' }); }
  else {
    const next = selectionRetired(db, env, wanted) ? null
      : newTargetFor(consumer, wanted, families.filter(f => f.role !== 'retained' || retained));
    if (next && env.vecLoaded && env.canServe(next.set ? next.set.space.spaceId : next.legacy)) {
      actions.push({ kind: 'create_target', next, replace: target !== null });
    } else park();
  }
  return actions;
}

/** Drop a family's tables, provenance and claims; keep its vector_spaces row. Caller owns the transaction; needs vec. */
function dropFamily(db: Database, family: ConsumerFamily): void {
  if (family.set) { dropSpaceFamilySet(db, family.set); return; }
  if (!family.legacy) return;
  db.exec(`DROP TABLE IF EXISTS ${family.table}`);
  clearVectorFamilyProvenance(db, family.table, true);
  if (tableExists(db, 'vector_attribution')) db.query('DELETE FROM vector_attribution WHERE vec_table=?').run(family.table);
}

/** A re-made nomic family starts with every source row pending (and a backup copy whose nomic state vectors were
 * stripped marks its state rows pending). Sessions' per-space pending trigger would read that bulk reset as a text
 * change, so it is suppressed for this one statement (state/files have no pending trigger). DDL in a write transaction
 * is atomic, so no other connection sees triggers missing. Call inside a write transaction. */
export function markLegacySourcesPending(db: Database, consumer: VectorConsumer): void {
  const sets = spaceFamilySets().filter(set => set.consumer === consumer && tableExists(db, set.lead));
  for (const set of sets) db.exec(`DROP TRIGGER IF EXISTS vp_${set.lead}_status`);
  db.exec(`UPDATE ${LEGACY_SOURCE[consumer]} SET embedding_status='pending' WHERE embedding_status<>'pending'`);
  for (const set of sets) installSpaceFamilyTriggers(db, set);
}

function apply(db: Database, consumer: VectorConsumer, action: Action, env: SpaceSwitchEnvironment, cause: VectorSpaceChangeCause): void {
  const row = readVectorConsumer(db, consumer)!;
  const families = consumerFamilies(db, consumer, row);
  const target = families.find(f => f.role === 'target') ?? null;
  const retained = families.find(f => f.role === 'retained') ?? null;
  const now = sqlNow(env);
  const bump = (sql: string, ...params: SQLQueryBindings[]) =>
    db.query(`UPDATE vector_consumers SET ${sql}, generation=generation+1 WHERE consumer=?`).run(...params, consumer);
  switch (action.kind) {
    case 'purge_retained':
      dropFamily(db, retained!);
      bump('retained_table=NULL, retained_space=NULL, retained_at=NULL');
      log(db, consumer, 'retained_purged', action.cause, familySpace(db, retained!), null); return;
    case 'drop_target':
      dropFamily(db, target!);
      bump('target_table=NULL, target_space=NULL, parked_at=NULL, check_generation=NULL, check_layout_generation=NULL, check_result=NULL, checked_at=NULL');
      log(db, consumer, 'target_dropped', action.cause, familySpace(db, target!), null); return;
    case 'park':
      bump('parked_at=?', now);
      log(db, consumer, 'target_parked', cause, familySpace(db, target!), null); return;
    case 'resume':
      bump('parked_at=NULL');
      log(db, consumer, 'target_resumed', cause, null, familySpace(db, target!)); return;
    case 'create_target': {
      const from = target ? familySpace(db, target) : null;
      if (target) dropFamily(db, target);
      const { next } = action;
      let table: string, space: string;
      if (next.set) { createSpaceFamilySet(db, next.set); table = next.set.lead; space = next.set.space.spaceId; }
      else {
        table = LEGACY_CONSUMER_TABLES[consumer]; space = next.legacy;
        createLegacyVecTable(db, table as 'vec_state_entries');
        markLegacySourcesPending(db, consumer);
      }
      bump(`target_table=?, target_space=?, parked_at=NULL, check_generation=NULL, check_layout_generation=NULL,
        check_result=NULL, checked_at=NULL`, table, space);
      log(db, consumer, 'target_created', cause, from, space); return;
    }
  }
}

/** Reconcile one consumer; structural actions under BEGIN IMMEDIATE, re-planned under the lock. Returns what changed. */
export function reconcileConsumer(db: Database, consumer: VectorConsumer, env: SpaceSwitchEnvironment,
  cause: VectorSpaceChangeCause = 'selection'): Action['kind'][] {
  if (!vectorConsumersAvailable(db) || !plan(db, consumer, env).length) return [];
  return db.transaction(() => {
    const actions = plan(db, consumer, env);
    for (const action of actions) apply(db, consumer, action, env, cause);
    return actions.map(action => action.kind);
  }).immediate();
}
export function reconcileVectorConsumers(db: Database, env: SpaceSwitchEnvironment, cause: VectorSpaceChangeCause = 'selection'):
  Partial<Record<VectorConsumer, Action['kind'][]>> {
  const out: Partial<Record<VectorConsumer, Action['kind'][]>> = {};
  for (const consumer of VECTOR_CONSUMERS) {
    try { const done = reconcileConsumer(db, consumer, env, cause); if (done.length) out[consumer] = done; }
    catch (error) { samsDebug.warn('space-switch', 'reconciliation deferred', { consumer, error: error instanceof Error ? error.message : String(error) }); }
  }
  return out;
}

// ─── Coverage ─────────────────────────────────────────────────────────────

export interface FamilyCounts {
  /** Source rows the family must cover (§12.3 for per-space state families). */
  readonly current: number;
  /** Rows with a current, physically present lead vector. */
  readonly complete: number;
  /** Rows still to embed: leads without a vector and not unembeddable, plus long state rows without a complete set. */
  readonly pending: number;
  /** Distinct rows marked unembeddable (an input refusal; nomic: embedding_status 'failed'). */
  readonly unembeddable: number;
  /** Per-space state families: long rows with a complete current piece set, and without one. */
  readonly piecesComplete: number;
  readonly piecesPending: number;
  /** Texts (embedding inputs) the pending piece sets hold: ceil(units / PIECE_THRESHOLD_UNITS) each, the balanced chunker's
   * starting k (status's remaining-work estimate, CP 2.5.3; counted in the long-row loop above, no second scan). */
  readonly piecesPendingTexts: number;
}

/** Exact counts in the caller's snapshot (the commit calls this under its write lock). O(rows): checks and status only. */
export function familyCounts(db: Database, consumer: VectorConsumer, family: ConsumerFamily): FamilyCounts {
  const population = consumerRowsSql(consumer, family.legacy);
  const spaceId = familySpace(db, family);
  const present = family.present && tableExists(db, family.table) && !!vectorFamily(family.table);
  const eligible = present && spaceId ? eligibleRowidsSql(db, family.table, spaceId) : { sql: NO_ELIGIBLE_ROWIDS_SQL, params: [] };
  const physical = present ? physicalVectorRowidsSql(family.table) : 'SELECT NULL AS rowid WHERE 0';
  const pieces = family.set?.pieces ?? null;
  const markTables = pieces ? `'${family.table}','${pieces}'` : `'${family.table}'`;
  const leadMarks = family.legacy ? `SELECT id FROM ${LEGACY_SOURCE[consumer]} WHERE embedding_status='failed'`
    : `SELECT vec_rowid FROM vector_family_work WHERE vec_table='${family.table}' AND state='unembeddable'`;
  const anyMarks = family.legacy ? leadMarks
    : `SELECT vec_rowid FROM vector_family_work WHERE vec_table IN (${markTables}) AND state='unembeddable'`;
  const row = db.query<{ current: number; complete: number; lead_marked: number; marked: number }, SQLQueryBindings[]>(`
    SELECT count(*) AS current, coalesce(sum(done),0) AS complete,
      coalesce(sum(CASE WHEN done=0 AND lead_marked=1 THEN 1 ELSE 0 END),0) AS lead_marked, coalesce(sum(marked),0) AS marked
    FROM (SELECT (c.rowid IN (${eligible.sql}) AND c.rowid IN (${physical})) AS done,
      (c.rowid IN (${leadMarks})) AS lead_marked, (c.rowid IN (${anyMarks})) AS marked FROM (${population}) c)`)
    .get(...eligible.params as SQLQueryBindings[])!;
  let piecesComplete = 0, piecesPending = 0, piecesPendingTexts = 0;
  if (pieces && spaceId) {
    const havePieces = present && tableExists(db, pieces);
    for (const long of db.query<{ id: number; content: string; sha: string | null; v: number | null; sp: string | null; marked: number }, []>(`
      SELECT s.id, s.content, ${havePieces ? 'x.content_sha256' : 'NULL'} AS sha, ${havePieces ? 'x.chunker_version' : 'NULL'} AS v,
        ${havePieces ? 'x.space_id' : 'NULL'} AS sp,
        EXISTS (SELECT 1 FROM vector_family_work w WHERE w.vec_table='${pieces}' AND w.vec_rowid=s.id AND w.state='unembeddable') AS marked
      FROM state_entries s ${havePieces ? `LEFT JOIN ${pieces} x ON x.entry_id=s.id` : ''}
      WHERE s.type IN (${ACTIVE_TYPES}) AND length(CAST(s.content AS BLOB)) > ${PIECE_THRESHOLD_UNITS}`).all()) {
      if (long.content.length <= PIECE_THRESHOLD_UNITS) continue;
      if (long.sha === sha256(long.content) && long.v === PIECES_CHUNKER_VERSION && long.sp === spaceId) piecesComplete++;
      else if (!long.marked) { piecesPending++; piecesPendingTexts += Math.ceil(long.content.length / PIECE_THRESHOLD_UNITS); }
    }
  }
  return { current: row.current, complete: row.complete, pending: row.current - row.complete - row.lead_marked + piecesPending,
    unembeddable: row.marked, piecesComplete, piecesPending, piecesPendingTexts };
}

/** familyCounts' `unembeddable` for a per-space family, read from the work table alone: its marked rows (lead or pieces)
 * that are in the consumer's population, each checked by a primary-key probe. Cost scales with the marks, not the
 * family, so status can show refusals where it does not count the family (spaceSwitchStatus's 'progress' counts).
 * Nomic's legacy refusals are embedding_status 'failed', which status counts separately: 0 here. */
export function familyUnembeddable(db: Database, consumer: VectorConsumer, family: Pick<ConsumerFamily, 'legacy' | 'set'>): number {
  if (family.legacy || !family.set) return 0;
  return db.query<{ n: number }, [string, string]>(`SELECT count(DISTINCT w.vec_rowid) AS n FROM vector_family_work w
    WHERE w.vec_table IN (?,?) AND w.state='unembeddable' AND ${currentPredicateSql(consumer, 'w.vec_rowid')}`)
    .get(family.set.lead, family.set.pieces ?? family.set.lead)!.n;
}
function withinBounds(counts: FamilyCounts): boolean {
  return counts.unembeddable <= CHECK_UNEMBEDDABLE_MAX && counts.unembeddable <= CHECK_UNEMBEDDABLE_SHARE * counts.current;
}
function readSnapshot<T>(db: Database, read: () => T): T {
  if (db.inTransaction) return read();
  db.exec('SAVEPOINT cp108_switch_read');
  try { const out = read(); db.exec('RELEASE cp108_switch_read'); return out; }
  catch (error) { try { db.exec('ROLLBACK TO cp108_switch_read; RELEASE cp108_switch_read'); } catch { /* connection failure */ } throw error; }
}

// ─── Checks and commit ─────────────────────────────────────────────────────

export type CheckOutcome =
  | { readonly result: 'filling'; readonly pending: number }
  | { readonly result: 'deferred'; readonly reason: string }
  | { readonly result: 'fail'; readonly reason: string }
  | { readonly result: 'pass'; readonly generation: number; readonly layoutGeneration: number | null };

function fileSourceReadyAt(db: Database): { ready: boolean; layoutGeneration: number; cause: string } {
  const source = fileSourceState(db, { verifySpans: false });
  const ready = source.schema_available && source.state === 'ready' && source.layout_version === REQUIRED_FILE_LAYOUT_VERSION && source.exception_bound_ok;
  return { ready, layoutGeneration: source.layout_generation, cause: ready ? 'ready' : `file_source_${source.state}${source.exception_bound_ok ? '' : '_bound'}` };
}
const queryPreparationFor = (textPreparation: string) => textPreparation === 'tq1' ? 'qi1' : textPreparation;

/** Seeded choice of stored vectors (leads, and pieces of the state consumer), then each re-embedded alone. */
async function integritySample(db: Database, consumer: VectorConsumer, family: ConsumerFamily, spaceId: string, generation: number,
  resolver: SpaceProviderResolver, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; deferred: boolean; reason: string }> {
  const served = resolver(spaceId);
  if (!served.provider) return { ok: false, deferred: true, reason: `realm_not_serving:${served.reason}` };
  type Candidate = { rowid: number; piece: number | null };
  const candidates = readSnapshot(db, () => {
    const population = consumerRowsSql(consumer, family.legacy);
    const eligible = eligibleRowidsSql(db, family.table, spaceId);
    const out: Candidate[] = eligible.sql === NO_ELIGIBLE_ROWIDS_SQL ? [] : db.query<{ rowid: number }, SQLQueryBindings[]>(`
      SELECT c.rowid FROM (${population}) c WHERE c.rowid IN (${eligible.sql}) AND c.rowid IN (${physicalVectorRowidsSql(family.table)})
      ORDER BY c.rowid`).all(...eligible.params as SQLQueryBindings[]).map(r => ({ rowid: r.rowid, piece: null }));
    if (family.set?.pieces) {
      for (const row of db.query<{ entry_id: number; n: number }, []>(`SELECT entry_id, n FROM ${family.set.pieces} ORDER BY entry_id`).all()) {
        for (let i = 0; i < row.n; i++) out.push({ rowid: row.entry_id, piece: i });
      }
    }
    return out;
  });
  // Deterministic partial shuffle seeded by (consumer, table, generation).
  let seed = createHash('sha256').update(`${consumer}\u0000${family.table}\u0000${generation}`).digest();
  let at = 0;
  const next = () => { if (at + 4 > seed.length) { seed = createHash('sha256').update(seed).digest(); at = 0; } const v = seed.readUInt32LE(at); at += 4; return v; };
  const take = Math.min(CHECK_SAMPLE_SIZE, candidates.length);
  for (let i = 0; i < take; i++) { const j = i + (next() % (candidates.length - i)); [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!]; }
  const descriptor = vectorFamily(family.table)!;
  for (const candidate of candidates.slice(0, take)) {
    if (signal?.aborted) return { ok: false, deferred: true, reason: 'interrupted' };
    const stored = readSnapshot(db, (): { text: string; vector: Float32Array } | null => {
      if (candidate.piece === null) {
        const source = descriptor.readSource(db, candidate.rowid);
        const vector = getEligibleVectors(db, family.table, [candidate.rowid], spaceId).get(candidate.rowid);
        return source && vector ? { text: source.text, vector } : null;
      }
      const row = db.query<{ content: string; spans: Uint8Array; vectors: Uint8Array; n: number }, [number]>(`SELECT s.content, x.spans, x.vectors, x.n
        FROM ${family.set!.pieces} x JOIN state_entries s ON s.id=x.entry_id WHERE x.entry_id=?`).get(candidate.rowid);
      if (!row || candidate.piece >= row.n) return null;
      const spans = new Uint32Array(new Uint8Array(row.spans).buffer);
      const dims = family.set!.space.dimensions;
      const vectors = new Float32Array(new Uint8Array(row.vectors).buffer);
      return { text: row.content.slice(spans[2 * candidate.piece]!, spans[2 * candidate.piece + 1]!),
        vector: vectors.slice(candidate.piece * dims, (candidate.piece + 1) * dims) };
    });
    if (!stored) continue; // changed since the list was read; the commit's recount sees any resulting gap
    const embedded = await embedDrainBatch(served.provider, [stored.text], { signal });
    const vector = embedded.vectors[0];
    if (!vector) return { ok: false, deferred: !embedded.refused[0], reason: embedded.refused[0] ? 'integrity_sample_refused' : 'realm_not_serving' };
    let dot = 0, a = 0, b = 0;
    for (let i = 0; i < vector.length; i++) { dot += vector[i]! * stored.vector[i]!; a += vector[i]! * vector[i]!; b += stored.vector[i]! * stored.vector[i]!; }
    const cosine = vector.length === stored.vector.length && a > 0 && b > 0 ? dot / Math.sqrt(a * b) : 0;
    if (cosine < CHECK_SAMPLE_COSINE) return { ok: false, deferred: false, reason: `integrity_sample:${cosine.toFixed(6)}` };
  }
  return { ok: true };
}

/** The pre-switch checks for the consumer's target, outside any lock, at the generation it reads first. */
export async function checkTarget(db: Database, consumer: VectorConsumer, resolver: SpaceProviderResolver,
  options: { signal?: AbortSignal } = {}): Promise<CheckOutcome | null> {
  const first = readSnapshot(db, () => {
    const row = readVectorConsumer(db, consumer);
    const target = row ? consumerFamilies(db, consumer, row).find(f => f.role === 'target') ?? null : null;
    if (!row || !target || target.parked || !target.present) return null;
    return { row, target, counts: familyCounts(db, consumer, target), spaceId: familySpace(db, target),
      files: consumer === 'files' ? fileSourceReadyAt(db) : null };
  });
  if (!first) return null;
  const { row, target, counts, spaceId, files } = first;
  if (counts.pending > 0) return { result: 'filling', pending: counts.pending };
  if (files && !files.ready) return { result: 'deferred', reason: files.cause };
  if (!withinBounds(counts)) return { result: 'fail', reason: `unembeddable:${counts.unembeddable}/${counts.current}` };
  if (!spaceId) return { result: 'deferred', reason: 'space_undeclared' };
  const preparation = target.set?.space.textPreparation ?? db.query<{ p: string | null }, [string]>(
    'SELECT text_preparation AS p FROM vector_spaces WHERE space_id=?').get(spaceId)?.p ?? 'tp1';
  if (!calibrationForSpace(spaceId, queryPreparationFor(preparation))) return { result: 'fail', reason: 'calibration_missing' };
  const sample = await integritySample(db, consumer, target, spaceId, row.generation, resolver, options.signal);
  if (!sample.ok) return sample.deferred ? { result: 'deferred', reason: sample.reason } : { result: 'fail', reason: sample.reason };
  return { result: 'pass', generation: row.generation, layoutGeneration: files?.layoutGeneration ?? null };
}

function recordCheck(db: Database, consumer: VectorConsumer, generation: number, outcome: CheckOutcome, layoutGeneration: number | null): void {
  if (outcome.result === 'filling') return;
  const text = outcome.result === 'pass' ? 'pass' : `${outcome.result}:${outcome.reason}`;
  db.query(`UPDATE vector_consumers SET check_generation=?, check_layout_generation=?, check_result=?, checked_at=datetime('now')
    WHERE consumer=? AND generation=?`).run(generation, layoutGeneration, text, consumer, generation);
}

/** Make the checked target active in one BEGIN IMMEDIATE transaction, re-verifying everything the checks established
 * except the sample. 'stale' changes nothing. */
export function commitSwitch(db: Database, consumer: VectorConsumer, checked: { generation: number; layoutGeneration: number | null },
  env: SpaceSwitchEnvironment): 'switched' | 'stale' {
  const outcome = db.transaction((): { from: string | null; to: string | null } | null => {
    const row = readVectorConsumer(db, consumer);
    if (!row || row.generation !== checked.generation || !row.target_table || row.parked_at) return null;
    const families = consumerFamilies(db, consumer, row);
    const target = families.find(f => f.role === 'target')!, active = families.find(f => f.role === 'active')!;
    const retained = families.find(f => f.role === 'retained') ?? null;
    const wanted = wantedSelection(row, env);
    if (!wanted || !familyMatches(db, target, wanted) || retiredSpace(db, env, target)) return null;
    if (consumer === 'files') {
      const files = fileSourceReadyAt(db);
      if (!files.ready || files.layoutGeneration !== checked.layoutGeneration) return null;
    }
    const counts = familyCounts(db, consumer, target);
    if (counts.pending > 0 || !withinBounds(counts)) return null;
    const from = familySpace(db, active), to = familySpace(db, target);
    if (retained) {
      dropFamily(db, retained); // a commit that would retain a second family purges the older one first
      log(db, consumer, 'retained_purged', 'superseded', familySpace(db, retained), null);
    }
    const now = sqlNow(env);
    db.query(`UPDATE vector_consumers SET retained_table=active_table, retained_space=active_space, retained_at=?,
      active_table=target_table, active_space=?, active_since=?, target_table=NULL, target_space=NULL, parked_at=NULL,
      catching_up_since=NULL, generation=generation+1, check_result='pass', checked_at=datetime('now') WHERE consumer=?`)
      .run(now, target.legacy ? null : target.set!.space.spaceId, now, consumer);
    log(db, consumer, 'switched', row.pinned_space ? 'pin' : 'selection', from, to); // the wanted space came from the pin or the computer
    return { from, to };
  }).immediate();
  if (!outcome) return 'stale';
  reconcileConsumer(db, consumer, env); // an old space already retired here is purged at once (§2.5.4)
  return 'switched';
}

// ─── The supervisor step the recovery runtime runs ─────────────────────────

export interface SpaceSwitchSupervisor {
  /** Reconcile every consumer, clear finished catch-up notes, then check and commit any target whose coverage is
   * complete. Re-runs a failed check only on a generation change or once per open. `nudge`: the advance of a
   * nudge-only recovery run, which recounts a family last found pending, or a target last deferred, only once that could
   * have changed (pendingDueAt; PendingSince). */
  advance(signal?: AbortSignal, options?: { nudge?: boolean }): Promise<{ switched: VectorConsumer[]; checks: Partial<Record<VectorConsumer, CheckOutcome>> }>;
}
/** A family last found pending (filling, catching up) or a target last deferred, at a generation. A deferred target's
 * ways out (C8 F1 audit follow-up) reach a nudge-only advance as follows: the realm serving again and a file-source
 * receipt change make the recovery run count fully (the tracker's served map and population signature), so its later
 * advance is not nudge-only; readiness the manifest decides without a receipt change (the exception bound, the repair
 * count) is read again here (`files`: one small read of the file manifest, not the family). */
interface PendingSince { readonly generation: number; readonly dueAt: number; readonly files: boolean }
/** CP-086 owner C8, F1 (GPT audit F4). When a whole-population count last found a family pending (a target filling, an
 * active family catching up), the earliest time a nudge-only run could change that: a waiting retry or a claim in its work
 * rows falling due, which the nudge's drain then takes. Infinity when nothing waits: the pending rows drain only in a full
 * run, or in another window's, which checks and commits itself. Rows a nudge adds and drains are new work, not the rows
 * the count found. Reads the family's work rows, not its population. */
function pendingDueAt(db: Database, family: ConsumerFamily): number {
  if (!family.set) return Infinity; // nomic's legacy family: its pending rows drain in full runs
  const at = db.query<{ at: number | null }, [number, string, string]>(`SELECT min(CASE state WHEN 'waiting' THEN coalesce(retry_after,0)
    ELSE coalesce(claimed_at,0) + ? END) AS at FROM vector_family_work WHERE vec_table IN (?,?) AND state IN ('waiting','claimed')`)
    .get(FAMILY_CLAIM_EXPIRY_MS, family.set.lead, family.set.pieces ?? family.set.lead)?.at;
  return at ?? Infinity;
}
export function createSpaceSwitchSupervisor(db: Database, env: SpaceSwitchEnvironment, resolver: SpaceProviderResolver): SpaceSwitchSupervisor {
  const checkedThisOpen = new Set<VectorConsumer>();
  /** consumer:target / consumer:catch-up → the generation a count found it pending or deferred at, and its pendingDueAt. */
  const pendingSince = new Map<string, PendingSince>();
  return {
    async advance(signal, options = {}) {
      const switched: VectorConsumer[] = [];
      const checks: Partial<Record<VectorConsumer, CheckOutcome>> = {};
      if (!vectorConsumersAvailable(db)) return { switched, checks };
      reconcileVectorConsumers(db, env);
      // A nudge-only advance skips the recount while nothing it could change is due; a full or fill run's advance, a
      // generation change, a due retry or claim and (deferred for the file source) readiness recount. The commit's own
      // recount under BEGIN IMMEDIATE is unchanged.
      const quiet = (key: string, generation: number) => {
        const known = pendingSince.get(key);
        if (!options.nudge || !known || known.generation !== generation || (env.now?.().getTime() ?? Date.now()) >= known.dueAt) return false;
        return !known.files || !fileSourceReadyAt(db).ready;
      };
      const settle = (key: string, generation: number, pendingFamily: ConsumerFamily | null, files = false) => {
        if (pendingFamily) pendingSince.set(key, { generation, dueAt: pendingDueAt(db, pendingFamily), files });
        else pendingSince.delete(key);
      };
      for (const consumer of VECTOR_CONSUMERS) {
        if (signal?.aborted) break;
        try {
          clearFinishedCatchUp(db, consumer, quiet, settle);
          const row = readVectorConsumer(db, consumer);
          if (!row?.target_table || row.parked_at) continue;
          const repeat = row.check_generation === row.generation && row.check_result?.startsWith('fail:') && checkedThisOpen.has(consumer);
          if (repeat) continue;
          if (quiet(`${consumer}:target`, row.generation)) continue;
          const outcome = await checkTarget(db, consumer, resolver, { signal });
          if (!outcome) continue;
          checks[consumer] = outcome;
          const waits = outcome.result === 'filling' || outcome.result === 'deferred';
          settle(`${consumer}:target`, row.generation, waits ? consumerFamilies(db, consumer, row).find(f => f.role === 'target') ?? null : null,
            outcome.result === 'deferred' && outcome.reason.startsWith('file_source_'));
          if (outcome.result === 'filling') continue;
          checkedThisOpen.add(consumer);
          recordCheck(db, consumer, outcome.result === 'pass' ? outcome.generation : row.generation, outcome,
            outcome.result === 'pass' ? outcome.layoutGeneration : null);
          if (outcome.result === 'pass' && commitSwitch(db, consumer, outcome, env) === 'switched') switched.push(consumer);
        } catch (error) {
          samsDebug.warn('space-switch', 'check deferred', { consumer, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { switched, checks };
    },
  };
}

/** catching_up_since clears when the active family has nothing pending (computed only while the note is set, and on a
 * nudge-only advance only once its pending work could have changed: the supervisor's quiet/settle). */
function clearFinishedCatchUp(db: Database, consumer: VectorConsumer, quiet: (key: string, generation: number) => boolean,
  settle: (key: string, generation: number, pendingFamily: ConsumerFamily | null) => void): void {
  const row = readVectorConsumer(db, consumer);
  if (!row?.catching_up_since) return;
  const key = `${consumer}:catch-up`;
  if (quiet(key, row.generation)) return;
  const active = consumerFamilies(db, consumer, row).find(f => f.role === 'active')!;
  if (readSnapshot(db, () => familyCounts(db, consumer, active)).pending > 0) { settle(key, row.generation, active); return; }
  settle(key, row.generation, null);
  db.query('UPDATE vector_consumers SET catching_up_since=NULL WHERE consumer=? AND generation=? AND catching_up_since IS NOT NULL')
    .run(consumer, row.generation);
}

// ─── Commands (S4; the phase-C CLI calls these) ────────────────────────────

export type CommandResult = { readonly consumer: VectorConsumer; readonly ok: true; readonly changed: readonly string[] }
  | { readonly consumer: VectorConsumer; readonly ok: false; readonly reason: 'not_migrated' | 'no_reason' | 'unknown_space' | 'nothing_retained' };

function knownSpace(space: string): boolean {
  return SPACE_FAMILY_SPACES.some(candidate => gpuSpaceSelectionMatches(space, candidate))
    || LEGACY_NOMIC_LABELS.includes(space) || isLegacyNomicSpaceId(space);
}
function command(db: Database, consumers: readonly VectorConsumer[], reason: string,
  run: (consumer: VectorConsumer) => CommandResult): CommandResult[] {
  return consumers.map(consumer => {
    if (!vectorConsumersAvailable(db) || !readVectorConsumer(db, consumer)) return { consumer, ok: false, reason: 'not_migrated' } as const;
    if (!reason.trim()) return { consumer, ok: false, reason: 'no_reason' } as const;
    return run(consumer);
  });
}

/** `space pin <space> --reason`: the consumers follow this space instead of the computer's selection. Pinning the
 * retained space is an explicit return to it, so it swaps at once like rollback (the retained family is current,
 * §12.2); only a configuration edit never swaps. */
export function pinSpace(db: Database, space: string, reason: string, env: SpaceSwitchEnvironment,
  consumers: readonly VectorConsumer[] = VECTOR_CONSUMERS): CommandResult[] {
  return command(db, consumers, reason, consumer => {
    if (!knownSpace(space)) return { consumer, ok: false, reason: 'unknown_space' };
    const swapped = db.transaction((): boolean => {
      db.query(`UPDATE vector_consumers SET pinned_space=?, pin_reason=?, pinned_at=? WHERE consumer=?`).run(space, reason.trim(), sqlNow(env), consumer);
      log(db, consumer, 'pinned', 'command', null, space, reason.trim());
      const row = readVectorConsumer(db, consumer)!;
      const families = consumerFamilies(db, consumer, row);
      const active = families.find(f => f.role === 'active')!, retained = families.find(f => f.role === 'retained');
      if (!retained || familyMatches(db, active, space) || !familyMatches(db, retained, space)) return false;
      swapActiveRetained(db, consumer, space, reason, env);
      return true;
    }).immediate();
    return { consumer, ok: true, changed: [swapped ? 'rolled_back' : 'pinned', ...reconcileConsumer(db, consumer, env, 'pin')] };
  });
}

/** Swap active and retained from the stored columns, pinning `pin`. Caller holds the write transaction. */
function swapActiveRetained(db: Database, consumer: VectorConsumer, pin: string, reason: string, env: SpaceSwitchEnvironment): void {
  const row = readVectorConsumer(db, consumer)!;
  const families = consumerFamilies(db, consumer, row);
  const active = families.find(f => f.role === 'active')!, retained = families.find(f => f.role === 'retained')!;
  const now = sqlNow(env);
  db.query(`UPDATE vector_consumers SET active_table=retained_table, active_space=retained_space, active_since=?,
    retained_table=active_table, retained_space=active_space, retained_at=?, pinned_space=?, pin_reason=?, pinned_at=?,
    catching_up_since=NULL, generation=generation+1 WHERE consumer=?`).run(now, now, pin, reason.trim(), now, consumer);
  // §12.2: the retained family was kept current, so normally nothing is pending; disclose any remaining gap.
  const back = consumerFamilies(db, consumer, readVectorConsumer(db, consumer)!).find(f => f.role === 'active')!;
  if (familyCounts(db, consumer, back).pending > 0) db.query('UPDATE vector_consumers SET catching_up_since=? WHERE consumer=?').run(now, consumer);
  log(db, consumer, 'rolled_back', 'command', familySpace(db, active), familySpace(db, retained), reason.trim());
}

/** `space follow --reason`: clear the pin; the computer's selection applies again. */
export function followSelection(db: Database, reason: string, env: SpaceSwitchEnvironment,
  consumers: readonly VectorConsumer[] = VECTOR_CONSUMERS): CommandResult[] {
  return command(db, consumers, reason, consumer => {
    db.transaction(() => {
      const from = readVectorConsumer(db, consumer)!.pinned_space;
      db.query('UPDATE vector_consumers SET pinned_space=NULL, pin_reason=NULL, pinned_at=NULL WHERE consumer=?').run(consumer);
      log(db, consumer, 'followed', 'command', from, null, reason.trim());
    }).immediate();
    return { consumer, ok: true, changed: ['followed', ...reconcileConsumer(db, consumer, env, 'command')] };
  });
}

/** `space rollback --reason`: swap active and retained from the stored columns and pin the restored space. With §12.2's
 * current retained family this is instant and repeatable: a second rollback rolls forward again. */
export function rollbackSpace(db: Database, reason: string, env: SpaceSwitchEnvironment,
  consumers: readonly VectorConsumer[] = VECTOR_CONSUMERS): CommandResult[] {
  return command(db, consumers, reason, consumer => {
    const swapped = db.transaction((): boolean => {
      const row = readVectorConsumer(db, consumer)!;
      if (!row.retained_table) return false;
      const retained = consumerFamilies(db, consumer, row).find(f => f.role === 'retained')!;
      swapActiveRetained(db, consumer, familySpace(db, retained) ?? LEGACY_NOMIC_LABELS[0]!, reason, env);
      return true;
    }).immediate();
    if (!swapped) return { consumer, ok: false, reason: 'nothing_retained' };
    return { consumer, ok: true, changed: ['rolled_back', ...reconcileConsumer(db, consumer, env, 'command')] };
  });
}

// ─── Rebuilt sources, piece-set audit, backup copies ───────────────────────

/** Owner side of the family integrity gate (§2.5.1 (b)), inside startup's recovery transaction: every per-space family
 * whose source table was rebuilt after it was declared loses its provenance, piece sets and claims (all roles); an
 * active one is marked catching up. Missing or differing triggers are CP-106's (installProvenanceTriggers sets the
 * checking flag; the background audit clears it). Then the one seen marker is recorded. */
export function clearRebuiltSpaceFamilies(db: Database): VectorConsumer[] {
  if (!vectorConsumersAvailable(db)) return [];
  // An unswitched project (no consumer names a per-space family) is only read: nothing to clear, no marker written. A
  // family declared later is not withheld by an older event (the gate compares the event with its declaration).
  if (!VECTOR_CONSUMERS.some(consumer => consumerFamilies(db, consumer).some(family => family.set))) return [];
  const event = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(INDEX_TABLES_RECREATED_KEY)?.value;
  if (!event || event === db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(FAMILY_REBUILD_SEEN_KEY)?.value) return [];
  const cleared: VectorConsumer[] = [];
  for (const consumer of VECTOR_CONSUMERS) {
    let any = false;
    for (const family of consumerFamilies(db, consumer)) {
      if (!family.set || !familyRebuildPending(db, family.set.lead)) continue;
      clearVectorFamilyProvenance(db, family.set.lead);
      if (family.set.pieces && tableExists(db, family.set.pieces)) db.exec(`DELETE FROM ${family.set.pieces}`);
      db.query('DELETE FROM vector_family_work WHERE vec_table IN (?,?)').run(family.set.lead, family.set.pieces ?? family.set.lead);
      if (family.role === 'active') db.query("UPDATE vector_consumers SET catching_up_since=COALESCE(catching_up_since, datetime('now')) WHERE consumer=?").run(consumer);
      any = true;
    }
    if (any) { cleared.push(consumer); log(db, consumer, 'families_cleared', 'rebuild', null, null); }
  }
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, modified_at=datetime('now')`)
    .run(FAMILY_REBUILD_SEEN_KEY, event);
  return cleared;
}

/** Part of the owning window's audit of a state family withheld for missing triggers: piece sets no longer describing
 * their entry's current content (or of another chunker or space) are deleted, so the drain re-makes them. */
export function sweepPieceSets(db: Database, set: SpaceFamilySet): number {
  if (!set.pieces || !tableExists(db, set.pieces)) return 0;
  return db.transaction(() => {
    let removed = 0;
    for (const row of db.query<{ entry_id: number; sha: string; v: number; sp: string; content: string | null; type: string | null }, []>(`
      SELECT x.entry_id, x.content_sha256 AS sha, x.chunker_version AS v, x.space_id AS sp, s.content, s.type
      FROM ${set.pieces} x LEFT JOIN state_entries s ON s.id=x.entry_id`).all()) {
      const current = row.content !== null && (ENTRY_TYPES as readonly string[]).includes(row.type ?? '') && row.sha === sha256(row.content)
        && row.v === PIECES_CHUNKER_VERSION && row.sp === set.space.spaceId
        && splitBalancedSpans(row.content, PIECE_THRESHOLD_UNITS).length >= 2;
      if (!current) { db.query(`DELETE FROM ${set.pieces} WHERE entry_id=?`).run(row.entry_id); removed++; }
    }
    return removed;
  })();
}

/** Backup-copy normalisation for the per-space families (C16; restore rules of §2.5.5 applied to the copy, which is only
 * ever used as a restore source): each present family's vectors, provenance and claims are removed together (a vec0
 * table needs sqlite-vec loaded; one whose drop fails keeps both, as CP-106 does); piece sets are emptied, never
 * dropped, because the state triggers name their table; a retained family whose table is gone ends its retention;
 * a target's check is cleared, so its fill restarts. Returns the tables removed. */
export function normalizeBackupSpaceFamilies(db: Database, options: { vecLoaded: boolean; removed: ReadonlySet<string> }): string[] {
  const removed: string[] = [];
  const hasWork = tableExists(db, 'vector_family_work');
  for (const set of spaceFamilySets()) {
    if (set.pieces && tableExists(db, set.pieces)) {
      db.exec(`DELETE FROM ${set.pieces}`);
      if (hasWork) db.query('DELETE FROM vector_family_work WHERE vec_table=?').run(set.pieces);
    }
    if (!tableExists(db, set.lead) || !options.vecLoaded) continue;
    db.exec('SAVEPOINT backup_family_drop');
    try {
      db.exec(`DROP TABLE IF EXISTS ${set.lead}`);
      clearVectorFamilyProvenance(db, set.lead);
      if (hasWork) db.query('DELETE FROM vector_family_work WHERE vec_table=?').run(set.lead);
      db.exec('RELEASE backup_family_drop');
      removed.push(set.lead);
    } catch (error) {
      db.exec('ROLLBACK TO backup_family_drop'); db.exec('RELEASE backup_family_drop');
      samsDebug.warn('backup', 'Vector family retained with its provenance in backup copy', { table: set.lead, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (vectorConsumersAvailable(db)) {
    const gone = [...removed, ...options.removed];
    for (const table of gone) {
      db.query(`UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL, generation=generation+1
        WHERE retained_table=?`).run(table);
    }
    db.exec(`UPDATE vector_consumers SET check_generation=NULL, check_layout_generation=NULL, check_result=NULL, checked_at=NULL,
      generation=generation+1 WHERE target_table IS NOT NULL`);
  }
  return removed;
}

// ─── Status data (phase C renders) ─────────────────────────────────────────

export interface FamilyStatusData {
  readonly role: 'active' | 'target' | 'retained';
  readonly table: string;
  readonly spaceId: string | null;
  readonly label: string | null;
  readonly legacy: boolean;
  readonly present: boolean;
  readonly parked: boolean;
  /** null: unreadable here (for example the family's table is absent), or not counted ('progress' counts, below). */
  readonly counts: FamilyCounts | null;
  readonly rowsWithThreeOrMoreAttempts: number;
  /** Work-table observations, not source coverage or proof that a due row's gates admit it. Absent with no waiting rows. */
  readonly retryWork?: { readonly waiting: number; readonly overdue: number; readonly oldestDueAt: number | null };
}
export interface ConsumerSwitchStatus {
  readonly consumer: VectorConsumer;
  readonly active: FamilyStatusData;
  readonly target: FamilyStatusData | null;
  readonly retained: FamilyStatusData | null;
  /** The space this computer's configuration (or the pin) asks for, and which role already holds it. */
  readonly wanted: string | null;
  readonly wantedRole: 'active' | 'target' | 'retained' | 'other' | null;
  readonly pin: { readonly space: string; readonly reason: string; readonly at: string } | null;
  readonly activeSince: string | null;
  readonly catchingUpSince: string | null;
  readonly generation: number;
  readonly lastCheck: { readonly generation: number | null; readonly layoutGeneration: number | null; readonly result: string; readonly at: string | null } | null;
  /** retained_at + 90 days and parked_at + 90 days: the backstop dates (§12.6). */
  readonly retainedUntil: string | null;
  readonly parkedUntil: string | null;
  readonly attemptRows: readonly { readonly table: string; readonly rowid: number; readonly attempts: number; readonly retryAfter: number | null }[];
}
const plusDays = (at: string | null) => {
  if (!at) return null;
  const then = Date.parse(`${at.replace(' ', 'T')}${/Z|[+-]\d\d:\d\d$/.test(at) ? '' : 'Z'}`);
  return Number.isFinite(then) ? new Date(then + RETENTION_BACKSTOP_DAYS * 86_400_000).toISOString() : null;
};
/** Which families spaceSwitchStatus counts (familyCounts is O(rows)). 'all' (default): every family, as the `space status`
 * script reports. 'progress' (sams_status, read often): a target always, the active family only while it catches up, a
 * retained family never; an uncounted family has `counts: null`. */
export type SwitchStatusCounts = 'all' | 'progress';
export function familyCounted(role: FamilyStatusData['role'], catchingUpSince: string | null, counts: SwitchStatusCounts = 'all'): boolean {
  return counts === 'all' || role === 'target' || (role === 'active' && !!catchingUpSince);
}
/** Per-consumer switch data, read in one snapshot; null before migration 21. Read-only. */
export function spaceSwitchStatus(db: Database, env?: Pick<SpaceSwitchEnvironment, 'selection' | 'mode'>,
  options: { readonly counts?: SwitchStatusCounts } = {}): ConsumerSwitchStatus[] | null {
  if (!vectorConsumersAvailable(db)) return null;
  const now = Date.now();
  return readSnapshot(db, () => VECTOR_CONSUMERS.flatMap(consumer => {
    const row = readVectorConsumer(db, consumer);
    if (!row) return [];
    const families = consumerFamilies(db, consumer, row);
    const describe = (family: ConsumerFamily | undefined): FamilyStatusData | null => {
      if (!family) return null;
      const spaceId = familySpace(db, family);
      let counts: FamilyCounts | null = null;
      const counted = familyCounted(family.role, row.catching_up_since, options.counts);
      try { counts = family.present && counted ? familyCounts(db, consumer, family) : null; } catch { counts = null; }
      const tables = family.set?.pieces ? [family.table, family.set.pieces] : [family.table];
      const work = family.legacy ? null : db.query<{ attempts: number; waiting: number; overdue: number; oldestDueAt: number | null }, [number, number, string, string]>(`
        SELECT coalesce(sum(attempts >= 3),0) AS attempts, coalesce(sum(state='waiting'),0) AS waiting,
          coalesce(sum(state='waiting' AND retry_after <= ?),0) AS overdue,
          min(CASE WHEN state='waiting' AND retry_after <= ? THEN retry_after END) AS oldestDueAt
        FROM vector_family_work WHERE vec_table IN (?,?)`).get(now, now, tables[0]!, tables[1] ?? tables[0]!);
      return { role: family.role, table: family.table, spaceId, label: spaceId ? spaceLabel(db, spaceId) ?? family.set?.space.label ?? null : null,
        legacy: family.legacy, present: family.present, parked: family.parked, counts, rowsWithThreeOrMoreAttempts: work?.attempts ?? 0,
        ...(work?.waiting ? { retryWork: { waiting: work.waiting, overdue: work.overdue, oldestDueAt: work.oldestDueAt } } : {}) };
    };
    const active = families.find(f => f.role === 'active')!, target = families.find(f => f.role === 'target'), retained = families.find(f => f.role === 'retained');
    const wanted = env ? wantedSelection(row, env) : row.pinned_space;
    const wantedRole = !wanted ? null : familyMatches(db, active, wanted) ? 'active' as const
      : retained && familyMatches(db, retained, wanted) ? 'retained' as const : target && familyMatches(db, target, wanted) ? 'target' as const : 'other' as const;
    const workTables = families.flatMap(f => f.set ? [f.set.lead, ...(f.set.pieces ? [f.set.pieces] : [])] : []);
    const attemptRows = workTables.length ? db.query<{ table: string; rowid: number; attempts: number; retryAfter: number | null }, [string]>(`
      SELECT vec_table AS "table", vec_rowid AS rowid, attempts, retry_after AS retryAfter FROM vector_family_work
      WHERE vec_table IN (SELECT value FROM json_each(?)) AND attempts >= 3 ORDER BY attempts DESC, vec_table, vec_rowid LIMIT ${STATUS_ATTEMPT_ROWS}`)
      .all(JSON.stringify(workTables)) : [];
    return [{ consumer, active: describe(active)!, target: describe(target), retained: describe(retained), wanted, wantedRole,
      pin: row.pinned_space ? { space: row.pinned_space, reason: row.pin_reason!, at: row.pinned_at! } : null,
      activeSince: row.active_since, catchingUpSince: row.catching_up_since, generation: row.generation,
      lastCheck: row.check_result ? { generation: row.check_generation, layoutGeneration: row.check_layout_generation, result: row.check_result, at: row.checked_at } : null,
      retainedUntil: plusDays(row.retained_at), parkedUntil: plusDays(row.parked_at), attemptRows }];
  }));
}
