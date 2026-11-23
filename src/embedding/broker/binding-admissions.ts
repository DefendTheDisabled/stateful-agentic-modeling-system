/** Pure admission policy, shared by configuration and execution-profile checks.
 * No artifact verification, probing, model imports or configuration override. */
export type ExecutionProvider = 'cpu' | 'webgpu' | 'llamacpp-cuda' | 'llamacpp-vulkan';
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
  // CP-stm-121 G1 fallback (method §5d): admitted only with F1, F2-cpu and F2-gpu PASS evidence.
  { binding: 'llamacpp-cuda-linux/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-8B/q8_0/tq1',
    basis: 'CP-stm-121 G1 fallback (method 5d), b11811 Linux CUDA bundle on WSL2. GPU: F1 0.6B full offload vs Windows CUDA min .9999999; '
      + 'F2-gpu 8B partial offload (4 of 36 layers) sentinels min .99968, 24 shortest parity texts vs Windows min .99975. '
      + 'CPU, full registered corpus (F2-cpu): 8B vs Windows CUDA (200 texts) min .99964@4096, vs fp32 min .99921, stored (200) min .99966',
    qualification: 'Linux x86-64 NVIDIA only. Not measured: 8B full offload (CUDA kernels, memory, cold start, release) and native Linux '
      + 'hardware (WSL2 only). 9,836 MiB need and Linux cost row provisional; pins measured on the partial-offload start. '
      + 'Under WSL, each launch first needs the full requirement free on the whole GPU, read with the Windows driver\'s nvidia-smi '
      + '(release item B); a point-in-time read, not a reservation; one NVIDIA GPU tested' },
  { binding: 'llamacpp-cuda/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-4B/q8_0/tq1',
    basis: 'CP-stm-122: Gate 1 CUDA Q8_0 vs fp32 mean .999496/min .999271 (report 81)',
    qualification: 'Windows x64 b11811 only; memory derived-provisional (P2); CPU-made sentinels (P3); P4 constants; '
      + "D1/D2 on Vulkan only; no CUDA delivery check. CUDA fidelity rests on Gate 1 CUDA Q8_0 vectors and each computer's per-start sentinels" },
  { binding: 'llamacpp-cuda/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-0.6B/q8_0/tq1',
    basis: 'CP-stm-108 B2 G-PAR Q8_0 vs fp32 mean .99919/min .99822',
    qualification: 'Windows x64 b11811 only; sentinels made on Windows CUDA (P3); D1/D2 delivery checks on the candidate' },
  // Release item B (CP-stm-122 D4 at QA level: one qualifying run per tier). The 4B ran at partial offload beside the
  // live Windows 8B, as the Linux 8B's F2-gpu did; a full-offload run is an opportunistic later upgrade.
  { binding: 'llamacpp-cuda-linux/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-4B/q8_0/tq1',
    basis: 'CP-stm-122 D4 at QA level (release item B): WSL2 run on the production engine path (guarded launch, per-start check), '
      + 'b11811 Linux CUDA bundle, PARTIAL offload 3 of 36 layers beside the live Windows 8B: READY with the 8 Windows-CPU-made '
      + 'sentinels (min .9996440, shifted control max .586), 8 documents and 4 queries at unit norm, a second start byte-identical',
    qualification: 'Linux x86-64 NVIDIA only; WSL2 only, one host, native Linux untested; a QA run, not a G1 parity grid. Not measured on '
      + 'Linux: full offload (most layers ran on CPU kernels; CUDA kernels at full load, memory, cold start); the 6,274 MiB need and the '
      + 'Linux cost row are the provisional Windows-derived figures; references are the CPU-made sentinels (P3), with no Windows CUDA '
      + '4B vectors retained to compare' },
  { binding: 'llamacpp-cuda-linux/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-0.6B/q8_0/tq1',
    basis: 'CP-stm-122 D4 at QA level (release item B): WSL2 runs through the production Linux broker and guarded worker, b11811 Linux '
      + 'CUDA bundle, full offload: READY with the 8 Windows-CUDA-made sentinels, 8 documents and 4 queries returned at unit norm, '
      + 'a second start byte-identical; sampled shared-GPU used delta 1,329 MiB (Windows-measured addition 1,306) beside the live Windows 8B, one host. '
      + 'Earlier: CP-121 F1 vs Windows CUDA min .9999999',
    qualification: 'Linux x86-64 NVIDIA only; WSL2 only, native Linux untested; a QA run, not a G1 parity grid; Linux cost row provisional' },
  { binding: 'llamacpp-vulkan/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-8B/q8_0/tq1',
    basis: 'CP-stm-122 §3.5: 12 texts Vulkan vs CUDA mean .999854/min .999824; shifted .47',
    qualification: 'Windows x64 b11811; one AMD integrated device/driver; supported, not optimized; per-start sentinels and timing guard other devices' },
  { binding: 'llamacpp-vulkan/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-4B/q8_0/tq1',
    basis: 'CP-stm-122 §3.5: 12 texts Vulkan vs CUDA mean .999759/min .999655; shifted .43',
    qualification: 'Windows x64 b11811; one AMD integrated device/driver; supported, not optimized; D3 delivery check on the candidate' },
  { binding: 'llamacpp-vulkan/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-0.6B/q8_0/tq1',
    basis: 'CP-stm-122 §3.5: 200 texts Vulkan vs CUDA mean .99967/min .99933; shifted .40',
    qualification: 'Windows x64 b11811; one AMD integrated device/driver; supported, not optimized; D3 delivery check on the candidate' },
] as const;
export function admittedBindings(mode: 'gpu' | 'cpu_only' = 'gpu'): readonly BindingId[] {
  return [...new Set(BINDING_ADMISSIONS.filter(row => row.mode === mode).map(row => row.binding))];
}
/** A producer's admission for one geometry never grants another model permission. */
export function bindingAdmitted(binding: string, label: string): boolean {
  return BINDING_ADMISSIONS.some(row => row.binding === binding && row.label === label);
}
