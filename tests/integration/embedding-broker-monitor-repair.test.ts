/**
 * CP-063 Stage A — §9.1 item 12 / §13.3 row 14: a monitor terminates a **hung supervisor's
 * real process tree** end to end through `monitor.ts`, holding no original handle.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 35 + Rev 36/37 dispositions, Stage-A pass 6).
 *
 * ## What is new here, stated precisely
 *
 * Every previous monitor arm ran against an **injected** `MonitorTreeOps`
 * (`embedding-broker-account-boundary.test.ts:1241`), so evidence §18.2/§18.7 carried the
 * standing caveat that the chain *"reaches admission and descriptor parity, **not**
 * termination."* `monitor.ts` now ships `createCustodyTreeOps(backend)` — the real
 * implementation its own interface note always described — and this file drives it against
 * **real custodied process trees**: a supervisor holding the outer job, a worker in a fresh
 * inner job, and a grandchild, so descendant death is *observed* rather than inferred.
 *
 * That is what turns §4.11.3's destructive half from an ordering claim into a platform result.
 *
 * ## Scope — what this file does NOT claim
 *
 * - **Not the election primitive.** §9.1 item 13's crash arm is
 *   `embedding-broker-election-lock.test.ts`. Here the real lease is used because it is the
 *   honest thing to drive, not because this file re-establishes it.
 * - **Not the account boundary.** `R`'s DACL is §9.1 items 9/10's claim. These runtime
 *   directories live under an ordinary disposable Temp root, whose descriptor is inherited and
 *   therefore *not* a valid item-9 referent, so a **permissive `AclVerifier` is injected
 *   deliberately**. Using the strict one would make every arm here fail closed on a property
 *   this file does not test and cannot satisfy — the instrument would be measuring the wrong
 *   thing while looking rigorous.
 * - **Not the production integration layer.** The supervisor here is a materialized `.mjs`
 *   fixture, exactly as `embedding-broker-custody.test.ts` does it, because no production
 *   supervisor entrypoint exists (pass-6 finding; the worker's stdio protocol and the custody
 *   spawn path are disjoint — see the pass-6 evidence section).
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-monitor-repair.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';
import { TREE_TERMINATION_EXIT_CODE } from '../../src/embedding/broker/constants.js';
import type { CustodyLaunchRequest, ProcessIdentity } from '../../src/embedding/broker/custody-backend.js';
import {
  elect,
  type ElectionLock,
  type LockHandle,
} from '../../src/embedding/broker/election.js';
import type { AclVerifier, FailureBoundConfig } from '../../src/embedding/broker/failure-record.js';
import { createCustodyTreeOps, enteredRepair, monitor, type TriageContext } from '../../src/embedding/broker/monitor.js';

/**
 * §4.10/DD-10 triage context for arms whose trigger is `unproven_peer`, where the duration
 * discriminator is irrelevant. `null` fails closed, which is the correct default for a
 * caller that tracks no `draining` window.
 */
const NO_DRAINING: TriageContext = { drainingForMs: null, stuckDrainingAfterMs: 1_000 };
import type { HealthObject } from '../../src/embedding/broker/protocol.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { deadLiveness, refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';

const IS_WINDOWS = process.platform === 'win32';
const RUN_ID = `monrepair-${Date.now()}`;
const ROOT = join(
  process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.',
  'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`,
);
const SRC = join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker');

const backend = createWindowsCustodyBackend();
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * ACL verification is switched OFF for these runtime directories, deliberately and narrowly.
 * See the file header: `R`'s protection is §9.1 items 9/10's claim, proven against a shaped
 * referent in `embedding-broker-account-boundary.test.ts`. A Temp-rooted directory inherits
 * `Everyone:(F)` and can never satisfy it, so the strict verifier would fail every arm here on
 * a property this file neither tests nor can establish.
 */
const permissiveAcl: AclVerifier = () => true;

const BOUND: FailureBoundConfig = { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 };

