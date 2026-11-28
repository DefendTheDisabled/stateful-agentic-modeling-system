/** CP-stm-108: the llama-server boundary. Imported only by the released llama worker.
 * No native process, model read, socket or filesystem operation occurs at module load.
 * Server output is consumed here; callers receive closed classifications and counters, never raw output.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bundleDirectoryHoldsOnlyPinned, llamaBuildFor, llamaServerExecutable, llamaModelBundleArtifacts, modelArtifactReceiptPath,
  QWEN3_8B_GGUF, verifyModelArtifacts } from '../../core/model-artifacts.js';
import { llamaModel, llamaModelEnabled } from '../llama-models.js';
import { isLlamaComparedCore, type LlamaComparedCore, type LlamaUnitItems } from './llama-profile.js';
import { GpuStderrClassifier, type GpuIncidentCause, type LlamaFailureKind, type LlamaSetupCause } from './gpu-incidents.js';
import { bindingAdmitted } from './binding-admissions.js';
import { isLlamaLaunchSelection, llamaBindingFor, type LlamaLaunchSelection } from './llama-selection.js';
import { LINUX_SERVER_GUARDED_SCHEMA, LINUX_SERVER_RELEASE_SCHEMA, parseServerGo, serverGoMatches,
  type LinuxServerGuardedFrame, type LinuxServerGoFrame } from './protocol.js';
import type { InterpreterProof } from './launch.js';
import { llamaEnvironment } from './llama-environment.js';
import { cudaListedDevices, vulkanListedDevices } from '../gpu-device-list.js';
import { gpuMachineId } from '../gpu-identity.js';
import { gpuTimingBuild, gpuTimingFile, readGpuTimingRecord, timingMatches, makeGpuTimingRecord,
  runTimedSentinels, writeGpuTimingRecord, type GpuTimingKey } from '../gpu-timing.js';
export { llamaEnvironment } from './llama-environment.js';

export type { LlamaFailureKind, LlamaSetupCause } from './gpu-incidents.js';
export class LlamaFailure extends Error {
  constructor(readonly kind: LlamaFailureKind, readonly cause: LlamaSetupCause | GpuIncidentCause = 'none',
    /** Capacity refusals only (2.14 reports both figures). */
    readonly capacity: { readonly totalMiB: number; readonly needMiB: number } | null = null) {
    super(kind); this.name = 'LlamaFailure';
  }
  /** The closed stderr line the worker host classifies; no other text crosses. */
  stderrLine(): string {
    const tail = this.capacity ? ` total_mib=${this.capacity.totalMiB} need_mib=${this.capacity.needMiB}` : '';
    return `worker: llama_failure=${this.kind} cause=${this.cause}${tail}\n`;
  }
}

/** G-PAR added-memory measurements, not whole-device peaks. G-F3B confirmed the selected row (U=1: about 8,842
 * steady, 8,882 peak, against 8,812). S6 counts the retained nomic resident even when it is currently idle.
 * Startup free-memory admission compares only the model's own added allocation, not the retained nomic or margin.
 */
import { llamaAddedMiB, requiredLlamaTotalMiB } from './llama-capacity.js';
/** Nomic's memory while it fills (owner ruling, 2026-10-31): G-F3B cross-realm arm Y, U=1, RTX 5060 Ti. Nomic held
 * about 1,010 MiB answering questions, then stepped to about 1,500 and about 1,830 during its own catch-up fill, holding
 * the last for the run's final 40 s; peak 1,840. Was 620 (idle resident). Evidence:
 * Artifacts_Agents/evidence/cp108/impl/g-f3b/CP-stm-108-G-F3B-evidence.md (cross-realm memory), raw/mem-cross-U1.txt. */
export { LLAMA_ADDED_MIB, NOMIC_RESIDENT_MIB, LLAMA_TOTAL_MARGIN_MIB, requiredLlamaTotalMiB } from './llama-capacity.js';

/**
 * Design audit (triage §3): defence in depth for the loopback request to llama-server. What keeps it off a proxy is
 * the engine worker's environment: production launches on Windows and Linux give it an allowlisted environment with
 * no proxy variable, and Linux also passes `--no-env-file` (launch.ts); a test override can supply its own. This adds
 * a per-request bypass where Bun honours it. Probed with HTTP_PROXY set and NO_PROXY empty: Bun 1.4.4 connects
 * directly for `proxy: false`, while an empty string still goes through the proxy; Bun 1.4.2 ignores `proxy: false`.
 * Bun's types allow only a string or an object, hence the cast.
 */
const LOOPBACK_DIRECT = { proxy: false } as unknown as { proxy?: string };

export const LLAMA_REQUIRED_FLAGS = Object.freeze(['--model', '--alias', '--host', '--port', '--embeddings', '--pooling',
  '--embd-normalize', '--device', '--gpu-layers', '--fit', '--parallel', '--ctx-size', '--batch-size', '--ubatch-size',
  '--no-webui', '--no-slots', '--threads', '--threads-http', '--log-verbosity', '--split-mode', '--api-key']);
