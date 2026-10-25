/** Host-only failed-connect witness, lazily reached from productionConnect.
 * Deliberately separate from the closed worker native binding in ffi-linux.ts.
 */
import { cc, ptr } from 'bun:ffi';
import source from './linux-connect-native.c' with { type: 'file' };

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('linux_connect_abi_unqualified');
const createNative = () => cc({ source, flags: ['-nostdlib'],
  symbols: { sams_unix_connect_result: { args: ['ptr'], returns: 'int' } } });
let native: ReturnType<typeof createNative> | null = null;

/** Affirm only a CURRENT kernel refusal/absence, not another translated error.
 * Success, backlog, interruption, resource/permission failures and unknown all
 * remain non-observations. No independent deadline is introduced; synchronous
 * compilation is not preemptible by the caller's timer. No model, process,
 * timer or durable record is created.
 */
export function linuxConnectIsUnreachable(endpoint: string): boolean {
  const path = Buffer.from(endpoint, 'utf8');
  if (!endpoint.startsWith('/') || endpoint.includes('\0') || path.length > 107) return false;
  const terminated = Buffer.concat([path, Buffer.from([0])]);
  // Compile failures do not poison ESM evaluation: retry on a later call. A
  // missing source asset is a structural installation fault requiring repair.
  const result = (native ??= createNative()).symbols.sams_unix_connect_result(ptr(terminated));
  return result === -2 || result === -111; // ENOENT / ECONNREFUSED, independently observed now
}
