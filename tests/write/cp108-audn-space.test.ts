/** CP-stm-108 B2, session 5's surface (ACK ISC 14004): AUDN's duplicate check, the merge-coherence warning and archival's
 * coherence check read the state consumer's active family, at its space's thresholds (8B: duplicate 0.591, coherence
 * 0.552; nomic: today's 0.75 / 0.70 and today's table). The must-fix: in a project switched to the 8B, a new entry's 8B
 * vector used to get no space (the base nomic provider's dimensions) and was compared with nomic's table, so the
 * duplicate check fell back to words only. Fake providers throughout (no GPU). */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { processWritePipeline } from '../../src/write/pipeline.js';
import { mergeEntries } from '../../src/write/tools.js';
import { checkAUDN } from '../../src/write/audn.js';
import { checkFalseCoherence } from '../../src/lifecycle/archival.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import { attestTestVectors, TEST_VECTOR_ATTRIBUTION, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { arrange, fake8b, fakeVector, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const SECTION = 'cp108-audn';
const A = 'alpha bravo charlie delta orchard';
const B = 'echo foxtrot golf hotel quarry';
const NEW = 'india juliet kilo lima meadow';
/** Unit vector at cosine `c` with axis `i` (rest on axis `j`). */
function at(dims: number, i: number, c = 1, j = i + 1): Float32Array {
  const v = new Float32Array(dims); v[i] = c; if (c < 1) v[j] = Math.sqrt(1 - c * c); return v;
}

/** An 8B producer answering from `vectors` by raw text (fake8b otherwise), with the 8B attribution. */
function q8(vectors: Map<string, Float32Array>) {
  const p = fake8b();
  return Object.assign(p, { async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    p.calls.push([...texts]);
    return { vectors: texts.map(t => vectors.get(t) ?? fakeVector(prepareDocumentForSpace(t, 'tq1'))),
      bindings: texts.map(() => QWEN3_8B_ATTRIBUTION.binding), attributions: texts.map(() => QWEN3_8B_ATTRIBUTION) };
  } });
}
/** The tool-layer (nomic) provider: 768-dimension vectors from `vectors`, attributed in the synthetic GPU space. */
function nomic(vectors: Map<string, Float32Array>) {
  const provider = {
    dimensions: 768, modelId: EMBEDDING_MODEL_ID, embeddingMode: 'gpu' as const, documentCalls: 0,
    async embedQuery(t: string) { return vectors.get(t) ?? at(768, 700); },
    async embedDocument(t: string) { return vectors.get(t) ?? at(768, 700); },
    async embedDocumentAttributed(t: string) {
      provider.documentCalls++;
      return { vector: vectors.get(t) ?? at(768, 700), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION };
    },
  };
  return provider as typeof provider & EmbeddingProvider;
}
const counting = <T extends (...a: any[]) => any>(fn: T) => { const r = Object.assign((...a: Parameters<T>) => { r.calls++; return fn(...a); }, { calls: 0 }); return r; };

/** Two sources A and B in one section, nomic vectors (A on axis 0, B on axis 2), returned with their row ids. */
async function project(nomicVectors: [Float32Array, Float32Array] = [at(768, 0), at(768, 2)]) {
  const db = migratedDb(); opened.push(db);
  seedProjectMeta(db, 'cp108-audn');
  const ids: number[] = []; const entryIds: string[] = [];
  for (const content of [A, B]) {
    const out = await processWritePipeline(db, { type: 'observation', section: SECTION, content, skip_audn: true }, null);
    entryIds.push(out.entry_id);
    ids.push(db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(out.entry_id)!.id);
  }
  ids.forEach((id, k) => db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(id, nomicVectors[k]!));
  attestTestVectors(db, 'vec_state_entries', ids);
  return { db, ids, entryIds };
}
/** Switch the state consumer to the 8B (nomic retained) and fill the 8B family with `vectors` by the drain. */
async function switchTo8B(db: Database, vectors: Map<string, Float32Array>) {
  arrange(db, 'state', 'active');
  const producer = q8(vectors);
  await drainSpaceFamilies(db, producer, { owner: 't', resolver: resolverFor(producer) });
  const lead = set8b('state').lead;
  expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(lead)!.n).toBe(2);
}
const write = (db: Database, provider: EmbeddingProvider, resolver?: (base: EmbeddingProvider, spaceId: string) => any) =>
  processWritePipeline(db, { type: 'observation', section: SECTION, content: NEW }, provider, undefined, resolver ? { spaceResolver: resolver } : undefined);