export function hasLlamaFlags(help: string): boolean {
  return LLAMA_REQUIRED_FLAGS.every(flag => new RegExp(`(?<![\\w-])${flag}(?=[\\s,=])`).test(help));
}
export function llamaServerArguments(model: string, alias: string, port: number, p: LlamaComparedCore,
  selection?: LlamaLaunchSelection): string[] {
  if (selection && (!isLlamaLaunchSelection(selection) || selection.modelManifest !== p.modelArtifactManifest
    || selection.provider !== p.executionProvider)) throw new RangeError('CP122_LLAMA_SELECTION_PROFILE');
  return ['--model', model, '--alias', alias, '--host', '127.0.0.1', '--port', String(port), '--embeddings',
    '--pooling', 'last', '--embd-normalize', '2', '--device', `${p.backend === 'vulkan' ? 'Vulkan' : 'CUDA'}${selection?.deviceIndex ?? 0}`, '--gpu-layers', '999', '--fit', 'off',
    '--parallel', String(p.unitItems), '--ctx-size', String(p.unitItems * p.slotContext),
    '--batch-size', String(p.batchSize), '--ubatch-size', String(p.microBatchSize), '--no-webui', '--no-slots',
    '--threads', '4', '--threads-http', '2', '--log-verbosity', '4', '--split-mode', 'none'];
}
function cuda0MemoryMiB(text: string): { total: number; free: number } | null {
  // --list-devices is bare; startup common_param messages follow the logger's timestamp/level/component.
  const match = /(?:\bcommon_params?(?:_print_info)?:|^)[ \t]*(?:-[ \t]*)?CUDA0[ \t]*:[^\r\n]*?\((\d+) MiB,[ \t]*(\d+) MiB free\)/m.exec(text);
  if (!match) return null;
  const total = Number(match[1]), free = Number(match[2]);
  return Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total ? { total, free } : null;
}
export function cuda0TotalMiB(text: string): number | null {
  return cuda0MemoryMiB(text)?.total ?? null;
}
function selectedMemoryMiB(text: string, selection?: LlamaLaunchSelection): { total: number; free: number } | null {
  if (!selection) return cuda0MemoryMiB(text);
  const backend = selection.provider === 'llamacpp-vulkan' ? 'Vulkan' : 'CUDA';
  const match = new RegExp(`(?:\\bcommon_params?(?:_print_info)?:|^)[ \\t]*(?:-[ \\t]*)?${backend}${selection.deviceIndex}[ \\t]*:[ \\t]*([^\\r\\n]*?)\\((\\d+) MiB,[ \\t]*(\\d+) MiB free\\)`, 'm').exec(text);
  if (!match || (selection.deviceName && match[1]!.trim() !== selection.deviceName)) return null;
  const total = Number(match[2]), free = Number(match[3]);
  return Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total ? { total, free } : null;
}
export function requireLlamaDevice(text: string, selection?: LlamaLaunchSelection): number {
  const total = selectedMemoryMiB(text, selection)?.total ?? null;
  if (total === null) throw new LlamaFailure('model_setup_refused', 'device');
  return total;
}

/** Native L2 output is checked BEFORE truncation. Re-normalisation is MRL, not repair of a bad native vector. */
export function storedLlamaVectors(value: unknown, count: number, nativeDimensions = 4096): Float32Array[] | null {
  const data = (value as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== count) return null;
  const ordered: Float32Array[] = new Array(count);
  for (const row of data) {
    if (!row || !Number.isInteger(row.index) || row.index < 0 || row.index >= count || ordered[row.index]) return null;
    const v = row.embedding;
    if (!Array.isArray(v) || v.length !== nativeDimensions || !v.every((x: unknown) => typeof x === 'number' && Number.isFinite(x))) return null;
    let native2 = 0, stored2 = 0;
    for (let i = 0; i < v.length; i++) { native2 += v[i] * v[i]; if (i < 1024) stored2 += v[i] * v[i]; }
    if (Math.abs(Math.sqrt(native2) - 1) > 1e-4 || !Number.isFinite(stored2) || stored2 <= 0) return null;
    const out = Float32Array.from(v.slice(0, 1024), x => x / Math.sqrt(stored2));
    let norm2 = 0; for (const x of out) norm2 += x * x;
    if (Math.abs(Math.sqrt(norm2) - 1) > 1e-3) return null;
    ordered[row.index] = out;
  }
  return ordered;
}
export function tokenCount(value: unknown): number | null {
  const tokens = (value as { tokens?: unknown } | null)?.tokens;
  return Array.isArray(tokens) && tokens.length > 0 && tokens.every(Number.isSafeInteger) && tokens.at(-1) === 151643 ? tokens.length : null;
}
export function llamaPropsMatch(value: unknown, model: string, profile: LlamaComparedCore): boolean {
  const v = value as Record<string, any> | null;
  const path = (value: string) => profile.os === 'linux' ? resolve(value) : resolve(value).toLowerCase();
  if (!v || typeof v.model_path !== 'string' || path(v.model_path) !== path(model)
    || v.total_slots !== profile.unitItems || v.default_generation_settings?.n_ctx !== profile.slotContext
    || typeof v.build_info !== 'string' || !/^b11811-dfeea520/.test(v.build_info)) return false;
  // These are the two endpoint switches exposed by this pinned build. Missing is not false.
  return v.ui === false && v.endpoint_slots === false && v.endpoint_metrics === false;
}
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! * a[i]!; bb += b[i]! * b[i]!; }
  return aa > 0 && bb > 0 ? dot / Math.sqrt(aa * bb) : -1;
}

