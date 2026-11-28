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
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient, type AutoStartConfig } from '../../src/embedding/broker/client.js';
import { TREE_TERMINATION_EXIT_CODE } from '../../src/embedding/broker/constants.js';
import type { CustodyLaunchRequest, ProcessIdentity } from '../../src/embedding/broker/custody-backend.js';
import {
  elect,
  type ElectionLock,
  type LockHandle,
} from '../../src/embedding/broker/election.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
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
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';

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

/** The compared core a production client requires of a peer (§3.5.1). Never negotiated. */
const PROFILE: ComparedCore = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5',
  modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ',
  documentPrefix: 'search_document: ',
  pooling: 'mean',
  normalize: true,
  dimensions: 768,
  dtype: 'q8',
  executionProvider: 'cpu',
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
});

const QUERY = { kind: 'query' as const, texts: ['hello'], serviceClass: 'foreground' as const };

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

  // The SUCCESSOR the production repair path spawns.
  //
  // **It parses no argv at all, and that is the point being demonstrated.** The real
  // `createSupervisorSpawn` renders the five supervisor flags through `buildSupervisorArgv`,
  // and `buildBrokerLaunchSpec` validates only that the script path is absolute and exists
  // (`launch.ts:326`) — it makes no demand on what the child does with the flags. So a
  // fixture that writes one marker and idles is enough to establish that the *elector*
  // completed a real custodied spawn under the handed lease, which is the property these arms
  // are about. Reimplementing a handshake-speaking supervisor here would add a second,
  // divergent copy of `supervisor.ts`'s contract and let an arm pass or fail for its bugs.
  //
  // The marker path is derived from `process.cwd()` rather than argv because the production
  // launch spec fixes the working directory to `R/run` (`safeWorkingDirectoryFor`), so cwd is
  // an argv-free channel to the runtime directory under test.
  writeFileSync(join(ROOT, 'successor.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.cwd(), 'successor.json'), JSON.stringify({ pid: process.pid }));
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

/** The wedged-worker signal (§4.10): proven and answering, but not serving. */
const WEDGED_GENERATION = 'a'.repeat(32);
const REPLACED_GENERATION = 'b'.repeat(32);

const drainingHealth = (workerGeneration: string): HealthObject => ({
  protocolVersion: '1.0',
  buildIdentity: 'cp063-monitor-repair-fixture',
  workerGeneration,
  state: 'draining',
  executionProfile: null,
  runtimeFacts: null,
} as unknown as HealthObject);

/** §4.10/DD-10 triage context for a run that has ALREADY outlived its bound. */
const STUCK_PAST_BOUND: TriageContext = { drainingForMs: 80_000, stuckDrainingAfterMs: 75_000 };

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
  const dir = makeRuntimeFolder(join(ROOT, tag));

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
  for (const tag of [
    'repair', 'healthy', 'orphan', 'liveness', 'clientrepair', 'clientrace',
    'wedge', 'wedgeready', 'wedgegen',
  ]) {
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

/* ========================================================================= */
/* §13.5.1 / DD-10 — the PRODUCTION client actor, not the mechanism alone     */
/* ========================================================================= */

/**
 * The arms above drive {@link monitor} directly. §13.5.1 says in terms that this is not
 * enough: *"A green `monitor.ts` mechanism test without the §7.2b production client actor
 * does not discharge this row."* Stage A composed only the monitor's **read** side into
 * `client.ts` — `treeLiveness` inside the election gate — so the destructive half existed,
 * was tested, and could never run in production.
 *
 * These arms close exactly that gap: a real {@link BrokerClient}, with **no `electOverride`
 * and no `repairOverride`**, reaching the real platform through its own dynamic imports and
 * terminating a real custodied tree.
 *
 * ## What these arms establish, and the one conjunct they do not
 *
 * Established here: the production client reaches repair; the real election mutex is taken;
 * the real monitor runs its ordered sequence; the outer job is addressed **by name** and
 * terminated; supervisor, worker and grandchild are all verifiably dead; exactly one
 * successor is spawned under the handed lease.
 *
 * **Not established here: that the successor serves a vector.** That needs the real
 * `supervisor-main.ts` and a 137 MB model load, which is `embedding-broker-end-to-end`'s
 * `RUNNABLE`-gated territory. The conjunct is reached compositionally — that file's cold-start
 * arm establishes that a spawned production supervisor serves bitwise-correct vectors, and
 * these arms establish that repair spawns one the same way — and it is recorded as
 * compositional rather than claimed as a single-arm result.
 */
function productionAutoStart(over: Partial<AutoStartConfig> = {}): AutoStartConfig {
  return {
    // Absolute and existing is the whole of `buildBrokerLaunchSpec`'s contract on this path
    // (`launch.ts:326`); the fixture parses none of the five flags it will be handed.
    supervisorEntry: join(ROOT, 'successor.mjs'),
    workerEntry: join(ROOT, 'worker.mjs'),
    cacheRoot: join(ROOT, 'cache'),
    buildIdentity: 'cp063-monitor-repair-client',
    executionProvider: 'cpu',
    lockWaitMs: 5_000,
    // Short: the fixture successor binds no endpoint, so this wait always runs to its bound.
    // The arms assert the REPAIR, not that the successor serves.
    startWaitMs: 400,
    startPollMs: 50,
    failureBound: BOUND,
    ...over,
  };
}

function productionClient(
  dir: string,
  over: Partial<AutoStartConfig> = {},
): { client: BrokerClient; events: AvailabilityUpdate[] } {
  const events: AvailabilityUpdate[] = [];
  const seam = new AvailabilitySeam();
  seam.subscribe((u) => { events.push(u); });

  const client = new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000 },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const socket = connect(endpoint);
        socket.once('connect', () => { resolve(socket as never); });
        socket.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      autoStart: productionAutoStart(over),
      // **Deliberately absent: `electOverride` and `repairOverride`.** Their absence is what
      // makes `runRepair` compose the real backend through its own string-literal dynamic
      // imports. A client given `electOverride` has declared it has no platform, and repair
      // honours that by refusing — which is a different arm.
    },
  );
  return { client, events };
}