const serving = (provider: EmbeddingProvider) => counting((_base: EmbeddingProvider, spaceId: string) =>
  spaceId === Q.spaceId ? { provider } : { provider: null, reason: 'binding_not_admitted' as const });

// ─── AUDN ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('unswitched: the space resolver is never consulted; nomic at 0.75 exactly as today (0.80 suggests, 0.65 creates)', async () => {
  for (const [cos, action] of [[0.80, 'MERGE_SUGGESTED'], [0.65, 'CREATE']] as const) {
    const { db, entryIds } = await project();
    const resolver = counting(() => { throw new Error('must not be called'); });
    const out = await write(db, nomic(new Map([[NEW, at(768, 2, cos, 3)]])), resolver);
    expect(resolver.calls).toBe(0);
    expect(out.action).toBe(action);
    expect(out.duplicate_check).toBeUndefined(); // the cosine arm ran
    if (action === 'MERGE_SUGGESTED') {
      expect(out.similar_entry!.entry_id).toBe(entryIds[1]!);
      expect(out.similar_entry!.similarity).toBeCloseTo(0.8, 6);
      expect(out.similar_entries![0]!.arm).toBe('cosine');
    }
  }
});

test('MUST-FIX: switched to the 8B, the new entry\'s 8B vector is compared with the 8B family at 0.591 (not words only)', async () => {
  // Positive control 0.65 (above 0.591, below nomic's 0.75) and confusable negative 0.58 (just below 0.591).
  for (const [cos, action] of [[0.65, 'MERGE_SUGGESTED'], [0.58, 'CREATE']] as const) {
    const { db, entryIds } = await project([at(768, 0), at(768, 2)]);
    await switchTo8B(db, new Map([[A, at(1024, 10)], [B, at(1024, 20)]]));
    const producer = q8(new Map([[NEW, at(1024, 20, cos, 21)]]));
    const base = nomic(new Map());
    const resolver = serving(producer);
    const out = await write(db, base, resolver);
    expect(resolver.calls).toBe(1);
    expect(base.documentCalls).toBe(0); // nomic is not embedded for the duplicate check
    expect(out.duplicate_check).toBeUndefined(); // before the fix: { route: 'hash_and_words', ... }
    expect(out.action).toBe(action);
    if (action === 'MERGE_SUGGESTED') {
      expect(out.similar_entry!.entry_id).toBe(entryIds[1]!);
      expect(out.similar_entry!.similarity).toBeCloseTo(cos, 6);
      expect(out.similar_entries![0]!.arm).toBe('cosine');
    }
  }
});

test('the 8B answer differs from nomic\'s on the same corpus (discriminating): retained nomic would point at A', async () => {
  // Nomic: the new text sits on A's axis (cos 0.9); the 8B: on B's (cos 0.7). Switched, AUDN must name B.
  const { db, entryIds } = await project([at(768, 0), at(768, 2)]);
  await switchTo8B(db, new Map([[A, at(1024, 10)], [B, at(1024, 20)]]));
  const out = await write(db, nomic(new Map([[NEW, at(768, 0, 0.9, 1)]])), serving(q8(new Map([[NEW, at(1024, 20, 0.7, 21)]]))));
  expect(out.action).toBe('MERGE_SUGGESTED');
  expect(out.similar_entry!.entry_id).toBe(entryIds[1]!);
  // Control: the same write in an unswitched copy of the corpus names A through nomic.
  const plain = await project([at(768, 0), at(768, 2)]);
  const control = await write(plain.db, nomic(new Map([[NEW, at(768, 0, 0.9, 1)]])));
  expect(control.similar_entry!.entry_id).toBe(plain.entryIds[0]!);
});