/** Only structured startup facts survive; native error text has a fixed-size classifier carry. */
export class ServerOutput {
  readonly classifier: GpuStderrClassifier;
  bytes = 0; lines = 0; totalMiB: number | null = null; fullOffload = false; selectedCuda0 = false; portCollision = false;
  freeMiB: number | null = null;
  freeMemoryCheck: 'pending' | 'passed' | 'skipped' = 'pending';
  private startup = true;
  private carry = '';
  private readonly logSelection?: LlamaLaunchSelection;
  constructor(private readonly unitItems: LlamaUnitItems = 1, private readonly platform: string = process.platform,
    private readonly manifest: string = QWEN3_8B_GGUF.sha256, private readonly selection?: LlamaLaunchSelection) {
    this.classifier = new GpuStderrClassifier(selection?.provider === 'llamacpp-vulkan' ? 'llamacpp-vulkan' : undefined);
    // feed deliberately preserves byte boundaries as Latin-1. Compare the recorded UTF-8 name in that same domain.
    this.logSelection = selection && { ...selection, deviceName: Buffer.from(selection.deviceName, 'utf8').toString('latin1') };
  }
  feed(bytes: Uint8Array): void {
    this.bytes += bytes.byteLength;
    for (const byte of bytes) if (byte === 10) this.lines++;
    this.classifier.feed(bytes);
    if (!this.startup) return;
    // Bound even a stream without a newline. We keep no startup log or exception text.
    for (let offset = 0; offset < bytes.length; offset += 1024) {
      const text = this.carry + Buffer.from(bytes.subarray(offset, offset + 1024)).toString('latin1');
      const setup = linuxLlamaSetupCause(text, this.platform);
      if (setup) throw new LlamaFailure('model_setup_refused', setup);
      this.totalMiB ??= selectedMemoryMiB(text, this.logSelection)?.total ?? null;
      if (this.freeMemoryCheck === 'pending') {
        const memory = selectedMemoryMiB(text, this.logSelection);
        if (memory) {
          this.freeMiB = memory.free;
          if (memory.free < llamaAddedMiB(this.unitItems, this.manifest)) throw new LlamaFailure('gpu_incident', 'gpu_out_of_memory');
          this.freeMemoryCheck = 'passed';
        }
      }
      const backend = this.selection?.provider === 'llamacpp-vulkan' ? 'Vulkan' : 'CUDA';
      const devicePrefix = `using device ${backend}${this.selection?.deviceIndex ?? 0}`;
      const selected = new RegExp(`${devicePrefix}\\b`).exec(text);
      // The next parenthesis is a PCI/unknown id, not part of the GPU name. A recorded name can itself contain (TM).
      const namedPrefix = `${devicePrefix} (${this.logSelection?.deviceName})`, at = text.indexOf(namedPrefix);
      if (selected && (!this.logSelection?.deviceName || at >= 0 && /^(?:\s|$)/.test(text.slice(at + namedPrefix.length)))) this.selectedCuda0 = true;
      for (const m of text.matchAll(/offloaded\s+(\d+)\/(\d+)\s+layers to GPU/g)) {
        if (Number(m[1]) !== Number(m[2]) || Number(m[1]) === 0) throw new LlamaFailure('model_setup_refused', 'offload');
        this.fullOffload = true;
      }
      this.portCollision ||= /failed to bind|address already in use/i.test(text);
      // A measured device name permits 256 UTF-16 characters (up to 768 UTF-8 bytes), plus the structured line.
      // Keep the legacy 512-byte carry when no selection was transported.
      this.carry = text.slice(-(this.selection ? 2048 : 512));
    }
  }
  ready(): void {
    if (this.freeMemoryCheck === 'pending') this.freeMemoryCheck = 'skipped';
    this.startup = false; this.carry = '';
  }
  /** selectedCuda0 is retained as the incumbent parser-fixture alias. */
  get selectedDevice(): boolean { return this.selectedCuda0; }
}

/** Worker-supplied, after exact Linux release. Only model-owning launches call
 * serverGuarded; help/device probes commit locally and never publish ownership. */
