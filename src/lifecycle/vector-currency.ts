/** CP-stm-106: home-project-only, resumable derived-vector refresh and conditional audit. */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { EMBEDDING_BATCH_SIZE } from '../constants.js';
import { missingProvenanceTriggers } from '../core/schema.js';
import { vectorFamily, vectorFamilies, vectorFamilySourcesPresent } from '../embedding/vector-family.js';
import { spaceFamilySetForTable } from '../embedding/space-families.js';
import { embedDocumentAttributed, embedDocumentBatchAttributed } from '../write/embedding.js';
import { cosineSimilarity } from '../utils/math.js';
import { prepareDocumentInput } from '../embedding/text-preparation.js';
import {
  admittedBindings, bindingMatchesSpace, canStoreInto, inputFingerprint, registerVectorSpace, spaceFromAttribution,
  storeVector, tableActiveSpace, validNormalizedVector, vectorProvenanceAvailable, vectorSourceRow,
  type VectorAttribution, type VectorMode, type VectorSpace, type VectorTable,
} from '../embedding/vector-space.js';

const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
export const LEGACY_VECTOR_MIN_COSINE = 0.99;
const JOB_COMPLETED = 'vector_job_completed_at';
const JOB_SPACE = 'vector_job_completed_space';
export const VECTOR_JOB_CHECK_SPACE = 'vector_job_check_space';
export const VECTOR_JOB_CHECKPOINT_PREFIX = 'vector_job_checkpoint:';
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function meta(db: Database, key: string, value: string): void {
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`).run(key, value);
}

function transaction<T>(db: Database, run: () => T): T {
  // Recheck under the writer lock. Under maintenance preserve the caller's transaction.
  const nested = db.inTransaction;
  db.exec(nested ? 'SAVEPOINT vector_currency' : 'BEGIN IMMEDIATE');
  try { const result = run(); db.exec(nested ? 'RELEASE vector_currency' : 'COMMIT'); return result; }
  catch (error) {
    if (nested) db.exec('ROLLBACK TO vector_currency; RELEASE vector_currency');
    else db.exec('ROLLBACK');
    throw error;
  }
}

interface ProducedRow { pid: number; vec_rowid: number; input_sha256: string; space_id: string }
/** CP-stm-108: a produced fingerprint is of its own space's prepared text (tp1 for nomic, tq1 for the 8B), as
 * storeVector recorded it; nomic's tp1 default would call every 8B vector stale. An unknown preparation cannot be
 * verified, so it never matches. */
function producedFingerprint(db: Database, spaceId: string, text: string): string | null {
  const preparation = db.query<{ text_preparation: string | null }, [string]>(
    'SELECT text_preparation FROM vector_spaces WHERE space_id=?').get(spaceId)?.text_preparation;
  if (!preparation) return null;
  try { return inputFingerprint(text, { textPreparation: preparation }); } catch { return null; }
}
export interface CurrencyAuditResult {
  assessed: number;
  /** Produced preimage findings, including ones a newer producer owns before repair. */
  findings: number;
  quarantined: number;
  /** Observed complete source rows lacking provenance; not a claim they were repaired. */
  missingProvenance: number;
  queuedMissingProvenance: number;
  interrupted: boolean;
}
export interface CurrencyAuditOptions {
  signal?: AbortSignal; sliceSize?: number; yield?: () => Promise<void>;
  /** False is a strictly read-only check: no transactions, status writes or flag clearing. */
  repair?: boolean;
  /** Injected by race tests; no content or fingerprint is exposed. */
  beforeConditionalWrite?: (row: { pid: number; rowid: number }) => Promise<void>;
}

/**
 * Scan a bounded PID preimage; later produced records are current by construction. Quarantine
 * names the never-reused PID AND assessed fingerprint, then rechecks under the write lock.
 */
export async function auditVectorCurrency(db: Database, table: VectorTable,
  options: CurrencyAuditOptions = {}): Promise<CurrencyAuditResult> {
  const result: CurrencyAuditResult = { assessed: 0, findings: 0, quarantined: 0, missingProvenance: 0, queuedMissingProvenance: 0, interrupted: false };
  const stopped = () => { if (!options.signal?.aborted) return false; result.interrupted = true; return true; };
  if (stopped() || !vectorProvenanceAvailable(db)) return result;
  const family = vectorFamily(table);
  if (!family || !vectorFamilySourcesPresent(db, family)) return result;
  // CP-stm-108: a purged legacy family's physical table holds no vectors to audit. Its sources' status column is still
  // nomic's, so "complete without provenance" would requeue rows, and the sessions pending trigger would then
  // withdraw the active family's provenance. (BLOB families keep their storage table.)
  const physical = () => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(family.storage.table);
  if (!physical()) return result;
  const size = Math.max(1, Math.min(512, options.sliceSize ?? 128));
  const maximum = db.query<{ pid: number | null }, [string]>(
    "SELECT MAX(pid) AS pid FROM vector_provenance WHERE vec_table=? AND basis='produced'",
  ).get(table)?.pid ?? 0;
  let cursor = 0;
  while (cursor < maximum) {
    if (stopped()) return result;
    const rows = db.query<ProducedRow, [string, number, number, number]>(`
      SELECT pid,vec_rowid,input_sha256,space_id FROM vector_provenance
      WHERE vec_table=? AND basis='produced' AND pid>? AND pid<=? ORDER BY pid LIMIT ?`).all(table, cursor, maximum, size);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.pid; result.assessed++;
      const current = vectorSourceRow(db, table, row.vec_rowid);
      const stale = !current || current.current === false || current.status !== 'complete' || row.space_id !== tableActiveSpace(db, table)
        || row.input_sha256 !== producedFingerprint(db, row.space_id, current.text);
      if (!stale) continue;
      result.findings++;
      if (options.repair === false) continue;
      await options.beforeConditionalWrite?.({ pid: row.pid, rowid: row.vec_rowid });
      if (stopped()) return result;
      transaction(db, () => {
        const after = vectorSourceRow(db, table, row.vec_rowid);
        if (after && after.current !== false && after.status === 'complete' && row.space_id === tableActiveSpace(db, table)
          && row.input_sha256 === producedFingerprint(db, row.space_id, after.text)) return;
        const removed = db.query(`DELETE FROM vector_provenance
          WHERE pid=? AND input_sha256=? AND vec_table=? AND basis='produced'`).run(row.pid, row.input_sha256, table);
        if (!removed.changes) return; // A-to-B-to-A/new PID: a newer producer owns the row.
        family.markPending(db, row.vec_rowid);
        try { family.deleteVector(db, row.vec_rowid); } catch { /* absent vec0: provenance still quarantines it */ }
        result.quarantined++;
      });
    }
    await (options.yield ?? pause)();
    if (stopped()) return result;
  }
  if (result.interrupted) return result;
  // A complete row without provenance is an older writer's result, not a trusted vector.
  // Compiled per-space leads derive 'complete' from provenance on this same (table, rowid),
  // so their missing-provenance page cannot match. Skip the scan, not the final flag check.
  let sourceCursor = 0;
  const sourceMaximum = spaceFamilySetForTable(table)?.lead === table ? 0
    : db.query<{ id: number | null }, []>(`SELECT MAX(rowid) AS id FROM (${family.sourceRowidsSql})`).get()?.id ?? 0;
  while (!result.interrupted && sourceCursor < sourceMaximum) {
    if (stopped()) return result;
    const rows = db.query<{ id: number }, [string, number, number, number]>(`
      SELECT s.rowid AS id FROM (${family.sourceRowidsSql}) s LEFT JOIN vector_provenance p ON p.vec_table=? AND p.vec_rowid=s.rowid
      WHERE s.rowid>? AND s.rowid<=? AND s.status='complete' AND p.pid IS NULL ORDER BY s.rowid LIMIT ?`)
      .all(table, sourceCursor, sourceMaximum, size);
    if (!rows.length) break;
    let purged = false;
    const inspect = () => {
      // A purge can drop the table during a yield; recheck under the writer lock (review S1).
      if (!physical()) { purged = true; return; }
      for (const { id } of rows) {
        sourceCursor = id;
        const current = vectorSourceRow(db, table, id);
        if (!current || current.status !== 'complete' || db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id)) continue;
        result.missingProvenance++;
        if (options.repair === false) continue;
        family.markPending(db, id);
        try { family.deleteVector(db, id); } catch { /* provenance absence is already a fence */ }
        result.queuedMissingProvenance++;
      }
    };
    if (options.repair === false) inspect(); else transaction(db, inspect);
    if (purged) return result;
    await (options.yield ?? pause)();
    if (stopped()) return result;
  }
  if (stopped()) return result;
  if (options.repair !== false && !missingProvenanceTriggers(db).some(trigger => trigger.table === table)) {
    db.query('DELETE FROM project_meta WHERE key=?').run(`vector_checking:${table}`);
  }
  return result;
}

interface RefreshRow { pid: number; id: number; content: string }
interface SampleRow { pid: number; vec_rowid: number; embedding: Uint8Array }
type SampleCandidate = Pick<SampleRow, 'pid' | 'vec_rowid'> & Partial<Pick<SampleRow, 'embedding'>>;
export interface LegacyCheckResult {
  verdict: 'admitted' | 'refused'; sampleSize: number; minimumCosine: number | null;
  below9999: number; failingPid: number | null; basis: string;
}

/** Refusal dominates passing jobs in either commit order while its exact failing record lives. */
export function publishLegacyVerdict(db: Database, table: VectorTable, cohort: string, space: VectorSpace,
  check: LegacyCheckResult, current?: () => boolean): boolean {
  return transaction(db, () => {
    if (!vectorFamily(table) || (current && !current())) return false;
    if (check.verdict === 'admitted' && incompatibleLegacyPid(db, table, cohort, space) !== null) return false;
    registerVectorSpace(db, space);
    if (check.verdict === 'refused') {
      if (check.failingPid === null || !db.query(`SELECT 1 FROM vector_provenance
        WHERE pid=? AND vec_table=? AND space_id=? AND basis='legacy'`).get(check.failingPid, table, cohort)) return false;
      const written = db.query(`INSERT INTO vector_legacy_verdicts
        (vec_table,legacy_space_id,space_id,verdict,failing_pid,basis,decided_at)
        VALUES (?,?,?,'refused',?,?,datetime('now'))
        ON CONFLICT(vec_table,legacy_space_id,space_id) DO UPDATE SET
          verdict='refused',failing_pid=excluded.failing_pid,basis=excluded.basis,decided_at=excluded.decided_at`)
        .run(table, cohort, space.spaceId, check.failingPid, check.basis);
      return written.changes > 0;
    } else {
      // No ordinary job can erase a refusal, including after later corrective writes.
      const written = db.query(`INSERT INTO vector_legacy_verdicts
        (vec_table,legacy_space_id,space_id,verdict,failing_pid,basis,decided_at)
        VALUES (?,?,?,'admitted',NULL,?,datetime('now'))
        ON CONFLICT(vec_table,legacy_space_id,space_id) DO NOTHING`).run(table, cohort, space.spaceId, check.basis);
      return written.changes > 0;
    }
  });
}

/** Known binding/label information outranks any numeric sample, including on a sentinel row. */
function incompatibleLegacyPid(db: Database, table: string, cohort: string, space: VectorSpace): number | null {
  const compatible = admittedBindings('gpu', space.modelManifest).concat(admittedBindings('cpu_only', space.modelManifest))
    .filter(binding => bindingMatchesSpace(binding, space));
  return db.query<{ pid: number }, [string, string, string, string]>(`SELECT p.pid FROM vector_provenance p
    JOIN vector_spaces s ON s.space_id=p.space_id WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'
    AND ((s.kind='legacy-known' AND s.label IS NOT ?) OR
      (p.execution_binding IS NOT NULL AND p.execution_binding NOT IN (SELECT value FROM json_each(?))))
    ORDER BY p.pid LIMIT 1`).get(table, cohort, space.label, JSON.stringify(compatible))?.pid ?? null;
}

function cohortSnapshot(db: Database, table: VectorTable, cohort: string): string {
  const storage = vectorFamily(table)!.storage;
  return JSON.stringify(db.query(`SELECT count(*) AS n,max(p.pid) AS high,
    count(v.${storage.rowid}) AS physical,max(CASE WHEN v.${storage.rowid} IS NOT NULL THEN p.pid END) AS physicalHigh
    FROM vector_provenance p LEFT JOIN ${storage.table} v ON v.${storage.rowid}=p.vec_rowid
    WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'`).get(table, cohort));
}

