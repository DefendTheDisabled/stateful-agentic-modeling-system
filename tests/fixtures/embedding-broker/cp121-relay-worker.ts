/** Actual worker relay, source-fixture native callback (no model or admission row). */
import { plugin } from 'bun';
plugin({ name: 'cp121-worker-relay-fixture', setup(build) {
  build.onLoad({ filter: /[/\\]worker-llama\.ts$/ }, async args => ({ loader: 'ts', contents: (await Bun.file(args.path).text())
    .replace('executingInterpreterProof(import.meta.path,', 'executingInterpreterProof(Bun.main,') }));
  build.onLoad({ filter: /[/\\]llama-native\.ts$/ }, async args => ({ loader: 'ts', contents: (await Bun.file(args.path).text())
    .replace('export async function startLlamaNative(', 'async function realStartLlamaNative(') + `
export async function startLlamaNative(options: LlamaNativeOptions): Promise<LlamaNative> {
  const linux = options.linux!;
  const frame: LinuxServerGuardedFrame = { ...linux.scope, schema: LINUX_SERVER_GUARDED_SCHEMA, type: 'server_guarded',
    workerGeneration: linux.workerGeneration, worker: linux.worker, server: { pid: linux.worker.pid + 100000, startTicks: '1' },
    guardPolicy: 'linux-x64-llama-server/1', guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: 2 } };
  const go = await linux.serverGuarded(frame);
  if (!go || !serverGoMatches(go, frame)) throw new Error('fixture_callback_failed');
  return { async embed() { return []; }, async close() {}, counters: () => ({ bytes: 0, lines: 0, totalMiB: null,
    freeMiB: null, freeMemoryCheck: 'passed' }) };
}
` }));
} });
const { runLlamaWorker, parseLlamaWorkerArguments } = await import('../../../src/embedding/broker/worker-llama.js');
const options = parseLlamaWorkerArguments(process.argv.slice(2)); if (!options) throw new Error('fixture_bad_args');
await runLlamaWorker(options);
