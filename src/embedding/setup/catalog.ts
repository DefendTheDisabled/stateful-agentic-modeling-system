/** CP-stm-097 B: the setup options as pinned file sets, and metadata-only reads of what is installed.
 * Pure catalogue plus stat/readdir/receipt reads; no hashing, download or write. */
import { lstat, readFile, readlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  LLAMA_CPP_ARCHIVES, LLAMA_CPP_ARCHIVE_VULKAN, LLAMA_CPP_ARCHIVES_LINUX, LLAMA_CPP_FILES, LLAMA_CPP_FILES_LINUX,
  LLAMA_CPP_FILES_VULKAN, LINUX_ARCHIVE_MEMBERS, NOMIC_ARTIFACTS, QWEN3_06B_GGUF, QWEN3_4B_GGUF, QWEN3_8B_GGUF,
  llamaBuildFor, llamaCppReleaseUrl, llamaModelBundleArtifacts, modelArtifactReceiptPath, modelFileUrl,
  type LlamaProvider, type ModelArtifact,
} from '../../core/model-artifact-data.js';
import { bindingAdmitted } from '../broker/binding-admissions.js';
import { modelClosureFor } from '../broker/execution-profile.js';
import { TOKENIZER_CLOSURE_FILES } from '../broker/production.js';
import { llamaBindingFor } from '../broker/llama-selection.js';
import { llamaModel } from '../llama-models.js';

/** Load witness for T-BOOT (tests/host/v2/p2-tools.test.ts P2-T8): every setup entry point imports this module, and
 * activation must not. Set at module evaluation; nothing reads it in production. */
(globalThis as Record<symbol, unknown>)[Symbol.for('sams.cp097b.setup.loaded')] = true;

export const SETUP_OPTION_IDS = ['qwen3-8b-cuda', 'qwen3-4b-cuda', 'qwen3-0.6b-cuda', 'qwen3-8b-vulkan', 'qwen3-4b-vulkan',
  'qwen3-0.6b-vulkan', 'vulkan-measure', 'nomic-gpu', 'nomic-cpu'] as const;
export type SetupOptionId = typeof SETUP_OPTION_IDS[number];
export function isSetupOptionId(value: unknown): value is SetupOptionId {
  return (SETUP_OPTION_IDS as readonly unknown[]).includes(value);
}

/** One published file: its pin (path relative to M for model files, the archive name for archives), URL and published name. */
export interface SetupSource { readonly artifact: ModelArtifact; readonly url: string; readonly name: string }
export interface SetupEngine {
  readonly provider: LlamaProvider; readonly directory: string;
  /** Every pinned member placed in the engine directory (paths relative to M). */
  readonly files: readonly ModelArtifact[];
  readonly archives: readonly SetupSource[];
}
export interface SetupOption {
  readonly id: SetupOptionId;
  readonly kind: 'qwen' | 'measure' | 'nomic';
  readonly engine: SetupEngine | null;
  /** Model files placed directly at their pinned paths in M (a GGUF and/or nomic files). */
  readonly models: readonly SetupSource[];
  /** Qwen options: the space label it serves and the whole-bundle receipt the service reads. */
  readonly manifest?: string;
  readonly label?: string;
  readonly receipt?: { readonly path: string; readonly artifacts: readonly ModelArtifact[] };
  readonly nomicBinding?: 'cpu/q8' | 'webgpu/fp16';
}

/** The nomic set the service checks for a binding: its model closure plus the tokenizer closure, both the service's own
 * lists (production.ts expectedModelArtifacts), so the two cannot drift (audit S05). */
export function nomicSet(binding: 'cpu/q8' | 'webgpu/fp16'): readonly ModelArtifact[] {
  const [executionProvider, dtype] = binding.split('/') as ['cpu' | 'webgpu', 'q8' | 'fp16'];
  return [...modelClosureFor({ executionProvider, dtype }), ...TOKENIZER_CLOSURE_FILES].map(file => {
    const pin = NOMIC_ARTIFACTS.find(artifact => artifact.path.endsWith(`/${file}`));
    if (!pin) throw new Error(`CP097_UNPINNED_NOMIC_FILE ${file}`);
    return pin;
  });
}
function modelSource(artifact: ModelArtifact): SetupSource {
  const url = modelFileUrl(artifact);
  if (!url) throw new Error(`CP097_NO_SOURCE ${artifact.path}`);
  return { artifact, url, name: basename(artifact.path) };
}
function archiveSource(artifact: ModelArtifact): SetupSource {
  return { artifact, url: llamaCppReleaseUrl(artifact.path), name: artifact.path };
}
function engine(platform: string, provider: LlamaProvider): SetupEngine {
  const directory = llamaBuildFor(platform, provider).directory;
  if (provider === 'llamacpp-vulkan') return { provider, directory, files: LLAMA_CPP_FILES_VULKAN, archives: [archiveSource(LLAMA_CPP_ARCHIVE_VULKAN)] };
  return platform === 'linux'
    ? { provider, directory, files: LLAMA_CPP_FILES_LINUX, archives: LLAMA_CPP_ARCHIVES_LINUX.map(archiveSource) }
    : { provider, directory, files: LLAMA_CPP_FILES, archives: LLAMA_CPP_ARCHIVES.map(archiveSource) };
}
const TIERS = [['8b', QWEN3_8B_GGUF], ['4b', QWEN3_4B_GGUF], ['0.6b', QWEN3_06B_GGUF]] as const;

