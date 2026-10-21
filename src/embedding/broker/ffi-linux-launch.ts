/** Host-only fixed launch-pipe binding. Never import from the model worker. */
import { cc } from 'bun:ffi';
import { writeSync } from 'node:fs';
import source from './linux-native.c' with { type: 'file' };
import { linuxNative } from './ffi-linux.js';

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('linux_native_abi_unqualified');
const native = cc({ source, flags: ['-nostdlib'], symbols: {
  sams_launch_pipe: { args: [], returns: 'i64' },
  sams_consume_launch_input: { args: [], returns: 'int' },
} });

/** Blocking is intentional ONLY in the dedicated, model-free supervisor before C.
 * Successful return includes actual input-FD closure, before any worker spawn.
 */
export function consumeLinuxSupervisorLaunchInput(): boolean {
  return native.symbols.sams_consume_launch_input() === 1;
}

/** Both descriptors are CLOEXEC from creation, with native readback. Bun's
 * documented numeric stdin duplicates only reader -> child FD0. The parent
 * closes its reader immediately after spawn and retains the exact writer until C/EOF.
 */
export function createLinuxLaunchPipe() {
  const packed = BigInt(native.symbols.sams_launch_pipe());
  if (packed < 0n) throw new Error('linux_launch_pipe_unavailable');
  const reader = Number(packed & 0xffffffffn), writer = Number(packed >> 32n);
  let readOpen = true, writeOpen = true;
  return {
    reader,
    closeReader() { if (readOpen) { readOpen = false; linuxNative.close(reader); } },
    closeWriter() { if (writeOpen) { writeOpen = false; linuxNative.close(writer); } },
    commit() {
      if (!writeOpen) throw new Error('linux_launch_pipe_closed');
      // A one-byte write into this empty, private pipe is atomic. The exact
      // successful syscall return is the transfer, not later handle cleanup.
      if (writeSync(writer, Buffer.from('C')) !== 1) throw new Error('linux_launch_commit_failed');
    },
  };
}
