import { expect, test } from 'bun:test';
import { Activation } from '../../../src/host/v2/activation.js';
import { bindSearchReader, SearchReader, SearchReaderError, type SearchReaderBinding } from '../../../src/host/v2/search-reader.js';
import type { SearchReaderJob, SearchReaderOutput, SearchReaderRequest } from '../../../src/host/v2/search-reader-worker.js';

// These are coordinator/state-machine tests. A fake reply is not evidence that
// a real Worker, SQLite handle, tool route, or packet has actually closed.
const CLOSURE = 'a'.repeat(64);
const RECOVERY = 'a coordinated service restart restores search';
const BUSY = 'SEARCH_READER_BUSY: 16 searches are already waiting (limit 16); retry shortly';
const READY_MS = 20;
const STARTING = 'SEARCH_READER_STARTING: the search reader has not finished starting after 0.02 s; retry shortly';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
function observe<T>(promise: Promise<T>) {
  let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  // Attach both handlers immediately, including to synchronous admission failures.
  const settled: Promise<Outcome<T>> = promise.then(
    value => { state = 'fulfilled'; return { ok: true, value } as const; },
    error => { state = 'rejected'; return { ok: false, error } as const; },
  );
  return { settled, get state() { return state; } };
}
type Observed<T> = ReturnType<typeof observe<T>>;

