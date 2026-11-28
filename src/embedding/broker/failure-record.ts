/**
 * CP-063 Stage A — the operational records in `R` (§4.11.5, §4.11.6).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 33, Stage-A ordering step 7).
 * Frozen by: §4.11.5 (record contract, single writers, atomic replace, exit classes,
 * compare-and-remove teardown), §4.11.6 (GPU posture), §4.3 (fail-closed reads).
 *
 * ## Scope, and a §7.2a wording gap this file exposes
 *
 * §7.2a's row for this module says *"the two content-free cross-generation records"* —
 * `generations` and `supervisor-exit`. Rev 33 then added two more records to §4.11.5,
 * `token` and `endpoint`, and assigned their **responsibilities** elsewhere: `election.ts`
 * writes them, `discovery.ts` reads them fail-closed.
 *
 * This module therefore owns the **record mechanics** for all four — one atomic-replace, one
 * fail-closed parser, four schemas — while `election.ts` and `discovery.ts` keep the
 * responsibilities §7.2a assigns them. The alternative was four copies of write-temp-then-
 * rename and four fail-closed parsers, which is how the "malformed means failure" rule
 * acquires an inconsistent exception. **Queued for Rev 35: §7.2a's row should say four.**
 *
 * ## `atomicReplace` is EXPORTED, and that widens this claim past four
 *
 * Stage B's `diagnostics.ts` (§7.2b's one authorized new file) writes a fifth record under
 * `R`, and it takes {@link atomicReplace} from here rather than acquiring a sixth private
 * copy of write-temp-then-rename. Recorded in this header because it changes what the module
 * *is*: no longer the mechanics for its own four records, but **the single owner of atomic
 * replacement for the runtime directory** — the ownership the paragraph above already claims
 * in principle, now relied on from outside.
 *
 * Two consequences a future editor needs, neither visible from the export alone. The
 * durability contract — temp file, `fsyncSync`, `renameSync` — is now a contract with an
 * external caller, so weakening it silently weakens `diagnostics`. And the fail-closed
 * *parser* is deliberately NOT shared: `diagnostics.ts` validates its own schema on both the
 * read and the write side, because its record is bounded and rotating in ways these four are
 * not. Sharing the writer and not the parser is the intended split. **Rev 44: §7.2b's row
 * for this file should name the export.**
 *
 * ## Fail closed, and never parse optimistically
 *
 * §4.11.5 is emphatic and it is the whole point of the module: *"A missing, malformed,
 * truncated, or partially written record is **not** `idle`"* — it is unclean failure. Every
 * read below returns a typed three-way result (`ok` / `absent` / `malformed`) rather than a
 * nullable record, because a nullable record invites `?? 'idle'` at the call site, which is
 * precisely the optimistic parse that reopens the bypass this bound exists to close.
 *
 * ## Content-free
 *
 * §4.11.5: none of these holds request, project, user path, vector, or database authority.
 * `T` is the one secret and it lives only in `token`, whose confidentiality is the DACL on
 * `R` (§4.3) — never application encryption.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, fsyncSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { uptime } from 'node:os';
import { GPU_RECOVERY_ATTENTION_AFTER, GPU_RECOVERY_BOOT_TOLERANCE_MS, GPU_RECOVERY_DELAYS_MS,
  CROSS_GENERATION_FAILURE_COOLDOWN_MS, CROSS_GENERATION_FAILURE_THRESHOLD, CROSS_GENERATION_FAILURE_WINDOW_MS } from './constants.js';

import { TOKEN_BYTES, bytesToHex, hexToBytes, isLowercaseHexOfLength } from './protocol.js';

/* ------------------------------------------------------------------------- */
/* Schemas and vocabularies                                                   */
/* ------------------------------------------------------------------------- */

export const GENERATIONS_SCHEMA = 'sams.broker.generations/1';
export const SUPERVISOR_EXIT_SCHEMA = 'sams.broker.supervisor-exit/1';
export const TOKEN_SCHEMA = 'sams.broker.token/1';
export const ENDPOINT_SCHEMA = 'sams.broker.endpoint/1';

export const GENERATIONS_FILE = 'generations';
export const SUPERVISOR_EXIT_FILE = 'supervisor-exit';
export const TOKEN_FILE = 'token';
export const ENDPOINT_FILE = 'endpoint';

