/** CP-stm-097 B §5.1/§5.2: read-only machine facts for setup. Bounded child reads, stat/statfs and existing
 * record readers; no hashing, network or write. */
import { readFile, stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runOwnedProbe, type OwnedProbeOptions, type OwnedProbeResult } from '../broker/owned-probe.js';

export type ProbeRunner = (executable: string, args: readonly string[], options: OwnedProbeOptions) => Promise<OwnedProbeResult>;
export interface NvidiaCard {
  readonly index: number; readonly name: string; readonly totalMiB: number;
  readonly driver: string; readonly driverMajor: number | null; readonly computeCapability: number | null;
}
/** null: not read (no tool, a failed query or an unparseable line), which is never a negative result. */
export type NvidiaRead = readonly NvidiaCard[] | null;

/** The child environment carries only what locating and running the tool needs: never proxy or credential variables. */
// Windows nvidia-smi fails ("Failed to initialize NVML: Unknown Error") without ProgramFiles/ProgramW6432, which it
// uses to find NVML (measured on this build's target, driver 610.88). Windows names match case-insensitively, once each.
export function probeEnvironment(environment: NodeJS.ProcessEnv, platform: string): Record<string, string> {
  if (platform !== 'win32') return Object.fromEntries(['PATH', 'LANG'].filter(key => environment[key]).map(key => [key, environment[key]!]));
  const names = Object.keys(environment);
  const out: Record<string, string> = {};
  for (const wanted of ['PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'ProgramFiles', 'ProgramW6432']) {
    const key = names.find(name => name.toLowerCase() === wanted.toLowerCase() && environment[name]);
    if (key) out[wanted] = environment[key]!;
  }
  return out;
}
export function parseNvidiaSmi(text: string): NvidiaRead {
  const cards: NvidiaCard[] = [];
  for (const line of text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const fields = line.split(',').map(field => field.trim());
    if (fields.length !== 5) return null;
    const [index, name, memory, driver, capability] = fields as [string, string, string, string, string];
    if (!/^\d+$/.test(index) || !/^\d+$/.test(memory) || !name || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) return null;
    const major = /^(\d+)(?:\.\d+)*$/.exec(driver);
    const cc = /^\d+\.\d+$/.test(capability) ? Number(capability) : null;
    cards.push({ index: Number(index), name, totalMiB: Number(memory), driver, driverMajor: major ? Number(major[1]) : null, computeCapability: cc });
  }
  return cards.length ? cards : null;
}
const NVIDIA_SMI_ARGS = ['--query-gpu=index,name,memory.total,driver_version,compute_cap', '--format=csv,noheader,nounits'];
export async function readNvidia(options: { readonly platform: string; readonly environment: NodeJS.ProcessEnv;
  readonly probe?: ProbeRunner; readonly signal?: AbortSignal; readonly which?: (name: string, path: string) => string | null }): Promise<NvidiaRead> {
  const env = probeEnvironment(options.environment, options.platform);
  const path = env.PATH ?? env.Path ?? '';
  const which = options.which ?? ((name: string, searchPath: string) => Bun.which(name, { PATH: searchPath }));
  // WSL's NVIDIA tools live outside the distribution's PATH.
  const executable = which('nvidia-smi', path) ?? (options.platform === 'linux' ? which('nvidia-smi', '/usr/lib/wsl/lib') : null);
  if (!executable) return null;
  try {
    const result = await (options.probe ?? runOwnedProbe)(executable, NVIDIA_SMI_ARGS, { cwd: dirname(executable), env,
      signal: options.signal, timeoutMs: 10_000, maxOutputBytes: 65_536 });
    return result.exitCode === 0 && !result.overflow && !result.timedOut && !result.aborted ? parseNvidiaSmi(result.text) : null;
  } catch { return null; }
}

export interface LinuxFacts {
  /** 'glibc 2.39' → 2.39; null when not read. */
  readonly glibc: number | null;
  readonly systemConfig: 'absent' | 'present' | 'unknown';
  readonly wsl: boolean;
}
export async function readLinuxFacts(options: { readonly environment: NodeJS.ProcessEnv; readonly probe?: ProbeRunner;
  readonly systemConfigPath?: string; readonly readText?: (path: string) => Promise<string> }): Promise<LinuxFacts> {
  const env = probeEnvironment(options.environment, 'linux');
  let glibc: number | null = null;
  const getconf = Bun.which('getconf', { PATH: env.PATH ?? '/usr/bin:/bin' });
  if (getconf) {
    const result = await (options.probe ?? runOwnedProbe)(getconf, ['GNU_LIBC_VERSION'], { cwd: '/', env, timeoutMs: 10_000, maxOutputBytes: 4096 })
      .catch(() => null);
    const match = result?.exitCode === 0 ? /glibc\s+(\d+)\.(\d+)/.exec(result.text) : null;
    if (match) glibc = Number(match[1]) + Number(match[2]) / 100;
  }
  let systemConfig: LinuxFacts['systemConfig'] = 'unknown';
  try { await stat(options.systemConfigPath ?? '/etc/llama.cpp/config.ini'); systemConfig = 'present'; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') systemConfig = 'absent'; }
  const read = options.readText ?? ((path: string) => readFile(path, 'utf8'));
  const release = await read('/proc/sys/kernel/osrelease').catch(() => '');
  return { glibc, systemConfig, wsl: /microsoft|wsl/i.test(release) || !!options.environment.WSL_DISTRO_NAME };
}
/** glibc as a comparable number: 2.38 → 2.38, 2.4 → 2.04. */
export const GLIBC_FLOOR = 2.38;

/** Free bytes on the file system that holds (or will hold) M: statfs of its nearest existing ancestor. */
export async function freeBytes(path: string): Promise<number | null> {
  for (let current = path; ; current = dirname(current)) {
    try { const info = await statfs(current); return Number(info.bavail) * Number(info.bsize); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      if (dirname(current) === current) return null;
    }
  }
}
