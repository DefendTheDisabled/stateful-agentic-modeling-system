/** Release M1 (item B gate 3): a failed Linux broker connect is classified by the kernel witness, not by the runtime's
 * code. Bun 1.3.14 reported a full Unix backlog as ENOENT and Bun 1.4.4 reports it as ECONNREFUSED, the same code as a
 * dead listener. Composed as productionConnect composes them; the real-socket case is embedding-broker-linux-races. */
import { expect, test } from 'bun:test';
import { LINUX_WITNESSED_CONNECT_CODES, linuxConnectNeedsWitness, witnessLinuxConnectFailure } from '../../src/embedding/broker/production.js';

type Witness = 'unreachable' | 'observed' | 'unavailable';
async function settle(code: string, witness: Witness) {
  const error = Object.assign(new Error(`connect ${code}`), { code });
  const asked: string[] = [];
  const load = async () => {
    if (witness === 'unavailable') throw new Error('witness failed to compile');
    return { linuxConnectIsUnreachable: (endpoint: string) => { asked.push(endpoint); return witness === 'unreachable'; } };
  };
  const settled = linuxConnectNeedsWitness(error) ? await witnessLinuxConnectFailure(error, '/run/sams/broker.sock', load) : error;
  return { code: (settled as NodeJS.ErrnoException).code, original: settled === error, asked };
}

test('a full backlog is non-observation (EAGAIN) under both runtime codes: Bun 1.4.4 ECONNREFUSED and Bun 1.3.14 ENOENT', async () => {
  for (const code of ['ECONNREFUSED', 'ENOENT']) {
    expect(await settle(code, 'observed')).toEqual({ code: 'EAGAIN', original: false, asked: ['/run/sams/broker.sock'] });
  }
});

test('a dead listener and an absent socket stay repair-eligible with the runtime error itself', async () => {
  expect(await settle('ECONNREFUSED', 'unreachable')).toEqual({ code: 'ECONNREFUSED', original: true, asked: ['/run/sams/broker.sock'] });
  expect(await settle('ENOENT', 'unreachable')).toEqual({ code: 'ENOENT', original: true, asked: ['/run/sams/broker.sock'] });
});

test('an unavailable witness is a capability detail (ENOSYS), never the runtime code', async () => {
  for (const code of ['ECONNREFUSED', 'ENOENT']) expect(await settle(code, 'unavailable')).toMatchObject({ code: 'ENOSYS', original: false });
});

test('codes that already say what happened pass through without the witness', async () => {
  for (const code of ['EAGAIN', 'EACCES', 'ETIMEDOUT', 'ENOTSOCK']) {
    expect(await settle(code, 'unreachable')).toEqual({ code, original: true, asked: [] });
  }
  expect(linuxConnectNeedsWitness(null)).toBe(false);
  expect(linuxConnectNeedsWitness(new Error('no code'))).toBe(false);
  expect([...LINUX_WITNESSED_CONNECT_CODES].sort()).toEqual(['ECONNREFUSED', 'ENOENT']);
});
