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
  DIAGNOSTICS_COUNTER_KEYS,
  DIAGNOSTICS_DROP_COUNT_CAP,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_EVENT_CAPACITY,
  DIAGNOSTICS_FILE,
  DIAGNOSTICS_KEYS,
  DIAGNOSTICS_MAX_BYTES,
  DIAGNOSTICS_REQUIRED_KEYS,
  DIAGNOSTICS_SCHEMA,
  DIAGNOSTICS_TOLERATED_KEYS,
  GENERATION_TRANSITION_CAPACITY,
  GENERATION_TRANSITION_REASONS,
  WORKER_EXIT_CLASSES,
  appendTransition,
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
  type GenerationTransition,
  type WorkerExitCodes,
} from '../../src/embedding/broker/diagnostics.js';
import {
  DIAGNOSTICS_COUNT_DEBOUNCE_MS,
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_BAD_PROFILE,
  EXIT_WORKER_CLEAN,
  EXIT_WORKER_FATAL,
  EXIT_WORKER_PROTOCOL,
  TREE_TERMINATION_EXIT_CODE,
} from '../../src/embedding/broker/constants.js';
import type { RuntimeDirectoryBranch } from '../../src/embedding/broker/discovery.js';
import type { FailureReason } from '../../src/embedding/broker/protocol.js';
import { createFlushDebouncer, type SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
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

/**
 * §7.2c's counters, as a snapshot half.
 *
 * **Seven distinct values, deliberately.** A shared constant would let a `observe` that mapped
 * every counter onto one field — or a validator that checked one and ignored six — pass every
 * arm below. The numbers are otherwise arbitrary; only their pairwise inequality is load-bearing.
 */
const COUNTERS = {
  connectionsAdmitted: 9,
  connectionsLive: 3,
  preHandshakeLive: 2,
  peakLive: 5,
  capRefusals: 7,
  busyFramesDelivered: 6,
  handshakeTimeouts: 4,
  // Mid-window patch 2's eighth. Distinct from the seven above on the same reasoning: a
  // pairwise-equal set would let an `observe` that folded two counters into one field pass.
  framesObserved: 11,
} as const;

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
      gpu_service_failed: true, gpu_recovery_wait: true,
      frame_observed: true, handshake_failed: true, connection_admitted: true,
      duplicate_connection_refused: true, pre_handshake_cap_refused: true,
      handshake_deadline_closed: true, endpoint_published: true, endpoint_refused: true,
      worker_custody_deadline: true, worker_crashed: true, worker_failed: true,
      worker_replacement_started: true, worker_start_failed: true,
      gpu_replacement_retried: true, gpu_posture_latched: true,
      gpu_replacement_refused: true, gpu_fallback_cpu: true,
      generation_pair_retained: true, retirement_deferred: true, worker_unavailable: true,
      worker_spawned: true, worker_adopted: true, nesting_failure: true, worker_trim_failed: true,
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
    const coverage: Record<Exclude<FailureReason, 'input_refused'>, true> = {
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
      ...COUNTERS,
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
    // §7.2c — the counters travel the same route, and each carries a DISTINCT value. A shared
    // number would let a snapshot that mapped every counter onto one field pass this arm.
    expect(read.record.connectionsAdmitted).toBe(9);
    expect(read.record.connectionsLive).toBe(3);
    expect(read.record.preHandshakeLive).toBe(2);
    expect(read.record.peakLive).toBe(5);
    expect(read.record.capRefusals).toBe(7);
    expect(read.record.busyFramesDelivered).toBe(6);
    expect(read.record.handshakeTimeouts).toBe(4);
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
      ...COUNTERS,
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

/* ------------------------------------------------------------------------- */
/* 7. Phase D §7.2c — the connection counters                                 */
/* ------------------------------------------------------------------------- */

/**
 * The mid-window patch of 2026-09-06, and what each arm here is answering.
 *
 * Field reading 1 found `R/diagnostics` byte-identical across 13:06–13:20 **including across a
 * served probe connection**, because the record was written only on generation and availability
 * events. Live concurrency — observable 7, and the `BACKGROUND_CLIENT_WAIT_MS` re-adjudication's
 * data source — was unobservable from the one artefact that survives the supervisor.
 *
 * Three properties had to hold and each is separable:
 *
 * 1. **The schema carries the counts**, and carries them as seven distinct facts rather than
 *    one number wearing seven names.
 * 2. **A previous generation's record is still readable.** A running supervisor keeps the code
 *    it loaded, so a generation-1 eighteen-key record is exactly what an operator holds while
 *    this build's reader is what reads it. Under a single exact key-set rule that record reads
 *    `malformed`, which is this module's strongest statement — reserved for *"believe no field
 *    here"* — and it would destroy the artefact §13.1a(J) is paid for in the situation it was
 *    bought for.
 * 3. **The tolerance is confined to absence.** An unknown key, a missing REQUIRED key, and a
 *    present-but-corrupt counter must all still fail closed, or (2) has quietly become
 *    "accept anything."
 */
describe('CP-063 Phase D §7.2c — the record carries live connection counts', () => {
  test('the key set is 18 required + 8 counters + 1 log = 27, and the lists are disjoint', () => {
    // The count is normative in the CP (§7.2b, §13.5.1, freeze row 5 all say "17 keys"), so
    // this arm is where the divergence is stated in executable form: 17 in the CP, 18 at
    // Stage B, 25 at Phase D patch 1, 27 at patch 2. Owed at Rev 51.
    expect(DIAGNOSTICS_REQUIRED_KEYS).toHaveLength(18);
    expect(DIAGNOSTICS_COUNTER_KEYS).toHaveLength(8);
    expect(DIAGNOSTICS_TOLERATED_KEYS).toHaveLength(9);
    expect(DIAGNOSTICS_KEYS).toHaveLength(27);

    // The transition log is tolerated but is NOT a counter — it reads `[]` where a counter
    // reads `null`, and a list that had leaked into the counter set would be checked by
    // `isNullableCount` and rejected on every write.
    expect(DIAGNOSTICS_TOLERATED_KEYS).toContain('generationTransitions');
    expect(DIAGNOSTICS_COUNTER_KEYS as readonly string[]).not.toContain('generationTransitions');

    // Disjoint, and every key accounted for exactly once. A counter that duplicated a required
    // key would make the write-mode requirement vacuous for it.
    const required = new Set<string>(DIAGNOSTICS_REQUIRED_KEYS);
    for (const k of DIAGNOSTICS_TOLERATED_KEYS) expect(required.has(k)).toBe(false);
    expect(new Set(DIAGNOSTICS_KEYS).size).toBe(27);

    // The record a fresh elector writes is exactly this set — the schema and the constant
    // cannot drift, which is what a bare length assertion would leave open.
    expect(Object.keys(initialDiagnostics(ISSUANCE)).sort()).toEqual([...DIAGNOSTICS_KEYS].sort());
  });

  test('an elector\u2019s record reports the counters as NOT ESTABLISHED, never as zero', () => {
    // `null` and `0` are different claims: the first says no supervisor has flushed, the second
    // says a supervisor flushed and had no connections. An elector has admitted nothing and
    // counted nothing, so a `0` here would be the record asserting an idle broker on behalf of
    // a supervisor that has not yet claimed it.
    const record = initialDiagnostics(ISSUANCE);
    for (const k of DIAGNOSTICS_COUNTER_KEYS) expect(record[k]).toBeNull();
  });

  /** A record as a PREVIOUS generation wrote it: the eighteen Stage-B keys and no counters. */
  const previousGenerationRecord = (): Record<string, unknown> => {
    const full = initialDiagnostics(ISSUANCE) as unknown as Record<string, unknown>;
    const old: Record<string, unknown> = {};
    for (const k of DIAGNOSTICS_REQUIRED_KEYS) old[k] = full[k];
    return old;
  };

  test('a PREVIOUS-GENERATION record reads ok, with every counter absent rather than NaN', () => {
    const dir = freshDir();
    const old = previousGenerationRecord();

    // The premise, checked rather than assumed: this really is an eighteen-key record. Without
    // it the arm below could be reading a full record and establishing nothing.
    const bytes = JSON.stringify(old);
    expect(Object.keys(old)).toHaveLength(18);
    for (const k of DIAGNOSTICS_COUNTER_KEYS) expect(bytes).not.toContain(k);

    writeFileSync(join(dir, DIAGNOSTICS_FILE), bytes);
    const read = readDiagnostics(dir);
    expect(read.status, 'a generation-1 record must remain readable by a generation-2 reader').toBe('ok');
    if (read.status !== 'ok') return;

    for (const k of DIAGNOSTICS_COUNTER_KEYS) {
      expect(read.record[k]).toBeNull();
      // The specific hazard a `??`-shaped read or an arithmetic default would produce. `null`
      // is falsy and `NaN` is falsy, so a `toBeFalsy()` would have accepted both.
      expect(Number.isNaN(read.record[k] as unknown as number)).toBe(false);
    }
    // The rest of the record is intact — the tolerance did not cost the fields it carried.
    expect(read.record.endpoint).toBe(ISSUANCE.endpoint);
    expect(read.record.supervisorGeneration).toBe(7);
    expect(read.record.runtimeDirectoryBranch).toBe('xdg_state_home');
  });

  test('CONTROL: the tolerance is ABSENCE only — unknown, missing-required and corrupt still fail closed', () => {
    // Without these three the arm above is satisfied by a validator that accepts everything,
    // which is the same class of defect as an assertion that cannot fail.
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      [
        'an UNKNOWN key is still refused',
        { ...previousGenerationRecord(), connectionsWibble: 1 },
        'key set',
      ],
      [
        'a missing REQUIRED key is still refused',
        (() => { const o = previousGenerationRecord(); delete o.workerBinding; return o; })(),
        'key set',
      ],
      [
        'a counter that is PRESENT but not a count is refused, by its own name',
        { ...previousGenerationRecord(), capRefusals: -1 },
        'capRefusals',
      ],
      [
        'a counter that is PRESENT but carries text is refused, by its own name',
        { ...previousGenerationRecord(), peakLive: 'search_document: leaked' },
        'peakLive',
      ],
      [
        'a counter that is PRESENT but fractional is refused',
        { ...previousGenerationRecord(), connectionsLive: 1.5 },
        'connectionsLive',
      ],
    ];

    for (const [why, body, detail] of cases) {
      const dir = freshDir();
      writeFileSync(join(dir, DIAGNOSTICS_FILE), JSON.stringify(body));
      const read = readDiagnostics(dir);
      expect(read.status, why).toBe('malformed');
      if (read.status === 'malformed') expect(read.detail, why).toBe(detail);
    }
  });

  test('a PRESENT counter is honoured — the tolerance is not "ignore the counters"', () => {
    // The confusable negative for the arm two above: a validator that simply dropped the seven
    // keys would also report `null` for a record that carried real values.
    const dir = freshDir();
    writeFileSync(join(dir, DIAGNOSTICS_FILE),
      JSON.stringify({ ...previousGenerationRecord(), ...COUNTERS }));
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.record.connectionsAdmitted).toBe(9);
    expect(read.record.peakLive).toBe(5);
    expect(read.record.busyFramesDelivered).toBe(6);
  });

  test('the WRITE requires all 27 — a counter-less record only a cast could produce is refused', () => {
    // The write is strict where the read is tolerant, and the asymmetry is the point: this
    // build knows every key, so a record it emits without one is a defect here rather than an
    // older generation's honest output. Pass 3's lesson, applied in the direction it was
    // learned — validate the bytes about to be written.
    const dir = freshDir();
    const good = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, good).status).toBe('written');

    const stripped = previousGenerationRecord() as unknown as DiagnosticsRecord;
    const refusal = writeDiagnostics(dir, stripped);
    expect(refusal.status).toBe('refused');
    if (refusal.status === 'refused') expect(refusal.reason).toBe('invalid_record');

    // The previous record survives intact, and the refusal was about the missing keys rather
    // than about this directory refusing a second write.
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record).toEqual(good);
    expect(writeDiagnostics(dir, { ...good, updatedAtMs: 9_999 }).status).toBe('written');
  });

  test('§13.5.1 — a counter cannot carry text, and the refusal precedes the disk', () => {
    // The B4 scan over the NEW fields. Every counter is `number | null` at the type level, so
    // this is reachable only by a cast — which is exactly how the adversarial scan reached
    // `workerBinding` before the write-side validator existed.
    const dir = freshDir();
    const good = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, good).status).toBe('written');

    const NEEDLE = 'search_document: real user text';
    for (const k of DIAGNOSTICS_COUNTER_KEYS) {
      const smuggled = { ...good, [k]: NEEDLE } as unknown as DiagnosticsRecord;
      const refusal = writeDiagnostics(dir, smuggled);
      expect(refusal.status, k).toBe('refused');
      if (refusal.status === 'refused') expect(refusal.reason, k).toBe('invalid_record');
      expect(readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8')).not.toContain(NEEDLE);
    }

    // CALIBRATION: the same write with legitimate counters succeeds, so the refusals above are
    // about the smuggled values and not about these keys being rejected wholesale.
    expect(writeDiagnostics(dir, { ...good, ...COUNTERS }).status).toBe('written');
    const bytes = readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8');
    expect(bytes).toContain('peakLive');
    expect(bytes).not.toContain(NEEDLE);
  });

  test('a full record WITH counters and a saturated ring still fits §4.8 item 10', () => {
    // Seven more keys against a 4 KiB cap. The bound is a real bound (rotation is reachable),
    // so the question is whether the ordinary case now rotates — which would make an operator's
    // lifecycle history a casualty of the counters.
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');
    for (let i = 0; i < DIAGNOSTICS_EVENT_CAPACITY; i += 1) claim.writer.note('supervisor', 'worker_failed');
    claim.writer.observe({
      workerBinding: 'webgpu/fp16', hostLogicalProcessors: 32, stderrBytes: 1_048_576,
      stderrOverflow: true, lastWorkerExitClass: 'terminal_guard',
      lastAvailabilityReason: 'model_unavailable', ...COUNTERS,
    });
    const write = claim.writer.flush();
    expect(write.status).toBe('written');
    if (write.status !== 'written') return;
    expect(write.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    // Nothing was rotated: the counters did not push an ordinary record into the abnormal path.
    expect(write.eventsDropped).toBe(0);
  });
});