/** Every child pid this file creates, so `afterAll` can kill by PID — never by process name,
 *  because most `bun.exe` processes on this host are the user's own OpenCode sessions. */
const spawnedPids = new Set<number>();

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

function materializeFixtures(): void {
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  mkdirSync(join(ROOT, 'raw'), { recursive: true });
  writeFileSync(join(ROOT, 'OWNER.txt'), 'CP-063 Stage A pass 6 — monitor repair arms. Disposable.\n');

  const adapterUrl = pathToFileURL(join(SRC, 'adapter-win32.ts')).href;

  // Grandchild: exists ONLY so descendant death is observable rather than inferred from the
  // direct child. §4.11.3 step 2 requires "verify every descendant dead", and a tree one level
  // deep cannot distinguish that from "the child died".
  writeFileSync(join(ROOT, 'grandchild.mjs'), `
import fs from 'node:fs';
fs.writeFileSync(process.argv[3], JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`);

  writeFileSync(join(ROOT, 'worker.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag] = process.argv;
Bun.spawn([process.execPath, path.join(root, 'grandchild.mjs'), root, path.join(root, 'raw', 'gc-' + tag + '.json')], { stdio: ['ignore','ignore','ignore'] });
await new Promise((r) => setTimeout(r, 300));
fs.writeFileSync(path.join(root, 'raw', 'worker-' + tag + '.json'), JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`);

  // Supervisor: holds the transferred OUTER job handle and nests a worker in a fresh inner
  // job, then idles — i.e. a supervisor that is alive and custodying but answers no health
  // probe, which is exactly the "hung supervisor" §4.11.2 exists to address.
  writeFileSync(join(ROOT, 'supervisor.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag] = process.argv;
const { createWindowsCustodyBackend } = await import(${JSON.stringify(adapterUrl)});
const backend = createWindowsCustodyBackend();
const spawnedAfterMs = Date.now();
const child = Bun.spawn([process.execPath, path.join(root, 'worker.mjs'), root, tag], {
  cwd: path.join(root, 'run'),
  env: { SystemRoot: process.env.SystemRoot ?? '' },
  stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
});
const gen = await backend.adoptWorkerGeneration({ processId: child.pid, spawnedAfterMs });
if (!gen.ok) { try { child.kill(); } catch (e) { void e; } }
fs.writeFileSync(path.join(root, 'raw', 'sup-' + tag + '.json'), JSON.stringify({
  pid: process.pid,
  workerOk: gen.ok,
  workerPid: gen.ok ? gen.value.worker.processId : null,
}));
setInterval(() => {}, 1000);
`);
}

function launchRequest(script: string, args: readonly string[]): CustodyLaunchRequest {
  return {
    executablePath: process.execPath,
    arguments: [join(ROOT, script), ...args],
    workingDirectory: join(ROOT, 'run'),
    environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
  };
}

const readRaw = (rel: string): Record<string, unknown> | null => {
  const p = join(ROOT, 'raw', rel);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { return null; }
};

const waitFor = async (predicate: () => boolean, ms = 15_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(100);
  }
  return predicate();
};

/**
 * LIVENESS, not openability. A terminated process stays `OpenProcess`-able while any handle to
 * it survives, so an identity-readability predicate reports a killed process as alive — a
 * distinction this codebase measured before `isProcessAlive` existed.
 */
const alive = async (pid: number): Promise<boolean> => {
  const id = await backend.readProcessIdentity(pid);
  if (!id.ok) return false;
  const a = await backend.isProcessAlive(id.value);
  return a.ok ? a.value === 'alive' : false;
};

const waitDead = async (pid: number, ms = 15_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await alive(pid))) return true;
    await sleep(100);
  }
  return !(await alive(pid));
};

/* ------------------------------------------------------------------------- */
/* The REAL election lease, adapted to the ElectionLock seam                  */
/* ------------------------------------------------------------------------- */

