/**
 * CP-062 §12.8 / §10.3 — the opt-in CPU heartbeat probe (AUDIT FINDING MF-11).
 *
 * §10.3 declares EIGHT active test surfaces; seven were implemented and this
 * one was absent. §16.1 criteria 3 and 27 require it independently of the open
 * `EMBEDDING_INIT_UNAVAILABLE_MS` measurement.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHAT THIS ASSERTS, AND WHAT IT MUST NOT
 * ────────────────────────────────────────────────────────────────────────────
 * §12.8 is explicit: this "demonstrates observed scheduling only and cannot
 * prove cancellation/timer guarantees", and §10.3 adds "no cancellation
 * assertion". §16.1 criterion 27: "The CPU heartbeat is opt-in and makes no
 * timer guarantee."
 *
 * So this asserts ONLY that real work ran and that observation was recorded:
 *   - all three phases completed and a genuine 768-dimension vector came back
 *     (non-vacuity — a child that did nothing cannot pass);
 *   - heartbeat samples were collected during the run.
 *
 * It deliberately does NOT bound `observedMaxGapMs`, does NOT assert the
 * interval fired on schedule, and does NOT assert anything was cancelled or
 * interrupted. Those would be exactly the timer guarantee the CP forbids. The
 * observed figures are REPORTED, never gated — and a reviewer should resist the
 * temptation to "strengthen" this test by adding a bound, because a bound is
 * precisely what §12.8 says cannot be proven here.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY OPT-IN IS A MARKER FILE
 * ────────────────────────────────────────────────────────────────────────────
 * §12.8: "not ordinary deterministic CI". An operator env flag cannot express
 * that here — the isolation preload keeps only `SAFE_INHERITED_ENV_KEYS`, which
 * has no passthrough, and every XDG/HOME key is a `PROTECTED_ENV_KEY`. Adding
 * one would mean editing `tests/isolation/harness.ts`, an explicit §10.5
 * non-edit with a hard stop condition.
 *
 * A marker file needs no harness change and no environment channel: create
 * `tests/.opt-in-cpu-heartbeat` to enable the hardware probe. Absent it, the
 * hardware case skips and only the surface-wiring check runs — so this file is
 * never part of ordinary deterministic CI, which is the property §12.8 asks for.
 */

import { describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildCurrentIsolatedChildEnvironment,
  getCurrentIsolationLayout,
} from '../isolation/harness.js';
import { MODEL_ID, RESULT_PREFIX, type ChildResult } from '../fixtures/embedding-native-child.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const FIXTURE_PATH = join(PACKAGE_ROOT, 'tests', 'fixtures', 'embedding-native-child.ts');
const OPT_IN_MARKER = join(PACKAGE_ROOT, 'tests', '.opt-in-cpu-heartbeat');

const REQUIRED_MODEL_FILES = [
  'config.json',
  'tokenizer_config.json',
  'tokenizer.json',
  join('onnx', 'model_quantized.onnx'),
] as const;

/**
 * Cache discovery and staging, duplicated from the privacy proof rather than
 * shared. These two integration files must each run standalone under a focused
 * selector, and refactoring a passing privacy oracle to extract ~20 lines of
 * test infrastructure is a worse trade than the duplication.
 */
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
const OPTED_IN = existsSync(OPT_IN_MARKER);
const HARDWARE_PROBE_ENABLED = OPTED_IN && SOURCE_MODEL_CACHE !== null;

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

