/** Model-free binding costs shared by calibration, the client and the queue. */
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
export const BINDING_COSTS: readonly BindingCost[] = Object.freeze([
  Object.freeze({ binding: 'cpu/q8', perItemMs: 300, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'B5 run b5-cpu-20260904-070724; median of 3 at 2048 chars, max over N (298.9); '
      + 'existing shared establishment patience; constants/client at fa720c9f' }),
  Object.freeze({ binding: 'webgpu/fp16', perItemMs: 38, unitItems: 32, establishmentPatienceMs: 3540,
    idleRetirementMs: 300_000, serverShape: null, provisional: false,
    provenance: 'B1 run b1gpu-20260905-013744; median of 3 at 2048 chars, max over N (38.00 at N=1); '
      + 'cold-start p95 2832 ms × 1.25; constants/client at fa720c9f' }),
  Object.freeze({ binding: 'llamacpp-cuda/q8_0', perItemMs: 325, unitItems: 1, establishmentPatienceMs: 8000,
    idleRetirementMs: 1_800_000, serverShape: Object.freeze({ parallel: 1, context: 4096, batch: 2048, microbatch: 2048 }),
    provisional: true,
    provenance: 'CP-108 §1.3 native HTTP longest document only; U/per-item cost await G-F3B, patience awaits G-COLD; '
      + '8000 ms is the cap, NOT a measurement; 30-minute retirement is Sean D4, not provisional' }),
]);
export function bindingCostFor(binding: string): BindingCost | null { return BINDING_COSTS.find(cost => cost.binding === binding) ?? null; }