async function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 2_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function failure<T>(observation: Observed<T>, message: string): Promise<Error> {
  const outcome = await within(observation.settled, 'refusal');
  if (outcome.ok) throw new Error('expected refusal, received a successful result');
  expect(outcome.error).toBeInstanceOf(Error);
  const error = outcome.error as Error;
  expect(error.message).toBe(message);
  return error;
}
async function success<T>(observation: Observed<T>): Promise<T> {
  const outcome = await within(observation.settled, 'reply');
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

class FakeWorker {
  readonly sent: SearchReaderRequest[] = [];
  readonly listeners = new Map<string, Array<(event: any) => void>>();
  postError?: Error;

  addEventListener(type: string, listener: (event: any) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  postMessage(message: SearchReaderRequest): void {
    if (this.postError) {
      const error = this.postError;
      this.postError = undefined;
      throw error;
    }
    this.sent.push(message);
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  message(data: unknown): void { this.emit('message', { data }); }
  ready(): void { this.message({ ready: true, protocol: 1, closure: CLOSURE }); }
  reply(id: number, output: SearchReaderOutput): void { this.message({ id, ok: true, output, ms: 1 }); }
  error(message: string): void { this.emit('error', { message }); }
}

type Diagnostic = { event: string; detail: Record<string, unknown> };
class Fixture {
  readonly worker = new FakeWorker();
  readonly activations: Activation[] = [];
  readonly reader: SearchReader;
  spawns = 0;

  constructor(options: { readyMs?: number; stallMs?: number; spawnError?: Error } = {}) {
    this.reader = new SearchReader(CLOSURE, () => {
      this.spawns++;
      if (options.spawnError) throw options.spawnError;
      return this.worker as unknown as Worker;
    }, options.readyMs ?? 5_000, options.stallMs ?? 5_000);
  }
  activation(name: string, events: Diagnostic[] = [], drainMs = 10, onEvent?: (event: string) => void): Activation {
    const activation = new Activation(name, (event, detail) => {
      events.push({ event, detail });
      onEvent?.(event);
    }, drainMs);
    this.activations.push(activation);
    return activation;
  }
  binding(activation: Activation): SearchReaderBinding {
    // An explicit incumbent avoids replacing another test's realm slot.
    return bindSearchReader(activation, this.reader, CLOSURE);
  }
  async dispose(): Promise<void> {
    // Fault outstanding fake work so failed assertions cannot leave timers or
    // rejected promises behind. A quarantined fake has no real native handle.
    if (this.reader.worker === (this.worker as unknown as Worker)) this.worker.error('fake fixture teardown');
    // Test-only teardown, *after* assertions: release the fake's stranded
    // custody so its retained activation does not contaminate later tests.
    this.reader.running?.release();
    await Promise.all(this.activations.map(activation => activation.cleanup()));
    const owners = new Set(this.activations.map(activation => activation.owner));
    const residuals = [...(this.activations[0]?.registry.residuals.values() ?? [])].filter(item => owners.has(item.owner));
    await within(Promise.allSettled(residuals.map(item => item.done)), 'fake fixture settlement');
    // retain() closes resources asynchronously after the done promises settle.
    await flushMicrotasks();
  }
}
type MakeFixture = (options?: ConstructorParameters<typeof Fixture>[0]) => Fixture;
function stateTest(name: string, body: (fixture: MakeFixture) => Promise<void>): void {
  test(name, async () => {
    const owned: Fixture[] = [];
    const fixture: MakeFixture = options => {
      const value = new Fixture(options);
      owned.push(value);
      return value;
    };
    try { await body(fixture); }
    finally { for (const value of owned.reverse()) await value.dispose(); }
  });
}

function job(projectId: string): SearchReaderJob {
  return {
    kind: 'file-home', db: { path: `/fake/${projectId}.db`, route: 'file-own' },
    input: { projectId, params: { query: 'needle', max_results: 10 }, vector: null, vecLoaded: false, collect: false },
  };
}
function output(marker: number): SearchReaderOutput {
  return {
    result: {
      results: [{
        project_id: `project-${marker}`, file_path: `file-${marker}.md`, section_heading: null,
        line_start: 1, line_end: 1, chunk_content: `content-${marker}`,
        file_category: 'project_file', write_authority: 'project', score: 1, match_type: 'keyword',
      }],
      total_matches: 1, truncated: false,
    },
    outcomes: [['keyword', true]],
  };
}
const noCheck = () => {};
function read(binding: SearchReaderBinding, projectId: string, signal = new AbortController().signal,
  check = noCheck, custody?: (held: boolean) => void) {
  return observe(binding.read(job(projectId), signal, check, custody));
}

/** Count the exact abort listeners the reader installs/removes on a real signal. */
function trackedSignal(source: AbortSignal) {
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const signal = {
    get aborted() { return source.aborted; },
    get reason() { return source.reason; },
    throwIfAborted: () => source.throwIfAborted(),
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) {
      if (type === 'abort') listeners.add(listener);
      source.addEventListener(type, listener, options);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) {
      if (type === 'abort') listeners.delete(listener);
      source.removeEventListener(type, listener, options);
    },
  } as unknown as AbortSignal;
  return { signal, listeners };
}

stateTest('T4/T11 fake: one lazy incumbent, ready identity, mismatch refusal, and reuse after activation cleanup', async fixture => {
  const f = fixture(), a = f.activation('identity-A'), b = f.activation('identity-B');
  const first = f.binding(a), second = f.binding(b);
  expect(first.status()).toEqual({ state: 'absent' });
  expect(second.status()).toEqual({ state: 'absent' });
  expect(f.spawns).toBe(0);

  const running = read(first, 'A'), waiting = read(second, 'B');
  expect(f.spawns).toBe(1);
  expect(first.status()).toEqual({ state: 'starting' });
  expect(f.worker.sent).toEqual([]);

  const incompatible = bindSearchReader(b, f.reader, 'b'.repeat(64));
  const reason = `SEARCH_READER_UNAVAILABLE: another SAMS build (protocol 1, closure ${CLOSURE.slice(0, 12)}) owns this service's search reader; ${RECOVERY} with one build`;
  expect(incompatible.status()).toEqual({ state: 'incompatible', reason });
  expect(() => incompatible.check()).toThrow(reason);
  await failure(read(incompatible, 'incompatible'), reason);
  expect(f.spawns).toBe(1);
  expect(first.status()).toEqual({ state: 'starting' });

  f.worker.ready();
  expect(first.status()).toEqual({ state: 'running' });
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['A']);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  expect(await success(running)).toEqual(output(1));
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['A', 'B']);
  f.worker.reply(f.worker.sent[1]!.id, output(2));
  expect(await success(waiting)).toEqual(output(2));
  await a.cleanup();

  const reloaded = f.binding(f.activation('identity-A-prime'));
  expect(reloaded.status()).toEqual({ state: 'ready' });
  const next = read(reloaded, 'A-prime');
  expect(f.spawns).toBe(1);
  f.worker.reply(f.worker.sent[2]!.id, output(3));
  expect(await success(next)).toEqual(output(3));
  expect(second.status()).toEqual({ state: 'ready' });
});

