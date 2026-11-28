/** CP-stm-097 B §5.2: options, outcomes and the recommendation, from machine facts and the configuration layers.
 * Pure. Outcomes come from the selection functions activation runs (config.ts:845-852), never from a separate
 * tier table, over the facts each option would leave: a real detection record where one exists, otherwise an
 * in-memory preview from nvidia-smi that is never published and never counts as a measurement. */
import { LLAMA_CPP_BUILD, LLAMA_CPP_CUDA_FLOORS, type LlamaProvider } from '../../core/model-artifact-data.js';
import { resolveEmbeddingMode, shouldReadGpuFacts, type EmbeddingModeKey, type EmbeddingModeSource } from '../mode.js';
import { cuda0Device, defaultEmbeddingSelection, DEFAULT_NOMIC_GPU_SPACE, GPU_DETECTION_SCHEMA,
  type DefaultSelectionFacts, type DetectedGpuDevice } from '../default-selection.js';
import { resolveEmbeddingSpaceSelectionDetail } from '../space-selection.js';
import { llamaModelEnabled, llamaModelForSpace } from '../llama-models.js';
import { requiredLlamaTotalMiB } from '../broker/llama-capacity.js';
import { bindingAdmitted } from '../broker/binding-admissions.js';
import { llamaBindingFor } from '../broker/llama-selection.js';
import { linuxGpuSetupAction } from '../visibility.js';
import { basename } from 'node:path';
import { engineRegularBytes, LINUX_LINK_TARGETS, optionFiles, setupOptions, sumBytes, type OptionInstall, type SetupOption, type SetupOptionId } from './catalog.js';
import { GLIBC_FLOOR, type LinuxFacts, type NvidiaRead } from './probe.js';

/** The layers config.ts resolves the embedding selection from (resolveConfigDetailed's modeLayers), with their files. */
export interface EmbeddingConfigLayers {
  readonly global: Readonly<Record<string, unknown>> | null;
  readonly custom: Readonly<Record<string, unknown>> | null;
  readonly project: Readonly<Record<string, unknown>> | null;
  readonly brokerEnabled: boolean;
  readonly platform: string;
  readonly globalPath: string;
  readonly customPath: string | null;
}
export interface PlanMachine {
  readonly platform: string; readonly arch: string;
  readonly modelsRoot: string; readonly runtimeRoot: string | null;
  /** Installs refuse (join-only or invalid settings, an invalid root); check still reports. */
  readonly installRefusal?: { readonly cause: 'join_only' | 'root_invalid'; readonly action: string };
  /** SAMS-01 (Windows): why the broker would refuse the existing runtime folder R, read without changing it. */
  readonly runtimeRefusal?: string;
  readonly nvidia: NvidiaRead;
  readonly linux?: LinuxFacts;
  /** The real detection records, as activation reads them (readDefaultSelectionFacts). */
  readonly facts: DefaultSelectionFacts | undefined;
  readonly installed: ReadonlyMap<SetupOptionId, OptionInstall>;
  /** Partial or complete downloads in staging that this option's install would adopt, keyed `<option id>:<published name>`. */
  readonly staged: ReadonlyMap<string, number>;
  /** The install source's folder for a from install: no network transfer, the same copy into staging. */
  readonly from?: string;
  readonly freeBytes: number | null;
  readonly nowMs: number;
}
export type OptionOutcome = 'runs_by_default' | 'runs_after_edits' | 'measurement_pending' | 'provision_only' | 'blocked';
/** value undefined removes the key. */
export interface ConfigEdit { readonly file: string; readonly key: string; readonly value?: string }
export interface PlannedOption {
  readonly id: SetupOptionId; readonly option: SetupOption;
  /** Set when the option is not offered here: a floor or fact the user cannot change in configuration. */
  readonly unavailable?: string;
  readonly outcome: OptionOutcome;
  readonly edits: readonly ConfigEdit[];
  readonly blocked?: string;
  readonly notes: readonly string[];
  readonly install: OptionInstall;
  readonly downloadBytes: number;
  /** Bytes this option adds to M once installed. */
  readonly diskBytes: number;
  /** The most free space any phase needs, including the 1 GiB margin (§3.2). */
  readonly requiredFreeBytes: number;
}
export interface SelectionView {
  readonly mode: 'gpu' | 'cpu_only'; readonly gpuSpace: string; readonly spaceExplicit: boolean;
  readonly provider?: LlamaProvider; readonly modeKey: EmbeddingModeKey; readonly modeSource: EmbeddingModeSource;
  readonly modeFile: string; readonly spaceFile: string; readonly option: SetupOptionId | null;
}
export interface SetupPlan {
  readonly machine: PlanMachine;
  readonly current: SelectionView | null;
  readonly options: readonly PlannedOption[];
  readonly recommendation: SetupOptionId | null;
  readonly alternative?: SetupOptionId;
  readonly why: string;
  readonly notes: readonly string[];
}

