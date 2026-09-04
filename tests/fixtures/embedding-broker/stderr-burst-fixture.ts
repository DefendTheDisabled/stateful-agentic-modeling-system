/**
 * CP-063 Stage B — a child that floods stderr, in the two shapes row 18 needs.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B freeze row 18).
 * Frozen by: §6 freeze row 18 ("drain, discard, count; ... burst-test against pipe
 * deadlock"), §4.8a (stdout is the protocol channel; stderr is diagnostics), §7.2b.
 *
 * `argv`: `<totalBytes> [marker: 1|0] [holdMs]`
 *
 * ## Two shapes, because the two arms ask different questions
 *
 * **`marker=1`, no hold — the liveness shape.** The question is whether the stderr writes
 * block *this process*, so a marker is written to **stdout** after the flood: its arrival
 * means the flood completed and this process kept running; its absence within a bound means
 * the writer is wedged. A marker on stderr would be buffered with everything else and would
 * answer nothing.
 *
 * **`marker=0`, `holdMs > 0` — the shape for driving a real `BrokerWorkerHost`.** Here stdout
 * is the host's *protocol channel*, and `MARKER:...` is not a frame — its first four bytes
 * decode as an enormous `u32le` length, which is a legitimate `oversize_prefix` framing fatal.
 * That tears the generation down through `onWorkerGone` in tens of milliseconds and the arm
 * ends up measuring frame validation instead of the drain. Staying **silent on stdout** and
 * **alive past the READY deadline** is what a real worker looks like while it loads a model,
 * which is exactly the window the drain exists to cover.
 *
 * This is not a worker: it speaks no protocol and never emits READY. A host pointed at it
 * fails its READY deadline, which is the expected and asserted outcome.
 */

/**
 * Environment first, argv second.
 *
 * **Because a host-driven run does not control this argv.** `BrokerWorkerHost` builds the
 * command line through `buildBrokerLaunchSpec`, so `argv[2]` is `--profile` and `argv[3]` is
 * `cpu/q8`. Reading those as numbers yields `NaN`, `written < NaN` is false, and the fixture
 * would emit **nothing at all** while still exiting 0 — a burst arm that silently tests
 * nothing. Env keys are the channel the rig can actually set on that path.
 */
function readNum(envKey: string, argvIndex: number, fallback: number): number {
  const fromEnv = process.env[envKey];
  if (fromEnv !== undefined && fromEnv !== '' && Number.isFinite(Number(fromEnv))) {
    return Number(fromEnv);
  }
  const fromArgv = process.argv[argvIndex];
  if (fromArgv !== undefined && fromArgv !== '' && Number.isFinite(Number(fromArgv))) {
    return Number(fromArgv);
  }
  return fallback;
}

const total = readNum('ROW18_TOTAL_BYTES', 2, 8 * 1024 * 1024);
const emitMarker = readNum('ROW18_MARKER', 3, 1) !== 0;
const holdMs = readNum('ROW18_HOLD_MS', 4, 0);

const CHUNK = 64 * 1024;

// A single reused buffer. Allocating per chunk would make this child's own memory the
// dominant effect and confound a parent-side measurement.
const chunk = Buffer.alloc(CHUNK, 0x41);

let written = 0;
while (written < total) {
  const n = Math.min(CHUNK, total - written);
  process.stderr.write(n === CHUNK ? chunk : chunk.subarray(0, n));
  written += n;
}

if (emitMarker) process.stdout.write(`MARKER:${written}\n`);

if (holdMs > 0) {
  // Stay alive without touching stdout. The host's READY deadline is what should end this,
  // and the timer is bounded so an abandoned child cannot outlive the suite.
  setTimeout(() => { process.exit(0); }, holdMs);
}