stateTest('T9 fake: FIFO and cap count waiting jobs, both before ready and behind a running job', async fixture => {
  const f = fixture(), binding = f.binding(f.activation('fifo'));
  const calls = Array.from({ length: 16 }, (_, i) => read(binding, `p${i}`));
  expect(f.reader.queue).toHaveLength(16);
  await failure(read(binding, 'starting-over-cap'), BUSY); // 17th submission while starting
  f.worker.ready();
  expect(f.reader.queue).toHaveLength(15);
  calls.push(read(binding, 'p16'));
  expect(f.reader.queue).toHaveLength(16);
  await failure(read(binding, 'running-over-cap'), BUSY); // 16 waiting plus one running

  for (let i = 0; i < calls.length; i++) {
    expect(f.worker.sent.map(item => item.input.projectId)).toEqual(
      Array.from({ length: i + 1 }, (_, n) => `p${n}`),
    );
    f.worker.reply(f.worker.sent[i]!.id, output(i));
    expect(await success(calls[i]!)).toEqual(output(i));
  }
  expect(f.reader.queue).toHaveLength(0);
  expect(binding.status()).toEqual({ state: 'ready' });
  expect(f.spawns).toBe(1);
});

stateTest('T4/T9 fake: cleanup and caller abort remove only their own waiting jobs and listeners', async fixture => {
  const f = fixture(), a = f.activation('waiting-A'), b = f.activation('waiting-B');
  const one = f.binding(a), two = f.binding(b);
  const running = read(two, 'running-B');
  f.worker.ready();
  const aCall = new AbortController(), bCall = new AbortController();
  const aSignal = trackedSignal(AbortSignal.any([a.abort.signal, aCall.signal]));
  const bSignal = trackedSignal(AbortSignal.any([b.abort.signal, bCall.signal]));
  const keepSignal = trackedSignal(b.abort.signal);
  const aWaiting = read(one, 'waiting-A', aSignal.signal);
  const bWaiting = read(two, 'waiting-B', keepSignal.signal);
  const bCancelled = read(two, 'cancel-B', bSignal.signal);
  expect([aSignal.listeners.size, keepSignal.listeners.size, bSignal.listeners.size]).toEqual([1, 1, 1]);

  await a.cleanup();
  await failure(aWaiting, 'SEARCH_READER_DISPOSED: activation no longer admits search');
  expect([aSignal.listeners.size, keepSignal.listeners.size, bSignal.listeners.size]).toEqual([0, 1, 1]);
  expect(f.reader.queue.map(item => item.job.input.projectId)).toEqual(['waiting-B', 'cancel-B']);
  const cancel = new Error('caller cancelled B');
  bCall.abort(cancel);
  const cancelled = await within(bCancelled.settled, 'waiting caller cancellation');
  expect(cancelled.ok).toBe(false);
  if (!cancelled.ok) expect(cancelled.error).toBe(cancel);
  expect([keepSignal.listeners.size, bSignal.listeners.size]).toEqual([1, 0]);
  expect(f.reader.queue.map(item => item.job.input.projectId)).toEqual(['waiting-B']);

  f.worker.reply(f.worker.sent[0]!.id, output(1));
  expect(await success(running)).toEqual(output(1));
  expect(keepSignal.listeners.size).toBe(0); // removed at dispatch
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['running-B', 'waiting-B']);
  f.worker.reply(f.worker.sent[1]!.id, output(2));
  expect(await success(bWaiting)).toEqual(output(2));
  expect(b.admitting).toBe(true);
});

stateTest('T9 fake: a stalled job keeps waiting; queued and new work refuse until its valid reply', async fixture => {
  const f = fixture({ stallMs: 30 }), activation = f.activation('stall'), binding = f.binding(activation);
  const running = read(binding, 'slow');
  f.worker.ready();
  const tracked = trackedSignal(new AbortController().signal);
  const waiting = read(binding, 'waiting', tracked.signal);
  const outcome = await within(waiting.settled, 'stall refusal'); // resolves when the shortened timer fires
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error('stalled waiting job unexpectedly succeeded');
  expect(outcome.error).toBeInstanceOf(SearchReaderError);
  const reason = (outcome.error as Error).message;
  expect(reason).toMatch(/^SEARCH_READER_STALLED: a search on slow has run \d+ s; new searches resume when it finishes$/);
  expect(binding.status()).toEqual({ state: 'stalled', reason });
  expect(tracked.listeners.size).toBe(0);
  expect(running.state).toBe('pending');
  expect(activation.operations.size).toBe(1);
  expect(() => binding.check()).toThrow(reason);
  await failure(read(binding, 'new-while-stalled'), reason);

  f.worker.reply(f.worker.sent[0]!.id, output(1));
  expect(await success(running)).toEqual(output(1));
  expect(binding.status()).toEqual({ state: 'ready' });
  const next = read(binding, 'after-stall');
  f.worker.reply(f.worker.sent[1]!.id, output(2));
  expect(await success(next)).toEqual(output(2));
  expect(f.spawns).toBe(1);
});