const GIB = 1024 ** 3;
const ZERO_BOOT = '00000000-0000-0000-0000-000000000000';
/** Which option a resolved selection needs; null for a space this catalogue does not supply. */
export function optionForSelection(view: Pick<SelectionView, 'mode' | 'gpuSpace' | 'provider'>, platform: string): SetupOptionId | null {
  if (view.mode === 'cpu_only') return 'nomic-cpu';
  const label = view.gpuSpace.split('@')[0]!;
  if (label === DEFAULT_NOMIC_GPU_SPACE) return platform === 'win32' ? 'nomic-gpu' : null;
  // Exact, as activation resolves it: a space ID with another manifest suffix is not this catalogue's (audit M09c).
  const model = llamaModelForSpace(view.gpuSpace);
  if (!model) return null;
  const size = model.modelName.slice('Qwen3-Embedding-'.length).toLowerCase();
  return `qwen3-${size}-${view.provider === 'llamacpp-vulkan' ? 'vulkan' : 'cuda'}` as SetupOptionId;
}
/** The same calls, in the same order, as config.ts:845-852. */
export function simulateSelection(layers: EmbeddingConfigLayers, facts: DefaultSelectionFacts | undefined): SelectionView {
  const { platform } = layers;
  const modeLayers = { global: layers.global, custom: layers.custom, project: layers.project, brokerEnabled: layers.brokerEnabled, platform };
  const initial = resolveEmbeddingMode(modeLayers);
  const read = shouldReadGpuFacts(platform, initial) ? facts : undefined;
  const defaults = defaultEmbeddingSelection(platform, read);
  const mode = resolveEmbeddingMode({ ...modeLayers, defaultSelection: defaults });
  const { selection, gpuSpaceExplicit } = resolveEmbeddingSpaceSelectionDetail({ global: layers.global, custom: layers.custom }, platform, defaults);
  const modeFile = mode.source === 'custom' && layers.customPath ? layers.customPath : layers.globalPath;
  const spaceFile = layers.custom && Object.hasOwn(layers.custom, 'embedding_gpu_space') && layers.customPath ? layers.customPath : layers.globalPath;
  const view = { mode: mode.mode, gpuSpace: selection.gpuSpace, spaceExplicit: gpuSpaceExplicit,
    ...(defaults.launchSelection ? { provider: defaults.launchSelection.provider } : {}),
    modeKey: mode.key, modeSource: mode.source, modeFile, spaceFile };
  return { ...view, option: optionForSelection(view, platform) };
}
function applyEdits(layers: EmbeddingConfigLayers, edits: readonly ConfigEdit[]): EmbeddingConfigLayers {
  const edit = (layer: Readonly<Record<string, unknown>> | null, path: string | null) => {
    const own = edits.filter(e => e.file === path);
    if (!own.length) return layer;
    const next: Record<string, unknown> = { ...(layer ?? {}) };
    for (const e of own) { if (e.value === undefined) delete next[e.key]; else next[e.key] = e.value; }
    return next;
  };
  // The global and custom layers can be one file (a v2 home whose OPENCODE_CONFIG_DIR is its global config).
  return { ...layers, global: edit(layers.global, layers.globalPath), custom: edit(layers.custom, layers.customPath) };
}
function cudaPreview(facts: DefaultSelectionFacts | undefined, platform: string, card: { name: string; totalMiB: number }, nowMs: number): DefaultSelectionFacts {
  const base: DefaultSelectionFacts = facts ?? { platform: platform as 'win32' | 'linux', recordPath: '', machineId: null, bootId: null,
    record: { state: 'no_measurement' }, lastCheck: null };
  const device: DetectedGpuDevice = { backend: 'CUDA', index: 0, name: card.name, vendor: 'NVIDIA', deviceType: 'discrete', totalMiB: card.totalMiB };
  return { ...base, record: { state: 'ok', value: { schema: GPU_DETECTION_SCHEMA, machineId: base.machineId ?? '0'.repeat(32),
    devices: [device], measuredAtMs: nowMs, measuredBootId: base.bootId ?? ZERO_BOOT, measuredBuild: `${LLAMA_CPP_BUILD.tag}-${LLAMA_CPP_BUILD.commit}` } } };
}
const realCuda0 = (facts?: DefaultSelectionFacts) => facts?.record.state === 'ok' ? cuda0Device(facts.record.value) : undefined;
const vulkanRecord = (facts?: DefaultSelectionFacts) => facts?.vulkanRecord?.state === 'ok' ? facts.vulkanRecord.value : null;
const isNvidia = (d: DetectedGpuDevice) => /nvidia/i.test(`${d.vendor ?? ''} ${d.name ?? ''}`);

