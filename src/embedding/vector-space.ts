/** CP-stm-106: one admission/store/read boundary for all produced vectors. No model imports. */
import { createHash } from 'node:crypto';
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { QWEN3_8B_GGUF } from '../core/model-artifact-data.js';
import { LLAMA_MODELS, llamaModel, llamaModelEnabled, type LlamaModel } from './llama-models.js';
import { bindingAdmitted } from './broker/binding-admissions.js';
import { physicalVectorRowidsSql, sourcedVectorRowidsSql, vectorFamily, vectorFamilySourcesPresent, type VectorSourceRow } from './vector-family.js';
import { prepareDocumentForSpace, TEXT_PREPARATION_ID } from './text-preparation.js';
import { coverage, coverageListsIneligible, NO_ELIGIBLE_ROWIDS_SQL } from './vector-coverage.js';

/** Family IDs are compiled registrations; a string alone grants no store/read permission. */
export type VectorTable = string;
export type VectorMode = 'gpu' | 'cpu_only';
export type MeaningSkipReason = 'gpu_recovering' | 'gpu_needs_attention' | 'checking' | 'not_migrated'
  | 'legacy_refused' | 'space_mismatch' | 'model_files_differ' | 'mode_conflict'
  | 'binding_not_admitted' | 'query_embedding_missed'
  // CP-stm-108 (2.14 names; C18 owns their rendered wording): why this computer cannot serve a space,
  // and (§12.7) a home that no longer keeps the request's space.
  | 'space_unavailable_here' | 'model_setup_refused' | 'insufficient_gpu_memory' | 'space_not_kept'
  // CP-stm-108 C18 (2.14): a reader of a family with catching_up_since set reports it as partial coverage.
  | 'catching_up';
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
/** Short clauses for page notes ("searched by words only (reason; phrase)"). The full texts, with any lead-agent
 * instruction, render in sams_status (CP-stm-108 C18; visibility.ts). */
export const VECTOR_REASON_PHRASES: Readonly<Record<MeaningSkipReason, string>> = Object.freeze({
  gpu_recovering: 'retries by itself',
  gpu_needs_attention: 'lead agent: see the setup action in sams_status',
  checking: 'no action needed',
  not_migrated: 'words only until this project is next opened',
  legacy_refused: 'older vectors searched by words until re-made',
  space_mismatch: "stays off here: these vectors were made with a different model or setting from this computer's; searched by words",
  model_files_differ: "stays off here: this computer's model files differ from those these vectors were made with; searched by words",
  mode_conflict: 'close the windows running the other mode',
  binding_not_admitted: 'configuration',
  query_embedding_missed: 'this call did not yield a usable vector',
  space_unavailable_here: 'this computer or window cannot run the model these vectors use; sams_status gives the cause',
  model_setup_refused: 'the model service refused to start, and retrying will not fix it; lead agent: see sams_status',
  insufficient_gpu_memory: "this computer's GPU cannot hold that model; lead agent: see sams_status",
  // CP-stm-108 §12.7: one query space per request; this project no longer keeps that space's vectors.
  space_not_kept: 'this project has moved to another model and keeps no vectors in the one this multi-project search used; searched by words here (search this project alone for meaning search)',
  catching_up: 'some rows have no meaning vector in this model yet and match by words only; they are re-made automatically, no action needed',
});

// Incumbent webgpu/fp16 is grandfathered by production provenance, not a new
// G-PARITY-BATCH pass (accepted CP106 verification plan row 12; new bindings: Gate 1).
/** Migration 18 is history: never derive these facts from the current model/default binding. */
export const NOMIC_LEGACY_MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
export const NOMIC_LEGACY_DIMENSIONS = 768;
export const NOMIC_LEGACY_TEXT_PREPARATION = 'tp1';
const NOMIC_LEGACY_BINDINGS = Object.freeze({
  'webgpu/fp16': { precision: 'fp16', weights: 'model_fp16.onnx' },
  'cpu/q8': { precision: 'q8', weights: 'model_quantized.onnx' },
} as const);

