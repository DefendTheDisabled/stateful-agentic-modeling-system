/** CP-stm-097 B T-PLACE, T-REC, T-DET, T-JOB, T-PERM on Windows-shaped synthetic pins: a tiny engine ZIP, a tiny
 * "GGUF" and nomic-path files, served by an in-memory fetch through the real downloadVerified. */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { verifyModelArtifacts, type ModelArtifact } from '../../../src/core/model-artifacts.js';
import type { SetupOption } from '../../../src/embedding/setup/catalog.js';
import { downloadVerified } from '../../../src/embedding/setup/fetch.js';
import { cancelJob, decisionNeeded, planDigest, runningJob, startInstall, type InstallRequest } from '../../../src/embedding/setup/install.js';
import { claimPath, createClaim, currentOwner, latestClaim, latestJobView, releasedPath, writeJob, jobStaging, type ClaimRecord } from '../../../src/embedding/setup/jobs.js';
import type { PlannedOption } from '../../../src/embedding/setup/plan.js';
import { GPU_DETECTION_SCHEMA } from '../../../src/embedding/default-selection.js';
import { windowsBootId, windowsMachineId } from '../../../src/embedding/gpu-identity.js';
import { LLAMA_CPP_BUILD } from '../../../src/core/model-artifact-data.js';

const base = mkdtempSync(join(process.env.TEMP ?? '/tmp', 'cp097b-install-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = (seed: string, n = 4096) => new Uint8Array(Buffer.alloc(n, seed));
function zip(entries: readonly [string, Uint8Array][], method: 0 | 8 = 8): Uint8Array {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const body = method === 8 ? deflateRawSync(data) : Buffer.from(data), nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body); centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

const ENGINE_DIR = 'llama.cpp/test-win', GGUF_PATH = 'Test/Model-GGUF/model.gguf';
const engineData: [string, Uint8Array][] = [['llama-server.exe', bytes('s')], ['ggml.dll', bytes('g', 8192)], ['ggml-cuda.dll', bytes('c')]];
const modelData: [string, string, Uint8Array][] = [[GGUF_PATH, 'model.gguf', bytes('m', 65536)],
  ['nomic-ai/nomic-embed-text-v1.5/config.json', 'config.json', bytes('n', 100)]];
const archive = zip([...engineData, ['unpinned.txt', bytes('u', 10)]]);
const pin = (path: string, data: Uint8Array): ModelArtifact => ({ path, bytes: data.length, sha256: sha(data) });
const engineFiles = engineData.map(([name, data]) => pin(`${ENGINE_DIR}/${name}`, data));
const ggufPin = pin(GGUF_PATH, modelData[0]![2]);
const OPTION: SetupOption = {
  id: 'qwen3-0.6b-cuda', kind: 'qwen', manifest: ggufPin.sha256, label: 'Qwen3-Embedding-0.6B/q8_0/tq1',
  engine: { provider: 'llamacpp-cuda', directory: ENGINE_DIR, files: engineFiles,
    archives: [{ artifact: pin('engine.zip', archive), url: 'https://example.test/engine.zip', name: 'engine.zip' }] },
  models: modelData.map(([path, name, data]) => ({ artifact: pin(path, data), url: `https://example.test/${name}`, name })),
  receipt: { path: 'Test/Model-GGUF/sams-artifact-receipt.json', artifacts: [ggufPin, ...engineFiles] },
};
const served = new Map<string, Uint8Array>([['https://example.test/engine.zip', archive], ...modelData.map(([, name, data]) => [`https://example.test/${name}`, data] as const)]);
const PLANNED = { id: OPTION.id, option: OPTION, outcome: 'runs_by_default', edits: [], notes: [], install: { state: 'absent', files: [], missingBytes: 0 },
  downloadBytes: 0, diskBytes: 0, requiredFreeBytes: 0 } as unknown as PlannedOption;

interface Harness { readonly M: string; readonly R: string; readonly fetched: string[]; request(over?: Partial<InstallRequest>): InstallRequest }
let count = 0;
function harness(options: { onFetch?: (url: string) => void | Promise<void>; body?: (url: string) => Uint8Array } = {}): Harness {
  const dir = join(base, String(count++)), M = join(dir, 'M'), R = join(dir, 'R');
  mkdirSync(M, { recursive: true }); mkdirSync(R, { recursive: true });
  const fetched: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    await options.onFetch?.(url);
    const data = options.body?.(url) ?? served.get(url);
    if (!data) return new Response('missing', { status: 404 });
    return new Response(data as unknown as BodyInit, { status: 200, headers: { 'content-length': String(data.length) } });
  }) as typeof fetch;
  return { M, R, fetched, request: over => ({ option: OPTION, platform: 'win32', modelsRoot: M, runtimeRoot: R, environment: {},
    planned: PLANNED, replan: async () => PLANNED,
    download: (target, destination, o) => downloadVerified(target, destination, { ...o, fetchImpl, retryDelaysMs: [1, 1, 1] }),
    detect: { cuda: async () => ({ bootId: null, atMs: Date.now(), outcome: 'measured' as const }) }, ...over }) };
}
async function run(h: Harness, over?: Partial<InstallRequest>) {
  const started = await startInstall(h.request(over));
  if (started.kind === 'busy' || started.kind === 'claimed_elsewhere') throw new Error(`${started.kind}: ${started.detail}`);
  return started.job.done;
}
const listM = (M: string): string[] => {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name), r = rel ? `${rel}/${name}` : name;
    if (statSync(path).isDirectory()) { if (name !== '.sams-setup') walk(path, r); } else out.push(r);
  } };
  walk(M, ''); return out.sort();
};

