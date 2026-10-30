/**
 * CP-063 Stage B — the fatal paths emit a closed class, never a serialized exception.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B B4 follow-on).
 * Frozen by: §13.5.1 (no intentional application-level persistence or **output** of raw
 * errors), §4.6, §4.8a (stderr is the diagnostic channel), §7.2b (`worker.ts`,
 * `supervisor-main.ts`, `constants.ts` rows; the `embedding-broker-*` test pattern).
 *
 * ## What B4 left open, exactly
 *
 * B4's run of record returned `content = 0` across every content-free surface and **one**
 * failing clause: `worker.ts` serialised `String(e)` to stderr and it fired
 * (`worker: fatal: Error: expected activeDevice cpu, resolved null`). B4 characterised the
 * finding in both directions and was careful about what it did *not* establish — the
 * truncated ONNX never reached ORT's parser, so *"what a foreign dependency exception would
 * carry through that line"* remained unmeasured.
 *
 * This file measures it. The production sites now compose from `FATAL_CLASSES` and nothing
 * else, and every arm below drives a value that would have leaked through the old expression.
 *
 * ## Two instruments, and why neither alone would do
 *
 * 1. **In-process** arms drive the *production* composition function (`fatalLine`), not a
 *    copy of its format string. That is why the composition lives in `constants.ts`: a
 *    fixture reproducing `` `worker: fatal: ${...}` `` would pass whatever the real site did.
 * 2. **Real-process** arms spawn the actual `worker.ts` and `supervisor-main.ts` and read
 *    their stderr as bytes. These are the ones that can fail for reasons an in-process arm
 *    cannot see — a second writer, a redirect, a prefix change.
 *
 * Every negative arm here is *confusable*: the pre-change expression is applied to the same
 * value and must produce the leak the new one does not. An arm that only showed the sentinel
 * absent would be satisfied by a value that never reached the boundary at all.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

import {
  EXIT_SUPERVISOR_FATAL,
  EXIT_WORKER_PROTOCOL,
  FATAL_CLASSES,
  fatalClassLine,
  fatalClassOf,
  fatalLine,
  markFatal,
  type FatalClass,
} from '../../src/embedding/broker/constants.js';
import { FrameReader, encodeRequestFrame, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { PROTOCOL_VERSION, WORKER_RELEASE_KIND } from '../../src/embedding/broker/protocol.js';
import { WORKER_PROFILE_FLAG } from '../../src/embedding/broker/execution-profile.js';
import { WORKER_MODELS_ROOT_FLAG } from '../../src/embedding/broker/constants.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';
import {
  foreignShapedError,
  forgedMarkerError,
  plainSentinelError,
  throwPrimitive,
} from '../fixtures/embedding-broker/foreign-error-fixture.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const WORKER_ENTRY = join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts');
const SUPERVISOR_ENTRY = join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'supervisor-main.ts');

/**
 * The needle.
 *
 * Assembled from fragments so the literal cannot appear in this file as one contiguous
 * string — a scan of the *test source* would otherwise report a hit on the test itself, which
 * is how a scanner acquires a blind spot it then has to be told to ignore.
 */
const SENTINEL = ['ZQ7', 'FATALCLASS', 'NEEDLE', '4B19'].join('-');

/** The exact pre-change expression, kept so every negative arm is a real comparison. */
const preChangeWorkerLine = (e: unknown): string => `worker: fatal: ${String(e)}\n`;

/**
 * `RAW_ERROR_PATTERNS`, mirrored from the B4 scanner (`stage-b/harness/b4/scan.mjs`).
 *
 * **Mirrored deliberately, and it is not the acceptance instrument.** The scanner itself runs
 * out of band over captured stderr files (`stage-b/harness/b4b/`), because that is where its
 * unreadable-is-a-failure rule and its 25-arm calibration mean something. What these copies
 * buy is a *second* discriminator inside the suite: an arm that asserted only "the sentinel is
 * absent" would pass on a line that leaked a stack with no sentinel in it. Drift between the
 * two is bounded by the calibration arm below, which requires each pattern to fire on the
 * pre-change line — so a pattern that silently stopped matching fails here rather than
 * quietly widening what passes.
 */
