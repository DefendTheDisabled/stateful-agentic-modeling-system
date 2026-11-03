import { describe, test, expect } from 'bun:test';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { LLAMA_REQUIRED_FLAGS, hasLlamaFlags, llamaServerArguments, llamaEnvironment, cuda0TotalMiB,
  requiredLlamaTotalMiB, storedLlamaVectors, tokenCount, llamaPropsMatch, cosine } from '../../src/embedding/broker/llama-native.js';
import { parseLlamaWorkerArguments } from '../../src/embedding/broker/worker-llama.js';
import { createHash } from 'node:crypto';
import sentinelData from '../../src/embedding/broker/llama-sentinels-data.json';
import { decodeLlamaSentinels, LLAMA_SENTINEL_SOURCE, QWEN3_8B_SENTINELS } from '../../src/embedding/broker/llama-sentinels.js';
import { QWEN3_8B_CALIBRATION } from '../../src/embedding/space-calibration.js';

describe('CP108 llama boundary (model-free; not a native qualification)', () => {
  test('exact shipping launch and allow-listed environment, including both config lookups', () => {
    const p = buildLlamaComparedCore(2), argv = llamaServerArguments('C:/M/model.gguf', 'nonce', 12345, p);
    for (const [flag, value] of [['--parallel', '2'], ['--ctx-size', '8192'], ['--fit', 'off'], ['--device', 'CUDA0'],
      ['--pooling', 'last'], ['--embd-normalize', '2'], ['--gpu-layers', '999'], ['--batch-size', '2048'], ['--ubatch-size', '2048'],
      ['--log-verbosity', '4']]) {
      expect(argv[argv.indexOf(flag!) + 1]).toBe(value!);
    }
    const env = llamaEnvironment('C:/owned/empty', 'generated-key', { SystemRoot: 'C:/Windows', PATH: 'untrusted',
      APPDATA: 'untrusted', PROGRAMDATA: 'untrusted', LLAMA_ARG_N_GPU_LAYERS: '0', CUDA_VISIBLE_DEVICES: '1', OTHER_SECRET: 'hidden' }, 'win32');
    expect(env).toEqual({ SystemRoot: 'C:/Windows', PROGRAMDATA: 'C:/owned/empty', APPDATA: 'C:/owned/empty', LLAMA_API_KEY: 'generated-key' });
    const help = LLAMA_REQUIRED_FLAGS.map(flag => `${flag} VALUE`).join('\n');
    expect(hasLlamaFlags(help)).toBe(true);
    expect(hasLlamaFlags(help.replace('--fit VALUE', '--fit-extra VALUE'))).toBe(false);
  });
  test('total-memory admission counts nomic plus the margin; it does not classify free memory', () => {
    const line = '  - CUDA0   : NVIDIA test (16310 MiB, 23 MiB free)';
    expect(cuda0TotalMiB(line)).toBe(16310);
    expect(cuda0TotalMiB(line.replace('CUDA0', 'CUDA1'))).toBeNull();
    expect(cuda0TotalMiB('CUDA0: mock (not-a-number MiB, 1 MiB free)')).toBeNull();
    expect(requiredLlamaTotalMiB(1, 'win32')).toBe(8812 + 1840 + 1024);
    expect(requiredLlamaTotalMiB(2, 'win32')).toBe(9388 + 1840 + 1024);
    expect(requiredLlamaTotalMiB(4, 'win32')).toBe(10540 + 1840 + 1024);
  });
  test('native vectors are indexed exactly and checked before MRL, then checked at stored width', () => {
    const v = Array(4096).fill(1 / 64);
    const good = { data: [{ index: 1, embedding: v }, { index: 0, embedding: v }] };
    const result = storedLlamaVectors(good, 2)!;
    expect(result).toHaveLength(2); expect(result[0]).toHaveLength(1024);
    expect(result[0]![0]).toBe(1 / 32);
    expect(cosine(result[0]!, result[1]!)).toBe(1);
    expect(storedLlamaVectors({ data: good.data.map(row => ({ ...row, index: 0 })) }, 2)).toBeNull();
    expect(storedLlamaVectors({ data: [{ index: 0, embedding: v.map(x => x * 2) }] }, 1)).toBeNull();
    expect(storedLlamaVectors({ data: [{ index: 0, embedding: v.map((x, i) => i === 4000 ? NaN : x) }] }, 1)).toBeNull();
    expect(storedLlamaVectors({ data: [{ index: 0, embedding: v.slice(0, 1024) }] }, 1)).toBeNull();
    expect(tokenCount({ tokens: [23, 151643] })).toBe(2);
    expect(tokenCount({ tokens: [23, 151644] })).toBeNull();
    expect(tokenCount({ tokens: [23.5, 151643] })).toBeNull();
  });
  test('props consume the pinned real field names, and missing endpoint flags do not pass', () => {
    const p = buildLlamaComparedCore(4), model = 'C:/M/model.gguf';
    const props = { model_path: model, total_slots: 4, default_generation_settings: { n_ctx: 4096 },
      build_info: 'b11811-dfeea5200', ui: false, endpoint_slots: false, endpoint_metrics: false };
    expect(llamaPropsMatch(props, model, p)).toBe(true);
    expect(llamaPropsMatch({ ...props, total_slots: 2 }, model, p)).toBe(false);
    expect(llamaPropsMatch({ ...props, ui: true }, model, p)).toBe(false);
    expect(llamaPropsMatch({ ...props, endpoint_slots: undefined }, model, p)).toBe(false);
    expect(llamaPropsMatch({ ...props, build_info: 'b11812-dfeea5200' }, model, p)).toBe(false);
    expect(llamaPropsMatch({ ...props, default_generation_settings: { n_ctx: 2048 } }, model, p)).toBe(false);
  });
  test('worker CLI admits only the explicit engine binding and a qualified grid shape', () => {
    const base = ['--profile', 'llamacpp-cuda/q8_0', '--models-root', process.platform === 'win32' ? 'C:/M' : '/M'];
    expect(parseLlamaWorkerArguments([...base, '--unit-items', '2'])?.unitItems).toBe(2);
    expect(parseLlamaWorkerArguments([...base, '--unit-items', '3'])).toBeNull();
    expect(parseLlamaWorkerArguments(base.map(x => x === 'llamacpp-cuda/q8_0' ? 'cpu/q8' : x))).toBeNull();
    expect(parseLlamaWorkerArguments([...base, '--profile', 'llamacpp-cuda/q8_0'])).toBeNull();
    expect(parseLlamaWorkerArguments([...base, '--ignored', 'value'])).toBeNull();
  });
  test('compiled public sentinel asset matches the measured packet and discriminates changed metadata', () => {
    expect(sentinelData.sourceSha256).toBe(LLAMA_SENTINEL_SOURCE);
    // Project fields explicitly: JSON module loaders may reorder object keys, but not data.
    const canonical = JSON.stringify(sentinelData.records.map(row => [row.kind, row.length, row.seed, row.tokens, row.vectorBase64.join('')]));
    expect(createHash('sha256').update(canonical).digest('hex')).toBe('4114015a711b837d6c09947d094eaece6c733318e39b3f5070f2200746eba39d');
    expect(QWEN3_8B_CALIBRATION.sentinels).toBe(QWEN3_8B_SENTINELS);
    expect(QWEN3_8B_SENTINELS).toHaveLength(8);
    expect(QWEN3_8B_SENTINELS.map(s => s.text.length)).toEqual([64, 256, 1024, 2048, 64, 256, 1024, 2048]);
    expect(decodeLlamaSentinels(sentinelData)).toHaveLength(8);
    expect(() => decodeLlamaSentinels({ ...sentinelData, modelSha256: '0'.repeat(64) })).toThrow('CP108_SENTINEL_ASSET');
    expect(() => decodeLlamaSentinels({ ...sentinelData, queryPreparation: 'tp1' })).toThrow('CP108_SENTINEL_ASSET');
    const changed = structuredClone(sentinelData); changed.records[0]!.vectorBase64[0] = 'AAAA';
    expect(() => decodeLlamaSentinels(changed)).toThrow('CP108_SENTINEL_WIDTH');
  });
});
