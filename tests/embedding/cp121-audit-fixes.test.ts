import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
test('CP121 F6: stock (admitted)/unadmitted tables and capable/unknown texts discriminate missing-gate and false-capability mutants', async () => {
  for (const [admission, mutation] of [['stock', 'control'], ['unadmitted', 'control'], ['unadmitted', 'missing-gate'], ['unadmitted', 'missing-unreadable-gate'], ['unadmitted', 'unknown-capable']]) {
    const c = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-selection-admission-actor.ts'), admission!, mutation!],
      { env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    if (mutation === 'control') expect(code, err).toBe(0);
    else { expect(code, out).not.toBe(0); expect(err).toContain(mutation!.startsWith('missing-') ? 'unadmitted_tier_not_selected' : 'unadmitted_text_matches_knowledge');
      expect(err).not.toMatch(/unique F6|SyntaxError|ResolveMessage|BuildMessage/); }
  }
}, 10000);
test.skipIf(process.platform !== 'linux')('CP121 I11: SIGTERM-trapping fixture kills/rejects within bound; soft-kill mutant fails', async () => {
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', join(import.meta.dir, '../fixtures/cp121-composed-actor.ts'), 'native-timeout', 'soft-kill'],
    { env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
  expect(code, out).not.toBe(0); expect(err).toContain('hard_kill_rejects_within_bound');
  expect(err).not.toMatch(/fixture source anchor|SyntaxError|ResolveMessage|BuildMessage/);
}, 20000);
for (const [mutation, kind, which] of [
  ['gpu_generation_deadline', 'custody', 'slow-death'], ['gpu_repair_deadline', 'custody', 'repair-slow'],
  ['cpu_retire_fence', 'custody', 'cpu-deadline'], ['server_relative_filter', 'custody', 'outer-no-server'],
  ['silent_admission', 'host', 'refused-start'], ['silent_admission', 'host', 'wrong-go-start'],
]) test.skipIf(process.platform !== 'linux')(`CP121 audit seeded old pattern: ${mutation} (${which})`, async () => {
  for (const name of ['control', mutation!]) {
    const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
      join(import.meta.dir, '../fixtures/cp121-a3-mutation-actor.ts'), name!, kind!, which!],
      { env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    if (name === 'control') expect(code, err).toBe(0);
    else { expect(code, out).not.toBe(0); expect(err).toMatch(/AssertionError|ERR_ASSERTION/);
      expect(err).not.toMatch(/unique mutant anchor|every source mutant installed|SyntaxError|ResolveMessage|BuildMessage/); }
  }
}, 20000);
for (const [mode, mutation, reason] of [
  ['native-null', 'old-handshake-settings', 'transient_launch_not_setup_refusal'],
  ['native-early', 'old-handshake-settings', 'transient_launch_not_setup_refusal'],
  ['native-packet', 'old-handshake-settings', 'transient_launch_not_setup_refusal'],
  ['native-xattr-probe', 'xattr-as-errno', 'xattr_setup_class'],
  ['native-xattr-server', 'xattr-as-errno', 'xattr_setup_class'],
  ['system_config', 'deterministic-transient', 'FIXTURE expected record/death within bound'],
]) test.skipIf(process.platform !== 'linux')(`CP121 audit native seeded old pattern: ${mutation} (${mode})`, async () => {
  for (const name of ['control', mutation!]) {
    const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', join(import.meta.dir, '../fixtures/cp121-composed-actor.ts'), mode!, name!],
      { env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    if (name === 'control') expect(code, err).toBe(0);
    else { expect(code, out).not.toBe(0); expect(err).toContain(reason!);
      expect(err).not.toMatch(/fixture source anchor|unique .*anchor|SyntaxError|ResolveMessage|BuildMessage/); }
  }
}, 30000);
