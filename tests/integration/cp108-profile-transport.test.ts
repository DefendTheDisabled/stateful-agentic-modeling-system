import { describe, expect, test } from 'bun:test';
import { ALL_PROFILE_BINDINGS, PROFILE_BINDINGS, ENGINE_PROFILE_BINDINGS,
  buildComparedCore, buildLlamaComparedCore, canonicalComparedCore, hasExactComparedCoreKeys,
  isLlamaComparedCore, parseExecutionProvider, parseProfileBinding, profileFollowVerdict } from '../../src/embedding/broker/execution-profile.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { encodeFailureHeader, encodeSuccessHeader, encodeVectorPayload, parseResponseHeader,
  decodeVectorPayload } from '../../src/embedding/broker/protocol.js';
import { chunkItemsFor, foregroundBudgetMs, LARGEST_CLIENT_WIRE_BUDGET_MS,
  CONSERVATIVE_CLASSIFICATION_BOUND_MS } from '../../src/embedding/broker/constants.js';
import { bindingCostFor } from '../../src/embedding/space-calibration.js';

const generation = 'a'.repeat(32);
const onnx = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:model',
  tokenizerArtifactManifest: 'sha256:tokenizer', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu',
  transformersVersion: '3.7.2', onnxruntimeVersion: '1.22.0', os: 'windows', arch: 'x64' });