export const VECTOR_BINDINGS = Object.freeze({
  'webgpu/fp16': Object.freeze({ mode: 'gpu', precision: 'fp16', weights: 'model_fp16.onnx',
    modelId: NOMIC_LEGACY_MODEL_ID, textPreparation: 'tp1', dimensions: 768, engine: 'onnx' }),
  'cpu/q8': Object.freeze({ mode: 'cpu_only', precision: 'q8', weights: 'model_quantized.onnx',
    modelId: NOMIC_LEGACY_MODEL_ID, textPreparation: 'tp1', dimensions: 768, engine: 'onnx' }),
  'llamacpp-cuda/q8_0': Object.freeze({ mode: 'gpu', precision: 'q8_0', weights: 'Qwen3-Embedding-8B-Q8_0.gguf',
    modelId: 'Qwen/Qwen3-Embedding-8B-GGUF', modelName: 'Qwen3-Embedding-8B',
    textPreparation: 'tq1', dimensions: 1024, engine: 'llama.cpp',
    modelManifest: QWEN3_8B_GGUF.sha256, tokenizerManifest: QWEN3_8B_GGUF.sha256 }),
  // CP-stm-121: the Linux producing label of the same 8B space; admitted with BINDING_ADMISSIONS' row.
  'llamacpp-cuda-linux/q8_0': Object.freeze({ mode: 'gpu', precision: 'q8_0', weights: 'Qwen3-Embedding-8B-Q8_0.gguf',
    modelId: 'Qwen/Qwen3-Embedding-8B-GGUF', modelName: 'Qwen3-Embedding-8B',
    textPreparation: 'tq1', dimensions: 1024, engine: 'llama.cpp',
    modelManifest: QWEN3_8B_GGUF.sha256, tokenizerManifest: QWEN3_8B_GGUF.sha256 }),
} as const);

export const LLAMA_PRODUCING_BINDINGS = Object.freeze({
  'llamacpp-cuda/q8_0': Object.freeze({ backend: 'cuda', os: 'win32', precision: 'q8_0', engine: 'llama.cpp' }),
  'llamacpp-cuda-linux/q8_0': Object.freeze({ backend: 'cuda', os: 'linux', precision: 'q8_0', engine: 'llama.cpp' }),
  'llamacpp-vulkan/q8_0': Object.freeze({ backend: 'vulkan', os: 'win32', precision: 'q8_0', engine: 'llama.cpp' }),
} as const);
const bindingIds = () => [...new Set([...Object.keys(VECTOR_BINDINGS), ...Object.keys(LLAMA_PRODUCING_BINDINGS)])];
export function admittedBindings(mode: VectorMode, manifest: string = QWEN3_8B_GGUF.sha256): string[] {
  return bindingIds().filter(binding => {
    const description = bindingDescription(binding, manifest);
    return description?.mode === mode && (description.engine === 'onnx'
      || (llamaModelEnabled(llamaModel(manifest)!) && bindingAdmitted(binding, labelFor(binding, manifest)!)));
  });
}
export function admittedFamilyBindings(table: VectorTable, mode: VectorMode, manifest?: string): string[] {
  const family = vectorFamily(table);
  return family ? admittedBindings(mode, manifest).filter(binding => !family.allowedBindings || family.allowedBindings.includes(binding)) : [];
}

export interface LlamaBindingDescription {
  readonly mode: 'gpu'; readonly precision: 'q8_0'; readonly weights: string; readonly modelId: string;
  readonly modelName: string; readonly textPreparation: 'tq1'; readonly dimensions: 1024; readonly engine: 'llama.cpp';
  readonly modelManifest: string; readonly tokenizerManifest: string;
}
export function bindingDescription(binding: string, manifest: string = QWEN3_8B_GGUF.sha256):
  (typeof VECTOR_BINDINGS)[keyof typeof VECTOR_BINDINGS] | LlamaBindingDescription | null {
  if (Object.hasOwn(LLAMA_PRODUCING_BINDINGS, binding)) {
    const model = llamaModel(manifest);
    if (!model) return null;
    // CP-121 owns the Linux release row; recognition does not pre-empt that pending commit.
    if (binding === 'llamacpp-cuda-linux/q8_0' && !bindingAdmitted(binding, model.label)) return null;
    return { mode: 'gpu', precision: 'q8_0', weights: model.weights, modelId: model.modelId, modelName: model.modelName,
      textPreparation: 'tq1', dimensions: 1024, engine: 'llama.cpp', modelManifest: manifest, tokenizerManifest: manifest };
  }
  return Object.hasOwn(VECTOR_BINDINGS, binding) ? VECTOR_BINDINGS[binding as keyof typeof VECTOR_BINDINGS] : null;
}