function samples(db: Database, table: VectorTable, cohort: string): SampleRow[] {
  const storage = vectorFamily(table)!.storage;
  const projection = `SELECT p.pid,p.vec_rowid,v.${storage.vector} AS embedding
    FROM vector_provenance p JOIN ${storage.table} v ON v.${storage.rowid}=p.vec_rowid
    WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'`;
  const oldest = db.query<SampleRow, [string, string]>(`${projection} ORDER BY p.vec_rowid LIMIT 100`).all(table, cohort);
  const random = db.query<SampleRow, [string, string, string]>(`${projection}
    AND p.pid NOT IN (SELECT value FROM json_each(?)) ORDER BY random() LIMIT 100`)
    .all(table, cohort, JSON.stringify(oldest.map(row => row.pid)));
  return [...oldest, ...random];
}

/** Randomize the remaining pool once; stream it rather than rescan/materialize it per replacement. */
function* replacementSamples(db: Database, table: VectorTable, cohort: string, initial: SampleRow[]): Generator<SampleCandidate> {
  const storage = vectorFamily(table)!.storage;
  // Sort only IDs, not every vector BLOB. Bytes are fetched only for readable replacements.
  const statement = db.prepare<SampleCandidate, [string, string, string]>(`SELECT p.pid,p.vec_rowid
    FROM vector_provenance p JOIN ${storage.table} v ON v.${storage.rowid}=p.vec_rowid
    WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'
    AND p.pid NOT IN (SELECT value FROM json_each(?)) ORDER BY random()`);
  try { yield* statement.iterate(table, cohort, JSON.stringify(initial.map(row => row.pid))); }
  finally { try { statement.finalize(); } catch { /* an aborted owner may already have closed the connection */ } }
}

