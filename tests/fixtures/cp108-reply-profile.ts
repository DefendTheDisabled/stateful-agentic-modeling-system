/** The webgpu/fp16 profile the CP-stm-108 reply peer serves and its test client expects (query wait 2,024 ms). */
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';

export const REPLY_PEER_PROFILE = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:gpu',
  tokenizerArtifactManifest: 'sha256:tokenizer', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
