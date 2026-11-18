import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { BrokerClient, type BrokerClientDependencies } from '../../src/embedding/broker/client.js';
import { discover, type DiscoveryFailure, type ProbeOutcome } from '../../src/embedding/broker/discovery.js';
import { createElectionLiveness, elect, freshEndpointName } from '../../src/embedding/broker/election.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { encodeResponseFrame, FrameReader } from '../../src/embedding/broker/framing.js';
import { monitor, type MonitorDependencies } from '../../src/embedding/broker/monitor.js';
import { computeProof, encodeHandshakeServerProof, generateToken, parseHealthObject, PROOF_DOMAIN_SERVER } from '../../src/embedding/broker/protocol.js';
import { health, PROFILE, type PeerMode } from '../fixtures/broker-safety/peer-data.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

// Exercise the existing production probe without widening the public client API.
const livenessProbe = (client: BrokerClient, endpoint: string, token: Uint8Array) =>
  (client as unknown as { probeForLiveness(endpoint: string, token: Uint8Array): Promise<ProbeOutcome> }).probeForLiveness(endpoint, token);

const CONTEXT = { drainingForMs: null, stuckDrainingAfterMs: 75_000 };
const UNREACHABLE = { status: 'unreachable', detail: 'initial silence' } as const;
function pair() {
  const dir = mkdtempSync(join(tmpdir(), 'm3-'));
  writeFileSync(join(dir, 'OWNER.json'), JSON.stringify({ owner: 'broker-safety M3', pid: process.pid }));
  const token = generateToken();
  const endpoint = freshEndpointName(dir);
  writeToken(dir, token); writeEndpoint(dir, endpoint);
  return { dir, token, endpoint };
}
function rig(probe: () => Promise<ProbeOutcome>) {
  const counts = { lock: 0, release: 0, tree: 0, terminate: 0, elect: 0, probes: 0 };
  const deps: MonitorDependencies = {
    lock: { tryAcquire: async () => { counts.lock++; return { release: async () => { counts.release++; } }; } },
    probe: async () => { counts.probes++; return probe(); },
    tree: {
      treeLiveness: async () => { counts.tree++; return 'alive'; },
      terminateTree: async () => { counts.terminate++; return { terminated: false, deathVerified: false }; },
    },
    election: { liveness: { recordedSupervisor: async () => { counts.elect++; throw new Error('unexpected election'); } } } as unknown as MonitorDependencies['election'],
    sleep: async () => {},
  };
  return { counts, run: (dir: string, trigger: DiscoveryFailure) => monitor({ runtimeDirectory: dir, trigger,
    lockWaitMs: 10, executionProvider: 'cpu', triageContext: CONTEXT }, deps) };
}
class Peer extends EventEmitter {
  destroyed = false;
  writes = 0;
  private readonly keepAlive = setInterval(() => {}, 1_000);
  constructor(private readonly token: Uint8Array, private readonly mode: PeerMode) { super(); }
  write(bytes: Uint8Array): boolean {
    this.writes++;
    const reader = new FrameReader('request'); reader.push(bytes);
    const value = JSON.parse(reader.next()!.json);
    const nonceS = 'a'.repeat(32);
    const response = this.writes === 1
      ? this.mode === 'unproven-version' ? health('future-body') : encodeHandshakeServerProof(nonceS,
        this.mode === 'bad-proof' ? '0'.repeat(64) : computeProof(this.token, PROOF_DOMAIN_SERVER, value.nonce_c, nonceS))
      : health(this.mode);
    queueMicrotask(() => this.emit('data', encodeResponseFrame(response)));
    return true;
  }
  destroy(): void { this.destroyed = true; clearInterval(this.keepAlive); }
}
function clientFor(p: ReturnType<typeof pair>, mode: PeerMode, more: Partial<BrokerClientDependencies> = {}) {
  const peers: Peer[] = [];
  const client = new BrokerClient({ runtimeDirectory: p.dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 500 }, {
    connect: async () => { const peer = new Peer(p.token, mode); peers.push(peer); return peer as unknown as Awaited<ReturnType<BrokerClientDependencies['connect']>>; },
    nowMs: Date.now, availability: new AvailabilitySeam(), ...more,
  });
  return { client, peers };
}
async function probe(mode: PeerMode, p: ReturnType<typeof pair>): Promise<ProbeOutcome> {
  const { client, peers } = clientFor(p, mode);
  try {
    const result = await livenessProbe(client, p.endpoint, p.token);
    expect(peers.every(peer => peer.writes <= 2)).toBe(true); // proofs only, no text
    return result;
  } finally { client.close(); }
}
const autoStart = (dir: string) => ({ supervisorEntry: join(dir, 'never-supervisor'), workerEntry: join(dir, 'never-worker'),
  cacheRoot: dir, buildIdentity: 'fixture', executionProvider: 'cpu' as const, lockWaitMs: 10, startWaitMs: 50,
  failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 } });

