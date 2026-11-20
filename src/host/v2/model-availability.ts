import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expectedModelArtifacts } from '../../embedding/broker/production.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../constants.js';
import type { EmbeddingProvider } from '../../types.js';
import type { SamsConfig } from '../../plugin/config.js';
import { brokerJoinOnly, EmbeddingRootInvalidError, resolveRuntimeDirectoryWithBranch } from '../../embedding/broker/runtime-root.js';
import { resolveModelsRoot } from '../../embedding/broker/constants.js';

export interface ConfiguredModelAvailability { readonly provider?: EmbeddingProvider; readonly modelWork: boolean }
function unavailable(detail: Partial<EmbeddingProvider>): ConfiguredModelAvailability {
  return { modelWork: false, provider: {
    modelId: detail.startRefusal ? 'unavailable' : EMBEDDING_MODEL_ID,
    dimensions: detail.startRefusal ? 0 : EMBEDDING_DIMENSIONS, ...detail,
    embedDocument: async () => null, embedQuery: async () => null,
    embedDocumentBatch: async texts => texts.map(() => null),
  } };
}

/** Only absence is configuration. Directories and other I/O failures retain the broker fault path. */
export function configuredModelAbsence(config: SamsConfig): ConfiguredModelAvailability {
  try { resolveRuntimeDirectoryWithBranch(); resolveModelsRoot(); }
  catch (error) {
    if (!(error instanceof EmbeddingRootInvalidError)) throw error;
    return unavailable({ startRefusal: { reason: 'broker_cannot_start', cause: 'embedding_root_invalid' },
      setup_action: `${error.message}. Semantic search is unavailable; keyword search works. Correct or unset this environment key before restarting the service.` });
  }
  if (brokerJoinOnly() === 'invalid') return unavailable({
    startRefusal: { reason: 'broker_cannot_start', cause: 'broker_join_only_invalid' },
    setup_action: 'SAMS_BROKER_JOIN_ONLY must be unset, empty or exactly 1. Semantic search is unavailable; keyword search works. Correct this environment key and restart the service.' });
  if (!config.embedding_broker_enabled) return unavailable({
    startRefusal: { reason: 'broker_cannot_start', cause: 'in_process_embedding_unsupported' },
    setup_action: 'In-process embeddings (embedding_broker_enabled: false) are not supported in the shared OpenCode v2 service. Enable the separate broker; keyword search works meanwhile.' });
  const artifacts = expectedModelArtifacts(config.embedding_broker_execution_provider);
  if (!artifacts) return { modelWork: true };
  const missing = new Set<string>();
  try {
    for (const file of artifacts.files) {
      const expected = join(artifacts.base, file);
      // Windows can report ENOENT when an ancestor is a file. Confirm the first
      // existing ancestor is a directory before classifying this as unprovisioned.
      for (let path = expected; ;) {
        try {
          const stat = statSync(path);
          if (path === expected ? !stat.isFile() : !stat.isDirectory()) return { modelWork: true };
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          missing.add(basename(file));
          const parent = dirname(path);
          if (parent === path) return { modelWork: true };
          path = parent;
        }
      }
    }
  } catch { return { modelWork: true }; }
  if (!missing.size) return { modelWork: true };
  return unavailable({
    localUnavailable: { reason: 'broker_composition_refused', detail: 'model_artifacts_missing',
      missing_artifacts: [...missing],
      explanation: 'Semantic search is unavailable: the embedding model files are not installed in the model folder this service uses. Keyword search works; new entries stay pending until embeddings are available. sams_model_setup can install them.' },
  });
}
