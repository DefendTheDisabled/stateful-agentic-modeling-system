/** CP-stm-106: content-free read/status/start descriptions. These helpers never start a service. */
import type { EmbeddingAttribution, EmbeddingProvider, MeaningSkipped, SemanticUnavailableInfo } from '../types.js';
import { getEmbeddingAvailability, getSemanticUnavailableInfo } from '../core/embedding-health.js';
import { loadGpuRecoverySnapshot } from './broker/failure-record.js';
import { spaceFromAttribution, VECTOR_REASON_PHRASES } from './vector-space.js';

type ObservedProvider = EmbeddingProvider & {
  readonly lastProducedAttribution?: EmbeddingAttribution | null;
  readonly embeddingModeConflict?: boolean;
  servedBinding?: () => string | null;
};
export const GPU_ATTENTION_ACTION = 'Lead agent: read the recent embedding incidents in sams_status and inspect the operating system GPU logs within two minutes of the last failure. Report the likely cause once and record an observation. Ask the user for driver work or a reboot; do not kill brokers or switch to CPU as a remedy.';
export const WORD_ONLY_CUE = 'Words-only searches can miss paraphrases. Try specific terms, titles or IDs, or search again after meaning search returns, before concluding something is absent.';

export function providerVectorSpace(provider: EmbeddingProvider | null) {
  const value = provider as ObservedProvider | null;
  return value ? spaceFromAttribution(value.lastProducedAttribution, value.dimensions, value.modelId) : null;
}

export function providerRecoveryView(provider: EmbeddingProvider | null) {
  const value = provider as ObservedProvider | null;
  const mode = value?.embeddingMode ?? 'gpu';
  const modeConflict = value?.embeddingModeConflict === true;
  const snapshot = mode === 'gpu' && value?.brokerRuntimeDirectory
    ? loadGpuRecoverySnapshot(value.brokerRuntimeDirectory) : null;
  const health = getEmbeddingAvailability();
  const observed = providerVectorSpace(provider);
  const state = mode === 'cpu_only'
    ? 'not_applicable' as const
    : observed && health.available ? 'serving' as const
      : snapshot?.state ?? (!health.available && health.reason === 'terminal_device_loss' ? 'needs_attention' as const : 'not_started' as const);
  return { mode, source: value?.embeddingModeSource ?? 'default', anomaly: value?.embeddingModeAnomaly,
    modeConflict, state, snapshot, observedSpace: observed };
}

/** No time or fingerprint of any kind crosses into the search-output object. */
export function semanticUnavailableFor(provider: EmbeddingProvider | null,
  view = providerRecoveryView(provider)): SemanticUnavailableInfo | undefined {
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
    clauses.push(skipped.partial ? `Meaning matching covered only part of this project's vectors (${skipped.reason}: ${VECTOR_REASON_PHRASES[skipped.reason]}).`
      : `${skipped.reason === 'query_embedding_missed' ? 'Meaning search was unavailable for this query only' : 'This project was searched by words only'} (${skipped.reason}${skipped.detail ? `: ${skipped.detail}` : ''}; ${VECTOR_REASON_PHRASES[skipped.reason]}).`);
  } else if (value.semantic_unavailable) clauses.push('Meaning search is unavailable in this window; these results do not establish that paraphrases are absent.');
  for (const remote of value.sources?.searched ?? []) if (remote.meaning) {
    clauses.push(`${remote.project}: meaning ${remote.meaning.status} (${remote.meaning.reason}: ${VECTOR_REASON_PHRASES[remote.meaning.reason]}).`);
  }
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
    report = `Meaning matching at session start covered ${failure.covered} of ${failure.total} listable entries; the other ${failure.total - failure.covered} await embedding and could not be listed as matches. sams_search still finds them by words.`;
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