interface SampleCounts { poolSize: number; target: number; drawn: number; readable: number; unreadable: number }
export interface VectorJobCheckpoint extends SampleCounts {
  reason: 'veto_not_evaluable'; table: VectorTable; cohort: string; spaceId: string;
  membershipFingerprint: string;
}

/** IDs only, streamed in stable numeric order; equal count/max is not equal membership. */
function cohortMembership(db: Database, table: VectorTable, cohort: string): string {
  const hash = createHash('sha256');
  const statement = db.prepare<{ id: string }, [string, string]>(`SELECT CAST(vec_rowid AS TEXT) AS id
    FROM vector_provenance WHERE vec_table=? AND space_id=? AND basis='legacy' ORDER BY vec_rowid`);
  try { for (const row of statement.iterate(table, cohort)) hash.update(`${row.id}\n`); }
  finally { statement.finalize(); }
  return hash.digest('hex');
}

function checkpointRecords(db: Database): Array<{ key: string; value: string; checkpoint: VectorJobCheckpoint }> {
  const records: Array<{ key: string; value: string; checkpoint: VectorJobCheckpoint }> = [];
  for (const row of db.query<{ key: string; value: string }, [string]>(
    'SELECT key,value FROM project_meta WHERE key GLOB ?').all(`${VECTOR_JOB_CHECKPOINT_PREFIX}*`)) {
    try {
      const raw = JSON.parse(row.value);
      if (raw?.reason === 'veto_not_evaluable' && typeof raw.table === 'string' && vectorFamily(raw.table)
        && typeof raw.cohort === 'string' && typeof raw.spaceId === 'string'
        && row.key === `${VECTOR_JOB_CHECKPOINT_PREFIX}${raw.table}:${raw.cohort}`) {
        records.push({ ...row, checkpoint: raw });
      }
    } catch { /* malformed metadata cannot park work */ }
  }
  return records;
}