export interface LinuxLlamaLaunch {
  readonly workerGeneration: string;
  readonly worker: LinuxServerGoFrame['worker'];
  readonly scope: Pick<LinuxServerGoFrame, 'bootId' | 'uid' | 'pidNamespace'>;
  readonly interpreterProof: InterpreterProof;
  readonly serverGuarded: (frame: LinuxServerGuardedFrame) => Promise<LinuxServerGoFrame | null>;
}
interface NativeChild {
  readonly pid?: number;
  readonly stdout: ReadableStream<Uint8Array>; readonly stderr: ReadableStream<Uint8Array>;
  readonly exitCode: number | null; readonly exited: Promise<number>;
  kill(): void;
}
/** The ONLY process-creation site in the llama worker closure. Its callers run after the release frame. */
async function launchLlamaProcess(exe: string, args: readonly string[], cwd: string, env: Record<string, string>,
  linux?: LinuxLlamaLaunch, probe = false, harness?: LlamaNativeHarness): Promise<NativeChild> {
  harness?.signal.throwIfAborted();
  const onLinux = process.platform === 'linux';
  if (onLinux && !linux) throw new LlamaFailure('model_setup_refused', 'settings');
  const modules = onLinux ? { bootstrap: await import('./linux-bootstrap.js'), ownership: await import('./linux-ownership.js'),
    launch: await import('./launch.js') } : null;
  const spec = modules && linux ? modules.launch.buildLlamaShimLaunchSpec({ workingDirectory: cwd, cacheRoot: cwd,
    interpreterProof: linux.interpreterProof, worker: linux.worker, workerGeneration: linux.workerGeneration }) : null;
  // On Linux cwd is the worker's private run root, not the model bundle.
  // The native executable resolves libraries via $ORIGIN, independent of cwd.
  if (spec && !spec.ok) throw new LlamaFailure('model_setup_refused', 'settings');
  // One creation site for both platforms. The Windows argv/cwd/env/stdio and
  // windowsHide value remain the incumbent ones; only Linux uses piped stdin.
  const child = Bun.spawn(spec?.ok ? [spec.spec.interpreter, ...spec.spec.arguments] : [exe, ...args], {
    cwd: spec?.ok ? spec.spec.workingDirectory : cwd, env: spec?.ok ? spec.spec.environment : env,
    stdin: onLinux ? 'pipe' : 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  try { harness?.onProcess(child, [exe, ...args], probe ? 'probe' : 'server'); } catch { /* observation never changes native execution */ }
  if (!modules || !linux) return child;
  const { bootstrap, ownership } = modules;
  const input = child.stdin;
  if (!input) { child.kill('SIGKILL'); await child.exited; throw new Error('linux_server_input_missing'); }
  const reader = child.stdout.getReader(); let prefix = Buffer.alloc(0);
  let held: import('./linux-ownership.js').LinuxProcessReference | null = null;
  try {
    for (;;) {
      const end = prefix.indexOf(10); if (end >= 0) break;
      if (prefix.length > 2048) throw new Error('linux_server_ack_oversized');
      const part = await reader.read(); if (part.done) throw new Error('linux_server_ack_missing');
      prefix = Buffer.concat([prefix, part.value]);
    }
    const end = prefix.indexOf(10);
    if (end > 2048) throw new Error('linux_server_ack_oversized');
    const ack = bootstrap.parseLinuxGuard(prefix.subarray(0, end).toString('utf8'));
    const actual = ownership.readLinuxIdentity(child.pid, linux.scope);
    if (!ack || ack.type !== 'guarded' || !actual || !ownership.sameLinuxIdentity(ack, actual)) throw new Error('linux_server_wrong_child');
    held = bootstrap.verifyLinuxServerGuard(ack, { scope: linux.scope, server: actual, worker: linux.worker });
    if (!held) throw new Error('linux_server_guard_unverified');
    const frame: LinuxServerGuardedFrame = { ...linux.scope, schema: LINUX_SERVER_GUARDED_SCHEMA, type: 'server_guarded',
      workerGeneration: linux.workerGeneration, server: actual, worker: linux.worker,
      guardPolicy: 'linux-x64-llama-server/1', guards: ack.guards };
    const go = probe ? { ...linux.scope, schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go' as const,
      workerGeneration: linux.workerGeneration, server: actual, worker: linux.worker } : await linux.serverGuarded(frame);
    if (!go || !parseServerGo(JSON.stringify(go)) || !serverGoMatches(go, frame) || held.liveness() !== 'alive') {
      throw new Error('linux_server_permission_mismatch');
    }
    const packet = bootstrap.encodeLinuxServerCommit(go, bootstrap.encodeLinuxExecBlock(exe, args, env));
    input.write(packet); await input.end();
    const tail = prefix.subarray(end + 1);
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) { if (tail.length) controller.enqueue(tail); },
      async pull(controller) { try { const part = await reader.read(); if (part.done) { reader.releaseLock(); controller.close(); }
        else controller.enqueue(part.value); } catch (error) { controller.error(error); } },
      async cancel() { await reader.cancel(); reader.releaseLock(); },
    });
    return { stdout, stderr: child.stderr, get exitCode() { return child.exitCode; }, exited: child.exited,
      kill() { child.kill('SIGKILL'); } };
  } catch (error) {
    try { await input.end(); } catch { /* owned shim may already have exited */ }
    child.kill('SIGKILL'); await child.exited; await reader.cancel().catch(() => {}); reader.releaseLock();
    // Handshake/transport failures are not configuration facts. The outer start
    // path classifies them as transient GPU incidents, as on Windows.
    throw error;
  } finally { held?.close(); }
}
/** Closed Linux diagnostics; raw loader/config text never leaves this boundary. */
export function linuxLlamaSetupCause(text: string, platform: string = process.platform): LlamaSetupCause | null {
  if (platform !== 'linux') return null;
  if (/using config file:/i.test(text)) return 'system_config';
  if (/(?:^|\n)sams\.llama\.shim: artifact(?:\r?\n|$)/.test(text)) return 'artifact';
  if (/error while loading shared libraries|version\s+['`][^'`]*(?:GLIBC_|GLIBCXX_)[^'`]*['`]\s+not found/i.test(text)) return 'runtime_library';
  return null;
}
export async function checkLlamaSystemConfig(path = '/etc/llama.cpp/config.ini'): Promise<void> {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; }
  throw new LlamaFailure('model_setup_refused', 'system_config');
}
/** Release item B. Under WSL2 the GPU is shared with Windows through /dev/dxg, and
 * llama-server's CUDA free figure is the Linux VM's view: it omits Windows-side use. The Windows NVIDIA driver's
 * WSL nvidia-smi reads the whole GPU through NVML. Native Linux (no /dev/dxg) keeps the incumbent llama-server
 * figure, believed device-wide but untested. Windows never reaches this code.
 */
export const WSL_GPU_DEVICE = '/dev/dxg';
export const WSL_NVIDIA_SMI = '/usr/lib/wsl/lib/nvidia-smi';
export const WSL_NVIDIA_SMI_ARGUMENTS: readonly string[] = Object.freeze(['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits']);
/** 'shared': /dev/dxg exists (WSL GPU paravirtualization); 'native': it does not; null: cannot be determined. */
export async function linuxGpuSharing(path = WSL_GPU_DEVICE): Promise<'shared' | 'native' | null> {
  try { await lstat(path); return 'shared'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'native' : null; }
}
/** The least free MiB among nvidia-smi rows naming the device (CUDA and NVML order need not agree, so rows are
 * matched by name and identical boards give the least figure). A row's name is everything before its last two
 * comma-separated fields (names may contain commas), trimmed and unquoted; rows naming other devices are ignored.
 * Every row naming the device must read `total, free` as integers with 0 <= free <= total and total > 0, and any
 * other line that begins with the device's name is an unidentifiable row; either makes the whole reading unknown
 * (null), as does no matching row. Lines that neither name the device nor parse as rows (warnings) are ignored. */
export function wslSharedFreeMiB(text: string, deviceName: string): number | null {
  const unquote = (value: string) => value.trim().replace(/^"(.*)"$/, '$1').trim();
  let least: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const row = /^(.*),([^,]*),([^,]*)$/.exec(line);
    if (!row) {
      if (unquote(line).startsWith(deviceName)) return null;
      continue;
    }
    if (unquote(row[1]!) !== deviceName) continue;
    const [total, free] = [row[2]!.trim(), row[3]!.trim()];
    if (!/^\d+$/.test(total) || !/^\d+$/.test(free)) return null;
    const [t, f] = [Number(total), Number(free)];
    if (!Number.isSafeInteger(t) || !Number.isSafeInteger(f) || t <= 0 || f > t) return null;
    least = Math.min(least ?? f, f);
  }
  return least;
}
export function requireLlamaBinding(profile: LlamaComparedCore): void {
  // The wire label intentionally stays Windows-compatible; it is NOT admission.
  const model = llamaModel(profile.modelArtifactManifest);
  const binding = llamaBindingFor(profile.os === 'linux' ? 'linux' : 'win32', profile.executionProvider);
  if (!model || !llamaModelEnabled(model) || !bindingAdmitted(binding, model.label)) {
    throw new LlamaFailure('model_setup_refused', 'binding_not_admitted');
  }
}
async function stopOwned(child: NativeChild): Promise<void> {
  if (child.exitCode === null) { try { child.kill(); } catch { /* owned handle already exited */ } }
  await child.exited;
}
async function drain(stream: ReadableStream<Uint8Array>, onBytes: (bytes: Uint8Array) => void): Promise<void> {
  for await (const bytes of stream) onBytes(bytes);
}
/** Same model-free probe used by start. Linux commits locally, never invoking
 * serverGuarded. This stays private; qualification uses a test-source loader. */
