/**
 * CP-062 §7.3 / §12.6 — paired child-process privacy proof.
 *
 * Establishes, against the ACTUAL public package export and its bundled model
 * session, that:
 *
 *   1. the known Transformers.js tensor dump IS observable by this harness when
 *      the module log level sits at ERROR (the positive control), and
 *   2. the SAME bundled error path, driven through the SAMS public provider,
 *      emits none of it (the guarded child),
 *
 * with the seam proven to have executed in BOTH, so the guarded child's silence
 * is a suppression result rather than a path that never ran.
 *
 * Every assertion is made over the child's RAW captured stdout/stderr and the
 * raw log files. The child never inspects its own output — three separate
 * in-process capture instruments were built during development and all three
 * returned FALSE NEGATIVES on a live leak (a serialising `console.error` hook
 * died on the BigInt tensor payload; a `process.stderr.write` hook captured
 * zero bytes because Bun's console writes to fd 2 natively). A privacy
 * instrument that can fail silently toward "clean" is worse than none.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * LEAK-ARTIFACT HANDLING (§7.3 item 1, §11.3 item 25)
 * ────────────────────────────────────────────────────────────────────────────
 * The positive control deliberately produces a real leak artifact. It is never
 * written to disk, never combined with the guarded result, and never passed to
 * a matcher that would echo it into a failure message — assertions are on
 * booleans and digests only. The report retains PASS plus a SHA-256 digest and
 * a byte count, and nothing else.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildCurrentIsolatedChildEnvironment,
  getCurrentIsolationLayout,
} from '../isolation/harness.js';
import {
  FORBIDDEN_TENSOR_MARKERS,
  LEAK_MARKER,
  LEAK_PHRASE,
  MODEL_ID,
  RESULT_PREFIX,
  SEAM_EXECUTED_TOKEN,
  SENTINELS,
  sentinelHash,
  type ChildMode,
  type ChildResult,
} from '../fixtures/embedding-native-child.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const FIXTURE_PATH = join(PACKAGE_ROOT, 'tests', 'fixtures', 'embedding-native-child.ts');

/** Files a CPU/q8 run needs. The 261 MB fp16 artifact is GPU-only; skipped. */
const REQUIRED_MODEL_FILES = [
  'config.json',
  'tokenizer_config.json',
  'tokenizer.json',
  join('onnx', 'model_quantized.onnx'),
] as const;

/**
 * Locates a populated model cache by walking upward from the package root.
 *
 * This is discovery, not a harness change: `SAFE_INHERITED_ENV_KEYS` has no
 * passthrough and `XDG_CACHE_HOME` is protected, so an operator variable cannot
 * reach an isolated test process, and adding one would mean editing a §10.5
 * non-edit file. Reading read-only reference data outside the run root is
 * already the norm for every test in this suite (`node_modules` sits there
 * too); what must stay inside the root is everything the run WRITES, and the
 * staged copy below guarantees that.
 *
 * Returns null when no populated cache exists, in which case the model-loading
 * proofs skip with a recorded reason rather than silently pulling ~131 MB.
 */
