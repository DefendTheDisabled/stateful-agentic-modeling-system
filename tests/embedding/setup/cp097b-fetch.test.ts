/** Author: Assistant-Sonnet 2026-11-20T15:25-06:00 — CP-stm-097 T-FETCH-1..6: the pinned downloader against a local
 * HTTPS fixture. The origin is a raw TLS responder, not a framework server, so a test can send exactly the malformed
 * response it needs (a short body, a wrong length, a stall). Delays and timeouts are tiny through the module's seams.
 * The fixture certificate is test-only; tests/fixtures/cp097b/README.md says how it was made. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createConnection, createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from 'node:tls';
import { SetupFetchError, downloadVerified, type DownloadOptions, type DownloadTarget } from '../../../src/embedding/setup/fetch.js';

const fixtures = join(import.meta.dir, '../../fixtures/cp097b');
const cert = readFileSync(join(fixtures, 'localhost-cert.pem'), 'utf8'), key = readFileSync(join(fixtures, 'localhost-key.pem'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'cp097b-fetch-'));
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ purpose: 'synthetic download fixtures only', pid: process.pid, created: new Date().toISOString() }));

// ---- a raw HTTPS/1.1 origin: every response is `Connection: close`, written exactly as the handler says ----
interface Req { method: string; path: string; headers: Record<string, string | undefined> }
interface Io { head(status: number, headers?: Record<string, string | number>): void; write(chunk: Uint8Array | string): void; end(): void; destroy(): void }
type Handler = (req: Req, io: Io, index: number) => void | Promise<void>;
const STATUS: Record<number, string> = { 200: 'OK', 206: 'Partial Content', 302: 'Found', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 408: 'Request Timeout', 410: 'Gone', 416: 'Range Not Satisfiable', 429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable' };
const parseHeaders = (lines: string[]) => Object.fromEntries(lines.map(h => { const i = h.indexOf(':'); return [h.slice(0, i).toLowerCase(), h.slice(i + 1).trim()]; }));
const ioFor = (socket: TLSSocket): Io => ({
  head: (status, headers = {}) => void socket.write([`HTTP/1.1 ${status} ${STATUS[status] ?? 'Status'}`, 'Connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n')),
  write: chunk => void socket.write(chunk),
  end: () => void socket.end(),
  destroy: () => void socket.destroy(),
});
const origin = { port: 0, log: [] as Req[], handler: (() => {}) as Handler };
const sockets = new Set<TLSSocket>();
let originServer: TlsServer;
beforeAll(async () => {
  originServer = createTlsServer({ cert, key }, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffered = '';
    socket.on('data', chunk => {
      buffered += chunk.toString('latin1');
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) return;
      const [line = '', ...rest] = buffered.slice(0, end).split('\r\n');
      buffered = '';
      const [method = '', path = ''] = line.split(' ');
      const req = { method, path, headers: parseHeaders(rest) };
      origin.log.push(req);
      Promise.resolve(origin.handler(req, ioFor(socket), origin.log.length - 1)).catch(() => socket.destroy());
    });
  });
  originServer.on('tlsClientError', () => {});
  await new Promise<void>(resolve => originServer.listen(0, '127.0.0.1', resolve));
  origin.port = (originServer.address() as AddressInfo).port;
});
afterAll(() => {
  for (const socket of sockets) socket.destroy();
  originServer.close();
  rmSync(root, { recursive: true, force: true });
});

const payload = randomBytes(48 * 1024);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sleeps: number[] = [];
const fakeSleep = async (ms: number, signal?: AbortSignal) => { signal?.throwIfAborted(); sleeps.push(ms); };
const serveFull: Handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length }); io.write(payload); io.end(); };
/** Serves `body` whole, or from `Range: bytes=N-` as a 206. */
const serveBody = (body: Uint8Array): Handler => (req, io) => {
  const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  if (!range) { io.head(200, { 'Content-Length': body.length }); io.write(body); return io.end(); }
  const from = Number(range[1]);
  io.head(206, { 'Content-Length': body.length - from, 'Content-Range': `bytes ${from}-${body.length - 1}/${body.length}` });
  io.write(body.subarray(from)); io.end();
};
const serveRanged = serveBody(payload);
/** Sends `bytes` of the response body and then neither more nor a close: the client sees a stall. */
const sendThenHold = (io: Io, status: number, from: number, bytes: number) => {
  io.head(status, status === 206
    ? { 'Content-Length': payload.length - from, 'Content-Range': `bytes ${from}-${payload.length - 1}/${payload.length}` }
    : { 'Content-Length': payload.length });
  if (bytes > 0) io.write(payload.subarray(from, from + bytes));
};
/** A response body that records its cancellation. Its cancel takes `delayMs` to finish, so a cancel nobody waits for is
 * still unfinished when the download settles; with `hang` it never finishes at all. The stream stays open after its
 * chunks, as a body still in flight does. */
function trackedBody(options: { delayMs?: number; hang?: boolean; chunks?: Uint8Array[] } = {}) {
  const state = { cancelled: false, cancelCalls: 0 };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of options.chunks ?? [new Uint8Array(10)]) controller.enqueue(chunk); },
    async cancel() {
      state.cancelCalls++;
      if (options.hang) return new Promise<void>(() => {});
      await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 150));
      state.cancelled = true;
    },
  });
  return { body, state };
}
/** A fetch whose answers the test composes; the real `preconnect` keeps it a `typeof fetch`. */
const fakeFetch = (respond: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  Object.assign(async (input: string | URL | Request, init?: RequestInit) => respond(String(input), init), { preconnect: fetch.preconnect }) as unknown as typeof fetch;

let dir = '', dest = '', part = '';
beforeEach(() => {
  dir = mkdtempSync(join(root, 'd-'));
  dest = join(dir, 'file.bin'); part = `${dest}.part`;
  origin.log.length = 0; origin.handler = serveRanged; sleeps.length = 0;
});
const url = (path = '/file.bin') => `https://localhost:${origin.port}${path}`;
const target = (path?: string): DownloadTarget => ({ url: url(path), bytes: payload.length, sha256: digest(payload) });
const verify = async (path: string) => digest(readFileSync(path)) === digest(payload);
const run = (over: Partial<DownloadOptions> = {}, t: DownloadTarget = target()) =>
  downloadVerified(t, dest, { verify, tls: { ca: cert }, sleep: fakeSleep, retryDelaysMs: [11, 22, 33], headerTimeoutMs: 3_000, stallTimeoutMs: 2_000, ...over });
const failure = async (promise: Promise<unknown>): Promise<SetupFetchError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(SetupFetchError);
  return error as SetupFetchError;
};
const causeOf = async (promise: Promise<unknown>) => (await failure(promise)).cause;
const downloaded = () => expect(readFileSync(dest).equals(payload)).toBe(true);
const FORBIDDEN = ['cookie', 'authorization', 'proxy-authorization', 'referer'];
const expectCleanRequests = () => { for (const { headers } of origin.log) { for (const h of FORBIDDEN) expect(headers[h]).toBeUndefined(); expect(headers['accept-encoding']).toBe('identity'); } };

