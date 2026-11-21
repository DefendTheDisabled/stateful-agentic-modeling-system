/**
 * CP-063 Stage B — B5 capacity: the per-item cost measurement, CPU/q8, no GPU.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B B5).
 * Frozen by: §5.2 (*"capacity numbers are Stage-B outputs"*), §4.7 (the affine batch timeout
 * and the client budget ceiling), §7.2b (`tests/integration/embedding-broker-*`).
 *
 * ## What this file is, and what it deliberately is not
 *
 * It is a **measurement**, not a gate. B5 owes §5.2 a table of real per-item cost so
 * `batchTimeoutMs` stops being an unmeasured reproduction of the incumbent's affine formula.
 * B4's deviation 8 recorded the discrepancy that makes it necessary: the formula grows about
 * **31 ms/item** while the measured cost on real ~1,600-character text was about **200
 * ms/item**, so an N=40 background batch exhausted its 3,500 ms and returned all-null
 * `timeout` (evidence §B4 deviation 2, carried into the B4-follow-on as deviation 8).
 *
 * It is not a gate, so it carries no verdict, no threshold, and no PASS/FAIL on the numbers
 * themselves. The lesson recorded in `state-model:800` applies directly: an instrument built
 * to arbitrate rather than to measure becomes the defect generator. What this asserts is only
 * that **the measurement measured what it claims to** — real vectors from a real model, and a
 * cost that varies with the input in the direction it must.
 *
 * ## Gated by a marker FILE, not an environment variable, and announced rather than skipped
 *
 * The heavy arm loads a 137 MB model and runs about 2,000 real inferences. That is minutes,
 * against a 30-second suite timeout, so it must not run in an ordinary suite pass.
 *
 * **The gate is a file because the runner deliberately strips the environment.** The first
 * attempt used `SAMS_B5_MEASURE=1`; `tests/isolation/supervisor.ts` builds the child's
 * environment from `SAFE_INHERITED_ENV_KEYS` and passes nothing else through, so the variable
 * never arrived and the arm skipped while reporting `(unset)` — the isolation harness working
 * exactly as designed. Adding a key to that allowlist would modify `tests/isolation/harness.ts`,
 * which §7.2b does **not** authorize; the marker file needs no new surface.
 *
 * The marker also carries the run id, and the arm **deletes it on completion**, so a forgotten
 * marker cannot silently add minutes to someone else's suite run. The announcement arm always
 * runs and states the gate's actual state — the discipline `embedding-broker-parity` and
 * `-end-to-end` already apply: an unrun case must never be a silent skip.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  MODEL_CACHE_AVAILABLE,
  startWorker,
  type WorkerHandle,
} from '../fixtures/embedding-broker/worker-fixture.js';
import { privateParentPath } from '../fixtures/external-material.js';

const RAW_ROOT = privateParentPath('Artifacts_Agents', 'evidence', 'cp063', 'stage-b', 'raw', 'b5');

/** Present ⇒ run the measurement. Its contents are the run id. Removed on completion. */
const MARKER = join(RAW_ROOT, 'MEASURE-NOW');

const MEASURE = existsSync(MARKER);
const RUNNABLE = MODEL_CACHE_AVAILABLE && MEASURE;
const RUN_ID = MEASURE
  ? (readFileSync(MARKER, 'utf8').trim() || `b5-${Date.now()}`)
  : `b5-${Date.now()}`;
// Said at load, so a run that selects only a gated case (-t) still prints why it skipped.
if (!RUNNABLE) {
  process.stderr.write(
    `[cp063-b5] measurement NOT run: modelCache=${MODEL_CACHE_AVAILABLE} `
    + `marker=${MEASURE ? 'present' : 'absent'} at ${MARKER}\n`);
}

/** §4.5's per-item ceiling. 2,048 is the client's truncation bound, so it is the top cell. */
const TEXT_LENGTHS = [64, 512, 1_024, 2_048] as const;
/** 32 is `QUEUE_CHUNK_ITEMS` — the unit the supervisor actually dispatches. 128 is §4.5's cap. */
const BATCH_SIZES = [1, 8, 32, 128] as const;
const REPEATS = 3;

/**
 * Deterministic, content-free filler of an exact character length.
 *
 * Distinct per (cell, repeat, index) so nothing downstream can serve a cached vector and make
 * a second repeat look free — the failure that would silently halve every median. ASCII only:
 * a multi-byte character would make the JSON byte length disagree with the character count
 * the §4.5 bound is stated in.
 */
function filler(chars: number, seed: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  let out = `${seed} `;
  let x = 0;
  for (const c of seed) x = (x * 31 + c.charCodeAt(0)) % 1_000_003;
  while (out.length < chars) {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    const wordLength = 3 + (x % 8);
    let word = '';
    for (let i = 0; i < wordLength; i += 1) {
      x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
      word += alphabet[x % 26];
    }
    out += `${word} `;
  }
  return out.slice(0, chars);
}

