/** Explicit public test input. Never discover caches from checkout ancestors or HOME/XDG. */
import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';

export const PUBLIC_MODELS_ROOT_ENV = 'SAMS_TEST_PUBLIC_MODELS_ROOT';
export const PUBLIC_MODELS_MARKER = '.sams-test-model-input.json';
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
let absenceReported = false;

/** A missing/unmarked input disables model arms; it never falls back to a live cache.
 * The launcher supplies a retained, authorized copy and its ownership marker. This
 * fixture does not populate, hash, download or change that read-only source.
 * A supplied but rejected input is a test-infrastructure error, never a silent skip.
 */
export function locatePublicTestModelCache(environment: NodeJS.ProcessEnv = process.env): string | null {
  const supplied = environment[PUBLIC_MODELS_ROOT_ENV]?.trim();
  if (!supplied) {
    if (!absenceReported) {
      absenceReported = true;
      console.warn('[SAMS test model input] absent SAMS_TEST_PUBLIC_MODELS_ROOT: model gates are UNRUN, not passed');
    }
    return null;
  }
  if (!isAbsolute(supplied)) throw new Error('public model input rejected: absolute marked copy required');
  const root = resolve(supplied);
  try {
    const inspect = (path: string): Stats | null => {
      // Inspect each prefix BEFORE traversing it, so an onnx/root junction never
      // even leads the probe into its decoy (or an ordinary user's cache).
      let current = parse(path).root, last: Stats | null = null;
      for (const part of path.slice(current.length).split(sep)) {
        current = join(current, part);
        try { last = lstatSync(current); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
        if (last.isSymbolicLink()) throw new Error('redirected input');
      }
      return last;
    };
    if (!inspect(root)?.isDirectory()) throw new Error('not a directory');
    const markerPath = join(root, PUBLIC_MODELS_MARKER);
    const markerStat = inspect(markerPath);
    if (!markerStat?.isFile() || markerStat.nlink !== 1 || markerStat.size > 2048) throw new Error('unmarked input');
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    if (marker.schema !== 'sams.test-model-input/1' || marker.kind !== 'owned-public-copy'
      || typeof marker.owner_session !== 'string' || !marker.owner_session) throw new Error('unmarked input');
    // Validate every source path our staging readers may use, including the
    // deliberately optional fp16 file. Realpath equality rejects linked ancestors.
    for (const relative of ['config.json', 'tokenizer.json', 'tokenizer_config.json',
      'onnx/model_quantized.onnx', 'onnx/model_fp16.onnx']) {
      const path = join(root, ...MODEL_ID.split('/'), ...relative.split('/'));
      const file = inspect(path);
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('not a copied file');
    }
    if (!inspect(join(root, ...MODEL_ID.split('/'), 'onnx', 'model_quantized.onnx'))) throw new Error('q8 absent');
    return root;
  } catch { throw new Error('public model input rejected: unreadable, unmarked, incomplete or redirected copy'); }
}
