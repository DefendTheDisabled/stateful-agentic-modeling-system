/** CP-stm-108: framed llama worker. Process creation is reachable only after the release frame.
 * Own server handles plus the supervisor's inner-job kill/empty proof provide custody (S7).
 */
import { cpus } from 'node:os';
import { isAbsolute } from 'node:path';
import { FrameReader, encodeResponseFrame, writeFrame, type ByteSink } from './framing.js';
import { reserveStdoutForProtocol } from './worker-transport.js';
import { canonicalComparedCore } from './execution-profile.js';
import { buildLlamaComparedCore, isLlamaUnitItems, type LlamaUnitItems } from './llama-profile.js';
import { LlamaFailure, startLlamaNative, type LlamaNative } from './llama-native.js';
import { parseWorkerRelease, parseEmbeddingRequestBytes, recoverRequestId, decodeUtf8Strict,
  encodeFailureHeader, encodeSuccessHeader, encodeVectorPayload, encodeServerGuarded, parseServerGo, serverGoMatches,
  type LinuxServerGoFrame, type LinuxServerGuardedFrame } from './protocol.js';
import { EXIT_WORKER_BAD_PROFILE, EXIT_WORKER_FATAL, EXIT_WORKER_PROTOCOL } from './constants.js';
import { prepareDocumentForSpace, QWEN_TEXT_PREPARATION_ID } from '../text-preparation.js';
import { LLAMA_SELECTION_FLAGS, parseLlamaSelection, type LlamaLaunchSelection } from './llama-selection.js';

export interface LlamaWorkerOptions { readonly modelsRoot: string; readonly unitItems: LlamaUnitItems; readonly receiptPath?: string;
  readonly llamaSelection?: LlamaLaunchSelection; readonly gpuTimingRoot?: string }
export function parseLlamaWorkerArguments(args: readonly string[]): LlamaWorkerOptions | null {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    if (!['--profile', '--models-root', '--unit-items', '--artifacts-receipt', '--gpu-timing-root', ...LLAMA_SELECTION_FLAGS].includes(flag)
      || value === undefined || value.startsWith('--') || values.has(flag)) return null;
    values.set(flag, value);
  }
  const root = values.get('--models-root'), receipt = values.get('--artifacts-receipt');
  const gpuTimingRoot = values.get('--gpu-timing-root');
  const unit = values.has('--unit-items') ? Number(values.get('--unit-items')) : 1;
  const llamaSelection = parseLlamaSelection(values, values.get('--profile')?.split('/')[0] ?? '');
  if (llamaSelection === null) return null;
  if (!['llamacpp-cuda/q8_0', 'llamacpp-vulkan/q8_0'].includes(values.get('--profile') ?? '')
    || values.get('--profile') === 'llamacpp-vulkan/q8_0' && !llamaSelection || !root || !isAbsolute(root) || root.includes('\0')
    || !isLlamaUnitItems(unit) || (receipt !== undefined && (!isAbsolute(receipt) || receipt.includes('\0')))
    || (gpuTimingRoot !== undefined && (!isAbsolute(gpuTimingRoot) || gpuTimingRoot.includes('\0')))) return null;
  try { buildLlamaComparedCore(unit, process.platform, llamaSelection); } catch { return null; }
  return { modelsRoot: root, unitItems: unit, ...(receipt ? { receiptPath: receipt } : {}),
    ...(llamaSelection === undefined ? {} : { llamaSelection }), ...(gpuTimingRoot === undefined ? {} : { gpuTimingRoot }) };
}

