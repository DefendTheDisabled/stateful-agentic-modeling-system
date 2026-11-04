/** Delivery-only worker entry. Runs the unchanged production worker, tees content-free startup outcomes,
 * and forwards every protocol byte unchanged. Not selected by product configuration or production composition. */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FrameReader } from '../../src/embedding/broker/framing.js';
import { LlamaFailure } from '../../src/embedding/broker/llama-native.js';
import { parseLlamaWorkerArguments, runLlamaWorker, type LlamaWorkerOptions } from '../../src/embedding/broker/worker-llama.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';

export const DELIVERY_STARTS_DIRECTORY = 'cp122-delivery-starts';
export async function runDeliveryWorker(options: LlamaWorkerOptions): Promise<void> {
  const profile = buildLlamaComparedCore(options.unitItems, process.platform, options.llamaSelection);
  const directory = options.gpuTimingRoot && join(options.gpuTimingRoot, DELIVERY_STARTS_DIRECTORY);
  const file = directory && join(directory, `${process.pid}-${crypto.randomUUID()}.json`);
  let ready = false;
  const record = (outcome: 'starting' | 'ready' | 'failed', failure?: { kind: string; cause: string }) => {
    if (!directory || !file) return;
    const temporary = `${file}.tmp`;
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(temporary, JSON.stringify({ schema: 'cp122-delivery-start/1', workerPid: process.pid,
        modelManifest: profile.modelArtifactManifest, provider: profile.executionProvider, unitItems: profile.unitItems,
        atMs: Date.now(), outcome, sentinels: ready ? 'passed' : failure?.cause === 'sentinel' ? 'failed' : 'unobserved',
        ...(failure ? { failure } : {}) }) + '\n');
      renameSync(temporary, file);
    } catch { /* telemetry never changes the candidate's vector/refusal path */ }
    finally { try { unlinkSync(temporary); } catch { /* not present */ } }
  };
  record('starting');
  const original = process.stdout.write, frames = new FrameReader('response');
  Object.defineProperty(process.stdout, 'write', { configurable: true, writable: true, value: function(bytes: Uint8Array, ...args: unknown[]) {
    try {
      frames.push(bytes);
      for (const frame of frames.drain()) if (!ready && JSON.parse(frame.json).status === 'ready') { ready = true; record('ready'); }
    } catch { /* parsing a tee must not change the actual protocol */ }
    return Reflect.apply(original, process.stdout, [bytes, ...args]);
  } });
  try { await runLlamaWorker(options); }
  catch (error) {
    record('failed', error instanceof LlamaFailure ? { kind: error.kind, cause: error.cause } : { kind: 'protocol', cause: 'unknown' });
    throw error;
  } finally { Object.defineProperty(process.stdout, 'write', { configurable: true, writable: true, value: original }); }
}
if (import.meta.main) {
  const options = parseLlamaWorkerArguments(process.argv.slice(2));
  if (!options) { process.stderr.write('worker: fatal: bad_argument\n'); process.exit(2); }
  void runDeliveryWorker(options).then(() => process.exit(0)).catch(error => {
    process.stderr.write(error instanceof LlamaFailure ? error.stderrLine() : 'worker: fatal: unknown\n'); process.exit(1);
  });
}
