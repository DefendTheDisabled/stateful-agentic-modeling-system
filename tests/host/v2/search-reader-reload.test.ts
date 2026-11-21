/** CP-stm-107 §6.2 T3/T4: native file tools and one real Worker across a fake-Core Location reload.
 * The held operation is a direct test-hold binding: it holds a real WAL read mark, then sleeps;
 * it is not a native long statement or an actual file_search. The drain is shortened to 25 ms. */
import { expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { setup } from '../../../src/host/v2/server.js';
import { SEARCH_READER_SLOT, type SearchReader } from '../../../src/host/v2/search-reader.js';
import type { Activation } from '../../../src/host/v2/activation.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { seedReadyFiles } from '../../fixtures/cp106-writer-fixture.js';
import { fakeHost } from './fake-host.js';
import { fixture } from './p1-fixtures.js';
import { call, text } from './p2-fixtures.js';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
function observe<T>(promise: Promise<T>) {
  let pending = true;
  const settled: Promise<Outcome<T>> = promise.then(
    value => { pending = false; return { ok: true, value } as const; },
    error => { pending = false; return { ok: false, error } as const; },
  );
  return { settled, get pending() { return pending; } };
}
async function within<T>(promise: Promise<T>, label: string, ms = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function success<T>(value: ReturnType<typeof observe<T>>, label: string): Promise<T> {
  const result = await within(value.settled, label);
  if (!result.ok) throw result.error;
  return result.value;
}
const checkpoint = (db: Database) => db.query<{ busy: number; log: number; checkpointed: number }, []>(
  'PRAGMA wal_checkpoint(TRUNCATE)').get()!;

test('T3/T4 partial: Location reload retains the running mark, removes only A, and reuses the real Worker', async () => {
  expect(process.env.SAMS_TEST_PROCESS).toBe('1'); // the Worker admits test-hold only in the isolated runner
  const worlds: Array<{ activation: Activation; cleanup: () => void | Promise<void>; residual: Promise<void>;
    events: Array<{ event: string; detail: Record<string, unknown> }> }> = [];
  const outstanding: Array<Promise<unknown>> = [];
  let unlisten = () => {}, restoreFlush = () => {};
  async function launch(f: ReturnType<typeof fixture>, shortDrain = false) {
    const native = fakeHost(f.directory), events: Array<{ event: string; detail: Record<string, unknown> }> = [];
    let activation!: Activation, state!: SAMSPluginState, residualDone!: () => void;
    const residual = new Promise<void>(resolve => { residualDone = resolve; });
    const cleanup = await native.mount(context => setup(context, { environment: f.environment, embeddingProvider: null,
      observe(a, s) {
        activation = a; state = s;
        // Test-only instance instrumentation; the actual server still installed the capability and runtime resources.
        if (shortDrain) Reflect.set(a, 'drainMs', 25);
        const record = a.record;
        Reflect.set(a, 'record', (event: string, detail: Record<string, unknown>) => {
          events.push({ event, detail }); record(event, detail);
          if (event === 'residual-complete' || event === 'residual-close-failed') residualDone();
        });
        for (const timer of a.timers) clearTimeout(timer);
        a.timers.clear();
      },
    }));
    worlds.push({ activation, cleanup, residual, events });
    return { native, activation, state, events, residual };
  }
  const invoke = (host: ReturnType<typeof fakeHost>) => host.invoke('file_search', { query: 'quillon' }, call()).then(text);
  try {
    const fa = fixture('cp107-reload-a-'), fb = fixture('cp107-reload-b-');
    const a = await launch(fa, true), b = await launch(fb);
    expect(a.activation.drainMs).toBe(25);
    seedReadyFiles(a.state.db!, ['quillon alpha reload fixture']);
    seedReadyFiles(b.state.db!, ['quillon bravo peer fixture']);
    const aBaseline = await within(invoke(a.native), 'A baseline');
    const bBaseline = await within(invoke(b.native), 'B baseline');
    expect(JSON.parse(aBaseline).results.map((r: { chunk_content: string }) => r.chunk_content)).toEqual(['quillon alpha reload fixture']);
    expect(JSON.parse(bBaseline).results.map((r: { chunk_content: string }) => r.chunk_content)).toEqual(['quillon bravo peer fixture']);

    const slot = Reflect.get(globalThis, SEARCH_READER_SLOT) as SearchReader;
    const worker = slot.worker as Worker;
    expect(worker).toBeDefined();
    const dispatched: string[] = [];
    // The coordinator's listener was installed first: after each reply it has already dispatched the next job.
    const trace = () => { const owner = slot.running?.pending.activation.owner; if (owner) dispatched.push(owner); };
    worker.addEventListener('message', trace);
    unlisten = () => worker.removeEventListener('message', trace);

    const session = 'ses_reload_shared';
    const oldContext = a.state.sessionManager.getOrCreateSession(a.state.db!, session, fa.directory).context;
    const oldActivity = oldContext.last_activity_at;
    const newerActivity = new Date(Date.parse(`${oldActivity}Z`) + 1_000).toISOString().slice(0, 19);
    const flush = spyOn(a.state.sessionManager, 'shutdownSessions');
    restoreFlush = () => flush.mockRestore();
    a.state.db!.exec('PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0; CREATE TABLE reload_witness(v); INSERT INTO reload_witness VALUES(0)');
    expect(checkpoint(a.state.db!).busy).toBe(0); // negative control: no reader mark yet

    const custody: boolean[] = [];
    const held = observe(a.activation.run('tool:file_search', () => a.state.host!.searchReader!.read(
      { kind: 'test-hold', db: { path: a.state.dbPath, route: 'file-own' }, input: { projectId: 'held-A', ms: 6_000 } },
      a.activation.abort.signal, () => {}, value => custody.push(value))));
    outstanding.push(held.settled);
    // The only scheduling poll: establish a real read mark with a writer's busy TRUNCATE, not merely `running`.
    const deadline = performance.now() + 4_000;
    while (true) {
      if (slot.running?.pending.activation === a.activation) {
        a.state.db!.exec('INSERT INTO reload_witness VALUES(1)');
        if (checkpoint(a.state.db!).busy === 1) break;
      }
      if (performance.now() >= deadline) throw new Error('Worker did not establish the WAL read mark');
      await Bun.sleep(10);
    }
    const queuedA = observe(invoke(a.native)), queuedB = observe(invoke(b.native));
    outstanding.push(queuedA.settled, queuedB.settled);
    expect(slot.queue.map(job => job.activation.owner)).toEqual([a.activation.owner, b.activation.owner]);
    await within(Promise.resolve(a.native.evict()), 'short A drain');
    expect(JSON.parse(await success(queuedA, 'A queued refusal')).error).toContain('SEARCH_READER_DISPOSED');
    expect(slot.queue.map(job => job.activation.owner)).toEqual([b.activation.owner]);
    expect(queuedB.pending).toBe(true);
    expect(held.pending).toBe(true);
    expect(slot.running?.pending.activation).toBe(a.activation);
    expect(custody).toEqual([true]);
    expect(a.activation.disposed).toBe(false);
    expect(a.state.db!.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
    expect(checkpoint(a.state.db!).busy).toBe(1);
    expect(flush).not.toHaveBeenCalled();
    const drain = a.events.find(item => item.event === 'incomplete-drain');
    expect(drain?.detail.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tool:file_search', owner: a.activation.owner, leases: expect.arrayContaining([`runtime:${a.state.dbPath}`]) }),
      expect.objectContaining({ kind: 'search-read', owner: a.activation.owner, leases: expect.arrayContaining([`search-reader:${a.state.dbPath}`]) }),
    ]));
    expect([...a.activation.registry.residuals.values()].filter(item => item.owner === a.activation.owner).map(item => item.kind))
      .toEqual(expect.arrayContaining(['tool:file_search', 'search-read']));

    const fresh = await launch(fa); // same Location, new activation, without awaiting A's residual
    expect(held.pending).toBe(true);
    expect(Reflect.get(globalThis, SEARCH_READER_SLOT)).toBe(slot);
    expect(slot.worker).toBe(worker);
    const resumed = fresh.state.sessionManager.getOrCreateSession(fresh.state.db!, session, fa.directory);
    expect(resumed.isNew).toBe(false);
    const freshContext = resumed.context;
    freshContext.last_activity_at = newerActivity;
    fresh.state.sessionManager.flushActivity(fresh.state.db!, session);
    expect(fresh.state.db!.query('SELECT last_activity_at, ended_at FROM sessions WHERE id=?').get(session))
      .toEqual({ last_activity_at: newerActivity, ended_at: null });
    expect(checkpoint(a.state.db!).busy).toBe(1); // successor setup and write really overlapped the held mark
    const queuedFresh = observe(invoke(fresh.native));
    outstanding.push(queuedFresh.settled);
    expect(slot.queue.map(job => job.activation.owner)).toEqual([b.activation.owner, fresh.activation.owner]);

    const holdResult = await within(held.settled, 'held reply');
    expect(holdResult.ok).toBe(false);
    if (holdResult.ok) throw new Error('disposed A accepted its held reply');
    expect(String(holdResult.error)).toContain('SEARCH_READER_DISPOSED');
    expect(custody).toEqual([true, false]);
    expect(await success(queuedB, 'B search')).toBe(bBaseline);
    expect(await success(queuedFresh, 'reloaded A search')).toBe(aBaseline);
    await within(a.residual, 'A residual close');
    expect(a.events.map(item => item.event)).toContain('residual-complete');
    expect(a.activation.disposed).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1); // real shutdown, not a replaced flusher
    expect(dispatched).toEqual([b.activation.owner, fresh.activation.owner]);
    expect(slot.worker).toBe(worker);
    expect(() => a.state.db!.query('SELECT 1').get()).toThrow();
    expect(b.state.db!.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
    fresh.state.db!.exec('PRAGMA busy_timeout=0; INSERT INTO reload_witness VALUES(2)');
    expect(checkpoint(fresh.state.db!).busy).toBe(0); // positive mark has actually been released
    expect(fresh.state.db!.query('SELECT count(*) AS n FROM reload_witness WHERE v=2').get()).toEqual({ n: 1 });
    // Principal-Opus's 2026-11-20 T3 ruling: preserve the same-session overlap observed at 43360c5c on both Buns.
    // These fields are informational. While A′ holds the session, A's delayed flush may restore the older
    // activity and stamp ended_at; the Worker must not change that baseline. Reopen if a consumer needs precision.
    expect(fresh.state.db!.query('SELECT last_activity_at, ended_at FROM sessions WHERE id=?').get(session))
      .toEqual({ last_activity_at: oldActivity, ended_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/) });
  } finally {
    unlisten();
    try {
      const cleanups = await within(Promise.allSettled(worlds.map(world => world.cleanup())), 'fixture cleanup');
      await within(Promise.allSettled(outstanding), 'outstanding requests');
      const retained = (world: typeof worlds[number]) => [...world.activation.registry.residuals.values()]
        .some(item => item.owner === world.activation.owner);
      await within(Promise.all(worlds.filter(world => !world.activation.disposed || retained(world)).map(world => world.residual)), 'residual cleanup');
      if (cleanups.some(result => result.status === 'rejected') || worlds.some(world => !world.activation.disposed || retained(world) || world.events.some(({ event }) =>
        event === 'registration-close-failed' || event === 'resource-close-failed' || event === 'residual-close-failed'))) {
        throw new Error('fixture cleanup retained resources or a close failed');
      }
    } finally { restoreFlush(); }
    // The realm slot and its unref'd Worker deliberately survive; no test terminates or replaces them.
  }
}, 30_000);