export async function runLlamaWorker(options: LlamaWorkerOptions): Promise<void> {
  const reserved = reserveStdoutForProtocol();
  const sink: ByteSink = { write: bytes => reserved.writeProtocol(bytes), once: (event, listener) => process.stdout.once(event, listener) };
  const reader = new FrameReader('request'), pending: Uint8Array[] = [];
  // Linux-only irreversible prelude; never runs in a Windows process or host.
  const linuxBootstrap = process.platform === 'linux' ? await import('./linux-bootstrap.js') : null;
  const linuxPrepared = linuxBootstrap?.prepareLinuxWorker('linux-x64-llama-worker/1') ?? null;
  if (linuxPrepared && !linuxPrepared.ok) {
    if (linuxPrepared.refusal) await writeFrame(sink, encodeResponseFrame(JSON.stringify(linuxPrepared.refusal)));
    throw new Error('linux_worker_sandbox_unavailable');
  }
  const interpreterProof = linuxBootstrap ? (await import('./launch.js')).executingInterpreterProof(import.meta.path, 'cp121-llama-worker') : null;
  const linuxState: { release: import('./linux-bootstrap.js').LinuxWorkerRelease | null } = { release: null };
  const profile = buildLlamaComparedCore(options.unitItems, process.platform, options.llamaSelection), canonical = canonicalComparedCore(profile);
  let released = false, closed = false, pumping = false, generation: string | null = null;
  let failure: unknown = null;
  let native: LlamaNative | null = null;
  let release!: (valid: boolean) => void, finish!: () => void;
  const releaseFrame = new Promise<boolean>(resolve => { release = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let serverPermission: { readonly expected: LinuxServerGuardedFrame; readonly resolve: (go: LinuxServerGoFrame | null) => void } | null = null;
  const end = () => { closed = true; release(false); serverPermission?.resolve(null); serverPermission = null; finish(); };
  const serverGuarded = async (frame: LinuxServerGuardedFrame): Promise<LinuxServerGoFrame | null> => {
    if (closed || !released || frame.workerGeneration !== generation || serverPermission) return null;
    const answer = new Promise<LinuxServerGoFrame | null>(resolve => { serverPermission = { expected: frame, resolve }; });
    try { await writeFrame(sink, encodeResponseFrame(encodeServerGuarded(frame))); return await answer; }
    finally { serverPermission = null; }
  };
  const fail = async (id: string, reason: Parameters<typeof encodeFailureHeader>[2]) => {
    await writeFrame(sink, encodeResponseFrame(encodeFailureHeader(id, generation, reason)));
  };
  const pump = async (): Promise<void> => {
    if (pumping || !native || closed) return;
    pumping = true;
    try {
      while (pending.length && !closed) {
        const bytes = pending.shift()!, parsed = parseEmbeddingRequestBytes(bytes);
        if (!parsed.ok) {
          const id = recoverRequestId(bytes);
          if (id === null) throw new Error('LLAMA_WORKER_PROTOCOL');
          await fail(id, 'invalid_request'); continue;
        }
        const request = parsed.value;
        if (canonicalComparedCore(request.executionProfile) !== canonical) { await fail(request.requestId, 'profile_mismatch'); continue; }
        if (request.texts.length > profile.unitItems) { await fail(request.requestId, 'invalid_request'); continue; }
        // tq1 (2.1): the worker host already cut at 2,048 UTF-16 units; remove lone surrogates, no prefix.
        // The query instruction (qi1) is added once by the native boundary, outside this cut.
        const texts = request.texts.map(text => prepareDocumentForSpace(text, QWEN_TEXT_PREPARATION_ID));
        const result = await native.embed(request.kind, texts, request.remainingBudgetMs);
        if (result === 'input_refused') { await fail(request.requestId, 'input_refused'); continue; }
        await writeFrame(sink, encodeResponseFrame(encodeSuccessHeader(request.requestId, generation, result.length, 1024),
          encodeVectorPayload(result, 1024)));
      }
    } finally { pumping = false; }
  };
  const backgroundPump = () => { void pump().catch(error => {
    // The HTTP/native boundary kills the owned server before a compute failure reaches here.
    process.stderr.write((error instanceof LlamaFailure ? error : new LlamaFailure('gpu_incident')).stderrLine());
    failure = error;
    end();
  }); };
  const data = (bytes: Uint8Array) => {
    if (closed) return;
    try {
      reader.push(bytes);
      for (const frame of reader.drain()) {
        if (!released) {
          const text = decodeUtf8Strict(frame.jsonBytes);
          if (!text.ok) throw new Error('LLAMA_WORKER_PROTOCOL');
          if (linuxBootstrap) {
            linuxState.release = linuxBootstrap.parseLinuxWorkerRelease(text.value);
            if (!linuxState.release || !linuxPrepared?.ok || !linuxBootstrap.acceptLinuxWorkerRelease(linuxState.release, linuxPrepared)) {
              throw new Error('LLAMA_WORKER_PROTOCOL');
            }
            generation = linuxState.release.workerGeneration;
          } else {
            const go = parseWorkerRelease(text.value);
            if (!go.ok) throw new Error('LLAMA_WORKER_PROTOCOL');
            generation = go.value.workerGeneration;
          }
          released = true; release(true);
        } else if (linuxBootstrap) {
          const text = decodeUtf8Strict(frame.jsonBytes), go = text.ok ? parseServerGo(text.value) : null;
          if (go) {
            // Delayed replies for a previous attempt/generation never authorize another child.
            if (serverPermission && serverGoMatches(go, serverPermission.expected)) serverPermission.resolve(go);
          } else pending.push(frame.jsonBytes);
        } else pending.push(frame.jsonBytes);
      }
      backgroundPump();
    } catch { failure = new Error('LLAMA_WORKER_PROTOCOL'); process.stderr.write('worker: fatal: bad_argument\n'); end(); }
  };
  process.stdin.on('data', data); process.stdin.on('end', end); process.stdin.on('close', end);
  try {
    if (linuxPrepared?.ok) await writeFrame(sink, encodeResponseFrame(JSON.stringify(linuxPrepared.ack)));
    // THE RELEASE GATE. startLlamaNative owns the closure's only process-launch function.
    if (!await releaseFrame || closed) { if (failure) throw failure; return; }
    const linuxRelease = linuxState.release;
    if (linuxBootstrap && (!linuxPrepared?.ok || !linuxRelease || !linuxBootstrap.acceptLinuxWorkerRelease(linuxRelease, linuxPrepared))) {
      throw new Error('linux_model_permission_changed');
    }
    native = await startLlamaNative({ modelsRoot: options.modelsRoot, profile, receiptPath: options.receiptPath, scratchRoot: process.cwd(),
      selection: options.llamaSelection,
      gpuTimingRoot: options.gpuTimingRoot,
      ...(linuxRelease && linuxPrepared?.ok && interpreterProof ? { linux: { workerGeneration: linuxRelease.workerGeneration,
        worker: linuxRelease.worker, scope: { bootId: linuxPrepared.ack.bootId, uid: linuxPrepared.ack.uid,
          pidNamespace: linuxPrepared.ack.pidNamespace }, interpreterProof, serverGuarded } } : {}) });
    if (closed) return;
    if (native.counters().freeMemoryCheck === 'skipped') {
      process.stderr.write('worker: llama_free_memory_check=skipped cause=missing_or_unparsable\n');
    }
    await writeFrame(sink, encodeResponseFrame(JSON.stringify({ status: 'ready', executionProfile: profile,
      canonicalProfile: canonical, runtimeFacts: { hostLogicalProcessors: cpus().length,
        nativeInferenceBuild: { resolution: 'manifest_resolved', package: 'llama.cpp', build: profile.engineBuild,
          binarySha256: profile.engineBinarySha256, device: `${profile.backend === 'vulkan' ? 'Vulkan' : 'CUDA'}${options.llamaSelection?.deviceIndex ?? 0}`, fullOffload: true } } })));
    backgroundPump();
    await finished;
    if (failure) throw failure;
  } finally {
    closed = true;
    process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('close', end); process.stdin.pause();
    await native?.close();
    if (linuxPrepared?.ok) linuxPrepared.parent.close();
  }
}

if (import.meta.main) {
  const options = parseLlamaWorkerArguments(process.argv.slice(2));
  if (!options) { process.stderr.write('worker: fatal: bad_argument\n'); process.exit(EXIT_WORKER_BAD_PROFILE); }
  void runLlamaWorker(options).then(() => process.exit(0)).catch(error => {
    if (error instanceof LlamaFailure) {
      process.stderr.write(error.stderrLine());
      process.exit(EXIT_WORKER_FATAL);
    }
    process.stderr.write('worker: fatal: unknown\n'); process.exit(EXIT_WORKER_PROTOCOL);
  });
}