async function probeLlamaProcess(exe: string, args: readonly string[], cwd: string,
  env: Record<string, string>, linux?: LinuxLlamaLaunch, harness?: LlamaNativeHarness): Promise<string> {
  const p = await launchLlamaProcess(exe, args, cwd, env, linux, true, harness);
  let text = '', stderr = '', overflow = false;
  const consume = (bytes: Uint8Array, errorStream = false) => {
    if (text.length + stderr.length + bytes.byteLength > 1_048_576) { overflow = true; return; }
    if (process.platform === 'linux' && errorStream) stderr += Buffer.from(bytes).toString('utf8');
    else text += Buffer.from(bytes).toString('utf8');
  };
  const reads = [drain(p.stdout, bytes => consume(bytes)), drain(p.stderr, bytes => consume(bytes, true))];
  const timer = setTimeout(() => { try { p.kill(); } catch { /* owned process gone */ } }, harness ? Math.min(30_000, harness.patienceMs) : 30_000);
  try {
    const code = await p.exited; await Promise.all(reads);
    if (process.platform === 'linux' && stderr) text += `\n${stderr}`;
    const setup = linuxLlamaSetupCause(text);
    if (setup) throw new LlamaFailure('model_setup_refused', setup);
    if (code !== 0 || overflow) throw new LlamaFailure(process.platform === 'linux' ? 'gpu_incident' : 'model_setup_refused',
      process.platform === 'linux' ? 'none' : 'device');
    return text;
  } finally { clearTimeout(timer); await stopOwned(p); }
}
async function freshPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      if (!address || typeof address === 'string') { socket.close(); reject(new LlamaFailure('port_unavailable')); return; }
      socket.close(error => error ? reject(error) : resolvePort(address.port));
    });
  });
}

/** Direct-call QA seam only: production workers/CLI/config never construct or transport this object.
 * The caller owns the deadline signal and every observed process handle. No validation or device gate is bypassed. */
