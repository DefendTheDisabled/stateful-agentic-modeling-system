import { afterEach, beforeEach, expect, test } from 'bun:test';
import { clearUnavailable, enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { resetSpaceHealthForTests, spaceAvailabilityHooks } from '../../src/embedding/space-health.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0; resetEmbeddingHealthForTests(); resetSpaceHealthForTests();
  __setEmbeddingOplogSeamsForTests({ now: () => 17, fileBytes: () => 0, ensureDir: () => {}, append: (_path, text) => { lines.push(text); } });
});
afterEach(() => { __setEmbeddingOplogSeamsForTests(null); resetEmbeddingHealthForTests(); resetSpaceHealthForTests(); });

test('8B failure and recovery log the space and cause once per accepted transition', () => {
  const hooks = spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId);
  expect(hooks.enterUnavailable('broker_unavailable', 41, 9, { brokerReason: 'unreachable', phase: 'inference' }).transition).toBe('entered');
  for (let i = 0; i < 160; i++) expect(hooks.enterUnavailable('broker_unavailable', 42, 10, { brokerReason: 'timeout' }).transition).toBe('unchanged');
  expect(lines.length).toBe(1); // base: zero, despite an accepted 8B outage
  expect(JSON.parse(lines[0]!)).toEqual({ pid: process.pid, ts: 17, event: 'embedding_unavailable_entered',
    reason: 'broker_unavailable', phase: 'inference', episode: 1, op: 41, gen: 9,
    broker_reason: 'unreachable', space: QWEN3_8B_SPACE.spaceId });
  expect(hooks.clearUnavailable(41, 8)).toBe(false); expect(lines.length).toBe(1);
  expect(hooks.clearUnavailable(41, 9)).toBe(true);
  expect(JSON.parse(lines[1]!)).toEqual({ pid: process.pid, ts: 17, event: 'embedding_unavailable_cleared',
    reason: 'broker_unavailable', phase: null, episode: 1, op: 41, gen: 9,
    broker_reason: 'unreachable', space: QWEN3_8B_SPACE.spaceId });
  expect(hooks.clearUnavailable(41, 9)).toBe(false); expect(lines.length).toBe(2);
  expect(getEmbeddingAvailability()).toEqual({ available: true });
  hooks.enterUnavailable('broker_unavailable', 43, 11, { brokerReason: 'timeout' });
  expect(JSON.parse(lines[2]!).episode).toBe(2);
});

test('nomic transition lines stay byte-identical (no new space or recovery-cause field)', () => {
  enterUnavailable('broker_unavailable', 7, 3, { brokerReason: 'unreachable', phase: 'inference' });
  enterUnavailable('broker_unavailable', 8, 4, { brokerReason: 'timeout' });
  clearUnavailable(7, 3);
  expect(lines).toEqual([
    JSON.stringify({ pid: process.pid, ts: 17, event: 'embedding_unavailable_entered', reason: 'broker_unavailable',
      phase: 'inference', episode: 1, op: 7, gen: 3, broker_reason: 'unreachable' }) + '\n',
    JSON.stringify({ pid: process.pid, ts: 17, event: 'embedding_unavailable_cleared', reason: 'broker_unavailable',
      phase: null, episode: 1, op: 7, gen: 3 }) + '\n',
  ]);
});

test('an unwritable operational log cannot prevent 8B failure or keyed recovery', () => {
  __setEmbeddingOplogSeamsForTests({ ensureDir: () => { throw new Error('disk unavailable'); } });
  const hooks = spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId);
  expect(hooks.enterUnavailable('broker_unavailable', 1, 1).transition).toBe('entered');
  expect(hooks.clearUnavailable(1, 1)).toBe(true);
});
