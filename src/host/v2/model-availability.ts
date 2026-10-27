import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expectedModelArtifacts } from '../../embedding/broker/production.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../constants.js';
import type { EmbeddingProvider } from '../../types.js';
import type { SamsConfig } from '../../plugin/config.js';

/** Only absence is configuration. Directories and other I/O failures retain the broker fault path. */
export function configuredModelAbsence(config: SamsConfig): EmbeddingProvider | undefined {
  if (!config.embedding_broker_enabled) return;
  const artifacts = expectedModelArtifacts(config.embedding_broker_execution_provider);
  if (!artifacts) return;
  const missing = new Set<string>();
  try {
    for (const file of artifacts.files) {
      const expected = join(artifacts.base, file);
      // Windows can report ENOENT when an ancestor is a file. Confirm the first
      // existing ancestor is a directory before classifying this as unprovisioned.
      for (let path = expected; ;) {
        try {
          const stat = statSync(path);
          if (path === expected ? !stat.isFile() : !stat.isDirectory()) return;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          missing.add(basename(file));
          const parent = dirname(path);
          if (parent === path) return;
          path = parent;
        }
      }
    }
  } catch { return; }
  if (!missing.size) return;
  return {
    modelId: EMBEDDING_MODEL_ID, dimensions: EMBEDDING_DIMENSIONS,
    localUnavailable: { reason: 'broker_composition_refused', detail: 'model_artifacts_missing',
      missing_artifacts: [...missing],
      explanation: 'Semantic search is unavailable: the embedding model files are not installed in this OpenCode home. Keyword search works; new entries stay pending until embeddings are available.' },
    embedDocument: async () => null, embedQuery: async () => null,
    embedDocumentBatch: async texts => texts.map(() => null),
  };
}