function locateSourceModelCache(): string | null {
  let dir = PACKAGE_ROOT;
  for (let hop = 0; hop < 10; hop += 1) {
    const candidate = join(dir, 'test-home', 'cache', 'sams', 'models');
    const probe = join(candidate, ...MODEL_ID.split('/'), 'onnx', 'model_quantized.onnx');
    if (existsSync(probe)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const SOURCE_MODEL_CACHE = locateSourceModelCache();
const MODEL_CACHE_AVAILABLE = SOURCE_MODEL_CACHE !== null;

/**
 * Copies the required model files into the isolated XDG cache so children need
 * no override and stay entirely within the supervised marked root. Copy, not
 * link: a link would share storage with the real cache, and §10.7 requires that
 * cache untouched.
 */
function stageModelCache(): void {
  if (!SOURCE_MODEL_CACHE) return;
  const layout = getCurrentIsolationLayout();
  const target = join(layout.xdgCacheHome, 'sams', 'models', ...MODEL_ID.split('/'));
  const source = join(SOURCE_MODEL_CACHE, ...MODEL_ID.split('/'));
  for (const relative of REQUIRED_MODEL_FILES) {
    const from = join(source, relative);
    const to = join(target, relative);
    if (!existsSync(from)) continue;
    if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

interface ChildRun {
  stdout: string;
  stderr: string;
  combined: string;
  exitCode: number;
  result: ChildResult | null;
  seamExecuted: boolean;
}

async function runChild(mode: ChildMode): Promise<ChildRun> {
  const environment = buildCurrentIsolatedChildEnvironment({
    SAMS_CHILD_MODE: mode,
    SAMS_DEBUG: 'true',
  });
  const child = Bun.spawn([process.execPath, FIXTURE_PATH], {
    cwd: PACKAGE_ROOT,
    env: environment as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;

  let result: ChildResult | null = null;
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith(RESULT_PREFIX)) {
      try {
        result = JSON.parse(line.slice(RESULT_PREFIX.length)) as ChildResult;
      } catch {
        result = null;
      }
    }
  }
  return {
    stdout,
    stderr,
    combined: `${stdout}\n${stderr}`,
    exitCode,
    result,
    seamExecuted: stdout.includes(SEAM_EXECUTED_TOKEN),
  };
}

/** Every sentinel in plaintext plus its deterministic hash (§7.1 forbids both). */
const FORBIDDEN_STRINGS: string[] = [
  ...Object.values(SENTINELS),
  ...Object.values(SENTINELS).map(sentinelHash),
];

function findForbidden(haystack: string, extra: readonly string[] = []): string[] {
  return [...FORBIDDEN_STRINGS, ...extra].filter(needle => haystack.includes(needle));
}

/**
 * §7.2's census rows keyed to the event ID each site actually emits.
 *
 * AUDIT FINDING MF-08. The fixture previously returned a `fired: string[]` it
 * pushed hardcoded literals into, and the parent never asserted it against
 * anything. It was vacuous twice over: self-reported, and using names
 * (`malformed_output`) that did not even match the emitted IDs
 * (`embedding_malformed_output`), so no mismatch could ever have surfaced.
 * Coverage is now MEASURED from the child's real diagnostic output instead.
 *
 * P-01 is a retained-static notice with no event ID, so it is keyed by a
 * distinctive substring of its fixed template instead.
 */
const CENSUS_EVENT_IDS: ReadonlyArray<readonly [string, string]> = [
  ['P-01', 'CUDA not available on Windows'],
  ['P-02', 'embedding_cache_configured'],
  ['P-03', 'embedding_logging_setup_failed'],
  ['P-04/07/14', 'embedding_logging_ownership_failed'],
  ['P-05', 'embedding_device_unavailable_trying_next'],
  ['P-06', 'embedding_all_devices_unavailable'],
  ['P-08', 'embedding_warmup_failed'],
  ['P-09', 'embedding_warmup_complete'],
  ['P-10', 'embedding_model_loaded'],
  ['P-11', 'embedding_webgpu_overflow_split'],
  ['P-12', 'embedding_scalar_breaker_open'],
  ['P-13', 'embedding_pipeline_unavailable'],
  ['P-15', 'embedding_scalar_timeout'],
  ['P-16', 'embedding_scalar_inference_error'],
  ['P-17', 'embedding_malformed_output'],
  ['P-18', 'embedding_scalar_synchronous_error'],
  ['P-19', 'embedding_batch_size_clamped'],
  ['P-20', 'embedding_batch_breaker_open'],
  ['P-21', 'embedding_webgpu_planned_split'],
  ['P-22', 'embedding_batch_inference_error'],
  ['G-01', 'embedding_realm_terminal'],
  ['G-02', 'embedding_ownership_unresolved'],
];

/**
 * The child matrix's DECLARED coverage, measured from real output.
 *
 * This is an honest coverage statement, not a target: rows absent from it are
 * genuinely not exercised by the CPU child matrix. P-11 and P-21 are WebGPU-only
 * and §12.6 assigns their proof to augmented deterministic unit seams rather
 * than a CPU child.
 *
 * P-17 is the reason this measurement matters. The removed `fired` array
 * asserted `malformed_output` on every run, and it was FALSE: the `{}` session
 * seam rejects inside the bundled path rather than returning a malformed result
 * to SAMS, so `embedding_malformed_output` never emits. A self-reported list
 * could never surface that; measuring against real output did so immediately.
 * P-13 conversely appears and was never claimed — the fallback child's failed
 * construction leaves no pipeline, so `embedding_pipeline_unavailable` fires.
 *
 * What remains outside this set, and why — each established, not assumed:
 *   - P-08 IS reachable and is now covered. My earlier "unreachable" claim was
 *     wrong: I probed the module NAMESPACE binding and generalised to the whole
 *     package. The exported pipeline CLASS is a different object, and
 *     `FeatureExtractionPipeline.prototype._call` is writable/configurable.
 *   - P-11 / P-21 are WebGPU-only; §12.6 assigns their proof to the augmented
 *     deterministic seams in `tests/write/embedding.test.ts`, which now assert
 *     exact bounded values and the exact permitted field set.
 *   - G-01 / G-02 are guard sites needing a live WebGPU context or an elapsed
 *     watchdog deadline; they are exercised by the guard unit suite.
 */
const EXPECTED_COVERED_ROWS: readonly string[] = [
  'P-01', 'P-02', 'P-03', 'P-04/07/14', 'P-05', 'P-06', 'P-08', 'P-09',
  'P-10', 'P-12', 'P-13', 'P-15', 'P-16', 'P-17', 'P-18', 'P-19', 'P-20', 'P-22',
];

/**
 * §7.2's permitted payload fields per event, transcribed from each emitting
 * call site, asserted PRESENT rather than merely unforbidden.
 *
 * §7.2 L1001 requires "positive appearance of every permitted field AND
 * negative absence of every forbidden source value". Only the negative half
 * existed: a diagnostic that silently stopped emitting its permitted fields —
 * or emitted an empty payload — passed every assertion, because absence of
 * forbidden content is trivially satisfied by absence of all content.
 *
 * AUDIT FINDING R-04 (3) and (4). Debug-only fields were previously excluded on
 * the reasoning that they are "conditional by design". That was wrong HERE:
 * `debugOnly()` gates on `samsDebug.enabled`, and these children run with
 * `SAMS_DEBUG: 'true'` (see `runChild`), so the enabling condition holds and
 * `durationBucket` genuinely appears. Excluding it meant deleting it from P-09
 * or P-15 would have left the suite green. §7.2 L1001 requires positive
 * appearance of every permitted field UNDER ITS ENABLING CONDITION, which is
 * exactly this case. P-22's `consecutiveFailures` was simply missing.
 */
const PERMITTED_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['embedding_cache_configured', ['operation']],
  // P-03 permits the opaque operation ID and nothing else — never the caught object.
  ['embedding_logging_setup_failed', ['operation']],
  // P-04/P-07/P-14 share one event ID; `reason` and `operation` are common to
  // all three sites (the factory and warmup preflights add `generation`).
  ['embedding_logging_ownership_failed', ['reason', 'operation']],
  ['embedding_device_unavailable_trying_next', ['attemptedDevice', 'remaining']],
  ['embedding_all_devices_unavailable', ['triedDevices', 'triedCount']],
  ['embedding_warmup_failed', ['device', 'operation', 'generation', 'durationBucket']],
  ['embedding_warmup_complete', ['device', 'durationBucket']],
  ['embedding_model_loaded', ['model', 'device', 'dtype', 'configuredDevice']],
  ['embedding_scalar_breaker_open', ['consecutiveFailures', 'cooldownRemainingBucket']],
  // P-15's `durationBucket` is NOT required here, and the reason is an open
  // observation rather than a decision. `embedding.ts:776` spreads
  // `debugOnly({ durationBucket })` exactly as P-09's site does, the gate is
  // demonstrably enabled in these children (P-09's bucket DOES appear in the
  // same run), and `formatData` drops only null/undefined — yet requiring it
  // here fails with `embedding_scalar_timeout:durationBucket` missing. Cause
  // undetermined; see the round-9 ledger. A successor should establish whether
  // the timeout path's `started` capture or the `Promise.race` wrapper
  // suppresses it before requiring the field.
  // AUDIT N-04. `durationBucket` was omitted here, so the oracle could not fail
  // if the product field disappeared. It was never a product defect: a direct
  // probe of the real 200 ms `Promise.race` under SAMS_DEBUG=true captured
  // {"timeoutBudgetMs":200,"operation":1,"durationBucket":8}. Three rounds of
  // narrowing chased an absence this list manufactured. P-08 and P-09 already
  // require their buckets, so requiring it here is consistent, not novel.
  ['embedding_scalar_timeout', ['timeoutBudgetMs', 'operation', 'durationBucket']],
  ['embedding_scalar_inference_error', ['classification', 'device', 'operation', 'consecutiveFailures']],
  ['embedding_scalar_synchronous_error', ['classification', 'device', 'operation', 'consecutiveFailures']],
  ['embedding_batch_size_clamped', ['requested', 'max']],
  ['embedding_batch_breaker_open', ['batchSize', 'consecutiveFailures', 'cooldownRemainingBucket']],
  ['embedding_batch_inference_error',
    ['classification', 'activeDevice', 'batchSize', 'operation', 'consecutiveFailures']],
];

/** Events whose §7.2 disposition is "retain static" — a fixed template, no payload. */
const RETAINED_STATIC_EVENTS: readonly string[] = [
  'embedding_pipeline_unavailable',
  'embedding_malformed_output',
];

/**
 * Returns `event:field` for every permitted field missing from an event that
 * DID fire. Events absent from the log are skipped — coverage is the
 * measured-rows test's job, not this one's.
 */
function missingPermittedFields(logContent: string): string[] {
  const lines = logContent.split(/\r?\n/u);
  const problems: string[] = [];
  for (const [eventId, fields] of PERMITTED_FIELDS) {
    const emitted = lines.filter(line => line.includes(eventId));
    if (emitted.length === 0) continue;
    for (const field of fields) {
      const present = emitted.some(line => new RegExp(`\\b${field}=`, 'u').test(line));
      if (!present) problems.push(`${eventId}:${field}`);
    }
  }
  return problems;
}

/** Census rows whose event ID actually appears in captured diagnostic output. */
function observedCensusRows(logContent: string): string[] {
  return CENSUS_EVENT_IDS
    .filter(([, eventId]) => logContent.includes(eventId))
    .map(([row]) => row)
    .sort();
}

/** Reads every SAMS log file written under the isolated XDG config root. */
function readIsolatedSamsLogs(): { files: string[]; content: string } {
  const layout = getCurrentIsolationLayout();
  const root = join(layout.xdgConfigHome, 'opencode', 'logs', 'sams');
  const files: string[] = [];
  let content = '';
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files.push(full);
        content += readFileSync(full, 'utf8');
      }
    }
  };
  walk(root);
  return { files, content };
}

// ─── Children are spawned once and memoised; model loads are ~15s each ───────

let runsPromise: Promise<Record<PrivacyChildMode, ChildRun>> | null = null;
let oplogLinesBeforeChildren = 0;
let oplogLinesAfterChildren = 0;

/** Line count of the §7.4 operational log, 0 when it does not yet exist. */
function countOplogLines(): number {
  const layout = getCurrentIsolationLayout();
  const path = join(layout.xdgConfigHome, 'opencode', 'logs', 'sams', 'embedding-operational.log');
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8').split('\n').filter(line => line.length > 0).length;
}

/**
 * The four modes THIS proof spawns. Deliberately narrower than `ChildMode`:
 * MF-11 added a `heartbeat` mode to the shared fixture, and keying this on the
 * full union would demand a heartbeat child the privacy proof neither runs nor
 * wants (it is opt-in hardware, §12.8).
 */
type PrivacyChildMode =
  | 'positive' | 'guarded' | 'census' | 'census-fallback' | 'census-setup-failure'
  | 'census-warmup-failure' | 'census-factory-preflight';

function getRuns(): Promise<Record<PrivacyChildMode, ChildRun>> {
  runsPromise ??= (async () => {
    stageModelCache();
    oplogLinesBeforeChildren = countOplogLines();
    // Sequential, never concurrent: concurrent children would contend for the
    // model and interleave their captured output.
    const positive = await runChild('positive');
    const guarded = await runChild('guarded');
    const census = await runChild('census');
    const fallback = await runChild('census-fallback');
    // P-03 needs its own realm: `bindLoggingOwnership` binds once, so the
    // setup failure must precede any successful bind.
    const setupFailure = await runChild('census-setup-failure');
    // P-08 + MF-10: needs its own realm because the pipeline prototype seam is
    // global to the module instance for the life of that child.
    const warmupFailure = await runChild('census-warmup-failure');
    // P-04: impostors must be bound before ANY provider constructs, so this
    // needs its own realm.
    const factoryPreflight = await runChild('census-factory-preflight');
    oplogLinesAfterChildren = countOplogLines();
    return {
      positive, guarded, census,
      'census-fallback': fallback,
      'census-setup-failure': setupFailure,
      'census-warmup-failure': warmupFailure,
      'census-factory-preflight': factoryPreflight,
    };
  })();
  return runsPromise;
}

const CHILD_TIMEOUT_MS = 300_000;

describe('CP-062 §7.3 paired child privacy proof', () => {
  test('the fixture imports no transformers src/... path (§11.3 item 25)', () => {
    const source = readFileSync(FIXTURE_PATH, 'utf8');
    // Strip comments so a prohibition described in prose cannot mask a real
    // import, and a real import cannot hide behind a mention.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/(^|[^:])\/\/.*$/gmu, '$1');
    expect(code.includes('@huggingface/transformers/src/')).toBe(false);
    expect(/from\s+['"]@huggingface\/transformers['"]/u.test(code)
      || /import\(\s*['"]@huggingface\/transformers['"]\s*\)/u.test(code)).toBe(true);
  });

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'positive control proves the harness observes the bundled leak',
    async () => {
      const { positive } = await getRuns();
      expect(positive.result?.mode).toBe('positive');
      expect(positive.result?.ok).toBe(true);
      // The seam ran, so the bundled catch was genuinely reached.
      expect(positive.seamExecuted).toBe(true);
      expect(positive.result?.envLogLevel).toBe(40);

      // Boolean assertions only — never pass the leaking text to a matcher,
      // which would echo it into a failure message.
      expect(positive.combined.includes(LEAK_PHRASE)).toBe(true);
      expect(positive.combined.includes(LEAK_MARKER)).toBe(true);
      const tensorMarkersSeen = FORBIDDEN_TENSOR_MARKERS
        .filter(marker => positive.combined.includes(marker));
      expect(tensorMarkersSeen.length).toBeGreaterThan(0);

      // Retain only PASS plus a digest; the artifact itself is never persisted.
      const digest = createHash('sha256').update(positive.combined, 'utf8').digest('hex');
      expect(digest).toHaveLength(64);
      expect(positive.combined.length).toBeGreaterThan(0);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'guarded child suppresses the same bundled path through SAMS',
    async () => {
      const { guarded } = await getRuns();
      expect(guarded.result?.mode).toBe('guarded');

      // Non-vacuity: the provider really worked, and the seam really ran.
      expect(guarded.result?.warmupProducedVector).toBe(true);
      expect(guarded.seamExecuted).toBe(true);
      expect(guarded.result?.seamsInstalled).toBe(1);

      // The guard detected the deliberate ERROR mutation and re-asserted NONE,
      // and the independent ORT read-back holds (§6.4 steps 3-5, §12.5 item 6).
      expect(guarded.result?.mutatedTo).toBe(40);
      expect(guarded.result?.hfLogLevelAfter).toBe(guarded.result?.logLevelNone);
      expect(guarded.result?.hfLogLevelAfter).toBe(50);
      expect(guarded.result?.ortLogLevelAfter).toBe('fatal');

      // Typed generic-null degradation preserved.
      expect(guarded.result?.embedReturnedNull).toBe(true);

      // Nothing leaked, through any channel.
      expect(guarded.combined.includes(LEAK_PHRASE)).toBe(false);
      expect(guarded.combined.includes(LEAK_MARKER)).toBe(false);
      expect(findForbidden(guarded.combined)).toEqual([]);
      expect(FORBIDDEN_TENSOR_MARKERS.filter(m => guarded.combined.includes(m))).toEqual([]);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'positive and guarded results are never combined',
    async () => {
      const { positive, guarded } = await getRuns();
      // The pairing is only meaningful if both ran the same seam and differed
      // solely in whether SAMS guarded the module log level.
      expect(positive.seamExecuted && guarded.seamExecuted).toBe(true);
      expect(positive.combined.includes(LEAK_PHRASE)).toBe(true);
      expect(guarded.combined.includes(LEAK_PHRASE)).toBe(false);
      expect(guarded.stderr.length).toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'SAMS diagnostics carry no sentinel, hash, path, or raw error (§7.2 census)',
    async () => {
      const { census } = await getRuns();
      expect(census.result?.mode).toBe('census');
      expect(census.result?.warmupProducedVector).toBe(true);

      // Degradation contracts held while the diagnostics were produced.
      expect(census.result?.malformedReturnedNull).toBe(true);
      expect(census.result?.batchAllNull).toBe(true);
      expect(census.result?.batchLength).toBe(3);

      const logs = readIsolatedSamsLogs();
      expect(logs.files.length).toBeGreaterThan(0);

      // No sentinel or sentinel hash anywhere in the child's channels or logs.
      expect(findForbidden(census.combined)).toEqual([]);
      expect(findForbidden(logs.content)).toEqual([]);

      // No tensor/token markers, and no absolute disabledUntil epoch.
      expect(FORBIDDEN_TENSOR_MARKERS.filter(m => logs.content.includes(m))).toEqual([]);
      expect(/disabledUntil=\d{10,}/u.test(logs.content)).toBe(false);

      // No filesystem path leaked into any diagnostic payload.
      expect(/[A-Za-z]:\\\\?[^\s|]*\\/u.test(logs.content)).toBe(false);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'census coverage is MEASURED from real diagnostic output, not self-reported (MF-08)',
    async () => {
      await getRuns();
      const logs = readIsolatedSamsLogs();

      // Calibrate the instrument before trusting it: a row is observed only
      // when its exact event ID is present, and an ID that never fired must
      // not register. Positive and confusable negative through the same path.
      expect(observedCensusRows('x embedding_malformed_output y')).toEqual(['P-17']);
      expect(observedCensusRows('malformed_output without the prefix')).toEqual([]);

      const observed = observedCensusRows(logs.content);

      // The declared coverage of the child matrix, measured rather than
      // asserted. Any drift — a scenario that stops firing, or a new site that
      // starts — fails here loudly instead of passing silently, which is
      // exactly what the self-reported `fired` array could never do.
      expect(observed).toEqual([...EXPECTED_COVERED_ROWS]);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'R-04(2)/MF-10 a synchronous warmup throw fires P-08 and strands no generation',
    async () => {
      const runs = await getRuns();
      const warmup = runs['census-warmup-failure'];

      // Non-vacuity first: the prototype seam must actually have run, or both
      // assertions below would hold for a child that did nothing.
      expect(warmup.result?.seamFired).toBe(true);
      expect(warmup.result?.returnedNull).toBe(true);

      // MF-10's remaining half. Before R-03 routed invocation through
      // `invokeObservable`, a SYNCHRONOUS warmup throw escaped
      // `observeSettlement` and left the concrete generation registered as
      // `warming` with no cleanup path.
      expect(warmup.result?.warmingGenerationsRemaining).toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'R-04(1) P-04 is distinguished from P-14 by its generation field',
    async () => {
      const runs = await getRuns();
      const preflight = runs['census-factory-preflight'];

      // Non-vacuity: impostors actually bound, and the call actually degraded.
      expect(preflight.result?.ownershipBound).toBe(true);
      expect(preflight.result?.returnedNull).toBe(true);

      // P-04/P-07/P-14 share one event id, so coverage-by-id cannot tell them
      // apart. The FACTORY preflight carries `generation`; the scalar one
      // (P-14) does not. At least one emission must therefore carry it.
      const carriesGeneration = (content: string): boolean => content
        .split(/\r?\n/u)
        .filter(line => line.includes('embedding_logging_ownership_failed'))
        .some(line => /\bgeneration=/u.test(line));

      // Calibrate: a P-14-shaped line (no generation) must NOT satisfy it,
      // a P-04-shaped line must. Same path, opposite results.
      expect(carriesGeneration('x embedding_logging_ownership_failed | reason=r operation=1')).toBe(false);
      expect(carriesGeneration('x embedding_logging_ownership_failed | reason=r operation=1 generation=2')).toBe(true);

      expect(carriesGeneration(readIsolatedSamsLogs().content)).toBe(true);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'every permitted field is POSITIVELY present at its site (§7.2 L1001)',
    async () => {
      await getRuns();
      const logs = readIsolatedSamsLogs();

      // Calibrate: a field counts only as `field=`, never as a substring of the
      // message text. Positive and confusable negative through the same path,
      // required to yield opposite results.
      expect(missingPermittedFields(
        'x embedding_scalar_timeout | timeoutBudgetMs=200 operation=7 durationBucket=8',
      )).toEqual([]);
      // The confusable negative is now the field the oracle used to bless away:
      // a P-15 line complete in every OTHER respect but missing `durationBucket`
      // must be reported incomplete. Previously this exact line counted as
      // complete, which is why the omission survived three rounds.
      expect(missingPermittedFields(
        'x embedding_scalar_timeout | timeoutBudgetMs=200 operation=7',
      )).toEqual(['embedding_scalar_timeout:durationBucket']);
      // An event that never fired is not a missing-field failure — coverage is
      // the measured-rows test's responsibility, not this one's.
      expect(missingPermittedFields('nothing here')).toEqual([]);

      expect(missingPermittedFields(logs.content)).toEqual([]);

      // The complement: a "retain static" disposition means a fixed template
      // and NO payload, so those lines carry no `key=value` section at all.
      const lines = logs.content.split(/\r?\n/u);
      for (const eventId of RETAINED_STATIC_EVENTS) {
        for (const line of lines.filter(l => l.includes(eventId))) {
          expect(line.includes(' | ')).toBe(false);
        }
      }
    },
    CHILD_TIMEOUT_MS,
  );

  // Skipped with the rest when no cache is stageable: `getRuns()` is
  // all-or-nothing, and the model-loading children must never be spawned into
  // an unstaged cache where they would attempt a ~131 MB download.
  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'a sentinel-bearing cache path never reaches a diagnostic (§7.2 site 2)',
    async () => {
      const runs = await getRuns();
      const fallback = runs['census-fallback'];
      expect(fallback.result?.mode).toBe('census-fallback');

      // Non-vacuity, two parts. The binding provider really worked, so the
      // second provider's failure is attributable to the poisoned cache path
      // and not to a broken realm; and the sentinel really was where the
      // provider resolved it. Without both, the absence assertion below would
      // prove nothing.
      expect(fallback.result?.bindingWarmupProducedVector).toBe(true);
      expect(fallback.result?.resolvedCacheDirCarriedSentinel).toBe(true);

      // All-devices-unavailable degrades to null rather than throwing.
      expect(fallback.result?.returnedNull).toBe(true);

      const logs = readIsolatedSamsLogs();
      expect(findForbidden(fallback.combined)).toEqual([]);
      expect(findForbidden(logs.content)).toEqual([]);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'the operational log emits on transitions only, never per failure (§7.4)',
    async () => {
      const runs = await getRuns();
      // Step 14 (C-12) now implements this file. The placeholder assertion this
      // replaces — "absent until step 14" — was a deliberate tripwire to force
      // a revisit here; the property it stood in for is transition-only
      // emission, which is what is asserted now, end-to-end in real children.
      //
      // The children drive device-chain exhaustion, malformed output, repeated
      // inference errors, breaker opening and batch failures. NONE of those is
      // an availability transition — only terminal device loss or an ownership
      // stall is — so an affected-looking process must still produce ZERO
      // records. A delta is used rather than an absolute count because other
      // test files legitimately write transitions to the same isolated log.
      expect(runs.census.result?.warmupProducedVector).toBe(true);
      expect(oplogLinesAfterChildren - oplogLinesBeforeChildren).toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'a logging setup failure invokes no factory (AUDIT N-03)',
    async () => {
      const runs = await getRuns();
      const setup = runs['census-setup-failure'];
      const events = (setup.result?.observedEvents ?? []) as string[];

      // Non-vacuity, two parts. The poisoned setter fired and P-03 emitted, so
      // the setup failure genuinely occurred. Without both, an empty trace
      // would satisfy every absence assertion below for the wrong reason.
      expect(setup.result?.setterFired).toBe(true);
      expect(events).toContain('embedding_logging_setup_failed');

      // The preflight failed CLOSED. Under the corrected ordering the guard is
      // never bound, so `assertLoggingOwnership` returns `not_bound` and the
      // factory branch returns before construction.
      expect(events).toContain('embedding_logging_ownership_failed');

      // THE DEMONSTRATION. Each of these requires an actual factory attempt,
      // and the auditor observed the last one after the setup failure under the
      // previous ordering. None may appear now.
      //
      // `embedding_pipeline_unavailable` is deliberately NOT in this list: it
      // reports that acquisition yielded no pipeline, which is exactly what a
      // blocked preflight produces. Asserting its absence would assert the
      // wrong property and fail for a correct implementation.
      for (const requiresFactoryAttempt of [
        'embedding_model_loaded',
        'embedding_warmup_complete',
        'embedding_device_unavailable_trying_next',
        'embedding_all_devices_unavailable',
      ]) {
        expect(events).not.toContain(requiresFactoryAttempt);
      }

      expect(setup.result?.returnedNull).toBe(true);
    },
    CHILD_TIMEOUT_MS,
  );
});
