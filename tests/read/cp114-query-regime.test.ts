/** CP114 query selection: legacy nomic keeps this computer's query identity; only OWL binds an exact requested space. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../../src/types.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { registerVectorSpace, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { readStateVectors, resetStateVectorCache, stateSpaces } from '../../src/embedding/state-vectors.js';
import { prepareStateSearch } from '../../src/read/search-owl-production.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';

const dbs: Database[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); resetStateVectorCache(); for (const db of dbs.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); dbs.push(db); return db; };
const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'this-computer-other-nomic-files', tokenizerArtifactManifest: 'same-tokenizer' };
const SPACE = spaceFromAttribution(ATTR)!;
function legacyHome(db: Database) {
  const space = spaceFromAttribution({ ...ATTR, modelArtifactManifest: 'foreign-home-nomic-files' })!;
  registerVectorSpace(db, space);
  db.query("INSERT INTO vector_table_spaces(vec_table,space_id,declared_at) VALUES ('vec_state_entries',?,datetime('now')) ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id").run(space.spaceId);
  db.query("UPDATE vector_consumers SET active_space=? WHERE consumer='state'").run(space.spaceId);
}
function provider() {
  let calls = 0;
  const unit = () => { const v = new Float32Array(768); v[0] = 1; return v; };
  const p: EmbeddingProvider = { dimensions: 768, embeddingMode: 'gpu', modelId: 'nomic-embed-text-v1.5',
    embedDocument: async () => unit(), embedQuery: async () => { calls++; return unit(); },
    embedQueryAttributed: async () => { calls++; return { vector: unit(), binding: ATTR.binding, attribution: ATTR }; } };
  return { p, calls: () => calls };
}

test('legacy nomic query is not bound to the first home artifact identity; per-home provenance still owns compatibility', async () => {
  const db = fresh(), { p, calls } = provider();
  legacyHome(db);
  const metadata = stateSpaces(db);
  expect(Array.isArray(metadata)).toBe(true);
  expect(Array.isArray(metadata) && metadata.some(s => s.spaceId !== SPACE.spaceId && s.label.startsWith('nomic-'))).toBe(true);
  const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolve);
  const plan = await prepareStateSearch([{ db, projectId: 'home', meaning: true }], p, 'aubergine');
  expect(calls()).toBe(1);
  expect(plan.regime).toBe('b2c-nomic');
  expect(plan.query.space?.spaceId).toBe(SPACE.spaceId);
  expect(plan.query.vector).not.toBeNull();
  expect(plan.owl).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
});

test('a nominal 8B resolver returning a nomic vector cannot run OWL; exact-space refusal then takes legacy nomic', async () => {
  const db = fresh(); legacyHome(db); arrange(db, 'state', 'active');
  expect(readStateVectors(db, Q, []).ok).toBe(true); // fixture must actually reach the 8B query branch
  const { p, calls } = provider();
  const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolve);
  const plan = await prepareStateSearch([{ db, projectId: 'home', meaning: true }], p, 'aubergine');
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve.mock.calls[0]![1]).toBe(Q.spaceId);
  expect(calls()).toBe(2); // rejected wrong-space 8B attempt, then the real legacy query
  expect(plan.regime).toBe('b2c-nomic');
  expect(plan.query.space?.spaceId).toBe(SPACE.spaceId);
  expect(plan.owl).toBeUndefined();
});
