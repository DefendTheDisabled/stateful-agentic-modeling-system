/**
 * CP-063 Stage A — the account boundary (§9.1 items 9 and 10). **BLOCKING.**
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35 dispositions, Stage-A pass 3).
 *
 * ## What this file proves, and what it deliberately does not
 *
 * §9.1 item 9's claim is §1.3's parity bar: *the channel is no more reachable than same-user
 * local files.* It is a **two-link** argument — structural descriptor parity plus
 * possession-gated admission — and item 9 was a **split deliverable**. The *structural* arms
 * depend only on the channel half; the eight *behavioural* arms (a)–(h) needed a live
 * `supervisor.ts`/`client.ts`/`availability.ts`, and (e) additionally needed `monitor.ts`.
 * **All of them are now present in this file.**
 *
 * **What is still NOT claimed.** Arm (e) exercises `monitor.ts`'s §4.11.3 *decision*
 * sequence — triage, the lock, the stable-snapshot re-probe, and the successor election —
 * against a real supervisor and a real squatter. Its **destructive half** (tree liveness,
 * termination, descendant-death verification) is injected here, exactly as `election.ts`
 * injects its lock and `discovery.ts` its probe, because that half is a *platform* claim and
 * belongs to §9.1 items 11/12 against the real `CustodyBackend` and real process trees. So
 * this file establishes that a healthy supervisor is not repaired and that a squatter is; it
 * does not establish that termination works. Saying otherwise would be the
 * composite-from-parts overclaim §4.2a records Revs 26/27 making.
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
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compareDescriptorFacts, type SecurityDescriptorFacts } from '../../src/embedding/broker/adapter.js';
import {
  Supervisor,
  type ConnectionCounters,
  type SupervisorDiagnostic,
  type WorkerHost,
} from '../../src/embedding/broker/supervisor.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { FrameReader, encodeRequestFrame, encodeResponseFrame, type DecodedFrame } from '../../src/embedding/broker/framing.js';
import { ENDPOINT_FILE, writeEndpoint } from '../../src/embedding/broker/failure-record.js';
import {
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  bytesToHex,
  computeProof,
  encodeEmbeddingRequest,
  encodeHandshakeClientHello,
  encodeHandshakeClientProof,
  encodeHandshakeServerProof,
  generateNonce,
  generateToken,
  parseHandshakeClientHello,
  parseHandshakeServerProof,
  parseHealthObject,
} from '../../src/embedding/broker/protocol.js';
import { enteredRepair, monitor, triage, type MonitorTreeOps, type TriageContext } from '../../src/embedding/broker/monitor.js';
import type { ProbeOutcome } from '../../src/embedding/broker/discovery.js';
import type { ElectionLock, LockHandle } from '../../src/embedding/broker/election.js';
import { refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';
import {
  WINDOWS_OVERRIDE_PRINCIPALS,
  createWindowsChannelAdapter,
  daclIsInheritanceBlocked,
  daclIsWhollyInherited,
  grantingAceFlagsFor,
  parseSddlFacts,
  splitSddlSections,
} from '../../src/embedding/broker/adapter-win32.js';
import { HANDSHAKE_DEADLINE_MS, MAX_PRE_HANDSHAKE_CONNECTIONS } from '../../src/embedding/broker/constants.js';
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

  test('wholly-inherited is the DUAL of inheritance-blocked, and requires `ID` on every ACE', () => {
    // The child predicate, calibrated on its own inputs. Getting its polarity backwards is
    // the live hazard: a reviewer reading `R`'s "no inherited ACE" rule naturally carries
    // "no `ID`" to the children, and that check FAILS ON CORRECT OUTPUT — measured, a child
    // of `D:P(A;OICI;FA;;;<user>)` reads `D:AI(A;ID;FA;;;<user>)`.
    const user = 'S-1-5-21-1-2-3-1000';
    // The measured child shape → true.
    expect(daclIsWhollyInherited(`O:${user}D:AI(A;ID;FA;;;${user})`)).toBe(true);
    // The measured SUBDIRECTORY shape, which also propagates `OICI` → true.
    expect(daclIsWhollyInherited(`O:${user}D:AI(A;OICIID;FA;;;${user})`)).toBe(true);
    // A directly-written ACE alongside the inherited one → false. This is the confusable
    // case: the grant set is identical and only the flags reveal it.
    expect(daclIsWhollyInherited(`O:${user}D:AI(A;ID;FA;;;${user})(A;;FA;;;${user})`)).toBe(false);
    // Protected → false: the child has stopped tracking `R`, so re-verifying `R` on every
    // start would no longer say anything about this object.
    expect(daclIsWhollyInherited(`O:${user}D:P(A;ID;FA;;;${user})`)).toBe(false);
    // An empty DACL grants nobody and is not "wholly inherited" — the same fail-closed rule
    // `parseSddlFacts` uses, so an unreadable object cannot look like a satisfied one.
    expect(daclIsWhollyInherited(`O:${user}D:AI`)).toBe(false);
    expect(daclIsWhollyInherited('')).toBe(false);
  });

  test('the ACE-flag reader finds the granting ACE for a principal, and only a granting one', () => {
    // `SecurityDescriptorFacts` discards ACE flags, so `OI`/`CI` retention is invisible
    // through the fact record and needs its own reader — with its own calibration.
    const user = 'S-1-5-21-1-2-3-1000';
    expect(grantingAceFlagsFor(`O:${user}D:PAI(A;OICI;FA;;;${user})`, user)).toBe('OICI');
    // No inheritance flags: the descriptor that passes every OTHER predicate and inherits to
    // nothing. Distinguishing this from the line above is the whole point of the reader.
    expect(grantingAceFlagsFor(`O:${user}D:PAI(A;;FA;;;${user})`, user)).toBe('');
    // Aliases normalize, so a principal spelled `SY` is found by its SID.
    expect(grantingAceFlagsFor(`O:${user}D:AI(A;OICIID;FA;;;SY)`, SID_SYSTEM)).toBe('OICIID');
    // A DENY ace for the principal is not a grant, and must not be reported as one.
    expect(grantingAceFlagsFor(`O:${user}D:P(D;OICI;FA;;;${user})`, user)).toBeNull();
    // Absent principal, and an unreadable descriptor.
    expect(grantingAceFlagsFor(`O:${user}D:P(A;OICI;FA;;;SY)`, user)).toBeNull();
    expect(grantingAceFlagsFor('', user)).toBeNull();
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

    // **EXACTLY those three, both directions — repaired at pass 16C.** Until this pass the
    // arm asserted only that the user was present and that no OTHER principal was, which is
    // the "no other principal is present" half of §9.1 item 9.1 and not its "the
    // granted-principal set is exactly those three principals" half. A referent that had
    // silently lost its SYSTEM or Administrators ACE would have passed — and this file's own
    // standing rule is that a setter's success is not evidence, so `applyProtectedDaclToPath`
    // returning rc 0 at construction does not establish what the readback must.
    for (const principal of facts.grantedPrincipals) {
      expect([userSid, SID_SYSTEM, SID_ADMINISTRATORS]).toContain(principal);
    }
    expect(facts.grantedPrincipals).toContain(userSid);
    expect(facts.grantedPrincipals, 'SYSTEM is part of the OS-defined profile shape').toContain(SID_SYSTEM);
    expect(facts.grantedPrincipals, 'Administrators is part of the OS-defined profile shape').toContain(SID_ADMINISTRATORS);
    expect(
      [...facts.grantedPrincipals].sort(),
      'the profile shape is exactly {user, SYSTEM, Administrators}',
    ).toEqual([userSid, SID_SYSTEM, SID_ADMINISTRATORS].sort());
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
    // First pass: neither record exists yet. The child list is supplied anyway — absence is
    // not a discrepancy, and calling with `[]` here would leave the production call shape
    // untested on the path the supervisor's first start actually takes.
    const ensured = await channel.ensureRuntimeDirectory(runtimeDir, [TOKEN_FILE, ENDPOINT_FILE]);
    expect(ensured.ok, `ensureRuntimeDirectory refused: ${ensured.reason ?? ''}`).toBe(true);

    writeToken(runtimeDir, new Uint8Array(TOKEN_BYTES).fill(7));
    writeEndpoint(runtimeDir, freshEndpointName(runtimeDir));

    // Second pass, with BOTH records present. This is the call whose child predicates are
    // not vacuous, and it is the shape every supervisor start makes after §4.11.5's issuance
    // order has written them. Without it the child checks would be dead code in this file.
    const reverified = await channel.ensureRuntimeDirectory(runtimeDir, [TOKEN_FILE, ENDPOINT_FILE]);
    expect(reverified.ok, `re-verification with records present refused: ${reverified.reason ?? ''}`).toBe(true);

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

  test('`R`\'s user ACE RETAINED `OI`/`CI` — the flags the fact record throws away', () => {
    // Every predicate in the arm above passes on `(A;;FA;;;<user>)`: right owner, right
    // principal, protected, no inherited ACE. That descriptor inherits to NOTHING, so
    // `R/token` would fall back to the token's default DACL — which grants SYSTEM — and
    // item 9's current-user-only predicate would fail for a reason no care at the write
    // site could fix. `SecurityDescriptorFacts` discards ACE flags, so this reads the SDDL.
    const read = readPathSecurity(runtimeDir);
    expect(read.rc).toBe(0);
    const flags = grantingAceFlagsFor(read.sddl!, userSid);
    expect(flags, 'a granting ACE for the current user must exist').not.toBeNull();
    expect(flags).toContain('OI');
    expect(flags).toContain('CI');
  });

  // The two children `R` protects. Both are checked on the SAME four predicates the
  // production `ensureRuntimeDirectory` now enforces, because a child that holds `T` or the
  // endpoint name is exactly as load-bearing as `R` itself.
  for (const child of [TOKEN_FILE, ENDPOINT_FILE]) {
    test(`\`R/${child}\` inherits user-only, unlabelled, wholly by inheritance`, () => {
      // `R/token` is user-only by INHERITANCE from `R`'s OICI ACE (probe Q2f), not by a
      // per-file Set call.
      const childPath = join(runtimeDir, child);
      const comparison = compareDescriptorFacts(
        factsOf(childPath),
        factsOf(referentDb),
        WINDOWS_OVERRIDE_PRINCIPALS,
      );
      expect(comparison.ownerMatches).toBe(true);
      expect(comparison.normalizedSameOrNarrower).toBe(true);
      expect(comparison.rawSetIsCurrentUserOnly).toBe(true);
      // The label, which the previous revision of this arm did not assert at all.
      expect(comparison.mandatoryLabelMatches).toBe(true);

      // **`ID` is REQUIRED here, not forbidden — this is the dual of `R`'s predicate, and
      // getting it backwards would fail on correct output.** Measured this pass and at
      // probe Q2f: a file created inside `D:P(A;OICI;FA;;;<user>)` reads back
      // `D:AI(A;ID;FA;;;<user>)`. The `ID` IS the inheritance. What `daclIsWhollyInherited`
      // rejects is an ACE `R` did not place — a non-`ID` ACE means a direct write, and a
      // protected child has stopped tracking `R` so re-verifying `R` says nothing about it.
      const read = readPathSecurity(childPath);
      expect(read.rc).toBe(0);
      expect(daclIsWhollyInherited(read.sddl!)).toBe(true);
      expect(daclIsInheritanceBlocked(read.sddl!), 'a child is NOT protected — it tracks `R`').toBe(false);
    });
  }

  test('§4.2 item 1 REFUSES a child whose descriptor was widened after creation', async () => {
    // The child predicates have a **reachable** refusal branch, unlike the four on `R`
    // itself — the directory DACL is re-applied immediately before it is read back, so
    // those can only be reached by fault injection, and this file says so below. A child is
    // different: nothing re-applies it, so widening one is a real state the next supervisor
    // start encounters, and this is the confusable negative for `daclIsWhollyInherited` and
    // the child grant-set check driven through the PRODUCTION function.
    const dir = join(root, 'R-child-widened');
    const ensured = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE]);
    expect(ensured.ok).toBe(true);
    writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(3));

    // Positive control FIRST: with the record as inherited, the identical call passes.
    // Without it, the refusal below could be about the widening or about anything else the
    // second call does differently.
    expect((await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE])).ok).toBe(true);

    const widened = applyProtectedDaclToPath(
      join(dir, TOKEN_FILE),
      `D:P(A;;FA;;;${userSid})(A;;FR;;;WD)`,
    );
    expect(widened.rc, 'the child must actually be widened, or this calibrates nothing').toBe(0);

    const refused = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE]);
    expect(refused.ok, 'a world-readable `R/token` must stop the start').toBe(false);
    expect(refused.reason).toContain(TOKEN_FILE);
  });

  test('§4.2 item 1 REFUSES a child that stopped tracking `R`, grant set unchanged', async () => {
    // The confusable negative for `daclIsWhollyInherited` specifically. The arm above widens
    // the grant set, so it would still refuse with the inheritance predicate removed — an
    // equivalent mutant. Here the child keeps the RIGHT owner, the RIGHT single-principal
    // grant set and a null label, and differs only in that its ACE was written directly and
    // its DACL is protected. Every other predicate passes; only this one can refuse.
    const dir = join(root, 'R-child-detached');
    expect((await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE])).ok).toBe(true);
    writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(4));
    expect((await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE])).ok).toBe(true);

    const detached = applyProtectedDaclToPath(join(dir, TOKEN_FILE), `D:P(A;;FA;;;${userSid})`);
    expect(detached.rc).toBe(0);
    // Establish that the OTHER predicates are satisfied, or the refusal is not attributable.
    const facts = factsOf(join(dir, TOKEN_FILE));
    expect(facts.ownerSid).toBe(userSid);
    expect(facts.grantedPrincipals).toEqual([userSid]);
    expect(facts.mandatoryLabel).toBeNull();

    const refused = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE]);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('non-inherited or protected');
  });

  test('§4.2 item 1 REFUSES a labelled CHILD, with `R` itself unlabelled', async () => {
    // The child label predicate on its own. Without this arm, removing it is an equivalent
    // mutant: `R`'s label arm exercises the parent branch and nothing exercises the child's.
    const dir = join(root, 'R-child-labelled');
    expect((await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE])).ok).toBe(true);
    writeToken(dir, new Uint8Array(TOKEN_BYTES).fill(5));
    expect((await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE])).ok).toBe(true);

    const set = Bun.spawnSync(['C:\\Windows\\System32\\icacls.exe', join(dir, TOKEN_FILE), '/setintegritylevel', 'L']);
    expect(set.exitCode, `icacls could not label the child: ${set.stderr.toString()}`).toBe(0);
    // `R` is untouched — so the refusal is attributable to the child and to nothing else.
    expect(factsOf(dir).mandatoryLabel).toBeNull();
    expect(factsOf(join(dir, TOKEN_FILE)).mandatoryLabel).toBe('ML;;NW;;;LW');

    const refused = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE]);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain(`child ${TOKEN_FILE} mandatory label`);
  });

  test('§4.2 item 1 REFUSES a mandatory label that is not the profile shape', async () => {
    // The label predicate driven on a REAL object rather than on hand-built facts. The
    // comparator arm above proves the comparison discriminates; this proves the production
    // branch fires. `icacls /setintegritylevel` is used because nothing in the broker writes
    // a SACL — and adding a label WRITER to the production FFI surface purely to test a
    // label READER would widen the very surface §4.2 depends on.
    //
    // Fail closed rather than skip: if the tool cannot run here, this arm fails and someone
    // looks, per this file's standing rule.
    const dir = join(root, 'R-labelled');

    // POSITIVE CONTROL FIRST — unlabelled, the identical call passes. Without it the refusal
    // below could be about the directory rather than about the label.
    expect((await channel.ensureRuntimeDirectory(dir, [])).ok).toBe(true);
    expect(factsOf(dir).mandatoryLabel).toBeNull();

    const set = Bun.spawnSync(['C:\\Windows\\System32\\icacls.exe', dir, '/setintegritylevel', 'L']);
    expect(set.exitCode, `icacls could not label the directory: ${set.stderr.toString()}`).toBe(0);
    // The label is READ before it is relied on — the instrument is confirmed to see it.
    expect(factsOf(dir).mandatoryLabel, 'the reader must observe the label it is about to judge').toBe('ML;;NW;;;LW');

    const refused = await channel.ensureRuntimeDirectory(dir, []);
    expect(refused.ok, 'a labelled `R` has no established parity with same-user files').toBe(false);
    expect(refused.reason).toContain('mandatory label');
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
    const refused = await channel.ensureRuntimeDirectory(asFile, []);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('mkdir failed');
  });

  test('§4.2 item 1 CORRECTS AND VERIFIES a widened `R` — the "enforce" half', () => {
    // **Retitled at pass 16.** The previous title said "REFUSED," which this body has never
    // asserted and the implementation deliberately does not do: re-applying a correct DACL
    // and then verifying it is the *enforce* half of enforce-or-refuse, and it is the right
    // behaviour for a pre-existing discrepancy. What must refuse is a postcondition that
    // application and readback cannot establish — the child arm above drives exactly that.
    //
    // The DACL is re-read on EVERY supervisor start, not once at creation, precisely because
    // a directory that was correct when created can be changed afterwards.
    const victim = join(root, 'R-widened');
    mkdirSync(victim);
    const widened = applyProtectedDaclToPath(victim, `D:P(A;OICI;FA;;;${userSid})(A;OICI;FR;;;WD)`);
    expect(widened.rc).toBe(0);
    return channel.ensureRuntimeDirectory(victim, []).then((result) => {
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
    const ensured = await channel.ensureRuntimeDirectory(runtimeDir, [TOKEN_FILE, ENDPOINT_FILE]);
    expect(ensured.ok).toBe(true);

    endpointName = freshEndpointName(runtimeDir);
    restricted = await channel.createRestrictedEndpoint({
      endpoint: endpointName,
      referentPath: runtimeDir,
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

    // **Through the predicate §9.1 item 9.3 NAMES, not only the equivalent fact.** The three
    // assertions above establish the property; item 9.3 says the two predicates are
    // `DescriptorComparison.rawSetIsCurrentUserOnly` and `.normalizedSameOrNarrower` and that
    // "neither substitutes for the other", so the endpoint subject is put through the raw one
    // by name here and the normalized one by name in the next arm. Added at pass 16C: not a
    // coverage hole (the property was asserted, and the predicate is unit-tested at :316),
    // but the row's own words name this route and now the endpoint travels it.
    const raw = compareDescriptorFacts(restricted.value.facts, factsOf(referentDb), WINDOWS_OVERRIDE_PRINCIPALS);
    expect(raw.rawSetIsCurrentUserOnly).toBe(true);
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
    // The control fails BOTH named predicates, matching the restricted endpoint being put
    // through both above — item 9.3's "must FAIL the identical route" is the whole route.
    expect(comparison.rawSetIsCurrentUserOnly).toBe(false);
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

  test('the endpoint bind ENFORCES owner and label parity, not only the grant set', async () => {
    // Until pass 16 production checked `grantedPrincipals` alone, so two of item 9's three
    // compared properties were asserted by this file and enforced by nothing. The refusal
    // branch is reachable through the referent side: an unreadable referent cannot establish
    // parity, and a comparison that cannot read one side is not a passing comparison.
    const dir = join(root, 'R-endpoint-parity');
    expect((await channel.ensureRuntimeDirectory(dir, [])).ok).toBe(true);

    // Positive control FIRST, so the refusal below is attributable to the referent and not
    // to the name, the directory, or anything else that differs between two binds.
    const good = await channel.createRestrictedEndpoint({
      endpoint: freshEndpointName(dir),
      referentPath: dir,
      onConnection: (s) => { s.destroy(); },
    });
    expect(good.ok, good.ok ? '' : good.reason).toBe(true);
    if (good.ok) await good.value.close();

    const bad = await channel.createRestrictedEndpoint({
      endpoint: freshEndpointName(dir),
      referentPath: join(dir, 'no-such-referent'),
      onConnection: (s) => { s.destroy(); },
    });
    expect(bad.ok, 'an unreadable referent must refuse the bind').toBe(false);
    expect(bad.ok === false && bad.reason).toContain('referent');
  });

  test('the endpoint bind REFUSES on a label that differs from the referent\'s', async () => {
    // The discriminating arm for the label half specifically. The arm above refuses because
    // the referent could not be READ, so it would still refuse with the parity comparison
    // removed — an equivalent mutant for `mandatoryLabelMatches`. Here the referent reads
    // fine and differs from the endpoint in exactly one compared property.
    //
    // The referent is labelled rather than the endpoint because nothing in the broker writes
    // a SACL, and an NPFS endpoint takes no label from its name — so the achievable
    // difference is on the referent side. Parity is symmetric: the comparison fails either
    // way, and what is under test is that the bind consults it at all.
    const dir = join(root, 'R-endpoint-label');
    expect((await channel.ensureRuntimeDirectory(dir, [])).ok).toBe(true);

    // POSITIVE CONTROL FIRST — unlabelled referent, identical call, must bind.
    const good = await channel.createRestrictedEndpoint({
      endpoint: freshEndpointName(dir),
      referentPath: dir,
      onConnection: (s) => { s.destroy(); },
    });
    expect(good.ok, good.ok ? '' : good.reason).toBe(true);
    if (good.ok) {
      expect(good.value.facts.mandatoryLabel, 'the endpoint itself carries no label').toBeNull();
      await good.value.close();
    }

    const set = Bun.spawnSync(['C:\\Windows\\System32\\icacls.exe', dir, '/setintegritylevel', 'L']);
    expect(set.exitCode, `icacls could not label the referent: ${set.stderr.toString()}`).toBe(0);
    expect(factsOf(dir).mandatoryLabel).toBe('ML;;NW;;;LW');

    const bad = await channel.createRestrictedEndpoint({
      endpoint: freshEndpointName(dir),
      referentPath: dir,
      onConnection: (s) => { s.destroy(); },
    });
    expect(bad.ok, 'a label difference from the referent must refuse the bind').toBe(false);
    expect(bad.ok === false && bad.reason).toContain('mandatory label');
  });
});

/* ========================================================================= */
/* Item 10 — channel privacy and generation artifacts                        */
/* ========================================================================= */