/** The option as this platform would install it, or null where the platform has no such option (§3.1). */
export function setupOption(id: SetupOptionId, platform: string, arch: string): SetupOption | null {
  if (platform !== 'win32' && platform !== 'linux') return null;
  if (platform === 'linux' && arch !== 'x64') return null;
  if (id === 'nomic-cpu') return { id, kind: 'nomic', engine: null, models: nomicSet('cpu/q8').map(modelSource), nomicBinding: 'cpu/q8' };
  if (platform !== 'win32') {
    // Linux x64 has no nomic GPU or Vulkan path; its CUDA tiers are those the Linux binding admits (BINDING_ADMISSIONS),
    // so a tier admitted later appears here without a setup change.
    const tier = /^qwen3-(8b|4b|0\.6b)-cuda$/.exec(id)?.[1];
    const gguf = tier ? TIERS.find(([size]) => size === tier)![1] : null;
    if (!gguf || !bindingAdmitted(llamaBindingFor('linux', 'llamacpp-cuda'), llamaModel(gguf.sha256)!.label)) return null;
  }
  if (id === 'nomic-gpu') return { id, kind: 'nomic', engine: null, models: nomicSet('webgpu/fp16').map(modelSource), nomicBinding: 'webgpu/fp16' };
  if (arch !== 'x64') return null;
  if (id === 'vulkan-measure') return { id, kind: 'measure', engine: engine(platform, 'llamacpp-vulkan'), models: [] };
  const [, size, backend] = /^qwen3-(8b|4b|0\.6b)-(cuda|vulkan)$/.exec(id)!;
  const provider: LlamaProvider = backend === 'vulkan' ? 'llamacpp-vulkan' : 'llamacpp-cuda';
  const gguf = TIERS.find(([tier]) => tier === size)![1];
  // Windows runs no embedding work without the nomic GPU set (§5.5, D15); Linux has no nomic GPU path.
  const nomic = platform === 'win32' ? nomicSet('webgpu/fp16') : [];
  return { id, kind: 'qwen', engine: engine(platform, provider), models: [gguf, ...nomic].map(modelSource),
    manifest: gguf.sha256, label: llamaModel(gguf.sha256)!.label,
    receipt: { path: modelArtifactReceiptPath('', gguf.sha256, provider).replace(/^[\\/]/, ''),
      artifacts: llamaModelBundleArtifacts(gguf.sha256, platform, provider) } };
}
export function setupOptions(platform: string, arch: string): readonly SetupOption[] {
  return SETUP_OPTION_IDS.map(id => setupOption(id, platform, arch)).filter((option): option is SetupOption => !!option);
}
/** Every file the option leaves in M. */
export function optionFiles(option: SetupOption): readonly ModelArtifact[] {
  return [...(option.engine?.files ?? []), ...option.models.map(source => source.artifact)];
}
export function sumBytes(artifacts: readonly { readonly bytes: number }[]): number {
  return artifacts.reduce((total, artifact) => total + artifact.bytes, 0);
}
/** Linux engine members that are relative links, keyed by pinned name. */
export const LINUX_LINK_TARGETS: ReadonlyMap<string, string> = new Map(LINUX_ARCHIVE_MEMBERS
  .filter(member => member.link).map(member => [member.name, member.link!]));
/** The unpacked engine as staging holds it during reassembly: every regular member once; a Linux link adds nothing. */
export function engineRegularBytes(engine: SetupEngine): number {
  return sumBytes(engine.files.filter(file => !LINUX_LINK_TARGETS.has(file.path.split('/').at(-1)!)));
}
/** Bytes of a pinned source already staged that its job will not obtain again: a network job resumes a partial; a
 * from job reuses only a complete copy and copies an incomplete one from zero. Shared by the plan and the job, so
 * approval and execution price the same transfer (audit R2-02). */
export function stagedCredit(pinned: number, complete: number | null, partial: number | null, from: boolean): number {
  // Credit only what the job keeps: a completed file at exactly its pinned size, a network partial no larger than
  // the pin (fetch restarts an oversized one, and a wrong-size completed file is fetched or copied again).
  if (complete !== null) return complete === pinned ? pinned : 0;
  return from || partial === null || partial > pinned ? 0 : partial;
}