export interface LlamaNativeHarness {
  readonly patienceMs: number; readonly signal: AbortSignal;
  readonly onProcess: (child: NativeChild, argv: readonly string[], role: 'probe' | 'server') => void;
  readonly observe: (event: { readonly stage: 'device' | 'sentinel' | 'ready'; readonly totalMiB?: number; readonly needMiB?: number;
    readonly kind?: string; readonly chars?: number; readonly cosine?: number; readonly passed?: boolean;
    readonly selectedDevice?: boolean; readonly fullOffload?: boolean; readonly freeMiB?: number | null; readonly freeMemoryCheck?: string;
    readonly sharedFreeMiB?: number }) => void;
}
/** scratchRoot: the worker's own safe working directory (R/<safe subdir>); the broker gives no ambient temp root. */
export interface LlamaNativeOptions { readonly modelsRoot: string; readonly profile: LlamaComparedCore; readonly receiptPath?: string;
  readonly scratchRoot: string; readonly linux?: LinuxLlamaLaunch; readonly systemConfigPath?: string; readonly selection?: LlamaLaunchSelection;
  readonly gpuTimingRoot?: string; readonly harness?: LlamaNativeHarness;
  /** Test seams for the WSL shared-GPU check, like systemConfigPath; production uses the fixed paths. */
  readonly wslGpuDevicePath?: string; readonly wslNvidiaSmiPath?: string }
export interface LlamaNative {
  embed(kind: 'query' | 'document' | 'document_batch', texts: readonly string[], budgetMs: number): Promise<readonly Float32Array[] | 'input_refused'>;
  close(): Promise<void>;
  counters(): { readonly bytes: number; readonly lines: number; readonly totalMiB: number | null;
    readonly freeMiB: number | null; readonly freeMemoryCheck: 'passed' | 'skipped' };
}

/** Must be called only AFTER the worker's release. Native timeouts kill the owned server before rejection;
 * a closed HTTP connection is never treated as cancellation of GPU work.
 */
