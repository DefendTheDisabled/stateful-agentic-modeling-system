/**
 * CP-063 Stage A — `R` derivation, the paired fail-closed read, and discovery (§4.3, §4.7,
 * §4.11.4, §4.11.5).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A ordering step 8).
 *
 * Three properties here are the ones an implementation gets wrong invisibly, so each is
 * tested by a **discriminating** arm rather than a happy-path assertion:
 *
 *   1. The derivation uses `||`, not `??`. Both behave identically for an *unset* variable;
 *      they differ only for an **empty** one. A test that only unsets the variable passes on
 *      either operator and establishes nothing.
 *   2. §4.7's retry budget is ONE allowance SHARED between the connect-and-start retry and
 *      the proof-failure re-read — *"not additive"*. Two separate counters satisfy each
 *      sentence individually and permit two reconnects. The discriminator is the **probe
 *      call count**, not the returned status, because both models return the same status.
 *   3. The re-read is a FRESH paired read. An implementation that re-probes the cached
 *      endpoint returns the same statuses on every test that does not rotate the record
 *      mid-call.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_RECONNECTS_PER_CALL,
  discover,
  readGenerationPair,
  resolveRuntimeDirectory,
  resolveRuntimeDirectoryWithBranch,
  runtimeDirectoryIdentity,
  withGenerationPair,
  type ProbeOutcome,
  type RuntimeDirectoryEnvironment,
} from '../../src/embedding/broker/discovery.js';
import {
  ENDPOINT_FILE,
  TOKEN_FILE,
  writeEndpoint,
  writeToken,
} from '../../src/embedding/broker/failure-record.js';
import { TOKEN_BYTES } from '../../src/embedding/broker/protocol.js';
import type { HealthObject } from '../../src/embedding/broker/protocol.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cp063-stage-a-discovery-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const T = new Uint8Array(TOKEN_BYTES).fill(7);
const HOME = join('C:', 'Users', 'someone');
// ACF per-user layout: the default R segments, literal here so the formula is checked independently.
const WINDOWS_R_SEGMENTS = ['ACF', 'sams', 'broker'] as const;
const POSIX_R_SEGMENTS = ['acf', 'sams', 'broker'] as const;

const READY: HealthObject = {
  protocolVersion: '1.0',
  buildIdentity: '0.0.0-test',
  workerGeneration: 'a'.repeat(32),
  state: 'ready',
  executionProfile: null,
  runtimeFacts: null,
} as unknown as HealthObject;

const STARTING: HealthObject = { ...READY, state: 'starting' } as unknown as HealthObject;

/* ========================================================================= */
/* §4.3 — the R derivation formula                                            */
/* ========================================================================= */

