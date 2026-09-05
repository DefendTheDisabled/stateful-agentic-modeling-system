/**
 * CP-063 Stage B — `diagnostics.ts`: the bounded, content-free record under `R`.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B).
 * Frozen by: §6 freeze row 5, §13.1a(J), §13.5.1's privacy row, §4.8 item 10.
 *
 * ## What each group establishes
 *
 * 1. **Vocabulary coverage** — the three closed lists this module restates cannot silently
 *    drift from the sources they mirror. These are `tsc` assertions, not runtime ones: a
 *    missing member is a compile error, which is the only check that fires for a vocabulary
 *    nobody exercised at runtime.
 * 2. **Pure rules** — exit classification, branch attribution and the size fit, drivable
 *    without a filesystem so that a failure is attributable to the rule rather than to I/O.
 * 3. **Fail-closed reads** — every corruption class returns `malformed`, never `absent` and
 *    never a partial record.
 * 4. **The writer identity** — the endpoint comparison that makes "sole writer" a checked
 *    property rather than an asserted one.
 * 5. **The bound and the refusal** — rotation happens, and when rotation is not enough the
 *    write is refused with the previous record intact.
 * 6. **Content-freedom** — the file bytes carry no `detail`, no path beyond `R`, no needle.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DIAGNOSTICS_AVAILABILITY_REASONS,
  DIAGNOSTICS_BRANCHES,
  DIAGNOSTICS_DROP_COUNT_CAP,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_EVENT_CAPACITY,
  DIAGNOSTICS_FILE,
  DIAGNOSTICS_MAX_BYTES,
  DIAGNOSTICS_SCHEMA,
  WORKER_EXIT_CLASSES,
  branchFor,
  claimDiagnostics,
  fitDiagnostics,
  initialDiagnostics,
  readDiagnostics,
  removeDiagnostics,
  workerExitClassOf,
  writeDiagnostics,
  type DiagnosticsEventName,
  type DiagnosticsRecord,
  type WorkerExitCodes,
} from '../../src/embedding/broker/diagnostics.js';
import {
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_BAD_PROFILE,
  EXIT_WORKER_CLEAN,
  EXIT_WORKER_FATAL,
  EXIT_WORKER_PROTOCOL,
  TREE_TERMINATION_EXIT_CODE,
} from '../../src/embedding/broker/constants.js';
import type { RuntimeDirectoryBranch } from '../../src/embedding/broker/discovery.js';
import type { FailureReason } from '../../src/embedding/broker/protocol.js';
import type { SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
import type { WorkerHostDiagnostic } from '../../src/embedding/broker/worker-host.js';

const REAL_EXIT_CODES: WorkerExitCodes = {
  clean: EXIT_WORKER_CLEAN,
  terminalGuard: EXIT_TERMINAL_GUARD,
  monitorTerminated: TREE_TERMINATION_EXIT_CODE,
  protocol: EXIT_WORKER_PROTOCOL,
  fatal: EXIT_WORKER_FATAL,
  badProfile: EXIT_WORKER_BAD_PROFILE,
};

const dirs: string[] = [];
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cp063-diag-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const ISSUANCE = {
  runtimeDirectory: 'C:\\r',
  runtimeDirectoryBranch: 'xdg_state_home' as const,
  endpoint: '\\\\.\\pipe\\sams-broker-abc',
  supervisorGeneration: 7,
  // `null`, not `'local'`: this harness injects no lease and resolves no namespace, so the
  // truthful value is *not established*. Writing `'local'` here would make every arm in this
  // file report an achieved fallback that nothing measured — §13.5.1 requires the evidence to
  // record *"which singleton scope was actually achieved"*, and a default is not an outcome.
  // The two real values get their own arms below rather than riding the shared constant.
  singletonScope: null,
  nowMs: 1_000,
};

/* ------------------------------------------------------------------------- */
/* 1. Vocabulary coverage — compile-time, because runtime cannot enumerate     */
/* ------------------------------------------------------------------------- */

