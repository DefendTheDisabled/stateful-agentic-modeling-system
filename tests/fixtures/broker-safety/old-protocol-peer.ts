/** Real loopback fixture peer, no models. stdin EOF is the owner's stop signal. */
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FrameReader, encodeResponseFrame } from '../../../src/embedding/broker/framing.js';
import { computeProof, encodeHandshakeServerProof, PROOF_DOMAIN_SERVER, PROOF_DOMAIN_CLIENT, verifyProof } from '../../../src/embedding/broker/protocol.js';
import { health } from './peer-data.js';

const root = process.argv[2]!;
const token = new Uint8Array(Buffer.from(readFileSync(join(root, 'fixture-token'), 'utf8'), 'hex'));
const sockets = new Set<Socket>();
let texts = 0;
let handshakes = 0;
const server = createServer(socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  const reader = new FrameReader('request');
  let flight = 0;
  let nonceC = '';
  const nonceS = 'b'.repeat(32);
  socket.on('data', bytes => {
    reader.push(typeof bytes === 'string' ? Buffer.from(bytes) : bytes);
    for (let frame = reader.next(); frame !== null; frame = reader.next()) {
      flight++;
      const value = JSON.parse(frame.json);
      if (flight === 1) {
        nonceC = value.nonce_c;
        writeFileSync(join(root, 'peer-counts.json'), JSON.stringify({ handshakes, texts }));
        socket.write(encodeResponseFrame(encodeHandshakeServerProof(nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS))));
      } else if (flight === 2) {
        assert.equal(verifyProof(token, PROOF_DOMAIN_CLIENT, nonceC, nonceS, value.proof_c), true);
        handshakes++;
        // Publish the witness BEFORE the reply that lets the test read it.
        writeFileSync(join(root, 'peer-counts.json'), JSON.stringify({ handshakes, texts }));
        socket.write(encodeResponseFrame(health('old')));
      } else {
        texts++;
        writeFileSync(join(root, 'peer-counts.json'), JSON.stringify({ handshakes, texts }));
      }
    }
  });
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  console.log(JSON.stringify({ pid: process.pid, host: address.address, port: address.port }));
});
process.stdin.resume();
process.stdin.on('end', () => {
  for (const socket of sockets) socket.destroy();
  server.close(() => process.exit(0));
});
