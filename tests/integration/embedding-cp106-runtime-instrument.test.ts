import { describe, expect, test } from 'bun:test';
import { coldElectionTiming, cosine, distribution, finiteConsistency, scanShape, shapeAdmission, scalarParity, replayGate0b } from '../fixtures/cp106-runtime/metrics.js';
import { buildSupervisorArgv, parseSupervisorArguments } from '../../src/embedding/broker/supervisor.js';
import { SUPERVISOR_IDLE_SHUTDOWN_MIN_MS } from '../../src/embedding/broker/constants.js';

describe('CP106 runtime instrument discrimination (pure; not native GPU evidence)', () => {
  const a = new Float32Array([1, 0]), b = new Float32Array([0, 1]);
  test('ordered finite unit vectors pass; confusable reordering and scale fail', () => {
    expect(shapeAdmission(scanShape([a, b], [a, b], 2)).pass).toBe(true);
    expect(shapeAdmission(scanShape([b, a], [a, b], 2)).pass).toBe(false);
    expect(shapeAdmission(scanShape([new Float32Array([2, 0])], [a], 2)).pass).toBe(false);
    expect(shapeAdmission(scanShape([null], [a], 2)).pass).toBe(false);
  });
  test('finite and mean/min parity bars are independent', () => {
    expect(finiteConsistency({ count: 1, nonfiniteComponents: 0, cosines: [1] }).pass).toBe(true);
    expect(finiteConsistency({ count: 1, nonfiniteComponents: 1, cosines: [1] }).pass).toBe(false);
    expect(scalarParity([1, 0.999]).pass).toBe(false); // minimum passes; mean does not
    expect(scalarParity([1, 1]).pass).toBe(true);
    expect(cosine(a, new Float32Array([2, 0]))).toBe(1); // cosine alone is not norm proof
  });
  test('nearest-rank p95 uses the upper observation with ten actual samples', () => {
    expect(distribution([10, 1, 9, 2, 8, 3, 7, 4, 6, 5])).toEqual({ n: 10, min: 1, p50: 5, p95: 10, max: 10 });
    expect(() => distribution([])).toThrow();
  });
  test('cold clock excludes pre-election work and rejects an already-issued realm', () => {
    expect(coldElectionTiming(100, 350, { supervisorGeneration: 1, issuedAtMs: 150 }).elapsedMs).toBe(200);
    expect(() => coldElectionTiming(100, 350, { supervisorGeneration: 1, issuedAtMs: 99 })).toThrow();
    expect(() => coldElectionTiming(100, 350, { supervisorGeneration: 2, issuedAtMs: 150 })).toThrow();
    expect(() => coldElectionTiming(100, 149, { supervisorGeneration: 1, issuedAtMs: 150 })).toThrow();
  });
  test('frozen-record adapter does not fabricate the truncated CPU tail', () => {
    const fixture = JSON.stringify({ webgpu_fp16: {
      mixed_lengths: { dims: [2, 2], nonfinite_pooled: 2, cos_batch_vs_scalar: [1, 'NaN'] },
      equal_lengths: { dims: [2, 2], nonfinite_pooled: 0, cos_batch_vs_scalar: [1, 1] },
    } }).slice(0, -1) + ',"cpu_fp32":{';
    const replay = replayGate0b(fixture); // synthetic parser control, NOT observed Qwen evidence
    expect(replay.mixed).toMatchObject({ pass: false, reason: 'nonfinite' });
    expect(replay.equal.pass).toBe(true);
  });
  test('real supervisor CLI accepts the fixture floor, not the old 1s value', () => {
    const args = { runtimeDirectory: import.meta.dir, endpoint: 'owned-test', workerEntry: import.meta.path,
      cacheRoot: import.meta.dir, buildIdentity: 'cp106-contract-only', executionProvider: 'webgpu' as const };
    expect(parseSupervisorArguments(buildSupervisorArgv({ ...args, idleShutdownMs: SUPERVISOR_IDLE_SHUTDOWN_MIN_MS })).ok).toBe(true);
    expect(parseSupervisorArguments(buildSupervisorArgv({ ...args, idleShutdownMs: 1_000 })).ok).toBe(false);
  });
});
