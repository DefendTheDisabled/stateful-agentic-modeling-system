/**
 * Tests — CP-063 §9.1 item 13: the election lock, against the REAL OS primitive and two
 * real processes.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 35 + the Principal's Rev-36 dispositions,
 * Stage-A pass 5).
 *
 * ## Why this file exists, and why no in-process test could replace it
 *
 * §9.1 item 13 is explicit that the obvious test proves nothing:
 *
 * > *"Concurrent-start race elects exactly one supervisor. **That arm alone is
 * > non-discriminating**: A0 measured that a named mutex, `LockFileEx`, *and* an `O_EXCL`
 * > file all elect exactly one winner, so a suite asserting only exclusivity passes on the
 * > primitive that bricks."*
 *
 * `embedding-broker-lifecycle.test.ts` proves the **orchestration** with an injected lock —
 * one acquisition per episode, a carried lease neither re-acquired nor released. It cannot
 * prove the **primitive**, and its own header says so. This file proves the primitive.
 *
 * The discriminating property is *lifetime*: the lock must be released when its holder dies.
 * §4.11.3 states the failure it prevents — *"a client crashing mid-election leaves the file
 * behind, every subsequent election fails, repair requires the lock, and nothing repairs the
 * lock. One crash at the wrong millisecond would take embedding down for the whole account
 * with no in-spec recovery."*
 *
 * ## The four arms, and what each is for
 *
 * 1. **CONTROL — a contender fails while the holder is alive.** Without it, the crash arm
 *    proves nothing: a lock that never excluded anyone would also "survive" a crash.
 * 2. **DISCRIMINATING — a killed holder does not brick election.** A second process acquires
 *    after the holder is terminated mid-hold.
 * 3. **CALIBRATION — the same sequence against an `O_EXCL` lock file must FAIL.** This is
 *    what makes arm 2's pass attributable. A0 measured `O_EXCL` bricking permanently, so
 *    reproducing that here shows this harness *can* detect the bad primitive rather than
 *    being structurally incapable of failing. Without it, arm 2 is a green light of unknown
 *    meaning.
 * 4. **Reusability after recovery** — the lock is not left in a one-shot state.
 *
 * ## A named gap, recorded rather than implied
 *
 * §4.11.3 requires that the design *"does not assume a signal it will not receive."* The
 * adapter reports `priorHolderAbandoned: 'undetermined'` because `WAIT_ABANDONED` is
 * observable only while some process keeps a handle open, and a sole holder gets
 * `WAIT_OBJECT_0` after a crash. Arm 2 asserts `'undetermined'`.
 *
 * **The `WAIT_ABANDONED === true` path is NOT exercised here.** It needs a third process
 * holding a raw handle to a mutex name the adapter derives internally, and no public surface
 * exposes that name. The `'undetermined'` assertion is therefore kept honest by MUTATION
 * (flip the adapter's ternary to always-`true`; this arm must fail) rather than by a
 * confusable positive. Recorded so a successor does not read this file as covering both
 * branches of that ternary.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-election-lock.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const IS_WINDOWS = process.platform === 'win32';
const RUN_ID = `election-${Date.now()}`;
const ROOT = join(
  process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.',
  'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`,
);
const SRC = join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker');

const backend = createWindowsCustodyBackend();
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Every child spawned here, so `afterAll` can guarantee nothing outlives the test. */
const spawned: Array<{ pid: number; proc: { kill: (code?: number) => void } }> = [];

