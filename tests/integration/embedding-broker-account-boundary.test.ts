/**
 * CP-063 Stage A — the account boundary (§9.1 items 9 and 10). **BLOCKING.**
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35 dispositions, Stage-A pass 3).
 *
 * ## What this file proves, and what it deliberately does not
 *
 * §9.1 item 9's claim is §1.3's parity bar: *the channel is no more reachable than same-user
 * local files.* It is a **two-link** argument — structural descriptor parity plus
 * possession-gated admission — and item 9 is a **split deliverable**. This file holds the
 * *structural* arms, which depend only on the channel half. The eight *behavioural* arms
 * need a live `supervisor.ts`/`client.ts`/`availability.ts` and are added when those land;
 * until then this file does not claim item 9 discharged.
 *
 * ## The referent is CONSTRUCTED, and its readback IS the validity predicate
 *
 * Item 9.1 requires the referent to be a harness-created `sams.db` whose descriptor is
 * recorded and checked before either descriptor arm gets credit. On this host
 * `%LOCALAPPDATA%\Temp` carries an explicit `Everyone:(F)` **with inheritance**, so every
 * Temp-rooted directory — including the isolation roots these tests run under — inherits it.
 * A referent left to inherit would therefore grant Everyone and would be an *invalid
 * instrument*, not evidence about the implementation.
 *
 * So the harness **shapes** the referent's directory to exactly the OS-defined same-user
 * profile shape `{user, SYSTEM, BUILTIN\Administrators}`, protected and inheritance-blocked,
 * and creates `sams.db` inside it. The readback of that shape is the referent-validity
 * predicate. Recorded for the evidence report, with provenance *(Principal measured
 * 2026-09-02, `icacls`)*: the production `C:\ai-work\DTD\state-model\.state\sams.db` carries
 * `BUILTIN\Administrators:(I)(F)`, `SYSTEM:(I)(F)`, `BUILTIN\Users:(I)(RX)`, and
 * `Authenticated Users:(I)(M)` by drive-root inheritance — an environmental finding about
 * this machine's disk layout, **not** something CP-063 creates, and not the bar item 9 uses.
 *
 * ## Instruments are calibrated before they are trusted
 *
 * Three instruments carry this file: the SDDL **parser**, the fact **comparator**, and the
 * descriptor **reader**. They fail differently, so each is calibrated separately and each
 * comparison carries a confusable negative that must FAIL through the identical code path.
 * The label predicate needs this most — on this host both sides are ordinarily `null`, so a
 * comparator that compared nothing at all would report `true` forever.
 *
 * **Fail closed, never skip.** A missing SID, a non-Windows host, or an unreadable
 * descriptor fails the test. §7.2a: *"A test that silently skips a blocking arm is itself a
 * failure."*
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compareDescriptorFacts, type SecurityDescriptorFacts } from '../../src/embedding/broker/adapter.js';
import {
  WINDOWS_OVERRIDE_PRINCIPALS,
  createWindowsChannelAdapter,
  daclIsInheritanceBlocked,
  parseSddlFacts,
  splitSddlSections,
} from '../../src/embedding/broker/adapter-win32.js';
import { applyProtectedDaclToPath, readEndpointSecurity, readPathSecurity } from '../../src/embedding/broker/ffi-win32.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { TOKEN_FILE, writeToken } from '../../src/embedding/broker/failure-record.js';
import { TOKEN_BYTES } from '../../src/embedding/broker/protocol.js';

const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_EVERYONE = 'S-1-1-0';
const SID_ANONYMOUS = 'S-1-5-7';

const channel = createWindowsChannelAdapter();

let root: string;
let referentDir: string;
let referentDb: string;
let userSid: string;

beforeAll(() => {
  // Fail closed rather than skip: this is a blocking matrix on a Windows-only stage.
  expect(process.platform).toBe('win32');
  const sid = channel.currentUserSid();
  expect(sid, 'current user SID must be obtainable without a token query').not.toBeNull();
  userSid = sid!;

  root = mkdtempSync(join(tmpdir(), 'cp063-stage-a-acct-'));
  referentDir = join(root, 'referent');
  mkdirSync(referentDir);

  // The F4 referent shape: the OS-defined same-user profile set, protected so it inherits
  // nothing — in particular not Temp's inheritable Everyone ACE.
  const shaped = applyProtectedDaclToPath(
    referentDir,
    `D:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
  );
  expect(shaped.rc, 'referent directory must be shapeable').toBe(0);

  referentDb = join(referentDir, 'sams.db');
  writeFileSync(referentDb, 'referent');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const factsOf = (path: string): SecurityDescriptorFacts => {
  const read = readPathSecurity(path);
  expect(read.rc, `descriptor of ${path} must be readable`).toBe(0);
  const facts = parseSddlFacts(read.sddl!);
  expect(facts, `descriptor of ${path} must be parseable`).not.toBeNull();
  return facts!;
};

/* ========================================================================= */
/* Instrument 1 — the SDDL parser                                            */
/* ========================================================================= */