/** The smallest named edits that make a selection need `target`, or a reason none exists. */
function editsFor(target: SetupOption, after: SelectionView, layers: EmbeddingConfigLayers,
  facts: DefaultSelectionFacts | undefined): { edits: ConfigEdit[] } | { blocked: string } {
  const edits: ConfigEdit[] = [];
  if (target.id === 'nomic-cpu') {
    edits.push({ file: after.modeFile, key: after.modeKey, value: 'cpu' });
    return { edits };
  }
  let view = after;
  if (after.mode === 'cpu_only') {
    const sets = (layer: Readonly<Record<string, unknown>> | null) => layer?.[after.modeKey] === 'cpu';
    if (sets(layers.global)) edits.push({ file: layers.globalPath, key: after.modeKey });
    if (layers.customPath && layers.customPath !== layers.globalPath && sets(layers.custom)) edits.push({ file: layers.customPath, key: after.modeKey });
    if (!edits.length) return { blocked: 'SAMS resolves processor mode on this computer, and no configuration key sets it' };
    // GPU facts are read only once the processor key is gone (mode.ts:15-19): the space follows from that view.
    view = simulateSelection(applyEdits(layers, edits), facts);
  }
  const label = target.id === 'nomic-gpu' ? DEFAULT_NOMIC_GPU_SPACE : target.label!;
  if (optionForSelection(view, layers.platform) !== target.id && view.gpuSpace !== label) {
    edits.push({ file: view.spaceFile, key: 'embedding_gpu_space', value: label });
  }
  return { edits };
}

