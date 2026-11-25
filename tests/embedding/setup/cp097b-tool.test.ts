/** CP-stm-097 B T-PERM-1, T-STAT-1..2, T-TOOL-1, T-BOOT, T-PKT, and the placement seams this computer cannot
 * produce for real (no hard links; a final name that is not the verified file). */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cancelText, checkText, installText, renderPlan, waitForJob, type SetupContext } from '../../../src/embedding/setup/tool.js';
import { buildPlan, type EmbeddingConfigLayers } from '../../../src/embedding/setup/plan.js';
import { SetupFetchError } from '../../../src/embedding/setup/fetch.js';
import { modelSetupStatus } from '../../../src/embedding/setup/status.js';
import { inspectFiles, nomicSet, setupOptions } from '../../../src/embedding/setup/catalog.js';
import { placeFile, placementOps, requireHardLinks } from '../../../src/embedding/setup/place.js';
import { modelInstallAsk, toolAsk } from '../../../src/host/v2/permission.js';
import { NOMIC_ARTIFACTS } from '../../../src/core/model-artifact-data.js';

const base = mkdtempSync(join(process.env.TEMP ?? '/tmp', 'cp097b-tool-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
function context(over: Partial<SetupContext> = {}, layers: () => EmbeddingConfigLayers = () => ({ global: {}, custom: null, project: null,
  brokerEnabled: true, platform: 'win32', globalPath: 'G/sams.json', customPath: null })): SetupContext & { M: string } {
  const dir = join(base, String(n++)), M = join(dir, 'M'), R = join(dir, 'R');
  mkdirSync(M, { recursive: true }); mkdirSync(R, { recursive: true });
  return { M, platform: 'win32', arch: 'x64', environment: {}, modelsRoot: M, runtimeRoot: R, which: () => null, layers,
    install: { download: async () => { throw new SetupFetchError('network'); } }, ...over };
}

describe('T-PERM-1: the install plan passes OpenCode\'s permission check', () => {
  test('allowed: the job starts and the ask receives the plan', async () => {
    const ctx = context(), asked: Record<string, string>[] = [];
    const text = await installText(ctx, 'nomic-gpu', undefined, async approval => { asked.push(approval.metadata); });
    expect(text).toMatch(/^Install of nomic-gpu started: job [0-9a-f-]{36}/);
    expect(asked[0]).toMatchObject({ option: 'nomic-gpu', model_folder: ctx.M, source: 'network (publishers)', outcome: 'runs by default' });
    expect(Number(asked[0]!.download_bytes)).toBe(274_574_153);
    expect(await waitForJob(ctx)).toMatch(/failed \(network\)/);
  });
  test('deny or a decline leaves no job, claim, staging or file in M', async () => {
    const ctx = context();
    await expect(installText(ctx, 'nomic-gpu', undefined, async () => { throw new Error('denied'); })).rejects.toThrow('denied');
    expect(readdirSync(ctx.M)).toEqual([]);
  });
  test('a cancellation or a plan change while the check waits starts no job', async () => {
    const controller = new AbortController(), ctx = context();
    await expect(installText(ctx, 'nomic-gpu', undefined, async () => { controller.abort(); }, controller.signal)).rejects.toThrow();
    expect(readdirSync(ctx.M)).toEqual([]);
    let config: Record<string, unknown> = {};
    const changing = context({}, () => ({ global: config, custom: null, project: null, brokerEnabled: true, platform: 'win32', globalPath: 'G/sams.json', customPath: null }));
    const text = await installText(changing, 'nomic-gpu', undefined, async () => { config = { embedding_broker_execution_provider: 'cpu' }; });
    expect(text).toMatch(/changed while the permission check waited/);
    expect(readdirSync(changing.M)).toEqual([]);
  });
  test('the v2 ask asserts sams_model_install with the option and plan; other permissions keep the maintenance ask', async () => {
    const calls: Record<string, unknown>[] = [];
    const host = { permission: { assert: async (input: Record<string, unknown>) => { calls.push(input); } } } as never;
    const call = { sessionID: 's', agent: 'a', messageID: 'm', id: 'c' } as never, signal = new AbortController().signal;
    await modelInstallAsk(host, call, signal)({ permission: 'sams_model_install', patterns: ['nomic-gpu'], always: ['nomic-gpu'], metadata: { option: 'nomic-gpu' } });
    expect(calls[0]).toMatchObject({ action: 'sams_model_install', resources: ['nomic-gpu'], save: ['nomic-gpu'], metadata: { option: 'nomic-gpu' } });
    await toolAsk(host, call, signal)({ permission: 'sams_sql:maintenance', patterns: [], always: [], metadata: {} });
    expect(calls[1]).toMatchObject({ action: 'sams_sql:maintenance' });
  });
  test('install refuses a relative from, an unknown option and an unavailable one; cancel matches only its job', async () => {
    const ctx = context();
    expect(await installText(ctx, 'nomic-gpu', 'relative', null)).toMatch(/absolute/);
    expect(await installText(ctx, 'nope', undefined, null)).toMatch(/needs option/);
    expect(await installText(context({ platform: 'linux' }), 'nomic-gpu', undefined, null)).toMatch(/not an option on this platform/);
    expect(cancelText(ctx, crypto.randomUUID())).toMatch(/^no matching job/);
  });
});

describe('T-STAT: embedding_service.model_setup', () => {
  test('nomic GPU set: missing, present, mismatch and unreadable, with an action only where it helps', async () => {
    const M = join(base, 'stat'), dir = join(M, 'nomic-ai', 'nomic-embed-text-v1.5');
    const status = () => modelSetupStatus({ platform: 'win32', arch: 'x64', environment: {}, mode: 'gpu', gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', modelsRoot: M, runtimeRoot: 'R' });
    let block = await status() as Awaited<ReturnType<typeof modelSetupStatus>> & { files: { counts: Record<string, number> }; setup_action?: string };
    expect(block).toMatchObject({ models_root: M, needed_option: 'nomic-gpu', files: { counts: { missing: 4 } } });
    expect(block.setup_action).toMatch(/^Run sams_model_setup with check/);
    mkdirSync(join(dir, 'onnx'), { recursive: true });
    for (const pin of nomicSet('webgpu/fp16').filter(p => !p.path.endsWith('.onnx'))) writeFileSync(join(M, pin.path), Buffer.alloc(pin.bytes));
    writeFileSync(join(dir, 'onnx', 'model_fp16.onnx'), 'short');
    block = await status() as typeof block;
    expect(block.files.counts).toEqual({ present: 3, mismatch: 1 });
    expect(block.setup_action).toMatch(/Moving them aside is the user's decision/);
    rmSync(join(dir, 'onnx'), { recursive: true }); writeFileSync(join(dir, 'onnx'), 'a file where a directory belongs');
    block = await status() as typeof block;
    // A read error other than absence is unreadable, never missing (M14). POSIX reports ENOTDIR here; Windows reports
    // ENOENT, and the first existing ancestor, a file, makes it a mismatch, not a missing file to install (R2-12).
    if (process.platform === 'win32') {
      expect(block.files.counts).toEqual({ present: 3, mismatch: 1 });
      expect(block.setup_action).not.toMatch(/Run sams_model_setup/);
    }
    else {
      expect(block.files.counts.unreadable).toBe(1);
      expect(block.files.counts.missing).toBeUndefined();
      expect(block.setup_action).toBeUndefined();
    }
  });
  test('no install action where an install cannot run: a join-only home, a broker-disabled home (M14)', async () => {
    const M = join(base, 'stat-gated');
    const joined = await modelSetupStatus({ platform: 'win32', arch: 'x64', environment: { SAMS_BROKER_JOIN_ONLY: '1' }, mode: 'gpu',
      gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', modelsRoot: M, runtimeRoot: 'R' }) as { setup_action?: string };
    expect(joined.setup_action).toMatch(/joins another home's embedding service/);
    const disabled = await modelSetupStatus({ platform: 'win32', arch: 'x64', environment: {}, mode: 'gpu', brokerEnabled: false,
      gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', modelsRoot: M, runtimeRoot: 'R' }) as { setup_action?: string };
    expect(disabled.setup_action).toMatch(/embedding_broker_enabled is false/);
  });
  test('a cold Windows route with a Vulkan measurement names the Vulkan option, not CUDA (M14)', async () => {
    const R = join(base, 'stat-vulkan-R'); mkdirSync(R, { recursive: true });
    const { windowsBootId, windowsMachineId } = await import('../../../src/embedding/gpu-identity.js');
    const { GPU_DETECTION_SCHEMA } = await import('../../../src/embedding/default-selection.js');
    const { LLAMA_CPP_BUILD } = await import('../../../src/core/model-artifact-data.js');
    writeFileSync(join(R, 'gpu-detection-vulkan.json'), JSON.stringify({ schema: GPU_DETECTION_SCHEMA, machineId: windowsMachineId(),
      devices: [{ backend: 'Vulkan', index: 0, name: 'AMD Radeon RX 7800 XT', vendor: 'AMD', deviceType: 'discrete', totalMiB: 16368 }],
      measuredAtMs: 1, measuredBootId: windowsBootId(), measuredBuild: `${LLAMA_CPP_BUILD.tag}-${LLAMA_CPP_BUILD.commit}` }));
    const block = await modelSetupStatus({ platform: 'win32', arch: 'x64', environment: {}, mode: 'gpu', gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1',
      modelsRoot: join(base, 'stat-vulkan-M'), runtimeRoot: R }) as { needed_option: string };
    expect(block.needed_option).toBe('qwen3-8b-vulkan');
    const cold = await modelSetupStatus({ platform: 'win32', arch: 'x64', environment: {}, mode: 'gpu', gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1',
      modelsRoot: join(base, 'stat-vulkan-M'), runtimeRoot: join(base, 'stat-empty-R') }) as { needed_option: string };
    expect(cold.needed_option).toBe('qwen3-8b-cuda'); // control: no record, the CUDA default
    // An activation that captured its selection before the Vulkan record existed is reported as it runs (R2-12).
    const captured = await modelSetupStatus({ platform: 'win32', arch: 'x64', environment: {}, mode: 'gpu', gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1',
      selectionCaptured: true, modelsRoot: join(base, 'stat-vulkan-M'), runtimeRoot: R }) as { needed_option: string };
    expect(captured.needed_option).toBe('qwen3-8b-cuda');
  });
  test('Linux needs the 36-name engine and the GGUF, with no nomic GPU set; a Qwen receipt makes files verified', async () => {
    const block = await modelSetupStatus({ platform: 'linux', arch: 'x64', environment: {}, mode: 'gpu', gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1',
      modelsRoot: join(base, 'linux'), runtimeRoot: 'R' }) as { needed_option: string; files: { counts: Record<string, number> } };
    expect(block.needed_option).toBe('qwen3-8b-cuda');
    expect(block.files.counts.missing).toBe(37);
    const M = join(base, 'verified'), file = { path: 'X/a.bin', bytes: 3, sha256: createHash('sha256').update('abc').digest('hex') };
    mkdirSync(join(M, 'X'), { recursive: true }); writeFileSync(join(M, file.path), 'abc');
    const { stat } = await import('node:fs/promises');
    const mtimeNs = (await stat(join(M, file.path), { bigint: true })).mtimeNs.toString();
    writeFileSync(join(M, 'X', 'receipt.json'), JSON.stringify({ version: 1, files: [{ ...file, mtimeNs }] }));
    expect(await inspectFiles(M, [file], [join(M, 'X', 'receipt.json')])).toEqual([{ path: file.path, state: 'verified' }]);
  });
  test('the quiet Windows no-model activation carries no setup action (no notice)', () => {
    const source = readFileSync(join(import.meta.dir, '..', '..', '..', 'src', 'host', 'v2', 'model-availability.ts'), 'utf8');
    const branch = source.slice(source.indexOf("detail: 'model_artifacts_missing'"));
    expect(branch).toContain('sams_model_setup can install them.');
    expect(branch).not.toContain('setup_action');
  });
});

describe('T-TOOL-1, T-BOOT, T-PKT', () => {
  test('check output stays far below the host output defaults on every platform', async () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      const plan = buildPlan({ platform, arch: 'x64', modelsRoot: 'M', runtimeRoot: 'R', nvidia: [{ index: 0, name: 'n', totalMiB: 16311, driver: '610.88', driverMajor: 610, computeCapability: 7.5 }],
        facts: undefined, installed: new Map(), staged: new Map(), freeBytes: 1e12, nowMs: 1,
        ...(platform === 'linux' ? { linux: { glibc: 2.39, systemConfig: 'absent' as const, wsl: true } } : {}) },
        { global: {}, custom: null, project: null, brokerEnabled: true, platform, globalPath: 'G', customPath: null });
      const text = renderPlan(plan, platform === 'darwin' ? undefined : 'qwen3-8b-cuda', 'Latest setup job x: running.');
      expect(Buffer.byteLength(text)).toBeLessThan(12_000);
      expect(text.split('\n').length).toBeLessThan(150);
    }
    expect(await checkText(context(), 'nope')).toMatch(/^Unknown option/);
  });
  test('plugin initialization loads no setup module: only type imports or first-call dynamic imports reach it', () => {
    const src = join(import.meta.dir, '..', '..', '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) { if (!path.endsWith(join('embedding', 'setup'))) walk(path); continue; }
      if (!name.name.endsWith('.ts') || path.endsWith(join('cli', 'model-setup.ts'))) continue;
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (/^\s*import\s+(?!type\b)[^;]*from\s+['"][^'"]*embedding\/setup\//.test(line)) offenders.push(`${path}: ${line.trim()}`);
      }
    } };
    walk(src);
    expect(offenders).toEqual([]);
    // Dynamic imports of setup modules exist only at the two first-use sites; P2-T8 checks activation at run time.
    const dynamic: string[] = [];
    const scan = (dir: string) => { for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) { if (!path.endsWith(join('embedding', 'setup'))) scan(path); continue; }
      // Value imports only: a type-position import('…').Type (types.ts, tools.ts) loads nothing.
      if (name.name.endsWith('.ts') && /(?<![\w.])import\(\s*['"][^'"]*embedding\/setup\/[^'"]*['"]\s*\)(?!\s*\.\s*[A-Z])/.test(readFileSync(path, 'utf8'))) dynamic.push(path.slice(src.length + 1).replaceAll('\\', '/'));
    } };
    scan(src);
    expect(dynamic.sort()).toEqual(['plugin/tools.ts', 'read/status.ts']);
  });
  test('the notices, guide, tool and CLI are present in the product checkout', () => {
    const root = join(import.meta.dir, '..', '..', '..');
    for (const path of ['THIRD-PARTY-NOTICES.md', 'docs/model-setup.md', 'src/cli/model-setup.ts', 'src/embedding/setup/tool.ts',
      'src/embedding/setup/extract-child.ts']) expect(existsSync(join(root, path))).toBe(true);
  });
  // A copied tree (the WSL test copy) has no Git metadata; the tracked-file check needs a real checkout.
  const checkout = Bun.spawnSync(['git', '-C', join(import.meta.dir, '..', '..', '..'), 'rev-parse', '--git-dir'], { stdout: 'pipe', stderr: 'pipe' }).exitCode === 0;
  test.skipIf(!checkout)('no model or engine file is tracked', () => {
    const root = join(import.meta.dir, '..', '..', '..');
    const listed = Bun.spawnSync(['git', '-C', root, 'ls-files'], { stdout: 'pipe' });
    const tracked = listed.stdout.toString().split('\n').filter(Boolean);
    // The listing must be real for its absence check to mean anything (M15): it includes the files just checked.
    expect(listed.exitCode).toBe(0);
    for (const path of ['THIRD-PARTY-NOTICES.md', 'docs/model-setup.md', 'src/cli/model-setup.ts']) expect(tracked).toContain(path);
    expect(tracked.filter(path => /\.(?:gguf|onnx)$|llama-server(?:\.exe)?$|cublas|cudart/i.test(path))).toEqual([]);
  });
});

describe('placement seams', () => {
  const pin = NOMIC_ARTIFACTS[0]!; // config.json pin: content is irrelevant to these seams
  test('a file system without hard links stops with no_safe_placement before anything is placed', async () => {
    const dir = join(base, 'nolink'); mkdirSync(dir, { recursive: true });
    const real = placementOps.link;
    placementOps.link = async () => { throw Object.assign(new Error('nope'), { code: 'EPERM' }); };
    try { await expect(requireHardLinks(dir)).rejects.toMatchObject({ code: 'no_safe_placement' }); }
    finally { placementOps.link = real; }
    expect(readdirSync(dir)).toEqual([]);
  });
  test('without hard links the install itself refuses before any claim, naming the manual procedure (R2-06)', async () => {
    const ctx = context(), real = placementOps.link;
    placementOps.link = async () => { throw Object.assign(new Error('nope'), { code: 'ENOTSUP' }); };
    let text: string;
    try { text = await installText(ctx, 'nomic-gpu', undefined, null); }
    finally { placementOps.link = real; }
    expect(text).toMatch(/^Install refused \(no_safe_placement\): .*docs\/model-setup\.md/);
    const setup = join(ctx.M, '.sams-setup');
    expect(existsSync(setup) ? readdirSync(setup).filter(name => /^claim-|^job-/.test(name)) : []).toEqual([]);
    expect(readdirSync(ctx.M).filter(name => name !== '.sams-setup')).toEqual([]);
  });
  test('approval prices the transfer its job will run: network partials credit a network install, never a from install (R2-02)', async () => {
    const { planDigest } = await import('../../../src/embedding/setup/install.js');
    const { setupOption } = await import('../../../src/embedding/setup/catalog.js');
    const { writeJob } = await import('../../../src/embedding/setup/jobs.js');
    const { planFor } = await import('../../../src/embedding/setup/tool.js');
    const ctx = context(), option = setupOption('nomic-cpu', 'win32', 'x64')!, id = crypto.randomUUID();
    const onnx = option.models.find(s => s.name === 'model_quantized.onnx')!;
    const downloads = join(ctx.M, '.sams-setup', 'staging', id, 'downloads'); mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, 'model_quantized.onnx.part'), Buffer.alloc(1_000_000));
    await writeJob(ctx.M, { schema: 'sams.model-setup.job/1', id, claim: 0, option: 'nomic-cpu', source: 'network', state: 'cancelled', phase: 'model_download',
      planDigest: planDigest({ option, platform: 'win32', modelsRoot: ctx.M, runtimeRoot: ctx.runtimeRoot! }), bytesDone: 0, bytesTotal: 0, startedAtMs: 1, updatedAtMs: 2,
      owner: { platform: 'win32', host: 'h', pid: 1 } });
    const total = option.models.reduce((s, m) => s + m.artifact.bytes, 0);
    const network = (await planFor(ctx)).options.find(o => o.id === 'nomic-cpu')!;
    expect(network.downloadBytes).toBe(total - 1_000_000);
    const folder = join(base, 'from-folder'); mkdirSync(folder, { recursive: true });
    const offline = (await planFor(ctx, folder)).options.find(o => o.id === 'nomic-cpu')!;
    expect(offline.downloadBytes).toBe(0);
    // The from job copies the whole ONNX: its budget gets no credit from the network partial.
    expect(offline.requiredFreeBytes - network.requiredFreeBytes).toBe(1_000_000);
    expect(onnx.artifact.bytes).toBeGreaterThan(1_000_000);
    // An interrupted copy of the same from install is copied again from zero, so it earns no credit either.
    const fromId = crypto.randomUUID(), fromDownloads = join(ctx.M, '.sams-setup', 'staging', fromId, 'downloads');
    mkdirSync(fromDownloads, { recursive: true }); writeFileSync(join(fromDownloads, 'model_quantized.onnx.part'), Buffer.alloc(2_000_000));
    await writeJob(ctx.M, { schema: 'sams.model-setup.job/1', id: fromId, claim: 1, option: 'nomic-cpu', source: 'from', state: 'cancelled', phase: 'model_download',
      planDigest: planDigest({ option, platform: 'win32', modelsRoot: ctx.M, runtimeRoot: ctx.runtimeRoot!, from: folder }), bytesDone: 0, bytesTotal: 0,
      startedAtMs: 1, updatedAtMs: 3, owner: { platform: 'win32', host: 'h', pid: 1 } });
    expect((await planFor(ctx, folder)).options.find(o => o.id === 'nomic-cpu')!.requiredFreeBytes).toBe(offline.requiredFreeBytes);
  });
  test('the read-only check counts the adopted staging\'s assembled root and extraction as reclaimable (delta audit, R2-02)', async () => {
    const { planDigest } = await import('../../../src/embedding/setup/install.js');
    const { setupOption } = await import('../../../src/embedding/setup/catalog.js');
    const { writeJob } = await import('../../../src/embedding/setup/jobs.js');
    const { gatherMachine } = await import('../../../src/embedding/setup/tool.js');
    const ctx = context(), option = setupOption('qwen3-0.6b-cuda', 'win32', 'x64')!, id = crypto.randomUUID();
    const stage = join(ctx.M, '.sams-setup', 'staging', id);
    mkdirSync(join(stage, 'root', 'llama.cpp', 'x'), { recursive: true }); writeFileSync(join(stage, 'root', 'llama.cpp', 'x', 'a.dll'), Buffer.alloc(3000));
    mkdirSync(join(stage, 'extract'), { recursive: true }); writeFileSync(join(stage, 'extract', 'b'), Buffer.alloc(500));
    await writeJob(ctx.M, { schema: 'sams.model-setup.job/1', id, claim: 0, option: option.id, source: 'network', state: 'cancelled', phase: 'engine_assembly',
      planDigest: planDigest({ option, platform: 'win32', modelsRoot: ctx.M, runtimeRoot: ctx.runtimeRoot! }), bytesDone: 0, bytesTotal: 0, startedAtMs: 1, updatedAtMs: 2,
      owner: { platform: 'win32', host: 'h', pid: 1 } });
    expect((await gatherMachine(ctx)).staged.get(`${option.id}:reclaim`)).toBe(3500);
    // A staged file with another name (an engine member already linked into M) frees nothing (final delta recheck).
    const { linkSync } = await import('node:fs');
    linkSync(join(stage, 'root', 'llama.cpp', 'x', 'a.dll'), join(ctx.M, 'placed-a.dll'));
    expect((await gatherMachine(ctx)).staged.get(`${option.id}:reclaim`)).toBe(500);
  });
  test('the CLI prints the broker root it resolves, also without --runtime-root (R2-11)', async () => {
    const { main } = await import('../../../src/cli/model-setup.js');
    const ctx = context(), out: string[] = [];
    await main(['status', '--models-root', ctx.M], line => out.push(line));
    expect(out.join('\n')).not.toMatch(/as the service resolves it/);
    expect(out.find(line => line.startsWith('Broker runtime (R): '))).toMatch(/^Broker runtime \(R\): (?!invalid)\S/);
  });
  test('a final name that is not the verified file gets no stamp (no receipt), even with equal size and mtime', async () => {
    const { stat, utimes } = await import('node:fs/promises');
    const when = new Date('2026-01-01T00:00:00Z');
    const one = async (substitute: boolean) => {
      const M = join(base, `identity-${substitute}`), staged = join(base, `identity-staged-${substitute}.bin`);
      mkdirSync(M, { recursive: true }); writeFileSync(staged, Buffer.alloc(pin.bytes));
      await utimes(staged, when, when);
      const mtimeNs = (await stat(staged, { bigint: true })).mtimeNs.toString();
      const real = placementOps.link;
      // The substitute is an equal-size copy given the same mtime, so only file identity can tell them apart (M04).
      if (substitute) placementOps.link = async (from, to) => { await copyFile(from, to); await utimes(to, when, when); };
      try { return (await placeFile(M, pin, staged, { ...pin, mtimeNs }, [])).stamp; }
      finally { placementOps.link = real; }
    };
    expect(await one(true)).toBeNull();
    expect(await one(false)).not.toBeNull(); // control: the real hard link is the verified file
  });
  test('the CLI exits non-zero when nothing was installed, and prints both roots (M12)', async () => {
    const { main } = await import('../../../src/cli/model-setup.js');
    const ctx = context(), out: string[] = [];
    expect(await main(['install', 'nope', '--models-root', ctx.M, '--runtime-root', ctx.runtimeRoot!], line => out.push(line))).toBe(1);
    expect(out.join('\n')).toMatch(new RegExp(`Model folder \\(M\\): ${ctx.M.replaceAll('\\', '\\\\')}; broker runtime \\(R\\): `));
    expect(await main(['install'], () => {})).toBe(2);
    expect(await main(['install', 'nomic-gpu', '--from', 'relative'], () => {})).toBe(2);
    expect(readdirSync(ctx.M)).toEqual([]);
  });
  test('the setup options are the catalogue the CP lists', () => {
    expect(setupOptions('win32', 'x64').map(o => o.id)).toEqual(['qwen3-8b-cuda', 'qwen3-4b-cuda', 'qwen3-0.6b-cuda', 'qwen3-8b-vulkan',
      'qwen3-4b-vulkan', 'qwen3-0.6b-vulkan', 'vulkan-measure', 'nomic-gpu', 'nomic-cpu']);
  });
});

describe('Release K-03: first-run entry and project roots, printed rather than written', () => {
  test('the command line prints the plugin entry at the clone root with opt-in roots, and writes no configuration', async () => {
    const { firstRunText } = await import('../../../src/cli/model-setup.js');
    const text = firstRunText();
    const line = text.split('\n').find(l => l.trim().startsWith('{'))!;
    const entry = JSON.parse(line.trim()) as { package: string; options: Record<string, unknown> };
    const root = join(import.meta.dir, '..', '..', '..').replace(/\\/g, '/');
    expect(entry.package.toLowerCase()).toBe(root.toLowerCase());
    expect(entry.package).not.toMatch(/server\.ts$/);
    expect(entry.options).toEqual({ projectRoots: ['<absolute folder holding your projects>'], projectRootsExclude: [] });
    expect(text).toContain('bun install --frozen-lockfile');
    expect(text).toContain('SAMS is off until you name your project folders');
    expect(text).toMatch(/Restart OpenCode once/);
    // Release G: the restart applies a CLI-installed model only where the service looks; the launcher route needs both roots.
    expect(text).not.toContain('applies the entry, the roots and a model installed with this command');
    // ACF per-user layout: the launcher home's default folders carry the platform-cased ACF segment.
    const acf = process.platform === 'win32' ? 'ACF' : 'acf';
    expect(text).toContain(`--models-root <launcher home>/cache/${acf}/sams/models`);
    expect(text).toContain(`--runtime-root <launcher home>/state/${acf}/sams/broker`);
    const windows = firstRunText(undefined, 'win32'), linux = firstRunText(undefined, 'linux');
    expect(windows).toContain('--models-root <launcher home>/cache/ACF/sams/models and --runtime-root <launcher home>/state/ACF/sams/broker ');
    expect(linux).toContain('--models-root <launcher home>/cache/acf/sams/models and --runtime-root <launcher home>/state/acf/sams/broker ');
    for (const old of ['<launcher home>/cache/sams/models', '<launcher home>/state/sams/broker']) {
      expect(windows).not.toContain(old); expect(linux).not.toContain(old);
    }
    expect(firstRunText('C:\\x\\sams')).toContain('{"package":"C:/x/sams",');
  });
  test('the tool\'s check reports this service\'s roots and how a folder is added; check <option> and the CLI omit it', async () => {
    const ctx = context({ projectRoots: { include: ['C:/work'], exclude: ['C:/work/old'] } });
    const text = await checkText(ctx);
    expect(text).toContain('Project roots (this service): projectRoots "C:/work"; projectRootsExclude "C:/work/old".');
    expect(text).toContain('add that folder or one above it to projectRoots');
    expect(await checkText(ctx, 'nomic-gpu')).not.toContain('Project roots (this service)');
    expect(await checkText(context())).not.toContain('Project roots (this service)');
    expect(await checkText(context({ projectRoots: { include: undefined, exclude: undefined } }))).toContain('projectRoots none; projectRootsExclude none.');
  });
});

describe('Windows fresh-install findings (T-E2E-3/4)', () => {
  const smi = '0, NVIDIA GeForce RTX 5060 Ti, 16311, 610.88, 12.0\r\n';
  test('nvidia-smi gets the variables NVML needs on Windows, once each, and no proxy or credential variable', async () => {
    const { readNvidia } = await import('../../../src/embedding/setup/probe.js');
    let env: Record<string, string> | undefined;
    const read = await readNvidia({ platform: 'win32', which: () => 'C:\\Windows\\system32\\nvidia-smi.exe',
      environment: { Path: 'C:\\Windows\\system32', SYSTEMROOT: 'C:\\Windows', windir: 'C:\\Windows', SystemDrive: 'C:',
        ProgramFiles: 'C:\\Program Files', ProgramW6432: 'C:\\Program Files', HTTPS_PROXY: 'http://u:p@proxy', USERPROFILE: 'C:\\Users\\u' },
      probe: async (_exe, _args, options) => { env = options.env as Record<string, string>; return { exitCode: 0, text: smi, overflow: false, timedOut: false, aborted: false }; } });
    expect(Object.keys(env!).sort()).toEqual(['PATH', 'ProgramFiles', 'ProgramW6432', 'SystemDrive', 'SystemRoot', 'WINDIR']);
    expect(env!.PATH).toBe('C:\\Windows\\system32');
    expect(read?.[0]).toMatchObject({ name: 'NVIDIA GeForce RTX 5060 Ti', totalMiB: 16311, driverMajor: 610, computeCapability: 12 });
  });
  test('the command line computes outcomes from the settings its shell resolves, writes nothing, and says whose they are', async () => {
    const { shellLayers, SHELL_LAYERS_NOTE } = await import('../../../src/cli/model-setup.js');
    const xdg = join(base, `xdg-${n++}`);
    mkdirSync(xdg, { recursive: true });
    const layers = shellLayers({ XDG_CONFIG_HOME: xdg });
    expect(layers).not.toBeNull();
    expect(layers!.globalPath.toLowerCase()).toBe(join(xdg, 'opencode', 'sams.json').toLowerCase());
    expect(readdirSync(xdg)).toEqual([]); // persist:false: no sams.json is created or backfilled
    const ctx = context({ layers: () => layers, layersNote: SHELL_LAYERS_NOTE, which: () => 'C:\\Windows\\system32\\nvidia-smi.exe',
      probe: async () => ({ exitCode: 0, text: smi, overflow: false, timedOut: false, aborted: false }) });
    const text = await checkText(ctx);
    expect(text).toContain(SHELL_LAYERS_NOTE);
    expect(text).not.toContain('provision-only');
    expect(text).toMatch(/Recommendation: qwen3-8b-cuda/);
    // A setting in the shell's home file is honoured, as the service would honour it.
    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ embedding_mode: 'cpu_only' }));
    expect(shellLayers({ XDG_CONFIG_HOME: xdg })!.global).toMatchObject({ embedding_mode: 'cpu_only' });
  });
});
