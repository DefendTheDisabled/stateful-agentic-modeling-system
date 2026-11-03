/**
 * CP-stm-081 Stage 2: the CC score-combination hook (§4.3).
 * Author: Assistant-Sonnet (ses_ed0ce571effekaCt7I8H6rUfpH) 2026-10-13T08:57-05:00
 *
 * CC replaces rank fusion by S (meaning points), L (keyword points) and a preference product raised to lambda:
 *   S = clip((cos - 0.40) / (0.80 - 0.40), 0, 1) for a meaning-list member, else 0
 *   b = -raw_bm25 for a keyword-list member, else 0;  L = 1 - exp(-b / kappa)
 *   relevance = alpha x S + (1 - alpha) x L;  final = relevance x (type x confidence x status) ^ lambda (CP-stm-090: no damping)
 * with no importance points and the trigger-phrase candidate source. CP-stm-083 runs this same score in every project,
 * using each project's own meaning, keyword and preference inputs, without a cross-project multiplier.
 * Under CC no rank fusion is computed, so the rank-fusion diagnostics (the fts, vector and importance contributions and the phase
 * boost) are null, never 0 or 1; the components CC applied are reported in `cc`.
 *
 * The oracle below re-derives each expected number from the TRACE's own inputs (true cosine, raw_bm25, projected preference
 * factors) with its own arithmetic and the CP's literal factor table, so a wrong wiring fails here even though the production
 * helpers and these expectations share a definition. The pure helpers are pinned with literal numbers in the first group.
 * The contradictory-profile rejection (importance settings beside `cc`) is in cp081-cc-hook-conflict.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import {
  hybridSearch, resolveCcProfile, ccSimilarity, ccKeywordB, ccKeywordL, ccRelevance, ccScoreParts, ccRemoteRelevance,
} from '../../src/read/search.js';
import type { CcInput, CcProfile, SearchTrace, SearchTraceCandidate, SearchTuning } from '../../src/read/search.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
import type { SearchInput, SearchOutput, SearchResult, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

// ─── The oracle: the CP's definitions, written out independently of the production helpers ───────────────────────────────────
const oS = (cos: number | null): number => (cos === null ? 0 : Math.min(1, Math.max(0, (cos - 0.4) / (0.8 - 0.4))));
const oL = (b: number, kappa: number): number => 1 - Math.exp(-b / kappa);
// CP-stm-090 B-N2: no negative-feedback damping factor; the preference is type x confidence x status.
/** The base of the lambda power, from the factors the trace reports for the candidate (projected under asOf). */
const oPref = (c: SearchTraceCandidate): number => c.type_boost * c.confidence_multiplier * c.status_multiplier;
/** The expected CC final score of a candidate, from the trace's own inputs. */
const oFinal = (cc: CcProfile, c: SearchTraceCandidate): number => {
  const s = oS(c.semantic_similarity);
  const l = c.raw_bm25 === null ? 0 : oL(-c.raw_bm25, cc.kappa);
  return (cc.alpha * s + (1 - cc.alpha) * l) * Math.pow(oPref(c), cc.lambda);
};

const GRID: Array<[number, number]> = [[0.3, 0.5], [0.3, 1], [0.5, 0.5], [0.5, 1], [0.7, 0.5], [0.7, 1]];
const KAPPA = 10;
const CC: CcProfile = { alpha: 0.5, lambda: 1, kappa: KAPPA };
const STAGE1_R0: Partial<SearchTuning> = { idLookup: false, kFts: 60, kVector: 40, kImportance: 120, importanceCredit: true, candidateSource: 'importance', typeBoost: true };

// ─── Fixture helpers: ordinary writers; vectors inserted with an exact cosine to the query vector ────────────────────────
const QUERY = 'quillon to be it'; // sanitizes to the single keyword `quillon`; the phrase "to be it" is a stop-word-only trigger
const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000cc01';
const LOCAL_ID = 'cp081-cc-local';
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000cc02';
const REMOTE_ID = 'cp081-cc-remote';
const CONTEXT: { session_index: number; current_phase: string | null; project_id: string; project_uuid: string } =
  { session_index: 25, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID };

const WRITER: SessionContext = {
  session_id: 'ses_cp081_cc_fixture', project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-13T07:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
function seedMeta(db: Database, uuid: string, id: string, seqBase: number): void {
  const rows: Array<[string, string]> = [
    ['project_id', id], ['project_uuid', uuid], ['project_name', id], ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'], ['embedding_dimensions', '768'],
    ['entry_sequence', String(seqBase)], ['session_counter', '25'], ['primary_session_counter', '0'],
    ['migration_status', 'adopted'], ['hook_enabled', 'true'], ['backup_change_counter', '0'], ['backup_count', '0'],
  ];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of rows) stmt.run(key, value);
}
async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', section: 'cc', tags: ['cc'], confidence: 0.9, ...input } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}
const rowidOf = (db: Database, entryId: string): number => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
/** A unit vector whose cosine to the query vector e0 is `cos`. */
const vec = (cos: number): Float32Array => { const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
function addVector(db: Database, entryId: string, cos: number): void {
  db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(rowidOf(db, entryId), vec(cos));
  attestTestVectors(db, 'vec_state_entries', [rowidOf(db, entryId)]);
}
const FILLER = ['amber', 'brook', 'cedar', 'dune', 'ember', 'fjord', 'grove', 'heath', 'inlet', 'juniper', 'knoll', 'lichen'];
/** Twelve tokens, `n` of them the term: equal length, so term frequency alone orders BM25. */
const doc = (term: string, n: number): string => [...Array<string>(n).fill(term), ...FILLER.slice(0, 12 - n)].join(' ');
async function noise(db: Database, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) ids.push(await create(db, { title: `Noise ${i}`, content: `Unrelated harbor note number ${i} about gulls and nets` }));
  return ids;
}
function provider(): MockEmbeddingProvider {
  const p = new MockEmbeddingProvider();
  p.registerQueryEmbedding(QUERY, vec(1));
  return p;
}

interface Run { out: SearchOutput; trace: SearchTrace; byId: Map<string, SearchTraceCandidate>; rows: SearchResult[] }
async function run(db: Database, p: MockEmbeddingProvider | null, tuning: Partial<SearchTuning>, input: Partial<SearchInput> = {}, opts: { vec?: boolean; fed?: Database | null; ctx?: typeof CONTEXT } = {}): Promise<Run> {
  let trace: SearchTrace | undefined;
  const out = await hybridSearch(db, { query: QUERY, max_results: 10, include_scoring: true, ...input } as SearchInput, p, opts.ctx ?? CONTEXT,
    opts.vec ?? true, opts.fed ?? null, undefined, undefined, { ...tuning, trace: t => { trace = t; } });
  if (!trace) throw new Error('the trace hook did not fire');
  return { out, trace, byId: new Map(trace.candidates.map(c => [c.entry_id, c])), rows: out.results };
}
const must = <T>(v: T | undefined | null, what: string): T => { if (v === undefined || v === null) throw new Error(`fixture: ${what}`); return v; };
const errorOf = (fn: () => unknown): string => { try { fn(); return 'no-error'; } catch (e) { return e instanceof Error ? e.message : String(e); } };

