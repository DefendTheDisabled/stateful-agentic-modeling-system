/**
 * CP-063 Stage B — exceptions shaped like the ones §13.5.1 is about.
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B B4 follow-on: fatal-path error
 * classes).
 * Frozen by: §13.5.1 (no application-level output of raw errors), §4.6, §7.2b
 * (`tests/fixtures/embedding-broker/`).
 *
 * ## Why these live in a module of their own
 *
 * B4 established that the raw-error path *fires*, and explicitly did **not** establish what a
 * foreign dependency exception would carry through it: the truncated-ONNX arm never reached
 * ORT's parser, so the only message ever measured was SAMS's own content-free device
 * assertion. That is the gap. A fixture that threw `new Error('x')` from inside the test file
 * would close nothing — it would be a tame exception that happens to be untagged.
 *
 * So each factory here builds the shape the scanner's `RAW_ERROR_PATTERNS` exist to catch,
 * and each carries a **caller-supplied sentinel** so a hit proves *this* value reached the
 * stream rather than that some constant did:
 *
 * - a filesystem path and a `file:line:col` frame tail (`stack_frame`, `stack_frame_bare`);
 * - a non-`Error` class name, so `String(e)` yields `<Name>: <message>` (`error_class`);
 * - a libuv/Win32 errno token (`errno`);
 * - an ORT-flavoured message (`ort_exception`);
 * - a hex payload, which is what a tokenizer or tensor error quoting its input looks like.
 *
 * **Thrown from here, not constructed here.** The `stack` of an `Error` records where it was
 * *constructed*; a factory called from the test would still name this file. What matters for
 * the property is that the value crossing the boundary is an ordinary foreign object with no
 * relationship to `markFatal`, and that is true of every one of these.
 */

/** A dependency-style error class: `String(e)` yields `OrtRuntimeError: ...`, not `Error: ...`. */
export class ForeignDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrtRuntimeError';
  }
}

/**
 * The full-fat case: every raw-error signature at once, plus the sentinel.
 *
 * Deliberately one object rather than five. The property under test is *"nothing from the
 * exception reaches the stream"*, and the strongest single witness to that is a value whose
 * every field is a leak if any of it is printed.
 */
export function foreignShapedError(sentinel: string): Error {
  const e = new ForeignDependencyError(
    `onnxruntime failed to load tensor ${sentinel} `
    + `from C:\\Users\\example\\.cache\\sams\\models\\nomic\\onnx\\model_quantized.onnx:12:34 `
    + '(ENOENT) payload=0xdeadbeefcafef00d');
  // A stack that names a file, a line and a column — the `stack_frame` signature. Assigned
  // rather than inherited so the arm does not depend on where the runtime happened to build
  // this object, which would make it a property of the test harness instead of the value.
  e.stack = `${e.name}: ${e.message}\n`
    + `    at loadTensor (C:\\deps\\onnxruntime-node\\lib\\backend.js:118:22)\n`
    + `    at async warmup (C:\\deps\\@huggingface\\transformers\\pipeline.js:44:9)`;
  return e;
}

/** A plain `Error` whose message is nothing but the sentinel — the minimal untagged case. */
export function plainSentinelError(sentinel: string): Error {
  return new Error(sentinel);
}

/**
 * A thrown non-`Error`. `markFatal` cannot mark a primitive and `fatalClassOf` must still
 * answer a valid member rather than throwing — a classifier that dies on a thrown string
 * would replace the diagnosis with a crash on the one path that has no other reporter.
 */
export function throwPrimitive(sentinel: string): never {
  throw `${sentinel} thrown as a bare string`;
}

/**
 * An object that carries a *forged* class marker under an ordinary string key.
 *
 * The point is that it must NOT be honoured: the real marker is a module-local `Symbol`, so
 * a value shaped like this classifies `unknown`. Without this arm, "the classifier reads the
 * mark" would be satisfied by a classifier that read any property called `fatalClass`.
 */
export function forgedMarkerError(sentinel: string): Error {
  const e = new Error(sentinel);
  Object.assign(e, { fatalClass: 'device_mismatch', __fatalClass: 'device_mismatch' });
  return e;
}