describe('CP-063 freeze row 5 — the restated vocabularies cannot drift', () => {
  test('DIAGNOSTICS_EVENTS covers BOTH diagnostic vocabularies exhaustively', () => {
    // **This object is the assertion.** `SupervisorDiagnostic` and `WorkerHostDiagnostic` are
    // bare type unions with no runtime array, so nothing can enumerate them at run time. A
    // `Record<union, true>` built from this module's list makes a member added to either
    // vocabulary — and not added to DIAGNOSTICS_EVENTS — a `tsc --noEmit` failure at this
    // line. That is why `diagnostics.ts` may restate the list instead of importing it and
    // closing a module cycle through `supervisor.ts`.
    const coverage: Record<SupervisorDiagnostic | WorkerHostDiagnostic, true> = {
      frame_observed: true, handshake_failed: true, connection_admitted: true,
      duplicate_connection_refused: true, pre_handshake_cap_refused: true,
      handshake_deadline_closed: true, endpoint_published: true, endpoint_refused: true,
      worker_custody_deadline: true, worker_crashed: true, worker_failed: true,
      worker_replacement_started: true, worker_start_failed: true,
      gpu_replacement_retried: true, gpu_posture_latched: true,
      gpu_replacement_refused: true, gpu_fallback_cpu: true,
      generation_pair_retained: true, retirement_deferred: true, worker_unavailable: true,
      worker_spawned: true, worker_adopted: true, nesting_failure: true,
      outer_membership_unverified: true, worker_released: true, worker_ready: true,
      worker_ready_timeout: true, worker_exited: true, worker_terminated: true,
      worker_death_unverified: true, stale_frame_rejected: true,
      worker_binding_mismatch: true, replacement_bound_reached: true,
      worker_start_unwound: true, worker_stderr: true,
    };

    // Both directions. The type above catches a member MISSING from the runtime list; this
    // catches one PRESENT in the runtime list that no vocabulary declares — a stale name that
    // would read as coverage while matching nothing the system emits.
    const declared = Object.keys(coverage).sort();
    // Both sides widened to `string[]` for the comparison only. The compile-time coverage
    // property lives in the `Record<union, true>` literal above — widening here cannot weaken
    // it, and without the widening the two operands have different static types.
    expect(([...DIAGNOSTICS_EVENTS] as string[]).sort()).toEqual(declared);
    expect(new Set(DIAGNOSTICS_EVENTS).size).toBe(DIAGNOSTICS_EVENTS.length);
  });

  test('DIAGNOSTICS_AVAILABILITY_REASONS covers §4.6\u2019s seven wire reasons exhaustively', () => {
    const coverage: Record<FailureReason, true> = {
      unavailable: true, profile_mismatch: true, invalid_request: true, queue_full: true,
      timeout: true, worker_failed: true, model_unavailable: true,
    };
    expect(([...DIAGNOSTICS_AVAILABILITY_REASONS] as string[]).sort())
      .toEqual(Object.keys(coverage).sort());
  });

  test('DIAGNOSTICS_BRANCHES covers discovery\u2019s formula, plus `supplied`', () => {
    const coverage: Record<RuntimeDirectoryBranch, true> = {
      xdg_state_home: true, localappdata: true, home_appdata_local: true,
      home_local_state: true,
    };
    // `supplied` is this module's addition and is deliberately NOT a derivation branch — see
    // `branchFor`. Asserting the exact difference stops it drifting into either list.
    expect(([...DIAGNOSTICS_BRANCHES] as string[]).sort())
      .toEqual([...Object.keys(coverage), 'supplied'].sort());
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Pure rules                                                              */
/* ------------------------------------------------------------------------- */

describe('CP-063 — worker exit classification', () => {
  test('every real exit code maps to its own class', () => {
    expect(workerExitClassOf(EXIT_WORKER_CLEAN, REAL_EXIT_CODES)).toBe('clean');
    expect(workerExitClassOf(EXIT_TERMINAL_GUARD, REAL_EXIT_CODES)).toBe('terminal_guard');
    expect(workerExitClassOf(TREE_TERMINATION_EXIT_CODE, REAL_EXIT_CODES)).toBe('monitor_terminated');
    expect(workerExitClassOf(EXIT_WORKER_PROTOCOL, REAL_EXIT_CODES)).toBe('protocol');
    expect(workerExitClassOf(EXIT_WORKER_FATAL, REAL_EXIT_CODES)).toBe('fatal');
    expect(workerExitClassOf(EXIT_WORKER_BAD_PROFILE, REAL_EXIT_CODES)).toBe('bad_profile');
    expect(workerExitClassOf(139, REAL_EXIT_CODES)).toBe('other');
    expect(workerExitClassOf(null, REAL_EXIT_CODES)).toBe('unknown');
    expect(workerExitClassOf(undefined, REAL_EXIT_CODES)).toBe('unknown');
  });

  test('the real codes are DISTINCT — the property `constants.ts` argues for at length', () => {
    // §4.8a: conflating `terminal_guard` with a framing violation makes an arm asserting
    // "terminal -> terminal_guard" satisfiable by a worker that never consulted the guard.
    // The mapping above cannot establish that on its own — it would pass with two codes
    // equal, silently reporting the first match.
    const codes = Object.values(REAL_EXIT_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test('the codes are injected, so a COLLIDED set reports the first match rather than lying', () => {
    // The reason `workerExitClassOf` takes its codes as a parameter: with them imported, this
    // case is unreachable and the distinctness property above could never be exercised.
    const collided: WorkerExitCodes = { ...REAL_EXIT_CODES, protocol: EXIT_TERMINAL_GUARD };
    expect(workerExitClassOf(EXIT_TERMINAL_GUARD, collided)).toBe('terminal_guard');
    expect(new Set(Object.values(collided)).size).toBeLessThan(Object.values(collided).length);
  });

  test('every declared class is reachable — no dead vocabulary', () => {
    const produced = new Set([
      ...Object.values(REAL_EXIT_CODES).map((c) => workerExitClassOf(c, REAL_EXIT_CODES)),
      workerExitClassOf(139, REAL_EXIT_CODES),
      workerExitClassOf(null, REAL_EXIT_CODES),
    ]);
    expect([...produced].sort()).toEqual([...WORKER_EXIT_CLASSES].sort());
  });
});

describe('CP-063 §4.3 — branch attribution, the forked-singleton detector', () => {
  test('an R this process derived reports its derivation branch', () => {
    expect(branchFor('C:\\x\\sams\\broker', { path: 'C:\\x\\sams\\broker', branch: 'localappdata' }))
      .toBe('localappdata');
  });

  test('an R this process did NOT derive reports `supplied`, never a false branch', () => {
    expect(branchFor('C:\\given', { path: 'C:\\derived', branch: 'localappdata' }))
      .toBe('supplied');
  });

  test('CONTROL: case and trailing separators are ONE directory, not a fork', () => {
    // The false-positive control. Windows paths are case-insensitive and
    // `runtimeDirectoryIdentity` case-folds for exactly this reason: reporting two spellings
    // of one directory as a fork would be noise in the detector that exists to find real ones.
    expect(branchFor('C:\\X\\SAMS\\Broker\\', { path: 'c:\\x\\sams\\broker', branch: 'xdg_state_home' }))
      .toBe('xdg_state_home');
  });
});

describe('CP-063 §4.8 item 10 — the size bound is a real bound', () => {
  const withEvents = (n: number): DiagnosticsRecord => {
    const base = initialDiagnostics(ISSUANCE);
    return {
      ...base,
      events: Array.from({ length: n }, (_u, i) => ({
        atMs: 1_000 + i, source: 'worker' as const,
        event: 'worker_spawned' as DiagnosticsEventName,
      })),
    };
  };

  test('an ordinary record is well inside the cap and is not rotated', () => {
    const fitted = fitDiagnostics(withEvents(DIAGNOSTICS_EVENT_CAPACITY));
    expect(fitted.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    expect(fitted.record.events).toHaveLength(DIAGNOSTICS_EVENT_CAPACITY);
    expect(fitted.record.eventsDropped).toBe(0);
  });

  test('a long R rotates the ring, dropping the OLDEST first and counting them', () => {
    const long = { ...withEvents(DIAGNOSTICS_EVENT_CAPACITY), runtimeDirectory: `C:\\${'d'.repeat(3_400)}` };
    const fitted = fitDiagnostics(long);
    expect(fitted.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    expect(fitted.record.events.length).toBeLessThan(DIAGNOSTICS_EVENT_CAPACITY);
    expect(fitted.record.eventsDropped).toBeGreaterThan(0);
    // Oldest-first: the surviving head must be LATER than the original head, because the
    // question the ring answers is "what happened just before it stopped".
    if (fitted.record.events.length > 0) {
      expect(fitted.record.events[0]!.atMs).toBeGreaterThan(1_000);
    }
  });

  test('a record too large even with an EMPTY ring reports over-cap rather than truncating', () => {
    const huge = { ...withEvents(4), runtimeDirectory: `C:\\${'d'.repeat(8_000)}` };
    const fitted = fitDiagnostics(huge);
    expect(fitted.record.events).toHaveLength(0);
    expect(fitted.bytes).toBeGreaterThan(DIAGNOSTICS_MAX_BYTES);
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Round trip and fail-closed reads                                        */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.5 — the record round-trips and fails closed', () => {
  test('write then read returns exactly what was written', () => {
    const dir = freshDir();
    const record = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, record).status).toBe('written');
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record).toEqual(record);
  });

  test('an ABSENT record is `absent`, and that is not `malformed`', () => {
    expect(readDiagnostics(freshDir()).status).toBe('absent');
  });

  const corruptions: ReadonlyArray<readonly [string, (r: DiagnosticsRecord) => unknown]> = [
    ['not valid JSON', () => '{ not json'],
    ['not a JSON object', () => '[]'],
    ['key set', (r) => ({ ...r, extra: 1 })],
    ['stale or unknown schema', (r) => ({ ...r, schema: 'sams.broker.diagnostics/2' })],
    ['runtimeDirectoryBranch', (r) => ({ ...r, runtimeDirectoryBranch: 'guessed' })],
    ['endpoint', (r) => ({ ...r, endpoint: '' })],
    ['supervisorGeneration', (r) => ({ ...r, supervisorGeneration: -1 })],
    ['writer', (r) => ({ ...r, writer: 'client' })],
    ['lastWorkerExitClass', (r) => ({ ...r, lastWorkerExitClass: 'exploded' })],
    ['lastAvailabilityReason', (r) => ({ ...r, lastAvailabilityReason: 'unreachable' })],
    ['events', (r) => ({ ...r, events: [{ atMs: 1, source: 'worker', event: 'not_an_event' }] })],
    ['events', (r) => ({ ...r, events: [{ atMs: 1, source: 'client', event: 'worker_ready' }] })],
    ['events', (r) => ({
      ...r,
      events: Array.from({ length: DIAGNOSTICS_EVENT_CAPACITY + 1 },
        () => ({ atMs: 1, source: 'worker', event: 'worker_ready' })),
    })],
    ['hostLogicalProcessors', (r) => ({ ...r, hostLogicalProcessors: 1.5 })],
    ['stderrOverflow', (r) => ({ ...r, stderrOverflow: 'yes' })],
    // `workerBinding` is the ONE open `string` in `DiagnosticsSnapshot`. Shape-validating it
    // means text in that field fails closed rather than being carried because it was short
    // enough — the route §13.1a(J) forbids, closed on the authoritative path.
    ['workerBinding', (r) => ({ ...r, workerBinding: 'search_document: leaked' })],
    ['workerBinding', (r) => ({ ...r, workerBinding: 'cpu' })],
  ];

  test.each(corruptions)('a corrupted record is malformed (%s)', (detail, corrupt) => {
    const dir = freshDir();
    const record = initialDiagnostics(ISSUANCE);
    const body = corrupt(record);
    writeFileSync(join(dir, DIAGNOSTICS_FILE), typeof body === 'string' ? body : JSON.stringify(body));
    const read = readDiagnostics(dir);
    expect(read.status).toBe('malformed');
    if (read.status === 'malformed') expect(read.detail).toBe(detail);
  });

  test('CONTROL: `lastAvailabilityReason` accepts a real §4.6 reason', () => {
    // The corruption table above rejects `unreachable` — a broker-private AvailabilityReason
    // that never crosses the wire. Without this control that rejection could equally mean the
    // field rejects everything, and the fail-closed arms would establish nothing.
    const dir = freshDir();
    writeFileSync(join(dir, DIAGNOSTICS_FILE),
      JSON.stringify({ ...initialDiagnostics(ISSUANCE), lastAvailabilityReason: 'queue_full' }));
    expect(readDiagnostics(dir).status).toBe('ok');
  });

  test('an overbroad ACL fails closed exactly as a corrupt record does', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const read = readDiagnostics(dir, () => false);
    expect(read.status).toBe('malformed');
    if (read.status === 'malformed') expect(read.detail).toBe('overbroad acl');
    // CONTROL: a verifier that passes yields the record, so the refusal is the ACL and not
    // the mere presence of a verifier.
    expect(readDiagnostics(dir, () => true).status).toBe('ok');
  });

  test('removeDiagnostics removes it, and the read reports absent afterwards', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    expect(existsSync(join(dir, DIAGNOSTICS_FILE))).toBe(true);
    removeDiagnostics(dir);
    expect(readDiagnostics(dir).status).toBe('absent');
  });
});

/* ------------------------------------------------------------------------- */
/* 4. Writer identity — "sole writer", checked rather than asserted           */
/* ------------------------------------------------------------------------- */

describe('CP-063 freeze row 5 — only the MATCHING supervisor may write', () => {
  test('the supervisor whose endpoint is recorded claims it', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    expect(claim.status).toBe('claimed');
  });

  test('a SUPERSEDED supervisor is refused — it must not overwrite its successor', () => {
    // The hazard, in the shape §4.11.5's compare-and-remove already guards: a slow retiring
    // supervisor whose generation has been replaced would otherwise write a dead generation's
    // facts over the live one's.
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, '\\\\.\\pipe\\sams-broker-SUCCESSOR', () => 2_000);
    expect(claim.status).toBe('refused');
    if (claim.status === 'refused') expect(claim.reason).toBe('superseded');
  });

  test('an absent or malformed record refuses, and is NEVER re-initialized here', () => {
    const dir = freshDir();
    const absent = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    expect(absent.status).toBe('refused');
    if (absent.status === 'refused') expect(absent.reason).toBe('absent');
    // Only an elector under the lease may create one. A supervisor that repaired it would
    // become a second writer of the file whose whole property is having one.
    expect(existsSync(join(dir, DIAGNOSTICS_FILE))).toBe(false);

    writeFileSync(join(dir, DIAGNOSTICS_FILE), '{ not json');
    const bad = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    expect(bad.status).toBe('refused');
    if (bad.status === 'refused') expect(bad.reason).toBe('malformed');
  });

  test('ownership TRANSFERS when a later elector re-initializes under the lease', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const first = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    expect(first.status).toBe('claimed');

    // The next elector issues a new generation.
    const successorEndpoint = '\\\\.\\pipe\\sams-broker-next';
    writeDiagnostics(dir, initialDiagnostics({
      ...ISSUANCE, endpoint: successorEndpoint, supervisorGeneration: 8, nowMs: 3_000,
    }));

    // The successor claims; the predecessor no longer can. No mechanism beyond
    // re-initialization was needed, which is why none was built (§15.0).
    expect(claimDiagnostics(dir, successorEndpoint, () => 4_000).status).toBe('claimed');
    const stale = claimDiagnostics(dir, ISSUANCE.endpoint, () => 4_000);
    expect(stale.status).toBe('refused');
    if (stale.status === 'refused') expect(stale.reason).toBe('superseded');
  });
});

/* ------------------------------------------------------------------------- */
/* 5. The writer: ring, observation, flush, and the refusal                   */
/* ------------------------------------------------------------------------- */

describe('CP-063 freeze row 5 — the bounded writer', () => {
  const claimed = (dir: string, now: () => number = () => 2_000) => {
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, now);
    if (claim.status !== 'claimed') throw new Error(`claim refused: ${claim.reason}`);
    return claim.writer;
  };

  test('flushing marks the record as supervisor-written and stamps updatedAtMs', () => {
    const dir = freshDir();
    const writer = claimed(dir, () => 5_000);
    expect(writer.flush().status).toBe('written');
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.record.writer).toBe('supervisor');
    expect(read.record.updatedAtMs).toBe(5_000);
    // The elector's facts survive the transfer — they are the ones only it could record.
    expect(read.record.runtimeDirectoryBranch).toBe('xdg_state_home');
    expect(read.record.supervisorGeneration).toBe(7);
    expect(read.record.issuedAtMs).toBe(1_000);
  });

  test('observed facts reach the file', () => {
    const dir = freshDir();
    const writer = claimed(dir);
    writer.observe({
      workerBinding: 'cpu/q8',
      hostLogicalProcessors: 24,
      stderrBytes: 63,
      stderrOverflow: false,
      lastWorkerExitClass: 'fatal',
      lastAvailabilityReason: 'timeout',
    });
    writer.flush();
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.record.workerBinding).toBe('cpu/q8');
    expect(read.record.hostLogicalProcessors).toBe(24);
    expect(read.record.stderrBytes).toBe(63);
    expect(read.record.lastWorkerExitClass).toBe('fatal');
    expect(read.record.lastAvailabilityReason).toBe('timeout');
  });

  test('the ring saturates at capacity, evicting oldest and counting the drops', () => {
    const dir = freshDir();
    let clock = 0;
    const writer = claimed(dir, () => { clock += 1; return clock; });
    const over = DIAGNOSTICS_EVENT_CAPACITY + 5;
    for (let i = 0; i < over; i += 1) writer.note('worker', 'worker_spawned');
    writer.flush();

    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.record.events).toHaveLength(DIAGNOSTICS_EVENT_CAPACITY);
    expect(read.record.eventsDropped).toBe(5);
    expect(read.record.eventsOverflow).toBe(false);
    expect(DIAGNOSTICS_DROP_COUNT_CAP).toBeGreaterThan(5);
  });

  test('repeated flushes do NOT inflate the drop counter', () => {
    // The defect this guards: adopting the fitted record on write is what stops each flush
    // re-dropping the same events, which would report rotation pressure that is not happening.
    const dir = freshDir();
    let clock = 0;
    const writer = claimed(dir, () => { clock += 1; return clock; });
    for (let i = 0; i < DIAGNOSTICS_EVENT_CAPACITY; i += 1) writer.note('worker', 'worker_spawned');
    writer.flush(); writer.flush(); writer.flush();
    const read = readDiagnostics(dir);
    if (read.status !== 'ok') throw new Error('expected ok');
    expect(read.record.eventsDropped).toBe(0);
  });

  test('a write that cannot fit is REFUSED, and the previous record survives intact', () => {
    // The decisive assertion of the whole size bound. A truncating writer would leave a
    // malformed file — correctly reported by the parser, but at the cost of destroying the
    // last good account of the system. The previous record is stale; a destroyed one is
    // nothing.
    const dir = freshDir();
    const good = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, good).status).toBe('written');

    const oversized: DiagnosticsRecord = { ...good, runtimeDirectory: `C:\\${'d'.repeat(8_000)}` };
    const refusal = writeDiagnostics(dir, oversized);
    expect(refusal.status).toBe('refused');
    if (refusal.status === 'refused') {
      expect(refusal.reason).toBe('too_large');
      if (refusal.reason === 'too_large') expect(refusal.bytes).toBeGreaterThan(DIAGNOSTICS_MAX_BYTES);
    }

    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record).toEqual(good);
  });

  test('a record that only a CAST could produce is refused BEFORE it reaches disk', () => {
    // **The arm for the defect the adversarial scan found.** Validation was originally
    // read-side only, so a caller casting past the closed-union parameter types could put a
    // sentinel into `workerBinding` and into the event ring and `writeDiagnostics` PERSISTED
    // those bytes. The record failed closed on read — so no consumer was misled — but
    // §13.5.1 forbids application-level *output* of content, not merely its consumption.
    //
    // Without this arm the repair is established only by the harness, which is a different
    // instrument in a different tree; the property belongs in the suite that owns the module.
    const dir = freshDir();
    const good = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, good).status).toBe('written');

    const NEEDLE = 'search_document: real user text';
    const smuggled = {
      ...good,
      workerBinding: NEEDLE,
      events: [{ atMs: 1, source: 'worker', event: NEEDLE }],
    } as unknown as DiagnosticsRecord;

    const refusal = writeDiagnostics(dir, smuggled);
    expect(refusal.status).toBe('refused');
    if (refusal.status === 'refused') expect(refusal.reason).toBe('invalid_record');

    // The bytes never reached disk, and the previous record is intact.
    const bytes = readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8');
    expect(bytes).not.toContain(NEEDLE);
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record).toEqual(good);

    // CONTROL: the refusal is about the smuggled VALUES, not about `writeDiagnostics`
    // refusing every second write to the same directory.
    expect(writeDiagnostics(dir, { ...good, updatedAtMs: 9_999 }).status).toBe('written');
  });

  test('an I/O failure is reported as a class, never as a raw error', () => {
    // §13.5.1 forbids raw-error output, and this module's warrant is that it cannot emit one.
    // A path whose parent is a FILE makes mkdir/rename throw for real.
    const dir = freshDir();
    const blocked = join(dir, 'not-a-directory');
    writeFileSync(blocked, 'x');
    const result = writeDiagnostics(join(blocked, 'child'), initialDiagnostics(ISSUANCE));
    expect(result.status).toBe('refused');
    if (result.status === 'refused') expect(result.reason).toBe('io_error');
  });

  test('a writer records its own write failures, because the FILE cannot', () => {
    const dir = freshDir();
    const writer = claimed(dir);
    expect(writer.status().writeFailures).toBe(0);
    expect(writer.flush().status).toBe('written');
    expect(writer.status().writeFailures).toBe(0);
    // Remove the directory out from under it.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'now a file');
    expect(writer.flush().status).toBe('refused');
    expect(writer.status().writeFailures).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* 6. Content-freedom — the binding privacy property                          */
/* ------------------------------------------------------------------------- */

describe('CP-063 §13.5.1 / §13.1a(J) — the record carries no content', () => {
  test('the file bytes contain no needle, and no field can carry one', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');
    const writer = claim.writer;

    // Every event the system can emit, then a flush.
    for (const event of DIAGNOSTICS_EVENTS) writer.note('worker', event);
    writer.observe({
      workerBinding: 'cpu/q8', hostLogicalProcessors: 24, stderrBytes: 1_048_576,
      stderrOverflow: true, lastWorkerExitClass: 'terminal_guard',
      lastAvailabilityReason: 'model_unavailable',
    });
    writer.flush();

    const bytes = readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8');

    // There is no API by which a caller could put these into the record — `note` takes a
    // member of a frozen list and `observe` takes closed unions and numbers — so this asserts
    // the SHAPE holds rather than that a filter caught them.
    for (const needle of [
      'search_document:', 'Error:', 'at Object.', '.onnx', 'token_ids',
      'requested=', 'bytes=', 'bound=',   // the dropped `detail` strings
    ]) {
      expect(bytes).not.toContain(needle);
    }

    // CALIBRATION: the scan is capable of seeing a needle in this file. Without this the
    // clean result above is satisfied by an empty or unreadable file.
    expect(bytes).toContain('cpu/q8');
    expect(bytes).toContain(DIAGNOSTICS_SCHEMA);
    expect(bytes.length).toBeGreaterThan(200);
  });

  test('the only path in the record is `R` itself — §13.1a(J)\u2019s permitted class', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics({ ...ISSUANCE, runtimeDirectory: 'C:\\state\\sams\\broker' }));
    const parsed = JSON.parse(readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8')) as Record<string, unknown>;

    // **`schema` is excluded by name, and the exclusion is checked rather than assumed.** It
    // is a fixed literal owned by this module (`sams.broker.diagnostics/1`) whose slash is a
    // version separator, not a path. Excluding it without pinning it would let any future
    // string value hide behind the same exemption.
    expect(parsed.schema).toBe(DIAGNOSTICS_SCHEMA);

    const pathish = Object.entries(parsed)
      .filter(([k]) => k !== 'schema')
      .filter(([, v]) => typeof v === 'string' && /[\\/]/u.test(v))
      .map(([k]) => k);
    // `endpoint` is a `\\.\pipe\` name, not a filesystem path, and §4.3 records that the pipe
    // namespace is enumerable and the name is not a secret. `runtimeDirectory` is `R` — the
    // one content-free directory class §13.1a(J) newly permits. Anything else appearing here
    // — a cache root, a model artefact, a worker entry — fails this arm.
    expect(pathish.sort()).toEqual(['endpoint', 'runtimeDirectory']);
  });

  test('the record fits §4.8 item 10\u2019s "deliberately small"', () => {
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');
    for (let i = 0; i < DIAGNOSTICS_EVENT_CAPACITY; i += 1) claim.writer.note('supervisor', 'worker_failed');
    const write = claim.writer.flush();
    expect(write.status).toBe('written');
    if (write.status === 'written') expect(write.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
  });
});
