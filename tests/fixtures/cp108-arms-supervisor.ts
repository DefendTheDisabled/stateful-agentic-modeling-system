/** CP-stm-108 §8.11 native arms: the REAL runSupervisor with read-only worker-identity registration and the
 * arm's custody deadline. Modelled on tests/fixtures/cp106-runtime/supervisor-entry.ts. No fake host, liveness
 * or success. The descriptor lives in the owned runtime root, two levels above R (R = <root>/spaces/<space8>). */
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseSupervisorArguments, runSupervisor } from '../../src/embedding/broker/supervisor.js';
import { createCustodyElectionLock } from '../../src/embedding/broker/election.js';
import { executingInterpreterProof } from '../../src/embedding/broker/launch.js';
import { readGenerations } from '../../src/embedding/broker/failure-record.js';
import { createWindowsChannelAdapter, createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';

const parsed = parseSupervisorArguments(process.argv.slice(2)); assert(parsed.ok); assert.equal(process.platform, 'win32');
const args = parsed.value;
const descriptorPath = join(dirname(dirname(args.runtimeDirectory)), 'cp108-arms.json');
assert(existsSync(descriptorPath), 'owned arms descriptor required');
const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8')) as { owner: string; runRoot: string; custodyDeadlineMs?: number };
const log = (event: unknown) => appendFileSync(join(descriptor.runRoot, 'registered.jsonl'), JSON.stringify({ at: Date.now(), ...event as object }) + '\n');
const backend = createWindowsCustodyBackend();
const self = await backend.readProcessIdentity(process.pid); assert(self.ok);
log({ kind: 'supervisor', identity: backend.serializeIdentity(self.value), runtimeDirectory: args.runtimeDirectory });
const adopted = backend.adoptWorkerGeneration.bind(backend);
backend.adoptWorkerGeneration = async params => {
  const result = await adopted(params);
  if (result.ok) {
    const generation = readGenerations(args.runtimeDirectory);
    const identity = backend.serializeIdentity(result.value.worker);
    const record = { identity, supervisor: backend.serializeIdentity(self.value),
      generationsOpened: generation.status === 'ok' ? generation.record.generationsOpened : null };
    log({ kind: 'worker', ...record });
    writeFileSync(join(descriptor.runRoot, 'current-worker.json'), JSON.stringify(record));
  }
  return result;
};
let code = 1;
try {
  // custodyDeadlineMs is a RunSupervisorOptions field (third argument), not a platform field.
  code = await runSupervisor(args, { custody: backend, channel: createWindowsChannelAdapter(),
    interpreterProof: executingInterpreterProof(import.meta.path, args.buildIdentity),
    electionLock: createCustodyElectionLock(backend) },
    descriptor.custodyDeadlineMs === undefined ? {} : { custodyDeadlineMs: descriptor.custodyDeadlineMs });
} finally { log({ kind: 'supervisor_exit', pid: process.pid, code }); }
process.exit(code);