/* ------------------------------------------------------------------------- */
/* 8. Phase D §7.2c — the debounce that decides WHEN the record is written    */
/* ------------------------------------------------------------------------- */

/**
 * A controllable clock and scheduler.
 *
 * The debounce is a **timing rule**, and a timing rule driven through real timers is a race
 * dressed as an arm: a burst asserted with `setTimeout` passes or fails on the runner's load.
 * `createFlushDebouncer` takes both seams for exactly this reason, and production passes
 * neither.
 */
function fakeClock(): {
  nowMs: () => number;
  schedule: (fn: () => void, ms: number) => { cancel: () => void };
  advance: (ms: number) => void;
  armed: () => number;
} {
  interface Entry { at: number; fn: () => void; cancelled: boolean }
  const pending: Entry[] = [];
  let now = 1_000_000;
  return {
    nowMs: () => now,
    schedule: (fn, ms) => {
      const entry: Entry = { at: now + ms, fn, cancelled: false };
      pending.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    },
    advance: (ms) => {
      now += ms;
      for (const e of [...pending]) {
        if (e.cancelled) { pending.splice(pending.indexOf(e), 1); continue; }
        if (e.at <= now) { pending.splice(pending.indexOf(e), 1); e.fn(); }
      }
    },
    armed: () => pending.filter((e) => !e.cancelled).length,
  };
}

