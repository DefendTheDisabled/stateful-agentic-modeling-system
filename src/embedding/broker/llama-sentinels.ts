/** CP-stm-108 binding admission. Public synthetic texts only: no project/user content is shipped.
 * Source: frozen G-PAR HTTP helper e1c2f401..., Q8_0, U1/4096, native4096 -> first1024 -> L2/f32.
 * Captured packet e349e979... (2026-10-31), via tests/fixtures/cp108-make-sentinels.py.
 */
import data from './llama-sentinels-data.json';
import { QWEN3_8B_GGUF } from '../../core/model-artifacts.js';

export interface LlamaSentinel { readonly kind: 'query' | 'document'; readonly text: string; readonly vector: readonly number[] }
export const LLAMA_SENTINEL_SOURCE = 'e349e979063883379d2d13e96441cec02a2f06f73693c6e16df6ab1fd0e05e23';
export function decodeLlamaSentinels(asset: unknown): readonly LlamaSentinel[] {
  const value = asset as typeof data | null;
  if (!value || value.schema !== 1 || value.modelSha256 !== QWEN3_8B_GGUF.sha256 || value.queryPreparation !== 'qi1'
    || value.referenceUnit !== 1 || value.sourceSha256 !== LLAMA_SENTINEL_SOURCE || value.records.length !== 8) throw new Error('CP108_SENTINEL_ASSET');
  const sentinels = value.records.map(row => {
    if ((row.kind !== 'query' && row.kind !== 'document') || ![64, 256, 1024, 2048].includes(row.length)
      || typeof row.seed !== 'string' || !row.seed) throw new Error('CP108_SENTINEL_RECORD');
    const bytes = Buffer.from(row.vectorBase64.join(''), 'base64');
    if (bytes.byteLength !== 4096) throw new Error('CP108_SENTINEL_WIDTH');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), vector: number[] = [];
    let norm2 = 0;
    for (let i = 0; i < 1024; i++) {
      const x = view.getFloat32(i * 4, true);
      if (!Number.isFinite(x)) throw new Error('CP108_SENTINEL_VALUE');
      vector.push(x); norm2 += x * x;
    }
    if (Math.abs(Math.sqrt(norm2) - 1) > 1e-3) throw new Error('CP108_SENTINEL_NORM');
    const seed = row.seed + ' ', text = seed.repeat(Math.ceil(row.length / seed.length)).slice(0, row.length);
    return Object.freeze({ kind: row.kind, text, vector: Object.freeze(vector) });
  });
  if (sentinels.filter(s => s.kind === 'query').length !== 4 || sentinels.filter(s => s.kind === 'document').length !== 4) throw new Error('CP108_SENTINEL_KINDS');
  return Object.freeze(sentinels);
}
export const QWEN3_8B_SENTINELS = decodeLlamaSentinels(data);
