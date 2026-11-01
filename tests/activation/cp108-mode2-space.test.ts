/** CP-stm-108, owner decision option (b) (Partner-Opus, CP-108 owner): Mode 2 reads nomic only, from the state consumer's
 * active or retained legacy family, until finalisation. After nomic's purge it runs as it does without embeddings
 * (trigger, keyword and subject; no novelty gate) and embeds no nomic question. Before the purge it is unchanged.
 * Fake providers throughout (no GPU).
 *
 * Geometry (nomic, 768 dimensions): the question and I (in context) are axis 1. Meaning-only entries: M at 35 degrees
 * (cosine 0.819, passes the novelty gate) and N at 20 degrees (0.940, suppressed by it). Word entries (keyword and
 * trigger): K on axis 0, and K2 at 15 degrees from I (0.966), which the novelty gate suppresses while nomic is kept. An
 * entry found by keywords is excluded from the semantic query, so in hybrid mode K and K2 carry no cosine; the gate's
 * effect on word entries is therefore shown in trigger mode, where it runs today whenever a provider is present. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { checkActivation, collectSemanticCandidates } from '../../src/activation/engine.js';
import { samsDebug } from '../../src/core/debug.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { reconcileVectorConsumers, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import type { EmbeddingProvider, SessionContext, Turn } from '../../src/types.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { attestTestVectors, attributeTestProvider, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
import { arrange, fake8b, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const SESSION = 'cp108-mode2';
const MESSAGE = 'please review the deposition schedule today';
const axis = (i: number) => { const v = new Float32Array(768); v[i] = 1; return v; };
/** Unit vector `degrees` from axis 1 towards axis `towards`. */
const from1 = (degrees: number, towards: number) => {
  const v = new Float32Array(768); v[1] = Math.cos(degrees * Math.PI / 180); v[towards] = Math.sin(degrees * Math.PI / 180); return v;
};
const TRIGGER = '["deposition schedule"]';
const ENTRIES = [
  { entry_id: 'mode2:meaning', title: 'Harbour lattice', content: 'quiet harbour lattice notes', triggers: null, vector: from1(35, 3) },
  { entry_id: 'mode2:near-context', title: 'Meadow orchard', content: 'distant meadow orchard text', triggers: null, vector: from1(20, 2) },
  { entry_id: 'mode2:keyword', title: 'Deposition schedule', content: 'deposition schedule review notes', triggers: TRIGGER, vector: axis(0) },
  { entry_id: 'mode2:keyword-near', title: 'Deposition schedule copy', content: 'deposition schedule copy notes', triggers: TRIGGER,
    vector: from1(15, 4) },
  { entry_id: 'mode2:in-context', title: 'Archived body', content: 'archived unrelated body', triggers: null, vector: axis(1) },
] as const;

function session(): SessionContext {
  return {
    session_id: SESSION, project_path: '/test/project', session_index: 25, session_injected: true,
    entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0,
    context_peak_pct: null, last_activity_at: '2026-03-12T09:00:00', recent_term_windows: new Map(), recentTurns: [],
    last_critical_check_at: null, message_count: 5,
  };
}
const turns = (): Turn[] => [{ turnIndex: 0, userMessage: MESSAGE, toolCallArgs: [], assistantProse: [], readToolOutputs: [] }];

