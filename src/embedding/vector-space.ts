/** CP-stm-106: one admission/store/read boundary for all produced vectors. No model imports. */
import { createHash } from 'node:crypto';
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../constants.js';
import { VECTOR_SOURCES, type AttributableVecTable } from '../core/schema.js';
import { prepareDocumentInput, TEXT_PREPARATION_ID } from './text-preparation.js';

export type VectorTable = AttributableVecTable;
export type VectorMode = 'gpu' | 'cpu_only';
export type MeaningSkipReason = 'gpu_recovering' | 'gpu_needs_attention' | 'checking' | 'not_migrated'
  | 'legacy_refused' | 'space_mismatch' | 'model_files_differ' | 'mode_conflict'
  | 'binding_not_admitted' | 'query_embedding_missed';
export interface VectorAttribution {
  readonly binding: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
}
export interface VectorSpace {
  readonly kind: 'produced';
  readonly spaceId: string;
  readonly label: string;
  readonly modelId: string;
  readonly weightsFile: string;
  readonly modelManifest: string;
  readonly tokenizerManifest: string;
  readonly dimensions: number;
  readonly textPreparation: string;
}
export interface LegacyVectorSpace extends Omit<VectorSpace, 'kind' | 'modelManifest' | 'tokenizerManifest'> {
  readonly kind: 'legacy-known';
  readonly modelManifest: null;
  readonly tokenizerManifest: null;
}
export const VECTOR_REASON_PHRASES: Readonly<Record<MeaningSkipReason, string>> = Object.freeze({
  gpu_recovering: 'retries by itself',
  gpu_needs_attention: 'lead agent: see setup action',
  checking: 'no action needed',
  not_migrated: 'words only until this project is next opened',
  legacy_refused: 'older vectors searched by words until re-made',
  space_mismatch: 'stays off until re-made; not provided by this build',
  model_files_differ: 'stays off until re-made; not provided by this build',
  mode_conflict: 'close the windows running the other mode',
  binding_not_admitted: 'configuration',
  query_embedding_missed: 'meaning search was unavailable for this query only; search again before concluding something is absent',
});

const BINDINGS = Object.freeze({
  'webgpu/fp16': { mode: 'gpu', precision: 'fp16', weights: 'model_fp16.onnx' },
  'cpu/q8': { mode: 'cpu_only', precision: 'q8', weights: 'model_quantized.onnx' },
} as const);

export function admittedBindings(mode: VectorMode): string[] {
  return Object.entries(BINDINGS).filter(([, binding]) => binding.mode === mode).map(([id]) => id);
}

function bindingDescription(binding: string): (typeof BINDINGS)[keyof typeof BINDINGS] | null {
  return Object.hasOwn(BINDINGS, binding) ? BINDINGS[binding as keyof typeof BINDINGS] : null;
}

function labelFor(binding: string, modelId: string): string | null {
  const description = bindingDescription(binding);
  return description ? `${modelId.split('/').at(-1)}/${description.precision}/${TEXT_PREPARATION_ID}` : null;
}

/** Attribution is per result, never a later observation of a mutable connection. */
export function spaceFromAttribution(
  attribution: VectorAttribution | null | undefined,
  dimensions = EMBEDDING_DIMENSIONS,
  modelId = EMBEDDING_MODEL_ID,
): VectorSpace | null {
  if (!attribution || typeof attribution.binding !== 'string'
    || typeof attribution.modelArtifactManifest !== 'string' || !attribution.modelArtifactManifest
    || typeof attribution.tokenizerArtifactManifest !== 'string' || !attribution.tokenizerArtifactManifest
    || !Number.isSafeInteger(dimensions) || dimensions < 1) return null;
  const description = bindingDescription(attribution.binding);
  const label = labelFor(attribution.binding, modelId);
  if (!description || !label) return null;
  const digest = createHash('sha256').update(JSON.stringify([
    attribution.modelArtifactManifest, attribution.tokenizerArtifactManifest, dimensions, TEXT_PREPARATION_ID,
  ])).digest('hex').slice(0, 16);
  return {
    kind: 'produced', spaceId: `${label}@${digest}`, label, modelId,
    weightsFile: description.weights, modelManifest: attribution.modelArtifactManifest,
    tokenizerManifest: attribution.tokenizerArtifactManifest, dimensions, textPreparation: TEXT_PREPARATION_ID,
  };
}