describe('CP-063 §9.1 item 10 — verified every start, and removed on teardown', () => {
  test('`R` is re-verified on every supervisor start, not once at creation', async () => {
    const dir = join(root, 'R-restart');
    const first = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE, ENDPOINT_FILE]);
    expect(first.ok).toBe(true);
    const second = await channel.ensureRuntimeDirectory(dir, [TOKEN_FILE, ENDPOINT_FILE]);
    expect(second.ok).toBe(true);
    expect(second.facts!.grantedPrincipals).toEqual([userSid]);
  });

  test('teardown closes the endpoint, and the kernel then destroys it', async () => {
    const dir = join(root, 'R-teardown');
    expect((await channel.ensureRuntimeDirectory(dir, [])).ok).toBe(true);
    const name = freshEndpointName(dir);
    const sockets: Socket[] = [];
    const bound = await channel.createRestrictedEndpoint({
      endpoint: name,
      referentPath: dir,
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

/* ========================================================================= */
/* §9.1 item 9(4) - the BEHAVIOURAL arms, every one arrival-calibrated        */
/* ========================================================================= */

/**
 * Item 9(4) requires each arm to be **arrival-calibrated**: *"the refusing side asserts it
 * received and parsed the flight before refusing."* Without that, a refusal is
 * indistinguishable from a peer that never arrived - §13.5.2's *a check that never ran is
 * not a negative result*. Two independent arrival signals are used:
 *
 *   - the supervisor's content-free `diagnostic` seam, whose `frame_observed` fires inside
 *     the frame handler **before** any phase logic runs; and
 *   - for a fake server, the bytes it actually received, parsed with the real parser.
 */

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

const GENERATION = 'a'.repeat(32);

/** A worker that is ready and deterministic. No ORT, no child process: §9.1 item 9's
 *  behavioural arms are about the **channel and its admission**, and a real model process
 *  would add a large uncontrolled dependency to a test that measures none of it. */
function stubWorker(
  over: Partial<{ state: 'starting' | 'ready' | 'draining' }> = {},
  /**
   * Records every dispatch the supervisor actually makes.
   *
   * **This exists because a mutation pass proved the alternative vacuous.** §9.1 item 9(g)
   * requires a premature frame to be closed *"without request parsing"*, and the obvious
   * assertions - no response frame came back, no connection was admitted - are all
   * satisfied by a FOURTH guard (`send()` refuses to write on a closed connection) even
   * when the request has been fully parsed, admitted to the queue and dispatched. A triple
   * mutation removing every phase protection still passed. Observing the worker is what
   * observes the property itself: a dispatch means the payload reached the model owner.
   */
  dispatched?: string[][],
): WorkerHost {
  return {
    state: () => over.state ?? 'ready',
    generation: () => GENERATION,
    executionProfile: () => PROFILE,
    runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
    // CPU stub: §4.10's replacement gate returns at its first line, so this arm keeps
    // asserting the ordinary bounded rule unchanged by the GPU posture work.
    executionProvider: () => 'cpu' as const,
    blockGpuProfile: () => { /* unreachable on a CPU stub */ },
    // This stub reports its state directly and owns no process, so there is nothing to
    // start. Resolving immediately is the honest implementation rather than a stub of one:
    // these arms exist to drive admission and the account chain with NO model process.
    ensureStarted: async () => { /* already in `over.state ?? 'ready'` */ },
    // §4.10's crash notification. Owning no process, this stub has no death to report; the
    // registration is accepted and never fires. These arms are about the account chain.
    onUnexpectedDeath: () => { /* no process, so no unexpected death */ },
    dispatch: async ({ texts }) => {
      dispatched?.push([...texts]);
      return {
        status: 'ok',
        // The generation this stub reports producing the result — the same value its own
        // `generation()` returns, so the stub cannot be internally inconsistent about which
        // model owner answered.
        generation: GENERATION,
        vectors: texts.map((_, i) => {
          const v = new Float32Array(768);
          v[0] = i + 1;
          return v;
        }),
      };
    },
    terminate: async () => ({ terminated: true, deathVerified: true }),
  };
}

interface Harness {
  dir: string;
  endpoint: string;
  token: Uint8Array;
  supervisor: Supervisor;
  events: SupervisorDiagnostic[];
  /** Phase D §7.2c — one entry per `connectionsChanged` notification, holding the counters as
   *  they stood when it fired. The seam the composition root hangs the debounced write on. */
  countNotices: ConnectionCounters[];
}

const openHarnesses: Harness[] = [];
const openSockets: Socket[] = [];
const openServers: Server[] = [];

/** Provision `R` with a fresh generation pair, exactly as the election lock holder does
 *  (§4.11.5 issuance order: token, then endpoint). */
function provision(name: string): { dir: string; endpoint: string; token: Uint8Array } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);
  return { dir, endpoint, token };
}

async function startSupervisor(
  name: string,
  opts: { worker?: WorkerHost; handshakeDeadlineMs?: number; cap?: number } = {},
): Promise<Harness> {
  const { dir, endpoint, token } = provision(name);
  const events: SupervisorDiagnostic[] = [];
  const countNotices: ConnectionCounters[] = [];
  const supervisor = new Supervisor(
    {
      runtimeDirectory: dir,
      endpoint,
      buildIdentity: 'sams-test',
      singletonScope: null,
      handshakeDeadlineMs: opts.handshakeDeadlineMs,
      maxPreHandshakeConnections: opts.cap,
    },
    {
      channel,
      worker: opts.worker ?? stubWorker(),
      nowMs: () => Date.now(),
      diagnostic: (event) => { events.push(event); },
      // Phase D §7.2c. Recording the counters AT the notification rather than reading them
      // afterwards is what makes "the record is written on close" checkable: the composition
      // root writes synchronously from this callback, so what a listener can see here is
      // exactly what would reach `R/diagnostics`.
      connectionsChanged: () => { countNotices.push(supervisor.connectionCounters()); },
    },
  );
  const started = await supervisor.start();
  expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);
  const harness: Harness = { dir, endpoint, token, supervisor, events, countNotices };
  openHarnesses.push(harness);
  return harness;
}

afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openServers) { await new Promise<void>((r) => { s.close(() => { r(); }); }); }
  for (const h of openHarnesses) await h.supervisor.stop();
});