describe('CP-063 §13.5.1 / DD-10 — the production client actor repairs a real tree', () => {
  test('CP-stm-093 A1 — failed successor does not poll for ten seconds; discovery reason survives', async () => {
    if (!IS_WINDOWS) return;
    const tree = await startTree('clientrepair-no-successor');
    const { client, events } = productionClient(tree.dir, {
      // The interpreter is valid, but the issued target cannot be launched.
      supervisorEntry: join(ROOT, 'absent-successor.mjs'),
      startWaitMs: 10_000,
    });
    const started = performance.now();
    try {
      expect(await client.embed({ ...QUERY, serviceClass: 'background' })).toEqual([null]);
      // M-3 still pays its required 5,250-ms gap. An extra 10-s await-start must not occur.
      expect(performance.now() - started).toBeLessThan(12_000);
      expect(client.lastRepairTrace()).toContain('repair_tree_terminated');
      expect(client.lastRepairTrace()).toContain('repair_successor_not_started');
      expect(client.lastRepairTrace()).not.toContain('repair_successor_elected');
      expect(events.map(event => event.reason)).toEqual(['unreachable']);
      expect(await waitDead(tree.supervisorPid)).toBe(true);
      expect(await waitDead(tree.workerPid)).toBe(true);
      expect(await waitDead(tree.grandchildPid)).toBe(true);
    } finally {
      client.close();
      await tree.dispose();
    }
  }, 90_000);

  test('DECISIVE — client.embed() terminates the tree by name and elects one successor', async () => {
    if (!IS_WINDOWS) return;
    mkdirSync(join(ROOT, 'cache'), { recursive: true });
    const tree = await startTree('clientrepair');

    // Sanity: without this the arm could "pass" against a tree that never started.
    expect(await alive(tree.supervisorPid)).toBe(true);
    expect(await alive(tree.workerPid)).toBe(true);
    expect(await alive(tree.grandchildPid)).toBe(true);

    // The successor marker must not pre-exist, or "one successor" is unfalsifiable.
    const marker = join(tree.dir, 'run', 'successor.json');
    expect(existsSync(marker)).toBe(false);

    const { client, events } = productionClient(tree.dir);

    // The fixture supervisor binds NO endpoint, while `elect` wrote a real `R/endpoint`. So
    // discovery reads a present pair and fails to connect → `endpoint_unreachable`, which is
    // a DD-10 trigger. §4.3 excludes it from auto-start *precisely* so it lands here.
    // This arm measures the complete production repair/election actor. Rev 51
    // lets a foreground caller abandon that still-running establishment at
    // 3,000 ms without an event, so background is the correct observer for the
    // eventual successor refusal and its establishment-owned verdict.
    const out = await client.embed({ ...QUERY, serviceClass: 'background' });

    // ---- the platform result: the whole tree is dead, descendants included ----
    expect(await waitDead(tree.supervisorPid)).toBe(true);
    expect(await waitDead(tree.workerPid)).toBe(true);
    expect(await waitDead(tree.grandchildPid)).toBe(true);

    // ---- the discriminating observation: the REAL monitor ran the REAL sequence ----
    //
    // Asserting only "the tree died" would pass if some other actor had killed it. The step
    // trace is content-free and comes from the monitor itself, so it distinguishes "repair
    // ran" from "the tree happened to be gone".
    const trace = client.lastRepairTrace();
    expect(trace).toContain('repair_probe_failed_first');
    // M-3: termination requires the SECOND consecutive failure, against an unchanged pair.
    expect(trace).toContain('repair_probe_failed_second');
    expect(trace).toContain('repair_tree_terminated');

    // Exactly one successor, spawned by the production path under the handed lease.
    expect(await waitFor(() => existsSync(marker))).toBe(true);
    const successorPid = Number((JSON.parse(readFileSync(marker, 'utf8')) as { pid: number }).pid);
    expect(Number.isInteger(successorPid)).toBe(true);
    spawnedPids.add(successorPid);
    expect(await alive(successorPid)).toBe(true);

    // The call itself still degrades correctly: the successor serves nothing, so DD-18's
    // all-null with exactly one typed availability event (§9.1 item 20).
    expect(out).toEqual([null]);
    expect(events.length).toBe(1);

    await tree.dispose();
  }, 180_000);

  /* ----------------------------------------------------------------------- */
  /* Two clients racing — why NO arm lives here, recorded rather than omitted  */
  /* ----------------------------------------------------------------------- */
  //
  // §4.11.3's *"two clients cannot repair concurrently, and a client that cannot obtain the
  // lock waits or returns null rather than acting"* is deliberately NOT re-tested in this
  // file. A drafted arm was written, run, and removed, and both reasons are worth keeping
  // because each would silently produce a green arm that established nothing.
  //
  // **1. `Promise.all` does not create contention.** Two clients started together are
  // serialized by their own discovery latency, so the second reaches `tryAcquire` *after* the
  // first has released. It then meets a successor that — being a fixture — also binds no
  // endpoint, fails two under-lock probes against an unchanged pair, and repairs it. That is
  // CORRECT: the measured result was two *sequential* repairs, never an interleaving, which
  // is the lock working. An arm asserting "exactly one repair" fails against correct
  // behaviour; one asserting "two" would pass on a timing accident.
  //
  // **2. Holding the real lease in-process cannot block an in-process client.** A named mutex
  // is re-entrant for the owning thread, which is the exact hazard §4.11.3 names: *"a named
  // mutex may silently succeed for the owning thread and leave the release count one short."*
  // A same-process holder would therefore admit the client and prove the opposite of the
  // intended property.
  //
  // The property is established where the machinery actually discriminates:
  //   - the client-declines composition, against an injected lock, in
  //     `embedding-broker-account-boundary.test.ts` ("a client that cannot obtain the lock
  //     declines rather than acting");
  //   - real-mutex exclusivity AND crash recovery, across genuinely separate processes, in
  //     `embedding-broker-election-lock.test.ts` (§9.1 item 13), whose `O_EXCL` control shows
  //     that harness can fail.
  //
  // Reproducing it here with one fewer process would be a weaker claim wearing the same name.
});

