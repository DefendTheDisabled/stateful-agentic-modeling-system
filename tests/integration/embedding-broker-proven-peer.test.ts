/** CP-stm-079 C-A2: post-proof close is not a licence to terminate a broker. */
import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient, type BrokerClientDependencies } from '../../src/embedding/broker/client.js';
import { discover, type DiscoveryFailure, type ProbeOutcome } from '../../src/embedding/broker/discovery.js';
import { createElectionLiveness, freshEndpointName } from '../../src/embedding/broker/election.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { encodeResponseFrame, FrameReader, FramingError } from '../../src/embedding/broker/framing.js';
import { monitor, type MonitorDependencies } from '../../src/embedding/broker/monitor.js';
import { computeProof, encodeHandshakeServerProof, generateToken, PROOF_DOMAIN_SERVER } from '../../src/embedding/broker/protocol.js';

const PROFILE = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'q8', executionProvider: 'cpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64',
});
const CONTEXT = { drainingForMs: null, stuckDrainingAfterMs: 75_000 };
const PROVEN = { status: 'proven_peer_closed', detail: 'closed after server proof' } as const;
const UNREACHABLE = { status: 'unreachable', detail: 'closed before proof' } as const;

function pair() {
  const dir = mkdtempSync(join(tmpdir(), 'cp079-peer-'));
  mkdirSync(dir, { recursive: true });
  const token = generateToken();
  writeToken(dir, token);
  writeEndpoint(dir, freshEndpointName(dir));
  return { dir, token };
}

function monitorRig(outcomes: ProbeOutcome[]) {
  const counts = { lock: 0, tree: 0, terminate: 0, successor: 0, probes: 0 };
  const deps: MonitorDependencies = {
    lock: { tryAcquire: async () => { counts.lock++; return { release: async () => {} }; } },
    probe: async () => outcomes[Math.min(counts.probes++, outcomes.length - 1)]!,
    tree: {
      treeLiveness: async () => { counts.tree++; return 'alive'; },
      terminateTree: async () => { counts.terminate++; return { terminated: false, deathVerified: false }; },
    },
    // Any unintended election is a failing arm, not a real process launch.
    election: { liveness: { recordedSupervisor: async () => { counts.successor++; throw new Error('unexpected successor'); } } } as unknown as MonitorDependencies['election'],
    sleep: async () => {},
  };
  const run = (dir: string, trigger: DiscoveryFailure) => monitor({
    runtimeDirectory: dir, trigger, lockWaitMs: 10, executionProvider: 'cpu', triageContext: CONTEXT,
  }, deps);
  return { counts, run };
}

type Fault = 'post-close' | 'pre-close' | 'post-write' | 'pre-write' | 'incoming' | 'deadline' | 'health';
class PeerSocket extends EventEmitter {
  destroyed = false;
  private flight = 0;
  private readonly hold = setInterval(() => {}, 1_000);
  constructor(private readonly token: Uint8Array, private readonly fault: Fault) { super(); }
  write(bytes: Uint8Array): boolean {
    this.flight++;
    if (this.fault === 'pre-write' || (this.flight === 2 && this.fault === 'post-write')) {
      throw new Error('ordinary sink.write failure');
    }
    if (this.flight === 1) {
      const reader = new FrameReader('request');
      reader.push(bytes);
      const hello = JSON.parse(reader.next()!.json) as { nonce_c: string };
      queueMicrotask(() => {
        if (this.fault === 'pre-close') { this.emit('close'); return; }
        const nonceS = 'a'.repeat(32);
        this.emit('data', encodeResponseFrame(encodeHandshakeServerProof(
          nonceS, computeProof(this.token, PROOF_DOMAIN_SERVER, hello.nonce_c, nonceS),
        )));
      });
    } else {
      queueMicrotask(() => {
        if (this.fault === 'post-close') this.emit('close');
        if (this.fault === 'incoming') this.emit('data', encodeResponseFrame('not JSON'));
        if (this.fault === 'health') this.emit('data', encodeResponseFrame('{}'));
        // deadline: a proven peer that stays silent remains repair-eligible.
      });
    }
    return true;
  }
  destroy(): void { this.destroyed = true; clearInterval(this.hold); }
}

async function clientArm(fault: Fault) {
  const { dir, token } = pair();
  const rig = monitorRig([UNREACHABLE]);
  const updates: AvailabilityUpdate[] = [];
  const availability = new AvailabilitySeam();
  availability.subscribe(update => { updates.push(update); });
  const triggers: string[] = [];
  let connects = 0;
  let elections = 0;
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 50 }, {
    connect: async () => { connects++; return new PeerSocket(token, fault) as unknown as Awaited<ReturnType<BrokerClientDependencies['connect']>>; },
    nowMs: Date.now, availability,
    autoStart: {
      supervisorEntry: join(dir, 'unused-supervisor'), workerEntry: join(dir, 'unused-worker'),
      cacheRoot: dir, buildIdentity: 'cp079', executionProvider: 'cpu', lockWaitMs: 10, startWaitMs: 50,
      failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
    },
    electOverride: async () => { elections++; return { status: 'failed', detail: 'unexpected election' }; },
    repairOverride: async trigger => {
      triggers.push(trigger.status);
      if (trigger.status === 'connected') throw new Error('connected trigger cannot enter repair');
      const outcome = await rig.run(dir, trigger);
      return { status: 'not_repaired', reason: outcome.status };
    },
  });
  try {
    expect(await client.embed({ kind: 'query', texts: ['CP079 refusal'], serviceClass: 'foreground' })).toEqual([null]);
  } finally { client.close(); }
  return { rig, triggers, connects, elections, updates };
}

