/** CP-stm-106: content-free read/status/start descriptions. These helpers never start a service. */
import type { EmbeddingAttribution, EmbeddingProvider, MeaningSkipped, SemanticUnavailableInfo } from '../types.js';
import { getEmbeddingAvailability, getSemanticUnavailableInfo } from '../core/embedding-health.js';
import { loadGpuRecoverySnapshot } from './broker/failure-record.js';
import { spaceFromAttribution, VECTOR_REASON_PHRASES, labelFor } from './vector-space.js';
import { defaultEmbeddingSelection, timingForGpuTier, type DefaultSelectionFacts, type DefaultSelectionSnapshot } from './default-selection.js';
import { LLAMA_MODELS, llamaModelEnabled, llamaModelForSpace } from './llama-models.js';
import { gpuTimingFile } from './gpu-timing.js';
import { dirname, join } from 'node:path';

type ObservedProvider = EmbeddingProvider & {
  readonly lastProducedAttribution?: EmbeddingAttribution | null;
  readonly embeddingModeConflict?: boolean;
  servedBinding?: () => string | null;
};
export const GPU_ATTENTION_ACTION = 'Lead agent: follow the setup action in sams_status. Other agents: continue, and note words-only search in your reports. Do not kill brokers or switch to CPU as a remedy.';
export const WORD_ONLY_CUE = 'Words-only searches can miss paraphrases. Try specific terms, titles or IDs, or search again after meaning search returns, before concluding something is absent.';
/** CP-stm-108 C18: the query miss `input_too_long` (2.2.5, S8). */
export const QUESTION_TOO_LONG = 'this question is too long or dense for meaning search; shorten it before concluding something is absent';

export function providerVectorSpace(provider: EmbeddingProvider | null) {
  const value = provider as ObservedProvider | null;
  return value ? spaceFromAttribution(value.lastProducedAttribution, value.dimensions, value.modelId) : null;
}

export function providerRecoveryView(provider: EmbeddingProvider | null) {
  const value = provider as ObservedProvider | null;
  const mode = value?.embeddingMode ?? 'gpu';
  const modeConflict = value?.embeddingModeConflict === true;
  const snapshot = mode === 'gpu' && !value?.platformUnavailable && value?.brokerRuntimeDirectory
    ? loadGpuRecoverySnapshot(value.brokerRuntimeDirectory) : null;
  const health = getEmbeddingAvailability();
  const observed = providerVectorSpace(provider);
  const state = mode === 'cpu_only' || value?.platformUnavailable
    ? 'not_applicable' as const
    : observed && health.available ? 'serving' as const
      : snapshot?.state ?? (!health.available && health.reason === 'terminal_device_loss' ? 'needs_attention' as const : 'not_started' as const);
  return { mode, source: value?.embeddingModeSource ?? 'default', anomaly: value?.embeddingModeAnomaly,
    modeConflict, state, snapshot, observedSpace: observed };
}

/** No time or fingerprint of any kind crosses into the search-output object. */
export function semanticUnavailableFor(provider: EmbeddingProvider | null,
  view = providerRecoveryView(provider)): SemanticUnavailableInfo | undefined {
  if (provider?.platformUnavailable) return undefined; // local nomic platform fact, never a computer-wide outage
  const base = getSemanticUnavailableInfo()
    ?? (provider?.startRefusal ? { reason: 'broker_cannot_start' as const, scope: 'local_project' as const }
      : provider?.localUnavailable ? { reason: provider.localUnavailable.reason, scope: 'local_project' as const }
        : provider?.startup_detail || view.modeConflict ? { reason: 'broker_unavailable' as const, scope: 'local_project' as const }
          : undefined);
  if (!base) return undefined;
  const gpu = !view.modeConflict && (view.state === 'recovering' || view.state === 'needs_attention')
    ? { state: view.state } : undefined;
  const action = base.reason === 'terminal_device_loss' ? 'Replace the affected OpenCode process; this in-process fault does not recover automatically.'
    : view.modeConflict ? 'Close the windows running the other embedding mode, then retry.'
    : view.state === 'needs_attention' ? GPU_ATTENTION_ACTION : provider?.setup_action;
  return { ...base, ...(gpu ? { gpu } : {}),
    ...(provider?.startup_detail ? { startup_detail: provider.startup_detail } : {}),
    ...(action ? { setup_action: action } : {}) };
}

