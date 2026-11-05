/** CP-stm-108 C4. Model-free records; no provider acquisition, database or config writes.
 * Lookups are by FULL space ID and query preparation ID, never by a friendly label.
 */
import { NOMIC_LEGACY_MODEL_ID, spaceFromAttribution, type VectorSpace } from './vector-space.js';
import type { QueryPreparationId } from './text-preparation.js';
import { LLAMA_MODELS } from './llama-models.js';
export { QWEN3_8B_CALIBRATION, QWEN3_06B_CALIBRATION } from './llama-models.js';

export interface CalibrationValue {
  readonly value: number;
  readonly method: string;
  readonly provenance: string;
}
export interface SpaceCalibration {
  readonly spaceId: string;
  readonly queryPreparationId: QueryPreparationId;
  readonly queryInstruction: string;
  readonly searchAdmissionLowerBound: CalibrationValue;
  readonly b2cAdmission: CalibrationValue;
  readonly b2cMeaningLow: CalibrationValue;
  readonly b2cMeaningHigh: CalibrationValue;
  readonly b2cAlpha: CalibrationValue;
  readonly startMatch: CalibrationValue;
  readonly duplicate: CalibrationValue;
  readonly mergeCoherence: CalibrationValue;
  readonly mode2: { readonly novelty: CalibrationValue; readonly semantic: CalibrationValue; readonly activation: CalibrationValue;
    readonly calibrated: false; readonly defaultEnabled: false };
  /** An empty list never qualifies an engine worker's READY. */
  readonly sentinels: readonly { readonly kind: 'query' | 'document'; readonly text: string; readonly vector: readonly number[] }[];
  readonly sentinelProvenance?: string;
}
function value(n: number, method: string, provenance: string): CalibrationValue {
  return Object.freeze({ value: n, method, provenance });
}
const NOM = 'incumbent nomic constants at SAMS fa720c9f (parent 1b00490d); transferred unchanged, not re-calibrated';
const noSentinels = Object.freeze([]);
const nomicValues = Object.freeze({
  queryPreparationId: 'tp1' as const, queryInstruction: '',
  searchAdmissionLowerBound: value(0.57, 'CP-080 C2 original off-domain controls; recall-first separating threshold', NOM),
  b2cAdmission: value(0.57, 'incumbent search admission', NOM),
  b2cMeaningLow: value(0.40, 'CP-087 frozen B2c map', NOM),
  b2cMeaningHigh: value(0.80, 'CP-087 frozen B2c map', NOM),
  b2cAlpha: value(0.5, 'CP-087 frozen B2c weight', NOM),
  startMatch: value(0.65, 'CP-085 pilot default; not calibrated', NOM),
  duplicate: value(0.75, 'AUDN design decision 15', NOM),
  mergeCoherence: value(0.70, 'incumbent MERGE_COHERENCE_THRESHOLD (not the 0.75 duplicate threshold)', NOM),
  mode2: Object.freeze({ novelty: value(0.90, 'historical default, uncalibrated', NOM),
    semantic: value(0.40, 'historical default, uncalibrated', NOM), activation: value(0.45, 'historical default, uncalibrated', NOM),
    calibrated: false as const, defaultEnabled: false as const }),
  sentinels: noSentinels,
});
const key = (spaceId: string, queryPreparationId: string) => JSON.stringify([spaceId, queryPreparationId]);
const records = new Map<string, SpaceCalibration>(Object.values(LLAMA_MODELS).flatMap(model =>
  model.calibration ? [[key(model.spaceId, 'qi1'), model.calibration] as const] : []));

/** Nomic manifests are established by composition, not by config or a compiled guess. Call only with that verified
 * concrete descriptor. Registration preserves today's constants for that exact space; string lookups never infer one
 * from a same-label foreign manifest. No production path changes until its caller opts into this new API.
 */
export function registerNomicCalibration(space: VectorSpace): SpaceCalibration {
  const binding = space.label === 'nomic-embed-text-v1.5/fp16/tp1' ? 'webgpu/fp16'
    : space.label === 'nomic-embed-text-v1.5/q8/tp1' ? 'cpu/q8' : null;
  const expected = binding ? spaceFromAttribution({ binding, modelArtifactManifest: space.modelManifest,
    tokenizerArtifactManifest: space.tokenizerManifest }) : null;
  if (!expected || space.modelId !== NOMIC_LEGACY_MODEL_ID
    || Object.keys(expected).some(k => expected[k as keyof VectorSpace] !== space[k as keyof VectorSpace])) {
    throw new Error('CP108_INVALID_NOMIC_CALIBRATION_SPACE');
  }
  const id = key(space.spaceId, 'tp1');
  const existing = records.get(id);
  if (existing) return existing;
  const record = Object.freeze({ ...nomicValues, spaceId: space.spaceId });
  records.set(id, record);
  return record;
}
export function calibrationForSpace(spaceId: string, queryPreparationId: string): SpaceCalibration | null {
  return records.get(key(spaceId, queryPreparationId)) ?? null;
}

export { bindingCostFor, type BindingCost } from './binding-cost.js';