stateTest('T9 fake: aborting a running caller cannot release its custody before the reply', async fixture => {
  const f = fixture(), activation = f.activation('running-cancel'), binding = f.binding(activation);
  const controller = new AbortController(), tracked = trackedSignal(controller.signal), held: boolean[] = [];
  const call = read(binding, 'running', tracked.signal, noCheck, value => held.push(value));
  f.worker.ready();
  expect(tracked.listeners.size).toBe(0);
  expect(held).toEqual([true]);
  expect(activation.operations.size).toBe(1);
  const cancel = new Error('running caller cancelled');
  controller.abort(cancel);
  await Promise.resolve();
  expect(call.state).toBe('pending');
  expect(activation.operations.size).toBe(1);
  expect(held).toEqual([true]);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  const result = await within(call.settled, 'running caller cancellation');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBe(cancel);
  expect(held).toEqual([true, false]);
  await flushMicrotasks();
  expect(activation.operations.size).toBe(0);
});

stateTest('T3/T6 fake: cleanup retains the tool and reader operations; a successor sets up independently', async fixture => {
  const f = fixture(), events: Diagnostic[] = [];
  let complete!: () => void;
  const residualComplete = new Promise<void>(resolve => { complete = resolve; });
  const a = f.activation('draining-A', events, 10, event => { if (event === 'residual-complete') complete(); });
  let resourceClosed = false;
  a.own('source:A', () => { resourceClosed = true; });
  const held: boolean[] = [], bindingA = f.binding(a);
  const signal = AbortSignal.any([a.abort.signal, new AbortController().signal]);
  const running = observe(a.run('tool:file_search', () => bindingA.read(job('A'), signal, noCheck, v => held.push(v))));
  f.worker.ready();
  await a.cleanup();
  expect(running.state).toBe('pending');
  expect(resourceClosed).toBe(false);
  expect(held).toEqual([true]);
  const incomplete = events.find(item => item.event === 'incomplete-drain');
  expect(incomplete).toBeDefined();
  const operations = incomplete!.detail.operations as Array<{ kind: string; leases: string[]; owner: string }>;
  expect(operations.map(item => item.kind).sort()).toEqual(['search-read', 'tool:file_search']);
  expect(operations.every(item => item.owner === a.owner && item.leases.includes('source:A'))).toBe(true);
  expect(operations.find(item => item.kind === 'search-read')!.leases).toContain('search-reader:/fake/A.db');
  expect([...a.registry.residuals.values()].filter(item => item.owner === a.owner)).toHaveLength(2);

  const b = f.activation('draining-B'), bindingB = f.binding(b);
  let bClosed = false;
  b.own('source:B', () => { bClosed = true; });
  const next = read(bindingB, 'B');
  expect(b.admitting).toBe(true);
  expect(next.state).toBe('pending');
  expect(f.reader.queue.map(item => item.job.input.projectId)).toEqual(['B']);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  await failure(running, 'SEARCH_READER_DISPOSED: activation no longer admits search');
  expect(held).toEqual([true, false]);
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['A', 'B']);
  f.worker.reply(f.worker.sent[1]!.id, output(2));
  expect(await success(next)).toEqual(output(2));
  await within(residualComplete, 'residual-complete');
  expect(resourceClosed).toBe(true);
  expect(events.some(item => item.event === 'residual-complete')).toBe(true);
  expect([...a.registry.residuals.values()].filter(item => item.owner === a.owner)).toHaveLength(0);
  expect(bClosed).toBe(false);
  expect(b.admitting).toBe(true);
  expect(f.spawns).toBe(1);
});

