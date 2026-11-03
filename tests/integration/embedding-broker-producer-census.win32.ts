/**
 * Tests — CP-063 §9.1 item 19: the §2.4 anchor-currency check and the `serviceClass` façade.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 *
 * §9.1 item 19, as Rev 30 reduced it: *"**Stage A asserts instead:** (a) a **mechanical
 * currency check** that every §2.4 anchor still resolves in current source, by symbol name
 * rather than line coordinate, so a stale census is caught before Phase D depends on it; and
 * (b) a **façade/context test** driving the §4.5 `serviceClass` mechanism with **foreground
 * and background fixtures** and asserting the emitted request frame carries the class the
 * caller supplied. **Negative control for (b): a fixture supplying the opposite class
 * produces the opposite wire value** — without it the test passes on an implementation that
 * hardcodes one class."*
 *
 * The dynamic call/no-call matrix is a **Phase-D** obligation (§7.3, §7.4): Stage A wires no
 * production caller and may not modify one, so that matrix would assert that unmodified call
 * sites still behave as they always have — true before this CP existed.
 *
 * ## This file also carries `provider.ts`'s behavioural contract, on the step-4 precedent
 *
 * §7.2a's test table names no `embedding-broker-provider.test.ts`, exactly as it names no
 * protocol test file — and the established resolution (evidence §14, the handshake schema
 * landing in `embedding-broker-framing.test.ts`) is to put assertions in an already-named
 * file rather than create an unnamed surface. The façade's contract *is* the substance of
 * item 19(b), so it belongs here. Queued for the CP at the foot of this file's evidence.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-producer-census.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { createWindowsChannelAdapter } from '../../src/embedding/broker/adapter-win32.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { ENDPOINT_FILE, TOKEN_FILE, writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { FrameReader } from '../../src/embedding/broker/framing.js';
import { createBrokerProviders, BrokerEmbeddingProvider } from '../../src/embedding/broker/provider.js';
import { generateToken, parseEmbeddingRequestBytes, type EmbeddingRequest } from '../../src/embedding/broker/protocol.js';
import { Supervisor, type WorkerHost } from '../../src/embedding/broker/supervisor.js';
import {
  backgroundBatchDrainFixture,
  backgroundDrainFixture,
  foregroundQueryFixture,
  foregroundStateWriteFixture,
} from '../fixtures/embedding-broker/service-class-fixtures.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, 'src');

function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

/* ========================================================================= */
/* (a) The §2.4 anchor-currency check                                        */
/* ========================================================================= */

function walkTypeScript(directory: string): string[] {
  const out: string[] = [];
  const stack = [directory];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
  }
  return out;
}

/**
 * Every **call site** of `name`, by AST — never by text.
 *
 * The discrimination this needs is not incidental. `backfillFileEmbeddings` appears **ten**
 * times across six files in the current tree: one definition, three imports, three comment
 * mentions, and **three actual calls**. §2.4 item 7 claims exactly *"the three current
 * callers"*, so a text scan would report 10 and a check built on it would either fail on a
 * healthy tree or be loosened until it asserted nothing. An AST sees a `CallExpression` and
 * nothing else, which is the property §2.4's claim is actually about.
 */
