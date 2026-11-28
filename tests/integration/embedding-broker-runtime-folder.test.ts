/**
 * SAMS-01 — the Windows broker sets permissions only on a runtime folder it creates.
 *
 * Before the fix, `ensureRuntimeDirectory` ran `mkdirSync(path, { recursive: true })` and then
 * applied `D:P(A;OICI;FA;;;<user>)` to whatever was at the path. `SAMS_BROKER_RUNTIME_DIR` is
 * used as given, so naming an existing folder (`D:\data`) replaced its access list: SYSTEM,
 * Administrators and backup services were removed, and children re-inherited the change. The
 * election had also already written `R/token` into that folder before anything verified it.
 *
 * The rule under test: a missing folder is created already private; an existing folder is used
 * only if it already qualifies (a real folder, owned by the user, granting only the user through
 * a protected `OICI` ACE with no inherited ACE, profile-shape label) and is otherwise refused,
 * byte for byte unchanged, before the election reads or writes anything in it.
 *
 * Every Windows arm compares full descriptors before and after through the same reader, and each
 * refusal has a positive control through the same function. Off Windows the descriptor arms skip
 * (the FFI module binds Windows DLLs when imported); the election-order arms run everywhere.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { elect, type ElectionDependencies, type ElectionLock } from '../../src/embedding/broker/election.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const WIN = process.platform === 'win32';

async function win() {
  const adapter = await import('../../src/embedding/broker/adapter-win32.js');
  const ffi = await import('../../src/embedding/broker/ffi-win32.js');
  const channel = adapter.createWindowsChannelAdapter();
  const sid = channel.currentUserSid();
  // Fail closed rather than skip: without the SID nothing below establishes anything.
  if (sid === null) throw new Error('current user SID unavailable');
  const sddl = (path: string): string => {
    const read = ffi.readPathSecurity(path);
    expect(read.rc, path).toBe(0);
    return read.sddl!;
  };
  /** The full predicate a SAMS-made folder satisfies, read back rather than assumed. */
  const isPrivate = (path: string): boolean => {
    const text = sddl(path), facts = adapter.parseSddlFacts(text)!;
    const flags = adapter.grantingAceFlagsFor(text, sid) ?? '';
    return facts.ownerSid === sid && facts.grantedPrincipals.length === 1 && facts.grantedPrincipals[0] === sid
      && adapter.daclIsInheritanceBlocked(text) && facts.mandatoryLabel === null && flags.includes('OI') && flags.includes('CI');
  };
  const junction = (link: string, target: string): void => {
    const made = Bun.spawnSync(['cmd.exe', '/d', '/c', 'mklink', '/J', link, target], { stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    expect(made.exitCode, made.stderr.toString()).toBe(0);
  };
  return { adapter, ffi, channel, sid, sddl, isPrivate, junction };
}

/** A folder's listing and every file's bytes, so "unchanged" covers contents as well as access. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    try { out[name] = readFileSync(path, 'utf8'); } catch { out[name] = '<dir>'; }
  }
  return out;
}

const SAMS_DACL = (sid: string): string => `D:P(A;OICI;FA;;;${sid})`;

/* ========================================================================= */
/* The adapter: create, accept as-is, or refuse unchanged                    */
/* ========================================================================= */

describe('SAMS-01 — ensureRuntimeDirectory sets the DACL only on a folder it creates', () => {
  test.skipIf(!WIN)('a folder that does not exist is created private; its new parent stays ordinary', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-new-');
    const parent = join(base, 'parent'), runtime = join(parent, 'R');
    const ensured = await w.channel.ensureRuntimeDirectory(runtime, ['token', 'endpoint']);
    expect(ensured.ok, ensured.reason).toBe(true);
    expect(w.isPrivate(runtime)).toBe(true);
    expect(w.adapter.daclIsWhollyInherited(w.sddl(parent)), 'a missing ancestor is an ordinary folder').toBe(true);

    // Records written inside are the user's only, by inheritance.
    writeFileSync(join(runtime, 'token'), 'x');
    const token = w.sddl(join(runtime, 'token'));
    expect(w.adapter.daclIsWhollyInherited(token)).toBe(true);
    expect(w.adapter.parseSddlFacts(token)!.grantedPrincipals).toEqual([w.sid]);

    // The next start accepts it without writing it.
    const before = w.sddl(runtime);
    const again = await w.channel.ensureRuntimeDirectory(runtime, ['token', 'endpoint']);
    expect(again.ok, again.reason).toBe(true);
    expect(w.sddl(runtime)).toBe(before);
  });

  test.skipIf(!WIN)('an existing folder that already qualifies is used as it is, byte for byte', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-qualified-');

    // DTD's production layout, as read on 2026-11-27: R and R\spaces\<key> carry the DACL the
    // old code applied (`D:PAI(A;OICI;FA;;;<user>)`), `spaces` and every record inherit it.
    const runtime = join(base, 'broker'), spaces = join(runtime, 'spaces'), leaf = join(spaces, '3fb765ed');
    mkdirSync(runtime);
    expect(w.ffi.applyProtectedDaclToPath(runtime, SAMS_DACL(w.sid)).rc).toBe(0);
    mkdirSync(spaces);
    mkdirSync(leaf);
    expect(w.ffi.applyProtectedDaclToPath(leaf, SAMS_DACL(w.sid)).rc).toBe(0);
    for (const dir of [runtime, leaf]) for (const name of ['token', 'endpoint', 'generations']) writeFileSync(join(dir, name), name);
    const paths = [runtime, spaces, leaf, ...[runtime, leaf].flatMap(dir => ['token', 'endpoint', 'generations'].map(n => join(dir, n)))];
    const before = paths.map(w.sddl);
    expect(before[0]).toContain('D:PAI(');

    for (const dir of [runtime, leaf]) {
      const ensured = await w.channel.ensureRuntimeDirectory(dir, ['token', 'endpoint']);
      expect(ensured.ok, ensured.reason).toBe(true);
    }
    expect(paths.map(w.sddl)).toEqual(before);

    // DISCRIMINATING: a qualifying folder whose DACL a rewrite WOULD change. The extra deny ACE
    // grants nobody, so every predicate passes; re-applying SAMS's DACL would drop it. Before
    // SAMS-01 this arm failed, because every start re-applied the DACL.
    const narrower = join(base, 'narrower');
    mkdirSync(narrower);
    expect(w.ffi.applyProtectedDaclToPath(narrower, `D:P(D;OICI;FA;;;AN)(A;OICI;FA;;;${w.sid})`).rc).toBe(0);
    expect(w.isPrivate(narrower), 'calibration: the deny ACE leaves the folder qualifying').toBe(true);
    const narrowerBefore = w.sddl(narrower);
    expect(narrowerBefore).toContain(';;;AN)');
    const accepted = await w.channel.ensureRuntimeDirectory(narrower, []);
    expect(accepted.ok, accepted.reason).toBe(true);
    expect(w.sddl(narrower)).toBe(narrowerBefore);
  });

  test.skipIf(!WIN)('an existing folder SAMS did not make private is refused, and left exactly as it was', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-foreign-');

    // `D:\data`: an ordinary folder with the user's files in it.
    const data = join(base, 'data'), notes = join(data, 'notes.txt'), sub = join(data, 'sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(notes, 'the user\'s data');
    const paths = [data, notes, sub], before = paths.map(w.sddl), contents = snapshot(data);
    expect(w.isPrivate(data), 'calibration: an ordinary folder does not qualify').toBe(false);

    const refused = await w.channel.ensureRuntimeDirectory(data, ['token', 'endpoint']);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain(`the existing folder ${data} is not one SAMS made private`);
    expect(refused.reason).toContain('Name a folder that does not exist yet');
    expect(paths.map(w.sddl)).toEqual(before);
    expect(snapshot(data)).toEqual(contents);

    // A folder given an explicit, protected access list of its own (user, SYSTEM and
    // Administrators, as backup tools need): refused on its grant set, and unchanged.
    const shared = join(base, 'shared');
    mkdirSync(shared);
    expect(w.ffi.applyProtectedDaclToPath(shared, `D:P(A;OICI;FA;;;${w.sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`).rc).toBe(0);
    const sharedBefore = w.sddl(shared);
    const sharedRefused = await w.channel.ensureRuntimeDirectory(shared, []);
    expect(sharedRefused.ok).toBe(false);
    expect(sharedRefused.reason).toContain('granted set is not current-user-only');
    expect(w.sddl(shared)).toBe(sharedBefore);

    // POSITIVE CONTROL through the same function: a path that does not exist yet beside them.
    const fresh = await w.channel.ensureRuntimeDirectory(join(base, 'fresh'), []);
    expect(fresh.ok, fresh.reason).toBe(true);
  });

  test.skipIf(!WIN)('an existing EMPTY folder is refused too, unchanged', async () => {
    // Decided: emptiness does not show SAMS made a folder. A user can create one with a
    // deliberate access list (shared with another account, or under a backup policy), and SAMS
    // never leaves an empty unprotected folder of its own behind: its creation sets the DACL in
    // the same operation, so there is no crash or race window that produces one. The remedy
    // costs one step: name a folder that does not exist yet.
    const w = await win();
    const empty = join(createIsolatedTestDir('sams01-empty-'), 'empty');
    mkdirSync(empty);
    const before = w.sddl(empty);
    const refused = await w.channel.ensureRuntimeDirectory(empty, ['token', 'endpoint']);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('is not one SAMS made private');
    expect(w.sddl(empty)).toBe(before);
    expect(readdirSync(empty)).toEqual([]);
  });

  test.skipIf(!WIN)('a junction is refused, and neither it nor its target changes', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-junction-');

    // To an ordinary folder: before SAMS-01 the DACL went through the junction onto the target.
    const target = join(base, 'target'), link = join(base, 'link');
    mkdirSync(target);
    writeFileSync(join(target, 'file.txt'), 'kept');
    w.junction(link, target);
    const before = [w.sddl(target), w.sddl(join(target, 'file.txt'))];
    const refused = await w.channel.ensureRuntimeDirectory(link, []);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('it is a link or junction to another folder');
    expect([w.sddl(target), w.sddl(join(target, 'file.txt'))]).toEqual(before);

    // To a folder SAMS made private: still refused. A link is never adopted, because the
    // descriptor read through it is its target's, not the link's.
    const own = join(base, 'own'), ownLink = join(base, 'own-link');
    expect((await w.channel.ensureRuntimeDirectory(own, [])).ok).toBe(true);
    w.junction(ownLink, own);
    const ownBefore = w.sddl(own);
    const ownRefused = await w.channel.ensureRuntimeDirectory(ownLink, []);
    expect(ownRefused.ok).toBe(false);
    expect(ownRefused.reason).toContain('link or junction');
    expect(w.sddl(own)).toBe(ownBefore);
    // POSITIVE CONTROL: the target itself, named directly, is accepted.
    expect((await w.channel.ensureRuntimeDirectory(own, [])).ok).toBe(true);
  });

  test.skipIf(!WIN)('a file at the path is refused, unchanged', async () => {
    const w = await win();
    const file = join(createIsolatedTestDir('sams01-file-'), 'R');
    writeFileSync(file, 'not a folder');
    const before = w.sddl(file);
    const refused = await w.channel.ensureRuntimeDirectory(file, []);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('it is not a folder');
    expect(w.sddl(file)).toBe(before);
    expect(readFileSync(file, 'utf8')).toBe('not a folder');
  });

  test.skipIf(!WIN)('a SAMS folder someone later widened is refused, not corrected', async () => {
    // The deliberate cost of SAMS-01: what is there cannot show who made it.
    const w = await win();
    const runtime = join(createIsolatedTestDir('sams01-widened-'), 'R');
    expect((await w.channel.ensureRuntimeDirectory(runtime, [])).ok).toBe(true);
    expect(w.ffi.applyProtectedDaclToPath(runtime, `D:P(A;OICI;FA;;;${w.sid})(A;OICI;FR;;;WD)`).rc).toBe(0);
    const before = w.sddl(runtime);
    const refused = await w.channel.ensureRuntimeDirectory(runtime, []);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('granted set is not current-user-only');
    expect(w.sddl(runtime)).toBe(before);
  });

  test.skipIf(!WIN)('concurrent first starts: exactly one process creates R, and every one accepts it', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-race-');
    const runtime = join(base, 'nested', 'R'), go = join(base, 'go');
    const racer = resolve(import.meta.dir, '../fixtures/runtime-folder-racer.ts');
    const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, '--no-env-file', '--no-install', racer, runtime, go], {
      env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    }));
    await Bun.sleep(500);
    writeFileSync(go, '');
    const results = await Promise.all(children.map(async (child) => {
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, err).toBe(0);
      return JSON.parse(out.trim()) as { origin: string | null; ok: boolean; reason: string | null };
    }));
    expect(results.filter(r => r.origin === 'created')).toHaveLength(1);
    expect(results.filter(r => r.origin === 'existing')).toHaveLength(3);
    for (const r of results) expect(r.ok, r.reason ?? '').toBe(true);
    expect(w.isPrivate(runtime)).toBe(true);
  });
});

