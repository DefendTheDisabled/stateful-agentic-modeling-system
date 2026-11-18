/** CP-stm-121: shim-only fixed native table. No other product importer is allowed.
 * Windows must never evaluate this module. No library/pointer escapes. */
import { cc, ptr } from 'bun:ffi';
import source from './linux-native.c' with { type: 'file' };

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('linux_native_abi_unqualified');
const createNative = () => cc({
  source, flags: ['-nostdlib'], symbols: {
    sams_install_server_filter: { args: [], returns: 'int' },
    sams_exec_block: { args: ['ptr', 'u32'], returns: 'int' },
  },
});
let native: ReturnType<typeof createNative> | null = null;
export const linuxExec = Object.freeze({
  installServerFilter: (): number => (native ??= createNative()).symbols.sams_install_server_filter(),
  exec: (block: Uint8Array): number => (native ??= createNative()).symbols.sams_exec_block(ptr(block), block.byteLength),
});
