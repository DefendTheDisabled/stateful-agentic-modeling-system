/**
 * CP-063 Stage A — Windows custody composite (§9.1 items 11 and 12).
 *
 * Authored: Partner-Opus 2026-09-01 (CP-063 Rev 31, Stage-A ordering step 2).
 *
 * ## Coverage, stated precisely rather than implied by the filename
 *
 * §7.2a maps this file to §9.1 items **11, 12, 16**.
 *   - **Item 11** (custody choreography and handle custody) and **item 12** (monitor
 *     addressing, readback on both jobs, PID-reuse refusal) are covered here.
 *   - **Item 16** (GPU posture across generations) is **NOT covered and is not claimed.**
 *     It asserts that neither §4.3 auto-start nor §4.11.3 successor election spawns a
 *     GPU-profile worker without user action — behaviour owned by `election.ts`,
 *     `discovery.ts` and `failure-record.ts`, none of which exists at step 2. A test
 *     written against absent machinery would assert nothing.
 *   - The **election-lock crash arm** appears here as *supplementary* evidence for the
 *     primitive `adapter-win32.ts` implements. §7.2a assigns §9.1 item 13 to
 *     `embedding-broker-lifecycle.test.ts`, and nothing here discharges that assignment;
 *     the alternative was shipping an implemented primitive with zero evidence for a
 *     whole phase.
 *
 * ## Every custody assertion carries a control
 *
 * An A0 probe reported job custody that had **never been configured**, because the flag
 * was written at the wrong struct offset and `SetInformationJobObject` returned success
 * anyway. That is why readback exists — and why a readback that cannot fail is no
 * readback. Where a claim is about discrimination, the control here is *confusable* with
 * the positive.
 *
 * ## Windows-only, by scope
 *
 * §7.2a narrows Stage A to Windows. Off Windows these tests skip rather than pretend, and
 * the dispatch itself is asserted to refuse.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testInterpreterProof } from '../fixtures/broker-interpreter-fixture.js';
const INTERPRETER_PROOF = await testInterpreterProof();
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  awaitTreeEmpty,
  createWindowsCustodyBackend,
  decideSingletonNames,
  openProcessWithReadableError,
  resolveSingletonNames,
} from '../../src/embedding/broker/adapter-win32.js';
import { selectCustodyBackend } from '../../src/embedding/broker/adapter.js';
import {
  TREE_DEATH_VERIFICATION_MS,
  TREE_DEATH_VERIFICATION_POLL_MS,
} from '../../src/embedding/broker/constants.js';
import * as w32 from '../../src/embedding/broker/ffi-win32.js';
import {
  MINIMAL_ENVIRONMENT_ALLOWLIST,
  buildAllowlistedEnvironment,
  buildBrokerLaunchSpec,
  buildCommandLine,
  quoteWin32Argument,
  encodeEnvironmentBlock,
} from '../../src/embedding/broker/launch.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import {
  GATED_WORKER_SOURCE,
  GRANDCHILD_SOURCE,
  UNGATED_WORKER_SOURCE,
} from '../fixtures/broker-gate-fixtures.js';
import type { CustodyLaunchRequest, ProcessIdentity } from '../../src/embedding/broker/custody-backend.js';

const IS_WINDOWS = process.platform === 'win32';
const RUN_ID = `custody-${Date.now()}`;
const ROOT = join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`);
const SRC = join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker');

const backend = createWindowsCustodyBackend();
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Child fixtures are materialized into the disposable root rather than added as repo
 *  files: §7.2a enumerates the fixture paths, and none of these is among them. This also
 *  follows the A1 precedent, where the probe's child roles lived in a temp root. */
