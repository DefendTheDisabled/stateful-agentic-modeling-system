/** CP-stm-122: compiled model geometry and setup facts, not provider/model execution.
 * Binding identifies a producer; the GGUF manifest identifies its model.
 */
import { createHash } from 'node:crypto';
import { QWEN3_8B_GGUF, QWEN3_4B_GGUF, QWEN3_06B_GGUF, type ModelArtifact } from '../core/model-artifact-data.js';
import { QI1_QUERY_INSTRUCTION } from './text-preparation.js';
import { LLAMA_SENTINEL_SOURCE, sentinelsForModel, sentinelSourceForModel } from './broker/llama-sentinels.js';
import type { SpaceCalibration, CalibrationValue } from './space-calibration.js';

export interface LlamaOwlProfile { readonly t: number; readonly mu: number; readonly sigma: number }
export interface LlamaMemoryProvenance { readonly kind: 'measured' | 'derived-provisional'; readonly source: string }
export interface LlamaModel {
  readonly modelId: string; readonly modelName: string; readonly friendlyName: string;
  readonly artifact: ModelArtifact; readonly weights: string; readonly bytes: number;
  readonly nativeDims: number; readonly dimensions: 1024; readonly label: string; readonly spaceId: string;
  readonly enabled: boolean; readonly addedMiB: Readonly<Partial<Record<1 | 2 | 4 | 8, number>>>;
  /** Qualified setup facts may be measured or an explicitly accepted provisional derivation. */
  readonly memoryQualified: boolean;
  readonly memoryProvenance: LlamaMemoryProvenance;
  readonly calibration: SpaceCalibration | null; readonly sentinelAsset: string;
  readonly owl: LlamaOwlProfile | null; readonly refusalLimit: 4095;
}
export function llamaSpaceIdentity(modelName: string, manifest: string): { label: string; spaceId: string } {
  const label = `${modelName}/q8_0/tq1`;
  const digest = createHash('sha256').update(JSON.stringify([manifest, manifest, 1024, 'tq1'])).digest('hex').slice(0, 16);
  return { label, spaceId: `${label}@${digest}` };
}
const value = (n: number, method: string, provenance: string): CalibrationValue => Object.freeze({ value: n, method, provenance });
const GCAL = 'CP-stm-108 v0.11 §12.1, master 95d0bbb8; evidence/cp108/gcal/raw/gcal-result.json; '
  + 'frozen extract receipt SHA-256 05dc597f3712b3b58d882522cac0acdcee3f751c4b3b5a9eadef4810ccd29872; '
  + 'method preregistration cfc26cc7';
const F2 = 'CP-stm-108 v0.11 §12.1, master 95d0bbb8; CP-114 F2 freeze, R0-8B configuration (not OWL constants)';
const GCAL06 = 'evidence/cp108/b2/raw/gcal06-result.json; frozen method cfc26cc7; CP-stm-122 P5 exact transcription';
const JC106 = 'evidence/cp108/b2/raw/jc1-06-distributions.json (reference_map_R0_8B and mode2_query_transfers)';
const F206 = 'evidence/cp114/build-stage/f2-pins.json candidate.spaces["0.6B"]; CP-stm-122 P5';
export const QWEN3_8B_CALIBRATION: SpaceCalibration = Object.freeze({
  spaceId: llamaSpaceIdentity('Qwen3-Embedding-8B', QWEN3_8B_GGUF.sha256).spaceId, queryPreparationId: 'qi1', queryInstruction: QI1_QUERY_INSTRUCTION,
  searchAdmissionLowerBound: value(0.293, 'smallest 0.001-grid upper-tail threshold preserving nomic off-domain rate', GCAL),
  b2cAdmission: value(0.3824114946927753, 'frozen joint admission used by the Gate R R0-8B comparator', F2),
  b2cMeaningLow: value(0.192, 'frozen R0-8B map low', F2), b2cMeaningHigh: value(0.750, 'frozen R0-8B map high', F2),
  b2cAlpha: value(0.5, 'incumbent B2c weight retained by R0-8B', F2),
  startMatch: value(0.503, 'other-project opening enable-rate criterion; session 4 reviews', GCAL),
  duplicate: value(0.591, 'same-section distribution transfer and supersession/cross-section controls; session 5 reviews', GCAL),
  mergeCoherence: value(0.552, 'lower-tail supersession-pair distribution transfer; session 5 reviews', GCAL),
  mode2: Object.freeze({ novelty: value(0.823, 'distribution transfer only, uncalibrated', GCAL),
    semantic: value(0.192, 'distribution transfer only, uncalibrated', GCAL),
    // Activation is a combined score, not a cosine. Transfer is recorded but not applied; Mode 2 stays default-off.
    activation: value(0.246, 'distribution transfer only, uncalibrated', GCAL), calibrated: false, defaultEnabled: false }),
  sentinels: sentinelsForModel(QWEN3_8B_GGUF.sha256),
  sentinelProvenance: `PUBLIC synthetic reference packet SHA-256 ${LLAMA_SENTINEL_SOURCE}; frozen G-PAR helper e1c2f401e10f7ab58e9749568e157d3fd34f2176710ffe704104fb275b9ec80d; U1/4096, b11811 Q8_0; captured 2026-10-31`,
});
export const QWEN3_06B_CALIBRATION: SpaceCalibration = Object.freeze({
  spaceId: llamaSpaceIdentity('Qwen3-Embedding-0.6B', QWEN3_06B_GGUF.sha256).spaceId, queryPreparationId: 'qi1', queryInstruction: QI1_QUERY_INSTRUCTION,
  searchAdmissionLowerBound: value(0.28, 'D-ADM off-domain rate control', GCAL06),
  b2cAdmission: value(0.3596878429120827, 'frozen F2 joint admission', F206),
  b2cMeaningLow: value(0.167, 'frozen R0-0.6B map low', F206), b2cMeaningHigh: value(0.738, 'frozen R0-0.6B map high', F206),
  b2cAlpha: value(0.5, 'incumbent B2c weight retained by F2 R0 comparator (transferred, not calibrated)', F206),
  startMatch: value(0.491, 'D-START other-project opening enable-rate control', GCAL06),
  duplicate: value(0.5, 'D-DUP same-section distribution transfer and controls', GCAL06),
  mergeCoherence: value(0.444, 'D-MERGE supersession-pair lower-tail transfer', GCAL06),
  mode2: Object.freeze({ novelty: value(0.775, 'D-MODE2 distribution transfer only, uncalibrated', GCAL06),
    semantic: value(0.167, 'distribution transfer only, uncalibrated', JC106),
    activation: value(0.212, 'combined-score cosine transfer recorded only, not applicable; uncalibrated', JC106),
    calibrated: false, defaultEnabled: false }),
  sentinels: sentinelsForModel(QWEN3_06B_GGUF.sha256),
  sentinelProvenance: sentinelSourceForModel(QWEN3_06B_GGUF.sha256) ?? undefined,
});
const GCAL4 = 'evidence/cp122/setup/raw/p4/gcal-decisions-4B.json (parent master); frozen method cfc26cc7, unchanged populations; '
  + 'all-CPU b11811 vectors per method Amendment 1; CP-stm-122 P4';
