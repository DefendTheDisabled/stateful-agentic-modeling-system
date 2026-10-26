import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** CLI database-path.ts at 8408fe5178. No directory-name/channel inference. */
export function resolveDatabasePath(channel: string, environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: () => string = homedir): string {
  // Native global-roots.ts uses os.homedir(), including on Windows. HOME/USERPROFILE
  // in a supplied environment do not override that OS decision.
  const home = homeDirectory();
  const data = join(environment.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode');
  const filename = environment.OPENCODE_DB ??
    (['latest', 'dev', 'beta', 'next', 'prod'].includes(channel)
      || environment.OPENCODE_DISABLE_CHANNEL_DB === '1' || environment.OPENCODE_DISABLE_CHANNEL_DB === 'true'
      ? 'opencode.db' : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, '-')}.db`);
  if (filename === ':memory:') throw new Error('OPENCODE_DB=:memory: is unavailable to an independent reader');
  return resolve(data, filename);
}