describe('T-FETCH-1 downloading and resuming', () => {
  test('a fresh download verifies and renames; the request carries only the allowed headers; progress ends at the full size', async () => {
    const progress: number[] = [];
    await run({ onBytes: n => progress.push(n) });
    downloaded();
    expect(existsSync(part)).toBe(false);
    expect(origin.log).toHaveLength(1);
    expect(origin.log[0]!.headers.range).toBeUndefined();
    expectCleanRequests();
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(payload.length);
  });

  test('a partial resumes with a ranged request and the 206 is appended; progress starts at the partial', async () => {
    writeFileSync(part, payload.subarray(0, 1000));
    const progress: number[] = [];
    await run({ onBytes: n => progress.push(n) });
    expect(origin.log[0]!.headers.range).toBe('bytes=1000-');
    downloaded();
    expect(progress[0]).toBe(1000);
  });

  test('a 200 after a Range restarts from zero: the partial is truncated, not appended to', async () => {
    origin.handler = serveFull;
    writeFileSync(part, Buffer.alloc(1000, 7));
    await run();
    expect(origin.log).toHaveLength(1); // appending would leave an oversize partial and cost a second request
    expect(origin.log[0]!.headers.range).toBe('bytes=1000-');
    downloaded();
  });

  test('a partial of exactly the pinned size is verified without any request (so a 416 at full size is never provoked)', async () => {
    writeFileSync(part, payload);
    await run();
    expect(origin.log).toHaveLength(0);
    downloaded();
  });

  test('a 416 for a partial below full size discards it and restarts once from zero', async () => {
    origin.handler = (req, io, n) => req.headers.range ? (io.head(416, { 'Content-Range': `bytes */${payload.length}`, 'Content-Length': 0 }), io.end()) : serveFull(req, io, n);
    writeFileSync(part, payload.subarray(0, 1000));
    await run();
    expect(origin.log.map(r => r.headers.range)).toEqual(['bytes=1000-', undefined]);
    downloaded();
  });

  test('a second 416 is a source mismatch', async () => {
    origin.handler = (_req, io) => { io.head(416, { 'Content-Length': 0 }); io.end(); };
    writeFileSync(part, payload.subarray(0, 1000));
    expect(await causeOf(run())).toBe('source_mismatch');
    expect(origin.log).toHaveLength(2);
  });

  test('a partial larger than the pinned size is deleted and the download starts from zero', async () => {
    writeFileSync(part, Buffer.alloc(payload.length + 10, 1));
    await run();
    expect(origin.log[0]!.headers.range).toBeUndefined();
    downloaded();
  });

  test('an existing destination that verifies is left alone and nothing is requested', async () => {
    writeFileSync(dest, payload);
    writeFileSync(part, 'stale partial');
    await run();
    expect(origin.log).toHaveLength(0);
    expect(readFileSync(part, 'utf8')).toBe('stale partial');
  });
});

