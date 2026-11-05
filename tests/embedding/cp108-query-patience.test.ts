/**
 * CP-stm-108 per-kind foreground patience for an additional space (owner ruling on ISC 14134):
 * start 2,000 ms (session 4, ISC 14128); searches 25,000 ms (session 2, ISC 14406);
 * every other kind the client's configured value (the binding's cost row). Nomic calls unchanged.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { SPACE_SEARCH_PATIENCE_MS, SPACE_START_PATIENCE_MS, queryVector, spaceQueryPatienceMs } from '../../src/embedding/query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { bindingCostFor } from '../../src/embedding/binding-cost.js';
import { LLAMA_BINDING } from '../../src/embedding/broker/space-broker.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { PROOF_DOMAIN_SERVER, PROTOCOL_VERSION, computeProof, encodeHandshakeServerProof, encodeHealthObject,
  encodeSuccessHeader, encodeVectorPayload, generateNonce, generateToken } from '../../src/embedding/broker/protocol.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { QueryEmbeddingKind } from '../../src/core/embedding-operational-log.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const NO_LOG = { logMiss: () => {} };
const KINDS: readonly QueryEmbeddingKind[] = ['sams_search', 'file_search', 'session_search', 'start', 'audn', 'activation'];
afterEach(() => { resetSpaceHealthForTests(); });

/** A provider that records each call's argument list. */
function recorder(kind: '8b' | 'nomic'): { provider: EmbeddingProvider; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const provider = { embeddingMode: 'gpu', modelId: kind === '8b' ? 'Qwen/Qwen3-Embedding-8B-GGUF' : 'nomic-ai/nomic-embed-text-v1.5',
    dimensions: kind === '8b' ? 1024 : 768,
    embedQuery: async () => null, embedDocument: async () => null, embedDocumentBatch: async () => [],
    embedQueryAttributed: async (...args: unknown[]) => { calls.push(args);
      return { vector: null, binding: null, attribution: null, miss: 'service_starting' }; } } as unknown as EmbeddingProvider;
  if (kind === '8b') tagSpaceProvider(provider, QWEN3_8B_SPACE.spaceId);
  return { provider, calls };
}

describe('CP108 per-kind 8B patience table (queryVector)', () => {
  test('the ruled values: start 2,000; searches one constant (25,000); others the cost row (8,000)', () => {
    expect(SPACE_START_PATIENCE_MS).toBe(2_000);
    expect(SPACE_SEARCH_PATIENCE_MS).toBe(25_000);
    expect(bindingCostFor(LLAMA_BINDING)?.establishmentPatienceMs).toBe(8_000);
    expect(KINDS.map(spaceQueryPatienceMs)).toEqual([25_000, 25_000, 25_000, 2_000, undefined, undefined]);
  });
  test('an 8B provider receives its kind\'s patience; audn and activation pass none (the client\'s cost-row value)', async () => {
    const { provider, calls } = recorder('8b');
    for (const kind of KINDS) await queryVector(provider, 'q', kind, NO_LOG);
    expect(calls).toEqual([
      ['q', { foregroundPatienceMs: 25_000 }], ['q', { foregroundPatienceMs: 25_000 }], ['q', { foregroundPatienceMs: 25_000 }],
      ['q', { foregroundPatienceMs: 2_000 }], ['q'], ['q']]);
  });
  test('nomic is untouched: every kind calls with the text alone, even beside a tagged 8B provider', async () => {
    const eight = recorder('8b'); const nomic = recorder('nomic');
    for (const kind of KINDS) { await queryVector(nomic.provider, 'q', kind, NO_LOG); await queryVector(eight.provider, 'q', kind, NO_LOG); }
    expect(nomic.calls).toEqual(KINDS.map(() => ['q']));
    expect(nomic.calls.every(args => args.length === 1)).toBe(true);
    expect(eight.calls.filter(args => args.length === 2)).toHaveLength(4); // positive control through the same loop
  });
});

/* A real client over an in-memory transport whose health answer is delayed: establishment takes `delayMs`. */
const root = createIsolatedTestDir('cp108-query-patience');
let ordinal = 0;
const profile = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:gpu',
  tokenizerArtifactManifest: 'sha256:tokenizer', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
const vector = () => { const v = new Float32Array(768); v[0] = 1; return v; };
class MemorySocket extends EventEmitter {
  peer!: MemorySocket; closed = false;
  write(bytes: Uint8Array): boolean { const copy = bytes.slice(); queueMicrotask(() => { if (!this.peer.closed) this.peer.emit('data', copy); }); return true; }
  destroy() { if (this.closed) return; this.closed = true; this.emit('close'); if (!this.peer.closed) this.peer.destroy(); }
}
const clients: BrokerClient[] = []; afterAll(async () => { for (const c of clients) await c.close(); });
function delayedPeer(delayMs: number, configuredPatienceMs: number) {
  const dir = join(root, `${++ordinal}`); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken(); writeToken(dir, token); writeEndpoint(dir, freshEndpointName(dir));
  let connects = 0;
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: profile, foregroundEstablishmentPatienceMs: configuredPatienceMs,
    handshakeTimeoutMs: 5_000 }, { nowMs: () => Date.now(), availability: new AvailabilitySeam(),
    connect: async () => {
      connects++;
      const a = new MemorySocket(), b = new MemorySocket(); a.peer = b; b.peer = a;
      const reader = new FrameReader('request'); let nonceC = '', admitted = false;
      b.on('data', bytes => { reader.push(bytes); for (;;) { const frame = reader.next(); if (!frame) return;
        const message = JSON.parse(frame.json);
        if (!nonceC) { nonceC = message.nonce_c; const nonceS = generateNonce();
          b.write(encodeResponseFrame(encodeHandshakeServerProof(nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS)))); }
        else if (!admitted) { admitted = true; setTimeout(() => { if (!b.closed) b.write(encodeResponseFrame(encodeHealthObject({
          protocolVersion: PROTOCOL_VERSION, buildIdentity: 'cp108-test', singletonScope: null, workerGeneration: 'a'.repeat(32), state: 'ready',
          executionProfile: profile, runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } } }))); }, delayMs); }
        else b.write(encodeResponseFrame(encodeSuccessHeader(message.requestId, 'a'.repeat(32), 1), encodeVectorPayload([vector()])));
      } }); return a as never;
    } });
  clients.push(client);
  return { client, providers: createBrokerProviders(client, new AvailabilitySeam()), connects: () => connects };
}

describe('CP108 per-call patience reaches the client (real client, in-memory transport)', () => {
  test('a 50 ms per-call patience misses a 600 ms establishment as service_starting; the establishment continues to a served later call', async () => {
    const r = delayedPeer(600, 5_000);
    const t0 = Date.now();
    const miss = await r.providers.foreground.embedQueryAttributed('q', { foregroundPatienceMs: 50 });
    const missMs = Date.now() - t0;
    expect(miss.vector).toBeNull(); expect(miss.miss).toBe('service_starting');
    expect(missMs).toBeLessThan(400);
    await new Promise(resolve => setTimeout(resolve, 800));
    const later = await r.providers.foreground.embedQueryAttributed('q', { foregroundPatienceMs: 50 });
    expect(later.vector).not.toBeNull();
    expect(r.connects()).toBe(1); // the same establishment finished; no second connection was needed
  });
  test('CONTROL: without a per-call value the configured 5,000 ms covers the same 600 ms establishment', async () => {
    const r = delayedPeer(600, 5_000);
    const t0 = Date.now();
    const served = await r.providers.foreground.embedQueryAttributed('q');
    expect(served.vector).not.toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
  });
});
