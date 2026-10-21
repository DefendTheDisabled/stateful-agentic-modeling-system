/** Native-core test roles, NOT the product broker or a model acceptance harness. */
import { cc, dlopen, ptr } from 'bun:ffi';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { LinuxCustody } from '../../../src/embedding/broker/adapter-linux.js';
import { linuxNative as n } from '../../../src/embedding/broker/ffi-linux.js';
import {
  acquireLinuxLock, LINUX_GUARD_POLICY, LINUX_OWNERSHIP_SCHEMA,
  readLinuxIdentity, readLinuxScope, writePrivateLinuxRecord, readPrivateLinuxRecord,
} from '../../../src/embedding/broker/linux-ownership.js';
import {
  acceptLinuxWorkerRelease, consumeLinuxLaunchCommit, LINUX_RELEASE_SCHEMA, prepareLinuxWorker, verifyLinuxWorkerGuard,
  type LinuxGuardAck, type LinuxWorkerRelease,
} from '../../../src/embedding/broker/linux-bootstrap.js';
import nativeSource from '../../../src/embedding/broker/linux-native.c' with { type: 'file' };

const mode = process.argv[2];
const emit = (value: unknown) => console.log(JSON.stringify(value));
const forever = () => { setInterval(() => {}, 1000); };

if (mode === 'launch-child') {
  const directory = process.argv[3], delay = Number(process.argv[4] ?? '0');
  if (delay) await Bun.sleep(delay);
  if (!await consumeLinuxLaunchCommit(process.stdin)) process.exit(0);
  writePrivateLinuxRecord(join(directory, 'commit-observed'), { pid: process.pid, model: false }, 1024);
  forever();
} else if (mode === 'launch-founder') {
  const directory = process.argv[3], pause = process.argv[4], delay = process.argv[5] ?? '0';
  const custody = new LinuxCustody(directory), lease = custody.acquireLease();
  if (lease.status !== 'held') throw new Error('founder_lease_missing');
  try {
    const child = await custody.spawnSupervisor({ executablePath: process.execPath,
      arguments: ['--no-env-file', import.meta.path, 'launch-child', directory, delay],
      workingDirectory: directory, environment: { ...process.env } as Record<string, string> },
      { endpoint: '/tmp/owned-test-socket', supervisorGeneration: 1 }, async (boundary, identity) => {
        writePrivateLinuxRecord(join(directory, `boundary-${boundary}`), { identity }, 1024);
        if (pause === boundary) { forever(); await new Promise(() => {}); }
      });
    child.dispose();
  } finally { lease.release(); }
} else if (mode === 'custody-worker-parent') {
  if (!await consumeLinuxLaunchCommit(process.stdin)) process.exit(0);
  const custody = new LinuxCustody(process.argv[3]);
  const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path, 'guarded'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const first = await child.stdout.getReader().read();
  if (!first.value) throw new Error('missing_child_ack');
  const ack = JSON.parse(Buffer.from(first.value).toString().trim());
  const adopted = custody.admitWorker(child.pid, 'c'.repeat(32), ack);
  if (!adopted) throw new Error('adoption_refused');
  const secondLive = custody.admitWorker(child.pid, 'd'.repeat(32), ack);
  const before = custody.retire();
  const killed = await adopted.terminate();
  const after = custody.retire();
  const late = custody.markServing(adopted.identity);
  adopted.dispose();
  writePrivateLinuxRecord(join(process.argv[3], 'worker-parent-result'), { adopted: true, release: adopted.release,
    secondLive: secondLive !== null, before, killed, after, late,
    certificate: JSON.parse(readPrivateLinuxRecord(join(process.argv[3], 'linux-ownership'), 4096)!) }, 4096);
  await child.exited;
  forever(); // proves the retired/no-worker certificate need not await our exit
} else if (mode === 'lock' || mode === 'lock-leak') {
  const result = acquireLinuxLock(process.argv[3]);
  if (result.status === 'held') {
    // A real libc exec is the discriminating inheritance instrument. Bun may
    // itself close unrelated FDs, which would hide a missing CLOEXEC bit.
    const libc = dlopen('libc.so.6', {
      fcntl: { args: ['int', 'int', 'int'], returns: 'int' },
      posix_spawn: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'int' },
    });
    if (mode === 'lock-leak') {
      for (const entry of readdirSync('/proc/self/fd')) {
        try {
          if (readlinkSync(`/proc/self/fd/${entry}`).endsWith('/election.lock')) {
            if (libc.symbols.fcntl(Number(entry), 2, 0) !== 0) throw new Error('leak_seed_failed');
          }
        } catch (error) { if ((error as Error).message === 'leak_seed_failed') throw error; }
      }
    }
    const binary = Buffer.from('/usr/bin/sleep\0'), duration = Buffer.from('10\0');
    const argv = new BigUint64Array([BigInt(ptr(binary)), BigInt(ptr(duration)), 0n]), env = new BigUint64Array([0n]);
    const processId = new Int32Array(1);
    if (libc.symbols.posix_spawn(ptr(processId), ptr(binary), null, null, ptr(argv), ptr(env)) !== 0) throw new Error('tool_exec_failed');
    emit({ status: result.status, unrelated: readLinuxIdentity(processId[0], readLinuxScope()) });
    forever();
  } else emit({ status: result.status });
} else if (mode === 'unguarded' || mode === 'nondumpable') {
  const scope = readLinuxScope();
  const identity = readLinuxIdentity(process.pid, scope);
  if (mode === 'nondumpable') {
    const libc = dlopen('libc.so.6', { prctl: { args: ['int', 'u64', 'u64', 'u64', 'u64'], returns: 'int' } });
    if (libc.symbols.prctl(4, 0n, 0n, 0n, 0n) !== 0) throw new Error('nondumpable_control_failed');
  }
  emit({ identity, scope });
  forever();
} else if (mode === 'guarded') {
  const result = prepareLinuxWorker();
  emit(result.ok ? result.ack : result.refusal);
  forever();
} else if (mode === 'parent') {
  const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path, process.argv[3] ?? 'guarded'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const reader = child.stdout.getReader();
  const first = await reader.read();
  if (!first.value) throw new Error('missing_child_identity');
  emit({ child: JSON.parse(Buffer.from(first.value).toString().trim()), supervisor: readLinuxIdentity(process.pid, readLinuxScope()) });
  forever();
} else if (mode === 'strict' || mode === 'strict-spawn') {
  if (n.establishCoreOne() !== 0 || n.armParentDeath(n.parentPid()) !== 0 || n.setNoNewPrivileges() !== 0) throw new Error('strict_prelude_failed');
  const strict = cc({ source: nativeSource, flags: ['-nostdlib'], define: { SAMS_FILTER_TEST_TRAP: '1' },
    symbols: { sams_install_worker_filter: { args: [], returns: 'int' } } });
  if (strict.symbols.sams_install_worker_filter() !== 0) throw new Error('strict_install_failed');
  const thread = new Worker(new URL('./linux-native-thread.ts', import.meta.url));
  await new Promise<void>(resolve => { thread.onmessage = () => resolve(); });
  emit({ strict: true, thread: true });
  if (mode === 'strict-spawn') Bun.spawnSync(['/usr/bin/true']);
  thread.terminate();
} else if (mode === 'abort') {
  const prepared = prepareLinuxWorker();
  if (!prepared.ok) throw new Error('abort_guard_failed');
  emit(prepared.ack);
  // Capture the held live pidfd before the fatal signal; an after-exit PID read is not this proof.
  const trigger = await new Promise<Buffer>(resolve => process.stdin.once('data', resolve));
  if (trigger.length !== 1 || trigger[0] !== 0x46) process.exit(1);
  const libc = dlopen('libc.so.6', { raise: { args: ['int'], returns: 'int' } });
  libc.symbols.raise(6); // SIGABRT exercises the actual immutable CORE=1 policy
  throw new Error('abort_survived');
} else if (mode === 'filter' || mode === 'unfiltered') {
  const thread = new Worker(new URL('./linux-native-thread.ts', import.meta.url));
  await new Promise<void>(resolve => { thread.onmessage = () => resolve(); });
  const scope = readLinuxScope();
  const prepared = mode === 'filter' ? prepareLinuxWorker() : null;
  if (prepared && !prepared.ok) { emit({ failure: prepared.refusal }); process.exit(1); }
  if (!prepared) {
    // Opposite control suppresses dumps too, but has no process/guard-freeze filter.
    if (n.establishCoreOne() !== 0) throw new Error('control_core_guard_failed');
  }
  const libc = dlopen('libc.so.6', {
    prctl: { args: ['int', 'u64', 'u64', 'u64', 'u64'], returns: 'int' },
    setrlimit: { args: ['int', 'ptr'], returns: 'int' },
    prlimit64: { args: ['int', 'int', 'ptr', 'ptr'], returns: 'int' },
    posix_spawn: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'int' },
    waitpid: { args: ['int', 'ptr', 'int'], returns: 'int' },
  });
  const limits = Buffer.alloc(16), other = Buffer.alloc(16), zero = Buffer.alloc(16);
  const rawSetCore = n.establishCoreOne(); // fixed raw syscall160, not libc's possible prlimit fallback
  const queryCore = libc.symbols.prlimit64(0, 4, null, ptr(limits));
  const queryOther = libc.symbols.prlimit64(0, 7, null, ptr(other)); // RLIMIT_NOFILE
  const setOther = libc.symbols.prlimit64(0, 7, ptr(other), null);
  const setCore = libc.symbols.setrlimit(4, ptr(limits));
  const mutateCore = libc.symbols.prlimit64(0, 4, ptr(zero), null);
  const retainParent = libc.symbols.prctl(1, 9n, 0n, 0n, 0n);
  const clearParent = libc.symbols.prctl(1, 0n, 0n, 0n, 0n);
  let bunSpawn: string | number;
  try { bunSpawn = Bun.spawnSync(['/usr/bin/true']).exitCode; }
  catch (error) { bunSpawn = (error as NodeJS.ErrnoException).code ?? 'unknown'; }
  const node = spawnSync('/usr/bin/true');
  const binary = Buffer.from('/usr/bin/true\0');
  const argv = new BigUint64Array([BigInt(ptr(binary)), 0n]);
  const env = new BigUint64Array([0n]);
  const outPid = new Int32Array(1), outStatus = new Int32Array(1);
  const nativeSpawn = libc.symbols.posix_spawn(ptr(outPid), ptr(binary), null, null, ptr(argv), ptr(env));
  if (nativeSpawn === 0) libc.symbols.waitpid(outPid[0], ptr(outStatus), 0);
  const newThread = new Worker(new URL('./linux-native-thread.ts', import.meta.url));
  await new Promise<void>(resolve => { newThread.onmessage = () => resolve(); });
  let releaseOk: boolean | null = null, wrongRelease: boolean | null = null;
  if (prepared?.ok) {
    const release: LinuxWorkerRelease = { schema: LINUX_RELEASE_SCHEMA, type: 'go', workerGeneration: 'a'.repeat(32),
      bootId: scope.bootId, pidNamespace: scope.pidNamespace,
      worker: { pid: prepared.ack.pid, startTicks: prepared.ack.startTicks }, supervisor: prepared.ack.parent };
    wrongRelease = acceptLinuxWorkerRelease({ ...release, worker: { ...release.worker, pid: release.worker.pid + 1 } }, prepared);
    releaseOk = acceptLinuxWorkerRelease(release, prepared);
  }
  emit({ mode, guarded: !!prepared?.ok, rawSetCore, queryCore, queryOther, setOther, setCore, mutateCore, retainParent, clearParent,
    core: limits.readBigUInt64LE(0).toString(), bunSpawn, nodeSpawn: (node.error as NodeJS.ErrnoException | undefined)?.code ?? node.status,
    nativeSpawn, oldThread: true, newThread: true, releaseOk, wrongRelease,
    onnxMapped: /onnxruntime/i.test(readFileSync('/proc/self/maps', 'utf8')) });
  prepared?.ok && prepared.parent.close();
  thread.terminate(); newThread.terminate();
} else if (mode === 'record-parent') {
  const directory = process.argv[3], realmId = process.argv[4];
  const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path, 'guarded'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const first = await child.stdout.getReader().read();
  if (!first.value) throw new Error('missing_child_ack');
  const ack = JSON.parse(Buffer.from(first.value).toString().trim()) as LinuxGuardAck;
  const scope = readLinuxScope(), supervisor = readLinuxIdentity(process.pid, scope)!;
  const worker = { pid: ack.pid, startTicks: ack.startTicks };
  const captured = verifyLinuxWorkerGuard(ack, { scope, supervisor, worker });
  if (!captured) throw new Error('child_guard_verification_failed');
  writePrivateLinuxRecord(join(directory, 'linux-ownership'), { ...scope,
    schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId,
    supervisor, supervisorGeneration: 1, endpoint: join(directory, 'socket'),
    worker: { ...worker, generation: 'b'.repeat(32) }, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' }, 4096);
  captured.close();
  emit({ supervisor, worker });
  forever();
} else {
  throw new Error('unknown_native_test_role');
}
