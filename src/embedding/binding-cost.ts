/** Model-free binding costs shared by calibration, the client and the queue. */
import { QWEN3_8B_GGUF } from '../core/model-artifact-data.js';
import { LLAMA_MODELS, llamaModel } from './llama-models.js';
export interface BindingCost {
  readonly binding: string;
  readonly perItemMs: number;
  readonly unitItems: number;
  readonly establishmentPatienceMs: number;
  readonly idleRetirementMs: number;
  readonly serverShape: { readonly parallel: number; readonly context: number; readonly batch: number; readonly microbatch: number } | null;
  /** True while `perItemMs` (the worst-input deadline cost) is not yet measured; it covers no other field. */
  readonly provisional: boolean;
  readonly provenance: string;
  /**
   * CP-stm-108: the measured broker fill rate for status estimates (stream C's remaining-time figure).
   * Never a deadline basis: `perItemMs` is the per-item cost at the longest input and feeds batch
   * deadlines. Measured on one computer (no per-computer rate is recorded); null = not measured.
   */
  readonly fillRate: { readonly msPerText: number; readonly textsPerSecond: number; readonly provenance: string } | null;
  /**
   * CP-stm-108 field fix (ISC 16072): the shortest foreground `query` request wait this binding is given, end to end.
   * Absent: the incumbent formula alone (`EMBEDDING_QUERY_TIMEOUT_MS` + one chunk's worst case). A single-item binding's
   * chunk term is small, so the formula left the 8B 688 ms against nomic's 2,024, and ordinary client-side contention
   * (a concurrent tool holding the plugin's event loop, foreground peers ahead in the queue) expired answered queries.
   */
  readonly queryWaitFloorMs?: number;
}
/**
 * Nomic webgpu/fp16's incumbent foreground query wait: 200 ms + one 32-item chunk at 38 ms x 1.5 (1,824). The 8B rows
 * take it as their floor so the switch keeps the wall-clock tolerance queries had; a test asserts it equals the formula.
 */
export const NOMIC_QUERY_TOLERANCE_MS = 2_024;
/** CP-stm-122 owner ruling: includes head-of-line allowance while preserving the incumbent shared bounds. */
export const NEW_LLAMA_PER_ITEM_MS = 372;
export const BINDING_COSTS: readonly BindingCost[] = Object.freeze([
  Object.freeze({ binding: 'cpu/q8', perItemMs: 300, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'B5 run b5-cpu-20260904-070724; median of 3 at 2048 chars, max over N (298.9); '
      + 'existing shared establishment patience; constants/client at fa720c9f', fillRate: null }),
  Object.freeze({ binding: 'webgpu/fp16', perItemMs: 38, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'B1 run b1gpu-20260905-013744; median of 3 at 2048 chars, max over N (38.00 at N=1); '
      + 'cold-start p95 2832 ms × 1.25; constants/client at fa720c9f', fillRate: null }),
  Object.freeze({ binding: 'llamacpp-cuda/q8_0', perItemMs: 325, unitItems: 1, establishmentPatienceMs: 8000,
    idleRetirementMs: 1_800_000, serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }),
    provisional: false,
    provenance: 'perItemMs 325: measured-sufficient, kept as the deadline basis (G-F3B Arm C, evidence/cp108/impl/g-f3b): '
      + 'measured ~200 ms per longest item would expire all 16 Arm C 64-item parents (budget 2,000 + 96 x perItemMs) and give a '
      + '500 ms question deadline against a 462 ms worst question; 325 leaves 1.36x the worst parent and 1.49x the worst question; unitItems 1: G-F3B selected and confirmed U=1 (evidence/cp108/impl/g-f3b); establishmentPatienceMs '
      + '8000: G-COLD p95 + 1 s exceeds the 8 s cap (evidence/cp108/impl/g-cold); 30-minute retirement is CP-108 decision D4',
    fillRate: Object.freeze({ msPerText: 149, textsPerSecond: 6.70,
      provenance: 'measured on this machine (RTX 5060 Ti 16 GB) only: CP-108 stream F state fill of a state-model copy, '
        + '8,607 texts, U=1, 32-text calls, p50 153 / p95 175 ms per text per call; '
        + 'Artifacts_Agents/evidence/cp108/impl/g-rehearse/CP-stm-108-F-state-fill.md at state-model 8742e07c' }),
    queryWaitFloorMs: NOMIC_QUERY_TOLERANCE_MS }),
  Object.freeze({ binding: 'llamacpp-cuda-linux/q8_0', perItemMs: 325, unitItems: 1, establishmentPatienceMs: 8000,
    idleRetirementMs: 1_800_000, serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }),
    provisional: true, provenance: 'CP-stm-121: Windows CP-108 U=1 costs transferred provisionally; Linux G1/G2 still owed',
    fillRate: Object.freeze({ msPerText: 149, textsPerSecond: 6.70,
      provenance: 'Provisional transfer of CP-108 Windows RTX 5060 Ti fill rate; not a Linux measurement (CP-stm-121)' }),
    queryWaitFloorMs: NOMIC_QUERY_TOLERANCE_MS }),
  ...Object.values(LLAMA_MODELS).filter(model => model.artifact.sha256 !== QWEN3_8B_GGUF.sha256).flatMap(model =>
    ['llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0'].map(binding => Object.freeze({
      binding: `${binding}#${model.modelName}`, perItemMs: NEW_LLAMA_PER_ITEM_MS, unitItems: 1, establishmentPatienceMs: 8000,
      idleRetirementMs: 1_800_000, serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }),
      provisional: true, provenance: `CP-stm-122 §3.3: 372 ms worst-input budget and timing bar, shared bounds preserved; ${model.friendlyName}; `
        + (model.nativeDims === 2560 ? 'P2 U=1 timing pending; Gate 1 p=4 timing is not this cost'
          : 'CP-108 B2 G-PAR measured timings are provenance, not a worst-input U=1 budget'), fillRate: null,
    }))),
  ...Object.values(LLAMA_MODELS).map(model => Object.freeze({
    binding: model.artifact.sha256 === QWEN3_8B_GGUF.sha256 ? 'llamacpp-vulkan/q8_0' : `llamacpp-vulkan/q8_0#${model.modelName}`,
    perItemMs: NEW_LLAMA_PER_ITEM_MS, unitItems: 1, establishmentPatienceMs: 8000, idleRetirementMs: 1_800_000,
    serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }), provisional: true,
    provenance: `CP-stm-122 §3.3: 372 ms worst-input budget and timing bar, shared bounds preserved; ${model.friendlyName}; `
      + 'Vulkan parity on one AMD iGPU is not a discrete-card throughput measurement; supported, not optimized', fillRate: null,
  })),
]);
/** Incumbent keys stay byte-identical. Unknown models never inherit the 8B budget. */
export function bindingCostKey(binding: string, manifest?: string): string {
  if (!binding.startsWith('llamacpp-') || manifest === undefined || manifest === QWEN3_8B_GGUF.sha256) return binding;
  const model = llamaModel(manifest);
  if (!model) throw new RangeError('CP122_UNKNOWN_LLAMA_COST');
  return `${binding}#${model.modelName}`;
}
export function bindingCostFor(binding: string, manifest?: string): BindingCost | null {
  const key = bindingCostKey(binding, manifest);
  return BINDING_COSTS.find(cost => cost.binding === key) ?? null;
}
