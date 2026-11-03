/**
 * CP-063 Stage A — a REAL client process, driving the §4.3 auto-start chain end to end.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 38, Stage-A pass 14).
 * Frozen by: §4.3 (discovery and auto-start), §4.7 (the bounded wait for a starting
 * supervisor), §4.8 step 4 (the launched child's environment), §7.2a composition (e).
 *
 * ## Why this file has to exist at all
 *
 * Through pass 13 **no test had ever driven the real `supervisor-main.ts`** (evidence §28.7).
 * `custody.test.ts` and `monitor-repair.test.ts` spawn hand-written `.mjs` supervisors;
 * `autostart.test.ts` deliberately stubs the election (`supervisorEntry:
 * join(root, 'UNUSED-supervisor-main.ts')`) and its own header says it establishes *"the
 * CLIENT's behaviour and nothing about `elect`'s gates."* So the chain
 *
 *     discover → no_supervisor → (e) → elect → launch → spawnCustodiedSupervisor
 *              → supervisor-main → runSupervisor → BrokerWorkerHost → worker.ts → a vector
 *
 * existed in `src/` and in prose, and nowhere in evidence. This is the process that walks it.
 *
 * It is a **client**, not a re-implementation of one: it constructs the real
 * {@link BrokerClient} with a real `AutoStartConfig` and lets `client.ts` reach `election.js`
 * by its own dynamic-import path. Nothing here calls `elect`. A fixture that elected for the
 * client would prove the fixture's idea of auto-start rather than composition element (e) —
 * the same distinction that made `worker-fixture.ts` spawn the real `worker.ts` entrypoint
 * instead of replicating its protocol loop.
 *
 * ## The expected profile is reconstructed HERE, and a wrong reconstruction fails LOUDLY
 *
 * {@link BrokerClientConfig.expectedProfile} is a constructor input: §4.4 makes the client
 * refuse any peer whose `executionProfile` is not exact-equal, so a client must know the
 * profile *before* it has spoken to anybody. `worker.ts` builds its side from the loaded
 * provider and the requested {@link ProfileBinding} (`worker.ts:663-691`); this rebuilds the
 * same `ComparedCore` from the same inputs — the staged closure's digests, the same
 * dependency manifests, the same platform, and now **the same binding**. B1 makes the
 * binding an input (`job.binding`, defaulting to `{ executionProvider: 'cpu', dtype: 'q8' }`)
 * rather than the two literals `'q8'`/`'cpu'` Stage A hard-coded, so this reconstruction can
 * follow a worker onto WebGPU/fp16 instead of only ever describing CPU/q8.
 *
 * Two inputs cannot be read without loading the model — `activeProvider.modelId` and
 * `.dimensions` — and are literals here. **That is safe because of the failure direction**:
 * if either drifts, the canonical cores differ, the client refuses to send text, and this
 * process reports `refused_profile` with a null vector. It cannot produce a *wrong* vector;
 * it can only produce none. A silent disagreement is unreachable.
 *
 * ## Output discipline — and why the load-bearing copy is a FILE
 *
 * stdout carries one `<id> <base64|NULL>` line per item, and stderr carries JSONL events.
 * The **same** results are also written synchronously to `job.resultPath`, and that is the
 * copy the parent asserts over.
 *
 * The reason is a failure direction, not belt-and-braces. A child that writes 4 KB of base64
 * to a pipe and then exits can have its tail dropped; the assertion downstream is a *bitwise*
 * vector comparison, so a truncated write presents as a comparator mismatch — which reads
 * exactly like *"the broker does not reproduce the oracle."* Pass 11 recorded the general
 * form: **a fast failure that resembles the defect under test is the worst kind.**
 * `writeFileSync` cannot be truncated by a later `process.exit`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';

import { AvailabilitySeam, type AvailabilityUpdate } from '../../../src/embedding/broker/availability.js';
import { BrokerClient, type AutoStartConfig } from '../../../src/embedding/broker/client.js';
import { BrokerEmbeddingProvider } from '../../../src/embedding/broker/provider.js';
import {
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  archNameFor,
  buildComparedCore,
  canonicalComparedCore,
  closureDigest,
  formatProfileBinding,
  modelClosureFor,
  osNameFor,
  readDependencyVersion,
  type BindingId,
  type ComparedCore,
  type ProfileBinding,
} from '../../../src/embedding/broker/execution-profile.js';
import type { RequestKind, ServiceClass } from '../../../src/embedding/broker/protocol.js';

/* ------------------------------------------------------------------------- */
/* The job                                                                    */
/* ------------------------------------------------------------------------- */

export interface ClientJobItem {
  readonly id: string;
  readonly kind: RequestKind;
  readonly text: string;
}