function unchangedCheckpoint(db: Database, table: VectorTable, cohort: string, spaceId?: string): VectorJobCheckpoint | null {
  const key = `${VECTOR_JOB_CHECKPOINT_PREFIX}${table}:${cohort}`;
  const value = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(key)?.value;
  if (!value) return null;
  let raw: VectorJobCheckpoint;
  try { raw = JSON.parse(value); } catch { return null; }
  if (!raw || raw.reason !== 'veto_not_evaluable' || raw.table !== table || raw.cohort !== cohort
      || typeof raw.spaceId !== 'string' || (spaceId && raw.spaceId !== spaceId)
      || typeof raw.membershipFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(raw.membershipFingerprint)
      || !['poolSize', 'target', 'drawn', 'readable', 'unreadable'].every(field =>
        Number.isSafeInteger(raw[field as keyof SampleCounts]) && raw[field as keyof SampleCounts] >= 0)) return null;
  // An unreadable ID scan is an error, not evidence that membership changed.
  return cohortMembership(db, table, cohort) === raw.membershipFingerprint ? raw : null;
}

function retireResolvedCheckpoints(db: Database): void {
  for (const { key, value, checkpoint: row } of checkpointRecords(db)) {
    db.query(`DELETE FROM project_meta WHERE key=? AND value=? AND
      (NOT EXISTS (SELECT 1 FROM vector_provenance WHERE vec_table=? AND space_id=? AND basis='legacy')
       OR EXISTS (SELECT 1 FROM vector_legacy_verdicts WHERE vec_table=? AND legacy_space_id=? AND space_id=?))`)
      .run(key, value, row.table, row.cohort, row.table, row.cohort, row.spaceId);
  }
}

/** Explicit audit-CLI repair only: re-arm checks for the next normal job, without inference. */
export function rearmLegacyVectorChecks(db: Database, tables?: readonly string[]): number {
  return transaction(db, () => {
    let removed = 0;
    for (const { key, value, checkpoint } of checkpointRecords(db)) {
      if (tables && !tables.includes(checkpoint.table)) continue;
      removed += db.query('DELETE FROM project_meta WHERE key=? AND value=?').run(key, value).changes;
    }
    return removed;
  });
}

function attributionOf(result: { attribution?: unknown }): VectorAttribution | null {
  const value = result.attribution as VectorAttribution | null | undefined;
  return value && typeof value.binding === 'string' ? value : null;
}

function providerMode(provider: EmbeddingProvider): VectorMode {
  return (provider as EmbeddingProvider & { embeddingMode?: VectorMode }).embeddingMode ?? 'gpu';
}

export interface VectorJobResult {
  refreshed: number; skipped: number; failed: number; checkedCohorts: number; refusedCohorts: number;
  drawnSampleRows: number; readableSampleRows: number; unreadableSampleRows: number; sampleReadErrors: number;
  checkpoints: VectorJobCheckpoint[];
  currentLegacy: number; retiredLegacy: number; remainingCohorts: number; done: boolean; interrupted: boolean;
  audits: Partial<Record<VectorTable, CurrencyAuditResult>>;
}
export interface VectorJobOptions {
  signal?: AbortSignal; batchSize?: number; yield?: () => Promise<void>; maxBatches?: number;
  /** Deterministic race injection at the inference/commit boundary. */
  beforeRefreshCommit?: (row: { id: number; pid: number }) => Promise<void>;
  /** Race seam after inference and before the short verdict transaction. */
  beforeVerdictCommit?: (cohort: { table: string; spaceId: string }) => Promise<void>;
}

export function vectorCurrencyJobWork(db: Database, mode: VectorMode = 'gpu', spaceId?: string):
  { currentLegacy: number; retiredLegacy: number; remainingCohorts: number; eligible: number } {
  if (!vectorProvenanceAvailable(db)) return { currentLegacy: 0, retiredLegacy: 0, remainingCohorts: 0, eligible: 0 };
  // Fresh recovery windows must not count already-finished cohorts forever. This is the
  // job's actual recorded Q, not an inference from a vector table's mutable declaration.
  spaceId ??= db.query<{ value: string }, [string, string, string]>(
    'SELECT value FROM project_meta WHERE key IN (?,?) ORDER BY key=? DESC LIMIT 1')
    .get(VECTOR_JOB_CHECK_SPACE, JOB_SPACE, VECTOR_JOB_CHECK_SPACE)?.value;
  const currentLegacy = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_provenance p
    JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
    AND s.invalid_at IS NULL AND s.type IN (${ACTIVE_TYPES})`).get()?.n ?? 0;
  const retiredLegacy = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_provenance p
    JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
    AND (s.invalid_at IS NOT NULL OR s.type NOT IN (${ACTIVE_TYPES}))`).get()?.n ?? 0;
  let remainingCohorts = 0; let eligibleCohorts = 0;
  for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
    const cohorts = db.query<{ space_id: string }, [string, string | null, string | null]>(`SELECT DISTINCT p.space_id
      FROM vector_provenance p WHERE p.vec_table=? AND p.basis='legacy' AND (? IS NULL OR NOT EXISTS (
        SELECT 1 FROM vector_legacy_verdicts v WHERE v.vec_table=p.vec_table AND v.legacy_space_id=p.space_id
        AND v.space_id=?))`).all(table, spaceId ?? null, spaceId ?? null);
    remainingCohorts += cohorts.length;
    if (canStoreInto(db, table, mode).allowed) {
      eligibleCohorts += cohorts.filter(row => !unchangedCheckpoint(db, table, row.space_id, spaceId)).length;
    }
  }
  return { currentLegacy, retiredLegacy, remainingCohorts,
    eligible: (canStoreInto(db, 'vec_state_entries', mode).allowed ? currentLegacy : 0) + eligibleCohorts };
}

