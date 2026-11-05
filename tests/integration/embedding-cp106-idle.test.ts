import { afterAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { AvailabilitySeam, CORE_REALM_HOOKS } from '../../src/embedding/broker/availability.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { PROOF_DOMAIN_SERVER, PROTOCOL_VERSION, computeProof, encodeHandshakeServerProof,
  encodeHealthObject, generateNonce, generateToken, encodeSuccessHeader, encodeVectorPayload,
  encodeFailureHeader } from '../../src/embedding/broker/protocol.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { withSemanticUnavailable } from '../../src/embedding/visibility.js';

const root = createIsolatedTestDir('cp106-idle');
const gpu = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:gpu',
  tokenizerArtifactManifest: 'sha256:tokenizer', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
const vector = () => { const v = new Float32Array(768); v[0] = 1; return v; };
type Answer = 'ok' | 'close' | 'hold' | 'generation' | 'malformed' | 'timeout' | 'queue_full' | 'invalid_request';

/** The server has retired but this busy client's close callback has not run.
 * First I/O discovers the loss. Handshake/protocol/vector checks are real. */
class MemorySocket extends EventEmitter {
  peer!: MemorySocket; closed = false; retired: 'close' | 'write' | null = null;
  tap?: (bytes: Uint8Array) => void;
  write(bytes: Uint8Array): boolean {
    this.tap?.(bytes);
    if (this.peer.retired === 'write') throw new Error('retired endpoint');
    if (this.peer.retired === 'close') { queueMicrotask(() => this.destroy()); return true; }
    const copy = bytes.slice();
    queueMicrotask(() => { if (!this.peer.closed) this.peer.emit('data', copy); }); return true;
  }
  destroy() { if (this.closed) return; this.closed = true; this.emit('close'); if (!this.peer.closed) this.peer.destroy(); }
}
const clients: BrokerClient[] = [];
afterAll(async () => { for (const c of clients) await c.close(); resetEmbeddingHealthForTests(); });
let ordinal = 0;
function rig() {
  const dir = join(root, String(++ordinal)); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken(); writeToken(dir, token); writeEndpoint(dir, freshEndpointName(dir));
  const seam = new AvailabilitySeam(), events: string[] = [];
  seam.subscribe(event => events.push(event.reason));
  const state = { answer: 'ok' as Answer, unavailable: false, cpu: false, connects: 0, handshakes: 0 };
  const wire: Array<{ requestId: string; kind: string; texts: string[] }> = [];
  let server: MemorySocket;
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: gpu, embeddingMode: 'gpu',
    foregroundEstablishmentPatienceMs: 1_000, handshakeTimeoutMs: 100 }, {
    nowMs: Date.now, availability: seam,
    connect: async () => {
      const generation = String(++state.connects).padStart(32, '0');
      if (state.unavailable) throw new Error('retired broker cannot return');
      const a = new MemorySocket(), b = new MemorySocket(); a.peer = b; b.peer = a; server = b;
      const tap = new FrameReader('request');
      a.tap = bytes => { tap.push(bytes); for (;;) { const f = tap.next(); if (!f) break;
        const message = JSON.parse(f.json); if (message.requestId) wire.push(message); } };
      const reader = new FrameReader('request'); let nonceC = '', admitted = false;
      b.on('data', bytes => { reader.push(bytes); for (;;) { const f = reader.next(); if (!f) return;
        const message = JSON.parse(f.json);
        if (!nonceC) {
          nonceC = message.nonce_c; const nonceS = generateNonce();
          b.write(encodeResponseFrame(encodeHandshakeServerProof(nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS))));
        } else if (!admitted) {
          admitted = true; state.handshakes++;
          b.write(encodeResponseFrame(encodeHealthObject({ protocolVersion: PROTOCOL_VERSION,
            buildIdentity: 'cp106-idle-memory', singletonScope: null, workerGeneration: generation, state: 'ready',
            executionProfile: state.cpu ? { ...gpu, dtype: 'q8', executionProvider: 'cpu', modelArtifactManifest: 'sha256:cpu' } : gpu,
            runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } } })));
        } else if (state.answer === 'close') b.destroy();
        else if (state.answer === 'hold') { /* explicit client-close control */ }
        else if (state.answer === 'malformed') b.write(encodeResponseFrame('{"broken":true}'));
        else if (['timeout', 'queue_full', 'invalid_request'].includes(state.answer)) {
          b.write(encodeResponseFrame(encodeFailureHeader(message.requestId, generation,
            state.answer as 'timeout' | 'queue_full' | 'invalid_request')));
        } else b.write(encodeResponseFrame(encodeSuccessHeader(message.requestId,
          state.answer === 'generation' ? 'f'.repeat(32) : generation, message.texts.length),
          encodeVectorPayload(message.texts.map(vector))));
      } }); return a as never;
    },
  });
  clients.push(client);
  return { client, state, wire, events, providers: createBrokerProviders(client, seam, CORE_REALM_HOOKS),
    retire: (kind: 'close' | 'write' = 'close') => { server.retired = kind; },
    knownClose: () => server.destroy(),
    cached: () => (client as any).connection };
}
async function warm(r: ReturnType<typeof rig>) {
  expect((await r.providers.foreground.embedQueryAttributed('warm')).binding).toBe('webgpu/fp16');
  expect(r.cached().phase).toBe('ready');
}