export interface ClientJob {
  readonly tag: string;
  readonly runtimeDirectory: string;
  /** The isolated model-cache root, carried to the supervisor by `--cache-root`. */
  readonly cacheRoot: string;
  readonly supervisorEntry: string;
  readonly workerEntry: string;
  readonly buildIdentity: string;
  /**
   * The (provider, dtype) binding this client expects the worker to run. Optional and
   * defaults to `{ executionProvider: 'cpu', dtype: 'q8' }` (B1) — every job.json written
   * before this field existed keeps producing exactly Stage A's CPU/q8 behaviour.
   */
  readonly binding?: ProfileBinding;
  /** `false` is the confusable negative for the whole chain: a client that never elects. */
  readonly autoStart: boolean;
  readonly serviceClass: ServiceClass;
  readonly lockWaitMs: number;
  readonly startWaitMs: number;
  readonly handshakeTimeoutMs: number;
  readonly items: readonly ClientJobItem[];
  readonly resultPath: string;
  /**
   * A file whose appearance releases this process into `embed`.
   *
   * **The race arm needs it, and without it that arm is vacuous.** Two clients started by two
   * `Bun.spawn` calls are skewed by interpreter start — hundreds of milliseconds — so the
   * second would ordinarily *discover* the first's supervisor rather than contend for the
   * election. Both are correct §4.3 outcomes, but only one of them is a race. Gating after
   * every import and after the profile reconstruction removes the startup cost from the
   * measurement, leaving the contention this arm is named for.
   */
  readonly startGate?: string;
}

export interface ClientResultItem {
  readonly id: string;
  /** Base64 of the raw Float32 bytes — the oracle's convention, so comparison is bitwise. */
  readonly vectorB64: string | null;
  readonly dimensions: number | null;
  /** Real same-call attribution for document jobs; null for other wire kinds or no vector. */
  readonly producingBinding: BindingId | null;
}

export interface ClientResult {
  readonly tag: string;
  readonly pid: number;
  readonly canonicalProfile: string;
  readonly items: readonly ClientResultItem[];
  readonly availability: readonly AvailabilityUpdate[];
  readonly embedMs: number;
  readonly error: string | null;
}

/* ------------------------------------------------------------------------- */
/* The reconstructed profile                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Mirrors `worker.ts:663-691` exactly. Divergence is a *refusal*, never a wrong vector.
 *
 * `MODEL_ID` and `TOKENIZER_CLOSURE` are module-private in `worker.ts`, so they are restated
 * rather than imported — the same restatement `embedding-broker-execution-profile.test.ts:37`
 * already carries. The model closure itself is NOT restated: it is **per binding** (B1), so
 * both sides call the same {@link modelClosureFor} rather than each holding a copy that would
 * need to change together in two files.
 */
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
const TOKENIZER_CLOSURE = ['tokenizer.json', 'tokenizer_config.json'];
/** `activeProvider.dimensions` on the worker's side; unreadable without loading the model. */
const MODEL_DIMENSIONS = 768;

/**
 * @param binding Defaults to CPU/q8 — Stage A's only binding — so every existing caller that
 *   does not pass one keeps today's exact reconstruction (B1).
 */
export function reconstructExpectedProfile(
  packageRoot: string,
  modelsRoot: string,
  binding: ProfileBinding = { executionProvider: 'cpu', dtype: 'q8' },
): ComparedCore {
  const artifactBase = join(modelsRoot, ...MODEL_ID.split('/'));

  const os = osNameFor();
  const arch = archNameFor();
  if (os === null || arch === null) throw new Error(`unsupported platform ${process.platform}/${process.arch}`);

  const transformersVersion = readDependencyVersion(
    join(packageRoot, 'node_modules', '@huggingface', 'transformers', 'package.json'), 'version');
  const onnxruntimeVersion = readDependencyVersion(
    join(packageRoot, 'node_modules', 'onnxruntime-node', 'package.json'), 'version');
  if (transformersVersion === null || onnxruntimeVersion === null) {
    throw new Error('could not read dependency versions from package manifests');
  }

  return buildComparedCore({
    model: MODEL_ID,
    // Per binding, not a literal — mirrors worker.ts:669 exactly (B1).
    modelArtifactManifest: closureDigest(artifactBase, modelClosureFor(binding)),
    tokenizerArtifactManifest: closureDigest(artifactBase, TOKENIZER_CLOSURE),
    queryPrefix: 'search_query: ',
    documentPrefix: 'search_document: ',
    pooling: 'mean',
    normalize: true,
    dimensions: MODEL_DIMENSIONS,
    dtype: binding.dtype,
    executionProvider: binding.executionProvider,
    sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
    transformersVersion,
    onnxruntimeVersion,
    os,
    arch,
  });
}

/* ------------------------------------------------------------------------- */
/* The run                                                                    */
/* ------------------------------------------------------------------------- */

const b64 = (v: Float32Array): string =>
  Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');

