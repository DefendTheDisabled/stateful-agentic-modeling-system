/** CP-stm-097 B §5.4 steps 1–2: immutable numbered claims and atomically replaced job records under M/.sams-setup.
 * A claim is superseded only when settled: its job record is final, its owner's death is established in the
 * owner's own platform, host and (Linux) boot and PID namespace, or the user created claim-<n>.released. */
import { link, mkdir, readFile, readdir, readlink, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { readLinuxBootId } from '../gpu-identity.js';
import type { SetupOptionId } from './catalog.js';

export const SETUP_DIRECTORY = '.sams-setup';
export const CLAIM_SCHEMA = 'sams.model-setup.claim/1';
export const JOB_SCHEMA = 'sams.model-setup.job/1';
export const FINAL_STATES = ['installed', 'measured', 'needs_decision', 'failed', 'cancelled'] as const;
export type FinalState = typeof FINAL_STATES[number];
export type JobPhase = 'starting' | 'engine_download' | 'engine_assembly' | 'engine_placement' | 'detection'
  | 'model_download' | 'model_placement' | 'receipt' | 'finishing';
export interface SetupOwner {
  readonly platform: string; readonly host: string; readonly pid: number;
  readonly bootId?: string; readonly pidNamespace?: string;
}
export interface ClaimRecord {
  readonly schema: typeof CLAIM_SCHEMA; readonly n: number; readonly jobId: string; readonly planDigest: string;
  readonly option: SetupOptionId; readonly owner: SetupOwner; readonly startedAtMs: number;
}
export interface JobRecord {
  readonly schema: typeof JOB_SCHEMA; readonly id: string; readonly claim: number; readonly option: SetupOptionId;
  readonly planDigest: string; readonly source: 'network' | 'from';
  readonly state: 'running' | FinalState; readonly phase: JobPhase;
  readonly bytesDone: number; readonly bytesTotal: number;
  readonly cause?: string; readonly outcome?: string;
  readonly startedAtMs: number; readonly updatedAtMs: number; readonly owner: SetupOwner;
  /** In memory only: the final record could not be written (audit R2-01); never a success for the CLI. */
  readonly recordUnwritten?: boolean;
}

export const setupDirectory = (modelsRoot: string) => join(modelsRoot, SETUP_DIRECTORY);
export const claimPath = (modelsRoot: string, n: number) => join(setupDirectory(modelsRoot), `claim-${n}.json`);
export const releasedPath = (modelsRoot: string, n: number) => join(setupDirectory(modelsRoot), `claim-${n}.released`);
export const jobPath = (modelsRoot: string, id: string) => join(setupDirectory(modelsRoot), `job-${id}.json`);
export const stagingRoot = (modelsRoot: string) => join(setupDirectory(modelsRoot), 'staging');
export const jobStaging = (modelsRoot: string, id: string) => join(stagingRoot(modelsRoot), id);
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isJobId = (value: unknown): value is string => typeof value === 'string' && JOB_ID.test(value);

export async function currentOwner(platform: string = process.platform): Promise<SetupOwner> {
  const base = { platform, host: hostname(), pid: process.pid };
  if (platform !== 'linux') return base;
  const bootId = readLinuxBootId() ?? undefined;
  const pidNamespace = await readlink('/proc/self/ns/pid').catch(() => undefined);
  return { ...base, ...(bootId ? { bootId } : {}), ...(pidNamespace ? { pidNamespace } : {}) };
}

/** 'dead' only where this checker can establish it; anything it cannot see is 'unknown', which counts as busy. */
export type Liveness = 'alive' | 'dead' | 'unknown';
export async function ownerLiveness(owner: SetupOwner, inProcess: (jobId: string) => boolean, jobId: string,
  self?: SetupOwner): Promise<Liveness> {
  const me = self ?? await currentOwner();
  if (owner.platform !== me.platform || owner.host !== me.host) return 'unknown';
  if (me.platform === 'linux' && (!owner.bootId || !owner.pidNamespace || owner.bootId !== me.bootId
    || owner.pidNamespace !== me.pidNamespace)) return 'unknown';
  if (owner.pid === me.pid) return inProcess(jobId) ? 'alive' : 'dead';
  try { process.kill(owner.pid, 0); return 'alive'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'alive'; }
}

async function readJson(path: string): Promise<unknown> { return JSON.parse(await readFile(path, 'utf8')); }
function validClaim(value: unknown, n: number): ClaimRecord | null {
  const v = value as ClaimRecord;
  return v && v.schema === CLAIM_SCHEMA && v.n === n && isJobId(v.jobId) && typeof v.planDigest === 'string'
    && typeof v.owner?.pid === 'number' && typeof v.owner.host === 'string' && typeof v.owner.platform === 'string' ? v : null;
}
export async function readJob(modelsRoot: string, id: string): Promise<JobRecord | null> {
  if (!isJobId(id)) return null;
  try { const v = await readJson(jobPath(modelsRoot, id)) as JobRecord; return v?.schema === JOB_SCHEMA && v.id === id ? v : null; }
  catch { return null; }
}
export const isFinal = (job: JobRecord | null): boolean => !!job && (FINAL_STATES as readonly string[]).includes(job.state);

/** Claim numbers present, ascending. A folder that exists but cannot be listed throws: its claims are unknown (busy). */
export async function claimNumbers(modelsRoot: string): Promise<number[]> {
  const names = await readdir(setupDirectory(modelsRoot)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
    throw error;
  });
  return names.map(name => /^claim-(\d+)\.json$/.exec(name)?.[1]).filter((n): n is string => !!n).map(Number).sort((a, b) => a - b);
}
export type ClaimView =
  | { readonly kind: 'none' }
  | { readonly kind: 'settled'; readonly n: number; readonly claim: ClaimRecord | null; readonly job: JobRecord | null; readonly by: 'final' | 'dead' | 'released' }
  | { readonly kind: 'held'; readonly n: number; readonly claim: ClaimRecord | null; readonly job: JobRecord | null; readonly liveness: Liveness };