/** A raw peer, so an arm can misbehave in exactly one way. `BrokerClient` is correct by
 *  construction and therefore cannot produce a wrong `proof_c` or a premature request. */
class RawPeer {
  private readonly reader = new FrameReader('response');
  private readonly frames: DecodedFrame[] = [];
  readonly sent: Buffer[] = [];
  readonly received: Buffer[] = [];
  closed = false;

  private constructor(readonly socket: Socket) {
    socket.on('data', (c) => {
      // A socket chunk is typed `string | Buffer` because a socket COULD be in string mode.
      // Coerce once and use the same bytes for both the capture and the reader, so the
      // §9.1 item 9(h) wire scan can never search different bytes than the parser consumed.
      const bytes = Buffer.from(c);
      this.received.push(bytes);
      this.reader.push(bytes);
      for (;;) {
        const f = this.reader.next();
        if (f === null) break;
        this.frames.push(f);
      }
    });
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => { this.closed = true; });
  }

  static connect(endpoint: string): Promise<RawPeer> {
    return new Promise((resolve, reject) => {
      const s = connect(endpoint);
      openSockets.push(s);
      s.once('connect', () => { resolve(new RawPeer(s)); });
      s.once('error', reject);
    });
  }

  send(json: string): void {
    const frame = encodeRequestFrame(json);
    this.sent.push(Buffer.from(frame));
    this.socket.write(frame);
  }

  /** Write pre-framed bytes in ONE socket write, so several frames arrive coalesced and
   *  `FrameReader.drain()` delivers them all before any can be acted on (§4.6). */
  sendRaw(bytes: Buffer): void {
    this.sent.push(Buffer.from(bytes));
    this.socket.write(bytes);
  }

  async next(timeoutMs = 1_000): Promise<DecodedFrame | null> {
    const deadline = Date.now() + timeoutMs;
    while (this.frames.length === 0 && !this.closed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    return this.frames.shift() ?? null;
  }

  async waitClosed(timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    return this.closed;
  }
}

function makeClient(dir: string, seam: AvailabilitySeam): BrokerClient {
  return new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000 },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const s = connect(endpoint);
        openSockets.push(s);
        s.once('connect', () => { resolve(s as never); });
        s.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
    },
  );
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

describe('§9.1 item 9(4)(a) - a legitimate client completes, both directions asserted', () => {
  test('the four handshake flights are captured on the wire, both directions, then vectors', async () => {
    // **Repaired at pass 16.** This arm was named for a byte-level, both-directions
    // observation and asserted a returned vector, `frame_observed >= 3` and one admission —
    // all of which hold if the flights were three, or five, or in the wrong direction. The
    // capture below tees the client's OWN socket, so the frames asserted are the bytes the
    // production client actually wrote and read, decoded by the production `FrameReader`.
    const h = await startSupervisor('arm-a');
    const seam = new AvailabilitySeam();
    const events = collect(seam);

    const outbound: string[] = [];
    const inbound: string[] = [];
    const client = new BrokerClient(
      { runtimeDirectory: h.dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000 },
      {
        connect: (endpoint) => new Promise((resolve, reject) => {
          const s = connect(endpoint);
          openSockets.push(s);
          s.once('connect', () => {
            // Client → server is request-framed; server → client is response-framed. Two
            // readers rather than one, so a frame decoded in the wrong direction cannot be
            // silently counted in the other's total.
            const outReader = new FrameReader('request');
            const inReader = new FrameReader('response');
            const drain = (r: FrameReader, into: string[]) => {
              for (;;) { const f = r.next(); if (f === null) break; into.push(f.json); }
            };
            const write = s.write.bind(s);
            (s as unknown as { write: (...a: never[]) => boolean }).write = ((...args: never[]) => {
              const chunk = args[0] as unknown;
              if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
                outReader.push(Buffer.from(chunk as never));
                drain(outReader, outbound);
              }
              return (write as (...a: never[]) => boolean)(...args);
            }) as never;
            s.on('data', (c) => { inReader.push(Buffer.from(c)); drain(inReader, inbound); });
            resolve(s as never);
          });
          s.once('error', reject);
        }),
        nowMs: () => Date.now(),
        availability: seam,
        pid: process.pid,
        startTime: '1',
      },
    );

    const vectors = await client.embed({ kind: 'document', texts: ['hello'], serviceClass: 'foreground' });

    expect(vectors).toHaveLength(1);
    expect(vectors[0], 'a legitimate client must receive a vector').not.toBeNull();
    expect(vectors[0]!.length).toBe(768);
    // §9.1 item 20: a SUCCESSFUL embedding emits NO availability event.
    expect(events).toEqual([]);

    // **Exactly** three frames each way: the two client handshake flights plus the request,
    // and the two server handshake flights plus the response. `toHaveLength` rather than a
    // lower bound — an extra flight in either direction is a protocol change and must fail.
    expect(outbound, `client wrote: ${outbound.join(' | ')}`).toHaveLength(3);
    expect(inbound, `client read: ${inbound.join(' | ')}`).toHaveLength(3);

    // Flight 1 (client → server) and flight 3 (client → server), parsed by the real parsers.
    expect(parseHandshakeClientHello(outbound[0]!).ok, 'flight 1 must parse as client hello').toBe(true);
    expect(JSON.parse(outbound[1]!)).toMatchObject({ proof_c: expect.any(String) });
    expect(JSON.parse(outbound[2]!)).toMatchObject({ requestId: expect.any(String), texts: ['hello'] });

    // Flight 2 (server → client) and flight 4 (server → client).
    expect(parseHandshakeServerProof(inbound[0]!).ok, 'flight 2 must parse as server proof').toBe(true);
    expect(parseHealthObject(inbound[1]!).ok, 'flight 4 must parse as the health object').toBe(true);
    expect(JSON.parse(inbound[2]!)).toMatchObject({ status: 'ok' });

    // Ordering, stated as an assertion rather than left to the reader: no proof before the
    // server has proved, and no text before admission.
    expect(JSON.parse(outbound[0]!)).not.toHaveProperty('proof_c');
    expect(outbound[0]).not.toContain('hello');
    expect(outbound[1]).not.toContain('hello');

    // Arrival calibration, supervisor side: it observed and parsed both client flights and
    // performed exactly one admitted-state transition.
    expect(h.events.filter((e) => e === 'frame_observed').length).toBeGreaterThanOrEqual(3);
    expect(h.events.filter((e) => e === 'connection_admitted')).toHaveLength(1);
    expect(h.events).not.toContain('handshake_failed');

    await client.close();
  });
});

