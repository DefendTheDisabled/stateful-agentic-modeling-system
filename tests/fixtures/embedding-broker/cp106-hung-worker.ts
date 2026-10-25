/** Opt-in process fixture: real broker framing, synthetic READY, no model imports.
 * It floods stderr without a newline then withholds dispatch responses. */
import { buildComparedCore, canonicalComparedCore } from '../../../src/embedding/broker/execution-profile.js';
import { FrameReader, encodeResponseFrame } from '../../../src/embedding/broker/framing.js';
import { parseWorkerRelease } from '../../../src/embedding/broker/protocol.js';
import { DOCUMENT_PREFIX, QUERY_PREFIX } from '../../../src/embedding/text-preparation.js';
const args = process.argv.slice(2), binding = args[args.indexOf('--profile') + 1];
const cpu = binding === 'cpu/q8';
const profile = buildComparedCore({ model: 'cp106-synthetic', modelArtifactManifest: 'synthetic-model',
  tokenizerArtifactManifest: 'synthetic-tokenizer', queryPrefix: QUERY_PREFIX, documentPrefix: DOCUMENT_PREFIX,
  pooling: 'mean', normalize: true, dimensions: 768, dtype: cpu ? 'q8' : 'fp16', executionProvider: cpu ? 'cpu' : 'webgpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
const reader = new FrameReader('request'); let released = false;
for await (const chunk of Bun.stdin.stream()) {
  reader.push(chunk);
  for (;;) {
    const frame = reader.next(); if (!frame) break;
    if (!released) {
      const release = parseWorkerRelease(frame.json); if (!release.ok) process.exit(71);
      released = true;
      process.stderr.write('SENTINEL C:\\Users\\private user DXGI_ERROR_DEVICE_HUNG ' + 'x'.repeat(2_000_000));
      await Bun.write(Bun.stdout, encodeResponseFrame(JSON.stringify({ status: 'ready', executionProfile: profile,
        canonicalProfile: canonicalComparedCore(profile), runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved', package: 'onnxruntime-node',
          packageVersion: '1.24.3', artifactRelativePath: 'synthetic', os: 'windows', arch: 'x64', abi: 127 }, hostLogicalProcessors: 1 } })));
    }
    // Later requests are deliberately unanswered; stdin remains live.
  }
}