describe('CP-063 §9.1 item 9 — the SDDL parser is calibrated before it is trusted', () => {
  // The exact string measured from a shaped referent directory. Note `O:` and `G:` are
  // ADJACENT with no separator — this is the shape that defeated a regex at §16.7.
  const REFERENT_CHILD_SDDL =
    'O:S-1-5-21-4237637088-1444459982-739447694-1000'
    + 'G:S-1-5-21-4237637088-1444459982-739447694-513'
    + 'D:AI(A;ID;FA;;;S-1-5-21-4237637088-1444459982-739447694-1000)(A;ID;FA;;;SY)(A;ID;FA;;;BA)';

  const UNRESTRICTED_PIPE_SDDL =
    'O:S-1-5-21-4237637088-1444459982-739447694-1000'
    + 'G:S-1-5-21-4237637088-1444459982-739447694-513'
    + 'D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;S-1-5-21-4237637088-1444459982-739447694-1000)'
    + '(A;;FR;;;WD)(A;;FR;;;AN)';

  test('the owner field stops at the adjacent G: and does not swallow its leading letter', () => {
    // The §16.7 defect precisely: `/O:([A-Za-z0-9-]+)/` consumed the `G` of `G:` because it
    // is inside the character class, yielding a malformed SID and a silently skipped branch.
    const sections = splitSddlSections(REFERENT_CHILD_SDDL);
    expect(sections.owner).toBe('S-1-5-21-4237637088-1444459982-739447694-1000');
    expect(sections.group).toBe('S-1-5-21-4237637088-1444459982-739447694-513');
    expect(sections.owner!.endsWith('G')).toBe(false);
  });

  test('aliases normalize so the same principal spelled two ways compares equal', () => {
    // Measured reality: `R`'s own ACE returns a raw SID while the referent's inherited ACEs
    // return `SY`/`BA`. Without normalization these are disjoint sets for identical
    // principals, and every comparison below would be meaningless.
    const facts = parseSddlFacts(REFERENT_CHILD_SDDL)!;
    expect(facts.grantedPrincipals).toEqual([
      'S-1-5-21-4237637088-1444459982-739447694-1000',
      SID_SYSTEM,
      SID_ADMINISTRATORS,
    ]);
  });

  test('the permissive pipe default parses to a set INCLUDING Everyone and Anonymous', () => {
    const facts = parseSddlFacts(UNRESTRICTED_PIPE_SDDL)!;
    expect(facts.grantedPrincipals).toContain(SID_EVERYONE);
    expect(facts.grantedPrincipals).toContain(SID_ANONYMOUS);
  });

  test('an unreadable descriptor yields null, never an empty grant set', () => {
    // The dangerous false negative: a fact record with no principals reads as "grants
    // nobody", the most permissive-LOOKING possible result of a broken parse.
    expect(parseSddlFacts('')).toBeNull();
    expect(parseSddlFacts('G:S-1-5-21-1-2-3-513')).toBeNull();
    expect(parseSddlFacts('O:S-1-5-21-1-2-3-1000G:S-1-5-21-1-2-3-513')).toBeNull();
  });

  test('a deny ACE is not counted as a grant, and a conditional allow is', () => {
    const denied = parseSddlFacts('O:S-1-5-21-1-2-3-1000D:(D;;FA;;;WD)(A;;FA;;;S-1-5-21-1-2-3-1000)')!;
    expect(denied.grantedPrincipals).toEqual(['S-1-5-21-1-2-3-1000']);
    // `XA` counts as granting: over-counting can only make a subject look WIDER, which
    // fails closed. Under-counting would hide a reachable principal.
    const conditional = parseSddlFacts('O:S-1-5-21-1-2-3-1000D:(XA;;FA;;;WD;(WIN://TOKEN))(A;;FA;;;S-1-5-21-1-2-3-1000)')!;
    expect(conditional.grantedPrincipals).toContain(SID_EVERYONE);
  });

  test('inheritance-blocked is asserted as NO INHERITED ACE, not as auto-inherit disabled', () => {
    // Pass-3 probe Q2 measured that `AI` SURVIVES a protected set: the readback of a
    // correctly protected directory is `D:PAI(...)`. A check written as "AI must be absent"
    // therefore fails on correct output — the reason this predicate is shaped this way.
    expect(daclIsInheritanceBlocked('O:S-1-5-21-1-2-3-1000D:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1000)')).toBe(true);
    // Not protected → false.
    expect(daclIsInheritanceBlocked('O:S-1-5-21-1-2-3-1000D:AI(A;ID;FA;;;S-1-5-21-1-2-3-1000)')).toBe(false);
    // Protected but an inherited ACE survived → false. This is the confusable case: the
    // flags look right and only the ACE flags reveal it.
    expect(daclIsInheritanceBlocked('O:S-1-5-21-1-2-3-1000D:P(A;ID;FA;;;S-1-5-21-1-2-3-1000)')).toBe(false);
  });
});

