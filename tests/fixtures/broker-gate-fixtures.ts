/**
 * CP-063 Stage A — the gated-start worker fixtures (§4.11.1a, §23.6).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 37/38, Stage-A pass 10 step 2).
 *
 * ## Why these two sources live in ONE module imported by TWO test files
 *
 * §23.6 records what the custody composite does **not** establish: its dummy worker is
 * ungated and spawns its grandchild immediately, so the grandchild landing inside the inner
 * job holds because adoption completes within Bun's ~50 ms child startup — **by timing, not
 * by the gate.** Closing that needs two arms with *different instruments*:
 *
 * - a **runtime** arm (`embedding-broker-custody.test.ts`) that runs {@link GATED_WORKER_SOURCE}
 *   as a real process and observes containment and death;
 * - a **static** arm (`embedding-broker-worker-quiescence.test.ts`) that catches
 *   {@link UNGATED_WORKER_SOURCE} by the ordering predicate rather than by the runtime.
 *
 * **The two must analyse the same bytes that execute, or the static arm proves a property of
 * a string nothing ever ran.** That is why these are exported constants rather than text
 * written inline in each test: a fixture duplicated across two files is a divergence waiting
 * to happen, and it would diverge in the one direction neither test could see — the static
 * arm green on text the runtime arm no longer uses. Both files import from here, and both
 * materialize from here.
 *
 * ## The pair differs in exactly ONE respect
 *
 * Every line is identical except **where `Bun.spawn` sits relative to the gate**. That is the
 * discrimination and nothing else is allowed to vary: if the sources differed in imports,
 * markers, or reader shape, a failing negative could be attributed to any of those instead of
 * to the ordering. Keep it that way when editing.
 *
 * ## The gate shape is `worker.ts`'s, deliberately
 *
 * Production `worker.ts` opens its gate with `const release = await released;`
 * (`worker.ts:473`), and the landed ordering instrument recognises a gate as a variable
 * declaration named `release` whose initializer is an `await`. These fixtures use the
 * identical shape so the **existing** predicate applies unchanged. Inventing a second gate
 * spelling here would create two naming authorities for one property — the defect class pass
 * 9 found in the election-lock seam, where a carried name and a derived name were different
 * strings and the real path never travelled the seam.
 *
 * ## Frame decoding mirrors the encoder rather than re-deciding it
 *
 * The supervisor side writes `encodeRequestFrame(encodeWorkerRelease(generation))` — the same
 * call `worker-host.ts:493` makes. These fixtures read the 4-byte little-endian length prefix
 * using `LENGTH_PREFIX_BYTES` **imported from `framing.ts`**, not a literal `4`, and hand the
 * JSON to `parseWorkerRelease` for the semantic check. So the frame's shape has one authority
 * (the encoder) and its meaning has one authority (`parseWorkerRelease`); the only thing
 * written twice is the prefix width, and that is read from the constant that defines it.
 */

/**
 * Shared prologue — imports, argv, and the append-only marker file.
 *
 * `raw/<name>.jsonl` is append-only and every entry carries `t`, so the *order* of events is
 * recoverable from the file rather than inferred from when the parent happened to look. The
 * parent asserts over these bytes; the child never inspects its own behaviour (convention 2 —
 * CP-062's paired fixture recorded three in-process interceptors producing false negatives,
 * one of which threw on the very payload it existed to detect).
 */
const PROLOGUE = `
import fs from 'node:fs';
import path from 'node:path';

const [,, root, tag, protocolUrl, framingUrl] = process.argv;
const { parseWorkerRelease } = await import(protocolUrl);
const { LENGTH_PREFIX_BYTES } = await import(framingUrl);

const rawPath = (name) => path.join(root, 'raw', name);
const mark = (o) => fs.appendFileSync(
  rawPath('worker-' + tag + '.jsonl'),
  JSON.stringify({ t: Date.now(), ...o }) + '\\n',
);

mark({ event: 'worker_started', pid: process.pid });
`;

/**
 * The reader and the gate.
 *
 * Structured exactly as `worker.ts` structures it: ONE listener, a promise resolved by the
 * first frame that parses as `go`, and a single `const release = await released;`. A frame
 * that is not `go` does not open the gate — the worker is released by `go` and nothing else
 * (`worker.ts:411`).
 */
const GATE = `
let openGate;
const released = new Promise((resolve) => { openGate = resolve; });

let buffered = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= LENGTH_PREFIX_BYTES) {
    const length = buffered.readUInt32LE(0);
    if (buffered.length < LENGTH_PREFIX_BYTES + length) break;
    const json = buffered.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + length).toString('utf8');
    buffered = buffered.subarray(LENGTH_PREFIX_BYTES + length);
    const parsed = parseWorkerRelease(json);
    if (parsed.ok) openGate(parsed.value);
  }
});

const release = await released;
mark({ event: 'released', generation: release.workerGeneration });
`;

/**
 * Grandchild creation — the ONE statement whose position differs between the two fixtures.
 *
 * It exists so descendant containment is *observed* rather than inferred from the direct
 * child, which is the same reason the landed custody composite spawns one.
 */
const SPAWN_GRANDCHILD = `
Bun.spawn(
  [process.execPath, path.join(root, 'grandchild.mjs'), root, rawPath('gc-' + tag + '.json')],
  { stdio: ['ignore', 'ignore', 'ignore'] },
);
mark({ event: 'grandchild_spawned' });
`;

/** Keep the process alive so the parent can observe custody rather than race an exit. */
const IDLE = `
setInterval(() => {}, 1000);
`;

/**
 * **ARM** — the gated worker. Creates no process until `go` has arrived and been validated.
 *
 * This is the shape production `worker.ts` has: between spawn and `go` it creates nothing, so
 * every descendant is inside the inner job from creation — which is what makes
 * `readJobProcessIds → zero` a sound *descendant*-death proof rather than a statement about
 * the direct child only.
 */
export const GATED_WORKER_SOURCE = `${PROLOGUE}${GATE}${SPAWN_GRANDCHILD}${IDLE}`;

/**
 * **CONFUSABLE NEGATIVE** — identical but for the spawn sitting *above* the gate.
 *
 * This is the current custody fixture's shape, and §23.6's point is that the runtime cannot
 * tell the two apart under ordinary timing: adoption normally completes before the child
 * finishes booting, so the grandchild still lands inside the inner job and every containment
 * assertion still passes. The static ordering predicate is what discriminates them — and the
 * custody test additionally drives this source with adoption *deliberately delayed*, which
 * turns the ordinary race into a determined outcome and exhibits the escape the gate exists
 * to prevent.
 */
export const UNGATED_WORKER_SOURCE = `${PROLOGUE}${SPAWN_GRANDCHILD}${GATE}${IDLE}`;

/**
 * The grandchild. Records its pid and idles; its only job is to be observable.
 *
 * Written here rather than in the custody test so both fixtures reference one definition.
 */
export const GRANDCHILD_SOURCE = `
import fs from 'node:fs';
fs.writeFileSync(process.argv[3], JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`;
