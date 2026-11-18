import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import * as w32 from '../../../src/embedding/broker/ffi-win32.js';
import { buildCommandLine, encodeEnvironmentBlock } from '../../../src/embedding/broker/launch.js';

const root = resolve(process.argv[2]!);
assert.match(root.replaceAll('\\', '/'), /^C:\/ai-work\/testing\/_test-runs\/broker-safety-[^/]+$/iu);
if (process.argv[3] === 'child') {
  writeFileSync(join(root, 'ran'), String(process.pid));
  process.exit(0);
}
mkdirSync(root, { recursive: false });
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'ses_e3df79c5dffeva6KvTkHZJWdOT', pid: process.pid, purpose: 'model-free JOB_LIST spike' }));
const job = w32.createUnnamedJob();
assert.notEqual(job.handle, w32.NULL_HANDLE);
assert.equal(w32.setKillOnJobClose(job.handle).ok, true);
assert.equal(w32.readLimitFlags(job.handle).limitFlags, w32.KILL_ON_JOB_CLOSE_FLAG);
let child: w32.SpawnedProcess | undefined;
try {
  const launch = w32.spawnSuspended(buildCommandLine(process.execPath, ['--no-env-file', import.meta.path, root, 'child']), encodeEnvironmentBlock({ SystemRoot: process.env.SystemRoot! }), root, job.handle);
  assert.equal(launch.ok, true, JSON.stringify(launch, (_, v) => typeof v === 'bigint' ? String(v) : v));
  child = launch.spawned!;
  assert.deepEqual(w32.isProcessInJob(child.process, job.handle), { ok: true, inJob: true, error: 0 });
  assert.deepEqual(w32.isProcessInJob(w32.currentProcess(), job.handle), { ok: true, inJob: false, error: 0 });
  assert.equal(existsSync(join(root, 'ran')), false);
  assert.equal(w32.resumeThread(child.thread), 1);
  assert.equal(w32.waitForSingleObject(child.process, 10_000), w32.WAIT_OBJECT_0);
  assert.equal(existsSync(join(root, 'ran')), true);
  // A confusable no-JOB_LIST launch must NOT report membership.
  const control = w32.spawnSuspended(buildCommandLine(process.execPath, ['--no-env-file', '-e', 'process.exit(0)']), null, root);
  assert.equal(control.ok, true);
  try {
    assert.equal(w32.isProcessInJob(control.spawned!.process, job.handle).inJob, false);
  } finally {
    w32.terminateProcess(control.spawned!.process, 1);
    assert.equal(w32.waitForSingleObject(control.spawned!.process, 10_000), w32.WAIT_OBJECT_0);
    w32.closeHandle(control.spawned!.thread);
    w32.closeHandle(control.spawned!.process);
  }
  const result = { bun: Bun.version, jobList: 'PASS', membership: 'PASS', suspended: 'PASS', resumedMarker: 'PASS', noJobControl: 'PASS', root };
  writeFileSync(join(root, 'result.json'), JSON.stringify(result));
  console.log(JSON.stringify(result));
} finally {
  if (child) {
    w32.terminateProcess(child.process, 1);
    w32.closeHandle(child.thread);
    w32.closeHandle(child.process);
  }
  w32.closeHandle(job.handle);
}
