/** CP-stm-121: pure capacity policy, shared by default selection and worker admission.
 * These are Windows measurements transferred provisionally to Linux until G1/G2.
 */
// Structural unit type here keeps this leaf independent of profiles and artifact verification.
type LlamaUnitItems = 1 | 2 | 4 | 8;

export const LLAMA_ADDED_MIB: Readonly<Record<LlamaUnitItems, number>> = Object.freeze({ 1: 8812, 2: 9388, 4: 10540, 8: 12365 });
export const NOMIC_RESIDENT_MIB = 1840;
export const LLAMA_TOTAL_MARGIN_MIB = 1024;
export function requiredLlamaTotalMiB(u: LlamaUnitItems, platform: string = process.platform): number {
  return LLAMA_ADDED_MIB[u] + (platform === 'linux' ? 0 : NOMIC_RESIDENT_MIB) + LLAMA_TOTAL_MARGIN_MIB;
}
