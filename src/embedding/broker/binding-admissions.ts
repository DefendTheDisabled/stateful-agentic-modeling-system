/** Pure admission policy, shared by configuration and execution-profile checks.
 * No artifact verification, probing, model imports or configuration override. */
export type ExecutionProvider = 'cpu' | 'webgpu' | 'llamacpp-cuda';
export type Dtype = 'fp16' | 'q8' | 'q8_0';
/** Producing labels include OS; a type inhabitant is not an admission. */
export type BindingId = `${ExecutionProvider}/${Dtype}` | 'llamacpp-cuda-linux/q8_0';

/** CP106 accepted verification plan row 12: incumbent admission is grandfathered from
 * production provenance. The larger scalar/reference/batch measurement transfers to
 * Gate 1 before any NEW binding admission; it is not claimed complete for this binding. */
export const BINDING_ADMISSIONS = [
  { binding: 'webgpu/fp16', mode: 'gpu', label: 'nomic-embed-text-v1.5/fp16/tp1',
    basis: 'report80: 24 entries/12 queries vs CPU fp32 .99996/.99993; 169 stored >=.99994; one adapter/driver',
    qualification: 'grandfathered by production provenance; new-binding measurement at Gate 1; other-vendor/driver coverage pending' },
  { binding: 'cpu/q8', mode: 'cpu_only', label: 'nomic-embed-text-v1.5/q8/tp1',
    basis: 'separate q8 space; incumbent deterministic scalar/batch paths',
    qualification: 'G-PARITY-BATCH self-consistency pending; fp16-tuned thresholds uncalibrated' },
  { binding: 'llamacpp-cuda/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-8B/q8_0/tq1',
    basis: 'CP-stm-108 G-PAR: Q8_0 native/stored parity and shape grid',
    qualification: 'Windows x64 b11811 only; production worker fidelity and latency gates still owed' },
] as const;
export function admittedBindings(mode: 'gpu' | 'cpu_only' = 'gpu'): readonly BindingId[] {
  return BINDING_ADMISSIONS.filter(row => row.mode === mode).map(row => row.binding);
}
