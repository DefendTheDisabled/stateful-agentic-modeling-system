/** Diagnostic-only equivalent composition. Never counted as product-entry acceptance. */
import { parseSupervisorArguments, runSupervisor } from '../../../src/embedding/broker/supervisor.js';
import { createCustodyElectionLock } from '../../../src/embedding/broker/election.js';
import { executingInterpreterProof } from '../../../src/embedding/broker/launch.js';
try {
  const parsed = parseSupervisorArguments(process.argv.slice(2));
  if (!parsed.ok) throw new Error(`diagnostic argument parse: ${parsed.reason}`);
  const launch = await import('../../../src/embedding/broker/ffi-linux-launch.js');
  if (!launch.consumeLinuxSupervisorLaunchInput()) throw new Error('diagnostic commit input refused');
  const linux = await import('../../../src/embedding/broker/adapter-linux.js');
  const custody = new linux.LinuxCustody(parsed.value.runtimeDirectory);
  console.error('CP093 diagnostic: input and custody qualified');
  const code = await runSupervisor(parsed.value, {
    custody, channel: new linux.LinuxChannel(custody, {}, '/tmp', parsed.value.endpoint),
    interpreterProof: executingInterpreterProof(import.meta.path, parsed.value.buildIdentity),
    electionLock: createCustodyElectionLock(custody),
  });
  console.error('CP093 diagnostic supervisor result', code);
  process.exit(code);
} catch (error) { console.error('CP093 diagnostic error', error); process.exit(99); }
