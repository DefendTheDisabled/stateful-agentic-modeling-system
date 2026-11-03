/** Model-free stand-in worker. Product shim/launch/filter, no test exec bypass. */
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { prepareLinuxWorker } from '../../../src/embedding/broker/linux-bootstrap.js';
import { LINUX_GUARD_POLICY, LINUX_LLAMA_GUARD_POLICY, readLinuxIdentity, readLinuxScope } from '../../../src/embedding/broker/linux-ownership.js';
import { buildLlamaShimLaunchSpec, executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';

const proof = executingInterpreterProof(import.meta.path, 'cp121-test');
if (process.argv[3]?.startsWith('outer')) (await import('./cp121-outer-filter.js')).installOuterFilter();
const helper = process.argv[3] === 'prefilter-copy' ? Bun.spawn([process.execPath, '--no-env-file',
  join(import.meta.dir, 'cp121-prefilter-copy.ts')], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }) }) : null;
const prepared = process.argv[3] === 'no-freeze' ? null : prepareLinuxWorker(process.argv[3] === 'cpu' ? LINUX_GUARD_POLICY : LINUX_LLAMA_GUARD_POLICY);
if (prepared && !prepared.ok) throw new Error('fixture_worker_guard_failed');
if (process.argv[3] === 'cpu') {
  writeSync(1, JSON.stringify({ workerGuard: prepared?.ok ? prepared.ack : null }) + '\n');
  for await (const _ of Bun.stdin.stream()) { /* model-free hold */ }
  prepared?.ok && prepared.parent.close(); process.exit(0);
}
const worker = readLinuxIdentity(process.pid, readLinuxScope())!;
const spec = buildLlamaShimLaunchSpec({ workingDirectory: process.argv[2]!, cacheRoot: process.argv[2]!, interpreterProof: proof, worker,
  workerGeneration: process.argv[4] ?? 'a'.repeat(32) });
if (!spec.ok) throw new Error(spec.reason);
if (process.argv[3]?.startsWith('shim-mutant-') || process.argv[3] === 'outer-no-server') {
  const index = spec.spec.arguments.findIndex(value => value.endsWith('/llama-shim.ts'));
  if (index < 0) throw new Error('shim_path_not_found');
  (spec.spec.arguments as string[])[index] = join(import.meta.dir, 'cp121-mutant-shim.ts');
  (spec.spec.arguments as string[]).push('--mutation', process.argv[3] === 'outer-no-server' ? 'outer-no-server' : process.argv[3].slice('shim-mutant-'.length));
}
const child = Bun.spawn([spec.spec.interpreter, ...spec.spec.arguments], { cwd: spec.spec.workingDirectory,
  env: spec.spec.environment, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
const reader = child.stdout.getReader(); let prefix = Buffer.alloc(0);
while (!prefix.includes(10)) {
  const part = await reader.read(); if (part.done) throw new Error(`shim_ended_${await child.exited}`);
  prefix = Buffer.concat([prefix, part.value]);
  if (prefix.length > 2048) throw new Error('ack_overflow');
}
const end = prefix.indexOf(10), ack = JSON.parse(prefix.subarray(0, end).toString());
writeSync(1, JSON.stringify({ ack, actualPid: child.pid, workerGuard: prepared?.ok ? prepared.ack : null }) + '\n');
const output = (async () => {
  if (prefix.length > end + 1) writeSync(1, prefix.subarray(end + 1));
  for (;;) { const next = await reader.read(); if (next.done) break; writeSync(1, next.value); }
})();
const errors = (async () => { for await (const bytes of child.stderr) writeSync(2, bytes); })();
const packet: Uint8Array[] = [];
for await (const bytes of Bun.stdin.stream()) { child.stdin.write(bytes); if (helper) packet.push(bytes); }
if (helper) {
  helper.stdin.write(JSON.stringify({ ack, packet: Buffer.concat(packet).toString('base64') })); await helper.stdin.end();
  const out = await new Response(helper.stdout).text();
  if (await helper.exited !== 0) throw new Error('prefilter_helper_failed');
  writeSync(1, JSON.stringify({ helper: JSON.parse(out) }) + '\n');
}
await child.stdin.end();
const code = await child.exited; await Promise.all([output, errors]);
prepared?.ok && prepared.parent.close();
process.exit(code);
