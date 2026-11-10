import { buildComparedCore, RUNTIME_DEFAULT_SESSION_OPTIONS } from '../../../src/embedding/broker/execution-profile.js';
export const profile = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean',
  normalize: true, dimensions: 768, dtype: 'q8', executionProvider: 'cpu', transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64', sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS });
