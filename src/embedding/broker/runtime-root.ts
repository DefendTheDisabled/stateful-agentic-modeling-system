/** The single pure formulas for persistent broker state root R and the default model root M, and the
 * one definition of the ACF/sams segments beneath their bases. discovery.ts re-exports the R contract.
 * Kept independent of discovery/protocol/verification so synchronous default selection remains a leaf.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
export type EmbeddingRootKey = 'SAMS_BROKER_RUNTIME_DIR' | 'SAMS_MODELS_ROOT';
export class EmbeddingRootInvalidError extends Error {
  readonly code = 'SAMS_EMBEDDING_ROOT_INVALID';
  constructor(readonly key: EmbeddingRootKey) {
    super(`${key} must be an absolute path without NUL characters`);
    this.name = 'EmbeddingRootInvalidError';
  }
}
/** Empty is absent; a malformed address never silently selects another realm. No I/O. */
export function embeddingRootOverride(key: EmbeddingRootKey, env: RuntimeDirectoryEnvironment = process.env): string | undefined {
  const value = env[key];
  if (!value) return undefined;
  if (!isAbsolute(value) || value.includes('\0')) throw new EmbeddingRootInvalidError(key);
  return resolve(value);
}
/** Acceptance borrows a realm without acquiring process-lifecycle authority. No I/O. */
export function brokerJoinOnly(env: RuntimeDirectoryEnvironment = process.env): boolean | 'invalid' {
  const value = env.SAMS_BROKER_JOIN_ONLY;
  return !value ? false : value === '1' ? true : 'invalid';
}
/** The two default SAMS embedding folders: model files M and broker runtime R. */
export type SamsDefaultFolder = 'models' | 'broker';
/**
 * The segments a default SAMS embedding folder takes beneath its base: ACF's per-user folder,
 * `ACF` on Windows and `acf` elsewhere, then `sams` and the folder. This is the only place the
 * segments are defined; every default branch of M and R, and any text naming them, reads them
 * here so the two folders cannot drift apart. A supplied SAMS_MODELS_ROOT or
 * SAMS_BROKER_RUNTIME_DIR is used as given and never receives them. No I/O.
 */
export function samsDefaultFolderSegments(folder: SamsDefaultFolder, platform: string = process.platform): readonly [string, 'sams', SamsDefaultFolder] {
  return [platform === 'win32' ? 'ACF' : 'acf', 'sams', folder];
}
/** A default SAMS embedding folder beneath `base` (an XDG or platform base folder). No I/O. */
export function samsDefaultFolder(base: string, folder: SamsDefaultFolder, platform: string = process.platform): string {
  return join(base, ...samsDefaultFolderSegments(folder, platform));
}
export interface RuntimeDirectoryEnvironment {
  readonly XDG_STATE_HOME?: string | undefined;
  readonly LOCALAPPDATA?: string | undefined;
  readonly [key: string]: string | undefined;
}
export interface ModelsRootEnvironment {
  readonly XDG_CACHE_HOME?: string | undefined;
  readonly LOCALAPPDATA?: string | undefined;
  readonly [key: string]: string | undefined;
}
/**
 * The default model root M, used when SAMS_MODELS_ROOT is absent. `||` throughout, as for R: an
 * empty XDG_CACHE_HOME or LOCALAPPDATA falls through rather than yielding a root relative to the
 * caller's working directory. No I/O.
 */
export function resolveDefaultModelsRoot(
  env: ModelsRootEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  const base = env.XDG_CACHE_HOME
    || (platform === 'win32' ? (env.LOCALAPPDATA || join(home, 'AppData', 'Local')) : join(home, '.cache'));
  return samsDefaultFolder(base, 'models', platform);
}
export type RuntimeDirectoryBranch = 'supplied' | 'xdg_state_home' | 'localappdata' | 'home_appdata_local' | 'home_local_state';
export interface ResolvedRuntimeDirectory { readonly path: string; readonly branch: RuntimeDirectoryBranch }
export function resolveRuntimeDirectoryWithBranch(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): ResolvedRuntimeDirectory {
  const supplied = embeddingRootOverride('SAMS_BROKER_RUNTIME_DIR', env);
  if (supplied) return { path: supplied, branch: 'supplied' };
  // `||` is intentional: an empty XDG value must not fork R relative to a caller's cwd.
  let base: string;
  let branch: RuntimeDirectoryBranch;
  if (env.XDG_STATE_HOME) {
    base = env.XDG_STATE_HOME;
    branch = 'xdg_state_home';
  } else if (platform === 'win32') {
    if (env.LOCALAPPDATA) {
      base = env.LOCALAPPDATA;
      branch = 'localappdata';
    } else {
      base = join(home, 'AppData', 'Local');
      branch = 'home_appdata_local';
    }
  } else {
    base = join(home, '.local', 'state');
    branch = 'home_local_state';
  }
  return { path: samsDefaultFolder(base, 'broker', platform), branch };
}
export function resolveRuntimeDirectory(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  return resolveRuntimeDirectoryWithBranch(env, platform, home).path;
}