describe('§9.1 item 9(4)(b) - a wrong token is refused BY THE SERVER, after arrival', () => {
  test('flight 3 with a wrong proof_c reaches the live verifier and is then refused', async () => {
    const h = await startSupervisor('arm-b');
    const peer = await RawPeer.connect(h.endpoint);

    const nonceC = generateNonce();
    peer.send(encodeHandshakeClientHello(nonceC));

    const flight2 = await peer.next();
    expect(flight2, 'the server must prove first').not.toBeNull();
    const proof = JSON.parse(flight2!.json) as { nonce_s: string; proof_s: string };

    // The server's own proof verifies under the REAL token - so this arm is refused for the
    // wrong `proof_c`, not because the peer failed to reach a working verifier.
    expect(proof.proof_s).toBe(computeProof(h.token, PROOF_DOMAIN_SERVER, nonceC, proof.nonce_s));

    const wrongToken = generateToken();
    const framesBefore = h.events.filter((e) => e === 'frame_observed').length;
    peer.send(encodeHandshakeClientProof(
      computeProof(wrongToken, PROOF_DOMAIN_CLIENT, nonceC, proof.nonce_s),
      process.pid,
      '1',
    ));

    expect(await peer.waitClosed()).toBe(true);
    // ARRIVAL: the supervisor observed flight 3 before refusing it.
    expect(h.events.filter((e) => e === 'frame_observed').length).toBeGreaterThan(framesBefore);
    expect(h.events).toContain('handshake_failed');
    expect(h.events).not.toContain('connection_admitted');
    // §4.4: the peer sees ONE generic close and no distinguishing reason code.
    expect(peer.received.length).toBe(1);
  });

  test('POSITIVE CONTROL - the same peer with the RIGHT token is admitted', async () => {
    const h = await startSupervisor('arm-b-control');
    const peer = await RawPeer.connect(h.endpoint);

    const nonceC = generateNonce();
    peer.send(encodeHandshakeClientHello(nonceC));
    const flight2 = await peer.next();
    const proof = JSON.parse(flight2!.json) as { nonce_s: string; proof_s: string };

    peer.send(encodeHandshakeClientProof(
      computeProof(h.token, PROOF_DOMAIN_CLIENT, nonceC, proof.nonce_s),
      process.pid,
      '1',
    ));

    const health = await peer.next();
    expect(health, 'a correct proof must be admitted').not.toBeNull();
    expect(JSON.parse(health!.json)).toMatchObject({ state: 'ready', protocolVersion: PROTOCOL_VERSION });
    expect(h.events).toContain('connection_admitted');
  });
});

describe('§9.1 item 9(4)(c) - absent/truncated/malformed token records reach BOTH fail-closed paths', () => {
  test('SUPERVISOR refuses to publish an endpoint when R/token is absent', async () => {
    const { dir, endpoint } = provision('arm-c-absent');
    unlinkSync(join(dir, TOKEN_FILE));

    const events: SupervisorDiagnostic[] = [];
    const supervisor = new Supervisor(
      { runtimeDirectory: dir, endpoint, buildIdentity: 'sams-test', singletonScope: null },
      { channel, worker: stubWorker(), nowMs: () => Date.now(), diagnostic: (e) => { events.push(e); } },
    );
    const started = await supervisor.start();

    expect(started.ok).toBe(false);
    expect(started.ok === false && started.reason).toBe('token_record_unusable');
    expect(events).toContain('endpoint_refused');
    // The decisive assertion: NO endpoint was published, so nothing is reachable at all.
    expect(events).not.toContain('endpoint_published');
  });

  test('SUPERVISOR refuses on a truncated record, and on a malformed one', async () => {
    for (const [name, bytes] of [['arm-c-trunc', ''], ['arm-c-malformed', '{"schema":']] as const) {
      const { dir, endpoint } = provision(name);
      writeFileSync(join(dir, TOKEN_FILE), bytes);
      const supervisor = new Supervisor(
        { runtimeDirectory: dir, endpoint, buildIdentity: 'sams-test', singletonScope: null },
        { channel, worker: stubWorker(), nowMs: () => Date.now() },
      );
      const started = await supervisor.start();
      expect(started.ok, `${name} must fail closed`).toBe(false);
      expect(started.ok === false && started.reason).toBe('token_record_unusable');
    }
  });

  // **Repaired at pass 16.** The client half drove only the ABSENT case, so this describe's
  // "all three through both paths" was false as a coverage claim: truncated and malformed
  // records take a different branch in `readToken` (a parse refusal rather than a missing
  // file) and nothing established that the client fails closed on them.
  for (const [label, mutate] of [
    ['absent', (dir: string) => { unlinkSync(join(dir, TOKEN_FILE)); }],
    ['truncated', (dir: string) => { writeFileSync(join(dir, TOKEN_FILE), ''); }],
    ['malformed', (dir: string) => { writeFileSync(join(dir, TOKEN_FILE), '{"schema":'); }],
  ] as const) {
    test(`CLIENT returns null and emits EXACTLY ONE typed availability event — ${label}`, async () => {
      const { dir } = provision(`arm-c-client-${label}`);
      mutate(dir);

      const seam = new AvailabilitySeam();
      const events = collect(seam);
      const client = makeClient(dir, seam);

      const vectors = await client.embed({ kind: 'document', texts: ['x'], serviceClass: 'foreground' });

      expect(vectors).toEqual([null]);
      expect(events, 'exactly one typed event per non-ok outcome').toHaveLength(1);
      await client.close();
    });
  }

  test('POSITIVE CONTROL — the same client path with an INTACT record returns a vector', async () => {
    // Without this the three arms above are satisfied by a client that returns null for any
    // reason at all, including a harness that never reaches the token read.
    const h = await startSupervisor('arm-c-control');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(h.dir, seam);
    const vectors = await client.embed({ kind: 'document', texts: ['x'], serviceClass: 'foreground' });
    expect(vectors[0]).not.toBeNull();
    expect(events).toEqual([]);
    await client.close();
  });
});

describe('§9.1 item 9(4)(d) - a fake squatting server gets nonce_c and nothing else', () => {
  test('the squatter asserts it RECEIVED nonce_c; the client sends no proof_c and no text', async () => {
    const { dir, token } = provision('arm-d');
    void token;

    const endpoint = freshEndpointName(dir);
    writeEndpoint(dir, endpoint);

    const squatterFrames: string[] = [];
    const squatter = createServer((socket) => {
      const reader = new FrameReader('request');
      socket.on('data', (c) => {
        reader.push(Buffer.from(c));
        for (;;) {
          const f = reader.next();
          if (f === null) break;
          squatterFrames.push(f.json);
          // Answer with a structurally valid but cryptographically WRONG proof.
          socket.write(encodeResponseFrame(encodeHandshakeServerProof(generateNonce(), 'f'.repeat(64))));
        }
      });
    });
    openServers.push(squatter);
    await new Promise<void>((r) => { squatter.listen(endpoint, () => { r(); }); });

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(dir, seam);

    const vectors = await client.embed({ kind: 'document', texts: ['secret'], serviceClass: 'foreground' });

    expect(vectors).toEqual([null]);
    // ARRIVAL: the squatter really did receive and parse flight 1.
    expect(squatterFrames.length).toBeGreaterThanOrEqual(1);
    const hello = parseHandshakeClientHello(squatterFrames[0]!);
    expect(hello.ok, 'flight 1 must parse at the squatter').toBe(true);

    // The load-bearing negatives: NO client proof and NO text ever reached the squatter.
    const all = squatterFrames.join('\n');
    expect(all).not.toContain('proof_c');
    expect(all).not.toContain('secret');
    expect(events.length).toBeGreaterThanOrEqual(1);
    await client.close();
  });
});

