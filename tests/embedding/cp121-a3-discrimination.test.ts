import { expect, test } from 'bun:test';
import { join } from 'node:path';
const cases = [
  ['host_no_release', 'host', 'control'], ['host_null', 'host', 'null'], ['host_late', 'host', 'late'], ['host_deathproof', 'host', 'terminate'],
  ['host_dead', 'host', 'dead'], ['host_reaped', 'host', 'reaped'], ['host_stopped', 'host', 'stopped'], ['host_ready', 'host', 'ready'],
  ['host_superseded', 'host', 'superseded'], ['host_postpublication', 'host', 'publication-race'], ['host_wronggo', 'host', 'wrong-go'],
  ['host_unknown', 'host', 'unknown'], ['host_cleanstop', 'host', 'clean-stop'], ['host_unwind', 'host', 'unwind'],
  ['publish', 'custody', 'publication-race'], ['prior', 'custody', 'publication-race'], ['death', 'custody', 'delayed'],
  ['worker_replacement', 'custody', 'unknown'], ['retirement_fence', 'custody', 'retire-race'], ['termination_fence', 'custody', 'ack-race'],
  ['retired_first', 'custody', 'retired'], ['confusable', 'custody', 'confusables'], ['repair_null', 'custody', 'repair-null'],
  ['repair_server', 'custody', 'repair'],
  ['host_postpublication', 'host', 'stop-race'], ['publish', 'custody', 'go-race'], ['publish', 'custody', 'commit-race'],
  ['publish', 'custody', 'late'], ['repair_server', 'custody', 'repair-later'],
];
for (const [mutation, kind, which] of cases) test.skipIf(process.platform !== 'linux')(`CP121 A3 seeded mutant: ${mutation} (${which})`, async () => {
  const run = async (name: string) => {
    const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
      join(import.meta.dir, '../fixtures/cp121-a3-mutation-actor.ts'), name!, kind!, which!],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '1' } });
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    return { out, err, code };
  };
  const control = await run('control'); expect(control.code, control.err).toBe(0);
  const seeded = await run(mutation!); expect(seeded.code, seeded.out).not.toBe(0);
  expect(seeded.err).toMatch(/AssertionError|ERR_ASSERTION/);
  expect(seeded.err).not.toMatch(/unique mutant anchor|every source mutant installed|SyntaxError|ResolveMessage|BuildMessage/);
}, 30000);
