/**
 * Release item M (K-03): when SAMS is off for a folder, say so once in the OpenCode service's own
 * log, so a headless run (`opencode run`, which shows no toast) is not silent. Nothing reaches the
 * agent's context. The plugin API offers no logger, so SAMS appends one line to the service's log
 * file in that file's own key=value form; the file is shared and appended to by every OpenCode
 * process (packages/util/src/observability/logging.ts), so an O_APPEND write is the supported way in.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** OpenCode's log file for this service: `<data>/log/opencode-<channel>.log` on the local channel, else `opencode.log`. */
export function serviceLogFile(openCodeDataDir: string, channel: string | undefined): string {
  return channel === 'local'
    ? join(openCodeDataDir, 'log', `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, '-')}.log`)
    : join(openCodeDataDir, 'log', 'opencode.log');
}

/** One line per folder and reason for the life of this service process. */
const logged = new Set<string>();

export function logSamsOffOnce(file: string, key: string, message: string): void {
  if (logged.has(key)) return;
  logged.add(key);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `timestamp=${new Date().toISOString()} level=INFO run=sams service=sams message=${JSON.stringify(message)}\n`);
  } catch { /* a log line cannot change whether SAMS is off */ }
}

export const SAMS_OFF_LOG = {
  outside: (folder: string) => `SAMS is off in ${folder}: not inside projectRoots; see INSTALL`,
  unset: (folder: string) => `SAMS is off in ${folder}: projectRoots is not set, so SAMS is off in every folder; see INSTALL`,
  unsafe: (folder: string) => `SAMS is off in ${folder}: a home folder or the top of a drive is never a SAMS project; see INSTALL`,
  invalid: (folder: string, options: readonly string[]) => `SAMS is off in ${folder}: its plugin options are not valid (${options.join(', ')}); see INSTALL`,
} as const;