function materializeFixtures(): void {
  mkdirSync(join(ROOT, 'raw'), { recursive: true });
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  writeFileSync(join(ROOT, 'OWNER.txt'),
    'CP-063 Stage A pass 5 — election-lock arms (§9.1 item 13). Disposable.\n');

  const adapterUrl = pathToFileURL(join(SRC, 'adapter-win32.ts')).href;

  // Holder: takes the REAL lease and then idles, so it can be killed mid-hold.
  writeFileSync(join(ROOT, 'lock-holder.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag, dir] = process.argv;
const { createWindowsCustodyBackend } = await import(${JSON.stringify(adapterUrl)});
const backend = createWindowsCustodyBackend();
const out = path.join(root, 'raw', 'holder-' + tag + '.json');
try {
  const lease = await backend.acquireElectionLease(dir);
  fs.writeFileSync(out, JSON.stringify({
    ok: lease.ok, pid: process.pid,
    priorHolderAbandoned: lease.ok ? lease.value.priorHolderAbandoned : null,
  }));
  if (!lease.ok) process.exit(3);
} catch (e) {
  fs.writeFileSync(out, JSON.stringify({ ok: false, pid: process.pid, threw: String(e) }));
  process.exit(4);
}
// Hold it. The test kills this process; it never releases.
setInterval(() => {}, 1000);
`);

  // Contender: one attempt, records the exact outcome, releases if it won.
  writeFileSync(join(ROOT, 'lock-contender.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag, dir] = process.argv;
const { createWindowsCustodyBackend } = await import(${JSON.stringify(adapterUrl)});
const backend = createWindowsCustodyBackend();
const out = path.join(root, 'raw', 'contender-' + tag + '.json');
try {
  const lease = await backend.acquireElectionLease(dir);
  fs.writeFileSync(out, JSON.stringify({
    ok: lease.ok, pid: process.pid,
    reason: lease.ok ? null : lease.failure.reason,
    priorHolderAbandoned: lease.ok ? lease.value.priorHolderAbandoned : null,
  }));
  if (lease.ok) await lease.value.release();
} catch (e) {
  fs.writeFileSync(out, JSON.stringify({ ok: false, threw: String(e) }));
}
process.exit(0);
`);

  // ---- The CALIBRATION pair: the primitive §4.11.3 forbids ----
  // An `O_EXCL` lock file. Identical choreography, different primitive. A0 measured this
  // bricking permanently after a holder crash, and reproducing that is what proves this
  // harness can distinguish a surviving primitive from a bricking one.
  writeFileSync(join(ROOT, 'excl-holder.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag, dir] = process.argv;
const lockPath = path.join(dir, 'excl.lock');
const out = path.join(root, 'raw', 'holder-' + tag + '.json');
try {
  fs.openSync(lockPath, 'wx');
  fs.writeFileSync(out, JSON.stringify({ ok: true, pid: process.pid }));
} catch (e) {
  fs.writeFileSync(out, JSON.stringify({ ok: false, pid: process.pid, code: e.code }));
  process.exit(3);
}
setInterval(() => {}, 1000);
`);

  writeFileSync(join(ROOT, 'excl-contender.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [,, root, tag, dir] = process.argv;
const lockPath = path.join(dir, 'excl.lock');
const out = path.join(root, 'raw', 'contender-' + tag + '.json');
try {
  fs.openSync(lockPath, 'wx');
  fs.writeFileSync(out, JSON.stringify({ ok: true, pid: process.pid }));
} catch (e) {
  fs.writeFileSync(out, JSON.stringify({ ok: false, code: e.code }));
}
process.exit(0);
`);
}

function launch(script: string, tag: string, dir: string): number {
  const proc = Bun.spawn(
    [process.execPath, join(ROOT, script), ROOT, tag, dir],
    {
      cwd: join(ROOT, 'run'),
      env: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );
  spawned.push({ pid: proc.pid, proc });
  return proc.pid;
}

const raw = (name: string): Record<string, unknown> | null => {
  const p = join(ROOT, 'raw', name);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { return null; }
};

const waitFor = async (predicate: () => boolean, ms = 15_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(80);
  }
  return predicate();
};

/** Liveness, not openability — a terminated process stays open-able while a handle survives. */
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
    await sleep(80);
  }
  return !(await alive(pid));
};

beforeAll(() => { if (IS_WINDOWS) materializeFixtures(); });