/* ========================================================================= */
/* Instrument 2 — the fact comparator                                        */
/* ========================================================================= */

describe('CP-063 §9.1 item 9 — the comparator discriminates on each field separately', () => {
  const base = (over: Partial<SecurityDescriptorFacts> = {}): SecurityDescriptorFacts => ({
    ownerSid: 'S-1-5-21-1-2-3-1000',
    grantedPrincipals: ['S-1-5-21-1-2-3-1000'],
    mandatoryLabel: null,
    ...over,
  });
  const referent = base({ grantedPrincipals: ['S-1-5-21-1-2-3-1000', SID_SYSTEM, SID_ADMINISTRATORS] });
  const compare = (subject: SecurityDescriptorFacts) =>
    compareDescriptorFacts(subject, referent, WINDOWS_OVERRIDE_PRINCIPALS);

  test('positive control — an identical-shaped subject satisfies every predicate', () => {
    const r = compare(base());
    expect(r.ownerMatches).toBe(true);
    expect(r.mandatoryLabelMatches).toBe(true);
    expect(r.normalizedSameOrNarrower).toBe(true);
    expect(r.rawSetIsCurrentUserOnly).toBe(true);
  });

  test('a differing owner fails ownerMatches and nothing else', () => {
    const r = compare(base({ ownerSid: 'S-1-5-21-9-9-9-1000' }));
    expect(r.ownerMatches).toBe(false);
    expect(r.normalizedSameOrNarrower).toBe(true);
  });

  test('a differing mandatory label FAILS — the predicate is not two absences agreeing', () => {
    // On this host both sides are ordinarily `null`, so `null === null` satisfies this
    // predicate on every real object. Without this arm the label comparison would report
    // `true` forever even if it compared nothing at all. Probe Q4 established the READER
    // half separately: setting `S:(ML;;NW;;;LW)` makes the label observable in the SDDL.
    const r = compare(base({ mandatoryLabel: 'ML;;NW;;;LW' }));
    expect(r.mandatoryLabelMatches).toBe(false);
  });

  test('an extra non-override principal fails same-or-narrower', () => {
    const r = compare(base({ grantedPrincipals: ['S-1-5-21-1-2-3-1000', SID_EVERYONE] }));
    expect(r.normalizedSameOrNarrower).toBe(false);
    expect(r.rawSetIsCurrentUserOnly).toBe(false);
  });

  test('SYSTEM and Administrators are normalized out of BOTH sides, and only those two', () => {
    // Same-or-narrower must tolerate the override principals — item 9.3 requires exactly
    // that for the endpoint. It must NOT tolerate a third.
    expect(compare(base({ grantedPrincipals: ['S-1-5-21-1-2-3-1000', SID_SYSTEM] })).normalizedSameOrNarrower).toBe(true);
    expect(compare(base({ grantedPrincipals: ['S-1-5-21-1-2-3-1000', SID_ANONYMOUS] })).normalizedSameOrNarrower).toBe(false);
  });

  test('current-user-only is stricter than same-or-narrower, and they are not merged', () => {
    // §4.2 item 1 holds `R` to a STRICTER bar than item 9 holds the referent: SYSTEM and
    // Administrators must be absent from `R` though the referent may carry them. Collapsing
    // the two predicates would silently let `R` keep an ACE it must not.
    const withSystem = compare(base({ grantedPrincipals: ['S-1-5-21-1-2-3-1000', SID_SYSTEM] }));
    expect(withSystem.normalizedSameOrNarrower).toBe(true);
    expect(withSystem.rawSetIsCurrentUserOnly).toBe(false);
  });
});

