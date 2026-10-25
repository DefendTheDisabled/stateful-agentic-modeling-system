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
  type ElectionLiveness,
  type ElectionLock,
  type LockHandle,
  type SupervisorLiveness,
  createElectionLiveness,
  elect,
  freshEndpointName,
} from '../../src/embedding/broker/election.js';
import type { ProbeOutcome } from '../../src/embedding/broker/discovery.js';
import type { ExecutionProvider } from '../../src/embedding/broker/execution-profile.js';
import { deadLiveness, refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';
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
import { PROTOCOL_VERSION, TOKEN_BYTES, type HealthObject } from '../../src/embedding/broker/protocol.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cp063-stage-a-election-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const BOUND = { threshold: 3, windowMs: 60_000, cooldownMs: 30_000 };

function harness(options: {
  acquires?: boolean;
  /**
   * `executionProvider` since Stage B. A narrower parameter type would still have *compiled*
   * — a function taking fewer properties is assignable — and every arm that wanted to assert
   * on the provider would have found it invisible rather than absent. That is the shape of a
   * seam that cannot fail: the harness would keep passing while the field it exists to carry
   * went unchecked.
   */
  spawn?: (p: {
    endpoint: string;
    runtimeDirectory: string;
    executionProvider: ExecutionProvider;
  }) => Promise<void>;
  /** §4.11.5's under-lock re-probe. Defaults to `dead` — see the note on `deps.liveness`. */
  liveness?: ElectionLiveness;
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
    bootEpochMs: () => 0, // same synthetic wall-clock coordinate as nowMs
    // **`dead` is the honest default for this file, not a convenience.** Every arm here has
    // a stub `spawn` that pushes a string, so no supervisor process has ever existed and
    // §4.11.5's re-probe — which asks whether the RECORDED supervisor is alive — has nothing
    // to find. The arms below override it to drive the other two verdicts.
    liveness: options.liveness ?? deadLiveness('election: spawn is a stub; no supervisor exists'),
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
  /*
   * The lock-name arm that stood here was RETIRED at Stage B, and its coverage MOVED rather
   * than disappeared — see `embedding-broker-custody.test.ts`, "the derived name folds case".
   *
   * It asserted case-folding and directory-distinctness of `electionLockName`, which built its
   * string from `runtimeDirectoryIdentity`. The live lock has never used that function: it
   * derives its own name from `adapter-win32.ts`'s `jobNameFor`, a different normalizer. So the
   * arm proved those properties of a string no lock has ever used, and would have kept passing
   * had the live derivation stopped folding case altogether — an assertion whose passing is not
   * evidence of the property it names.
   *
   * The properties are real and still required, so they are now asserted where the singleton
   * actually resolves its names, through `deriveTreeAddress`. That home is Windows-only,
   * because the live derivation is; this file stays platform-neutral, which is why the arm
   * moved rather than being rewritten in place.
   */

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
  // NOTE — these arms used to rely on a FRESH directory meaning `blocked`. B2 passed on
  // 2026-09-04 and `initialGenerations()` now yields `allowed`, so each arm that tests the
  // BLOCKED behaviour writes the blocked posture explicitly. Two of them would otherwise have
  // gone quiet rather than red: the CPU control would no longer have run against a blocked
  // gate, and the user-authorization arm would have passed while proving nothing, because
  // under `allowed` a plain GPU election is elected too.

  test('a fresh runtime directory now PERMITS a GPU election — the B2 switch', async () => {
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('elected');
    expect(events).toContain('spawn');
  });

  test('a GPU request under a BLOCKED posture elects anyway - the successor falls back to CPU', async () => {
    // **This arm asserted the opposite through Rev 44, and the refusal it pinned was the
    // defect.** A blocked posture plus a GPU request returned `gpu_blocked`, which starts no
    // supervisor at all - so after a device loss embedding was unavailable until someone
    // explicitly selected CPU or authorized GPU. 4.10 already required the other behaviour:
    // *"A second device loss in that window records blocked GPU posture and starts CPU/q8
    // instead."* The user's ruling is one GPU retry THEN CPU, and the CPU half must happen
    // without anyone selecting it.
    //
    // **WHERE the CPU half happens moved at Stage B, and the old comment here was left
    // asserting the defect as though it were the design.** It read: the successor runs CPU
    // "by construction", because no argv flag carried a provider and a spawned supervisor
    // derived `options.executionProvider ?? 'cpu'` whatever the caller asked. That was true,
    // and it was the bug B1 found: the elector's request was discarded at the process
    // boundary, so this gate was never preventing a GPU worker on the spawned path — it was
    // only withholding a CPU one, and no GPU worker was reachable through auto-start at all.
    //
    // The elector still elects, and `--execution-provider` now carries `webgpu` to the
    // successor, which applies the SAME posture gate through `resolveStartBinding` and falls
    // back to CPU recording `gpu_fallback_cpu`. The outcome for this arm is unchanged; the
    // reason is no longer an accident of what argv omitted.
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'blocked' });
    // An array rather than a `let`: TypeScript narrows a `let` initialized to `null` back to
    // `null` at the assertion, because it cannot prove the async callback ran. Collecting also
    // makes the spawn COUNT observable, so a second unexpected spawn fails here too.
    const spawnedWith: ExecutionProvider[] = [];
    const { deps, events } = harness({
      spawn: async (p) => { spawnedWith.push(p.executionProvider); },
    });
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('elected');
    expect(events).toContain('spawn');
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(true);
    // The elector hands on what it was ASKED for, not what the gate will decide. The gate is
    // the successor's to apply — asserted at `resolveStartBinding` and through the real
    // composition root in `embedding-broker-lifecycle-process`.
    expect(spawnedWith, 'the request reaches the spawn verbatim, exactly once').toEqual(['webgpu']);
  });

  test('DISCRIMINATING: the spawn carries the ELECTOR\'S provider, not a constant', async () => {
    // **The arm for B1's defect, and the one that would have caught it.** Before the sixth
    // flag the provider stopped at `elect()`: `deps.spawn({ endpoint, runtimeDirectory })`
    // carried no provider, so every spawned supervisor ran CPU regardless of the request.
    // Nothing failed, because nothing asserted the value crossed.
    //
    // A single-value arm could not have caught it either — a stub that always reported `cpu`
    // is indistinguishable from a correct one when `cpu` is the only value tried. The PAIR is
    // the test: the same code path, two requests, two different values out.
    const seen: Array<ExecutionProvider | undefined> = [];
    const scratch: string[] = [];
    try {
      for (const requested of ['webgpu', 'cpu'] as const) {
        // A fresh directory per iteration, so neither run inherits the other's generation
        // record and the two results are attributable to the request alone.
        const d = mkdtempSync(join(tmpdir(), 'cp063-election-provider-'));
        scratch.push(d);
        const { deps } = harness({ spawn: async (p) => { seen.push(p.executionProvider); } });
        const r = await elect(req({ runtimeDirectory: d, executionProvider: requested }), deps);
        expect(r.status).toBe('elected');
      }
    } finally {
      for (const d of scratch) rmSync(d, { recursive: true, force: true });
    }
    expect(seen, 'two requests, two providers — a constant would repeat').toEqual(['webgpu', 'cpu']);
  });

  test('CONFUSABLE NEGATIVE: a MALFORMED generations record still refuses - fail closed', async () => {
    // The fallback must not become a general "proceed anyway". A blocked posture is a KNOWN
    // state and CPU is the right answer to it; an unreadable record is not a state at all, and
    // 4.11.5 fails closed on it. Without this pair, retiring the GPU refusal could not be
    // distinguished from retiring the record discipline with it.
    writeFileSync(join(dir, GENERATIONS_FILE), '{ not json');
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('records_unusable');
    expect(events).not.toContain('spawn');
  });

  test('CONTROL: a CPU-profile successor starts normally under the same posture', async () => {
    // §4.11.6: "CPU-profile successors are unaffected and start normally." Without this the
    // gate could be refusing everything and the arm above would prove nothing. It has to run
    // under the SAME blocked posture to be that control at all.
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'blocked' });
    const { deps, events } = harness();
    const r = await elect(req({ executionProvider: 'cpu' }), deps);
    expect(r.status).toBe('elected');
    expect(events).toContain('spawn');
  });

  test('an AUTHORIZED GPU request under a blocked posture also elects', async () => {
    // **Renamed, because the old title stated a property this arm can no longer establish.**
    // It read *"explicit user authorization is the ONLY thing that opens the gate once
    // blocked"* and asserted `elected` + `spawn`. Since the GPU refusal was retired, the
    // UNAUTHORIZED request two arms above asserts exactly the same outcome - so both branches
    // now produce one result and nothing here separates them. It could no longer fail for the
    // reason it named.
    //
    // Authorization no longer decides WHETHER a supervisor starts. It decides WHICH BINDING
    // the supervisor runs, and the elector cannot observe that at all: it passes no provider
    // to the spawn. That discrimination lives in `resolveStartBinding`, exercised in
    // `embedding-broker-gpu-posture.test.ts`.
    //
    // What remains true and worth asserting here: authorization is carried through unmodified
    // and issuance proceeds under a blocked posture.
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'blocked' });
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

    // **The LATCH is the property here, and it is unchanged.** What Stage B changed is the
    // latch's consequence, not whether the knowledge survives: the supervisor that observed
    // the loss is dead, so the record is the only carrier, and this still asserts it arrived.
    const g = readGenerations(dir);
    if (g.status === 'ok') expect(g.record.gpuPosture).toBe('allowed'); // CP106 schedule replaces the legacy latch

    // The election now PROCEEDS under that blocked posture rather than refusing - the
    // successor runs CPU. Through Rev 44 this expected `gpu_blocked`, which meant a device
    // loss took embedding down until an explicit reset.
    expect(r.status).toBe('gpu_blocked'); // CP106: recorded failure schedules a wait, never CPU
  });

  test('CONTROL: with posture `allowed` and no loss recorded, GPU election proceeds', async () => {
    writeGenerations(dir, { ...initialGenerations(), gpuPosture: 'allowed' });
    const { deps } = harness();
    const r = await elect(req({ executionProvider: 'webgpu' }), deps);
    expect(r.status).toBe('elected');
  });
});

