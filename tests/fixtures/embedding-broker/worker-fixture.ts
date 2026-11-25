/**
 * CP-063 Stage A — a REAL worker child, in an isolated home with a copied model closure.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 6).
 * Frozen by: CP-063 §7.2a ("Real worker in the isolated child environment with a copied —
 * never linked — model closure and an isolated model-cache/log/config/state/data/home/temp
 * root"), §4.8 step 4, §4.8a.
 *
 * ## It spawns the real entrypoint, not a re-implementation of it
 *
 * The child is `bun src/embedding/broker/worker.ts`, whose `import.meta.main` guard runs
 * `runWorker()`. Anything less would prove the fixture's idea of the worker rather than the
 * worker — the same distinction that made step 1 drive the real provider instead of
 * replicating it in the harness.
 *
 * ## Isolation, and why the model closure is COPIED
 *
 * Children run under `buildCurrentIsolatedChildEnvironment()`. `XDG_CACHE_HOME` is a
 * PROTECTED_ENV_KEY that cannot be overridden or inherited, so an ORT-loading child faces an
 * empty cache and would download ~131 MB. The parent therefore stages the four CPU/q8 files
 * into the isolated root first — **copy, never link**, so any runtime write lands on the copy
 * and the production cache stays untouched.
 *
 * The worker's own `resolveModelsRoot()` mirrors the provider's resolution, so pointing
 * `XDG_CACHE_HOME` at the isolated root is sufficient: the worker digests, and the provider
 * loads, the same staged closure.
 *
 * ## The parent asserts over raw bytes; the child never inspects its own output
 *
 * CP-062's paired fixture records three in-process capture instruments producing false
 * negatives on a leak that was demonstrably occurring. So stdout here is read as bytes and
 * decoded by `FrameReader`, and stderr is captured separately for control facts.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../../isolation/harness.js';
import { defaultModelsUnder } from '../acf-default-folders.js';
import { FrameReader, encodeRequestFrame, type DecodedFrame } from '../../../src/embedding/broker/framing.js';
import {
  ConnectionRequestIds,
  MAX_TEXT_CHARS,
  PROTOCOL_VERSION,
  decodeVectorPayload,
  encodeEmbeddingRequest,
  encodeWorkerRelease,
  parseResponseHeader,
  type EmbeddingRequest,
  type FailureReason,
  type RequestKind,
  type ServiceClass,
} from '../../../src/embedding/broker/protocol.js';
import {
  WORKER_PROFILE_FLAG,
  modelClosureFor,
  type ComparedCore,
  type ProfileBinding,
} from '../../../src/embedding/broker/execution-profile.js';
import { WORKER_READY_STATUS, type WorkerReadyFrame } from '../../../src/embedding/broker/worker.js';
import { WORKER_MODELS_ROOT_FLAG } from '../../../src/embedding/broker/constants.js';
import { locatePublicTestModelCache } from '../public-model-cache.js';
import type { LinuxCustody } from '../../../src/embedding/broker/adapter-linux.js';
import type { LinuxWorkerGenerationCustody } from '../../../src/embedding/broker/custody-backend.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..', '..');
const WORKER_ENTRY = join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts');
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';

/** Exactly the CPU/q8 closure — `onnx/model_fp16.onnx` is deliberately NOT staged, so a
 *  silent fp16 fallback would fail to load rather than quietly produce other vectors. */
const REQUIRED_MODEL_FILES = [
  'config.json',
  'tokenizer_config.json',
  'tokenizer.json',
  join('onnx', 'model_quantized.onnx'),
] as const;

export const locateSourceModelCache = locatePublicTestModelCache;

export const SOURCE_MODEL_CACHE = locateSourceModelCache();
export const MODEL_CACHE_AVAILABLE = SOURCE_MODEL_CACHE !== null;

/**
 * The closure root a worker resolving against `cacheRoot` will digest and load.
 *
 * CP-stm-097 A: a supervisor cacheRoot is the actual MODEL root, not an XDG base.
 * Its worker receives that root explicitly; the child XDG value is no longer a model locator.
 */
export function modelArtifactBaseIn(cacheRoot: string): string {
  return join(cacheRoot, ...MODEL_ID.split('/'));
}

