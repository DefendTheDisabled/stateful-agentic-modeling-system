/** Test-only SOURCE fixture: removes CP-121's production Linux admission from an isolated loader, so the
 * unadmitted paths (gpu_unadmitted, binding_not_admitted) stay tested after G1 admission. Never imported by
 * src/, never a release flag. Both rows are removed together, as they were added together (CP-121 §3.5).
 */
const ADMISSION_ROW = /\n *\/\/ CP-stm-121 G1 fallback[^\n]*\n *\{ binding: 'llamacpp-cuda-linux\/q8_0'[\s\S]*?\},(?=\n)/;
// Release item B (CP-122 D4) adds the Linux small-tier rows (0.6B now; 4B once its QA run passes) under one
// comment block; 'unadmitted' removes that whole block, so no Linux row remains.
const SMALL_TIER_ROWS = /\n *\/\/ Release item B \(state-model:1456 #10[^\n]*(?:\n *\/\/[^\n]*)*(?:\n *\{ binding: 'llamacpp-cuda-linux\/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-(?:4B|0\.6B)\/q8_0\/tq1',[\s\S]*?\},)+(?=\n)/;
const VECTOR_ROW = /\n *\/\/ CP-stm-121: the Linux producing label[^\n]*\n *'llamacpp-cuda-linux\/q8_0': Object\.freeze\(\{[\s\S]*?\}\),(?=\n)/;
function removeOnce(source: string, row: RegExp, what: string): string {
  const matches = source.replaceAll('\r\n', '\n').match(new RegExp(row.source, 'g')) ?? [];
  if (matches.length !== 1) throw new Error(`CP121_UNADMIT_SOURCE_MISMATCH:${what}:${matches.length}`);
  return source.replaceAll('\r\n', '\n').replace(row, '');
}
/** For binding-admissions.ts. */
export function withoutCp121LinuxAdmission(source: string): string {
  return removeOnce(removeOnce(source, ADMISSION_ROW, 'binding-admissions'), SMALL_TIER_ROWS, 'binding-admissions-small-tiers');
}
/** For vector-space.ts. */
export function withoutCp121LinuxVectorBinding(source: string): string {
  return removeOnce(source, VECTOR_ROW, 'vector-space');
}