function materializeFixtures(): void {
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  mkdirSync(join(ROOT, 'raw'), { recursive: true });

  const adapterUrl = pathToFileURL(join(SRC, 'adapter-win32.ts')).href;
  // §23.6's fixtures speak the REAL release frame. The supervisor encodes it with the same
  // two calls `worker-host.ts:493` makes — `encodeRequestFrame(encodeWorkerRelease(id))` —
  // rather than a hand-written `{"kind":"go"}`, which would drift silently and leave these
  // arms proving containment for a protocol nothing else speaks.
  const protocolUrl = pathToFileURL(join(SRC, 'protocol.ts')).href;
  const framingUrl = pathToFileURL(join(SRC, 'framing.ts')).href;

  // Grandchild: exists only so descendant death is observable rather than inferred.
  // Sourced from the shared fixture module so the §23.6 pair and the landed composite below
  // observe the identical child rather than two definitions that could drift apart.
  writeFileSync(join(ROOT, 'grandchild.mjs'), GRANDCHILD_SOURCE);

  // §23.6's pair. Written from the SAME constants the static ordering arm analyses, so the
  // bytes that run here are the bytes that arm proved something about. Duplicating this text
  // into the two test files would diverge in the one direction neither could see.
  writeFileSync(join(ROOT, 'worker-gated.mjs'), GATED_WORKER_SOURCE);
  writeFileSync(join(ROOT, 'worker-ungated.mjs'), UNGATED_WORKER_SOURCE);

  // Worker: spawns a grandchild, records both pids, then idles.
  writeFileSync(join(ROOT, 'worker.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag] = process.argv;
const gcFile = path.join(root, 'raw', 'gc-' + tag + '.json');
Bun.spawn([process.execPath, path.join(root, 'grandchild.mjs'), root, gcFile], { stdio: ['ignore','ignore','ignore'] });
await new Promise((r) => setTimeout(r, 400));
fs.writeFileSync(path.join(root, 'raw', 'worker-' + tag + '.json'), JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`);

  // Supervisor: holds the transferred outer handle, creates inner jobs on command.
  writeFileSync(join(ROOT, 'supervisor.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag] = process.argv;
const { createWindowsCustodyBackend } = await import(${JSON.stringify(adapterUrl)});
const { encodeWorkerRelease, generateNonce } = await import(${JSON.stringify(protocolUrl)});
const { encodeRequestFrame } = await import(${JSON.stringify(framingUrl)});
const backend = createWindowsCustodyBackend();
const ev = (o) => fs.appendFileSync(path.join(root, 'raw', 'sup-' + tag + '.jsonl'), JSON.stringify({ t: Date.now(), ...o }) + '\\n');
const workers = new Map();
ev({ event: 'supervisor_started', pid: process.pid });
fs.writeFileSync(path.join(root, 'sup-' + tag + '.ready'), String(process.pid));
const cmdPath = path.join(root, 'cmd-' + tag + '.txt');
let done = false;
while (!done) {
  if (fs.existsSync(cmdPath)) {
    const lines = fs.readFileSync(cmdPath, 'utf8').split('\\n').map((s) => s.trim()).filter(Boolean);
    fs.rmSync(cmdPath, { force: true });
    for (const line of lines) {
      const [cmd, a, b] = line.split(/\\s+/);
      if (cmd === 'mkworker') {
        const spawnedAfterMs = Date.now();
        const child = Bun.spawn([process.execPath, path.join(root, 'worker.mjs'), root, a], {
          cwd: path.join(root, 'run'),
          env: { SystemRoot: process.env.SystemRoot ?? '' },
          stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        });
        const res = await backend.adoptWorkerGeneration({ processId: child.pid, spawnedAfterMs });
        if (!res.ok) {
          try { child.kill(); } catch (e) { void e; }
          ev({ event: 'mkworker_failed', tag: a, failure: res.failure }); continue;
        }
        workers.set(a, res.value);
        const selfId = await backend.readProcessIdentity(process.pid);
        const inInner = await backend.containsProcess(res.value, res.value.worker);
        const supInInner = selfId.ok ? await backend.containsProcess(res.value, selfId.value) : null;
        ev({ event: 'worker_created', tag: a,
             workerPid: res.value.worker.processId,
             ownership: res.value.ownership.killOnOwnerRelease,
             worker_in_inner: inInner.ok ? inInner.value : null,
             supervisor_in_inner: supInInner && supInInner.ok ? supInInner.value : null });
      } else if (cmd === 'mkgated' || cmd === 'mkungated') {
        // 23.6: the gated pair. Identical handling except which source runs and whether
        // adoption is deliberately delayed, so a difference in outcome is attributable to
        // the fixture's ordering rather than to how the supervisor treated it.
        const gated = cmd === 'mkgated';
        const script = gated ? 'worker-gated.mjs' : 'worker-ungated.mjs';
        const adoptDelayMs = Number(b || 0);
        const spawnedAfterMs = Date.now();
        const child = Bun.spawn(
          [process.execPath, path.join(root, script), root, a,
           ${JSON.stringify(protocolUrl)}, ${JSON.stringify(framingUrl)}],
          { cwd: path.join(root, 'run'),
            env: { SystemRoot: process.env.SystemRoot ?? '' },
            stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        );
        // The negative arm delays adoption so the ungated worker's grandchild is created
        // BEFORE the inner job exists. Job membership is not retroactive, so that child stays
        // outside it. This converts 23.6's ordinary race - which adoption almost always wins
        // - into a determined outcome, which is the only way a runtime arm can exhibit the
        // escape at all.
        if (adoptDelayMs > 0) await new Promise((r) => setTimeout(r, adoptDelayMs));
        const res = await backend.adoptWorkerGeneration({ processId: child.pid, spawnedAfterMs });
        if (!res.ok) {
          try { child.kill(); } catch (e) { void e; }
          ev({ event: 'mkworker_failed', tag: a, failure: res.failure }); continue;
        }
        workers.set(a, res.value);
        const selfId = await backend.readProcessIdentity(process.pid);
        const inInner = await backend.containsProcess(res.value, res.value.worker);
        const supInInner = selfId.ok ? await backend.containsProcess(res.value, selfId.value) : null;

        // ---- only now, 'go' - the same two calls worker-host.ts:493 makes ----
        child.stdin.write(encodeRequestFrame(encodeWorkerRelease(generateNonce())));
        await child.stdin.flush();
        ev({ event: 'released', tag: a });

        // The grandchild records its own pid; we then ask the OS whether it is inside THIS
        // generation's inner job. For the gated source it cannot exist before the line above.
        const gcFile = path.join(root, 'raw', 'gc-' + a + '.json');
        const gcDeadline = Date.now() + 8000;
        while (!fs.existsSync(gcFile) && Date.now() < gcDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        let gcPid = null; let gcInInner = null;
        if (fs.existsSync(gcFile)) {
          try { gcPid = JSON.parse(fs.readFileSync(gcFile, 'utf8')).pid; } catch (e) { void e; }
          if (gcPid !== null) {
            const gcId = await backend.readProcessIdentity(gcPid);
            if (gcId.ok) {
              const contained = await backend.containsProcess(res.value, gcId.value);
              gcInInner = contained.ok ? contained.value : null;
            }
          }
        }
        ev({ event: 'worker_created', tag: a, gated,
             workerPid: res.value.worker.processId,
             ownership: res.value.ownership.killOnOwnerRelease,
             worker_in_inner: inInner.ok ? inInner.value : null,
             supervisor_in_inner: supInInner && supInInner.ok ? supInInner.value : null,
             gc_pid: gcPid, gc_in_inner: gcInInner });
      } else if (cmd === 'killworker') {
        const w = workers.get(a);
        if (!w) { ev({ event: 'kill_no_such_worker', tag: a }); continue; }
        const r = await w.terminate(Number(b ?? 42));
        ev({ event: 'worker_terminated', tag: a, ok: r.ok, failure: r.ok ? null : r.failure });
      } else if (cmd === 'quit') { done = true; }
    }
  }
  await new Promise((r) => setTimeout(r, 60));
}
ev({ event: 'supervisor_exiting', pid: process.pid });
process.exit(0);
`);
}

const readEvents = (tag: string): Array<Record<string, unknown>> => {
  const p = join(ROOT, 'raw', `sup-${tag}.jsonl`);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
};
/** The worker's OWN append-only log. Its order is the ordering witness §23.6 needs. */
const readWorkerLog = (tag: string): Array<Record<string, unknown>> => {
  const p = join(ROOT, 'raw', `worker-${tag}.jsonl`);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
};
const readJson = (rel: string): Record<string, unknown> | null => {
  const p = join(ROOT, 'raw', rel);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { return null; }
};
const command = (tag: string, line: string): void => {
  appendFileSync(join(ROOT, `cmd-${tag}.txt`), `${line}\n`);
};
const waitFor = async (predicate: () => boolean, ms = 8000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(100);
  }
  return predicate();
};

// LIVENESS, not openability. A terminated process stays open-able while any handle to it
// survives, so an identity-readability predicate reports a killed worker as alive — measured
// before the distinction was added to the backend.
//
// Hoisted to module scope at pass 10: §23.6's arms need the identical predicate, and a second
// copy would be a second authority for "is this process dead" — the shape of drift this
// codebase keeps finding. The composite below is unchanged and still its first consumer.
const alive = async (pid: number): Promise<boolean> => {
  const id = await backend.readProcessIdentity(pid);
  if (!id.ok) return false; // not even open-able: certainly gone
  const a = await backend.isProcessAlive(id.value);
  // Three-valued since BF-1: `unanswerable` must NOT read as alive here, because this
  // predicate's negation drives `waitDead`. Only an affirmative `alive` counts as alive.
  return a.ok ? a.value === 'alive' : false;
};
const waitDead = async (pid: number, ms = 8000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await alive(pid))) return true;
    await sleep(100);
  }
  return !(await alive(pid));
};

function launchRequest(script: string, args: readonly string[]): CustodyLaunchRequest {
  return {
    executablePath: process.execPath,
    arguments: [join(ROOT, script), ...args],
    workingDirectory: join(ROOT, 'run'),
    // Rev 32 §4.8 step 4: Stage-A tests construct this and EVERY descendant environment
    // through the isolation helper, so provider use cannot write an ambient production
    // cache or log root. `XDG_CACHE_HOME` is a PROTECTED_ENV_KEY and is deliberately not
    // overridden here — the helper redirecting it into the supervised root is the point.
    environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
  };
}

beforeAll(() => {
  if (!IS_WINDOWS) return;
  materializeFixtures();
});