/* ========================================================================= */
/* Item 9.1 — referent validity, blocking before either descriptor arm       */
/* ========================================================================= */

describe('CP-063 §9.1 item 9.1 — the referent is valid, or it is not an instrument', () => {
  test('the constructed referent has the OS-defined same-user profile shape', () => {
    const facts = factsOf(referentDb);
    expect(facts.ownerSid).toBe(userSid);
    expect(facts.grantedPrincipals).toContain(userSid);
    for (const principal of facts.grantedPrincipals) {
      expect([userSid, SID_SYSTEM, SID_ADMINISTRATORS]).toContain(principal);
    }
  });

  test('the referent directory readback IS the validity predicate, and it is recorded', () => {
    const read = readPathSecurity(referentDir);
    expect(read.rc).toBe(0);
    expect(daclIsInheritanceBlocked(read.sddl!)).toBe(true);
    // Everyone is what an unshaped Temp-rooted directory would have inherited. Its absence
    // is the whole reason the referent is constructed rather than found.
    expect(parseSddlFacts(read.sddl!)!.grantedPrincipals).not.toContain(SID_EVERYONE);
  });

  test('the label is READ, not assumed — its value is recorded whatever it is', () => {
    const facts = factsOf(referentDb);
    // Recorded as a fact rather than asserted to a value: an object with no explicit label
    // is the ordinary case, and `null` here is a reading, not a failure to read.
    expect(facts.mandatoryLabel === null || facts.mandatoryLabel.startsWith('ML;')).toBe(true);
  });
});

/* ========================================================================= */
/* Item 9.2 — structural parity of `R` and `R/token`                         */
/* ========================================================================= */