/**
 * **The seam mismatch this comment used to record is RESOLVED at pass 9.**
 *
 * It read: *"`ElectionLock.tryAcquire` takes a lock name, while the real primitive is
 * `backend.acquireElectionLease(runtimeDirectory)` and derives its own name internally
 * (`Local\<jobName>-election`). So the `name` argument is structurally unused by the real
 * implementation... production (c) wiring has to pick one."* That was correct, and pass 9
 * measured how far it had gone: `electionLockName` returns
 * `sams-broker-election-<identity>`, a **different string** from the adapter's — two naming
 * authorities for one lock, harmless only because the real path never travelled the seam.
 *
 * (c) picked. `tryAcquire` now takes the **runtime directory**, so no name crosses the seam
 * and only the adapter can name the object. Wiring the seam to the real primitive *by the
 * name it used to carry* would have created a different mutex than `acquireElectionLease`
 * uses, letting two processes elect concurrently while each believed it held the lock.
 */
function realLock(runtimeDirectory: string): ElectionLock & { acquired: number; released: number } {
  const state = {
    acquired: 0,
    released: 0,
    async tryAcquire(seamDirectory: string, _timeoutMs: number): Promise<LockHandle | null> {
      // Driven by what the SEAM delivered, not by the value this factory closed over. The
      // argument was `_name` and ignored; honouring it is what makes the arms below evidence
      // that `elect` and `monitor` pass `R` rather than merely that this stub locks something.
      expect(seamDirectory).toBe(runtimeDirectory);
      const lease = await backend.acquireElectionLease(seamDirectory);
      if (!lease.ok) return null;
      state.acquired += 1;
      return {
        release: async (): Promise<void> => {
          state.released += 1;
          await lease.value.release();
        },
      };
    },
  };
  return state;
}

const readyHealth: HealthObject = {
  protocolVersion: '1.0',
  buildIdentity: 'cp063-monitor-repair-fixture',
  workerGeneration: 'a'.repeat(32),
  state: 'ready',
  executionProfile: null,
  runtimeFacts: null,
} as unknown as HealthObject;

/* ------------------------------------------------------------------------- */
/* Arm setup: a real elected, custodied supervisor tree                       */
/* ------------------------------------------------------------------------- */

interface LiveTree {
  readonly dir: string;
  readonly supervisorPid: number;
  readonly workerPid: number;
  readonly grandchildPid: number;
  readonly lock: ElectionLock & { acquired: number; released: number };
  readonly spawns: string[];
  readonly dispose: () => Promise<void>;
}

/**
 * Elect for real: take the real lease, write `R/token` + `R/endpoint` + `generations` through
 * `election.ts`'s own issuance order, and spawn a **custodied** supervisor through
 * `spawnCustodiedSupervisor` — outer named job, `KILL_ON_JOB_CLOSE` read back, suspended start,
 * handle duplicated in, client handle closed, resume.
 */
