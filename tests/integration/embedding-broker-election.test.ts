/**
 * CP-063 Stage A — singleton election, issuance order, and the GPU-posture gate
 * (§4.3, §4.7, §4.11.3, §4.11.5, §4.11.6).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A ordering step 8).
 *
 * §4.11.5's issuance order is **normative**, and a test that only inspects the final state
 * passes on every permutation of it. The order is therefore established by **blocking one
 * write and observing what already landed** — real filesystem behaviour, not a spy — so each
 * step's position is attributable.
 *
 * Why token-before-endpoint is load-bearing rather than arbitrary, since the CP states the
 * order without stating its reason: a reader performing §4.3's paired read can interleave
 * between the two writes, and the two orders degrade differently.
 *   - **token then endpoint** (specified): a reader sees NEW token + OLD endpoint, connects
 *     to the retired endpoint, and gets `unreachable` — a benign retry.
 *   - **endpoint then token**: a reader sees NEW endpoint + OLD token, reaches the *live new
 *     supervisor* and fails `proof_s` — which §4.11.3 makes repair-ELIGIBLE, so a healthy
 *     supervisor becomes a termination candidate.
 * Both are torn pairs, both fail closed, and only one of them can get a healthy supervisor
 * killed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type ElectionDependencies,
  type ElectionLock,
  elect,
  electionLockName,
  freshEndpointName,
} from '../../src/embedding/broker/election.js';
import {
  ENDPOINT_FILE,
  GENERATIONS_FILE,
  SUPERVISOR_EXIT_FILE,
  TOKEN_FILE,
  readEndpoint,
  readGenerations,
  readToken,
  writeEndpoint,
  writeGenerations,
  writeSupervisorExit,
  writeToken,
  initialGenerations,
} from '../../src/embedding/broker/failure-record.js';
import { TOKEN_BYTES } from '../../src/embedding/broker/protocol.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cp063-stage-a-election-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const BOUND = { threshold: 3, windowMs: 60_000, cooldownMs: 30_000 };

function harness(options: {
  acquires?: boolean;
  spawn?: (p: { endpoint: string; runtimeDirectory: string }) => Promise<void>;
} = {}) {
  const events: string[] = [];
  const lock: ElectionLock = {
    // Pass 9: the seam takes the RUNTIME DIRECTORY, never a pre-derived name — the real
    // adapter derives its own object name internally (`adapter-win32.ts:560`), and two
    // naming authorities for one lock is the singleton fork §4.3 forbids.
    tryAcquire: async (runtimeDirectory: string) => {
      events.push(`acquire(${runtimeDirectory})`);
      if (options.acquires === false) return null;
      return { release: async () => { events.push('release'); } };
    },
  };
  const deps: ElectionDependencies = {
    lock,
    spawn: async (p) => {
      events.push('spawn');
      if (options.spawn) await options.spawn(p);
    },
    failureBound: BOUND,
    nowMs: () => 1_000_000,
  };
  return { deps, events };
}

type Req = Parameters<typeof elect>[0];
const BASE: Req = { runtimeDirectory: '', executionProvider: 'cpu', lockWaitMs: 50 };
const req = (over: Partial<Req> = {}): Req => ({ ...BASE, runtimeDirectory: dir, ...over });

/* ========================================================================= */
/* Names                                                                      */
/* ========================================================================= */

describe('CP-063 §4.11.3 / §4.3 — derived names', () => {
  test('the lock name is stable per `R` and namespace-safe', () => {
    const a = electionLockName('C:\\LocalApp\\sams\\broker');
    expect(a).toBe(electionLockName('c:\\localapp\\SAMS\\broker'));   // Windows paths fold
    expect(a).not.toContain('\\');
    expect(a).not.toBe(electionLockName('C:\\LocalApp\\sams\\other'));
  });

  test('each endpoint name is FRESH — a fixed name would be pollable (§4.3)', () => {
    const a = freshEndpointName(dir);
    const b = freshEndpointName(dir);
    expect(a).not.toBe(b);
    expect(a.startsWith('\\\\.\\pipe\\sams-broker-')).toBe(true);
    // The directory identity is shared so two accounts cannot collide, while the suffix
    // rotates so the TOCTOU window is not a pollable fixed target.
    const idA = a.split('-')[2];
    expect(b.split('-')[2]).toBe(idA);
    expect(a.split('-')[3]).not.toBe(b.split('-')[3]);
  });
});

