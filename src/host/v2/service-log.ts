/**
 * Release item M (K-03): when SAMS is off for a folder, say so once in the OpenCode service's own
 * log, so a headless run (`opencode run`, which shows no toast) is not silent. Nothing reaches the
 * agent's context. A Promise plugin's context has no logger, so SAMS appends one line to the file
 * Core's logger writes, in that file's key=value form. This is not a plugin logging API: the line
 * bypasses Core's level filter, `run=sams` is not a Core run ID, and a line appended during Core's
 * in-place trim can be lost, as Core's own lines can (packages/util/src/observability/logging.ts).
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Core's log folder, by Core's own rule (packages/util/src/global-roots.ts, global.ts):
 * `<XDG_DATA_HOME, else the OS home's .local/share>/opencode/log`. The OS home, not HOME: on Windows
 * the two can differ. Limit: a service whose saved environment changes XDG_DATA_HOME after Core has
 * started (packages/cli/src/server-process.ts) logs there, and this line goes to the new folder.
 */
export function coreLogDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  const data = environment.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'opencode', 'log');
}

/** Core's log file: `opencode-<channel>.log` on the local channel (Core's default), else `opencode.log`. */
export function serviceLogFile(logDirectory: string, channel: string | undefined): string {
  const name = channel ?? 'local';
  return name === 'local'
    ? join(logDirectory, `opencode-${name.replace(/[^a-zA-Z0-9._-]/g, '-')}.log`)
    : join(logDirectory, 'opencode.log');
}

/** Keys written, or being written, by this loaded SAMS module (normally one per service process). */
const logged = new Set<string>();
const writing = new Set<Promise<void>>();

/**
 * One line per key (reason and folder) while this module stays loaded. The write does not block
 * activation; a failed write frees its key, so a later activation of that folder tries again.
 */
export function logSamsOffOnce(file: string, key: string, message: string): void {
  if (logged.has(key)) return;
  logged.add(key);
  const line = `timestamp=${new Date().toISOString()} level=INFO run=sams service=sams message=${JSON.stringify(message)}\n`;
  const write: Promise<void> = mkdir(dirname(file), { recursive: true })
    .then(() => appendFile(file, line))
    .catch(() => { logged.delete(key); })   // a log line cannot change whether SAMS is off
    .finally(() => { writing.delete(write); });
  writing.add(write);
}

/** Resolves when every line started so far has been written or has failed. */
export async function samsOffLogSettled(): Promise<void> {
  while (writing.size) await Promise.all([...writing]);
}

export const SAMS_OFF_LOG = {
  unset: (folder: string) => `SAMS is off in ${folder}: no projectRoots are configured, so SAMS is off in every folder; see docs/requirements-and-setup.md`,
  outside: (folder: string) => `SAMS is off in ${folder}: not inside projectRoots; see docs/requirements-and-setup.md`,
  excluded: (folder: string) => `SAMS is off in ${folder}: it is inside projectRoots but under projectRootsExclude; see docs/requirements-and-setup.md`,
  unsafe: (folder: string) => `SAMS is off in ${folder}: a home folder or the top of a drive is never a SAMS project; see docs/requirements-and-setup.md`,
  storageOutside: (folder: string) => `SAMS is off in ${folder}: a database or backup it would use (its .state folder, backup_path or a federation peer) is outside projectRoots or under projectRootsExclude; see docs/requirements-and-setup.md`,
  storageUnsafe: (folder: string) => `SAMS is off in ${folder}: a database or backup it would use (its .state folder, backup_path or a federation peer) is in a home folder or at the top of a drive; see docs/requirements-and-setup.md`,
  invalid: (folder: string, options: readonly string[]) => `SAMS is off in ${folder}: its plugin options are not valid (${options.join(', ')}); see docs/requirements-and-setup.md`,
} as const;
