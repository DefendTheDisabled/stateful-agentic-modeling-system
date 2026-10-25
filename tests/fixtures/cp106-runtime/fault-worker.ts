/** Real worker.ts, with a process-local construction fault ONLY after the real GO.
 * A disabled GPU factory rejects the WebGPU attempt, not the whole device chain:
 * an old GPU->CPU chain is therefore free to expose its unwanted CPU attempt.
 * Clear <models-root>/../gpu-disabled to restore actual native GPU loading.
 * This is injected adapter absence, NOT disabling the computer's display driver. */
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { FrameReader } from '../../../src/embedding/broker/framing.js';
import { parseWorkerRelease } from '../../../src/embedding/broker/protocol.js';
import { parseWorkerArguments, runWorker } from '../../../src/embedding/broker/worker.js';
import { EXIT_WORKER_FATAL, fatalLine } from '../../../src/embedding/broker/constants.js';
const parsed = parseWorkerArguments(process.argv.slice(2)); assert(parsed.ok);
const root = dirname(parsed.modelsRoot), marker = join(root, 'gpu-disabled');
const owner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8')).owner; assert(owner);
const control = JSON.parse(readFileSync(join(root, 'cp106-fault-control.json'), 'utf8')); assert.equal(control.owner, owner);
const rel = relative(root, control.runRoot); assert(!rel.startsWith('..') && !isAbsolute(rel));
const reader = new FrameReader('request');
const observeGo = (chunk: Uint8Array) => {
  reader.push(chunk); const frame = reader.next(); if (!frame) return;
  assert(parseWorkerRelease(frame.json).ok); process.stdin.off('data', observeGo);
  // Registered BEFORE runWorker's listener. Both dynamic imports share one module
  // promise; this reaction patches only the fixture process before construction.
  void import('../../../src/write/embedding-core.js').then(module => {
    const proto = module.NomicEmbeddingProvider.prototype as any;
    const invoke = proto.invokeObservable;
    const attempts = new WeakMap<object, number>();
    proto.invokeObservable = function(callback: () => unknown) {
      if (this.activeDevice === null) {
        const n = attempts.get(this) ?? 0, chain: string[] = this.getDeviceChain(); attempts.set(this, n + 1);
        const device = chain[n];
        if (device) appendFileSync(join(control.runRoot, 'factory-attempts.jsonl'), JSON.stringify({ pid: process.pid, device,
          blocked: existsSync(marker) && device === 'webgpu' }) + '\n');
        if (existsSync(marker) && device === 'webgpu') {
          process.stderr.write('No available GPU adapters (CP106 injected)\n');
          return Promise.reject(new Error('No available GPU adapters (CP106 injected)'));
        }
      }
      return invoke.call(this, callback);
    };
  });
};
process.stdin.on('data', observeGo);
try { await runWorker({ binding: parsed.binding, modelsRoot: parsed.modelsRoot }); process.exit(0); }
catch (error) { process.stderr.write(fatalLine('worker', error)); process.exit(EXIT_WORKER_FATAL); }
