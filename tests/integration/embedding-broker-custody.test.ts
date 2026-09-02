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
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';
import { selectCustodyBackend } from '../../src/embedding/broker/adapter.js';
import { buildCommandLine, quoteWin32Argument, encodeEnvironmentBlock } from '../../src/embedding/broker/launch.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import type { CustodyLaunchRequest } from '../../src/embedding/broker/custody-backend.js';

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

  // Grandchild: exists only so descendant death is observable rather than inferred.
  writeFileSync(join(ROOT, 'grandchild.mjs'), `
import fs from 'node:fs';
fs.writeFileSync(process.argv[3], JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`);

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
  for (const tag of ['t1', 't2']) {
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

  test.if(IS_WINDOWS)('probeSupport passes on a host above the Windows 8 nested-job floor', async () => {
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

    // LIVENESS, not openability. A terminated process stays open-able while any handle to
    // it survives, so an identity-readability predicate reports a killed worker as alive —
    // measured here before the distinction was added to the backend.
    const alive = async (pid: number): Promise<boolean> => {
      const id = await backend.readProcessIdentity(pid);
      if (!id.ok) return false; // not even open-able: certainly gone
      const a = await backend.isProcessAlive(id.value);
      return a.ok ? a.value : false;
    };
    const waitDead = async (pid: number, ms = 8000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (!(await alive(pid))) return true;
        await sleep(100);
      }
      return !(await alive(pid));
    };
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