/** The isolated closure root the worker will digest and the provider will load. */
export function isolatedArtifactBase(): string {
  return modelArtifactBaseIn(defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome));
}

/**
 * Copy — never link — the CPU/q8 closure into an explicit cache root.
 *
 * Parameterised at pass 14 so a **spawned** supervisor can be handed the same staged closure
 * by `--cache-root`. The default remains the isolation layout's cache home, which is what A1
 * has proven and what every in-process arm uses.
 *
 * **Copy, never link** (convention 1): any runtime write must land on the copy, so the
 * production cache is never the thing a test mutates. The size-equality skip makes repeated
 * staging into one root free — which is why arms share a root rather than each taking a
 * private copy of a **137 MB** closure.
 */
export function stageModelCacheInto(cacheRoot: string): void {
  if (SOURCE_MODEL_CACHE === null) return;
  const target = modelArtifactBaseIn(cacheRoot);
  const source = join(SOURCE_MODEL_CACHE, ...MODEL_ID.split('/'));
  for (const rel of REQUIRED_MODEL_FILES) {
    const from = join(source, rel);
    const to = join(target, rel);
    if (!existsSync(from)) continue;
    if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

export function stageModelCache(): void {
  stageModelCacheInto(defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome));
}

/**
 * SHA-256 of every source file staging reads, for the *"the production cache is untouched"*
 * assertion A1's discipline requires.
 *
 * Keyed on {@link REQUIRED_MODEL_FILES} rather than on a directory walk, so the population
 * hashed is exactly the population copied — a walk would also cover `onnx/model_fp16.onnx`,
 * whose deliberate absence from the staged set is a separate property.
 */
export function sourceClosureDigests(): Record<string, string> {
  const out: Record<string, string> = {};
  if (SOURCE_MODEL_CACHE === null) return out;
  const source = join(SOURCE_MODEL_CACHE, ...MODEL_ID.split('/'));
  for (const rel of REQUIRED_MODEL_FILES) {
    const from = join(source, rel);
    if (!existsSync(from)) continue;
    out[rel] = createHash('sha256').update(readFileSync(from)).digest('hex');
  }
  return out;
}

/**
 * Copy — never link — a binding's full closure (tokenizer + `config.json` + that binding's
 * ONNX file) into an explicit cache root. Additive for B1: a GPU arm needs
 * `onnx/model_fp16.onnx` staged, which {@link REQUIRED_MODEL_FILES} deliberately omits.
 *
 * **Does not change the CPU staging path or the deliberate-absence property.**
 * {@link REQUIRED_MODEL_FILES}, {@link stageModelCacheInto} and {@link sourceClosureDigests}
 * are unchanged — the comment above {@link REQUIRED_MODEL_FILES} still holds exactly as
 * written: a silent fp16 fallback on a CPU/q8 arm fails to load rather than quietly producing
 * other vectors, because this function is never in that arm's call path.
 *
 * `modelClosureFor(binding)` returns POSIX-separated relative paths — it doubles as the
 * `<provider>/<dtype>` digest input in `execution-profile.ts`'s `closureDigest`, which
 * performs the same posix-to-native conversion internally. Each entry here is converted the
 * same way before use, or `join()` would receive a literal `/` inside a path segment.
 *
 * Same copy discipline as {@link stageModelCacheInto}: copy never link; create the
 * destination directory; skip when the destination already exists at the same size; skip a
 * source file that does not exist.
 */
export function stageModelClosureInto(cacheRoot: string, binding: ProfileBinding): void {
  if (SOURCE_MODEL_CACHE === null) return;
  const target = modelArtifactBaseIn(cacheRoot);
  const source = join(SOURCE_MODEL_CACHE, ...MODEL_ID.split('/'));
  const closure = ['tokenizer_config.json', 'tokenizer.json', ...modelClosureFor(binding)];
  for (const rel of closure) {
    const nativeRel = rel.split('/').join(sep);
    const from = join(source, nativeRel);
    const to = join(target, nativeRel);
    if (!existsSync(from)) continue;
    if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

/* ------------------------------------------------------------------------- */
/* Handle                                                                     */
/* ------------------------------------------------------------------------- */

export type EmbedOutcome =
  | { readonly status: 'ok'; readonly vectors: Float32Array[] }
  | { readonly status: 'error'; readonly reason: FailureReason; readonly hadPayload: boolean };

export interface EmbedOptions {
  /** Drive §9.1 item 3 by sending a core the worker did not load. */
  readonly profileOverride?: ComparedCore;
  readonly serviceClass?: ServiceClass;
  readonly remainingBudgetMs?: number;
  /** Deliberately reuse a requestId, to exercise the registry rather than the worker. */
  readonly requestIdOverride?: string;
}

export interface WorkerHandle {
  readonly ready: WorkerReadyFrame;
  embed(kind: RequestKind, texts: readonly string[], options?: EmbedOptions): Promise<EmbedOutcome>;
  /** Send arbitrary bytes, for malformed-frame arms. */
  sendRaw(bytes: Uint8Array): void;
  stderrText(): string;
  close(): Promise<number>;
  readonly exited: Promise<number>;
}

interface Waiter {
  resolve(outcome: EmbedOutcome): void;
  reject(error: Error): void;
}

/**
 * Start a worker and wait for its READY frame.
 *
 * READY is parsed with `JSON.parse` rather than `parseResponseHeader`, deliberately: it is a
 * **provisional** worker→supervisor report (§4.4's handshake changes with Rev 33), and
 * `protocol.ts`'s pinned response parser correctly rejects a status outside `ok | error`.
 * Routing it through the pinned parser would either force a fake status onto the wire or
 * loosen a schema A1 depends on.
 */
/**
 * The argv every real-worker arm here launches with, unless it is testing the refusal.
 *
 * **A default, and it is safe here in a way it would not be in production.** B1 makes the
 * worker refuse an absent `--profile` precisely so no *supervisor* can silently start a CPU
 * worker; this fixture is not a supervisor, it is a test harness whose every existing arm is
 * a CPU/q8 arm, and A1's bitwise parity is stated against CPU/q8. Defaulting keeps those arms
 * saying what they already said. The refusal itself is driven by
 * {@link spawnWorkerForRefusal}, which takes its argv explicitly and shares no default with
 * this one — so the arm that proves absence is refused cannot be satisfied by this constant.
 */
export const DEFAULT_WORKER_PROFILE_ARGS: readonly string[] = [WORKER_PROFILE_FLAG, 'cpu/q8'];

export interface StartWorkerOptions {
  readonly timeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Override the launched profile argv. Defaults to {@link DEFAULT_WORKER_PROFILE_ARGS}. */
  readonly profileArgs?: readonly string[];
  /** Explicit isolated model root; when supplied, the caller stages it (including absence). */
  readonly modelsRoot?: string;
}

/**
 * What a worker that refused its command line left behind.
 *
 * `stdoutBytes` is here because it is the discriminating observation, not a decoration: a
 * worker that refuses its argv exits **before** `reserveStdoutForProtocol()` runs, so it must
 * have written nothing at all to the protocol channel. A refusal that emitted frames first
 * would be a different and worse behaviour wearing the same exit code.
 */
export interface WorkerRefusal {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdoutBytes: number;
}

/**
 * Spawn the real worker with an explicit argv and wait for it to exit, **never** releasing it.
 *
 * No `go` frame is written, deliberately: a worker that refuses its command line must do so
 * without any protocol traffic, and withholding the release is what makes "it exited on its
 * own" unambiguous. If a future worker were to wait for `go` before reading argv, this would
 * hang rather than pass — which is the correct failure, and is why the timeout rejects with
 * what it saw rather than resolving a default.
 */
export async function spawnWorkerForRefusal(
  scriptArgs: readonly string[],
  timeoutMs = 30_000,
): Promise<WorkerRefusal> {
  const child = Bun.spawn([process.execPath, WORKER_ENTRY, ...scriptArgs], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let stderrText = '';
  let stdoutBytes = 0;
  const drainOut = (async () => {
    const r = child.stdout.getReader();
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      if (value !== undefined) stdoutBytes += value.byteLength;
    }
  })();
  const drainErr = (async () => {
    const r = child.stderr.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      if (value !== undefined) stderrText += decoder.decode(value, { stream: true });
    }
  })();

  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => { setTimeout(() => { resolve(null); }, timeoutMs); }),
  ]);
  if (exitCode === null) {
    try { child.kill(); } catch { /* already gone */ }
    throw new Error(
      `worker did not exit within ${timeoutMs} ms for argv ${JSON.stringify(scriptArgs)}; `
      + `stderr=${stderrText.slice(-2000) || '(empty)'}`);
  }
  await Promise.all([drainOut, drainErr]);
  return { exitCode, stderr: stderrText, stdoutBytes };
}

