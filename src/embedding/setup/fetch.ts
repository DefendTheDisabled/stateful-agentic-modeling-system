/** One pinned download (CP-stm-097 §5.6): streamed to `<destination>.part`, resumable, redirect-checked, then verified
 * and renamed. The pinned size and digest — not the host — authenticate the bytes, so there is no host allow-list.
 *
 * Proxy: this module passes no `proxy` option and reads no environment variable. On the service's Bun (1.4.2) `fetch`
 * itself applies HTTPS_PROXY to https URLs and NO_PROXY (host, .suffix or *) from the environment the process started
 * with — each hop of our manual redirects, HTTP CONNECT, Basic credentials from the proxy URL sent to the proxy only
 * (T-FETCH-6). HTTP_PROXY, ALL_PROXY and later `process.env` changes are not applied to https requests. A refused tunnel
 * arrives as an ordinary 407/502 response and an unreachable or unsupported (socks) proxy as a TypeError that names a
 * code, never the proxy URL; this module maps every one of them to a fixed cause and never reads or logs a credential. */
import { open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';

export type FetchFailureCause = 'source_mismatch' | 'source_unavailable' | 'proxy_refused' | 'network' | 'insufficient_space' | 'integrity_mismatch';
/** The message is the cause code only: raw error text can contain a proxy URL with credentials. */
export class SetupFetchError extends Error {
  constructor(readonly cause: FetchFailureCause) {
    super(cause);
    this.name = 'SetupFetchError';
  }
}
export interface DownloadTarget { readonly url: string; readonly bytes: number; readonly sha256: string }
export interface DownloadOptions {
  readonly signal?: AbortSignal;
  /** Bytes of this file now on disk (partial included); for progress records. Called when a body starts and ends and
   * otherwise at most every 250 ms, never once per chunk. */
  readonly onBytes?: (done: number) => void;
  /** Whole-file digest check supplied by the job (it calls SAMS's existing verifier). */
  readonly verify: (path: string) => Promise<boolean>;
  // Test seams; production passes none of these.
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Opens the `.part` file: 'a' to resume (append), 'w' to start from zero (truncate). */
  readonly openFile?: (path: string, flags: 'a' | 'w') => Promise<Pick<FileHandle, 'write' | 'close'>>;
  readonly headerTimeoutMs?: number;
  readonly stallTimeoutMs?: number;
  readonly retryDelaysMs?: readonly number[];
  /** Test-only trust for a local HTTPS fixture. */
  readonly tls?: { readonly ca?: string };
}

const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const PROGRESS_INTERVAL_MS = 250;
const mismatch = () => new SetupFetchError('source_mismatch');

/** `reference` may be relative to `base`. Only https without user information can be a source: a URL with
 * credentials would put them in a request header, and a scheme downgrade would expose the transfer. */
function sourceUrl(reference: string, base?: string): string {
  let url: URL;
  try { url = new URL(reference, base); } catch { throw mismatch(); }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw mismatch();
  return url.href;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sizeOf(path: string): Promise<number | null> {
  try { return (await stat(path)).size; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
const remove = (path: string) => unlink(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });

/** A full disk keeps the partial for a later resume; any other file-system error is not this module's to classify. */
async function writeAll(file: Pick<FileHandle, 'write'>, chunk: Uint8Array): Promise<void> {
  try {
    for (let done = 0; done < chunk.length;) done += (await file.write(chunk, done, chunk.length - done)).bytesWritten;
  } catch (error) {
    if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new SetupFetchError('insufficient_space');
    throw error;
  }
}

interface Attempt {
  readonly target: DownloadTarget;
  readonly partial: string;
  readonly have: number;
  readonly options: DownloadOptions;
  readonly report: (done: number, force?: boolean) => void;
  /** Set once this attempt has written a byte, even if it later fails. */
  wrote: boolean;
}
type Outcome = 'done' | 'retry' | 'unsatisfiable';

/** Follows at most five redirects by hand, checking every hop. Each hop gets its own header deadline. */
async function request(url: string, attempt: Attempt, ctl: AbortController, arm: (ms: number) => void, disarm: () => void): Promise<Response> {
  const { options, have } = attempt;
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
  if (have > 0) headers.Range = `bytes=${have}-`;
  for (let followed = 0; ; followed++) {
    arm(options.headerTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    let response: Response;
    try {
      // decompress:false — the pinned digest covers the bytes as sent. Bun otherwise decodes a body labelled with a
      // Content-Encoding even though we asked for identity: a gzip-labelled proxy or portal error page then makes the
      // body stream throw and Bun print "Decompression error" on stderr. The label itself is refused below.
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual', decompress: false, signal: ctl.signal, ...(options.tls ? { tls: options.tls } : {}) });
    } finally { disarm(); }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    void response.body?.cancel().catch(() => {});
    if (followed === MAX_REDIRECTS) throw mismatch();
    const location = response.headers.get('location');
    if (!location) throw new SetupFetchError('source_unavailable');
    url = sourceUrl(location, url);
  }
}

/** One request and, if it is accepted, one pass over its body. Resolves to what the caller should do next; throws
 * only the caller's abort reason, a refusal, a full disk or a local file-system error. */
async function attempt(a: Attempt): Promise<Outcome> {
  const { target, options } = a, { signal } = options;
  const ctl = new AbortController();
  const relay = () => ctl.abort(signal!.reason);
  signal?.addEventListener('abort', relay, { once: true });
  if (signal?.aborted) relay();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), ms); };
  const disarm = () => clearTimeout(timer);
  /** Our own timeouts, connection errors and a body that ends short all retry; the caller's abort always wins. */
  const failed = (error: unknown): 'retry' => {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof SetupFetchError) throw error;
    return 'retry';
  };
  try {
    let response: Response;
    try { response = await request(target.url, a, ctl, arm, disarm); } catch (error) { return failed(error); }
    const refuse = (error: SetupFetchError): never => { void response.body?.cancel().catch(() => {}); throw error; };
    const { status, headers } = response;
    if (status !== 200 && status !== 206) {
      void response.body?.cancel().catch(() => {});
      if (status === 416) return 'unsatisfiable';
      if (status === 408 || status === 429 || status >= 500) return 'retry';
      // A refused CONNECT arrives as a 407 response: wrong Basic credentials, or an NTLM/Negotiate proxy. Not retried.
      if (status === 407) throw new SetupFetchError('proxy_refused');
      throw new SetupFetchError('source_unavailable');
    }
    const encoding = headers.get('content-encoding')?.trim().toLowerCase();
    if (encoding && encoding !== 'identity') refuse(mismatch());
    if (status === 200) {
      const length = headers.get('content-length')?.trim() ?? '';
      if (!/^\d+$/.test(length) || Number(length) !== target.bytes) refuse(mismatch());
    } else if (headers.get('content-range')?.trim().toLowerCase() !== `bytes ${a.have}-${target.bytes - 1}/${target.bytes}`) refuse(mismatch());

    const reader = response.body?.getReader();
    if (!reader) return 'retry';
    // A 200 answers a ranged request with the whole file: restart from zero rather than append to the partial.
    const file = await (options.openFile ?? open)(a.partial, status === 206 ? 'a' : 'w');
    let done = status === 206 ? a.have : 0;
    a.report(done, true);
    try {
      for (;;) {
        signal?.throwIfAborted();
        arm(options.stallTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try { chunk = await reader.read(); } catch (error) { return failed(error); } finally { disarm(); }
        if (chunk.done) break;
        if (done + chunk.value.length > target.bytes) throw mismatch();
        await writeAll(file, chunk.value);
        done += chunk.value.length;
        a.wrote = true;
        a.report(done);
      }
    } finally {
      void reader.cancel().catch(() => {});
      await file.close();
    }
    a.report(done, true);
    return done === target.bytes ? 'done' : 'retry';
  } finally {
    disarm();
    signal?.removeEventListener('abort', relay);
  }
}

/** Downloads target.url to `${destination}.part`, resuming an existing partial, then verifies and renames it to destination.
 *
 * Retries: a failed attempt (stall, short body, connection error, retryable status, header timeout) waits 5 s, 30 s,
 * then 120 s before the next; a fourth consecutive failure ends in `network` with the partial kept. Implementation
 * choice: an attempt that wrote any byte resets that count, so a slow link that stalls now and then still finishes an
 * 8 GB file — progress, not elapsed time, is what the budget measures, and there is no total deadline.
 * A complete file that fails `verify` is deleted and fetched once more from zero; a second failure ends in
 * `integrity_mismatch`. An existing destination that fails `verify` counts as the first failure.
 * The caller's abort reason is rethrown unwrapped and the partial stays. */
export async function downloadVerified(target: DownloadTarget, destination: string, options: DownloadOptions): Promise<void> {
  const { signal } = options, partial = `${destination}.part`;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? abortableSleep;
  sourceUrl(target.url);
  let lastReport = 0;
  const report = (done: number, force = false) => {
    const now = Date.now();
    if (force || now - lastReport >= PROGRESS_INTERVAL_MS) { lastReport = now; options.onBytes?.(done); }
  };
  let mismatches = 0, failures = 0, rangeRestarted = false;

  signal?.throwIfAborted();
  if (await sizeOf(destination) !== null) {
    if (await options.verify(destination)) return;
    await remove(destination);
    await remove(partial);
    mismatches = 1;
  }
  for (;;) {
    signal?.throwIfAborted();
    const have = await sizeOf(partial) ?? 0;
    if (have > target.bytes) { await remove(partial); continue; }
    if (have === target.bytes) {
      // Only a complete file is ever verified; a partial is never trusted.
      if (await options.verify(partial)) { await rename(partial, destination); return; }
      await remove(partial);
      if (++mismatches > 1) throw new SetupFetchError('integrity_mismatch');
      continue;
    }
    const current: Attempt = { target, partial, have, options, report, wrote: false };
    const outcome = await attempt(current);
    if (outcome === 'done') continue;
    if (outcome === 'unsatisfiable') {
      // The server cannot serve the range we hold; start over once, and refuse a source that says it twice.
      if (rangeRestarted) throw mismatch();
      rangeRestarted = true;
      await remove(partial);
      continue;
    }
    if (current.wrote) failures = 0;
    if (failures >= delays.length) throw new SetupFetchError('network');
    await sleep(delays[failures++]!, signal);
  }
}