const JC14 = 'evidence/cp122/setup/raw/p4/gcal-jc1-4B.json reference_map_R0_8B (space under test) and mode2_query_transfers; CP-stm-122 P4';
const OWL4 = 'evidence/cp122/setup/raw/p4/p4-result.json owl_4B: JC-1 lead-pool rebuild, whose controls reproduce the F2 8B and 0.6B pins '
  + '(sigma/mu/map exactly, t within 3.1e-5); CP-stm-122 P4';
export const QWEN3_4B_CALIBRATION: SpaceCalibration = Object.freeze({
  spaceId: llamaSpaceIdentity('Qwen3-Embedding-4B', QWEN3_4B_GGUF.sha256).spaceId, queryPreparationId: 'qi1', queryInstruction: QI1_QUERY_INSTRUCTION,
  searchAdmissionLowerBound: value(0.29, 'D-ADM off-domain rate control', GCAL4),
  b2cAdmission: value(0.37733885920950705, 'joint admission t: model pooled top-50 at the nomic share >= 0.57 (JC-1 rebuild)', OWL4),
  b2cMeaningLow: value(0.149, 'JC-1 R0-4B map low', JC14), b2cMeaningHigh: value(0.746, 'JC-1 R0-4B map high', JC14),
  b2cAlpha: value(0.5, 'incumbent B2c weight (transferred, not calibrated)', OWL4),
  startMatch: value(0.509, 'D-START other-project opening enable-rate control', GCAL4),
  duplicate: value(0.542, 'D-DUP same-section distribution transfer and controls', GCAL4),
  mergeCoherence: value(0.502, 'D-MERGE supersession-pair lower-tail transfer', GCAL4),
  mode2: Object.freeze({ novelty: value(0.801, 'D-MODE2 distribution transfer only, uncalibrated', GCAL4),
    semantic: value(0.15, 'distribution transfer only, uncalibrated', JC14),
    activation: value(0.208, 'combined-score cosine transfer recorded only, not applicable; uncalibrated', JC14),
    calibrated: false, defaultEnabled: false }),
  sentinels: sentinelsForModel(QWEN3_4B_GGUF.sha256),
  sentinelProvenance: sentinelSourceForModel(QWEN3_4B_GGUF.sha256) ?? undefined,
});const memoryProvenance: Readonly<Record<string, LlamaMemoryProvenance>> = Object.freeze({
  [QWEN3_8B_GGUF.sha256]: Object.freeze({ kind: 'measured', source: 'CP-stm-108 G-PAR added-memory grid; G-F3B U=1 confirmation; Windows CUDA' }),
  [QWEN3_4B_GGUF.sha256]: Object.freeze({ kind: 'derived-provisional', source: 'CP-stm-122 P2 derivation receipt Artifacts_Agents/evidence/cp122/setup/raw/p2-4B-memory-derivation.json (parent 41aeac8e): Vulkan buffers 4976 MiB + the larger measured CUDA-over-Vulkan overhead (150 MiB), rounded up to 5250; not measured on CUDA' }),
  [QWEN3_06B_GGUF.sha256]: Object.freeze({ kind: 'measured', source: 'CP-stm-108 B2 G-PAR U=1 CUDA added-memory measurement, 1306 MiB' }),
});
function model(artifact: ModelArtifact, size: string, nativeDims: number, enabled: boolean,
  addedMiB: LlamaModel['addedMiB'], calibration: SpaceCalibration | null, owl: LlamaOwlProfile | null, sentinelAsset: string, memoryQualified: boolean): LlamaModel {
  const modelName = `Qwen3-Embedding-${size}`;
  return Object.freeze({ artifact, modelName, modelId: `Qwen/${modelName}-GGUF`, friendlyName: `Qwen3-${size}`,
    weights: `${modelName}-Q8_0.gguf`, bytes: artifact.bytes, nativeDims, dimensions: 1024,
    ...llamaSpaceIdentity(modelName, artifact.sha256), memoryQualified, memoryProvenance: memoryProvenance[artifact.sha256]!, enabled, addedMiB: Object.freeze(addedMiB), calibration,
    owl: owl && Object.freeze(owl), sentinelAsset, refusalLimit: 4095 });
}
export const LLAMA_MODELS: Readonly<Record<string, LlamaModel>> = Object.freeze({
  [QWEN3_8B_GGUF.sha256]: model(QWEN3_8B_GGUF, '8B', 4096, true, { 1: 8812, 2: 9388, 4: 10540, 8: 12365 },
    QWEN3_8B_CALIBRATION, { t: 0.3824114946927753, mu: 0.36434217479078, sigma: 0.0575440949583295 }, 'llama-sentinels-data.json', true),
  // P2 derived-provisional (receipt above), U=1 ONLY; P3 CPU-made sentinels; P4 calibration and OWL profile (2026-11-04). Enabled; D1/D3 check this candidate.
  [QWEN3_4B_GGUF.sha256]: model(QWEN3_4B_GGUF, '4B', 2560, true, { 1: 5250 }, QWEN3_4B_CALIBRATION,
    { t: 0.37733885920950705, mu: 0.3619745646298653, sigma: 0.06411941183760127 }, 'llama-sentinels-4b-data.json', true),
  // P5 constants above are sourced; P3 sentinels made on Windows CUDA b11811 (2026-11-03T21:31-06:00). Enabled; D1/D2 check this candidate.
  [QWEN3_06B_GGUF.sha256]: model(QWEN3_06B_GGUF, '0.6B', 1024, true, { 1: 1306 }, QWEN3_06B_CALIBRATION,
    { t: 0.3596878429120827, mu: 0.33385717823287914, sigma: 0.057985677163439615 }, 'llama-sentinels-06b-data.json', true),
});
export function llamaModel(manifest: string): LlamaModel | null {
  return Object.hasOwn(LLAMA_MODELS, manifest) ? LLAMA_MODELS[manifest]! : null;
}
export function llamaModelForSpace(space: string): LlamaModel | null {
  return Object.values(LLAMA_MODELS).find(model => model.spaceId === space || model.label === space) ?? null;
}
/** Fail closed even if somebody flips enabled before supplying the setup facts. */
function modelEnabled(model: LlamaModel): boolean {
  const c = model.calibration;
  const values = c && [c.searchAdmissionLowerBound, c.b2cAdmission, c.b2cMeaningLow, c.b2cMeaningHigh, c.b2cAlpha,
    c.startMatch, c.duplicate, c.mergeCoherence, c.mode2?.novelty, c.mode2?.semantic, c.mode2?.activation];
  return model.enabled && model.memoryQualified && !!model.memoryProvenance?.source
    && ['measured', 'derived-provisional'].includes(model.memoryProvenance.kind)
    && !!model.owl && !!c && c.spaceId === model.spaceId && c.queryPreparationId === 'qi1'
    && !!values?.every(v => !!v && Number.isFinite(v.value) && !!v.method && !!v.provenance)
    && [model.owl.t, model.owl.mu, model.owl.sigma, model.addedMiB[1]].every(n => Number.isFinite(n))
    && model.owl.sigma > 0 && c.b2cMeaningHigh.value > c.b2cMeaningLow.value
    && c.sentinels.length === 8 && ['query', 'document'].every(kind => [64, 256, 1024, 2048].every(n =>
      c.sentinels.filter(s => s.kind === kind && s.text.length === n && s.vector.length === 1024
        && s.vector.every(Number.isFinite)).length === 1));
}
// Compiled frozen rows never change during a process. Validate their 8 × 1024 reference components once,
// not at every produced-vector permission or read check. Non-table rows (test controls) are checked afresh.
const enabled = new Map(Object.values(LLAMA_MODELS).map(model => [model, modelEnabled(model)]));
export function llamaModelEnabled(model: LlamaModel): boolean { return enabled.get(model) ?? modelEnabled(model); }