afterAll(async () => {
  if (!IS_WINDOWS) return;
  // Nothing outlives the test: terminate any surviving tree by its own address.
  for (const tag of ['t1', 't2', 't3', 't4']) {
    const addr = await backend.deriveTreeAddress(join(ROOT, tag));
    if (!addr.ok) continue;
    const tree = await backend.openTreeByAddress(addr.value);
    if (tree.ok) { await tree.value.terminate(1); await tree.value.dispose(); }
  }
  await sleep(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

/* ========================================================================= */
/* Backend contract, launch encoding, and identity guard                      */
/* ========================================================================= */

describe('CP-063 §9.1 — custody backend contract and platform scope', () => {
  test('dispatch refuses off-Windows and admits on Windows (§7.2a Windows-only scope)', () => {
    const refused = selectCustodyBackend(() => backend, 'linux');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe('platform_unsupported');
    // Confusable positive through the same path.
    const admitted = selectCustodyBackend(() => backend, 'win32');
    expect(admitted.ok).toBe(true);
  });

  test.if(IS_WINDOWS)('probeSupport passes on a host above the Windows 10 atomic-job floor', async () => {
    const r = await backend.probeSupport();
    expect(r.ok).toBe(true);
  });

  test.if(IS_WINDOWS)('tree address is deterministic per runtime directory, and distinct across directories', async () => {
    const a1 = await backend.deriveTreeAddress(join(ROOT, 'alpha'));
    const a2 = await backend.deriveTreeAddress(join(ROOT, 'alpha'));
    const b1 = await backend.deriveTreeAddress(join(ROOT, 'beta'));
    expect(a1.ok && a2.ok && b1.ok).toBe(true);
    if (a1.ok && a2.ok && b1.ok) {
      expect(JSON.stringify(a1.value)).toBe(JSON.stringify(a2.value));
      // Control: a different directory must NOT collide, or one broker could adopt another's tree.
      expect(JSON.stringify(a1.value)).not.toBe(JSON.stringify(b1.value));
    }
  });

  /* ----------------------------------------------------------------------- */
  /* §4.3 Stage-B — the singleton namespace                                    */
  /* ----------------------------------------------------------------------- */

  test.if(IS_WINDOWS)('the derived name folds case and normalizes trailing separators', async () => {
    // MOVED HERE from `embedding-broker-election.test.ts`, which asserted these properties of
    // `electionLockName` — a string the live lock never used (see that file's retirement
    // note). Asserted now through `deriveTreeAddress`, which is the derivation the singleton
    // actually resolves, so a regression in case-folding fails an arm instead of passing one.
    // **The NAMING fields, not the whole address.** `TreeAddressState.runtimeDirectory` echoes
    // the caller's path verbatim as provenance, so it does NOT fold — and it should not:
    // normalizing it would destroy the record of what was actually asked for, to no benefit,
    // since nothing addresses a tree by that field. The neighbouring determinism arm compares
    // whole blobs only because it passes the same spelling twice; that predicate is too broad
    // the moment the spellings differ, which is exactly what this arm varies.
    const naming = (v: unknown): string => {
      const s = v as { jobName: string; scope: string; openNames: readonly string[] };
      return JSON.stringify({ jobName: s.jobName, scope: s.scope, openNames: s.openNames });
    };

    const a = await backend.deriveTreeAddress('C:\\LocalApp\\sams\\broker');
    const folded = await backend.deriveTreeAddress('c:\\localapp\\SAMS\\broker');
    const trailing = await backend.deriveTreeAddress('C:\\LocalApp\\sams\\broker\\');
    const other = await backend.deriveTreeAddress('C:\\LocalApp\\sams\\other');
    expect(a.ok && folded.ok && trailing.ok && other.ok).toBe(true);
    if (!(a.ok && folded.ok && trailing.ok && other.ok)) return;

    expect(naming(folded.value)).toBe(naming(a.value));
    expect(naming(trailing.value)).toBe(naming(a.value));
    // Control: distinctness must survive the folding, or two brokers share one tree.
    expect(naming(other.value)).not.toBe(naming(a.value));
  });

  test.if(IS_WINDOWS)('only the namespace prefix may carry a backslash', () => {
    // The retired arm asserted the name contained NO backslash. That was right for a bare
    // Stage-A name and is WRONG now: `Global\`/`Local\` are namespace prefixes, and the one
    // separator is exactly what makes the name cross-session. The real Win32 rule is that the
    // remainder carries none, so porting the old assertion verbatim would have failed a
    // correct name — and weakening it to "ignore backslashes" would stop catching a `R` path
    // leaking into the object name.
    const denied = (): number => 5;
    for (const names of [
      decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => null),
      decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', denied),
      decideSingletonNames('sams-cp063-broker-abc', null, denied),
    ]) {
      for (const name of [names.jobName, names.electionName, ...names.openNames]) {
        const prefix = /^(Global|Local)\\/u.exec(name);
        expect(name.slice(prefix === null ? 0 : prefix[0].length)).not.toContain('\\');
      }
    }
  });

  test.if(IS_WINDOWS)('the `Global\\` name carries the SID, and a different SID is a different name', () => {
    const ok = (): null => null;
    const a = decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', ok);
    const b = decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1001', ok);

    expect(a.scope).toBe('global');
    expect(a.jobName).toBe('Global\\sams-cp063-broker-abc-S-1-5-21-1-2-3-1000');
    expect(a.electionName).toBe('Global\\sams-cp063-broker-abc-S-1-5-21-1-2-3-1000-election');
    // The point of qualification: `Global\` is machine-wide, so two users sharing one `R`
    // path — reachable through a redirected `XDG_STATE_HOME` — must not share one singleton.
    expect(b.jobName).not.toBe(a.jobName);
    expect(b.electionName).not.toBe(a.electionName);
  });

  test.if(IS_WINDOWS)('a DENIED `Global\\` create falls back to the Stage-A `Local\\` names, once', () => {
    const ERROR_ACCESS_DENIED = 5;
    const denied = decideSingletonNames(
      'sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => ERROR_ACCESS_DENIED,
    );

    expect(denied.scope).toBe('local');
    expect(denied.denialError).toBe(ERROR_ACCESS_DENIED);
    expect(denied.sidAvailable).toBe(true);
    // §4.3: *"falls back to the existing `Local\` names"* — Stage A's exactly. The job name
    // stays bare and the mutex keeps its `Local\` prefix; neither gains the SID, because a
    // logon session already belongs to one user.
    expect(denied.jobName).toBe('sams-cp063-broker-abc');
    expect(denied.electionName).toBe('Local\\sams-cp063-broker-abc-election');
  });

  test.if(IS_WINDOWS)('CONFUSABLE NEGATIVE: a name COLLISION is not a denial and must not fall back', () => {
    // The dangerous misreading. `CreateMutexW`/`CreateJobObjectW` on an existing name return a
    // HANDLE to that object with `ERROR_ALREADY_EXISTS` as last error — which is the singleton
    // working: the second process must open the same object to lose the race on it. An
    // implementation that read collision as failure would give every later process its own
    // per-session lock, and the "singleton" would become one broker per session while every
    // arm asserting exclusivity still passed.
    const collided = decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => null);
    expect(collided.scope).toBe('global');
    expect(collided.denialError).toBeNull();

    // And the discriminating half: the SAME function DOES narrow when the probe genuinely
    // refuses. Without this pair, the arm above would pass on an implementation that could
    // never fall back at all.
    expect(decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => 5).scope)
      .toBe('local');
  });

  test.if(IS_WINDOWS)('a create that OPENED an existing object really does return a handle', () => {
    // The FFI half of the arm above: the decision function is only correct if
    // `probeGlobalNamespace`'s success/failure contract matches what Win32 actually does on a
    // taken name. Measured rather than assumed.
    const name = `Global\\sams-cp063-collision-probe-${RUN_ID}`;
    const first = w32.createMutex(name);
    expect(first.handle).not.toBe(w32.NULL_HANDLE);
    try {
      const second = w32.createMutex(name);
      try {
        expect(second.handle).not.toBe(w32.NULL_HANDLE);   // a handle, NOT a failure
        expect(second.alreadyExisted).toBe(true);           // and it names the collision
      } finally { w32.closeHandle(second.handle); }
    } finally { w32.closeHandle(first.handle); }
  });

  test.if(IS_WINDOWS)('NO SID forces `local` WITHOUT recording a denial — a distinct cause', () => {
    let probed = 0;
    const noSid = decideSingletonNames('sams-cp063-broker-abc', null, () => { probed += 1; return null; });

    expect(noSid.scope).toBe('local');
    expect(noSid.sidAvailable).toBe(false);
    // `null`, not an error code: the qualified name could not be FORMED, so no `Global\`
    // attempt was made. Reporting a denial here would tell an operator the namespace refused
    // them when it was never asked.
    expect(noSid.denialError).toBeNull();
    expect(probed).toBe(0);
    // Only one candidate is formable, so the opener has exactly one name to try.
    expect(noSid.openNames).toEqual(['sams-cp063-broker-abc']);
  });

  test.if(IS_WINDOWS)('openNames offers BOTH candidates, resolved scope first', () => {
    const g = decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => null);
    const l = decideSingletonNames('sams-cp063-broker-abc', 'S-1-5-21-1-2-3-1000', () => 5);

    // Resolved-first ordering, both directions. This is what keeps a monitor that resolved a
    // different scope than the creator from reading a LIVE tree as `tree_not_found` — which
    // `treeLiveness` maps to `dead`, electing a successor beside it.
    expect(g.openNames[0]).toBe(g.jobName);
    expect(g.openNames).toContain(l.jobName);
    expect(l.openNames[0]).toBe(l.jobName);
    expect(l.openNames).toContain(g.jobName);
  });

  test.if(IS_WINDOWS)('THIS HOST: an ordinary unelevated token resolves `global`, and the run is never elevated', () => {
    // Freeze row 9's measured half, as a standing arm rather than a one-off probe result.
    const names = resolveSingletonNames(join(ROOT, 'scope-live'));

    // ANNOUNCED, not silently skipped: if this host resolves `local`, that is a real result
    // and §13.5.1 requires it be reported as NON-DELIVERY of the selected cross-session scope
    // rather than converted to a pass by elevating the run.
    if (names.scope === 'local') {
      expect(names.sidAvailable === false || typeof names.denialError === 'number').toBe(true);
      return;
    }
    expect(names.scope).toBe('global');
    expect(names.sidAvailable).toBe(true);
    expect(names.denialError).toBeNull();
    expect(names.jobName.startsWith('Global\\sams-cp063-broker-')).toBe(true);
    expect(names.electionName.endsWith('-election')).toBe(true);
  });

  test.if(IS_WINDOWS)('the `Global\\` name carries NO session-specific component — the cross-session precondition', () => {
    // **What is actually measurable from one logon session, asserted; what is not, declared.**
    //
    // Freeze row 9 records the residual: *"No second logon session was available, so actual
    // same-user cross-session contention remains unmeasured."* This arm does NOT pretend to
    // close that — a process cannot create a second logon session to contend from. What it
    // establishes is the property that would make such contention work, and whose absence
    // would make it impossible: the name is a pure function of `(base, SID)`, with nothing
    // session-scoped in it. A name carrying a session id would resolve differently in every
    // session and could never be shared, however permissive the namespace was.
    const sid = 'S-1-5-21-1-2-3-1000';
    const first = decideSingletonNames('sams-cp063-broker-abc', sid, () => null);
    const second = decideSingletonNames('sams-cp063-broker-abc', sid, () => null);

    expect(second.jobName).toBe(first.jobName);
    expect(second.electionName).toBe(first.electionName);
    // `Session\<n>\` is the namespace that WOULD scope an object to one logon session; the
    // whole point of `Global\` is that it is not that. Checked as a negative because it is the
    // shape a well-meaning "make it per-session-safe" edit would introduce.
    expect(first.jobName).not.toMatch(/Session\\/u);
    expect(first.electionName).not.toMatch(/Session\\/u);
    expect(first.jobName.startsWith('Global\\')).toBe(true);
  });

  test.if(IS_WINDOWS)('monitor refuses a tree address that does not exist (confusable negative)', async () => {
    const addr = await backend.deriveTreeAddress(join(ROOT, 'no-such-runtime-dir'));
    expect(addr.ok).toBe(true);
    if (!addr.ok) return;
    const opened = await backend.openTreeByAddress(addr.value);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.failure.reason).toBe('tree_not_found');
  });

  test.if(IS_WINDOWS)('PID-reuse guard: a tampered start token is refused, a true one is accepted', async () => {
    const self = await backend.readProcessIdentity(process.pid);
    expect(self.ok).toBe(true);
    if (!self.ok) return;
    const serialized = backend.serializeIdentity(self.value);

    // POSITIVE control — the real record verifies.
    const good = await backend.verifyRecordedIdentity(serialized);
    expect(good.ok).toBe(true);

    // DISCRIMINATING arm — same live PID, different start time, must refuse.
    const tampered = { processId: serialized.processId, startToken: `${serialized.startToken}9` };
    const bad = await backend.verifyRecordedIdentity(tampered);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.failure.reason).toBe('identity_mismatch');
  });

  /**
   * §4.11.1a / §23.3 — the adoption start-time window, in the direction that can fail.
   *
   * **Added at pass 9 because a mutation survived.** Defeating the window entirely
   * (`if (false && startedAtMs < …)`) left `embedding-broker-custody.test.ts` at 9 pass / 0
   * fail: every arm supplied an honestly-recorded `spawnedAfterMs`, so the refusal branch
   * §23.3 describes as *"the ordinary wrong/stale-PID error"* had never been exercised. That
   * is a coverage gap rather than an equivalent mutant — the mutation changes behaviour on an
   * input the suite simply never supplied.
   *
   * **The obvious construction is unsafe and was rejected.** Adopting `process.pid` as the
   * "pre-existing process" reads well until the window is broken: adoption would proceed to
   * `AssignProcessToJobObject(inner, <test runner>)`, the supervisor-not-in-inner gate would
   * fire, rollback would close the inner handle, and kill-on-close would terminate the test
   * runner. An arm that is safe only while the code it tests is correct is not a safe arm.
   *
   * So the subject is a disposable child and the *claim* is what lies: `spawnedAfterMs` is set
   * 60 s in the future, which no already-running process can satisfy. The positive control
   * then adopts the SAME child with an honest instant and must succeed — without it, a
   * refusal could be attributable to anything about this child rather than to the window.
   */
  test.if(IS_WINDOWS)('the start-time window refuses a process that predates the recorded spawn instant', async () => {
    const script = join(ROOT, 'startwindow-child.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');

    const honestSpawnedAfterMs = Date.now();
    const child = Bun.spawn([process.execPath, script], {
      cwd: ROOT,
      env: { SystemRoot: process.env.SystemRoot ?? '' },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });

    try {
      // Give the child a moment to exist as a real process before adopting it.
      await new Promise((r) => setTimeout(r, 150));

      // NEGATIVE — the claim is that it was spawned 60 s from now. It cannot have been.
      const refused = await backend.adoptWorkerGeneration({
        processId: child.pid,
        spawnedAfterMs: Date.now() + 60_000,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.failure.reason).toBe('identity_mismatch');

      // POSITIVE CONTROL — same child, honest instant. Establishes the refusal above is
      // attributable to the window and not to this child being unadoptable for some other
      // reason (unopenable, already exited, wrong access).
      const adopted = await backend.adoptWorkerGeneration({
        processId: child.pid,
        spawnedAfterMs: honestSpawnedAfterMs,
      });
      expect(adopted.ok).toBe(true);
      if (adopted.ok) {
        // Terminating through the custody object is the only correct disposal: the inner job
        // is armed kill-on-close, so simply dropping the handle would race the child's death.
        const terminated = await adopted.value.terminate(42);
        expect(terminated.ok).toBe(true);
      }
    } finally {
      try { child.kill(); } catch { /* already dead via the inner job */ }
    }
  }, 60_000);

  test('Win32 command-line quoting follows CommandLineToArgvW backslash rules', () => {
    expect(quoteWin32Argument('plain')).toBe('plain');
    expect(quoteWin32Argument('has space')).toBe('"has space"');
    // An argument needing no quotes keeps its trailing backslash VERBATIM. The doubling
    // rule applies only before a quote character, and an unquoted token emits none.
    // (A first version of this test asserted doubling here; the implementation was right
    // and the expectation was wrong.)
    expect(quoteWin32Argument('C:\\path\\')).toBe('C:\\path\\');
    // But once quoting IS triggered, a trailing backslash run must be doubled — otherwise
    // it escapes the closing quote and swallows the next argument.
    expect(quoteWin32Argument('C:\\a b\\')).toBe('"C:\\a b\\\\"');
    expect(quoteWin32Argument('a"b')).toBe('"a\\"b"');
    const cl = buildCommandLine('C:\\Program Files\\bun.exe', ['--conditions=browser', 'C:\\a b\\s.mjs']);
    expect(cl).toBe('"C:\\Program Files\\bun.exe" --conditions=browser "C:\\a b\\s.mjs"');
  });

  test('environment block is UTF-16LE, sorted, and double-NUL terminated', () => {
    const block = encodeEnvironmentBlock({ B: '2', a: '1' });
    const text = block.toString('utf16le');
    expect(text.startsWith('a=1\0B=2\0')).toBe(true);
    expect(text.endsWith('\0\0')).toBe(true);
  });

  /* ----------------------------------------------------------------------- */
  /* G-2 — six existing keys plus fixed Bun mode, as an EXACT set             */
  /* ----------------------------------------------------------------------- */

  /**
   * The seven names, written out **in the order `launch.ts` declares them**. Not read from
   * `MINIMAL_ENVIRONMENT_ALLOWLIST` — an expectation sourced from the constant under test
   * moves with it, which is the defect G-2 records for `L2_NORM_TOLERANCE`. Order is pinned
   * as well as membership because `encodeEnvironmentBlock` sorts case-insensitively and the
   * block is claimed byte-reproducible; a reordering here is a change to reviewed text.
   */
  const SEVEN_ALLOWLISTED = [
    'SystemRoot',
    'windir',
    'LOCALAPPDATA',
    'XDG_CACHE_HOME',
    'NUMBER_OF_PROCESSORS',
    'PATHEXT',
    'BUN_BE_BUN',
  ] as const;

  test('the allowlist is EXACTLY the six original keys plus fixed Bun mode, in that order', () => {
    expect(MINIMAL_ENVIRONMENT_ALLOWLIST.map((e) => e.key)).toEqual([...SEVEN_ALLOWLISTED]);
    // Every entry carries its own justification — the module's stated contract, so an eighth
    // key cannot be added silently without a reviewer seeing why.
    for (const entry of MINIMAL_ENVIRONMENT_ALLOWLIST) {
      expect(typeof entry.why === 'string' && entry.why.length > 20).toBe(true);
    }
  });

  test('the helper admits ONLY the seven, from a source that HAS the excluded keys', () => {
    // The confusable control is inside the input: the synthetic source carries `PATH`,
    // `TEMP`, `TMP`, `NODE_OPTIONS` and identity material, so their absence in the result is
    // attributable to the allowlist rather than to an input that never had them. Against an
    // empty source every assertion below would pass while establishing nothing.
    const source: Record<string, string> = {
      SystemRoot: 'C:\\Windows',
      windir: 'C:\\Windows',
      LOCALAPPDATA: 'C:\\lad',
      NUMBER_OF_PROCESSORS: '8',
      PATHEXT: '.COM;.EXE',
      BUN_BE_BUN: 'ambient-value-must-not-cross',
      BUN_OPTIONS: '--preload=ambient',
      PATH: 'C:\\evil;C:\\more',
      TEMP: 'C:\\temp',
      TMP: 'C:\\tmp',
      NODE_OPTIONS: '--inspect',
      USERNAME: 'someone',
      USERDOMAIN: 'somewhere',
      SAMS_SECRET: 'must-not-cross',
    };
    const env = buildAllowlistedEnvironment({ XDG_CACHE_HOME: 'C:\\cache' }, source);

    expect(Object.keys(env).sort()).toEqual([...SEVEN_ALLOWLISTED].sort());
    expect(env.BUN_BE_BUN).toBe('1');
    expect(Object.hasOwn(env, 'BUN_OPTIONS')).toBe(false);
    for (const excluded of ['PATH', 'TEMP', 'TMP', 'NODE_OPTIONS', 'USERNAME', 'USERDOMAIN', 'SAMS_SECRET']) {
      expect(Object.hasOwn(env, excluded)).toBe(false);
    }
    // The override supplies the VALUE for a key already on the list.
    expect(env.XDG_CACHE_HOME).toBe('C:\\cache');
    expect(env.PATHEXT).toBe('.COM;.EXE');
  });

  test('an override may fix a value but NEVER add a key — the helper enforces seven itself', () => {
    // Until pass 16C the override loop copied whatever it was given, so the six-key property
    // was a fact about `buildBrokerLaunchSpec`'s argument list rather than about this helper,
    // and a later caller could widen the environment with nothing to catch it.
    expect(() => buildAllowlistedEnvironment({ PATH: 'C:\\evil' }, {})).toThrow(/not on the broker allowlist/);
    expect(() => buildAllowlistedEnvironment({ TEMP: 'C:\\t' }, {})).toThrow(/not on the broker allowlist/);
    expect(() => buildAllowlistedEnvironment({ BUN_BE_BUN: '0' }, {})).toThrow(/Bun mode/);
    // POSITIVE CONTROL: the one override production actually passes is accepted, so the
    // guard above is a discrimination and not a blanket refusal.
    expect(() => buildAllowlistedEnvironment({ XDG_CACHE_HOME: 'C:\\c' }, {})).not.toThrow();
  });

  test('the PRODUCTION spec carries only the six plus fixed Bun mode, and no PATH or TEMP', () => {
    // ARRIVAL CALIBRATION, first: this process really has the variables whose absence is
    // asserted below. Without it, "the child gets no PATH" is equally satisfied by a parent
    // that has none — a different fact wearing the same result.
    expect(typeof process.env.PATH === 'string' && process.env.PATH.length > 0,
      'the parent must HAVE PATH, or its absence in the child proves nothing').toBe(true);
    const parentTemp = process.env.TEMP ?? process.env.TMP;
    expect(typeof parentTemp === 'string' && parentTemp.length > 0,
      'the parent must HAVE TEMP or TMP').toBe(true);

    const cacheRoot = join(ROOT, 'g2-cache');
    const spec = buildBrokerLaunchSpec({
      scriptPath: join(ROOT, 'worker.mjs'),
      interpreterProof: INTERPRETER_PROOF,
      workingDirectory: join(ROOT, 'run'),
      cacheRoot,
    });
    expect(spec.ok, spec.ok ? '' : `launch spec refused: ${spec.reason}`).toBe(true);
    if (!spec.ok) return;

    const keys = Object.keys(spec.spec.environment);
    // A SUBSET assertion rather than an exact one, and the reason is stated rather than a
    // weakening: `buildAllowlistedEnvironment` copies an allowlisted key only when this
    // process actually has it, and the isolation supervisor this suite runs under may not
    // pass all five inherited names through. Exactness is established by the helper arm
    // above against a synthetic source; what this arm adds is that the *production call*
    // introduces nothing the allowlist does not name.
    for (const key of keys) expect(SEVEN_ALLOWLISTED).toContain(key as (typeof SEVEN_ALLOWLISTED)[number]);
    for (const excluded of ['PATH', 'TEMP', 'TMP', 'NODE_OPTIONS', 'USERNAME']) {
      expect(Object.hasOwn(spec.spec.environment, excluded), `${excluded} must not cross`).toBe(false);
    }
    // And the one override production fixes, carried through to the child.
    expect(spec.spec.environment.XDG_CACHE_HOME).toBe(cacheRoot);
  });
});

