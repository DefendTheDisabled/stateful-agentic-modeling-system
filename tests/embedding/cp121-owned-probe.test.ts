import { expect, test } from 'bun:test';
import { runOwnedProbe } from '../../src/embedding/broker/owned-probe.js';
import { requiredLlamaTotalMiB } from '../../src/embedding/broker/llama-capacity.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const run = (script: string, options: Partial<Parameters<typeof runOwnedProbe>[2]> = {}) =>
  runOwnedProbe(process.execPath, ['--no-env-file', '-e', script], {
    cwd: createIsolatedTestDir('cp121-probe-'), env: { BUN_BE_BUN: '1' }, timeoutMs: 3000, maxOutputBytes: 1024, ...options,
  });

test('CP121 contract (a): Linux omits only nomic; the Windows formula is unchanged for every shipped shape', () => {
  for (const [u, added] of [[1, 8812], [2, 9388], [4, 10540], [8, 12365]] as const) {
    expect(requiredLlamaTotalMiB(u, 'win32')).toBe(added + 1840 + 1024);
    expect(requiredLlamaTotalMiB(u, 'linux')).toBe(added + 1024);
  }
});
test('owned probe: empty stdin, concurrent stdout/stderr, exact successful exit', async () => {
  const result = await run('if ((await Bun.stdin.text()).length) process.exit(2); console.log("stdout"); console.error("stderr");');
  expect(result).toMatchObject({ exitCode: 0, overflow: false, timedOut: false, aborted: false });
  expect(result.text).toContain('stdout'); expect(result.text).toContain('stderr');
});
test('owned probe: nonzero is reported, rather than assumed success', async () => {
  expect((await run('process.exit(7)')).exitCode).toBe(7);
});
test('owned probe: stdout and stderr cannot synthesize one device line', async () => {
  const result = await run('process.stdout.write("CUDA0: public (16384 MiB, "); process.stderr.write("10000 MiB free)\\n")');
  expect(result.exitCode).toBe(0);
  expect(result.text).toBe('CUDA0: public (16384 MiB, \n10000 MiB free)\n');
  expect(result.text).not.toContain('CUDA0: public (16384 MiB, 10000 MiB free)');
});
test('owned probe: timeout and overflow terminate and reap, with bounded retained output', async () => {
  expect(await run('setInterval(()=>{}, 1000)', { timeoutMs: 50 })).toMatchObject({ timedOut: true });
  const result = await run('while(true) { process.stdout.write("x".repeat(8192)); process.stderr.write("y".repeat(8192)); }');
  expect(result.overflow).toBe(true); expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(1024);
  expect(result.exitCode).not.toBeNull();
});
test('owned probe: shutdown and already-aborted signals never leave a running child', async () => {
  const abort = new AbortController();
  const pending = run('setInterval(()=>{}, 1000)', { signal: abort.signal });
  abort.abort();
  expect(await pending).toMatchObject({ aborted: true });
  expect(await run('process.exit(99)', { signal: abort.signal })).toMatchObject({ aborted: true, exitCode: null });
});
test.skipIf(process.platform !== 'linux')('owned probe: Linux timeout also bounds drains if a model-free helper inherited a pipe', async () => {
  const start = Date.now();
  const script = 'Bun.spawn([process.execPath,"--no-env-file","-e","setTimeout(()=>{},1500)"], {stdin:"ignore",stdout:"inherit",stderr:"inherit"}); console.log("parent ready"); process.exit(0)';
  const result = await run(script, { timeoutMs: 500 });
  const elapsed = Date.now() - start;
  expect(result.text).toContain('parent ready'); expect(result.timedOut).toBe(true);
  expect(elapsed).toBeLessThan(1100);
  // The test-created helper is model-free, holds no text and exits after 1.5 s; let it exit before closeout.
  await Bun.sleep(Math.max(0, 1800 - (Date.now() - start)));
});
