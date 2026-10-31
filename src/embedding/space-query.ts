/**
 * CP-stm-108: the provider serving one vector space, for per-space query embedding.
 * Contract: Artifacts_Agents/relay-files/2026-10-31T13-45_report_cp108-state-vector-accessor-contract.md (v1.1) section 5.
 * The search chooses the request's space, calls providerForSpace, then the existing queryVector(provider, text, kind).
 *
 * STUB PIN: signature only. The implementation lands on agent/cp-stm-108-impl before session 1 composes it.
 */
import type { EmbeddingProvider } from '../types.js';
import type { MeaningSkipReason } from './vector-space.js';

/** The provider serving exactly `spaceId` on this computer, or null with the reason this computer cannot serve it
 * (broker disabled, no admitted binding, card too small, realm refused). `provider` is the one the tool layer passes. */
export function providerForSpace(_provider: EmbeddingProvider, _spaceId: string):
  { readonly provider: EmbeddingProvider } | { readonly provider: null; readonly reason: MeaningSkipReason } {
  throw new Error('CP108_NOT_IMPLEMENTED: providerForSpace');
}