/** Case, spacing and a leading "NVIDIA" differ between CUDA's device names and nvidia-smi's; nothing else is assumed. */
export const normalizeGpuName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ').replace(/^nvidia /, '');
function analyse(option: SetupOption, machine: PlanMachine, layers: EmbeddingConfigLayers | null): PlannedOption {
  const { platform } = machine, notes: string[] = [];
  const install = machine.installed.get(option.id) ?? { state: 'absent' as const, files: [], missingBytes: sumBytes(optionFiles(option)) };
  const sizes = sizing(option, machine, install);
  const base = { id: option.id, option, install, ...sizes, edits: [] as ConfigEdit[] };
  const unavailable = (reason: string): PlannedOption => ({ ...base, unavailable: reason, outcome: 'blocked', notes });
  const cuda0 = realCuda0(machine.facts), vulkan = vulkanRecord(machine.facts);
  // A real CUDA0 record governs which card the floors apply to; nvidia-smi's index 0 is only a preview (audit M09).
  // With a CUDA0 record the floors apply to the nvidia-smi card that uniquely matches its name (normalized
  // conservatively); when none or several match, the card's floors are unknown and detection decides (audit R2-03).
  const smi0 = machine.nvidia?.find(card => card.index === 0);
  const same = (a: string, b: string) => normalizeGpuName(a) === normalizeGpuName(b);
  const matches = cuda0?.name ? (machine.nvidia ?? []).filter(card => same(card.name, cuda0.name!)) : [];
  const card0 = cuda0 ? (matches.length === 1 ? matches[0] : undefined) : smi0;
  let factsAfter: DefaultSelectionFacts | undefined = machine.facts, pending: string | null = null;
  // The shared v2 service embeds only through the broker: nothing is offered under embedding_broker_enabled false.
  if (layers && !layers.brokerEnabled) {
    return { ...base, outcome: 'blocked', blocked: 'embedding_broker_enabled is false; the shared OpenCode v2 service runs embeddings only through the broker', notes };
  }

  if (option.kind === 'qwen' || option.id === 'vulkan-measure') {
    const provider = option.engine!.provider;
    if (provider === 'llamacpp-cuda') {
      if (card0?.computeCapability != null && card0.computeCapability < LLAMA_CPP_CUDA_FLOORS.minComputeCapability) {
        return unavailable(`cuda_architecture: this NVIDIA card has compute capability ${card0.computeCapability}; the pinned CUDA 13 build has no code below ${LLAMA_CPP_CUDA_FLOORS.minComputeCapability}`);
      }
      if (card0?.driverMajor != null && card0.driverMajor < LLAMA_CPP_CUDA_FLOORS.minDriver) {
        return unavailable(`driver_too_old: NVIDIA driver ${card0.driver}; CUDA 13 needs ${LLAMA_CPP_CUDA_FLOORS.minDriver} or later`);
      }
      if (card0?.computeCapability != null && !LLAMA_CPP_CUDA_FLOORS.compiledCapabilities.includes(card0.computeCapability)
        && (card0.driverMajor ?? 0) < LLAMA_CPP_CUDA_FLOORS.ptxDriver) {
        notes.push(`This card runs the engine's PTX code, which NVIDIA says needs a driver of CUDA 13.4's branch: update to R${LLAMA_CPP_CUDA_FLOORS.ptxDriver} or later first; detection and the first model start decide.`);
      }
      if (platform === 'linux') {
        const linux = machine.linux;
        if (linux?.systemConfig !== 'absent') return unavailable(`system_config: ${linuxGpuSetupAction('system_config')}`);
        if (linux.glibc != null && linux.glibc < GLIBC_FLOOR) return unavailable(`system_libraries: ${linuxGpuSetupAction('runtime_library')}`);
        notes.push('Only the engine\'s own start can confirm GLIBCXX_3.4.32, libgomp1, OpenSSL 3 and the NVIDIA driver library.');
        if (linux.wsl) notes.push('Under WSL each start needs the model\'s whole memory requirement free on the GPU, Windows-side use included.');
      }
      if (!cuda0 && vulkan && !vulkan.devices.some(isNvidia) && !card0) return unavailable('no NVIDIA card: Vulkan detection lists none and nvidia-smi read none');
      if (cuda0) factsAfter = machine.facts;
      else if (card0) factsAfter = cudaPreview(machine.facts, platform, card0, machine.nowMs);
      else pending = 'nvidia-smi could not read the card; detection after the engine install decides';
    } else if (option.id === 'vulkan-measure') {
      if (cuda0) {
        const currentBoot = machine.facts?.record.state === 'ok' && machine.facts.record.value.measuredBootId === machine.facts.bootId;
        if (!currentBoot) return unavailable('a CUDA0 detection record makes the backend CUDA, so a Vulkan measurement would change nothing');
        return { ...base, outcome: 'blocked', blocked: 'a current-boot CUDA0 detection record prevents Vulkan measurement (gpu-detection.ts:74-81)', notes };
      }
      if (card0) return unavailable('this computer has an NVIDIA card, which uses the CUDA options');
      if (vulkan) return unavailable('Vulkan detection has already measured this computer');
      return { ...base, outcome: layers ? 'measurement_pending' : 'provision_only', notes: ['Installs only the Vulkan engine and measures; check then offers what the measurement allows.'] };
    } else {
      if (cuda0) return unavailable('a CUDA0 detection record makes the backend CUDA, so Vulkan options are not offered');
      // With no CUDA0 record a real Vulkan measurement governs, as activation selects it, even beside an NVIDIA card.
      if (card0 && !vulkan) return unavailable('this computer has an NVIDIA card, which uses the CUDA options');
      if (!vulkan) pending = 'run vulkan-measure first, or install this option and let its detection decide';
      else if (!vulkan.devices.some(d => d.backend === 'Vulkan' && d.deviceType !== 'integrated' && !isNvidia(d))) {
        return unavailable('Vulkan detection found no discrete non-NVIDIA card (integrated graphics are not a Qwen candidate: Vulkan reports shared system memory as their memory, and the integrated GPU tested was slower than nomic on the processor)');
      }
    }
    // Capacity and admission are the code's own rules (requiredLlamaTotalMiB; BINDING_ADMISSIONS).
    if (option.kind === 'qwen') {
      const model = llamaModelForSpace(option.label!)!;
      if (!llamaModelEnabled(model) || !bindingAdmitted(llamaBindingFor(platform, provider), model.label)) {
        return unavailable(`this build has not admitted ${model.label} on this platform and backend`);
      }
      const device = provider === 'llamacpp-cuda' ? (factsAfter?.record.state === 'ok' ? cuda0Device(factsAfter.record.value) : undefined)
        : [...(vulkan?.devices ?? [])].filter(d => d.deviceType !== 'integrated' && !isNvidia(d)).sort((a, b) => b.totalMiB - a.totalMiB)[0];
      const need = requiredLlamaTotalMiB(1, platform, model.artifact.sha256);
      if (device && device.totalMiB < need) {
        return unavailable(`this card has ${device.totalMiB.toLocaleString('en-US')} MiB; ${model.label} needs ${need.toLocaleString('en-US')} MiB`);
      }
      notes.push('Setup cannot time a model before downloading it; the first start times one document and one query, and a too-slow card later selects a smaller tier.');
    }
  }
  if (!layers) return { ...base, outcome: 'provision_only', notes: [...notes, 'The CLI cannot see the service\'s configuration, so the outcome is not computed here.'] };
  if (!layers.brokerEnabled) {
    return { ...base, outcome: 'blocked', blocked: 'embedding_broker_enabled is false; the shared OpenCode v2 service runs embeddings only through the broker', notes };
  }
  if (pending) return { ...base, outcome: 'measurement_pending', notes: [...notes, pending] };
  if (option.id === 'nomic-cpu') notes.push('Processor mode is a separate vector space and the user\'s choice, never a remedy for a failing GPU.');
  const after = simulateSelection(layers, factsAfter);
  if (after.option === option.id) return { ...base, outcome: 'runs_by_default', notes };
  if (option.kind === 'qwen' && after.mode === 'gpu' && after.provider && after.provider !== option.engine!.provider) {
    return { ...base, outcome: 'blocked', blocked: 'detection chooses the backend; this computer\'s records select the other one', notes };
  }
  const found = editsFor(option, after, layers, factsAfter);
  if ('blocked' in found) return { ...base, outcome: 'blocked', blocked: found.blocked, notes };
  const edited = simulateSelection(applyEdits(layers, found.edits), factsAfter);
  if (edited.option === option.id) return { ...base, outcome: 'runs_after_edits', edits: found.edits, notes };
  return { ...base, outcome: 'blocked', blocked: 'no configuration change this setup can name makes SAMS select it here', notes };
}