describe('CP108 v3 engine profile and variable-width transport', () => {
  test('version is discriminated before engine fields, with confusable wrong-build and extra-field controls', () => {
    expect(PROFILE_BINDINGS).toHaveLength(2);
    expect(ENGINE_PROFILE_BINDINGS).toEqual([
      { executionProvider: 'llamacpp-cuda', dtype: 'q8_0', batchCompositionDependent: true },
      { executionProvider: 'llamacpp-vulkan', dtype: 'q8_0', batchCompositionDependent: true },
    ]);
    expect(ALL_PROFILE_BINDINGS).toHaveLength(4);
    for (const unit of [1, 2, 4, 8] as const) {
      const core = buildLlamaComparedCore(unit);
      expect(isLlamaComparedCore(core)).toBe(true);
      expect(hasExactComparedCoreKeys(core)).toBe(true);
      expect(core.unitItems).toBe(unit);
      expect(isLlamaComparedCore({ ...core, engineBuild: 'b11812' })).toBe(false);
      expect(isLlamaComparedCore({ ...core, slotContext: 2048 })).toBe(false);
      expect(isLlamaComparedCore({ ...core, queryPrefix: 'Query:' })).toBe(false);
      expect(isLlamaComparedCore({ ...core, sessionOptions: {} })).toBe(false);
      expect(hasExactComparedCoreKeys({ ...core, profileVersion: '2' })).toBe(false);
    }
    expect(hasExactComparedCoreKeys({ ...onnx, profileVersion: '4' })).toBe(false);
    expect(parseExecutionProvider('llamacpp-cuda')).toBe('llamacpp-cuda');
    expect(parseProfileBinding('llamacpp-cuda/q8_0')).toEqual({ executionProvider: 'llamacpp-cuda', dtype: 'q8_0' });
    expect(parseExecutionProvider('llamacpp-vulkan')).toBe('llamacpp-vulkan');
    expect(parseProfileBinding('llamacpp-vulkan/q8_0')).toEqual({ executionProvider: 'llamacpp-vulkan', dtype: 'q8_0' });
    expect(parseProfileBinding('llamacpp-vulkan/q8')).toBeNull();
    expect(parseProfileBinding('llamacpp-cuda/q8')).toBeNull();
    expect(parseProfileBinding('webgpu/q8_0')).toBeNull();
    expect(() => buildComparedCore({ ...onnx, executionProvider: 'llamacpp-cuda', dtype: 'q8_0' })).toThrow('profile v3');
    expect(() => buildComparedCore({ ...onnx, executionProvider: 'llamacpp-vulkan', dtype: 'q8_0' })).toThrow('profile v3');
  });

  test('v3 follows no different shape, build, mode or space', () => {
    const core = buildLlamaComparedCore();
    expect(profileFollowVerdict(core, core)).toEqual({ status: 'identical' });
    expect(profileFollowVerdict(core, buildLlamaComparedCore(2))).toEqual({ status: 'refused', reason: 'same_binding_core' });
    expect(profileFollowVerdict(core, onnx)).toEqual({ status: 'refused', reason: 'profile_version' });
    expect(profileFollowVerdict(core, core, 'cpu_only')).toEqual({ status: 'refused', reason: 'mode_mismatch' });
  });

  test('v2 core and response bytes stay in the incumbent schema', () => {
    expect(canonicalComparedCore(onnx)).toBe(JSON.stringify({ arch: 'x64', batchCompositionDependent: true,
      dimensions: 768, documentPrefix: 'search_document: ', dtype: 'fp16', executionProvider: 'webgpu',
      model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:model', normalize: true,
      onnxruntimeVersion: '1.22.0', os: 'windows', pooling: 'mean', profileVersion: '2', queryPrefix: 'search_query: ',
      sessionOptions: { graphOptimizationLevel: { mode: 'runtime_default' }, intraOpNumThreads: { mode: 'runtime_default' } },
      tokenizerArtifactManifest: 'sha256:tokenizer', transformersVersion: '3.7.2', truncation: 'js-substring-utf16-2048' }));
    const json = encodeSuccessHeader('legacy', generation, 1);
    expect(json).toBe(JSON.stringify({ protocolVersion: '1.0', requestId: 'legacy', workerGeneration: generation,
      status: 'ok', itemCount: 1, dimensions: 768 }));
    expect(parseResponseHeader(json).ok).toBe(true);
  });

  test('1024 passes the same framed path, but cannot pass a 768-profile parser', () => {
    const vector = new Float32Array(1024); vector[0] = 1;
    const json = encodeSuccessHeader('engine', generation, 1, 1024);
    const bytes = encodeVectorPayload([vector], 1024);
    const reader = new FrameReader('response'); reader.push(encodeResponseFrame(json, bytes));
    const frame = reader.drain()[0]!;
    expect(parseResponseHeader(frame.json).ok).toBe(false);
    expect(parseResponseHeader(frame.json, 1024, '2').ok).toBe(false);
    const parsed = parseResponseHeader(frame.json, 1024, '3');
    expect(parsed.ok).toBe(true);
    const decoded = decodeVectorPayload(frame.payload!, 1, 1024);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error('decode failed');
    expect(Buffer.from(decoded.value[0]!.buffer)).toEqual(Buffer.from(vector.buffer));
  });

  test('input refusal is v3-only and has no item index', () => {
    const json = encodeFailureHeader('overlong', generation, 'input_refused');
    expect(parseResponseHeader(json).ok).toBe(false);
    expect(parseResponseHeader(json, 1024, '3').ok).toBe(true);
    expect(parseResponseHeader(JSON.stringify({ ...JSON.parse(json), item_index: 0 }), 1024, '3').ok).toBe(false);
  });

  test('binding units are shared, nomic budgets and the global custody maximum do not move', () => {
    for (const cls of ['foreground', 'background'] as const) {
      expect(chunkItemsFor(cls)).toBe(32);
      expect(chunkItemsFor('cpu/q8', cls)).toBe(32);
      expect(chunkItemsFor('webgpu/fp16', cls)).toBe(32);
      expect(chunkItemsFor('llamacpp-cuda/q8_0', cls)).toBe(bindingCostFor('llamacpp-cuda/q8_0')!.unitItems);
    }
    expect(foregroundBudgetMs('query', 1, 'cpu/q8')).toBe(14_600);
    expect(foregroundBudgetMs('query', 1, 'webgpu/fp16')).toBe(2_024);
    expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74_000);
    expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBe(194_000);
    expect(bindingCostFor('llamacpp-cuda/q8_0')!.provisional).toBe(false);
  });
});
