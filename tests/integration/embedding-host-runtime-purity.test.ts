/**
 * Tests — CP-063 Phase D pass 2: the plugin host loads no model AT RUNTIME.
 *
 * Authored: Partner-Opus 2026-09-05 (Rev 48 §7.2c, the `embedding-host-runtime-purity` row).
 *
 * ## Why this exists when a static purity test already passes
 *
 * `tests/static/embedding-host-purity.test.ts` proves a property of the import GRAPH: no static
 * edge reaches the model owner. It explicitly does **not** establish that a running host never
 * loads ONNX Runtime, because any process can reach the core deliberately through
 * `createEmbeddingProvider`'s dynamic import — which is exactly what §14.2's rollback mode is
 * for. Runtime residency is a different claim and needs a different instrument.
 *
 * ## The property this file actually discriminates, and why it is the load-bearing one
 *
 * Rev 48 corrected the factory so that a composition refusal **degrades** rather than falling
 * back to the in-process model (DD-09 / §4.10). That correction is invisible to every static
 * check: both the degraded provider and an automatic fallback are host code with no static edge
 * to the core, and both answer `null` when nothing can embed. The only place the difference is
 * observable is the loaded-module registry of a real process.
 *
 * So the three arms are a discrimination, not three separate checks:
 *
 *   - **enabled + uncomposable** → the core is ABSENT. This is the arm DD-09 owns.
 *   - **disabled** → the core is PRESENT. The confusable positive: it proves the census can see
 *     the core arrive through the very dynamic import an automatic fallback would have used, so
 *     the arm above is silence that means something.
 *   - **a deliberate ORT import** → the governed package is PRESENT. Calibrates the detector
 *     itself against the heaviest forbidden thing.
 *
 * Restore the automatic fallback and the first arm fails, because the refusal path would then
 * construct `InProcessEmbeddingProvider` and pull the core in exactly as the disabled path does.
 *
 * ## The instrument
 *
 * `require.cache` in Bun records ESM imports and their transitive closure, not only CJS
 * requires. Measured during pass 1 at Bun 1.3.14: `onnxruntime-node` → 24 keys;
 * `@huggingface/transformers` → 91 keys with ORT visible transitively. The calibration arm
 * below re-establishes that here rather than trusting the earlier measurement.
 *
 * Run:
 *   bun run test -- tests/integration/embedding-host-runtime-purity.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';
import { defaultModelsUnder } from '../fixtures/acf-default-folders.js';
import { platformDefaultEmbeddingMode } from '../../src/embedding/mode.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HOST_MODULE = join(PACKAGE_ROOT, 'src', 'write', 'embedding.ts');

/** Package-relative, POSIX. No absolute path ever reaches an assertion message. */
function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

interface CensusResult {
  readonly ok: boolean;
  readonly modules: string[];
  readonly note?: string;
  readonly error?: string;
}

/**
 * The first lines of every census child: it may not reach the network. The in-process provider downloads a
 * missing model on first use, into this run's shared cache, where later files then find it (release item C).
 * A census needs the core's modules, which load before any download, not the model, so the child's fetch
 * refuses every request before the host module is imported.
 */
const DENY_NETWORK = [
  'globalThis.fetch = async (input) => { throw new Error("census child: network denied: " + String((input && input.url) || input)); };',
];

/** The run's shared model cache, as relative names and sizes; a missing folder is empty. A census child must leave it
 *  as it found it. (A child may still load model files staged there; it may not fetch or write any.) */
function modelCache(): string[] {
  const root = defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome), out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { out.push(`${relative(root, path)}/`); walk(path); }
      else out.push(`${relative(root, path)} ${statSync(path).size}`);
    }
  };
  walk(root);
  return out.sort();
}

/**
 * Run `body` in an isolated child and report the module registry it ended with.
 *
 * The child emits a single line so a partial stdout read cannot be mistaken for a clean census,
 * and it reports its own failures explicitly — **a silent empty census is indistinguishable
 * from a pure one**, which is the failure mode this whole file exists to avoid.
 */