async function startTree(tag: string): Promise<LiveTree> {
  const dir = join(ROOT, tag);
  mkdirSync(dir, { recursive: true });

  const lock = realLock(dir);
  const spawns: string[] = [];
  const disposers: Array<() => Promise<void>> = [];

  const spawn = async (): Promise<void> => {
    const address = await backend.deriveTreeAddress(dir);
    if (!address.ok) throw new Error(`deriveTreeAddress: ${address.failure.reason}`);
    const custody = await backend.spawnCustodiedSupervisor(
      launchRequest('supervisor.mjs', [ROOT, tag]),
      address.value,
    );
    if (!custody.ok) throw new Error(`spawnCustodiedSupervisor: ${custody.failure.reason}`);
    // The custody transaction's own readback witness — a setter's return is not evidence.
    expect(custody.value.ownership.killOnOwnerRelease).toBe('verified');
    spawnedPids.add(custody.value.supervisor.processId);
    spawns.push(String(custody.value.supervisor.processId));
    disposers.push(async () => { await custody.value.dispose(); });
  };

  const elected = await elect(
    { runtimeDirectory: dir, executionProvider: 'cpu', lockWaitMs: 5_000 },
    {
      lock,
      spawn,
      failureBound: BOUND,
      nowMs: () => Date.now(),
      verifyAcl: permissiveAcl,
      // This election acquires its OWN lease, so §4.11.5's re-probe does run. `dir` was just
      // created, so the real composer would answer `dead` from the paired read alone (absent
      // records, no probe, no tree call) — the stub is the same answer made deterministic,
      // because this call is SETUP for the repair arms and a flaky setup would obscure them.
      liveness: deadLiveness('monitor-repair: freshly created runtime directory'),
    },
  );
  expect(elected.status).toBe('elected');

  expect(await waitFor(() => readRaw(`sup-${tag}.json`) !== null)).toBe(true);
  const sup = readRaw(`sup-${tag}.json`)!;
  expect(sup.workerOk).toBe(true);

  expect(await waitFor(() => readRaw(`worker-${tag}.json`) !== null)).toBe(true);
  expect(await waitFor(() => readRaw(`gc-${tag}.json`) !== null)).toBe(true);

  const supervisorPid = Number(sup.pid);
  const workerPid = Number(readRaw(`worker-${tag}.json`)!.pid);
  const grandchildPid = Number(readRaw(`gc-${tag}.json`)!.pid);
  for (const p of [supervisorPid, workerPid, grandchildPid]) spawnedPids.add(p);

  return {
    dir,
    supervisorPid,
    workerPid,
    grandchildPid,
    lock,
    spawns,
    dispose: async () => { for (const d of disposers) await d(); },
  };
}

beforeAll(() => {
  if (!IS_WINDOWS) return;
  materializeFixtures();
});