/**
 * §4.11.5's closed vocabulary, exactly.
 *
 * `idle` is §4.9's normal shutdown and **does not** increment the failure count.
 * `failure_bound_reached` means the supervisor gave up; clients do not elect until cooldown
 * or a user clear. `gpu_context_lost` is written by the supervisor that *observed* it, which
 * is what carries that knowledge past its own death to the next client (§4.11.6).
 */
export type ExitClass = 'idle' | 'failure_bound_reached' | 'gpu_context_lost';
const EXIT_CLASSES: readonly ExitClass[] = ['idle', 'failure_bound_reached', 'gpu_context_lost'];

/**
 * §4.11.6's GPU posture.
 *
 * **Unreadable means `blocked`; absent means whatever {@link initialGenerations} says.** Those
 * were one rule while B2 was undischarged and both resolved `blocked`; B2's 2026-09-04
 * measurement separated them. Corruption still fails closed — see `initialGenerations`.
 */
export type GpuPosture = 'blocked' | 'allowed';
const GPU_POSTURES: readonly GpuPosture[] = ['blocked', 'allowed'];

export interface GenerationsRecord {
  readonly schema: typeof GENERATIONS_SCHEMA;
  /** Incremented under the lock **before** spawning — the write-ahead that makes an unclean
   *  death detectable rather than assumed. */
  readonly generationsOpened: number;
  /** Advanced by the next lock holder once it has classified the prior generation. */
  readonly generationsClosed: number;
  /** Windowed, never cumulative-forever (§4.11.5). */
  readonly failureCount: number;
  readonly failureWindowStartedAtMs: number | null;
  readonly gpuPosture: GpuPosture;
}

export interface SupervisorExitRecord {
  readonly schema: typeof SUPERVISOR_EXIT_SCHEMA;
  readonly exitClass: ExitClass;
}

export interface TokenRecord {
  readonly schema: typeof TOKEN_SCHEMA;
  /** `T` as 64 lowercase hex characters — 32 raw CSPRNG bytes (§4.3). */
  readonly token: string;
}

export interface EndpointRecord {
  readonly schema: typeof ENDPOINT_SCHEMA;
  /** The randomized per-generation named-pipe endpoint (§4.3). */
  readonly endpoint: string;
}

/* ------------------------------------------------------------------------- */
/* Read results — three-way, so `?? 'idle'` is not expressible                */
/* ------------------------------------------------------------------------- */

export type RecordRead<T> =
  | { readonly status: 'ok'; readonly record: T }
  | { readonly status: 'absent' }
  | { readonly status: 'malformed'; readonly detail: string };

/**
 * §4.11.5's overbroad-ACL clause, expressed as an injected obligation.
 *
 * *"A missing, malformed, truncated, stale-schema, **overbroad-ACL**, or non-atomically
 * replaced token/endpoint record fails closed. Here overbroad means granting any principal
 * outside `read-set(R)`; it is checked against the live protected directory, **not inferred
 * from successful file creation**."*
 *
 * The check is inherently platform-specific, so it arrives as a function rather than an
 * import: this module stays platform-neutral and testable, `adapter-win32.ts` supplies the
 * real descriptor read, and — the point — the obligation is **visible in the type**. A
 * caller that passes nothing is making an explicit choice, not silently skipping a check it
 * never knew about.
 */
export type AclVerifier = (path: string) => boolean;

/* ------------------------------------------------------------------------- */
/* Atomic replacement (§4.11.5)                                               */
/* ------------------------------------------------------------------------- */

/**
 * Write-temp-then-rename, in the same directory.
 *
 * §4.11.5: *"A reader never observes a half-written record, which is what makes 'malformed
 * means failure' a safe rule rather than a flaky one."* Same directory matters — a rename
 * across volumes is a copy, and a copy is not atomic.
 *
 * The temp file is fsync'd before the rename so a crash cannot leave a renamed-but-empty
 * record, which would present as `malformed` (safe) but would also destroy a good prior
 * record (not safe).
 *
 * **`renameSync` overwriting an existing file is a Windows platform assumption** — libuv
 * maps it to `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)` — and it is *measured* by this
 * module's test rather than trusted, because the failure mode (rename refusing when the
 * target exists) would make every rotation after the first fail.
 *
 * **Exported at Stage B for `diagnostics.ts`, which is a fifth record under `R`.** This
 * module's header already claims the record *mechanics* for every record in that directory —
 * *"one atomic-replace, one fail-closed parser"* — precisely so *"the 'malformed means
 * failure' rule"* does not *"acquire an inconsistent exception."* A sixth copy of
 * write-temp-then-rename in the new module is the failure that header names, and the fsync
 * ordering above is the part a copy would most plausibly get wrong.
 */