describe('§9.1 item 9(4)(f) - the 5,000 ms deadline and the 16-connection cap, at their boundaries', () => {
  test('a peer that never completes is closed generically at the deadline', async () => {
    const h = await startSupervisor('arm-f-deadline', { handshakeDeadlineMs: 200 });
    const peer = await RawPeer.connect(h.endpoint);
    peer.send(encodeHandshakeClientHello(generateNonce()));
    expect(await peer.next(), 'the server proves first, then waits').not.toBeNull();

    expect(await peer.waitClosed(3_000)).toBe(true);
    expect(h.events).toContain('handshake_deadline_closed');
    expect(h.events).not.toContain('connection_admitted');
  });

  test('POSITIVE CONTROL - a peer completing inside the deadline is admitted', async () => {
    const h = await startSupervisor('arm-f-inside', { handshakeDeadlineMs: 2_000 });
    const peer = await RawPeer.connect(h.endpoint);
    const nonceC = generateNonce();
    peer.send(encodeHandshakeClientHello(nonceC));
    const f2 = JSON.parse((await peer.next())!.json) as { nonce_s: string };
    peer.send(encodeHandshakeClientProof(
      computeProof(h.token, PROOF_DOMAIN_CLIENT, nonceC, f2.nonce_s), process.pid, '1',
    ));
    expect(await peer.next()).not.toBeNull();
    expect(h.events).toContain('connection_admitted');
  });

  test('the cap admits N pre-handshake connections and refuses the next, with no slot', async () => {
    const cap = 4;
    const h = await startSupervisor('arm-f-cap', { handshakeDeadlineMs: 10_000, cap });

    const peers: RawPeer[] = [];
    for (let i = 0; i < cap; i += 1) peers.push(await RawPeer.connect(h.endpoint));
    // Let the server register every one of them before testing the boundary.
    await new Promise((r) => setTimeout(r, 120));
    expect(h.supervisor.pendingConnectionCount()).toBe(cap);

    const overflow = await RawPeer.connect(h.endpoint);
    expect(await overflow.waitClosed(2_000)).toBe(true);
    expect(h.events).toContain('pre_handshake_cap_refused');
    // No request slot was allocated: the pending population is unchanged.
    expect(h.supervisor.pendingConnectionCount()).toBe(cap);
  });

  /* ----------------------------------------------------------------------- */
  /* The PINNED values, at their exact boundaries (repaired at pass 16)       */
  /* ----------------------------------------------------------------------- */

  // The three arms above drive 200 ms / 2,000 ms / cap 4. They establish that the deadline
  // and the cap are *configurable and enforced*; they say nothing about the values production
  // actually runs, which is what this describe was named for. The literal pins come first,
  // so a constant edited to a different number fails here rather than silently moving every
  // arm that derives its inputs from it.
  test('the pinned values are the ones §4.4 names', () => {
    expect(HANDSHAKE_DEADLINE_MS).toBe(5_000);
    expect(MAX_PRE_HANDSHAKE_CONNECTIONS).toBe(16);
  });

  test('at the PINNED 5,000 ms deadline: still open before it, closed after', async () => {
    // No `handshakeDeadlineMs` override, so this is the production constant.
    const h = await startSupervisor('arm-f-pinned-deadline');
    const peer = await RawPeer.connect(h.endpoint);
    peer.send(encodeHandshakeClientHello(generateNonce()));
    expect(await peer.next(), 'the server proves first, then waits').not.toBeNull();

    // BEFORE the boundary — the load-bearing half. Without it, "closed at 5,000 ms" is
    // satisfied by a peer closed at 50 ms for an unrelated reason.
    await new Promise((r) => setTimeout(r, 4_000));
    expect(peer.closed, 'a peer must survive up to the deadline, not merely be closed by it').toBe(false);
    expect(h.events).not.toContain('handshake_deadline_closed');

    // AFTER it.
    expect(await peer.waitClosed(4_000)).toBe(true);
    expect(h.events).toContain('handshake_deadline_closed');
    expect(h.events).not.toContain('connection_admitted');
  }, 20_000);

  test('at the PINNED 16-connection cap, and the descriptor opens are the SAME population', async () => {
    // Default cap; deadline lengthened so the boundary under test is the cap and not the
    // clock. `pendingConnectionCount()` starts at 0 even though the adapter made two of its
    // own opens — those were refused during the restricting phase and never entered the
    // pending population, which is the honest statement of where they land at start.
    const h = await startSupervisor('arm-f-pinned-cap', { handshakeDeadlineMs: 30_000 });
    expect(h.supervisor.pendingConnectionCount()).toBe(0);

    const peers: RawPeer[] = [];
    for (let i = 0; i < MAX_PRE_HANDSHAKE_CONNECTIONS; i += 1) peers.push(await RawPeer.connect(h.endpoint));
    await new Promise((r) => setTimeout(r, 250));
    expect(h.supervisor.pendingConnectionCount()).toBe(MAX_PRE_HANDSHAKE_CONNECTIONS);
    // Exactly AT the cap, nothing has been refused yet — the boundary is inclusive.
    expect(h.events).not.toContain('pre_handshake_cap_refused');

    const overflow = await RawPeer.connect(h.endpoint);
    expect(await overflow.waitClosed(3_000)).toBe(true);
    expect(h.events).toContain('pre_handshake_cap_refused');
    expect(h.supervisor.pendingConnectionCount()).toBe(MAX_PRE_HANDSHAKE_CONNECTIONS);

    // **The descriptor-operation connections are in this same population.** Every read of a
    // live endpoint's descriptor is a `CreateFileW` on the pipe name, which the serving
    // server sees as an ordinary connection (§16.5 residual 2, probe Q3) — so at the cap it
    // meets the same refusal. Counting the refusals across the read is what shows the two
    // populations are one; the read's own return value is not the observable, because NPFS
    // completes the open before the server decides anything about it.
    const before = h.events.filter((e) => e === 'pre_handshake_cap_refused').length;
    readEndpointSecurity(h.endpoint);
    await new Promise((r) => setTimeout(r, 250));
    expect(
      h.events.filter((e) => e === 'pre_handshake_cap_refused').length,
      'a descriptor read at the cap must be refused like any other connection',
    ).toBeGreaterThan(before);
  }, 30_000);
});

/* ------------------------------------------------------------------------- */
/* Phase D §7.2c — the connection counters, over a real channel               */
/* ------------------------------------------------------------------------- */

/**
 * Drive one peer all the way through §4.4's four flights and leave it admitted.
 *
 * **`pid` is a parameter, and it has to be.** §5 registers one connection per plugin process
 * on the self-reported `{pid,startTime}`, so two peers claiming this process's pid would meet
 * the honest-duplicate refusal and the second would never be admitted — an arm asserting
 * "two live connections" would then be asserting the opposite of what it measured.
 */
async function admitPeer(h: Harness, pid: number): Promise<RawPeer> {
  const peer = await RawPeer.connect(h.endpoint);
  const nonceC = generateNonce();
  peer.send(encodeHandshakeClientHello(nonceC));
  const f2 = JSON.parse((await peer.next())!.json) as { nonce_s: string };
  peer.send(encodeHandshakeClientProof(
    computeProof(h.token, PROOF_DOMAIN_CLIENT, nonceC, f2.nonce_s), pid, '1',
  ));
  expect(await peer.next(), 'flight 4 must arrive — the peer is admitted').not.toBeNull();
  return peer;
}

const settleIo = (ms = 150): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

describe('CP-063 Phase D §7.2c — live connection counts, over a real channel', () => {
  test('two peers admitted: live 2, peak 2, cumulative 2 — then one closes and only LIVE falls', async () => {
    // The arm the mid-window patch exists for. Field reading 1 found `R/diagnostics` unchanged
    // across a served probe connection, so observable 7 — live concurrency, the
    // `BACKGROUND_CLIENT_WAIT_MS` re-adjudication's data source — had no instrument at all.
    const h = await startSupervisor('phase-d-counts', { handshakeDeadlineMs: 20_000 });

    // The zero point, so every number below is a CHANGE rather than a coincidence.
    expect(h.supervisor.connectionCounters()).toEqual({
      connectionsAdmitted: 0, connectionsLive: 0, preHandshakeLive: 0,
      peakLive: 0, capRefusals: 0, busyFramesDelivered: 0, handshakeTimeouts: 0,
      // Mid-window patch 2's eighth counter. Zero here for the same reason as the rest: no peer
      // has connected, so no frame has arrived.
      framesObserved: 0,
    });

    const a = await admitPeer(h, 90_001);
    const b = await admitPeer(h, 90_002);

    const both = h.supervisor.connectionCounters();
    expect(both.connectionsLive, 'two peers are admitted at once').toBe(2);
    expect(both.peakLive).toBe(2);
    expect(both.connectionsAdmitted).toBe(2);
    expect(both.preHandshakeLive, 'both completed the handshake').toBe(0);

    a.socket.destroy();
    expect(await a.waitClosed(3_000)).toBe(true);
    await settleIo();

    const afterClose = h.supervisor.connectionCounters();
    // **The three counters answer three different questions, and this is where that is
    // established.** A single "connections" number could satisfy any one of these assertions;
    // only their divergence at this moment shows they are distinct facts.
    expect(afterClose.connectionsLive, 'live falls with the close').toBe(1);
    expect(afterClose.peakLive, 'the high-water mark is what survives the gap between writes').toBe(2);
    expect(afterClose.connectionsAdmitted, 'cumulative admissions never fall').toBe(2);

    b.socket.destroy();
    await settleIo();
    expect(h.supervisor.connectionCounters().connectionsLive).toBe(0);
    expect(h.supervisor.connectionCounters().peakLive, 'peak still reports the busiest moment').toBe(2);
  }, 30_000);

  test('the CHANGE notification fires on accept, on admission and on close', async () => {
    // The seam the composition root hangs the debounced write on. If it did not fire on close,
    // the record would report a busy supervisor forever after its last client left — which is
    // reading 1's defect wearing the opposite sign.
    const h = await startSupervisor('phase-d-notify', { handshakeDeadlineMs: 20_000 });
    const atStart = h.countNotices.length;

    const peer = await admitPeer(h, 90_010);
    const afterAdmit = h.countNotices.length;
    // At least two: the accept (pre-handshake population changed) and the admission.
    expect(afterAdmit - atStart).toBeGreaterThanOrEqual(2);
    expect(h.countNotices.at(-1)?.connectionsLive).toBe(1);
    // The notification carries a peak that ALREADY includes the change it announces — a
    // listener writing synchronously from here must not publish a stale high-water mark.
    expect(h.countNotices.at(-1)?.peakLive).toBe(1);

    peer.socket.destroy();
    expect(await peer.waitClosed(3_000)).toBe(true);
    await settleIo();

    expect(h.countNotices.length, 'a close must notify').toBeGreaterThan(afterAdmit);
    expect(h.countNotices.at(-1)?.connectionsLive).toBe(0);
  }, 30_000);

  test('a cap refusal increments capRefusals, and a DELIVERED busy frame increments its own counter', async () => {
    // `capRefusals` and `busyFramesDelivered` are deliberately two counters rather than two
    // names for one event: their difference is the population that reached no peer, which is
    // the population that can misclassify this live supervisor as `endpoint_unreachable` and
    // draw a DD-10 repair onto it. Equality here is a RESULT — the current construction
    // delivered 1,825 of 1,825 on the real path (§b7) — not a tautology.
    const cap = 2;
    const h = await startSupervisor('phase-d-cap', { handshakeDeadlineMs: 20_000, cap });

    const held: RawPeer[] = [];
    for (let i = 0; i < cap; i += 1) held.push(await RawPeer.connect(h.endpoint));
    await settleIo();
    expect(h.supervisor.connectionCounters().preHandshakeLive).toBe(cap);
    expect(h.supervisor.connectionCounters().capRefusals, 'at the cap, nothing is refused yet').toBe(0);

    const overflow = await RawPeer.connect(h.endpoint);
    expect(await overflow.waitClosed(3_000)).toBe(true);
    await settleIo();

    const counters = h.supervisor.connectionCounters();
    expect(counters.capRefusals).toBe(1);
    expect(counters.busyFramesDelivered, 'the typed busy frame reached this peer').toBe(1);
    // The refusal allocated no slot — §4.4's "without allocating a request slot", now also
    // visible in the counters rather than only in `pendingConnectionCount`.
    expect(counters.preHandshakeLive).toBe(cap);
    expect(counters.connectionsAdmitted).toBe(0);
  }, 30_000);

  test('a peer that never completes the handshake is counted as a handshake timeout, not a connect timeout', async () => {
    // The supervisor's honest analogue of a connect timeout. A client that times out
    // *connecting* never reaches this process, so a `connectTimeouts` field here could only
    // ever be zero — an assertion that cannot fail. What it genuinely observes is a peer that
    // connected and did not finish, which is this.
    const h = await startSupervisor('phase-d-deadline-count', { handshakeDeadlineMs: 200 });
    expect(h.supervisor.connectionCounters().handshakeTimeouts).toBe(0);

    const peer = await RawPeer.connect(h.endpoint);
    peer.send(encodeHandshakeClientHello(generateNonce()));
    expect(await peer.next(), 'the server proves first, then waits').not.toBeNull();
    expect(await peer.waitClosed(3_000)).toBe(true);
    await settleIo();

    const counters = h.supervisor.connectionCounters();
    expect(counters.handshakeTimeouts).toBe(1);
    expect(counters.connectionsAdmitted, 'a timed-out peer was never admitted').toBe(0);
    expect(counters.connectionsLive).toBe(0);
    expect(counters.preHandshakeLive, 'and it left the pending population').toBe(0);

    // CONTROL: the counter tracks the DEADLINE, not any close. A peer that completes and then
    // disconnects must not be counted as a timeout.
    const good = await startSupervisor('phase-d-deadline-control', { handshakeDeadlineMs: 20_000 });
    const ok = await admitPeer(good, 90_020);
    ok.socket.destroy();
    await settleIo();
    expect(good.supervisor.connectionCounters().handshakeTimeouts).toBe(0);
    expect(good.supervisor.connectionCounters().connectionsAdmitted).toBe(1);
  }, 30_000);
});

