/** The single pure formula for persistent broker state root R. discovery.ts re-exports this contract.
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
export const RUNTIME_DIRECTORY_SEGMENTS = ['sams', 'broker'] as const;
export interface RuntimeDirectoryEnvironment {
  readonly XDG_STATE_HOME?: string | undefined;
  readonly LOCALAPPDATA?: string | undefined;
  readonly [key: string]: string | undefined;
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
  return { path: join(base, ...RUNTIME_DIRECTORY_SEGMENTS), branch };
}
export function resolveRuntimeDirectory(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  return resolveRuntimeDirectoryWithBranch(env, platform, home).path;
}
