/** Private, model-free broker process: real Supervisor/pipe/proofs/queue; fake vectors.
 * The shortened fixture retirement is NOT qualification of production idle windows. */
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { makeRuntimeFolder } from '../../fixtures/broker-runtime-folder.js';
import { assertPathInsideIsolationRoot } from '../../isolation/harness.js';
import { profile } from './s04d-profile.js';
import { createWindowsChannelAdapter } from '../../../src/embedding/broker/adapter-win32.js';
import { freshEndpointName } from '../../../src/embedding/broker/election.js';
import { writeEndpoint, writeToken } from '../../../src/embedding/broker/failure-record.js';
import { generateToken } from '../../../src/embedding/broker/protocol.js';
import { Supervisor, type WorkerHost } from '../../../src/embedding/broker/supervisor.js';

const [root, parent, idle = '3000', mode = 'ready'] = process.argv.slice(2);
// The S04d test passes a fresh directory inside its own supervised isolation root.
if (!root || !/^cp107-s04d-/u.test(basename(resolve(root, '..')))) throw new Error('Private S04d root required');
assertPathInsideIsolationRoot(resolve(root));
makeRuntimeFolder(root); // SAMS-01: the broker uses only a runtime folder SAMS made private.
const endpoint = freshEndpointName(root);
writeToken(root, generateToken()); writeEndpoint(root, endpoint);
const vector = new Float32Array(768); vector[0] = 1;
let starting = mode === 'starting-once';
const worker: WorkerHost = { state: () => { if(starting){starting=false;writeFileSync(join(root,'starting-observed.json'),'true');return 'starting';}return 'ready'; }, generation: () => 'a'.repeat(32), executionProfile: () => profile,
  runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }), executionProvider: () => 'cpu',
  blockGpuProfile() {}, ensureStarted: async () => {}, onUnexpectedDeath() {},
  dispatch: async ({ texts }) => ({ status: 'ok', generation: 'a'.repeat(32), vectors: texts.map(() => vector) }),
  terminate: async () => ({ terminated: true, deathVerified: true }) };
const supervisor = new Supervisor({ runtimeDirectory: root, endpoint, buildIdentity: 's04d-model-free', singletonScope: null },
  { channel: createWindowsChannelAdapter(), worker, nowMs: Date.now });
const started = await supervisor.start();
if (!started.ok) throw new Error('Fixture supervisor could not bind: ' + started.detail);
writeFileSync(join(root, 'ready.json'), JSON.stringify({ pid: process.pid, endpoint }));
let parentGoneAt: number | undefined;
while (!existsSync(join(root, 'stop.flag'))) {
  if (parent) { try { process.kill(Number(parent), 0); } catch { parentGoneAt ??= Date.now(); } }
  if (parentGoneAt && Date.now() - parentGoneAt >= Number(idle)) break;
  await Bun.sleep(20);
}
await supervisor.stop();
writeFileSync(join(root, 'retired.json'), JSON.stringify({ pid: process.pid, parentGoneAt, retiredAt: Date.now() }));
