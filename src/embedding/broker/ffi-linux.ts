/** CP-stm-093 B development binding. Import ONLY through a literal Linux dispatch.
 * This closed symbol table is also the worker native allowlist. Every error is
 * captured inside its C operation, never by a later JS errno read. No generic
 * syscall/prctl/dlopen/fork surface is callable by a worker.
 */
import { cc } from 'bun:ffi';
import source from './linux-native.c' with { type: 'file' };

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('linux_native_abi_unqualified');
}

const createNative = () => cc({
  source,
  flags: ['-nostdlib'],
  symbols: {
    sams_fd_cloexec: { args: ['int'], returns: 'int' },
    sams_fd_flags: { args: ['int'], returns: 'int' },
    sams_fd_close: { args: ['int'], returns: 'int' },
    sams_lock_try: { args: ['int'], returns: 'int' },
    sams_lock_release: { args: ['int'], returns: 'int' },
    sams_filesystem_type: { args: ['int'], returns: 'i64' },
    sams_pidfd_open: { args: ['int'], returns: 'int' },
    sams_pidfd_exited: { args: ['int'], returns: 'int' },
    sams_pidfd_kill: { args: ['int'], returns: 'int' },
    sams_parent_pid: { args: [], returns: 'int' },
    sams_parent_death_signal: { args: [], returns: 'int' },
    sams_arm_parent_death: { args: ['int'], returns: 'int' },
    sams_core_hard_available: { args: [], returns: 'int' },
    sams_core_is_one: { args: [], returns: 'int' },
    sams_establish_core_one: { args: [], returns: 'int' },
    sams_no_new_privileges: { args: [], returns: 'int' },
    sams_set_no_new_privileges: { args: [], returns: 'int' },
    sams_seccomp_capability: { args: [], returns: 'int' },
    sams_install_worker_filter: { args: [], returns: 'int' },
    sams_install_worker_freeze_filter: { args: [], returns: 'int' },
  },
});
// Keep module evaluation successful after a transient compiler/resource failure.
// Assignment occurs only after cc returns: a later operation retries the same
// closed source/table, never a caller-supplied compiler or symbol declaration.
let native: ReturnType<typeof createNative> | null = null;
const symbols = () => (native ??= createNative()).symbols;

// No raw FFI library/pointer escapes. These functions accept only an owned FD or
// the one expected creating-parent PID; there is no caller-selected syscall.
export const linuxNative = Object.freeze({
  closeOnExec: (fd: number): number => symbols().sams_fd_cloexec(fd),
  descriptorFlags: (fd: number): number => symbols().sams_fd_flags(fd),
  close: (fd: number): number => symbols().sams_fd_close(fd),
  tryLock: (fd: number): number => symbols().sams_lock_try(fd),
  unlock: (fd: number): number => symbols().sams_lock_release(fd),
  filesystemType: (fd: number): bigint => BigInt(symbols().sams_filesystem_type(fd)),
  openPid: (pid: number): number => symbols().sams_pidfd_open(pid),
  exited: (fd: number): number => symbols().sams_pidfd_exited(fd),
  kill: (fd: number): number => symbols().sams_pidfd_kill(fd),
  parentPid: (): number => symbols().sams_parent_pid(),
  parentDeathSignal: (): number => symbols().sams_parent_death_signal(),
  armParentDeath: (expectedParent: number): number => symbols().sams_arm_parent_death(expectedParent),
  coreHardAvailable: (): number => symbols().sams_core_hard_available(),
  coreIsOne: (): number => symbols().sams_core_is_one(),
  establishCoreOne: (): number => symbols().sams_establish_core_one(),
  noNewPrivileges: (): number => symbols().sams_no_new_privileges(),
  setNoNewPrivileges: (): number => symbols().sams_set_no_new_privileges(),
  seccompCapability: (): number => symbols().sams_seccomp_capability(),
  installWorkerFilter: (): number => symbols().sams_install_worker_filter(),
  installWorkerFreezeFilter: (): number => symbols().sams_install_worker_freeze_filter(),
});

export type LinuxNative = typeof linuxNative;