export function labelFor(binding: string, legacyModelId?: string): string | null {
  const manifest = legacyModelId ? llamaModel(legacyModelId)?.artifact.sha256
    ?? Object.values(LLAMA_MODELS).find(model => model.modelId === legacyModelId)?.artifact.sha256 : undefined;
  if (legacyModelId && Object.hasOwn(LLAMA_PRODUCING_BINDINGS, binding) && !manifest) return null;
  const description = bindingDescription(binding, manifest);
  if (!description) return null;
  // ONNX callers historically supplied either the full model ID or its short name.
  // Keep that naming contract; it is not an admission rule for the new engine.
  const name = description.engine === 'onnx'
    ? (legacyModelId ?? description.modelId).split('/').at(-1) : description.modelName;
  return `${name}/${description.precision}/${description.textPreparation}`;
}

/** A recorded binding is not numerical evidence: unknown/foreign bindings never match Q. */
export function bindingMatchesSpace(binding: string, space: Pick<VectorSpace, 'label' | 'modelId'> & Partial<Pick<VectorSpace, 'modelManifest'>>): boolean {
  const manifest = space.modelManifest ?? Object.values(LLAMA_MODELS).find(model => model.modelId === space.modelId)?.artifact.sha256;
  const description = bindingDescription(binding, manifest);
  return !!description && (description.engine === 'onnx' || description.modelId === space.modelId)
    && labelFor(binding, description.engine === 'onnx' ? space.modelId : manifest) === space.label;
}

/** Attribution is per result, never a later observation of a mutable connection. */
export function spaceFromAttribution(
  attribution: VectorAttribution | null | undefined,
  dimensions?: number,
  modelId?: string,
): VectorSpace | null {
  if (!attribution || typeof attribution.binding !== 'string'
    || typeof attribution.modelArtifactManifest !== 'string' || !attribution.modelArtifactManifest
    || typeof attribution.tokenizerArtifactManifest !== 'string' || !attribution.tokenizerArtifactManifest) return null;
  const description = bindingDescription(attribution.binding, attribution.modelArtifactManifest);
  const label = labelFor(attribution.binding, description?.engine === 'onnx' ? modelId : attribution.modelArtifactManifest);
  if (!description || !label || (dimensions !== undefined && dimensions !== description.dimensions)
    || (description.engine !== 'onnx' && modelId !== undefined && modelId !== description.modelId)) return null;
  if ('modelManifest' in description && (attribution.modelArtifactManifest !== description.modelManifest
    || attribution.tokenizerArtifactManifest !== description.tokenizerManifest)) return null;
  const digest = createHash('sha256').update(JSON.stringify([
    attribution.modelArtifactManifest, attribution.tokenizerArtifactManifest, description.dimensions, description.textPreparation,
  ])).digest('hex').slice(0, 16);
  return {
    kind: 'produced', spaceId: `${label}@${digest}`, label, modelId: modelId ?? description.modelId,
    weightsFile: description.weights, modelManifest: attribution.modelArtifactManifest,
    tokenizerManifest: attribution.tokenizerArtifactManifest, dimensions: description.dimensions, textPreparation: description.textPreparation,
  };
}

export function legacySpaceForBinding(binding: string): LegacyVectorSpace | null {
  const description = Object.hasOwn(NOMIC_LEGACY_BINDINGS, binding)
    ? NOMIC_LEGACY_BINDINGS[binding as keyof typeof NOMIC_LEGACY_BINDINGS] : null;
  if (!description) return null;
  const label = `${NOMIC_LEGACY_MODEL_ID.split('/').at(-1)}/${description.precision}/${NOMIC_LEGACY_TEXT_PREPARATION}`;
  return {
    kind: 'legacy-known', spaceId: `${label}@legacy`, label, modelId: NOMIC_LEGACY_MODEL_ID,
    weightsFile: description.weights, modelManifest: null, tokenizerManifest: null,
    dimensions: NOMIC_LEGACY_DIMENSIONS, textPreparation: NOMIC_LEGACY_TEXT_PREPARATION,
  };
}

export const QWEN3_8B_ATTRIBUTION: VectorAttribution = Object.freeze({ binding: 'llamacpp-cuda/q8_0',
  modelArtifactManifest: QWEN3_8B_GGUF.sha256, tokenizerArtifactManifest: QWEN3_8B_GGUF.sha256 });