// ═════════════════════════════════════════════════════════════
// 1. The pure helpers, pinned with literal numbers
// ═════════════════════════════════════════════════════════════
describe('CC helpers', () => {
  test('S maps the true cosine 0.40 -> 0 and 0.80 -> 1 and clips outside; only a meaning-list member earns it', () => {
    expect(ccSimilarity(true, 0.4)).toBe(0);
    expect(ccSimilarity(true, 0.8)).toBe(1);
    expect(ccSimilarity(true, 0.6)).toBeCloseTo(0.5, 12);
    expect(ccSimilarity(true, 0.5)).toBeCloseTo(0.25, 12);
    expect(ccSimilarity(true, 0.39)).toBe(0);
    expect(ccSimilarity(true, -0.2)).toBe(0);
    expect(ccSimilarity(true, 0.81)).toBe(1);
    expect(ccSimilarity(true, 1)).toBe(1);
    // a candidate off the list earns nothing, whatever value it might carry
    expect(ccSimilarity(false, null)).toBe(0);
    expect(ccSimilarity(false, 0.9)).toBe(0);
    // the confusable: a rule that mapped [0, 1] linearly would give 0.6, not 0.5
    expect(ccSimilarity(true, 0.6)).not.toBeCloseTo(0.6, 3);
  });

  test('a meaning-list member without a usable cosine stops the call instead of earning 0', () => {
    for (const bad of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(errorOf(() => ccSimilarity(true, bad))).toContain('unusable cosine');
    expect(errorOf(() => ccSimilarity(true, 0.6))).toBe('no-error'); // the confusable: a usable cosine
  });

  test('b = -raw_bm25 for a keyword-list member and 0 for any other candidate', () => {
    expect(ccKeywordB(false, null)).toBe(0);
    expect(ccKeywordB(false, -12.5)).toBe(0); // off the list
    expect(ccKeywordB(true, -12.5)).toBe(12.5);
    expect(Object.is(ccKeywordB(true, 0), 0)).toBe(true);
    expect(Object.is(ccKeywordB(true, -0), 0)).toBe(true);
  });

  test('a keyword-list member without a usable raw_bm25 stops the call: a missing value never masquerades as a non-member', () => {
    for (const bad of [null, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(errorOf(() => ccKeywordB(true, bad))).toContain('unusable raw_bm25');
    // the confusable: the same values on a candidate that is NOT on the list are simply not read
    for (const bad of [null, 0.5, Number.NaN]) expect(ccKeywordB(false, bad)).toBe(0);
  });

  test('L = 1 - exp(-b / kappa): 0 at b = 0, 1 - e^-1 at b = kappa, bounded by 1, increasing, scale-free in (b, kappa)', () => {
    expect(ccKeywordL(0, 10)).toBe(0);
    expect(ccKeywordL(10, 10)).toBe(1 - Math.exp(-1));
    expect(ccKeywordL(1e9, 10)).toBe(1);
    const ls = [0, 5, 10, 20, 40].map(b => ccKeywordL(b, 10));
    for (let i = 1; i < ls.length; i += 1) expect(ls[i]!).toBeGreaterThan(ls[i - 1]!);
    expect(ccKeywordL(2 * 7, 2 * 10)).toBeCloseTo(ccKeywordL(7, 10), 14);
    // the confusable: a different kappa gives a different L for the same b
    expect(ccKeywordL(7, 20)).not.toBeCloseTo(ccKeywordL(7, 10), 3);
  });

  test('relevance = alpha x S + (1 - alpha) x L, and with S = 0 it is exactly (1 - alpha) x L', () => {
    expect(ccRelevance(0.3, 1, 0)).toBeCloseTo(0.3, 15);
    expect(ccRelevance(0.7, 0, 1)).toBeCloseTo(0.3, 15);
    expect(ccRelevance(0.5, 0.5, 0.25)).toBe(0.5 * 0.5 + 0.5 * 0.25);
    for (const l of [0.01, 0.2, 0.5, 0.987654321]) for (const alpha of [0.3, 0.5, 0.7]) expect(ccRelevance(alpha, 0, l)).toBe((1 - alpha) * l);
  });

  test('the components of one candidate: final = relevance x preference_product ^ lambda, exact for lambda = 1; membership, not a carried value, decides', () => {
    const both: CcInput = { keywordMember: true, rawBm25: -5, vectorMember: true, cosine: 0.6 };
    const p = ccScoreParts({ alpha: 0.5, lambda: 1, kappa: 10 }, both, 0.8);
    expect(p.similarity_s).toBeCloseTo(0.5, 12);
    expect(p.keyword_b).toBe(5);
    expect(p.keyword_l).toBe(1 - Math.exp(-0.5));
    expect(p.relevance).toBe(0.5 * p.similarity_s + 0.5 * p.keyword_l);
    expect(p.preference_power).toBe(0.8); // Math.pow(x, 1) is x
    expect(p.final).toBe(p.relevance * 0.8);
    const q = ccScoreParts({ alpha: 0.5, lambda: 0.5, kappa: 10 }, both, 0.64);
    expect(q.preference_power).toBe(Math.pow(0.64, 0.5));
    expect(q.final).toBe(q.relevance * Math.pow(0.64, 0.5));
    expect([p.kappa, p.alpha, p.lambda]).toEqual([10, 0.5, 1]);
    // a candidate on neither list earns relevance 0 whatever its preferences
    expect(ccScoreParts(CC, { keywordMember: false, rawBm25: null, vectorMember: false, cosine: null }, 3).final).toBe(0);
    // values without membership earn nothing; a member without a value stops the call
    expect(ccScoreParts(CC, { keywordMember: false, rawBm25: -9, vectorMember: false, cosine: 0.9 }, 1).final).toBe(0);
    expect(errorOf(() => ccScoreParts(CC, { keywordMember: true, rawBm25: null, vectorMember: false, cosine: null }, 1))).toContain('raw_bm25');
    expect(errorOf(() => ccScoreParts(CC, { keywordMember: false, rawBm25: null, vectorMember: true, cosine: null }, 1))).toContain('cosine');
  });

  test('the legacy ccRemoteRelevance diagnostic equals a keyword-only neutral candidate (no production merge caller)', () => {
    for (const [alpha, lambda] of GRID) {
      const cc: CcProfile = { alpha, lambda, kappa: 12.5 };
      for (const raw of [-0.25, -3.5, -17.125]) {
        expect(ccRemoteRelevance(cc, raw)).toBe(ccScoreParts(cc, { keywordMember: true, rawBm25: raw, vectorMember: false, cosine: null }, 1).final);
        expect(ccRemoteRelevance(cc, raw)).toBe((1 - alpha) * oL(-raw, 12.5));
      }
    }
  });
});

// ═════════════════════════════════════════════════════════════
// 2. The profile is validated before any I/O or embedding
// ═════════════════════════════════════════════════════════════
describe('CC profile validation', () => {
  test('every grid point with a positive finite kappa resolves to a plain copy; no profile means no CC', () => {
    for (const [alpha, lambda] of GRID) expect(resolveCcProfile({ cc: { alpha, lambda, kappa: 15.2 } })).toEqual({ alpha, lambda, kappa: 15.2 });
    expect(resolveCcProfile(undefined)).toBeUndefined();
    expect(resolveCcProfile({})).toBeUndefined();
    expect(resolveCcProfile({ kFts: 40, typeBoost: false })).toBeUndefined();
  });

  test('a malformed or off-grid profile throws: kappa, alpha, lambda, shape', () => {
    const bad = (cc: unknown) => errorOf(() => resolveCcProfile({ cc } as Partial<SearchTuning>));
    for (const kappa of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10', null, undefined]) expect(bad({ alpha: 0.5, lambda: 1, kappa })).not.toBe('no-error');
    for (const alpha of [0, 0.4, 0.35, 1, '0.5', null]) expect(bad({ alpha, lambda: 1, kappa: 10 })).not.toBe('no-error');
    for (const lambda of [0, 0.25, 2, '1', null]) expect(bad({ alpha: 0.5, lambda, kappa: 10 })).not.toBe('no-error');
    expect(bad({ alpha: 0.5, lambda: 1 })).not.toBe('no-error'); // kappa missing
    expect(bad({ alpha: 0.5, lambda: 1, kappa: 10, extra: 1 })).not.toBe('no-error'); // unknown key
    for (const shape of [null, 5, 'cc', [0.5, 1, 10]]) expect(bad(shape)).not.toBe('no-error');
    expect(bad({ alpha: 0.5, lambda: 1, kappa: 10 })).toBe('no-error'); // the confusable: the same call shape, valid
  });

  test('a CC-only profile is complete: the importance settings are implied, not required', () => {
    expect(resolveCcProfile({ cc: CC })).toEqual(CC);
    expect(resolveCcProfile({ cc: CC, typeBoost: false })).toEqual(CC);
    // Consistent explicit importance settings (false / 'trigger') are accepted as redundant; whether to reject EVERY explicit importance
    // setting beside `cc` is left to the director (see cp081-cc-hook-conflict.test.ts, which rejects the contradictory ones).
    expect(resolveCcProfile({ cc: CC, importanceCredit: false, candidateSource: 'trigger' })).toEqual(CC);
  });

  test('the profile is validated for a metadata-only call too, which a valid profile leaves unchanged', async () => {
    const { db } = createTestDb(); seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
    await create(db, { title: 'Meta probe', content: 'plain text for a metadata listing' });
    const metadataOnly = { max_results: 5 } as SearchInput; // no query: no ranking at all
    await expect(hybridSearch(db, metadataOnly, null, CONTEXT, true, null, undefined, undefined, { cc: { alpha: 0.4, lambda: 1, kappa: 10 } })).rejects.toThrow(/CC alpha/);
    const plain = await hybridSearch(db, metadataOnly, null, CONTEXT, true, null, undefined, undefined, {});
    const withCc = await hybridSearch(db, metadataOnly, null, CONTEXT, true, null, undefined, undefined, { cc: CC });
    expect(plain.results.length).toBe(1);
    expect(withCc).toEqual(plain);
    db.close();
  });

  test('a malformed profile rejects hybridSearch before the query is embedded, before the trace and before any result', async () => {
    const { db } = createTestDb(); seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
    const p = provider(); let fired = 0;
    for (const cc of [{ alpha: 0.5, lambda: 1, kappa: 0 }, { alpha: 0.4, lambda: 1, kappa: 10 }, { alpha: 0.5, lambda: 2, kappa: 10 }, { alpha: 0.5, lambda: 1, kappa: Number.NaN }]) {
      const delivery = new Map();
      await expect(hybridSearch(db, { query: QUERY } as SearchInput, p, CONTEXT, true, null, undefined, delivery, { cc, trace: () => { fired += 1; } }))
        .rejects.toThrow(/CC /);
      expect(delivery.size).toBe(0);
    }
    expect(p.embedQueryCalls.length).toBe(0);
    expect(fired).toBe(0);
    // the confusable: the same provider and a valid profile embeds exactly once
    await hybridSearch(db, { query: QUERY } as SearchInput, p, CONTEXT, true, null, undefined, undefined, { cc: CC });
    expect(p.embedQueryCalls.length).toBe(1);
    db.close();
  });
});

// ═════════════════════════════════════════════════════════════
// 3. Local scoring through the real pipeline
// ═════════════════════════════════════════════════════════════
interface Main { db: Database; ids: Record<'K1' | 'K2' | 'B1' | 'V1' | 'V2' | 'VLOW' | 'T1', string>; noiseIds: string[]; foundational: string }
let main: Main;

beforeAll(async () => {
  const { db } = createTestDb();
  seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
  const K1 = await create(db, { title: 'Entry K1', content: doc('quillon', 5) });
  const K2 = await create(db, { title: 'Entry K2', content: doc('quillon', 2) });
  const B1 = await create(db, { title: 'Entry B1', content: doc('quillon', 3) });
  const V1 = await create(db, { title: 'Entry V1', content: 'harbor gull nets tide' });
  const V2 = await create(db, { title: 'Entry V2', content: 'lantern ropes quay' });
  const VLOW = await create(db, { title: 'Entry VLOW', content: 'lighthouse beam fog' });
  const T1 = await create(db, { title: 'Entry T1', content: 'tidal chart almanac', triggers: ['to be it'] });
  const foundational = await create(db, { title: 'Always loaded', content: 'standing constraint about nothing here', type: 'constraint', foundational: true, injection_priority: 'ALWAYS_LOADED' });
  const noiseIds = await noise(db, 8);
  addVector(db, B1, 0.6); addVector(db, V1, 0.7); addVector(db, V2, 0.58); addVector(db, VLOW, 0.56);
  main = { db, ids: { K1, K2, B1, V1, V2, VLOW, T1 }, noiseIds, foundational };
});
afterAll(() => { main.db.close(); });

describe('CC scoring of local candidates', () => {
  test('each candidate class takes exactly its own components: keyword-only, meaning-only, both, trigger-only, below the gate', async () => {
    const r = await run(main.db, provider(), { cc: CC });
    const { K1, K2, B1, V1, V2, VLOW, T1 } = main.ids;
    const c = (id: string) => must(r.byId.get(id), `candidate ${id}`);
    for (const id of [K1, K2, B1, V1, V2, T1]) {
      const cand = c(id); const cc = must(cand.cc, `cc of ${id}`);
      expect(cand.admitted).toBe(true);
      expect(cc.kappa).toBe(KAPPA); expect([cc.alpha, cc.lambda]).toEqual([0.5, 1]);
      expect(cc.similarity_s).toBe(oS(cand.semantic_similarity));
      expect(cc.keyword_b).toBe(cand.raw_bm25 === null ? 0 : -cand.raw_bm25);
      expect(cc.keyword_l).toBe(cand.raw_bm25 === null ? 0 : oL(-cand.raw_bm25, KAPPA));
      expect(cc.relevance).toBe(0.5 * cc.similarity_s + 0.5 * cc.keyword_l);
      expect(cc.preference_product).toBe(oPref(cand));
      expect(cc.final).toBe(cc.relevance * cc.preference_power);
      expect(cand.final_score).toBe(cc.final); // the admitted score and order ARE the CC score
      expect(cand.final_score).toBe(oFinal(CC, cand));
    }
    // keyword-only: no meaning points
    for (const id of [K1, K2]) { expect(c(id).semantic_similarity).toBeNull(); expect(c(id).cc!.similarity_s).toBe(0); expect(c(id).cc!.keyword_l).toBeGreaterThan(0); }
    // meaning-only: no keyword points, S from the true cosine
    expect(c(V1).cc!.keyword_b).toBe(0); expect(c(V1).cc!.keyword_l).toBe(0); expect(c(V1).cc!.similarity_s).toBeCloseTo(0.75, 5);
    expect(c(V2).cc!.similarity_s).toBeCloseTo(0.45, 5);
    // both lists
    expect(c(B1).cc!.similarity_s).toBeCloseTo(0.5, 5); expect(c(B1).cc!.keyword_l).toBeGreaterThan(0);
    // trigger-only: admitted by the phrase, zero points, still a candidate with production ties
    expect(c(T1).trigger_match).toBe(true); expect(c(T1).in_keyword_list).toBe(false); expect(c(T1).semantic_similarity).toBeNull();
    expect(c(T1).cc!.relevance).toBe(0); expect(c(T1).final_score).toBe(0);
    // just under the 0.57 gate: not admitted, so CC did not score it (its S would have been 0.4)
    expect(c(VLOW).admitted).toBe(false); expect(c(VLOW).cc).toBeNull(); expect(c(VLOW).final_score).toBeNull();
    expect(r.rows.map(x => x.entry_id)).not.toContain(VLOW);
  });

  test('results are the admitted candidates by CC score, ties by modified_at DESC then entry_id ASC, and the breakdown carries the applied components', async () => {
    const r = await run(main.db, provider(), { cc: CC });
    const admitted = r.trace.candidates.filter(c => c.admitted);
    const expected = [...admitted]
      .sort((a, b) => oFinal(CC, b) - oFinal(CC, a) || (a.modified_at < b.modified_at ? 1 : a.modified_at > b.modified_at ? -1 : 0) || (a.entry_id < b.entry_id ? -1 : 1))
      .map(c => c.entry_id);
    expect(r.rows.map(x => x.entry_id)).toEqual(expected);
    expect(r.out.total_matches).toBe(admitted.length);
    expect(r.rows[r.rows.length - 1]!.entry_id).toBe(main.ids.T1); // the zero-score trigger-only candidate is last
    for (const row of r.rows) {
      const cand = must(r.byId.get(row.entry_id), row.entry_id); const sb = must(row.scoring_breakdown, 'scoring_breakdown');
      expect(row.score).toBe(oFinal(CC, cand));
      expect(sb.final_score).toBe(must(row.score, 'row.score'));
      expect(sb.cc).toEqual(cand.cc!);
      // under CC no rank fusion is computed: its diagnostics are null, not 0
      expect([sb.fts_contribution, sb.vector_contribution, sb.importance_score_contribution]).toEqual([null, null, null]);
      expect(sb.phase_boost).toBeNull();
      expect(sb.keyword_match).toBe(cand.keyword_match); expect(sb.trigger_match).toBe(cand.trigger_match);
      expect(sb.semantic_similarity).toBe(cand.semantic_similarity);
    }
  });

  test('the null matrix: which diagnostics CC leaves null (not computed) and which stay real numbers, in the result breakdown, the trace and the wire form', async () => {
    const r = await run(main.db, provider(), { cc: CC });
    expect(r.rows.length).toBeGreaterThan(3);
    const BREAKDOWN_KEYS = ['cc', 'confidence_multiplier', 'content_gate', 'final_score', 'fts_contribution', 'importance_score_contribution', 'keyword_match',
      'phase_boost', 'project_multiplier', 'semantic_similarity', 'status_multiplier', 'trigger_match', 'type_boost', 'vector_contribution'];
    for (const row of r.rows) {
      const sb = must(row.scoring_breakdown, 'scoring_breakdown');
      expect(Object.keys(sb).sort()).toEqual([...BREAKDOWN_KEYS].sort());
      // NOT computed under CC
      expect([sb.fts_contribution, sb.vector_contribution, sb.importance_score_contribution, sb.phase_boost]).toEqual([null, null, null, null]);
      // computed and applied: real numbers
      for (const key of ['confidence_multiplier', 'status_multiplier', 'type_boost', 'final_score', 'project_multiplier'] as const) expect(typeof sb[key]).toBe('number');
      expect(sb.project_multiplier).toBe(1);
      expect(sb.content_gate).toBeNull(); // the search path has no content gate in either ranker
      expect(sb.cc!.final).toBe(sb.final_score);
      expect(Object.values(sb.cc!).every(v => typeof v === 'number')).toBe(true);
    }
    // the trace: no importance list exists, no phase boost is applied; every candidate carries `cc` (null where CC did not score it)
    for (const cand of r.trace.candidates) {
      expect([cand.importance_rank, cand.importance_score, cand.phase_boost]).toEqual([null, null, null]);
      expect('cc' in cand).toBe(true);
      expect(cand.admitted ? cand.cc !== null : cand.cc === null).toBe(true);
      expect(typeof cand.type_boost).toBe('number'); expect(typeof cand.confidence_multiplier).toBe('number'); expect(typeof cand.status_multiplier).toBe('number');
    }
    // the wire form keeps the explicit nulls (key present, value null)
    const wire = JSON.parse(JSON.stringify(r.out)) as { results: Array<{ scoring_breakdown: Record<string, unknown> }> };
    for (const row of wire.results) {
      for (const key of ['fts_contribution', 'vector_contribution', 'importance_score_contribution', 'phase_boost']) {
        expect(Object.hasOwn(row.scoring_breakdown, key)).toBe(true);
        expect(row.scoring_breakdown[key]).toBeNull();
      }
      expect(typeof row.scoring_breakdown.final_score).toBe('number');
    }
    // the confusable: the default ranker, same fixture and query, reports every one of the four as a number
    const r0 = await run(main.db, provider(), {});
    for (const row of r0.rows) {
      const sb = must(row.scoring_breakdown, 'default breakdown');
      for (const key of ['fts_contribution', 'vector_contribution', 'importance_score_contribution', 'phase_boost'] as const) expect(typeof sb[key]).toBe('number');
      expect('cc' in sb).toBe(false);
    }
    const wire0 = JSON.parse(JSON.stringify(r0.out)) as { results: Array<{ scoring_breakdown: Record<string, unknown> }> };
    for (const row of wire0.results) for (const key of ['fts_contribution', 'vector_contribution', 'importance_score_contribution', 'phase_boost']) expect(typeof row.scoring_breakdown[key]).toBe('number');
  });

  test('every grid point scores the both-lists candidate as the formula says', async () => {
    for (const [alpha, lambda] of GRID) {
      const cc: CcProfile = { alpha, lambda, kappa: KAPPA };
      const r = await run(main.db, provider(), { cc });
      const cand = must(r.byId.get(main.ids.B1), 'B1');
      const s = oS(cand.semantic_similarity); const l = oL(-cand.raw_bm25!, KAPPA);
      expect(cand.cc!.relevance).toBe(alpha * s + (1 - alpha) * l);
      expect(cand.final_score).toBe((alpha * s + (1 - alpha) * l) * Math.pow(oPref(cand), lambda));
      expect([cand.cc!.alpha, cand.cc!.lambda]).toEqual([alpha, lambda]);
    }
  });

  test('kappa sets the scale of L: another kappa moves exactly the keyword points', async () => {
    const a = await run(main.db, provider(), { cc: { ...CC, kappa: 10 } });
    const b = await run(main.db, provider(), { cc: { ...CC, kappa: 40 } });
    for (const id of [main.ids.K1, main.ids.K2, main.ids.B1]) {
      const x = a.byId.get(id)!, y = b.byId.get(id)!;
      expect(y.raw_bm25).toBe(x.raw_bm25);
      expect(y.cc!.keyword_l).toBe(oL(-x.raw_bm25!, 40));
      expect(y.cc!.keyword_l).toBeLessThan(x.cc!.keyword_l);
    }
    expect(b.byId.get(main.ids.V1)!.cc!.final).toBe(a.byId.get(main.ids.V1)!.cc!.final); // no keyword points, no dependence on kappa
  });

  test('meaning points need list MEMBERSHIP, not a stored vector: an entry whose vector is outside the top-M list earns S = 0', async () => {
    const { db } = createTestDb(); seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
    const D = await create(db, { title: 'Entry D', content: doc('quillon', 4) });
    const near = [await create(db, { title: 'Near A', content: 'harbor gull nets tide' }), await create(db, { title: 'Near B', content: 'lantern ropes quay' }), await create(db, { title: 'Near C', content: 'lighthouse beam fog' })];
    await noise(db, 6);
    addVector(db, near[0]!, 0.95); addVector(db, near[1]!, 0.9); addVector(db, near[2]!, 0.85); addVector(db, D, 0.65);
    const r = await run(db, provider(), { cc: CC }, { max_results: 1 }); // overfetch 3: the meaning list holds exactly the three nearer vectors
    const d = must(r.byId.get(D), 'D');
    expect(db.query('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(rowidOf(db, D))).not.toBeNull(); // a stored vector exists
    expect(d.vec_rank).toBeNull(); expect(d.semantic_similarity).toBeNull(); // ... but it is not on the list
    expect(d.cc!.similarity_s).toBe(0);
    expect(d.cc!.relevance).toBe(0.5 * oL(-d.raw_bm25!, KAPPA));
    for (const id of near) expect(must(r.byId.get(id), id).cc!.similarity_s).toBe(1);
    db.close();
  });

  test('a keyword-list member whose raw_bm25 comes back missing or unusable stops a CC call; the default ranker is untouched by the same fault', async () => {
    const { db } = createTestDb(); seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
    await create(db, { title: 'Entry M1', content: doc('quillon', 4) });
    await create(db, { title: 'Entry M2', content: doc('quillon', 2) });
    await noise(db, 6);
    const FTS_STATEMENT = /bm25\(state_entries_fts[\s\S]*MATCH \?/;
    let doctoredReads = 0;
    // Instance-level interposition on the one statement that reads the keyword list: its best row comes back with a doctored raw_bm25.
    const faulty = async (fault: number | null, tuning: Partial<SearchTuning>): Promise<Run> => {
      const target = db as unknown as { query: (sql: string, ...rest: unknown[]) => unknown };
      const original = db.query.bind(db) as unknown as (sql: string, ...rest: unknown[]) => { all: (...a: unknown[]) => Array<Record<string, unknown>> };
      doctoredReads = 0;
      target.query = (sql: string, ...rest: unknown[]) => {
        const statement = original(sql, ...rest);
        if (!FTS_STATEMENT.test(sql) || !/AS rowid/.test(sql)) return statement;
        return new Proxy(statement, {
          get(t, prop) {
            if (prop === 'all') return (...a: unknown[]) => { doctoredReads += 1; return t.all(...a).map((row, i) => (i === 0 ? { ...row, raw_bm25: fault } : row)); };
            const value = Reflect.get(t, prop, t) as unknown;
            return typeof value === 'function' ? (value as (...x: unknown[]) => unknown).bind(t) : value;
          },
        });
      };
      try { return await run(db, null, tuning, {}, { vec: false }); } finally { delete (target as { query?: unknown }).query; }
    };
    for (const fault of [null, Number.NaN, 3]) {
      // the interposition reached the pipeline: the default ranker reads the keyword list with the doctored best row, and carries on
      const ordinary = await faulty(fault, {});
      expect(doctoredReads).toBeGreaterThan(0);
      const first = must(ordinary.trace.candidates.find(c => c.fts_rank === 1), 'the best keyword row');
      expect(first.in_keyword_list).toBe(true);
      expect(Object.is(first.raw_bm25, fault)).toBe(true);
      expect(ordinary.rows.length).toBeGreaterThan(0);
      // the CC call stops: the member is not scored as a non-member (0) and the call does not return a partial page
      await expect(faulty(fault, { cc: CC })).rejects.toThrow(/keyword-list member with unusable raw_bm25/);
      expect(doctoredReads).toBeGreaterThan(0);
    }
    // the confusable: with the interposition removed, the same CC call succeeds on the same database
    expect((await run(db, null, { cc: CC }, {}, { vec: false })).rows.length).toBeGreaterThan(0);
    db.close();
  });

  test('meaning search down: S = 0 for every candidate, the keyword points are unchanged, and a vector-only candidate is not admitted', async () => {
    const up = await run(main.db, provider(), { cc: CC });
    for (const mode of ['null-embedding', 'vec-unavailable', 'no-provider'] as const) {
      const p = provider();
      if (mode === 'null-embedding') p.shouldReturnNull = true;
      const down = await run(main.db, mode === 'no-provider' ? null : p, { cc: CC }, {}, { vec: mode !== 'vec-unavailable' });
      expect(down.trace.semantic_arm_operational).toBe(false);
      for (const c of down.trace.candidates) { expect(c.semantic_similarity).toBeNull(); if (c.cc) expect(c.cc.similarity_s).toBe(0); }
      for (const id of [main.ids.K1, main.ids.K2, main.ids.B1]) {
        const d = must(down.byId.get(id), id).cc!, u = must(up.byId.get(id), id).cc!;
        expect(d.keyword_l).toBe(u.keyword_l);
        expect(d.relevance).toBe(0.5 * d.keyword_l);
      }
      expect(down.rows.map(x => x.entry_id)).not.toContain(main.ids.V1); // no cosine, no keyword, no phrase: nothing admits it
      if (mode === 'vec-unavailable') expect(p.embedQueryCalls.length).toBe(0);
    }
    expect(up.trace.semantic_arm_operational).toBe(true);
  });

  test('CC has no importance points and the trigger-phrase source: importance-only entries are not candidates, unlike the default', async () => {
    const cc = await run(main.db, provider(), { cc: CC });
    const r0 = await run(main.db, provider(), STAGE1_R0);
    for (const id of [...main.noiseIds, main.foundational]) { expect(r0.byId.has(id)).toBe(true); expect(cc.byId.has(id)).toBe(false); }
    for (const c of cc.trace.candidates) { expect(c.importance_rank).toBeNull(); expect(c.importance_score).toBeNull(); expect(c.source).not.toContain('importance'); expect(c.phase_boost).toBeNull(); }
    expect(cc.rows.every(x => x.scoring_breakdown!.importance_score_contribution === null)).toBe(true);
  });

  test('b is the bm25 value the production keyword query selects: re-queried independently with the stored weights, not read from the trace', async () => {
    const r = await run(main.db, provider(), { cc: CC });
    const independent = main.db.query<{ entry_id: string; raw: number }, []>(
      `SELECT se.entry_id AS entry_id, bm25(state_entries_fts, 5.0, 1.0, 2.0, 3.0, 4.0) AS raw
         FROM state_entries_fts fts JOIN state_entries se ON se.id = fts.rowid
        WHERE state_entries_fts MATCH 'quillon' AND se.invalid_at IS NULL`).all();
    expect(independent.length).toBe(3);
    for (const row of independent) {
      const cc = must(r.byId.get(row.entry_id), row.entry_id).cc!;
      expect(row.raw).toBeLessThan(0);
      expect(cc.keyword_b).toBe(-row.raw);
      expect(cc.keyword_l).toBe(1 - Math.exp(row.raw / KAPPA));
    }
    // the confusable: the normalized form another wiring might use is a different number
    const k1 = must(independent.find(x => x.entry_id === main.ids.K1), 'K1 raw');
    expect(r.byId.get(main.ids.K1)!.cc!.keyword_b).not.toBeCloseTo(Math.tanh(-k1.raw), 3);
  });

  test('the current phase is inert under CC: a phase matching every entry changes nothing and no phase boost is reported, while the default ranker does apply it', async () => {
    const phased = { ...CONTEXT, current_phase: 'cc' }; // every fixture entry sits in section 'cc' and carries the tag 'cc'
    const plain = await run(main.db, provider(), { cc: CC });
    const withPhase = await run(main.db, provider(), { cc: CC }, {}, { ctx: phased });
    expect(withPhase.rows.map(x => [x.entry_id, x.score])).toEqual(plain.rows.map(x => [x.entry_id, x.score]));
    for (const c of withPhase.trace.candidates) expect(c.phase_boost).toBeNull();
    for (const row of withPhase.rows) expect(row.scoring_breakdown!.phase_boost).toBeNull();
    // the confusable: the same context under the default ranker boosts the same entries
    const r0 = await run(main.db, provider(), STAGE1_R0, {}, { ctx: phased });
    expect(r0.trace.candidates.some(c => c.phase_boost === 1.3)).toBe(true);
  });

  test('the CC profile alone selects CC; consistent explicit importance settings change nothing', async () => {
    const alone = await run(main.db, provider(), { cc: CC });
    const explicit = await run(main.db, provider(), { cc: CC, importanceCredit: false, candidateSource: 'trigger' });
    expect(explicit.rows.map(x => [x.entry_id, x.score])).toEqual(alone.rows.map(x => [x.entry_id, x.score]));
    expect(alone.trace.candidates.every(c => c.cc !== undefined)).toBe(true);
  });

  test('a whole-query entry address under a CC profile still returns the addressed entry alone: C2 runs before any scoring or embedding', async () => {
    const seq = must(main.ids.K1.split(':').pop(), 'sequence of K1');
    const address = `${LOCAL_ID}:${seq}`;
    const p = provider();
    const addressed = await run(main.db, p, { cc: CC }, { query: address });
    expect(addressed.rows.length).toBe(1);
    expect(addressed.rows[0]!.entry_id).toBe(main.ids.K1);
    expect(addressed.rows[0]!.score).toBe(1);
    expect('scoring_breakdown' in addressed.rows[0]!).toBe(false);
    expect(addressed.out.total_matches).toBe(1);
    expect(addressed.trace.candidates).toEqual([]);
    expect(p.embedQueryCalls.length).toBe(0);
    // the confusable: with recognition off the same text is an ordinary CC search, which embeds the query and never returns the address form
    const q = provider();
    const ordinary = await run(main.db, q, { cc: CC, idLookup: false }, { query: address });
    expect(q.embedQueryCalls).toEqual([address]);
    expect(ordinary.rows.some(row => row.entry_id === main.ids.K1 && row.score === 1)).toBe(false);
  });

  test('one embed per search, however the call is shaped', async () => {
    const p = provider();
    await run(main.db, p, { cc: CC });
    expect(p.embedQueryCalls).toEqual([QUERY]);
    await run(main.db, p, { cc: CC, asOf: '2100-01-01' });
    expect(p.embedQueryCalls.length).toBe(2);
  });
});

// ═════════════════════════════════════════════════════════════
// 4. Preferences: type setting, confidence, status, raised to lambda (no damping, CP-stm-090); projection under asOf
// ═════════════════════════════════════════════════════════════
describe('CC preferences', () => {
  let db: Database; let ids: Record<'P0' | 'PT' | 'PC' | 'PS' | 'PN', string>;
  beforeAll(async () => {
    db = createTestDb().db; seedMeta(db, LOCAL_UUID, LOCAL_ID, 100);
    // identical content and title: identical BM25, so the relevance is the same and only the preferences differ
    const make = (extra: Partial<WriteInput>) => create(db, { title: 'Preference probe', content: doc('quillon', 4), ...extra });
    const P0 = await make({ type: 'observation', confidence: 0.9 });
    const PT = await make({ type: 'decision', confidence: 0.9 });
    const PC = await make({ type: 'observation', confidence: 0.5 });
    const PS = await make({ type: 'observation', confidence: 0.9, epistemic_status: 'hypothesis' });
    const PN = await make({ type: 'observation', confidence: 0.9 });
    db.query('UPDATE state_entries SET negative_feedback_count = 4 WHERE entry_id = ?').run(PN);
    await noise(db, 6);
    ids = { P0, PT, PC, PS, PN };
  });
  afterAll(() => { db.close(); });

  for (const lambda of [0.5, 1]) {
    test(`final = relevance x (type x confidence x status) ^ ${lambda}; a stored negative count changes nothing (CP-stm-090)`, async () => {
      const cc: CcProfile = { alpha: 0.5, lambda, kappa: KAPPA };
      const r = await run(db, null, { cc }, {}, { vec: false });
      const keys = Object.keys(ids) as Array<keyof typeof ids>;
      const cand = (k: keyof typeof ids) => must(r.byId.get(ids[k]), k);
      const base = cand('P0');
      for (const k of keys) { expect(cand(k).raw_bm25).toBe(base.raw_bm25); expect(cand(k).cc!.relevance).toBe(base.cc!.relevance); } // equal documents
      const confidence = (c: number) => 0.95 * c + 0.025;
      const product: Record<keyof typeof ids, number> = {
        P0: 1.0 * confidence(0.9) * 1.0,
        PT: 1.15 * confidence(0.9) * 1.0, // decision type boost
        PC: 1.0 * confidence(0.5) * 1.0,
        PS: 1.0 * confidence(0.9) * 0.75, // hypothesis
        PN: 1.0 * confidence(0.9) * 1.0, // a stored count of 4 no longer damps (CP-stm-090 B-N2): equals P0
      };
      for (const k of keys) {
        expect(cand(k).cc!.preference_product).toBeCloseTo(product[k], 12);
        expect(cand(k).cc!.preference_power).toBeCloseTo(Math.pow(product[k], lambda), 12);
        expect(cand(k).final_score).toBe(oFinal(cc, cand(k)));
      }
      // lambda softens the preferences: the spread between the best and the worst is the spread of the products raised to lambda
      expect(cand('PT').final_score! / cand('PN').final_score!).toBeCloseTo(Math.pow(product.PT / product.PN, lambda), 10);
    });
  }

  test('the stage-1 type setting is respected: with typeBoost false the type factor is 1 and a decision no longer outranks an observation', async () => {
    const on = await run(db, null, { cc: CC, typeBoost: true }, {}, { vec: false });
    const off = await run(db, null, { cc: CC, typeBoost: false }, {}, { vec: false });
    expect(on.byId.get(ids.PT)!.cc!.preference_product).toBeCloseTo(1.15 * on.byId.get(ids.P0)!.cc!.preference_product, 12);
    expect(off.byId.get(ids.PT)!.cc!.preference_product).toBe(off.byId.get(ids.P0)!.cc!.preference_product);
    expect(off.byId.get(ids.PT)!.type_boost).toBe(1);
  });

  test('preferences are the call-time ones under asOf: the projected status and confidence, not the stored ones', async () => {
    const { db: d2 } = createTestDb(); seedMeta(d2, LOCAL_UUID, LOCAL_ID, 100);
    const old = `${LOCAL_UUID}:1`;
    d2.query(`INSERT INTO state_entries
      (entry_id, type, content, actor_type, confidence, epistemic_status, injection_priority, created_at, modified_at, title, section, tags)
      VALUES (?, 'observation', ?, 'agent', 0.9, 'hypothesis', 'SEARCH_AVAILABLE', '1999-01-01 00:00:00', '1999-01-01 00:00:00', 'Old', 'cc', '["cc"]')`).run(old, doc('quillon', 4));
    await supersedeEntry(d2, { entry_id: old, new_content: 'other words', title: 'New', reason: 'cp081 cc fixture' } as SupersedeInput, null, WRITER);
    const stored = d2.query<{ epistemic_status: string; confidence: number }, [string]>('SELECT epistemic_status, confidence FROM state_entries WHERE entry_id = ?').get(old)!;
    expect(stored.epistemic_status).toBe('superseded'); // today the stored row is superseded ...
    const r = await run(d2, null, { cc: CC, asOf: '2000-01-01' }, {}, { vec: false });
    const cand = must(r.byId.get(old), 'the old entry at asOf');
    expect(cand.epistemic_status).toBe('hypothesis'); // ... but at the call time it was a hypothesis
    expect(cand.status_multiplier).toBe(0.75);
    expect(cand.confidence_multiplier).toBeCloseTo(0.95 * 0.9 + 0.025, 12);
    expect(cand.cc!.preference_product).toBe(oPref(cand));
    // the confusable: the stored values would give a far smaller product, and CC did not use them
    const storedProduct = (0.95 * stored.confidence + 0.025) * 0.10;
    expect(cand.cc!.preference_product).toBeCloseTo((0.95 * 0.9 + 0.025) * 0.75, 12);
    expect(cand.cc!.preference_product).not.toBeCloseTo(storedProduct, 2);
    expect(cand.final_score).toBe(oFinal(CC, cand));
    d2.close();
  });
});

// ═════════════════════════════════════════════════════════════
// 5. Remote rows
// ═════════════════════════════════════════════════════════════
describe('CC across projects', () => {
  const dirs: string[] = [];
  let local: Database; let remote: Database; let fed: Database;
  beforeAll(async () => {
    const remoteDir = createIsolatedTestDir('cp081-cc-remote-'); const fedDir = createIsolatedTestDir('cp081-cc-fed-');
    dirs.push(remoteDir, fedDir);
    local = createTestDb().db; seedMeta(local, LOCAL_UUID, LOCAL_ID, 100);
    mkdirSync(join(remoteDir, '.state'), { recursive: true });
    remote = new Database(join(remoteDir, '.state', 'sams.db'), { create: true });
    remote.exec('PRAGMA journal_mode = WAL'); applySchema(remote); seedMeta(remote, REMOTE_UUID, REMOTE_ID, 0);
    // The same documents in both projects; the twins differ only in preferences. The remote project also holds twelve more documents
    // that contain the term, so the same document has a DIFFERENT raw BM25 there (inverse document frequency, average length).
    for (const db of [local, remote]) {
      for (let n = 6; n >= 1; n -= 1) await create(db, { title: `Series ${n}`, content: doc('quillon', n) });
      await create(db, { title: 'Twin high', content: doc('quillon', 3), confidence: 0.95 });
      await create(db, { title: 'Twin low', content: doc('quillon', 3), confidence: 0.2, epistemic_status: 'hypothesis' });
      await noise(db, 8);
    }
    for (let i = 0; i < 12; i += 1) await create(remote, { title: `Ballast ${i}`, content: doc('quillon', 1) });
    fed = openFederation(fedDir); registerProject(fed, REMOTE_UUID, remoteDir, REMOTE_ID);
  });
  afterAll(() => {
    for (const d of [local, remote, fed]) { try { d.close(); } catch { /* already closed */ } }
    Bun.gc(true); Bun.sleepSync(50);
    for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ } }
  });
  const fanOut = (tuning: Partial<SearchTuning>, input: Partial<SearchInput> = {}) => run(local, null, tuning, { cross_project: true, max_results: 40, ...input }, { vec: false, fed });

  type OwnRaw = { raw: number; title: string; type: string; confidence: number; epistemic_status: string; negative_feedback_count: number };
  const rawOf = (db: Database): Map<string, OwnRaw> => new Map(db.query<OwnRaw & { entry_id: string }, []>(
    `SELECT se.entry_id AS entry_id, se.title AS title, se.type, se.confidence, se.epistemic_status, se.negative_feedback_count,
            bm25(state_entries_fts, 5.0, 1.0, 2.0, 3.0, 4.0) AS raw
       FROM state_entries_fts fts JOIN state_entries se ON se.id = fts.rowid
       WHERE state_entries_fts MATCH 'quillon' AND se.invalid_at IS NULL`).all().map(x => [x.entry_id, x]));
  const ownPreference = (row: OwnRaw): number => {
    // Independent stored-row oracle, not the production score or the returned breakdown.
    expect(row.type).toBe('observation'); // type boost 1.0 in this fixture
    expect(['asserted','hypothesis']).toContain(row.epistemic_status);
    return (0.95 * row.confidence + 0.025) * (row.epistemic_status === 'hypothesis' ? 0.75 : 1);
  };

  test('CP-stm-083: remote CC uses OWN raw BM25 and preferences, without a cross-project multiplier', async () => {
    const remoteRaw = rawOf(remote), localRaw = rawOf(local);
    expect(remoteRaw.size).toBe(20); expect(localRaw.size).toBe(8);
    const localByTitle = new Map([...localRaw.entries()].map(([id, v]) => [v.title, v.raw]));
    for (const [alpha, lambda] of [[0.3, 1], [0.5, 0.5], [0.7, 1]] as const) {
      const r = await fanOut({ cc: { alpha, lambda, kappa: KAPPA } });
      const remoteRows = r.rows.filter(x => x.project_id === REMOTE_UUID);
      expect(remoteRows.length).toBe(20);
      for (const row of remoteRows) {
        const own = must(remoteRaw.get(row.entry_id), `remote raw of ${row.entry_id}`);
        const preferencePower = Math.pow(ownPreference(own),lambda);
        const expected = ((1 - alpha) * (1 - Math.exp(own.raw / KAPPA))) * preferencePower;
        expect(row.score).toBe(expected);
        expect(row.score!).toBeGreaterThan(0);
        // the confusable: the same title scored with the LOCAL project's raw BM25 is a different number (the statistics differ)
        const localOwn = localByTitle.get(own.title);
        if (localOwn !== undefined) {
          expect(localOwn).not.toBe(own.raw);
          expect(row.score).not.toBe(((1 - alpha) * (1 - Math.exp(localOwn / KAPPA))) * preferencePower);
        }
      }
      // Home uses the same definition with its own statistics and preferences.
      const localRows = r.rows.filter(x => x.project_id === LOCAL_ID);
      expect(localRows.length).toBe(8);
      for (const row of localRows) {
        const cand = must(r.byId.get(row.entry_id), row.entry_id);
        expect(cand.cc!.similarity_s).toBe(0); // keyword-only locally, like every remote row
        expect(cand.cc!.relevance).toBe((1 - alpha) * (1 - Math.exp(must(localRaw.get(row.entry_id), row.entry_id).raw / KAPPA)));
        expect(row.score).toBe(oFinal({ alpha, lambda, kappa: KAPPA }, cand)); // the local row keeps its own preferences
      }
    }
  });

  test('remote CC ignores RRF kFts but keeps the remote row\'s OWN preferences', async () => {
    const scores = (x: Run) => x.rows.filter(r => r.project_id === REMOTE_UUID).map(r => [r.entry_id, r.score]);
    const cc10 = await fanOut({ cc: CC, kFts: 10 }), cc60 = await fanOut({ cc: CC, kFts: 60 });
    expect(scores(cc10)).toEqual(scores(cc60));
    const rrf10 = await fanOut({ kFts: 10 }), rrf60 = await fanOut({ kFts: 60 });
    expect(scores(rrf10)).not.toEqual(scores(rrf60)); // the confusable: without CC the same fan-out does depend on kFts
    const twins = cc60.rows.filter(r => r.project_id === REMOTE_UUID && r.title!.startsWith('Twin'));
    expect(twins.length).toBe(2);
    expect(twins[0]!.score).not.toBe(twins[1]!.score); // confidence 0.95 asserted vs 0.2 hypothesis applies in both projects
    const localTwins = cc60.rows.filter(r => r.project_id === LOCAL_ID && r.title!.startsWith('Twin'));
    expect(localTwins[0]!.score).not.toBe(localTwins[1]!.score); // the local twins DO differ by their preferences
  });

  test('the merged order is own score then scope position, and total_matches sums own counts', async () => {
    const r = await fanOut({ cc: CC });
    for (let i = 1; i < r.rows.length; i += 1) {
      const a = r.rows[i - 1]!, b = r.rows[i]!;
      const position = (id: string): number => id === LOCAL_ID ? 0 : 1;
      expect(a.score! > b.score! || (a.score === b.score && position(a.project_id) <= position(b.project_id))).toBe(true);
    }
    const nLocal = r.rows.filter(x => x.project_id === LOCAL_ID).length, nRemote = r.rows.filter(x => x.project_id === REMOTE_UUID).length;
    expect([nLocal, nRemote]).toEqual([8, 20]);
    expect(r.out.total_matches).toBe(nLocal + nRemote);
  });

  test('one embed for a fan-out call with replay', async () => {
    const p = provider();
    await run(local, p, { cc: CC, asOf: '2100-01-01' }, { cross_project: true }, { fed });
    expect(p.embedQueryCalls.length).toBe(1);
  });
});

// ═════════════════════════════════════════════════════════════
// 6. Without a CC profile nothing changes in shape; nothing is exposed
// ═════════════════════════════════════════════════════════════
describe('no CC profile', () => {
  test('default and Stage-1 calls carry no cc anywhere: breakdown and trace shapes are unchanged, rank-fusion contributions remain numbers', async () => {
    for (const tuning of [{}, STAGE1_R0]) {
      const r = await run(main.db, provider(), tuning);
      for (const c of r.trace.candidates) { expect('cc' in c).toBe(false); expect(typeof c.phase_boost).toBe('number'); }
      for (const row of r.rows) {
        const sb = row.scoring_breakdown!;
        expect('cc' in sb).toBe(false);
        for (const key of ['fts_contribution', 'vector_contribution', 'importance_score_contribution', 'phase_boost'] as const) expect(typeof sb[key]).toBe('number');
      }
      const k1 = must(r.rows.find(x => x.entry_id === main.ids.K1), 'K1 in the default results');
      const cand = must(r.byId.get(main.ids.K1), 'K1 candidate');
      expect(k1.scoring_breakdown!.fts_contribution).toBe(1 / (60 + cand.fts_rank!)); // still the rank-fusion contribution
      expect(k1.scoring_breakdown!.fts_contribution).toBeGreaterThan(0);
    }
  });

  test('the hook is not a tool, bridge, config or schema input: no CC name appears on those surfaces', () => {
    const src = resolve(import.meta.dir, '../../src');
    const text = (p: string) => readFileSync(resolve(src, p), 'utf8').replace(/\r\n/g, '\n');
    const input = text('types.ts').match(/export interface SearchInput \{[\s\S]*?\n\}/)![0];
    const native = text('plugin/tools.ts').split('  tools.sams_search = {')[1]!.split('    execute:')[0]!;
    const bridge = text('plugin/mcp-bridge.ts').split("      name: 'sams_search',")[1]!.split('      handler:')[0]!;
    for (const surface of [input, native, bridge, text('plugin/config.ts')]) {
      for (const token of ['kappa', 'CcProfile', 'CcScoringBreakdown', 'resolveCcProfile']) expect(surface.includes(token)).toBe(false);
    }
  });
});