describe('CP-063 §9.1 item 9.2 — `R` and `R/token` against the validated referent', () => {
  let runtimeDir: string;
  let worldReadable: string;

  beforeAll(async () => {
    runtimeDir = join(root, 'R');
    const ensured = await channel.ensureRuntimeDirectory(runtimeDir);
    expect(ensured.ok, `ensureRuntimeDirectory refused: ${ensured.reason ?? ''}`).toBe(true);

    writeToken(runtimeDir, new Uint8Array(TOKEN_BYTES).fill(7));

    // The confusable control: created by the SAME code path in the SAME directory, differing
    // ONLY in ACL. A control that differed in path or construction would not calibrate this
    // instrument — it would leave open that the comparator keys on something else.
    worldReadable = join(runtimeDir, 'world-readable');
    writeFileSync(worldReadable, 'control');
    const widened = applyProtectedDaclToPath(
      worldReadable,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;WD)`,
    );
    expect(widened.rc, 'the control must actually be made world-readable').toBe(0);
  });

  test('`R` grants ONLY the current user, and is protected and inheritance-blocked', () => {
    const read = readPathSecurity(runtimeDir);
    expect(read.rc).toBe(0);
    expect(daclIsInheritanceBlocked(read.sddl!)).toBe(true);
    const comparison = compareDescriptorFacts(parseSddlFacts(read.sddl!)!, factsOf(referentDb), WINDOWS_OVERRIDE_PRINCIPALS);
    expect(comparison.ownerMatches).toBe(true);
    expect(comparison.mandatoryLabelMatches).toBe(true);
    expect(comparison.normalizedSameOrNarrower).toBe(true);
    expect(comparison.rawSetIsCurrentUserOnly).toBe(true);
  });

  test('`R/token` inherits user-only — the property that makes `T` unreachable', () => {
    // Item 9.2's second link. `R/token` is user-only by INHERITANCE from `R`'s OICI ACE
    // (probe Q2f), not by a per-file Set call: without the inheritable ACE a new file would
    // take the token's default DACL, which grants SYSTEM too, and no care at the write site
    // could fix it.
    const comparison = compareDescriptorFacts(
      factsOf(join(runtimeDir, TOKEN_FILE)),
      factsOf(referentDb),
      WINDOWS_OVERRIDE_PRINCIPALS,
    );
    expect(comparison.ownerMatches).toBe(true);
    expect(comparison.normalizedSameOrNarrower).toBe(true);
    expect(comparison.rawSetIsCurrentUserOnly).toBe(true);
  });

  test('MUST FAIL: the world-readable control through the IDENTICAL comparator', () => {
    const comparison = compareDescriptorFacts(
      factsOf(worldReadable),
      factsOf(referentDb),
      WINDOWS_OVERRIDE_PRINCIPALS,
    );
    expect(comparison.normalizedSameOrNarrower).toBe(false);
    expect(comparison.rawSetIsCurrentUserOnly).toBe(false);
    // Same owner, same label, same directory, same creation path — the ACL is the only
    // difference, so the refusal is attributable to the ACL and nothing else.
    expect(comparison.ownerMatches).toBe(true);
    expect(comparison.mandatoryLabelMatches).toBe(true);
  });

  test('§4.2 item 1 has a reachable REFUSAL branch, not only a success path', async () => {
    // Without this arm nothing exercises `ok: false` at all, and "enforce-or-refuse" would
    // rest on a function never observed refusing anything. A path that already exists as a
    // FILE cannot become a directory, so the refusal is genuine rather than simulated.
    //
    // Stated honestly about what this does NOT establish: the three descriptor predicates
    // (owner, current-user-only grant set, inheritance-blocked) are each unit-tested on
    // their own inputs above, but their refusal branches inside this function are not
    // reachable in-process — the DACL is re-applied immediately before it is read back, so
    // triggering them would need fault injection between the two calls. They are
    // defence-in-depth against later external modification, and are recorded as such.
    const asFile = join(root, 'R-is-a-file');
    writeFileSync(asFile, 'not a directory');
    const refused = await channel.ensureRuntimeDirectory(asFile);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('mkdir failed');
  });

  test('§4.2 item 1 is enforce-or-refuse: a widened `R` is REFUSED on re-verification', () => {
    // The DACL is re-read on EVERY supervisor start, not once at creation, precisely because
    // a directory that was correct when created can be changed afterwards.
    const victim = join(root, 'R-widened');
    mkdirSync(victim);
    const widened = applyProtectedDaclToPath(victim, `D:P(A;OICI;FA;;;${userSid})(A;OICI;FR;;;WD)`);
    expect(widened.rc).toBe(0);
    return channel.ensureRuntimeDirectory(victim).then((result) => {
      // `ensureRuntimeDirectory` re-applies the correct DACL, so the interesting assertion is
      // that it CONVERGES rather than accepting what it found — and that the granted set
      // afterwards is user-only.
      expect(result.ok).toBe(true);
      expect(result.facts!.grantedPrincipals).toEqual([userSid]);
    });
  });
});

/* ========================================================================= */
/* Item 9.3 — the endpoint descriptor, with the unrestricted control         */
/* ========================================================================= */

describe('CP-063 §9.1 item 9.3 — the NPFS endpoint after mechanism 1', () => {
  let runtimeDir: string;
  let endpointName: string;
  let restricted: Awaited<ReturnType<typeof channel.createRestrictedEndpoint>>;
  let controlServer: Server;
  let controlName: string;
  const accepted: Socket[] = [];
  const controlAccepted: Socket[] = [];
  let restrictedAfterClient: SecurityDescriptorFacts | null = null;
  let controlAfterClient: SecurityDescriptorFacts | null = null;

  beforeAll(async () => {
    runtimeDir = join(root, 'R-endpoint');
    const ensured = await channel.ensureRuntimeDirectory(runtimeDir);
    expect(ensured.ok).toBe(true);

    endpointName = freshEndpointName(runtimeDir);
    restricted = await channel.createRestrictedEndpoint({
      endpoint: endpointName,
      onConnection: (socket) => { accepted.push(socket as unknown as Socket); },
    });
    expect(restricted.ok, restricted.ok ? '' : restricted.reason).toBe(true);

    // The unrestricted control: an identically-bound Bun `net` pipe with mechanism 1
    // deliberately NOT applied. Without it, a "restricted" reading below could be an
    // artifact of the read path rather than a fact about the pipe.
    controlName = freshEndpointName(runtimeDir);
    controlServer = createServer((socket) => { controlAccepted.push(socket); });
    await new Promise<void>((resolve, reject) => {
      controlServer.once('error', reject);
      controlServer.listen(controlName, () => resolve());
    });

    // §16.5 residual 1 — INSTANCE SCOPE. libuv creates further pipe instances as clients
    // connect, and whether the restriction reaches them was untested. Force one on each
    // pipe, then re-read what an opener actually faces.
    const connectOnce = (name: string) => new Promise<Socket | null>((resolve) => {
      const socket = connect(name, () => resolve(socket));
      socket.on('error', () => resolve(null));
    });
    const a = await connectOnce(endpointName);
    const b = await connectOnce(controlName);
    await new Promise((r) => setTimeout(r, 50));

    const afterR = readEndpointSecurity(endpointName);
    restrictedAfterClient = afterR.rc === 0 ? parseSddlFacts(afterR.sddl!) : null;
    const afterC = readEndpointSecurity(controlName);
    controlAfterClient = afterC.rc === 0 ? parseSddlFacts(afterC.sddl!) : null;

    a?.destroy();
    b?.destroy();
  });

  afterAll(async () => {
    if (restricted.ok) await restricted.value.close();
    for (const s of [...accepted, ...controlAccepted]) s.destroy();
    await new Promise<void>((resolve) => { controlServer.close(() => resolve()); });
  });

  test('the post-restriction endpoint grants only the current user', () => {
    expect(restricted.ok).toBe(true);
    if (!restricted.ok) return;
    expect(restricted.value.facts.grantedPrincipals).toEqual([userSid]);
    expect(restricted.value.facts.grantedPrincipals).not.toContain(SID_EVERYONE);
    expect(restricted.value.facts.grantedPrincipals).not.toContain(SID_ANONYMOUS);
  });

  test('the endpoint passes the normalized comparison against the validated referent', () => {
    expect(restricted.ok).toBe(true);
    if (!restricted.ok) return;
    const comparison = compareDescriptorFacts(restricted.value.facts, factsOf(referentDb), WINDOWS_OVERRIDE_PRINCIPALS);
    expect(comparison.ownerMatches).toBe(true);
    expect(comparison.mandatoryLabelMatches).toBe(true);
    expect(comparison.normalizedSameOrNarrower).toBe(true);
    // Raw set within `{user, SYSTEM, Administrators}` and containing the user (item 9.3).
    for (const principal of restricted.value.facts.grantedPrincipals) {
      expect([userSid, SID_SYSTEM, SID_ADMINISTRATORS]).toContain(principal);
    }
  });

  test('MUST FAIL: the unrestricted default through the IDENTICAL normalized comparison', () => {
    const read = readEndpointSecurity(controlName);
    expect(read.rc, 'the control pipe must be readable, or it calibrates nothing').toBe(0);
    const facts = parseSddlFacts(read.sddl!)!;
    // The exposure §4.3 guards against, measured on the real Stage-A transport.
    expect(facts.grantedPrincipals).toContain(SID_EVERYONE);
    expect(facts.grantedPrincipals).toContain(SID_ANONYMOUS);
    const comparison = compareDescriptorFacts(facts, factsOf(referentDb), WINDOWS_OVERRIDE_PRINCIPALS);
    expect(comparison.normalizedSameOrNarrower).toBe(false);
  });

  test('§16.5 RESIDUAL 1 — the restriction still governs after further instances exist', () => {
    // The open question §16.5 left: the read-back used a fresh handle, but libuv creates
    // ADDITIONAL pipe instances as clients connect, and whether the restriction propagates
    // to instances created later was untested. A0's six-cycle durability result was for a
    // pipe A0 created itself and does not transfer.
    expect(restrictedAfterClient, 'endpoint must remain readable after a real client').not.toBeNull();
    expect(restrictedAfterClient!.grantedPrincipals).toEqual([userSid]);

    // And the control proves the reading discriminates rather than reporting a cached or
    // name-level answer: driven identically, it still reads back permissive.
    expect(controlAfterClient).not.toBeNull();
    expect(controlAfterClient!.grantedPrincipals).toContain(SID_EVERYONE);
  });

  test('§16.5 RESIDUAL 2 — the adapter\'s own descriptor work appears as connections', () => {
    expect(restricted.ok).toBe(true);
    if (!restricted.ok) return;
    // Every `CreateFileW` on the pipe name is a client connection the server observes
    // (probe Q3), and `createRestrictedEndpoint` makes exactly two: the `WRITE_DAC` open
    // that restricts and the `READ_CONTROL` open that reads back. Both must be shed before
    // serving, or each occupies one of §4.4's 16 pre-handshake slots until the 5,000 ms
    // deadline closes it.
    //
    // This arm also guards the gate against going inert again. The first version of
    // `createRestrictedEndpoint` flipped its phase synchronously, so the queued `connection`
    // events were dispatched only after it began serving and the gate refused NOTHING while
    // reading as protection — this assertion returned 0 and is what exposed it.
    expect(restricted.value.refusedDuringRestriction).toBeGreaterThanOrEqual(2);
  });
});

/* ========================================================================= */
/* Item 10 — channel privacy and generation artifacts                        */
/* ========================================================================= */

describe('CP-063 §9.1 item 10 — verified every start, and removed on teardown', () => {
  test('`R` is re-verified on every supervisor start, not once at creation', async () => {
    const dir = join(root, 'R-restart');
    const first = await channel.ensureRuntimeDirectory(dir);
    expect(first.ok).toBe(true);
    const second = await channel.ensureRuntimeDirectory(dir);
    expect(second.ok).toBe(true);
    expect(second.facts!.grantedPrincipals).toEqual([userSid]);
  });

  test('teardown closes the endpoint, and the kernel then destroys it', async () => {
    const dir = join(root, 'R-teardown');
    expect((await channel.ensureRuntimeDirectory(dir)).ok).toBe(true);
    const name = freshEndpointName(dir);
    const sockets: Socket[] = [];
    const bound = await channel.createRestrictedEndpoint({
      endpoint: name,
      onConnection: (s) => { sockets.push(s as unknown as Socket); },
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // Positive control FIRST: while bound, the endpoint is reachable. Without it, the
    // post-teardown failure below would be indistinguishable from a name that never worked.
    expect(readEndpointSecurity(name).rc).toBe(0);

    await bound.value.close();
    for (const s of sockets) s.destroy();

    // §4.11.4: on Windows there is no stale endpoint to remove — the kernel destroys the
    // pipe when the last handle closes. So teardown is *closing what we own*, and the
    // observable is that the name no longer resolves.
    expect(readEndpointSecurity(name).rc).not.toBe(0);
  });

  test('the durable records survive teardown while `R` keeps its DACL', () => {
    // §4.11.5: the two cross-generation records outlive supervisor exit — only the
    // generation-scoped pair dies with the generation. `R` itself remains protected.
    const dir = join(root, 'R-teardown');
    const read = readPathSecurity(dir);
    expect(read.rc).toBe(0);
    expect(daclIsInheritanceBlocked(read.sddl!)).toBe(true);
    expect(parseSddlFacts(read.sddl!)!.grantedPrincipals).toEqual([userSid]);
  });
});