test('switched, the 8B not served here: no 8B vector, words only with the note (today\'s outage form); nomic not embedded', async () => {
  const { db } = await project();
  await switchTo8B(db, new Map([[A, at(1024, 10)], [B, at(1024, 20)]]));
  const base = nomic(new Map([[NEW, at(768, 2, 0.9, 3)]]));
  const out = await write(db, base, () => ({ provider: null, reason: 'gpu_recovering' as const }));
  expect(base.documentCalls).toBe(0);
  expect(out.action).toBe('CREATE');
  expect(out.duplicate_check).toEqual({ route: 'hash_and_words', note: 'exact text and shared words only; a reworded duplicate would not be caught' });
});

test('an 8B vector in a home that keeps no 8B family reads words only; a nomic vector still reads vec_state_entries', async () => {
  const { db } = await project();
  const decision = checkAUDN(db, NEW, 'h', at(1024, 0), { type: 'observation', section: SECTION, vectorSpace: Q, mode: 'gpu' });
  expect(decision.duplicate_check?.route).toBe('hash_and_words');
  const nomicDecision = checkAUDN(db, NEW, 'h', at(768, 0, 0.5, 1), { type: 'observation', section: SECTION, vectorSpace: TEST_VECTOR_SPACE, mode: 'gpu' });
  expect(nomicDecision.reason).toBe('Best cosine similarity 0.5000 < 0.75'); // the cosine arm, today's message
});

// ─── Merge coherence (write/tools.ts) and archival's checkFalseCoherence ───────────────────────────────────────────────

test('coherence, unswitched: nomic vectors at 0.70 exactly as today (0.68 warns, 0.72 does not)', async () => {
  for (const [cos, warned] of [[0.68, true], [0.72, false]] as const) {
    const { db, entryIds } = await project([at(768, 0), at(768, 0, cos, 1)]);
    expect((await checkFalseCoherence(db, entryIds)).has_low_coherence).toBe(warned);
    const merged = await mergeEntries(db, { source_entry_ids: entryIds, content: 'merged body' }, null);
    expect(merged.warning?.details ?? null).toBe(warned ? '1 pair(s) below coherence threshold 0.7' : null);
  }
});

test('coherence, switched: the 8B family at 0.552 (0.54 warns, 0.56 does not), whatever the retained nomic pair says', async () => {
  // The retained nomic pair is at 0.60 (would warn under 0.70): the result must follow the 8B pair.
  for (const [cos, warned] of [[0.54, true], [0.56, false]] as const) {
    const { db, entryIds } = await project([at(768, 0), at(768, 0, 0.60, 1)]);
    await switchTo8B(db, new Map([[A, at(1024, 10)], [B, at(1024, 10, cos, 11)]]));
    const check = await checkFalseCoherence(db, entryIds);
    expect(check.has_low_coherence).toBe(warned);
    expect(check.min_similarity).toBeCloseTo(cos, 4);
    const merged = await mergeEntries(db, { source_entry_ids: entryIds, content: 'merged body' }, null);
    expect(merged.warning?.details ?? null).toBe(warned ? '1 pair(s) below coherence threshold 0.552' : null);
  }
});

test('coherence, switched with no 8B vectors yet: no evidence and no warning (nomic is not read in its place)', async () => {
  const { db, entryIds } = await project([at(768, 0), at(768, 0, 0.30, 1)]);
  arrange(db, 'state', 'active'); // active, not yet filled
  expect((await checkFalseCoherence(db, entryIds))).toMatchObject({ has_low_coherence: false, pair_similarities: [] });
  expect((await mergeEntries(db, { source_entry_ids: entryIds, content: 'merged body' }, null)).warning).toBeUndefined();
});