export function legacySpaceForBinding(binding: string): LegacyVectorSpace | null {
  const description = bindingDescription(binding);
  const label = labelFor(binding, EMBEDDING_MODEL_ID);
  return !description || !label ? null : {
    kind: 'legacy-known', spaceId: `${label}@legacy`, label, modelId: EMBEDDING_MODEL_ID,
    weightsFile: description.weights, modelManifest: null, tokenizerManifest: null,
    dimensions: EMBEDDING_DIMENSIONS, textPreparation: TEXT_PREPARATION_ID,
  };
}

/** The identifier contains a shortened digest; existing metadata must still match in full. */
export function registerVectorSpace(db: Database, space: VectorSpace | LegacyVectorSpace): void {
  db.query(`INSERT OR IGNORE INTO vector_spaces
    (space_id,kind,label,model_id,weights_file,model_manifest,tokenizer_manifest,dimensions,text_preparation,recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`).run(space.spaceId, space.kind, space.label, space.modelId,
    space.weightsFile, space.modelManifest, space.tokenizerManifest, space.dimensions, space.textPreparation);
  const actual = db.query<SpaceRow, [string]>('SELECT * FROM vector_spaces WHERE space_id=?').get(space.spaceId);
  if (!actual || actual.kind !== space.kind || actual.label !== space.label || actual.model_id !== space.modelId
    || actual.weights_file !== space.weightsFile || actual.model_manifest !== space.modelManifest
    || actual.tokenizer_manifest !== space.tokenizerManifest || actual.dimensions !== space.dimensions
    || actual.text_preparation !== space.textPreparation) throw new Error('CP106_SPACE_ID_CONFLICT');
}

export function inputFingerprint(text: string): string {
  return createHash('sha256').update(prepareDocumentInput(text), 'utf8').digest('hex');
}

export function validNormalizedVector(vector: Float32Array | null | undefined, dimensions = EMBEDDING_DIMENSIONS): vector is Float32Array {
  if (!(vector instanceof Float32Array) || vector.length !== dimensions) return false;
  let squaredNorm = 0;
  for (const component of vector) {
    if (!Number.isFinite(component)) return false;
    squaredNorm += component * component;
  }
  return Math.abs(Math.sqrt(squaredNorm) - 1) <= 1e-3;
}

interface SpaceRow {
  space_id: string; kind: 'produced' | 'legacy-known' | 'legacy-unknown'; label: string | null;
  model_id: string | null; weights_file: string | null; model_manifest: string | null;
  tokenizer_manifest: string | null; dimensions: number | null; text_preparation: string | null;
}
interface TableSpaceRow { space_id: string | null; legacy_label: string | null }

export function vectorProvenanceAvailable(db: Database): boolean {
  return db.query<{ count: number }, []>(`SELECT count(*) AS count FROM sqlite_master WHERE type='table'
    AND name IN ('vector_spaces','vector_table_spaces','vector_legacy_provisional','vector_legacy_verdicts','vector_provenance')`)
    .get()?.count === 5;
}

export function tableActiveSpace(db: Database, table: VectorTable): string | null {
  if (!vectorProvenanceAvailable(db)) return null;
  return db.query<{ space_id: string | null }, [string]>(
    'SELECT space_id FROM vector_table_spaces WHERE vec_table=?',
  ).get(table)?.space_id ?? null;
}

export function vectorTableChecking(db: Database, table: VectorTable): boolean {
  return db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?')
    .get(`vector_checking:${table}`)?.value === 'true';
}