afterAll(async () => {
  // Nothing outlives the test. Only pids this file spawned and recorded are touched —
  // never a match on process name, because most `bun.exe` processes on this host are the
  // user's own long-lived sessions.
  for (const { proc } of spawned) { try { proc.kill(); } catch { /* already gone */ } }
  await sleep(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

/* ========================================================================= */
/* §9.1 item 13 — the real primitive, two real processes                     */
/* ========================================================================= */

describe('CP-063 §9.1 item 13 — a crash while holding the election lock', () => {
  test('CONTROL: a contender FAILS while the holder is alive', async () => {
    // Without this the crash arm is meaningless — a lock that excluded nobody would also
    // let a later process "acquire" after a crash. §9.1 item 13: *"it must carry the control
    // that a contender DOES fail while the holder is alive, or post-crash success
    // establishes nothing."*
    const dir = join(ROOT, 'live');
    mkdirSync(dir, { recursive: true });

    const holderPid = launch('lock-holder.mjs', 'live', dir);
    expect(await waitFor(() => raw('holder-live.json') !== null)).toBe(true);
    expect(raw('holder-live.json')!.ok).toBe(true);
    expect(await alive(holderPid)).toBe(true);

    launch('lock-contender.mjs', 'live', dir);
    expect(await waitFor(() => raw('contender-live.json') !== null)).toBe(true);

    const contender = raw('contender-live.json')!;
    expect(contender.ok).toBe(false);
    // The specific refusal, not merely "did not succeed": a contender that crashed, or that
    // failed for an unrelated reason, would satisfy a bare falsy check.
    expect(contender.reason).toBe('lease_contended');
    // The holder is still alive, so the exclusion is attributable to the live hold.
    expect(await alive(holderPid)).toBe(true);
  }, 60_000);

  test('DISCRIMINATING: killing the holder mid-hold does NOT brick election', async () => {
    // §4.11.3's whole reason for forbidding a lock file. The holder never releases — it is
    // terminated while holding, exactly as a client crashing mid-election would be.
    const dir = join(ROOT, 'crash');
    mkdirSync(dir, { recursive: true });

    const holderPid = launch('lock-holder.mjs', 'crash', dir);
    expect(await waitFor(() => raw('holder-crash.json') !== null)).toBe(true);
    expect(raw('holder-crash.json')!.ok).toBe(true);

    // Control first, on THIS directory: while the holder lives, the lock excludes.
    launch('lock-contender.mjs', 'crash-before', dir);
    expect(await waitFor(() => raw('contender-crash-before.json') !== null)).toBe(true);
    expect(raw('contender-crash-before.json')!.ok).toBe(false);

    // Kill it. Only a pid this test spawned.
    const holder = spawned.find((s) => s.pid === holderPid)!;
    holder.proc.kill();
    expect(await waitDead(holderPid)).toBe(true);

    // THE assertion: a subsequent client acquires. On an `O_EXCL` file this is where the
    // broker would be permanently dead for the whole account.
    launch('lock-contender.mjs', 'crash-after', dir);
    expect(await waitFor(() => raw('contender-crash-after.json') !== null)).toBe(true);

    const after = raw('contender-crash-after.json')!;
    expect(after.ok).toBe(true);
    // §4.11.3: the design must not assume a signal it will not receive. With no
    // handle-keeper the successor gets `WAIT_OBJECT_0`, so abandonment is UNDETERMINED —
    // never reported as a confident `true`. (Kept honest by mutation; see the file header.)
    expect(after.priorHolderAbandoned).toBe('undetermined');
  }, 90_000);

  test('the lock is REUSABLE after recovery, not one-shot', async () => {
    // A primitive that admitted exactly one post-crash acquirer and then wedged would pass
    // the arm above and still take the account down on the following election.
    const dir = join(ROOT, 'crash');
    for (const tag of ['reuse-1', 'reuse-2']) {
      launch('lock-contender.mjs', tag, dir);
      expect(await waitFor(() => raw(`contender-${tag}.json`) !== null)).toBe(true);
      expect(raw(`contender-${tag}.json`)!.ok).toBe(true);
    }
  }, 60_000);
});

/* ========================================================================= */
/* CALIBRATION — the harness can detect the primitive §4.11.3 forbids        */
/* ========================================================================= */

describe('CP-063 §4.11.3 — the `O_EXCL` calibration: this harness CAN fail', () => {
  test('an `O_EXCL` lock file BRICKS under the identical crash sequence', async () => {
    // This is the arm that gives the one above its meaning. A0's measured table:
    //
    //   named mutex   | contender failed while held | acquired after crash | SURVIVES
    //   LockFileEx    | contender failed while held | acquired after crash | SURVIVES
    //   O_EXCL file   | contender failed while held | EEXIST — permanently | BRICKS
    //
    // Same choreography, same harness, same kill. Only the primitive differs. If this arm
    // did NOT fail to acquire, the harness would be structurally unable to detect a bricking
    // primitive and the discriminating arm above would be a green light of unknown meaning.
    const dir = join(ROOT, 'excl');
    mkdirSync(dir, { recursive: true });

    const holderPid = launch('excl-holder.mjs', 'excl', dir);
    expect(await waitFor(() => raw('holder-excl.json') !== null)).toBe(true);
    expect(raw('holder-excl.json')!.ok).toBe(true);

    // Control: excluded while the holder is alive — identical to the mutex's control.
    launch('excl-contender.mjs', 'excl-before', dir);
    expect(await waitFor(() => raw('contender-excl-before.json') !== null)).toBe(true);
    expect(raw('contender-excl-before.json')!.ok).toBe(false);
    expect(raw('contender-excl-before.json')!.code).toBe('EEXIST');

    const holder = spawned.find((s) => s.pid === holderPid)!;
    holder.proc.kill();
    expect(await waitDead(holderPid)).toBe(true);

    // THE calibration: the file outlives its holder, so election is dead forever.
    launch('excl-contender.mjs', 'excl-after', dir);
    expect(await waitFor(() => raw('contender-excl-after.json') !== null)).toBe(true);
    expect(raw('contender-excl-after.json')!.ok).toBe(false);
    expect(raw('contender-excl-after.json')!.code).toBe('EEXIST');

    // And it stays dead — "permanently" is the property, not a one-time race.
    launch('excl-contender.mjs', 'excl-again', dir);
    expect(await waitFor(() => raw('contender-excl-again.json') !== null)).toBe(true);
    expect(raw('contender-excl-again.json')!.ok).toBe(false);
  }, 90_000);
});
