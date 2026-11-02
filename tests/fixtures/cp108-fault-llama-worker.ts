/** CP-stm-108 §8.11 / §8.8: the REAL llama worker (runLlamaWorker and its main), with process-local faults applied
 * only at llama-server's launch, read from the owned arms descriptor at <root>/cp108-arms.json (the worker's cwd is
 * R/run, R = <root>/spaces/<space8>). Records each launched server's pid (content-free) for the harness.
 *   oomMarker      when this file exists, the server launch throws the real LlamaFailure gpu_incident /
 *                  gpu_out_of_memory, as a CUDA allocation failure during model load would (injected, not hardware).
 *   offloadLayers  rewrites --gpu-layers 999 to this count: a real partial offload the worker must refuse.
 *   teeDir         copies the server's stdout/stderr to files (G-PRIV's capture); the worker still drains its own copy.
 *   verbose        appends --verbose (G-PRIV positive control). */
import { appendFileSync, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { LlamaFailure } from '../../src/embedding/broker/llama-native.js';
import { parseLlamaWorkerArguments, runLlamaWorker } from '../../src/embedding/broker/worker-llama.js';
import { EXIT_WORKER_BAD_PROFILE, EXIT_WORKER_FATAL, EXIT_WORKER_PROTOCOL } from '../../src/embedding/broker/constants.js';

interface ArmsDescriptor { readonly owner: string; readonly runRoot: string; readonly oomMarker?: string;
  readonly offloadLayers?: number; readonly teeDir?: string; readonly verbose?: boolean }
const descriptor = JSON.parse(readFileSync(resolve(process.cwd(), '..', '..', '..', 'cp108-arms.json'), 'utf8')) as ArmsDescriptor;
const record = (event: object) => appendFileSync(join(descriptor.runRoot, 'servers.jsonl'), JSON.stringify({ at: Date.now(), worker: process.pid, ...event }) + '\n');

type Spawn = typeof Bun.spawn;
const realSpawn: Spawn = Bun.spawn;
let launches = 0;
(Bun as unknown as { spawn: Spawn }).spawn = ((command: string[], options: Parameters<Spawn>[1]) => {
  const isServer = basename(command[0] ?? '').toLowerCase() === 'llama-server.exe' && command.includes('--model');
  if (!isServer) return realSpawn(command, options);
  if (descriptor.oomMarker && existsSync(descriptor.oomMarker)) {
    record({ kind: 'injected_oom' });
    throw new LlamaFailure('gpu_incident', 'gpu_out_of_memory');
  }
  let args = [...command];
  if (descriptor.offloadLayers !== undefined) {
    const i = args.indexOf('--gpu-layers'); args[i + 1] = String(descriptor.offloadLayers);
  }
  if (descriptor.verbose) args = [...args, '--verbose'];
  const child = realSpawn(args, options);
  const n = ++launches;
  record({ kind: 'server', pid: child.pid, launch: n, offloadLayers: descriptor.offloadLayers ?? null, verbose: !!descriptor.verbose });
  if (!descriptor.teeDir) return child;
  const tee = (stream: ReadableStream<Uint8Array>, name: string) => {
    const [mine, copy] = stream.tee();
    const file = createWriteStream(join(descriptor.teeDir!, `w${process.pid}-l${n}-${name}.bin`));
    void (async () => { for await (const bytes of copy) file.write(bytes); file.end(); })();
    return mine;
  };
  const stdout = tee(child.stdout as ReadableStream<Uint8Array>, 'stdout'), stderr = tee(child.stderr as ReadableStream<Uint8Array>, 'stderr');
  return new Proxy(child, { get(target, property) {
    if (property === 'stdout') return stdout;
    if (property === 'stderr') return stderr;
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}) as Spawn;

// Timeline only: the worker's requests to its server, by path and status (no bodies). The first healthy
// /health is the server's load; the eighth /v1/embeddings before any other is the sentinels' end (READY).
const realFetch = globalThis.fetch;
let healthy = false;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
  const started = Date.now();
  try {
    const res = await realFetch(input, init);
    if (path === '/health') { if (res.status === 200 && !healthy) { healthy = true; record({ kind: 'fetch', path, status: res.status, ms: Date.now() - started }); } }
    else record({ kind: 'fetch', path, status: res.status, ms: Date.now() - started });
    return res;
  } catch (error) {
    if (path !== '/health') record({ kind: 'fetch', path, status: 'error', ms: Date.now() - started });
    throw error;
  }
}) as typeof fetch;

// The real worker main (worker-llama.ts's import.meta.main block), unchanged.
const options = parseLlamaWorkerArguments(process.argv.slice(2));
if (!options) { process.stderr.write('worker: fatal: bad_argument\n'); process.exit(EXIT_WORKER_BAD_PROFILE); }
void runLlamaWorker(options).then(() => process.exit(0)).catch(error => {
  if (error instanceof LlamaFailure) {
    process.stderr.write(error.stderrLine());
    process.exit(EXIT_WORKER_FATAL);
  }
  process.stderr.write('worker: fatal: unknown\n'); process.exit(EXIT_WORKER_PROTOCOL);
});