export const QWEN3_8B_SPACE: VectorSpace = Object.freeze(spaceFromAttribution(QWEN3_8B_ATTRIBUTION)!);
export function llamaSpace(model: LlamaModel): VectorSpace {
  return Object.freeze(spaceFromAttribution({ binding: 'llamacpp-cuda/q8_0',
    modelArtifactManifest: model.artifact.sha256, tokenizerArtifactManifest: model.artifact.sha256 })!);
}
export const LLAMA_SPACES: readonly VectorSpace[] = Object.freeze(Object.values(LLAMA_MODELS).map(llamaSpace));
export const NOMIC_GPU_SPACE_LABEL = labelFor('webgpu/fp16')!;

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

export function inputFingerprint(text: string, space: Pick<VectorSpace, 'textPreparation'> = { textPreparation: TEXT_PREPARATION_ID }): string {
  return createHash('sha256').update(prepareDocumentForSpace(text, space.textPreparation), 'utf8').digest('hex');
}

export function validNormalizedVector(vector: Float32Array | null | undefined,
  dimensions: number = VECTOR_BINDINGS['webgpu/fp16'].dimensions): vector is Float32Array {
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
  if (!vectorFamily(table) || !vectorProvenanceAvailable(db)) return null;
  return db.query<{ space_id: string | null }, [string]>(
    'SELECT space_id FROM vector_table_spaces WHERE vec_table=?',
  ).get(table)?.space_id ?? null;
}

export function vectorTableChecking(db: Database, table: VectorTable): boolean {
  return db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?')
    .get(`vector_checking:${table}`)?.value === 'true';
}