describe('T-PLACE: only verified files reach M; nothing is replaced', () => {
  test('a fresh install places exactly the pinned files and leaves other files untouched', async () => {
    const h = harness();
    mkdirSync(join(h.M, 'Other'), { recursive: true }); writeFileSync(join(h.M, 'Other', 'keep.bin'), 'keep');
    const record = await run(h);
    expect(record.state).toBe('installed');
    expect(listM(h.M)).toEqual([...OPTION.models.map(s => s.artifact.path), ...engineFiles.map(f => f.path), 'Other/keep.bin',
      'Test/Model-GGUF/sams-artifact-receipt.json'].sort());
    expect(readFileSync(join(h.M, 'Other', 'keep.bin'), 'utf8')).toBe('keep');
    expect(existsSync(join(h.M, ENGINE_DIR, 'unpinned.txt'))).toBe(false);
    expect(existsSync(jobStaging(h.M, record.id))).toBe(false);
  });
  test('a corrupt download never reaches M: one re-download, then integrity_mismatch', async () => {
    const h = harness({ body: url => url.endsWith('model.gguf') ? bytes('x', 65536) : served.get(url)! });
    const record = await run(h);
    expect(record).toMatchObject({ state: 'failed', cause: 'integrity_mismatch' });
    expect(h.fetched.filter(u => u.endsWith('model.gguf')).length).toBe(2);
    expect(existsSync(join(h.M, GGUF_PATH))).toBe(false);
  });
  test('an existing equal file is reused; a different one is reported and untouched', async () => {
    const reuse = harness();
    mkdirSync(join(reuse.M, 'Test', 'Model-GGUF'), { recursive: true }); writeFileSync(join(reuse.M, GGUF_PATH), modelData[0]![2]);
    expect((await run(reuse)).state).toBe('installed');
    expect(reuse.fetched.some(u => u.endsWith('model.gguf'))).toBe(false);
    const differ = harness();
    mkdirSync(join(differ.M, 'Test', 'Model-GGUF'), { recursive: true }); writeFileSync(join(differ.M, GGUF_PATH), bytes('z', 65536));
    expect(await run(differ)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(readFileSync(join(differ.M, GGUF_PATH))[0]).toBe('z'.charCodeAt(0));
  });
  test('a destination parent that is a link (junction) stops with existing_differs', async () => {
    const h = harness(), elsewhere = join(base, `elsewhere-${count}`);
    mkdirSync(elsewhere, { recursive: true }); mkdirSync(join(h.M, 'Test'), { recursive: true });
    symlinkSync(elsewhere, join(h.M, 'Test', 'Model-GGUF'), 'junction');
    expect(await run(h)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(readdirSync(elsewhere)).toEqual([]);
  });
  test('a dangling link at a pinned path counts as existing', async () => {
    const h = harness();
    mkdirSync(join(h.M, 'nomic-ai', 'nomic-embed-text-v1.5'), { recursive: true });
    try { symlinkSync(join(base, 'no-such-target'), join(h.M, 'nomic-ai', 'nomic-embed-text-v1.5', 'config.json'), 'file'); }
    catch { return; } // Windows without the symbolic-link privilege: the Linux run covers this case.
    expect(await run(h)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
  });
  test('T-PLACE-6: a file another process creates at the pinned path during setup is never replaced', async () => {
    let h: Harness;
    h = harness({ onFetch: url => { if (url.endsWith('model.gguf')) {
      mkdirSync(join(h.M, 'Test', 'Model-GGUF'), { recursive: true }); writeFileSync(join(h.M, GGUF_PATH), bytes('o', 65536));
    } } });
    expect(await run(h)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(readFileSync(join(h.M, GGUF_PATH))[0]).toBe('o'.charCodeAt(0));
  });
  test('T-PLACE-7: an interrupted engine placement resumes; an extra or mismatched member stops', async () => {
    const resume = harness();
    mkdirSync(join(resume.M, ENGINE_DIR), { recursive: true });
    writeFileSync(join(resume.M, ENGINE_DIR, 'ggml.dll'), engineData[1]![1]);
    expect((await run(resume)).state).toBe('installed');
    expect(readdirSync(join(resume.M, ENGINE_DIR)).sort()).toEqual(['ggml-cuda.dll', 'ggml.dll', 'llama-server.exe']);
    const extra = harness();
    mkdirSync(join(extra.M, ENGINE_DIR), { recursive: true }); writeFileSync(join(extra.M, ENGINE_DIR, 'ggml-extra.dll'), 'x');
    expect(await run(extra)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    const mismatch = harness();
    mkdirSync(join(mismatch.M, ENGINE_DIR), { recursive: true }); writeFileSync(join(mismatch.M, ENGINE_DIR, 'ggml.dll'), bytes('q', 8192));
    expect(await run(mismatch)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(readFileSync(join(mismatch.M, ENGINE_DIR, 'ggml.dll'))[0]).toBe('q'.charCodeAt(0));
  });
});

describe('T-REC: the receipt binds the verified bytes', () => {
  test('after an install the service rehashes nothing, and the receipt covers the whole bundle including reused engine files', async () => {
    const h = harness();
    mkdirSync(join(h.M, ENGINE_DIR), { recursive: true }); writeFileSync(join(h.M, ENGINE_DIR, 'ggml.dll'), engineData[1]![1]);
    expect((await run(h)).state).toBe('installed');
    const receiptPath = join(h.M, OPTION.receipt!.path);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    expect(receipt.files.map((f: { path: string }) => f.path).sort()).toEqual(OPTION.receipt!.artifacts.map(a => a.path).sort());
    const check = await verifyModelArtifacts(h.M, { artifacts: OPTION.receipt!.artifacts, receiptPath });
    expect(check).toMatchObject({ ok: true, rehashed: 0 });
    // A changed time is rehashed; changed bytes of the same size are refused.
    writeFileSync(join(h.M, ENGINE_DIR, 'ggml.dll'), bytes('w', 8192));
    expect(await verifyModelArtifacts(h.M, { artifacts: OPTION.receipt!.artifacts, receiptPath })).toMatchObject({ ok: false, reason: 'artifact_hash' });
  });
  test('a receipt that cannot be written leaves receipt_unwritten; a later install writes it without a download', async () => {
    const h = harness();
    mkdirSync(join(h.M, OPTION.receipt!.path), { recursive: true }); // a directory where the receipt belongs
    const first = await run(h);
    expect(first.state).toBe('installed');
    expect(first.outcome).toMatch(/receipt_unwritten/);
    rmSync(join(h.M, OPTION.receipt!.path), { recursive: true });
    const fetchedBefore = h.fetched.length;
    expect((await run(h)).state).toBe('installed');
    expect(h.fetched.length).toBe(fetchedBefore);
    expect(existsSync(join(h.M, OPTION.receipt!.path))).toBe(true);
  });
});

describe('T-DET: detection outcomes after the engine install', () => {
  const BUILD = `${LLAMA_CPP_BUILD.tag}-${LLAMA_CPP_BUILD.commit}`;
  const currentBoot = (R: string, build = BUILD, backend = 'CUDA', measuredAtMs = 1, index = 0) => writeFileSync(join(R, 'gpu-detection.json'), JSON.stringify({ schema: GPU_DETECTION_SCHEMA,
    machineId: windowsMachineId(), devices: [{ backend, index, name: 'card', vendor: 'NVIDIA', deviceType: 'discrete', totalMiB: 16310 }],
    measuredAtMs, measuredBootId: windowsBootId(), measuredBuild: build }));
  test('a skipped forced check stands in only for a record published after it began (R2-04)', async () => {
    const none = harness();
    expect(await run(none, { detect: { cuda: async () => null } })).toMatchObject({ state: 'failed', cause: 'detection_retry' });
    const otherBuild = harness(); currentBoot(otherBuild.R, 'b11810-0000000', 'CUDA', Date.now() + 1000);
    expect(await run(otherBuild, { detect: { cuda: async () => null } })).toMatchObject({ state: 'failed', cause: 'detection_retry' });
    // An older success of this boot and build, kept by design, does not authorize the model transfer.
    const old = harness(); currentBoot(old.R);
    expect(await run(old, { detect: { cuda: async () => null } })).toMatchObject({ state: 'failed', cause: 'detection_retry' });
    expect(old.fetched.some(u => u.endsWith('model.gguf'))).toBe(false);
    // A competing check that finishes during this one publishes a fresh record: it stands in.
    const fresh = harness();
    expect((await run(fresh, { detect: { cuda: async () => { currentBoot(fresh.R, BUILD, 'CUDA', Date.now()); return null; } } })).state).toBe('installed');
    // A fresh record whose only CUDA device is not CUDA0 does not.
    const nonzero = harness();
    expect(await run(nonzero, { detect: { cuda: async () => { currentBoot(nonzero.R, BUILD, 'CUDA', Date.now(), 1); return null; } } }))
      .toMatchObject({ state: 'failed', cause: 'detection_retry' });
  });
  test('an option already complete takes the ordinary check only on a qualifying record of this boot and build (§5.3; R2-04)', async () => {
    const h = harness();
    expect((await run(h)).state).toBe('installed');
    const forced: boolean[] = [];
    const skip = { detect: { cuda: async (options?: { force?: boolean }) => { forced.push(!!options?.force); return null; } } };
    expect((await run(h, skip)).state).toBe('failed'); // no record: a forced check is owed; skipped, it is a retry
    currentBoot(h.R);
    expect((await run(h, skip)).state).toBe('installed'); // this boot and build: the ordinary check, which may skip
    // A current-boot record of another build: detection's own skip would stand on it and setup would reject it on
    // every retry, so the check is forced (delta audit).
    currentBoot(h.R, 'b11810-0000000');
    expect(await run(h, skip)).toMatchObject({ state: 'failed', cause: 'detection_retry' });
    expect(forced).toEqual([true, false, true]);
    expect(h.fetched.filter(u => u.endsWith('model.gguf')).length).toBe(1);
  });
  test('an installed engine is measured again: an older success never vouches for a runtime that now fails (M10)', async () => {
    const h = harness();
    expect((await run(h)).state).toBe('installed');
    rmSync(join(h.M, GGUF_PATH)); currentBoot(h.R); // the old success stays on disk
    let calls = 0;
    const record = await run(h, { detect: { cuda: async () => { calls++; return { bootId: null, atMs: 1, outcome: 'failed' as const, cause: 'runtime_library' as const }; } } });
    expect(calls).toBe(1);
    expect(record).toMatchObject({ state: 'failed', cause: 'detection_failed:runtime_library' });
    expect(existsSync(join(h.M, GGUF_PATH))).toBe(false);
  });
  test('a failed detection keeps the engine and stops before the model download', async () => {
    const h = harness();
    const record = await run(h, { detect: { cuda: async () => ({ bootId: null, atMs: 1, outcome: 'failed' as const, cause: 'probe_failed' as const }) } });
    expect(record).toMatchObject({ state: 'failed', cause: 'detection_failed:probe_failed' });
    expect(readdirSync(join(h.M, ENGINE_DIR)).length).toBe(3);
    expect(h.fetched.some(u => u.endsWith('model.gguf'))).toBe(false);
  });
  test('needs_decision only when the measured outcome changes, and it settles the claim', async () => {
    const h = harness();
    const changed = await run(h, { replan: async () => ({ ...PLANNED, outcome: 'runs_after_edits' }) as PlannedOption });
    expect(changed.state).toBe('needs_decision');
    expect(h.fetched.some(u => u.endsWith('model.gguf'))).toBe(false);
    expect((await run(h)).state).toBe('installed'); // the newly chosen install proceeds in the same service
    expect(decisionNeeded(PLANNED, { ...PLANNED, diskBytes: 5 } as PlannedOption)).toBe(false);
    expect(decisionNeeded(PLANNED, { ...PLANNED, unavailable: 'x' } as PlannedOption)).toBe(true);
    expect(decisionNeeded({ ...PLANNED, outcome: 'runs_after_edits' } as PlannedOption, PLANNED)).toBe(false);
    // A different configuration change from the approved one is a new decision (M10).
    const edit = (value: string) => ({ ...PLANNED, outcome: 'runs_after_edits', edits: [{ file: 'G', key: 'embedding_gpu_space', value }] }) as unknown as PlannedOption;
    expect(decisionNeeded(edit('a'), edit('a'))).toBe(false);
    expect(decisionNeeded(edit('a'), edit('b'))).toBe(true);
  });
});

describe('Audit round 1 fixes: admission, the existing engine, receipts', () => {
  test('two overlapping calls in one process: the same plan joins and another plan is busy; one claim only (M01)', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ onFetch: () => gate });
    const [a, b, c] = await Promise.all([startInstall(h.request()), startInstall(h.request()), startInstall(h.request({ from: join(base, 'other') }))]);
    expect([a.kind, b.kind].sort()).toEqual(['joined', 'started']);
    expect(c.kind).toBe('busy');
    expect(readdirSync(join(h.M, '.sams-setup')).filter(n => /^claim-\d+\.json$/.test(n))).toEqual(['claim-0.json']);
    release();
    const job = a.kind === 'started' ? a.job : (b as { job: { done: Promise<{ state: string }> } }).job;
    expect((await job.done).state).toBe('installed');
  });
  test('a claim is published whole: no temporary file is left, and a record for another claim number does not settle it (M02)', async () => {
    const h = harness(), owner = await currentOwner();
    const claim: ClaimRecord = { schema: 'sams.model-setup.claim/1', n: 0, jobId: crypto.randomUUID(), planDigest: 'd', option: 'nomic-cpu', owner, startedAtMs: 1 };
    const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      expect(await createClaim(h.M, { ...claim, owner: { ...owner, pid: child.pid } })).toBe(true);
      expect(readdirSync(join(h.M, '.sams-setup'))).toEqual(['claim-0.json']);
      await writeJob(h.M, { schema: 'sams.model-setup.job/1', id: claim.jobId, claim: 7, option: 'nomic-cpu', planDigest: 'd', source: 'network',
        state: 'installed', phase: 'finishing', bytesDone: 0, bytesTotal: 0, startedAtMs: 1, updatedAtMs: 1, owner });
      expect((await latestClaim(h.M, () => false)).kind).toBe('held');
    } finally { child.kill(); }
  });
  test('a complete engine folder holding an extra file stops before detection and before any download (M06)', async () => {
    const h = harness();
    expect((await run(h)).state).toBe('installed');
    rmSync(join(h.M, GGUF_PATH));
    writeFileSync(join(h.M, ENGINE_DIR, 'ggml-extra.dll'), 'x');
    let detected = false;
    const before = h.fetched.length;
    const record = await run(h, { detect: { cuda: async () => { detected = true; return { bootId: null, atMs: 1, outcome: 'measured' as const }; } } });
    expect(record).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(detected).toBe(false);
    expect(h.fetched.length).toBe(before);
    expect(existsSync(join(h.M, ENGINE_DIR, 'ggml-extra.dll'))).toBe(true);
  });
  test('a different-size file at a pinned model path stops before the engine is fetched (M06)', async () => {
    const h = harness();
    mkdirSync(join(h.M, 'Test', 'Model-GGUF'), { recursive: true }); writeFileSync(join(h.M, GGUF_PATH), 'short');
    expect(await run(h)).toMatchObject({ state: 'failed', cause: 'existing_differs' });
    expect(h.fetched).toEqual([]);
    expect(readFileSync(join(h.M, GGUF_PATH), 'utf8')).toBe('short');
  });
  test('an unchanged receipt is left alone on a repeat install (M05)', async () => {
    const h = harness();
    expect((await run(h)).state).toBe('installed');
    const receipt = join(h.M, OPTION.receipt!.path), before = statSync(receipt, { bigint: true }).mtimeNs;
    await Bun.sleep(20);
    expect((await run(h)).state).toBe('installed');
    expect(statSync(receipt, { bigint: true }).mtimeNs).toBe(before);
  });
  test('a from folder inside the model folder\'s .sams-setup is refused (M03)', async () => {
    const h = harness();
    await expect(startInstall(h.request({ from: join(h.M, '.sams-setup', 'staging') }))).rejects.toMatchObject({ code: 'source_unavailable' });
  });
  test('a caller cancelled before admission starts nothing (M07)', async () => {
    const h = harness(), abort = new AbortController();
    abort.abort(new DOMException('cancelled', 'AbortError'));
    await expect(startInstall(h.request(), abort.signal)).rejects.toThrow();
    expect(existsSync(join(h.M, '.sams-setup')) ? readdirSync(join(h.M, '.sams-setup')).filter(n => n.startsWith('claim-')) : []).toEqual([]);
    expect(runningJob(h.M)).toBeUndefined();
  });
});

describe('T-JOB: one writer per model folder', () => {
  test('the same plan joins the running job; another source is busy; cancel reaches only the named job', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ onFetch: () => gate });
    const first = await startInstall(h.request());
    expect(first.kind).toBe('started');
    expect((await startInstall(h.request())).kind).toBe('joined');
    expect((await startInstall(h.request({ from: join(base, 'files') }))).kind).toBe('busy');
    const id = first.kind === 'started' ? first.job.id : '';
    expect(cancelJob(h.M, crypto.randomUUID())).toBeNull();
    expect(cancelJob(h.M, id)?.id).toBe(id);
    release();
    const record = await (first as { job: { done: Promise<{ state: string }> } }).job.done;
    expect(record.state).toBe('cancelled');
    expect(runningJob(h.M)).toBeUndefined();
  });
  test('claims are exclusive; a dead owner is superseded; live, unknown and unreadable owners are busy; a release marker settles', async () => {
    const h = harness(), owner = await currentOwner();
    const claim = (n: number, over: Partial<ClaimRecord['owner']> = {}): ClaimRecord => ({ schema: 'sams.model-setup.claim/1', n,
      jobId: crypto.randomUUID(), planDigest: 'd', option: 'nomic-cpu', owner: { ...owner, ...over }, startedAtMs: 1 });
    const race = await Promise.all([createClaim(h.M, claim(0)), createClaim(h.M, claim(0))]);
    expect(race.filter(Boolean).length).toBe(1);
    rmSync(claimPath(h.M, 0));
    const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      await createClaim(h.M, claim(0, { pid: child.pid }));
      expect((await latestClaim(h.M, () => false)).kind).toBe('held');
      child.kill(); await child.exited;
      expect(await latestClaim(h.M, () => false)).toMatchObject({ kind: 'settled', by: 'dead' });
    } finally { child.kill(); }
    await createClaim(h.M, claim(1, { host: 'another-host' }));
    expect(await latestClaim(h.M, () => false)).toMatchObject({ kind: 'held', liveness: 'unknown' });
    writeFileSync(releasedPath(h.M, 1), '');
    expect(await latestClaim(h.M, () => false)).toMatchObject({ kind: 'settled', by: 'released' });
    writeFileSync(claimPath(h.M, 2), '{partial');
    expect((await latestClaim(h.M, () => false)).kind).toBe('held');
    expect((await startInstall(h.request())).kind).toBe('claimed_elsewhere');
  });
  test('a killed job is reported interrupted, never resumes itself, and the same plan resumes from its partials', async () => {
    const h = harness(), owner = await currentOwner();
    const child = Bun.spawn([process.execPath, '-e', '0'], { stdout: 'ignore' }); await child.exited;
    const request = h.request(), digest = planDigest(request), id = crypto.randomUUID();
    await createClaim(h.M, { schema: 'sams.model-setup.claim/1', n: 0, jobId: id, planDigest: digest, option: OPTION.id,
      owner: { ...owner, pid: child.pid }, startedAtMs: 1 });
    await writeJob(h.M, { schema: 'sams.model-setup.job/1', id, claim: 0, option: OPTION.id, planDigest: digest, source: 'network',
      state: 'running', phase: 'engine_download', bytesDone: 10, bytesTotal: archive.length, startedAtMs: 1, updatedAtMs: 2, owner: { ...owner, pid: child.pid } });
    const downloads = join(jobStaging(h.M, id), 'downloads');
    mkdirSync(downloads, { recursive: true }); writeFileSync(join(downloads, 'engine.zip'), archive); // completed before the kill
    expect((await latestJobView(h.M, () => false))?.display).toBe('interrupted');
    expect(runningJob(h.M)).toBeUndefined();
    const other = await run(h, { from: join(base, 'no-such-folder') });
    expect(other).toMatchObject({ state: 'failed', cause: 'source_unavailable' }); // a different source does not adopt
    expect(existsSync(join(jobStaging(h.M, id), 'downloads', 'engine.zip'))).toBe(true);
    expect((await run(h)).state).toBe('installed');
    expect(h.fetched.some(u => u.endsWith('engine.zip'))).toBe(false); // adopted, not downloaded again
  });
  test('join-only and invalid join settings refuse', async () => {
    const h = harness();
    await expect(startInstall(h.request({ environment: { SAMS_BROKER_JOIN_ONLY: '1' } }))).rejects.toMatchObject({ code: 'join_only' });
    await expect(startInstall(h.request({ environment: { SAMS_BROKER_JOIN_ONLY: 'yes' } }))).rejects.toMatchObject({ code: 'join_only' });
    expect(existsSync(join(h.M, '.sams-setup'))).toBe(false);
  });
});