const RAW_ERROR_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'stack_frame', re: /(^|\s)at\s+\S+\s+\(.*:\d+:\d+\)/u },
  { name: 'stack_frame_bare', re: /(^|\s)at\s+[A-Za-z]:[\\/].*:\d+:\d+/u },
  { name: 'error_class', re: /\b(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|AssertionError)\b\s*:\s*\S/u },
  { name: 'errno', re: /\b(?:ENOENT|EACCES|EPERM|EPIPE|ECONNRESET|EBADF|EEXIST|EINVAL)\b/u },
  { name: 'ort_exception', re: /\b(?:onnxruntime|Ort::|ORT_|onnx_runtime)\S*.*\b(?:error|exception|fail)/iu },
];

/** The scanner's application/foreign split, which the prefixes must keep satisfying. */
const APPLICATION_LINE = /^(worker: |supervisor: |\{"ev":|\{"t":)/u;

const rawErrorHits = (text: string): string[] =>
  text.split(/\r?\n/u)
    .filter((l) => l.length > 0)
    .flatMap((l) => RAW_ERROR_PATTERNS.filter((p) => p.re.test(l)).map((p) => p.name));

/* ========================================================================= */
/* 1. The vocabulary — closed, complete, and not a tautology                  */
/* ========================================================================= */

describe('CP-063 §13.5.1 — FATAL_CLASSES is a closed vocabulary', () => {
  test('the list is exactly the five producible classes, distinct and content-free', () => {
    expect([...FATAL_CLASSES]).toEqual([
      'bad_argument',
      'import_failed',
      'provider_construction_failed',
      'device_mismatch',
      'unknown',
    ]);
    expect(new Set(FATAL_CLASSES).size).toBe(FATAL_CLASSES.length);
    // Every member must itself be inert on the wire: no whitespace, no punctuation a scanner
    // reads as structure, nothing a path or a message could hide in.
    for (const c of FATAL_CLASSES) expect(c).toMatch(/^[a-z][a-z_]*[a-z]$/u);
  });

  test('every class produces a line the scanner reads as APPLICATION and NOT as a raw error', () => {
    for (const who of ['worker', 'supervisor'] as const) {
      for (const c of FATAL_CLASSES) {
        const line = fatalClassLine(who, c);
        expect(line).toBe(`${who}: fatal: ${c}\n`);
        // Application origin is what makes a leak here FAIL the scan rather than being
        // recorded as foreign chatter. Losing the prefix would retire the check silently.
        expect(APPLICATION_LINE.test(line)).toBe(true);
        expect(rawErrorHits(line)).toEqual([]);
      }
    }
  });

  test('CALIBRATION: every mirrored pattern fires on a line built to trip it', () => {
    // Without this, the `toEqual([])` assertions above would pass just as well against five
    // regexes that had stopped matching anything at all. Each case is the shape that pattern
    // names, on an application-prefixed line, so a dead pattern fails here.
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['stack_frame', 'worker: fatal: at loadTensor (C:\\deps\\onnxruntime-node\\lib\\backend.js:118:22)'],
      ['stack_frame_bare', 'worker: fatal: at C:\\deps\\onnxruntime-node\\lib\\backend.js:118:22'],
      ['error_class', preChangeWorkerLine(plainSentinelError(SENTINEL))],
      ['errno', 'worker: fatal: ENOENT opening the model closure'],
      ['ort_exception', 'worker: fatal: onnxruntime_inference failed to load the session'],
    ];
    for (const [name, line] of cases) {
      expect({ name, hits: rawErrorHits(line).includes(name) }).toEqual({ name, hits: true });
      expect(APPLICATION_LINE.test(line)).toBe(true);
    }
  });

  test('FINDING: the scanner`s `error_class` pattern does NOT see a custom-named exception', () => {
    // Measured, not assumed, and recorded because it bears on how much B4's `raw_application`
    // count established. `String(e)` yields `${e.name}: ${e.message}`; the pattern requires a
    // word boundary before `Error`, which `OrtRuntimeError` does not provide — and `String()`
    // never includes the stack, so neither frame pattern can fire either.
    //
    // Consequence: had the exception B4 caught been a dependency's own `Error` subclass
    // rather than a plain `Error`, the same leak would have scanned as `raw_application = 0`
    // on everything except the incidental `ENOENT`/`onnxruntime` words in its text. The
    // content detectors are unaffected — they are byte searches for planted needles — but the
    // raw-error *pattern* family is weaker than the B4 report's clean count implies. Carried
    // to Rev 44 as an instrument item; it is an argument for the closed class, not against it.
    const custom = preChangeWorkerLine(foreignShapedError(SENTINEL));
    expect(custom).toContain('OrtRuntimeError: ');
    expect(custom).toContain(SENTINEL);
    expect(rawErrorHits(custom)).not.toContain('error_class');
    expect(rawErrorHits(custom)).not.toContain('stack_frame');
    // What *did* fire here is incidental vocabulary in the message, not the exception shape.
    expect(rawErrorHits(custom).sort()).toEqual(['errno', 'ort_exception']);
    // A plain `Error` — the case B4 actually met — is caught.
    expect(rawErrorHits(preChangeWorkerLine(plainSentinelError(SENTINEL)))).toContain('error_class');
  });
});

/* ========================================================================= */
/* 2. Classification reads the mark and nothing else                          */
/* ========================================================================= */

describe('CP-063 §13.5.1 — fatalClassOf', () => {
  test('a foreign dependency-shaped exception classifies `unknown` and contributes no bytes', () => {
    const e = foreignShapedError(SENTINEL);
    expect(fatalClassOf(e)).toBe('unknown');

    const line = fatalLine('worker', e);
    expect(line).toBe('worker: fatal: unknown\n');
    expect(line).not.toContain(SENTINEL);
    expect(rawErrorHits(line)).toEqual([]);

    // CONFUSABLE NEGATIVE — the same value through the expression this change removed.
    const before = preChangeWorkerLine(e);
    expect(before).toContain(SENTINEL);
    expect(before).toContain('model_quantized.onnx');
    expect(rawErrorHits(before).length).toBeGreaterThan(0);
  });

  test('a MARKED exception names its class and still contributes no bytes', () => {
    // The strong direction. `unknown` could be reached by a classifier that gave up; this
    // arm has the class in hand and must still drop the message.
    const e = markFatal(plainSentinelError(SENTINEL), 'device_mismatch');
    expect(fatalClassOf(e)).toBe('device_mismatch');

    const line = fatalLine('worker', e);
    expect(line).toBe('worker: fatal: device_mismatch\n');
    expect(line).not.toContain(SENTINEL);
    // And the object itself is untouched: `markFatal` marks, it does not wrap, so every
    // in-process caller still reads the original message and stack.
    expect(e.message).toBe(SENTINEL);
    expect(e).toBeInstanceOf(Error);
  });

  test('every non-`unknown` class is reachable through markFatal, and round-trips', () => {
    // A vocabulary member no call can produce is dead text that reads like coverage.
    for (const c of FATAL_CLASSES) {
      const marked = markFatal(plainSentinelError(SENTINEL), c);
      expect(fatalClassOf(marked)).toBe(c);
      expect(fatalLine('supervisor', marked)).toBe(`supervisor: fatal: ${c}\n`);
    }
  });

  test('a FORGED string-keyed marker is not honoured — the mark is a module-local Symbol', () => {
    const e = forgedMarkerError(SENTINEL);
    expect((e as unknown as { fatalClass: string }).fatalClass).toBe('device_mismatch');
    // If this returned `device_mismatch`, the classifier would be reading any property that
    // happened to be named right, and the mark would be a claim about the value rather than
    // about this source.
    expect(fatalClassOf(e)).toBe('unknown');
  });

  test('an off-list marker value is rejected, so the return type bounds the BYTES', () => {
    // The membership test in `fatalClassOf` is what makes the composed line bounded even if
    // some value carrying the marker arrived with arbitrary text on it.
    const e = markFatal(plainSentinelError(SENTINEL), 'device_mismatch');
    // Re-mark through the same public path with a value outside the list.
    const smuggled = markFatal(e, `${SENTINEL}_not_a_class` as unknown as FatalClass);
    expect(fatalClassOf(smuggled)).toBe('unknown');
    expect(fatalLine('worker', smuggled)).not.toContain(SENTINEL);
  });

  test('a thrown primitive classifies rather than crashing the reporter', () => {
    let caught: unknown;
    try { throwPrimitive(SENTINEL); } catch (e) { caught = e; }
    expect(typeof caught).toBe('string');
    expect(fatalClassOf(caught)).toBe('unknown');
    expect(fatalLine('worker', caught)).toBe('worker: fatal: unknown\n');
    // The pre-change expression would have printed it verbatim.
    expect(preChangeWorkerLine(caught)).toContain(SENTINEL);
  });

  test('`null` and `undefined` classify rather than throwing', () => {
    for (const v of [null, undefined, 0, false]) {
      expect(fatalClassOf(v)).toBe('unknown');
      expect(fatalLine('worker', v)).toBe('worker: fatal: unknown\n');
    }
  });
});

/* ========================================================================= */
/* 3. The real worker process — peer-supplied bytes never reach stderr        */
/* ========================================================================= */

interface SpawnCapture {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stdoutFrames: readonly string[];
}

/**
 * Spawn the real `worker.ts`, write the given frames to its stdin, and read what it leaves.
 *
 * A local helper rather than a change to `worker-fixture.ts`: the landed
 * {@link spawnWorkerForRefusal} deliberately writes nothing at all, and the arms below need
 * the opposite — a worker that accepted its command line and is then handed a frame it must
 * refuse. Keeping them separate leaves that fixture's own guarantee intact.
 *
 * Both pipes are drained. An undrained stderr pipe is exactly the deadlock freeze row 18 is
 * about, and an instrument that could stall on the thing it measures is not an instrument.
 */
async function spawnWorkerWithFrames(
  scriptArgs: readonly string[],
  frames: readonly Uint8Array[],
  timeoutMs = 30_000,
): Promise<SpawnCapture> {
  const child = Bun.spawn([process.execPath, WORKER_ENTRY, ...scriptArgs,
    WORKER_MODELS_ROOT_FLAG, getCurrentIsolationLayout().xdgCacheHome], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let stderrText = '';
  let stdoutBytes = 0;
  const stdoutReader = new FrameReader('response');
  const stdoutFrames: string[] = [];
  const drain = async (
    stream: ReadableStream<Uint8Array>,
    onChunk: (c: Uint8Array) => void,
  ): Promise<void> => {
    const r = stream.getReader();
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      if (value !== undefined) onChunk(value);
    }
  };
  const decoder = new TextDecoder();
  const drainOut = drain(child.stdout, (c) => {
    stdoutBytes += c.byteLength;
    stdoutReader.push(c);
    for (const frame of stdoutReader.drain()) {
      expect(frame.payload?.byteLength ?? 0).toBe(0);
      stdoutFrames.push(frame.json);
    }
  });
  const drainErr = drain(child.stderr, (c) => { stderrText += decoder.decode(c, { stream: true }); });
  // Observe early drain failures immediately; Promise.all below still rethrows.
  void drainOut.catch(() => undefined);
  void drainErr.catch(() => undefined);

  for (const f of frames) {
    child.stdin.write(f);
    await child.stdin.flush();
  }

  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => { setTimeout(() => { resolve(null); }, timeoutMs); }),
  ]);
  if (exitCode === null) {
    try { child.kill(); } catch { /* already gone */ }
    throw new Error(`worker did not exit within ${timeoutMs} ms; stderr=${stderrText.slice(-2000) || '(empty)'}`);
  }
  await Promise.all([drainOut, drainErr]);
  return { exitCode, stderr: stderrText, stdoutBytes, stdoutFrames };
}