/** CP-stm-108 §2.5.1: one marker for every non-nomic family; the owning window's clear-or-audit records it. */
export const FAMILY_REBUILD_SEEN_KEY = 'vector_reentry_rebuild_seen_all';
const INDEX_TABLES_RECREATED = 'index_tables_recreated';
const triggerCache = new WeakMap<Database, { schema: number; stored: Map<string, string> }>();
const normalizedTrigger = (sql: string) => sql.replace(/\bIF\s+NOT\s+EXISTS\s+/i, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
/** Stored trigger definitions, re-read only when the schema changes (PRAGMA schema_version: one read per call). */
function storedTriggers(db: Database): Map<string, string> {
  const schema = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version;
  const cached = triggerCache.get(db);
  if (cached && cached.schema === schema) return cached.stored;
  const stored = new Map(db.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type='trigger'")
    .all().map(row => [row.name, normalizedTrigger(row.sql)]));
  triggerCache.set(db, { schema, stored });
  return stored;
}
/** Every named trigger exists (definitions not compared). */
export function triggerNamesPresent(db: Database, names: readonly string[]): boolean {
  const stored = storedTriggers(db);
  return names.every(name => stored.has(name));
}
/** Every named trigger exists exactly as defined. */
export function triggersInstalled(db: Database, definitions: readonly { name: string; sql: string }[]): boolean {
  const stored = storedTriggers(db);
  return definitions.every(t => stored.get(t.name) === normalizedTrigger(t.sql));
}

/** CP-stm-108 family integrity gate (§2.5.1, P23): read-only, a few metadata reads, evaluated before any vector of a
 * non-nomic family is read, cut or compared. 'checking' when (a) one of its triggers is missing or differs from its
 * definition, (b) a source-table rebuild newer than the family and not yet cleared names one of its tables, or (c) its
 * vector_checking flag is set. Families without integrityGate (nomic's legacy families, CP-106's compiled families) keep
 * CP-106's own checking flag (c) only. */
export function familyIntegrityGate(db: Database, table: VectorTable): 'checking' | null {
  const family = vectorFamily(table);
  if (!family) return null;
  if (vectorTableChecking(db, table)) return 'checking';
  if (!family.integrityGate) return null;
  if (!triggersInstalled(db, family.invalidation)) return 'checking';
  return familyRebuildPending(db, table) ? 'checking' : null;
}
/** Gate condition (b), also the owning window's cue to clear the family (§2.5.1): an index_tables_recreated event not
 * yet marked seen names one of the family's tables and is not older than the family's declaration. Legacy families
 * are CP-106's (its own vector_reentry_rebuild_seen marker). */
export function familyRebuildPending(db: Database, table: VectorTable): boolean {
  const family = vectorFamily(table);
  if (!family?.integrityGate) return false;
  const event = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(INDEX_TABLES_RECREATED)?.value;
  if (!event || event === db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(FAMILY_REBUILD_SEEN_KEY)?.value) return false;
  let parsed: { at?: unknown; created?: unknown; dropped?: unknown; vector_tables_recreated?: unknown } | null = null;
  try { parsed = JSON.parse(event); } catch { /* not a recorded rebuild */ }
  const names = [parsed?.created, parsed?.dropped, parsed?.vector_tables_recreated].flatMap(list => Array.isArray(list) ? list : []);
  const declared = db.query<{ declared_at: string | null }, [string]>('SELECT declared_at FROM vector_table_spaces WHERE vec_table=?').get(table)?.declared_at;
  const newer = typeof parsed?.at !== 'string' || !declared
    || !!db.query<{ later: number }, [string, string]>('SELECT julianday(?) >= julianday(?) AS later').get(parsed.at, declared)?.later;
  return newer && family.sourceTables.some(name => names.includes(name));
}
const VECTOR_SOURCES_IDS = Object.freeze({ vec_state_entries: 1, vec_project_files: 1, vec_session_messages: 1 });

export function canStoreInto(db: Database, table: VectorTable, mode: VectorMode = 'gpu'):
  { allowed: true } | { allowed: false; reason: MeaningSkipReason } {
  const family = vectorFamily(table);
  if (!family || !vectorProvenanceAvailable(db) || !vectorFamilySourcesPresent(db, family)) return { allowed: false, reason: 'not_migrated' };
  // CP-stm-108 §12.6: a nomic family no consumer names any longer (purged after migration 21) takes no stores, so purge
  // stops its drains. Before 21, or while named, unchanged.
  if (table in VECTOR_SOURCES_IDS && db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_consumers'").get()
    && !db.query('SELECT 1 FROM vector_consumers WHERE ? IN (active_table, target_table, retained_table)').get(table)) return { allowed: false, reason: 'not_migrated' };
  const record = db.query<TableSpaceRow, [string]>(
    'SELECT space_id,legacy_label FROM vector_table_spaces WHERE vec_table=?',
  ).get(table);
  const active = record?.space_id ? db.query<SpaceRow, [string]>(
    'SELECT * FROM vector_spaces WHERE space_id=?',
  ).get(record.space_id) : null;
  const label = active?.label ?? record?.legacy_label;
  const bindings = admittedFamilyBindings(table, mode, active?.model_manifest ?? undefined);
  if (!bindings.length) return { allowed: false, reason: 'binding_not_admitted' };
  if (!label || bindings.some(binding => labelFor(binding, binding.startsWith('llamacpp-')
    ? active?.model_manifest ?? undefined : active?.model_id ?? undefined) === label)) return { allowed: true };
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
  VectorSourceRow | null {
  return vectorFamily(table)?.readSource(db, rowid) ?? null;
}

/** Owns status → vector → provenance ordering in a savepoint, inside the caller's transaction. */
export function storeVector(db: Database, input: StoreVectorInput): StoreResult {
  const { table, rowid, attribution, vector } = input;
  const family = vectorFamily(table);
  if (!family) return { stored: false, reason: 'vector_write_failed' };
  if (!attribution || !attribution.binding) return { stored: false, reason: 'unknown_binding' };
  if (!admittedFamilyBindings(table, input.mode ?? 'gpu', attribution.modelArtifactManifest).includes(attribution.binding)) return { stored: false, reason: 'binding_not_admitted' };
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
    if (current.current === false) return refuse('source_changed');
    const prepared = prepareDocumentForSpace(current.text, space.textPreparation);
    if (prepared !== prepareDocumentForSpace(input.sourceText, space.textPreparation)
      || (input.expectedInput !== undefined && prepared !== input.expectedInput)) return refuse('source_changed');
    family.markComplete(db, rowid);
    family.writeVector(db, rowid, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), attribution.binding, !!input.replace);
    // A set-owned status callback can be a no-op. Replacement still gets a new, never-reused PID.
    db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(table, rowid);
    db.query(`INSERT INTO vector_provenance
      (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES (?,?,?,?,?,?,'produced')`).run(table, rowid, space.spaceId, attribution.binding,
      input.path, inputFingerprint(input.sourceText, space));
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
  if (!vectorFamily(table) || !vectorProvenanceAvailable(db)) return [];
  // CP-stm-108 P23: the family integrity gate (for nomic's legacy families exactly CP-106's checking flag).
  if (familyIntegrityGate(db, table)) return [];
  const id = typeof querySpace === 'string' ? querySpace : querySpace?.spaceId ?? tableActiveSpace(db, table);
  if (!id) return [];
  const label = typeof querySpace === 'object' && querySpace ? querySpace.label
    : db.query<{ label: string | null }, [string]>('SELECT label FROM vector_spaces WHERE space_id=?').get(id)?.label;
  if (!label) return [];
  // Every consumer, including direct fetches, obeys the table's concrete boundary.
  // Same-label legacy permission cannot bridge two different manifest identities.
  const declaration = db.query<TableSpaceRow, [string]>(
    'SELECT space_id,legacy_label FROM vector_table_spaces WHERE vec_table=?',
  ).get(table);
  if (declaration?.space_id && declaration.space_id !== id) return [];
  if (!declaration?.space_id && declaration?.legacy_label && declaration.legacy_label !== label) return [];
  const family = vectorFamily(table)!;
  const manifest = typeof querySpace === 'object' && querySpace ? querySpace.modelManifest
    : db.query<{ model_manifest: string | null }, [string]>('SELECT model_manifest FROM vector_spaces WHERE space_id=?').get(id)?.model_manifest ?? undefined;
  const labelMatches = (binding: string) => labelFor(binding, binding.startsWith('llamacpp-') ? manifest : undefined) === label;
  if (family.allowedBindings && !family.allowedBindings.some(labelMatches)) return [];
  // Explicit query spaces have passed their provider's mode guard. Stored-to-stored readers
  // have no query, so they must supply CPU-only mode explicitly rather than inherit a q8 table.
  if ((querySpace == null || mode !== undefined)
    && !admittedBindings(mode ?? 'gpu', manifest).some(labelMatches)) return [];
  const admitted = db.query<{ legacy_space_id: string }, [string, string, string]>(`
    SELECT v.legacy_space_id FROM vector_legacy_verdicts v JOIN vector_spaces s ON s.space_id=v.legacy_space_id
    WHERE v.vec_table=? AND v.space_id=? AND v.verdict='admitted'
      AND ((s.kind='legacy-known' AND s.label=?) OR
        (s.kind='legacy-unknown' AND s.space_id='legacy-unknown@legacy'))`).all(table, id, label);
  const provisional = db.query<{ legacy_space_id: string }, [string, string, string]>(`
    SELECT p.legacy_space_id FROM vector_legacy_provisional p
    JOIN vector_spaces s ON s.space_id=p.legacy_space_id AND s.kind='legacy-known'
    WHERE p.vec_table=? AND p.label=? AND s.label=p.label AND NOT EXISTS (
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
  if (!spaces.length) return { sql: NO_ELIGIBLE_ROWIDS_SQL, params: [] };
  const family = vectorFamily(table)!;
  const id = typeof querySpace === 'string' ? querySpace : querySpace?.spaceId ?? tableActiveSpace(db, table);
  const query = typeof querySpace === 'object' && querySpace ? querySpace : db.query<SpaceRow, [string]>(
    'SELECT * FROM vector_spaces WHERE space_id=?').get(id!);
  const modelId = query && 'modelId' in query ? query.modelId : query?.model_id;
  const manifest = query && 'modelManifest' in query ? query.modelManifest : query?.model_manifest;
  const label = query?.label;
  const bindings = bindingIds().filter(binding => labelFor(binding, binding.startsWith('llamacpp-')
    ? manifest ?? modelId ?? undefined : modelId ?? undefined) === label
    && (!family.allowedBindings || family.allowedBindings.includes(binding)));
  const storage = family.storage;
  const physical = storage.binding ? ` JOIN ${storage.table} v ON v.${storage.rowid}=p.vec_rowid` : '';
  const physicalBinding = storage.binding ? ` AND (v.${storage.binding} IN (SELECT value FROM json_each(?))
    OR (v.${storage.binding} IS NULL AND p.basis='legacy'))` : '';
  return {
    sql: `SELECT p.vec_rowid FROM vector_provenance p${physical} WHERE p.vec_table=?
      AND p.space_id IN (SELECT value FROM json_each(?))
      AND (p.execution_binding IN (SELECT value FROM json_each(?)) OR (p.execution_binding IS NULL AND p.basis='legacy'))
      ${physicalBinding}
      ${storage.kind === 'blob' && storage.binding ? `AND v.${storage.vector} IS NOT NULL` : ''}
      AND ${family.currentPredicateSql?.('p.vec_rowid') ?? `p.vec_rowid IN (${family.currentRowidsSql})`}${scopeSql ? ` AND p.vec_rowid IN (${scopeSql})` : ''}`,
    params: [table, JSON.stringify(spaces), JSON.stringify(bindings), ...(storage.binding ? [JSON.stringify(bindings)] : []), ...scopeParams],
  };
}

/** A KNN cut's restriction: exactly the eligible rows of `scopeSql`, which must select one column named `id` from this
 * family's own source table. Inside the caller's read snapshot, coverage (vector-coverage.ts) yields the exact set I
 * of sourced physical vectors that are not eligible. Scope rows are sourced, and a KNN reaches only physical vectors,
 * so the scope minus I reaches exactly the vectors the provenance join admits. Without a snapshot, an exact I, or with
 * more than INELIGIBLE_LIST_LIMIT of them, the provenance join itself.
 */
export function eligibleCutSql(db: Database, table: VectorTable, querySpace: VectorSpace | null | undefined,
  scopeSql: string, scopeParams: readonly unknown[] = []): { sql: string; params: unknown[] } {
  const joined = () => eligibleRowidsSql(db, table, querySpace, scopeSql, scopeParams);
  const family = vectorFamily(table);
  if (!db.inTransaction || !querySpace || !family || family.storage.kind === 'blob') return joined();
  // CP-stm-125 S1: without a maintained memo coverage() answers with the two full reference counts and no list, which
  // this cut cannot use (a CP-stm-108 space family: ~230 ms per session search on a 100,000-chunk index). Same cut.
  if (!coverageListsIneligible(db, table)) return joined();
  const ids = eligibleRowidsSql(db, table, querySpace);
  if (ids.sql === NO_ELIGIBLE_ROWIDS_SQL) return joined();
  const { ineligible } = coverage(db, table, ids);
  if (ineligible === null) return joined();
  if (!ineligible.length) return { sql: scopeSql, params: [...scopeParams] };
  return { sql: `SELECT cut_scope.id FROM (${scopeSql}) cut_scope WHERE cut_scope.id NOT IN (SELECT value FROM json_each(?))`,
    params: [...scopeParams, JSON.stringify(ineligible)] };
}

export function getEligibleVector(db: Database, table: VectorTable, rowid: number,
  querySpace?: VectorSpace | string | null, mode?: VectorMode): Float32Array | null {
  try { return getEligibleVectors(db, table, [rowid], querySpace, mode).get(rowid) ?? null; }
  catch { return null; } // Preserve the optional singular reader's historical fallback.
}

/** Largest requested-rowid list fetched by vec0 point lookups (duplicate checks, merge coherence); larger lists,
 * such as a start's whole ranking universe, keep the single scan. Both forms return the same rowids and vectors; the scan
 * yields them in the eligible list's order (grouped by provenance space), the point form in rowid order. */
export const POINT_FETCH_LIMIT = 64;

/** Resolve eligibility once per reader call, in the same snapshot as every physical fetch. The map's iteration order is
 * not part of the result: every caller reads it by rowid in its own order. */
export function getEligibleVectors(db: Database, table: VectorTable, rowids: readonly number[],
  querySpace?: VectorSpace | string | null, mode?: VectorMode): Map<number, Float32Array> {
  const result = new Map<number, Float32Array>();
  if (!rowids.length) return result;
  let opened = false;
  try {
    const family = vectorFamily(table);
    if (!family) return result;
    const storage = family.storage;
    // The first metadata read pins a WAL snapshot through the physical fetch. A
    // nested read savepoint never commits or takes over the caller's transaction.
    db.exec('SAVEPOINT read_eligible_vector'); opened = true;
    const eligible = eligibleRowidsSql(db, table, querySpace, 'SELECT value FROM json_each(?)', [JSON.stringify(rowids)], mode);
    let rows: { rowid: number; embedding: Uint8Array }[];
    if (storage.kind !== 'blob' && rowids.length <= POINT_FETCH_LIMIT) {
      // vec0 answers `rowid = ?` by direct lookup but scans the whole table for `rowid IN (subquery)` outside a
      // KNN. Resolve eligibility on ordinary tables first, then fetch only those vectors.
      const ids = db.query<{ vec_rowid: number }, SQLQueryBindings[]>(eligible.sql).all(...eligible.params as SQLQueryBindings[])
        .map(row => row.vec_rowid).sort((a, b) => a - b);
      const fetch = db.query<{ rowid: number; embedding: Uint8Array }, [number]>(`
        SELECT ${storage.rowid} AS rowid,${storage.vector} AS embedding FROM ${storage.table} WHERE ${storage.rowid} = ?`);
      rows = ids.flatMap(id => { const row = fetch.get(id); return row ? [row] : []; });
    } else {
      rows = db.query<{ rowid: number; embedding: Uint8Array }, SQLQueryBindings[]>(`
        SELECT ${storage.rowid} AS rowid,${storage.vector} AS embedding FROM ${storage.table}
        WHERE ${storage.rowid} IN (${eligible.sql})`).all(...eligible.params as SQLQueryBindings[]);
    }
    for (const row of rows) {
      if (!row.embedding || row.embedding.byteLength % Float32Array.BYTES_PER_ELEMENT) continue;
      const bytes = new Uint8Array(row.embedding);
      result.set(row.rowid, new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT));
    }
    db.exec('RELEASE read_eligible_vector'); opened = false;
    return result;
  } catch (error) {
    if (opened) {
      try { db.exec('ROLLBACK TO read_eligible_vector; RELEASE read_eligible_vector'); } catch { /* preserve caller transaction on connection failure */ }
    }
    throw error; // No vectors and an unreadable vector set are different observations.
  }
}

export interface MeaningUsability {
  usable: boolean; reason?: MeaningSkipReason; partial?: true; eligible: number; total: number;
}

/** Read-only, uncached, backend-neutral status population. No phantom provenance counts.
 * null means unavailable (extension/table/sidecar missing), not a certified zero.
 */
export function vectorFamilyPopulation(db: Database, table: VectorTable, querySpace?: VectorSpace | string | null,
  mode?: VectorMode): { total: number; eligible: number; produced: number; legacy: number; ineligible: number } | null {
  if (!vectorFamily(table) || !vectorProvenanceAvailable(db)) return null;
  try {
    const physical = sourcedVectorRowidsSql(table);
    const total = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM (${physical})`).get()!.n;
    const ids = eligibleRowidsSql(db, table, querySpace, undefined, [], mode);
    // Eligibility already requires a current source row; do not repeat the orphan lookup.
    const eligible = db.query<{ n: number }, SQLQueryBindings[]>(`SELECT count(*) AS n FROM (${physicalVectorRowidsSql(table)})
      WHERE rowid IN (${ids.sql})`).get(...ids.params as SQLQueryBindings[])!.n;
    // IN, not a join: provenance is unique per (vec_table, vec_rowid), so the counts are the same, but a join lets the
    // planner drive from provenance into one vec0 lookup per row (CP-stm-108: ~3 s per 3,000 per-space rows; IN ~4 ms).
    const byBasis = new Map(db.query<{ basis: string; n: number }, [string]>(`SELECT p.basis,count(*) AS n
      FROM vector_provenance p WHERE p.vec_table=? AND p.vec_rowid IN (${physical}) GROUP BY p.basis`).all(table)
      .map(row => [row.basis, row.n]));
    return { total, eligible, produced: byBasis.get('produced') ?? 0, legacy: byBasis.get('legacy') ?? 0, ineligible: total - eligible };
  } catch { return null; }
}