describe('CP-063 §4.3 — the `R` derivation formula', () => {
  test('XDG_STATE_HOME wins when set', () => {
    const r = resolveRuntimeDirectory({ XDG_STATE_HOME: join('X', 'state') }, 'win32', HOME);
    expect(r).toBe(join('X', 'state', ...WINDOWS_R_SEGMENTS));
  });

  test('DISCRIMINATING: an EMPTY XDG_STATE_HOME falls THROUGH — `||`, never `??`', () => {
    // The whole point. `??` would adopt `''` as the base and resolve R to a RELATIVE path
    // under whatever the process's working directory happens to be — which differs per
    // instance and forks the singleton (§4.3: "Two instances deriving different `R` values
    // still fork the singleton and fail §2.2").
    const r = resolveRuntimeDirectory({ XDG_STATE_HOME: '', LOCALAPPDATA: join('C:', 'LocalApp') }, 'win32', HOME);
    expect(r).toBe(join('C:', 'LocalApp', ...WINDOWS_R_SEGMENTS));
    // ...and the result is ABSOLUTE, which is the property the empty value would have
    // destroyed. Asserting only the equality above would still pass on an implementation
    // that produced a relative path from a different base.
    expect(r.startsWith('C:')).toBe(true);

    // CONTROL: an unset variable reaches the same place, so the arm above is genuinely
    // about emptiness rather than about the fallback existing at all.
    expect(resolveRuntimeDirectory({ LOCALAPPDATA: join('C:', 'LocalApp') }, 'win32', HOME)).toBe(r);
  });

  test('DISCRIMINATING: an EMPTY LOCALAPPDATA also falls through, to homedir', () => {
    const r = resolveRuntimeDirectory({ LOCALAPPDATA: '' }, 'win32', HOME);
    expect(r).toBe(join(HOME, 'AppData', 'Local', ...WINDOWS_R_SEGMENTS));
  });

  test('the POSIX branch is XDG-conformant and does not use AppData', () => {
    const r = resolveRuntimeDirectory({}, 'linux', '/home/someone');
    expect(r).toBe(join('/home/someone', '.local', 'state', ...POSIX_R_SEGMENTS));
    expect(r).not.toContain('AppData');
  });

  test('the formula is DETERMINISTIC for identical inputs — the singleton depends on it', () => {
    const env = { LOCALAPPDATA: join('C:', 'LocalApp') };
    expect(resolveRuntimeDirectory(env, 'win32', HOME)).toBe(resolveRuntimeDirectory(env, 'win32', HOME));
  });

  /**
   * **The derivation reports WHICH input produced it — a detector for the one invariant
   * failure with none.**
   *
   * §4.3 says it plainly: *"Two instances deriving different `R` values still fork the
   * singleton and fail §2.2."* Every mechanism is keyed to `R`, and nothing establishes that
   * two participants derived the same one. No arm anywhere varies it, because every fixture
   * supplies a per-scenario runtime directory — the harness is structurally incapable of
   * surfacing it. It is reachable in this very environment: the harness launcher redirects
   * `XDG_STATE_HOME`, so an instance under it and one without fork silently, each remaining
   * the true singleton of its own realm with every check still green.
   *
   * This does not fix that, and does not pretend to: the divergent instances never meet, so
   * no runtime check can compare them. What it does is make the branch a first-class fact
   * instead of an untested `||` chain, so two record sets can be attributed rather than
   * puzzled over.
   */
  test('the derivation reports which branch produced `R`, at all four', () => {
    const cases: Array<[ReturnType<typeof resolveRuntimeDirectoryWithBranch>['branch'], Parameters<typeof resolveRuntimeDirectoryWithBranch>]> = [
      ['xdg_state_home', [{ XDG_STATE_HOME: join('X', 'state') }, 'win32', HOME]],
      ['localappdata', [{ XDG_STATE_HOME: '', LOCALAPPDATA: join('C:', 'LocalApp') }, 'win32', HOME]],
      ['home_appdata_local', [{ LOCALAPPDATA: '' }, 'win32', HOME]],
      ['home_local_state', [{}, 'linux', '/home/someone']],
    ];
    for (const [expected, args] of cases) {
      expect(resolveRuntimeDirectoryWithBranch(...args).branch).toBe(expected);
    }
    // Every branch is distinctly labelled — a mapping that collapsed two would still satisfy
    // a per-case assertion if both cases expected the same label.
    expect(new Set(cases.map(([b]) => b)).size).toBe(4);
  });

  test('the label cannot drift from the path — one formula, and the delegation is asserted', () => {
    // The real risk in reporting a branch is a SECOND copy of the `||` chain: a label that is
    // correct until someone edits one of the two. `resolveRuntimeDirectory` delegates, and
    // this is what holds that. Includes the two empty-string fall-throughs, which are exactly
    // where a duplicated chain using `??` instead of `||` would diverge.
    const envs: RuntimeDirectoryEnvironment[] = [
      { XDG_STATE_HOME: join('X', 'state') },
      { XDG_STATE_HOME: '', LOCALAPPDATA: join('C:', 'LocalApp') },
      { LOCALAPPDATA: '' },
      {},
    ];
    for (const env of envs) {
      for (const platform of ['win32', 'linux']) {
        expect(resolveRuntimeDirectoryWithBranch(env, platform, HOME).path)
          .toBe(resolveRuntimeDirectory(env, platform, HOME));
      }
    }
  });
});

describe('CP-063 §4.11.1a / §4.11.2 — the identity derived from `R` for object names', () => {
  test('is namespace-safe, bounded, and stable', () => {
    const id = runtimeDirectoryIdentity(join('C:', 'LocalApp', 'ACF', 'sams', 'broker'));
    // Win32 object names forbid `\` — it is the namespace separator — so a raw path would be
    // rejected or silently truncated into a cross-user collision.
    expect(id).not.toContain('\\');
    expect(id).not.toContain('/');
    expect(id).not.toContain(':');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).toBe(runtimeDirectoryIdentity(join('C:', 'LocalApp', 'ACF', 'sams', 'broker')));
  });

  test('DISCRIMINATING: case-insensitive, because Windows paths are', () => {
    // Two instances spelling LOCALAPPDATA with different casing must reach the SAME object,
    // or they fork the singleton while both believe they hold it.
    expect(runtimeDirectoryIdentity('C:\\LocalApp\\sams', 'win32'))
      .toBe(runtimeDirectoryIdentity('c:\\localapp\\SAMS', 'win32'));
    // CONTROL: genuinely different directories must NOT collide, or the case-folding above
    // would be passing on an implementation that returns a constant.
    expect(runtimeDirectoryIdentity('C:\\LocalApp\\sams', 'win32'))
      .not.toBe(runtimeDirectoryIdentity('C:\\LocalApp\\sams2', 'win32'));
  });

  test('CP-093 §3.2: Linux case-distinct directories must not share an identity', () => {
    expect(runtimeDirectoryIdentity('/private/SAMS', 'linux'))
      .not.toBe(runtimeDirectoryIdentity('/private/sams', 'linux'));
    expect(runtimeDirectoryIdentity('/private/SAMS', 'linux'))
      .toBe(runtimeDirectoryIdentity('/private/SAMS', 'linux'));
  });
});