function callSitesOf(name: string): string[] {
  const sites: string[] = [];
  for (const file of walkTypeScript(SRC_ROOT)) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const direct = ts.isIdentifier(callee) && callee.text === name;
        const member = ts.isPropertyAccessExpression(callee) && callee.name.text === name;
        if (direct || member) {
          sites.push(`${rel(file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

/** Whether `file` declares or references `symbol` as a real identifier (not in a comment). */
function symbolAppearsIn(file: string, symbol: string): boolean {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node) && node.text === symbol) { found = true; return; }
    if (ts.isStringLiteralLike(node) && node.text === symbol) { found = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('CP-063 §9.1 item 19(a) — the §2.4 census anchors still resolve', () => {
  test('CALIBRATION — the call-site finder counts calls, not mentions', () => {
    // The instrument must be shown to discriminate before its counts are believed. A
    // definition, an import specifier and a comment must all fail to register; a direct call
    // and a member call must both register.
    const analyze = (code: string): number => {
      const source = ts.createSourceFile('calib.ts', code, ts.ScriptTarget.Latest, true);
      let n = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const c = node.expression;
          if ((ts.isIdentifier(c) && c.text === 'target')
            || (ts.isPropertyAccessExpression(c) && c.name.text === 'target')) n += 1;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return n;
    };
    expect(analyze('export function target() {}')).toBe(0);
    expect(analyze("import { target } from './x.js';")).toBe(0);
    expect(analyze('// call target() somewhere')).toBe(0);
    expect(analyze('/* target() */')).toBe(0);
    expect(analyze('await target(db);')).toBe(1);
    expect(analyze('await this.target(db);')).toBe(1);
    expect(analyze('await target(1); await obj.target(2);')).toBe(2);
  });

  test('§2.4 item 7 — backfillFileEmbeddings has EXACTLY the three named callers', () => {
    // §2.4: *"File model calls occur only when `backfillFileEmbeddings()` is invoked by the
    // three current callers: startup, maintenance, or watcher drain … There is no current
    // manual/exposed file-drain producer; adding one requires a later contract revision."*
    //
    // A FOURTH caller appearing is precisely the staleness this check exists to catch before
    // Phase D depends on the census.
    //
    // CP-stm-086 D15 moved the STARTUP caller, unchanged in role, from the timer body in
    // `plugin/index.ts` into `files/startup.ts` (`runStartupFileBackfill`, started by that
    // timer through `runFileIndexStartup`). Still three callers: startup, maintenance, watcher.
    const files = callSitesOf('backfillFileEmbeddings').map((s) => s.split(':')[0]!).sort();
    expect(files).toEqual([
      'src/files/startup.ts',
      'src/files/watcher.ts',
      'src/lifecycle/maintenance.ts',
    ]);
  });

  test('every §2.4 named anchor resolves by symbol in its named file', () => {
    // Symbol names control over coordinates (§2.4's own rule). Recorded because it is now
    // load-bearing: the CP's cited line ranges have ALREADY drifted on a healthy tree —
    // `injection/pipeline.ts` embeds the prompt at :533 against a cited 524-528, and
    // `plugin/index.ts` drains at :830 against a cited 782-798. A coordinate-keyed census
    // would be failing today for no defect at all.
    const anchors: Array<{ file: string; symbol: string }> = [
      { file: 'src/plugin/mcp-bridge.ts', symbol: 'sams_get_context' },
      { file: 'src/injection/pipeline.ts', symbol: 'getContext' },
      // CP-stm-085: getContext still lives in pipeline.ts, but Mode 1's prompt embedding moved to
      // composeSessionStart (the start index's match head), so the embedQuery anchor follows it.
      // CP-stm-106 G1 (§2.3.7, §2.4.4): that call is now `queryVector`, the only query path, which
      // reaches the provider through `embedQueryAttributed` and never the unattributed embedQuery.
      { file: 'src/injection/snapshot.ts', symbol: 'queryVector' },
      { file: 'src/embedding/query.ts', symbol: 'embedQueryAttributed' },
      { file: 'src/files/indexer.ts', symbol: 'processFile' },
      { file: 'src/files/indexer.ts', symbol: 'backfillFileEmbeddings' },
      // CP-063 PHASE D SPLIT THIS ROW GROUP IN TWO, and the split is the point rather than
      // bookkeeping. §2.4's anchors describe the MODEL PROVIDER's behaviour — truncation to
      // 2,048 characters and the `item_count × longest_truncated_chars` batch planning — and
      // that behaviour moved wholesale into `write/embedding-core.ts` when the ORT-resident
      // class was extracted so the plugin host would stop loading ORT (§7.3, §12.2).
      //
      // Measured rather than assumed at the move: `EMBEDDING_MAX_BATCH_SIZE` is now 0
      // occurrences in `embedding.ts` and 6 in `embedding-core.ts`, which is what failed this
      // test and correctly so. The other three symbols still appear in `embedding.ts` — the
      // mock and the lazy in-process wrapper implement the same method names — so re-pointing
      // all four blindly would have kept the test green while quietly dropping the assertion
      // that the HOST still exposes the batch helper its producers import.
      { file: 'src/write/embedding-core.ts', symbol: 'embedQuery' },
      { file: 'src/write/embedding-core.ts', symbol: 'embedDocument' },
      { file: 'src/write/embedding-core.ts', symbol: 'embedDocumentBatch' },
      { file: 'src/write/embedding-core.ts', symbol: 'EMBEDDING_MAX_BATCH_SIZE' },
      // The host-facing half: §2.4's producers call the free `embedDocumentBatch` helper,
      // which deliberately stayed behind and is what `files/indexer.ts`,
      // `lifecycle/state-entry-backfill.ts` and `session/session-embeddings.ts` import.
      { file: 'src/write/embedding.ts', symbol: 'embedDocumentBatch' },
    ];
    for (const { file, symbol } of anchors) {
      const present = symbolAppearsIn(join(PACKAGE_ROOT, file), symbol);
      expect({ file, symbol, present }).toEqual({ file, symbol, present: true });
    }

    // Confusable negative: a symbol that does NOT exist must not be reported present, or
    // every assertion above would be vacuous.
    expect(symbolAppearsIn(join(PACKAGE_ROOT, 'src/write/embedding.ts'), 'embedDocumentBatchXYZ')).toBe(false);
  });

  test('the restated provider surface has not drifted from src/types.ts', () => {
    // `provider.ts` and the fixtures restate `EmbeddingProvider` structurally rather than
    // importing it, so the broker's import closure stays inside the broker area (§9.1 item
    // 21). A restatement can drift from its original; this is what makes drift fail a test
    // rather than compile.
    const types = readFileSync(join(SRC_ROOT, 'types.ts'), 'utf8');
    for (const member of [
      'embedDocument(text: string): Promise<Float32Array | null>;',
      'embedQuery(text: string): Promise<Float32Array | null>;',
      'readonly dimensions: number;',
      'readonly modelId: string;',
    ]) {
      expect({ member, present: types.includes(member) }).toEqual({ member, present: true });
    }
  });
});

/* ========================================================================= */
/* (b) The `serviceClass` façade test, against the real wire                 */
/* ========================================================================= */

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
const channel = createWindowsChannelAdapter();

let root: string;
const openSockets: Socket[] = [];
const openSupervisors: Supervisor[] = [];

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-census-')); });
afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openSupervisors) await s.stop();
});

function stubWorker(dispatched: Array<{ texts: string[]; kind: string }>): WorkerHost {
  return {
    state: () => 'ready',
    generation: () => GENERATION,
    executionProfile: () => PROFILE,
    runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
    // CPU stub: §4.10's replacement gate returns at its first line, so the census arms keep
    // asserting the ordinary bounded rule unchanged by the GPU posture work.
    executionProvider: () => 'cpu' as const,
    blockGpuProfile: () => { /* unreachable on a CPU stub */ },
    // Nothing to start: this stub reports `ready` and owns no process. The census arms
    // exercise §2.4's producers against a live verifier with no model process at all.
    ensureStarted: async () => { /* already 'ready' */ },
    // §4.10's crash notification. This stub owns no process, so nothing can die here.
    onUnexpectedDeath: () => { /* no process, so no unexpected death */ },
    dispatch: async ({ texts, kind }) => {
    dispatched.push({ texts: [...texts], kind });
    return {
      status: 'ok',
      // The same value this stub's own `generation()` reports.
      generation: GENERATION,
        vectors: texts.map(() => {
          const v = new Float32Array(768);
          v[0] = 1;
          return v;
        }),
      };
    },
    terminate: async () => ({ terminated: true, deathVerified: true }),
  };
}

/**
 * The instrument: a **tee on the client's outbound socket**.
 *
 * §9.1 item 19(b) asks that *"the emitted request frame carries the class the caller
 * supplied"* — a claim about **the wire**, not about the call. Observing the worker seam
 * would not do: `WorkerHost.dispatch` receives `{texts, kind}` and never sees
 * `serviceClass`, so an implementation that dropped the field entirely would still satisfy a
 * worker-side assertion. Observing the provider would be worse still — it would assert the
 * fixture rather than the mechanism.
 *
 * So the outbound bytes are captured at `socket.write` and re-parsed with the **real**
 * `FrameReader('request')` and `parseEmbeddingRequestBytes`. Handshake flights 1 and 3 are
 * request-framed too and simply fail to parse as embedding requests, which is itself an
 * arrival signal: a capture that yielded no frames at all would prove the tee broken rather
 * than the class absent.
 */
interface Tee {
  readonly requests: EmbeddingRequest[];
  readonly framesSeen: () => number;
}

function makeTeedClient(dir: string, seam: AvailabilitySeam): { client: BrokerClient; tee: Tee } {
  const requests: EmbeddingRequest[] = [];
  let frames = 0;
  const reader = new FrameReader('request');

  const client = new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000 },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const socket = connect(endpoint);
        openSockets.push(socket);
        socket.once('connect', () => {
          const originalWrite = socket.write.bind(socket);
          (socket as unknown as { write: unknown }).write = (chunk: never, ...rest: never[]) => {
            try {
              reader.push(Buffer.from(chunk as unknown as Uint8Array));
              for (;;) {
                const frame = reader.next();
                if (frame === null) break;
                frames += 1;
                const parsed = parseEmbeddingRequestBytes(frame.jsonBytes);
                if (parsed.ok) requests.push(parsed.value);
              }
            } catch { /* a handshake flight is not a request frame; not an error here */ }
            return (originalWrite as (...a: never[]) => boolean)(chunk, ...rest);
          };
          resolve(socket as never);
        });
        socket.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
    },
  );

  return { client, tee: { requests, framesSeen: () => frames } };
}

async function startHarness(name: string): Promise<{
  dir: string;
  dispatched: Array<{ texts: string[]; kind: string }>;
}> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeToken(dir, generateToken());
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);

  const dispatched: Array<{ texts: string[]; kind: string }> = [];
  const supervisor = new Supervisor(
    { runtimeDirectory: dir, endpoint, buildIdentity: 'sams-test', singletonScope: null },
    { channel, worker: stubWorker(dispatched), nowMs: () => Date.now() },
  );
  const started = await supervisor.start();
  expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);
  openSupervisors.push(supervisor);
  return { dir, dispatched };
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

describe('CP-063 §9.1 item 19(b) — the façade carries the class onto the wire', () => {
  test('foreground and background fixtures produce OPPOSITE wire values', async () => {
    const { dir } = await startHarness('svc-class');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, tee } = makeTeedClient(dir, seam);
    const { foreground, background } = createBrokerProviders(client, seam);

    // The fixtures know nothing about `serviceClass` — they hold a provider and call the
    // ordinary three-method interface, exactly as a §2.4 producer will. If a fixture could
    // name the class, this would assert the fixture rather than the mechanism.
    const fg = await foregroundStateWriteFixture(foreground);
    const bg = await backgroundDrainFixture(background);

    expect(fg.vectors[0]).not.toBeNull();
    expect(bg.vectors[0]).not.toBeNull();

    // Arrival calibration: the tee must have seen frames, or its verdict is "not reached"
    // rather than "class absent" (§13.5.2).
    expect(tee.framesSeen()).toBeGreaterThanOrEqual(4);
    expect(tee.requests).toHaveLength(2);

    // The positive and its NEGATIVE CONTROL, in one comparison. The two fixtures call the
    // same method with the same shape of input, so nothing but the façade distinguishes
    // them — which is what makes the opposite value evidence.
    expect(tee.requests.map((r) => r.serviceClass)).toEqual(['foreground', 'background']);

    // §9.1 item 20: successful embeddings emit no availability event.
    expect(events).toEqual([]);
    await client.close();
  });

  test('the class is carried on every request kind, not just the scalar document', async () => {
    const { dir } = await startHarness('svc-kinds');
    const seam = new AvailabilitySeam();
    const { client, tee } = makeTeedClient(dir, seam);
    const { foreground, background } = createBrokerProviders(client, seam);

    await foregroundQueryFixture(foreground);
    await backgroundBatchDrainFixture(background);

    expect(tee.requests.map((r) => [r.kind, r.serviceClass])).toEqual([
      ['query', 'foreground'],
      ['document_batch', 'background'],
    ]);
    await client.close();
  });

  test('a façade cannot be reclassified after construction', async () => {
    // The whole reason form (ii) was frozen over the request-context argument: the class is
    // carried by the instance and there is no setter, so a call site wired to a façade
    // cannot silently acquire the other class. An optional argument would default silently.
    const { dir } = await startHarness('svc-frozen');
    const seam = new AvailabilitySeam();
    const { client } = makeTeedClient(dir, seam);
    // B3: the third parameter is now the host-realm mirror, not the seam. `null` is the
    // realm-silent construction this batch-routing test wants — it asserts wire shape, not
    // availability propagation, and a live mirror would leak realm state into it.
    const provider = new BrokerEmbeddingProvider(client, 'background', null);
    expect(provider.serviceClass).toBe('background');
    const descriptor = Object.getOwnPropertyDescriptor(provider, 'serviceClass');
    expect(descriptor?.writable ?? true).toBe(true); // a data property today…
    // …so the durable guarantee is structural, not `writable: false`: there is no setter and
    // no method that mutates it. Asserted by source, which a future setter would break.
    const source = readFileSync(join(SRC_ROOT, 'embedding', 'broker', 'provider.ts'), 'utf8');
    expect(source).toContain('readonly serviceClass: ServiceClass;');
    expect(/this\.serviceClass\s*=/gu.test(source)).toBe(true);
    expect((source.match(/this\.serviceClass\s*=/gu) ?? []).length).toBe(1);
    await client.close();
  });
});

/* ========================================================================= */
/* (c) The façade's behavioural contract                                     */
/* ========================================================================= */

describe('CP-063 §4.5/§7.2a — the provider façade contract', () => {
  test('the façade prefixes NOTHING — raw text reaches the wire', async () => {
    // `NomicEmbeddingProvider.embedDocument` prepends `search_document: ` internally, and
    // the worker calls that same method. A façade that prefixed would DOUBLE-prefix every
    // document and silently change every vector — the result is still a finite normalized
    // 768-vector, so nothing downstream would notice.
    const { dir, dispatched } = await startHarness('no-prefix');
    const seam = new AvailabilitySeam();
    const { client, tee } = makeTeedClient(dir, seam);
    const { foreground } = createBrokerProviders(client, seam);

    await foreground.embedDocument('plain document text');
    await foreground.embedQuery('plain query text');

    expect(tee.requests.map((r) => r.texts[0])).toEqual(['plain document text', 'plain query text']);
    expect(dispatched.map((d) => d.texts[0])).toEqual(['plain document text', 'plain query text']);
    for (const text of tee.requests.map((r) => r.texts[0]!)) {
      expect(text.startsWith('search_document: ')).toBe(false);
      expect(text.startsWith('search_query: ')).toBe(false);
    }
    await client.close();
  });

  test('a ONE-ITEM batch is routed as a scalar document — parity-critical', async () => {
    // `write/embedding.ts:911`: `if (texts.length === 1) return [await this.embedDocument(...)]`.
    // Under CPU/q8 scalar and batch are NOT bitwise equal (18 of 18 divergent, evidence
    // §13), and the compared core records the property as `batchCompositionDependent`.
    // Routing a one-item call as `document_batch` would return different vectors than SAMS
    // produces today for the same input.
    const { dir, dispatched } = await startHarness('one-item');
    const seam = new AvailabilitySeam();
    const { client, tee } = makeTeedClient(dir, seam);
    const { background } = createBrokerProviders(client, seam);

    const result = await background.embedDocumentBatch(['only one']);
    expect(result).toHaveLength(1);
    expect(result[0]).not.toBeNull();

    expect(tee.requests).toHaveLength(1);
    expect(tee.requests[0]!.kind).toBe('document');
    expect(dispatched[0]!.kind).toBe('document');

    // Confusable negative on the same path: TWO items must take the batch kind, or the
    // assertion above would pass on a façade that never emits `document_batch` at all.
    await background.embedDocumentBatch(['one', 'two']);
    expect(tee.requests).toHaveLength(2);
    expect(tee.requests[1]!.kind).toBe('document_batch');
    await client.close();
  });

  test('an EMPTY batch writes nothing and reports nothing', async () => {
    // Incumbent behaviour (`write/embedding.ts:910`). Nothing was asked for, so this is not
    // a failure: emitting an availability event here would report the broker unavailable on
    // a call that succeeded vacuously.
    const { dir, dispatched } = await startHarness('empty-batch');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, tee } = makeTeedClient(dir, seam);
    const { background } = createBrokerProviders(client, seam);

    expect(await background.embedDocumentBatch([])).toEqual([]);
    expect(tee.requests).toHaveLength(0);
    expect(dispatched).toHaveLength(0);
    expect(events).toEqual([]);
    await client.close();
  });

  test('an OVER-128 batch is PARTITIONED into <=128 requests, in order, same length', async () => {
    // §4.5 bounds ONE `document_batch` request at 1-128, so an over-length caller batch is
    // partitioned rather than clamped or refused. Never more than 128 per request:
    // `encodeEmbeddingRequest` is `JSON.stringify` and validates nothing, so an over-length
    // batch on the wire could exceed §4.6's 2 MiB cap — CONNECTION-FATAL, failing every other
    // outstanding request instead of yielding one correlatable `invalid_request`.
    //
    // **This arm previously asserted the OPPOSITE** — refused locally, all-null, one
    // `invalid_request` event — and was correct for the contract of its time. Pass 6 replaced
    // that contract after measuring that no §2.4 producer can send more than 128 today
    // (`files/indexer.ts:204`, `lifecycle/state-entry-backfill.ts:36`,
    // `session/session-embeddings.ts:815` and `:1306`), which makes the partition branch
    // unreachable from production callers and therefore safe to add. The incumbent's clamp
    // (`write/embedding.ts:930-932`) returns a SHORTER array than it was given — a latent
    // contract violation rather than a parity target, since no historical vector depends on a
    // tail its caller never received.
    //
    // Recorded here rather than silently rewritten: the full suite is what caught this arm
    // still asserting the retired contract, because it lives in a different file from the one
    // the change touched.
    const { dir, dispatched } = await startHarness('over-cap');
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const { client, tee } = makeTeedClient(dir, seam);
    const { background } = createBrokerProviders(client, seam);

    // Positive control FIRST, at the boundary: exactly 128 is NOT partitioned, or the split
    // below would be indistinguishable from a façade that splits every batch.
    const atCap = await background.embedDocumentBatch(Array.from({ length: 128 }, (_, i) => `t${i}`));
    expect(atCap).toHaveLength(128);
    expect(atCap.every((v) => v !== null)).toBe(true);
    expect(tee.requests).toHaveLength(1);

    // ONE wire frame, but FOUR worker dispatches — and this is the specified behaviour, not
    // an artefact. `QUEUE_CHUNK_ITEMS` is 32 and its own doc comment predicts *"A 128-item
    // batch becomes 4 dispatches"* (§5's chunk-before-native-entry invariant, §9.1 item 6).
    // An earlier version of this arm asserted one dispatch and failed — correctly. It is
    // recorded as a positive assertion rather than repaired away, because it is what proves
    // the tee observes the WIRE while `dispatched` observes the worker: the over-cap check
    // below depends on those two being different vantage points.
    const wireAfterCap = tee.requests.length;
    const dispatchAfterCap = dispatched.length;
    expect(dispatchAfterCap).toBe(4);

    // One over the bound: partitioned into 128 + 1, same length, every element a vector.
    const overCap = await background.embedDocumentBatch(Array.from({ length: 129 }, (_, i) => `t${i}`));
    expect(overCap).toHaveLength(129);
    expect(overCap.every((v) => v !== null)).toBe(true);
    // A successful call emits NO availability event (§9.1 item 20).
    expect(events).toEqual([]);

    // TWO new wire frames, and the second is the parity-critical part: a trailing chunk of
    // exactly ONE goes out as a SCALAR `document`, exactly as the incumbent routes a one-item
    // batch (`write/embedding.ts:911`). Under CPU/q8 scalar and batch are not bitwise equal
    // (18/18 divergent, evidence §13), so sending it as a one-item `document_batch` would
    // return a different vector than SAMS produces today — a silent parity break that no
    // length or count assertion would catch.
    const added = tee.requests.slice(wireAfterCap);
    expect(added.map((r) => r.kind)).toEqual(['document_batch', 'document']);
    expect(added.map((r) => r.texts.length)).toEqual([128, 1]);
    // Derived rather than restated: NO request may exceed the wire bound, whatever the split.
    expect(tee.requests.every((r) => r.texts.length <= 128)).toBe(true);

    // FIVE further dispatches — the 128-item chunk becomes 4 (`QUEUE_CHUNK_ITEMS` = 32) and
    // the scalar becomes 1. Asserted from the WORKER's vantage point, not the wire's, which
    // is what the two-vantage-point setup above exists to make possible.
    expect(dispatched.length - dispatchAfterCap).toBe(5);
    await client.close();
  });

  test('dimensions and modelId are reported from the profile the client ENFORCES', async () => {
    const { dir } = await startHarness('identity');
    const seam = new AvailabilitySeam();
    const { client } = makeTeedClient(dir, seam);
    const { foreground } = createBrokerProviders(client, seam);
    expect(foreground.dimensions).toBe(PROFILE.dimensions);
    expect(foreground.modelId).toBe(PROFILE.model);
    // Not a second copy: the value comes from the client's own expected profile, so a façade
    // cannot advertise one profile while the handshake gate compares another.
    expect(client.expectedProfile()).toBe(PROFILE);
    await client.close();
  });

  test('both façades share ONE client — one handshake, one generation', async () => {
    // §4.5's second form is *"separate foreground/background provider façades over **one
    // client**"*. Two clients would mean two handshakes, two of §4.4's sixteen pre-handshake
    // slots, and two independently validated generations.
    const { dir } = await startHarness('shared-client');
    const seam = new AvailabilitySeam();
    const { client, tee } = makeTeedClient(dir, seam);
    const { foreground, background } = createBrokerProviders(client, seam);

    await foreground.embedDocument('first');
    const generationAfterFirst = client.validatedGeneration();
    await background.embedDocument('second');

    expect(generationAfterFirst).toBe(GENERATION);
    expect(client.validatedGeneration()).toBe(GENERATION);
    // Two requests, and their request IDs are distinct and non-reused (§4.5).
    expect(tee.requests).toHaveLength(2);
    const ids = tee.requests.map((r) => r.requestId);
    expect(new Set(ids).size).toBe(2);
    await client.close();
  });

  test('the generation-scoped records are the ones the harness wrote', () => {
    // Cheap structural confirmation that the harness provisioned `R` the way an election
    // lock holder does (§4.11.5 issuance order), so the arms above ran against a real
    // discovery path rather than a hand-wired endpoint.
    const dir = join(root, 'svc-class');
    expect(readFileSync(join(dir, TOKEN_FILE), 'utf8').length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, ENDPOINT_FILE), 'utf8').length).toBeGreaterThan(0);
  });
});
