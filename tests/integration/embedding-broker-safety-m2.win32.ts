import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as w32 from '../../src/embedding/broker/ffi-win32.js';
import { openProcessWithReadableError, type SupervisorSpawnStep } from '../../src/embedding/broker/adapter-win32.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationRoot } from '../isolation/harness.js';

const fixture = join(import.meta.dir, '../fixtures/broker-safety/crash-elector.ts');
async function arm(step: SupervisorSpawnStep, order: 'fixed' | 'old'): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), 'm2-'));
  writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ pid: process.pid, owner: 'broker-safety M2 fixture', order, step }));
  const isolationRoot = getCurrentIsolationRoot();
  const mutationFile = join(isolationRoot, 'mutation.json');
  const mutationId = existsSync(mutationFile) ? String(JSON.parse(readFileSync(mutationFile, 'utf8')).id) : '';
  // A test-process preload alone cannot mutate this separately spawned elector.
  const preload = mutationId.startsWith('m2-') ? ['--preload', join(import.meta.dir, '../fixtures/broker-safety/mutation-preload.ts')] : [];
  const elector = Bun.spawn([process.execPath, '--no-env-file', ...preload, fixture, root, step, order], {
    env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const deadline = setTimeout(() => elector.kill(), 10_000);
  const exit = await elector.exited;
  clearTimeout(deadline);
  const stderr = await new Response(elector.stderr).text();
  if (preload.length > 0) {
    expect(JSON.parse(readFileSync(join(isolationRoot, `preload-${elector.pid}.json`), 'utf8'))).toEqual({ id: mutationId, pid: elector.pid });
    if (mutationId !== 'm2-control') {
      expect(JSON.parse(readFileSync(join(isolationRoot, `mutation-application-${elector.pid}.json`), 'utf8'))).toMatchObject({ id: mutationId, pid: elector.pid });
    }
  }
  expect(exit, stderr).not.toBe(0);
  expect(existsSync(join(root, 'boundary.json')), stderr).toBe(true);
  const boundary = JSON.parse(readFileSync(join(root, 'boundary.json'), 'utf8')) as { pid: number; startToken: string; step: string };
  expect(boundary.step).toBe(step);
  // No process-appearance polling: the synchronous observer identified the exact
  // created process, and we wait only for the elector's exit, then that process.
  const opened = openProcessWithReadableError(boundary.pid, pid => w32.openProcess(pid, true));
  if (opened.handle === w32.NULL_HANDLE) {
    expect(opened.error).toBe(87); // permission/read failure is NOT absence
    if (order === 'fixed' && (step === 'after-transfer' || step === 'after-close')) {
      expect(existsSync(join(root, 'ran'))).toBe(true);
      expect(Number(readFileSync(join(root, 'ran'), 'utf8'))).toBe(boundary.pid);
    }
    return true;
  }
  const identityMatches = w32.processStartTokenFromHandle(opened.handle).token === boundary.startToken;
  try {
    expect(identityMatches).toBe(true);
    const exited = w32.waitForSingleObject(opened.handle, order === 'old' ? 500 : 5_000) === w32.WAIT_OBJECT_0;
    const marked = existsSync(join(root, 'ran'));
    if (marked) expect(Number(readFileSync(join(root, 'ran'), 'utf8'))).toBe(boundary.pid);
    if (order === 'old') expect(marked).toBe(false);
    if (order === 'fixed' && (step === 'after-transfer' || step === 'after-close')) {
      expect(marked).toBe(true); // normal daemon handoff survives the elector
      expect(w32.livenessByHandle(opened.handle).exitCode).toBe(0);
    }
    // A surviving unmarked process fails; even a marked survivor must idle out.
    return exited;
  } finally {
    // The fixture's recorded creation token was checked on this SAME handle.
    if (identityMatches) {
      w32.terminateProcess(opened.handle, 1);
      expect(w32.waitForSingleObject(opened.handle, 5_000)).toBe(w32.WAIT_OBJECT_0);
    }
    w32.closeHandle(opened.handle);
  }
}
for (const step of ['after-create', 'after-readback', 'after-resume', 'after-transfer', 'after-close'] as const) {
  test(`M2 no suspended orphan when elector dies ${step}`, async () => expect(await arm(step, 'fixed')).toBe(true));
}
for (const step of ['after-create', 'after-transfer'] as const) {
  test(`M2 old-order positive control FAILS safety oracle ${step}`, async () => expect(await arm(step, 'old')).toBe(false));
}