/* ========================================================================= */
/* §9.1 item 11 / 12 — the composite, with child processes                    */
/* ========================================================================= */

describe('CP-063 §9.1 items 11 & 12 — two-level custody composite', () => {
  test.if(IS_WINDOWS)('custody transaction arms and READS BACK ownership on the outer job', async () => {
    const addr = await backend.deriveTreeAddress(join(ROOT, 't1'));
    expect(addr.ok).toBe(true);
    if (!addr.ok) return;

    const spawned = await backend.spawnCustodiedSupervisor(launchRequest('supervisor.mjs', [ROOT, 't1']), addr.value);
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    // §4.11.2 — the witness only exists because a readback matched the EXACT flag value.
    expect(spawned.value.ownership.killOnOwnerRelease).toBe('verified');
    expect(await waitFor(() => existsSync(join(ROOT, 'sup-t1.ready')))).toBe(true);

    // ---- inner job: nesting asserted in BOTH directions (item 11) ----
    command('t1', 'mkworker w1');
    expect(await waitFor(() => readEvents('t1').some((e) => e.event === 'worker_created'))).toBe(true);
    const created = readEvents('t1').find((e) => e.event === 'worker_created');
    expect(created?.ownership).toBe('verified');           // inner readback
    expect(created?.worker_in_inner).toBe(true);
    // THE decisive assertion: if the supervisor were in the inner job, terminating that
    // job would kill it too — silently restoring the one-job design (§4.11.1a).
    expect(created?.supervisor_in_inner).toBe(false);

    expect(await waitFor(() => readJson('worker-w1.json') !== null)).toBe(true);
    expect(await waitFor(() => readJson('gc-w1.json') !== null)).toBe(true);
    const workerPid = Number(readJson('worker-w1.json')?.pid);
    const gcPid = Number(readJson('gc-w1.json')?.pid);
    const supPid = spawned.value.supervisor.processId;

    // ---- selective termination: worker subtree dies, supervisor SURVIVES ----
    command('t1', 'killworker w1 42');
    expect(await waitFor(() => readEvents('t1').some((e) => e.event === 'worker_terminated'))).toBe(true);
    const term = readEvents('t1').find((e) => e.event === 'worker_terminated');
    expect(term?.ok).toBe(true);   // termination VERIFIED: job reported zero live processes

    expect(await waitDead(workerPid)).toBe(true);
    // Descendant death is OBSERVED, not inferred from the direct child.
    expect(await waitDead(gcPid)).toBe(true);
    // The control that makes both lines attributable to the inner-job termination rather
    // than to process-tree collapse: the supervisor is still running.
    expect(await alive(supPid)).toBe(true);

    // ---- replacement nests into a FRESH inner job ----
    command('t1', 'mkworker w2');
    expect(await waitFor(() => readEvents('t1').filter((e) => e.event === 'worker_created').length === 2)).toBe(true);
    const second = readEvents('t1').filter((e) => e.event === 'worker_created')[1];
    expect(second?.ownership).toBe('verified');
    expect(second?.supervisor_in_inner).toBe(false);

    // ---- item 12: a monitor terminates the whole tree BY NAME, holding no original handle ----
    const tree = await backend.openTreeByAddress(addr.value);
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    const killed = await tree.value.terminate(77);
    expect(killed.ok).toBe(true);    // verified: the whole job reports zero live processes
    await tree.value.dispose();

    expect(await waitDead(supPid)).toBe(true);
    await spawned.value.dispose();
  }, 60_000);
});