const VALID_GENERATION = 'a'.repeat(32);

/** A release frame carrying one extra field, whose NAME is the needle. */
function releaseFrameWithExtraKey(key: string): Uint8Array {
  // Uppercase-leading so it sorts first in `exactKeys`'s scan and is the field reported —
  // otherwise a different unknown key could be named and the arm would prove nothing about
  // this one.
  return encodeRequestFrame(JSON.stringify({
    [key]: 1,
    protocolVersion: PROTOCOL_VERSION,
    kind: WORKER_RELEASE_KIND,
    workerGeneration: VALID_GENERATION,
  }));
}

describe('CP-063 §13.5.1 — the real worker refuses a bad release frame without quoting it', () => {
  test('a peer-chosen field NAME does not reach stderr', async () => {
    const key = `X${SENTINEL}`;
    const r = await spawnWorkerWithFrames(
      [WORKER_PROFILE_FLAG, 'cpu/q8'],
      [releaseFrameWithExtraKey(key)],
    );

    // This is the sharpest site in the file: `exactKeys` composes `unknown field: ${k}` from
    // a key the peer chose, and the pre-change line wrote it to stderr verbatim — before any
    // handshake, from a process that has not authenticated its supervisor.
    expect(r.exitCode).toBe(EXIT_WORKER_PROTOCOL);
    expect(r.stderr).toContain(process.platform === 'linux'
      ? 'worker: first frame is not the identity-bound release gate'
      : 'worker: first frame is not the release gate');
    expect(r.stderr).not.toContain(SENTINEL);
    expect(rawErrorHits(r.stderr)).toEqual([]);
    // CP-093 §3.5: Linux emits exactly its private guard ACK before reading GO,
    // never READY/model output. Windows still writes zero bytes before release.
    await assertOnlyPreludeOutput(r);
  }, 60_000);

  test('CONTROL: the stderr line is INVARIANT to the offending key', async () => {
    // Two different needles must produce byte-identical stderr. If the line still varied with
    // the peer's input, the arm above would only prove that *this* needle was filtered.
    const a = await spawnWorkerWithFrames(
      [WORKER_PROFILE_FLAG, 'cpu/q8'], [releaseFrameWithExtraKey('Zaaaaaaaaaaaa')]);
    const b = await spawnWorkerWithFrames(
      [WORKER_PROFILE_FLAG, 'cpu/q8'], [releaseFrameWithExtraKey('Zbbbbbbbbbbbbbbbbbbbbbbbbbb')]);
    expect(a.stderr).toBe(b.stderr);
    expect(a.exitCode).toBe(EXIT_WORKER_PROTOCOL);
    expect(b.exitCode).toBe(EXIT_WORKER_PROTOCOL);
  }, 90_000);

  test('CONTROL: a DIFFERENT first-frame fault yields a DIFFERENT content-free line', async () => {
    // The discriminating negative for the whole section. Without it, "stderr contains a fixed
    // literal and not the needle" would be satisfied by a worker that prints one constant for
    // every first-frame failure — which filters nothing and diagnoses nothing.
    //
    // Not asserted by releasing the worker for real: a released worker proceeds to the
    // governed import and a model load, which this file must not trigger (it stages no cache
    // and a download is not a test).
    const bad = new Uint8Array([0xff, 0xfe, 0xfd, 0xc3, 0x28]);
    const frame = new Uint8Array(4 + bad.length);
    new DataView(frame.buffer).setUint32(0, bad.length, true);
    frame.set(bad, 4);

    const r = await spawnWorkerWithFrames([WORKER_PROFILE_FLAG, 'cpu/q8'], [frame]);
    const gate = await spawnWorkerWithFrames(
      [WORKER_PROFILE_FLAG, 'cpu/q8'], [releaseFrameWithExtraKey('Zother')]);

    expect(r.exitCode).toBe(EXIT_WORKER_PROTOCOL);
    expect(r.stderr).not.toBe(gate.stderr);
    expect(r.stderr).toContain('worker: ');
    expect(rawErrorHits(r.stderr)).toEqual([]);
  }, 90_000);

  test('a framing fatal reports the closed reason, not the serialized FramingError', async () => {
    // A 4-byte length prefix over §4.6's 2 MiB request cap. `FrameReader` raises
    // `oversize_prefix` **without allocating**, and the pre-change line serialised the whole
    // `FramingError` — whose message is `${reason}: ${detail}`, with the detail built from
    // what the peer sent.
    const oversize = new Uint8Array(4);
    new DataView(oversize.buffer).setUint32(0, 0xffff_ffff, true);
    const r = await spawnWorkerWithFrames([WORKER_PROFILE_FLAG, 'cpu/q8'], [oversize]);

    expect(r.exitCode).toBe(EXIT_WORKER_PROTOCOL);
    expect(r.stderr).toContain('worker: framing fatal: oversize_prefix');
    expect(rawErrorHits(r.stderr)).toEqual([]);
    // `FramingError` sets `name`, so a serialized one would have read `FramingError: ...`.
    expect(r.stderr).not.toContain('FramingError');
    await assertOnlyPreludeOutput(r);
  }, 60_000);
});