stateTest('T5 fake: never-ready refuses queued and later searches without dispatch or quarantine', async fixture => {
  const f = fixture({ readyMs: READY_MS }), activation = f.activation('never-ready'), binding = f.binding(activation);
  const tracked = trackedSignal(new AbortController().signal);
  const call = read(binding, 'never-ready', tracked.signal);
  const queued = read(binding, 'also-waiting');
  expect(f.reader.queue).toHaveLength(2);
  expect(tracked.listeners.size).toBe(1);
  await failure(call, STARTING);
  await failure(queued, STARTING);
  expect(tracked.listeners.size).toBe(0);
  expect(() => binding.check()).toThrow(STARTING);
  await failure(read(binding, 'later'), STARTING);
  expect(binding.status()).toEqual({ state: 'starting', reason: STARTING });
  expect(f.reader.queue).toHaveLength(0);
  expect(activation.operations.size).toBe(0);
  expect(f.worker.sent).toEqual([]);
  expect(f.spawns).toBe(1);
});

stateTest('T5 fake: a late matching ready clears STARTING and the next search succeeds', async fixture => {
  const f = fixture({ readyMs: READY_MS }), binding = f.binding(f.activation('late-ready'));
  await failure(read(binding, 'before-ready'), STARTING); // observe the actual timeout before sending ready
  expect(binding.status()).toEqual({ state: 'starting', reason: STARTING });
  await failure(read(binding, 'still-starting'), STARTING);

  f.worker.ready();
  expect(binding.status()).toEqual({ state: 'ready' });
  expect(f.worker.sent).toEqual([]); // refused jobs are not silently retried
  const next = read(binding, 'after-ready');
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['after-ready']);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  expect(await success(next)).toEqual(output(1));
  expect(binding.status()).toEqual({ state: 'ready' });
  expect(f.spawns).toBe(1);
});

stateTest('T5 fake: a late wrong closure still quarantines without dispatch', async fixture => {
  const f = fixture({ readyMs: READY_MS }), binding = f.binding(f.activation('late-mismatch'));
  await failure(read(binding, 'before-ready'), STARTING);
  f.worker.message({ ready: true, protocol: 1, closure: 'b'.repeat(64) });
  const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (search reader startup identity mismatch); ${RECOVERY}`;
  expect(binding.status()).toEqual({ state: 'quarantined', reason });
  f.worker.ready();
  await failure(read(binding, 'later'), reason);
  expect(f.worker.sent).toEqual([]);
  expect(f.spawns).toBe(1);
});

for (const [label, ready] of [
  ['wrong protocol', { ready: true, protocol: 2, closure: CLOSURE }],
  ['wrong closure', { ready: true, protocol: 1, closure: 'b'.repeat(64) }],
  ['malformed', { ready: false, protocol: 1, closure: CLOSURE }],
] as const) {
  stateTest(`T5 fake: ${label} ready quarantines without dispatch or respawn`, async fixture => {
    const f = fixture(), binding = f.binding(f.activation(`ready-${label}`));
    const call = read(binding, 'ready-mismatch');
    f.worker.message(ready);
    const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (search reader startup identity mismatch); ${RECOVERY}`;
    await failure(call, reason);
    expect(binding.status()).toEqual({ state: 'quarantined', reason });
    await failure(read(binding, 'later'), reason);
    expect(f.worker.sent).toEqual([]);
    expect(f.spawns).toBe(1);
  });
}

stateTest('T5 fake: a constructor throw quarantines without a second spawn', async fixture => {
  const f = fixture({ spawnError: new Error('constructor failed') }), binding = f.binding(f.activation('constructor'));
  const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (search reader could not start: Error: constructor failed); ${RECOVERY}`;
  await failure(read(binding, 'constructor'), reason);
  expect(binding.status()).toEqual({ state: 'quarantined', reason });
  await failure(read(binding, 'later'), reason);
  expect(f.spawns).toBe(1);
});

stateTest('T5 fake: an asynchronous entry-resolution error quarantines before ready', async fixture => {
  const f = fixture(), binding = f.binding(f.activation('entry-error'));
  const call = read(binding, 'entry-error');
  f.worker.error('entry could not be resolved');
  const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (entry could not be resolved); ${RECOVERY}`;
  await failure(call, reason);
  expect(binding.status()).toEqual({ state: 'quarantined', reason });
  f.worker.emit('close');
  expect(binding.status()).toEqual({ state: 'quarantined', reason });
  await failure(read(binding, 'later'), reason);
  expect(f.worker.sent).toEqual([]);
  expect(f.spawns).toBe(1);
});

