/** Test-only whole-base compatibility. No production module/body is mocked.
 * A genuinely absent NEW feature fails in its named test, not at discovery.
 * Import/evaluation errors in an EXISTING source module still propagate. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function optionalSourceModule(file: string): Promise<Record<string, any>> {
  const path = join(import.meta.dir, '..', '..', '..', file);
  return existsSync(path) ? import(pathToFileURL(path).href) : {};
}
export function feature<T>(source: Record<string, any>, name: string): T {
  if (source[name] !== undefined) return source[name] as T;
  return function missingFeature() { throw new Error(`CP106 feature contract missing in whole base: ${name}`); } as unknown as T;
}
