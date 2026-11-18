import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export function resolvePaths(directory: string, environment: NodeJS.ProcessEnv = process.env) {
  if (!isAbsolute(directory)) throw new Error('SAMS v2 requires an absolute Location directory');
  const home = environment.HOME || environment.USERPROFILE || homedir();
  const xdgConfig = environment.XDG_CONFIG_HOME || join(home, '.config');
  const config = environment.OPENCODE_CONFIG_DIR || join(xdgConfig, 'opencode');
  const data = join(environment.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode');
  const state = join(environment.XDG_STATE_HOME || join(home, '.local', 'state'), 'opencode');
  return { project: resolve(directory), home, config: resolve(config), data: resolve(data), state: resolve(state), environment: { ...environment, HOME: home, OPENCODE_CONFIG_DIR: config } };
}
