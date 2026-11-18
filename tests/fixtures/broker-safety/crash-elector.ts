/** Model-free M2 death injection. The parent owns this root before launch. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWindowsCustodyBackend, type SupervisorSpawnStep } from '../../../src/embedding/broker/adapter-win32.js';
import * as w32 from '../../../src/embedding/broker/ffi-win32.js';
import { buildCommandLine, encodeEnvironmentBlock } from '../../../src/embedding/broker/launch.js';

const [root, stopAt, order] = process.argv.slice(2) as [string, SupervisorSpawnStep, string];
const args = ['--no-env-file', join(import.meta.dir, 'idle-supervisor.ts'), root];
function crash(step: SupervisorSpawnStep, pid: number): void {
  if (step !== stopAt) return;
  const token = w32.processStartToken(pid);
  assert.equal(token.ok, true);
  writeFileSync(join(root, 'boundary.json'), JSON.stringify({ step, pid, startToken: token.token, order }));
  process.kill(process.pid, 'SIGKILL');
  throw new Error('self kill returned');
}
if (order === 'old') {
  // Frozen old order at 47085def (also 77d37a1b/ad21a487): an unassigned
  // suspended child, or a suspended child holding its own job handle.
  const job = w32.createUnnamedJob();
  assert.equal(w32.setKillOnJobClose(job.handle).ok, true);
  const spawn = w32.spawnSuspended(buildCommandLine(process.execPath, args), encodeEnvironmentBlock(process.env as Record<string, string>), root);
  assert.equal(spawn.ok, true);
  crash('after-create', spawn.spawned!.pid);
  assert.equal(w32.assignProcessToJob(job.handle, spawn.spawned!.process).ok, true);
  assert.equal(w32.duplicateHandleInto(spawn.spawned!.process, job.handle).ok, true);
  crash('after-transfer', spawn.spawned!.pid);
  throw new Error('old control must stop before resume');
} else {
  const backend = createWindowsCustodyBackend(crash);
  const address = await backend.deriveTreeAddress(root);
  assert.equal(address.ok, true);
  if (!address.ok) throw new Error('address');
  const result = await backend.spawnCustodiedSupervisor({ executablePath: process.execPath, arguments: args, environment: process.env as Record<string, string>, workingDirectory: root }, address.value);
  throw new Error(`boundary not reached: ${JSON.stringify(result)}`);
}