describe('CP-063 Phase D §7.2c — leading edge plus trailing write', () => {
  const WINDOW = 250;

  test('the pinned window is the one the composition root runs', () => {
    // The literal pin, so a constant edited to a different number fails here rather than
    // silently moving every arm below that derives its input from it.
    expect(DIAGNOSTICS_COUNT_DEBOUNCE_MS).toBe(250);
  });

  test('the FIRST change after a quiet period writes immediately', () => {
    // The leading edge. Without it a supervisor that admits one client and is then killed
    // leaves a record that never mentions it — reading 1's defect at a smaller scale.
    const clock = fakeClock();
    let writes = 0;
    const d = createFlushDebouncer({
      nowMs: clock.nowMs, flush: () => { writes += 1; }, windowMs: WINDOW, schedule: clock.schedule,
    });
    d.request();
    expect(writes, 'the first change must not wait for a window').toBe(1);
    expect(clock.armed()).toBe(0);
  });

  test('a BURST of 20 inside one window costs exactly two writes, and the last state reaches the file', () => {
    // The arm the patch was written for. A real supervisor's counters are simulated by a
    // closure the flush reads, so "the final counters are exact" is established by what the
    // last write CARRIED rather than by the write count alone.
    const clock = fakeClock();
    let connections = 0;
    const written: number[] = [];
    const d = createFlushDebouncer({
      nowMs: clock.nowMs,
      flush: () => { written.push(connections); },
      windowMs: WINDOW,
      schedule: clock.schedule,
    });

    for (let i = 0; i < 20; i += 1) {
      connections += 1;
      d.request();
      clock.advance(5); // 20 connects spread over 100 ms — inside one 250 ms window
    }

    // Only the leading write has happened; nineteen changes are covered by one armed trailing
    // write. Re-arming per event is what would turn this into 20 writes, or into a delay a
    // steady stream never ends.
    expect(written).toEqual([1]);
    expect(clock.armed(), 'one trailing write, not nineteen').toBe(1);

    clock.advance(WINDOW);
    expect(written.length, 'a burst of any size costs two writes per window').toBe(2);
    expect(written[1], 'the trailing write must carry the FINAL state, not the first').toBe(20);
    expect(clock.armed()).toBe(0);
  });

  test('a STEADY stream is written once per window — the record is never starved', () => {
    // **What this arm establishes, stated precisely, because two guesses about it were wrong.**
    //
    // It establishes the *cadence* a busy broker's record is written at: once per window under
    // unbroken traffic, never once per event, and always with a current count. That is a real
    // operator-facing property — a record that went stale while the broker was at its busiest
    // would be useless exactly when it is needed.
    //
    // It does **not** discriminate the trailing timer's anchoring, and the mutation pass is
    // what settled that. Four variants were driven — guard present/absent × anchored to the
    // last write / to now — and all four pass here, because the leading-edge check
    // (`elapsed >= windowMs` → write synchronously) fires on some request in every window
    // regardless of what the timer does. Starvation is impossible in all four.
    //
    // The load-bearing half of the debounce is the trailing timer, and the arm that catches
    // its removal is the BURST arm above: a burst that ends mid-window leaves its final counts
    // unwritten without it. This arm and that one are therefore not variants of one check.
    const clock = fakeClock();
    let connections = 0;
    const written: number[] = [];
    const d = createFlushDebouncer({
      nowMs: clock.nowMs,
      flush: () => { written.push(connections); },
      windowMs: WINDOW,
      schedule: clock.schedule,
    });

    // 400 changes at 5 ms — 2,000 ms of unbroken traffic, eight windows' worth.
    for (let i = 0; i < 400; i += 1) {
      connections += 1;
      d.request();
      clock.advance(5);
    }

    // One leading write plus one per window: bounded staleness under load, in both directions.
    expect(written.length, 'a steady stream must keep reaching the file').toBeGreaterThanOrEqual(8);
    expect(written.length, 'and must not write per event').toBeLessThanOrEqual(10);

    // Monotone and current: each write carries a strictly later count than the last, and the
    // final one is within a window of the true value. A debouncer that wrote stale snapshots
    // would satisfy the count assertions above and fail here.
    for (let i = 1; i < written.length; i += 1) expect(written[i]!).toBeGreaterThan(written[i - 1]!);
    expect(connections - written.at(-1)!, 'the record must lag by at most one window').toBeLessThanOrEqual(WINDOW / 5);
  });

  test('CONTROL: changes spread ACROSS windows are written individually, not coalesced', () => {
    // The confusable negative. Without it, "two writes for twenty changes" is equally satisfied
    // by a debouncer that writes twice and then never again.
    const clock = fakeClock();
    let writes = 0;
    const d = createFlushDebouncer({
      nowMs: clock.nowMs, flush: () => { writes += 1; }, windowMs: WINDOW, schedule: clock.schedule,
    });
    for (let i = 0; i < 4; i += 1) { d.request(); clock.advance(WINDOW); }
    expect(writes).toBe(4);
  });

  test('an IMMEDIATE flush writes at once and cancels the pending trailing write', () => {
    // A lifecycle flush — `worker_ready`, `worker_crashed`, teardown — must not be delayed by a
    // connection debounce, and having written the current counts it must not leave a second
    // write armed to publish them again.
    const clock = fakeClock();
    const written: string[] = [];
    let state = 'a';
    const d = createFlushDebouncer({
      nowMs: clock.nowMs, flush: () => { written.push(state); }, windowMs: WINDOW, schedule: clock.schedule,
    });

    d.request();                       // leading write: 'a'
    clock.advance(10);
    state = 'b'; d.request();          // arms the trailing write
    expect(clock.armed()).toBe(1);

    state = 'c'; d.immediate();        // the lifecycle point
    expect(written).toEqual(['a', 'c']);
    expect(clock.armed(), 'the trailing write it superseded must be cancelled').toBe(0);

    // And the window is reset by it, so the next change is not a leading edge.
    clock.advance(10);
    state = 'd'; d.request();
    expect(written).toEqual(['a', 'c']);
    expect(clock.armed()).toBe(1);
    clock.advance(WINDOW);
    expect(written).toEqual(['a', 'c', 'd']);
  });

  test('the DEFAULT window is the constant, and the default scheduler is a real timer', async () => {
    // The two seams are test-only overrides; production supplies neither. An arm that only ever
    // drove the injected pair would establish nothing about what the supervisor runs.
    let writes = 0;
    const d = createFlushDebouncer({ nowMs: () => Date.now(), flush: () => { writes += 1; } });
    d.request();
    expect(writes).toBe(1);
    d.request();
    expect(writes, 'the second change is inside the default window').toBe(1);
    await new Promise((r) => { setTimeout(r, DIAGNOSTICS_COUNT_DEBOUNCE_MS + 150); });
    expect(writes, 'the real trailing timer must fire').toBe(2);
  }, 5_000);
});