describe('§9.1 item 9(4)(g) - an embedding-like frame before proof is closed without request parsing', () => {
  test('the request frame ARRIVES, is observed, and is refused as a handshake flight', async () => {
    const dispatched: string[][] = [];
    const h = await startSupervisor('arm-g', { worker: stubWorker({}, dispatched) });
    const peer = await RawPeer.connect(h.endpoint);

    const before = h.events.filter((e) => e === 'frame_observed').length;
    peer.send(encodeEmbeddingRequest({
      protocolVersion: PROTOCOL_VERSION,
      requestId: 'premature-1',
      executionProfile: PROFILE,
      kind: 'document',
      serviceClass: 'foreground',
      remainingBudgetMs: 2_000,
      texts: ['premature payload'],
    }));

    expect(await peer.waitClosed()).toBe(true);
    // ARRIVAL: the frame was observed by the live handler before the refusal.
    expect(h.events.filter((e) => e === 'frame_observed').length).toBeGreaterThan(before);
    expect(h.events).toContain('handshake_failed');
    // NOT parsed as a request. The decisive assertion is the WORKER: a dispatch would mean
    // the payload reached the model owner. The response-frame and admission checks below
    // are corroborating only - a mutation pass showed they pass even when the request IS
    // parsed, because `send()` refuses to write on a closed connection.
    expect(dispatched, 'no text may reach the worker before proof').toHaveLength(0);
    expect(peer.received).toHaveLength(0);
    expect(h.events).not.toContain('connection_admitted');
  });

  test('CONTROL - an ordinary nonce_c reaches the SAME live parser and continues', async () => {
    const h = await startSupervisor('arm-g-control');
    const peer = await RawPeer.connect(h.endpoint);
    peer.send(encodeHandshakeClientHello(generateNonce()));
    const f2 = await peer.next();
    expect(f2, 'the control must reach the same parser and get flight 2').not.toBeNull();
    expect(JSON.parse(f2!.json)).toHaveProperty('proof_s');
  });

  /**
   * COALESCED frames - the hazard the phase gate actually exists for, and the case the
   * single-frame arms above do NOT reach.
   *
   * §4.6 permits a peer to put several frames in one write, and `FrameReader.drain()`
   * delivers all of them synchronously before any of them can be acted on. So a peer can
   * try to have a request parsed by burying it behind a flight that closes the connection.
   * A mutation pass found that no arm here exercised that path at all: the guard was
   * asserted in prose and tested by nothing.
   */
  test('a request coalesced BEHIND a closing flight is never parsed', async () => {
    const dispatched: string[][] = [];
    const h = await startSupervisor('arm-g-coalesced', { worker: stubWorker({}, dispatched) });
    const peer = await RawPeer.connect(h.endpoint);

    const before = h.events.filter((e) => e === 'frame_observed').length;
    // ONE write: garbage (which closes the connection) followed by a well-formed request.
    peer.sendRaw(Buffer.concat([
      encodeRequestFrame('{"not_a_hello":1}'),
      encodeRequestFrame(encodeEmbeddingRequest({
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'coalesced-1',
        executionProfile: PROFILE,
        kind: 'document',
        serviceClass: 'foreground',
        remainingBudgetMs: 2_000,
        texts: ['payload behind a closing flight'],
      })),
    ]));

    expect(await peer.waitClosed()).toBe(true);
    // ARRIVAL: the first frame was observed by the live handler.
    expect(h.events.filter((e) => e === 'frame_observed').length).toBeGreaterThan(before);
    expect(h.events).toContain('handshake_failed');
    // THE decisive negative: the buried request never reached the worker. Asserting only on
    // the response frame would be vacuous - `send()` suppresses writes on a closed
    // connection, so a fully parsed and dispatched request still produces no reply.
    expect(dispatched, 'a request buried behind a closing flight must never dispatch').toHaveLength(0);
    expect(peer.received).toHaveLength(0);
    expect(h.events).not.toContain('connection_admitted');
  });

  test('a request coalesced behind a VALID hello is parsed as flight 3, never as a request', async () => {
    const dispatched: string[][] = [];
    const h = await startSupervisor('arm-g-coalesced-valid', { worker: stubWorker({}, dispatched) });
    const peer = await RawPeer.connect(h.endpoint);

    peer.sendRaw(Buffer.concat([
      encodeRequestFrame(encodeHandshakeClientHello(generateNonce())),
      encodeRequestFrame(encodeEmbeddingRequest({
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'coalesced-2',
        executionProfile: PROFILE,
        kind: 'document',
        serviceClass: 'foreground',
        remainingBudgetMs: 2_000,
        texts: ['payload behind a valid hello'],
      })),
    ]));

    expect(await peer.waitClosed()).toBe(true);
    // The hello was answered - so the request really did arrive at a LIVE, working verifier.
    expect(peer.received.length).toBeGreaterThanOrEqual(1);
    // But it was interpreted as flight 3, failed, and closed - so no text ever reached the
    // worker, which is the property item 9(g) actually names.
    expect(dispatched, 'a request coalesced behind a hello must never dispatch').toHaveLength(0);
    expect(h.events).toContain('handshake_failed');
    expect(h.events).not.toContain('connection_admitted');
  });
});

describe('§9.1 item 9(4)(h) - T never crosses the wire, in any searched encoding', () => {
  test('T is absent from both directions, and the SAME scanner finds a deliberate leak', async () => {
    const h = await startSupervisor('arm-h');
    const peer = await RawPeer.connect(h.endpoint);

    const nonceC = generateNonce();
    peer.send(encodeHandshakeClientHello(nonceC));
    const f2 = JSON.parse((await peer.next())!.json) as { nonce_s: string };
    peer.send(encodeHandshakeClientProof(
      computeProof(h.token, PROOF_DOMAIN_CLIENT, nonceC, f2.nonce_s), process.pid, '1',
    ));
    await peer.next();

    const t = Buffer.from(h.token);
    const encodings: Array<{ name: string; needle: Buffer }> = [
      { name: 'raw', needle: t },
      { name: 'hex-lower', needle: Buffer.from(bytesToHex(h.token), 'ascii') },
      { name: 'hex-upper', needle: Buffer.from(bytesToHex(h.token).toUpperCase(), 'ascii') },
      { name: 'base64', needle: Buffer.from(t.toString('base64'), 'ascii') },
      { name: 'base64url', needle: Buffer.from(t.toString('base64url'), 'ascii') },
    ];

    const wire = Buffer.concat([...peer.sent, ...peer.received]);
    const scan = (haystack: Buffer, needle: Buffer): boolean => haystack.includes(needle);

    for (const { name, needle } of encodings) {
      expect(scan(wire, needle), `T must not appear on the wire as ${name}`).toBe(false);
      // CALIBRATION: the identical scanner must FIND a deliberate emission, or its silence
      // above proves nothing about the wire and only that the scanner is broken.
      const leaked = Buffer.concat([wire, needle]);
      expect(scan(leaked, needle), `the scanner must detect a deliberate ${name} leak`).toBe(true);
    }

    // The wire was not trivially empty - the scan had something to search.
    expect(wire.length).toBeGreaterThan(100);
  });
});

/* ------------------------------------------------------------------------- */
/* §9.1 item 9(4)(e) — rotation is not repair; a squatter still is            */
/* ------------------------------------------------------------------------- */

/**
 * §4.11.3's *"one health-only proof probe"*.
 *
 * Built on `RawPeer` rather than reusing `BrokerClient`'s prover, deliberately: this probe is
 * the instrument that decides whether a live supervisor gets terminated, so it must be able
 * to fail independently of a client-side bug. Sharing the prover would have the arm compare
 * the client with itself.
 */
async function healthProbe(endpoint: string, token: Uint8Array): Promise<ProbeOutcome> {
  let peer: RawPeer;
  try {
    peer = await RawPeer.connect(endpoint);
  } catch (error) {
    return { status: 'unreachable', detail: String(error) };
  }

  const text = (f: DecodedFrame): string => new TextDecoder().decode(f.jsonBytes);

  const nonceC = generateNonce();
  peer.send(encodeHandshakeClientHello(nonceC));

  const f2 = await peer.next(2_000);
  if (f2 === null) return { status: 'proof_failed', detail: 'no server proof' };
  const proof = parseHandshakeServerProof(text(f2));
  if (!proof.ok) return { status: 'proof_failed', detail: 'malformed server proof' };
  if (proof.value.proof_s !== computeProof(token, PROOF_DOMAIN_SERVER, nonceC, proof.value.nonce_s)) {
    return { status: 'proof_failed', detail: 'proof_s mismatch' };
  }

  peer.send(encodeHandshakeClientProof(
    computeProof(token, PROOF_DOMAIN_CLIENT, nonceC, proof.value.nonce_s),
    process.pid,
    'probe',
  ));

  const f4 = await peer.next(2_000);
  if (f4 === null) return { status: 'proof_failed', detail: 'no health object' };
  const health = parseHealthObject(text(f4));
  if (!health.ok) return { status: 'proof_failed', detail: 'malformed health' };

  return health.value.state === 'ready'
    ? { status: 'healthy', health: health.value }
    : { status: 'not_ready', health: health.value };
}

/** Counts acquisitions and releases, because the §4.11.3/§4.11.5 composition is exactly a
 *  claim about how many times the lock is taken. */
class RecordingLock implements ElectionLock {
  acquired = 0;
  released = 0;
  refuse = false;

  async tryAcquire(_runtimeDirectory: string, _timeoutMs: number): Promise<LockHandle | null> {
    if (this.refuse) return null;
    this.acquired += 1;
    return { release: async () => { this.released += 1; } };
  }
}