describe('T-FETCH-2 responses the pins do not allow', () => {
  test('a Content-Range that is not exactly N-(size-1)/size is refused and the partial is untouched', async () => {
    origin.handler = (_req, io) => { io.head(206, { 'Content-Length': payload.length - 999, 'Content-Range': `bytes 999-${payload.length - 1}/${payload.length}` }); io.write(payload.subarray(999)); io.end(); };
    writeFileSync(part, payload.subarray(0, 1000));
    expect(await causeOf(run())).toBe('source_mismatch');
    expect(statSync(part).size).toBe(1000);
  });

  test('a 206 body that runs past the pinned size is a source mismatch and nothing beyond the pinned size is written', async () => {
    origin.handler = (_req, io) => {
      io.head(206, { 'Content-Range': `bytes 1000-${payload.length - 1}/${payload.length}` }); // no Content-Length: the body runs to the close
      io.write(payload.subarray(1000)); io.write(Buffer.alloc(100, 9)); io.end();
    };
    writeFileSync(part, payload.subarray(0, 1000));
    expect(await causeOf(run())).toBe('source_mismatch');
    expect(statSync(part).size).toBeLessThanOrEqual(payload.length);
    expect(origin.log).toHaveLength(1);
  });

  test('a 200 whose Content-Length is not the pinned size is refused', async () => {
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length - 1 }); io.write(payload.subarray(0, payload.length - 1)); io.end(); };
    expect(await causeOf(run())).toBe('source_mismatch');
    expect(existsSync(part)).toBe(false);
  });

  test('a 200 with no Content-Length is refused', async () => {
    origin.handler = (_req, io) => { io.head(200); io.write(payload); io.end(); };
    expect(await causeOf(run())).toBe('source_mismatch');
  });

  test('a Content-Encoding other than identity is refused — even on a small body that arrives with the headers; identity is accepted', async () => {
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length, 'Content-Encoding': 'gzip' }); io.write(payload); io.end(); };
    expect(await causeOf(run())).toBe('source_mismatch');
    // A tiny error page labelled gzip, as a proxy or portal would send: refused at once, with one request and no retry.
    origin.log.length = 0;
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': 2, 'Content-Encoding': 'gzip' }); io.write('ok'); io.end(); };
    expect(await causeOf(run())).toBe('source_mismatch');
    expect(origin.log).toHaveLength(1);
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length, 'Content-Encoding': 'identity' }); io.write(payload); io.end(); };
    await run();
    downloaded();
  });

  test('a gzip-labelled body is refused without Bun decoding it (nothing on stderr)', async () => {
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length, 'Content-Encoding': 'gzip' }); io.write(payload); io.end(); };
    const output = await child({}, url('/file.bin'));
    expect(output.result.cause).toBe('source_mismatch');
    expect(output.stderr).not.toContain('Decompression error');
  }, 30_000);

  test('a body that ends short is an incomplete transfer: it resumes from what reached the disk, and is never accepted as complete', async () => {
    const half = payload.length / 2;
    origin.handler = (req, io, n) => {
      if (n > 0) return serveRanged(req, io, n);
      io.head(200, { 'Content-Length': payload.length }); io.write(payload.subarray(0, half)); io.end();
    };
    await run();
    expect(origin.log).toHaveLength(2);
    // Bun hands over the bytes received before an early close or drops them depending on a race with the first read
    // (seen both ways), so the resume point may be anywhere up to the half that was sent, none included.
    const resumedAt = Number(/^bytes=(\d+)-$/.exec(origin.log[1]!.headers.range ?? 'bytes=0-')![1]);
    expect(resumedAt).toBeLessThanOrEqual(half);
    expect(sleeps).toEqual([11]);
    downloaded();
  });

  test('a body that is always empty ends in network after the three waits, with no file', async () => {
    origin.handler = (_req, io) => { io.head(200, { 'Content-Length': payload.length }); io.end(); };
    expect(await causeOf(run())).toBe('network');
    expect(sleeps).toEqual([11, 22, 33]);
    expect(existsSync(dest)).toBe(false);
  });

  test.each([[404, 'source_unavailable'], [410, 'source_unavailable'], [403, 'source_unavailable'], [400, 'source_unavailable'], [407, 'proxy_refused']] as const)('status %d is %s without a retry', async (status, cause) => {
    origin.handler = (_req, io) => { io.head(status, { 'Content-Length': 0 }); io.end(); };
    expect(await causeOf(run())).toBe(cause);
    expect(origin.log).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  // Bun 1.4.4 throws a proxy's refused CONNECT instead of returning it as a response (Bun 1.4.2, covered just above
  // and by T-FETCH-6): an Error with code ERR_PROXY_TUNNEL, the numeric status, statusText and headers, observed on
  // 1.4.4 for 407, 403 and 502. It is classified by that status exactly as the response would be.
  const tunnelError = (status: number, code: unknown = 'ERR_PROXY_TUNNEL') =>
    Object.assign(new Error(`Proxy refused to open a tunnel: ${status}`), { code, status, statusText: '', headers: new Headers() });
  test.each([[407, 'proxy_refused'], [403, 'source_unavailable']] as const)('a thrown tunnel refusal with status %d (Bun 1.4.4) is %s without a retry', async (status, cause) => {
    let calls = 0;
    expect(await causeOf(run({ fetchImpl: fakeFetch(() => { calls++; throw tunnelError(status); }) }))).toBe(cause);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test('a thrown tunnel failure with status 502 (Bun 1.4.4) is retried, and the next attempt succeeds', async () => {
    let calls = 0;
    await run({ fetchImpl: fakeFetch((u, init) => calls++ === 0 ? Promise.reject(tunnelError(502)) : fetch(u, init)) });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([11]);
    downloaded();
  });

  test.each([
    ['the tunnel code without a numeric status', () => Object.assign(new Error('Proxy refused to open a tunnel'), { code: 'ERR_PROXY_TUNNEL' })],
    ['a 407 status on another error code', () => tunnelError(407, 'ECONNRESET')],
    ['the tunnel message alone', () => new Error('Proxy refused to open a tunnel: 407 Proxy Authentication Required')],
  ] as const)('control: %s is a connection failure (network after the retries), not a refusal', async (_label, make) => {
    let calls = 0;
    expect(await causeOf(run({ fetchImpl: fakeFetch(() => { calls++; throw make(); }) }))).toBe('network');
    expect(calls).toBe(4);
    expect(sleeps).toEqual([11, 22, 33]);
  });

  test.each([408, 429, 500, 503])('status %d is retried and the next attempt succeeds', async status => {
    origin.handler = (req, io, n) => n === 0 ? (io.head(status, { 'Content-Length': 0 }), io.end()) : serveRanged(req, io, n);
    await run();
    expect(origin.log).toHaveLength(2);
    expect(sleeps).toEqual([11]);
    downloaded();
  });

  test('a status that is always retryable ends in network after exactly three retries', async () => {
    origin.handler = (_req, io) => { io.head(500, { 'Content-Length': 0 }); io.end(); };
    expect(await causeOf(run())).toBe('network');
    expect(origin.log).toHaveLength(4);
    expect(sleeps).toEqual([11, 22, 33]);
  });

  test('the default waits are 5 s, 30 s and 120 s', async () => {
    origin.handler = (_req, io) => { io.head(503, { 'Content-Length': 0 }); io.end(); };
    expect(await causeOf(downloadVerified(target(), dest, { verify, tls: { ca: cert }, sleep: fakeSleep }))).toBe('network');
    expect(sleeps).toEqual([5_000, 30_000, 120_000]);
  });
});

describe('T-FETCH-3 redirects', () => {
  const chain = (redirects: number, extra: Partial<Record<number, string>> = {}): Handler => (req, io, n) => {
    const hop = Number(/^\/h(\d+)$/.exec(req.path)?.[1] ?? -1);
    if (hop < 0) return serveRanged(req, io, n);
    if (hop < redirects) { const location = extra[hop] ?? `/h${hop + 1}`; io.head(302, { Location: location, 'Content-Length': 5 }); io.write('moved'); return io.end(); }
    return serveRanged(req, io, n);
  };

  test('five redirects are followed, each hop checked, and no hop carries a cookie, Authorization or referrer', async () => {
    origin.handler = chain(5);
    await run({}, target('/h0'));
    expect(origin.log.map(r => r.path)).toEqual(['/h0', '/h1', '/h2', '/h3', '/h4', '/h5']);
    expectCleanRequests();
    downloaded();
  });

  test('a sixth redirect is refused and no seventh request is made', async () => {
    origin.handler = chain(6);
    expect(await causeOf(run({}, target('/h0')))).toBe('source_mismatch');
    expect(origin.log).toHaveLength(6);
  });

  test('a relative Location is resolved against the current URL; an absolute https Location is followed', async () => {
    origin.handler = chain(2, { 0: '/h1', 1: url('/h2') });
    await run({}, target('/h0'));
    expect(origin.log.map(r => r.path)).toEqual(['/h0', '/h1', '/h2']);
    downloaded();
  });

  test('a redirect to http, or to a URL carrying user information, is refused before any request to it', async () => {
    origin.handler = chain(1, { 0: `http://localhost:${origin.port}/h1` });
    expect(await causeOf(run({}, target('/h0')))).toBe('source_mismatch');
    expect(origin.log).toHaveLength(1);
    origin.log.length = 0;
    origin.handler = chain(1, { 0: `https://user:secret@localhost:${origin.port}/h1` });
    const error = await failure(run({}, target('/h0')));
    expect(error.cause).toBe('source_mismatch');
    expect(error.message).toBe('source_mismatch');
    expect(origin.log).toHaveLength(1);
  });

  test('a redirect with no Location is not a usable source', async () => {
    origin.handler = (_req, io) => { io.head(302, { 'Content-Length': 0 }); io.end(); };
    expect(await causeOf(run())).toBe('source_unavailable');
  });

  test('the first URL must itself be https without user information; nothing is requested otherwise', async () => {
    for (const bad of [`http://localhost:${origin.port}/f`, `https://user:pw@localhost:${origin.port}/f`, 'not a url', '/relative']) {
      expect(await causeOf(run({}, { ...target(), url: bad }))).toBe('source_mismatch');
    }
    expect(origin.log).toHaveLength(0);
  });
});

describe('T-FETCH-4 stalls, retries and abort', () => {
  test('a stall retries, then gives network with the partial kept (nothing more arrives on the retries)', async () => {
    origin.handler = (req, io, n) => {
      const from = n === 0 ? 0 : Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')![1]);
      sendThenHold(io, n === 0 ? 200 : 206, from, n === 0 ? 10 * 1024 : 0);
    };
    expect(await causeOf(run({ stallTimeoutMs: 300 }))).toBe('network');
    expect(origin.log).toHaveLength(4);
    expect(sleeps).toEqual([11, 22, 33]);
    expect(statSync(part).size).toBe(10 * 1024);
    expect(existsSync(dest)).toBe(false);
  });

  test('the retry count resets after an attempt that wrote bytes, so a slow link that keeps stalling still finishes', async () => {
    const step = 8 * 1024;
    origin.handler = (req, io, n) => {
      if (n >= 5) return serveRanged(req, io, n);
      const from = n === 0 ? 0 : Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')![1]);
      sendThenHold(io, n === 0 ? 200 : 206, from, step);
    };
    await run({ stallTimeoutMs: 300 });
    expect(origin.log).toHaveLength(6);
    expect(sleeps).toEqual([11, 11, 11, 11, 11]);
    downloaded();
  });

  test('a source that ignores Range and re-sends the same prefix before every stall is no progress: network after the three waits', async () => {
    const prefix = 10 * 1024;
    origin.handler = (_req, io) => sendThenHold(io, 200, 0, prefix); // always a 200 from byte zero, whatever was asked
    expect(await causeOf(run({ stallTimeoutMs: 300 }))).toBe('network');
    expect(origin.log).toHaveLength(4);
    expect(origin.log.slice(1).map(r => r.headers.range)).toEqual(Array(3).fill(`bytes=${prefix}-`)); // it was asked to resume, each time
    expect(sleeps).toEqual([11, 22, 33]);
    expect(statSync(part).size).toBe(prefix);
  });

  test('restarts from zero that each reach a new size are progress: the budget resets and the transfer finishes', async () => {
    const step = 8 * 1024;
    origin.handler = (req, io, n) => n >= 5 ? serveFull(req, io, n) : sendThenHold(io, 200, 0, (n + 1) * step); // a 200 from zero, further each time
    await run({ stallTimeoutMs: 300 });
    expect(origin.log).toHaveLength(6);
    expect(sleeps).toEqual([11, 11, 11, 11, 11]);
    downloaded();
  });

  test('a partial larger than the pinned size holds nothing: steady progress from zero still resets the budget', async () => {
    writeFileSync(part, Buffer.alloc(payload.length + 12 * 1024, 1)); // deleted at the start; its size is not a high-water mark
    const step = 8 * 1024;
    origin.handler = (req, io, n) => {
      if (n >= 5) return serveRanged(req, io, n);
      const from = n === 0 ? 0 : Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')![1]);
      sendThenHold(io, n === 0 ? 200 : 206, from, step);
    };
    await run({ stallTimeoutMs: 300 });
    expect(sleeps).toEqual([11, 11, 11, 11, 11]);
    downloaded();
  });

  test('what the partial already holds when the call starts is not progress: later attempts must pass it', async () => {
    writeFileSync(part, payload.subarray(0, 20 * 1024)); // a valid prefix from an earlier run
    const steps = [10 * 1024, 3 * 1024, 1 * 1024];
    origin.handler = (req, io, n) => {
      if (n > 3) { io.head(500, { 'Content-Length': 0 }); return io.end(); }
      // The first answer ignores Range (a 200 from zero, 5 KiB); then 15, 18 and 19 KiB: none passes the 20 KiB it started with.
      if (n === 0) return sendThenHold(io, 200, 0, 5 * 1024);
      sendThenHold(io, 206, Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')![1]), steps[n - 1]!);
    };
    expect(await causeOf(run({ stallTimeoutMs: 300 }))).toBe('network');
    expect(origin.log).toHaveLength(4);
    expect(sleeps).toEqual([11, 22, 33]);
    expect(statSync(part).size).toBe(19 * 1024);
  });

  test('the one integrity re-download is a new download: it gets a fresh budget and a fresh baseline', async () => {
    const step = 8 * 1024, head = 40 * 1024;
    const corrupt = Buffer.from(payload.subarray(head)); corrupt[0] ^= 0xff;
    origin.handler = (req, io, n) => {
      const from = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1];
      if (n === 0) return sendThenHold(io, 200, 0, head); // the first download reaches 40 KiB and stalls
      if (n === 1) { io.head(206, { 'Content-Length': corrupt.length, 'Content-Range': `bytes ${head}-${payload.length - 1}/${payload.length}` }); io.write(corrupt); return io.end(); } // …and completes with a bad tail
      if (n >= 7) return serveRanged(req, io, n);
      sendThenHold(io, from ? 206 : 200, Number(from ?? 0), step); // the re-download advances 8 KiB per request, each below that old mark
    };
    await run({ stallTimeoutMs: 250 });
    expect(origin.log).toHaveLength(8);
    expect(sleeps).toEqual([11, 11, 11, 11, 11, 11]);
    downloaded();
  });

  test('response headers that never arrive time out per hop and the attempt is retried', async () => {
    origin.handler = (req, io, n) => n === 0 ? undefined : serveRanged(req, io, n);
    await run({ headerTimeoutMs: 1_500 });
    expect(origin.log).toHaveLength(2);
    expect(sleeps).toEqual([11]);
    downloaded();
  });

  test('an abort before the start rethrows the reason and requests nothing', async () => {
    const reason = new Error('cancelled before start');
    await expect(run({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(origin.log).toHaveLength(0);
  });

  test('an abort while the body stalls keeps the partial and rethrows the abort reason unwrapped', async () => {
    const controller = new AbortController(), reason = new Error('cancelled mid-body');
    origin.handler = (_req, io) => { sendThenHold(io, 200, 0, 10 * 1024); setTimeout(() => controller.abort(reason), 500); };
    await expect(run({ signal: controller.signal, stallTimeoutMs: 10_000 })).rejects.toBe(reason);
    expect(statSync(part).size).toBe(10 * 1024);
  });

  test('an abort during the last allowed attempt is the abort reason, not network', async () => {
    const controller = new AbortController(), reason = new Error('cancelled on the fourth attempt');
    origin.handler = (_req, io, n) => {
      if (n < 3) { io.head(503, { 'Content-Length': 0 }); return io.end(); }
      setTimeout(() => controller.abort(reason), 150); // the fourth attempt's headers never arrive
    };
    await expect(run({ signal: controller.signal, headerTimeoutMs: 20_000 })).rejects.toBe(reason);
    expect(origin.log).toHaveLength(4);
    expect(sleeps).toEqual([11, 22, 33]);
  });

  test('an abort while waiting for headers is prompt and is not a retry', async () => {
    const controller = new AbortController(), reason = new Error('cancelled before headers');
    origin.handler = () => { setTimeout(() => controller.abort(reason), 100); };
    const started = Date.now();
    await expect(run({ signal: controller.signal, headerTimeoutMs: 20_000 })).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(sleeps).toEqual([]);
  });

  test('an abort during the wait between retries (real timer) is prompt and rethrows the reason', async () => {
    const controller = new AbortController(), reason = new Error('cancelled while waiting');
    origin.handler = (_req, io) => { io.head(503, { 'Content-Length': 0 }); io.end(); setTimeout(() => controller.abort(reason), 150); };
    const started = Date.now();
    await expect(downloadVerified(target(), dest, { verify, tls: { ca: cert }, signal: controller.signal, retryDelaysMs: [60_000] })).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(origin.log).toHaveLength(1);
  });

  test('a full disk is insufficient_space and the partial stays', async () => {
    let calls = 0;
    const openFile: DownloadOptions['openFile'] = async (path, flags) => {
      const real = await open(path, flags);
      return {
        close: () => real.close(),
        // Takes at most 4 KiB per call, as a device may (the writer loops over short writes); the second call finds the disk full.
        write: ((buffer: Uint8Array, offset: number, length: number) => {
          if (++calls === 2) throw Object.assign(new Error('simulated'), { code: 'ENOSPC' });
          return real.write(buffer, offset, Math.min(length, 4096));
        }) as unknown as FileHandle['write'],
      };
    };
    const error = await failure(run({ openFile }));
    expect(error.cause).toBe('insufficient_space');
    expect(error.message).toBe('insufficient_space');
    expect(origin.log).toHaveLength(1); // a full disk is not retried
    expect(sleeps).toEqual([]);
    expect(existsSync(part)).toBe(true);
    expect(statSync(part).size).toBeGreaterThan(0);
    expect(statSync(part).size).toBeLessThanOrEqual(4096);
  });
});

describe('T-FETCH-5 digest verification', () => {
  const corrupt = (() => { const bad = Buffer.from(payload); bad[100] ^= 0xff; return bad; })();
  const serveBad: Handler = (_req, io) => { io.head(200, { 'Content-Length': corrupt.length }); io.write(corrupt); io.end(); };

  test('a corrupt download is deleted and fetched once more from zero', async () => {
    origin.handler = (req, io, n) => n === 0 ? serveBad(req, io, n) : serveRanged(req, io, n);
    await run();
    expect(origin.log.map(r => r.headers.range)).toEqual([undefined, undefined]);
    downloaded();
  });

  test('a second mismatch is integrity_mismatch, and neither the file nor the partial is left', async () => {
    origin.handler = serveBad;
    expect(await causeOf(run())).toBe('integrity_mismatch');
    expect(origin.log).toHaveLength(2);
    expect(readdirSync(dir)).toEqual([]);
  });

  test('a corrupt existing destination is deleted and re-downloaded; that counts as the one re-download', async () => {
    writeFileSync(dest, corrupt);
    await run();
    expect(origin.log).toHaveLength(1);
    downloaded();
    origin.log.length = 0; origin.handler = serveBad;
    writeFileSync(dest, corrupt);
    expect(await causeOf(run())).toBe('integrity_mismatch');
    expect(origin.log).toHaveLength(1);
  });

  test('a complete partial that fails verification is deleted and re-downloaded once', async () => {
    writeFileSync(part, corrupt);
    await run();
    expect(origin.log).toHaveLength(1);
    expect(origin.log[0]!.headers.range).toBeUndefined();
    downloaded();
  });
});

// ---- T-FETCH-7 (audit M11): every response body the download owns is cancelled, and the cancel awaited ----
describe('T-FETCH-7 owned response bodies', () => {
  const full = (tracked: ReturnType<typeof trackedBody>, headers: Record<string, string> = {}) =>
    new Response(tracked.body, { status: 200, headers: { 'Content-Length': String(payload.length), ...headers } });

  test('the body of a redirect that is followed is cancelled, and the cancel awaited, before the next hop', async () => {
    const tracked = trackedBody();
    const fetchImpl = fakeFetch((u, init) => u.endsWith('/start')
      ? new Response(tracked.body, { status: 302, headers: { Location: url('/file.bin') } }) : fetch(u, init));
    await run({ fetchImpl }, target('/start'));
    expect(tracked.state.cancelled).toBe(true);
    downloaded();
  });

  test.each([
    ['a 404', (t: ReturnType<typeof trackedBody>) => new Response(t.body, { status: 404 }), 'source_unavailable'],
    ['a 407 from a proxy', (t: ReturnType<typeof trackedBody>) => new Response(t.body, { status: 407 }), 'proxy_refused'],
    ['a 500 with no retries left', (t: ReturnType<typeof trackedBody>) => new Response(t.body, { status: 500 }), 'network'],
    ['a gzip-labelled 200', (t: ReturnType<typeof trackedBody>) => full(t, { 'Content-Encoding': 'gzip' }), 'source_mismatch'],
    ['a 200 of the wrong length', (t: ReturnType<typeof trackedBody>) => new Response(t.body, { status: 200, headers: { 'Content-Length': String(payload.length - 1) } }), 'source_mismatch'],
  ] as const)('the body of %s is cancelled and awaited before the download throws', async (_label, respond, cause) => {
    const tracked = trackedBody();
    expect(await causeOf(run({ fetchImpl: fakeFetch(() => respond(tracked)), retryDelaysMs: [] }))).toBe(cause);
    expect(tracked.state.cancelled).toBe(true);
  });

  test('a cancel that never settles does not hang the download', async () => {
    const tracked = trackedBody({ hang: true });
    const started = Date.now();
    expect(await causeOf(run({ fetchImpl: fakeFetch(() => new Response(tracked.body, { status: 404 })) }))).toBe('source_unavailable');
    expect(tracked.state.cancelCalls).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  test('when the output file cannot be opened the body is cancelled first, and the error is the file-system error', async () => {
    const tracked = trackedBody();
    const denied = Object.assign(new Error('simulated permission failure'), { code: 'EACCES' });
    const error = await run({ fetchImpl: fakeFetch(() => full(tracked)), openFile: async () => { throw denied; } }).then(() => null, (e: unknown) => e);
    expect(error).toBe(denied);
    expect(tracked.state.cancelled).toBe(true);
  });

  test('a body that runs past the pinned size is cancelled and awaited as it is refused', async () => {
    const tracked = trackedBody({ chunks: [payload, new Uint8Array(100)] });
    expect(await causeOf(run({ fetchImpl: fakeFetch(() => full(tracked)), retryDelaysMs: [] }))).toBe('source_mismatch');
    expect(tracked.state.cancelled).toBe(true);
  });

  test('a caller abort that stops the read loop leaves the body cancelled and awaited', async () => {
    const tracked = trackedBody(), controller = new AbortController(), reason = new Error('cancelled by the caller');
    await expect(run({ fetchImpl: fakeFetch(() => full(tracked)), signal: controller.signal, onBytes: () => controller.abort(reason) })).rejects.toBe(reason);
    expect(tracked.state.cancelled).toBe(true);
  });
});

// ---- T-FETCH-6: the proxy exception, in a child Bun process whose environment carries the proxy variables ----
interface ProxySeen { request: string; headers: Record<string, string> }
const PROXY_USER = 'proxyuser', PROXY_PASSWORD_ENCODED = 's3cr%40t', PROXY_PASSWORD = 's3cr@t';
const SECRETS = [PROXY_USER, PROXY_PASSWORD, PROXY_PASSWORD_ENCODED, 's3cr', Buffer.from(`${PROXY_USER}:${PROXY_PASSWORD}`).toString('base64')];
const proxy = { port: 0, seen: [] as ProxySeen[], password: PROXY_PASSWORD };
let proxyServer: NetServer;
const live = new Set<import('node:net').Socket>();
beforeAll(async () => {
  proxyServer = createNetServer(client => {
    live.add(client); client.on('close', () => live.delete(client)); client.on('error', () => {});
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const [line = '', ...rest] = buffered.subarray(0, end).toString('latin1').split('\r\n');
      const [method = '', hostPort = ''] = line.split(' ');
      const headers = parseHeaders(rest);
      proxy.seen.push({ request: `${method} ${hostPort}`, headers });
      const expected = `Basic ${Buffer.from(`${PROXY_USER}:${proxy.password}`).toString('base64')}`;
      if (method !== 'CONNECT' || headers['proxy-authorization'] !== expected) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      // Whatever name the client asked for, tunnel to the fixture origin: only the proxy can reach "origin.test".
      const upstream = createConnection({ host: '127.0.0.1', port: Number(hostPort.split(':').pop()) }, () => {
        live.add(upstream);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const early = buffered.subarray(end + 4);
        if (early.length > 0) upstream.write(early);
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => { live.delete(upstream); client.destroy(); });
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  proxy.port = (proxyServer.address() as AddressInfo).port;
});
afterAll(() => { for (const socket of live) socket.destroy(); proxyServer.close(); });

const childScript = join(fixtures, 'download-child.ts');
/** The child starts from the caller's environment minus every proxy variable, so a NO_PROXY or HTTP_PROXY set where the
 * tests run (the service's own environment sets NO_PROXY=localhost…) cannot change what a case means. */
const inheritedEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|all_proxy|no_proxy)$/i.test(name)));
async function child(env: Record<string, string>, downloadUrl: string) {
  const out = mkdtempSync(join(root, 'child-')), destination = join(out, 'file.bin');
  const process_ = Bun.spawn([process.execPath, '--no-env-file', childScript, downloadUrl, String(payload.length), digest(payload), destination, join(fixtures, 'localhost-cert.pem')],
    { cwd: out, env: { ...inheritedEnvironment(), ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(process_.stdout).text(), new Response(process_.stderr).text()]);
  await process_.exited;
  let result: { ok: boolean; cause?: string; text?: string; stack?: string } = { ok: false, cause: 'unparsed' };
  try { result = JSON.parse(stdout.trim().split('\n').pop()!); } catch { /* the raw output is asserted on below */ }
  return { stdout, stderr, out, destination, result };
}
const proxyEnv = (password = PROXY_PASSWORD_ENCODED) => ({ HTTPS_PROXY: `http://${PROXY_USER}:${password}@127.0.0.1:${proxy.port}` });
/** The credential must not appear in anything the download could have emitted, kept or sent on. */
function expectNoSecret(output: { stdout: string; stderr: string; out: string }) {
  const haystacks = [output.stdout, output.stderr, JSON.stringify(origin.log)];
  for (const name of readdirSync(output.out)) { haystacks.push(name); if (name !== 'file.bin') haystacks.push(readFileSync(join(output.out, name), 'latin1')); }
  for (const text of haystacks) for (const secret of SECRETS) expect(text).not.toContain(secret);
}
const redirectingOrigin: Handler = (req, io, n) => req.path === '/start'
  ? (io.head(302, { Location: `https://redirect.test:${origin.port}/final`, 'Content-Length': 0 }), io.end())
  : serveRanged(req, io, n);

// The same proxy at the job boundary: a whole install job in the child, through the real downloadVerified and no seams.
const installChildScript = join(fixtures, 'install-child.ts');
const jobPayload = Buffer.alloc(40 * 1024, 'jobfile-'); // secret-free filler, so every byte the job leaves under M can be searched
interface JobOutput { stdout: string; stderr: string; out: string; M: string; result: { record?: { state: string; cause?: string; outcome: string; option: string; source: string }; refused?: string; thrown?: string } }
async function installChild(env: Record<string, string>, downloadUrl: string): Promise<JobOutput> {
  const out = mkdtempSync(join(root, 'job-')), M = join(out, 'M'), R = join(out, 'R');
  mkdirSync(M); mkdirSync(R);
  const process_ = Bun.spawn([process.execPath, '--no-env-file', installChildScript, downloadUrl, String(jobPayload.length), digest(jobPayload), M, R], {
    cwd: out, stdout: 'pipe', stderr: 'pipe',
    // The fixture CA reaches the real fetch the way a user's own CA would, through the environment the process starts with.
    env: { ...inheritedEnvironment(), NODE_EXTRA_CA_CERTS: join(fixtures, 'localhost-cert.pem'), ...env },
  });
  const [stdout, stderr] = await Promise.all([new Response(process_.stdout).text(), new Response(process_.stderr).text()]);
  await process_.exited;
  let result: JobOutput['result'] = { thrown: 'unparsed' };
  try { result = JSON.parse(stdout.trim().split('\n').pop()!); } catch { /* the raw output is asserted on below */ }
  return { stdout, stderr, out, M, result };
}
/** Every file and directory under `dir`, dot-directories included, with the content of each file. */
function walkTree(dir: string, rel = ''): Array<{ path: string; content: string | null }> {
  const found: Array<{ path: string; content: string | null }> = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name), path = rel ? `${rel}/${name}` : name;
    if (statSync(full).isDirectory()) found.push({ path, content: null }, ...walkTree(full, path));
    else found.push({ path, content: readFileSync(full, 'latin1') });
  }
  return found;
}
/** The credential, in any form, is in nothing a whole job emitted or left: output, request log, any name or content under the temp tree. */
function expectNoSecretAnywhere(output: Pick<JobOutput, 'stdout' | 'stderr' | 'out'>, tree = walkTree(output.out)) {
  const haystacks = [output.stdout, output.stderr, JSON.stringify(origin.log)];
  for (const entry of tree) { haystacks.push(entry.path); if (entry.content !== null) haystacks.push(entry.content); }
  for (const text of haystacks) for (const secret of SECRETS) expect(text).not.toContain(secret);
}
const jobRecordFile = (tree: ReturnType<typeof walkTree>) => tree.find(entry => /^M\/\.sams-setup\/job-[^/]+\.json$/.test(entry.path));

describe('T-FETCH-6 proxy (Bun reads HTTPS_PROXY / NO_PROXY itself; credentials stay with the proxy)', () => {
  beforeEach(() => { proxy.seen.length = 0; proxy.password = PROXY_PASSWORD; });

  test('through the proxy: a name only the proxy can reach downloads, and every hop, a redirect included, is tunnelled with the Basic credential', async () => {
    origin.handler = redirectingOrigin;
    const output = await child(proxyEnv(), `https://origin.test:${origin.port}/start`);
    expect(output.result).toEqual({ ok: true });
    expect(readFileSync(output.destination).equals(payload)).toBe(true);
    expect(proxy.seen.map(s => s.request)).toEqual([`CONNECT origin.test:${origin.port}`, `CONNECT redirect.test:${origin.port}`]);
    const basic = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASSWORD}`).toString('base64')}`;
    for (const seen of proxy.seen) expect(seen.headers['proxy-authorization']).toBe(basic);
    expect(origin.log.map(r => r.path)).toEqual(['/start', '/final']);
    expectCleanRequests();
    expectNoSecret(output);
  }, 30_000);

  test('a proxy that refuses the credential answers CONNECT with 407 (a response on Bun 1.4.2, a thrown ERR_PROXY_TUNNEL on 1.4.4): proxy_refused at once (one CONNECT, no retry), and the secret is nowhere', async () => {
    proxy.password = 'a-different-password';
    const output = await child(proxyEnv(), `https://origin.test:${origin.port}/file.bin`);
    expect(output.result.ok).toBe(false);
    expect(output.result.cause).toBe('proxy_refused');
    expect(output.result.text).toBe('SetupFetchError: proxy_refused');
    expect(proxy.seen.map(s => s.request)).toEqual([`CONNECT origin.test:${origin.port}`]);
    expect(origin.log).toHaveLength(0);
    expectNoSecret(output);
    for (const text of [output.result.text ?? '', output.result.stack ?? '']) for (const secret of SECRETS) expect(text).not.toContain(secret);
  }, 30_000);

  test.each([
    ['an unreachable proxy', (): string => `http://${PROXY_USER}:${PROXY_PASSWORD_ENCODED}@127.0.0.1:1`],
    ['a socks proxy, which is unsupported', (): string => `socks5://${PROXY_USER}:${PROXY_PASSWORD_ENCODED}@127.0.0.1:${proxy.port}`],
  ] as const)('%s ends in network after the retries; the secret is in neither the error text nor the output', async (_label, proxyUrl) => {
    const output = await child({ HTTPS_PROXY: proxyUrl() }, `https://origin.test:${origin.port}/file.bin`);
    expect(output.result.ok).toBe(false);
    expect(output.result.cause).toBe('network');
    expect(output.result.text).toBe('SetupFetchError: network');
    expect(proxy.seen).toHaveLength(0);
    expectNoSecret(output);
    for (const text of [output.result.text ?? '', output.result.stack ?? '']) for (const secret of SECRETS) expect(text).not.toContain(secret);
  }, 30_000);

  test('NO_PROXY bypasses the proxy: the same URL downloads directly and the proxy sees nothing', async () => {
    const output = await child({ ...proxyEnv(), NO_PROXY: 'localhost' }, url('/file.bin'));
    expect(output.result).toEqual({ ok: true });
    expect(proxy.seen).toHaveLength(0);
    expect(origin.log).toHaveLength(1);
    expectNoSecret(output);
  }, 30_000);

  test('control for the NO_PROXY test: without NO_PROXY the same URL goes through the proxy', async () => {
    const output = await child(proxyEnv(), url('/file.bin'));
    expect(output.result).toEqual({ ok: true });
    expect(proxy.seen.map(s => s.request)).toEqual([`CONNECT localhost:${origin.port}`]);
    expectNoSecret(output);
  }, 30_000);

  test('NO_PROXY for a name only the proxy can reach makes the download fail directly (network) and the proxy sees nothing', async () => {
    const output = await child({ ...proxyEnv(), NO_PROXY: 'origin.test' }, `https://origin.test:${origin.port}/file.bin`);
    expect(output.result.cause).toBe('network');
    expect(proxy.seen).toHaveLength(0);
    expectNoSecret(output);
  }, 60_000);

  test('calibration: the job-boundary secret search finds the credential in a name, a content or the output, in every form', () => {
    const clean = { stdout: '', stderr: '', out: '' }, none = [{ path: 'M/ok.json', content: '{}' }];
    expectNoSecretAnywhere(clean, none); // the negative case must pass…
    for (const secret of SECRETS) { // …and each positive case must not
      expect(() => expectNoSecretAnywhere(clean, [{ path: `M/${secret}.json`, content: null }])).toThrow();
      expect(() => expectNoSecretAnywhere(clean, [{ path: 'M/a.json', content: `{"outcome":"x ${secret} y"}` }])).toThrow();
      expect(() => expectNoSecretAnywhere({ ...clean, stderr: `boom ${secret}` }, none)).toThrow();
    }
  });

  test('job boundary: a whole install job through the proxy is installed, and the credential is in no record, name, content or output', async () => {
    origin.handler = serveBody(jobPayload);
    const output = await installChild(proxyEnv(), `https://origin.test:${origin.port}/file.bin`);
    expect(output.result.record).toMatchObject({ state: 'installed', option: 'nomic-cpu', source: 'network' });
    expect(output.result.record!.outcome).toMatch(/^Installed nomic-cpu \(1 files\)/);
    expect(readFileSync(join(output.M, 'x', 'file.bin')).equals(jobPayload)).toBe(true);
    const basic = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASSWORD}`).toString('base64')}`;
    expect(proxy.seen.map(s => s.request)).toEqual([`CONNECT origin.test:${origin.port}`]);
    expect(proxy.seen[0]!.headers['proxy-authorization']).toBe(basic);
    expect(origin.log.map(r => r.path)).toEqual(['/file.bin']);
    expectCleanRequests();
    const tree = walkTree(output.out);
    expect(JSON.parse(jobRecordFile(tree)!.content!)).toMatchObject({ state: 'installed' }); // the record the search covers is the final one
    expectNoSecretAnywhere(output, tree);
  }, 60_000);

  test('job boundary: a whole install job whose proxy refuses the credential fails with proxy_refused, and the credential is in nothing it wrote', async () => {
    proxy.password = 'a-different-password';
    origin.handler = serveBody(jobPayload);
    const output = await installChild(proxyEnv(), `https://origin.test:${origin.port}/file.bin`);
    expect(output.result.record).toMatchObject({ state: 'failed', cause: 'proxy_refused' });
    expect(output.result.record!.outcome).toMatch(/^proxy_refused: /);
    expect(proxy.seen.map(s => s.request)).toEqual([`CONNECT origin.test:${origin.port}`]);
    expect(origin.log).toHaveLength(0);
    expect(existsSync(join(output.M, 'x', 'file.bin'))).toBe(false);
    const tree = walkTree(output.out);
    expect(JSON.parse(jobRecordFile(tree)!.content!)).toMatchObject({ state: 'failed', cause: 'proxy_refused' });
    expectNoSecretAnywhere(output, tree);
  }, 60_000);
});
