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
import { PACKET_OPERATOR_RESOURCES } from '../../../scripts/v2/materialize-packet.js';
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
    expect(block.files.counts.unreadable ?? block.files.counts.missing).toBeGreaterThan(0);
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
  });
  test('the notices, guide, tool and CLI ship in the packet closure; no model or engine file is tracked', () => {
    expect(PACKET_OPERATOR_RESOURCES).toContain('THIRD-PARTY-NOTICES.md');
    expect(PACKET_OPERATOR_RESOURCES).toContain('docs/model-setup.md');
    const root = join(import.meta.dir, '..', '..', '..');
    for (const path of ['THIRD-PARTY-NOTICES.md', 'docs/model-setup.md', 'src/cli/model-setup.ts', 'src/embedding/setup/tool.ts']) expect(existsSync(join(root, path))).toBe(true);
    const tracked = Bun.spawnSync(['git', '-C', root, 'ls-files'], { stdout: 'pipe' }).stdout.toString().split('\n');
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
  test('a final name that is not the verified file gets no stamp (no receipt)', async () => {
    const M = join(base, 'identity'), staged = join(base, 'identity-staged.bin');
    mkdirSync(M, { recursive: true }); writeFileSync(staged, Buffer.alloc(pin.bytes));
    const { stat } = await import('node:fs/promises');
    const mtimeNs = (await stat(staged, { bigint: true })).mtimeNs.toString();
    const real = placementOps.link;
    placementOps.link = (from, to) => copyFile(from, to); // an equal-size different file at the final name
    try {
      const placed = await placeFile(M, pin, staged, { ...pin, mtimeNs }, []);
      expect(placed.stamp).toBeNull();
    } finally { placementOps.link = real; }
  });
  test('the setup options are the catalogue the CP lists', () => {
    expect(setupOptions('win32', 'x64').map(o => o.id)).toEqual(['qwen3-8b-cuda', 'qwen3-4b-cuda', 'qwen3-0.6b-cuda', 'qwen3-8b-vulkan',
      'qwen3-4b-vulkan', 'qwen3-0.6b-vulkan', 'vulkan-measure', 'nomic-gpu', 'nomic-cpu']);
  });
});
