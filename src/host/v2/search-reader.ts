import { samsDebug } from '../../core/debug.js';
import type { Activation } from './activation.js';
import { SEARCH_READER_CLOSURE } from './search-reader-identity.js';
import type { ReaderOutputFor, SearchReaderJob, SearchReaderReply, SearchReaderRequest } from './search-reader-worker.js';

export class SearchReaderError extends Error {
  constructor(readonly code: string, detail: string) { super(`${code}: ${detail}`); }
}
const unavailable = (cause: string) => new SearchReaderError('SEARCH_READER_UNAVAILABLE', cause);
const recovery = 'a coordinated service restart restores search';
const disposed = () => new SearchReaderError('SEARCH_READER_DISPOSED', 'activation no longer admits search');
type ReaderState = 'absent' | 'starting' | 'ready' | 'running' | 'stalled' | 'quarantined';
export type SearchReaderStatus = { state: ReaderState | 'incompatible'; reason?: string };
type Check = () => void;
type Custody = (held: boolean) => void;
export interface SearchReaderBinding {
  status(): SearchReaderStatus;
  check(): void;
  read<Job extends SearchReaderJob>(job: Job, signal: AbortSignal, check: Check, custody?: Custody): Promise<ReaderOutputFor<Job>>;
}
interface Pending {
  activation: Activation; job: SearchReaderJob; signal: AbortSignal; check: Check; custody?: Custody;
  resolve: (value: ReaderOutputFor<SearchReaderJob>) => void; reject: (error: unknown) => void; abort: () => void;
}
type WorkerPeer = Pick<Worker, 'addEventListener' | 'postMessage'>;
const makeWorker = (): WorkerPeer => new Worker(new URL('./search-reader-worker.ts', import.meta.url).href, { ref: false });

/** Validate the envelope before treating any message as evidence that a handle closed. */
function validReply(value: unknown, id: number, kind: SearchReaderJob['kind']): value is SearchReaderReply {
  const row = value as SearchReaderReply | null;
  if (!row || row.id !== id) return false;
  if (row.ok === false) return typeof row.code === 'string' && typeof row.message === 'string'
    && (row.name === undefined || typeof row.name === 'string');
  if (row.ok !== true || !Number.isFinite(row.ms) || row.ms < 0) return false;
  const out = row.output;
  if (!out || typeof out !== 'object') return false;
  if (kind === 'session-home') {
    if (!('results' in out) || !Array.isArray(out.results)) return false;
    const { indexScope, scope, meaning_skipped: loss } = out;
    return (indexScope === null || (indexScope?.state === 'partial'
      && (indexScope.pending_sessions === null || Number.isSafeInteger(indexScope.pending_sessions))))
      && (scope === undefined || (!!scope && ['filter', 'boundary', 'overfetch'].includes(scope.variant)
        && typeof scope.allOwn === 'boolean' && Number.isFinite(scope.proofMs) && scope.proofMs >= 0))
      && (loss === undefined || (!!loss && typeof loss.reason === 'string'))
      && out.results.every(winner => winner && typeof winner.session_id === 'string' && Number.isSafeInteger(winner.message_index)
        && typeof winner.role === 'string' && typeof winner.content_excerpt === 'string' && Number.isFinite(winner.score)
        && ['keyword', 'semantic', 'both'].includes(winner.match_type));
  }
  if (!('result' in out)) return false;
  const { result, outcomes } = out;
  return !!result && Array.isArray(result.results) && Number.isSafeInteger(result.total_matches) && typeof result.truncated === 'boolean'
    && result.results.every(winner => winner && typeof winner.file_path === 'string' && typeof winner.project_id === 'string'
      && typeof winner.chunk_content === 'string' && Number.isFinite(winner.score))
    && (outcomes === undefined || (Array.isArray(outcomes) && outcomes.every(entry => Array.isArray(entry) && entry.length === 2
      && (entry[0] === 'keyword' || entry[0] === 'meaning') && typeof entry[1] === 'boolean')));
}