async function main(): Promise<number> {
  const jobPath = process.argv[2];
  if (jobPath === undefined) throw new Error('usage: client-process.ts <job.json>');
  const job = JSON.parse(readFileSync(jobPath, 'utf8')) as ClientJob;
  // B1: absent in every job.json written before this field existed, so this default keeps
  // those jobs producing exactly Stage A's CPU/q8 behaviour.
  const binding: ProfileBinding = job.binding ?? { executionProvider: 'cpu', dtype: 'q8' };

  const t0 = Date.now();
  const ev = (o: Record<string, unknown>): void => {
    process.stderr.write(`${JSON.stringify({ t: Date.now() - t0, tag: job.tag, ...o })}\n`);
  };
  ev({ ev: 'started', pid: process.pid, autoStart: job.autoStart });

  const packageRoot = join(import.meta.dir, '..', '..', '..');
  const expectedProfile = reconstructExpectedProfile(packageRoot, job.cacheRoot, binding);
  const canonicalProfile = canonicalComparedCore(expectedProfile);
  ev({ ev: 'profile_reconstructed', modelsRoot: job.cacheRoot, binding: formatProfileBinding(binding) });

  const availability: AvailabilityUpdate[] = [];
  const seam = new AvailabilitySeam();
  seam.subscribe((u) => { availability.push(u); ev({ ev: 'availability', reason: u.reason }); });

  const sockets: Socket[] = [];
  const autoStartConfig: AutoStartConfig = {
    supervisorEntry: job.supervisorEntry,
    workerEntry: job.workerEntry,
    cacheRoot: job.cacheRoot,
    buildIdentity: job.buildIdentity,
    executionProvider: binding.executionProvider,
    lockWaitMs: job.lockWaitMs,
    startWaitMs: job.startWaitMs,
    // §4.11.5's windowed bound. Generous, because a *blocked* election in these arms would
    // be an accounting artefact of a previous arm rather than the property under test.
    failureBound: { threshold: 8, windowMs: 600_000, cooldownMs: 0 },
  };

  const client = new BrokerClient(
    {
      runtimeDirectory: job.runtimeDirectory,
      expectedProfile,
      embeddingMode: binding.executionProvider === 'cpu' ? 'cpu_only' : 'gpu',
      handshakeTimeoutMs: job.handshakeTimeoutMs,
    },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const s = connect(endpoint);
        sockets.push(s);
        s.once('connect', () => { resolve(s as never); });
        s.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: String(t0),
      // Absent means this client NEVER elects — the chain's confusable negative (§25.1).
      ...(job.autoStart ? { autoStart: autoStartConfig } : {}),
    },
  );

  // Announce readiness, then hold at the gate. The parent releases both racers together.
  //
  // The marker is a FILE and is written synchronously, not an stderr event: the parent has to
  // observe arming *while both children are still running*, and a stream it only drains at
  // EOF cannot tell it that. `writeFileSync` is also what makes the announcement immune to
  // the pipe-buffering failure this fixture's output discipline exists to avoid.
  if (job.startGate !== undefined) {
    writeFileSync(`${job.resultPath}.armed`, String(process.pid));
    ev({ ev: 'armed' });
    const deadline = Date.now() + 120_000;
    while (!existsSync(job.startGate) && Date.now() < deadline) {
      await Bun.sleep(2);
    }
    ev({ ev: 'released', gated: existsSync(job.startGate) });
  }

  const items: ClientResultItem[] = [];
  const provider = new BrokerEmbeddingProvider(client, job.serviceClass);
  let error: string | null = null;
  const embedStart = Date.now();
  try {
    for (const item of job.items) {
      ev({ ev: 'embed_begin', id: item.id, kind: item.kind });
      let v: Float32Array | null;
      let producingBinding: BindingId | null = null;
      if (item.kind === 'document') {
        const attributed = await provider.embedDocumentAttributed(item.text);
        v = attributed.vector;
        producingBinding = attributed.binding;
      } else {
        // Preserve this fixture's exact wire kind for query/explicit one-item batch jobs.
        const vectors = await client.embed({
          kind: item.kind, texts: [item.text], serviceClass: job.serviceClass,
        });
        v = vectors[0] ?? null;
      }
      items.push({
        id: item.id,
        vectorB64: v === null ? null : b64(v),
        dimensions: v === null ? null : v.length,
        producingBinding,
      });
      process.stdout.write(`${item.id} ${v === null ? 'NULL' : b64(v)}\n`);
      ev({ ev: 'embed_end', id: item.id, got: v !== null, dims: v?.length ?? null });
    }
  } catch (e) {
    error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    ev({ ev: 'error', detail: error });
  }
  const embedMs = Date.now() - embedStart;

  const result: ClientResult = {
    tag: job.tag,
    pid: process.pid,
    canonicalProfile,
    items,
    availability,
    embedMs,
    error,
  };
  // Synchronous, and BEFORE teardown: a socket close that throws must not cost the evidence.
  writeFileSync(job.resultPath, JSON.stringify(result, null, 2));
  ev({ ev: 'result_written', path: job.resultPath, embedMs });

  await client.close();
  for (const s of sockets) { try { s.destroy(); } catch { /* already gone */ } }
  ev({ ev: 'done' });
  return error === null ? 0 : 1;
}

if (import.meta.main) {
  main()
    .then((code) => {
      // Explicit, because a lingering handle would otherwise hold this process open and the
      // parent would read a hang where the work had in fact completed. Everything
      // load-bearing is already on disk by this point.
      process.exit(code);
    })
    .catch((e: unknown) => {
      process.stderr.write(`${JSON.stringify({ ev: 'fatal', detail: String(e) })}\n`);
      process.exit(2);
    });
}
