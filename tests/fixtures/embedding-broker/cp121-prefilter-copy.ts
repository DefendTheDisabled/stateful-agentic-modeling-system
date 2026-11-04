/** Spawned before the intended worker installs its freeze filter. It receives
 * the victim's exact ACK and packet; no fake kernel identity is installed. */
import { writeSync } from 'node:fs';
import { acceptLinuxServerRelease, decodeLinuxServerCommit, type LinuxGuardAck } from '../../../src/embedding/broker/linux-bootstrap.js';
import { LinuxProcessReference, readLinuxScope } from '../../../src/embedding/broker/linux-ownership.js';
let text = ''; for await (const part of Bun.stdin.stream()) text += Buffer.from(part).toString('utf8');
const data: { ack: LinuxGuardAck; packet: string } = JSON.parse(text);
const capture = LinuxProcessReference.capture(readLinuxScope(), data.ack.parent);
if (capture.status !== 'live') throw new Error('fixture_parent_dead');
try {
  const packet = decodeLinuxServerCommit(Buffer.from(data.packet, 'base64'));
  const accepted = !!packet && acceptLinuxServerRelease(packet.release, { ok: true, ack: data.ack, parent: capture.reference });
  writeSync(1, JSON.stringify({ accepted, pid: process.pid }) + '\n');
} finally { capture.reference.close(); }