/* ========================================================================= */
/* §4.11.5 — issuance order                                                   */
/* ========================================================================= */

describe('CP-063 §4.11.5 — issuance order is normative', () => {
  test('a clean election issues a fresh pair and opens a generation', async () => {
    const { deps, events } = harness();
    const r = await elect(req(), deps);
    expect(r.status).toBe('elected');
    if (r.status !== 'elected') return;

    expect(readToken(dir).status).toBe('ok');
    expect(readEndpoint(dir).status).toBe('ok');
    if (readEndpoint(dir).status === 'ok') expect(r.endpoint).toBe((readEndpoint(dir) as { record: { endpoint: string } }).record.endpoint);

    const g = readGenerations(dir);
    expect(g.status).toBe('ok');
    if (g.status === 'ok') {
      expect(g.record.generationsOpened).toBe(1);
      expect(g.record.generationsClosed).toBe(0);   // the write-ahead
    }
    expect(events).toEqual([`acquire(${dir})`, 'spawn', 'release']);
  });

  test('DISCRIMINATING: at SPAWN time all three records are already written', async () => {
    // Proves the spawn is last. A spawn that ran before the write-ahead would leave a
    // supervisor that died in startup invisible to the cross-generation bound.
    let atSpawn: { token: boolean; endpoint: boolean; opened: number | null } | null = null;
    const { deps } = harness({
      spawn: async () => {
        const g = readGenerations(dir);
        atSpawn = {
          token: existsSync(join(dir, TOKEN_FILE)),
          endpoint: existsSync(join(dir, ENDPOINT_FILE)),
          opened: g.status === 'ok' ? g.record.generationsOpened : null,
        };
      },
    });
    await elect(req(), deps);
    expect(atSpawn).not.toBeNull();
    expect(atSpawn!).toEqual({ token: true, endpoint: true, opened: 1 });
  });

  test('DISCRIMINATING: BOTH records are written before the increment, which precedes spawn', async () => {
    // The instrument is a READ-ONLY `generations` file. Measured, not assumed:
    // `renameSync` over a read-only target throws EPERM on this host, while the file stays
    // readable — so `readGenerations` succeeds at the top of the election and only the
    // write-ahead at step 3 fails. `generations` is also the one record
    // `removeGenerationPair` never touches, which is what makes the failure land at step 3
    // rather than earlier.
    //
    // A first version of this arm blocked `ENDPOINT_FILE` with a directory. That instrument
    // is unusable: `rmSync(path, {force:true})` on a directory throws EFAULT when run
    // directly but did NOT throw under the test runner, so the arm silently proved nothing.
    // It is recorded as an instrument trap rather than worked around.
    writeGenerations(dir, initialGenerations());
    chmodSync(join(dir, GENERATIONS_FILE), 0o444);
    const { deps, events } = harness();

    let threw = false;
    try { await elect(req(), deps); } catch { threw = true; }
    // If the write unexpectedly succeeded this arm proves nothing, so fail loudly rather
    // than pass vacuously.
    expect(threw).toBe(true);

    // Both records landed => both precede the increment.
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(true);
    expect(existsSync(join(dir, ENDPOINT_FILE))).toBe(true);
    // The increment did NOT land, and the spawn never ran => the increment sits between the
    // records and the spawn, which is the write-ahead §4.11.5 specifies.
    chmodSync(join(dir, GENERATIONS_FILE), 0o666);
    const g = readGenerations(dir);
    expect(g.status).toBe('ok');
    if (g.status === 'ok') expect(g.record.generationsOpened).toBe(0);
    expect(events).not.toContain('spawn');
    // And the lock was still released on the throwing path — a lock held past a throw is
    // §4.11.3's bricking failure arriving by a different route.
    expect(events).toContain('release');
  });

  test('a stale pair is cleared and rotated unconditionally by the next lock holder', async () => {
    writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(1));
    writeEndpoint(dir, '\\\\.\\pipe\\stale-generation');
    const staleToken = (readToken(dir) as { record: { token: string } }).record.token;

    const { deps } = harness();
    const r = await elect(req(), deps);
    expect(r.status).toBe('elected');

    expect((readToken(dir) as { record: { token: string } }).record.token).not.toBe(staleToken);
    expect((readEndpoint(dir) as { record: { endpoint: string } }).record.endpoint)
      .not.toBe('\\\\.\\pipe\\stale-generation');
  });

  test('`T` is NOT returned to the elector — no cached secret on the legitimate path', async () => {
    const { deps } = harness();
    const r = await elect(req(), deps);
    expect(r.status).toBe('elected');
    // Structural: nothing token-shaped may leave this function. The elector re-reads `R`
    // like every other participant (§4.3).
    expect(Object.keys(r).some((k) => /token/i.test(k))).toBe(false);
    expect(JSON.stringify(r)).not.toContain((readToken(dir) as { record: { token: string } }).record.token);
  });
});

