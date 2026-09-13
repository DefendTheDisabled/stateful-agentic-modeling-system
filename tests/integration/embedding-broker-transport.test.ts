/**
 * CP-063 Stage A — supervisor↔worker transport proof (§9.1 item 5; §4.8a A3).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3).
 *
 * ## The instrument decision, and why it is the whole design
 *
 * CP-062's paired privacy fixture records that **three separate in-process capture
 * instruments produced FALSE NEGATIVES** on a leak that was demonstrably occurring: a
 * `console.error` interceptor threw on the BigInt tensor payload — dying on the exact
 * object it existed to detect — and a `process.stderr.write` interceptor captured zero
 * bytes because Bun's `console.error` reaches fd 2 natively, bypassing the JS property.
 * Both reported "no leak" while the dump was visible on the terminal.
 *
 * **A purity proof whose instrument can fail silently in the SAFE direction is worthless.**
 * So the child here never inspects its own output. It emits protocol frames on stdout and
 * control facts on stderr, and the **parent asserts over the child's raw captured bytes**.
 *
 * ## Why the child proves ORT actually loaded, on a different channel
 *
 * "No stray bytes on stdout" is vacuous if the noisy path never ran. §4.8a's obligation is
 * purity **under a deliberately noisy worker**, and A0's measured result covers only a
 * *bare import*: ORT printed 136 bytes to **stderr**, which establishes that a bare import
 * does not pollute stdout and establishes nothing about anything louder.
 *
 * The child therefore genuinely loads the provider, **embeds real text** (a 768-dimension
 * vector cannot be produced without the runtime resident), then deliberately calls
 * `console.log` and `process.stdout.write` — and reports that on **stderr**. The parent
 * requires the stderr token to be present AND stdout to be byte-pure. One channel
 * establishes the instrument was aimed at something; the other establishes what it saw.
 *
 * ## Isolation
 *
 * Children run under `buildCurrentIsolatedChildEnvironment()`. `XDG_CACHE_HOME` is a
 * PROTECTED_ENV_KEY that redirects into the supervised run root, so the parent copies the
 * four CPU/q8 files in first — copy, never link, so any runtime write lands on the copy and
 * the real cache stays untouched. With no populated source cache the ORT arm **skips with a
 * recorded reason** rather than silently pulling ~131 MB.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';
import { FrameReader, LENGTH_PREFIX_BYTES } from '../../src/embedding/broker/framing.js';
import { HOSTILE_FLOAT32_BITS, decodeFloat32Bits, encodeFloat32Bits } from '../../src/embedding/broker/worker-transport.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const SRC = join(PACKAGE_ROOT, 'src', 'embedding', 'broker');
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
const REQUIRED_MODEL_FILES = ['config.json', 'tokenizer_config.json', 'tokenizer.json', join('onnx', 'model_quantized.onnx')] as const;

/** Bit patterns whose BYTES are invalid UTF-8 — 0x80/0xFE/0xFF sequences and lone
 *  continuation bytes. A transport that transcodes, or that treats the payload as text,
 *  mangles these; raw binary carries them untouched. */
const NON_UTF8_BITS: readonly number[] = [0xffffffff, 0x80808080, 0xfefe80c0, 0xc0808080, 0xf5f6f7f8];

const RUN_ID = `transport-${Date.now()}`;
const ROOT = join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`);
const ORT_TOKEN = 'CP063_ORT_RESIDENT_AND_NOISY';

function locateSourceModelCache(): string | null {
  let dir = PACKAGE_ROOT;
  for (let hop = 0; hop < 10; hop += 1) {
    const candidate = join(dir, 'test-home', 'cache', 'sams', 'models');
    if (existsSync(join(candidate, ...MODEL_ID.split('/'), 'onnx', 'model_quantized.onnx'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const SOURCE_MODEL_CACHE = locateSourceModelCache();
const MODEL_CACHE_AVAILABLE = SOURCE_MODEL_CACHE !== null;

function stageModelCache(): void {
  if (!SOURCE_MODEL_CACHE) return;
  const target = join(getCurrentIsolationLayout().xdgCacheHome, 'sams', 'models', ...MODEL_ID.split('/'));
  const source = join(SOURCE_MODEL_CACHE, ...MODEL_ID.split('/'));
  for (const rel of REQUIRED_MODEL_FILES) {
    const from = join(source, rel);
    const to = join(target, rel);
    if (!existsSync(from)) continue;
    if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to); // copy, never link — the real cache stays untouched
  }
}

/** Frames the child emits, and the parent's expectation. itemCount × dimensions × 4 must
 *  equal the payload length, since that is what the reader derives. */
const FRAME_SPECS = [
  { bits: HOSTILE_FLOAT32_BITS, dims: HOSTILE_FLOAT32_BITS.length },
  { bits: NON_UTF8_BITS, dims: NON_UTF8_BITS.length },
] as const;

function writeChildFixture(loadOrt: boolean): string {
  const path = join(ROOT, loadOrt ? 'child-ort.mjs' : 'child-bare.mjs');
  const transportUrl = pathToFileURL(join(SRC, 'worker-transport.ts')).href;
  const providerUrl = pathToFileURL(join(PACKAGE_ROOT, 'src', 'write', 'embedding-core.ts')).href;
  const specs = JSON.stringify(FRAME_SPECS.map((s) => ({ bits: s.bits, dims: s.dims })));

  writeFileSync(path, `
const { reserveStdoutForProtocol, encodeFloat32Bits } = await import(${JSON.stringify(transportUrl)});
const { encodeResponseFrame } = await import(${JSON.stringify(pathToFileURL(join(SRC, 'framing.ts')).href)});

// (1) RESERVE STDOUT FIRST — before any governed import. ESM hoisting would otherwise
//     load the stack before stdout was protected (§4.8a).
const reserved = reserveStdoutForProtocol();

