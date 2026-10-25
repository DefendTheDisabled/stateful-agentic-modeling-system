/** CP-stm-106: home-project-only, resumable derived-vector refresh and conditional audit. */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { EMBEDDING_BATCH_SIZE } from '../constants.js';
import { ATTRIBUTABLE_VEC_TABLES, VECTOR_SOURCES } from '../core/schema.js';
import { embedDocumentAttributed, embedDocumentBatchAttributed } from '../write/embedding.js';
import { cosineSimilarity } from '../utils/math.js';
import { prepareDocumentInput } from '../embedding/text-preparation.js';
import {
  admittedBindings, canStoreInto, inputFingerprint, registerVectorSpace, spaceFromAttribution,
  storeVector, tableActiveSpace, validNormalizedVector, vectorProvenanceAvailable, vectorSourceRow,
  type VectorAttribution, type VectorMode, type VectorSpace, type VectorTable,
} from '../embedding/vector-space.js';

const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
export const LEGACY_VECTOR_MIN_COSINE = 0.99;
const JOB_COMPLETED = 'vector_job_completed_at';
const JOB_SPACE = 'vector_job_completed_space';
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function meta(db: Database, key: string, value: string): void {
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`).run(key, value);
}

function transaction<T>(db: Database, run: () => T): T {
  // May be called under maintenance's transaction, so don't take ownership of BEGIN/COMMIT.
  db.exec('SAVEPOINT vector_currency');
  try { const result = run(); db.exec('RELEASE vector_currency'); return result; }
  catch (error) { db.exec('ROLLBACK TO vector_currency'); db.exec('RELEASE vector_currency'); throw error; }
}

interface ProducedRow { pid: number; vec_rowid: number; input_sha256: string; space_id: string }
export interface CurrencyAuditResult { assessed: number; quarantined: number; missingProvenance: number; interrupted: boolean }
export interface CurrencyAuditOptions {
  signal?: AbortSignal; sliceSize?: number; yield?: () => Promise<void>;
  /** Injected by race tests; no content or fingerprint is exposed. */
  beforeConditionalWrite?: (row: { pid: number; rowid: number }) => Promise<void>;
}

/**
 * Scan a bounded PID preimage; later produced records are current by construction. Quarantine
 * names the never-reused PID AND assessed fingerprint, then rechecks under the write lock.
 */
export async function auditVectorCurrency(db: Database, table: VectorTable,
  options: CurrencyAuditOptions = {}): Promise<CurrencyAuditResult> {
  const result: CurrencyAuditResult = { assessed: 0, quarantined: 0, missingProvenance: 0, interrupted: false };
  if (!vectorProvenanceAvailable(db)) return result;
  const size = Math.max(1, Math.min(512, options.sliceSize ?? 128));
  const source = VECTOR_SOURCES[table];
  const maximum = db.query<{ pid: number | null }, [string]>(
    "SELECT MAX(pid) AS pid FROM vector_provenance WHERE vec_table=? AND basis='produced'",
  ).get(table)?.pid ?? 0;
  let cursor = 0;
  while (cursor < maximum) {
    if (options.signal?.aborted) { result.interrupted = true; break; }
    const rows = db.query<ProducedRow, [string, number, number, number]>(`
      SELECT pid,vec_rowid,input_sha256,space_id FROM vector_provenance
      WHERE vec_table=? AND basis='produced' AND pid>? AND pid<=? ORDER BY pid LIMIT ?`).all(table, cursor, maximum, size);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.pid; result.assessed++;
      const current = vectorSourceRow(db, table, row.vec_rowid);
      const stale = !current || row.space_id !== tableActiveSpace(db, table)
        || row.input_sha256 !== inputFingerprint(current.text);
      if (!stale) continue;
      await options.beforeConditionalWrite?.({ pid: row.pid, rowid: row.vec_rowid });
      if (options.signal?.aborted) { result.interrupted = true; break; }
      transaction(db, () => {
        const after = vectorSourceRow(db, table, row.vec_rowid);
        if (after && row.space_id === tableActiveSpace(db, table)
          && row.input_sha256 === inputFingerprint(after.text)) return;
        const removed = db.query(`DELETE FROM vector_provenance
          WHERE pid=? AND input_sha256=? AND vec_table=? AND basis='produced'`).run(row.pid, row.input_sha256, table);
        if (!removed.changes) return; // A-to-B-to-A/new PID: a newer producer owns the row.
        db.query(`UPDATE ${source.table} SET embedding_status='pending' WHERE id=?`).run(row.vec_rowid);
        try { db.query(`DELETE FROM ${table} WHERE rowid=?`).run(row.vec_rowid); } catch { /* absent vec0: provenance still quarantines it */ }
        result.quarantined++;
      });
    }
    await (options.yield ?? pause)();
  }
  if (result.interrupted) return result;
  // A complete row without provenance is an older writer's result, not a trusted vector.
  let sourceCursor = 0;
  const sourceMaximum = db.query<{ id: number | null }, []>(`SELECT MAX(id) AS id FROM ${source.table}`).get()?.id ?? 0;
  while (!result.interrupted && sourceCursor < sourceMaximum) {
    if (options.signal?.aborted) { result.interrupted = true; break; }
    const rows = db.query<{ id: number }, [string, number, number, number]>(`
      SELECT s.id FROM ${source.table} s LEFT JOIN vector_provenance p ON p.vec_table=? AND p.vec_rowid=s.id
      WHERE s.id>? AND s.id<=? AND s.embedding_status='complete' AND p.pid IS NULL ORDER BY s.id LIMIT ?`)
      .all(table, sourceCursor, sourceMaximum, size);
    if (!rows.length) break;
    transaction(db, () => {
      for (const { id } of rows) {
        sourceCursor = id;
        const changed = db.query(`UPDATE ${source.table} SET embedding_status='pending'
          WHERE id=? AND embedding_status='complete' AND NOT EXISTS (
            SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?)`).run(id, table, id);
        if (!changed.changes) continue;
        try { db.query(`DELETE FROM ${table} WHERE rowid=?`).run(id); } catch { /* provenance absence is already a fence */ }
        result.missingProvenance++;
      }
    });
    await (options.yield ?? pause)();
  }
  if (!result.interrupted) db.query('DELETE FROM project_meta WHERE key=?').run(`vector_checking:${table}`);
  return result;
}

interface RefreshRow { pid: number; id: number; content: string }
interface SampleRow { pid: number; vec_rowid: number; embedding: Uint8Array }
export interface LegacyCheckResult {
  verdict: 'admitted' | 'refused'; sampleSize: number; minimumCosine: number | null;
  below9999: number; failingPid: number | null; basis: string;
}

/** Refusal dominates passing jobs in either commit order while its exact failing record lives. */
export function publishLegacyVerdict(db: Database, table: VectorTable, cohort: string, space: VectorSpace,
  check: LegacyCheckResult): boolean {
  return transaction(db, () => {
    registerVectorSpace(db, space);
    if (check.verdict === 'refused') {
      if (check.failingPid === null || !db.query(`SELECT 1 FROM vector_provenance
        WHERE pid=? AND vec_table=? AND space_id=? AND basis='legacy'`).get(check.failingPid, table, cohort)) return false;
      db.query(`INSERT INTO vector_legacy_verdicts
        (vec_table,legacy_space_id,space_id,verdict,failing_pid,basis,decided_at)
        VALUES (?,?,?,'refused',?,?,datetime('now'))
        ON CONFLICT(vec_table,legacy_space_id,space_id) DO UPDATE SET
          verdict='refused',failing_pid=excluded.failing_pid,basis=excluded.basis,decided_at=excluded.decided_at`)
        .run(table, cohort, space.spaceId, check.failingPid, check.basis);
    } else {
      // No ordinary job can erase a refusal, including after later corrective writes.
      db.query(`INSERT INTO vector_legacy_verdicts
        (vec_table,legacy_space_id,space_id,verdict,failing_pid,basis,decided_at)
        VALUES (?,?,?,'admitted',NULL,?,datetime('now'))
        ON CONFLICT(vec_table,legacy_space_id,space_id) DO NOTHING`).run(table, cohort, space.spaceId, check.basis);
    }
    return true;
  });
}

function samples(db: Database, table: VectorTable, cohort: string): SampleRow[] {
  const projection = `SELECT p.pid,p.vec_rowid,v.${VECTOR_SOURCES[table].vector} AS embedding
    FROM vector_provenance p JOIN ${table} v ON v.rowid=p.vec_rowid
    WHERE p.vec_table=? AND p.space_id=? AND p.basis='legacy'`;
  const oldest = db.query<SampleRow, [string, string]>(`${projection} ORDER BY p.vec_rowid LIMIT 100`).all(table, cohort);
  const random = db.query<SampleRow, [string, string, string]>(`${projection}
    AND p.pid NOT IN (SELECT value FROM json_each(?)) ORDER BY random() LIMIT 100`)
    .all(table, cohort, JSON.stringify(oldest.map(row => row.pid)));
  return [...oldest, ...random];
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
  currentLegacy: number; retiredLegacy: number; remainingCohorts: number; done: boolean; interrupted: boolean;
  audits: Partial<Record<VectorTable, CurrencyAuditResult>>;
}
export interface VectorJobOptions {
  signal?: AbortSignal; batchSize?: number; yield?: () => Promise<void>; maxBatches?: number;
  /** Deterministic race injection at the inference/commit boundary. */
  beforeRefreshCommit?: (row: { id: number; pid: number }) => Promise<void>;
}

export function vectorCurrencyJobWork(db: Database, mode: VectorMode = 'gpu', spaceId?: string):
  { currentLegacy: number; retiredLegacy: number; remainingCohorts: number; eligible: number } {
  if (!vectorProvenanceAvailable(db)) return { currentLegacy: 0, retiredLegacy: 0, remainingCohorts: 0, eligible: 0 };
  const currentLegacy = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_provenance p
    JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
    AND s.invalid_at IS NULL AND s.type IN (${ACTIVE_TYPES})`).get()?.n ?? 0;
  const retiredLegacy = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_provenance p
    JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
    AND (s.invalid_at IS NOT NULL OR s.type NOT IN (${ACTIVE_TYPES}))`).get()?.n ?? 0;
  let remainingCohorts = 0;
  for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
    if (!canStoreInto(db, table, mode).allowed) continue;
    remainingCohorts += db.query<{ n: number }, [string, string | null, string | null]>(`SELECT count(DISTINCT p.space_id) AS n
      FROM vector_provenance p WHERE p.vec_table=? AND p.basis='legacy' AND (? IS NULL OR NOT EXISTS (
        SELECT 1 FROM vector_legacy_verdicts v WHERE v.vec_table=p.vec_table AND v.legacy_space_id=p.space_id
        AND v.space_id=?))`).get(table, spaceId ?? null, spaceId ?? null)?.n ?? 0;
  }
  return { currentLegacy, retiredLegacy, remainingCohorts,
    eligible: (canStoreInto(db, 'vec_state_entries', mode).allowed ? currentLegacy : 0) + remainingCohorts };
}

/** Runs only for the opened home project. Call again after interruption/no-progress; no lease needed. */
export async function runVectorCurrencyJob(db: Database, provider: EmbeddingProvider,
  options: VectorJobOptions = {}): Promise<VectorJobResult> {
  const result: VectorJobResult = { refreshed: 0, skipped: 0, failed: 0, checkedCohorts: 0, refusedCohorts: 0,
    currentLegacy: 0, retiredLegacy: 0, remainingCohorts: 0, done: false, interrupted: false, audits: {} };
  if (!vectorProvenanceAvailable(db)) return result;
  const mode = providerMode(provider);
  const size = Math.max(1, Math.min(128, options.batchSize ?? EMBEDDING_BATCH_SIZE));
  const completion = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(JOB_COMPLETED);
  const completedSpace = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(JOB_SPACE)?.value;
  if (completion) {
    const work = vectorCurrencyJobWork(db, mode, completedSpace);
    Object.assign(result, { currentLegacy: work.currentLegacy, retiredLegacy: work.retiredLegacy,
      remainingCohorts: work.remainingCohorts, done: true });
    return result; // This is a one-time job, not an embedding probe on every startup.
  }
  let currentSpace: VectorSpace | null = null;
  let batches = 0;
  const allowed = (attribution: VectorAttribution | null): VectorSpace | null =>
    attribution && admittedBindings(mode).includes(attribution.binding)
      ? spaceFromAttribution(attribution, provider.dimensions, provider.modelId) : null;
  if (canStoreInto(db, 'vec_state_entries', mode).allowed) {
    while (!options.signal?.aborted && batches < (options.maxBatches ?? Infinity)) {
      const rows = db.query<RefreshRow, [number]>(`SELECT p.pid,s.id,s.content FROM vector_provenance p
        JOIN state_entries s ON s.id=p.vec_rowid WHERE p.vec_table='vec_state_entries' AND p.basis='legacy'
        AND s.invalid_at IS NULL AND s.type IN (${ACTIVE_TYPES}) ORDER BY s.modified_at DESC,s.id DESC LIMIT ?`).all(size);
      if (!rows.length) break;
      const inputs = rows.map(row => prepareDocumentInput(row.content));
      const embedded = await embedDocumentBatchAttributed(provider, rows.map(row => row.content));
      const attributed = embedded as typeof embedded & { attributions?: readonly (VectorAttribution | null)[] };
      batches++;
      let progress = 0;
      for (let i = 0; i < rows.length; i++) {
        if (options.signal?.aborted) break;
        const row = rows[i]; const attribution = attributed.attributions?.[i] ?? null;
        const space = allowed(attribution); const vector = embedded.vectors[i];
        if (!space || !validNormalizedVector(vector, provider.dimensions)) { result.failed++; continue; }
        currentSpace = space;
        await options.beforeRefreshCommit?.({ id: row.id, pid: row.pid });
        if (options.signal?.aborted) break;
        transaction(db, () => {
          if (!db.query("SELECT 1 FROM vector_provenance WHERE pid=? AND vec_table='vec_state_entries' AND basis='legacy'").get(row.pid)) {
            result.skipped++; return;
          }
          const stored = storeVector(db, { table: 'vec_state_entries', rowid: row.id, sourceText: row.content,
            vector, attribution, path: 'batch', replace: true, expectedInput: inputs[i], mode,
            dimensions: provider.dimensions, modelId: provider.modelId });
          if (stored.stored) { result.refreshed++; progress++; }
          else if (stored.reason === 'source_changed' || stored.reason === 'row_gone') result.skipped++;
          else result.failed++; // Refresh leaves the old vector/status untouched on refusal.
        });
      }
      await (options.yield ?? pause)();
      if (!progress) break;
    }
  }
  // A real attributed inference identifies this installation's concrete space even when the
  // only remaining cohort has zero physical vectors. It never fabricates a success event.
  if (options.signal?.aborted) { result.interrupted = true; return result; }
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
    currentSpace = validNormalizedVector(probe.vector, provider.dimensions) ? allowed(attributionOf(probe)) : null;
    if (!currentSpace) result.failed++;
  }
  if (options.signal?.aborted) { result.interrupted = true; return result; }
  if (currentSpace && !options.signal?.aborted) {
    cohortChecks:
    for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
      if (!canStoreInto(db, table, mode).allowed) continue;
      const cohorts = db.query<{ space_id: string }, [string, string]>(`SELECT DISTINCT p.space_id FROM vector_provenance p
        WHERE p.vec_table=? AND p.basis='legacy' AND NOT EXISTS (SELECT 1 FROM vector_legacy_verdicts v
          WHERE v.vec_table=p.vec_table AND v.legacy_space_id=p.space_id AND v.space_id=?)`).all(table, currentSpace.spaceId);
      for (const { space_id: cohort } of cohorts) {
        if (options.signal?.aborted) break;
        let sample: SampleRow[];
        try { sample = samples(db, table, cohort); } catch { result.failed++; continue; }
        let minimum = Infinity; let below = 0; let failingPid: number | null = null; let failed = false;
        for (let start = 0; start < sample.length && !failed; start += size) {
          const slice = sample.slice(start, start + size);
          const texts = slice.map(row => vectorSourceRow(db, table, row.vec_rowid)?.text);
          if (texts.some(text => text === undefined)) { failed = true; break; }
          const embedded = await embedDocumentBatchAttributed(provider, texts as string[]);
          if (options.signal?.aborted) { failed = true; break; }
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
          if (options.signal?.aborted) { failed = true; break; }
        }
        if (failed) { result.failed++; break cohortChecks; }
        const check: LegacyCheckResult = {
          verdict: failingPid === null ? 'admitted' : 'refused', sampleSize: sample.length,
          minimumCosine: sample.length ? minimum : null, below9999: below, failingPid,
          basis: JSON.stringify({ sampleSize: sample.length, minimumCosine: sample.length ? minimum : null,
            below9999: below, bindingMode: mode, criterion: 'minimum >=0.99',
            ...(sample.length ? {} : { note: 'no physical vectors' }) }),
        };
        if (publishLegacyVerdict(db, table, cohort, currentSpace, check)) {
          result.checkedCohorts++; if (check.verdict === 'refused') result.refusedCohorts++;
        } else result.skipped++;
      }
    }
  }
  result.interrupted = !!options.signal?.aborted;
  const work = vectorCurrencyJobWork(db, mode, currentSpace?.spaceId);
  Object.assign(result, { currentLegacy: work.currentLegacy, retiredLegacy: work.retiredLegacy, remainingCohorts: work.remainingCohorts });
  // No legacy rows at all needs no model load. Static off-space work is not silently declared done.
  if (!result.interrupted && work.currentLegacy === 0 && work.remainingCohorts === 0
    && (!hasLegacy || currentSpace !== null)) {
    if (!db.query('SELECT 1 FROM project_meta WHERE key=?').get(JOB_COMPLETED)
      || (currentSpace && completedSpace !== currentSpace.spaceId)) {
      for (const table of ATTRIBUTABLE_VEC_TABLES) result.audits[table] = await auditVectorCurrency(db, table, options);
      if (Object.values(result.audits).some(audit => audit?.interrupted)) result.interrupted = true;
      if (!result.interrupted) {
        meta(db, JOB_COMPLETED, JSON.stringify({ at: new Date().toISOString(), refreshed: result.refreshed,
          checkedCohorts: result.checkedCohorts, retiredLegacy: result.retiredLegacy }));
        if (currentSpace) meta(db, JOB_SPACE, currentSpace.spaceId);
      }
    }
    result.done = !result.interrupted;
  }
  return result;
}
