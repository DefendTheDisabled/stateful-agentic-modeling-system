import { describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolveConfig } from '../../src/plugin/config.js';
import { DEFAULT_EMBEDDING_GPU_SPACE, gpuSpaceSelectionMatches, resolveEmbeddingSpaceSelection } from '../../src/embedding/space-selection.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { samsDebug } from '../../src/core/debug.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

describe('CP-108 computer-only space selection (owner ACK ISC 13800)', () => {
  test('labels nominate, full IDs constrain; a mismatched full ID is NOT a fallback', () => {
    expect(resolveEmbeddingSpaceSelection({}, 'win32')).toEqual({ gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', retiredSpaces: [] });
    for (const selection of [QWEN3_8B_SPACE.label, QWEN3_8B_SPACE.spaceId]) {
      const resolved = resolveEmbeddingSpaceSelection({ global: { embedding_gpu_space: selection } });
      expect(resolved.gpuSpace).toBe(selection); expect(gpuSpaceSelectionMatches(selection, QWEN3_8B_SPACE)).toBe(true);
    }
    const foreign = QWEN3_8B_SPACE.label + '@0000000000000000';
    expect(resolveEmbeddingSpaceSelection({ global: { embedding_gpu_space: foreign } }).gpuSpace).toBe(foreign);
    expect(gpuSpaceSelectionMatches(foreign, QWEN3_8B_SPACE)).toBe(false);
  });
  test('invalid selection warns/defaults; retired labels warn and are ignored, never expanded', () => {
    const warn = spyOn(samsDebug, 'warn').mockImplementation(() => {});
    try {
      for (const invalid of ['unknown/space/tq1', 'llamacpp-cuda/q5_k_m', 3, null, '']) {
        expect(resolveEmbeddingSpaceSelection({ global: { embedding_gpu_space: QWEN3_8B_SPACE.label }, custom: { embedding_gpu_space: invalid } }, 'win32').gpuSpace)
          .toBe(DEFAULT_EMBEDDING_GPU_SPACE);
      }
      expect(resolveEmbeddingSpaceSelection({ global: { embedding_retired_spaces: [QWEN3_8B_SPACE.label, QWEN3_8B_SPACE.spaceId, QWEN3_8B_SPACE.spaceId, 3] } }).retiredSpaces)
        .toEqual([QWEN3_8B_SPACE.spaceId]);
      expect(warn.mock.calls.length).toBe(7);
    } finally { warn.mockRestore(); }
  });
  test('custom overrides global, an empty retirement list clears it, and project values never enter either selection', () => {
    const root = createIsolatedTestDir('cp108-config-'), global = join(root, 'global', 'opencode'), custom = join(root, 'custom'), project = join(root, 'project');
    for (const path of [global, custom, project]) mkdirSync(path, { recursive: true });
    writeFileSync(join(global, 'sams.json'), JSON.stringify({ embedding_gpu_space: QWEN3_8B_SPACE.label, embedding_retired_spaces: [QWEN3_8B_SPACE.spaceId] }));
    writeFileSync(join(custom, 'sams.json'), JSON.stringify({ embedding_retired_spaces: [] }));
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ embedding_gpu_space: DEFAULT_EMBEDDING_GPU_SPACE, embedding_retired_spaces: [QWEN3_8B_SPACE.spaceId] }));
    const environment = { XDG_CONFIG_HOME: join(root, 'global'), OPENCODE_CONFIG_DIR: custom };
    const config = resolveConfig(project, environment, 'win32');
    expect(config.embedding_gpu_space).toBe(QWEN3_8B_SPACE.label); expect(config.embedding_retired_spaces).toEqual([]);
    // Backfill must not fabricate a custom selector and shadow the real global selection on next open.
    expect(JSON.parse(readFileSync(join(custom, 'sams.json'), 'utf8'))).not.toHaveProperty('embedding_gpu_space');
    writeFileSync(join(custom, 'sams.json'), JSON.stringify({ embedding_gpu_space: QWEN3_8B_SPACE.spaceId }));
    expect(resolveConfig(project, environment, 'win32').embedding_gpu_space).toBe(QWEN3_8B_SPACE.spaceId);
    expect(config.embedding_mode).toBe('gpu');
  });
});
