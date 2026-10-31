/** CP-stm-108 C4. Model-free records; no provider acquisition, database or config writes.
 * Lookups are by FULL space ID and query preparation ID, never by a friendly label.
 */
import { NOMIC_LEGACY_MODEL_ID, QWEN3_8B_SPACE, spaceFromAttribution, type VectorSpace } from './vector-space.js';
import { QI1_QUERY_INSTRUCTION, type QueryPreparationId } from './text-preparation.js';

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
  /** W2 adds the measured binding sentinels; an empty list never qualifies a worker's READY. */
  readonly sentinels: readonly { readonly kind: 'query' | 'document'; readonly text: string; readonly vector: readonly number[] }[];
}
function value(n: number, method: string, provenance: string): CalibrationValue {
  return Object.freeze({ value: n, method, provenance });
}
const GCAL = 'CP-stm-108 v0.11 §12.1, master 95d0bbb8; evidence/cp108/gcal/raw/gcal-result.json; '
  + 'frozen extract receipt SHA-256 05dc597f3712b3b58d882522cac0acdcee3f751c4b3b5a9eadef4810ccd29872; '
  + 'method preregistration cfc26cc7';
const F2 = 'CP-stm-108 v0.11 §12.1, master 95d0bbb8; CP-114 F2 freeze, R0-8B configuration (not OWL constants)';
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
export const QWEN3_8B_CALIBRATION: SpaceCalibration = Object.freeze({
  spaceId: QWEN3_8B_SPACE.spaceId, queryPreparationId: 'qi1', queryInstruction: QI1_QUERY_INSTRUCTION,
  searchAdmissionLowerBound: value(0.293, 'smallest 0.001-grid upper-tail threshold preserving nomic off-domain rate', GCAL),
  b2cAdmission: value(0.3824114946927753, 'frozen joint admission used by the Gate R R0-8B comparator', F2),
  b2cMeaningLow: value(0.192, 'frozen R0-8B map low', F2), b2cMeaningHigh: value(0.750, 'frozen R0-8B map high', F2),
  b2cAlpha: value(0.5, 'incumbent B2c weight retained by R0-8B', F2),
  startMatch: value(0.503, 'other-project opening enable-rate criterion; session 4 reviews', GCAL),
  duplicate: value(0.591, 'same-section distribution transfer and supersession/cross-section controls; session 5 reviews', GCAL),
  mergeCoherence: value(0.552, 'lower-tail supersession-pair distribution transfer; session 5 reviews', GCAL),
  mode2: Object.freeze({ novelty: value(0.823, 'distribution transfer only, uncalibrated', GCAL),
    semantic: value(0.192, 'distribution transfer only, uncalibrated', GCAL),
    activation: value(0.246, 'distribution transfer only, uncalibrated', GCAL), calibrated: false, defaultEnabled: false }),
  sentinels: noSentinels,
});
const key = (spaceId: string, queryPreparationId: string) => JSON.stringify([spaceId, queryPreparationId]);
const records = new Map<string, SpaceCalibration>([[key(QWEN3_8B_SPACE.spaceId, 'qi1'), QWEN3_8B_CALIBRATION]]);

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

export interface BindingCost {
  readonly binding: string;
  readonly perItemMs: number;
  readonly unitItems: number;
  readonly establishmentPatienceMs: number;
  readonly idleRetirementMs: number;
  readonly serverShape: { readonly parallel: number; readonly context: number; readonly batch: number; readonly microbatch: number } | null;
  readonly provisional: boolean;
  readonly provenance: string;
}
const costs: readonly BindingCost[] = Object.freeze([
  Object.freeze({ binding: 'webgpu/fp16', perItemMs: 38, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'CP-063 B1 b1gpu-20260905-013744; cold-start p95 2832 ms × 1.25; constants/client at fa720c9f' }),
  Object.freeze({ binding: 'cpu/q8', perItemMs: 300, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'CP-063 B5 b5-cpu-20260904-070724; existing shared establishment patience; constants/client at fa720c9f' }),
  Object.freeze({ binding: 'llamacpp-cuda/q8_0', perItemMs: 325, unitItems: 1, establishmentPatienceMs: 8000,
    idleRetirementMs: 1_800_000, serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }),
    provisional: true,
    provenance: 'CP-108 §1.3 native HTTP longest document only; U/per-item cost await G-F3B, patience awaits G-COLD; '
      + '8000 ms is the cap, NOT a measurement; 30-minute retirement is Sean D4, not provisional' }),
]);
export function bindingCostFor(binding: string): BindingCost | null { return costs.find(cost => cost.binding === binding) ?? null; }