export function withSemanticUnavailable<T extends object>(result: T, provider: EmbeddingProvider | null): T {
  const view = providerRecoveryView(provider);
  const info = semanticUnavailableFor(provider, view);
  const extra = { ...(info ? { semantic_unavailable: info } : {}),
    ...(view.modeConflict && !(result as { meaning_skipped?: unknown }).meaning_skipped
      ? { meaning_skipped: { reason: 'mode_conflict' as const } } : {}) };
  const annotated = Object.keys(extra).length ? (Array.isArray(result) ? { results: result, ...extra } : { ...result, ...extra }) : result;
  const cue = meaningCue(annotated);
  return (cue ? { ...annotated, note: [(annotated as { note?: string }).note, cue].filter(Boolean).join(' ') } : annotated) as T;
}

/** Clause for the existing composed page note, not a second competing note field. */
export function meaningCue(result: unknown, provider: EmbeddingProvider | null = null): string | undefined {
  const value = result as { meaning_skipped?: MeaningSkipped; semantic_unavailable?: SemanticUnavailableInfo;
    sources?: { searched?: Array<{ project: string; meaning?: { status: string; reason: keyof typeof VECTOR_REASON_PHRASES } }> } };
  const clauses: string[] = [];
  if (value.meaning_skipped) {
    const skipped = value.meaning_skipped;
    // CP-stm-108 C18: a question the model refused for its length is the agent's to shorten, not a service fault.
    const phrase = skipped.reason === 'query_embedding_missed' && skipped.detail === 'input_too_long'
      ? QUESTION_TOO_LONG : VECTOR_REASON_PHRASES[skipped.reason];
    clauses.push(skipped.partial ? `Meaning matching covered only part of this project's vectors (${skipped.reason}: ${phrase}).`
      : `${skipped.reason === 'query_embedding_missed' ? 'Meaning search was unavailable for this query only' : 'This project was searched by words only'} (${skipped.reason}${skipped.detail ? `: ${skipped.detail}` : ''}; ${phrase}).`);
  } else if (value.semantic_unavailable) clauses.push('Meaning search is unavailable in this window; these results do not establish that paraphrases are absent.');
  for (const remote of value.sources?.searched ?? []) if (remote.meaning) {
    clauses.push(`${remote.project}: meaning ${remote.meaning.status} (${remote.meaning.reason}: ${VECTOR_REASON_PHRASES[remote.meaning.reason]}).`);
  }
  // CP-stm-132 C: session_search searches other projects' sessions by words only (host/v2/session-index-search.ts).
  const remoteSessions = (result as { words_only_projects?: unknown }).words_only_projects;
  const names = Array.isArray(remoteSessions) ? remoteSessions.filter((name): name is string => typeof name === 'string' && name !== '') : [];
  if (names.length) clauses.push(`Sessions of ${names.length > 3 ? `${names.length} other projects` : listWords(names)} were searched `
    + "by words only; meaning search, when available, covers this project's sessions only.");
  return clauses.length ? `${clauses.join(' ')} ${WORD_ONLY_CUE}` : undefined;
}

