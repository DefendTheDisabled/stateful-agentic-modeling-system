import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SAMSError, ValidationError } from '../../errors.js';

const absolute = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && isAbsolute(value) && (process.platform !== 'win32' || !/^[/\\](?![/\\])/.test(value));

/** Resolve existing ancestors too: a not-yet-created DB below a junction must not escape. */
function canonical(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try { current = join(realpathSync.native(current), ...tail); break; }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      tail.unshift(basename(current)); current = parent;
    }
  }
  return process.platform === 'win32' ? current.toLowerCase() : current;
}

export function projectRootsPolicy(options: Record<string, unknown> = {}) {
  const contained = Object.hasOwn(options, 'projectRoots');
  const values = options.projectRoots;
  const invalid = contained && (!Array.isArray(values) || !values.every(absolute));
  let roots: string[] = [];
  if (contained && !invalid) {
    try { roots = (values as string[]).map(canonical); } catch { /* unverifiable roots admit nothing */ }
  }
  const allows = (path: string): boolean => {
    if (!contained) return true; // normal default: no probe and no new restriction
    if (invalid || roots.length === 0) return false;
    try {
      const target = canonical(path);
      return roots.some(root => { const suffix = relative(root, target);
        return suffix === '' || suffix !== '..' && !suffix.startsWith('..\\') && !suffix.startsWith('../') && !isAbsolute(suffix); });
    } catch { return false; }
  };
  return { contained, invalid, allows, admit(path: string): void {
    if (!allows(path)) throw new SAMSError('OUTSIDE_PROJECT_ROOTS', "SAMS will not access storage outside this OpenCode home's projectRoots.");
  } };
}

export function containedFederationRoot(options: Record<string, unknown>): string | false {
  const value = Object.hasOwn(options, 'federationRoot') ? options.federationRoot : false;
  if (value === false || absolute(value)) return value;
  throw new ValidationError('SAMS federationRoot must be false or an absolute folder path.', 'federationRoot');
}