async function census(body: string): Promise<CensusResult> {
  const dir = createIsolatedTestDir('host-runtime-census-');
  const script = join(dir, 'census-child.mjs');
  writeFileSync(script, [
    ...DENY_NETWORK,
    'const emit = (o) => process.stdout.write("CENSUS " + JSON.stringify(o) + "\\n");',
    'let note = null;',
    'try {',
    body,
    '  emit({ ok: true, modules: Object.keys(require.cache), note });',
    '} catch (e) {',
    '  emit({ ok: false, modules: [], note, error: String((e && e.message) || e) });',
    '}',
    '',
  ].join('\n'));

  const child = Bun.spawn([process.execPath, '--no-env-file', script], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  const line = stdout.split('\n').find((l) => l.startsWith('CENSUS '));
  if (line === undefined) {
    return { ok: false, modules: [], error: `no census line (exit ${exitCode}): ${stderr.slice(0, 400)}` };
  }
  const parsed = JSON.parse(line.slice('CENSUS '.length)) as CensusResult;
  return { ...parsed, modules: parsed.modules.map((m) => (m.startsWith('node:') ? m : rel(m))) };
}

/** Every governed model package the registry holds. Empty means the process is model-free. */
function governedPackages(modules: readonly string[]): string[] {
  return modules.filter((m) =>
    /(^|\/)node_modules\/(@huggingface\/transformers|onnxruntime-)/u.test(m));
}

/** Did the ORT-resident core module get loaded? */
function loadedCore(modules: readonly string[]): boolean {
  return modules.includes('src/write/embedding-core.ts');
}

/**
 * A child that builds the host pair for a given config and issues one embedding call.
 *
 * The call matters: `InProcessEmbeddingProvider` reaches the core on FIRST USE, not at
 * construction, so a census taken after construction alone would find the core absent on every
 * path and all three arms would agree for the wrong reason.
 */
/**
 * @param provider The broker binding to request. **`UNTABLED` forces the refusal
 *   deterministically**, and that choice is load-bearing rather than cosmetic.
 *
 *   The first version of this arm passed `"cpu"` and asserted the degraded provider, on the
 *   assumption that the isolated cache never holds the model closure. It does not hold in the
 *   parent — but a spawned child under `buildCurrentIsolatedChildEnvironment` DOES see a staged
 *   closure, so composition **succeeded**, returned a `BrokerEmbeddingProvider`, and the arm
 *   failed for a reason unrelated to its property. Worse, succeeding meant the child then ran a
 *   real auto-start: measured **10,269 ms**, almost exactly `STARTING_SUPERVISOR_WAIT_MS`
 *   (10,000), spawning a supervisor from a purity test and leaving an `EBUSY` cleanup retention.
 *
 *   An untabled provider is refused by `bindingForProvider` before any filesystem or process
 *   work, so this arm is fast, side-effect-free, and reaches the degraded path by construction
 *   rather than by hoping the environment withholds a file. The child is plain `.mjs`, so the
 *   value bypasses the `ExecutionProvider` type exactly as the production test's cast does.
 */
function hostBody(enabled: boolean, provider = 'cpu'): string {
  return [
    `  const mod = await import(${JSON.stringify(pathToFileURL(HOST_MODULE).href)});`,
    '  const pair = mod.createEmbeddingProvider({',
    '    embedding_device: "cpu",',
    `    embedding_mode: ${JSON.stringify(platformDefaultEmbeddingMode())},`,
    `    embedding_broker_enabled: ${String(enabled)},`,
    `    embedding_broker_execution_provider: ${JSON.stringify(provider)},`,
    '  });',
    '  note = pair.foreground.constructor.name;',
    '  await pair.foreground.embedQuery("runtime census probe");',
  ].join('\n');
}

/** The enabled-but-refused child body: degraded by vocabulary, not by filesystem state. */
const ENABLED_REFUSED = hostBody(true, 'definitely-not-a-provider');

describe('CP-063 Phase D — runtime module census of the plugin host', () => {
  test('CALIBRATION — the census detects a real model-runtime load', async () => {
    // Positive case FIRST: the instrument must be shown capable of reporting a violation before
    // its silence anywhere below means anything.
    const ort = Bun.resolveSync('onnxruntime-node', PACKAGE_ROOT);
    const result = await census(
      `  await import(${JSON.stringify(pathToFileURL(ort).href)});`);

    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    expect(governedPackages(result.modules).length).toBeGreaterThan(0);
  }, 180_000);

  test('DISABLED loads the core — the confusable positive that makes the next arm mean something', async () => {
    // §14.2's rollback genuinely puts the model core in this process, by an explicit config act. (The census child
    // cannot reach the network, so no model is downloaded or loaded: the arm proves module residency, not inference.)
    //
    // This arm is what proves the census can SEE the core arrive through the dynamic import.
    // Without it, "the core is absent" on the enabled path would be satisfied just as well by a
    // census that never looked, or by a child that failed before reaching the provider.
    const cacheBefore = modelCache();
    const result = await census(hostBody(false));

    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    // The child really did take the in-process branch, self-reported rather than inferred.
    expect(result.note).toBe('InProcessEmbeddingProvider');
    expect(loadedCore(result.modules)).toBe(true);
    expect(modelCache()).toEqual(cacheBefore);
  }, 180_000);

  test('DD-09 — ENABLED but uncomposable loads NO core and NO governed package', async () => {
    // **The arm this file exists for.**
    //
    // Under the isolated harness the model closure is absent, so composition refuses
    // `model_artifacts_absent` and the factory returns the degraded provider. The host must end
    // the run with no core and no ORT in its registry.
    //
    // An automatic fallback — the disposition Rev 48 rejected — would construct
    // `InProcessEmbeddingProvider` here instead, and this arm would fail with the core present,
    // exactly as the disabled arm above passes with it present.
    const result = await census(ENABLED_REFUSED);

    expect({ ok: result.ok, error: result.error }).toEqual({ ok: true, error: undefined });
    // Self-reported branch, so a future change that silently altered the selection would show
    // up as a wrong note rather than as an absence that looks like success.
    expect(result.note).toBe('UnavailableEmbeddingProvider');

    expect(loadedCore(result.modules)).toBe(false);
    expect(governedPackages(result.modules)).toEqual([]);

    // NON-VACUITY: the child genuinely loaded the host module and ran. A census of a process
    // that crashed early would satisfy both absences above.
    expect(result.modules).toContain('src/write/embedding.ts');
    expect(result.modules.length).toBeGreaterThan(5);
  }, 180_000);

  test('the two host paths differ in exactly the way DD-09 names', async () => {
    // The discrimination stated as one comparison rather than inferred across two tests: same
    // child, same call, same instrument — only the config differs, and only one of them ends
    // with the model core in the process.
    const cacheBefore = modelCache();
    const [disabled, enabled] = await Promise.all([census(hostBody(false)), census(ENABLED_REFUSED)]);

    expect({ ok: disabled.ok, error: disabled.error }).toEqual({ ok: true, error: undefined });
    expect({ ok: enabled.ok, error: enabled.error }).toEqual({ ok: true, error: undefined });
    expect({ disabled: loadedCore(disabled.modules), enabled: loadedCore(enabled.modules) })
      .toEqual({ disabled: true, enabled: false });
    expect(modelCache()).toEqual(cacheBefore);
  }, 240_000);
});