function recordingTree(
  over: { liveness?: 'alive' | 'dead' | 'unavailable'; terminated?: boolean; deathVerified?: boolean } = {},
): { ops: MonitorTreeOps; livenessCalls: string[]; terminateCalls: string[] } {
  const livenessCalls: string[] = [];
  const terminateCalls: string[] = [];
  return {
    livenessCalls,
    terminateCalls,
    ops: {
      treeLiveness: async (dir) => { livenessCalls.push(dir); return over.liveness ?? 'alive'; },
      terminateTree: async (dir) => {
        terminateCalls.push(dir);
        return { terminated: over.terminated ?? true, deathVerified: over.deathVerified ?? true };
      },
    },
  };
}

function electionDeps(lock: ElectionLock, spawns: string[]) {
  return {
    lock,
    spawn: async ({ endpoint }: { endpoint: string; runtimeDirectory: string }): Promise<void> => {
      spawns.push(endpoint);
    },
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
    nowMs: () => Date.now(),
    // Every `monitor()` arm below reaches `elect` through §4.11.3 step 4, which hands in its
    // ALREADY-HELD lease — so §4.11.5's liveness re-probe must not run. This stub throws if
    // it does, which is a stronger statement than a call count: the path cannot reach it.
    liveness: refusingLiveness(),
  };
}

const DRAINING_HEALTH = {
  protocolVersion: PROTOCOL_VERSION,
  buildIdentity: 'sams-test',
  workerGeneration: GENERATION,
  state: 'draining' as const,
  executionProfile: null,
  runtimeFacts: null,
  singletonScope: null,
};

const STARTING_HEALTH = { ...DRAINING_HEALTH, state: 'starting' as const };

/** §4.10's stuck-`draining` bound, small enough to cross deliberately in an arm. */
const STUCK_AFTER_MS = 1_000;

/**
 * The triage context for arms whose trigger is `unproven_peer`, where the duration
 * discriminator does not apply. `drainingForMs: null` fails closed — the correct default for
 * a caller that tracks no window — so an arm cannot reach repair through this constant by
 * accident.
 */
const NO_DRAINING: TriageContext = { drainingForMs: null, stuckDrainingAfterMs: STUCK_AFTER_MS };