/* ========================================================================= */
/* §4.11.5 — the write-ahead is what makes a failed start visible             */
/* ========================================================================= */

describe('CP-063 §4.11.5 — spawn failure stays visible to the next election', () => {
  test('DISCRIMINATING: a failed spawn leaves opened > closed and is NOT rolled back', async () => {
    const { deps, events } = harness({ spawn: async () => { throw new Error('bun refused to launch'); } });
    const r = await elect(req(), deps);
    expect(r.status).toBe('spawn_failed');

    const g = readGenerations(dir);
    expect(g.status).toBe('ok');
    if (g.status === 'ok') {
      // Rolling this back would hide a reproducible startup failure from the very bound
      // designed to stop it looping — the next election must read this as unclean.
      expect(g.record.generationsOpened).toBe(1);
      expect(g.record.generationsClosed).toBe(0);
    }
    expect(events).toContain('release');
  });

  test('the NEXT election classifies that as unclean and counts it', async () => {
    const { deps: d1 } = harness({ spawn: async () => { throw new Error('nope'); } });
    await elect(req(), d1);

    const { deps: d2 } = harness();
    const r = await elect(req(), d2);
    expect(r.status).toBe('elected');
    if (r.status === 'elected') expect(r.priorClass).toBe('unclean');

    const g = readGenerations(dir);
    if (g.status === 'ok') expect(g.record.failureCount).toBe(1);
  });

  test('CONTROL: a clean `idle` marker does NOT increment the failure count', async () => {
    // §9.1 item 14: the negative control must include a clean-exit cycle. Without this arm
    // an implementation that counts every generation would pass every crash-only test.
    const { deps: d1 } = harness();
    await elect(req(), d1);
    writeSupervisorExit(dir, 'idle');

    const { deps: d2 } = harness();
    const r = await elect(req(), d2);
    expect(r.status).toBe('elected');
    if (r.status === 'elected') expect(r.priorClass).toBe('clean_idle');

    const g = readGenerations(dir);
    if (g.status === 'ok') expect(g.record.failureCount).toBe(0);
  });

  test('an ABSENT marker is unclean, never idle — the optimistic-parse inversion', async () => {
    const { deps: d1 } = harness();
    await elect(req(), d1);
    rmSync(join(dir, SUPERVISOR_EXIT_FILE), { force: true });

    const { deps: d2 } = harness();
    const r = await elect(req(), d2);
    if (r.status === 'elected') expect(r.priorClass).toBe('unclean');
  });

  test('the prior marker is CONSUMED, so it cannot be credited to a later generation', async () => {
    const { deps: d1 } = harness();
    await elect(req(), d1);
    writeSupervisorExit(dir, 'idle');
    const { deps: d2 } = harness();
    await elect(req(), d2);
    expect(existsSync(join(dir, SUPERVISOR_EXIT_FILE))).toBe(false);
  });
});