/* ========================================================================= */
/* §23.6 — the gate itself, at runtime                                        */
/* ========================================================================= */

/**
 * The runtime half of §23.6, paired with the static half in the quiescence test.
 *
 * **What the landed composite above does NOT establish.** Its dummy worker is ungated and
 * spawns its grandchild immediately, so the grandchild landing inside the inner job holds
 * because adoption completes within Bun's ~50 ms child startup — *by timing, not by the
 * gate.* Under ordinary timing a gated and an ungated worker are indistinguishable here,
 * which is why the discriminating instrument is the static ordering predicate and not this
 * file.
 *
 * **So what does a runtime arm add?** Two things the static arm cannot reach: that the gated
 * flow actually works end to end against real jobs (`go` is sent, parsed, and the grandchild
 * that follows is contained and dies with the tree), and — by *removing* the timing that
 * normally hides the difference — an exhibition of the escape the gate prevents. Delaying
 * adoption turns the race into a determined outcome: the ungated worker's grandchild is
 * created before the inner job exists, job membership is not retroactive, and selective
 * inner-job termination then leaves it alive. That is the failure `readJobProcessIds → zero`
 * would report as a verified descendant death.
 *
 * Each arm owns its own supervisor and tree address, per convention 11 — Bun's runner reaps
 * children that outlive the test that spawned them.
 */