/* ------------------------------------------------------------------------- */
/* 9. Phase D mid-window patch 2 — the generation transition log              */
/* ------------------------------------------------------------------------- */

/**
 * **The defect, stated as the reading found it.** Reading 1b caught the broker on generation 3
 * with two transitions behind it, between 12:58 and 14:07, whose reasons were *unrecoverable*:
 * `R/generations` is a counter. Idle retirement, a monitor's custody kill, a client-observed
 * vanish and the launching parent's exit are four diagnoses with four remedies, and the one
 * artefact that outlives the supervisor could not tell them apart.
 *
 * Three properties carry the repair, and they fail independently:
 *
 * 1. **The log survives the generation that wrote it.** Every other field is reset by
 *    `initialDiagnostics`; this one is carried. A log that reset would answer *"why did this
 *    generation start"* and never *"why did the last one end."*
 * 2. **A killed predecessor still produces a record.** It cannot write its own end, so the
 *    successor writes what it can — `repair_by_client` where the elector did the killing and
 *    genuinely knows, `unknown` otherwise, carrying the predecessor's last worker exit class.
 * 3. **The bound cannot be consumed by routine noise.** Eight slots shared with worker-level
 *    transitions would be emptied by a crash loop, which is the flooding this patch exists to
 *    remove, reintroduced one field over.
 */
