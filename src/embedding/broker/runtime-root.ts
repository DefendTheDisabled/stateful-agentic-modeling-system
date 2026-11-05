/** The single pure formula for persistent broker state root R. discovery.ts re-exports this contract.
 * Kept independent of discovery/protocol/verification so synchronous default selection remains a leaf.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
export const RUNTIME_DIRECTORY_SEGMENTS = ['sams', 'broker'] as const;
export interface RuntimeDirectoryEnvironment {
  readonly XDG_STATE_HOME?: string | undefined;
  readonly LOCALAPPDATA?: string | undefined;
  readonly [key: string]: string | undefined;
}
export type RuntimeDirectoryBranch = 'xdg_state_home' | 'localappdata' | 'home_appdata_local' | 'home_local_state';
export interface ResolvedRuntimeDirectory { readonly path: string; readonly branch: RuntimeDirectoryBranch }
export function resolveRuntimeDirectoryWithBranch(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): ResolvedRuntimeDirectory {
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
