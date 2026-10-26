/** CP-stm-084 H1: behavioral gates import only APIs already present at 7296ae1. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeEntry, supersedeEntry } from '../../src/write/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SessionContext, RateRetrievalInput } from '../../src/types.js';
import { attributedProvider, body, federationFixture, meta, OTHER, provider, seed, snapshot, UUID } from '../fixtures/cp084.js';
import { TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';

let fed: ReturnType<typeof federationFixture>;
let local: ReturnType<typeof fed.project>;
let target: ReturnType<typeof fed.project>;
beforeEach(() => {
  fed = federationFixture();
  local = fed.project('own-name', UUID);
  target = fed.project('other', OTHER);
  meta(local.db, 'session_counter', '100');
  meta(target.db, 'session_counter', '100');
});
afterEach(() => { fed.close(); local.db.close(); target.db.close(); });

function context(index: number): SessionContext {
  return {
    session_id: 'clock-executor', agent_name: 'state-manager', project_path: local.path,
    session_index: index, session_injected: true, entries_created: 0, entries_modified: 0,
    entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-01-01T00:00:00Z', recent_term_windows: new Map(), recentTurns: [],
    last_critical_check_at: null, message_count: 0,
  };
}
function remoteSeed(n = 1, fields: Record<string, unknown> = {}) {
  return seed(target.db, n, { entry_id: `${OTHER}:${n}`, ...fields });
}
function ratedSeed(n = 1, fields: Record<string, unknown> = {}) {
  return remoteSeed(n, {
    created_session_index: 50, last_useful_accessed_session_index: 90, last_twu_session_index: 90,
    avg_session_gap: 2, twu: 10, twem: 8, access_utility_sum: 4,
    last_useful_accessed_at: '2026-01-01 00:00:00', avg_useful_spacing_days: 2, ...fields,
  });
}
async function create(index: number, selector = 'other', extras: Record<string, unknown> = {}, callerId: string | undefined = UUID) {
  return writeEntry(local.db, {
    type: 'observation', content: 'Independent clock provenance observation.', tags: ['clock'],
    skip_audn: true, target_project: selector, ...extras,
  } as any, null, context(index), fed.fed, callerId);
}
async function supersede(index: number, selector = 'other', extras: Record<string, unknown> = {}, callerId: string | undefined = UUID) {
  const db = selector === 'other' || selector === OTHER ? target.db : local.db;
  const project = db === target.db ? OTHER : UUID;
  const id = seed(db, 1, { entry_id: `${project}:1` });
  return supersedeEntry(local.db, {
    entry_id: id, new_content: 'Successor clock provenance observation.', reason: 'Evidence changed',
    target_project: selector, ...extras,
  } as any, null, context(index), fed.fed, callerId);
}
function rate(id: string, score: number, caller?: SessionContext | null, extras: Partial<RateRetrievalInput> = {}) {
  return rateRetrieval(local.db, { entry_id: id, useful_score: score, retrieval_mode: 'search', ...extras },
    caller, fed.fed, { ...CONFIG_DEFAULTS, utility_decay_rate: 0.19, stability_decay_rate: 0.18 });
}
const provenance = (index: number) => ({ source_project_id: UUID, source_executor_session_id: 'clock-executor',
  source_session_index: index, cross_project: true });

test('[PRESERVE K-1] foreign CREATE leaves the complete caller SessionContext unchanged', async () => {
  const caller = context(150), before = structuredClone(caller);
  const result = await writeEntry(local.db, {
    type: 'observation', content: 'Foreign creation must not borrow its caller as a mutable clock.',
    tags: ['clock'], skip_audn: true, target_project: 'other',
  }, null, caller, fed.fed, UUID);
  expect(caller).toEqual(before);
  expect(body(target.db, result.entry_id).created_session_index).toBe(100);
});
test('[PRESERVE K-1] foreign supersede leaves the complete caller SessionContext unchanged', async () => {
  const caller = context(150), before = structuredClone(caller), id = remoteSeed();
  const result = await supersedeEntry(local.db, {
    entry_id: id, new_content: 'Foreign replacement must not borrow its caller as a mutable clock.',
    reason: 'Independent target clock', target_project: 'other',
  }, null, caller, fed.fed, UUID);
  expect(caller).toEqual(before);
  expect(body(target.db, result.new_entry_id).created_session_index).toBe(100);
});

for (const index of [150, 50, 100]) {
  const label = index === 100 ? 'PRESERVE' : 'CHANGE';
  test(`[${label} T-H1] remote CREATE clock caller ${index} target 100`, async () => {
    const before = snapshot(local.db), result = await create(index);
    expect(body(target.db, result.entry_id).created_session_index).toBe(100);
    expect(snapshot(local.db)).toBe(before);
    expect(target.db.query("SELECT value FROM project_meta WHERE key='session_counter'").get()).toEqual({ value: '100' });
  });
  test(`[CHANGE T-H1] remote CREATE system provenance caller ${index}`, async () => {
    const result = await create(index);
    expect(JSON.parse(body(target.db, result.entry_id).metadata)).toEqual({
      tags_source: 'agent', compact_summary_source: 'content_passthrough', ...provenance(index),
    });
  });
  test(`[${label} T-H1] remote supersede clock caller ${index} target 100`, async () => {
    const result = await supersede(index), row = body(target.db, result.new_entry_id);
    expect(row.created_session_index).toBe(100);
    expect(body(target.db, result.old_entry_id).invalid_at).not.toBeNull();
    expect(result.successor_metadata).toBeDefined();
    expect(Object.keys(result.successor_metadata!)).toHaveLength(14);
    expect(result.successor_metadata!.tags).toEqual({ value: ['old'], source: 'inherited' });
    expect(result.successor_metadata!.triggers).toEqual({ value: ['old phrase'], source: 'inherited' });
  });
  test(`[CHANGE T-H1] remote supersede system provenance caller ${index}`, async () => {
    const result = await supersede(index);
    expect(JSON.parse(body(target.db, result.new_entry_id).metadata)).toEqual({
      compact_summary_source: 'content_passthrough', supersession_source: result.old_entry_id, ...provenance(index),
    });
  });
  for (const score of [0.8, 0.2, 0]) test(`[CHANGE CP-stm-090] remote rating ${score} caller ${index} writes its feedback row in the target and no coordinate or counter`, () => {
    const id = ratedSeed(), before = body(target.db, id), result = rate(id, score, context(index)), row = body(target.db, id);
    for (const key of ['created_session_index', 'last_twu_session_index', 'last_useful_accessed_session_index', 'avg_session_gap',
      'last_useful_accessed_at', 'avg_useful_spacing_days', 'twu', 'twem', 'negative_feedback_count', 'storage_strength',
      'access_count', 'access_utility_sum']) expect(row[key]).toBe(before[key]);
    expect(result).not.toHaveProperty('twu_after');
    expect(result.rating_zone).toBe(score >= 0.7 ? 'high_utility' : score >= 0.1 ? 'marginal_utility' : 'low_utility');
    expect(target.db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM retrieval_feedback WHERE id = ?').get(result.feedback_id)!.n).toBe(1);
  });
}

for (const counter of [undefined, '100.5', 'not-a-number', '-1', '']) {
  const name = counter === undefined ? 'missing' : JSON.stringify(counter);
  const setCounter = () => counter === undefined
    ? target.db.run("DELETE FROM project_meta WHERE key='session_counter'") : meta(target.db, 'session_counter', counter);
  for (const operation of ['CREATE', 'supersede'] as const) test(`[CHANGE T-H1] ${operation} unknown target counter ${name} stores NULL`, async () => {
    setCounter();
    const result = operation === 'CREATE' ? await create(150) : await supersede(150);
    const id = 'entry_id' in result ? result.entry_id : result.new_entry_id;
    expect(body(target.db, id).created_session_index).toBeNull();
    expect(JSON.parse(body(target.db, id).metadata).source_session_index).toBe(150);
    expect(target.db.query("SELECT value FROM project_meta WHERE key='session_counter'").get()).toEqual(counter === undefined ? null : { value: counter });
  });
  for (const previous of [90, null]) test(`[CHANGE CP-stm-090] rating unknown target counter ${name} with TWU anchor ${previous ?? 'unset'} writes no coordinate`, () => {
    setCounter(); const id = ratedSeed(1, { last_twu_session_index: previous }), before = body(target.db, id);
    rate(id, 0.8, context(150)); const row = body(target.db, id);
    for (const key of ['created_session_index', 'last_twu_session_index', 'last_useful_accessed_session_index', 'avg_session_gap', 'last_useful_accessed_at', 'avg_useful_spacing_days', 'twu', 'twem']) expect(row[key]).toBe(before[key]);
  });
}

for (const operation of ['CREATE', 'supersede'] as const) test(`[CHANGE T-H1] ${operation} target zero is a valid clock`, async () => {
  meta(target.db, 'session_counter', '0'); const result = operation === 'CREATE' ? await create(150) : await supersede(150);
  expect(body(target.db, 'entry_id' in result ? result.entry_id : result.new_entry_id).created_session_index).toBe(0);
  expect(target.db.query("SELECT value FROM project_meta WHERE key='session_counter'").get()).toEqual({ value: '0' });
});
test('[CHANGE CP-stm-090] rating at target zero leaves unset anchors unset', () => {
  meta(target.db, 'session_counter', '0'); const id = ratedSeed(1, { last_useful_accessed_session_index: null, last_twu_session_index: null });
  rate(id, 0.8, context(150)); const row = body(target.db, id);
  expect(row.last_useful_accessed_session_index).toBeNull(); expect(row.last_twu_session_index).toBeNull(); expect(row.avg_session_gap).toBe(2);
});
test('[CHANGE CP-stm-090] rating at target zero leaves old anchors as they were', () => {
  meta(target.db, 'session_counter', '0'); const id = ratedSeed(), before = body(target.db, id); rate(id, 0.8, context(150)); const row = body(target.db, id);
  for (const key of ['created_session_index', 'last_twu_session_index', 'last_useful_accessed_session_index', 'avg_session_gap', 'last_useful_accessed_at', 'avg_useful_spacing_days', 'twu', 'twem']) expect(row[key]).toBe(before[key]);
});

for (const operation of ['CREATE', 'supersede'] as const) test(`[PRESERVE T-H1] local ${operation} resumed caller 40 keeps clock and exact non-routed metadata`, async () => {
  const old = seed(local.db, 1);
  const result = operation === 'CREATE'
    ? await writeEntry(local.db, { type: 'observation', content: 'Local creation.', tags: ['clock'], skip_audn: true }, null, context(40))
    : await supersedeEntry(local.db, { entry_id: old, new_content: 'Local successor.', reason: 'Changed evidence' }, null, context(40));
  const row = body(local.db, 'entry_id' in result ? result.entry_id : result.new_entry_id);
  expect(row.created_session_index).toBe(40);
  expect(JSON.parse(row.metadata)).toEqual(operation === 'CREATE'
    ? { tags_source: 'agent', compact_summary_source: 'content_passthrough' }
    : { compact_summary_source: 'content_passthrough', supersession_source: old });
});
for (const previous of [null, 90]) test(`[CHANGE CP-stm-090] own-ID local rating resumed 40 writes no anchor (useful anchor ${previous})`, () => {
  const id = seed(local.db, 1, { last_useful_accessed_session_index: previous, last_twu_session_index: 90, avg_session_gap: 2 });
  rate(id, 0.8, context(40)); const row = body(local.db, id);
  expect(row.last_twu_session_index).toBe(90); expect(row.last_useful_accessed_session_index).toBe(previous); expect(row.avg_session_gap).toBe(2);
});

for (const selector of ['own-name', UUID]) {
  for (const operation of ['CREATE', 'supersede'] as const) {
    test(`[PRESERVE T-H1] self-target ${operation} ${selector} keeps resumed clock vectors and no notification`, async () => {
      // CP-stm-106 G1 (§2.4.3): a stored vector needs an attributed producer; the clock contract is unchanged.
      const old = seed(local.db, 1), p = attributedProvider();
      const result = operation === 'CREATE'
        ? await writeEntry(local.db, { type: 'observation', content: 'Self-target creation.', tags: ['clock'], skip_audn: true, target_project: selector }, p, context(40), fed.fed, UUID)
        : await supersedeEntry(local.db, { entry_id: old, new_content: 'Self-target successor.', reason: 'Changed evidence', target_project: selector }, p, context(40), fed.fed, UUID);
      const row = body(local.db, 'entry_id' in result ? result.entry_id : result.new_entry_id);
      expect(row.created_session_index).toBe(40); expect(row.embedding_status).toBe('complete');
      const vector = local.db.query<any, [number]>('SELECT content_embedding FROM vec_state_entries WHERE rowid=?').get(row.id);
      const expected = await p.embedDocument('ignored'); expect(expected).not.toBeNull();
      expect(new Float32Array(vector.content_embedding.buffer, vector.content_embedding.byteOffset, 768)).toEqual(expected!);
      expect(fed.fed.query('SELECT * FROM cross_project_notifications').all()).toEqual([]);
    });
    if (selector === UUID) test(`[CP-stm-106 G1] routed ${operation} into another project stores the vector with produced provenance there; an unattributed producer leaves it pending`, async () => {
      // G1 class (b) production-path check: a cross-project routed write is a physical sink on the TARGET
      // database (write/tools.ts opens it with openTargetDb) and must record provenance in the target.
      const run = async (attributed: boolean) => {
        const p = attributed ? attributedProvider() : provider();
        const result = operation === 'CREATE'
          ? await writeEntry(local.db, { type: 'observation', content: `Routed embedding ${attributed}.`, skip_audn: true, target_project: 'other' } as any, p, context(40), fed.fed, UUID)
          : await supersedeEntry(local.db, { entry_id: seed(target.db, attributed ? 7 : 8, { entry_id: `${OTHER}:${attributed ? 7 : 8}` }),
            new_content: `Routed successor ${attributed}.`, reason: 'Changed evidence', target_project: 'other' } as any, p, context(40), fed.fed, UUID);
        const row = body(target.db, 'entry_id' in result ? result.entry_id : result.new_entry_id);
        const prov = target.db.query<any, [number]>(`SELECT space_id, execution_binding, basis FROM vector_provenance
          WHERE vec_table='vec_state_entries' AND vec_rowid=?`).get(row.id);
        const vector = target.db.query<any, [number]>('SELECT rowid FROM vec_state_entries WHERE rowid=?').get(row.id);
        return { status: row.embedding_status, provenance: prov, vector: !!vector, local: body(local.db, row.entry_id) ?? null };
      };
      expect(await run(true)).toEqual({ status: 'complete', vector: true, local: null,
        provenance: { space_id: TEST_VECTOR_SPACE.spaceId, execution_binding: 'webgpu/fp16', basis: 'produced' } });
      expect(await run(false)).toEqual({ status: 'pending', vector: false, local: null, provenance: null });
    });
    test(`[CHANGE T-H1] self-target ${operation} ${selector} adds system provenance without changing old metadata`, async () => {
      const result = operation === 'CREATE' ? await create(40, selector) : await supersede(40, selector);
      const row = body(local.db, 'entry_id' in result ? result.entry_id : result.new_entry_id);
      expect(JSON.parse(row.metadata)).toEqual(operation === 'CREATE'
        ? { tags_source: 'agent', compact_summary_source: 'content_passthrough', ...provenance(40) }
        : { compact_summary_source: 'content_passthrough', supersession_source: 'old_entry_id' in result ? result.old_entry_id : null, ...provenance(40) });
    });
  }
}

for (const operation of ['CREATE', 'supersede'] as const) test(`[CHANGE T-H1] ${operation} missing caller UUID treats self selector as foreign`, async () => {
  const result = operation === 'CREATE'
    ? await writeEntry(local.db, { type: 'observation', content: 'Unknown caller creation.', tags: ['clock'], skip_audn: true, target_project: UUID }, null, context(40), fed.fed)
    : await supersedeEntry(local.db, { entry_id: seed(local.db, 1), new_content: 'Unknown caller successor.', reason: 'Changed evidence', target_project: UUID }, null, context(40), fed.fed);
  const row = body(local.db, 'entry_id' in result ? result.entry_id : result.new_entry_id), metadata = JSON.parse(row.metadata);
  expect(row.created_session_index).toBe(100); expect(metadata.source_project_id).toBeUndefined();
  expect(metadata.source_session_index).toBe(40); expect(metadata.cross_project).toBe(true);
});
for (const operation of ['CREATE', 'supersede'] as const) test(`[CHANGE T-H1] ${operation} ignores spoofed four-key routing provenance`, async () => {
  const spoof = { source_project_id: 'spoofed', source_executor_session_id: 'spoofed', source_session_index: 999, cross_project: false };
  const extras = { ...spoof, metadata: spoof, _crossProjectMetadata: spoof };
  const result = operation === 'CREATE' ? await create(150, 'other', extras) : await supersede(150, 'other', extras);
  const metadata = JSON.parse(body(target.db, 'entry_id' in result ? result.entry_id : result.new_entry_id).metadata);
  expect(metadata).toMatchObject(provenance(150)); expect(JSON.stringify(metadata)).not.toContain('spoofed');
});

for (const withContext of [true, false]) for (const director of [true, false]) {
  test(`[PRESERVE T-H1] remote rating preserves actor and coactivation identity context ${withContext} director ${director}`, () => {
    const caller = withContext ? Object.freeze(context(150)) : undefined;
    const before = structuredClone(caller);
    const extras = director ? { on_behalf_of_session_id: 'clock-director', on_behalf_of_actor_type: 'principal', on_behalf_of_actor_id: 'Principal-Opus' } : {};
    const peer = ratedSeed(1), opposite = ratedSeed(2), id = ratedSeed(3);
    rate(peer, 0.8, caller, extras); rate(opposite, 0.8, caller, { on_behalf_of_session_id: 'other-session' }); rate(id, 0.8, caller, extras);
    const feedback = target.db.query<any, [number]>('SELECT session_id, feedback_actor_type, feedback_actor_id FROM retrieval_feedback WHERE state_entry_id=?').get(body(target.db, id).id);
    expect(feedback).toEqual({ session_id: director ? 'clock-director' : withContext ? 'clock-executor' : 'unknown',
      feedback_actor_type: director || withContext ? 'agent' : 'system', feedback_actor_id: director ? 'Principal-Opus' : withContext ? 'state-manager' : 'unknown' });
    expect(target.db.query('SELECT a_entry_id,b_entry_id,coactivation_count FROM coactivation_pairs').all()).toEqual([{ a_entry_id: peer, b_entry_id: id, coactivation_count: 1 }]);
    expect(caller).toEqual(before); expect(local.db.query('SELECT * FROM retrieval_feedback').all()).toEqual([]);
  });
}
test('[CHANGE CP-stm-090] rating without caller context writes no coordinate and invents no actor context', () => {
  const id = ratedSeed(), before = body(target.db, id); rate(id, 0.8); const row = body(target.db, id);
  expect(row.last_twu_session_index).toBe(before.last_twu_session_index); expect(row.last_useful_accessed_session_index).toBe(before.last_useful_accessed_session_index);
  expect(target.db.query('SELECT session_id,feedback_actor_type,feedback_actor_id FROM retrieval_feedback').get())
    .toEqual({ session_id: 'unknown', feedback_actor_type: 'system', feedback_actor_id: 'unknown' });
});
test('[CHANGE T-H1] absent caller context omits unknown routing session fields on create and supersede', async () => {
  const createResult = await writeEntry(local.db, { type: 'observation', content: 'No-context remote creation.', tags: ['clock'], skip_audn: true, target_project: 'other' }, null, undefined, fed.fed, UUID);
  const old = remoteSeed(1), successor = await supersedeEntry(local.db, { entry_id: old, new_content: 'No-context successor.', reason: 'Changed evidence', target_project: 'other' }, null, undefined, fed.fed, UUID);
  for (const id of [createResult.entry_id, successor.new_entry_id]) {
    const row = body(target.db, id), metadata = JSON.parse(row.metadata);
    expect(row.created_session_index).toBe(100); expect(metadata.source_project_id).toBe(UUID); expect(metadata.cross_project).toBe(true);
    expect(metadata).not.toHaveProperty('source_executor_session_id'); expect(metadata).not.toHaveProperty('source_session_index');
  }
});
test('[CHANGE T-H1] target counter is read inside each existing CREATE and supersede transaction', async () => {
  const original = Database.prototype.query, reads: boolean[] = [];
  const query = spyOn(Database.prototype, 'query').mockImplementation(function (this: Database, sql: string, ...args: any[]) {
    if (this.filename === target.dbPath && sql === "SELECT value FROM project_meta WHERE key = 'session_counter'") reads.push(this.inTransaction);
    return (original as any).call(this, sql, ...args);
  } as any);
  try { await create(150); await supersede(150); expect(reads).toEqual([true, true]); }
  finally { query.mockRestore(); }
});
test('[PRESERVE T-H1] exact-hash remote REINFORCE leaves creation clocks and metadata unchanged', async () => {
  const input = { type: 'observation' as const, content: 'Hash-matched remote understanding.', tags: ['clock'], target_project: 'other' };
  const first = await writeEntry(local.db, input, null, context(40), fed.fed, UUID), before = body(target.db, first.entry_id);
  const result = await writeEntry(local.db, { ...input, compact_summary: 'This must never replace the original.' }, null, context(150), fed.fed, UUID);
  const row = body(target.db, first.entry_id);
  expect(result.action).toBe('REINFORCE'); expect(result.entry_id).toBe(first.entry_id);
  for (const key of ['created_session_index', 'last_twu_session_index', 'last_useful_accessed_session_index', 'metadata', 'compact_summary', 'content']) expect(row[key]).toBe(before[key]);
  expect(row.times_derived).toBe(before.times_derived + 1);
});
