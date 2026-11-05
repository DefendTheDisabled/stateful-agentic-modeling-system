/** CP-108 N+2: the opened project retries on a deadline, without a message, nudge or reopen. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { FAMILY_BACKOFF_BASE_MS, FAMILY_CLAIM_EXPIRY_MS, nextFamilyRetryAt } from '../../src/lifecycle/space-migration.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks } from '../../src/embedding/space-health.js';
import { registerSpaceContext } from '../../src/embedding/space-query.js';
import { spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { advanceGpuRecovery, initialGenerations, machineBootEpochMs, writeGenerations, writeGpuRecovery } from '../../src/embedding/broker/failure-record.js';
import { addEntry, arrange, fake8b, migratedDb, Q, resolverFor } from '../fixtures/cp108-families.js';
import { WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

function clock() {
  let now = Date.now();
  const timers = new Map<object, { at: number; cb: () => void }>();
  let unrefs = 0;
  return {
    now: () => now, timers, unrefs: () => unrefs,
    setTimer(cb: () => void, delay: number) {
      const handle = { unref() { unrefs++; } };
      timers.set(handle, { at: now + delay, cb }); return handle;
    },
    clearTimer(handle: unknown) { timers.delete(handle as object); },
    async advance(ms: number) {
      now += ms;
      // One wave only: a faulty immediate re-arm remains visible, rather than hanging the test.
      for (const [h, timer] of [...timers]) if (timer.at <= now) { timers.delete(h); timer.cb(); }
      await Bun.sleep(1);
    },
  };
}
afterEach(() => { resetEmbeddingHealthForTests(); resetSpaceHealthForTests(); });

function fixture(role: 'active' | 'target' | 'retained' = 'active') {
  const db = migratedDb();
  const family = arrange(db, 'state', role);
  const id = addEntry(db, 'a row waiting for an autonomous retry');
  db.exec("UPDATE state_entries SET embedding_status='complete'");
  const eight = fake8b(), nomic = new WriterProvider(), c = clock();
  const date = spyOn(Date, 'now').mockImplementation(c.now);
  const abort = new AbortController();
  let fullCounts = 0;
  const query = db.query.bind(db);
  db.query = ((sql: string) => {
    if (sql.includes('SELECT count(*) AS n FROM state_entries s WHERE s.type IN')) fullCounts++;
    return query(sql);
  }) as typeof db.query;
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: `:retry-${crypto.randomUUID()}:`, owner: 'retry-test',
    provider: nomic, vecAvailable: true, signal: abort.signal, watcher: () => null,
    sessionRunner: { resumePending: async () => 0 } as never, spaceResolver: resolverFor(eight), pumpClock: c });
  const wait = () => runtime.whenIdle();
  const hasVector = () => !!query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(family.lead, id);
  return { db, family, id, eight, nomic, c, runtime, abort, wait, hasVector, fullCounts: () => fullCounts,
    close() { runtime.dispose(); date.mockRestore(); db.close(); } };
}

for (const role of ['active', 'target', 'retained'] as const) test(`idle ${role} waiting row recovers at its deadline with no nudge`, async () => {
  const f = fixture(role);
  try {
    f.eight.failAll = 'service';
    await f.runtime.resume('startup');
    expect(f.hasVector()).toBe(false);
    expect(f.db.query('SELECT state, attempts, retry_after FROM vector_family_work WHERE vec_table=?').get(f.family.lead))
      .toEqual({ state: 'waiting', attempts: 1, retry_after: f.c.now() + 30_000 });
    const counts = f.fullCounts();
    f.eight.failAll = null;
    await f.c.advance(29_999); await f.wait();
    expect(f.hasVector()).toBe(false); expect(f.fullCounts()).toBe(counts);
    await f.c.advance(1); await f.wait();
    expect(f.hasVector()).toBe(true); // fails on 444b4a8b: no timer invokes the due path
    expect(f.c.timers.size).toBe(0);
    const complete = f.fullCounts();
    await f.c.advance(120_000); await f.wait();
    expect(f.fullCounts()).toBe(complete); // no healthy-window polling/full counts
    expect(f.c.unrefs()).toBeGreaterThan(0);
  } finally { f.close(); }
});

test('persistent failures re-arm the new row deadline, not a busy-loop', async () => {
  const f = fixture();
  try {
    f.eight.failAll = 'service'; await f.runtime.resume('startup');
    expect(f.eight.calls.length).toBe(1);
    await f.c.advance(30_000); await f.wait();
    expect(f.eight.calls.length).toBe(2);
    expect(f.c.timers.size).toBe(1);
    expect([...f.c.timers.values()][0]!.at).toBe(f.c.now() + 60_000);
    await f.c.advance(59_999); await f.wait(); expect(f.eight.calls.length).toBe(2);
  } finally { f.close(); }
});

test('an idle window reclaims a dead window\'s claim at expiry without a nudge', async () => {
  const f = fixture();
  try {
    f.db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,state,claimed_at,claim_id,owner)
      VALUES (?,?,'claimed',?,'dead-claim','dead-window')`).run(f.family.lead, f.id, f.c.now());
    await f.runtime.resume('startup');
    expect(f.hasVector()).toBe(false); expect(f.eight.calls.length).toBe(0);
    expect(f.c.timers.size).toBe(1); // bc22ade6 has no claim-expiry wake source
    expect([...f.c.timers.values()][0]!.at).toBe(f.c.now() + FAMILY_CLAIM_EXPIRY_MS);
    const counts = f.fullCounts();
    await f.c.advance(FAMILY_CLAIM_EXPIRY_MS - 1); await f.wait();
    expect(f.fullCounts()).toBe(counts); expect(f.eight.calls.length).toBe(0);
    await f.c.advance(1); await f.wait();
    expect(f.hasVector()).toBe(true); expect(f.c.timers.size).toBe(0);
    expect(f.db.query('SELECT count(*) AS n FROM vector_family_work').get()).toEqual({ n: 0 });
  } finally { f.close(); }
});

test('one minimum includes waiting and claim expiry across lead/pieces, with table and watermark bounds', () => {
  const db = migratedDb(), family = arrange(db, 'state', 'active'), now = Date.now();
  const insert = db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,state,retry_after,claimed_at,claim_id,reason)
    VALUES (?,?,?,?,?,'fixture-claim','fixture')`);
  try {
    insert.run(family.lead, 1, 'waiting', now + 120_000, null);
    insert.run(family.pieces!, 2, 'claimed', 0, now - FAMILY_CLAIM_EXPIRY_MS + 60_000);
    insert.run(family.lead, 3, 'claimed', 0, now + 10_000);
    insert.run(family.lead, 4, 'unembeddable', now - 1, null);
    insert.run('outside-this-family', 5, 'waiting', now + 1, null);
    const tables = [family.lead, family.pieces!];
    expect(nextFamilyRetryAt(db, tables, -1)).toBe(now + 60_000);
    expect(nextFamilyRetryAt(db, tables, now + 60_000)).toBe(now + 120_000);
    expect(nextFamilyRetryAt(db, tables, now + 120_000)).toBe(now + FAMILY_CLAIM_EXPIRY_MS + 10_000);
    db.query('UPDATE vector_family_work SET claimed_at=? WHERE vec_table=? AND vec_rowid=2')
      .run(now - FAMILY_CLAIM_EXPIRY_MS - 1, family.pieces!);
    expect(nextFamilyRetryAt(db, tables, -1)).toBe(now - 1);
    expect(nextFamilyRetryAt(db, tables, now - 1)).toBe(now + 120_000);
    expect(nextFamilyRetryAt(db, tables, now + FAMILY_CLAIM_EXPIRY_MS + 10_000)).toBeNull();
    expect(nextFamilyRetryAt(db, [], -1)).toBeNull();
  } finally { db.close(); }
});

test('an unchanged overdue deadline wakes once even when a gate cannot admit the row', async () => {
  const f = fixture();
  try {
    // A source no longer in the drain's population, but its old waiting work remains.
    f.db.query('DELETE FROM state_entries WHERE id=?').run(f.id);
    f.db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,state,retry_after) VALUES (?,?,'waiting',?)")
      .run(f.family.lead, f.id, f.c.now() - 1);
    await f.runtime.resume('startup');
    expect(f.c.timers.size).toBe(1);
    await f.c.advance(0); await f.wait();
    expect(f.c.timers.size).toBe(0);
    const counts = f.fullCounts(); await f.c.advance(60_000); await f.wait();
    expect(f.fullCounts()).toBe(counts);
  } finally { f.close(); }
});

for (const failedAt of ['before-count', 'inside-count'] as const) test(`a due run failing ${failedAt} keeps its deadline armed until a successful count`, async () => {
  const f = fixture(), query = f.db.query.bind(f.db);
  let fail = false, throws = 0;
  f.db.query = ((sql: string) => {
    if (fail && (failedAt === 'before-count' ? sql === 'SELECT value FROM project_meta WHERE key=?'
      : sql.includes('SELECT count(*) AS n FROM state_entries s WHERE s.type IN'))) {
      fail = false; throws++; throw new Error('one unavailable count');
    }
    return query(sql);
  }) as typeof f.db.query;
  try {
    f.eight.failAll = 'service'; await f.runtime.resume('startup');
    f.eight.failAll = null; fail = true;
    await f.c.advance(30_000); await f.wait();
    expect(throws).toBe(1); expect(f.hasVector()).toBe(false);
    expect(f.c.timers.size).toBe(1); // a019c5e4 consumes the deadline before the failed run
    await f.c.advance(FAMILY_BACKOFF_BASE_MS); await f.wait();
    expect(f.hasVector()).toBe(true); expect(f.c.timers.size).toBe(0);
  } finally { f.close(); }
});

test('repeated pre-count failures keep one future retry, not a zero-delay count loop', async () => {
  const f = fixture(), query = f.db.query.bind(f.db);
  let fail = false, throws = 0;
  f.db.query = ((sql: string) => {
    if (fail && sql === 'SELECT value FROM project_meta WHERE key=?') { throws++; throw new Error('count still unavailable'); }
    return query(sql);
  }) as typeof f.db.query;
  try {
    f.eight.failAll = 'service'; await f.runtime.resume('startup');
    f.eight.failAll = null; fail = true;
    await f.c.advance(30_000); await f.wait();
    expect(throws).toBe(1); expect(f.c.timers.size).toBe(1);
    expect([...f.c.timers.values()][0]!.at).toBe(f.c.now() + FAMILY_BACKOFF_BASE_MS);
    await f.c.advance(0); await f.wait(); expect(throws).toBe(1);
    await f.c.advance(FAMILY_BACKOFF_BASE_MS); await f.wait();
    expect(throws).toBe(2); expect(f.c.timers.size).toBe(1);
    fail = false; await f.c.advance(FAMILY_BACKOFF_BASE_MS); await f.wait();
    expect(f.hasVector()).toBe(true); expect(f.c.timers.size).toBe(0);
  } finally { f.close(); }
});

for (const stop of ['dispose', 'abort'] as const) test(`${stop} cancels the retry and never reaches the closed DB`, async () => {
  const f = fixture();
  try {
    f.eight.failAll = 'service'; await f.runtime.resume('startup');
    expect(f.c.timers.size).toBe(1);
    if (stop === 'abort') f.abort.abort(); else f.runtime.dispose();
    expect(f.c.timers.size).toBe(0);
    const calls = f.eight.calls.length;
    await f.c.advance(60_000); await f.wait(); expect(f.eight.calls.length).toBe(calls);
  } finally { f.close(); }
});

test.skipIf(process.platform !== 'win32')('8B-only outage with no work row wakes on its own CP-106 deadline; nomic stays healthy', async () => {
  const f = fixture();
  try {
    const root = join(createIsolatedTestDir('cp108-retry-outage'), 'R');
    const dir = spaceRuntimeDirectory(root, Q); mkdirSync(dir, { recursive: true, mode: 0o700 });
    registerSpaceContext([f.nomic], { embeddingMode: 'gpu', runtimeRoot: root });
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
    writeGpuRecovery(dir, advanceGpuRecovery(null, f.c.now(), machineBootEpochMs(), { generationsOpened: 1 }));
    const hooks = spaceAvailabilityHooks(Q.spaceId);
    hooks.enterUnavailable('broker_unavailable', 3, 1);
    // The resolver is a model-free real-deadline gate. No claim exists until it admits a call.
    let due = false;
    const gated = createEmbeddingRecoveryRuntime({ db: f.db, dbPath: ':outage:', owner: 'outage-test', provider: f.nomic,
      vecAvailable: true, signal: f.abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => 0 } as never,
      spaceResolver: () => due ? { provider: f.eight } : { provider: null, reason: 'gpu_recovering' }, pumpClock: f.c });
    f.runtime.dispose();
    try {
      await gated.resume('startup');
      expect(f.db.query('SELECT count(*) AS n FROM vector_family_work').get()).toEqual({ n: 0 });
      expect(f.c.timers.size).toBe(1);
      due = true;
      await f.c.advance(29_999); await gated.whenIdle(); expect(f.hasVector()).toBe(false);
      await f.c.advance(1); await gated.whenIdle(); expect(f.hasVector()).toBe(true);
      hooks.clearUnavailable(3, 1); await Bun.sleep(1); await gated.whenIdle();
      expect(f.c.timers.size).toBe(0);
      // A sticky setup refusal is not a transient retry deadline.
      setSpaceUnservable(Q.spaceId, 'model_setup_refused');
      await gated.resume('maintenance'); expect(f.c.timers.size).toBe(0);
    } finally { gated.dispose(); }
  } finally { f.close(); }
});
