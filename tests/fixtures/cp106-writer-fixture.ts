/** CP-stm-106 writer tests: real manifest/vec0; no model or broker process. */
import { Database } from 'bun:sqlite';
import { loadExtensions } from '../../src/core/database.js';
import { initializeProjectDatabase, getMigrationManifest } from '../../src/core/migrations.js';
import { applyVecSchema, installProvenanceTriggers } from '../../src/core/schema.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../src/constants.js';
import type { EmbeddingProvider, EmbeddingMode, EmbeddingAttribution, QueryEmbeddingMiss, ExecutionBinding } from '../../src/types.js';
import { storeVector, type VectorTable } from '../../src/embedding/vector-space.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb } from './test-helpers.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from './isolation-paths.js';
import { processFile } from '../../src/files/indexer.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceReady, publishFileSourceScan } from '../../src/files/source-state.js';
import { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_CATEGORY_SUFFIXES } from '../../src/constants.js';

/** Bare-CORE legacy fixtures must opt into the trigger contract before promising meaning. */
export function createWriterTestDb() {
  const created = createTestDb();
  installProvenanceTriggers(created.db);
  return created;
}

export const GPU_ATTR: EmbeddingAttribution = {
  binding: 'webgpu/fp16', modelArtifactManifest: '1'.repeat(64), tokenizerArtifactManifest: '2'.repeat(64),
};
export const CPU_ATTR: EmbeddingAttribution = { ...GPU_ATTR, binding: 'cpu/q8' };
/** Existing positive suites opt into synthetic-fixture provenance, not a global mock change. */
export class ProvenanceMockEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;
  readonly embeddingMode = 'gpu' as const;
  private readonly mock = new MockEmbeddingProvider();
  get embedDocumentCalls() { return this.mock.embedDocumentCalls; }
  set embedDocumentCalls(value: string[]) { this.mock.embedDocumentCalls = value; }
  get embedQueryCalls() { return this.mock.embedQueryCalls; }
  set embedQueryCalls(value: string[]) { this.mock.embedQueryCalls = value; }
  get embedDocumentBatchCalls() { return this.mock.embedDocumentBatchCalls; }
  set embedDocumentBatchCalls(value: string[][]) { this.mock.embedDocumentBatchCalls = value; }
  get shouldReturnNull() { return this.mock.shouldReturnNull; }
  set shouldReturnNull(value: boolean) { this.mock.shouldReturnNull = value; }
  registerDocumentEmbedding(text: string, vector: Float32Array) { this.mock.registerDocumentEmbedding(text, vector); }
  registerQueryEmbedding(text: string, vector: Float32Array) { this.mock.registerQueryEmbedding(text, vector); }
  setDelay(ms: number) { this.mock.setDelay(ms); }
  embedDocument(text: string) { return this.mock.embedDocument(text); }
  embedQuery(text: string) { return this.mock.embedQuery(text); }
  embedDocumentBatch(texts: string[]) { return this.mock.embedDocumentBatch(texts); }
  async embedDocumentAttributed(text: string) {
    return { vector: await this.embedDocument(text), binding: 'webgpu/fp16', attribution: GPU_ATTR };
  }
  async embedQueryAttributed(text: string) {
    return { vector: await this.embedQuery(text), binding: 'webgpu/fp16', attribution: GPU_ATTR };
  }
  async embedDocumentBatchAttributed(texts: string[]) {
    const vectors = await this.embedDocumentBatch(texts);
    return { vectors, bindings: vectors.map(() => 'webgpu/fp16'), attributions: vectors.map(() => GPU_ATTR) };
  }
}
export function unit(axis = 0): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIMENSIONS);
  vector[axis] = 1;
  return vector;
}

export class WriterProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;
  embeddingMode: EmbeddingMode = 'gpu';
  attribution: EmbeddingAttribution | null = GPU_ATTR;
  miss?: QueryEmbeddingMiss;
  vector: Float32Array | null = unit();
  vectors?: (text: string, index: number) => Float32Array | null;
  beforeReturn?: (texts: string[]) => void | Promise<void>;
  documentCalls: string[] = [];
  batchCalls: string[][] = [];
  queryCalls: string[] = [];
  async embedDocument(text: string): Promise<Float32Array | null> { return (await this.embedDocumentAttributed(text)).vector; }
  async embedQuery(text: string): Promise<Float32Array | null> { this.queryCalls.push(text); return unit(1); }
  async embedDocumentAttributed(text: string) {
    this.documentCalls.push(text);
    const attribution = this.attribution;
    const vector = this.vectors ? this.vectors(text, 0) : this.vector;
    const miss = this.miss;
    await this.beforeReturn?.([text]);
    return { vector, binding: attribution?.binding ?? null, attribution, ...(miss ? { miss } : {}) };
  }
  async embedDocumentBatch(texts: string[]) { return [...(await this.embedDocumentBatchAttributed(texts)).vectors]; }
  async embedDocumentBatchAttributed(texts: string[]) {
    this.batchCalls.push([...texts]);
    const attribution = this.attribution;
    const vectors = texts.map((text, i) => this.vectors ? this.vectors(text, i) : this.vector);
    await this.beforeReturn?.(texts);
    return { vectors, bindings: vectors.map(() => attribution?.binding ?? null), attributions: vectors.map(() => attribution) };
  }
}