/* ========================================================================= */
/* GPU records are often written first                                       */
/* ========================================================================= */

describe('SAMS-01 — writers that run before any broker create R the way a broker would', () => {
  test.skipIf(!WIN)('a GPU check run first creates R private, and the broker then uses it', async () => {
    // A fresh install's usual order: GPU detection (here with no model files, so it records an
    // `ineligible` last check) writes into R before any broker has started there.
    const w = await win();
    const { measureCudaGpu } = await import('../../src/embedding/gpu-detection.js');
    const base = createIsolatedTestDir('sams01-gpu-');
    const runtime = join(base, 'ACF', 'sams', 'broker'), models = join(base, 'models');
    mkdirSync(models);
    const check = await measureCudaGpu({ runtimeRoot: runtime, modelsRoot: models, platform: 'win32' });
    expect(check?.outcome).toBe('ineligible');
    expect(existsSync(join(runtime, 'gpu-detection-last-check.json')), 'the check wrote its record into R').toBe(true);
    expect(w.isPrivate(runtime), 'R created by GPU detection is SAMS-private').toBe(true);
    expect(w.adapter.daclIsWhollyInherited(w.sddl(join(base, 'ACF'))), 'the ACF folders stay ordinary').toBe(true);
    const ensured = await w.channel.ensureRuntimeDirectory(runtime, ['token', 'endpoint']);
    expect(ensured.ok, ensured.reason).toBe(true);

    // The probe claim, the other first writer, creates R the same way.
    const { claimGpuProbe } = await import('../../src/embedding/gpu-detection-claim.js');
    const claimed = join(base, 'claim-first', 'R');
    expect(await claimGpuProbe(claimed, 'CUDA', '00000000-0000-0000-0000-000000000001', '0'.repeat(32), () => false)).not.toBeNull();
    expect(w.isPrivate(claimed)).toBe(true);

    // An existing folder is written into, never re-permissioned; the broker still refuses it.
    const data = join(base, 'data');
    mkdirSync(data);
    const before = w.sddl(data);
    expect((await measureCudaGpu({ runtimeRoot: data, modelsRoot: models, platform: 'win32' }))?.outcome).toBe('ineligible');
    expect(existsSync(join(data, 'gpu-detection-last-check.json'))).toBe(true);
    expect(w.sddl(data)).toBe(before);
    expect((await w.channel.ensureRuntimeDirectory(data, [])).ok).toBe(false);
  });
});

