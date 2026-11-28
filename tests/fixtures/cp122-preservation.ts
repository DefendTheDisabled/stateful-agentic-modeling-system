/** CP-stm-122 T2. Model-free observation of the incumbent contract.
 * Frozen expectation captured BEFORE refactoring at 1b487b352aae58cb3def06ea26a68989ed738a68.
 * No provider acquisition, model reads, process launch, or runtime-root resolution.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bindingDescription, QWEN3_8B_SPACE, QWEN3_8B_ATTRIBUTION, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { QWEN3_8B_CALIBRATION, registerNomicCalibration } from '../../src/embedding/space-calibration.js';
import { BINDING_ADMISSIONS } from '../../src/embedding/broker/binding-admissions.js';
import { bindingCostFor } from '../../src/embedding/binding-cost.js';
import { batchTimeoutMs, chunkItemsFor, chunkWorstMs, foregroundBudgetMs, backgroundBudgetMs } from '../../src/embedding/broker/constants.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { llamaServerArguments } from '../../src/embedding/broker/llama-native.js';
import { requiredLlamaTotalMiB } from '../../src/embedding/broker/llama-capacity.js';
import { OWL_PRODUCTION_8B } from '../../src/read/search-owl-production.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function incumbentObservation() {
  const binding = 'llamacpp-cuda/q8_0';
  const profile = buildLlamaComparedCore(1, 'win32');
  return {
    space: QWEN3_8B_SPACE, attribution: QWEN3_8B_ATTRIBUTION,
    description: bindingDescription(binding), admission: BINDING_ADMISSIONS.find(row => row.binding === binding),
    cost: bindingCostFor(binding),
    budgets: [1, 32, 64, 128].map(n => ({ n, batch: batchTimeoutMs(n, binding),
      foreground: ['query', 'document', 'document_batch'].map(k => foregroundBudgetMs(k as 'query' | 'document' | 'document_batch', n, binding)),
      background: ['query', 'document', 'document_batch'].map(k => backgroundBudgetMs(k as 'query' | 'document' | 'document_batch', n, binding)) })),
    chunks: [chunkItemsFor(binding, 'foreground'), chunkItemsFor(binding, 'background'), chunkWorstMs(binding)],
    profile, argv: llamaServerArguments('model.gguf', 'alias', 12345, profile),
    needs: [requiredLlamaTotalMiB(1, 'win32'), requiredLlamaTotalMiB(1, 'linux')],
    sentinelBytesSha256: createHash('sha256').update(readFileSync(new URL('../../src/embedding/broker/llama-sentinels-data.json', import.meta.url))).digest('hex'),
    calibrationSha256: hash(QWEN3_8B_CALIBRATION), owl: OWL_PRODUCTION_8B,
    nomic: ['webgpu/fp16', 'cpu/q8'].map(binding => ({ description: bindingDescription(binding), cost: bindingCostFor(binding),
      calibrationSha256: hash(registerNomicCalibration(spaceFromAttribution({ binding, modelArtifactManifest: 'model-fixture', tokenizerArtifactManifest: 'token-fixture' })!)) })),
  };
}
if (import.meta.main) console.log(JSON.stringify(incumbentObservation(), null, 2));