describe('CP-063 §23.6 — the gated start, at runtime', () => {
  test.if(IS_WINDOWS)('ARM — a gated worker spawns only after `go`, and the whole subtree dies together', async () => {
    const addr = await backend.deriveTreeAddress(join(ROOT, 't3'));
    expect(addr.ok).toBe(true);
    if (!addr.ok) return;

    const spawned = await backend.spawnCustodiedSupervisor(launchRequest('supervisor.mjs', [ROOT, 't3']), addr.value);
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(await waitFor(() => existsSync(join(ROOT, 'sup-t3.ready')))).toBe(true);

    command('t3', 'mkgated g1');
    expect(await waitFor(() => readEvents('t3').some((e) => e.event === 'worker_created' && e.tag === 'g1'), 30_000)).toBe(true);
    const created = readEvents('t3').find((e) => e.event === 'worker_created' && e.tag === 'g1');

    expect(created?.gated).toBe(true);
    expect(created?.ownership).toBe('verified');
    expect(created?.worker_in_inner).toBe(true);
    expect(created?.supervisor_in_inner).toBe(false);
    // THE containment claim: the grandchild created after `go` is inside the inner job.
    expect(created?.gc_in_inner).toBe(true);

    // THE ORDERING WITNESS, from the worker's own append-only log. The parent asserts over
    // these bytes; the child never inspects its own behaviour (convention 2). This is the
    // runtime counterpart of the static arm — it says the release really did precede the
    // spawn in this execution, not merely in the source text.
    const log = readWorkerLog('g1');
    const released = log.findIndex((e) => e.event === 'released');
    const grandchild = log.findIndex((e) => e.event === 'grandchild_spawned');
    expect({ releasedFound: released >= 0, grandchildFound: grandchild >= 0 })
      .toEqual({ releasedFound: true, grandchildFound: true });
    expect(released).toBeLessThan(grandchild);

    // ---- selective inner-job termination: worker AND grandchild die, supervisor lives ----
    const workerPid = Number(created?.workerPid);
    const gcPid = Number(created?.gc_pid);
    expect(Number.isFinite(gcPid) && gcPid > 0).toBe(true);

    command('t3', 'killworker g1 42');
    expect(await waitFor(() => readEvents('t3').some((e) => e.event === 'worker_terminated' && e.tag === 'g1'))).toBe(true);
    expect(await waitDead(workerPid)).toBe(true);
    expect(await waitDead(gcPid)).toBe(true);
    // The control that makes both attributable to inner-job termination rather than to the
    // whole tree collapsing.
    expect(await alive(spawned.value.supervisor.processId)).toBe(true);

    const tree = await backend.openTreeByAddress(addr.value);
    if (tree.ok) { await tree.value.terminate(77); await tree.value.dispose(); }
    await spawned.value.dispose();
  }, 90_000);

  test.if(IS_WINDOWS)('CONFUSABLE NEGATIVE — ungated + delayed adoption leaks a grandchild OUTSIDE the inner job', async () => {
    const addr = await backend.deriveTreeAddress(join(ROOT, 't4'));
    expect(addr.ok).toBe(true);
    if (!addr.ok) return;

    const spawned = await backend.spawnCustodiedSupervisor(launchRequest('supervisor.mjs', [ROOT, 't4']), addr.value);
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(await waitFor(() => existsSync(join(ROOT, 'sup-t4.ready')))).toBe(true);

    // 600 ms is far longer than the ~50 ms startup adoption normally beats, so the grandchild
    // is created before the inner job exists on every run rather than on unlucky ones.
    command('t4', 'mkungated u1 600');
    expect(await waitFor(() => readEvents('t4').some((e) => e.event === 'worker_created' && e.tag === 'u1'), 30_000)).toBe(true);
    const created = readEvents('t4').find((e) => e.event === 'worker_created' && e.tag === 'u1');

    expect(created?.gated).toBe(false);
    // The WORKER is adopted correctly — this is not a broken adoption, which is what makes
    // the leak below attributable to the fixture's ordering and nothing else.
    expect(created?.ownership).toBe('verified');
    expect(created?.worker_in_inner).toBe(true);
    expect(created?.supervisor_in_inner).toBe(false);
    // THE ESCAPE: the grandchild predates the inner job, and membership is not retroactive.
    expect(created?.gc_in_inner).toBe(false);

    // The worker's own log shows the inverted order that produced it.
    const log = readWorkerLog('u1');
    const released = log.findIndex((e) => e.event === 'released');
    const grandchild = log.findIndex((e) => e.event === 'grandchild_spawned');
    expect({ releasedFound: released >= 0, grandchildFound: grandchild >= 0 })
      .toEqual({ releasedFound: true, grandchildFound: true });
    expect(grandchild).toBeLessThan(released);

    // ---- and the consequence: inner-job termination reports success while an orphan lives -
    const workerPid = Number(created?.workerPid);
    const gcPid = Number(created?.gc_pid);
    expect(Number.isFinite(gcPid) && gcPid > 0).toBe(true);

    command('t4', 'killworker u1 42');
    expect(await waitFor(() => readEvents('t4').some((e) => e.event === 'worker_terminated' && e.tag === 'u1'))).toBe(true);
    const terminated = readEvents('t4').find((e) => e.event === 'worker_terminated' && e.tag === 'u1');
    // The job reports zero live processes — a VERIFIED termination by its own predicate — and
    // that predicate's scope never included the grandchild asserted outside it above. THAT is
    // the unsound descendant-death proof the gate closes: `readJobProcessIds(inner) → zero`
    // is a statement about job members, and a pre-`go` spawn is not one.
    expect(terminated?.ok).toBe(true);
    expect(await waitDead(workerPid)).toBe(true);

    /*
     * ⚠ WHAT THIS ARM DELIBERATELY DOES **NOT** ASSERT, because it was measured false.
     *
     * The obvious next assertion — that the escaped grandchild is still ALIVE — was written,
     * run, and **failed**. Diagnosis, by a probe with no broker machinery in it at all
     * (evidence §25): a plain Bun process spawns a child with `stdio: 'ignore'`, the parent is
     * killed with `TerminateProcess`, and **the child dies with it**. Bun places spawned
     * children in its own kill-on-close containment on Windows. So the worker's death reaps
     * the orphan regardless of any job this code arms.
     *
     * That does not weaken §23.6 — it **strengthens** it. This arm removed the timing race
     * deliberately (adoption delayed far past the ~50 ms startup that normally hides the
     * difference) and the runtime *still* cannot exhibit the escape, now for a second and
     * more robust reason. The static ordering predicate is therefore not merely the cheaper
     * instrument; on this runtime it is the only one that can discriminate the gate at all.
     *
     * And the protection is **incidental, not a guarantee this design may rest on**: it is a
     * property of Bun's spawn on Windows, not of the broker. A worker started by any other
     * launcher — or a Bun whose behaviour changes — leaks exactly as modelled. The gate stays
     * load-bearing; what is measured here is that its necessity is not runtime-demonstrable.
     */
    const orphanOutlivedInnerJob = await alive(gcPid);
    expect(typeof orphanOutlivedInnerJob).toBe('boolean');

    // Clean up whatever survived: the outer tree owns everything either way.
    const tree = await backend.openTreeByAddress(addr.value);
    expect(tree.ok).toBe(true);
    if (tree.ok) { await tree.value.terminate(77); await tree.value.dispose(); }
    expect(await waitDead(gcPid)).toBe(true);
    await spawned.value.dispose();
  }, 90_000);
});