export function canStoreInto(db: Database, table: VectorTable, mode: VectorMode = 'gpu'):
  { allowed: true } | { allowed: false; reason: MeaningSkipReason } {
  if (!vectorProvenanceAvailable(db)) return { allowed: false, reason: 'not_migrated' };
  const record = db.query<TableSpaceRow, [string]>(
    'SELECT space_id,legacy_label FROM vector_table_spaces WHERE vec_table=?',
  ).get(table);
  const active = record?.space_id ? db.query<SpaceRow, [string]>(
    'SELECT * FROM vector_spaces WHERE space_id=?',
  ).get(record.space_id) : null;
  const label = active?.label ?? record?.legacy_label;
  if (!label || admittedBindings(mode).some(binding => labelFor(binding, EMBEDDING_MODEL_ID) === label)) return { allowed: true };
  return { allowed: false, reason: 'space_mismatch' };
}

export type StoreResult = { stored: true } | { stored: false; reason: 'unknown_binding' | 'binding_not_admitted'
  | 'space_mismatch' | 'invalid_vector' | 'vector_write_failed' | 'source_changed' | 'row_gone' };
export interface StoreVectorInput {
  table: VectorTable; rowid: number; sourceText: string; vector: Float32Array;
  attribution: VectorAttribution | null | undefined; path: 'scalar' | 'batch'; replace?: boolean;
  expectedInput?: string; mode?: VectorMode; dimensions?: number; modelId?: string;
}

/** Read the exact text the model consumes; no fallback from session FTS to a preview. */
export function vectorSourceRow(db: Database, table: VectorTable, rowid: number):
  { text: string; retired: boolean; status: string } | null {
  const source = VECTOR_SOURCES[table];
  if (table === 'vec_session_messages') {
    const row = db.query<{ text: string | null; status: string }, [number]>(`
      SELECT f.content AS text, s.embedding_status AS status FROM session_message_embeddings s
      LEFT JOIN session_content_fts f ON f.rowid=s.id WHERE s.id=?`).get(rowid);
    return row && typeof row.text === 'string' ? { text: row.text, retired: false, status: row.status } : null;
  }
  const row = db.query<{ text: string; status: string; invalid_at?: string | null }, [number]>(`
    SELECT ${source.text} AS text, embedding_status AS status${table === 'vec_state_entries' ? ', invalid_at' : ''}
    FROM ${source.table} WHERE id=?`).get(rowid);
  return row ? { text: row.text, status: row.status, retired: row.invalid_at != null } : null;
}

