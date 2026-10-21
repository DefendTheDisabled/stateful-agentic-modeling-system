/** Deliberate pre-filter helper: copies the real worker's first GO bytes into
 * another actual worker entry. The exact-process gate must reject that helper.
 * Only the intended worker continues through the ordinary real CPU path.
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseWorkerArguments, runWorker } from '../../../src/embedding/broker/worker.js';
import { readLinuxIdentity, readLinuxScope, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
import { fatalLine, EXIT_WORKER_BAD_PROFILE, EXIT_WORKER_CLEAN, EXIT_WORKER_FATAL } from '../../../src/embedding/broker/constants.js';
const parsed = parseWorkerArguments(process.argv.slice(2));
if (!parsed.ok) process.exit(EXIT_WORKER_BAD_PROFILE);
const marker = join(process.env.TMPDIR!, 'cp093-helper');
const helper = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../../../src/embedding/broker/worker.ts'), ...process.argv.slice(2)],
  { env: { ...process.env }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
const identity = readLinuxIdentity(helper.pid, readLinuxScope());
if (!identity) throw new Error('pre-filter helper identity absent');
writePrivateLinuxRecord(`${marker}-spawned`, { helper: identity, intended: readLinuxIdentity(process.pid, readLinuxScope()) }, 1024);
const stdout = new Response(helper.stdout).arrayBuffer(), stderr = new Response(helper.stderr).text();
let copied = false;
const mirror = (chunk: Buffer) => {
  if (copied) return;
  copied = true;
  const beforeGoMappings = readFileSync(`/proc/${identity.pid}/maps`, 'utf8').split('\n')
    .filter(line => /libonnxruntime\.so|\.onnx(?:\s|$)/.test(line));
  writePrivateLinuxRecord(`${marker}-copied`, { helper: identity, intended: readLinuxIdentity(process.pid, readLinuxScope()), beforeGoMappings,
    releaseBase64: Buffer.from(chunk).toString('base64') }, 4096);
  helper.stdin.write(chunk); helper.stdin.flush();
};
// This observer neither consumes nor alters the actual worker's data listener.
process.stdin.on('data', mirror);
void helper.exited.then(async code => {
  const out = await stdout, err = await stderr;
  writePrivateLinuxRecord(`${marker}-result`, { helper: identity, code, stdoutBase64: Buffer.from(out).toString('base64'), stderr: err.slice(0, 2048) }, 8192);
});
try { await runWorker({ binding: parsed.binding, modelsRoot: parsed.modelsRoot }); process.exit(EXIT_WORKER_CLEAN); }
catch (error) { process.stderr.write(fatalLine('worker', error)); process.exit(EXIT_WORKER_FATAL); }