/* ========================================================================= */
/* §13.5.1 / DD-10 — the stuck-`draining` backstop, which was INERT           */
/* ========================================================================= */

/**
 * **The wedge case §13.5.1's DD-10 row exists for, and which nothing could reach.**
 *
 * §4.11.4 makes `draining` the intended wedged-worker signal precisely because the supervisor
 * stays up and answers health — *"that is the signal that makes the wedged case visible
 * without giving monitors licence to kill live supervisors."* The Stage-B adversarial audit
 * established the consequence: a wedged supervisor **passes** the under-lock probe. It
 * completes the possession proof, reports `draining`, `probeUnderLock` mapped `not_ready` to
 * `proven`, and `settleNonDestructive` released with `stale_records` — every time. The
 * entrance triage admits could therefore never terminate anything.
 *
 * The evidence did not catch it because the DECISIVE repair arm above drives a fixture
 * supervisor that **binds no endpoint**: alive-but-not-serving by construction, so it can
 * never produce a `proven` under-lock result at all. The triage arms drive the clock boundary,
 * which is upstream of the hazard. Nothing presented a live, answering, wedged peer.
 *
 * These arms do. The probe is injected precisely so the peer can *answer* while the tree is
 * real — the combination the fixture cannot express — and the two negatives differ from the
 * decisive arm by exactly one field each.
 */