export function writerDb(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF; PRAGMA trusted_schema=OFF');
  if (!loadExtensions(db).vecLoaded) throw new Error('CP106 tests require real sqlite-vec');
  const migrated = initializeProjectDatabase(db).migrationResult;
  if (!migrated.success) throw new Error(migrated.error);
  applyVecSchema(db);
  const applied = db.query<{ version: number; name: string }, []>('SELECT version,name FROM schema_migrations ORDER BY version').all();
  if (JSON.stringify(applied) !== JSON.stringify(getMigrationManifest())) throw new Error('not the whole migration manifest');
  for (const [key, value] of Object.entries({ project_id: 'cp106', project_name: 'cp106',
    project_uuid: 'c1060000-0000-4000-8000-000000000001', entry_sequence: '100', session_counter: '1', backup_change_counter: '0' })) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
  }
  return db;
}

export function seedState(db: Database, content = 'original writer fixture'): { id: number; entryId: string } {
  const n = (db.query<{ n: number }, []>('SELECT coalesce(max(id),0)+1 AS n FROM state_entries').get()!.n);
  const entryId = `cp106:${n}`;
  const id = db.query<{ id: number }, [string, string]>(`INSERT INTO state_entries
    (entry_id,type,section,content,actor_type,embedding_status) VALUES (?,'observation','observations',?,'agent','pending') RETURNING id`)
    .get(entryId, content)!.id;
  return { id, entryId };
}
export function seedFile(db: Database, text = 'file writer fixture'): number {
  const file = db.query<{ id: number }, []>(`INSERT INTO project_file_manifest
    (file_path,file_hash,file_mtime,file_size) VALUES ('writer.txt','synthetic',0,20) RETURNING id`).get()!.id;
  return db.query<{ id: number }, [number, string]>(`INSERT INTO project_files
    (file_id,section_key,section_hash,chunk_index,chunk_content) VALUES (?,'section','synthetic',0,?) RETURNING id`).get(file, text)!.id;
}
/**
 * One pending file chunk of a READY CP-111 source, made by the real producer: the file drain claims only such
 * chunks (`fileSourceState().state === 'ready'`). {@link seedFile}'s SQL-written row is never claimed by it.
 */
export function seedReadyFile(db: Database, text = 'file writer fixture'): number {
  return seedReadyFiles(db, [text])[0]!;
}
/**
 * One pending chunk per text, each its own file of one READY source, in order. Rows written by SQL beside them
 * would not do: CP-111's source guards withhold readiness on any write outside the producer.
 */
export function seedReadyFiles(db: Database, texts: readonly string[]): number[] {
  const dir = createIsolatedTestDir('cp106-ready-file-');
  const scope = new FileScope({ file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS, file_index_code_extensions: [] });
  const producer = attachFileProducer(db, scope, { startup: true });
  const paths = texts.map((text, i) => {
    const path = i === 0 ? 'writer.md' : `writer-${i}.md`;
    writeFileSync(join(dir, path), text);
    const indexed = processFile(db, dir, path, DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, [], null,
      { scope, producer });
    if (indexed.outcome !== 'indexed') throw new Error(`fixture file not indexed: ${indexed.outcome}`);
    return path;
  });
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  if (!publishFileSourceReady(db, producer)) throw new Error('fixture file source not ready');
  return paths.map(path => db.query<{ id: number }, [string]>(`SELECT f.id FROM project_files f
    JOIN project_file_manifest m ON m.id=f.file_id WHERE m.file_path=?`).get(path)!.id);
}
export function seedSession(db: Database, text = 'session writer fixture', message = 0, session = 'ses_cp106'): number {
  const id = db.query<{ id: number }, [string, number, string]>(`INSERT INTO session_message_embeddings
    (session_id,message_index,role,content_hash,content_preview) VALUES (?,?,'user','synthetic',?) RETURNING id`)
    .get(session, message, text.slice(0, 40))!.id;
  db.query(`INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,?,0,?)`)
    .run(id, session, message, text);
  certifyTestSessions(db, [session]);
  return id;
}
export const SOURCES = {
  vec_state_entries: 'state_entries', vec_project_files: 'project_files', vec_session_messages: 'session_message_embeddings',
} as const;
export function status(db: Database, table: VectorTable, id: number): string | null {
  return db.query<{ embedding_status: string }, [number]>(`SELECT embedding_status FROM ${(SOURCES as Readonly<Record<string, string>>)[table]} WHERE id=?`).get(id)?.embedding_status ?? null;
}
export function provenance(db: Database, table: VectorTable, id: number): Record<string, unknown> | null {
  return db.query<Record<string, unknown>, [string, number]>(`SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?`).get(table, id);
}
export function rawVector(db: Database, table: VectorTable, id: number): number[] | null {
  const col = table === 'vec_project_files' ? 'chunk_embedding' : 'content_embedding';
  const row = db.query<{ bytes: Uint8Array }, [number]>(`SELECT ${col} AS bytes FROM ${table} WHERE rowid=?`).get(id);
  return row ? [...new Uint8Array(row.bytes)] : null;
}
export function plant(db: Database, table: VectorTable, id: number, text: string, vector = unit(), mode: EmbeddingMode = 'gpu'): void {
  const result = storeVector(db, { table, rowid: id, sourceText: text, vector, attribution: mode === 'gpu' ? GPU_ATTR : CPU_ATTR,
    path: 'scalar', replace: true, mode });
  if (!result.stored) throw new Error(`fixture store refused: ${result.reason}`);
}

/** Real SQLite abort AFTER vec0 INSERT, at the last provenance write. */
export function refuseProvenance(db: Database, table: VectorTable, rowid?: number): void {
  db.exec(`CREATE TRIGGER cp106_force_failure BEFORE INSERT ON vector_provenance
    WHEN NEW.vec_table='${table}'${rowid === undefined ? '' : ` AND NEW.vec_rowid=${rowid}`}
    BEGIN SELECT RAISE(ABORT,'CP106 forced after vector insert'); END`);
}