export async function startWorker(
  timeoutMsOrOptions: number | StartWorkerOptions = 180_000,
  requestTimeoutMsArg = 120_000,
): Promise<WorkerHandle> {
  // Positional through pass 17; an options object was added for B1's `profileArgs` without
  // touching the twenty-odd existing positional call sites.
  const opts: StartWorkerOptions = typeof timeoutMsOrOptions === 'number'
    ? { timeoutMs: timeoutMsOrOptions, requestTimeoutMs: requestTimeoutMsArg }
    : timeoutMsOrOptions;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 120_000;
  const profileArgs = opts.profileArgs ?? DEFAULT_WORKER_PROFILE_ARGS;
  // Progress markers on stderr. A fixture that can block MUST say where it blocked: an
  // earlier run sat for 600 s and reported nothing, which is the same silent-instrument
  // failure class this suite guards against elsewhere.
  const mark = (m: string): void => { process.stderr.write(`[cp063-fixture] ${m} +${Date.now() - t0}ms\n`); };
  const t0 = Date.now();

  mark('staging model cache');
  const modelsRoot = opts.modelsRoot ?? defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome);
  if (opts.modelsRoot === undefined) stageModelCache();
  mark(`staged; artifactBase=${modelArtifactBaseIn(modelsRoot)}`);
  mark(`entry exists=${existsSync(WORKER_ENTRY)}; spawning worker`);

  const workerGeneration = 'a1f1c7009e5b4d2e8c3f60a9b7d14e52';
  let linuxCustody: LinuxCustody | undefined;
  let linuxAdmitted: LinuxWorkerGenerationCustody | undefined;
  if (process.platform === 'linux') {
    // This fixture is the model-free parent. Reuse the actual OS backend's
    // identity/guard validation and durable-before-GO admission, not a second
    // Linux release implementation. The production common host is tested too.
    const { LinuxCustody, LinuxChannel } = await import('../../../src/embedding/broker/adapter-linux.js');
    const { qualifyLinuxRuntime, readLinuxIdentity, writePrivateLinuxRecord,
      LINUX_OWNERSHIP_SCHEMA, LINUX_GUARD_POLICY } = await import('../../../src/embedding/broker/linux-ownership.js');
    const runtime = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'worker-parent-')));
    linuxCustody = new LinuxCustody(runtime.runtimeDirectory);
    const self = readLinuxIdentity(process.pid, runtime.scope);
    if (!self) throw new Error('fixture parent identity unavailable');
    writePrivateLinuxRecord(join(runtime.runtimeDirectory, 'linux-ownership'), { ...runtime.scope,
      schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: runtime.realmId,
      supervisor: self, supervisorGeneration: 1, endpoint: new LinuxChannel(linuxCustody).freshEndpointName(),
      worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' }, 4096);
  }

  const child = Bun.spawn([process.execPath, '--no-env-file', WORKER_ENTRY,
    ...profileArgs, WORKER_MODELS_ROOT_FLAG, modelsRoot], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (linuxCustody) linuxCustody.beginWorkerAttempt(child.pid, workerGeneration);
  void child.exited.then(() => { void linuxAdmitted?.dispose(); });
  mark(`Bun.spawn RETURNED pid=${child.pid} argv=${JSON.stringify(profileArgs)}`);

  // ---- §4.11.1a's release gate: this fixture IS the supervisor ------------------------
  //
  // The worker now blocks on its first inbound frame and requires `go` before it validates
  // the health carrier, imports the governed provider, or emits READY. That is the gated
  // start: quiescence substituting for `CREATE_SUSPENDED`, because the custody spawn path
  // cannot give a worker stdio at all (evidence §21.2).
  //
  // Writing here rather than after `readyPromise` is armed is deliberate and safe: stdin is
  // a pipe, so bytes sent before the child attaches its `data` listener are buffered by the
  // OS and delivered when it does. Writing *after* awaiting READY would deadlock — READY is
  // downstream of the very frame being withheld.
  //
  // A1's bitwise parity is unaffected by this: the release carries no model input, and the
  // request path below is byte-for-byte what it was.
  // 32 lowercase hex, because `workerGeneration` is a PINNED wire format (§3.5.2) and the
  // worker stamps whatever it is released with into every response header. A readable label
  // here was rejected by `parseResponseHeader` on the way back, and the only symptom was a
  // 120 s timeout with no response — see this fixture's `fatal` surfacing below.
  if (!linuxCustody) {
    child.stdin.write(encodeRequestFrame(encodeWorkerRelease(workerGeneration)));
    child.stdin.flush();
    mark('release frame `go` written');
  }

  const ids = new ConnectionRequestIds();
  const waiters = new Map<string, Waiter>();
  const reader = new FrameReader('response');
  let stderrBuffer = '';
  let readyFrame: WorkerReadyFrame | null = null;
  let readyResolve: ((f: WorkerReadyFrame) => void) | null = null;
  let fatal: Error | null = null;

  /**
   * Fail FAST and LOUDLY if the child dies before READY.
   *
   * A first version watched only a timeout. When the child died early nothing rejected this
   * promise — there were no waiters yet to reject — so the test sat in silence until its own
   * timeout and reported nothing about why. **A fixture that hangs instead of reporting is
   * the same defect class as an instrument that fails silently in the safe direction**, which
   * this program has already been bitten by. The child's exit code and stderr are the whole
   * diagnosis, so they are surfaced here rather than discarded.
   */
  const readyPromise = new Promise<WorkerReadyFrame>((resolve, reject) => {
    readyResolve = (f) => { clearTimeout(timer); resolve(f); };
    const timer = setTimeout(() => {
      reject(new Error(`worker READY timeout after ${timeoutMs} ms; exit=pending; stderr=${stderrBuffer.slice(-3000) || '(empty)'}`));
    }, timeoutMs);
    void child.exited.then((code) => {
      if (readyFrame !== null) return; // already ready; ordinary shutdown
      clearTimeout(timer);
      reject(new Error(`worker exited with code ${code} BEFORE READY; stderr=${stderrBuffer.slice(-3000) || '(empty)'}`));
    });
  });

  const handleFrame = (frame: DecodedFrame): void => {
    let header: Record<string, unknown>;
    try {
      header = JSON.parse(frame.json) as Record<string, unknown>;
    } catch {
      fatal = new Error(`worker emitted an unparseable header: ${frame.json.slice(0, 200)}`);
      return;
    }

    if (linuxCustody && header.schema === 'sams.broker.linux-guard/1') {
      if (linuxAdmitted) { fatal = new Error('duplicate Linux guard'); child.kill(); return; }
      const admitted = linuxCustody.admitWorkerGeneration(child.pid, workerGeneration, header);
      if (!admitted) { fatal = new Error(`Linux guard refused: ${header.type}`); child.kill(); return; }
      linuxAdmitted = admitted;
      child.stdin.write(encodeRequestFrame(JSON.stringify(admitted.release)));
      child.stdin.flush();
      mark('guard verified, worker identity published, identity-bound go written');
      return;
    }

    if (header.status === WORKER_READY_STATUS) {
      readyFrame = header as unknown as WorkerReadyFrame;
      readyResolve?.(readyFrame);
      return;
    }

    const parsed = parseResponseHeader(frame.json);
    if (!parsed.ok) {
      fatal = new Error(`worker emitted an invalid response header: ${parsed.detail}`);
      return;
    }
    const waiter = waiters.get(parsed.value.requestId);
    if (waiter === undefined) return; // late response for a retired id — discarded (§9.1 item 4)
    waiters.delete(parsed.value.requestId);
    ids.retire(parsed.value.requestId);

    if (parsed.value.status === 'error') {
      waiter.resolve({ status: 'error', reason: parsed.value.reason, hadPayload: frame.payload !== undefined });
      return;
    }
    const vectors = decodeVectorPayload(frame.payload ?? new Uint8Array(0), parsed.value.itemCount, parsed.value.dimensions);
    if (!vectors.ok) {
      waiter.reject(new Error(`payload decode failed: ${vectors.detail}`));
      return;
    }
    waiter.resolve({ status: 'ok', vectors: vectors.value });
  };

  void (async () => {
    const streamReader = child.stdout.getReader();
    for (;;) {
      const { done, value } = await streamReader.read();
      if (done) break;
      if (value === undefined) continue;
      try {
        reader.push(value);
        for (const frame of reader.drain()) handleFrame(frame);
      } catch (e) {
        fatal = e instanceof Error ? e : new Error(String(e));
        break;
      }
    }
    // The peer closed: fail every outstanding request rather than leaving it awaiting
    // a channel that will never answer (§4.8a).
    for (const [, w] of waiters) w.reject(fatal ?? new Error('worker closed with requests outstanding'));
    waiters.clear();
  })();

  void (async () => {
    const streamReader = child.stderr.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await streamReader.read();
      if (done) break;
      if (value !== undefined) stderrBuffer += decoder.decode(value, { stream: true });
    }
  })();

  mark('readyPromise armed; awaiting READY');
  const ready = await readyPromise;
  mark('READY received');

  let counter = 0;
  const handle: WorkerHandle = {
    ready,
    async embed(kind, texts, options = {}) {
      if (fatal !== null) throw fatal;
      counter += 1;
      const requestId = options.requestIdOverride ?? `r${counter}`;
      ids.register(requestId);

      const request: EmbeddingRequest = {
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        executionProfile: options.profileOverride ?? ready.executionProfile,
        kind,
        serviceClass: options.serviceClass ?? 'foreground',
        remainingBudgetMs: options.remainingBudgetMs ?? 60_000,
        // §4.5: **the CLIENT truncates**, exactly as `embedding.ts` does today with
        // `substring(0, 2048)`; the worker validates the bound and rejects an over-length
        // item rather than silently retruncating.
        //
        // This is a real relocation of responsibility that the broker introduces, and it
        // matters for A1: the step-1 oracle passed RAW text to the in-process provider,
        // which truncated internally. Sending raw text here instead would put a 2,049-
        // character item on the wire, which the worker correctly rejects — so the fixture
        // must do what a client does, or A1 compares two different model inputs.
        texts: texts.map((t) => (t.length > MAX_TEXT_CHARS ? t.substring(0, MAX_TEXT_CHARS) : t)),
      };

      // A per-request deadline. Without one, a worker that never answers leaves this
      // awaiting forever — which is exactly how an earlier run burned 600 s and reported
      // nothing about which request stalled or what the worker said on stderr.
      const outcome = new Promise<EmbedOutcome>((resolve, reject) => {
        const t = setTimeout(() => {
          waiters.delete(requestId);
          // **`fatal` is surfaced here, and its absence cost a whole diagnosis.** A frame the
          // reader rejects — an unparseable header, or one `parseResponseHeader` refuses —
          // sets `fatal` and returns, so the waiter is never resolved and this timeout fires.
          // Reporting only "got no response" then names the SYMPTOM while the cause sits in a
          // variable one line away. It happened: a worker released with a non-conforming
          // `workerGeneration` stamped it into every success header, every header was
          // correctly rejected, and the harness reported a 120 s silence with empty stderr.
          reject(new Error(
            `embed(${kind}, n=${texts.length}, id=${requestId}) got no response in ${requestTimeoutMs} ms; `
            + `reader fatal: ${fatal === null ? '(none)' : fatal.message} ; `
            + `worker stderr tail: ${stderrBuffer.slice(-3000) || '(empty)'}`));
        }, requestTimeoutMs);
        waiters.set(requestId, {
          resolve: (o) => { clearTimeout(t); resolve(o); },
          reject: (e) => { clearTimeout(t); reject(e); },
        });
      });
      mark(`--> req ${requestId} ${kind} n=${texts.length}`);
      child.stdin.write(encodeRequestFrame(encodeEmbeddingRequest(request)));
      child.stdin.flush();
      void outcome.then(() => { mark(`<-- resp ${requestId}`); }, () => { /* reported by the rejection */ });
      return outcome;
    },
    sendRaw(bytes) {
      child.stdin.write(bytes);
      child.stdin.flush();
    },
    stderrText() { return stderrBuffer; },
    async close() {
      try { child.stdin.end(); } catch { /* already gone */ }
      return child.exited;
    },
    exited: child.exited,
  };
  return handle;
}