/** Caller runs this and its cut in the same read snapshot. Spaces are read fresh on every call; the population counts
 * are exact for that snapshot, maintained per connection by vector-coverage.ts. */
export function meaningUsable(db: Database, table: VectorTable, querySpace: VectorSpace | null): MeaningUsability {
  const refused = (reason: MeaningSkipReason): MeaningUsability => ({ usable: false, reason, eligible: 0, total: 0 });
  const family = vectorFamily(table);
  if (!family || !vectorProvenanceAvailable(db)) return refused('not_migrated');
  if (!querySpace) return refused('binding_not_admitted');
  if (familyIntegrityGate(db, table)) return refused('checking');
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
    // Exact counts for this snapshot, without a population recount when little changed (vector-coverage.ts).
    const { total, eligible } = coverage(db, table, ids);
    const concreteRefusal = !!db.query<{ found: number }, [string, string]>(`
      SELECT 1 AS found FROM vector_legacy_verdicts WHERE vec_table=? AND space_id=? AND verdict='refused' LIMIT 1`).get(table, querySpace.spaceId);
    const reason: MeaningSkipReason = concreteRefusal ? 'legacy_refused' : 'checking';
    if (total > 0 && eligible === 0) return { usable: false, reason, eligible, total };
    return { usable: true, eligible, total, ...(total > 0 && (total - eligible) / total >= 0.1 ? { reason, partial: true as const } : {}) };
  } catch { return refused('checking'); }
}