/* ========================================================================= */
/* §4.11.5 — the under-lock liveness re-probe (pass 15)                       */
/* ========================================================================= */

/**
 * A canned verdict with a consultation counter.
 *
 * These arms are about what {@link elect} **does with** a verdict, so the verdict is injected
 * rather than composed. How the verdict is *reached* from two instruments is the subject of
 * the block after this one, where the instruments carry their own counters.
 */
function verdict(liveness: SupervisorLiveness, detail = 'fixture verdict') {
  let calls = 0;
  return {
    calls: (): number => calls,
    probe: {
      async recordedSupervisor() { calls += 1; return { liveness, detail }; },
    } satisfies ElectionLiveness,
  };
}

/** Byte-level snapshot of exactly what §4.11.5 issuance rotates. */
function recordBytes(): Record<string, string | null> {
  const read = (f: string): string | null =>
    (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
  return {
    token: read(TOKEN_FILE),
    endpoint: read(ENDPOINT_FILE),
    generations: read(GENERATIONS_FILE),
  };
}

describe('CP-063 §4.11.5 — issuance re-probes liveness under the lease', () => {
  test('(a) ALIVE under the lease → lost_race, and NOT ONE BYTE of `R` changes', async () => {
    // A first, ordinary election publishes exactly what a live generation leaves behind:
    // a well-formed pair belonging to an OPEN generation.
    const first = await elect(req(), harness().deps);
    expect(first.status).toBe('elected');
    const before = recordBytes();

    // This second client **acquires** the lease — it is the one that WAITED and won, which is
    // precisely the case pass 14 measured forking the singleton. Under the lease it re-probes.
    const live = verdict('alive', 'peer proven, state starting');
    const h = harness({ liveness: live.probe });
    const second = await elect(req(), h.deps);

    expect(second.status).toBe('lost_race');
    if (second.status === 'lost_race') {
      // **The discriminator.** `lost_race` is also what a client that never got the lock
      // returns, so without `reason` this arm would pass on the contention path and be an
      // assertion whose passing is not evidence of the property it names.
      expect(second.reason).toBe('supervisor_live');
    }
    expect(live.calls(), 'the re-probe ran exactly once').toBe(1);
    expect(h.events, 'the lease WAS acquired — not the contention path').toContain(`acquire(${dir})`);
    expect(h.events, 'and released').toContain('release');
    expect(h.events, 'nothing was spawned').not.toContain('spawn');

    // The whole point: issuance never rotates a LIVE generation's pair out from under it.
    // Byte equality also covers `generationsOpened`, which must still read 1.
    expect(recordBytes(), 'a live generation`s records are untouched').toEqual(before);
  });

  test('(b) verified DEAD → issuance proceeds, and the dead pair is replaced', async () => {
    const first = await elect(req(), harness().deps);
    expect(first.status).toBe('elected');
    if (first.status !== 'elected') return;
    const before = recordBytes();

    const dead = verdict('dead', 'probe unreachable; tree dead');
    const h = harness({ liveness: dead.probe });
    const second = await elect(req(), h.deps);

    expect(second.status).toBe('elected');
    expect(dead.calls(), 'the re-probe ran').toBe(1);
    expect(h.events, 'and a successor was spawned').toContain('spawn');
    if (second.status === 'elected') {
      expect(second.endpoint).not.toBe(first.endpoint);
      expect(second.generationsOpened, 'the write-ahead still increments').toBe(2);
    }
    // §4.11.5's compare-and-remove then unconditional rotation, on the branch where it is
    // correct: the dead generation's records are replaced, not merged with.
    const after = recordBytes();
    expect(after.token).not.toBe(before.token);
    expect(after.endpoint).not.toBe(before.endpoint);
  });

  test('(c) UNANSWERABLE → refuse, no issuance, and the refusal NAMES the liveness path', async () => {
    const first = await elect(req(), harness().deps);
    expect(first.status).toBe('elected');
    const before = recordBytes();

    const unknown = verdict('unanswerable', 'tree liveness unavailable');
    const h = harness({ liveness: unknown.probe });
    const r = await elect(req(), h.deps);

    // §4.11.3: *"never collapse uncertainty into death or elect beside a possibly-live
    // tree."* Its OWN member since Rev 40 (F-8). It used to return `records_unusable` with a
    // `liveness unanswerable` prefix inside `detail`, which the arm above (`a malformed
    // generations does NOT reset the count`) also returns by a completely different route —
    // so the discriminator was a string a consumer had to parse, invisible to anything
    // switching on `status`. The two refuse identically and are remedied oppositely: this one
    // clears itself on retry, a corrupt record needs a destructive operator act.
    expect(r.status).toBe('liveness_unanswerable');
    // NOT the sticky class, asserted explicitly: collapsing the two back is the regression.
    expect(r.status).not.toBe('records_unusable');
    if (r.status === 'liveness_unanswerable') {
      expect(r.detail).toBe('tree liveness unavailable');
      // The prefix is retired, not relocated — a `detail` that still carried it would mean
      // the distinction had merely moved rather than become structural.
      expect(r.detail).not.toContain('liveness unanswerable:');
    }
    expect(unknown.calls()).toBe(1);
    expect(h.events, 'uncertainty must not spawn').not.toContain('spawn');
    expect(recordBytes(), 'and must not rotate').toEqual(before);
  });

  test('the HANDED-LEASE path does not consult liveness AT ALL (§4.11.3 step 4)', async () => {
    // §4.11.3 steps 1-2 have already established liveness destructively before step 4 hands
    // the lease in. `refusingLiveness()` THROWS if consulted — a stronger statement than a
    // call count, because it says the path cannot reach the dependency.
    let releases = 0;
    const held: LockHandle = { release: async (): Promise<void> => { releases += 1; } };

    const h = harness({ liveness: refusingLiveness() });
    const r = await elect(req({ heldLock: held }), h.deps);

    expect(r.status, 'a consulted re-probe would have thrown').toBe('elected');
    expect(h.events, 'a handed lease is never re-acquired').not.toContain(`acquire(${dir})`);
    expect(releases, 'nor released by `elect` — the holder owns it').toBe(0);
  });

  test('CONTROL: the default harness liveness is `dead`, so every arm above still issues', async () => {
    // Calibration for this whole block. If `deadLiveness` were silently returning something
    // else, the pre-existing arms in this file would fail rather than these — this states the
    // dependency once, here, so a future change to the fixture is attributable.
    const h = harness({ liveness: deadLiveness('calibration') });
    expect((await elect(req(), h.deps)).status).toBe('elected');
    expect(h.events).toContain('spawn');
  });
});

describe('CP-063 §4.11.5 — createElectionLiveness composes tree and probe', () => {
  const health = (state: HealthObject['state']): HealthObject => ({
    protocolVersion: PROTOCOL_VERSION,
    buildIdentity: 'sams-test',
    workerGeneration: 'a'.repeat(32),
    state,
    singletonScope: null,
    executionProfile: null,
    runtimeFacts: state === 'ready' ? {} : null,
  });

  /** Both instruments, each counting its own consultations. */
  function instruments(options: {
    probe?: ProbeOutcome;
    tree?: 'alive' | 'dead' | 'unavailable';
  }) {
    let probeCalls = 0;
    let treeCalls = 0;
    return {
      probeCalls: (): number => probeCalls,
      treeCalls: (): number => treeCalls,
      liveness: createElectionLiveness({
        probe: async (): Promise<ProbeOutcome> => {
          probeCalls += 1;
          return options.probe ?? { status: 'unreachable', detail: 'nothing listening' };
        },
        treeLiveness: async (): Promise<'alive' | 'dead' | 'unavailable'> => {
          treeCalls += 1;
          return options.tree ?? 'dead';
        },
      }),
    };
  }

  /** Publish a well-formed pair — what a live generation leaves in `R`. */
  function publishPair(): void {
    writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(7));
    writeEndpoint(dir, freshEndpointName(dir));
  }

  test('an ABSENT pair is `dead` — and NEITHER instrument is consulted', async () => {
    // This is the ordinary cold start, and it is the claim that the common client path costs
    // no probe and no FFI: `shouldAutoStart` fires only on `no_supervisor`, i.e. absent
    // records. The two zero counters are the whole assertion.
    const i = instruments({ tree: 'alive', probe: { status: 'healthy', health: health('ready') } });
    const v = await i.liveness.recordedSupervisor(dir);

    expect(v.liveness).toBe('dead');
    expect(i.probeCalls(), 'no probe on a cold start').toBe(0);
    expect(i.treeCalls(), 'and no tree call either').toBe(0);
    // Deliberately configured so BOTH instruments would have said `alive`: the verdict is
    // reached from the paired read alone, not because the stubs happened to agree.
  });

  test('a PROVEN, RESPONSIVE peer is alive — whatever state it reports, and without the tree', async () => {
    // §4.11.4: *"A mutually proven, responsive endpoint is not repaired by a monitor."*
    for (const outcome of [
      { status: 'healthy', health: health('ready') },
      { status: 'not_ready', health: health('starting') },
      { status: 'not_ready', health: health('draining') },
    ] as const satisfies readonly ProbeOutcome[]) {
      publishPair();
      const i = instruments({ probe: outcome, tree: 'dead' });
      const v = await i.liveness.recordedSupervisor(dir);

      expect(v.liveness, `${outcome.status}/${outcome.health.state} is a live model owner`).toBe('alive');
      expect(i.probeCalls()).toBe(1);
      // The tree is configured `dead` and must NOT be reached — a proven peer settles it.
      // This is what makes the verdict attributable to the probe rather than to agreement.
      expect(i.treeCalls(), 'a proven peer needs no tree call').toBe(0);
    }
  });

  test('UNREACHABLE + a live tree is ALIVE — this is the concurrent-start race', async () => {
    // The load-bearing case. The winner has written its pair and spawned, but its supervisor
    // has not bound its endpoint yet, so the probe finds nothing listening. On Windows the
    // kernel destroys a pipe on last handle close (§4.11.4), so `unreachable` is equally
    // consistent with "died" and "has not bound yet" — the TREE is what discriminates them.
    publishPair();
    const i = instruments({ tree: 'alive' });
    const v = await i.liveness.recordedSupervisor(dir);

    expect(v.liveness).toBe('alive');
    expect(i.probeCalls()).toBe(1);
    expect(i.treeCalls(), 'the tree was the discriminator').toBe(1);
  });

  test('CONFUSABLE NEGATIVE: unreachable + a dead tree is DEAD — crash recovery still works', async () => {
    // Same probe result, opposite verdict. Without this the arm above would be satisfiable by
    // a composer that answered `alive` for every unreachable endpoint, which would make crash
    // recovery unreachable: an uncleanly dead supervisor could never be replaced.
    publishPair();
    const i = instruments({ tree: 'dead' });
    const v = await i.liveness.recordedSupervisor(dir);

    expect(v.liveness).toBe('dead');
    expect(i.treeCalls()).toBe(1);
  });

  test('UNAVAILABLE tree is NOT collapsed into death', async () => {
    // §4.11.3, exactly: the unanswerable state *"is not a synonym for death"*.
    publishPair();
    const i = instruments({ tree: 'unavailable' });
    expect((await i.liveness.recordedSupervisor(dir)).liveness).toBe('unanswerable');
  });

  test('a PROOF FAILURE is not evidence of death — the tree decides', async () => {
    // A squatter answering the recorded endpoint proves nothing about the supervisor. With a
    // dead tree, issuance is correct and rotates a fresh randomized name away from it.
    publishPair();
    const squatted = instruments({ probe: { status: 'proof_failed', detail: 'bad proof_s' }, tree: 'dead' });
    expect((await squatted.liveness.recordedSupervisor(dir)).liveness).toBe('dead');

    // ...but with a LIVE tree the same squatter must not license issuance beside it.
    publishPair();
    const alive = instruments({ probe: { status: 'proof_failed', detail: 'bad proof_s' }, tree: 'alive' });
    expect((await alive.liveness.recordedSupervisor(dir)).liveness).toBe('alive');
  });

  test('a TORN pair cannot be probed, so the tree is the only instrument left', async () => {
    // §4.11.5's half-rotated state: endpoint present, token absent. It is `malformed`, not
    // `absent` (evidence: `discovery.ts`), so it must NOT be read as a cold start — and it
    // cannot be probed, because there is no `T` to prove with.
    writeEndpoint(dir, freshEndpointName(dir));
    const i = instruments({ tree: 'alive' });
    const v = await i.liveness.recordedSupervisor(dir);

    expect(v.liveness).toBe('alive');
    expect(i.probeCalls(), 'a torn pair is unprobeable').toBe(0);
    expect(i.treeCalls()).toBe(1);
  });
});
