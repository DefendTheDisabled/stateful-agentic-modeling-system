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
 * only if it already qualifies (a real folder, owned by the user, whose access list is exactly the
 * one SAMS sets: one protected allow entry giving the user full control, inherited by files and
 * folders below, profile-shape label) and is otherwise refused, byte for byte unchanged, before
 * any client, election or repair reads or writes anything in it.
 *
 * Round 2 (review ses_de070295dffetBeh9R1xSgCave) adds: Windows path spellings that name another
 * folder to Bun than to Win32 are refused; the descriptor is read whole, past 8,192 characters; a
 * read-only, inherit-only or no-propagate grant is refused; a Qwen realm qualifies the configured
 * base first; discovery and repair check before reading a record; record writers never recreate a
 * folder that has gone; GPU detection writes nothing into a refused folder; setup refuses a model
 * folder inside R.
 *
 * Every Windows arm compares full descriptors before and after through the same reader, and each
 * refusal has a positive control through the same function. Off Windows the descriptor arms skip
 * (the FFI module binds Windows DLLs when imported); the election-order arms run everywhere.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient, type AutoStartOutcome } from '../../src/embedding/broker/client.js';
import { elect, type ElectionDependencies, type ElectionLock } from '../../src/embedding/broker/election.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { monitor, type MonitorStep } from '../../src/embedding/broker/monitor.js';
// A namespace import, so an arm whose export is missing (the base comparison) fails alone.
import * as runtimeRoot from '../../src/embedding/broker/runtime-root.js';
import { setupRoots } from '../../src/embedding/setup/tool.js';
import { refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';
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

/**
 * Create a folder with a descriptor in the same call, through this test's own binding rather than
 * the code under test: `CreateDirectoryW` keeps the `D:P` form exactly, which a rewrite through
 * `SetNamedSecurityInfoW` turns into `D:PAI`. That difference is what lets an arm see a rewrite.
 */
function createWithDescriptor(path: string, sddl: string): void {
  const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
  const advapi = dlopen('advapi32.dll', {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  const kernel = dlopen('kernel32.dll', {
    CreateDirectoryW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
  try {
    const out = Buffer.alloc(8);
    expect(advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(Buffer.from(`${sddl}\0`, 'utf16le'), 1, out, null)).not.toBe(0);
    const sd = out.readBigUInt64LE(0);
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(24, 0);
    attributes.writeBigUInt64LE(sd, 8);
    const made = kernel.symbols.CreateDirectoryW(Buffer.from(`${path}\0`, 'utf16le'), attributes);
    const error = kernel.symbols.GetLastError();
    kernel.symbols.LocalFree(sd);
    expect(made, `CreateDirectoryW error ${error}`).not.toBe(0);
  } finally { advapi.close(); kernel.close(); }
}

const PROFILE = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:aa', tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean', normalize: true, dimensions: 768,
  dtype: 'q8', executionProvider: 'cpu', transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64',
});
const QUERY = { kind: 'query' as const, texts: ['hello'], serviceClass: 'foreground' as const };

/** A client composed as production composes it on Windows, with the election and connect counted. */
function clientRig(dir: string, folders: readonly string[], electOutcome: AutoStartOutcome = { status: 'blocked', reason: 'election_bound' }) {
  const events: AvailabilityUpdate[] = [];
  const seam = new AvailabilitySeam();
  seam.subscribe(u => { events.push(u); });
  let connects = 0, elections = 0;
  const client = new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000, runtimeFolders: folders },
    {
      connect: async () => { connects += 1; throw Object.assign(new Error('fixture: no peer'), { code: 'ENOENT' }); },
      nowMs: () => Date.now(), availability: seam,
      autoStart: {
        supervisorEntry: join(dir, 'UNUSED-supervisor.ts'), workerEntry: join(dir, 'UNUSED-worker.ts'), cacheRoot: join(dir, 'UNUSED-cache'),
        buildIdentity: 'sams01-test', executionProvider: 'cpu', lockWaitMs: 50, startWaitMs: 100, startPollMs: 20,
        failureBound: { threshold: 3, windowMs: 60_000, cooldownMs: 30_000 },
      },
      electOverride: async () => { elections += 1; return electOutcome; },
    },
  );
  return { client, events, connects: () => connects, elections: () => elections };
}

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

    // DISCRIMINATING: a qualifying folder whose descriptor a rewrite WOULD change. Created in one
    // call with SAMS's DACL, it reads `D:P(...)`; re-applying the DACL makes it `D:PAI(...)`.
    // Before SAMS-01 this arm failed, because every start re-applied the DACL.
    const exact = join(base, 'exact');
    createWithDescriptor(exact, SAMS_DACL(w.sid));
    const exactBefore = w.sddl(exact);
    expect(exactBefore, 'calibration: the one-call form').toContain(`D:P(A;OICI;FA;;;${w.sid})`);
    const accepted = await w.channel.ensureRuntimeDirectory(exact, []);
    expect(accepted.ok, accepted.reason).toBe(true);
    expect(w.sddl(exact)).toBe(exactBefore);
  });

  test.skipIf(!WIN)('the access list must be exactly the one SAMS sets: weaker or wider grants are refused unchanged', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-shape-');
    // Each passes owner, grant-set, protection, label and OI/CI checks; each is still not SAMS's.
    const shapes: Record<string, string> = {
      'read-only': `D:P(A;OICI;FR;;;${w.sid})`,               // a record write inside fails
      'inherit-only': `D:P(A;OICIIO;FA;;;${w.sid})`,          // the folder itself grants nothing
      'no-propagate': `D:P(A;OICINP;FA;;;${w.sid})`,          // a grandchild inherits nothing from it
      'extra deny': `D:P(D;OICI;FA;;;AN)(A;OICI;FA;;;${w.sid})`, // a second entry
    };
    const made: string[] = [];
    try {
      for (const [name, sddl] of Object.entries(shapes)) {
        const dir = join(base, name.replace(' ', '-'));
        createWithDescriptor(dir, sddl);
        made.push(dir);
        const before = w.sddl(dir);
        const refused = await w.channel.ensureRuntimeDirectory(dir, []);
        expect(refused.ok, name).toBe(false);
        expect(refused.reason, name).toContain('its access list is not the one SAMS sets');
        expect(w.sddl(dir), name).toBe(before);
      }
    } finally {
      // Fixture-owned folders only, after the checks above: make them deletable again so the test
      // run's own cleanup can remove them (an inherit-only grant blocks listing the folder).
      for (const dir of made) w.ffi.applyProtectedDaclToPath(dir, SAMS_DACL(w.sid));
    }

    // The pure predicate, on both accepted forms and on confusable near misses.
    const { runtimeDaclProblem } = w.adapter;
    for (const ok of [`D:P(A;OICI;FA;;;${w.sid})`, `D:PAI(A;OICI;FA;;;${w.sid})`, `D:PAI(A;CIOI;FA;;;${w.sid})`,
      `O:${w.sid}G:${w.sid}D:P(A;OICI;0x1f01ff;;;${w.sid})`]) expect(runtimeDaclProblem(ok, w.sid), ok).toBeNull();
    for (const bad of [`D:(A;OICI;FA;;;${w.sid})`, `D:AI(A;OICI;FA;;;${w.sid})`, `D:P(A;OICIID;FA;;;${w.sid})`,
      `D:P(A;OICI;FA;;;${w.sid})(A;OICI;FA;;;${w.sid})`, `D:P(A;OICI;FA;;;WD)`, `D:P(A;OICI;0x1f01fe;;;${w.sid})`,
      `D:P(A;OI;FA;;;${w.sid})`, `D:P(XA;OICI;FA;;;${w.sid};(x))`, `D:P`, 'O:SY']) expect(runtimeDaclProblem(bad, w.sid), bad).not.toBeNull();
  });

  test.skipIf(!WIN)('a descriptor longer than 8,192 characters is read whole: a grant at its end is seen and refused', async () => {
    const w = await win();
    const dir = join(createIsolatedTestDir('sams01-long-'), 'R');
    mkdirSync(dir);
    const denies = Array.from({ length: 260 }, (_, i) => `(D;OICI;FA;;;S-1-5-21-1000000000-2000000000-3000000000-${1000 + i})`).join('');
    expect(w.ffi.applyProtectedDaclToPath(dir, `D:P${denies}(A;OICI;FA;;;${w.sid})(A;OICI;FA;;;WD)`).rc).toBe(0);
    const text = w.sddl(dir);
    expect(text.length, 'calibration: past the old 8,192-unit read').toBeGreaterThan(8_192);
    expect(text.endsWith('(A;OICI;FA;;;WD)'), 'the final Everyone grant survives the read').toBe(true);
    const refused = await w.channel.ensureRuntimeDirectory(dir, []);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('granted set is not current-user-only');
    expect(w.sddl(dir)).toBe(text);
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
    expect(refused.reason).toContain(`the existing folder ${data} does not have the access SAMS requires`);
    expect(refused.reason).toContain('Choose a new, unused NTFS folder and set SAMS_BROKER_RUNTIME_DIR to it');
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
    expect(refused.reason).toContain('does not have the access SAMS requires');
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

    // Round 2: an existing folder that does not qualify receives nothing, not even a record over a
    // file that happens to carry the record's name, and its access is not changed.
    const data = join(base, 'data'), sentinel = join(data, 'gpu-detection-last-check.json');
    mkdirSync(data);
    writeFileSync(sentinel, 'the user\'s file');
    const before = [w.sddl(data), w.sddl(sentinel), snapshot(data)];
    const refused = await measureCudaGpu({ runtimeRoot: data, modelsRoot: models, platform: 'win32' });
    expect(refused?.outcome).toBe('failed');
    expect(refused?.cause).toBe('record_unwritable');
    await expect(claimGpuProbe(data, 'CUDA', '00000000-0000-0000-0000-000000000001', '0'.repeat(32), () => false)).rejects.toThrow();
    expect([w.sddl(data), w.sddl(sentinel), snapshot(data)]).toEqual(before);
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
    // Round 2: configured folders first, in order, then the elected one; the first refusal stops.
    calls.length = 0;
    const ordered = windowsRuntimeQualification({ platform: 'win32', channel: { ensureRuntimeDirectory: async (path: string) => {
      calls.push(path); return { ok: true };
    } }, custody: {} } as never, ['C:\\x\\R', 'C:\\x\\R\\spaces\\k']);
    expect(await ordered.qualifyRuntimeDirectory!('C:\\x\\R\\spaces\\k')).toEqual({ ok: true });
    expect(calls).toEqual(['C:\\x\\R', 'C:\\x\\R\\spaces\\k']);
    // Both production compositions (auto-start and repair) spread it into their election deps,
    // with the client's configured folders.
    const source = readFileSync(resolve(import.meta.dir, '../../src/embedding/broker/client.ts'), 'utf8');
    expect(source.match(/\.\.\.windowsRuntimeQualification\(platform, this\.config\.runtimeFolders\),/g)).toHaveLength(2);
    // And both production client compositions supply those folders on Windows: R for nomic, R
    // then the realm for a Qwen space.
    const production = readFileSync(resolve(import.meta.dir, '../../src/embedding/broker/production.ts'), 'utf8');
    expect(production).toContain("...(process.platform === 'win32' ? { runtimeFolders: [runtime.path] } : {}),");
    const space = readFileSync(resolve(import.meta.dir, '../../src/embedding/broker/space-broker.ts'), 'utf8');
    expect(space).toContain("...(process.platform === 'win32' ? { runtimeFolders: [baseRuntimeDirectory, runtimeDirectory] } : {}),");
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

/* ========================================================================= */
/* Round 2: one address, base first, check before reading, no recreation     */
/* ========================================================================= */

describe('SAMS-01 round 2 — a Windows path names one folder, or it is refused', () => {
  test('spellings Win32 and Bun read as different folders are recognised; ordinary ones are not', () => {
    for (const bad of ['C:\\x\\R.', 'C:\\x\\R ', 'C:\\x.\\R', 'C:\\x\\NUL', 'C:\\x\\com1.txt', 'C:\\x\\LPT9', 'C:\\x\\R:stream',
      '\\\\?\\C:\\x\\R', '\\\\.\\C:\\x\\R', '\\??\\C:\\x\\R', 'C:\\x\\CONIN$']) expect(runtimeRoot.windowsPathAmbiguity(bad), bad).not.toBeNull();
    for (const ok of ['C:\\x\\R', 'C:\\x\\R.d', 'C:\\x\\.R', 'C:\\x\\console', 'C:\\x\\nul-folder', 'D:\\SAMS\\broker',
      'C:\\ai-work\\DTD\\.sams\\embedding\\broker', '\\\\server\\share\\R', 'C:\\x\\com10', 'C:\\x\\R\\']) expect(runtimeRoot.windowsPathAmbiguity(ok), ok).toBeNull();
  });

  test('the Linux setting is not subject to the Windows rule', () => {
    expect(runtimeRoot.embeddingRootOverride('SAMS_BROKER_RUNTIME_DIR', { SAMS_BROKER_RUNTIME_DIR: '/srv/R.' }, 'linux')).toBe(resolve('/srv/R.'));
  });

  test.skipIf(!WIN)('SAMS_BROKER_RUNTIME_DIR with a trailing dot or space is refused, and nothing is created at either spelling', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-alias-');
    for (const name of ['R.', 'R ', 'NUL']) {
      const configured = `${base}\\${name}`;
      expect(() => runtimeRoot.embeddingRootOverride('SAMS_BROKER_RUNTIME_DIR', { SAMS_BROKER_RUNTIME_DIR: configured }, 'win32'), name)
        .toThrow(runtimeRoot.EmbeddingRootInvalidError);
      // The adapter refuses the spelling too, for a path that reached it some other way.
      const refused = await w.channel.ensureRuntimeDirectory(configured, []);
      expect(refused.ok, name).toBe(false);
      expect(refused.reason, name).toContain('cannot be used');
      expect(w.adapter.inspectRuntimeDirectory(configured, [], w.sid).ok, name).toBe(false);
    }
    expect(readdirSync(base)).toEqual([]);
    // The model folder setting keeps its rule: it is read and written through Bun alone.
    expect(runtimeRoot.embeddingRootOverride('SAMS_MODELS_ROOT', { SAMS_MODELS_ROOT: `${base}\\M.` }, 'win32')).toBe(`${base}\\M.`);
  });
});

describe('SAMS-01 round 2 — a Qwen realm qualifies the configured base first', () => {
  test.skipIf(!WIN)('a missing base is created private before the realm, and the realm private inside it', async () => {
    const w = await win();
    const { windowsRuntimeQualification } = await import('../../src/embedding/broker/client.js');
    const base = createIsolatedTestDir('sams01-realm-');
    const runtime = join(base, 'R'), realm = join(runtime, 'spaces', '3fb765ed');
    // Nothing exists yet: the pre-read check has nothing to read and creates nothing.
    expect(w.adapter.inspectRuntimeFolders([runtime, realm])).toEqual({ ok: true });
    expect(existsSync(runtime)).toBe(false);
    const qualify = windowsRuntimeQualification({ platform: 'win32', channel: w.channel, custody: {} } as never, [runtime, realm]).qualifyRuntimeDirectory!;
    expect(await qualify(realm)).toEqual({ ok: true });
    expect(w.isPrivate(runtime), 'the base is SAMS-private').toBe(true);
    expect(w.isPrivate(realm), 'the realm is SAMS-private').toBe(true);
    expect(w.adapter.daclIsWhollyInherited(w.sddl(join(runtime, 'spaces'))), '`spaces` inherits from the base').toBe(true);
    expect(w.adapter.inspectRuntimeFolders([runtime, realm])).toEqual({ ok: true });
  });

  test.skipIf(!WIN)('a base that does not qualify refuses the realm, and nothing is created below it', async () => {
    const w = await win();
    const { windowsRuntimeQualification } = await import('../../src/embedding/broker/client.js');
    const runtime = join(createIsolatedTestDir('sams01-realm-bad-'), 'data'), realm = join(runtime, 'spaces', '3fb765ed');
    mkdirSync(runtime);
    writeFileSync(join(runtime, 'notes.txt'), 'the user\'s data');
    const before = [w.sddl(runtime), snapshot(runtime)];
    expect(w.adapter.inspectRuntimeFolders([runtime, realm]).ok).toBe(false);
    const qualify = windowsRuntimeQualification({ platform: 'win32', channel: w.channel, custody: {} } as never, [runtime, realm]).qualifyRuntimeDirectory!;
    const refused = await qualify(realm);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('does not have the access SAMS requires');
    expect([w.sddl(runtime), snapshot(runtime)]).toEqual(before);
    expect(existsSync(join(runtime, 'spaces'))).toBe(false);
  });
});

describe('SAMS-01 round 2 — a client checks its folders before it reads a record or dials an endpoint', () => {
  test.skipIf(!WIN)('a refused folder: no record read, no connect, no election; reported as a refusal', async () => {
    const w = await win();
    const data = join(createIsolatedTestDir('sams01-client-'), 'data');
    mkdirSync(data);
    // A token and endpoint that would be read and dialled if discovery ran.
    writeToken(data, new Uint8Array(32).fill(7));
    writeEndpoint(data, '\\\\.\\pipe\\sams01-never-dialled');
    const before = [w.sddl(data), snapshot(data)];
    const r = clientRig(data, [data]);
    try {
      expect(await r.client.embed(QUERY)).toEqual([null]);
      // `unavailable`, a refusal rather than `unreachable`; the closed broker reasons are shared
      // with the search-reader closure, which this change does not touch.
      expect(r.events.map(e => e.reason)).toEqual(['unavailable']);
      expect(r.connects()).toBe(0);
      expect(r.elections()).toBe(0);
      expect([w.sddl(data), snapshot(data)]).toEqual(before);
    } finally { await r.client.close(); }
  });

  test.skipIf(!WIN)('POSITIVE CONTROL: an absent folder passes the check and the client proceeds to its election', async () => {
    const runtime = join(createIsolatedTestDir('sams01-client-ok-'), 'R');
    const r = clientRig(runtime, [runtime]);
    try {
      expect(await r.client.embed(QUERY)).toEqual([null]);
      expect(r.elections()).toBe(1);
      expect(existsSync(runtime), 'the check itself creates nothing').toBe(false);
    } finally { await r.client.close(); }
  });
});

describe('SAMS-01 round 2 — repair checks the folder under its lease before any probe or termination', () => {
  async function repairWith(qualify: { ok: boolean; reason?: string }) {
    const dir = join(createIsolatedTestDir('sams01-repair-'), 'R');
    mkdirSync(dir);
    writeToken(dir, new Uint8Array(32).fill(10));
    writeEndpoint(dir, 'fixture-endpoint');
    let probes = 0, treeCalls = 0, released = 0, qualified = 0;
    const steps: MonitorStep[] = [];
    const lock = { tryAcquire: async () => ({ release: async () => { released++; } }) };
    const outcome = await monitor({
      runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'fixture' }, executionProvider: 'cpu', lockWaitMs: 1,
      triageContext: { drainingForMs: null, stuckDrainingAfterMs: 75_000 },
    }, {
      lock, probe: async () => { probes++; return { status: 'proof_failed', detail: 'fixture' }; },
      sleep: async () => {}, note: step => { steps.push(step); },
      tree: {
        treeLiveness: async () => { treeCalls++; return 'alive'; },
        terminateTree: async () => { treeCalls++; return { terminated: true, deathVerified: true }; },
      },
      election: {
        lock, liveness: refusingLiveness(), nowMs: () => 1_000,
        failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 }, spawn: async () => {},
        qualifyRuntimeDirectory: async () => { qualified++; return qualify; },
      },
    });
    return { outcome, probes, treeCalls, released, qualified, steps };
  }

  test('a refused folder: no probe, no tree operation, the lease released once', async () => {
    const r = await repairWith({ ok: false, reason: 'not private' });
    expect(r.outcome).toEqual({ status: 'runtime_directory_refused', detail: 'not private' });
    expect([r.probes, r.treeCalls, r.released, r.qualified]).toEqual([0, 0, 1, 1]);
    expect(r.steps).toEqual(['repair_triage_passed', 'repair_lock_held']);
  });

  test('POSITIVE CONTROL: a qualifying folder is probed as before', async () => {
    const r = await repairWith({ ok: true });
    expect(r.probes).toBeGreaterThan(0);
    expect(r.released).toBe(1);
  });
});

