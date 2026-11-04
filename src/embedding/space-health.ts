/** CP-stm-108 C10a: the additional spaces' host-realm health. Nomic retains CP-062's original carrier.
 * No timer, model import or automatic recovery attempt. The ordinary caller/pump owns attempts.
 * An 8B condition never reaches nomic's carrier, and nomic's never reaches these cells.
 */
import type { EmbeddingUnavailableReason, SemanticUnavailableInfo } from '../types.js';
import type { UnavailableDetail } from '../core/embedding-health.js';
import { recordAvailabilityTransition } from '../core/embedding-operational-log.js';
import type { RealmAvailabilityHooks } from './broker/availability.js';
import type { SpaceRefusal } from './broker/space-refusal.js';
import type { MeaningSkipReason } from './vector-space.js';

export interface SpaceHealthSnapshot {
  /** `starting`: never served in this realm since composition (cold), or its outage cleared to unknown. */
  readonly state: 'starting' | 'ready' | 'outage' | 'unservable';
  readonly reason?: MeaningSkipReason;
  readonly unavailable?: EmbeddingUnavailableReason;
  readonly detail?: UnavailableDetail;
  /** Unservable only: the refusal's closed cause and, for capacity, the compared figures (2.14 renders them). */
  readonly refusal?: Pick<SpaceRefusal, 'cause' | 'totalMiB' | 'needMiB'>;
  /** Unservable setup refusals only: diagnostic time, not a file-change clock. */
  readonly refusedAtMs?: number;
  /** Metadata captured at refusal; only a different observation lifts it. Capacity carries none. */
  readonly refusedFilesFingerprint?: string;
}
interface Cell {
  snapshot: SpaceHealthSnapshot;
  episode: { token: number; generation: number } | null;
  epoch: number;
  listeners: Set<() => void>;
}
const KEY = Symbol.for('dtd.sams.embedding-space-health');
const PROVIDERS = Symbol.for('dtd.sams.embedding-space-providers');
const realm = globalThis as unknown as Record<symbol, unknown>;
function cells(): Map<string, Cell> {
  if (!realm[KEY]) realm[KEY] = new Map<string, Cell>();
  return realm[KEY] as Map<string, Cell>;
}
function cell(spaceId: string): Cell {
  let value = cells().get(spaceId);
  if (!value) { value = { snapshot: { state: 'starting' }, episode: null, epoch: 0, listeners: new Set() }; cells().set(spaceId, value); }
  return value;
}
function notify(c: Cell): void { for (const listener of c.listeners) queueMicrotask(() => { try { listener(); } catch { /* observer only */ } }); }
export function spaceHealth(spaceId: string): SpaceHealthSnapshot { return cell(spaceId).snapshot; }
/** Returns the unsubscribe function; a listener never throws into a health transition. */
export function subscribeSpaceHealth(spaceId: string, listener: () => void): () => void {
  const c = cell(spaceId); c.listeners.add(listener); return () => { c.listeners.delete(listener); };
}
/** A setup refusal with captured file metadata can lift on a changed observation (spaceGate), never on clock order.
 * Without an observation, and always for capacity, it holds until a restart. */
export function setSpaceUnservable(spaceId: string, reason: MeaningSkipReason,
  refusal?: Pick<SpaceRefusal, 'cause' | 'totalMiB' | 'needMiB'>,
  setup?: { readonly atMs: number; readonly filesFingerprint: string }): void {
  const c = cell(spaceId); c.episode = null;
  c.snapshot = { state: 'unservable', reason, ...(refusal ? { refusal } : {}),
    ...(reason === 'model_setup_refused' && setup !== undefined
      ? { refusedAtMs: setup.atMs, refusedFilesFingerprint: setup.filesFingerprint } : {}) };
  notify(c);
}
/** A changed model file lifted a setup refusal: the next call composes and starts as on a cold start. */
export function liftSpaceRefusal(spaceId: string): void {
  const c = cell(spaceId);
  if (c.snapshot.state === 'unservable') { c.snapshot = { state: 'starting' }; notify(c); }
}
/** A real vector from the space. Clears nothing an availability episode owns (its token does that). */
export function markSpaceProduced(spaceId: string): void {
  const c = cell(spaceId);
  if (c.snapshot.state === 'starting') { c.snapshot = { state: 'ready' }; notify(c); }
}
/** The space's realm condition in the shape `queryVector` captures at call start (C10a query-loss context). */
export function spaceUnavailableInfo(spaceId: string, gpuState?: 'recovering' | 'needs_attention'): SemanticUnavailableInfo | undefined {
  const s = cell(spaceId).snapshot;
  if (s.state !== 'outage') return undefined;
  return { reason: s.unavailable ?? 'broker_unavailable', scope: 'local_project', ...(gpuState ? { gpu: { state: gpuState } } : {}) };
}
export function spaceAvailabilityHooks(spaceId: string): RealmAvailabilityHooks {
  const c = cell(spaceId);
  return {
    enterUnavailable(reason: EmbeddingUnavailableReason, token, generation, detail) {
      if (c.episode || c.snapshot.state === 'unservable') return { transition: 'unchanged', episodeEpoch: c.epoch, toastClaimed: false };
      c.episode = { token, generation }; c.epoch++;
      c.snapshot = { state: 'outage', reason: 'gpu_recovering', unavailable: reason, ...(detail ? { detail } : {}) }; notify(c);
      recordAvailabilityTransition({ transition: 'entered', reason, phase: detail?.phase ?? null,
        episodeEpoch: c.epoch, token, generation, classification: detail?.classification ?? null,
        brokerReason: detail?.brokerReason ?? null, spaceId });
      return { transition: 'entered', episodeEpoch: c.epoch, toastClaimed: false };
    },
    clearUnavailable(token, generation) {
      if (!c.episode || c.episode.token !== token || c.episode.generation !== generation) return false;
      const prior = c.snapshot;
      c.episode = null; c.snapshot = { state: 'ready' };
      recordAvailabilityTransition({ transition: 'cleared', reason: prior.unavailable ?? 'broker_unavailable',
        episodeEpoch: c.epoch, token, generation, brokerReason: prior.detail?.brokerReason ?? null, spaceId });
      notify(c); return true;
    },
    produced() { markSpaceProduced(spaceId); },
  };
}

/** Providers composed for a non-nomic space, so the shared query path reads that space's condition. */
function providerSpaces(): WeakMap<object, string> {
  if (!realm[PROVIDERS]) realm[PROVIDERS] = new WeakMap<object, string>();
  return realm[PROVIDERS] as WeakMap<object, string>;
}
export function tagSpaceProvider(provider: object, spaceId: string): void { providerSpaces().set(provider, spaceId); }
export function spaceOfProvider(provider: object): string | null { return providerSpaces().get(provider) ?? null; }

export function resetSpaceHealthForTests(): void { if (process.env.SAMS_TEST_PROCESS === '1') delete realm[KEY]; }