describe('CP-stm-079 C-A2 — calibrated non-destructive refusal', () => {
  test('T-A2: post-proof close reports unavailable; real triage refuses before lock', async () => {
    const arm = await clientArm('post-close');
    expect(arm.triggers).toEqual(['proven_peer_closed']); // repairOverride is reached, not prefiltered
    expect(arm.updates.at(-1)?.reason).toBe('unavailable');
    expect(arm.connects).toBe(1); // no intra-call reconnect/start polling
    expect(arm.rig.counts).toEqual({ lock: 0, tree: 0, terminate: 0, successor: 0, probes: 0 });
    expect(arm.elections).toBe(0);
  });
  test('T-A2 negative: pre-proof close remains unreachable and reaches tree/termination instrument', async () => {
    const arm = await clientArm('pre-close');
    expect(arm.triggers).toEqual(['endpoint_unreachable']);
    expect(arm.connects).toBe(2);
    expect(arm.updates.at(-1)?.reason).toBe('unreachable');
    expect(arm.rig.counts.tree).toBe(1);
    expect(arm.rig.counts.terminate).toBe(1);
  });
  test('T-A2b: ordinary flight-3 sink Error is proven_peer_closed through sendRequest', async () => {
    const arm = await clientArm('post-write');
    expect(arm.triggers).toEqual(['proven_peer_closed']);
    expect(arm.rig.counts.lock).toBe(0);
    expect(arm.updates.at(-1)?.reason).toBe('unavailable');
  });
  for (const fault of ['pre-write', 'incoming', 'health'] as const) {
    test(`T-A2b negative: ${fault} keeps proof_failed/unproven_peer`, async () => {
      const arm = await clientArm(fault);
      expect(arm.triggers).toEqual(['unproven_peer']);
      expect(arm.rig.counts.tree).toBe(1);
    });
  }
  test('post-proof handshake deadline keeps endpoint_unreachable', async () => {
    const arm = await clientArm('deadline');
    expect(arm.triggers).toEqual(['endpoint_unreachable']);
    expect(arm.rig.counts.tree).toBe(1);
  });
  for (const first of [true, false]) {
    test(`T-A2c: proven_peer_closed at ${first ? 'first' : 'second'} under-lock probe is non-destructive`, async () => {
      const { dir } = pair();
      const rig = monitorRig(first ? [PROVEN] : [UNREACHABLE, PROVEN]);
      expect((await rig.run(dir, { status: 'endpoint_unreachable', detail: 'initial silence' })).status).toBe('proven_peer_closed');
      expect(rig.counts.lock).toBe(1);
      expect(rig.counts.tree).toBe(0);
      expect(rig.counts.terminate).toBe(0);
      expect(rig.counts.successor).toBe(0);
      expect(rig.counts.probes).toBe(first ? 1 : 2);
    });
  }
  test('T-A2c negative: two unreachable probes still reach tree and terminate instrument', async () => {
    const { dir } = pair();
    const rig = monitorRig([UNREACHABLE]);
    expect((await rig.run(dir, { status: 'endpoint_unreachable', detail: 'silence' })).status).toBe('repair_incomplete');
    expect(rig.counts.tree).toBe(1);
    expect(rig.counts.terminate).toBe(1);
  });
  test('T-A2d: proven peer overrides dead tree; confusable unreachable consults it', async () => {
    const { dir } = pair();
    for (const outcome of [PROVEN, UNREACHABLE]) {
      let trees = 0;
      const liveness = createElectionLiveness({ probe: async () => outcome, treeLiveness: async () => { trees++; return 'dead'; } });
      expect((await liveness.recordedSupervisor(dir)).liveness).toBe(outcome === PROVEN ? 'alive' : 'dead');
      expect(trees).toBe(outcome === PROVEN ? 0 : 1);
    }
  });
  test('discovery stops post-proof refusal on this call without spending a reconnect', async () => {
    const { dir } = pair();
    let probes = 0;
    expect(await discover(dir, async () => { probes++; return PROVEN; })).toEqual({ ...PROVEN, reconnectsUsed: 0 });
    expect(probes).toBe(1);
  });
  test('T-A2e: every incoming reader error site is non-partial_write; predicate detects a planted outbound reason', () => {
    const source = readFileSync(join(import.meta.dir, '../../src/embedding/broker/framing.ts'), 'utf8');
    const incoming = source.slice(source.indexOf('export class FrameReader'), source.indexOf('/* Writing'));
    const reasons = (text: string) => [...text.matchAll(/new FramingError\('([^']+)'/gu)].map(match => match[1]);
    const actual = reasons(incoming);
    expect(actual.length).toBeGreaterThan(3);
    expect(new Set(actual)).toEqual(new Set(['oversize_prefix', 'malformed_header', 'payload_bounds', 'truncated_at_close']));
    expect(reasons(incoming.replace("new FramingError('oversize_prefix'", "new FramingError('partial_write'")).includes('partial_write')).toBe(true);
    // Behavioral witnesses for each incoming family, not merely a source spelling check.
    const oversize = new Uint8Array(4); new DataView(oversize.buffer).setUint32(0, 0xffff_ffff, true);
    for (const [bytes, expected] of [
      [oversize, 'oversize_prefix'], [encodeResponseFrame('null'), 'malformed_header'],
      [encodeResponseFrame('{"status":"ok","itemCount":129,"dimensions":768}'), 'payload_bounds'],
    ] as const) {
      const reader = new FrameReader('response'); reader.push(bytes);
      try { reader.next(); throw new Error('reader accepted invalid frame'); } catch (error) {
        expect(error).toBeInstanceOf(FramingError); expect((error as FramingError).reason).toBe(expected);
      }
    }
    const reader = new FrameReader('response'); reader.push(new Uint8Array([1]));
    expect(() => reader.end()).toThrow('truncated_at_close');
  });
});