/** The newest claim and whether a new job may supersede it. An unreadable claim is held (busy). */
export async function latestClaim(modelsRoot: string, inProcess: (jobId: string) => boolean): Promise<ClaimView> {
  const numbers = await claimNumbers(modelsRoot);
  if (!numbers.length) return { kind: 'none' };
  const n = numbers.at(-1)!;
  const claim = await readJson(claimPath(modelsRoot, n)).then(value => validClaim(value, n)).catch(() => null);
  const read = claim ? await readJob(modelsRoot, claim.jobId) : null;
  // A record settles only the claim it names, for the plan that claim was taken for.
  const job = read && claim && read.claim === n && read.planDigest === claim.planDigest ? read : null;
  if (claim && isFinal(job)) return { kind: 'settled', n, claim, job, by: 'final' };
  const released = await readFile(releasedPath(modelsRoot, n)).then(() => true, () => false);
  if (released) return { kind: 'settled', n, claim, job, by: 'released' };
  if (!claim) return { kind: 'held', n, claim, job, liveness: 'unknown' };
  const liveness = await ownerLiveness(claim.owner, inProcess, claim.jobId);
  return liveness === 'dead' ? { kind: 'settled', n, claim, job, by: 'dead' } : { kind: 'held', n, claim, job, liveness };
}
/** Creates claim n exclusively; false when another job created it first. The record is written whole to a private
 * temporary file and published by a hard link, which never replaces a name, so a crash cannot leave a partial claim. */
export async function createClaim(modelsRoot: string, claim: ClaimRecord,
  linkOp: (existing: string, created: string) => Promise<void> = link): Promise<boolean> {
  await mkdir(setupDirectory(modelsRoot), { recursive: true });
  const path = claimPath(modelsRoot, claim.n), temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(claim) + '\n', { flag: 'wx' });
    await linkOp(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally { await unlink(temporary).catch(() => {}); }
}
/** Atomic replace of this job's own record. */
export async function writeJob(modelsRoot: string, job: JobRecord): Promise<void> {
  const path = jobPath(modelsRoot, job.id), temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(job) + '\n', { flag: 'wx' }); await rename(temporary, path); }
  finally { await unlink(temporary).catch(() => {}); }
}
/** The newest job for display: the latest claim's record, reported as interrupted when running with a dead owner. */
export async function latestJobView(modelsRoot: string, inProcess: (jobId: string) => boolean):
  Promise<{ readonly job: JobRecord; readonly display: string } | null> {
  const view = await latestClaim(modelsRoot, inProcess);
  if (view.kind === 'none') return null;
  if (!view.job) {
    // A job that died after publishing its claim and before its first record write (audit R2-01).
    if (view.kind !== 'settled' || view.by !== 'dead' || !view.claim) return null;
    const c = view.claim;
    return { display: 'interrupted', job: { schema: JOB_SCHEMA, id: c.jobId, claim: c.n, option: c.option, planDigest: c.planDigest,
      source: 'network', state: 'running', phase: 'starting', bytesDone: 0, bytesTotal: 0, startedAtMs: c.startedAtMs,
      updatedAtMs: c.startedAtMs, owner: c.owner, outcome: 'its process ended before it wrote a job record; nothing was placed by it' } };
  }
  const display = view.job.state === 'running' && view.kind === 'settled' ? 'interrupted' : view.job.state;
  return { job: view.job, display };
}