/** Owns status → vector → provenance ordering in a savepoint, inside the caller's transaction. */
export function storeVector(db: Database, input: StoreVectorInput): StoreResult {
  const { table, rowid, attribution, vector } = input;
  if (!attribution || !attribution.binding) return { stored: false, reason: 'unknown_binding' };
  if (!admittedBindings(input.mode ?? 'gpu').includes(attribution.binding)) return { stored: false, reason: 'binding_not_admitted' };
  const space = spaceFromAttribution(attribution, input.dimensions, input.modelId);
  if (!space) return { stored: false, reason: 'unknown_binding' };
  if (!validNormalizedVector(vector, space.dimensions)) return { stored: false, reason: 'invalid_vector' };
  let opened = false;
  const refuse = (reason: Exclude<StoreResult, { stored: true }>['reason']): StoreResult => {
    db.exec('ROLLBACK TO store_vector'); db.exec('RELEASE store_vector'); opened = false;
    return { stored: false, reason };
  };
  try {
    db.exec('SAVEPOINT store_vector'); opened = true;
    registerVectorSpace(db, space);
    db.query('INSERT OR IGNORE INTO vector_table_spaces(vec_table,space_id) VALUES (?,NULL)').run(table);
    const declaration = db.query<TableSpaceRow, [string]>(
      'SELECT space_id,legacy_label FROM vector_table_spaces WHERE vec_table=?',
    ).get(table)!;
    if ((declaration.space_id && declaration.space_id !== space.spaceId)
      || (!declaration.space_id && declaration.legacy_label && declaration.legacy_label !== space.label)) return refuse('space_mismatch');
    if (!declaration.space_id) db.query(`UPDATE vector_table_spaces SET space_id=?,declared_at=datetime('now')
      WHERE vec_table=? AND space_id IS NULL`).run(space.spaceId, table);
    if (tableActiveSpace(db, table) !== space.spaceId) return refuse('space_mismatch');
    const current = vectorSourceRow(db, table, rowid);
    if (!current || current.retired) return refuse('row_gone');
    const prepared = prepareDocumentInput(current.text);
    if (prepared !== prepareDocumentInput(input.sourceText)
      || (input.expectedInput !== undefined && prepared !== input.expectedInput)) return refuse('source_changed');
    const source = VECTOR_SOURCES[table];
    db.query(`UPDATE ${source.table} SET embedding_status='complete' WHERE id=?`).run(rowid);
    if (input.replace) db.query(`DELETE FROM ${table} WHERE rowid=?`).run(rowid);
    db.query(`INSERT INTO ${table}(rowid,${source.vector}) VALUES (?,?)`).run(
      rowid, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
    );
    db.query(`INSERT INTO vector_provenance
      (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES (?,?,?,?,?,?,'produced')`).run(table, rowid, space.spaceId, attribution.binding,
      input.path, inputFingerprint(input.sourceText));
    db.exec('RELEASE store_vector'); opened = false;
    return { stored: true };
  } catch {
    if (opened) { try { db.exec('ROLLBACK TO store_vector'); db.exec('RELEASE store_vector'); } catch { /* caller transaction handles connection failure */ } }
    return { stored: false, reason: 'vector_write_failed' };
  }
}

/** Unknown legacy cohorts have a real ID but no provisional admission. */
export function eligibleSpaces(db: Database, table: VectorTable, querySpace?: VectorSpace | string | null,
  mode?: VectorMode): string[] {
  if (!vectorProvenanceAvailable(db)) return [];
  if (vectorTableChecking(db, table)) return [];
  const id = typeof querySpace === 'string' ? querySpace : querySpace?.spaceId ?? tableActiveSpace(db, table);
  if (!id) return [];
  const label = typeof querySpace === 'object' && querySpace ? querySpace.label
    : db.query<{ label: string | null }, [string]>('SELECT label FROM vector_spaces WHERE space_id=?').get(id)?.label;
  if (!label) return [];
  // Explicit query spaces have passed their provider's mode guard. Stored-to-stored readers
  // have no query, so they must supply CPU-only mode explicitly rather than inherit a q8 table.
  if ((querySpace == null || mode !== undefined)
    && !admittedBindings(mode ?? 'gpu').some(binding => labelFor(binding, EMBEDDING_MODEL_ID) === label)) return [];
  const admitted = db.query<{ legacy_space_id: string }, [string, string]>(`
    SELECT legacy_space_id FROM vector_legacy_verdicts WHERE vec_table=? AND space_id=? AND verdict='admitted'`).all(table, id);
  const provisional = db.query<{ legacy_space_id: string }, [string, string, string]>(`
    SELECT p.legacy_space_id FROM vector_legacy_provisional p
    JOIN vector_spaces s ON s.space_id=p.legacy_space_id AND s.kind='legacy-known'
    WHERE p.vec_table=? AND p.label=? AND NOT EXISTS (
      SELECT 1 FROM vector_legacy_verdicts v WHERE v.vec_table=p.vec_table
      AND v.legacy_space_id=p.legacy_space_id AND v.space_id=?)`).all(table, label, id);
  return [...new Set([id, ...admitted.map(row => row.legacy_space_id), ...provisional.map(row => row.legacy_space_id)])];
}

