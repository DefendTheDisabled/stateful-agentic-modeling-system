/** CP-stm-106 G1 sub-class (f): the G-MIX exact-ca56 source reader survives Bun's early spawnSync timeout. */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { ca56Source, timedGitShow } from '../fixtures/cp106-ca56-source.js';

test('G1 (f) DISCRIMINATING: an exact-ca56 read after a gap longer than its timeout still succeeds', async () => {
  // Any timed spawnSync arms the condition; the gap must exceed the reader's 5,000 ms timeout.
  expect(ca56Source('src/embedding/broker/election.ts')).toContain('export async function elect');
  await Bun.sleep(5_600);
  expect(ca56Source('src/embedding/broker/diagnostics.ts')).toContain('readDiagnostics');
}, 20_000);

const timeoutError = () => Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });

test('G1 (f) retry is bounded: one early ETIMEDOUT is retried once; a second is rethrown', () => {
  let calls = 0;
  const once = ((..._args: unknown[]) => { calls++; if (calls === 1) throw timeoutError(); return 'source'; }) as unknown as typeof execFileSync;
  expect(timedGitShow('x:y', once, () => 0)).toBe('source');
  expect(calls).toBe(2);
  calls = 0;
  const always = ((..._args: unknown[]) => { calls++; throw timeoutError(); }) as unknown as typeof execFileSync;
  expect(() => timedGitShow('x:y', always, () => 0)).toThrow('ETIMEDOUT');
  expect(calls).toBe(2);
});

test('G1 (f) CONFUSABLE NEGATIVES: a real (late) timeout and a non-timeout error are rethrown without retry', () => {
  let calls = 0;
  let clock = 0;
  const late = ((..._args: unknown[]) => { calls++; clock += 5_000; throw timeoutError(); }) as unknown as typeof execFileSync;
  expect(() => timedGitShow('x:y', late, () => clock)).toThrow('ETIMEDOUT');
  expect(calls).toBe(1);
  calls = 0;
  const other = ((..._args: unknown[]) => { calls++; throw Object.assign(new Error('bad object'), { code: 'ENOENT' }); }) as unknown as typeof execFileSync;
  expect(() => timedGitShow('x:y', other, () => 0)).toThrow('bad object');
  expect(calls).toBe(1);
});