/** Counts committed work across resumptions. An abort after commit need not perform late SQL. */
function countWork(db: Database, kind: string, n = 1): void {
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,CAST(? AS TEXT))
    ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+? AS TEXT),modified_at=datetime('now')`)
    .run(`vector_job_count:${kind}`, n, n);
}

/** Runs only for the opened home project. Call again after interruption/no-progress; no lease needed. */
export async function runVectorCurrencyJob(db: Database, provider: EmbeddingProvider,
  options: VectorJobOptions = {}): Promise<VectorJobResult> {
  const result: VectorJobResult = { refreshed: 0, skipped: 0, failed: 0, checkedCohorts: 0, refusedCohorts: 0,
    drawnSampleRows: 0, readableSampleRows: 0, unreadableSampleRows: 0, sampleReadErrors: 0, checkpoints: [],
    currentLegacy: 0, retiredLegacy: 0, remainingCohorts: 0, done: false, interrupted: false, audits: {} };
  const stopped = () => { if (!options.signal?.aborted) return false; result.interrupted = true; return true; };
  if (stopped() || !vectorProvenanceAvailable(db)) return result;
  retireResolvedCheckpoints(db);
  const mode = providerMode(provider);
  const size = Math.max(1, Math.min(128, options.batchSize ?? EMBEDDING_BATCH_SIZE));
  const completion = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(JOB_COMPLETED);
  const completedSpace = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(JOB_SPACE)?.value;
  if (completion) {
    const work = vectorCurrencyJobWork(db, mode, completedSpace);
    Object.assign(result, { currentLegacy: work.currentLegacy, retiredLegacy: work.retiredLegacy,
      remainingCohorts: work.remainingCohorts, done: work.currentLegacy === 0 && work.remainingCohorts === 0 });
    if (result.done) return result; // No embedding probe on every completed startup.
    db.query('DELETE FROM project_meta WHERE key=?').run(JOB_COMPLETED);
  }
  let currentSpace: VectorSpace | null = null;
  let batches = 0;
  const allowed = (attribution: VectorAttribution | null): VectorSpace | null =>
    attribution && admittedBindings(mode, attribution.modelArtifactManifest).includes(attribution.binding)
      ? spaceFromAttribution(attribution, provider.dimensions, provider.modelId) : null;
  if (canStoreInto(db, 'vec_state_entries', mode).allowed) {
    while (!options.signal?.aborted && batches < (options.maxBatches ?? Infinity)) {
      const rows = db.query<RefreshRow, [number]>(`SELECT p.pid,s.id,s.content FROM vector_provenance p
        JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
        AND s.invalid_at IS NULL AND s.type IN (${ACTIVE_TYPES}) ORDER BY s.modified_at DESC,s.id DESC LIMIT ?`).all(size);
      if (!rows.length) break;
      const inputs = rows.map(row => prepareDocumentInput(row.content));
      const embedded = await embedDocumentBatchAttributed(provider, rows.map(row => row.content));
      if (stopped()) return result;
      const attributed = embedded as typeof embedded & { attributions?: readonly (VectorAttribution | null)[] };
      batches++;
      let progress = 0;
      for (let i = 0; i < rows.length; i++) {
        if (stopped()) return result;
        const row = rows[i]; const attribution = attributed.attributions?.[i] ?? null;
        const space = allowed(attribution); const vector = embedded.vectors[i];
        if (!space || !validNormalizedVector(vector, provider.dimensions)) { result.failed++; continue; }
        currentSpace = space;
        await options.beforeRefreshCommit?.({ id: row.id, pid: row.pid });
        if (stopped()) return result;
        transaction(db, () => {
          if (!db.query("SELECT 1 FROM vector_provenance WHERE pid=? AND vec_table='vec_state_entries' AND basis='legacy'").get(row.pid)) {
            result.skipped++; return;
          }
          const stored = storeVector(db, { table: 'vec_state_entries', rowid: row.id, sourceText: row.content,
            vector, attribution, path: 'batch', replace: true, expectedInput: inputs[i], mode,
            dimensions: provider.dimensions, modelId: provider.modelId });
          if (stored.stored) { result.refreshed++; progress++; countWork(db, 'refreshed'); }
          else if (stored.reason === 'source_changed' || stored.reason === 'row_gone') result.skipped++;
          else result.failed++; // Refresh leaves the old vector/status untouched on refusal.
        });
      }
      await (options.yield ?? pause)();
      if (stopped()) return result;
      if (!progress) break;
    }
  }
  // A real attributed inference identifies this installation's concrete space even when the
  // only remaining cohort has zero physical vectors. It never fabricates a success event.
  if (stopped()) return result;
  const hasLegacy = vectorCurrencyJobWork(db, mode).eligible > 0;
  // A failed state pass pauses the job rather than immediately issuing another doomed call.
  if (result.failed && !currentSpace) {
    const work = vectorCurrencyJobWork(db, mode);
    Object.assign(result, { currentLegacy: work.currentLegacy, retiredLegacy: work.retiredLegacy,
      remainingCohorts: work.remainingCohorts });
    return result;
  }
  if (!currentSpace && hasLegacy && !options.signal?.aborted) {
    const probe = await embedDocumentAttributed(provider, 'SAMS vector space admission');
    if (stopped()) return result;
    currentSpace = validNormalizedVector(probe.vector, provider.dimensions) ? allowed(attributionOf(probe)) : null;
    if (!currentSpace) result.failed++;
  }
  if (stopped()) return result;
  if (currentSpace && !options.signal?.aborted) {
    // Counts may need Q before the whole job completes (another cohort can be parked).
    // This is an actual successful attribution, not a declaration or service claim.
    meta(db, VECTOR_JOB_CHECK_SPACE, currentSpace.spaceId);
    cohortChecks:
    for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
      const cohorts = db.query<{ space_id: string }, [string, string]>(`SELECT DISTINCT p.space_id FROM vector_provenance p
        WHERE p.vec_table=? AND p.basis='legacy' AND NOT EXISTS (SELECT 1 FROM vector_legacy_verdicts v
          WHERE v.vec_table=p.vec_table AND v.legacy_space_id=p.space_id AND v.space_id=?)`).all(table, currentSpace.spaceId);
      for (const { space_id: cohort } of cohorts) {
        if (stopped()) return result;
        if (unchangedCheckpoint(db, table, cohort, currentSpace.spaceId)) continue;
        const bindingRows = () => db.query<{ recordedBindingRows: number; inferredBindingRows: number; unattributedRows: number }, [string, string]>(`
          SELECT count(p.execution_binding) AS recordedBindingRows,
            count(CASE WHEN p.execution_binding IS NULL AND s.kind='legacy-known' THEN 1 END) AS inferredBindingRows,
            count(CASE WHEN p.execution_binding IS NULL AND s.kind!='legacy-known' THEN 1 END) AS unattributedRows
          FROM vector_provenance p JOIN vector_spaces s ON s.space_id=p.space_id
          WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'`).get(table, cohort)!;
        const incompatible = incompatibleLegacyPid(db, table, cohort, currentSpace);
        if (incompatible !== null) {
          const check: LegacyCheckResult = { verdict: 'refused', failingPid: incompatible, sampleSize: 0,
            minimumCosine: null, below9999: 0, basis: JSON.stringify({ basis: 'binding', ...bindingRows(),
              criterion: 'known binding/label incompatible; numerical admission forbidden', bindingMode: mode }) };
          if (publishLegacyVerdict(db, table, cohort, currentSpace, check)) {
            result.checkedCohorts++; result.refusedCohorts++; countWork(db, 'checkedCohorts'); countWork(db, 'refusedCohorts');
          } else result.skipped++;
          continue;
        }
        if (!canStoreInto(db, table, mode).allowed) continue;
        const kind = db.query<{ kind: string }, [string]>('SELECT kind FROM vector_spaces WHERE space_id=?').get(cohort)?.kind;
        // ISC8433: a compatible known label admits by binding; the sample can only veto.
        // Only the unattributed sentinel admits by sample. Recorded unknown/foreign
        // bindings were refused above, regardless of how similar their vectors are.
        if (kind !== 'legacy-known' && !(kind === 'legacy-unknown' && cohort === 'legacy-unknown@legacy')) continue;
        const checkpointKey = `${VECTOR_JOB_CHECKPOINT_PREFIX}${table}:${cohort}`;
        const decided = () => !!db.query(`SELECT 1 FROM vector_legacy_verdicts
          WHERE vec_table=? AND legacy_space_id=? AND space_id=?`).get(table, cohort, currentSpace!.spaceId);
        // Cover the draw itself: a vector arriving after an empty draw is not an
        // already-assessed member of a snapshot first taken after that arrival.
        let snapshot = cohortSnapshot(db, table, cohort);
        let initial: SampleRow[];
        try { initial = samples(db, table, cohort); } catch { result.failed++; continue; }
        // The target is fixed BEFORE any missing-source isolation: an empty surviving
        // sample is not an empty physical pool. Fewer than 200 physical rows means all.
        const counts: SampleCounts = { poolSize: JSON.parse(snapshot).physical, target: initial.length, drawn: 0, readable: 0, unreadable: 0 };
        const sample: SampleRow[] = [], missing: Array<Pick<SampleRow, 'pid' | 'vec_rowid'>> = [];
        const texts = new Map<number, string>();
        let readError = false, poolExhausted = true;
        const draws = (function* () { yield* initial; yield* replacementSamples(db, table, cohort, initial); })();
        try {
          if (counts.target) for (const row of draws) {
            if (stopped()) return result;
            counts.drawn++;
            const source = vectorSourceRow(db, table, row.vec_rowid);
            if (source === null) { counts.unreadable++; missing.push({ pid: row.pid, vec_rowid: row.vec_rowid }); }
            else {
              const storage = vectorFamily(table)!.storage;
              const embedding = row.embedding ?? db.query<{ embedding: Uint8Array }, [number]>(
                `SELECT ${storage.vector} AS embedding FROM ${storage.table} WHERE ${storage.rowid}=?`).get(row.vec_rowid)?.embedding;
              if (!embedding) throw new Error('sample vector disappeared during source read');
              counts.readable++; texts.set(row.pid, source.text);
              sample.push({ ...row, embedding: new Uint8Array(embedding) });
            }
            if (counts.readable === counts.target) { poolExhausted = false; break; }
            if (counts.drawn % size === 0) { await (options.yield ?? pause)(); if (stopped()) return result; }
          }
        } catch { readError = true; }
        finally {
          // Returned observations survive abort+close without performing late SQL.
          result.drawnSampleRows += counts.drawn; result.readableSampleRows += counts.readable;
          result.unreadableSampleRows += counts.unreadable;
          if (readError && !options.signal?.aborted) { result.failed++; result.sampleReadErrors++; }
        }
        if (stopped()) return result;
        // Attempt counts, not distinct-row counts across retries. Commit them in one
        // bounded transaction, not one autocommit per source read.
        transaction(db, () => {
          for (const [key, n] of Object.entries({ drawnSampleRows: counts.drawn, readableSampleRows: counts.readable,
            unreadableSampleRows: counts.unreadable, sampleReadErrors: Number(readError), failed: Number(readError) })) if (n) countWork(db, key, n);
        });
        if (readError) continue; // A thrown read is a job error: no verdict or row withdrawal.
        // Reaching the readable target still requires a sufficient observed draw.
        // On exhaustion compare every readable member against the whole pool's
        // missing share. No readable rows or loss over max(2,10%) is systematic.
        const missingShareBase = counts.readable === counts.target ? counts.drawn : counts.poolSize;
        const evaluable = counts.target === 0 || (counts.readable > 0
          && counts.unreadable <= Math.max(2, missingShareBase * 0.1)
          && (counts.readable === counts.target || poolExhausted));
        if (!evaluable) {
          if (kind === 'legacy-known') {
            const recorded = transaction(db, () => {
              if (decided() || cohortSnapshot(db, table, cohort) !== snapshot) return false;
              const checkpoint: VectorJobCheckpoint = { ...counts, reason: 'veto_not_evaluable', table, cohort,
                spaceId: currentSpace.spaceId, membershipFingerprint: cohortMembership(db, table, cohort) };
              // Withdraw provisional permission only; retain all vectors, provenance
              // and source statuses. No refusal means no automatic cohort re-embed.
              db.query('DELETE FROM vector_legacy_provisional WHERE vec_table=? AND legacy_space_id=?').run(table, cohort);
              meta(db, checkpointKey, JSON.stringify(checkpoint));
              db.query('DELETE FROM project_meta WHERE key=?').run(JOB_COMPLETED);
              return true;
            });
            if (!recorded) result.skipped++;
          } else {
            // Sampling is the sentinel's ONLY admission evidence. Insufficiency
            // refuses the cohort, without deleting its retained vectors. Re-embedding
            // is required; this branch itself does not dispatch file/session work.
            const check: LegacyCheckResult = { verdict: 'refused', failingPid: missing[0]?.pid ?? null,
              sampleSize: 0, minimumCosine: null, below9999: 0,
              basis: JSON.stringify({ basis: 'sample', ...counts, ...bindingRows(), sampleSize: 0,
                criterion: 'insufficient readable sample; re-embedding required', bindingMode: mode }) };
            if (publishLegacyVerdict(db, table, cohort, currentSpace, check, () => !decided() && cohortSnapshot(db, table, cohort) === snapshot)) {
              result.checkedCohorts++; result.refusedCohorts++; countWork(db, 'checkedCohorts'); countWork(db, 'refusedCohorts');
              db.query('DELETE FROM project_meta WHERE key=?').run(checkpointKey);
            } else result.skipped++;
          }
          continue;
        }
        try {
          const afterIsolation = transaction(db, () => {
            if (cohortSnapshot(db, table, cohort) !== snapshot) return null;
            // Confirm every null before making any change; an exception rolls the
            // whole isolation back and is never mistaken for missing source text.
            const gone = missing.filter(row => vectorSourceRow(db, table, row.vec_rowid) === null);
            const family = vectorFamily(table)!;
            for (const row of gone) {
              const removed = db.query("DELETE FROM vector_provenance WHERE pid=? AND vec_table=? AND space_id=? AND basis='legacy'")
                .run(row.pid, table, cohort);
              if (!removed.changes) continue;
              family.markPending(db, row.vec_rowid);
              try { family.deleteVector(db, row.vec_rowid); } catch { /* withdrawn provenance already fences the row */ }
            }
            return cohortSnapshot(db, table, cohort);
          });
          if (afterIsolation === null) { result.skipped++; continue; }
          snapshot = afterIsolation;
        } catch { result.failed++; result.sampleReadErrors++; continue; }
        let minimum = Infinity; let below = 0; let failingPid: number | null = null; let failed = false;
        const prepared = new Map<number, string>();
        for (let start = 0; start < sample.length && !failed; start += size) {
          const slice = sample.slice(start, start + size);
          const inputs = slice.map(row => texts.get(row.pid)!);
          slice.forEach((row, i) => prepared.set(row.pid, prepareDocumentInput(inputs[i])));
          const embedded = await embedDocumentBatchAttributed(provider, inputs);
          if (stopped()) return result;
          const attributed = embedded as typeof embedded & { attributions?: readonly (VectorAttribution | null)[] };
          for (let i = 0; i < slice.length; i++) {
            const space = allowed(attributed.attributions?.[i] ?? null); const fresh = embedded.vectors[i];
            if (!space || space.spaceId !== currentSpace.spaceId || !validNormalizedVector(fresh, provider.dimensions)) { failed = true; break; }
            const bytes = new Uint8Array(slice[i].embedding);
            const stored = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
            const cosine = validNormalizedVector(stored, provider.dimensions) ? cosineSimilarity(fresh, stored) : -1;
            minimum = Math.min(minimum, cosine);
            if (cosine < 0.9999) below++;
            if (cosine < LEGACY_VECTOR_MIN_COSINE && failingPid === null) failingPid = slice[i].pid;
          }
          await (options.yield ?? pause)();
          if (stopped()) return result;
        }
        if (failed) { result.failed++; break cohortChecks; }
        const check: LegacyCheckResult = {
          verdict: failingPid === null ? 'admitted' : 'refused', sampleSize: sample.length,
          minimumCosine: sample.length ? minimum : null, below9999: below, failingPid,
          basis: JSON.stringify({ basis: kind === 'legacy-known' ? 'binding' : 'sample', ...counts,
            ...bindingRows(), bindingEvidence: kind === 'legacy-known' ? 'recorded and/or inferred homogeneous binding; see row counts' : 'unattributed sentinel',
            integrityVeto: kind === 'legacy-known' && failingPid !== null,
            sampleSize: sample.length, minimumCosine: sample.length ? minimum : null,
            below9999: below, bindingMode: mode, criterion: kind === 'legacy-known'
              ? 'compatible binding; minimum <0.99 vetoes only' : 'minimum >=0.99',
            ...(counts.target ? {} : { note: 'no physical vectors' }) }),
        };
        await options.beforeVerdictCommit?.({ table, spaceId: cohort });
        if (stopped()) return result;
        const stillCurrent = () => cohortSnapshot(db, table, cohort) === snapshot && sample.every(row => {
          const provenance = db.query('SELECT 1 FROM vector_provenance WHERE pid=? AND vec_table=? AND space_id=? AND basis=\'legacy\'').get(row.pid, table, cohort);
          const source = vectorSourceRow(db, table, row.vec_rowid);
          return provenance && source && prepareDocumentInput(source.text) === prepared.get(row.pid);
        });
        try {
          if (publishLegacyVerdict(db, table, cohort, currentSpace, check, stillCurrent)) {
            result.checkedCohorts++; countWork(db, 'checkedCohorts');
            db.query('DELETE FROM project_meta WHERE key=?').run(checkpointKey);
            if (check.verdict === 'refused') { result.refusedCohorts++; countWork(db, 'refusedCohorts'); }
          } else result.skipped++;
        } catch { result.failed++; } // A late source-read error also publishes no verdict.
      }
    }
  }
  if (stopped()) return result;
  const work = vectorCurrencyJobWork(db, mode, currentSpace?.spaceId);
  Object.assign(result, { currentLegacy: work.currentLegacy, retiredLegacy: work.retiredLegacy, remainingCohorts: work.remainingCohorts });
  result.checkpoints = checkpointRecords(db).flatMap(({ checkpoint }) => {
    const saved = unchangedCheckpoint(db, checkpoint.table, checkpoint.cohort, currentSpace?.spaceId);
    return saved ? [saved] : [];
  });
  // No legacy rows at all needs no model load. Static off-space work is not silently declared done.
  if (!result.interrupted && !result.failed && work.currentLegacy === 0 && work.remainingCohorts === 0
    && (!hasLegacy || currentSpace !== null)) {
    if (!db.query('SELECT 1 FROM project_meta WHERE key=?').get(JOB_COMPLETED)
      || (currentSpace && completedSpace !== currentSpace.spaceId)) {
      for (const family of vectorFamilies().filter(f => vectorFamilySourcesPresent(db, f))) {
        result.audits[family.id] = await auditVectorCurrency(db, family.id, options);
        if (stopped()) return result;
      }
      if (Object.values(result.audits).some(audit => audit?.interrupted)) result.interrupted = true;
      if (stopped() || result.interrupted) return result;
      // Recount after every audit await and under the final write lock. Another window may
      // have added work while this job yielded; never publish completion from a stale count.
      transaction(db, () => {
        const final = vectorCurrencyJobWork(db, mode, currentSpace?.spaceId);
        Object.assign(result, { currentLegacy: final.currentLegacy, retiredLegacy: final.retiredLegacy, remainingCohorts: final.remainingCohorts });
        if (final.currentLegacy || final.remainingCohorts) return;
        const counts = Object.fromEntries(db.query<{ key: string; value: string }, []>("SELECT key,value FROM project_meta WHERE key LIKE 'vector_job_count:%'")
          .all().map(row => [row.key.slice('vector_job_count:'.length), Number(row.value)]));
        meta(db, JOB_COMPLETED, JSON.stringify({ at: new Date().toISOString(), ...counts, retiredLegacy: final.retiredLegacy }));
        if (currentSpace) meta(db, JOB_SPACE, currentSpace.spaceId);
        // Legacy attribution is now copied to provenance. Empty it once the audit
        // completes so later old-writer inserts/REPLACEs are a startup tripwire.
        db.query('DELETE FROM vector_attribution').run();
        result.done = true;
      });
    }
    else result.done = true;
  }
  return result;
}