describe('CP-063 §13.5.1 / DD-10 — a stuck `draining` supervisor is repaired', () => {
  test('DECISIVE — draining past its bound on the unchanged generation is terminated', async () => {
    if (!IS_WINDOWS) return;
    const tree = await startTree('wedge');
    const before = tree.spawns.length;

    expect(await alive(tree.supervisorPid)).toBe(true);

    const trace: string[] = [];
    const outcome = await monitor(
      {
        runtimeDirectory: tree.dir,
        // §4.11.4's wedged signal: proven, answering, not serving.
        trigger: { status: 'not_ready', health: drainingHealth(WEDGED_GENERATION) },
        lockWaitMs: 5_000,
        executionProvider: 'cpu',
        triageContext: STUCK_PAST_BOUND,
      },
      {
        lock: tree.lock,
        // **The peer ANSWERS.** This is what the fixture supervisor cannot do, and what makes
        // this arm reach the branch that was inert: a completed proof reporting `draining`.
        probe: async () => ({ status: 'not_ready', health: drainingHealth(WEDGED_GENERATION) }),
        tree: createCustodyTreeOps(backend),
        election: {
          lock: tree.lock,
          spawn: async () => { tree.spawns.push('successor'); },
          failureBound: BOUND,
          nowMs: () => Date.now(),
          verifyAcl: permissiveAcl,
          liveness: refusingLiveness(),
        },
        note: (step) => { trace.push(step); },
        verifyAcl: permissiveAcl,
      },
    );

    expect(enteredRepair(outcome)).toBe(true);
    expect(outcome.status).toBe('repaired');

    // The discriminating step. Without it, "repair ran" would be satisfiable by a peer that
    // simply failed to answer — the confusable case, not the case under test. Two, because
    // M-3 requires two consecutive non-serving observations.
    expect(trace.filter((s) => s === 'repair_stuck_draining_confirmed').length).toBe(2);
    expect(trace).toContain('repair_tree_terminated');

    // The far-side platform result, not merely the reported status.
    expect(await waitDead(tree.supervisorPid)).toBe(true);
    expect(await waitDead(tree.workerPid)).toBe(true);
    expect(await waitDead(tree.grandchildPid)).toBe(true);
    expect(tree.spawns.length - before).toBe(1);

    await tree.dispose();
  }, 120_000);

  test('CONFUSABLE NEGATIVE — the same entrance, but SERVING under the lock, is released', async () => {
    if (!IS_WINDOWS) return;
    // One field differs from the decisive arm: the under-lock health. A supervisor that has
    // gone `ready` ended its draining run, whatever it reported when the client last looked.
    const tree = await startTree('wedgeready');
    const before = tree.spawns.length;

    const outcome = await monitor(
      {
        runtimeDirectory: tree.dir,
        trigger: { status: 'not_ready', health: drainingHealth(WEDGED_GENERATION) },
        lockWaitMs: 5_000,
        executionProvider: 'cpu',
        triageContext: STUCK_PAST_BOUND,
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
          liveness: refusingLiveness(),
        },
        verifyAcl: permissiveAcl,
      },
    );

    expect(outcome.status).toBe('stale_records');
    expect(enteredRepair(outcome)).toBe(false);

    await sleep(500);
    expect(await alive(tree.supervisorPid)).toBe(true);
    expect(await alive(tree.workerPid)).toBe(true);
    expect(tree.spawns.length - before).toBe(0);

    await tree.dispose();
  }, 120_000);

  test('CONFUSABLE NEGATIVE — a REPLACED generation resets the run and is released', async () => {
    if (!IS_WINDOWS) return;
    // **The sharpest of the three.** Everything matches the decisive arm — same trigger, same
    // past-bound clock, still `draining` under the lock — except the worker generation. That
    // is `reapAndReplace` having recovered on its own: the new worker's drain is its own
    // window, and inheriting its predecessor's elapsed time would repair a supervisor that
    // just fixed itself. One field, opposite outcome.
    const tree = await startTree('wedgegen');
    const before = tree.spawns.length;

    const outcome = await monitor(
      {
        runtimeDirectory: tree.dir,
        trigger: { status: 'not_ready', health: drainingHealth(WEDGED_GENERATION) },
        lockWaitMs: 5_000,
        executionProvider: 'cpu',
        triageContext: STUCK_PAST_BOUND,
      },
      {
        lock: tree.lock,
        probe: async () => ({ status: 'not_ready', health: drainingHealth(REPLACED_GENERATION) }),
        tree: createCustodyTreeOps(backend),
        election: {
          lock: tree.lock,
          spawn: async () => { tree.spawns.push('successor'); },
          failureBound: BOUND,
          nowMs: () => Date.now(),
          verifyAcl: permissiveAcl,
          liveness: refusingLiveness(),
        },
        verifyAcl: permissiveAcl,
      },
    );

    expect(outcome.status).toBe('stale_records');
    expect(enteredRepair(outcome)).toBe(false);

    await sleep(500);
    expect(await alive(tree.supervisorPid)).toBe(true);
    expect(tree.spawns.length - before).toBe(0);

    await tree.dispose();
  }, 120_000);
});