/* ========================================================================= */
/* Election lease — supplementary (§9.1 item 13 is owned by lifecycle.test)    */
/* ========================================================================= */

describe('CP-063 §4.11.3 — election lease (shape only; exclusivity is NOT provable here)', () => {
  /**
   * **What this block deliberately does NOT assert, and why.**
   *
   * A first version asserted that a second `acquireElectionLease` from this process is
   * refused. It is not, and that is **correct OS behaviour rather than a defect**: a named
   * mutex is *re-entrant for the owning thread*, so the second wait returns immediately.
   * The same re-entrancy also makes an "acquire → release → re-acquire" arm non-
   * discriminating, because it would pass even if `release()` did nothing.
   *
   * So **exclusivity and the crash arm require a second process** — which is exactly why
   * §7.2a assigns §9.1 item 13 to `embedding-broker-lifecycle.test.ts`, and why A0's own
   * finding was that exclusivity alone does not discriminate the primitive: a named mutex,
   * a byte-range lock and an `O_EXCL` file all elect one winner, and only the crash arm
   * separates the one that bricks. Nothing here discharges item 13.
   */
  test.if(IS_WINDOWS)('a lease is acquirable and reports abandonment honestly', async () => {
    const dir = join(ROOT, 'election');
    const lease = await backend.acquireElectionLease(dir);
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;

    // With no handle-keeper, abandonment is not observable — the backend must say so
    // rather than claim a signal it will not receive (§4.11.3).
    expect(['undetermined', true, false]).toContain(lease.value.priorHolderAbandoned);
    expect(lease.value.priorHolderAbandoned).toBe('undetermined');

    await lease.value.release();
    await lease.value.release(); // idempotent: a double release must not throw or corrupt
  });
});

/* ========================================================================= */
/* §4.2's two death instruments — BF-1 and BF-9                              */
/* ========================================================================= */

/**
 * The B2 v3 audit's two BROKER-SOURCE findings, which are the same class: §4.2 names two
 * death instruments and neither could be realized faithfully against the landed primitives.
 *
 *   - **BF-1** — `isProcessAlive` converted `ERROR_ACCESS_DENIED` into affirmative death, so
 *     a **live** process this account may not open was indistinguishable from one that does
 *     not exist. The comment above `killChild` in `worker-host.ts` already claimed the
 *     opposite — *"Three-valued on purpose … verified dead, still alive, or unverifiable"* —
 *     which is how the defect survived: the property was asserted in prose and defeated in
 *     the instrument beneath it.
 *   - **BF-9** — `terminate()` polled 50 × 20 ms and gave up at ≈1 s, against B-19's 60 s
 *     tree-death deadline. A tree becoming empty at 1.5 s was a verified death under the
 *     specification and `termination_unverified` under the implementation — and DD-10 turns
 *     that into *no replacement*.
 *
 * Recorded verbatim by the v2 audit (F9, F12) and unfixed until now.
 */
