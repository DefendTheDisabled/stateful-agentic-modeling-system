/** Explicit synthetic attribution for pre-existing reader tests. Never installed in production or in refusal tests. */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import type { EmbeddingProvider } from '../../src/types.js';
import { registerVectorSpace, spaceFromAttribution, inputFingerprint, legacySpaceForBinding, type VectorTable } from '../../src/embedding/vector-space.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

export const TEST_VECTOR_ATTRIBUTION = Object.freeze({
  binding: 'webgpu/fp16', modelArtifactManifest: '1'.repeat(64), tokenizerArtifactManifest: '2'.repeat(64),
});
export const TEST_VECTOR_SPACE = spaceFromAttribution(TEST_VECTOR_ATTRIBUTION)!;

/**
 * CP-stm-106 §2.4.3 (G1 fixture repair): storeVector admits only a finite, unit-norm vector with a
 * complete attribution (binding plus both manifests) whose binding the process's mode admits. Older
 * drain fixtures returned un-normalized vectors labelled with a bare `cpu/q8` binding, which CP-106
 * correctly leaves pending; these helpers make such a fixture an explicit GPU-mode producer instead.
 */
export function unitTestVector(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const component of vector) norm += component * component;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}
export function gpuAttributedBatch<T extends Float32Array | null>(vectors: T[]) {
  return {
    vectors,
    bindings: vectors.map(vector => vector === null ? null : TEST_VECTOR_ATTRIBUTION.binding),
    attributions: vectors.map(vector => vector === null ? null : TEST_VECTOR_ATTRIBUTION),
  };
}

/**
 * A legacy provenance record at one row id (the shape migration 18 writes for a pre-CP-106 vector).
 * CP-stm-106 §2.4.2/§2.8: new code never writes `vector_attribution`; deletion paths that used to
 * clear attribution now clear provenance, so fixtures plant provenance to make that observable.
 */
export function plantLegacyProvenance(db: Database, table: VectorTable, rowid: number, binding = 'webgpu/fp16'): void {
  const space = legacySpaceForBinding(binding);
  if (!space) throw new Error(`untabled legacy binding: ${binding}`);
  registerVectorSpace(db, space);
  db.query(`INSERT INTO vector_provenance (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
    VALUES (?,?,?,?,'batch',NULL,'legacy') ON CONFLICT(vec_table,vec_rowid) DO UPDATE SET space_id=excluded.space_id`)
    .run(table, rowid, space.spaceId, binding);
}
export function provenanceCount(db: Database, table: VectorTable, rowid?: number): number {
  return rowid === undefined
    ? db.query<{ c: number }, [string]>('SELECT count(*) AS c FROM vector_provenance WHERE vec_table=?').get(table)!.c
    : db.query<{ c: number }, [string, number]>('SELECT count(*) AS c FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, rowid)!.c;
}

/**
 * Explicit opt-in replacement for reader fixtures; the production MockEmbeddingProvider stays unattributed.
 * Attributes queries AND documents (scalar and batch) in the synthetic GPU space, so a fixture whose corpus is
 * written through the real writers stores real vectors with provenance (CP-stm-106 G1 review S1: with query
 * attribution alone, writer-backed corpora stayed pending and vectorless while their query census passed).
 */
export class AttributedMockEmbeddingProvider extends MockEmbeddingProvider {
  constructor() { super(); Object.defineProperty(this, 'modelId', { value: EMBEDDING_MODEL_ID }); }
  readonly embeddingMode = 'gpu' as const;
  async embedQueryAttributed(text: string) {
    return { vector: await this.embedQuery(text), binding: 'webgpu/fp16' as const, attribution: TEST_VECTOR_ATTRIBUTION };
  }
  async embedDocumentAttributed(text: string) {
    const vector = await this.embedDocument(text);
    return vector === null ? { vector: null, binding: null, attribution: null }
      : { vector, binding: 'webgpu/fp16' as const, attribution: TEST_VECTOR_ATTRIBUTION };
  }
  async embedDocumentBatchAttributed(texts: string[]) {
    return gpuAttributedBatch(await this.embedDocumentBatch(texts));
  }
}

/** Physical vectors and provenance rows in `table`: a writer-backed healthy fixture must have both, equal and non-zero. */
export function storedMeaningCorpus(db: Database, table: VectorTable = 'vec_state_entries'): { vectors: number; provenance: number } {
  const vectors = db.query<{ c: number }, []>(`SELECT count(*) AS c FROM ${table}`).get()!.c;
  const provenance = db.query<{ c: number }, [string]>('SELECT count(*) AS c FROM vector_provenance WHERE vec_table=?').get(table)!.c;
  return { vectors, provenance };
}

/** Test owner explicitly asserts that its supplied query vector was produced in this synthetic space. */
export function attributeTestProvider<T extends EmbeddingProvider>(provider: T): T {
  Object.assign(provider, { modelId: EMBEDDING_MODEL_ID, embedQueryAttributed: async (text: string) => ({
    vector: await provider.embedQuery(text), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION,
  }) });
  return provider;
}

/** Attest only caller-named fixture rows (or the physical vectors in its declared table). No phantom/orphan attestation. */
export function attestTestVectors(db: Database, table: VectorTable, rowids?: readonly number[]): void {
  registerVectorSpace(db, TEST_VECTOR_SPACE);
  db.query(`INSERT INTO vector_table_spaces(vec_table,space_id) VALUES (?,?)
    ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id`).run(table, TEST_VECTOR_SPACE.spaceId);
  const source = table === 'vec_state_entries' ? 'state_entries' : table === 'vec_project_files' ? 'project_files' : 'session_message_embeddings';
  const text = table === 'vec_state_entries' ? 's.content' : table === 'vec_project_files' ? 's.chunk_content' : 'f.content';
  const rows = db.query<{ rowid: number; text: string }, SQLQueryBindings[]>(`
    SELECT v.rowid, ${text} AS text FROM ${table} v JOIN ${source} s ON s.id=v.rowid
    ${table === 'vec_session_messages' ? 'JOIN session_content_fts f ON f.rowid=s.id' : ''}
    ${rowids ? 'WHERE v.rowid IN (SELECT value FROM json_each(?))' : ''}
  `).all(...(rowids ? [JSON.stringify(rowids)] : []));
  for (const row of rows) {
    db.query(`UPDATE ${source} SET embedding_status='complete' WHERE id=?`).run(row.rowid);
    db.query(`INSERT INTO vector_provenance
      (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES (?,?,?,?,'scalar',?,'produced') ON CONFLICT(vec_table,vec_rowid) DO UPDATE SET
      space_id=excluded.space_id,execution_binding=excluded.execution_binding,embedding_path=excluded.embedding_path,
      input_sha256=excluded.input_sha256,basis=excluded.basis`).run(table, row.rowid, TEST_VECTOR_SPACE.spaceId,
      TEST_VECTOR_ATTRIBUTION.binding, inputFingerprint(row.text));
  }
}