/** Intersect scope here; callers put this SELECT in their ONE native vec0 rowid IN. */
export function eligibleRowidsSql(
  db: Database, table: VectorTable, querySpace?: VectorSpace | string | null,
  scopeSql?: string, scopeParams: readonly unknown[] = [], mode?: VectorMode,
): { sql: string; params: unknown[] } {
  const spaces = eligibleSpaces(db, table, querySpace, mode);
  if (!spaces.length) return { sql: 'SELECT NULL WHERE 0', params: [] };
  return {
    sql: `SELECT p.vec_rowid FROM vector_provenance p WHERE p.vec_table=?
      AND p.space_id IN (SELECT value FROM json_each(?))${scopeSql ? ` AND p.vec_rowid IN (${scopeSql})` : ''}`,
    params: [table, JSON.stringify(spaces), ...scopeParams],
  };
}

export function getEligibleVector(db: Database, table: VectorTable, rowid: number,
  querySpace?: VectorSpace | string | null, mode?: VectorMode): Float32Array | null {
  try {
    const eligible = eligibleRowidsSql(db, table, querySpace, 'SELECT ?', [rowid], mode);
    const row = db.query<{ embedding: Uint8Array }, SQLQueryBindings[]>(`
      SELECT ${VECTOR_SOURCES[table].vector} AS embedding FROM ${table}
      WHERE rowid IN (${eligible.sql})`).get(...eligible.params as SQLQueryBindings[]);
    if (!row?.embedding) return null;
    const bytes = new Uint8Array(row.embedding);
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  } catch { return null; }
}

export interface MeaningUsability {
  usable: boolean; reason?: MeaningSkipReason; partial?: true; eligible: number; total: number;
}

/** Caller runs this and its cut in the same read snapshot. No per-process space cache. */
export function meaningUsable(db: Database, table: VectorTable, querySpace: VectorSpace | null): MeaningUsability {
  const refused = (reason: MeaningSkipReason): MeaningUsability => ({ usable: false, reason, eligible: 0, total: 0 });
  if (!vectorProvenanceAvailable(db)) return refused('not_migrated');
  if (!querySpace) return refused('binding_not_admitted');
  if (vectorTableChecking(db, table)) return refused('checking');
  const declaration = db.query<TableSpaceRow, [string]>(
    'SELECT space_id,legacy_label FROM vector_table_spaces WHERE vec_table=?',
  ).get(table);
  if (declaration?.space_id && declaration.space_id !== querySpace.spaceId) {
    const active = db.query<SpaceRow, [string]>('SELECT * FROM vector_spaces WHERE space_id=?').get(declaration.space_id);
    return refused(active?.label === querySpace.label ? 'model_files_differ' : 'space_mismatch');
  }
  if (!declaration?.space_id && declaration?.legacy_label && declaration.legacy_label !== querySpace.label) return refused('space_mismatch');
  try {
    const ids = eligibleRowidsSql(db, table, querySpace);
    const total = db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()?.count ?? 0;
    const eligible = db.query<{ count: number }, SQLQueryBindings[]>(`
      SELECT count(*) AS count FROM ${table} WHERE rowid IN (${ids.sql})`).get(...ids.params as SQLQueryBindings[])?.count ?? 0;
    const concreteRefusal = !!db.query<{ found: number }, [string, string]>(`
      SELECT 1 AS found FROM vector_legacy_verdicts WHERE vec_table=? AND space_id=? AND verdict='refused' LIMIT 1`).get(table, querySpace.spaceId);
    const reason: MeaningSkipReason = concreteRefusal ? 'legacy_refused' : 'checking';
    if (total > 0 && eligible === 0) return { usable: false, reason, eligible, total };
    return { usable: true, eligible, total, ...(total > 0 && (total - eligible) / total >= 0.1 ? { reason, partial: true as const } : {}) };
  } catch { return refused('checking'); }
}
