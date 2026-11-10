/**
 * CP-stm-108 (ISC 16072) test peer, in its OWN process so it keeps answering while the client's event loop is held.
 * Speaks the broker handshake and health exactly as cp108-query-patience's in-memory peer does, then answers each
 * request at once (`reply`) or only the first one (`first-only`). Prints `LISTENING` once the endpoint accepts connections.
 * argv: <endpoint> <token as hex> <reply|first-only>
 */
import { createServer } from 'node:net';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { PROOF_DOMAIN_SERVER, PROTOCOL_VERSION, computeProof, encodeHandshakeServerProof, encodeHealthObject,
  encodeSuccessHeader, encodeVectorPayload, generateNonce } from '../../src/embedding/broker/protocol.js';
import { REPLY_PEER_PROFILE } from './cp108-reply-profile.js';

const [endpoint, tokenHex, mode] = process.argv.slice(2) as [string, string, 'reply' | 'first-only'];
const token = new Uint8Array(Buffer.from(tokenHex, 'hex'));
let answered = 0;
const vector = () => { const v = new Float32Array(768); v[0] = 1; return v; };
const server = createServer(socket => {
  const reader = new FrameReader('request'); let nonceC = '', admitted = false;
  socket.on('error', () => {});
  socket.on('data', (bytes: Buffer) => {
    reader.push(new Uint8Array(bytes));
    for (;;) {
      const frame = reader.next(); if (!frame) return;
      const message = JSON.parse(frame.json);
      if (!nonceC) {
        nonceC = message.nonce_c; const nonceS = generateNonce();
        socket.write(encodeResponseFrame(encodeHandshakeServerProof(nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS))));
      } else if (!admitted) {
        admitted = true;
        socket.write(encodeResponseFrame(encodeHealthObject({ protocolVersion: PROTOCOL_VERSION, buildIdentity: 'cp108-reply-peer',
          singletonScope: null, workerGeneration: 'a'.repeat(32), state: 'ready', executionProfile: REPLY_PEER_PROFILE,
          runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } } })));
      } else if (mode === 'reply' || answered++ === 0) {
        socket.write(encodeResponseFrame(encodeSuccessHeader(message.requestId, 'a'.repeat(32), 1), encodeVectorPayload([vector()])));
      }
    }
  });
});
server.listen(endpoint, () => { process.stdout.write('LISTENING\n'); });
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
