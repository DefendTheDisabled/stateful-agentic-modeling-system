/** ISC 14406 item 2: model-free startup stderr fixtures; no GPU or model files are used. */
import { expect, test } from 'bun:test';
import * as boundary from '../../src/embedding/broker/llama-native.js';
import { GpuStderrClassifier } from '../../src/embedding/broker/gpu-incidents.js';

// Resolve the added parser dynamically so the pre-change run records assertion failures,
// while the existing total-memory admission control still runs on the old code.
const startup = (u = 1) => {
  const Output = (boundary as any).ServerOutput;
  expect(typeof Output).toBe('function');
  return new Output(u);
};
const line = (free: string) => `common_param:   - CUDA0   : NVIDIA GeForce RTX 5060 Ti (16310 MiB, ${free} MiB free)\n`;

test('free-memory fixture: enough and exact model-only need pass, including split stderr chunks', () => {
  for (const free of [15172, 8812]) {
    const out = startup(), bytes = Buffer.from(line(String(free)));
    for (let i = 0; i < bytes.length; i += 7) out.feed(bytes.subarray(i, i + 7));
    out.ready();
    expect(out.freeMiB).toBe(free);
    expect(out.freeMemoryCheck).toBe('passed');
  }
});

test('free-memory fixture: below the binding need is a GPU OOM incident, never setup/capacity refusal', () => {
  for (const [u, free] of [[1, 8811], [2, 9387]]) {
    const out = startup(u);
    let failure: unknown;
    try { out.feed(Buffer.from(line(String(free)))); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(boundary.LlamaFailure);
    const typed = failure as boundary.LlamaFailure;
    expect(typed.kind).toBe('gpu_incident');
    expect(typed.cause).toBe('gpu_out_of_memory');
    expect(typed.capacity).toBeNull();
    // This is the exact closed line consumed by CP-106's worker host, not raw server stderr.
    const classifier = new GpuStderrClassifier();
    classifier.feed(Buffer.from(typed.stderrLine()));
    expect(classifier.llamaFailure()?.kind).toBe('gpu_incident');
    expect(classifier.snapshot().cause).toBe('gpu_out_of_memory');
  }
});

test('free-memory fixture: missing CUDA0 line is a recorded skip, not a refusal', () => {
  const out = startup();
  out.feed(Buffer.from(line('1').replace('CUDA0', 'CUDA1')));
  out.ready();
  expect(out.freeMiB).toBeNull();
  expect(out.freeMemoryCheck).toBe('skipped');
});

test('free-memory fixture: malformed or impossible CUDA0 data is a recorded skip, not a refusal', () => {
  for (const value of ['unknown', '-1', '1.5', '9999999999999999999999', '16311']) {
    const out = startup();
    out.feed(Buffer.from(line(value)));
    out.ready();
    expect(out.freeMiB).toBeNull();
    expect(out.freeMemoryCheck).toBe('skipped');
  }
});

test('control: total-capacity admission remains independent of free memory and includes nomic plus margin', () => {
  expect(boundary.cuda0TotalMiB('  - CUDA0: NVIDIA test (16310 MiB, 1 MiB free)')).toBe(16310);
  expect(boundary.requiredLlamaTotalMiB(1)).toBe(8812 + 1840 + 1024);
});