/* ========================================================================= */
/* The election qualifies R before its first read or write                   */
/* ========================================================================= */

function electionHarness(qualify: ElectionDependencies['qualifyRuntimeDirectory']) {
  const events: string[] = [];
  const lock: ElectionLock = {
    tryAcquire: async () => { events.push('acquire'); return { release: async () => { events.push('release'); } }; },
  };
  const deps: ElectionDependencies = {
    lock,
    liveness: { recordedSupervisor: async () => { events.push('liveness'); return { liveness: 'dead', detail: 'fixture: no supervisor' }; } },
    spawn: async () => { events.push('spawn'); },
    failureBound: { threshold: 3, windowMs: 60_000, cooldownMs: 30_000 },
    nowMs: () => 1_000_000,
    bootEpochMs: () => 0,
    ...(qualify ? { qualifyRuntimeDirectory: async (dir: string) => { events.push('qualify'); return qualify(dir); } } : {}),
  };
  return { deps, events };
}

describe('SAMS-01 — the election qualifies R before it reads, rotates or writes anything there', () => {
  test('a refused R: nothing is read, removed or written, no supervisor starts, the lease is released', async () => {
    const dir = createIsolatedTestDir('sams01-elect-refused-');
    // Files that happen to carry record names in someone else's folder.
    writeFileSync(join(dir, 'token'), 'not SAMS\'s');
    writeFileSync(join(dir, 'endpoint'), 'not SAMS\'s either');
    const before = snapshot(dir);
    const { deps, events } = electionHarness(async () => ({ ok: false, reason: 'not private' }));
    const outcome = await elect({ runtimeDirectory: dir, executionProvider: 'cpu', lockWaitMs: 50 }, deps);
    expect(outcome).toEqual({ status: 'runtime_directory_refused', detail: 'not private' });
    expect(events).toEqual(['acquire', 'qualify', 'release']);
    expect(snapshot(dir)).toEqual(before);
  });

  test('POSITIVE CONTROL: a qualified R proceeds, with the qualification first', async () => {
    const dir = join(createIsolatedTestDir('sams01-elect-ok-'), 'R');
    mkdirSync(dir);
    const { deps, events } = electionHarness(async () => ({ ok: true }));
    const outcome = await elect({ runtimeDirectory: dir, executionProvider: 'cpu', lockWaitMs: 50 }, deps);
    expect(outcome.status).toBe('elected');
    expect(events).toEqual(['acquire', 'qualify', 'liveness', 'spawn', 'release']);
    expect(existsSync(join(dir, 'token'))).toBe(true);
  });

  test('a refused folder maps to a blocked start, not a retryable failure', async () => {
    const { mapElectionOutcome } = await import('../../src/embedding/broker/client.js');
    expect(mapElectionOutcome({ status: 'runtime_directory_refused' })).toEqual({ status: 'blocked', reason: 'runtime_directory_refused' });
  });

  test('production composition: Windows wires the channel adapter at both election sites; Linux adds nothing', async () => {
    const { windowsRuntimeQualification } = await import('../../src/embedding/broker/client.js');
    const calls: unknown[] = [];
    const channel = { ensureRuntimeDirectory: async (path: string, children: readonly string[]) => { calls.push([path, children]); return { ok: false, reason: 'r' }; } };
    const wired = windowsRuntimeQualification({ platform: 'win32', channel, custody: {} } as never);
    expect(await wired.qualifyRuntimeDirectory!('C:\\x\\R')).toEqual({ ok: false, reason: 'r' });
    expect(calls).toEqual([['C:\\x\\R', []]]);
    expect(windowsRuntimeQualification({ platform: 'linux' } as never)).toEqual({});
    // Both production compositions (auto-start and repair) spread it into their election deps.
    const source = readFileSync(resolve(import.meta.dir, '../../src/embedding/broker/client.ts'), 'utf8');
    expect(source.match(/\.\.\.windowsRuntimeQualification\(platform\),/g)).toHaveLength(2);
  });

  test.skipIf(!WIN)('Windows end to end: an election in a user folder is refused before its token is written', async () => {
    const w = await win();
    const { windowsRuntimeQualification } = await import('../../src/embedding/broker/client.js');
    const qualify = windowsRuntimeQualification({ platform: 'win32', channel: w.channel, custody: {} } as never).qualifyRuntimeDirectory!;
    const base = createIsolatedTestDir('sams01-elect-win-');

    const data = join(base, 'data');
    mkdirSync(data);
    writeFileSync(join(data, 'notes.txt'), 'the user\'s data');
    const before = [w.sddl(data), snapshot(data)];
    const refused = electionHarness(qualify);
    const outcome = await elect({ runtimeDirectory: data, executionProvider: 'cpu', lockWaitMs: 50 }, refused.deps);
    expect(outcome.status).toBe('runtime_directory_refused');
    expect([w.sddl(data), snapshot(data)]).toEqual(before);
    expect(refused.events).not.toContain('spawn');

    // POSITIVE CONTROL: a folder that does not exist is created private and the token inherits.
    const runtime = join(base, 'R');
    const ok = electionHarness(qualify);
    expect((await elect({ runtimeDirectory: runtime, executionProvider: 'cpu', lockWaitMs: 50 }, ok.deps)).status).toBe('elected');
    expect(w.isPrivate(runtime)).toBe(true);
    expect(w.adapter.parseSddlFacts(w.sddl(join(runtime, 'token')))!.grantedPrincipals).toEqual([w.sid]);
  });
});