interface Cell {
  readonly chars: number;
  readonly items: number;
  /** Wall-clock milliseconds for the whole wire request, one entry per repeat. */
  readonly requestMs: number[];
  /** `requestMs / items`, one entry per repeat. */
  readonly perItemMs: number[];
  medianRequestMs: number;
  medianPerItemMs: number;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

describe('CP-063 B5 — per-item cost, CPU/q8', () => {
  test('ANNOUNCES why the measurement did not run — never a silent skip', () => {
    expect(RUNNABLE).toBe(MODEL_CACHE_AVAILABLE && MEASURE);
  });

  test.skipIf(!RUNNABLE)(
    'measures request cost across 4 text lengths x 4 batch sizes x 3 repeats',
    async () => {
      const worker: WorkerHandle = await startWorker({ timeoutMs: 300_000, requestTimeoutMs: 300_000 });
      const cells = new Map<string, Cell>();
      for (const chars of TEXT_LENGTHS) {
        for (const items of BATCH_SIZES) {
          cells.set(`${chars}x${items}`, {
            chars, items, requestMs: [], perItemMs: [], medianRequestMs: 0, medianPerItemMs: 0,
          });
        }
      }

      let vectorsSeen = 0;
      const startedAt = new Date().toISOString();
      try {
        // **Repeat-major**, deliberately. Cell-major would concentrate any warm-up or thermal
        // drift inside one cell and read it as a size effect; spreading each repeat across the
        // whole grid puts drift into the spread of a cell rather than into its median.
        for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
          for (const chars of TEXT_LENGTHS) {
            for (const items of BATCH_SIZES) {
              const texts = Array.from({ length: items },
                (_unused, i) => filler(chars, `b5 r${repeat} c${chars} n${items} i${i}`));
              const t0 = Bun.nanoseconds();
              const outcome = await worker.embed('document_batch', texts, { remainingBudgetMs: 60_000 });
              const ms = (Bun.nanoseconds() - t0) / 1e6;

              // Calibration, not decoration: a refusal returns in microseconds, so a timing
              // taken without this check could report a `queue_full`/`invalid_request` round
              // trip as an inference cost of ~0.2 ms/item and nothing downstream would notice.
              expect(outcome.status).toBe('ok');
              if (outcome.status !== 'ok') throw new Error('unreachable');
              expect(outcome.vectors).toHaveLength(items);
              expect(outcome.vectors[0]).toHaveLength(768);
              vectorsSeen += outcome.vectors.length;

              const cell = cells.get(`${chars}x${items}`)!;
              cell.requestMs.push(ms);
              cell.perItemMs.push(ms / items);
            }
          }
          process.stderr.write(`[cp063-b5] repeat ${repeat}/${REPEATS} complete\n`);
        }
      } finally {
        await worker.close();
      }

      for (const cell of cells.values()) {
        cell.medianRequestMs = median(cell.requestMs);
        cell.medianPerItemMs = median(cell.perItemMs);
      }

      const table = [...cells.values()];
      const at = (chars: number, items: number): Cell => cells.get(`${chars}x${items}`)!;

      // ---- Discrimination: the instrument must respond to the thing it claims to measure ---
      //
      // Two independent directions, because either alone can pass on a broken instrument. If
      // cost did not grow with text length, this would be timing something other than
      // inference (a fixed round trip, a cached vector); if it did not grow with item count,
      // the same. A single confusable negative is not available here — the arm is a
      // measurement — so the discrimination IS the pair of monotonicity requirements.
      expect(at(2_048, 32).medianPerItemMs).toBeGreaterThan(at(64, 32).medianPerItemMs * 2);
      expect(at(2_048, 128).medianRequestMs).toBeGreaterThan(at(2_048, 8).medianRequestMs * 4);

      const artifact = {
        schema: 'cp063.b5.per-item-cost/1',
        runId: RUN_ID,
        startedAt,
        finishedAt: new Date().toISOString(),
        binding: 'cpu/q8',
        readyRuntimeFacts: worker.ready.runtimeFacts,
        repeats: REPEATS,
        vectorsProduced: vectorsSeen,
        cells: table.map((c) => ({
          chars: c.chars,
          items: c.items,
          requestMs: c.requestMs.map((v) => Number(v.toFixed(2))),
          medianRequestMs: Number(c.medianRequestMs.toFixed(2)),
          medianPerItemMs: Number(c.medianPerItemMs.toFixed(3)),
        })),
      };
      const outDir = join(RAW_ROOT, RUN_ID);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'per-item-cost.json'), `${JSON.stringify(artifact, null, 2)}\n`);
      process.stderr.write(`[cp063-b5] wrote ${join(outDir, 'per-item-cost.json')}\n`);

      // Retire the gate. A marker left behind would add minutes to the next ordinary suite
      // run, silently — the artefact is written first, so a failure here costs the gate and
      // never the measurement.
      rmSync(MARKER, { force: true });
    },
    3_600_000,
  );
});
