/** Real BrokerClient.runRepair wiring; model-free monitor/election capture only. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
const mutation = process.argv[2] ?? 'control', key = Symbol.for('cp121-request-repair-capture');
const seen: { platform: string; kind: string; budget: number }[] = [];
Reflect.set(globalThis, key, seen);
let changed = false;
plugin({ name: 'cp121-request-repair-unit', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]broker[/\\]monitor\.ts$/ }, () => ({ loader: 'ts', contents: `
    export function createCustodyTreeOps(backend, budget) { return { backend, budget }; }
    export async function monitor(request, deps) {
      const { backend, budget } = deps.tree;
      globalThis[Symbol.for('cp121-request-repair-capture')].push({ platform: backend.platform, kind: backend.kind, budget });
      return { status: 'repair_incomplete' };
    }` }));
  build.onLoad({ filter: /[/\\]embedding[/\\]broker[/\\]election\.ts$/ }, () => ({ loader: 'ts', contents: `
    export const createCustodyElectionLock = backend => ({ backend });
    export const createElectionLiveness = deps => deps;
    export const createSupervisorSpawn = () => async () => { throw new Error('unit must not spawn'); };` }));
  if (mutation === 'minute-repair') build.onLoad({ filter: /[/\\]embedding[/\\]broker[/\\]client\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text(), anchor = 'config.repairDeathVerificationMs ?? CLIENT_REPAIR_DEATH_VERIFICATION_MS,';
    assert.equal(source.split(anchor).length, 2, 'unique request-repair mutant anchor'); changed = true;
    return { contents: source.replace(anchor, "config.repairDeathVerificationMs ?? (custody.platform === 'linux' && custody.kind === 'llama' ? 60_000 : CLIENT_REPAIR_DEATH_VERIFICATION_MS),"), loader: 'ts' };
  });
} });
const { BrokerClient } = await import('../../src/embedding/broker/client.js');
for (const [platform, kind, provider, override] of [
  ['linux', 'llama', 'llamacpp-cuda', undefined], ['linux', 'cpu', 'cpu', undefined],
  ['win32', 'llama', 'llamacpp-cuda', undefined], ['linux', 'llama', 'llamacpp-cuda', 1234],
] as const) {
  // Interpreter/OS factories are outside this caller-bound unit; no lease or process is acquired.
  const client: any = Object.create(BrokerClient.prototype);
  client.config = { runtimeDirectory: '/PUBLIC-UNIT/realm' }; client.deps = { nowMs: Date.now };
  client.prepareInterpreter = async () => ({ ok: true, proof: {} }); client.drainingForMs = () => 0;
  client.loadPlatform = async () => ({ platform, custody: { platform, kind, preflight: () => null }, channel: {} });
  const result = await client.runRepair({ executionProvider: provider, workerEntry: 'PUBLIC-UNIT/worker', cacheRoot: '/PUBLIC-UNIT',
    lockWaitMs: 5000, startWaitMs: 1, failureBound: { threshold: 4, windowMs: 1000, cooldownMs: 1000 },
    ...(override === undefined ? {} : { repairDeathVerificationMs: override }) }, { status: 'endpoint_unreachable' });
  assert.equal(seen.length > 0, true, 'production_request_repair_reached_monitor');
  assert.deepEqual(seen.at(-1), { platform, kind, budget: override ?? 5000 }, 'request_path_deadline');
  assert.deepEqual(result, { status: 'not_repaired', reason: 'repair_incomplete' }, 'unverified_starts_no_successor');
}
if (mutation !== 'control') assert(changed, 'request repair mutant installed');
console.log(JSON.stringify({ fixture: true, mutation, seen, verdict: 'request repair stays bounded' }));