stateTest('T5 fake: clone failure releases only the unsent job and dispatches the next', async fixture => {
  const f = fixture(), activation = f.activation('clone'), binding = f.binding(activation), held: boolean[] = [];
  const failed = read(binding, 'clone-fails', undefined, noCheck, value => held.push(value));
  const next = read(binding, 'next');
  f.worker.postError = new Error('clone failed');
  f.worker.ready();
  await failure(failed, 'SEARCH_READER_FAILED: could not send search request: Error: clone failed');
  expect(held).toEqual([true, false]);
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['next']);
  expect(binding.status()).toEqual({ state: 'running' });
  f.worker.reply(f.worker.sent[0]!.id, output(2));
  expect(await success(next)).toEqual(output(2));
  expect(binding.status()).toEqual({ state: 'ready' });
  expect(f.spawns).toBe(1);
});

for (const [label, bad] of [
  ['wrong id', (id: number) => ({ id: id + 1, ok: true, output: output(1), ms: 1 })],
  ['wrong failure id', (id: number) => ({ id: id + 1, ok: false, code: 'FILE_SEARCH_ERROR', message: 'bad' })],
  ['malformed success', (id: number) => ({ id, ok: true, output: { result: { results: [], total_matches: 0 } }, ms: 1 })],
  ['malformed winner', (id: number) => ({ id, ok: true, output: { result: { results: [{ file_path: 42 }], total_matches: 1, truncated: false } }, ms: 1 })],
  ['malformed outcomes', (id: number) => ({ id, ok: true, output: { ...output(0), outcomes: [['keyword', 'yes']] }, ms: 1 })],
  ['malformed failure', (id: number) => ({ id, ok: false, code: 123, message: 'bad' })],
] as const) {
  stateTest(`T5 fake: ${label} cannot release running custody`, async fixture => {
    const f = fixture(), a = f.activation(`bad-${label}`), binding = f.binding(a), held: boolean[] = [];
    const call = read(binding, 'bad-reply', undefined, noCheck, value => held.push(value));
    f.worker.ready();
    const id = f.worker.sent[0]!.id;
    f.worker.message(bad(id));
    await failure(call, `SEARCH_READER_FAILED: invalid search reader reply; ${RECOVERY}`);
    const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (invalid search reader reply); ${RECOVERY}`;
    expect(binding.status()).toEqual({ state: 'quarantined', reason });
    expect(held).toEqual([true]);
    expect(a.operations.size).toBe(1);
    f.worker.reply(id, output(1)); // a valid-looking late reply cannot repair quarantine
    expect(held).toEqual([true]);
    expect(a.operations.size).toBe(1);
    await failure(read(binding, 'later'), reason);
    expect(f.spawns).toBe(1);
  });
}

for (const event of ['close', 'error-then-close', 'messageerror'] as const) {
  stateTest(`T3/T5/T6/T11 fake: ${event} refuses the caller but retains the named residual`, async fixture => {
    const f = fixture(), events: Diagnostic[] = [], a = f.activation(`death-${event}`, events, 10);
    let closed = false;
    a.own('source:A', () => { closed = true; });
    const held: boolean[] = [], binding = f.binding(a);
    const running = observe(a.run('tool:file_search', () =>
      binding.read(job('A'), a.abort.signal, noCheck, value => held.push(value))));
    f.worker.ready();
    const id = f.worker.sent[0]!.id;
    const cause = event === 'close' ? 'search reader closed'
      : event === 'messageerror' ? 'search reader sent an unreadable message' : 'fake worker error';
    if (event === 'close') f.worker.emit('close');
    else if (event === 'messageerror') f.worker.emit('messageerror');
    else { f.worker.error(cause); f.worker.emit('close'); }
    await failure(running, `SEARCH_READER_FAILED: ${cause}; ${RECOVERY}`);
    const reason = `SEARCH_READER_UNAVAILABLE: search reader is quarantined (${cause}); ${RECOVERY}`;
    expect(binding.status()).toEqual({ state: 'quarantined', reason });
    expect(held).toEqual([true]);
    expect(a.operations.size).toBe(1); // caller's tool ended; search-read did not
    f.worker.reply(id, output(1));
    expect(held).toEqual([true]);
    await a.cleanup();
    expect(closed).toBe(false);
    const incomplete = events.find(item => item.event === 'incomplete-drain');
    const operations = incomplete?.detail.operations as Array<{ kind: string; owner: string; leases: string[] }> | undefined;
    expect(operations).toBeDefined();
    expect(operations!.map(item => item.kind)).toEqual(['search-read']);
    expect(operations![0]).toMatchObject({ owner: a.owner, leases: ['source:A', 'search-reader:/fake/A.db'] });
    expect([...a.registry.residuals.values()].filter(item => item.owner === a.owner)).toHaveLength(1);

    const b = f.activation('death-successor'), successor = f.binding(b);
    expect(b.admitting).toBe(true); // setup is independent; search remains quarantined
    expect(successor.status()).toEqual({ state: 'quarantined', reason });
    expect(() => successor.check()).toThrow(reason);
    await failure(read(successor, 'B'), reason);
    expect(f.spawns).toBe(1);
  });
}

stateTest('T5 fake: valid success and negative replies release custody and run dispatch/acceptance checks', async fixture => {
  const f = fixture(), a = f.activation('valid-replies'), binding = f.binding(a);
  const held1: boolean[] = [], held2: boolean[] = [], held3: boolean[] = [];
  let checks1 = 0, checks2 = 0, checks3 = 0;
  const first = read(binding, 'success', undefined, () => { checks1++; }, held => held1.push(held));
  const second = read(binding, 'negative', undefined, () => { checks2++; }, held => held2.push(held));
  const third = read(binding, 'reader-negative', undefined, () => { checks3++; }, held => held3.push(held));
  f.worker.ready();
  expect([checks1, checks2, checks3]).toEqual([1, 0, 0]);
  expect([held1, held2, held3]).toEqual([[true], [], []]);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  expect(await success(first)).toEqual(output(1));
  expect([checks1, checks2, checks3]).toEqual([2, 1, 0]);
  expect([held1, held2, held3]).toEqual([[true, false], [true], []]);
  f.worker.message({ id: f.worker.sent[1]!.id, ok: false, code: 'FILE_SEARCH_ERROR', message: 'snapshot failed' });
  const error = await failure(second, 'snapshot failed');
  expect(error).not.toBeInstanceOf(SearchReaderError);
  expect((error as Error & { code: string }).code).toBe('FILE_SEARCH_ERROR');
  expect([checks1, checks2, checks3]).toEqual([2, 2, 1]);
  expect([held1, held2, held3]).toEqual([[true, false], [true, false], [true]]);
  f.worker.message({ id: f.worker.sent[2]!.id, ok: false, code: 'SEARCH_READER_REPLY_LIMIT', message: 'reply too large' });
  const readerError = await failure(third, 'SEARCH_READER_REPLY_LIMIT: reply too large');
  expect(readerError).toBeInstanceOf(SearchReaderError);
  expect((readerError as SearchReaderError).code).toBe('SEARCH_READER_REPLY_LIMIT');
  expect([checks1, checks2, checks3]).toEqual([2, 2, 2]);
  expect([held1, held2, held3]).toEqual([[true, false], [true, false], [true, false]]);
  expect(binding.status()).toEqual({ state: 'ready' });
  await flushMicrotasks();
  expect(a.operations.size).toBe(0);
});

stateTest('T5 fake: dispatch and acceptance rechecks refuse stale results without blocking the next job', async fixture => {
  const f = fixture(), a = f.activation('recheck'), binding = f.binding(a);
  let firstChecks = 0, staleChecks = 0;
  const held: boolean[] = [];
  const first = read(binding, 'revoked-running', undefined, () => {
    if (++firstChecks === 2) throw new Error('acceptance revoked');
  }, value => held.push(value));
  const stale = read(binding, 'revoked-waiting', undefined, () => {
    staleChecks++;
    throw new Error('dispatch revoked');
  });
  const next = read(binding, 'still-admitted');
  f.worker.ready();
  expect(firstChecks).toBe(1);
  f.worker.reply(f.worker.sent[0]!.id, output(1));
  await failure(first, 'acceptance revoked');
  await failure(stale, 'dispatch revoked');
  expect(firstChecks).toBe(2);
  expect(staleChecks).toBe(1);
  expect(held).toEqual([true, false]);
  expect(f.worker.sent.map(item => item.input.projectId)).toEqual(['revoked-running', 'still-admitted']);
  f.worker.reply(f.worker.sent[1]!.id, output(3));
  expect(await success(next)).toEqual(output(3));
});
