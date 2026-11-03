/** CP-stm-093 A2 library callers prequalify outside counted worker/election routines. */
import { qualifyBrokerInterpreter, type InterpreterProof, type InterpreterProbeSpawner } from '../../src/embedding/broker/launch.js';

export const spawnTestInterpreterProbe: InterpreterProbeSpawner = request => {
  const child = Bun.spawn([...request.commandLine], {
    cwd: request.cwd, env: { ...request.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => { child.kill(); } };
};

export async function testInterpreterProof(buildIdentity = 'cp093-library-test'): Promise<InterpreterProof> {
  let result = await qualifyBrokerInterpreter({ buildIdentity, spawn: spawnTestInterpreterProbe });
  if (!result.ok && result.detail.retryable) {
    // A fixture load must not promote a transient, uncounted preflight into a file-level flake.
    await Bun.sleep(25); // Give the captured killed probe one turn to finish retirement.
    result = await qualifyBrokerInterpreter({ buildIdentity, spawn: spawnTestInterpreterProbe });
  }
  if (!result.ok) throw new Error(`test interpreter preflight: ${result.detail.cause}`);
  return result.proof;
}
