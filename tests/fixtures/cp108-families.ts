/** CP-stm-108 stream B fixtures: migrated databases with sqlite-vec, the compiled 8B family sets, and a fake 8B
 * provider honouring providerForSpace's contract (1,024-dimension unit vectors with the 8B attribution). */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { expect } from 'bun:test';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { createSpaceFamilySet, spaceFamilySet, type SpaceFamilySet, type VectorConsumer } from '../../src/embedding/space-families.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import type { SpaceProviderResolver } from '../../src/lifecycle/space-migration.js';

export const Q = QWEN3_8B_SPACE;
export const QWEN_MODEL_ID = 'Qwen/Qwen3-Embedding-8B-GGUF';

export function migratedDb(path = ':memory:'): Database {
  const db = new Database(path, { create: true });
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  expect(loadExtensions(db).vecLoaded).toBe(true);
  applyVecSchema(db);
  return db;
}

export function set8b(consumer: VectorConsumer): SpaceFamilySet { return spaceFamilySet(consumer, Q.spaceId)!; }

/** Create the 8B set for `consumer` and give it `role` in vector_consumers (test arrangement, not the switch). */
export function arrange(db: Database, consumer: VectorConsumer, role: 'active' | 'target' | 'retained' | 'parked'): SpaceFamilySet {
  const set = set8b(consumer);
  db.transaction(() => {
    createSpaceFamilySet(db, set);
    if (role === 'active') db.query(`UPDATE vector_consumers SET retained_table=active_table, retained_space=active_space,
      retained_at=datetime('now'), active_table=?, active_space=?, active_since=datetime('now'), generation=generation+1
      WHERE consumer=?`).run(set.lead, Q.spaceId, consumer);
    else if (role === 'retained') db.query(`UPDATE vector_consumers SET retained_table=?, retained_space=?, retained_at=datetime('now'),
      generation=generation+1 WHERE consumer=?`).run(set.lead, Q.spaceId, consumer);
    else db.query(`UPDATE vector_consumers SET target_table=?, target_space=?, parked_at=?, generation=generation+1 WHERE consumer=?`)
      .run(set.lead, Q.spaceId, role === 'parked' ? new Date().toISOString() : null, consumer);
  })();
  return set;
}

export function addEntry(db: Database, content: string, type = 'observation'): number {
  return Number(db.query("INSERT INTO state_entries(entry_id,type,content,actor_type) VALUES(?,?,?,'agent')")
    .run(`fixture:${crypto.randomUUID()}`, type, content).lastInsertRowid);
}

/** A deterministic unit vector for a prepared text (dims 1,024). */
export function fakeVector(prepared: string, dims = 1024): Float32Array {
  const out = new Float32Array(dims);
  let seed = createHash('sha256').update(prepared, 'utf8').digest();
  let at = 0, norm = 0;
  while (at < dims) {
    for (let i = 0; i + 4 <= seed.length && at < dims; i += 4) { const v = seed.readInt32LE(i) / 2 ** 31; out[at++] = v; norm += v * v; }
    seed = createHash('sha256').update(seed).digest();
  }
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < dims; i++) out[i]! *= scale;
  return out;
}

export interface FakeProvider extends EmbeddingProvider {
  calls: string[][];
  /** Return null for every item, classified, while set. */
  failAll: null | 'service' | 'model';
  /** Items whose raw text satisfies this fail (as the model failing that one input). */
  failText: (text: string) => boolean;
}
export function fake8b(): FakeProvider {
  const provider: FakeProvider = {
    calls: [], failAll: null, failText: () => false,
    embeddingMode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID,
    async embedDocument(text) { return fakeVector(prepareDocumentForSpace(text, 'tq1')); },
    async embedQuery(text) { return fakeVector(prepareDocumentForSpace(text, 'tq1')); },
    async embedDocumentAttributed(text: string) {
      const batch = await provider.embedDocumentBatchAttributed!([text]);
      return { vector: batch.vectors[0] ?? null, binding: batch.bindings[0] ?? null, attribution: batch.attributions?.[0] ?? null };
    },
    async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
      provider.calls.push([...texts]);
      if (provider.failAll) return { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: provider.failAll };
      if (texts.some(t => provider.failText(t))) {
        // One bad input fails its whole call (as a model failure), so the drain's item-by-item retry isolates it.
        return texts.length === 1 ? { vectors: [null], bindings: [null], failureClass: 'model' }
          : { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'model' };
      }
      return { vectors: texts.map(t => fakeVector(prepareDocumentForSpace(t, 'tq1'))),
        bindings: texts.map(() => QWEN3_8B_ATTRIBUTION.binding), attributions: texts.map(() => QWEN3_8B_ATTRIBUTION) };
    },
  };
  return provider;
}
export function resolverFor(provider: EmbeddingProvider | null): SpaceProviderResolver {
  return spaceId => spaceId === Q.spaceId && provider ? { provider } : { provider: null, reason: 'binding_not_admitted' };
}
export const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
/** Content over 2,048 UTF-16 units with paragraph boundaries. */
export function longText(seed: string, units = 5000): string {
  let out = '';
  for (let i = 0; out.length < units; i++) out += `${seed} paragraph ${i}: ${'word '.repeat(40)}\n\n`;
  return out;
}
