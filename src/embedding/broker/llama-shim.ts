/** CP-stm-121: model-free until an exact identity-bound EOF commit. This is the
 * ONLY product importer of the exec-capable native table. No spawn, model or DB. */
import { writeSync } from 'node:fs';
import { linuxExec } from './ffi-linux-exec.js';
import { acceptLinuxServerRelease, consumeLinuxServerCommit, prepareLinuxServer } from './linux-bootstrap.js';

export async function runLlamaShim(args: readonly string[]): Promise<number> {
  if (args.length !== 6 || args[0] !== '--worker-pid' || args[2] !== '--worker-start' || args[4] !== '--worker-generation'
    || !/^[1-9]\d*$/.test(args[1]!) || !/^[1-9]\d{0,19}$/.test(args[3]!) || !/^[0-9a-f]{32}$/.test(args[5]!)) return 81;
  const prepared = prepareLinuxServer({ pid: Number(args[1]), startTicks: args[3]! }, () => linuxExec.installServerFilter());
  if (!prepared.ok) return 81;
  try {
    // First stdout line only. Everything after it belongs to the native server.
    writeSync(1, JSON.stringify(prepared.ack) + '\n');
    const packet = await consumeLinuxServerCommit(Bun.stdin.stream());
    if (!packet || packet.release.workerGeneration !== args[5] || !acceptLinuxServerRelease(packet.release, prepared)) return 82;
    // stdin stays open at EOF, not re-used as a model/protocol channel.
    if (linuxExec.exec(packet.execBlock) === -4096) writeSync(2, 'sams.llama.shim: artifact\n');
    return 83; // negative errno is deliberately not forwarded outside the shim
  } finally { prepared.parent.close(); }
}
if (import.meta.main) {
  void runLlamaShim(process.argv.slice(2)).then(code => process.exit(code), () => process.exit(84));
}