/** The five entries with attested nomic vectors; I is in context unless `inContext` is false. */
function project(inContext = true) {
  const db = migratedDb(); opened.push(db);
  seedProjectMeta(db, 'cp108-mode2');
  const ids = ENTRIES.map(e => Number(db.query(`INSERT INTO state_entries(entry_id,type,title,content,triggers,confidence,
    epistemic_status,injection_priority,actor_type,actor_id) VALUES (?,?,?,?,?,0.85,'asserted','SEARCH_AVAILABLE','agent','test')`)
    .run(e.entry_id, 'observation', e.title, e.content, e.triggers).lastInsertRowid));
  ids.forEach((id, k) => db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(id, ENTRIES[k]!.vector));
  attestTestVectors(db, 'vec_state_entries', ids);
  if (inContext) db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,still_in_context)
    SELECT ?, id, coalesce(content_hash,''), 'initial', 1 FROM state_entries WHERE entry_id='mode2:in-context'`).run(SESSION);
  return db;
}
/** State switched to the 8B (nomic retained), its 8B family filled by the drain. */
async function switched(inContext = true) {
  const db = project(inContext);
  arrange(db, 'state', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(db, producer, { owner: 't', resolver: resolverFor(producer) });
  expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('state').lead)!.n).toBe(ENTRIES.length);
  return db;
}
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: Q.spaceId, retiredSpaces: [TEST_VECTOR_SPACE.spaceId] }, mode: 'gpu', canServe: () => false, vecLoaded: true, ...over,
});
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
/** Finalisation: nomic's space retired on this computer purges the retained family (its table is dropped). */
async function purged(inContext = true) {
  const db = await switched(inContext);
  reconcileVectorConsumers(db, env());
  expect(readVectorConsumer(db, 'state')).toMatchObject({ active_table: set8b('state').lead, retained_table: null });
  expect(tableExists(db, 'vec_state_entries')).toBe(false);
  return db;
}
/** The base nomic provider: the question is axis 1; counts question embeddings. */
function nomic() {
  const provider = attributeTestProvider({ dimensions: 768, modelId: 'fixture', calls: 0,
    embedQuery: async () => { provider.calls++; return axis(1); }, embedDocument: async () => axis(1) }) as EmbeddingProvider & { calls: number };
  return provider;
}
const collect = (db: Database, p: EmbeddingProvider, mode: 'hybrid' | 'semantic' | 'trigger' = 'hybrid') =>
  collectSemanticCandidates(db, MESSAGE, session(), undefined, turns(), p, mode, true);
const activate = (db: Database, p: EmbeddingProvider) =>
  checkActivation(db, MESSAGE, 'user', session(), undefined, turns(), p, 'hybrid', true, undefined, false);
const ids = (out: { entry_id: string }[]) => out.map(c => c.entry_id).sort();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const WORDS = ['mode2:keyword', 'mode2:keyword-near'];

test('unswitched: one nomic question; M found by meaning, N and K2 suppressed by the novelty gate; output as today', async () => {
  const p = nomic();
  const hybrid = await collect(project(), p);
  expect(p.calls).toBe(1);
  expect(ids(hybrid)).toEqual(['mode2:meaning']);
  const trigger = await collect(project(), p, 'trigger');
  expect(p.calls).toBe(1); // trigger mode asks no question
  expect(ids(trigger)).toEqual(['mode2:keyword']);
  // Controls: with I out of context the gate has nothing to compare, so N and K2 pass (the gate, not the threshold, removed them).
  expect(ids(await collect(project(false), nomic()))).toContain('mode2:near-context');
  expect(ids(await collect(project(false), nomic(), 'trigger'))).toEqual(WORDS);
  const fired = await activate(project(), p);
  expect(p.calls).toBe(2);
  expect(fired?.entries.map(e => e.entry_id)).toEqual(['mode2:meaning']);
  console.log(`CP108-MODE2-DIGEST unswitched ${digest([hybrid, trigger, fired])}`);
});

test('switched to the 8B, nomic retained: Mode 2 is unchanged in every mode (same candidates and notice)', async () => {
  const p = nomic();
  const out: unknown[] = [];
  for (const mode of ['hybrid', 'semantic', 'trigger'] as const) {
    const [a, b] = [await collect(project(), nomic(), mode), await collect(await switched(), p, mode)];
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    out.push(b);
  }
  expect(p.calls).toBe(2); // hybrid and semantic each ask one nomic question
  const fired = await activate(await switched(), p);
  expect(p.calls).toBe(3);
  expect(JSON.stringify(fired)).toBe(JSON.stringify(await activate(project(), nomic())));
  console.log(`CP108-MODE2-DIGEST switched ${digest([out[0], out[2], fired])}`);
});

test('nomic purged: no nomic question; Mode 2 runs on trigger, keyword and subject with the novelty gate off', async () => {
  const warn = spyOn(samsDebug, 'warn');
  try {
    const p = nomic();
    for (const mode of ['hybrid', 'semantic', 'trigger'] as const) {
      const out = await collect(await purged(), p, mode);
      // K2 survives although I is in context (no novelty gate); M and N, reachable only by meaning, are gone.
      expect(ids(out)).toEqual(WORDS);
      // Trigger weights, as without embeddings (0.6 x trigger + 0.4 x keyword), in every configured mode.
      for (const c of out) expect(c.effective_activation).toBeGreaterThanOrEqual(0.6);
    }
    const fired = await activate(await purged(), p);
    expect(fired?.entries.map(e => e.entry_id).sort()).toEqual(WORDS);
    expect(p.calls).toBe(0);
    // Nothing failed on the way: no vector read was attempted against the dropped table.
    const messages = warn.mock.calls.map(call => String(call[1]));
    expect(messages.filter(m => /Novelty gate|vec0 semantic|Embedding query/.test(m))).toEqual([]);
  } finally { warn.mockRestore(); }
  // Control: the same switched project before its purge still asks the question and gates N and K2.
  const p = nomic();
  expect(ids(await collect(await switched(), p))).toEqual(['mode2:meaning']);
  expect(ids(await collect(await switched(), p, 'trigger'))).toEqual(['mode2:keyword']);
  expect(p.calls).toBe(1);
});

test('a nomic family re-made after the purge is not read while it fills (a target): still no nomic question', async () => {
  const db = await purged();
  reconcileVectorConsumers(db, env({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, canServe: () => true }));
  expect(readVectorConsumer(db, 'state')).toMatchObject({ target_table: 'vec_state_entries', retained_table: null });
  expect(tableExists(db, 'vec_state_entries')).toBe(true); // the physical table exists again
  const p = nomic();
  expect(ids(await collect(db, p))).toEqual(WORDS);
  expect(p.calls).toBe(0);
});

test('Mode 2 disabled: no question and no candidates, as today', async () => {
  const p = nomic();
  expect(await collectSemanticCandidates(await purged(), MESSAGE, session(), undefined, turns(), p, 'disabled', true)).toEqual([]);
  expect(p.calls).toBe(0);
});

