/** Thin REAL runSupervisor composition with read-only identity registration.
 * No marker synthesis, fake liveness, fake worker host or synthetic success.
 * Invoked only by an owned client through the ordinary election/custody path. */
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { parseSupervisorArguments, runSupervisor } from '../../../src/embedding/broker/supervisor.js';
import { createCustodyElectionLock } from '../../../src/embedding/broker/election.js';
import { executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
import { readGenerations } from '../../../src/embedding/broker/failure-record.js';
import { createWindowsCustodyBackend, createWindowsChannelAdapter } from '../../../src/embedding/broker/adapter-win32.js';
const parsed = parseSupervisorArguments(process.argv.slice(2)); assert(parsed.ok); assert.equal(process.platform, 'win32');
const args = parsed.value;
// The run descriptor is outside R, so no fixture file changes a closed broker record.
const descriptor = join(dirname(args.runtimeDirectory), 'cp106-run.json');
assert(existsSync(descriptor), 'owned runtime descriptor required');
const job = JSON.parse(readFileSync(descriptor, 'utf8'));
assert.equal(JSON.parse(readFileSync(join(job.root, 'owner.json'), 'utf8')).owner, job.owner);
for (const path of [job.runRoot, args.runtimeDirectory]) {
  const r = relative(job.root, path); assert(!r.startsWith('..') && !isAbsolute(r));
}
const log = (event: unknown) => appendFileSync(join(job.runRoot, 'registered.jsonl'), JSON.stringify(event) + '\n');
const backend = createWindowsCustodyBackend();
const self = await backend.readProcessIdentity(process.pid); assert(self.ok);
const generation = readGenerations(args.runtimeDirectory); assert.equal(generation.status, 'ok');
assert(generation.status === 'ok');
log({ kind: 'supervisor', identity: backend.serializeIdentity(self.value), executable: process.execPath, runtimeDirectory: args.runtimeDirectory,
  argv: process.argv.slice(1), endpoint: args.endpoint, generationsOpened: generation.record.generationsOpened });
const adopted = backend.adoptWorkerGeneration.bind(backend);
backend.adoptWorkerGeneration = async params => {
  const result = await adopted(params);
  if (result.ok) {
    const identity = backend.serializeIdentity(result.value.worker);
    log({ kind: 'worker', identity, runtimeDirectory: args.runtimeDirectory, supervisor: backend.serializeIdentity(self.value) });
    writeFileSync(join(job.runRoot, 'current-worker.json'), JSON.stringify({ identity,
      supervisor: backend.serializeIdentity(self.value), generationsOpened: generation.record.generationsOpened,
      endpoint: args.endpoint, runtimeDirectory: args.runtimeDirectory }));
  }
  return result;
};
let code = 1;
try {
  code = await runSupervisor(args, { custody: backend, channel: createWindowsChannelAdapter(),
    interpreterProof: executingInterpreterProof(import.meta.path, args.buildIdentity),
    electionLock: createCustodyElectionLock(backend),
    ...(job.custodyDeadlineMs === undefined ? {} : { custodyDeadlineMs: job.custodyDeadlineMs }) });
} finally { log({ kind: 'supervisor_exit', pid: process.pid, code }); }
process.exit(code);