/** Remaining download and disk, counting files already in M and downloads already in staging once (§3.2). */
function sizing(option: SetupOption, machine: PlanMachine, install: OptionInstall) {
  const missing = new Set(install.files.filter(f => f.state === 'missing').map(f => f.path));
  const engineFiles = option.engine?.files ?? [];
  const engineNeeded = install.files.length ? engineFiles.some(f => missing.has(f.path)) : engineFiles.length > 0;
  // Only staging this option's install would adopt counts (same plan digest, settled), keyed `<option>:<name>` (audit M08).
  const remaining = (source: { name: string; artifact: { bytes: number } }) =>
    Math.max(0, source.artifact.bytes - (machine.staged.get(`${option.id}:${source.name}`) ?? 0));
  const archives = engineNeeded ? option.engine!.archives : [];
  const models = option.models.filter(source => !install.files.length || missing.has(source.artifact.path));
  // Disk added: the engine members still missing, each regular file once (a Linux link adds no bytes).
  const engineAdded = engineFiles.filter(f => !LINUX_LINK_TARGETS.has(basename(f.path)) && (!install.files.length || missing.has(f.path)));
  const engineBytes = engineNeeded ? sumBytes(engineAdded) : 0, modelBytes = sumBytes(models.map(s => s.artifact));
  const transfer = archives.reduce((n, s) => n + remaining(s), 0) + models.reduce((n, s) => n + remaining(s), 0);
  // Engine phase, as the job guards it: the remaining archives (downloaded or copied) plus the WHOLE engine
  // reassembled in staging, each regular file once, whatever part of it M already holds (audit R2-02). The archives
  // are deleted before the model phase, which needs the remaining model bytes beside the engine members placed.
  // Each phase leaves 1 GiB free. diskBytes is the final growth, a separate figure.
  // The adopted staging's assembled root and extraction are cleared before that budget, so they count as free.
  const reclaim = machine.staged.get(`${option.id}:reclaim`) ?? 0;
  const enginePhase = engineNeeded ? Math.max(0, archives.reduce((n, s) => n + remaining(s), 0) + engineRegularBytes(option.engine!) - reclaim) : 0;
  // The cleared staging stays free through the model phase too (final delta audit, R2-02).
  const modelPhase = Math.max(0, engineBytes + models.reduce((n, s) => n + remaining(s), 0) - (engineNeeded ? reclaim : 0));
  // Gated on the work the job does, not the final growth: a missing Linux alias adds no bytes but rebuilds the engine.
  return { downloadBytes: machine.from ? 0 : transfer, diskBytes: engineBytes + modelBytes,
    requiredFreeBytes: engineNeeded || models.length ? Math.max(enginePhase, modelPhase) + GIB : 0 };
}