export function atomicReplace(dir: string, name: string, contents: string): void {
  if (process.platform === 'linux') {
    const linux = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
    linux.writePrivateLinuxRecord(join(dir, name), JSON.parse(contents), 65536);
    return;
  }
  // SAMS-01 round 2: on Windows only the private-creation path (adapter-win32.ts) creates a
  // runtime folder. A folder that has gone since it was qualified is a failure here, never
  // recreated as an ordinary folder that then receives `R/token`.
  if (process.platform === 'win32') {
    if (!existsSync(dir)) throw new Error('runtime folder missing: it is created only by the broker\'s qualification');
  } else mkdirSync(dir, { recursive: true });
  const target = join(dir, name);
  const temp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* the rename failure is what matters */ }
    throw error;
  }
}

function readStrict<T>(
  dir: string,
  name: string,
  schema: string,
  keys: readonly string[],
  build: (o: Record<string, unknown>) => RecordRead<T>,
  verifyAcl?: AclVerifier,
): RecordRead<T> {
  const path = join(dir, name);
  if (!existsSync(path)) return { status: 'absent' };

  if (verifyAcl && !verifyAcl(path)) {
    // §4.11.5: an overbroad ACL fails closed exactly as a malformed record does. It is NOT
    // "absent" — the record exists and is readable by someone it should not be.
    return { status: 'malformed', detail: 'overbroad acl' };
  }

  let raw: string;
  try {
    if (process.platform === 'linux') {
      const linux = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
      const privateRaw = linux.readPrivateLinuxRecord(path, 65536);
      if (privateRaw === null) return { status: 'malformed', detail: 'Linux private record unqualified' };
      raw = privateRaw;
    } else raw = readFileSync(path, 'utf8');
  } catch (error) {
    return { status: 'malformed', detail: `unreadable: ${(error as Error).name}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A truncated record lands here — a partial write is not valid JSON. That is the
    // designed behaviour, not a happy accident.
    return { status: 'malformed', detail: 'not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'malformed', detail: 'not a JSON object' };
  }
  const o = parsed as Record<string, unknown>;

  const actual = Object.keys(o).sort();
  const want = [...keys].sort();
  if (actual.length !== want.length || actual.some((k, i) => k !== want[i])) {
    return { status: 'malformed', detail: 'key set' };
  }
  if (o.schema !== schema) return { status: 'malformed', detail: 'stale or unknown schema' };

  return build(o);
}

/* ------------------------------------------------------------------------- */
/* `generations` — written ONLY by the election-lock holder                   */
/* ------------------------------------------------------------------------- */

const GENERATIONS_KEYS = [
  'failureCount', 'failureWindowStartedAtMs', 'generationsClosed', 'generationsOpened',
  'gpuPosture', 'schema',
] as const;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function readGenerations(dir: string, verifyAcl?: AclVerifier): RecordRead<GenerationsRecord> {
  return readStrict(dir, GENERATIONS_FILE, GENERATIONS_SCHEMA, GENERATIONS_KEYS, (o) => {
    if (!isCount(o.generationsOpened)) return { status: 'malformed', detail: 'generationsOpened' };
    if (!isCount(o.generationsClosed)) return { status: 'malformed', detail: 'generationsClosed' };
    if (!isCount(o.failureCount)) return { status: 'malformed', detail: 'failureCount' };
    if (o.failureWindowStartedAtMs !== null && !isCount(o.failureWindowStartedAtMs)) {
      return { status: 'malformed', detail: 'failureWindowStartedAtMs' };
    }
    if (typeof o.gpuPosture !== 'string' || !GPU_POSTURES.includes(o.gpuPosture as GpuPosture)) {
      return { status: 'malformed', detail: 'gpuPosture' };
    }
    if (o.generationsClosed > o.generationsOpened) {
      // Closes can never exceed opens: the lock holder increments opens before spawning and
      // advances closes only after classifying. This state means a corrupted or
      // hand-edited record, and inferring from it would understate failures.
      return { status: 'malformed', detail: 'generationsClosed exceeds generationsOpened' };
    }
    return {
      status: 'ok',
      record: {
        schema: GENERATIONS_SCHEMA,
        generationsOpened: o.generationsOpened,
        generationsClosed: o.generationsClosed,
        failureCount: o.failureCount,
        failureWindowStartedAtMs: o.failureWindowStartedAtMs as number | null,
        // CP-stm-106 consumes historical latches, never falls into CPU.
        gpuPosture: 'allowed',
      },
    };
  }, verifyAcl);
}

export function writeGenerations(dir: string, record: GenerationsRecord): void {
  atomicReplace(dir, GENERATIONS_FILE, JSON.stringify({ ...record, gpuPosture: 'allowed' }));
}

/**
 * The starting record for a runtime directory that has none.
 *
 * ## `gpuPosture` starts `allowed`, and this is the B2 switch
 *
 * It started `blocked` because §4.11.6 required that *"until B2 returns a calibrated PASS"* —
 * a fresh machine must not be permitted a GPU worker by the mere absence of a record while
 * it was unknown whether GPU memory is released when the worker process dies.
 *
 * **B2 answered that question by measurement on 2026-09-04.** The user retired the frozen
 * decision procedure as disproportionate to the single switch it governs, and B2 was run as a
 * plain observation instead: total used GPU memory before the worker runs, during, and after
 * the custody kill. Three trials and a confusable-negative control (evidence
 * `CP-063-stage-b-evidence.md` §B2, raw under `stage-b/raw/b2-plain/2026-09-04a/`). Against a
 * ~655 MB allocation, used memory returned to within 9.5 MB of the pre-spawn baseline inside
 * one 100 ms sampling tick of `terminate()` and stayed there for 120 s, in **all three**
 * trials — including one killed mid-inference. The control, which imports the runtime but
 * never constructs the pipeline, rose 0.0 MB, so the measured rise is attributable to the
 * model rather than to the process. t1 brackets the release two-sided: its +3 ms post-kill
 * sample still read +654.8 MB and the next at +100 ms read −0.4 MB, which is also what shows
 * the post-kill reading is not vacuous.
 *
 * **What that licenses, exactly, and what it does not.** It licenses *automatic GPU worker
 * replacement* — the one switch the user's frame decision assigned to B2. It does not bear on
 * idle-exit VRAM release, CPU fallback after device loss, custody, or the singleton, none of
 * which depend on it. Evidence on this platform/profile licenses no other (§4.10).
 *
 * **`allowed` here is the FRESH-RECORD value, not a read-failure fallback**, and the two must
 * not be conflated again. A *malformed* record still resolves `blocked` at every read site: a
 * corrupt record is exactly what a latched `blocked` looks like after corruption, so reading
 * permission out of it would let the latch clear itself. `election.ts` refuses a malformed
 * record outright before the posture is consulted at all; `runSupervisor` splits `absent`
 * (this value) from `malformed` (`blocked`) for the same reason.
 *
 * A `gpu_context_lost` prior generation still latches the record back to `blocked`
 * ({@link reconcilePriorGeneration}), and that latch is untouched by this change.
 */
export function initialGenerations(): GenerationsRecord {
  return {
    schema: GENERATIONS_SCHEMA,
    generationsOpened: 0,
    generationsClosed: 0,
    failureCount: 0,
    failureWindowStartedAtMs: null,
    gpuPosture: 'allowed',
  };
}

/* ------------------------------------------------------------------------- */
/* `supervisor-exit` — written ONLY by the owning supervisor                  */
/* ------------------------------------------------------------------------- */

const SUPERVISOR_EXIT_KEYS = ['exitClass', 'schema'] as const;

export function readSupervisorExit(dir: string, verifyAcl?: AclVerifier): RecordRead<SupervisorExitRecord> {
  return readStrict(dir, SUPERVISOR_EXIT_FILE, SUPERVISOR_EXIT_SCHEMA, SUPERVISOR_EXIT_KEYS, (o) => {
    if (typeof o.exitClass !== 'string' || !EXIT_CLASSES.includes(o.exitClass as ExitClass)) {
      return { status: 'malformed', detail: 'exitClass' };
    }
    return { status: 'ok', record: { schema: SUPERVISOR_EXIT_SCHEMA, exitClass: o.exitClass as ExitClass } };
  }, verifyAcl);
}

export function writeSupervisorExit(dir: string, exitClass: ExitClass): void {
  atomicReplace(dir, SUPERVISOR_EXIT_FILE, JSON.stringify({ schema: SUPERVISOR_EXIT_SCHEMA, exitClass }));
}

/** Consumed by the next lock holder once the prior generation has been classified, so a stale
 *  marker cannot be credited to a later generation. */
export function clearSupervisorExit(dir: string): void {
  rmSync(join(dir, SUPERVISOR_EXIT_FILE), { force: true });
}

/* ------------------------------------------------------------------------- */
/* Reconciliation — the decisive semantics Rev 27 left to the implementer      */
/* ------------------------------------------------------------------------- */

export interface FailureBoundConfig {
  readonly threshold: number;
  readonly windowMs: number;
  readonly cooldownMs: number;
}

/** What the prior generation turned out to be. `none` means there was nothing to classify. */
export type PriorGenerationClass = 'none' | 'clean_idle' | 'failure_bound_reached' | 'gpu_context_lost' | 'unclean';

export interface Reconciliation {
  readonly priorClass: PriorGenerationClass;
  readonly record: GenerationsRecord;
}

/**
 * Classify the prior generation and fold the result into `generations`. Called by the
 * **election-lock holder**, which §4.11.5 makes the sole writer of that file.
 *
 * **The gap Rev 27 left, and how this closes it.** A supervisor that stops replacing workers,
 * publishes unavailable and exits cleanly is *externally identical* to ordinary idle
 * shutdown. Incrementing on every clean exit penalises the normal idle path; treating clean
 * exit as normal permits failure → clean exit → fresh supervisor to loop forever. The fix is
 * to record the exit class rather than infer it: `generationsOpened > generationsClosed` with
 * **no valid `supervisor-exit` marker** is unclean, and that is what increments the count.
 *
 * **Absent is unclean, not idle.** This is the inversion an optimistic parser makes silently
 * and §9.1 item 14's negative control exists to catch.
 *
 * Writing or rotating `T` does **not** call this and does not increment `failureCount` —
 * §4.11.5 says so explicitly, because normal idle rotation would otherwise poison the bound.
 */
export function reconcilePriorGeneration(
  current: GenerationsRecord,
  exitRead: RecordRead<SupervisorExitRecord>,
  nowMs: number,
  config: FailureBoundConfig,
): Reconciliation {
  if (current.generationsOpened <= current.generationsClosed) {
    // Nothing was left open. A stale marker here belongs to an already-classified generation.
    return { priorClass: 'none', record: current };
  }

  let priorClass: PriorGenerationClass;
  if (exitRead.status === 'ok') {
    priorClass = exitRead.record.exitClass === 'idle' ? 'clean_idle' : exitRead.record.exitClass;
  } else {
    // absent | malformed | truncated -> unclean failure. Never `idle`.
    priorClass = 'unclean';
  }

  const countsAsFailure = priorClass === 'unclean';
  let failureCount = current.failureCount;
  let windowStart = current.failureWindowStartedAtMs;

  if (countsAsFailure) {
    const windowExpired = windowStart === null || nowMs - windowStart > config.windowMs;
    if (windowExpired) {
      failureCount = 1;
      windowStart = nowMs;
    } else {
      failureCount += 1;
    }
  } else if (priorClass === 'failure_bound_reached') {
    // **§4.11.5 assigns this class a consequence, and it had none.** Its closed vocabulary
    // reads: *"`failure_bound_reached` (the supervisor gave up; clients do not elect until
    // cooldown or a user clear)"*. Only `unclean` incremented, and `gpu_context_lost` set
    // the posture — so a supervisor that gave up was treated exactly like a clean idle exit.
    //
    // **That reopened half of the bypass this record exists to close.** Worker deaths are
    // supervisor-INTERNAL: a supervisor can exhaust its own §4.10 replacement bound, write
    // this marker and exit *cleanly*, leaving `failureCount` at 0 with `opened == closed`.
    // The next client would elect immediately and the same worker-crash loop would repeat —
    // §4.11.5's *"indefinite crash → exit → restart loop invisible to each individual
    // supervisor."* Found by §9.1 item 14's arm, which is what that item is for.
    //
    // Saturating the existing counter rather than adding a `boundReachedAtMs` field keeps the
    // landed record schema unchanged and makes "or a user clear" the *same* path it already
    // is. The window restarts at `nowMs` so the cooldown runs from the moment the giving-up
    // supervisor is observed, not from some older failure.
    failureCount = Math.max(failureCount, config.threshold);
    windowStart = nowMs;
  }

  // §4.11.6: the observing supervisor's knowledge survives its death and reaches this client.
  const gpuPosture: GpuPosture = 'allowed';

  return {
    priorClass,
    record: {
      schema: GENERATIONS_SCHEMA,
      generationsOpened: current.generationsOpened,
      generationsClosed: current.generationsOpened,   // everything opened is now accounted for
      failureCount,
      failureWindowStartedAtMs: windowStart,
      gpuPosture,
    },
  };
}

/** Why election is refused. `null` means it may proceed. */
export type ElectionBlock = 'failure_bound_exceeded' | 'cooldown_active';

/**
 * §4.11.5: once the bound is exceeded, clients stop electing and remain in the unavailable
 * condition until the cooldown expires or a user/operator action clears it.
 */
export function electionBlock(
  record: GenerationsRecord,
  nowMs: number,
  config: FailureBoundConfig,
): ElectionBlock | null {
  if (record.failureCount < config.threshold) return null;
  const start = record.failureWindowStartedAtMs;
  if (start === null) return 'failure_bound_exceeded';
  if (nowMs - start <= config.cooldownMs) return 'cooldown_active';
  return null;   // the cooldown has expired; the next election may proceed
}

/* CP-stm-106: election-lock holder is the ONLY writer of this schedule. */
export const GPU_RECOVERY_SCHEMA = 'sams.broker.gpu-recovery/1';
export const GPU_RECOVERY_FILE = 'gpu-recovery';
export interface GpuRecoveryRecord {
  readonly schema: typeof GPU_RECOVERY_SCHEMA;
  readonly consecutiveFailures: number;
  readonly incidentStartedAtMs: number | null;
  readonly lastFailureAtMs: number | null;
  readonly countedGeneration: number;
  readonly nextAttemptAtMs: number;
  readonly bootEpochMs: number;
}
export type GpuRecoveryRead =
  | { readonly status: 'ok'; readonly record: GpuRecoveryRecord }
  | { readonly status: 'absent' | 'invalid' }
  | { readonly status: 'unreadable' };

export function machineBootEpochMs(nowMs = Date.now()): number { return nowMs - uptime() * 1000; }
export function sameGpuRecoveryBoot(record: GpuRecoveryRecord, bootEpochMs: number): boolean {
  return Math.abs(record.bootEpochMs - bootEpochMs) <= GPU_RECOVERY_BOOT_TOLERANCE_MS;
}
export function initialGpuRecovery(bootEpochMs: number): GpuRecoveryRecord {
  return { schema: GPU_RECOVERY_SCHEMA, consecutiveFailures: 0, incidentStartedAtMs: null,
    lastFailureAtMs: null, countedGeneration: 0, nextAttemptAtMs: 0, bootEpochMs };
}
export function readGpuRecovery(dir: string, verifyAcl?: AclVerifier): GpuRecoveryRead {
  const path = join(dir, GPU_RECOVERY_FILE);
  let raw: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || (verifyAcl && !verifyAcl(path))) return { status: 'unreadable' };
    if (stat.size > 4096) return { status: 'invalid' };
    if (process.platform === 'linux') {
      const linux = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
      const value = linux.readPrivateLinuxRecord(path, 4096);
      if (value === null) return { status: 'unreadable' };
      raw = value;
    } else raw = readFileSync(path, 'utf8');
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
  try {
    const o = JSON.parse(raw);
    const keys = ['schema', 'consecutiveFailures', 'incidentStartedAtMs', 'lastFailureAtMs',
      'countedGeneration', 'nextAttemptAtMs', 'bootEpochMs'];
    if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length !== keys.length
      || keys.some(key => !Object.hasOwn(o, key)) || o.schema !== GPU_RECOVERY_SCHEMA
      || !Number.isSafeInteger(o.consecutiveFailures) || o.consecutiveFailures < 0
      || !Number.isSafeInteger(o.countedGeneration) || o.countedGeneration < 0
      || !Number.isFinite(o.bootEpochMs) || o.bootEpochMs < 0
      || !Number.isFinite(o.nextAttemptAtMs) || o.nextAttemptAtMs < 0
      || (o.consecutiveFailures > 0 ? (!isCount(o.incidentStartedAtMs) || !isCount(o.lastFailureAtMs)
        || o.incidentStartedAtMs > o.lastFailureAtMs || o.nextAttemptAtMs < o.lastFailureAtMs
        || o.countedGeneration === 0) : (o.incidentStartedAtMs !== null || o.lastFailureAtMs !== null))) {
      return { status: 'invalid' };
    }
    return { status: 'ok', record: o as GpuRecoveryRecord };
  } catch { return { status: 'invalid' }; }
}
export function writeGpuRecovery(dir: string, record: GpuRecoveryRecord): void {
  atomicReplace(dir, GPU_RECOVERY_FILE, JSON.stringify(record));
}
export function supervisorExitModifiedAtMs(dir: string): number | null {
  try { return statSync(join(dir, SUPERVISOR_EXIT_FILE)).mtimeMs; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
/** Pure, idempotent per failed supervisor; missing incident evidence never resets. */
export function advanceGpuRecovery(record: GpuRecoveryRecord | null, nowMs: number, bootEpochMs: number,
  failed: { readonly generationsOpened: number; readonly servedStable?: boolean }): GpuRecoveryRecord {
  const prior = record && sameGpuRecoveryBoot(record, bootEpochMs) ? record : null;
  if (prior?.countedGeneration === failed.generationsOpened) return prior;
  const count = (failed.servedStable ? 0 : prior?.consecutiveFailures ?? 0) + 1;
  const delay = GPU_RECOVERY_DELAYS_MS[Math.min(count - 1, GPU_RECOVERY_DELAYS_MS.length - 1)]!;
  return { schema: GPU_RECOVERY_SCHEMA, consecutiveFailures: count,
    incidentStartedAtMs: count === 1 ? nowMs : prior!.incidentStartedAtMs,
    lastFailureAtMs: nowMs, countedGeneration: failed.generationsOpened,
    nextAttemptAtMs: nowMs + delay, bootEpochMs };
}
export function gpuRecoveryBlock(record: GpuRecoveryRecord | null, nowMs: number, bootEpochMs: number,
  userAuthorizedGpu = false): boolean {
  return !userAuthorizedGpu && record !== null && sameGpuRecoveryBoot(record, bootEpochMs)
    && nowMs < record.nextAttemptAtMs;
}
/** Read-only pump/status seam. It does not elect, clear, or write a recovery record. */
export function loadGpuRecoverySnapshot(dir: string, options: {
  readonly nowMs?: number; readonly bootEpochMs?: number; readonly verifyAcl?: AclVerifier;
  readonly failureBound?: FailureBoundConfig;
} = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const bootEpochMs = options.bootEpochMs ?? machineBootEpochMs(nowMs);
  const read = readGpuRecovery(dir, options.verifyAcl);
  const record = read.status === 'ok' && sameGpuRecoveryBoot(read.record, bootEpochMs) ? read.record : null;
  const gen = readGenerations(dir, options.verifyAcl);
  const marker = readSupervisorExit(dir, options.verifyAcl);
  let markerUnreadable = false;
  let pendingFailure: { readonly generation: number; readonly markedAtMs: number; readonly beforeCurrentBoot: boolean } | null = null;
  // The first failed supervisor can leave a marker BEFORE any elector has
  // created gpu-recovery. Expose a due reconciliation, not an invented count:
  // the pump's real embedding triggers the next elector, which alone counts.
  if (gen.status === 'ok' && gen.record.generationsOpened > gen.record.generationsClosed
    && marker.status === 'ok' && marker.record.exitClass === 'gpu_context_lost'
    && record?.countedGeneration !== gen.record.generationsOpened) {
    try {
      const at = supervisorExitModifiedAtMs(dir);
      if (at !== null) pendingFailure = { generation: gen.record.generationsOpened,
        markedAtMs: at, beforeCurrentBoot: at < bootEpochMs };
    } catch { markerUnreadable = true; }
  }
  const bound = options.failureBound ?? { threshold: CROSS_GENERATION_FAILURE_THRESHOLD,
    windowMs: CROSS_GENERATION_FAILURE_WINDOW_MS, cooldownMs: CROSS_GENERATION_FAILURE_COOLDOWN_MS };
  const cooldownUntilMs = gen.status === 'ok' && gen.record.failureCount >= bound.threshold
    && gen.record.failureWindowStartedAtMs !== null
    ? gen.record.failureWindowStartedAtMs + bound.cooldownMs + 1 : 0;
  // Counts describe the last incident, not a permanent outage. A later election
  // closes that incident; an uncounted same-boot failure reopens it immediately.
  const countedIncidentOpen = !!record?.consecutiveFailures && gen.status === 'ok'
    && gen.record.generationsOpened === record.countedGeneration;
  const incidentOpen = countedIncidentOpen || !!pendingFailure && !pendingFailure.beforeCurrentBoot;
  return { status: read.status, record, pendingFailure, needsReconciliation: pendingFailure !== null,
    generationStatus: gen.status,
    recordsUnusable: read.status === 'unreadable' || gen.status === 'malformed' || marker.status === 'malformed' || markerUnreadable,
    state: incidentOpen
      ? (record?.consecutiveFailures ?? 0) >= GPU_RECOVERY_ATTENTION_AFTER ? 'needs_attention' as const : 'recovering' as const
      : 'not_started' as const,
    earliestRetryAtMs: Math.max(pendingFailure || !countedIncidentOpen ? 0 : record!.nextAttemptAtMs, cooldownUntilMs), cooldownUntilMs };
}

/* ------------------------------------------------------------------------- */
/* `token` and `endpoint` — generation-scoped, compare-and-remove teardown     */
/* ------------------------------------------------------------------------- */

const TOKEN_KEYS = ['schema', 'token'] as const;
const ENDPOINT_KEYS = ['endpoint', 'schema'] as const;

export function readToken(dir: string, verifyAcl?: AclVerifier): RecordRead<TokenRecord> {
  return readStrict(dir, TOKEN_FILE, TOKEN_SCHEMA, TOKEN_KEYS, (o) => {
    if (!isLowercaseHexOfLength(o.token, TOKEN_BYTES * 2)) {
      return { status: 'malformed', detail: 'token' };
    }
    return { status: 'ok', record: { schema: TOKEN_SCHEMA, token: o.token } };
  }, verifyAcl);
}

/** Decode `T` to the raw 32 bytes the MAC takes. Kept beside the read so no caller invents
 *  its own hex decoding of the secret. */
export function tokenBytes(record: TokenRecord): Uint8Array {
  return hexToBytes(record.token);
}

export function writeToken(dir: string, token: Uint8Array): void {
  if (token.length !== TOKEN_BYTES) throw new TypeError(`T must be exactly ${TOKEN_BYTES} bytes`);
  atomicReplace(dir, TOKEN_FILE, JSON.stringify({ schema: TOKEN_SCHEMA, token: bytesToHex(token) }));
}

export function readEndpoint(dir: string, verifyAcl?: AclVerifier): RecordRead<EndpointRecord> {
  return readStrict(dir, ENDPOINT_FILE, ENDPOINT_SCHEMA, ENDPOINT_KEYS, (o) => {
    if (typeof o.endpoint !== 'string' || o.endpoint.length < 1 || o.endpoint.length > 256) {
      return { status: 'malformed', detail: 'endpoint' };
    }
    return { status: 'ok', record: { schema: ENDPOINT_SCHEMA, endpoint: o.endpoint } };
  }, verifyAcl);
}

export function writeEndpoint(dir: string, endpoint: string): void {
  atomicReplace(dir, ENDPOINT_FILE, JSON.stringify({ schema: ENDPOINT_SCHEMA, endpoint }));
}

/**
 * §4.11.5's compare-and-remove teardown, and the reason it is not a plain delete.
 *
 * *"…removes the two files **only if both still match its own pair**; if it cannot acquire
 * the lock or the pair has changed, it leaves them untouched."*
 *
 * **D1 inverted the ordering that sentence assumed.** §4.11.5 was written as *"closes its
 * endpoint, acquires the same election lock"*; the retiring supervisor now acquires the lease
 * **first** and closes the endpoint under it, so no decision-maker can observe the
 * endpoint-down/pair-present state. The lock-acquisition branch moved with it: a retirement
 * that cannot acquire the lease records `retirement_deferred` and keeps serving rather than
 * reaching this function at all. What survives here is the *compare*, not the locking.
 *
 * The hazard is precise: a slow retiring supervisor whose generation has already been
 * replaced would otherwise delete its **successor's** live records, and the successor would
 * become undiscoverable while running perfectly. Matching on **both** files is what makes
 * that impossible — a half-rotated pair matches neither generation and is left for the next
 * lock holder to clear unconditionally.
 *
 * The caller must hold the election lock. That cannot be checked from here, so it is stated:
 * this function assumes serialization it does not provide.
 *
 * @returns `true` if both records matched and were removed.
 */
export function removeGenerationPairIfMatches(dir: string, expectedTokenHex: string, expectedEndpoint: string): boolean {
  const token = readToken(dir);
  const endpoint = readEndpoint(dir);
  if (token.status !== 'ok' || endpoint.status !== 'ok') return false;
  if (token.record.token !== expectedTokenHex) return false;
  if (endpoint.record.endpoint !== expectedEndpoint) return false;
  rmSync(join(dir, TOKEN_FILE), { force: true });
  rmSync(join(dir, ENDPOINT_FILE), { force: true });
  return true;
}

/** The next lock holder's unconditional clear, run before rotating both records. */
export function removeGenerationPair(dir: string): void {
  rmSync(join(dir, TOKEN_FILE), { force: true });
  rmSync(join(dir, ENDPOINT_FILE), { force: true });
}
