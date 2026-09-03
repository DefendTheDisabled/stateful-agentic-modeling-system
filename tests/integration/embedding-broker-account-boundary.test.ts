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
import { Supervisor, type SupervisorDiagnostic, type WorkerHost } from '../../src/embedding/broker/supervisor.js';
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
import { enteredRepair, monitor, triage, type MonitorTreeOps } from '../../src/embedding/broker/monitor.js';
import type { ProbeOutcome } from '../../src/embedding/broker/discovery.js';
import type { ElectionLock, LockHandle } from '../../src/embedding/broker/election.js';
import { refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';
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
  const supervisor = new Supervisor(
    {
      runtimeDirectory: dir,
      endpoint,
      buildIdentity: 'sams-test',
      handshakeDeadlineMs: opts.handshakeDeadlineMs,
      maxPreHandshakeConnections: opts.cap,
    },
    {
      channel,
      worker: opts.worker ?? stubWorker(),
      nowMs: () => Date.now(),
      diagnostic: (event) => { events.push(event); },
    },
  );
  const started = await supervisor.start();
  expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);
  const harness: Harness = { dir, endpoint, token, supervisor, events };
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
    { runtimeDirectory: dir, expectedProfile: PROFILE, handshakeTimeoutMs: 2_000 },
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
  test('handshake bytes are exactly the four flights, and vectors come back', async () => {
    const h = await startSupervisor('arm-a');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(h.dir, seam);

    const vectors = await client.embed({ kind: 'document', texts: ['hello'], serviceClass: 'foreground' });

    expect(vectors).toHaveLength(1);
    expect(vectors[0], 'a legitimate client must receive a vector').not.toBeNull();
    expect(vectors[0]!.length).toBe(768);
    // §9.1 item 20: a SUCCESSFUL embedding emits NO availability event.
    expect(events).toEqual([]);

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
      { runtimeDirectory: dir, endpoint, buildIdentity: 'sams-test' },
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
        { runtimeDirectory: dir, endpoint, buildIdentity: 'sams-test' },
        { channel, worker: stubWorker(), nowMs: () => Date.now() },
      );
      const started = await supervisor.start();
      expect(started.ok, `${name} must fail closed`).toBe(false);
      expect(started.ok === false && started.reason).toBe('token_record_unusable');
    }
  });

  test('CLIENT returns null and emits EXACTLY ONE typed availability event', async () => {
    const { dir } = provision('arm-c-client');
    unlinkSync(join(dir, TOKEN_FILE));

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(dir, seam);

    const vectors = await client.embed({ kind: 'document', texts: ['x'], serviceClass: 'foreground' });

    expect(vectors).toEqual([null]);
    expect(events, 'exactly one typed event per non-ok outcome').toHaveLength(1);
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
};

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
      { runtimeDirectory: dir, endpoint: endpoint2, buildIdentity: 'sams-test' },
      {
        channel,
        worker: stubWorker({}, dispatched),
        nowMs: () => Date.now(),
        diagnostic: (e) => { events.push(e); },
      },
    );
    const started = await supervisor.start();
    expect(started.ok, 'the post-rotation supervisor must start').toBe(true);
    openHarnesses.push({ dir, endpoint: endpoint2, token: token2, supervisor, events });

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'client held the pre-rotation pair' },
        lockWaitMs: 500,
        executionProvider: 'cpu',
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
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu' },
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
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu' },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    expect(outcome.status).toBe('repaired');
    if (outcome.status === 'repaired') expect(outcome.terminated).toBe(false);
    expect(tree.terminateCalls.length, 'nothing to terminate').toBe(0);
    expect(spawns.length, 'but a successor is still elected').toBe(1);
  });

  test('an endpoint that VANISHED under the lock is not a proof failure, so nothing is killed', async () => {
    // Records exist and are well-formed; nothing is bound to the endpoint they name.
    const { dir } = provision('arm-e-vanished');

    const lock = new RecordingLock();
    const tree = recordingTree();
    const spawns: string[] = [];

    const outcome = await monitor(
      { runtimeDirectory: dir, trigger: { status: 'unproven_peer', detail: 'x' }, lockWaitMs: 500, executionProvider: 'cpu' },
      { lock, probe: healthProbe, tree: tree.ops, election: electionDeps(lock, spawns) },
    );

    // §4.11.3: "Only a proof failure under that stable snapshot enters destructive repair."
    expect(outcome.status).toBe('endpoint_vanished');
    expect(enteredRepair(outcome)).toBe(false);
    expect(tree.livenessCalls.length).toBe(0);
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
      },
      {
        lock,
        probe: async (e, t) => { probed += 1; return healthProbe(e, t); },
        tree: tree.ops,
        election: electionDeps(lock, spawns),
      },
    );

    expect(outcome).toEqual({ status: 'not_applicable', reason: 'peer_proven_responsive' });
    expect(lock.acquired, 'triage must refuse before the lock').toBe(0);
    expect(probed).toBe(0);
    expect(tree.livenessCalls.length).toBe(0);
  });

  test('triage is exhaustive, and ONLY `unproven_peer` is repair-eligible', () => {
    expect(triage({ status: 'unproven_peer', detail: 'x' })).toBeNull();
    expect(triage({ status: 'not_ready', health: DRAINING_HEALTH })).toBe('peer_proven_responsive');
    expect(triage({ status: 'endpoint_unreachable', detail: 'x' })).toBe('endpoint_unreachable');
    expect(triage({ status: 'no_supervisor' })).toBe('no_supervisor');
    expect(triage({ status: 'records_unusable', detail: 'x' })).toBe('records_unusable');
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