describe('SAMS-01 round 2 — on Windows, record writers never create the runtime folder', () => {
  test.skipIf(!WIN)('a folder gone since it was qualified is not recreated by a record, the working folder or a GPU record', async () => {
    const { atomicReplace } = await import('../../src/embedding/broker/failure-record.js');
    const { ensureSafeWorkingDirectory } = await import('../../src/embedding/broker/launch.js');
    const { publishGpuRecord } = await import('../../src/embedding/gpu-record-files.js');
    const base = createIsolatedTestDir('sams01-gone-');
    const gone = join(base, 'R');
    expect(() => atomicReplace(gone, 'token', 'secret')).toThrow('runtime folder missing');
    expect(ensureSafeWorkingDirectory(gone).ok).toBe(false);
    await expect(publishGpuRecord(join(gone, 'gpu-detection-last-check.json'), '{}')).rejects.toThrow('runtime folder missing');
    expect(readdirSync(base)).toEqual([]);
    // POSITIVE CONTROL: the same writers into an existing folder.
    mkdirSync(gone);
    atomicReplace(gone, 'token', 'secret');
    expect(ensureSafeWorkingDirectory(gone).ok).toBe(true);
    await publishGpuRecord(join(gone, 'gpu-detection-last-check.json'), '{}');
    expect(readdirSync(gone).sort()).toEqual(['gpu-detection-last-check.json', 'run', 'token']);
    // GPU detection's own recursive mkdir of R (after its private creation) is not made on
    // Windows either; a folder gone in between fails the check instead (review round 2, MUST 3).
    for (const file of ['../../src/embedding/gpu-detection-claim.ts', '../../src/embedding/gpu-detection.ts']) {
      const source = readFileSync(resolve(import.meta.dir, file), 'utf8');
      expect(source.match(/mkdir\(root, \{ recursive: true/g), file).toHaveLength(1);
      expect(source, file).toContain("if (process.platform !== 'win32') await mkdir(root, { recursive: true, mode: 0o700 });");
    }
  });
});

describe('SAMS-01 round 2 — model setup keeps the model folder out of R and checks the command-line R', () => {
  const ctx = (modelsRoot: string, runtimeRoot: string, platform = process.platform) =>
    ({ modelsRoot, runtimeRoot, environment: {}, platform, arch: process.arch }) as never;

  test('a model folder that is R or inside it is refused before anything is written; siblings are not', () => {
    const base = createIsolatedTestDir('sams01-setup-');
    const runtime = join(base, 'broker');
    for (const models of [runtime, join(runtime, 'models'), join(runtime, 'spaces', 'x'), join(runtime, '..models')]) {
      const roots = setupRoots(ctx(models, runtime));
      expect(roots.refusal?.cause, models).toBe('root_invalid');
      expect(roots.refusal?.action, models).toContain('overlap: one is the other or lies inside it');
    }
    // Either way round: R inside M (setup's own .sams-setup included) is refused too.
    expect(setupRoots(ctx(join(base, 'models'), join(base, 'models', '.sams-setup'))).refusal?.cause).toBe('root_invalid');
    expect(setupRoots(ctx(join(base, 'models'), runtime)).refusal).toBeUndefined();
    expect(setupRoots(ctx(join(base, 'broker-models'), runtime)).refusal).toBeUndefined();
    expect(setupRoots(ctx(join(base, '..models'), runtime)).refusal).toBeUndefined();
    if (WIN) expect(setupRoots(ctx(join(runtime.toUpperCase(), 'models'), runtime)).refusal?.cause, 'case-folded on Windows').toBe('root_invalid');
    expect(readdirSync(base)).toEqual([]);
  });

  test.skipIf(!WIN)('check and status name a refused R and its remedies, without changing it; an absent or private R shows nothing', async () => {
    const w = await win();
    const base = createIsolatedTestDir('sams01-setup-refused-');
    // The pre-release layout: an inherited default broker folder with a GPU record in it.
    const inherited = join(base, 'ACF', 'sams', 'broker');
    mkdirSync(inherited, { recursive: true });
    writeFileSync(join(inherited, 'gpu-detection-last-check.json'), '{}');
    const before = [w.sddl(inherited), snapshot(inherited)];
    const refused = setupRoots(ctx(join(base, 'models'), inherited)).runtimeRefusal;
    expect(refused).toContain('does not have the access SAMS requires');
    expect(refused).toContain('Choose a new, unused NTFS folder and set SAMS_BROKER_RUNTIME_DIR to it before restarting OpenCode');
    expect(refused).toContain('Do not change the refused folder\'s permissions');
    expect(refused).toContain('every service and broker process using it has stopped');
    expect([w.sddl(inherited), snapshot(inherited)]).toEqual(before);
    // POSITIVE CONTROLS: absent (nothing is created), then private.
    const fresh = join(base, 'fresh');
    expect(setupRoots(ctx(join(base, 'models'), fresh)).runtimeRefusal).toBeUndefined();
    expect(existsSync(fresh)).toBe(false);
    expect((await w.channel.ensureRuntimeDirectory(fresh, [])).ok).toBe(true);
    expect(setupRoots(ctx(join(base, 'models'), fresh)).runtimeRefusal).toBeUndefined();
    // Both renderers print it (the tool's and the command line's check share renderPlan).
    for (const file of ['../../src/embedding/setup/tool.ts', '../../src/cli/model-setup.ts']) {
      expect(readFileSync(resolve(import.meta.dir, file), 'utf8'), file).toContain('Meaning search cannot start here (keyword search still works): ${');
    }
  });

  test.skipIf(!WIN)('through the real install admission: no overlap by any spelling creates or writes R; a sibling is admitted without R', async () => {
    // The review's harness (ses_de070295dffetBeh9R1xSgCave): the real admission and claim, with a
    // download stub that stops before contacting any source, and no hardware probe.
    const { installJob } = await import('../../src/embedding/setup/tool.js');
    const { rmdirSync, symlinkSync } = await import('node:fs');
    const base = createIsolatedTestDir('sams01-install-overlap-');
    const install = (modelsRoot: string, runtimeRoot: string) => installJob({
      platform: 'win32', arch: 'x64', modelsRoot, runtimeRoot, environment: { PATH: '' },
      probe: async () => ({ exitCode: 1, text: '' }) as never, which: () => null,
      layers: () => ({ brokerEnabled: true, global: { embedding_broker_enabled: true, embedding_broker_execution_provider: 'cpu' },
        globalPath: join(base, 'no-config.json') }) as never,
      install: { download: async () => { throw new Error('fixture stops here without contacting any source'); } } as never,
    }, 'nomic-cpu', undefined, null);
    const cases: Record<string, () => { models: string; runtime: string }> = {
      'M inside R': () => ({ runtime: join(base, 'a', 'R'), models: join(base, 'a', 'R', 'models') }),
      'M at R\\..models': () => ({ runtime: join(base, 'b', 'R'), models: join(base, 'b', 'R', '..models') }),
      'M inside R through a junction': () => {
        const real = join(base, 'c', 'real'), alias = join(base, 'c', 'alias');
        mkdirSync(real, { recursive: true });
        symlinkSync(real, alias, 'junction');
        return { runtime: join(real, 'R'), models: join(alias, 'R', 'models') };
      },
      'R inside M (as its .sams-setup)': () => ({ models: join(base, 'd', 'models'), runtime: join(base, 'd', 'models', '.sams-setup') }),
      // Fix round (ses_ddff0fe13ffe): a junction whose target is gone cannot be resolved, so it
      // proves nothing about separation. Here M's real path would create R through it.
      'R through a junction whose target is gone': () => {
        const gone = join(base, 'f', 'gone'), link = join(base, 'f', 'link');
        mkdirSync(gone, { recursive: true });
        symlinkSync(gone, link, 'junction');
        rmdirSync(gone);
        return { runtime: join(link, 'R'), models: join(gone, 'R', 'models') };
      },
    };
    for (const [name, make] of Object.entries(cases)) {
      const { models, runtime } = make();
      const run = await install(models, runtime);
      expect(run.job, name).toBeUndefined();
      expect(run.text, name).toContain('Install refused (root_invalid)');
      expect(existsSync(runtime), `${name}: R not created`).toBe(false);
      expect(existsSync(models), `${name}: M not created`).toBe(false);
    }
    // POSITIVE CONTROL: siblings are admitted (the stub then stops the job), and setup never makes R.
    const models = join(base, 'e', 'models'), runtime = join(base, 'e', 'R');
    const run = await install(models, runtime);
    expect(run.job, run.text).toBeDefined();
    await run.job!.done;
    expect(existsSync(models)).toBe(true);
    expect(existsSync(runtime)).toBe(false);
  });

  test.skipIf(!WIN)('--runtime-root takes the Windows spelling rule', () => {
    const base = createIsolatedTestDir('sams01-setup-alias-');
    const roots = setupRoots(ctx(join(base, 'models'), `${base}\\broker.`, 'win32'));
    expect(roots.refusal?.cause).toBe('root_invalid');
    expect(roots.refusal?.action).toContain('dot or a space');
  });
});