describe('CP-063 §4.2 / §4.11.3 — three-valued liveness and the death-verification bound', () => {
  /** `System`. Always present on Windows, and never openable by an ordinary user token. */
  const SYSTEM_PID = 4;
  /** §4.11.2 records this as A0's confusable negative for process identity. */
  const NO_SUCH_PID = 999_999;

  /**
   * A synthetic identity carrying only a PID.
   *
   * **The cast is not laziness; `readProcessIdentity` CANNOT mint one of these**, because it
   * reads `GetProcessTimes` through `OpenProcess` and therefore fails on exactly the two PIDs
   * this block needs. That is itself the point: a liveness predicate must not inherit
   * openability as a precondition, or it can never answer about the processes that matter.
   * `isProcessAlive` reads only the PID out of the identity, so this reaches the real
   * `OpenProcess` on the real PID.
   */
  const identityFor = (processId: number): ProcessIdentity =>
    ({ resourceKind: 'process-identity', processId, startToken: 'synthetic' } as unknown as ProcessIdentity);

  /* ---- BF-1 -------------------------------------------------------------- */

  /**
   * **CALIBRATION, and it is the premise the whole fix rests on.**
   *
   * Two PIDs that are both *unopenable* must produce **different** Win32 errors. If they did
   * not, no mapping could separate refusal from non-existence and BF-1 would be unfixable at
   * this layer rather than merely unfixed. Asserted before the mapping that consumes it,
   * because a mapping verified only against itself is an assertion whose passing is not
   * evidence of the property it names.
   */
  test.if(IS_WINDOWS)('OpenProcess separates refusal from non-existence — BF-1\'s premise', () => {
    const refused = w32.openProcess(SYSTEM_PID);
    const absent = w32.openProcess(NO_SUCH_PID);
    expect(refused.handle).toBe(w32.NULL_HANDLE);
    expect(absent.handle).toBe(w32.NULL_HANDLE);
    expect(refused.error, 'PID 4 must be refused, not absent').toBe(5); // ERROR_ACCESS_DENIED
    expect(absent.error, 'PID 999999 must be absent, not refused').toBe(87); // ERROR_INVALID_PARAMETER

    // CONFUSABLE POSITIVE through the identical call: a PID this token MAY open returns a
    // handle and error 0, so the two failures above are attributable to the PIDs rather than
    // to `openProcess` failing for everything.
    const self = w32.openProcess(process.pid);
    expect(self.handle).not.toBe(w32.NULL_HANDLE);
    expect(self.error).toBe(0);
    w32.closeHandle(self.handle);
  });

  /**
   * The BF-1 arm. **A mutation restoring the two-valued mapping fails here and only here**
   * among the four liveness arms — `dead`, `alive` and the killed-child arm all still pass
   * under the defect, which is precisely why five audit rounds did not surface it and why
   * this arm is written as a positive assertion on `'unanswerable'` rather than as
   * `not.toBe('alive')`.
   */
  test.if(IS_WINDOWS)('a LIVE process this account may not open is `unanswerable`, never `dead`', async () => {
    const reading = await backend.isProcessAlive(identityFor(SYSTEM_PID));
    expect(reading.ok).toBe(true);
    expect(reading.ok && reading.value).toBe('unanswerable');
  });

  /**
   * The confusable negative: the *other* unopenable PID, which must answer the opposite way.
   * Resemblance is what tests discrimination — an obviously-different negative would not.
   */
  test.if(IS_WINDOWS)('a PID that does not exist is `dead` — the confusable negative', async () => {
    const reading = await backend.isProcessAlive(identityFor(NO_SUCH_PID));
    expect(reading.ok).toBe(true);
    expect(reading.ok && reading.value).toBe('dead');
  });

  /**
   * **The error channel is not reliable, and this proves the recovery rather than the race.**
   *
   * Win32 guarantees a failed `OpenProcess` sets a non-zero last error, so `{handle: NULL,
   * error: 0}` is the instrument failing, not a value. It was measured on a genuinely reaped
   * PID in 3 of 3 whole-file runs of `embedding-broker-lifecycle-process.test.ts` — and never
   * once in an isolated single-test run, which is why it went unseen until the full file ran.
   *
   * Unrecovered, it sends a dead worker to `unanswerable` and blocks the replacement DD-10
   * conditions on verified death — BF-1's failure mode inverted, and on the ordinary path.
   *
   * Driven through an injected opener because reproducing an FFI race on demand is not
   * something a test can promise; what a test CAN establish is that a `0` reading is re-read,
   * that a good reading is not, and that a persistent `0` is reported honestly rather than
   * rounded to a code nobody read.
   */
  test.if(IS_WINDOWS)('a self-evidently invalid OpenProcess error is re-read, and a persistent one is reported honestly', () => {
    const scripted = (readings: ReadonlyArray<{ handle: bigint; error: number }>) => {
      let calls = 0;
      return {
        open: () => readings[Math.min(calls++, readings.length - 1)]!,
        calls: () => calls,
      };
    };

    // RECOVERY — the measured case: a clobbered `0`, then the true `87`.
    const recovered = scripted([{ handle: w32.NULL_HANDLE, error: 0 }, { handle: w32.NULL_HANDLE, error: 87 }]);
    expect(openProcessWithReadableError(1234, recovered.open).error).toBe(87);
    expect(recovered.calls()).toBe(2);

    // NO NEEDLESS RETRY — a readable failure is returned on the first call. Without this the
    // helper could "pass" the arm above by simply always retrying, which would also mean a
    // genuine `ERROR_ACCESS_DENIED` was being re-read for no reason.
    const clean = scripted([{ handle: w32.NULL_HANDLE, error: 5 }]);
    expect(openProcessWithReadableError(1234, clean.open).error).toBe(5);
    expect(clean.calls(), 'a readable error must not be re-read').toBe(1);

    // HONEST FAILURE — a channel that never becomes readable yields `0`, bounded. `0` is not
    // `ERROR_INVALID_PARAMETER`, so the mapping sends it to `unanswerable`, never to `dead`.
    const stuck = scripted([{ handle: w32.NULL_HANDLE, error: 0 }]);
    expect(openProcessWithReadableError(1234, stuck.open).error).toBe(0);
    expect(stuck.calls(), 'the retry must be bounded, not unbounded').toBe(5);

    // A SUCCESSFUL open is never re-read — its `error` is 0 by construction, and re-reading
    // on that would retry every healthy call.
    const ok = scripted([{ handle: 42n, error: 0 }]);
    expect(openProcessWithReadableError(1234, ok.open).handle).toBe(42n);
    expect(ok.calls(), 'a successful open must not be re-read').toBe(1);
  });

  test.if(IS_WINDOWS)('a live child reads `alive`, and the same child after death reads `dead`', async () => {
    const script = join(ROOT, 'bf1-liveness-child.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const child = Bun.spawn([process.execPath, script], {
      cwd: ROOT,
      env: { SystemRoot: process.env.SystemRoot ?? '' },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    try {
      await sleep(200);
      const id = await backend.readProcessIdentity(child.pid);
      expect(id.ok).toBe(true);
      if (!id.ok) return;

      const before = await backend.isProcessAlive(id.value);
      expect(before.ok && before.value).toBe('alive');

      child.kill();
      await child.exited;

      // Polled, because `exited` settling is not the same event as the kernel reporting the
      // exit code — and because this is LIVENESS, not openability: our own retained handle
      // keeps the process open-able long after it is gone.
      let after = await backend.isProcessAlive(id.value);
      for (let i = 0; i < 100 && !(after.ok && after.value === 'dead'); i += 1) {
        await sleep(50);
        after = await backend.isProcessAlive(id.value);
      }
      expect(after.ok && after.value, 'a killed child must read a VERIFIED death').toBe('dead');
    } finally {
      try { child.kill(); } catch { /* already dead */ }
    }
  }, 60_000);

  /* ---- BF-9 -------------------------------------------------------------- */

  /**
   * **The BF-9 regression witness, driven on a simulated clock.**
   *
   * The property to prove is what the *bound* does, and the production bound is 60 s — a
   * test that proved it by waiting is a test nobody runs. So the same tree, becoming empty at
   * a simulated 1,500 ms, is run against both bounds and must reach opposite verdicts.
   *
   * The narrow arm is not a hypothetical: 1,000 ms is what `50 × 20 ms` produced, so that
   * branch reproduces the shipped defect exactly.
   */
  test.if(IS_WINDOWS)('the same 1.5 s death is verified under production\'s bound and unverified under the retired ≈1 s one', async () => {
    const emptyAtMs = 1_500;
    const run = async (boundMs: number) => {
      let nowMs = 0;
      return awaitTreeEmpty(
        () => ({ ok: true, assigned: nowMs >= emptyAtMs ? 0 : 1 }),
        boundMs,
        { now: () => nowMs, sleep: async (ms: number) => { nowMs += ms; }, pollMs: TREE_DEATH_VERIFICATION_POLL_MS },
      );
    };

    const wide = await run(TREE_DEATH_VERIFICATION_MS);
    expect(wide.empty, 'a tree empty at 1.5 s is a VERIFIED death under B-19\'s 60 s').toBe(true);
    expect(wide.elapsedMs).toBe(emptyAtMs);

    const narrow = await run(1_000);
    expect(narrow.empty, 'the retired ≈1 s deadline calls the same death unverified').toBe(false);
    expect(narrow.assigned).toBe(1);
    expect(narrow.elapsedMs).toBe(1_000);
  });

  /**
   * An **unreadable** population is never an empty one.
   *
   * `readJobProcessIds` failing yields `assigned: null`, not `0`. Reporting zero for a job
   * that could not be read would be the exact defect `liveProcessIds` was added to prevent —
   * and it would convert every read failure into a verified death.
   */
  test.if(IS_WINDOWS)('an unreadable live-process list never reads as an empty one', async () => {
    let nowMs = 0;
    const waited = await awaitTreeEmpty(
      () => ({ ok: false, assigned: null }),
      200,
      { now: () => nowMs, sleep: async (ms: number) => { nowMs += ms; } },
    );
    expect(waited.empty).toBe(false);
    expect(waited.assigned).toBeNull();
  });

  /** A zero bound means one reading and no waiting — never no reading. */
  test.if(IS_WINDOWS)('a zero bound still takes one reading, so an already-empty tree verifies', async () => {
    const waited = await awaitTreeEmpty(() => ({ ok: true, assigned: 0 }), 0);
    expect(waited.empty).toBe(true);
    expect(waited.assigned).toBe(0);
  });

  /**
   * The real path, end to end: a real child in a real inner job, terminated through the real
   * custody object, returning the **verified-death witness with its elapsed time**.
   *
   * `liveProcessIds()` is read on both sides so the population instrument is calibrated in
   * this arm rather than assumed: non-empty before, empty after. Without the "before" read a
   * terminate that verified nothing would still pass.
   */
  test.if(IS_WINDOWS)('a real generation terminates with a verified-death witness and an elapsed time', async () => {
    const script = join(ROOT, 'bf9-terminate-child.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const spawnedAfterMs = Date.now();
    const child = Bun.spawn([process.execPath, script], {
      cwd: ROOT,
      env: { SystemRoot: process.env.SystemRoot ?? '' },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    try {
      await sleep(200);
      const adopted = await backend.adoptWorkerGeneration({ processId: child.pid, spawnedAfterMs });
      expect(adopted.ok).toBe(true);
      if (!adopted.ok) return;

      const before = await adopted.value.liveProcessIds();
      expect(before.ok).toBe(true);
      expect(before.ok && before.value).toContain(child.pid);

      const killed = await adopted.value.terminate(42);
      expect(killed.ok, killed.ok ? '' : `terminate: ${killed.failure.diagnostic ?? killed.failure.reason}`).toBe(true);
      if (!killed.ok) return;
      // The witness, not a bare `ok`. It is only constructible after a zero reading.
      expect(killed.value.death).toBe('verified');
      expect(Number.isFinite(killed.value.elapsedMs)).toBe(true);
      expect(killed.value.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(killed.value.elapsedMs).toBeLessThan(TREE_DEATH_VERIFICATION_MS);

      const after = await adopted.value.liveProcessIds();
      expect(after.ok && after.value.length, 'the job must be empty after a verified death').toBe(0);
      await adopted.value.dispose();
    } finally {
      try { child.kill(); } catch { /* killed by the inner job */ }
    }
  }, 90_000);
});
