/** Explicit test-root ownership and per-process receipts. No ambient realm discovery. */
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export interface RuntimeJob {
  root: string; owner: string; hold: string; run: string; sourceRoot: string;
  mode: 'gpu' | 'cpu_only'; arm: 'smoke' | 'cold' | 'parity' | 'deaths' | 'no_device' | 'replacement_exhaustion' | 'hang' | 'idle_bulk' | 'idle_retire';
  workerEntry?: string; custodyDeadlineMs?: number; coldSamples?: number; childWatchdogMs?: number;
  controlSourceRoot?: string;
}
export function readJob(path: string): RuntimeJob {
  const job = JSON.parse(readFileSync(path, 'utf8')) as RuntimeJob;
  assert(job && isAbsolute(job.root) && isAbsolute(job.sourceRoot) && /^[a-z0-9_-]+$/.test(job.run));
  assert(/^\d+$/.test(job.hold));
  const marker = JSON.parse(readFileSync(join(job.root, 'owner.json'), 'utf8'));
  assert.equal(marker.owner, job.owner);
  assert(/CP106 runtime/.test(marker.purpose), 'old broker evidence is not a runtime test root');
  assert(['gpu', 'cpu_only'].includes(job.mode));
  assert(['smoke', 'cold', 'parity', 'deaths', 'no_device', 'replacement_exhaustion', 'hang', 'idle_bulk', 'idle_retire'].includes(job.arm), 'explicit known arm required');
  if (job.arm === 'idle_bulk') assert(job.controlSourceRoot && isAbsolute(job.controlSourceRoot), 'explicit migration-17 control source required');
  if (job.childWatchdogMs !== undefined) assert(Number.isInteger(job.childWatchdogMs) && job.childWatchdogMs >= 1_000 && job.childWatchdogMs <= 20 * 60_000);
  if (job.arm === 'no_device' || job.arm === 'replacement_exhaustion') {
    assert.equal(job.workerEntry, join(job.sourceRoot, 'tests/fixtures/cp106-runtime/fault-worker.ts'), 'GPU factory fault requires the explicit real-worker fixture');
  }
  return job;
}
export function within(root: string, path: string): string {
  const r = relative(resolve(root), resolve(path));
  assert(r === '' || (!r.startsWith('..') && !isAbsolute(r)), 'path must remain inside the explicit owner root');
  return path;
}
export function runRoot(job: RuntimeJob) {
  const path = within(job.root, join(job.root, 'runs', job.run)); mkdirSync(path, { recursive: true }); return path;
}
export function receipt(job: RuntimeJob, event: Record<string, unknown>) {
  appendFileSync(join(runRoot(job), 'processes.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
}
export function output(job: RuntimeJob, name: string, value: unknown) {
  assert(/^[a-z0-9_.-]+$/.test(name));
  writeFileSync(join(runRoot(job), name), JSON.stringify(value, null, 2));
}
export function assertPrivateEnvironment(job: RuntimeJob) {
  for (const key of ['XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TEMP', 'TMP']) {
    const value = process.env[key]; assert(value && isAbsolute(value), `${key} must be explicitly private`); within(job.root, value);
  }
  assert(existsSync(join(job.root, 'models', 'nomic-ai', 'nomic-embed-text-v1.5', 'config.json')));
}
export function childEnvironment(job: RuntimeJob): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'SystemRoot', 'windir', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  const dir = runRoot(job);
  for (const [key, part] of Object.entries({ XDG_STATE_HOME: 'state', XDG_CACHE_HOME: 'cache', XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data', TEMP: 'temp', TMP: 'temp' })) {
    env[key] = join(dir, part); mkdirSync(env[key]!, { recursive: true });
  }
  env.BUN_BE_BUN = '1'; env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0';
  return env;
}
export async function until(predicate: () => boolean | Promise<boolean>, ms = 30_000) {
  const deadline = performance.now() + ms;
  while (!await predicate()) { assert(performance.now() < deadline, 'owned runtime observation timed out'); await Bun.sleep(25); }
}
