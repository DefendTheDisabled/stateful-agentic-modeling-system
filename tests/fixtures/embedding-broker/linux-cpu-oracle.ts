/** CP-stm-093 B: independent same-Linux, same-composition in-process oracle. */
import { NomicEmbeddingProvider } from '../../../src/write/embedding-core.js';
import { locatePublicTestModelCache } from '../public-model-cache.js';

const modelsRoot = locatePublicTestModelCache();
if (!modelsRoot) throw new Error('explicit public model input required');
const provider = new NomicEmbeddingProvider('cpu', { modelsRoot });
const bytes = (vector: Float32Array | null): string => {
  if (!vector) throw new Error('oracle returned null');
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
};
const documents = ['Wheelchair access requires a usable entrance.', 'A database transaction preserves committed state.'];
const scalar = [];
for (const text of documents) scalar.push(bytes(await provider.embedDocument(text)));
const query = bytes(await provider.embedQuery('accessible entrance for a wheelchair'));
const batch = (await provider.embedDocumentBatch(documents)).map(bytes);
const singleton = (await provider.embedDocumentBatch([documents[0]!])).map(bytes);
console.log(JSON.stringify({ schema: 'cp093.cpu-oracle/1', activeDevice: provider.activeDevice,
  scalar, query, batch, singleton }));