test('M3 envelope classification precedes version-specific body; malformed/current frames stay strict', () => {
  expect(parseHealthObject(health('old'))).toMatchObject({ ok: false, incompatibleProtocol: '0.9' });
  expect(parseHealthObject(health('future-body'))).toMatchObject({ ok: false, incompatibleProtocol: '2.0' });
  for (const json of ['{}', '{"protocolVersion":""}', '{"protocolVersion":2}', '{"protocolVersion":"2.0","protocolVersion":"1.0"}']) {
    const parsed = parseHealthObject(json);
    expect(parsed.ok).toBe(false); expect('incompatibleProtocol' in parsed).toBe(false);
  }
  expect(parseHealthObject(JSON.stringify({ ...JSON.parse(health('ready')), extra: true })).ok).toBe(false);
});
for (const mode of ['old', 'new', 'future-body', 'bad-proof', 'unproven-version'] as const) {
  test(`M3 real handshake/discovery/triage: ${mode}`, async () => {
    const p = pair(); const monitorRig = rig(async () => UNREACHABLE);
    let elections = 0; const triggers: string[] = [];
    const { client, peers } = clientFor(p, mode, { autoStart: autoStart(p.dir),
      electOverride: async () => { elections++; return { status: 'failed', detail: 'unexpected' }; },
      repairOverride: async trigger => {
        if (trigger.status === 'connected') throw new Error('connected repair');
        triggers.push(trigger.status);
        return { status: 'not_repaired', reason: (await monitorRig.run(p.dir, trigger)).status };
      },
    });
    try {
      expect(await client.embed({ kind: 'query', texts: ['must never be sent'], serviceClass: 'foreground' })).toEqual([null]);
      const incompatible = mode !== 'bad-proof' && mode !== 'unproven-version';
      expect(triggers).toEqual([incompatible ? 'protocol_incompatible' : 'unproven_peer']);
      expect(peers.length).toBe(incompatible ? 1 : 2);
      expect(peers.every(peer => peer.writes === (incompatible ? 2 : 1))).toBe(true);
      expect(monitorRig.counts.lock).toBe(incompatible ? 0 : 1);
      expect(monitorRig.counts.terminate).toBe(incompatible ? 0 : 1);
      expect(elections).toBe(0); expect(client.servedProfile()).toBe(null);
    } finally { client.close(); }
  });
}
for (const index of [1, 2]) {
  test(`M3 mismatch first seen in under-lock probe ${index} forbids termination/election`, async () => {
    const p = pair(); let calls = 0;
    const monitorRig = rig(async () => ++calls === index ? probe('old', p) : UNREACHABLE);
    expect((await monitorRig.run(p.dir, { status: 'endpoint_unreachable', detail: 'initial silence' })).status).toBe('protocol_incompatible');
    expect(monitorRig.counts).toEqual({ lock: 1, release: 1, tree: 0, terminate: 0, elect: 0, probes: index });
  });
}
test('M3 under-lock confusable opposite: two real bad-proof peers remain repairable', async () => {
  const p = pair();
  const monitorRig = rig(() => probe('bad-proof', p));
  expect((await monitorRig.run(p.dir, { status: 'unproven_peer', detail: 'initial bad proof' })).status).toBe('repair_incomplete');
  expect(monitorRig.counts).toEqual({ lock: 1, release: 1, tree: 1, terminate: 1, elect: 0, probes: 2 });
});
test('M3 election treats authenticated mismatch as alive even with a dead-tree reading; no issuance', async () => {
  const p = pair(); let trees = 0; let spawns = 0;
  const before = readFileSync(join(p.dir, 'token'), 'utf8');
  const liveness = createElectionLiveness({ probe: () => probe('old', p), treeLiveness: async () => { trees++; return 'dead'; } });
  expect((await liveness.recordedSupervisor(p.dir)).liveness).toBe('alive');
  const result = await elect({ runtimeDirectory: p.dir, executionProvider: 'cpu', lockWaitMs: 1 }, {
    lock: { tryAcquire: async () => ({ release: async () => {} }) }, liveness,
    spawn: async () => { spawns++; }, failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 }, nowMs: Date.now,
  });
  expect(result.status).toBe('lost_race'); expect(trees).toBe(0); expect(spawns).toBe(0);
  expect(readFileSync(join(p.dir, 'token'), 'utf8')).toBe(before);
  // Confusable failed proof still needs the independent tree instrument.
  const failed = createElectionLiveness({ probe: () => probe('bad-proof', p), treeLiveness: async () => { trees++; return 'dead'; } });
  expect((await failed.recordedSupervisor(p.dir)).liveness).toBe('dead'); expect(trees).toBe(1);
});
for (const [mode, status] of [['ready', 'healthy'], ['starting', 'not_ready'], ['profile', 'not_ready']] as const) {
  test(`M3 preserves ${mode}`, async () => expect((await probe(mode, pair())).status).toBe(status));
}
test('M3 model-free end-to-end: old-protocol process is refused and survives on 127.0.0.1', async () => {
  const p = pair();
  writeFileSync(join(p.dir, 'fixture-token'), Buffer.from(p.token).toString('hex'));
  const peer = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/broker-safety/old-protocol-peer.ts'), p.dir], {
    env: buildCurrentIsolatedChildEnvironment(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  let client: BrokerClient | undefined;
  try {
    const reader = peer.stdout.getReader();
    let readyLine = '';
    while (!readyLine.includes('\n')) {
      const part = await reader.read();
      expect(part.done).toBe(false);
      readyLine += new TextDecoder().decode(part.value);
    }
    reader.releaseLock();
    const address = JSON.parse(readyLine) as { pid: number; host: string; port: number };
    expect(address.host).toBe('127.0.0.1'); expect(address.pid).toBe(peer.pid);
    const monitorRig = rig(() => livenessProbe(client!, p.endpoint, p.token));
    let elections = 0;
    client = new BrokerClient({ runtimeDirectory: p.dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only' }, {
      connect: () => new Promise((resolve, reject) => { const socket = createConnection({ host: '127.0.0.1', port: address.port }); socket.once('connect', () => resolve(socket)); socket.once('error', reject); }),
      nowMs: Date.now, availability: new AvailabilitySeam(), autoStart: autoStart(p.dir),
      electOverride: async () => { elections++; return { status: 'failed', detail: 'unexpected' }; },
      repairOverride: async trigger => {
        if (trigger.status === 'connected') throw new Error('connected repair');
        expect(trigger.status).toBe('protocol_incompatible');
        return { status: 'not_repaired', reason: (await monitorRig.run(p.dir, trigger)).status };
      },
    });
    expect(await client.embed({ kind: 'query', texts: ['secret test text must not leave'], serviceClass: 'foreground' })).toEqual([null]);
    expect((await discover(p.dir, (endpoint, token) => livenessProbe(client!, endpoint, token))).status).toBe('protocol_incompatible');
    expect(peer.exitCode).toBe(null); // a second real handshake succeeded; process survived
    expect(JSON.parse(readFileSync(join(p.dir, 'peer-counts.json'), 'utf8'))).toEqual({ handshakes: 2, texts: 0 });
    expect(monitorRig.counts).toEqual({ lock: 0, release: 0, tree: 0, terminate: 0, elect: 0, probes: 0 });
    expect(elections).toBe(0);
  } finally {
    client?.close(); peer.stdin.end();
    const timer = setTimeout(() => peer.kill(), 5_000);
    const exit = await peer.exited; clearTimeout(timer);
    expect(exit, await new Response(peer.stderr).text()).toBe(0);
  }
});
