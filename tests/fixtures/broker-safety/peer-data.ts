import { buildComparedCore } from '../../../src/embedding/broker/execution-profile.js';
import { PROTOCOL_VERSION } from '../../../src/embedding/broker/protocol.js';

export const PROFILE = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'q8', executionProvider: 'cpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64',
});
export type PeerMode = 'old' | 'new' | 'future-body' | 'bad-proof' | 'unproven-version' | 'ready' | 'starting' | 'profile';
export function health(mode: PeerMode): string {
  if (mode === 'future-body') return JSON.stringify({ protocolVersion: '2.0', unknownFutureBody: true });
  return JSON.stringify({ protocolVersion: mode === 'old' ? '0.9' : mode === 'new' ? '2.0' : PROTOCOL_VERSION,
    buildIdentity: 'model-free-fixture', workerGeneration: 'a'.repeat(32), state: mode === 'starting' ? 'starting' : 'ready',
    executionProfile: mode === 'starting' ? null : mode === 'profile' ? { ...PROFILE, queryPrefix: 'different' } : PROFILE,
    runtimeFacts: mode === 'starting' ? null : { fixture: true }, singletonScope: 'local' });
}