export function buildPlan(machine: PlanMachine, layers: EmbeddingConfigLayers | null): SetupPlan {
  const options = setupOptions(machine.platform, machine.arch).map(option => analyse(option, machine, layers));
  const current = layers ? simulateSelection(layers, machine.facts) : null;
  const notes: string[] = [];
  if (!options.length) {
    return { machine, current, options, recommendation: null, notes,
      why: 'Semantic search is unavailable on this platform: the embedding broker supports Windows and Linux x86-64 only.' };
  }
  const runs = (o: PlannedOption) => !o.unavailable && o.outcome === 'runs_by_default';
  const byId = (id: SetupOptionId) => options.find(o => o.id === id);
  const qwen = options.find(o => o.option.kind === 'qwen' && runs(o));
  const measure = byId('vulkan-measure');
  let recommendation: SetupOptionId | null = null, alternative: SetupOptionId | undefined, why: string;
  if (qwen) { recommendation = qwen.id; why = `SAMS selects ${qwen.option.label} by default on this computer after it.`; }
  else if (measure && !measure.unavailable && measure.outcome !== 'blocked') {
    recommendation = 'vulkan-measure'; alternative = byId('nomic-gpu') ? 'nomic-gpu' : undefined;
    why = 'No CUDA0 or Vulkan measurement exists: measuring with the small Vulkan engine shows whether a Qwen model can run; nomic on the GPU is what SAMS uses if nothing is measured.';
  } else {
    const nomic = (['nomic-gpu', 'nomic-cpu'] as const).map(byId).find(o => o && runs(o));
    if (nomic) { recommendation = nomic.id; why = nomic.id === 'nomic-cpu' ? 'SAMS resolves processor mode on this computer.' : 'SAMS selects nomic on the GPU by default on this computer.'; }
    else { why = 'No option runs by default here; choose one whose outcome names the change it needs, or resolve what blocks it.'; }
  }
  const pending = options.filter(o => !o.unavailable && o.outcome === 'measurement_pending' && o.option.kind === 'qwen');
  if (!qwen && pending.length && recommendation !== 'vulkan-measure') {
    notes.push('A Qwen option is measurement-pending: its own detection, after the engine install, decides what runs.');
  }
  if (current?.spaceExplicit) notes.push(`embedding_gpu_space is set (${current.gpuSpace}) in ${current.spaceFile}: it holds the space whatever detection says; changing models means changing that key, which is the user's decision.`);
  return { machine, current, options, recommendation, ...(alternative ? { alternative } : {}), why, notes };
}