describe('§9.1 item 9(4)(e) - rotation is not repair; a squatter still is', () => {
  test('a healthy POST-rotation supervisor is proven under the lock and NOT repaired', async () => {
    // The PRE-rotation pair - what the client held. Nothing is ever bound to it.
    const { dir, endpoint: preRotationEndpoint } = provision('arm-e-rotation');

    // ROTATE, exactly as an election does (§4.11.5): fresh T, fresh randomized endpoint.
    const token2 = generateToken();
    writeToken(dir, token2);
    const endpoint2 = freshEndpointName(dir);
    writeEndpoint(dir, endpoint2);
    expect(endpoint2).not.toBe(preRotationEndpoint);

    const dispatched: string[][] = [];
    const events: SupervisorDiagnostic[] = [];
    const supervisor = new Supervisor(
      { runtimeDirectory: dir, endpoint: endpoint2, buildIdentity: 'sams-test', singletonScope: null },
      {
        channel,
        worker: stubWorker({}, dispatched),
        nowMs: () => Date.now(),
        diagnostic: (e) => { events.push(e); },
      },
    );
    const started = await supervisor.start();
    expect(started.ok, 'the post-rotation supervisor must start').toBe(true);
    // Registered for teardown only. This supervisor is constructed without a
    // `connectionsChanged` sink — the arm is about repair triage, not §7.2c — so the notice
    // list is empty by construction rather than merely unpopulated.
    openHarnesses.push({ dir, endpoint: endpoint2, token: token2, supervisor, events, countNotices: [] });

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'client held the pre-rotation pair' },
        lockWaitMs: 500,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    // §4.11.3: "the records were merely stale: release the lock without termination".
    expect(outcome.status).toBe('stale_records');
    if (outcome.status === 'stale_records') expect(outcome.health.state).toBe('ready');
    expect(enteredRepair(outcome)).toBe(false);

    // DISCRIMINATOR that the re-read actually happened: nothing is bound to the
    // pre-rotation endpoint, so a monitor reusing the client's cached pair would have
    // reported `endpoint_vanished` here instead of proving a healthy peer.

    // FAR SIDE - the supervisor was never touched.
    expect(tree.livenessCalls.length, 'liveness must not be probed').toBe(0);
    expect(tree.terminateCalls.length, 'nothing may be terminated').toBe(0);
    expect(spawns.length, 'no successor may be elected').toBe(0);
    expect(lock.acquired).toBe(1);
    expect(lock.released).toBe(1);

    // The strongest available statement that it was not repaired: it is still serving.
    const seam = new AvailabilitySeam();
    const updates = collect(seam);
    const client = makeClient(dir, seam);
    const vectors = await client.embed({ kind: 'query', texts: ['after-monitor'], serviceClass: 'foreground' });
    await client.close();
    expect(vectors.every((v) => v !== null)).toBe(true);
    expect(dispatched.at(-1)).toEqual(['after-monitor']);
    expect(updates).toEqual([]);
  });

  test('CONFUSABLE NEGATIVE: a genuine squatter without T remains repair-eligible', async () => {
    const { dir, endpoint } = provision('arm-e-squatter');

    // A GENUINE squatter: it holds the endpoint name recorded in `R`, speaks the handshake
    // shape, and answers with a proof computed from a token it invented. §4.3 records the
    // `\\.\pipe\` namespace as enumerable, so this is a platform fact, not a contrivance.
    let sawNonceC = false;
    const wrongToken = generateToken();
    const squatter = createServer((socket) => {
      const reader = new FrameReader('request');
      socket.on('data', (chunk) => {
        reader.push(Buffer.from(chunk));
        for (;;) {
          const f = reader.next();
          if (f === null) break;
          const hello = parseHandshakeClientHello(new TextDecoder().decode(f.jsonBytes));
          if (!hello.ok) continue;
          sawNonceC = true; // ARRIVAL CALIBRATION
          const nonceS = generateNonce();
          socket.write(encodeResponseFrame(encodeHandshakeServerProof(
            nonceS,
            computeProof(wrongToken, PROOF_DOMAIN_SERVER, hello.value.nonce_c, nonceS),
          )));
        }
      });
    });
    openServers.push(squatter);
    await new Promise<void>((r) => { squatter.listen(endpoint, () => { r(); }); });

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'squatter' },
        lockWaitMs: 500,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    // ARRIVAL: the squatter demonstrably received and parsed `nonce_c`, so the refusal is
    // about the proof failing and not about the flight never landing.
    expect(sawNonceC, 'the squatter must have received nonce_c').toBe(true);

    expect(outcome.status).toBe('repaired');
    expect(enteredRepair(outcome)).toBe(true);

    // FAR SIDE - this is what "rather than passing because repair was disabled" requires:
    // the destructive sequence was actually reached and actually ran.
    expect(tree.livenessCalls).toEqual([dir]);
    expect(tree.terminateCalls).toEqual([dir]);
    expect(spawns.length, 'exactly one successor').toBe(1);

    // THE COMPOSITION, ASSERTED. `elect` used the lease the monitor already held. A
    // re-acquisition would read 2 - and with a named mutex it would SUCCEED silently,
    // leaving the release count one short and dropping the lock mid-repair.
    expect(lock.acquired, 'elect must not re-acquire the held lock').toBe(1);
    expect(lock.released, 'and must not release what it did not acquire').toBe(1);
  });

  test('§4.11.3: if death cannot be verified, NO successor is started', async () => {
    const { dir, endpoint } = provision('arm-e-nodeath');

    // Accepts, then closes without answering: a proof failure, reached fast.
    const silent = createServer((socket) => { socket.destroy(); });
    openServers.push(silent);
    await new Promise<void>((r) => { silent.listen(endpoint, () => { r(); }); });

    const lock = new RecordingLock();
    const tree = recordingTree({ terminated: true, deathVerified: false });
    const spawns: string[] = [];

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'silent peer' },
        lockWaitMs: 500,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    expect(outcome.status).toBe('repair_incomplete');
    if (outcome.status === 'repair_incomplete') expect(outcome.reason).toBe('death_unverified');
    expect(tree.terminateCalls.length, 'termination was attempted').toBe(1);
    expect(spawns.length, 'but no successor may be started').toBe(0);
    expect(lock.released, 'the lock is still released').toBe(1);
  });

  test('§4.11.3: an UNANSWERABLE liveness question stops repair - it is not read as dead', async () => {
    const { dir, endpoint } = provision('arm-e-unknown');
    const silent = createServer((socket) => { socket.destroy(); });
    openServers.push(silent);
    await new Promise<void>((r) => { silent.listen(endpoint, () => { r(); }); });

    const lock = new RecordingLock();
    const tree = recordingTree({ liveness: 'unavailable' });
    const spawns: string[] = [];

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    expect(outcome.status).toBe('repair_incomplete');
    if (outcome.status === 'repair_incomplete') expect(outcome.reason).toBe('liveness_unavailable');
    // Collapsing `unavailable` into `dead` would elect a successor beside a possibly-live
    // tree - the "two live model owners" §4.11.3 forbids.
    expect(tree.terminateCalls.length).toBe(0);
    expect(spawns.length).toBe(0);
  });

  test('an ALREADY-DEAD tree skips termination but still gets exactly one successor', async () => {
    const { dir, endpoint } = provision('arm-e-dead');
    const silent = createServer((socket) => { socket.destroy(); });
    openServers.push(silent);
    await new Promise<void>((r) => { silent.listen(endpoint, () => { r(); }); });

    const lock = new RecordingLock();
    const tree = recordingTree({ liveness: 'dead' });
    const spawns: string[] = [];

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    expect(outcome.status).toBe('repaired');
    if (outcome.status === 'repaired') expect(outcome.terminated).toBe(false);
    expect(tree.terminateCalls.length, 'nothing to terminate').toBe(0);
    expect(spawns.length, 'but a successor is still elected').toBe(1);
  });

  /**
   * **`endpoint_vanished` is gated on the OBSERVATION, not the trigger — and that moved a
   * behaviour, so it is pinned in both directions here.**
   *
   * Rev 46 carried a trigger-keyed release: an `unproven_peer` entrance whose under-lock probe
   * returned `unreachable` was answered `endpoint_vanished` **even with its generation pair
   * still present**. Stage B removes it. The two arms below are the halves of what replaced
   * it, and they are deliberately adjacent because reading either alone misstates the rule.
   */
  test('an ABSENT pair under the lock is `endpoint_vanished` — and the probe is never reached', async () => {
    // The protection that SURVIVES, unchanged and for every entrance. A generation that
    // retired between discovery and the lock leaves no records, `probeUnderLock` performs the
    // paired read BEFORE it probes, and the absence short-circuits to a release.
    const dir = join(root, 'arm-e-absent-pair');
    mkdirSync(dir, { recursive: true });

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];
    let probed = 0;

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      {
        lock,
        probe: async (e, t) => { probed += 1; return healthProbe(e, t); },
        tree: tree.ops,
        election: electionDeps(lock, spawns),
      },
    );

    expect(outcome.status).toBe('endpoint_vanished');
    expect(enteredRepair(outcome)).toBe(false);
    // The ordering witness: the pair read precedes the probe, so an absent pair costs no
    // connection attempt and can reach no destructive branch.
    expect(probed, 'an absent pair is decided before any probe').toBe(0);
    expect(tree.livenessCalls.length).toBe(0);
    expect(tree.terminateCalls.length).toBe(0);
    expect(spawns.length).toBe(0);
    expect(lock.released).toBe(1);
  });

  test('a PRESENT pair whose endpoint is silent now reaches the tree instrument — a stated widening', async () => {
    // **This arm asserts the OPPOSITE of what it did through Rev 46, and the change is real
    // rather than a harness artifact.** Records exist and are well-formed; nothing is bound to
    // the endpoint they name. Rev 46 released this as `endpoint_vanished` for the
    // `unproven_peer` entrance; it now proceeds to the three-valued tree instrument.
    //
    // **Why the release could not be kept.** It was keyed on `request.trigger.status`, and the
    // trigger records *why the client came*, not what is true under the lock. Keeping a
    // trigger-keyed exception is what made the same observation mean two different things
    // depending on the entrance — the shape both Stage-B audit lenses reached a defect
    // through.
    //
    // **Why it is safe to widen, and the warrant is COMPOSITIONAL rather than local.** A
    // present pair with a silent endpoint is no longer producible by a healthy supervisor:
    // §4.4's typed `busy` refusal means a supervisor at its connection cap says so instead of
    // being silent, and the lease-first retirement means a retiring one is not observable
    // under the lock at all. What remains that can produce it is a supervisor that died
    // without cleaning up, or one that is hung — which is precisely what DD-10 exists to
    // repair. Delete either closure and this arm's expectation becomes a defect.
    //
    // **CP divergence, recorded not absorbed.** §4.11.3 states *"Only a proof failure under
    // that stable snapshot enters destructive repair."* That sentence no longer describes the
    // code: an `unreachable` observation against a present pair now does too. Rev 47 owes the
    // amendment; this comment is the marker so the divergence is not discovered by a later
    // reader as an unexplained contradiction.
    const { dir } = provision('arm-e-vanished');

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    // The tree instrument is consulted, and it — not the trigger — gates the destruction.
    expect(tree.livenessCalls.length, 'the observation must reach the tree instrument').toBe(1);
    expect(outcome.status).toBe('repaired');
    expect(tree.terminateCalls.length).toBe(1);
    expect(spawns.length, 'exactly one successor').toBe(1);
    expect(lock.released).toBe(1);
  });

  test('CONFUSABLE NEGATIVE — the same silent endpoint, but an UNANSWERABLE tree, kills nothing', async () => {
    // The widening above is gated by the tree instrument rather than licensed outright. Same
    // trigger, same present pair, same silent endpoint — one field differs, and nothing dies.
    const { dir } = provision('arm-e-vanished-unknown');

    const lock = new RecordingLock();
    const tree = recordingTree({ liveness: 'unavailable' });
    const spawns: string[] = [];

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    expect(outcome.status).toBe('repair_incomplete');
    if (outcome.status === 'repair_incomplete') expect(outcome.reason).toBe('liveness_unavailable');
    expect(tree.terminateCalls.length).toBe(0);
    expect(spawns.length).toBe(0);
    expect(lock.released).toBe(1);
  });

  test('§4.11.4: a proven, responsive peer is refused BEFORE any lock is taken', async () => {
    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];
    let probed = 0;

    const outcome = await monitor(
      {
        runtimeDirectory: root,
        trigger: { status: 'not_ready', health: DRAINING_HEALTH },
        lockWaitMs: 500,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      {
        lock,
        probe: async (e, t) => { probed += 1; return healthProbe(e, t); },
        tree: tree.ops,
        election: electionDeps(lock, spawns),
      },
    );

    // Stage B refuses this with a MORE SPECIFIC reason than `peer_proven_responsive`: the peer
    // is `draining`, and with no duration signal the window has not been shown to be stuck.
    // The property this arm exists for — §4.11.4's *"a mutually proven, responsive endpoint is
    // not repaired by a monitor"*, decided before any lock — is unchanged and still asserted
    // by the three counters below.
    expect(outcome).toEqual({ status: 'not_applicable', reason: 'draining_within_window' });
    expect(lock.acquired, 'triage must refuse before the lock').toBe(0);
    expect(probed).toBe(0);
    expect(tree.livenessCalls.length).toBe(0);
  });

  test('triage: the Stage-B repair-eligible set, and what stays refused', () => {
    const stuck: TriageContext = { drainingForMs: STUCK_AFTER_MS, stuckDrainingAfterMs: STUCK_AFTER_MS };
    const inWindow: TriageContext = { drainingForMs: STUCK_AFTER_MS - 1, stuckDrainingAfterMs: STUCK_AFTER_MS };

    // ---- eligible ----------------------------------------------------------------------
    expect(triage({ status: 'unproven_peer', detail: 'x' }, NO_DRAINING)).toBeNull();
    // NEW (DD-10). §4.3 excludes this from auto-start precisely so it lands here; Stage A
    // refused it in BOTH places, so records naming a dead endpoint reached no path at all.
    expect(triage({ status: 'endpoint_unreachable', detail: 'x' }, NO_DRAINING)).toBeNull();
    // NEW (DD-10). `draining` past the custody deadline + grace is the wedged/unverified case.
    expect(triage({ status: 'not_ready', health: DRAINING_HEALTH }, stuck)).toBeNull();

    // ---- refused, and each for its own reason -------------------------------------------
    // The SAME trigger one millisecond inside the window. This pair is the discriminator: an
    // implementation that admitted `draining` on the status alone would pass the line above
    // and fail here, and one that never admitted it would fail the line above.
    expect(triage({ status: 'not_ready', health: DRAINING_HEALTH }, inWindow)).toBe('draining_within_window');
    // FAIL CLOSED: no duration signal is not a fresh window, it is no evidence.
    expect(triage({ status: 'not_ready', health: DRAINING_HEALTH }, NO_DRAINING)).toBe('draining_within_window');
    // A supervisor loading a 137 MB model is not a repair candidate at any elapsed time —
    // `stuck` is passed deliberately to show the clock does NOT open this door.
    expect(triage({ status: 'not_ready', health: STARTING_HEALTH }, stuck)).toBe('supervisor_starting');
    expect(triage({ status: 'no_supervisor' }, stuck)).toBe('no_supervisor');
    expect(triage({ status: 'records_unusable', detail: 'x' }, stuck)).toBe('records_unusable');
  });

  /* --------------------------------------------------------------------- */
  /* 4.11.3 M-3 - two consecutive under-lock failures, unchanged pair       */
  /* --------------------------------------------------------------------- */

  /**
   * Freeze row 10 keeps this discriminator REQUIRED because its literal foreign-principal arm
   * is unmeasured: no foreign account was available, so the probe established only that the
   * live pipe DACL gates same-name instance creation on this host.
   *
   * The hazard is that a squatter winning the NPFS name race answers, fails proof, and looks
   * exactly like a dead supervisor - so repairing on ONE observation terminates the healthy
   * tree the squatter is shadowing.
   *
   * `sleep` is injected as a no-op so the arms drive the SEQUENCE without spending the real
   * 250 ms gap; the gap's own value is a constant, not a behaviour under test here.
   */
  const scriptedProbe = (outcomes: readonly ProbeOutcome[]): {
    probe: (e: string, t: Uint8Array) => Promise<ProbeOutcome>;
    calls: () => number;
  } => {
    let i = 0;
    return {
      calls: () => i,
      probe: async () => {
        const out = outcomes[Math.min(i, outcomes.length - 1)]!;
        i += 1;
        return out;
      },
    };
  };

  const FAILED: ProbeOutcome = { status: 'proof_failed', detail: 'no proof' };
  const noSleep = async (): Promise<void> => { /* the gap is not under test here */ };

  test('M-3: termination requires TWO consecutive failures - the probe runs exactly twice', async () => {
    const { dir } = provision('m3-two-probes');
    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];
    const scripted = scriptedProbe([FAILED, FAILED]);

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: scripted.probe, tree: tree.ops, election: electionDeps(lock, spawns), sleep: noSleep },
    );

    expect(outcome.status).toBe('repaired');
    // THE DISCRIMINATING OBSERVATION. Every pre-existing repair arm passes whether the monitor
    // probes once or twice, because a probe that fails, fails both times - so none of them is
    // evidence that M-3 took effect. This count is.
    expect(scripted.calls()).toBe(2);
    expect(tree.terminateCalls.length).toBe(1);
    expect(lock.acquired).toBe(1);
    expect(lock.released).toBe(1);
  });

  test('M-3 CONFUSABLE NEGATIVE: one failure then a PROOF is stale records, and kills nothing', async () => {
    const { dir } = provision('m3-one-then-proof');
    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];
    const scripted = scriptedProbe([FAILED, { status: 'not_ready', health: DRAINING_HEALTH }]);

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe: scripted.probe, tree: tree.ops, election: electionDeps(lock, spawns), sleep: noSleep },
    );

    // The peer proved itself on the second look: the first failure was transient, and a
    // monitor that terminated on it would have killed a live supervisor.
    expect(outcome.status).toBe('stale_records');
    expect(scripted.calls()).toBe(2);
    expect(tree.terminateCalls).toEqual([]);
    expect(tree.livenessCalls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(lock.released).toBe(1);
  });

  test('M-3: a pair that ROTATES between the two probes is not repaired', async () => {
    const { dir } = provision('m3-rotated');
    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    // Rotate the generation from inside the FIRST probe, which is the one window that lands
    // between the two paired reads. 13.5.2: confounding benign rotation with squatting is a
    // stop condition, not a tuning matter.
    let probes = 0;
    const probe = async (): Promise<ProbeOutcome> => {
      probes += 1;
      if (probes === 1) {
        writeToken(dir, generateToken());
        writeEndpoint(dir, freshEndpointName(dir));
      }
      return FAILED;
    };

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu', triageContext: NO_DRAINING },
      { lock, probe, tree: tree.ops, election: electionDeps(lock, spawns), sleep: noSleep },
    );

    expect(outcome.status).toBe('pair_rotated');
    expect(probes).toBe(2);
    expect(tree.terminateCalls).toEqual([]);
    expect(spawns).toEqual([]);
    expect(lock.released).toBe(1);
  });

  test('a client that cannot obtain the lock declines rather than acting', async () => {
    const { dir } = provision('arm-e-locked');
    const lock = new RecordingLock();
    lock.refuse = true;
    const tree = recordingTree();
    const spawns: string[] = [];
    let probed = 0;

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'x' },
        lockWaitMs: 10,
        executionProvider: 'cpu',
        triageContext: NO_DRAINING,
      },
      {
        lock,
        probe: async (e, t) => { probed += 1; return healthProbe(e, t); },
        tree: tree.ops,
        election: electionDeps(lock, spawns),
      },
    );

    expect(outcome).toEqual({ status: 'lock_unavailable' });
    expect(probed, 'no probe without the lock - the snapshot would not be stable').toBe(0);
    expect(tree.terminateCalls.length).toBe(0);
  });
});
