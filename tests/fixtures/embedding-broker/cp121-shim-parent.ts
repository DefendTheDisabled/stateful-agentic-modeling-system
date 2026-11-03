/** Model-free stand-in worker. Product shim/launch/filter, no test exec bypass. */
import { writeSync } from 'node:fs';
import { prepareLinuxWorker } from '../../../src/embedding/broker/linux-bootstrap.js';
import { LINUX_LLAMA_GUARD_POLICY, readLinuxIdentity, readLinuxScope } from '../../../src/embedding/broker/linux-ownership.js';
import { buildLlamaShimLaunchSpec, executingInterpreterProof } from '../../../src/embedding/broker/launch.js';

const proof = executingInterpreterProof(import.meta.path, 'cp121-test');
const prepared = process.argv[3] === 'no-freeze' ? null : prepareLinuxWorker(LINUX_LLAMA_GUARD_POLICY);
if (prepared && !prepared.ok) throw new Error('fixture_worker_guard_failed');
const worker = readLinuxIdentity(process.pid, readLinuxScope())!;
const spec = buildLlamaShimLaunchSpec({ workingDirectory: process.argv[2]!, cacheRoot: process.argv[2]!, interpreterProof: proof, worker });
if (!spec.ok) throw new Error(spec.reason);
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
for await (const bytes of Bun.stdin.stream()) child.stdin.write(bytes);
await child.stdin.end();
const code = await child.exited; await Promise.all([output, errors]);
prepared?.ok && prepared.parent.close();
process.exit(code);
