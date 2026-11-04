/** Existing test-supervisor API, with one tests-only metadata key. No src mutation. */
import { createBoundedSignalForwarder, runSupervisor } from '../isolation/supervisor.js';
import { createOwnedRunRoot, publishRunMarker, removeOwnedRun } from '../isolation/supervision.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
process.exitCode = await runSupervisor(process.argv.slice(2), {
  createRun: callback => createOwnedRunRoot(callback), publishMarker: publishRunMarker,
  spawnChild(command, environment) {
    // The child isolation preload correctly strips arbitrary env metadata. Put
    // the tests-only selector in an owned preload before loading any product.
    mkdirSync(environment.TMPDIR!, { recursive: true });
    const preload = join(environment.TMPDIR!, 'cp121-source-loader.ts');
    writeFileSync(preload, `globalThis[Symbol.for('cp121-test-space-mutant')] = ${JSON.stringify(process.env.CP121_TEST_SPACE_MUTANT ?? 'control')};\nawait import(${JSON.stringify(join(import.meta.dir, 'cp121-space-preload.ts'))});\n`);
    const child = Bun.spawn([...command.slice(0, 3), '--preload', preload, ...command.slice(3)], { cwd: new URL('../..', import.meta.url).pathname,
      env: environment,
      stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', detached: false });
    return { pid: child.pid, exited: child.exited, get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
      kill: signal => child.kill(signal), dispose: async () => { await child[Symbol.asyncDispose](); } };
  },
  cleanupMarked: run => removeOwnedRun({ kind: 'marked', run }), cleanupMarkerless: run => removeOwnedRun({ kind: 'markerless', run }),
  writeStderr: line => { process.stderr.write(line); }, createSignalForwarder: () => createBoundedSignalForwarder(),
});
