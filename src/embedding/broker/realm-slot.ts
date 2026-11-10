/** CP-stm-079 C-A1: one composition per JavaScript realm, across module reloads. */
// Edited by: Partner-GPT 2026-11-10T10:55-06:00 — optional metadata hash memo preserves slot/client identity.
import { comparedCoresEqual, hasExactComparedCoreKeys, type ComparedCore } from './execution-profile.js';
import type { BrokerComposition } from './production.js';

const SLOT = Symbol.for('dtd.sams.embedding-broker');
const realm = globalThis as unknown as Record<symbol, unknown>;

export interface EmbeddingBrokerSlot {
  readonly schema: 1;
  readonly protocolVersion: string;
  readonly runtimeDirectory: string;
  readonly expectedProfile: ComparedCore;
  readonly options: { readonly idleShutdownMs: number; readonly userAuthorizedGpu: boolean | undefined };
  readonly composition: BrokerComposition;
  /** CP-stm-107 e: metadata fingerprint for this slot's already-computed closure digests. */
  closureKey?: string;
}

export type BrokerSlotLookup =
  | { readonly kind: 'empty' }
  | { readonly kind: 'compatible'; readonly slot: EmbeddingBrokerSlot }
  | { readonly kind: 'conflict'; readonly diagnostic: 'invalid_slot' | 'protocol_mismatch' | 'runtime_directory_mismatch' | 'expected_profile_mismatch' };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Inspect own data fields, not getters or nominal classes from one module copy. */
function dataFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every(field => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor !== undefined && 'value' in descriptor;
  });
}

function validSlot(value: unknown): value is EmbeddingBrokerSlot {
  if (!object(value) || !dataFields(value, ['schema', 'protocolVersion', 'runtimeDirectory', 'expectedProfile', 'options', 'composition'])) return false;
  if (value.schema !== 1 || typeof value.protocolVersion !== 'string' || typeof value.runtimeDirectory !== 'string') return false;
  const profile = value.expectedProfile;
  if (!object(profile) || !hasExactComparedCoreKeys(profile) || !dataFields(profile, Object.keys(profile))) return false;
  const options = value.options;
  if (!object(options) || !dataFields(options, ['idleShutdownMs', 'userAuthorizedGpu'])) return false;
  if (typeof options.idleShutdownMs !== 'number' || !Number.isFinite(options.idleShutdownMs)) return false;
  if (options.userAuthorizedGpu !== undefined && typeof options.userAuthorizedGpu !== 'boolean') return false;
  const composition = value.composition;
  if (!object(composition) || !dataFields(composition, ['providers', 'client', 'runtimeDirectory', 'binding'])) return false;
  if (composition.runtimeDirectory !== value.runtimeDirectory || typeof composition.binding !== 'string') return false;
  const client = composition.client;
  if (!object(client) || typeof client.embed !== 'function' || typeof client.close !== 'function') return false;
  const providers = composition.providers;
  if (!object(providers) || !dataFields(providers, ['foreground', 'background'])) return false;
  for (const provider of [providers.foreground, providers.background]) {
    if (!object(provider) || typeof provider.embedQuery !== 'function' || typeof provider.embedDocument !== 'function'
      || typeof provider.embedDocumentBatch !== 'function' || typeof provider.dimensions !== 'number' || typeof provider.modelId !== 'string') return false;
  }
  return true;
}

