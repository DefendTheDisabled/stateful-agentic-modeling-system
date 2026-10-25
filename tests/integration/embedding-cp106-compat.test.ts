/** G-MIX: exact base reader/elector source, using the same primitive seams.
 * This is not a live old binary, and never starts a process/model. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { feature } from '../fixtures/cp106-runtime/contracts.js';
import { elect, type ElectionDependencies } from '../../src/embedding/broker/election.js';
import * as failureRecord from '../../src/embedding/broker/failure-record.js';
import { initialDiagnostics, readDiagnostics, writeDiagnostics } from '../../src/embedding/broker/diagnostics.js';

const BASE = 'a8615f925114fb33cd403ab23507310174e9d903';
const packageRoot = join(import.meta.dir, '..', '..');
const { initialGenerations, writeGenerations, writeSupervisorExit } = failureRecord;
const readGpuRecovery = feature<typeof failureRecord.readGpuRecovery>(failureRecord, 'readGpuRecovery');
// An archived whole base has no Git metadata. Its owner-recorded origin points
// at the REAL repository only for this read-only `git show <exactbase>:...`.
const origin = join(packageRoot, '.cp106-baseline-origin.json');
const gitRoot = existsSync(origin) ? JSON.parse(readFileSync(origin, 'utf8')).repository : packageRoot;
async function legacy(name: 'election' | 'diagnostics', dir: string): Promise<Record<string, any>> {
  const source = Bun.spawnSync(['git', 'show', `${BASE}:src/embedding/broker/${name}.ts`], {
    cwd: gitRoot, stdout: 'pipe', stderr: 'pipe', timeout: 5000,
  });
  expect(source.exitCode).toBe(0);
  // Only move module-relative dependency coordinates to their existing home.
  // The tested elector/parser body and its closed vocabularies remain base bytes.
  const text = new TextDecoder().decode(source.stdout).replace(/(['"])\.\/([^'"\r\n]+)\1/g,
    (_all, _quote, path) => JSON.stringify(join(packageRoot, 'src', 'embedding', 'broker', path).replaceAll('\\', '/')));
  const target = join(dir, `base-${name}.ts`); await Bun.write(target, text);
  return import(pathToFileURL(target).href);
}
test('CP106 G-MIX: old elector reads new generations but ignores the new recovery wait (outside guarantee)', async () => {
  const dir = createIsolatedTestDir('cp106-old-elector');
  const now = Date.now(), boot = now - 1_000_000; let spawns = 0;
  const deps: ElectionDependencies = { lock: { tryAcquire: async () => ({ release: async () => {} }) },
    liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'injected dead tree' }) },
    spawn: async () => { spawns++; }, nowMs: () => now, bootEpochMs: () => boot,
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 } };
  const request = { runtimeDirectory: dir, executionProvider: 'webgpu' as const, lockWaitMs: 1 };
  writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 }); writeSupervisorExit(dir, 'gpu_context_lost');
  expect((await elect(request, deps)).status).toBe('gpu_blocked');
  expect(readGpuRecovery(dir).status).toBe('ok'); expect(spawns).toBe(0);
  const old = await legacy('election', dir);
  expect((await old.elect(request, deps)).status).toBe('elected'); expect(spawns).toBe(1);
});
test('CP106 G-MIX: new diagnostics members parse here, old reader rejects; old-vocabulary control parses in both', async () => {
  const dir = createIsolatedTestDir('cp106-old-diagnostics');
  const old = await legacy('diagnostics', dir);
  const record = initialDiagnostics({ runtimeDirectory: dir, runtimeDirectoryBranch: 'xdg_state_home',
    endpoint: 'cp106-test-endpoint', supervisorGeneration: 1, singletonScope: null, nowMs: 1_000_000 });
  writeDiagnostics(dir, record);
  expect(readDiagnostics(dir).status).toBe('ok'); expect(old.readDiagnostics(dir).status).toBe('ok');
  for (const event of ['gpu_service_failed', 'gpu_recovery_wait'] as const) {
    writeDiagnostics(dir, { ...record, events: [{ atMs: 1_000_001, source: 'supervisor', event }] });
    const read = readDiagnostics(dir); expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.events[0]?.event).toBe(event);
    expect(old.readDiagnostics(dir).status).toBe('malformed');
  }
});