describe('CP106 cached READY transport loss (no native inference)', () => {
  for (const kind of ['query', 'document', 'document_batch'] as const) test(`${kind}: revalidate once and retry the same input`, async () => {
    const r = rig(); await warm(r); const oldGeneration = r.client.validatedGeneration(); r.retire();
    expect(r.cached().phase).toBe('ready');
    const texts = kind === 'document_batch' ? Array.from({ length: 32 }, (_, i) => `item ${i}`) : ['item'];
    const result = kind === 'query' ? await r.providers.foreground.embedQueryAttributed(texts[0]!)
      : kind === 'document' ? await r.providers.background.embedDocumentAttributed(texts[0]!)
        : await r.providers.background.embedDocumentBatchAttributed(texts);
    const vectors = 'vectors' in result ? result.vectors : [result.vector];
    expect(vectors).toHaveLength(texts.length); expect(vectors.every(v => v !== null)).toBe(true);
    expect('bindings' in result ? result.bindings : [result.binding]).toEqual(texts.map(() => 'webgpu/fp16'));
    expect(r.state.connects).toBe(2); expect(r.state.handshakes).toBe(2);
    expect(r.client.validatedGeneration()).not.toBe(oldGeneration); expect(r.events).toEqual([]);
    expect(r.wire.slice(1).map(v => v.texts)).toEqual([texts, texts]);
    expect(new Set(r.wire.map(v => v.requestId)).size).toBe(3);
  });
  test('already-observed close uses the existing establishment before sending', async () => {
    const r = rig(); await warm(r); r.knownClose(); expect(r.cached()).toBeNull();
    expect(await r.providers.foreground.embedQuery('after known close')).not.toBeNull();
    expect(r.state.connects).toBe(2); expect(r.wire).toHaveLength(2);
  });
  test('partial outbound transport write uses the same bounded revalidation', async () => {
    const r = rig(); await warm(r); r.retire('write');
    expect(await r.providers.background.embedDocument('write loss')).not.toBeNull();
    expect(r.state.connects).toBe(2); expect(r.events).toEqual([]);
  });
  test('closed handoff returns immediately without sending and resends exactly once', async () => {
    const r = rig(); await warm(r); const stale = r.cached();
    const client = r.client as any, exchange = client.exchange.bind(client);
    const arrivals: string[] = []; let sendsOnClosed = 0;
    client.exchange = async (connection: any, ...args: any[]) => {
      if (connection === stale) {
        // ensureConnected has handed this reference to embedAttempt. Another
        // caller's close now wins before exchange installs/sends anything.
        r.knownClose(); expect(connection.phase).toBe('closed');
        connection.channel.sendRequest = async () => { sendsOnClosed++; throw new Error('already closed'); };
      }
      const pending = exchange(connection, ...args); let settled = false;
      pending.then(() => { settled = true; });
      await Promise.resolve();
      const immediate = settled, result = await pending;
      if (connection === stale) {
        expect(connection.waiters.size).toBe(0);
        expect(result.kind).toBe('closed'); expect(immediate).toBe(true);
      }
      arrivals.push(result.kind); return result;
    };
    expect((await r.providers.foreground.embedQueryAttributed('closed handoff')).binding).toBe('webgpu/fp16');
    expect(arrivals).toEqual(['closed', 'ok']); expect(sendsOnClosed).toBe(0);
    expect(r.state.connects).toBe(2); expect(r.state.handshakes).toBe(2);
    expect(r.wire).toHaveLength(2); expect(r.events).toEqual([]);
  });
  test('send rejection without a close signal retires its request and resends once', async () => {
    const r = rig(); await warm(r); const stale = r.cached();
    const client = r.client as any, exchange = client.exchange.bind(client);
    const arrivals: string[] = []; let rejected = 0;
    stale.channel.sendRequest = async () => {
      expect(stale.phase).toBe('ready'); rejected++;
      throw new Error('send rejected without onFatal or onClose');
    };
    client.exchange = async (...args: any[]) => {
      const result = await exchange(...args); arrivals.push(result.kind); return result;
    };
    const result = await r.providers.background.embedDocumentAttributed('send rejection');
    expect(arrivals).toEqual(['closed', 'ok']); expect(result.binding).toBe('webgpu/fp16'); expect(rejected).toBe(1);
    expect(stale.waiters.size).toBe(0); expect(stale.phase).toBe('closed');
    expect(r.state.connects).toBe(2); expect(r.state.handshakes).toBe(2);
    expect(r.wire).toHaveLength(2); expect(r.events).toEqual([]);
  });
  test('concurrent foreground/background losses share one fresh establishment', async () => {
    const r = rig(); await warm(r); r.retire();
    const results = await Promise.all([r.providers.foreground.embedQuery('query'), r.providers.background.embedDocument('write')]);
    expect(results.every(v => v !== null)).toBe(true); expect(r.state.connects).toBe(2);
    expect(r.state.handshakes).toBe(2); expect(r.events).toEqual([]);
  });
  test('second closure stops after one retry and emits one final refusal', async () => {
    const r = rig(); await warm(r); r.retire(); r.state.answer = 'close';
    expect(await r.providers.background.embedDocumentBatch(['a', 'b'])).toEqual([null, null]);
    expect(r.state.connects).toBe(2); expect(r.wire).toHaveLength(3); expect(r.events).toEqual(['unreachable']);
  });
  test('retirement without a returning broker is visible, all-null and never CPU', async () => {
    resetEmbeddingHealthForTests(); const r = rig(); await warm(r); r.retire(); r.state.unavailable = true;
    const result = await r.providers.foreground.embedQueryAttributed('cannot recover');
    expect(result).toMatchObject({ vector: null, binding: null, attribution: null, miss: 'refused' });
    // One fresh establishment retains discovery's existing one re-probe bound:
    // warm connect + failed reconnect + its bounded re-probe, not a resend loop.
    expect(r.state.connects).toBe(3); expect(r.wire).toHaveLength(2); expect(r.events).toEqual(['unreachable']);
    expect(withSemanticUnavailable({}, r.providers.foreground)).toMatchObject({ semantic_unavailable: { reason: 'broker_unavailable' } });
    resetEmbeddingHealthForTests();
  });
  test('fresh READY still refuses CPU in GPU mode before resending text', async () => {
    const r = rig(); await warm(r); r.retire(); r.state.cpu = true;
    expect(await r.providers.background.embedDocument('must stay GPU')).toBeNull();
    expect(r.state.connects).toBe(2); expect(r.wire).toHaveLength(2); expect(r.events).toEqual(['refused_profile']);
  });
  for (const answer of ['generation', 'malformed', 'timeout', 'queue_full', 'invalid_request'] as const)
    test(`${answer} is not a transport-retirement retry`, async () => {
      const r = rig(); await warm(r); r.state.answer = answer;
      expect(await r.providers.foreground.embedQuery('terminal refusal')).toBeNull();
      expect(r.state.connects).toBe(1); expect(r.wire).toHaveLength(2); expect(r.events).toHaveLength(1);
    });
  test('explicit client shutdown does not reconnect an in-flight request', async () => {
    const r = rig(); await warm(r); r.state.answer = 'hold';
    const pending = r.providers.background.embedDocument('explicit stop');
    await Bun.sleep(5); expect(r.wire).toHaveLength(2); await r.client.close();
    expect(await pending).toBeNull(); expect(r.state.connects).toBe(1); expect(r.events).toEqual(['unreachable']);
  });
  test('explicit shutdown between loss and resend cancels the pending revalidation', async () => {
    const r = rig(); await warm(r); r.retire(); let closed = 0;
    const client = r.client as any, exchange = client.exchange.bind(client);
    client.exchange = async (...args: any[]) => {
      const result = await exchange(...args);
      if (result.kind === 'closed') { closed++; await r.client.close(); }
      return result;
    };
    expect(await r.providers.background.embedDocument('shutdown wins')).toBeNull();
    expect(closed).toBe(1); expect(r.state.connects).toBe(1); expect(r.events).toEqual(['unreachable']);
  });
});