/* ========================================================================= */
/* §4.3 / §4.11.5 — the paired, fail-closed read                              */
/* ========================================================================= */

describe('CP-063 §4.3 — paired read of `R/token` + `R/endpoint`, fail-closed', () => {
  test('both present and valid reads ok', () => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\sams-broker-abc');
    const read = readGenerationPair(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.endpoint.endpoint).toBe('\\\\.\\pipe\\sams-broker-abc');
  });

  test('BOTH absent is `absent` — the ordinary cold start, not a fault', () => {
    expect(readGenerationPair(dir).status).toBe('absent');
  });

  test('DISCRIMINATING: a TORN pair is `malformed`, never `absent`, in both directions', () => {
    // §4.11.5's half-rotated state. Treating it as `absent` would race a live election by
    // reporting a clean cold start, so the two must not collapse.
    writeToken(dir, T);
    const tokenOnly = readGenerationPair(dir);
    expect(tokenOnly.status).toBe('malformed');
    if (tokenOnly.status === 'malformed') expect(tokenOnly.detail).toContain('torn pair');

    rmSync(join(dir, TOKEN_FILE), { force: true });
    writeEndpoint(dir, '\\\\.\\pipe\\x');
    const endpointOnly = readGenerationPair(dir);
    expect(endpointOnly.status).toBe('malformed');
    if (endpointOnly.status === 'malformed') expect(endpointOnly.detail).toContain('torn pair');
  });

  test('a corrupt record is `malformed`, and names which one', () => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\x');
    writeFileSync(join(dir, ENDPOINT_FILE), '{"schema":"sams.broker.endpoint/1"', 'utf8'); // truncated
    const read = readGenerationPair(dir);
    expect(read.status).toBe('malformed');
    if (read.status === 'malformed') expect(read.detail).toContain('endpoint');
  });

  test('an overbroad ACL fails closed, and the verifier is REACHED', () => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\x');
    const seen: string[] = [];
    const read = readGenerationPair(dir, (p) => { seen.push(p); return false; });
    expect(read.status).toBe('malformed');
    // ARRIVAL CALIBRATION: the verifier must actually have been consulted. A read that
    // never called it would fail closed for some other reason and this arm would be
    // asserting nothing about the ACL path.
    expect(seen.some((p) => p.endsWith(TOKEN_FILE))).toBe(true);
    // CONTROL: a permissive verifier on identical files reads ok, so the refusal above is
    // attributable to the verifier rather than to the records.
    expect(readGenerationPair(dir, () => true).status).toBe('ok');
  });
});

describe('CP-063 §4.3 — `T` is not cached across attempts', () => {
  test('the token bytes are ZEROED after the attempt returns', async () => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\x');
    let captured: Uint8Array | null = null;
    const result = await withGenerationPair(dir, async ({ token }) => {
      captured = token;
      // Inside the scope the secret is intact — otherwise the zeroing would be trivially
      // satisfied by never providing it.
      expect(Array.from(token.slice(0, 4))).toEqual([7, 7, 7, 7]);
      return 'used';
    });
    expect(result.ok).toBe(true);
    expect(captured).not.toBeNull();
    expect(Array.from(captured!)).toEqual(new Array(TOKEN_BYTES).fill(0));
  });

  test('zeroing happens even when the attempt THROWS', async () => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\x');
    let captured: Uint8Array | null = null;
    await expect(withGenerationPair(dir, async ({ token }) => {
      captured = token;
      throw new Error('probe blew up');
    })).rejects.toThrow('probe blew up');
    // A `finally` that only runs on the success path leaves `T` live in memory on exactly
    // the failure paths a squatter or a bug produces.
    expect(Array.from(captured!)).toEqual(new Array(TOKEN_BYTES).fill(0));
  });

  test('an unusable pair never invokes the attempt at all', async () => {
    let invoked = false;
    const result = await withGenerationPair(dir, async () => { invoked = true; return 1; });
    expect(result.ok).toBe(false);
    expect(invoked).toBe(false);
  });
});

