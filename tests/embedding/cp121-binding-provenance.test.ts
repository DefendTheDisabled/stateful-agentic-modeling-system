import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { admittedBindings as profileAdmissions, bindingForProvider, parseProfileBinding } from '../../src/embedding/broker/execution-profile.js';
import { bindingDescription, QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { bindingCostFor } from '../../src/embedding/binding-cost.js';
import { isExecutionBinding } from '../../src/types.js';
import { embedDocumentAttributed, embedDocumentBatchAttributed } from '../../src/write/embedding.js';
import { makeGpuIncident, parseGpuIncident, parseLlamaFailureLine } from '../../src/embedding/broker/gpu-incidents.js';
import { readSpaceRefusal, writeSpaceRefusal } from '../../src/embedding/broker/space-refusal.js';

test('CP121 Linux producing label: admitted with G1 evidence, still not a second wire binding', () => {
  expect(isExecutionBinding('llamacpp-cuda-linux/q8_0')).toBe(true);
  expect(profileAdmissions('gpu')).toContain('llamacpp-cuda-linux/q8_0');
  expect(bindingDescription('llamacpp-cuda-linux/q8_0')).toMatchObject({ engine: 'llama.cpp', dimensions: 1024, textPreparation: 'tq1' });
  expect(parseProfileBinding('llamacpp-cuda-linux/q8_0')).toBeNull();
  expect(bindingForProvider('llamacpp-cuda')).toEqual({ executionProvider: 'llamacpp-cuda', dtype: 'q8_0' });
  expect(bindingCostFor('llamacpp-cuda-linux/q8_0')).toMatchObject({ provisional: true, perItemMs: 325, unitItems: 1 });
  expect(bindingCostFor('llamacpp-cuda/q8_0')!.provisional).toBe(false);
});
test('CP121 narrowing preserves scalar/batch Linux provenance, but still discards unknown bindings', async () => {
  const vector = new Float32Array([1, 0]), attribution = { ...QWEN3_8B_ATTRIBUTION, binding: 'llamacpp-cuda-linux/q8_0' };
  const provider = { dimensions: 2, modelId: 'fixture', embedDocument: async () => vector, embedQuery: async () => vector,
    embedDocumentAttributed: async () => ({ vector, binding: attribution.binding, attribution }),
    embedDocumentBatchAttributed: async (texts: string[]) => ({ vectors: texts.map(() => vector), bindings: texts.map(() => attribution.binding), attributions: texts.map(() => attribution) }) };
  expect((await embedDocumentAttributed(provider, 'public')).attribution).toEqual(attribution);
  expect((await embedDocumentBatchAttributed(provider, ['one', 'two'])).attributions).toEqual([attribution, attribution]);
  expect((await embedDocumentAttributed({ ...provider, embedDocumentAttributed: async () => ({ vector, binding: 'foreign/q8_0', attribution: null }) }, 'public')).vector).toBeNull();
});
test('CP121 closed incident and refusal parsers retain Linux binding/causes, reject raw or foreign text', () => {
  const incident = makeGpuIncident({ binding: 'llamacpp-cuda-linux/q8_0', workerGeneration: 'a'.repeat(32), phase: 'loading',
    readyAtMs: null, requestsServed: 0, inFlight: null, exitCode: 1, fatalClass: 'unknown', cause: 'none' },
    { at: 1000, bootEpochMs: 1, generationsOpened: 1, exitClass: 'start_failed', step: 'service_failed' });
  expect(parseGpuIncident(incident)?.binding).toBe('llamacpp-cuda-linux/q8_0');
  expect(parseGpuIncident({ ...incident, binding: 'foreign/q8_0' })).toBeNull();
  for (const cause of ['system_config', 'runtime_library'] as const) {
    expect(parseLlamaFailureLine(`worker: llama_failure=model_setup_refused cause=${cause}\n`)?.cause).toBe(cause);
    const root = createIsolatedTestDir('cp121-refusal-');
    writeSpaceRefusal(root, { kind: 'model_setup_refused', cause, totalMiB: null, needMiB: null }, Date.now(), []);
    expect(readSpaceRefusal(root)?.cause).toBe(cause);
  }
  expect(parseLlamaFailureLine('worker: llama_failure=model_setup_refused cause=raw_loader_text\n')).toBeNull();
});
test('CP121 source-fixture admission: real client/provider scalar and ordered batch into state/file/session provenance', async () => {
  const root = createIsolatedTestDir('cp121-provenance-');
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-provenance-actor.ts'), root],
    { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(stdout).toContain('"cp121_provenance":"PASS"');
}, 20_000);