export function lookupEmbeddingBrokerSlot(protocolVersion: string, runtimeDirectory: string, expectedProfile: ComparedCore): BrokerSlotLookup {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(realm, SLOT);
    if (descriptor === undefined) return { kind: 'empty' };
    if (!('value' in descriptor)) return { kind: 'conflict', diagnostic: 'invalid_slot' };
    const value: unknown = descriptor.value;
    if (!validSlot(value)) return { kind: 'conflict', diagnostic: 'invalid_slot' };
    if (value.protocolVersion !== protocolVersion) return { kind: 'conflict', diagnostic: 'protocol_mismatch' };
    if (value.runtimeDirectory !== runtimeDirectory) return { kind: 'conflict', diagnostic: 'runtime_directory_mismatch' };
    if (!comparedCoresEqual(value.expectedProfile, expectedProfile)) return { kind: 'conflict', diagnostic: 'expected_profile_mismatch' };
    return { kind: 'compatible', slot: value };
  } catch {
    // Malformed getters/proxies/cyclic profiles are conflicts, never replacements or exceptions.
    return { kind: 'conflict', diagnostic: 'invalid_slot' };
  }
}

/** Hash memo only: callers still reconstruct and compare every other profile fact. */
export function readEmbeddingClosureMemo(key: string): { modelArtifactManifest: string; tokenizerArtifactManifest: string } | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(realm, SLOT), slot = descriptor && 'value' in descriptor ? descriptor.value : undefined;
    if (!validSlot(slot) || Object.getOwnPropertyDescriptor(slot, 'closureKey')?.value !== key) return;
    const profile = slot.expectedProfile;
    if ('tokenizerArtifactManifest' in profile && typeof profile.modelArtifactManifest === 'string' && typeof profile.tokenizerArtifactManifest === 'string'
      && /^sha256:[0-9a-f]{64}$/.test(profile.modelArtifactManifest)
      && /^sha256:[0-9a-f]{64}$/.test(profile.tokenizerArtifactManifest)) return profile;
  } catch { /* A foreign/accessor slot never becomes a memo hit. */ }
  return undefined;
}

/** Synchronous first-composer installation. Nothing is installed on composition refusal. */
export function installEmbeddingBrokerSlot(slot: EmbeddingBrokerSlot): void {
  Object.defineProperty(realm, SLOT, { value: slot, writable: true, configurable: true });
}

/** Health reset does not retire this client. Tests must reset the separate ownership slot. */
export function __resetEmbeddingBrokerSlotForTests(): void {
  if (process.env.SAMS_TEST_PROCESS !== '1') return;
  delete realm[SLOT];
  delete realm[SPACE_SLOTS];
}

/* CP-stm-108 C10: the additional spaces' compositions, one per space. Nomic keeps SLOT above unchanged. */
const SPACE_SLOTS = Symbol.for('dtd.sams.embedding-broker.spaces');
function spaceSlots(): Map<string, unknown> {
  const existing = Object.getOwnPropertyDescriptor(realm, SPACE_SLOTS);
  if (existing && 'value' in existing && existing.value instanceof Map) return existing.value as Map<string, unknown>;
  const created = new Map<string, unknown>();
  Object.defineProperty(realm, SPACE_SLOTS, { value: created, writable: true, configurable: true });
  return created;
}
export function lookupSpaceBrokerSlot(spaceId: string, protocolVersion: string, runtimeDirectory: string,
  expectedProfile: ComparedCore): BrokerSlotLookup {
  try {
    const value = spaceSlots().get(spaceId);
    if (value === undefined) return { kind: 'empty' };
    if (!validSlot(value)) return { kind: 'conflict', diagnostic: 'invalid_slot' };
    if (value.protocolVersion !== protocolVersion) return { kind: 'conflict', diagnostic: 'protocol_mismatch' };
    if (value.runtimeDirectory !== runtimeDirectory) return { kind: 'conflict', diagnostic: 'runtime_directory_mismatch' };
    if (!comparedCoresEqual(value.expectedProfile, expectedProfile)) return { kind: 'conflict', diagnostic: 'expected_profile_mismatch' };
    return { kind: 'compatible', slot: value };
  } catch {
    return { kind: 'conflict', diagnostic: 'invalid_slot' };
  }
}
export function installSpaceBrokerSlot(spaceId: string, slot: EmbeddingBrokerSlot): void {
  spaceSlots().set(spaceId, slot);
}