/* ========================================================================= */
/* Gates — both fire BEFORE issuance                                          */
/* ========================================================================= */

describe('CP-063 §4.11.3 / §4.7 — a lost race issues nothing', () => {
  test('DISCRIMINATING: losing the lock writes NO record at all', async () => {
    const { deps, events } = harness({ acquires: false });
    const r = await elect(req(), deps);
    expect(r.status).toBe('lost_race');
    // An implementation that issued before acquiring would double-rotate a live generation's
    // records from a client that never won the election.
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    expect(existsSync(join(dir, ENDPOINT_FILE))).toBe(false);
    expect(existsSync(join(dir, GENERATIONS_FILE))).toBe(false);
    expect(events).not.toContain('spawn');
    expect(events).not.toContain('release');
  });
});

describe('CP-063 §4.11.5 — the failure bound gates election before issuance', () => {
  test('a bound-exceeded record blocks, issues nothing, and persists the classification', async () => {
    writeGenerations(dir, {
      ...initialGenerations(), generationsOpened: 5, generationsClosed: 5,
      failureCount: BOUND.threshold, failureWindowStartedAtMs: 1_000_000,
    });
    const { deps, events } = harness();
    const r = await elect(req(), deps);
    expect(r.status).toBe('blocked');
    if (r.status === 'blocked') expect(r.reason).toBe('cooldown_active');
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    expect(events).not.toContain('spawn');
    expect(events).toContain('release');
  });

  test('DISCRIMINATING: a malformed `generations` does NOT reset the count', async () => {
    writeFileSync(join(dir, GENERATIONS_FILE), '{"schema":"sams.broker.generations/1"', 'utf8');
    const { deps, events } = harness();
    const r = await elect(req(), deps);
    expect(r.status).toBe('records_unusable');
    // Replacing a corrupt counter with a fresh zeroed record would erase an accumulated
    // failure count and make the bound self-clearing — the loop it exists to stop.
    expect(readFileSync(join(dir, GENERATIONS_FILE), 'utf8')).toBe('{"schema":"sams.broker.generations/1"');
    expect(events).not.toContain('spawn');
  });
});

describe('CP-063 §4.11.6 — GPU posture survives across generations', () => {
  test('a GPU-profile election is REFUSED while the posture is blocked', async () => {
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('gpu_blocked');
    expect(events).not.toContain('spawn');
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
  });

  test('CONTROL: a CPU-profile successor starts normally under the same posture', async () => {
    // §4.11.6: "CPU-profile successors are unaffected and start normally." Without this the
    // gate could be refusing everything and the arm above would prove nothing.
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'cpu' }), deps);
    expect(r.status).toBe('elected');
    expect(events).toContain('spawn');
  });

  test('explicit user authorization is the ONLY thing that opens the gate', async () => {
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'webgpu', userAuthorizedGpu: true }), deps);
    expect(r.status).toBe('elected');
    expect(events).toContain('spawn');
  });

  test('a `gpu_context_lost` exit re-blocks the posture for the NEXT generation', async () => {
    // The bypass both reviewers found: the supervisor that OBSERVED the loss is dead, so the
    // knowledge has to travel in the record or the next ordinary request restores what the
    // posture just prevented.
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'allowed', generationsOpened: 1, generationsClosed: 0 });
    writeSupervisorExit(dir, 'gpu_context_lost');

    const { deps } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('gpu_blocked');
    const g = readGenerations(dir);
    if (g.status === 'ok') expect(g.record.gpuPosture).toBe('blocked');
  });

  test('CONTROL: with posture `allowed` and no loss recorded, GPU election proceeds', async () => {
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'allowed' });
    const { deps } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('elected');
  });
});
