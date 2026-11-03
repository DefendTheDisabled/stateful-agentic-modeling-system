/** G1 candidate SOURCE fixture only. Never imported by src/, never a production admission flag.
 * Apply this row on an isolated qualification tree; remove it from any release without G1 PASS evidence.
 */
export const CP121_LINUX_VECTOR_BINDING_ROW = `
  'llamacpp-cuda-linux/q8_0': Object.freeze({ mode: 'gpu', precision: 'q8_0', weights: 'Qwen3-Embedding-8B-Q8_0.gguf',
    modelId: 'Qwen/Qwen3-Embedding-8B-GGUF', modelName: 'Qwen3-Embedding-8B',
    textPreparation: 'tq1', dimensions: 1024, engine: 'llama.cpp',
    modelManifest: QWEN3_8B_GGUF.sha256, tokenizerManifest: QWEN3_8B_GGUF.sha256 }),`;
export function withCp121LinuxBinding(source: string): string {
  const anchor = 'export const VECTOR_BINDINGS = Object.freeze({';
  if (source.split(anchor).length !== 2 || source.includes("'llamacpp-cuda-linux/q8_0':")) throw new Error('CP121_CANDIDATE_SOURCE_MISMATCH');
  return source.replace(anchor, anchor + CP121_LINUX_VECTOR_BINDING_ROW);
}
