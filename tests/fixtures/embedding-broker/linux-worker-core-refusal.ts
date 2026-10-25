/** Test-only worker-only guard refusal: the host stays capable, this child
 * receives a hard core limit of zero BEFORE the actual product worker prelude.
 * No model import can follow the resulting real private refusal frame.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { parseWorkerArguments, runWorker } from '../../../src/embedding/broker/worker.js';
import { fatalLine, EXIT_WORKER_BAD_PROFILE, EXIT_WORKER_CLEAN, EXIT_WORKER_FATAL } from '../../../src/embedding/broker/constants.js';
const libc = dlopen('libc.so.6', { setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
const limits = new BigUint64Array([0n, 0n]);
if (libc.symbols.setrlimit(4, ptr(limits)) !== 0) throw new Error('test could not set child-only hard core limit');
const parsed = parseWorkerArguments(process.argv.slice(2));
if (!parsed.ok) process.exit(EXIT_WORKER_BAD_PROFILE);
try { await runWorker({ binding: parsed.binding, modelsRoot: parsed.modelsRoot }); process.exit(EXIT_WORKER_CLEAN); }
catch (error) { process.stderr.write(fatalLine('worker', error)); process.exit(EXIT_WORKER_FATAL); }