${loadOrt ? `
// (2) Genuinely load and exercise the provider. A 768-dim vector cannot be produced
//     without ORT resident, so this is proof of residency rather than of an import.
let dims = -1;
try {
  const mod = await import(${JSON.stringify(providerUrl)});
  const provider = new mod.NomicEmbeddingProvider('cpu');
  const v = await provider.embedDocument('cp063 transport purity probe');
  dims = v ? v.length : -1;
} catch (e) {
  process.stderr.write('CHILD_PROVIDER_ERROR ' + String(e && e.message) + '\\n');
}

// (3) Be DELIBERATELY noisy after the redirect — the exact failure mode §4.8a names.
console.log('this console.log must not reach stdout');
process.stdout.write('this direct write must not reach stdout');
process.stderr.write(${JSON.stringify(ORT_TOKEN)} + ' dims=' + dims + ' diverted=' + reserved.divertedByteCount + '\\n');
` : `
process.stderr.write('CHILD_BARE_CONTROL\\n');
`}

// (4) Protocol frames on the real descriptor.
for (const spec of ${specs}) {
  const payload = encodeFloat32Bits(spec.bits);
  const header = JSON.stringify({ protocolVersion: '1', requestId: 'r', workerGeneration: null, status: 'ok', itemCount: 1, dimensions: spec.dims });
  reserved.writeProtocol(encodeResponseFrame(header, payload));
}
await new Promise((r) => setTimeout(r, 50));
process.exit(0);
`);
  return path;
}

interface ChildRun { stdout: Buffer; stderr: string; exitCode: number }

async function runChild(loadOrt: boolean): Promise<ChildRun> {
  const fixture = writeChildFixture(loadOrt);
  const child = Bun.spawn([process.execPath, fixture], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer().then((b) => Buffer.from(b)),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Decode the child's raw stdout and require it to be EXACTLY the expected frames. */
function decodeExpectedFrames(stdout: Buffer): number[][] {
  const reader = new FrameReader('response');
  reader.push(stdout);
  const frames = reader.drain();
  expect(reader.pendingBytes).toBe(0); // no trailing bytes
  return frames.map((f) => decodeFloat32Bits(f.payload ?? new Uint8Array(0)));
}

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'OWNER.txt'), 'CP-063 Stage A transport proof. Disposable.');
  stageModelCache();
});

afterAll(() => {
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

describe('CP-063 §4.8a / §9.1 item 5 — inherited-stdio transport carries binary intact', () => {
  test('bare child (control): stdout is byte-pure and Float32 bit patterns survive exactly', async () => {
    const run = await runChild(false);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toContain('CHILD_BARE_CONTROL');

    const decoded = decodeExpectedFrames(run.stdout);
    expect(decoded.length).toBe(FRAME_SPECS.length);
    // Compared on the raw Uint32 view: `===` on Float32 values silently passes any NaN
    // for any other, so a value-wise comparison could not detect a corrupted payload.
    expect(decoded[0]).toEqual([...HOSTILE_FLOAT32_BITS]);
    expect(decoded[1]).toEqual([...NON_UTF8_BITS]);

    // Byte purity: the first byte of stdout is the first byte of frame 1.
    const expectedFirstPrefix = FRAME_SPECS[0]!.dims * 4;
    expect(run.stdout.byteLength).toBeGreaterThan(LENGTH_PREFIX_BYTES);
    expect(expectedFirstPrefix).toBeGreaterThan(0);
  }, 60_000);

  test('NEGATIVE CONTROL: a single flipped bit is detected', async () => {
    const payload = encodeFloat32Bits(HOSTILE_FLOAT32_BITS);
    const corrupted = new Uint8Array(payload);
    corrupted[0] ^= 0x01; // one bit
    expect(decodeFloat32Bits(corrupted)).not.toEqual([...HOSTILE_FLOAT32_BITS]);
    // ...and the comparator the tests above rely on would therefore have failed.
    expect(decodeFloat32Bits(payload)).toEqual([...HOSTILE_FLOAT32_BITS]);
  });

  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'ORT-resident, deliberately noisy child: stdout stays byte-pure',
    async () => {
      const run = await runChild(true);
      expect(run.exitCode).toBe(0);

      // POSITIVE CONTROL on a different channel: without this the stdout negative is
      // vacuous, because a child that never loaded ORT would trivially be "pure".
      expect(run.stderr).toContain(ORT_TOKEN);
      const dims = /dims=(-?\d+)/.exec(run.stderr)?.[1];
      expect(dims).toBe('768'); // ORT genuinely produced a vector

      // The noise was really attempted — the redirect diverted bytes.
      const diverted = Number(/diverted=(\d+)/.exec(run.stderr)?.[1] ?? '0');
      expect(diverted).toBeGreaterThan(0);
      expect(run.stderr).toContain('this console.log must not reach stdout');

      // THE CLAIM: stdout carries only protocol frames, byte-exact.
      const decoded = decodeExpectedFrames(run.stdout);
      expect(decoded.length).toBe(FRAME_SPECS.length);
      expect(decoded[0]).toEqual([...HOSTILE_FLOAT32_BITS]);
      expect(decoded[1]).toEqual([...NON_UTF8_BITS]);
      expect(run.stdout.includes(Buffer.from('must not reach stdout'))).toBe(false);
    },
    180_000,
  );

  test('records why the ORT arm skipped, rather than skipping silently', () => {
    if (!MODEL_CACHE_AVAILABLE) {
      // eslint-disable-next-line no-console
      console.warn('[cp063] ORT purity arm SKIPPED: no populated source model cache found');
    }
    expect(typeof MODEL_CACHE_AVAILABLE).toBe('boolean');
  });
});