/** Source is the runtime Date/its own UTC offset, not a remembered seasonal offset. */
export function localOffsetTime(value: string | number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'time unavailable';
  const offset = -date.getTimezoneOffset();
  const shifted = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${shifted}${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
}

export function startEmbeddingNotice(selectedAt: string, provider: EmbeddingProvider | null,
  failure: MeaningSkipped | SemanticUnavailableInfo | { covered: number; total: number }): string {
  const view = providerRecoveryView(provider);
  const at = localOffsetTime(selectedAt);
  let report: string;
  if ('covered' in failure) {
    report = `Meaning matching at session start covered ${failure.covered} of ${failure.total} listable entries; the other ${failure.total - failure.covered} have no usable vector and could not be listed as matches. sams_search can still find them by words.`;
  } else if (failure.reason === 'query_embedding_missed') {
    report = `Meaning matching at session start (${at}) was unavailable for this opening message only (${(failure as MeaningSkipped).detail ?? 'refused'}). Search again before concluding something is absent.`;
  } else if (view.state === 'recovering' || view.state === 'needs_attention') {
    const since = view.snapshot?.record?.incidentStartedAtMs ?? view.snapshot?.pendingFailure?.markedAtMs;
    report = `Embedding service at session start (${at}): GPU down${since !== undefined ? ` since ${localOffsetTime(since)}` : ''}, ${view.state === 'needs_attention' ? 'needs attention; lead agent: see sams_status setup action' : 'retrying automatically'}. State and file searches match words only while the GPU is down.`;
  } else {
    const reason = failure.reason;
    const phrase = reason in VECTOR_REASON_PHRASES ? VECTOR_REASON_PHRASES[reason as keyof typeof VECTOR_REASON_PHRASES] : 'see sams_status';
    report = `Meaning matching at session start (${at}) was skipped (${reason}: ${phrase}). This start's similar-entries lane was unavailable; searches may match words only.`;
  }
  return `${report} This line does not update after session start; sams_status shows the current service state.`;
}

// ─── CP-stm-108 C18: the reason texts of 2.14, as amended by §12 ─────────────
// Rules (2.14): name the model and the consumers affected; never call one model's failure "the GPU"; disclose every
// words-only condition; never present a change of model as an outage remedy. Computer-wide conditions wrap their
// lead-agent instruction in computerWideAction; window and project conditions state theirs where they occur.

export type ConsumerName = 'entries' | 'files' | 'sessions';
export const CONSUMER_NAMES: Readonly<Record<'state' | 'files' | 'sessions', ConsumerName>> =
  Object.freeze({ state: 'entries', files: 'files', sessions: 'sessions' });
const ROW_NOUNS: Readonly<Record<ConsumerName, readonly [string, string]>> = Object.freeze({
  entries: ['entry', 'entries'], files: ['file chunk', 'file chunks'], sessions: ['session chunk', 'session chunks'] });
export function rowNoun(consumer: ConsumerName, n: number): string { return ROW_NOUNS[consumer][n === 1 ? 0 : 1]; }
/** The model agents see: a full space ID or label reduces to its model; a legacy family with no recorded space is nomic's. */
export function modelName(space: string | null | undefined): string {
  const label = (space ?? '').split('@')[0] ?? '';
  if (!label || label.startsWith('nomic-embed-text')) return 'nomic';
  const qwen = /^Qwen3-Embedding-(8B|4B|0\.6B)(?:\/|$)/.exec(label);
  if (qwen) return `Qwen3-${qwen[1]}`;
  return label;
}
export function listWords(items: readonly string[], conjunction = 'and'): string {
  return items.length <= 1 ? items[0] ?? '' : `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}
const count = (n: number) => n.toLocaleString('en-US');

/** The wrapper of every computer-wide condition (2.14): check for a prior report, record in the current project.
 * `subject` names what to search for (a GPU incident adds its start time). */
export function computerWideAction(instruction: string, subject = 'this condition on this computer'): string {
  return `Lead agent: first search SAMS across all projects (\`sams_search\` with \`cross_project: true\`) for an observation of ${subject}; `
    + 'if one exists, it has been reported, so record only a changed cause in the current project. Otherwise '
    + `${instruction}, and have state-manager record the observation in the current project.`;
}
/** §12.7: while a project keeps its nomic family (until the move off nomic is finalised), its searches use it whenever
 * the newer model cannot serve them; after finalisation they match words only. */
function movedProjects(model: string): string {
  if (process.platform === 'linux') return `Linux GPU mode has no nomic GPU fallback. Projects using an unavailable model search by words only here; no processor fallback runs.`;
  return `Projects still on nomic are unaffected. Projects already moved to the ${model} model search with their nomic vectors `
    + 'while those are kept (until the move off nomic is finalised on this computer), and by words only after that.';
}

/** Setup-refusal causes (llama-native.ts LlamaSetupCause) in the user's terms. */
export const MODEL_SETUP_CAUSES: Readonly<Record<string, string>> = Object.freeze({
  artifact: 'its model file differs from its record', sentinel: 'its reference check failed',
  tokenizer: 'its tokenizer check failed', settings: 'its settings differ', offload: 'the model did not load wholly onto the GPU',
  device: "this computer's GPU could not be read", missing_flag: 'this build lacks a required option',
  platform: "this computer's platform cannot run it",
  system_config: 'a system-wide llama.cpp configuration file exists at /etc/llama.cpp/config.ini, or its absence cannot be confirmed, or llama.cpp reported reading a configuration file',
  runtime_library: 'a required system library is missing or too old',
});
/** Closed setup guidance, shared by start refusals and the model-free detection check. No loader output escapes.
 * `causeStated`: the surrounding text already gives the cause (modelSetupRefusedText), so the guidance does not repeat it. */
export function linuxGpuSetupAction(cause?: string, causeStated = false): string {
  if (cause === 'system_config') return `${causeStated ? '' : `${MODEL_SETUP_CAUSES.system_config!.replace(/^a/, 'A')}. `}`
    + 'Leave llama.cpp configuration unchanged: it belongs to the system, other programs may rely on it, and SAMS never edits system files. '
    + 'If the user wants processor embeddings instead, they can choose processor mode, install its model if needed, and reopen OpenCode.';
  if (cause === 'runtime_library') return "Ask the user to supply glibc 2.38 or newer, GCC 13's C++ runtime (GLIBCXX_3.4.32) or newer, libgomp1 (or equivalent), OpenSSL 3 and an NVIDIA R580 or newer driver for CUDA 13, then reopen.";
  if (cause === 'device') return 'Ask the user to check the NVIDIA driver and device files. If /dev/nvidia-uvm is missing, ask the user to run sudo nvidia-modprobe -u -c=0 or enable the NVIDIA persistence service, then reopen. WSL uses /dev/dxg instead, and SAMS reads the shared GPU\'s free memory with /usr/lib/wsl/lib/nvidia-smi from the Windows NVIDIA driver; if that fails, ask the user to update the Windows driver.';
  if (cause === 'artifact') return 'The pinned llama-server and runtime files are missing or differ, or the llama.cpp engine folder holds another entry (llama.cpp loads libraries from there; links there may only name the pinned files beside them). Run sams_model_setup with check and discuss with the user reinstalling the files or moving the other entry out; device detection does not need the GGUF or a receipt.';
  if (cause === 'identity_unavailable') return 'The machine ID or kernel boot ID could not be read; check /etc/machine-id and /proc/sys/kernel/random/boot_id, then reopen.';
  if (cause === 'record_unwritable') return 'The computer-local detection record could not be saved; check access to its broker state directory, then reopen.';
  return 'The hardware check did not complete. Reopen after fixing the runtime or driver; a failed check never switches GPU mode to processor mode.';
}
/** model_setup_refused (2.2.5): binds this OpenCode process until a model file changes (broker/space-refusal.ts). */
export function modelSetupRefusedText(model: string, cause?: string): string {
  if (cause === 'binding_not_admitted' && model !== 'Qwen3-8B') return `This SAMS build has not yet enabled and admitted the ${model} binding. Meaning search in this model is unavailable until its setup and admission are complete; keyword search continues.`;
  if (cause === 'binding_not_admitted') return 'This SAMS build has not admitted an 8B binding for this computer. Meaning search with the 8B is unavailable on this computer until an update admits it; set embedding mode to processor to use meaning search meanwhile.';
  // CP-stm-097 B §8.2: missing or different model or engine files are this computer's setup, not a SAMS observation.
  if (cause === 'artifact') return `The ${model} embedding service refused to start: its model or engine files are missing or differ from SAMS's pinned files, or its engine folder holds another entry. Keyword search continues. ${movedProjects(model)} Run sams_model_setup with check and discuss installing this model with the user; if check reports different files at a pinned path, or another entry in the engine folder, the user decides whether to move them aside.`;
  const why = process.platform === 'linux' && cause === 'artifact' ? 'a model or runtime artifact cannot be verified'
    : cause ? MODEL_SETUP_CAUSES[cause] : undefined;
  return `The ${model} embedding service refused to start${why ? `: ${why}` : ''}. Retrying will not fix it; SAMS tries `
    + `again only after OpenCode restarts or a model file is replaced. ${movedProjects(model)} `
    + (process.platform === 'linux' && ['system_config', 'runtime_library', 'device', 'artifact'].includes(cause ?? '') ? `${linuxGpuSetupAction(cause, !!why)} ` : '')
    + computerWideAction(`tell the user ${why ? 'this cause' : `that the ${model} service refused to start`} (do not edit model files or SAMS configuration)`);
}
/** insufficient_gpu_memory (§12.5 S6): total memory below the binding's need; no free-memory class. */
export function insufficientGpuMemoryText(model: string, totalMiB?: number, needMiB?: number): string {
  if (process.platform === 'linux') return `This computer's GPU${totalMiB ? ` (${count(totalMiB)} MiB)` : ''} cannot hold the ${model} model`
    + `${needMiB ? ` (it needs about ${count(needMiB)} MiB; a provisional Linux estimate)` : ''}, so no project starts moving to it here. `
    + `${movedProjects(model)} Choosing processor mode (cpu on the computer's controlling key, embedding_broker_execution_provider or embedding_device; webgpu means GPU mode on Linux) is the user's model decision, not an outage remedy. `
    + computerWideAction('tell the user');
  return `This computer's GPU${totalMiB ? ` (${count(totalMiB)} MiB)` : ''} cannot hold the ${model} model`
    + `${needMiB ? ` (it needs about ${count(needMiB)} MiB with nomic loaded beside it${Object.values(LLAMA_MODELS).some(row => row.friendlyName === model && row.memoryProvenance.kind === 'derived-provisional') ? '; provisional derivation' : ''})` : ''}, so no project starts moving to it here. `
    + `${movedProjects(model)} Choosing nomic for this computer (\`embedding_gpu_space\` in global configuration) is the user's decision. `
    + computerWideAction('tell the user');
}

/** One line for the running immutable selection, plus current-check/pending-change qualifications. */
export function defaultSelectionStatusText(snapshot: DefaultSelectionSnapshot, current: DefaultSelectionFacts = snapshot.facts,
  effective?: { readonly mode?: string; readonly modeSource?: string; readonly modeKey?: string; readonly gpuSpace?: string;
    readonly gpuSpaceExplicit?: boolean }): string {
  const basis = snapshot.selection.basis, platform = snapshot.facts.platform ?? 'linux';
  const os = platform === 'win32' ? 'Windows' : 'Linux', model = modelName(snapshot.selection.gpuSpace);
  const needModel = basis.kind === 'gpu_below_need' ? Object.values(LLAMA_MODELS).filter(llamaModelEnabled).sort((a, b) => a.bytes - b.bytes)[0]
    : llamaModelForSpace(snapshot.selection.gpuSpace);
  const needQualification = platform === 'linux' ? ' (provisional Linux estimate)'
    : needModel?.memoryProvenance.kind === 'derived-provisional' ? ' (provisional derivation)' : '';
  let line: string;
  switch (basis.kind) {
    case 'platform': return 'Default selection follows the platform.';
    case 'no_measurement': line = platform === 'linux' ? 'Linux default: processor mode with nomic; no CUDA0 measurement yet.'
      : 'Windows default: GPU mode with nomic; GPU capability is not yet resolved.'; break;
    case 'record_unreadable': line = `${os} default: GPU mode with ${model}; at this process start, unreadable detection record ${basis.path}. Capability is unresolved, so SAMS has not inferred processor mode. Deleting this record resets detection; reopen after fixing its access or choosing an explicit computer mode.`; break;
    case 'gpu_unadmitted':
      line = `${os} default: processor mode with nomic; no fitting GPU tier is enabled and admitted in this build`
        + `${basis.totalMiB === undefined ? ' (GPU capacity is unresolved)' : ` (${count(basis.totalMiB)} MiB detected)`}.`
        + (basis.models?.length ? ` Fitting tiers: ${basis.models.map(row => `${modelName(row.model)} ${row.reason}`).join(', ')}.` : '');
      break;
    case 'gpu_below_need': line = `${os} default: processor mode with nomic; detected GPU capacity ${count(basis.totalMiB)} MiB is below the smallest enabled tier's need of ${count(basis.needMiB)} MiB${needQualification}, measured ${localOffsetTime(basis.measuredAtMs)}.`; break;
    case 'integrated_only': line = `${os} default: processor mode with nomic; only integrated graphics were detected (not a Qwen candidate: shared memory, slower than the processor), measured ${localOffsetTime(basis.measuredAtMs)}.`; break;
    case 'detected_gpu':
      line = `${os} default: GPU mode with ${model}; ${basis.backend ?? 'CUDA'}${basis.deviceIndex ?? 0}`
        + `${basis.deviceName ? ` (${basis.deviceName})` : ''} has ${count(basis.totalMiB)} MiB against a need of ${count(basis.needMiB)} MiB${needQualification}, measured ${localOffsetTime(basis.measuredAtMs)}.`;
      if (basis.lowered?.length) line += ` Timing lowered the tier past ${basis.lowered.join(', ')}.`;
      if (basis.backend === 'Vulkan') line += ' Vulkan is supported, not optimized; correctness and timing are checked on this card, not established for every device or driver. Its free-memory figure is a per-process OS budget that can omit other programs\' GPU use. A load can still fail with a GPU memory incident; meaning search pauses, with no CPU fallback.';
      break;
  }
  const backend = basis.kind === 'detected_gpu' ? basis.backend ?? 'CUDA' : 'CUDA';
  const currentRecord = backend === 'Vulkan' ? current.vulkanRecord : current.record;
  const check = backend === 'Vulkan' ? current.vulkanLastCheck : current.lastCheck;
  const latestMeasurement = currentRecord?.state === 'ok' ? currentRecord.value.measuredAtMs
    : basis.kind === 'detected_gpu' ? basis.measuredAtMs : 0;
  if (basis.kind === 'detected_gpu' && check && current.bootId && check.bootId === current.bootId
    && check.atMs >= latestMeasurement && check.outcome !== 'measured') line += ` Last known capable; not currently observed (${check.outcome}). `
      + (platform === 'linux' ? linuxGpuSetupAction(check.cause) : 'A failed hardware check keeps the recorded capability; it does not switch a running process to the processor.');
  const next = defaultEmbeddingSelection(platform, current);
  if (basis.kind === 'detected_gpu') {
    const row = llamaModelForSpace(snapshot.selection.gpuSpace);
    const timing = row && timingForGpuTier(platform, current, { backend, index: basis.deviceIndex ?? 0,
      name: basis.deviceName ?? null, vendor: null, deviceType: null, totalMiB: basis.totalMiB }, row.artifact.sha256);
    line += timing ? ` This card's timing is ${timing.verdict === 'too_slow' ? 'too slow' : 'fast enough'}: query ${Math.round(timing.queryMs)} / ${timing.queryBarMs} ms, document ${Math.round(timing.documentMs)} / ${timing.documentBarMs} ms.`
      : basis.deviceName === null ? ' This saved detection has no device name, so timing cannot be matched until hardware detection measures again.'
        : ' No matching timing verdict is recorded yet; the existing self-checks take it at a model start.';
    if (row) line += ` Timing is once per engine build; deleting ${join(dirname(snapshot.facts.recordPath), gpuTimingFile(backend, row.artifact.sha256))} resets it for the next model start.`;
    if (basis.slow || next.basis.kind === 'detected_gpu' && next.basis.slow && next.gpuSpace === snapshot.selection.gpuSpace)
      line += ' Even the smallest eligible GPU tier was too slow; it is kept, so fills may time out and retry. The user can explicitly select cpu on the computer mode key (embedding_broker_execution_provider, or embedding_device for in-process mode).';
  }
  if (next.mode !== snapshot.selection.mode || next.gpuSpace !== snapshot.selection.gpuSpace
    || next.basis.kind === 'detected_gpu' && basis.kind === 'detected_gpu'
      && (next.basis.backend !== basis.backend || next.basis.deviceIndex !== basis.deviceIndex || next.basis.deviceName !== basis.deviceName)) {
    const recordsSelect = ` The current records select a ${next.mode === 'gpu' ? `GPU/${modelName(next.gpuSpace)}` : 'processor/nomic'} default`;
    // Explicit computer settings hold what they name, whatever detection now selects: embedding_gpu_space the space at a
    // GPU-mode start, the mode key the mode. A change neither holds still takes effect at the next start.
    const modeHeld = ['global', 'custom'].includes(effective?.modeSource ?? '');
    const runningMode = effective?.mode ?? snapshot.selection.mode;
    const nextMode = modeHeld ? effective?.mode ?? next.mode : next.mode;
    const held = nextMode === runningMode && (runningMode === 'gpu' ? !!effective?.gpuSpaceExplicit : modeHeld);
    line += held
      ? `${recordsSelect}, but the explicit ${runningMode === 'gpu' ? `embedding_gpu_space setting keeps the effective space, ${effective?.gpuSpace ?? snapshot.selection.gpuSpace}`
        : `${effective?.modeKey ?? 'computer mode key'} setting keeps processor mode`}, so no detection-driven move happens.`
      : `${recordsSelect}; that change takes effect at the next start (a SAMS process/plugin start, not a new chat). A tier change re-embeds unpinned projects in the background.`;
  }
  if ((effective?.mode ?? snapshot.selection.mode) === 'cpu_only') line += ' Existing GPU-space projects are not re-spaced automatically; they match words until explicitly re-spaced for the processor.';
  const modeOverride = effective?.mode && effective.mode !== snapshot.selection.mode && ['global', 'custom'].includes(effective.modeSource ?? '');
  const defaultId = llamaModelForSpace(snapshot.selection.gpuSpace)?.spaceId;
  const spaceOverride = effective?.gpuSpace && effective.gpuSpace !== snapshot.selection.gpuSpace && effective.gpuSpace !== defaultId;
  if (modeOverride || spaceOverride) {
    const keys = [modeOverride ? effective?.modeKey ?? 'computer mode key' : null, spaceOverride ? 'embedding_gpu_space' : null].filter(Boolean).join(' and ');
    const space = effective?.mode === 'cpu_only' ? labelFor('cpu/q8')! : effective?.gpuSpace ?? snapshot.selection.gpuSpace;
    line += ` The detected default is overridden by the explicit ${keys} setting; effective space: ${space}.`;
  }
  return line;
}

/** space_unavailable_here's variants (2.14): window and project conditions, so not wrapped. `fallback`: this project keeps
 * a nomic family this computer can read, which its searches use instead (§12.7). */
// 'window': this window's provider carries no 8B broker context although broker, mode and platform allow one
// (spaceServableHere's space_unavailable_here with none of the other causes).
export type UnavailableHere = 'broker_disabled' | 'cpu_only' | 'platform' | 'window';
export function spaceUnavailableText(variant: UnavailableHere, model: string, consumers: readonly ConsumerName[], fallback: boolean): string {
  const who = `This project's ${listWords(consumers)}`;
  const meanwhile = fallback ? "Their searches use this project's nomic vectors meanwhile." : 'Their searches match words only here.';
  switch (variant) {
    case 'broker_disabled':
      return `${who} use the ${model} model, which runs only in the embedding broker; this window runs without it (configuration). `
        + `${meanwhile} Lead agent: tell the user; re-enabling the broker is the user's decision. Do not roll back or pin the `
        + 'project to another model to work around it.';
    case 'cpu_only':
      return `${who} use the ${model} model, whose vectors were made on a GPU computer; this computer runs CPU-only, so their `
        + 'searches match words only here. Nothing is re-made automatically.';
    case 'platform':
      return `${who} use the ${model} model, which this computer cannot run. ${meanwhile}`;
    case 'window':
      return `${who} use the ${model} model, which this window's embedding service was not set up to run; other windows on this `
        + `computer may run it. ${meanwhile} Lead agent: tell the user. Do not roll back or pin the project to another model to work around it.`;
  }
}

/** catching_up (2.14): every words-only row of the active family, whatever its share, counted against current rows. */
export function catchingUpText(consumer: ConsumerName, n: number, total: number, model: string): string {
  const one = n === 1;
  return `${count(n)} of ${count(total)} ${rowNoun(consumer, total)} ${one ? 'does' : 'do'} not yet have a meaning vector in the `
    + `${model} model (after recent changes, an outage, a rollback or a restore) and ${one ? 'matches' : 'match'} by words only; `
    + `${one ? 'it is' : 'they are'} re-made automatically, no action needed. Search with specific terms before concluding something is absent.`;
}

/** checking: the family integrity gate (2.5.1) or CP-106's audit flag withholds the family from every reader. */
export type WithheldCause = 'rebuilt' | 'triggers' | 'audit' | 'table_missing';
export function withheldText(consumer: ConsumerName, cause: WithheldCause, since?: string): string {
  const tail = 'Searches of them match words only meanwhile; search with specific terms before concluding something is absent.';
  if (cause === 'audit') return `This project's ${consumer} are withheld from meaning search while an audit checks their vectors `
    + `(their change triggers were re-installed); meaning search resumes when it finishes, no action needed. ${tail}`;
  const why = cause === 'rebuilt' ? `an older SAMS build rebuilt their source rows${since ? ` (${since})` : ''}`
    : cause === 'triggers' ? 'their change triggers are missing or changed' : 'their vector table is missing';
  return `This project's ${consumer} are withheld from meaning search because ${why}; they are re-checked and re-made the next `
    + `time this project is opened with the current build (minutes for entries, hours for files and sessions). ${tail}`;
}

/** A failed pre-switch check (2.5.4; §12.5 S4): a project condition, reported where it occurs. */
export function checkFailedText(consumer: ConsumerName, model: string, activeModel: string, cause: string, at?: string): string {
  return `The switch of this project's ${consumer} to the ${model} model is waiting: its pre-switch check failed (${cause})`
    + `${at ? ` at ${at}` : ''}. Searches continue on the ${activeModel} model. Lead agent: have state-manager record it as an `
    + 'observation in the current project, and tell the user; the check re-runs '
    + "at this project's next open.";
}

/** input_too_long on a stored row (2.2.5, S8): the row is found by words only until its text changes. */
export function unembeddableText(consumer: ConsumerName, model: string, n: number, ids: readonly string[], limit?: number): string {
  return `${count(n)} ${rowNoun(consumer, n)} cannot be embedded by the ${model} model (too long or dense for it`
    + `${limit ? `: over ${count(limit)} tokens` : ''}) and ${n === 1 ? 'is' : 'are'} found by words only`
    + `${ids.length ? `: ${ids.join(', ')}${ids.length < n ? ', …' : ''}` : ''}.`;
}

/** §12.5 S2: rows that failed three or more times while their service was serving. Never marked unembeddable for it. */
export function retryingRowsText(consumer: ConsumerName, model: string, n: number, ids: readonly string[], role: 'active' | 'target' | 'retained'): string {
  const one = n === 1, them = one ? 'it' : 'them';
  const effect = role === 'active' ? `${one ? 'it is' : 'they are'} found by words meanwhile` : role === 'target' ? `the switch waits for ${them}`
    : `a rollback would find ${them} by words until ${one ? 'it is' : 'they are'} made`;
  return `${count(n)} ${rowNoun(consumer, n)} failed to embed in the ${model} model three or more times while its service was `
    + `serving; ${one ? 'it is' : 'each is'} retried alone with growing delays (up to a day), and ${effect}: ${ids.join(', ')}${ids.length < n ? ', …' : ''}. `
    + `Lead agent: have state-manager record ${them} as an observation in the current project; ${one ? 'it needs' : 'they need'} no other action.`;
}