describe('CP-062 §12.8 — opt-in CPU heartbeat (MF-11)', () => {
  // Always runs. This is the half of MF-11 that is about the SURFACE existing
  // and being wired — §10.3's eighth entry — rather than about hardware.
  test('the heartbeat surface exists and its child mode is wired', () => {
    const fixture = readFileSync(FIXTURE_PATH, 'utf8');
    const code = fixture
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/(^|[^:])\/\/.*$/gmu, '$1');

    // AUDIT FINDING R-06. The two predicates here were
    //     code.includes("'heartbeat'")  and  /runHeartbeat\s*\(/
    // which are satisfied by the `ChildMode` string union and the
    // `runHeartbeat` function DECLARATION respectively. Deleting the actual
    // dispatch line left both true, so the test could not fail for the property
    // it names. Requiring the CONJUNCTION in one expression is what only the
    // real dispatch branch satisfies.
    const DISPATCH = /mode\s*===\s*'heartbeat'\s*\)\s*result\s*=\s*await\s+runHeartbeat\s*\(/u;

    // Calibrate before trusting it: a source carrying the union AND the
    // declaration but NO dispatch — precisely what the old predicates accepted
    // — must fail, while the real branch passes. Same path, opposite results.
    expect(DISPATCH.test(
      "type ChildMode = 'heartbeat'; async function runHeartbeat(): Promise<void> {}",
    )).toBe(false);
    expect(DISPATCH.test(
      "else if (mode === 'heartbeat') result = await runHeartbeat();",
    )).toBe(true);

    expect(DISPATCH.test(code)).toBe(true);

    // And it makes no cancellation/timer claim anywhere in its own source.
    expect(/cancel(l)?ed/iu.test(code.slice(code.indexOf('runHeartbeat')))).toBe(false);
  });

  test('this file asserts no timer or cancellation guarantee (§16.1 crit. 27)', () => {
    // Self-check: the CP forbids this surface from asserting a timing bound, so
    // the file is asserted not to contain one. Comments are stripped first, so
    // the prose above describing the prohibition cannot satisfy it — only real
    // code counts. (This is the mention-vs-use lesson applied to itself.)
    const self = readFileSync(join(PACKAGE_ROOT, 'tests/integration/embedding-cpu-heartbeat.test.ts'), 'utf8');
    const code = self
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/(^|[^:])\/\/.*$/gmu, '$1');

    // No assertion may bound the observed gap.
    expect(/observedMaxGapMs\s*\)\s*\.\s*toBeLessThan/u.test(code)).toBe(false);
    expect(/observedMaxGapMs\s*\)\s*\.\s*toBeGreaterThan/u.test(code)).toBe(false);
    expect(/observedGapsOverFourPeriods\s*\)\s*\.\s*toBeGreaterThan/u.test(code)).toBe(false);
  });

  test.skipIf(!HARDWARE_PROBE_ENABLED)(
    'records event-loop heartbeat gaps around real CPU construction, warmup and inference',
    async () => {
      stageModelCache();

      const environment = buildCurrentIsolatedChildEnvironment({
        SAMS_CHILD_MODE: 'heartbeat',
      });
      const child = Bun.spawn([process.execPath, FIXTURE_PATH], {
        cwd: PACKAGE_ROOT,
        env: environment as Record<string, string>,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = await new Response(child.stdout).text();
      await child.exited;

      let result: ChildResult | null = null;
      for (const line of stdout.split(/\r?\n/u)) {
        if (line.startsWith(RESULT_PREFIX)) {
          result = JSON.parse(line.slice(RESULT_PREFIX.length)) as ChildResult;
        }
      }

      expect(result).not.toBeNull();
      expect(result!.mode).toBe('heartbeat');

      // Non-vacuity: real construction, warmup and inference actually ran, and
      // produced a genuine vector. Without this, "samples were collected" would
      // be satisfied by a child that never touched the model.
      expect(result!.phasesCompleted).toEqual(['construction', 'warmup', 'inference']);
      expect(result!.dimensions).toBe(768);

      // Observation occurred. Note what is asserted: that samples EXIST, not
      // what their values are.
      expect(typeof result!.sampleCount).toBe('number');
      expect(result!.sampleCount as number).toBeGreaterThan(0);

      // The observed figures are recorded for a human reader and deliberately
      // NOT gated. §12.8 permits observation only; a bound here would be the
      // timer guarantee the CP forbids.
      expect(typeof result!.observedMaxGapMs).toBe('number');
      expect(typeof result!.observedGapsOverFourPeriods).toBe('number');
    },
    300_000,
  );
});