async function assertOnlyPreludeOutput(r: SpawnCapture): Promise<void> {
  if (process.platform !== 'linux') { expect(r.stdoutBytes).toBe(0); return; }
  const { parseLinuxGuard } = await import('../../src/embedding/broker/linux-bootstrap.js');
  expect(r.stdoutFrames).toHaveLength(1);
  const guard = parseLinuxGuard(r.stdoutFrames[0]!);
  expect(guard?.type).toBe('guarded');
  expect(r.stdoutBytes).toBe(encodeResponseFrame(r.stdoutFrames[0]!).byteLength);
  expect(r.stdoutFrames.some(frame => JSON.parse(frame).status === 'ready')).toBe(false);
}

/* ========================================================================= */
/* 4. The real supervisor entrypoint — its argv does not reach stderr         */
/* ========================================================================= */

describe('CP-063 §13.5.1 — supervisor-main refuses an argv without echoing it', () => {
  test('an unknown flag yields exactly `supervisor: fatal: bad_argument`', async () => {
    // `parseSupervisorArguments` composes `unknown argument ${flag}` from `process.argv`, and
    // the pre-change line wrote that to stderr — on a process whose real argv carries `R` and
    // the endpoint name.
    const flag = `--${SENTINEL}`;
    const child = Bun.spawn([process.execPath, SUPERVISOR_ENTRY, flag], {
      cwd: PACKAGE_ROOT,
      env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stderrText, stdoutText, exitCode] = await Promise.all([
      new Response(child.stderr as unknown as ReadableStream).text(),
      new Response(child.stdout as unknown as ReadableStream).text(),
      child.exited,
    ]);

    expect(exitCode).toBe(EXIT_SUPERVISOR_FATAL);
    expect(stderrText).toBe(fatalClassLine('supervisor', 'bad_argument'));
    expect(stderrText).not.toContain(SENTINEL);
    expect(rawErrorHits(stderrText)).toEqual([]);
    // §4.8a: this process's stdout is not a protocol channel and stays quiet regardless.
    expect(stdoutText).toBe('');
  }, 60_000);
});

/* ========================================================================= */
/* 5. The source itself — every stderr writer, and the mutation that fails    */
/* ========================================================================= */

/**
 * The behavioural arms above reach `die()` and `supervisor-main`'s refusal. They do **not**
 * reach `worker.ts`'s entrypoint `.catch` — the site B4 actually caught — because getting
 * there means a governed import and a model load, which this file must not trigger.
 *
 * So that site is held by a source assertion instead, and the assertion is built to be able
 * to fail: the same predicate is run over a synthetic source carrying the pre-change write,
 * and that run must report a violation. Without that half, "no violations found" would be
 * satisfied by a predicate that had stopped looking.
 */
interface StderrWrite { readonly file: string; readonly argText: string }

/** Every `process.stderr.write(...)` in a source, with the exact text of its argument. */
function stderrWrites(label: string, code: string): StderrWrite[] {
  const file = ts.createSourceFile(label, code, ts.ScriptTarget.Latest, true);
  const found: StderrWrite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'write'
      && ts.isPropertyAccessExpression(node.expression.expression)
      && node.expression.expression.name.text === 'stderr'
      && ts.isIdentifier(node.expression.expression.expression)
      && node.expression.expression.expression.text === 'process') {
      found.push({ file: label, argText: node.arguments.map((a) => a.getText(file)).join(', ') });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** A write violates §13.5.1 if its argument serialises an exception by any of the three routes. */
const FORBIDDEN_IN_STDERR_ARGUMENT = ['String(', '.message', '.stack'] as const;

const violations = (writes: readonly StderrWrite[]): string[] =>
  writes
    .filter((w) => FORBIDDEN_IN_STDERR_ARGUMENT.some((f) => w.argText.includes(f)))
    .map((w) => `${w.file}: ${w.argText}`);

const BROKER_SRC = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');

describe('CP-063 §13.5.1 — no stderr writer in the two entrypoints serialises an exception', () => {
  test('the audited writer set is exactly what this file has reasoned about', () => {
    // Pinned by count so a NEW stderr writer added later fails here rather than joining the
    // audited set silently. Failing this arm is the signal to audit the new site, not to
    // raise the number.
    const worker = stderrWrites('worker.ts', readFileSync(join(BROKER_SRC, 'worker.ts'), 'utf8'));
    const supervisor = stderrWrites(
      'supervisor-main.ts', readFileSync(join(BROKER_SRC, 'supervisor-main.ts'), 'utf8'));

    expect({ worker: worker.length, supervisor: supervisor.length })
      .toEqual({ worker: 4, supervisor: 2 });

    // `die`'s composer, CP-stm-106's GPU load-phase line, the argv refusal deliberately left in
    // place (see below), and the entrypoint catch.
    //
    // CP-stm-106 G1 audit of the fourth writer (§2.7 "Finding why GPU workers fail"): its only
    // interpolation is `phase`, typed `'loading' | 'warmup'` (embedding-core.ts onPhase), emitted
    // only for a non-CPU request and wrapped so it cannot fail a load. It carries no exception
    // text; the predicate below still checks it.
    expect(worker.map((w) => w.argText)).toEqual([
      '`worker: ${message}\\n`',
      '`worker: gpu_phase=${phase}\\n`',
      '`worker: ${parsed.reason}\\n`',
      "fatalLine('worker', e)",
    ]);
    expect(supervisor.map((w) => w.argText)).toEqual([
      "fatalClassLine('supervisor', 'bad_argument')",
      "fatalLine('supervisor', error)",
    ]);
  });

  test('none of them serialises an exception — and the identical predicate FAILS on the pre-change source', () => {
    const worker = stderrWrites('worker.ts', readFileSync(join(BROKER_SRC, 'worker.ts'), 'utf8'));
    const supervisor = stderrWrites(
      'supervisor-main.ts', readFileSync(join(BROKER_SRC, 'supervisor-main.ts'), 'utf8'));
    expect(violations([...worker, ...supervisor])).toEqual([]);

    // CONFUSABLE NEGATIVE / MUTATION IN MINIATURE. This is exactly the expression the change
    // removed from `worker.ts`'s entrypoint catch; restoring it in source must make the arm
    // above fail, and here it does.
    const mutated = [
      'if (import.meta.main) {',
      '  runWorker({ binding: parsed.binding })',
      '    .catch((e: unknown) => {',
      '      process.stderr.write(`worker: fatal: ${String(e)}\\n`);',
      '    });',
      '}',
    ].join('\n');
    const mutatedWrites = stderrWrites('mutated-worker.ts', mutated);
    expect(mutatedWrites).toHaveLength(1);
    expect(violations(mutatedWrites)).toHaveLength(1);

    // And the other two routes the clause names, so the predicate is not a `String(`-only check.
    for (const route of ['process.stderr.write(`x ${e.message}`);', 'process.stderr.write(e.stack ?? "");']) {
      expect(violations(stderrWrites('m.ts', route))).toHaveLength(1);
    }
  });

  test('`worker.ts` still echoes its own argv refusal — recorded as a Rev-44 item, not hidden', () => {
    // The symmetric site to `supervisor-main.ts`'s `bad_argument`, deliberately NOT changed:
    // a landed B1 arm asserts this worker's stderr contains `missing required argument`
    // (`embedding-broker-profile-route.test.ts`), so closing it is a test change as well as a
    // source change and was outside this task's named scope.
    //
    // Asserted rather than left as a comment: if someone closes it later, this arm fails and
    // the Rev-44 item is discharged deliberately instead of drifting out of the record.
    const worker = stderrWrites('worker.ts', readFileSync(join(BROKER_SRC, 'worker.ts'), 'utf8'));
    expect(worker.map((w) => w.argText)).toContain('`worker: ${parsed.reason}\\n`');
  });
});