afterAll(async () => {
  if (!IS_WINDOWS) return;
  // Nothing outlives the test. Terminate every tree by its own address, then sweep any
  // surviving pid we recorded — BY PID, never by image name.
  for (const tag of ['repair', 'healthy', 'orphan', 'liveness']) {
    const address = await backend.deriveTreeAddress(join(ROOT, tag));
    if (!address.ok) continue;
    const tree = await backend.openTreeByAddress(address.value);
    if (tree.ok) { await tree.value.terminate(1); await tree.value.dispose(); }
  }
  for (const pid of spawnedPids) {
    try {
      const id = await backend.readProcessIdentity(pid);
      // `=== 'alive'`, not truthiness. `isProcessAlive` returns a three-valued STRING since
      // BF-1, and `'dead'` is truthy — a bare `a.value` here would signal every dead PID.
      if (id.ok) { const a = await backend.isProcessAlive(id.value); if (a.ok && a.value === 'alive') process.kill(pid); }
    } catch { /* already gone */ }
  }
  await sleep(400);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

/* ========================================================================= */
/* §9.1 item 12 — destructive repair against a real tree                      */
/* ========================================================================= */

describe('CP-063 §9.1 item 12 — monitor terminates a hung supervisor tree for real', () => {
  test('DECISIVE — unproven peer → tree terminated by name, every descendant dead, one successor', async () => {
    if (!IS_WINDOWS) return;
    const tree = await startTree('repair');

    // Sanity: the whole tree is alive before repair. Without this the arm could "pass" on a
    // tree that never started.
    expect(await alive(tree.supervisorPid)).toBe(true);
    expect(await alive(tree.workerPid)).toBe(true);
    expect(await alive(tree.grandchildPid)).toBe(true);

    const before = tree.spawns.length;

    const outcome = await monitor(
      {
        runtimeDirectory: tree.dir,
        // §4.11.3: only an unproven peer is repair-eligible. §18.2's triage refuses the rest.
        trigger: { status: 'unproven_peer', detail: 'fixture: no health server' },
        lockWaitMs: 5_000,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      {
        lock: tree.lock,
        // The under-lock stable-snapshot re-probe. It fails, which is the ONLY thing that
        // licenses destructive repair (§4.11.3: "Only a proof failure under that stable
        // snapshot enters destructive repair").
        probe: async () => ({ status: 'proof_failed', detail: 'fixture refuses proof' }),
        // ***THE REAL DESTRUCTIVE HALF*** — no injection.
        tree: createCustodyTreeOps(backend),
        election: {
          lock: tree.lock,
          spawn: async () => { tree.spawns.push('successor'); },
          failureBound: BOUND,
          nowMs: () => Date.now(),
          verifyAcl: permissiveAcl,
          // §4.11.3 step 4 hands `elect` the lease it already holds, so §4.11.5's liveness
          // re-probe must not run here. This matters most in THIS file: the monitor has just
          // terminated a real tree and verified descendant death, and a re-probe could read
          // the named job as transiently `alive` while its last handle closes — returning
          // `lost_race` and starting no successor at all.
          liveness: refusingLiveness(),
        },
        verifyAcl: permissiveAcl,
      },
    );

    expect(enteredRepair(outcome)).toBe(true);
    expect(outcome.status).toBe('repaired');
    if (outcome.status === 'repaired') {
      expect(outcome.terminated).toBe(true);
      expect(outcome.successor.status).toBe('elected');
    }

    // ---- the platform result: the WHOLE tree is dead, descendants included ----
    // The monitor held no original handle: it addressed the outer job BY NAME, derived from
    // the runtime directory (§4.11.2). The grandchild is what makes "every descendant dead"
    // an observation rather than an inference from the direct child.
    expect(await waitDead(tree.supervisorPid)).toBe(true);
    expect(await waitDead(tree.workerPid)).toBe(true);
    expect(await waitDead(tree.grandchildPid)).toBe(true);

    // Exactly ONE successor, elected under the lease the monitor already holds.
    expect(tree.spawns.length - before).toBe(1);
    // §18.3's composition contract, now against the REAL primitive: one acquisition per
    // episode. A named mutex is re-entrant for the owning thread, so a naive re-acquire would
    // SILENTLY succeed here and drop the lock one release early, mid-repair.
    expect(tree.lock.acquired).toBe(2); // one for startTree's election, one for this repair
    expect(tree.lock.released).toBe(2);

    await tree.dispose();
  }, 120_000);

  test('CONFUSABLE NEGATIVE — a peer that PROVES under the lock is not repaired, and survives', async () => {
    if (!IS_WINDOWS) return;
    // This is what makes the arm above attributable to proof failure rather than to a monitor
    // that terminates whatever it is pointed at. Same real tree ops, same real lease, same
    // real tree — one difference: the under-lock re-probe succeeds.
    const tree = await startTree('healthy');
    const before = tree.spawns.length;

    const outcome = await monitor(
      {
        runtimeDirectory: tree.dir,
        trigger: { status: 'unproven_peer', detail: 'stale records at discovery time' },
        lockWaitMs: 5_000,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      {
        lock: tree.lock,
        probe: async () => ({ status: 'healthy', health: readyHealth }),
        tree: createCustodyTreeOps(backend),
        election: {
          lock: tree.lock,
          spawn: async () => { tree.spawns.push('successor'); },
          failureBound: BOUND,
          nowMs: () => Date.now(),
          verifyAcl: permissiveAcl,
          // §4.11.3 step 4 hands `elect` the lease it already holds, so §4.11.5's liveness
          // re-probe must not run here. This matters most in THIS file: the monitor has just
          // terminated a real tree and verified descendant death, and a re-probe could read
          // the named job as transiently `alive` while its last handle closes — returning
          // `lost_race` and starting no successor at all.
          liveness: refusingLiveness(),
        },
        verifyAcl: permissiveAcl,
      },
    );

    // §4.11.3: "If that probe succeeds, the records were merely stale: release the lock
    // without termination."
    expect(outcome.status).toBe('stale_records');
    expect(enteredRepair(outcome)).toBe(false);

    // THE far-side observation. Asserting only "status was stale_records" would pass on an
    // implementation that killed the tree and then reported it — §17.7's rule.
    await sleep(500);
    expect(await alive(tree.supervisorPid)).toBe(true);
    expect(await alive(tree.workerPid)).toBe(true);
    expect(await alive(tree.grandchildPid)).toBe(true);
    expect(tree.spawns.length - before).toBe(0);

    await tree.dispose();
  }, 120_000);
});

/* ========================================================================= */
/* The real MonitorTreeOps, calibrated in both directions                     */
/* ========================================================================= */

describe('CP-063 §4.11.3 — createCustodyTreeOps reports liveness honestly', () => {
  test('alive for a live tree, dead for one that never existed, and probing does not keep it alive', async () => {
    if (!IS_WINDOWS) return;
    const ops = createCustodyTreeOps(backend);
    const tree = await startTree('liveness');

    // POSITIVE.
    expect(await ops.treeLiveness(tree.dir)).toBe('alive');

    // CONFUSABLE NEGATIVE — a runtime directory whose job object was never created. Without
    // this, `treeLiveness` returning a constant `'alive'` would pass the positive arm.
    expect(await ops.treeLiveness(join(ROOT, 'no-such-runtime-dir'))).toBe('dead');

    // The dispose discipline: the monitor's own probe must not become the thing keeping the
    // tree alive. Probe repeatedly, then kill the supervisor and require the verdict to FLIP.
    // If `treeLiveness` leaked a handle, kill-on-close could not destroy the object and this
    // would report `alive` forever — a check that cannot fail.
    for (let i = 0; i < 5; i += 1) expect(await ops.treeLiveness(tree.dir)).toBe('alive');

    process.kill(tree.supervisorPid);
    expect(await waitDead(tree.supervisorPid)).toBe(true);

    const flippedToDead = await (async (): Promise<boolean> => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if ((await ops.treeLiveness(tree.dir)) === 'dead') return true;
        await sleep(200);
      }
      return (await ops.treeLiveness(tree.dir)) === 'dead';
    })();
    expect(flippedToDead).toBe(true);

    await tree.dispose();
  }, 120_000);

  test('the monitor terminates with a DISTINCTIVE code, so the death is attributable', () => {
    // §4.11.2's decisive A0 measurement was the tree exiting with "the exact code the monitor
    // passed", which "is a causal link rather than a coincidence". The value must stay clear
    // of ordinary success/failure and of the terminal-guard class, or a monitor termination
    // becomes indistinguishable from a crash.
    expect(TREE_TERMINATION_EXIT_CODE).toBe(71);
    expect([0, 1, 70]).not.toContain(TREE_TERMINATION_EXIT_CODE);
  });
});

/* ========================================================================= */
/* §9.1 item 8 — no orphan on parent death                                    */
/* ========================================================================= */

describe('CP-063 §9.1 item 8 — parent death leaves no orphan model process', () => {
  test('forced supervisor kill takes worker AND grandchild with it', async () => {
    if (!IS_WINDOWS) return;
    // §4.11.1a: the supervisor is the SOLE owner of the outer job handle after the transfer,
    // so its death closes the last handle and `KILL_ON_JOB_CLOSE` fires across the hierarchy.
    // This is DD-10's "no unowned detached supervisor or model process": the worker holds the
    // model allocation, and an orphan here is precisely the leak the topology exists to stop.
    const tree = await startTree('orphan');

    expect(await alive(tree.workerPid)).toBe(true);
    expect(await alive(tree.grandchildPid)).toBe(true);

    // A forced kill, not a graceful stop — §4.9: "Graceful shutdown is an optimization, not
    // the safety boundary."
    process.kill(tree.supervisorPid);

    expect(await waitDead(tree.supervisorPid)).toBe(true);
    expect(await waitDead(tree.workerPid)).toBe(true);
    // Descendant, not merely the direct child.
    expect(await waitDead(tree.grandchildPid)).toBe(true);

    await tree.dispose();
  }, 120_000);
});