/** One read at a time. Caller failure and custody release are different events. */
export class SearchReader {
  readonly schema = 1;
  readonly protocol = 1;
  readonly queue: Pending[] = [];
  worker?: WorkerPeer;
  running?: { pending: Pending; id: number; release: () => void; began: number };
  #state: ReaderState = 'absent';
  #serial = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #refusal?: SearchReaderError;

  constructor(readonly closure = SEARCH_READER_CLOSURE, private readonly spawn = makeWorker,
    private readonly readyMs = 10_000, private readonly stallMs = 120_000) {}

  status(): SearchReaderStatus {
    return { state: this.#state, ...(this.#refusal ? { reason: this.#refusal.message } : {}) };
  }

  check(activation: Activation): void {
    if (!activation.admitting) throw disposed();
    if (this.#refusal) throw this.#refusal;
    if (this.queue.length >= 16) throw new SearchReaderError('SEARCH_READER_BUSY', '16 searches are already waiting (limit 16); retry shortly');
  }

  submit(activation: Activation, job: SearchReaderJob, signal: AbortSignal, check: Check, custody?: Custody): Promise<ReaderOutputFor<SearchReaderJob>> {
    return new Promise((resolve, reject) => {
      this.check(activation);
      signal.throwIfAborted();
      const pending: Pending = { activation, job, signal, check, custody, resolve, reject, abort: () => {
        const index = this.queue.indexOf(pending);
        if (index < 0) return;
        this.queue.splice(index, 1);
        signal.removeEventListener('abort', pending.abort);
        reject(activation.admitting ? signal.reason : disposed());
      } };
      signal.addEventListener('abort', pending.abort, { once: true });
      this.queue.push(pending);
      if (this.#state === 'absent') this.#start();
      this.#dispatch();
    });
  }

  #start(): void {
    this.#state = 'starting';
    try {
      const worker = this.worker = this.spawn();
      worker.addEventListener('message', event => { if (this.worker === worker) this.#message(event.data); });
      worker.addEventListener('error', event => this.#quarantine(event.message || 'search reader stopped with an error'));
      worker.addEventListener('messageerror', () => this.#quarantine('search reader sent an unreadable message'));
      worker.addEventListener('close', () => this.#quarantine('search reader closed'));
      this.#timer = setTimeout(() => {
        if (this.#state !== 'starting') return;
        // Bound caller waiting, not startup: no job or database handle is in flight.
        this.#refusal = new SearchReaderError('SEARCH_READER_STARTING',
          `the search reader has not finished starting after ${this.readyMs / 1_000} s; retry shortly`);
        this.#rejectQueue(this.#refusal);
      }, this.readyMs);
    } catch (error) { this.#quarantine(`search reader could not start: ${String(error)}`); }
  }

  #rejectQueue(error: SearchReaderError): void {
    for (const pending of this.queue.splice(0)) {
      pending.signal.removeEventListener('abort', pending.abort);
      pending.reject(error);
    }
  }

  #quarantine(cause: string): void {
    if (this.#state === 'quarantined') return;
    clearTimeout(this.#timer);
    this.#state = 'quarantined';
    this.#refusal = unavailable(`search reader is quarantined (${cause}); ${recovery}`);
    this.#rejectQueue(this.#refusal);
    // Keep the custody operation and the source connection if no valid reply proved release.
    this.running?.pending.reject(new SearchReaderError('SEARCH_READER_FAILED', `${cause}; ${recovery}`));
  }

  #dispatch(): void {
    while (this.#state === 'ready' && this.queue.length) {
      const pending = this.queue.shift()!;
      const { activation, job, signal, check, custody } = pending;
      signal.removeEventListener('abort', pending.abort);
      try {
        if (!activation.admitting) throw disposed();
        signal.throwIfAborted();
        check();
      } catch (error) { pending.reject(error); continue; }
      let done!: () => void;
      const closed = new Promise<void>(resolve => { done = resolve; });
      void activation.run('search-read', () => closed, [`search-reader:${job.db.path}`]);
      custody?.(true);
      const release = () => { custody?.(false); done(); };
      const id = ++this.#serial, began = performance.now();
      this.running = { pending, id, release, began };
      this.#state = 'running';
      try {
        const wire: SearchReaderRequest = { ...job, id, protocol: 1, debug: { enabled: samsDebug.enabled, verbose: samsDebug.verbose } };
        this.worker!.postMessage(wire);
      } catch (error) {
        this.running = undefined;
        this.#state = 'ready';
        release();
        pending.reject(new SearchReaderError('SEARCH_READER_FAILED', `could not send search request: ${String(error)}`));
        continue;
      }
      this.#timer = setTimeout(() => {
        this.#state = 'stalled';
        this.#refusal = new SearchReaderError('SEARCH_READER_STALLED',
          `a search on ${job.input.projectId} has run ${Math.floor((performance.now() - began) / 1000)} s; new searches resume when it finishes`);
        this.#rejectQueue(this.#refusal);
      }, this.stallMs);
    }
  }

  #message(value: unknown): void {
    if (this.#state === 'quarantined') return;
    if (this.#state === 'starting') {
      const ready = value as { protocol?: unknown; closure?: unknown; ready?: unknown } | null;
      if (ready?.ready !== true || ready.protocol !== this.protocol || ready.closure !== this.closure) {
        this.#quarantine('search reader startup identity mismatch'); return;
      }
      clearTimeout(this.#timer);
      this.#state = 'ready'; this.#refusal = undefined;
    } else {
      const running = this.running;
      if (!running || !validReply(value, running.id, running.pending.job.kind)) { this.#quarantine('invalid search reader reply'); return; }
      clearTimeout(this.#timer);
      this.running = undefined;
      this.#state = 'ready'; this.#refusal = undefined;
      running.release();
      const { pending } = running;
      try {
        if (!pending.activation.admitting) throw disposed();
        pending.signal.throwIfAborted();
        pending.check();
        if (!value.ok) throw value.code.startsWith('SEARCH_READER_') ? new SearchReaderError(value.code, value.message)
          : Object.assign(new Error(value.message), { code: value.code, ...(value.name === undefined ? {} : { name: value.name }) });
        pending.resolve(value.output);
      } catch (error) { pending.reject(error); }
    }
    this.#dispatch();
  }
}

export const SEARCH_READER_SLOT = Symbol.for('dtd.sams.v2.search-reader.v1');
export function missingSearchReader(): SearchReaderBinding {
  const reason = unavailable('native search reader binding is missing');
  return { status: () => ({ state: 'incompatible', reason: reason.message }), check: () => { throw reason; }, read: async () => { throw reason; } };
}

/** Called by capabilities at setup, never at module load. A different copy cannot replace the incumbent. */
export function bindSearchReader(activation: Activation, reader?: SearchReader, closure = SEARCH_READER_CLOSURE): SearchReaderBinding {
  const realm = globalThis as typeof globalThis & { [SEARCH_READER_SLOT]?: SearchReader };
  const slot = reader ?? (realm[SEARCH_READER_SLOT] ??= new SearchReader(closure));
  if (slot.schema !== 1 || slot.protocol !== 1 || slot.closure !== closure) {
    const error = unavailable(`another SAMS build (protocol ${slot.protocol}, closure ${slot.closure?.slice(0, 12)}) owns this service's search reader; ${recovery} with one build`);
    return { status: () => ({ state: 'incompatible', reason: error.message }), check: () => { throw error; }, read: async () => { throw error; } };
  }
  return { status: () => slot.status(), check: () => slot.check(activation),
    // The reply validator checks the running job's kind before resolving this promise.
    read: <Job extends SearchReaderJob>(job: Job, signal: AbortSignal, check: Check, custody?: Custody) =>
      slot.submit(activation, job, signal, check, custody) as Promise<ReaderOutputFor<Job>> };
}
