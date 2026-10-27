import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { runCp060TimedProcess } from '../../src/migration/agent-identity.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const ok = (): SpawnSyncReturns<string> => ({ pid: 1, output: [null, 'answer', ''], stdout: 'answer', stderr: '', status: 0, signal: null });
const failure = (code = 'ETIMEDOUT'): SpawnSyncReturns<string> => ({
  ...ok(), status: null, error: Object.assign(new Error(code), { code }),
});
const options = { encoding: 'utf8' as const, timeout: 1_000, shell: false, windowsHide: true, maxBuffer: 1024 * 1024 };

describe('CP-stm-110 bounded synchronous Git retry', () => {
  let warning: { mockRestore(): void };
  beforeEach(() => { warning = spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warning.mockRestore(); });

  test('early timeout retries once with remaining budget, exact options and per-attempt pins; recovery is visible', () => {
    let clock = 0;
    const timeouts: number[] = [];
    const phases: string[] = [];
    const result = runCp060TimedProcess('exact-git', ['-C', 'source', 'rev-parse', 'HEAD'], options,
      phase => { phases.push(phase); if (phases.length === 3) clock += 10; }, {
        now: () => clock, platform: 'win32',
        spawn: (exe, args, supplied) => {
          expect(exe).toBe('exact-git');
          expect(args).toEqual(['-C', 'source', 'rev-parse', 'HEAD']);
          expect({ ...supplied, timeout: 1_000 }).toEqual(options);
          timeouts.push(supplied.timeout!);
          clock += 5;
          return timeouts.length === 1 ? { ...failure(), stdout: 'discard me' } : ok();
        },
      });
    expect(result.stdout).toBe('answer');
    expect(timeouts).toEqual([1_000, 985]);
    expect(phases).toEqual(['before', 'after', 'before', 'after']);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith('[CP-stm-110] Premature Git timeout; retrying once within the original command budget.');
  });

  test.each([
    ['exactly half', failure(), 500, 'win32'],
    ['late timeout', failure(), 1_000, 'win32'],
    ['start error', failure('ENOENT'), 1, 'win32'],
    ['buffer error', failure('ENOBUFS'), 1, 'win32'],
    ['nonzero exit', { ...ok(), status: 1 }, 1, 'win32'],
    ['bare signal', { ...ok(), status: null, signal: 'SIGTERM' }, 1, 'win32'],
    ['non-Windows', failure(), 1, 'linux'],
    ['successful timer result after overhead', ok(), 1_100, 'win32'],
  ] as const)('%s makes only one attempt', (_name, result, elapsed, platform) => {
    let clock = 0;
    let calls = 0;
    const observed = runCp060TimedProcess('git', [], options, () => {}, {
      now: () => clock, platform,
      spawn: () => { calls++; clock += elapsed; return result; },
    });
    expect(calls).toBe(1);
    expect(observed).toBe(result);
    expect(warning).toHaveBeenCalledTimes(0);
  });

  test('a second early timeout is returned, not retried or changed into success', () => {
    let clock = 0;
    let calls = 0;
    const result = runCp060TimedProcess('git', [], options, () => {}, {
      now: () => clock, platform: 'win32',
      spawn: () => { calls++; clock += 1; return failure(); },
    });
    expect(calls).toBe(2);
    expect((result.error as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
    expect(warning).toHaveBeenCalledTimes(1);
  });

  test.each(['after', 'before-retry'] as const)('digest failure at %s refuses without another child', point => {
    let before = 0;
    let calls = 0;
    expect(() => runCp060TimedProcess('git', [], options, phase => {
      if (phase === 'before') before++;
      if ((point === 'after' && phase === 'after') || before === 2) throw new Error('digest changed');
    }, { now: () => 0, platform: 'win32', spawn: () => { calls++; return failure(); } })).toThrow('digest changed');
    expect(calls).toBe(1);
    expect(warning).toHaveBeenCalledTimes(0);
  });

  test('time consumed after classification cannot start an out-of-budget retry', () => {
    let clock = 0;
    let before = 0;
    let calls = 0;
    expect(() => runCp060TimedProcess('git', [], options, phase => {
      if (phase === 'before' && ++before === 2) clock = 1_000;
    }, { now: () => clock, platform: 'win32', spawn: () => { calls++; return failure(); } })).toThrow('bounded timeout');
    expect(calls).toBe(1);
    expect(warning).toHaveBeenCalledTimes(0);
  });

  test('real clock: quick child succeeds; a genuine expiry is one attempt, one wait, and an exited child', () => {
    const env = buildCurrentIsolatedChildEnvironment({});
    // First refresh the synchronous runtime clock; stale-clock recovery is the separate gap probe.
    spawnSync(process.execPath, ['--no-env-file', '-e', ''], { env, timeout: 2_000 });
    const quick = runCp060TimedProcess(process.execPath, ['--no-env-file', '-e', 'process.stdout.write("READY")'],
      { ...options, timeout: 2_000, env }, () => {});
    expect(quick.status).toBe(0);
    expect(quick.stdout).toBe('READY');
    let attempts = 0;
    const start = performance.now();
    const expired = runCp060TimedProcess(process.execPath,
      ['--no-env-file', '-e', 'process.stdout.write("READY"); Bun.sleepSync(10000)'],
      { ...options, timeout: 2_000, env }, () => {}, {
        spawn: (exe, args, opts) => { attempts++; return spawnSync(exe, args, opts); },
      });
    const elapsed = performance.now() - start;
    expect(expired.stdout).toBe('READY');
    expect((expired.error as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
    expect(attempts).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(1_000);
    expect(elapsed).toBeLessThan(3_500); // 1.5 s scheduling allowance cannot hide another full 2 s wait.
    expect(() => process.kill(expired.pid, 0)).toThrow();
    expect(warning).toHaveBeenCalledTimes(0);
  }, 10_000);
});