describe('CP-063 Phase D patch 2 — R/generations was a counter; this is the log', () => {
  const T = (over: Partial<GenerationTransition> = {}): GenerationTransition => ({
    generation: 1, atMs: 1_000, reason: 'crash', ...over,
  });

  test('the vocabulary is closed, and every reason a writer emits is a member', () => {
    // A `tsc` assertion would not reach this: the reasons are written as string literals at
    // sites in two other modules, so a typo there is a type error only because the parameter
    // is typed — which is exactly what this restates in executable form for the RECORD.
    expect(new Set(GENERATION_TRANSITION_REASONS).size).toBe(GENERATION_TRANSITION_REASONS.length);
    for (const r of ['elected', 'idle_retirement', 'failure_bound', 'repair_by_client',
      'custody_deadline', 'crash', 'terminal_guard', 'replaced_gpu_retry',
      'replaced_cpu_latch', 'unknown'] as const) {
      expect(GENERATION_TRANSITION_REASONS).toContain(r);
    }
    // `parent_exit` is a member with NO writer in this build, and that is deliberate and
    // documented on the constant. Pinned here so its unwritten status is a stated fact rather
    // than something a later reader infers from an empty field — the dead-knob failure this
    // project has already recorded once.
    expect(GENERATION_TRANSITION_REASONS).toContain('parent_exit');
  });

  test('the list is bounded at 8 — a ninth evicts the OLDEST, never the newest', () => {
    let list: readonly GenerationTransition[] = [];
    for (let g = 1; g <= GENERATION_TRANSITION_CAPACITY; g += 1) list = appendTransition(list, T({ generation: g }));
    expect(list).toHaveLength(8);
    expect(list[0]!.generation).toBe(1);

    list = appendTransition(list, T({ generation: 9 }));
    expect(list).toHaveLength(8);
    // The direction is the whole point: the question is what happened MOST recently, so
    // dropping the newest would answer the opposite one.
    expect(list[0]!.generation, 'the oldest goes').toBe(2);
    expect(list.at(-1)!.generation, 'the newest stays').toBe(9);
  });

  test('a consecutive DUPLICATE is suppressed, and a differing field is not', () => {
    // Why this guard exists: §4.10 permits crash episodes to repeat, and eight identical
    // `crash` entries would evict every generation entry from the list — the `eventsDropped:
    // 265` flooding reintroduced one field over. The multiplicity is the event ring's to carry,
    // and the ring now has room for it.
    let list: readonly GenerationTransition[] = [];
    for (let i = 0; i < 20; i += 1) list = appendTransition(list, T({ reason: 'crash' }));
    expect(list, 'twenty identical crashes are one entry').toHaveLength(1);

    // CONFUSABLE NEGATIVE: the comparison is over every field, not just the reason. A second
    // crash that carried a different exit class is a different fact and must survive — without
    // this the guard would be silently discarding real changes of state.
    list = appendTransition(list, T({ reason: 'crash', exitClass: 'terminal_guard' }));
    expect(list, 'a differing exitClass is a new fact').toHaveLength(2);
    list = appendTransition(list, T({ reason: 'crash', generation: 2 }));
    expect(list, 'a differing generation is a new fact').toHaveLength(3);

    // And it is CONSECUTIVE-only: an interleaved repeat is genuinely a second occurrence.
    list = appendTransition(list, T({ reason: 'crash', exitClass: 'terminal_guard' }));
    expect(list).toHaveLength(4);
  });

  test('an elector\u2019s record carries `elected`, and the elector writes NO pid', () => {
    const record = initialDiagnostics(ISSUANCE);
    expect(record.generationTransitions).toHaveLength(1);
    const [entry] = record.generationTransitions;
    expect(entry!.reason).toBe('elected');
    expect(entry!.generation, 'the NEW generation').toBe(ISSUANCE.supervisorGeneration);
    expect(entry!.atMs).toBe(ISSUANCE.nowMs);
    // The privacy boundary, asserted rather than assumed. An elector is a client — an OpenCode
    // instance — and its pid is precisely the class `byPid` excludes. The supervisor writes its
    // own; this writer structurally cannot.
    expect(entry!.byPid).toBeUndefined();
  });

  test('the log is CARRIED across a generation — the property the rest of the record lacks', () => {
    // The load-bearing arm. Without the carry-forward the log answers "why did this generation
    // start" and never "why did the last one end", which is reading 1b's actual question.
    const gen2 = initialDiagnostics({ ...ISSUANCE, supervisorGeneration: 2, nowMs: 2_000 });
    // Generation 2 runs, and retires cleanly, recording its own end.
    const afterRetire = appendTransition(gen2.generationTransitions, {
      generation: 2, atMs: 2_500, reason: 'idle_retirement', byPid: 4_242,
    });

    const gen3 = initialDiagnostics({
      ...ISSUANCE,
      supervisorGeneration: 3,
      nowMs: 3_000,
      priorTransitions: afterRetire,
      priorGeneration: 2,
      priorWorkerExitClass: 'clean',
    });

    expect(gen3.generationTransitions.map((t) => [t.generation, t.reason])).toEqual([
      [2, 'elected'], [2, 'idle_retirement'], [3, 'elected'],
    ]);
    // CONTROL: the predecessor recorded its OWN end, so no `unknown` was synthesized over it.
    // Without this gate a clean retirement would also be reported as unexplained.
    expect(gen3.generationTransitions.some((t) => t.reason === 'unknown')).toBe(false);
    // Every other field IS reset — the asymmetry is the feature, not an oversight.
    expect(gen3.events).toEqual([]);
    for (const k of DIAGNOSTICS_COUNTER_KEYS) expect(gen3[k]).toBeNull();
  });

  test('a KILLED predecessor still gets an account — `unknown` plus its last known state', () => {
    // The case reading 1b actually hit: the generation was gone and had written nothing. The
    // successor is the only participant left, so it records the transition it can see and the
    // one fact it can still read.
    const gen2 = initialDiagnostics({ ...ISSUANCE, supervisorGeneration: 2, nowMs: 2_000 });
    const gen3 = initialDiagnostics({
      ...ISSUANCE,
      supervisorGeneration: 3,
      nowMs: 3_000,
      priorTransitions: gen2.generationTransitions,
      priorGeneration: 2,
      priorWorkerExitClass: 'monitor_terminated',
    });

    expect(gen3.generationTransitions.map((t) => [t.generation, t.reason])).toEqual([
      [2, 'elected'], [2, 'unknown'], [3, 'elected'],
    ]);
    // The predecessor's last known state, which is frequently the only surviving evidence of
    // why it is gone — here, that its worker had been terminated by a monitor.
    expect(gen3.generationTransitions[1]!.exitClass).toBe('monitor_terminated');
  });

  test('a predecessor this caller REPAIRED is recorded as such, because the caller knows', () => {
    // `heldLock !== undefined` IS §4.11.3, established structurally rather than inferred: a
    // caller handing in a lease has already obtained a tree-liveness result and terminated the
    // tree. So on this one path the predecessor did not merely vanish — this client killed it,
    // and no other election path can say so.
    const gen2 = initialDiagnostics({ ...ISSUANCE, supervisorGeneration: 2, nowMs: 2_000 });
    const repaired = initialDiagnostics({
      ...ISSUANCE,
      supervisorGeneration: 3,
      nowMs: 3_000,
      priorTransitions: gen2.generationTransitions,
      priorGeneration: 2,
      priorRepairedByCaller: true,
    });
    expect(repaired.generationTransitions.map((t) => t.reason)).toEqual(['elected', 'repair_by_client', 'elected']);

    // CONFUSABLE NEGATIVE: the identical election WITHOUT the lease records `unknown`. Without
    // this the arm above is satisfied by a build that stamps `repair_by_client` on every
    // predecessor, which would assert a killing that never happened.
    const ordinary = initialDiagnostics({
      ...ISSUANCE,
      supervisorGeneration: 3,
      nowMs: 3_000,
      priorTransitions: gen2.generationTransitions,
      priorGeneration: 2,
      priorRepairedByCaller: false,
    });
    expect(ordinary.generationTransitions.map((t) => t.reason)).toEqual(['elected', 'unknown', 'elected']);
  });

  test('a FIRST election synthesizes nothing — there is no predecessor to explain', () => {
    // The `none` branch. Without it, a fresh `R` would report a phantom generation 0 that never
    // existed, which is worse than silence: it is a fabricated history.
    const first = initialDiagnostics({ ...ISSUANCE, priorGeneration: null, priorTransitions: [] });
    expect(first.generationTransitions.map((t) => t.reason)).toEqual(['elected']);
  });

  test('a PATCH-1 record reads ok, with the log EMPTY rather than malformed', () => {
    // The same argument the counters' tolerance rests on, one patch later: a supervisor keeps
    // the code it loaded, so a 25-key patch-1 record is exactly what an operator holds while
    // this build's reader reads it. Condemning it would destroy the artefact in the situation
    // the artefact was bought for.
    const dir = freshDir();
    const full = initialDiagnostics(ISSUANCE) as unknown as Record<string, unknown>;
    const patch1: Record<string, unknown> = {};
    for (const k of DIAGNOSTICS_REQUIRED_KEYS) patch1[k] = full[k];
    for (const k of DIAGNOSTICS_COUNTER_KEYS) if (k !== 'framesObserved') patch1[k] = 3;

    // The premise, checked rather than assumed: this really is a 25-key record with neither
    // patch-2 key. Without it the arm could be reading a full record and establishing nothing.
    expect(Object.keys(patch1)).toHaveLength(25);
    expect(JSON.stringify(patch1)).not.toContain('generationTransitions');
    expect(JSON.stringify(patch1)).not.toContain('framesObserved');

    writeFileSync(join(dir, DIAGNOSTICS_FILE), JSON.stringify(patch1));
    const read = readDiagnostics(dir);
    expect(read.status, 'a patch-1 record must remain readable').toBe('ok');
    if (read.status !== 'ok') return;
    // `[]` for the log and `null` for the counter — the two defaults differ, and they differ
    // for a reason: a counter's `0` would be a measurement the record never made, while an
    // empty list and an absent one make the same true claim.
    expect(read.record.generationTransitions).toEqual([]);
    expect(read.record.framesObserved).toBeNull();
    // The patch-1 counters survive intact: the tolerance did not cost the fields it carried.
    expect(read.record.capRefusals).toBe(3);
  });

  test('CONTROL: a PRESENT log that is malformed fails closed, by its own name', () => {
    // Without these the tolerance above is satisfied by a validator that ignores the key —
    // which would let a fabricated generation history through unexamined.
    const base = (): Record<string, unknown> => initialDiagnostics(ISSUANCE) as unknown as Record<string, unknown>;
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['not a list at all', { generation: 1, atMs: 1, reason: 'crash' }],
      ['an UNKNOWN key inside an entry', [{ generation: 1, atMs: 1, reason: 'crash', note: 'x' }]],
      ['a MISSING required key', [{ generation: 1, reason: 'crash' }]],
      ['a reason OUTSIDE the closed vocabulary', [{ generation: 1, atMs: 1, reason: 'vanished' }]],
      ['an exitClass outside ITS vocabulary', [{ generation: 1, atMs: 1, reason: 'crash', exitClass: 'nope' }]],
      ['a byPid of zero — never a real process', [{ generation: 1, atMs: 1, reason: 'crash', byPid: 0 }]],
      ['a fractional generation', [{ generation: 1.5, atMs: 1, reason: 'crash' }]],
      ['a list OVER the bound', Array.from({ length: 9 }, () => ({ generation: 1, atMs: 1, reason: 'crash' }))],
    ];
    for (const [why, value] of cases) {
      const dir = freshDir();
      writeFileSync(join(dir, DIAGNOSTICS_FILE), JSON.stringify({ ...base(), generationTransitions: value }));
      const read = readDiagnostics(dir);
      expect(read.status, why).toBe('malformed');
      if (read.status === 'malformed') expect(read.detail, why).toBe('generationTransitions');
    }

    // CALIBRATION: the same record with a WELL-FORMED log reads ok, so the refusals above are
    // about the values and not about this key being rejected wholesale.
    const ok = freshDir();
    writeFileSync(join(ok, DIAGNOSTICS_FILE), JSON.stringify({
      ...base(),
      generationTransitions: [{ generation: 4, atMs: 9, reason: 'idle_retirement', byPid: 77 }],
    }));
    const good = readDiagnostics(ok);
    expect(good.status).toBe('ok');
    if (good.status === 'ok') expect(good.record.generationTransitions[0]!.byPid).toBe(77);
  });

  test('\u00a713.5.1 — a transition cannot carry text, and the refusal precedes the disk', () => {
    // The B4 scan over patch 2's field. Every member is a number or a member of a frozen list
    // at the type level, so this is reachable only by a cast — which is exactly how the
    // adversarial scan reached `workerBinding` before the write-side validator existed.
    const dir = freshDir();
    const good = initialDiagnostics(ISSUANCE);
    expect(writeDiagnostics(dir, good).status).toBe('written');

    const NEEDLE = 'search_document: real user text';
    const smuggles: readonly Record<string, unknown>[] = [
      { generation: 1, atMs: 1, reason: NEEDLE },
      { generation: 1, atMs: 1, reason: 'crash', exitClass: NEEDLE },
      { generation: NEEDLE, atMs: 1, reason: 'crash' },
      { generation: 1, atMs: 1, reason: 'crash', detail: NEEDLE },
    ];
    for (const entry of smuggles) {
      const smuggled = { ...good, generationTransitions: [entry] } as unknown as DiagnosticsRecord;
      const refusal = writeDiagnostics(dir, smuggled);
      expect(refusal.status, JSON.stringify(entry)).toBe('refused');
      if (refusal.status === 'refused') expect(refusal.reason).toBe('invalid_record');
      expect(readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8')).not.toContain(NEEDLE);
    }

    // CALIBRATION: a legitimate transition writes, so the refusals are about the smuggled
    // values rather than about this key being rejected wholesale.
    const legit = writeDiagnostics(dir, {
      ...good,
      generationTransitions: [{ generation: 1, atMs: 1, reason: 'idle_retirement', byPid: 9 }],
    });
    expect(legit.status).toBe('written');
    const bytes = readFileSync(join(dir, DIAGNOSTICS_FILE), 'utf8');
    expect(bytes).toContain('idle_retirement');
    expect(bytes).not.toContain(NEEDLE);
  });

  test('a FULL record — full ring, full log, all counters — still fits \u00a74.8 item 10', () => {
    // Patch 2 adds up to eight entries to a record already bounded at 4 KiB. If the ordinary
    // saturated case now rotates, an operator's lifecycle history becomes a casualty of the
    // transition log — and worse, `flush()` re-drops the same events every flush, so
    // `eventsDropped` would climb reporting pressure that is not happening.
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');
    for (let i = 0; i < DIAGNOSTICS_EVENT_CAPACITY; i += 1) claim.writer.note('supervisor', 'worker_failed');
    for (let g = 1; g <= GENERATION_TRANSITION_CAPACITY; g += 1) {
      claim.writer.noteTransition({ generation: g, atMs: 1_700_000_000_000, reason: 'custody_deadline', exitClass: 'monitor_terminated', byPid: 65_535 });
    }
    claim.writer.observe({
      workerBinding: 'webgpu/fp16', hostLogicalProcessors: 32, stderrBytes: 1_048_576,
      stderrOverflow: true, lastWorkerExitClass: 'terminal_guard',
      lastAvailabilityReason: 'model_unavailable', ...COUNTERS,
    });
    const write = claim.writer.flush();
    expect(write.status).toBe('written');
    if (write.status !== 'written') return;
    expect(write.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    expect(write.eventsDropped, 'the log must not push an ordinary record into rotation').toBe(0);

    // And the log survived the write intact — a fit that silently trimmed it would satisfy the
    // byte assertion above while destroying what the field is for.
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.generationTransitions).toHaveLength(8);
  });

  test('the last-resort trim spends the ring FIRST, and the log only if that was not enough', () => {
    // The ordering states the retention hierarchy. Driven through `fitDiagnostics` directly,
    // because reaching it through the filesystem would make a size failure and an I/O failure
    // indistinguishable.
    const eight: readonly GenerationTransition[] = Array.from(
      { length: GENERATION_TRANSITION_CAPACITY },
      (_, i) => ({ generation: i + 1, atMs: 1, reason: 'crash' as const }),
    );
    const withPath = (n: number): DiagnosticsRecord => ({
      ...initialDiagnostics({ ...ISSUANCE, runtimeDirectory: `C:\\${'r'.repeat(n)}` }),
      events: [],
      generationTransitions: eight,
    });
    const sizeOf = (r: DiagnosticsRecord): number => Buffer.byteLength(JSON.stringify(r), 'utf8');

    // **The premise this arm needs, DERIVED rather than guessed: a record still over the cap
    // with the ring already empty.** A hand-picked path length is the failure this very arm
    // caught on its first run — 3,000 characters left the record fitting after fifteen of
    // sixteen events, so the second pass was never reached and the assertions below were
    // being satisfied by a code path that never ran. An arm whose success proves nothing
    // about the thing it names is the defect class this suite exists to refuse.
    let pathLen = 3_000;
    while (sizeOf(withPath(pathLen)) <= DIAGNOSTICS_MAX_BYTES && pathLen < 8_000) pathLen += 200;
    expect(
      sizeOf(withPath(pathLen)),
      'the ring-empty record must genuinely still be over the cap, or this arm tests nothing',
    ).toBeGreaterThan(DIAGNOSTICS_MAX_BYTES);

    const stuffed: DiagnosticsRecord = {
      ...withPath(pathLen),
      events: Array.from({ length: DIAGNOSTICS_EVENT_CAPACITY }, () => ({ atMs: 1, source: 'supervisor' as const, event: 'worker_failed' as const })),
    };
    const fitted = fitDiagnostics(stuffed);
    expect(fitted.bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    // Events are spent before the first transition is — the log is the durable spine.
    expect(fitted.record.events).toHaveLength(0);
    expect(fitted.record.generationTransitions.length).toBeLessThan(8);
    // Dropped transitions are NOT counted into `eventsDropped`: that field is the ring's, and
    // a reader diagnosing ring pressure from a number the log contributed to would be reading
    // a fault that did not occur.
    expect(fitted.record.eventsDropped).toBe(DIAGNOSTICS_EVENT_CAPACITY);
  });
});

/* ------------------------------------------------------------------------- */
/* 10. Phase D patch 2 — why `frame_observed` had to leave the ring           */
/* ------------------------------------------------------------------------- */

describe('CP-063 Phase D patch 2 — the ring is a lifecycle history, not a frame log', () => {
  test('CONFUSABLE NEGATIVE: the PRE-CHANGE behaviour evicts every lifecycle event', () => {
    // **What this arm establishes and what it does not.** It reconstructs the old composition
    // root's behaviour — `frame_observed` noted into the ring — and shows that 100 frames
    // destroy the lifecycle history the sixteen slots exist to hold. That is the *necessity*
    // of the exclusion, and it is the field measurement (`eventsDropped: 265` across five
    // connections in 3 m 37 s) reproduced deterministically.
    //
    // It does NOT establish that the production composition root excludes them. That claim is
    // about wiring `tsc` cannot check, and it has its own arm over a real channel in
    // `embedding-broker-lifecycle-process.test.ts`. The pair is what makes the change safe:
    // this one says the exclusion is load-bearing, that one says it is implemented.
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');

    // Three lifecycle events, then ordinary traffic — the real order, since a worker becomes
    // ready before it serves anything.
    claim.writer.note('worker', 'worker_spawned');
    claim.writer.note('worker', 'worker_ready');
    claim.writer.note('supervisor', 'connection_admitted');
    for (let i = 0; i < 100; i += 1) claim.writer.note('supervisor', 'frame_observed');

    const write = claim.writer.flush();
    expect(write.status).toBe('written');
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;

    const events = read.record.events.map((e) => e.event);
    expect(events, 'sixteen slots, all frames').toHaveLength(DIAGNOSTICS_EVENT_CAPACITY);
    expect(new Set(events)).toEqual(new Set(['frame_observed']));
    for (const lost of ['worker_spawned', 'worker_ready', 'connection_admitted']) {
      expect(events, `${lost} is evicted by routine traffic`).not.toContain(lost);
    }
  });

  test('with the exclusion applied, the SAME traffic leaves the lifecycle history intact', () => {
    // The other half of the comparison: identical lifecycle events, identical frame volume,
    // and the frames simply not noted — which is precisely what the composition root now does.
    // Same rig, same order, one variable changed.
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');

    claim.writer.note('worker', 'worker_spawned');
    claim.writer.note('worker', 'worker_ready');
    claim.writer.note('supervisor', 'connection_admitted');
    // 100 frames, counted rather than ringed.
    claim.writer.observe({
      workerBinding: 'webgpu/fp16', hostLogicalProcessors: 32, stderrBytes: 0,
      stderrOverflow: false, lastWorkerExitClass: 'unknown', lastAvailabilityReason: null,
      ...COUNTERS, framesObserved: 100,
    });

    claim.writer.flush();
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;

    expect(read.record.events.map((e) => e.event)).toEqual([
      'worker_spawned', 'worker_ready', 'connection_admitted',
    ]);
    expect(read.record.framesObserved, 'the quantity is not lost, only relocated').toBe(100);
    // `eventsDropped` now measures REAL lifecycle overflow rather than ordinary traffic, which
    // is what makes it usable as a signal at all.
    expect(read.record.eventsDropped).toBe(0);
  });

  test('the record still ACCEPTS `frame_observed` — the field\u2019s live record is full of them', () => {
    // Not an oversight. The generation-3 record on disk in the field right now contains
    // hundreds of these, and a vocabulary narrowed to what this build WRITES would report that
    // record malformed — the artefact-destroying mistake the read-tolerance exists to prevent.
    // Reader and writer are deliberately different sets.
    expect(DIAGNOSTICS_EVENTS).toContain('frame_observed');
    const dir = freshDir();
    writeDiagnostics(dir, initialDiagnostics(ISSUANCE));
    const claim = claimDiagnostics(dir, ISSUANCE.endpoint, () => 2_000);
    if (claim.status !== 'claimed') throw new Error('claim refused');
    claim.writer.note('supervisor', 'frame_observed');
    expect(claim.writer.flush().status).toBe('written');
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.events[0]!.event).toBe('frame_observed');
  });
});