/** Metadata-only file states (§5.10). */
export type FileState = 'verified' | 'present' | 'missing' | 'mismatch' | 'unreadable';
export interface FileReport { readonly path: string; readonly state: FileState }
interface ReceiptStamp { readonly path: string; readonly bytes: number; readonly sha256: string; readonly mtimeNs: string }
async function readReceipt(path: string): Promise<readonly ReceiptStamp[] | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return parsed?.version === 1 && Array.isArray(parsed.files) ? parsed.files : null;
  } catch { return null; }
}
/** Windows reports ENOENT for a path under a file. As activation does (model-availability.ts), the first existing
 * ancestor decides: a directory means missing; anything else stands where a pinned directory goes (audit R2-12). */
async function absence(modelsRoot: string, path: string): Promise<FileState> {
  for (let at = dirname(path); ; at = dirname(at)) {
    const info = await lstat(at).catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined);
    if (info === undefined) return 'unreadable';
    if (info) return info.isDirectory() && !info.isSymbolicLink() ? 'missing' : 'mismatch';
    if (dirname(at) === at || resolve(at) === resolve(modelsRoot)) return 'missing';
  }
}
/** Size, type and receipt stamps only; contents are never read. A Linux pinned link must carry its pinned link text. */
export async function inspectFiles(modelsRoot: string, artifacts: readonly ModelArtifact[],
  receiptPaths: readonly string[] = []): Promise<readonly FileReport[]> {
  const receipts = (await Promise.all(receiptPaths.map(readReceipt))).filter((r): r is readonly ReceiptStamp[] => !!r);
  const reports: FileReport[] = [];
  for (const artifact of artifacts) {
    const path = join(modelsRoot, artifact.path);
    let info;
    try { info = await lstat(path, { bigint: true }); }
    catch (error) {
      reports.push({ path: artifact.path, state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? await absence(modelsRoot, path) : 'unreadable' });
      continue;
    }
    const link = LINUX_LINK_TARGETS.get(basename(artifact.path));
    // Absence is missing; any other read error is unreadable, never missing (audit M14).
    const failed = (error: unknown): FileState => (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    if (info.isSymbolicLink()) {
      let text: string;
      try { text = await readlink(path); } catch (error) { reports.push({ path: artifact.path, state: failed(error) }); continue; }
      if (!link || text !== link) { reports.push({ path: artifact.path, state: 'mismatch' }); continue; }
      try { info = await lstat(join(modelsRoot, artifact.path, '..', link), { bigint: true }); }
      catch (error) { reports.push({ path: artifact.path, state: failed(error) }); continue; }
      // A two-step chain: libX.so -> libX.so.0 -> libX.so.0.N.M.
      if (info.isSymbolicLink()) {
        const next = LINUX_LINK_TARGETS.get(link);
        try { info = next ? await lstat(join(modelsRoot, artifact.path, '..', next), { bigint: true }) : info; }
        catch (error) { reports.push({ path: artifact.path, state: failed(error) }); continue; }
      }
    } else if (link && process.platform === 'linux') { reports.push({ path: artifact.path, state: 'mismatch' }); continue; }
    if (!info.isFile() || info.size !== BigInt(artifact.bytes)) { reports.push({ path: artifact.path, state: 'mismatch' }); continue; }
    const mtimeNs = info.mtimeNs.toString();
    const stamped = receipts.some(files => files.some(f => f?.path === artifact.path && f.bytes === artifact.bytes
      && f.sha256 === artifact.sha256 && f.mtimeNs === mtimeNs));
    reports.push({ path: artifact.path, state: stamped ? 'verified' : 'present' });
  }
  return reports;
}

/** installed: every file present at its pinned size, and for Qwen a matching receipt; unverified: present, receipt missing. */
export type OptionState = 'installed' | 'unverified' | 'incomplete' | 'different' | 'absent' | 'unreadable';
export interface OptionInstall { readonly state: OptionState; readonly files: readonly FileReport[]; readonly missingBytes: number }
export async function inspectOption(modelsRoot: string, option: SetupOption): Promise<OptionInstall> {
  const artifacts = optionFiles(option);
  const receiptPaths = option.receipt ? [join(modelsRoot, option.receipt.path)] : [];
  const files = await inspectFiles(modelsRoot, artifacts, receiptPaths);
  const missingBytes = sumBytes(artifacts.filter((_, i) => files[i]!.state === 'missing'));
  const has = (state: FileState) => files.some(file => file.state === state);
  // The receipt covers the GGUF and the engine bundle (a subset of the option's files); nomic files have none.
  const covered = new Set(option.receipt?.artifacts.map(artifact => artifact.path) ?? []);
  const state: OptionState = has('unreadable') ? 'unreadable' : has('mismatch') ? 'different'
    : files.every(file => file.state === 'missing') ? 'absent' : has('missing') ? 'incomplete'
    : files.some(file => covered.has(file.path) && file.state !== 'verified') ? 'unverified' : 'installed';
  return { state, files, missingBytes };
}