describe('Audit round 2 fixes: terminal records, cancel, decisions, admission', () => {
  test('a final record that cannot be written is a typed non-success, shown by this process (R2-01)', async () => {
    const { currentJobView } = await import('../../../src/embedding/setup/install.js');
    let jobFile = '';
    const h = harness({ onFetch: url => {
      // Mid-job, a directory takes the record's name: every later write of this job's record fails.
      if (!url.endsWith('model.gguf') || jobFile) return;
      const dir = join(h.M, '.sams-setup');
      jobFile = join(dir, readdirSync(dir).find(name => /^job-.*\.json$/.test(name))!);
      rmSync(jobFile); mkdirSync(jobFile);
    } });
    const record = await run(h);
    expect(record.recordUnwritten).toBe(true);
    expect(record.outcome).toMatch(/record_unwritten/);
    expect(record.state).not.toBe('running');
    const view = await currentJobView(h.M);
    expect(view?.display).toMatch(/record_unwritten/);
    rmSync(jobFile, { recursive: true });
  });
  test('a job that died before its first record write is reported interrupted (R2-01)', async () => {
    const h = harness(), owner = await currentOwner();
    const child = Bun.spawn([process.execPath, '-e', '0'], { stdout: 'ignore' }); await child.exited;
    const id = crypto.randomUUID();
    await createClaim(h.M, { schema: 'sams.model-setup.claim/1', n: 0, jobId: id, planDigest: 'd', option: OPTION.id, owner: { ...owner, pid: child.pid }, startedAtMs: 1 });
    expect(await latestJobView(h.M, () => false)).toMatchObject({ display: 'interrupted', job: { id } });
  });
  test('a cancel during placement stops before the next file and reports what stayed (R2-05)', async () => {
    const { placementOps } = await import('../../../src/embedding/setup/place.js');
    const h = harness(), real = placementOps.link;
    let gate!: () => void, entered!: () => void;
    const opened = new Promise<void>(resolve => { gate = resolve; }), reached = new Promise<void>(resolve => { entered = resolve; });
    let models = 0;
    placementOps.link = async (from, to) => {
      if (/model\.gguf$|config\.json$/.test(to) && models++ === 0) { entered(); await opened; }
      return real(from, to);
    };
    try {
      const started = await startInstall(h.request());
      if (started.kind !== 'started') throw new Error(started.kind);
      await reached;
      expect(cancelJob(h.M, started.job.id)).not.toBeNull();
      gate();
      const record = await started.job.done;
      expect(record).toMatchObject({ state: 'cancelled' });
      expect(record.outcome).toMatch(/1 of this job's model files were placed/);
      const placed = modelData.filter(([path]) => existsSync(join(h.M, path)));
      expect(placed.length).toBe(1);
    } finally { placementOps.link = real; }
  });
  test('a cancel during the LAST placement is still observed before the job declares it too late (delta audit, R2-05)', async () => {
    const { placementOps } = await import('../../../src/embedding/setup/place.js');
    const h = harness(), real = placementOps.link;
    let gate!: () => void, entered!: () => void;
    const opened = new Promise<void>(resolve => { gate = resolve; }), reached = new Promise<void>(resolve => { entered = resolve; });
    let models = 0;
    placementOps.link = async (from, to) => {
      if (/model\.gguf$|config\.json$/.test(to) && models++ === modelData.length - 1) { entered(); await opened; }
      return real(from, to);
    };
    try {
      const started = await startInstall(h.request());
      if (started.kind !== 'started') throw new Error(started.kind);
      await reached;
      expect(cancelJob(h.M, started.job.id)).not.toBeNull();
      gate();
      const record = await started.job.done;
      expect(record).toMatchObject({ state: 'cancelled' });
      expect(record.outcome).toMatch(new RegExp(`${modelData.length} of this job's model files were placed`));
      expect(modelData.every(([path]) => existsSync(join(h.M, path)))).toBe(true); // verified files stay
      expect((await run(h)).state).toBe('installed'); // a new install finishes from them
    } finally { placementOps.link = real; }
  });
  test('admission makes no shared probe file: its first link is the claim itself (delta audit D-01)', async () => {
    const { placementOps } = await import('../../../src/embedding/setup/place.js');
    const h = harness(), real = placementOps.link, targets: string[] = [];
    placementOps.link = async (from, to) => { targets.push(to); return real(from, to); };
    try { expect((await run(h)).state).toBe('installed'); } finally { placementOps.link = real; }
    expect(targets[0]).toMatch(/[\\/]\.sams-setup[\\/]claim-0\.json$/);
    expect(targets.some(t => /[\\/]\.sams-setup[\\/]\.link-probe/.test(t))).toBe(false);
  });
  test('needs_decision keeps the partial download adopted from an earlier job of the same plan (R2-08)', async () => {
    const h = harness(), owner = await currentOwner();
    const request = h.request(), digest = planDigest(request), id = crypto.randomUUID();
    await createClaim(h.M, { schema: 'sams.model-setup.claim/1', n: 0, jobId: id, planDigest: digest, option: OPTION.id, owner, startedAtMs: 1 });
    await writeJob(h.M, { schema: 'sams.model-setup.job/1', id, claim: 0, option: OPTION.id, planDigest: digest, source: 'network',
      state: 'cancelled', phase: 'model_download', bytesDone: 0, bytesTotal: 0, startedAtMs: 1, updatedAtMs: 2, owner });
    const downloads = join(jobStaging(h.M, id), 'downloads'); mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, 'model.gguf.part'), modelData[0]![2].subarray(0, 1000));
    const decision = await run(h, { replan: async () => ({ ...PLANNED, outcome: 'runs_after_edits' }) as PlannedOption });
    expect(decision.state).toBe('needs_decision');
    expect(existsSync(join(jobStaging(h.M, decision.id), 'downloads', 'model.gguf.part'))).toBe(true);
    expect(existsSync(join(jobStaging(h.M, decision.id), 'root'))).toBe(false);
    expect((await run(h)).state).toBe('installed'); // the same plan, now chosen, resumes from it
  });
  test('a cancelled call creates nothing in a cold model folder, not even .sams-setup (R2-11)', async () => {
    const h = harness(), cold = join(h.M, 'not-yet'), controller = new AbortController(); controller.abort();
    await expect(startInstall(h.request({ modelsRoot: cold }), controller.signal)).rejects.toThrow();
    expect(existsSync(cold)).toBe(false);
  });
});
describe('Final delta audit: the Linux extractor cannot outlive its job (D2-01)', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
  test('killing the parent ends the extractor it started; while the parent lives, the extractor runs', async () => {
    const fixture = new URL('../../fixtures/cp097b/extract-parent.ts', import.meta.url);
    const parent = Bun.spawn([process.execPath, '--no-env-file', '--no-install', fileURLToPath(fixture)],
      { cwd: mkdtempSync(join(process.env.TEMP ?? '/tmp', 'cp097b-extract-parent-')), stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' } });
    const reader = parent.stdout.getReader();
    let text = '';
    while (!/\d+\s*\n/.test(text)) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
    const child = Number(text.trim());
    expect(child).toBeGreaterThan(0);
    await Bun.sleep(1500);
    expect(alive(child)).toBe(true); // control: the extractor is held by its live parent, not exiting on its own
    parent.kill(9);
    await parent.exited;
    const deadline = Date.now() + 5000;
    while (alive(child) && Date.now() < deadline) await Bun.sleep(100);
    const stillAlive = alive(child);
    if (stillAlive) process.kill(child);
    expect(stillAlive).toBe(false);
  });
});