/* ========================================================================= */
/* §4.3 / §4.7 / §4.11.4 — discovery                                          */
/* ========================================================================= */

function probeReturning(...outcomes: ProbeOutcome[]) {
  const calls: Array<{ endpoint: string; token: Uint8Array }> = [];
  let i = 0;
  const fn = async (endpoint: string, token: Uint8Array): Promise<ProbeOutcome> => {
    calls.push({ endpoint, token: new Uint8Array(token) });
    const out = outcomes[Math.min(i, outcomes.length - 1)]!;
    i += 1;
    return out;
  };
  return { fn, calls };
}

const UNREACHABLE: ProbeOutcome = { status: 'unreachable', detail: 'nothing listening' };
const PROOF_FAILED: ProbeOutcome = { status: 'proof_failed', detail: 'proof_s invalid' };
const HEALTHY: ProbeOutcome = { status: 'healthy', health: READY };
const NOT_READY: ProbeOutcome = { status: 'not_ready', health: STARTING };

describe('CP-063 §4.3 — discovery is read-record then PROBE', () => {
  beforeEach(() => {
    writeToken(dir, T);
    writeEndpoint(dir, '\\\\.\\pipe\\gen-1');
  });

  test('a healthy peer connects on the first attempt, spending no reconnect', async () => {
    const { fn, calls } = probeReturning(HEALTHY);
    const r = await discover(dir, fn);
    expect(r.status).toBe('connected');
    expect(r.reconnectsUsed).toBe(0);
    expect(calls.length).toBe(1);
    // The probe receives the endpoint FROM THE RECORD, not a constant.
    expect(calls[0]!.endpoint).toBe('\\\\.\\pipe\\gen-1');
    expect(Array.from(calls[0]!.token.slice(0, 2))).toEqual([7, 7]);
  });

  test('no records at all is `no_supervisor` — the auto-start path, not a fault', async () => {
    rmSync(join(dir, TOKEN_FILE), { force: true });
    rmSync(join(dir, ENDPOINT_FILE), { force: true });
    const { fn, calls } = probeReturning(HEALTHY);
    const r = await discover(dir, fn);
    expect(r.status).toBe('no_supervisor');
    expect(r.reconnectsUsed).toBe(0);
    // Nothing was probed: there was no endpoint to probe.
    expect(calls.length).toBe(0);
  });

  test('unusable records are `records_unusable`, distinct from a cold start', async () => {
    writeFileSync(join(dir, TOKEN_FILE), 'not json', 'utf8');
    let recordReads = 0;
    const { fn, calls } = probeReturning(HEALTHY);
    const r = await discover(dir, fn, () => { recordReads += 1; return true; });
    expect(r.status).toBe('records_unusable');
    expect(r.reconnectsUsed).toBe(1);
    expect(calls).toHaveLength(0);
    // Token + endpoint on each of two paired reads. This proves the retry ran;
    // the returned status alone is identical to the pre-fix behavior.
    expect(recordReads).toBe(4);
  });

  test('DISCRIMINATING: a torn pair heals on the one fresh reread and connects', async () => {
    rmSync(join(dir, ENDPOINT_FILE), { force: true });
    const { fn, calls } = probeReturning(HEALTHY);

    // `discover` performs the first synchronous paired read before its first
    // await. Publish the missing half while that malformed result is queued for
    // continuation; only a real fresh reread can observe it.
    const pending = discover(dir, fn);
    writeEndpoint(dir, 'healed-endpoint');
    const r = await pending;

    expect(r.status).toBe('connected');
    expect(r.reconnectsUsed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.endpoint).toBe('healed-endpoint');
  });

  test('one transient unreachable is retried, and then connects', async () => {
    const { fn, calls } = probeReturning(UNREACHABLE, HEALTHY);
    const r = await discover(dir, fn);
    expect(r.status).toBe('connected');
    expect(r.reconnectsUsed).toBe(1);
    expect(calls.length).toBe(2);
  });

  test('a persistent unreachable ends as `endpoint_unreachable` within the budget', async () => {
    const { fn, calls } = probeReturning(UNREACHABLE);
    const r = await discover(dir, fn);
    expect(r.status).toBe('endpoint_unreachable');
    expect(calls.length).toBe(MAX_RECONNECTS_PER_CALL + 1);
  });

  test('a persistent proof failure ends as `unproven_peer` — repair-ELIGIBLE (§4.11.3)', async () => {
    const { fn, calls } = probeReturning(PROOF_FAILED);
    const r = await discover(dir, fn);
    // §4.11.3: a peer that writes valid bytes but cannot prove possession is unresponsive
    // for repair purposes, "otherwise an endpoint squatter could answer forever and make
    // election repair unreachable".
    expect(r.status).toBe('unproven_peer');
    expect(calls.length).toBe(MAX_RECONNECTS_PER_CALL + 1);
  });

  test('DISCRIMINATING: the retry budget is ONE SHARED allowance, not one per cause', async () => {
    // §4.7: the proof re-read is "distinct from but NOT ADDITIVE to the connect-and-start
    // retry: one call performs at most one reconnect in total."
    //
    // Two separate counters satisfy each sentence individually and permit TWO reconnects.
    // Both models return `unproven_peer` here, so the status proves nothing — the
    // discriminator is the CALL COUNT. Separate counters would probe three times.
    const { fn, calls } = probeReturning(UNREACHABLE, PROOF_FAILED, HEALTHY);
    const r = await discover(dir, fn);
    expect(calls.length).toBe(2);
    expect(r.status).toBe('unproven_peer');
    expect(r.reconnectsUsed).toBe(1);
    // The third outcome was never reached — had the budget been additive, this call would
    // have connected and the status would read `connected`.
    expect(r.status).not.toBe('connected');
  });

  test('DISCRIMINATING: the retry re-reads BOTH records fresh, never re-probing a cache', async () => {
    // §4.7: "an idle-exit/election may have rotated either record between discovery and
    // proof". An implementation that caches the endpoint returns identical statuses on every
    // other test in this file, so this is the only arm that catches it.
    let call = 0;
    const seen: string[] = [];
    const fn = async (endpoint: string): Promise<ProbeOutcome> => {
      seen.push(endpoint);
      call += 1;
      if (call === 1) {
        // An election rotates the pair between the two attempts.
        writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(9));
        writeEndpoint(dir, '\\\\.\\pipe\\gen-2');
        return PROOF_FAILED;
      }
      return HEALTHY;
    };
    const r = await discover(dir, fn);
    expect(r.status).toBe('connected');
    expect(seen).toEqual(['\\\\.\\pipe\\gen-1', '\\\\.\\pipe\\gen-2']);
  });

  test('DISCRIMINATING: a rotation that removes the records is not read as a cold start', async () => {
    // The retry's fresh read can find the pair mid-rotation. That must surface as its own
    // status rather than as `no_supervisor`, which would auto-start a second supervisor
    // against a live election.
    let call = 0;
    const fn = async (): Promise<ProbeOutcome> => {
      call += 1;
      if (call === 1) { rmSync(join(dir, ENDPOINT_FILE), { force: true }); return UNREACHABLE; }
      return HEALTHY;
    };
    const r = await discover(dir, fn);
    expect(r.status).toBe('records_unusable');
  });

  test('a torn-first then absent reread spends the budget and cannot authorize election', async () => {
    let probes = 0;
    const fn = async (): Promise<ProbeOutcome> => {
      probes += 1;
      return HEALTHY;
    };

    // First synchronous read is torn. Remove the surviving half before the
    // fresh reread: only D-2 reaches no_supervisor with budget already spent.
    rmSync(join(dir, ENDPOINT_FILE), { force: true });
    const pending = discover(dir, fn);
    rmSync(join(dir, TOKEN_FILE), { force: true });
    const r = await pending;
    expect(r.status).toBe('no_supervisor');
    expect(r.reconnectsUsed).toBe(1);
    expect(probes).toBe(0);
  });

  test('a proven but NOT-READY peer is ordinary unavailability, never repair-eligible', async () => {
    // §4.11.4: "A mutually proven, responsive endpoint is not repaired by a monitor."
    // Collapsing this into `unproven_peer` would let a monitor terminate a healthy
    // supervisor that is merely still starting.
    const { fn, calls } = probeReturning(NOT_READY);
    const r = await discover(dir, fn);
    expect(r.status).toBe('not_ready');
    expect(r.reconnectsUsed).toBe(0);
    // It does NOT spend a retry: there is nothing to retry, the peer answered and proved.
    expect(calls.length).toBe(1);
  });
});
