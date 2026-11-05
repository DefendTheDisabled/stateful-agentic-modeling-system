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
// Exact line from Artifacts_Agents/evidence/embedding-bakeoff/gate1/raw/embed-Q8.json:539 (log_head).
// The logger's timestamp, level and component precede the message body in the pinned build.
const captured = '0.00.310.611 I cmn  common_param:   - CUDA0   : NVIDIA GeForce RTX 5060 Ti (16310 MiB, 15172 MiB free)';
const line = (free: string) => captured.replace('15172 MiB free', `${free} MiB free`) + '\r\n';

test('captured startup line: enough and exact model-only need pass, including split stderr chunks', () => {
  for (const free of [15172, 8812]) {
    const out = startup(), bytes = Buffer.from(line(String(free)));
    for (let i = 0; i < bytes.length; i += 7) out.feed(bytes.subarray(i, i + 7));
    out.ready();
    expect(out.totalMiB).toBe(16310);
    expect(out.freeMiB).toBe(free);
    expect(out.freeMemoryCheck).toBe('passed');
  }
});

test('captured startup line: below the binding need is a GPU OOM incident, never setup/capacity refusal', () => {
  for (const [u, free] of [[1, 8811], [2, 9387]]) {
    const bytes = Buffer.from(line(String(free)));
    for (const chunkSize of [bytes.length, 7]) {
      const out = startup(u);
      let failure: unknown;
      try { for (let i = 0; i < bytes.length; i += chunkSize) out.feed(bytes.subarray(i, i + chunkSize)); }
      catch (error) { failure = error; }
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
  }
});

test('control: bare message and --list-devices forms still parse without logger prefixes', () => {
  for (const text of [line('15172').slice(line('15172').indexOf('common_param:')),
    '  - CUDA0: NVIDIA GeForce RTX 5060 Ti (16310 MiB, 15172 MiB free)\n']) {
    const out = startup(); out.feed(Buffer.from(text)); out.ready();
    expect(out.freeMiB).toBe(15172);
    expect(out.freeMemoryCheck).toBe('passed');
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

test('control: a captured-looking line without free memory is not a device-memory sample', () => {
  const out = startup();
  out.feed(Buffer.from(line('1').replace('1 MiB free', '1 MiB')));
  out.ready();
  expect(out.totalMiB).toBeNull();
  expect(out.freeMiB).toBeNull();
  expect(out.freeMemoryCheck).toBe('skipped');
});

test('control: total-capacity admission remains independent of free memory and includes nomic plus margin', () => {
  expect(boundary.cuda0TotalMiB('  - CUDA0: NVIDIA test (16310 MiB, 1 MiB free)')).toBe(16310);
  expect(boundary.requiredLlamaTotalMiB(1, 'win32')).toBe(8812 + 1840 + 1024);
  expect(boundary.requiredLlamaTotalMiB(1, 'linux')).toBe(8812 + 1024);
});
