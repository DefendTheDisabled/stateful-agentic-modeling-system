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
  const keys = ['projectRoots', 'projectRootsExclude'] as const;
  const contained = keys.some(key => Object.hasOwn(options, key));
  const invalidOptions: Array<(typeof keys)[number]> = [];
  const [roots, exclusions] = keys.map(key => {
    if (!Object.hasOwn(options, key)) return undefined;
    const values = options[key];
    if (!Array.isArray(values) || !values.every(absolute)) { invalidOptions.push(key); return []; }
    try { return (values as string[]).map(canonical); }
    catch { invalidOptions.push(key); return []; }
  });
  const allows = (path: string): boolean => {
    if (invalidOptions.length || roots?.length === 0) return false;
    if (!contained || roots === undefined && !exclusions?.length) return true; // unrestricted: no target probe
    try {
      const target = canonical(path);
      const matches = (root: string) => { const suffix = relative(root, target);
        return suffix === '' || suffix !== '..' && !suffix.startsWith('..\\') && !suffix.startsWith('../') && !isAbsolute(suffix); };
      return !(exclusions ?? []).some(matches) && (roots === undefined || roots.some(matches));
    } catch { return false; }
  };
  return { contained, invalid: invalidOptions.length > 0, invalidOptions, allows, admit(path: string): void {
    if (!allows(path)) throw new SAMSError('OUTSIDE_PROJECT_ROOTS', "SAMS will not access storage outside this OpenCode home's projectRoots or under its projectRootsExclude.");
  } };
}

export function containedFederationRoot(options: Record<string, unknown>): string | false {
  const value = Object.hasOwn(options, 'federationRoot') ? options.federationRoot : false;
  if (value === false || absolute(value)) return value;
  throw new ValidationError('SAMS federationRoot must be false or an absolute folder path.', 'federationRoot');
}
