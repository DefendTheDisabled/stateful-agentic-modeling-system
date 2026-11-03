// CP-stm-080 Part B, C13 (audit S-1): combined request filters bind in the shared helper's order
// in both the keyword and the vector arm. Each nearer decoy fails exactly one filter, so a value
// bound to the wrong placeholder admits a decoy or loses the target. Written by the Part B
// post-implementation audit (Associate-Opus), where it killed the "type value bound last" mutant
// that every other filter test let survive.
import { test, expect } from 'bun:test';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTrace } from '../../src/read/search.js';

function unit(c: number): Float32Array {
  const v = new Float32Array(768);
  v[0] = c;
  v[1] = Math.sqrt(1 - c * c);
  return v;
}

test('C13: type + section + tags + confidence_min combined restrict both arms with correct bindings', async () => {
  const { db, vecAvailable } = createTestDb();
  expect(vecAvailable).toBe(true);
  try {
    seedProjectMeta(db, 'combined-filters');
    const add = (id: string, type: string, section: string, tags: string, conf: number, cos: number, content = 'aubergine specimen') => {
      const rowid = Number(db.query<{ id: number }, any[]>(`INSERT INTO state_entries (entry_id, type, title, content, section, tags,
        actor_type, confidence, epistemic_status, injection_priority, storage_strength, retrieval_strength, foundational,
        created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, 'verified', 'SEARCH_AVAILABLE', 1, 1, 0,
        datetime('now'), datetime('now')) RETURNING id`).get(id, type, id, content, section, tags, conf)!.id);
      db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(rowid, unit(cos));
      attestTestVectors(db, 'vec_state_entries', [rowid]);
    };
    // Nearer decoys, each failing exactly one of the four filters.
    add('decoy-type', 'observation', 'target', '["alpha"]', 0.9, 0.99);
    add('decoy-section', 'decision', 'elsewhere', '["alpha"]', 0.9, 0.98);
    add('decoy-tags', 'decision', 'target', '["beta"]', 0.9, 0.97);
    add('decoy-conf', 'decision', 'target', '["alpha"]', 0.4, 0.96);
    add('inside-target', 'decision', 'target', '["alpha"]', 0.9, 0.9);
    // A keyword-only inside match proves the FTS arm binds the same clause.
    add('inside-keyword', 'decision', 'target/sub', '["alpha"]', 0.9, -0.9, 'quasar record');
    add('outside-keyword', 'observation', 'target', '["alpha"]', 0.9, -0.9, 'quasar record');
    const provider = new MockEmbeddingProvider();
    let trace!: SearchTrace;
    for (const query of ['unshared vocabulary', 'quasar']) {
      provider.registerQueryEmbedding(query, unit(1));
      const out = await hybridSearch(
        db,
        { query, max_results: 1, type: 'decision', section: 'target', tags: ['alpha'], confidence_min: 0.5 },
        provider,
        { session_index: 25, current_phase: null, project_id: 'combined-filters' },
        true,
        null,
        undefined,
        undefined,
        { trace: t => { trace = t; } },
      );
      if (query === 'unshared vocabulary') {
        expect(trace.candidates.find(c => c.entry_id === 'inside-target')?.vec_rank).toBe(1);
        expect(trace.candidates.some(c => c.entry_id.startsWith('decoy-'))).toBe(false);
        expect(out.results.map(r => r.entry_id)).toEqual(['inside-target']);
      } else {
        expect(trace.candidates.find(c => c.entry_id === 'inside-keyword')?.fts_rank).toBe(1);
        expect(trace.candidates.some(c => c.entry_id === 'outside-keyword')).toBe(false);
      }
    }
  } finally {
    cleanupDb(db);
  }
});
