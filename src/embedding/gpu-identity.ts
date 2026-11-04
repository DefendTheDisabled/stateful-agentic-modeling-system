/** Model-free machine/boot identity shared by detection and timing records. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
export const LINUX_MACHINE_ID_FILE = '/etc/machine-id';
export const LINUX_BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
export type DetectionFileReader = (path: string) => string;
const readText: DetectionFileReader = path => readFileSync(path, 'utf8');
export const validMachineId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
export const validBootId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export function readLinuxMachineId(read: DetectionFileReader = readText): string | null {
  try { const id = read(LINUX_MACHINE_ID_FILE).trim(); return validMachineId(id) ? id : null; } catch { return null; }
}
export function readLinuxBootId(read: DetectionFileReader = readText): string | null {
  try { const id = read(LINUX_BOOT_ID_FILE).trim(); return validBootId(id) ? id : null; } catch { return null; }
}
/** Deliberately host-name scoped, not a universal machine identity; same-name/shared-root collisions remain disclosed. */
export function windowsMachineId(name?: string): string | null {
  try { const actual = name ?? hostname(); return actual ? createHash('sha256').update('win32-host:' + actual).digest('hex').slice(0, 32) : null; }
  catch { return null; }
}
/** Approximate once-per-boot de-duplication, rounded to ten seconds as CP-stm-122 specifies. */
export function windowsBootId(nowMs = Date.now(), uptimeSeconds?: number): string | null {
  try {
    const up = uptimeSeconds ?? uptime();
    if (!Number.isFinite(nowMs) || !Number.isFinite(up) || up < 0) return null;
    const boot = Math.round((nowMs - up * 1000) / 10_000) * 10_000;
    const hex = createHash('sha256').update(String(boot)).digest('hex').slice(0, 32);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch { return null; }
}
export function gpuMachineId(platform: string = process.platform, read: DetectionFileReader = readText): string | null {
  return platform === 'win32' ? windowsMachineId() : platform === 'linux' ? readLinuxMachineId(read) : null;
}