export async function startLlamaNative(options: LlamaNativeOptions): Promise<LlamaNative> {
  const harness = options.harness;
  if (harness && (!Number.isSafeInteger(harness.patienceMs) || harness.patienceMs < 1 || harness.patienceMs > 2_147_483_647)) throw new RangeError('LLAMA_HARNESS_PATIENCE');
  const observe = (event: Parameters<LlamaNativeHarness['observe']>[0]) => { try { harness?.observe(event); } catch { /* observation only */ } };
  if (!['win32', 'linux'].includes(process.platform) || process.arch !== 'x64') throw new LlamaFailure('model_setup_refused', 'platform');
  const linux = process.platform === 'linux';
  if (!isLlamaComparedCore(options.profile) || (options.selection && (!isLlamaLaunchSelection(options.selection)
    || options.selection.modelManifest !== options.profile.modelArtifactManifest
    || options.selection.provider !== options.profile.executionProvider))) throw new LlamaFailure('model_setup_refused', 'settings');
  if (options.profile.executionProvider === 'llamacpp-vulkan' && !options.selection) throw new LlamaFailure('model_setup_refused', 'settings');
  requireLlamaBinding(options.profile);
  const modelInfo = llamaModel(options.profile.modelArtifactManifest)!;
  const provider = options.profile.executionProvider;
  if (linux) await checkLlamaSystemConfig(options.systemConfigPath);
  const artifacts = llamaModelBundleArtifacts(modelInfo.artifact.sha256, process.platform, provider);
  const verified = await verifyModelArtifacts(options.modelsRoot, {
    receiptPath: options.receiptPath ?? modelArtifactReceiptPath(options.modelsRoot, modelInfo.artifact.sha256, provider), artifacts });
  if (!verified.ok) throw new LlamaFailure('model_setup_refused', 'artifact');
  const profile = options.profile, cwd = linux ? options.scratchRoot : join(options.modelsRoot, llamaBuildFor(process.platform, provider).directory),
    exe = llamaServerExecutable(options.modelsRoot, process.platform, provider);
  // Release item B (#3): a stray library beside the server would load; refuse it like a wrong pinned byte.
  if (linux && !await bundleDirectoryHoldsOnlyPinned(options.modelsRoot, artifacts, exe)) throw new LlamaFailure('model_setup_refused', 'artifact');
  const model = join(options.modelsRoot, modelInfo.artifact.path);
  const configRoot = await mkdtemp(join(options.scratchRoot, 'llama-config-'));
  await mkdir(join(configRoot, 'llama.cpp'));
  const key = randomBytes(32).toString('hex'), env = llamaEnvironment(configRoot, key);
  let child: NativeChild | null = null;
  let drains: Promise<unknown>[] = [];
  let output = new ServerOutput(profile.unitItems, process.platform, modelInfo.artifact.sha256, options.selection);
  const close = async (): Promise<void> => {
    if (child) await stopOwned(child);
    await Promise.allSettled(drains);
    await rm(configRoot, { recursive: true, force: true });
  };
  const probe = (flag: '--help' | '--list-devices') => probeLlamaProcess(exe, [flag], cwd, env, options.linux, harness);
  try {
    if (!hasLlamaFlags(await probe('--help'))) throw new LlamaFailure('model_setup_refused', 'missing_flag');
    const deviceListing = await probe('--list-devices');
    const totalMiB = requireLlamaDevice(deviceListing, options.selection);
    const needMiB = requiredLlamaTotalMiB(profile.unitItems, process.platform, modelInfo.artifact.sha256);
    if (totalMiB < needMiB) throw new LlamaFailure('insufficient_gpu_memory', 'none', { totalMiB, needMiB });
    if (harness) observe({ stage: 'device', totalMiB, needMiB, passed: true });
    // Release item B (#9): under WSL the whole GPU is shared with Windows, so before each model-owning launch the
    // same guarded, model-free probe path runs the Windows driver's nvidia-smi with an empty environment. Shared
    // free memory must cover the tier's whole need (its addition plus SAMS's 1,024 MiB margin), so a co-resident
    // Windows workload keeps headroom; a shortfall is the incumbent startup gpu_out_of_memory (retried later, never
    // a CPU or smaller-model fallback); an unknown reading refuses rather than guess. A point-in-time read, not a
    // reservation. Native Linux (no /dev/dxg) keeps the incumbent llama-server figure.
    let wslDeviceName: string | null = null;
    if (linux && provider === 'llamacpp-cuda') {
      const sharing = await linuxGpuSharing(options.wslGpuDevicePath);
      if (sharing === null) throw new LlamaFailure('model_setup_refused', 'device');
      if (sharing === 'shared') {
        wslDeviceName = cudaListedDevices(deviceListing)?.find(d => d.index === (options.selection?.deviceIndex ?? 0))?.name ?? null;
        if (!wslDeviceName || !(await stat(options.wslNvidiaSmiPath ?? WSL_NVIDIA_SMI).catch(() => null))?.isFile()) {
          throw new LlamaFailure('model_setup_refused', 'device');
        }
      }
    }
    const wslSharedGuard = async (deviceName: string): Promise<void> => {
      let listing: string;
      try { listing = await probeLlamaProcess(options.wslNvidiaSmiPath ?? WSL_NVIDIA_SMI, WSL_NVIDIA_SMI_ARGUMENTS, cwd, {}, options.linux, harness); }
      catch (error) {
        // A refused exec of the driver's tool is a device fact, not a SAMS artifact; transient failures keep their class.
        throw error instanceof LlamaFailure && error.kind === 'model_setup_refused' ? new LlamaFailure('model_setup_refused', 'device') : error;
      }
      const sharedFreeMiB = wslSharedFreeMiB(listing, deviceName);
      if (sharedFreeMiB === null) throw new LlamaFailure('model_setup_refused', 'device');
      if (harness) observe({ stage: 'device', sharedFreeMiB, passed: sharedFreeMiB >= needMiB });
      if (sharedFreeMiB < needMiB) throw new LlamaFailure('gpu_incident', 'gpu_out_of_memory');
    };
    const sentinels = modelInfo.calibration!.sentinels;
    if (sentinels.length !== 8 || sentinels.filter(s => s.kind === 'query').length !== 4
      || sentinels.some(s => s.vector.length !== 1024)) throw new LlamaFailure('model_setup_refused', 'sentinel');

    for (let attempt = 0; attempt < 5; attempt++) {
      // WSL only: fresh before every launch attempt, including a port-collision retry. Windows and native Linux skip it.
      if (wslDeviceName !== null) await wslSharedGuard(wslDeviceName);
      output = new ServerOutput(profile.unitItems, process.platform, modelInfo.artifact.sha256, options.selection);
      const port = await freshPort(), alias = `sams-${randomBytes(16).toString('hex')}`;
      child = await launchLlamaProcess(exe, llamaServerArguments(model, alias, port, profile, options.selection), cwd, env, options.linux, false, harness);
      let streamFailure: LlamaFailure | null = null;
      const consume = (bytes: Uint8Array) => {
        try { output.feed(bytes); }
        catch (error) {
          streamFailure ??= error instanceof LlamaFailure ? error : new LlamaFailure('gpu_incident');
          void stopOwned(child!);
        }
      };
      drains = [drain(child.stdout, consume), drain(child.stderr, consume)];
      // Each request uses one wall-clock bound covering headers AND body. No error body is surfaced.
      const request = async (path: string, body: unknown, deadline: number, auth = key): Promise<{ status: number; value: unknown }> => {
        harness?.signal.throwIfAborted();
        const remaining = Math.max(1, deadline - Date.now());
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { ...LOOPBACK_DIRECT, method: body === undefined ? 'GET' : 'POST',
          headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body), signal: harness
            ? AbortSignal.any([AbortSignal.timeout(remaining), harness.signal]) : AbortSignal.timeout(remaining) });
        const reader = res.body?.getReader(), parts: Uint8Array[] = [];
        let size = 0;
        if (reader) {
          try {
            while (true) {
              const next = await reader.read(); if (next.done) break;
              size += next.value.byteLength;
              if (size > 8 * 1024 * 1024 || Date.now() > deadline) throw new Error('LLAMA_RESPONSE_REFUSED');
              parts.push(next.value);
            }
          } finally { reader.releaseLock(); }
        }
        if (Date.now() > deadline) throw new Error('LLAMA_RESPONSE_REFUSED');
        let value: unknown = null; try { value = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* no raw response */ }
        return { status: res.status, value };
      };
      const inference = async (kind: 'query' | 'document' | 'document_batch', texts: readonly string[], budgetMs: number) => {
        const deadline = Date.now() + Math.min(harness?.patienceMs ?? 60_000, Math.max(1, budgetMs));
        const wire = kind === 'query' ? texts.map(text => profile.queryPrefix + text) : texts;
        for (const text of wire) {
          const tokens = await request('/tokenize', { content: text, add_special: true }, deadline);
          const n = tokenCount(tokens.value);
          if (tokens.status !== 200 || n === null) throw new LlamaFailure('model_setup_refused', 'tokenizer');
          if (n > modelInfo.refusalLimit) return 'input_refused' as const;
        }
        const response = await request('/v1/embeddings', { input: wire, encoding_format: 'float' }, deadline);
        const vectors = response.status === 200 ? storedLlamaVectors(response.value, texts.length, modelInfo.nativeDims) : null;
        if (!vectors) throw new LlamaFailure('gpu_incident', output.classifier.snapshot().cause);
        return vectors;
      };
      const startupEnd = Date.now() + (harness?.patienceMs ?? 180_000);
      while (Date.now() < startupEnd && child.exitCode === null && !streamFailure) {
        try { if ((await request('/health', undefined, Math.min(startupEnd, Date.now() + 1000), '')).status === 200) break; }
        catch { /* health can start before the model; no inference was sent */ }
        await Bun.sleep(50);
      }
      if (child.exitCode !== null || streamFailure || Date.now() >= startupEnd) {
        await stopOwned(child); await Promise.allSettled(drains);
        if (streamFailure) throw streamFailure;
        if (output.portCollision) continue;
        throw new LlamaFailure('gpu_incident', output.classifier.snapshot().cause);
      }
      if (harness) observe({ stage: 'device', selectedDevice: output.selectedDevice, fullOffload: output.fullOffload,
        totalMiB: output.totalMiB ?? undefined, freeMiB: output.freeMiB, freeMemoryCheck: output.freeMemoryCheck,
        passed: output.fullOffload && output.selectedDevice });
      if (!output.fullOffload || !output.selectedDevice) throw new LlamaFailure('model_setup_refused', 'offload');
      const authDeadline = Date.now() + 5000;
      if ((await request('/v1/models', undefined, authDeadline, '')).status !== 401
        || (await request('/v1/models', undefined, authDeadline, 'wrong')).status !== 401) throw new LlamaFailure('model_setup_refused', 'settings');
      const models = await request('/v1/models', undefined, authDeadline);
      const rows = (models.value as { data?: { id?: string }[] } | null)?.data;
      if (models.status !== 200 || rows?.length !== 1 || rows[0]?.id !== alias) throw new LlamaFailure('model_setup_refused', 'settings');
      const props = await request('/props', undefined, Date.now() + 5000);
      if (props.status !== 200 || !llamaPropsMatch(props.value, model, profile)) throw new LlamaFailure('model_setup_refused', 'settings');
      // Timing is optional setup evidence, never an ambient-root write or a new inference call.
      const backend = provider === 'llamacpp-vulkan' ? 'Vulkan' : 'CUDA';
      const device = options.gpuTimingRoot ? (backend === 'Vulkan' ? vulkanListedDevices(deviceListing, false) : cudaListedDevices(deviceListing))
        ?.find(d => d.index === (options.selection?.deviceIndex ?? 0)) : null;
      const machineId = options.gpuTimingRoot ? gpuMachineId() : null, build = gpuTimingBuild(process.platform, backend);
      const timingKey: GpuTimingKey | null = options.gpuTimingRoot && profile.unitItems === 1 && device?.name && machineId && build
        ? { backend, binding: llamaBindingFor(process.platform, provider),
          modelManifest: modelInfo.artifact.sha256, deviceName: device.name, totalMiB, machineId, build } : null;
      const previousTiming = timingKey ? readGpuTimingRecord(join(options.gpuTimingRoot!, gpuTimingFile(backend, modelInfo.artifact.sha256))) : null;
      const captureTiming = !!timingKey && (!previousTiming || !timingMatches(previousTiming, timingKey));
      const checks = await runTimedSentinels(sentinels, sentinel => inference(sentinel.kind, [sentinel.text], harness?.patienceMs ?? 60_000), (result, sentinel) => {
        const similarity = result === 'input_refused' ? -1 : cosine(result[0]!, sentinel.vector);
        if (harness) observe({ stage: 'sentinel', kind: sentinel.kind, chars: sentinel.text.length, cosine: similarity, passed: Number.isFinite(similarity) && similarity >= 0.999 });
        return Number.isFinite(similarity) && similarity >= 0.999;
      }, captureTiming);
      if (!checks.passed) throw new LlamaFailure('model_setup_refused', 'sentinel');
      if (captureTiming && timingKey && checks.timing) {
        try { await writeGpuTimingRecord(options.gpuTimingRoot!, makeGpuTimingRecord(timingKey, checks.timing)); }
        catch { /* missing timing stays unknown; record I/O never refuses otherwise valid vectors */ }
      }
      if (harness) observe({ stage: 'ready', selectedDevice: output.selectedDevice, fullOffload: output.fullOffload,
        totalMiB: output.totalMiB ?? undefined, freeMiB: output.freeMiB, freeMemoryCheck: output.freeMemoryCheck });
      output.ready();
      return {
        async embed(kind, texts, budgetMs) {
          try { return await inference(kind, texts, budgetMs); }
          catch (error) {
            // Never hand admission back while a failed/timed-out HTTP request might still compute.
            await stopOwned(child!);
            throw error instanceof LlamaFailure ? error : new LlamaFailure('gpu_incident', output.classifier.snapshot().cause);
          }
        }, close,
        counters: () => ({ bytes: output.bytes, lines: output.lines, totalMiB: output.totalMiB, freeMiB: output.freeMiB,
          freeMemoryCheck: output.freeMemoryCheck === 'passed' ? 'passed' : 'skipped' }),
      };
    }
    throw new LlamaFailure('port_unavailable');
  } catch (error) { await close(); throw error instanceof LlamaFailure ? error : new LlamaFailure('gpu_incident', output.classifier.snapshot().cause); }
}
