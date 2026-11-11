/**
 * CP-stm-108 field fix (ISC 16072): a reply that reached the pipe while the client's event loop was held by other work
 * must settle the request; the overdue local timer yields one turn before declaring `timeout`.
 *
 * Real transport: the peer is a separate process on a real named pipe (Unix socket off Windows), so it answers while
 * this process is blocked. The block starts after the measured request's bytes have left this process and lasts past
 * the request's 2,024 ms wait. Without the yield the overdue timer settles first and the answered query is a timeout.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { generateToken } from '../../src/embedding/broker/protocol.js';
import { foregroundBudgetMs } from '../../src/embedding/broker/constants.js';
import { REPLY_PEER_PROFILE } from '../fixtures/cp108-reply-profile.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const BLOCK_MS = 2_600;
const root = createIsolatedTestDir('cp108-reply-before-timeout');
const cleanup: (() => Promise<void> | void)[] = [];
afterAll(async () => { for (const step of cleanup.reverse()) await step(); });
let ordinal = 0;

async function rig(mode: 'reply' | 'first-only') {
  const dir = join(root, `${++ordinal}`); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken(); writeToken(dir, token);
  const endpoint = freshEndpointName(dir); writeEndpoint(dir, endpoint);
  const peer = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp108-reply-peer.ts', import.meta.url)),
    endpoint, Buffer.from(token).toString('hex'), mode], { cwd: dir, env: buildCurrentIsolatedChildEnvironment(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  cleanup.push(async () => { try { peer.stdin.end(); } catch { /* gone */ } peer.kill(); await peer.exited; });
  const reader = peer.stdout.getReader(); let seen = '';
  while (!seen.includes('LISTENING')) { const chunk = await reader.read(); if (chunk.done) throw new Error('peer exited'); seen += new TextDecoder().decode(chunk.value); }
  let blockNext = 0;
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: REPLY_PEER_PROFILE, handshakeTimeoutMs: 5_000 }, {
    nowMs: () => Date.now(), availability: new AvailabilitySeam(),
    connect: async () => {
      const socket = connect(endpoint); await once(socket, 'connect');
      const write = socket.write.bind(socket) as (bytes: Uint8Array, cb?: () => void) => boolean;
      // Hold this process's event loop once the armed request has been handed to the OS: the peer answers meanwhile.
      (socket as unknown as { write: (bytes: Uint8Array) => boolean }).write = bytes => write(bytes, () => {
        if (blockNext <= 0) return;
        const end = Date.now() + blockNext; blockNext = 0;
        while (Date.now() < end) { /* busy: a synchronous tool holding the plugin loop */ }
      });
      return socket as never;
    } });
  cleanup.push(() => client.close());
  const providers = createBrokerProviders(client, new AvailabilitySeam());
  const warm = await providers.foreground.embedQueryAttributed('warm');
  expect(warm.vector).not.toBeNull(); // the connection is ready and served once
  return { query: async () => { blockNext = BLOCK_MS; const t0 = Date.now();
    const result = await providers.foreground.embedQueryAttributed('q'); return { result, ms: Date.now() - t0 }; } };
}

describe('CP108 reply-before-timeout (real pipe, peer in its own process)', () => {
  test('a reply that arrived during a loop stall longer than the wait settles the query as a vector', async () => {
    expect(foregroundBudgetMs('query', 1, 'webgpu/fp16')).toBeLessThan(BLOCK_MS); // the timer is overdue at unblock
    const r = await rig('reply');
    const { result, ms } = await r.query();
    expect(ms).toBeGreaterThanOrEqual(BLOCK_MS - 50);
    expect(result.miss).toBeUndefined();
    expect(result.vector).not.toBeNull();
  });
  test('CONTROL: with no reply the same stall still ends as timeout (the yield masks nothing)', async () => {
    const r = await rig('first-only');
    const { result, ms } = await r.query();
    expect(ms).toBeGreaterThanOrEqual(BLOCK_MS - 50);
    expect(result.vector).toBeNull();
    expect(result.miss).toBe('timeout');
  });
});
