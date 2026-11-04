import { afterAll, expect, test } from 'bun:test';
import { constants, linkSync, lstatSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, readlinkSync, writeFileSync, chmodSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { LinuxChannel, LinuxCustody } from '../../src/embedding/broker/adapter-linux.js';
import { linuxNative as native } from '../../src/embedding/broker/ffi-linux.js';
import {
  acquireLinuxLock, ensurePrivateLinuxDirectory, LINUX_GUARD_POLICY, LINUX_OWNERSHIP_SCHEMA,
  LinuxProcessReference, linuxRealmId, parseLinuxOwnership, parseLinuxProcStat,
  qualifyLinuxRuntime, readLinuxIdentity, readLinuxScope, readPrivateLinuxRecord,
  repairLinuxModelOwner, writePrivateLinuxRecord, type LinuxProcessIdentity,
} from '../../src/embedding/broker/linux-ownership.js';
import { consumeLinuxLaunchCommit, inspectLinuxCorePolicy, parseLinuxGuard, parseLinuxWorkerRelease } from '../../src/embedding/broker/linux-bootstrap.js';
import { initialGenerations, writeEndpoint, writeGenerations } from '../../src/embedding/broker/failure-record.js';
import { createCustodyElectionLock, elect } from '../../src/embedding/broker/election.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';

// All data are generated metadata in the runner's private TMPDIR; retained for
// failure diagnosis, owned by the package's supervised test-run root.
const root = mkdtempSync(join(tmpdir(), 'cp093-native-'));
writeFileSync(join(root, 'OWNER.txt'), 'CP093 native-core fixture; generated metadata; no production inputs\n', { mode: 0o600 });
const fixture = new URL('../fixtures/embedding-broker/linux-native-role.ts', import.meta.url).pathname;
const scope = readLinuxScope();
const self = readLinuxIdentity(process.pid, scope)!;
const children = new Set<ReturnType<typeof Bun.spawn>>();
for (const mode of ['custody', 'launch', 'qualification']) test(`audit S1/S3 ${mode}: native setup recovers in the same process without caching failure`, async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-native-transient.ts'), mode],
    { env: { ...process.env }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  children.add(child);
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  expect(await child.exited, await errors).toBe(0);
  const lines = (await output).trim().split('\n').map(line => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ schema: 'cp093.native-transient/1', mode });
  console.log('CP093 audit native recovery', JSON.stringify(lines));
}, 20000);
function spawn(...args: string[]) {
  const child = Bun.spawn([process.execPath, '--no-env-file', fixture, ...args],
    { stdout: 'pipe', stderr: 'pipe', stdin: 'pipe', env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
  children.add(child);
  return child;
}
async function firstLine(child: ReturnType<typeof spawn>): Promise<any> {
  const reader = child.stdout.getReader();
  let text = '';
  while (!text.includes('\n')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`child_ended: ${await new Response(child.stderr).text()}`);
    text += Buffer.from(chunk.value).toString();
    if (text.length > 4096) throw new Error('test_frame_oversized');
  }
  reader.releaseLock();
  return JSON.parse(text.slice(0, text.indexOf('\n')));
}
async function stopIdentity(identity: LinuxProcessIdentity): Promise<void> {
  const captured = LinuxProcessReference.capture(scope, identity);
  if (captured.status === 'live') {
    try { expect(await captured.reference.terminate()).not.toBeNull(); }
    finally { captured.reference.close(); }
  } else expect(captured.status).toBe('dead');
}
async function waitRecord(directory: string, name: string, cap = 4096): Promise<any> {
  const end = performance.now() + 5000;
  do {
    const text = readPrivateLinuxRecord(join(directory, name), cap);
    if (text !== null) return JSON.parse(text);
    await Bun.sleep(10);
  } while (performance.now() < end);
  throw new Error('test_record_not_observed');
}
afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null) child.kill(); // owned spawn reference, never remembered PID
    await child.exited;
  }
});

test('native kernel wrapper preserves errno and kernel pidfd CLOEXEC witness', () => {
  expect(native.seccompCapability()).toBe(0);
  expect(native.descriptorFlags(-1)).toBe(-9);
  expect(native.exited(-1)).toBe(-9); // invalid/ambiguous is not death
  const fd = native.openPid(process.pid);
  expect(fd).toBeGreaterThanOrEqual(0);
  try { expect(native.descriptorFlags(fd) & 1).toBe(1); expect(native.exited(fd)).toBe(0); }
  finally { native.close(fd); }
});

test('lossless stat parser handles embedded closing parentheses and uint64 ticks', () => {
  const fields = ['S', '1', ...Array(17).fill('0'), '18446744073709551615'];
  expect(parseLinuxProcStat(`123 (name) weird (x)) ${fields.join(' ')}`))
    .toEqual({ pid: 123, parentPid: 1, state: 'S', startTicks: '18446744073709551615' });
  expect(parseLinuxProcStat(`123 (x) ${[...fields.slice(0, 19), '18446744073709551616'].join(' ')}`)).toBeNull();
  expect(parseLinuxProcStat('123 (x) S 1')).toBeNull();
});

test('start-order discriminator: later incarnation is dead without opening/signaling new occupant; earlier is unknown', async () => {
  let opens = 0, signals = 0;
  const watched = { ...native, openPid: (pid: number) => { opens++; return native.openPid(pid); },
    kill: (fd: number) => { signals++; return native.kill(fd); } };
  const later = LinuxProcessReference.capture(scope, { ...self, startTicks: (BigInt(self.startTicks) - 1n).toString() }, watched);
  expect(later.status).toBe('dead');
  if (later.status === 'dead') expect(later.proof.basis).toBe('later_incarnation');
  expect(LinuxProcessReference.capture(scope, { ...self, startTicks: (BigInt(self.startTicks) + 1n).toString() }, watched).status).toBe('unknown');
  expect(opens).toBe(0); expect(signals).toBe(0);
  const equal = LinuxProcessReference.capture(scope, self, watched);
  expect(equal.status).toBe('live');
  if (equal.status === 'live') {
    equal.reference.close(); expect(equal.reference.liveness()).toBe('unknown');
    expect(await equal.reference.terminate()).toBeNull();
  }
  expect(opens).toBe(1); expect(signals).toBe(0);
  expect(LinuxProcessReference.capture({ ...scope, uid: scope.uid + 1 }, self, watched).status).toBe('unknown');
  expect(LinuxProcessReference.capture({ ...scope, bootId: '0'.repeat(36) }, self, watched).status).toBe('unknown');
  expect(opens).toBe(1);
});

test('private record instrument accepts 0600 regular file; rejects overbroad, symlink, excessive and extra-key near-positives', () => {
  const directory = ensurePrivateLinuxDirectory(join(root, 'records'));
  const path = join(directory, 'sample');
  writePrivateLinuxRecord(path, { a: 1 }, 32);
  expect(readPrivateLinuxRecord(path, 32)).toBe('{"a":1}');
  chmodSync(path, 0o644); expect(readPrivateLinuxRecord(path, 32)).toBeNull();
  expect(() => writePrivateLinuxRecord(path, { a: 2 }, 32)).toThrow();
  chmodSync(path, 0o600);
  symlinkSync(path, join(directory, 'link')); expect(readPrivateLinuxRecord(join(directory, 'link'), 32)).toBeNull();
  expect(() => writePrivateLinuxRecord(join(directory, 'link'), {}, 32)).toThrow();
  expect(readPrivateLinuxRecord(path, 2)).toBeNull();
  expect(() => writePrivateLinuxRecord(path, { a: 'x'.repeat(32) }, 32)).toThrow();
  const good = { ...scope, schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: linuxRealmId(directory),
    supervisor: self, supervisorGeneration: 1, endpoint: '/tmp/owned/socket', worker: null,
    workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'retired' };
  expect(parseLinuxOwnership(JSON.stringify(good))).not.toBeNull();
  expect(parseLinuxOwnership(JSON.stringify({ ...good, extra: true }))).toBeNull();
  expect(parseLinuxOwnership(JSON.stringify({ ...good, worker: { ...self, generation: 'a'.repeat(32) } }))).toBeNull();
  expect(parseLinuxOwnership(JSON.stringify({ ...good, supervisor: { ...self, startTicks: '01' } }))).toBeNull();
});

test('effective realm is boot/namespace-qualified, case preserving and alias stable; unsafe backing refuses', () => {
  const parent = ensurePrivateLinuxDirectory(join(root, 'realm-parent')), base = join(parent, 'realm');
  const first = qualifyLinuxRuntime(base);
  symlinkSync(parent, join(root, 'realm-parent-alias'), 'dir');
  const second = qualifyLinuxRuntime(join(root, 'realm-parent-alias', 'realm'));
  expect(first).toEqual(second);
  symlinkSync(base, join(root, 'realm-base-symlink'), 'dir');
  expect(() => qualifyLinuxRuntime(join(root, 'realm-base-symlink'))).toThrow();
  expect(first.runtimeDirectory).toContain(`/linux/${scope.bootId}/${scope.pidNamespace.device}-${scope.pidNamespace.inode}`);
  expect(linuxRealmId('/a/R')).not.toBe(linuxRealmId('/a/r'));
  expect(() => qualifyLinuxRuntime('/proc')).toThrow();
  expect(lstatSync(first.runtimeDirectory).mode & 0o777).toBe(0o700);
});

test('native flock contenders share one stable inode, SIGKILL releases lease, unrelated exec does not inherit it', async () => {
  const directory = ensurePrivateLinuxDirectory(join(root, 'lock'));
  const owner = spawn('lock', directory);
  const result = await firstLine(owner);
  expect(result.status).toBe('held');
  expect(acquireLinuxLock(directory).status).toBe('contended');
  const inode = lstatSync(join(directory, 'election.lock'), { bigint: true }).ino;
  const identity = readLinuxIdentity(owner.pid, scope)!;
  // Actual unrelated exec launched while holder stays alive. It cannot keep the
  // lease held when that holder is killed (not merely an F_GETFD assertion).
  try {
    await stopIdentity(identity); await owner.exited;
    const unrelated = LinuxProcessReference.capture(scope, result.unrelated);
    expect(unrelated.status).toBe('live');
    if (unrelated.status === 'live') unrelated.reference.close();
    const acquired = acquireLinuxLock(directory);
    expect(acquired.status).toBe('held');
    if (acquired.status === 'held') acquired.release();
    expect(lstatSync(join(directory, 'election.lock'), { bigint: true }).ino).toBe(inode);
  } finally { await stopIdentity(result.unrelated); }
});

test('CLOEXEC opposite control: clearing the bit really leaks the lease across exec until the tool dies', async () => {
  const directory = ensurePrivateLinuxDirectory(join(root, 'lock-leak'));
  const owner = spawn('lock-leak', directory), result = await firstLine(owner);
  expect(result.status).toBe('held');
  try {
    await stopIdentity(readLinuxIdentity(owner.pid, scope)!); await owner.exited;
    expect(acquireLinuxLock(directory).status).toBe('contended');
  } finally { await stopIdentity(result.unrelated); }
  const acquired = acquireLinuxLock(directory);
  expect(acquired.status).toBe('held');
  if (acquired.status === 'held') acquired.release();
});

for (const seed of ['none','pipe','lease','pidfd']) test(`actual launch pipe/lease/pidfd across native and Bun tool exec; one-bit seed=${seed}`, async () => {
  const directory=qualifyLinuxRuntime(join(root,`actual-fds-${seed}`)).runtimeDirectory;
  const founder=spawn('launch-fd-founder',directory,seed);
  let record:any=null,supervisor:ReturnType<typeof LinuxProcessReference.capture>|null=null;
  const inherited=(identity:LinuxProcessIdentity):string[]=>{
    const found:string[]=[];
    for(const fd of readdirSync(`/proc/${identity.pid}/fd`)) try {
      const link=readlinkSync(`/proc/${identity.pid}/fd/${fd}`), info=readFileSync(`/proc/${identity.pid}/fdinfo/${fd}`,'utf8');
      const ino=/^ino:\s+(\d+)/m.exec(info)?.[1];
      if(!ino)throw new Error('inherited_fd_metadata_unanswerable');
      for(const witness of record.witnesses) if(link===witness.link && ino===witness.ino) found.push(witness.kind);
    } catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    // Two independent pidfd opens for one target share its kernel inode; one
    // inherited descriptor can therefore match both witnesses. Report kinds.
    return [...new Set(found)].sort();
  };
  try {
    record=await Promise.race([waitRecord(directory,'fd-witness'),founder.exited.then(async code=>{
      throw new Error(`FD founder exited ${code}: ${await new Response(founder.stderr).text()}`);
    })]);
    supervisor=LinuxProcessReference.capture(scope,record.identity);
    expect(supervisor.status).toBe('live');
    expect([...new Set(record.witnesses.map((w:any)=>w.kind))].sort()).toEqual(['lease','pidfd','pipe']);
    expect(record.witnesses.every((w:any)=>Number.isInteger(w.flags) && w.flags>=0 && (w.flags&1)===1)).toBe(true);
    expect(inherited(record.unrelated)).toEqual(seed==='none'?[]:[seed]);
    expect(inherited(record.bunTool)).toEqual([]); // actual ordinary tool path too, not only libc
    founder.kill('SIGKILL'); await founder.exited;
    expect(supervisor.status).toBe('live');
    if(supervisor.status==='live') {
      const end=performance.now()+1500;
      while(supervisor.reference.liveness()==='alive' && performance.now()<end && seed!=='pipe') await Bun.sleep(10);
      if(seed==='pipe') {await Bun.sleep(100);expect(supervisor.reference.liveness()).toBe('alive');}
      else expect(supervisor.reference.liveness()).toBe('dead');
    }
    const lock=acquireLinuxLock(directory);
    expect(lock.status).toBe(seed==='lease'?'contended':'held'); if(lock.status==='held')lock.release();
    await stopIdentity(record.unrelated);
    if(supervisor.status==='live') {
      const end=performance.now()+1500;
      while(supervisor.reference.liveness()==='alive' && performance.now()<end) await Bun.sleep(10);
      expect(supervisor.reference.liveness()).toBe('dead');
    }
  } finally {
    if(supervisor?.status==='live')supervisor.reference.close();
    if(record){await stopIdentity(record.unrelated); await stopIdentity(record.bunTool); await stopIdentity(record.identity);}
    if(founder.exitCode===null)founder.kill('SIGKILL');await founder.exited;
  }
},10000);

test('hidden target namespace is UNKNOWN, not dead, even when stat/UID and pidfd are readable', async () => {
  const child = spawn('nondumpable'), observed = await firstLine(child);
  let signals = 0;
  expect(LinuxProcessReference.capture(scope, observed.identity, { ...native,
    kill: fd => { signals++; return native.kill(fd); } }).status).toBe('unknown');
  expect(signals).toBe(0); expect(child.exitCode).toBeNull();
  child.kill(); await child.exited;
});

test('calibrated absent PID uses kernel ESRCH; poll of a closed FD never proves death', () => {
  expect(LinuxProcessReference.capture(scope, { pid: 0x7fffffff, startTicks: '1' }).status).toBe('dead');
  const fd = native.openPid(process.pid); native.close(fd);
  expect(native.exited(fd)).toBe(-5);
});

test('commit byte and strict Linux-only parsers reject EOF, other bytes, duplicate byte and public GO', async () => {
  async function* parts(...values: string[]) { for (const value of values) yield Buffer.from(value); }
  expect(await consumeLinuxLaunchCommit(parts('C'))).toBe(true);
  expect(await consumeLinuxLaunchCommit(parts())).toBe(false);
  expect(await consumeLinuxLaunchCommit(parts('X'))).toBe(false);
  expect(await consumeLinuxLaunchCommit(parts('CC'))).toBe(false);
  expect(parseLinuxWorkerRelease('{"type":"go","workerGeneration":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')).toBeNull();
  expect(parseLinuxGuard('{"type":"ready"}')).toBeNull();
});

test('core policy evidence distinguishes setup rejection from transient/read/resource uncertainty', () => {
  expect(inspectLinuxCorePolicy(() => '|/fixed-helper %p\n', () => 1)).toEqual({ status: 'qualified' });
  expect(inspectLinuxCorePolicy(() => 'core.%p\n', () => 1)).toEqual({ status: 'qualified' });
  for (const pattern of ['@socket\n', '@@socket\n', '', '|\n']) {
    expect(inspectLinuxCorePolicy(() => pattern, () => 1)).toEqual({ status: 'refused', retryable: false });
  }
  expect(inspectLinuxCorePolicy(() => 'core', () => 0)).toEqual({ status: 'refused', retryable: false });
  expect(inspectLinuxCorePolicy(() => 'core', () => -38)).toEqual({ status: 'refused', retryable: false });
  for (const error of [-4, -5, -11, -12, -23, -24]) {
    expect(inspectLinuxCorePolicy(() => 'core', () => error)).toEqual({ status: 'refused', retryable: true });
  }
  expect(inspectLinuxCorePolicy(() => { throw Object.assign(new Error(), { code: 'EMFILE' }); }, () => 1))
    .toEqual({ status: 'refused', retryable: true });
});

test('actual native supervisor input accepts only C and closes its inherited FD for C, EOF, X, CC and public GO',async()=>{
  for(const bytes of ['C','','X','CC','{"type":"go"}']){
    const child=spawn('launch-input-control');
    if(bytes){child.stdin.write(bytes);await child.stdin.flush();}
    child.stdin.end();
    const result=await firstLine(child);expect(result).toEqual({allowed:bytes==='C',launchInput:'closed',model:false});
    expect(await child.exited).toBe(0);
  }
  const entry=readFileSync(new URL('../../src/embedding/broker/supervisor-main.ts',import.meta.url),'utf8');
  expect(entry).toContain('launch.consumeLinuxSupervisorLaunchInput()');
});

test('real pre-import filter TSYNC preserves old/new threads, blocks three spawn paths, freezes core+parent guards and binds GO', async () => {
  const filtered = spawn('filter');
  const yes = await firstLine(filtered);
  expect(yes).not.toHaveProperty('failure');
  expect(await filtered.exited).toBe(0);
  const unfiltered = spawn('unfiltered');
  const no = await firstLine(unfiltered);
  expect(await unfiltered.exited).toBe(0);
  expect(yes).toMatchObject({ guarded: true, rawSetCore: -1, queryCore: 0, queryOther: 0, setOther: 0,
    setCore: -1, mutateCore: -1, retainParent: 0, clearParent: -1, core: '1', bunSpawn: 'EPERM',
    nodeSpawn: 'EPERM', nativeSpawn: 1, oldThread: true, newThread: true, releaseOk: true, wrongRelease: false, onnxMapped: false });
  expect(no).toMatchObject({ guarded: false, rawSetCore: 0, queryCore: 0, queryOther: 0, setOther: 0,
    setCore: 0, mutateCore: 0, retainParent: 0, clearParent: 0, bunSpawn: 0, nodeSpawn: 0, nativeSpawn: 0 });
}, 15000);

test('strict detector permits actual thread work, then opposite spawn control terminates by SIGSYS', async () => {
  const positive = spawn('strict');
  expect(await firstLine(positive)).toEqual({ strict: true, thread: true });
  expect(await positive.exited).toBe(0);
  const negative = spawn('strict-spawn');
  expect(await firstLine(negative)).toEqual({ strict: true, thread: true });
  expect(await negative.exited).not.toBe(0);
  expect(negative.signalCode).toBe('SIGSYS');
});

test('core-dumping fatal signal under product guard reaches pidfd death without blocking same-UID identity', async () => {
  const child = spawn('abort'), ack = await firstLine(child);
  expect(parseLinuxGuard(JSON.stringify(ack))?.type).toBe('guarded');
  const captured = LinuxProcessReference.capture(scope, { pid: ack.pid, startTicks: ack.startTicks });
  expect(captured.status).toBe('live');
  if (captured.status !== 'live') return;
  try {
    child.stdin.write('F'); await child.stdin.flush();
    const end = performance.now() + 5000;
    while (captured.reference.liveness() === 'alive' && performance.now() < end) await Bun.sleep(5);
    expect(captured.reference.liveness()).toBe('dead');
    await child.exited;
    expect(child.signalCode).toBe('SIGABRT');
  } finally { captured.reference.close(); }
});

test('liveness rereads the final admitted worker AFTER supervisor death, not the earlier null/dead snapshot', async () => {
  const first = spawn('unguarded'), firstData = await firstLine(first);
  const final = spawn('unguarded'), finalData = await firstLine(final);
  await stopIdentity(firstData.identity); await first.exited;
  const qualified = qualifyLinuxRuntime(join(root, 'liveness-reread'));
  const record = { ...scope, schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: qualified.realmId,
    supervisor: firstData.identity, supervisorGeneration: 1, endpoint: '/tmp/native-reread',
    worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' };
  try {
    for (const oldWorker of [null, { ...firstData.identity, generation: 'e'.repeat(32) }]) {
      writePrivateLinuxRecord(join(qualified.runtimeDirectory, 'linux-ownership'), { ...record, worker: oldWorker }, 4096);
      class ChangedAfterSnapshot extends LinuxCustody {
        reads = 0;
        override readOwnership() {
          const snapshot = super.readOwnership();
          if (++this.reads === 1) writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'),
            { ...record, worker: { ...finalData.identity, generation: 'f'.repeat(32) } }, 4096);
          return snapshot;
        }
      }
      const custody = new ChangedAfterSnapshot(qualified.runtimeDirectory);
      expect(custody.modelOwnerLiveness()).toBe('alive');
      expect(custody.reads).toBe(2); expect(final.exitCode).toBeNull();
    }
    writePrivateLinuxRecord(join(qualified.runtimeDirectory, 'linux-ownership'), record, 4096);
    class ChangedGeneration extends LinuxCustody {
      reads = 0;
      override readOwnership() {
        const snapshot = super.readOwnership();
        if (++this.reads === 1) writePrivateLinuxRecord(join(this.runtimeDirectory, 'linux-ownership'),
          { ...record, supervisorGeneration: 2 }, 4096);
        return snapshot;
      }
    }
    expect(new ChangedGeneration(qualified.runtimeDirectory).modelOwnerLiveness()).toBe('unknown');
  } finally { await stopIdentity(finalData.identity); await final.exited; }
});

test('ordinary same-UID proc namespace/limits remain readable after guard; PDEATH kills versus surviving no-guard control', async () => {
  const parent = spawn('parent', 'guarded'), good = await firstLine(parent);
  const worker = { pid: good.child.pid, startTicks: good.child.startTicks };
  expect(parseLinuxGuard(JSON.stringify(good.child))?.type).toBe('guarded');
  expect(readLinuxIdentity(worker.pid, scope)).toEqual(worker);
  expect(readFileSync(`/proc/${worker.pid}/limits`, 'utf8')).toMatch(/^Max core file size\s+1\s+1\s+bytes/m);
  await stopIdentity(good.supervisor); await parent.exited;
  const start = performance.now();
  while (performance.now() - start < 2000) {
    const captured = LinuxProcessReference.capture(scope, worker);
    if (captured.status === 'dead') break;
    if (captured.status === 'live') captured.reference.close();
    await Bun.sleep(10);
  }
  expect(LinuxProcessReference.capture(scope, worker).status).toBe('dead');
  const controlParent = spawn('parent', 'unguarded'), control = await firstLine(controlParent);
  try {
    await stopIdentity(control.supervisor); await controlParent.exited;
    await Bun.sleep(250);
    const captured = LinuxProcessReference.capture(scope, control.child.identity);
    expect(captured.status).toBe('live');
    if (captured.status === 'live') captured.reference.close();
  } finally { await stopIdentity(control.child.identity); }
}, 15000);

test('outside repair verifies supervisor death BEFORE rereading last admitted identity, then proves worker dead', async () => {
  // Deliberately exceed the Unix endpoint limit with the former fixture path:
  // the full parent-layout runner is three bytes longer than the src runner.
  const directory = ensurePrivateLinuxDirectory(join(root, `repair-${'x'.repeat(16)}`));
  const realmId = linuxRealmId(directory), owner = spawn('record-parent', directory, realmId);
  const observed = await firstLine(owner);
  const raw = readPrivateLinuxRecord(join(directory, 'linux-ownership'), 4096)!;
  const original = JSON.parse(raw), legacyEndpoint = join(directory, 'socket');
  expect(Buffer.byteLength(legacyEndpoint)).toBeGreaterThan(107);
  expect(parseLinuxOwnership(JSON.stringify({ ...original, endpoint: legacyEndpoint }))).toBeNull();
  expect(Buffer.byteLength(original.endpoint)).toBeLessThanOrEqual(107);
  const initial = parseLinuxOwnership(raw)!; expect(initial).not.toBeNull();
  console.log('CP093 repair fixture endpoint boundary', JSON.stringify({ fixture: true,
    legacyEndpointBytes: Buffer.byteLength(legacyEndpoint), boundedEndpointBytes: Buffer.byteLength(original.endpoint),
    schema: original.schema, publishedBeforeAck: original.worker.pid === observed.worker.pid }));
  expect(initial.worker?.pid).toBe(observed.worker.pid);
  let reads = 0;
  const outcome = await repairLinuxModelOwner({ expected: initial, scope, realmId, reread() {
    reads++;
    expect(LinuxProcessReference.capture(scope, initial.supervisor).status).toBe('dead');
    return parseLinuxOwnership(readPrivateLinuxRecord(join(directory, 'linux-ownership'), 4096)!);
  } });
  expect(reads).toBe(1); expect(outcome.safe).toBe(true); await owner.exited;
  expect(LinuxProcessReference.capture(scope, observed.worker).status).toBe('dead');
}, 15000);

test('direct launch founder-death matrix: no C before publication; buffered C may outlive founder but durable owner fences issuance', async () => {
  for (const boundary of ['spawned', 'ownership_published', 'committed']) {
    const qualified = qualifyLinuxRuntime(join(root, `launch-${boundary}`));
    const custody = new LinuxCustody(qualified.runtimeDirectory);
    const founder = spawn('launch-founder', qualified.runtimeDirectory, boundary, '300');
    const observed = await waitRecord(qualified.runtimeDirectory, `boundary-${boundary}`);
    const founderIdentity = readLinuxIdentity(founder.pid, scope)!;
    try {
      await stopIdentity(founderIdentity); await founder.exited;
      if (boundary === 'committed') {
        const observation=await waitRecord(qualified.runtimeDirectory, 'commit-observed');
        expect(observation.model).toBe(false);
        expect(observation.launchInput).toBe('closed');
        expect(custody.modelOwnerLiveness()).toBe('alive');
        const lease = custody.acquireLease(); expect(lease.status).toBe('held');
        if (lease.status === 'held') {
          try { await expect(custody.spawnSupervisor({ executablePath: process.execPath, arguments: [],
            workingDirectory: qualified.runtimeDirectory, environment: {} },
          { endpoint: '/tmp/unused', supervisorGeneration: 2 })).rejects.toThrow('linux_old_owner_unresolved'); }
          finally { lease.release(); }
        }
      } else {
        const end = performance.now() + 5000;
        do {
          const captured = LinuxProcessReference.capture(scope, observed.identity);
          if (captured.status === 'dead') break;
          if (captured.status === 'live') captured.reference.close();
          await Bun.sleep(10);
        } while (performance.now() < end);
        expect(LinuxProcessReference.capture(scope, observed.identity).status).toBe('dead');
        expect(readPrivateLinuxRecord(join(qualified.runtimeDirectory, 'commit-observed'), 1024)).toBeNull();
        expect(custody.modelOwnerLiveness()).toBe('dead');
      }
    } finally { await stopIdentity(observed.identity); }
  }
}, 15000);

test('actual guarded-child common-wrapper admission publishes identity before GO, clears attempt, refuses valid live/unknown overwrite and retires irreversibly', async () => {
  const qualified = qualifyLinuxRuntime(join(root, 'adoption'));
  const custody = new LinuxCustody(qualified.runtimeDirectory), lease = custody.acquireLease();
  expect(lease.status).toBe('held');
  if (lease.status !== 'held') return;
  let owner: Awaited<ReturnType<LinuxCustody['spawnSupervisor']>> | undefined;
  try {
    owner = await custody.spawnSupervisor({ executablePath: process.execPath,
      arguments: ['--no-env-file', fixture, 'custody-worker-parent', qualified.runtimeDirectory],
      workingDirectory: qualified.runtimeDirectory, environment: { ...process.env } as Record<string, string> },
    { endpoint: '/tmp/owned-adoption', supervisorGeneration: 1 });
  } finally { lease.release(); }
  try {
    const result = await waitRecord(qualified.runtimeDirectory, 'worker-parent-result');
    expect(result).toMatchObject({ adopted: true, secondLive: false, secondUnknown: false,
      secondAfterDeath: true, liveOwnerPreserved: true, before: false, killed: true, after: true, late: false,
      certificate: { phase: 'retired', worker: null } });
    expect(parseLinuxWorkerRelease(JSON.stringify(result.release))).not.toBeNull();
    expect(result.attemptAfterAdmission).toBeNull();
    const stillAlive = LinuxProcessReference.capture(scope, owner.identity);
    expect(stillAlive.status).toBe('live');
    if (stillAlive.status === 'live') stillAlive.reference.close();
    // No idle marker or common pair exists in this model-free primitive arm.
    expect(custody.modelOwnerLiveness()).toBe('dead');
  } finally { owner.dispose(); await stopIdentity(owner.identity); }
}, 15000);

test('private Unix endpoint has Linux UID/mode facts, echoes through the real socket, and never removes a preexisting pathname', async () => {
  const qualified = qualifyLinuxRuntime(join(root, 'channel'));
  // The ordinary /tmp fallback is short; process.cwd() may itself exceed the
  // socket budget in a deep owned checkout. Do not weaken the product's cap.
  const channel = new LinuxChannel(new LinuxCustody(qualified.runtimeDirectory), {}, '/tmp');
  writePrivateLinuxRecord(join(channel.directory, 'test-owner'), { owner: 'cp093-b-integration', purpose: 'native channel fixture' }, 1024);
  const name = channel.freshEndpointName();
  const endpoint = await channel.createEndpoint(name, socket => {
    socket.once('data', bytes => socket.end(bytes));
  });
  try {
    expect(endpoint.facts).toEqual({ platform: 'linux', ownerUid: scope.uid, mode: 0o600, pathType: 'socket' });
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(107);
    const result = await new Promise<string>((resolve, reject) => {
      const client = connect(name); let text = '';
      client.once('error', reject); client.on('data', bytes => { text += bytes.toString(); });
      client.once('end', () => { client.destroy(); resolve(text); });
      client.once('connect', () => client.write('metadata-probe'));
    });
    expect(result).toBe('metadata-probe');
    await expect(channel.createEndpoint(name, () => {})).rejects.toThrow('linux_endpoint_occupied');
  } finally { await endpoint.close(); }
  const occupied = channel.freshEndpointName(); writeFileSync(occupied, 'do-not-remove', { mode: 0o600 });
  await expect(channel.createEndpoint(occupied, () => {})).rejects.toThrow('linux_endpoint_occupied');
  expect(readFileSync(occupied, 'utf8')).toBe('do-not-remove');
});

test('startup sidecar matches the durable attempt, not merely the supervisor; stale/malformed/late observations stay generic', async () => {
  const directory=qualifyLinuxRuntime(join(root,'sidecar')).runtimeDirectory, custody=new LinuxCustody(directory);
  const endpoint=new LinuxChannel(custody).freshEndpointName();
  writePrivateLinuxRecord(join(directory,'linux-ownership'),{...scope,schema:LINUX_OWNERSHIP_SCHEMA,platform:'linux',realmId:custody.realmId,
    supervisor:self,supervisorGeneration:1,endpoint,worker:null,workerAttempt:null,socketIdentity:null,
    guardPolicy:LINUX_GUARD_POLICY,phase:'admitting'},4096);
  writeEndpoint(directory,endpoint);writeGenerations(directory,{...initialGenerations(),generationsOpened:1});
  const a=spawn('unguarded'), ai=(await firstLine(a)).identity, b=spawn('unguarded'), bi=(await firstLine(b)).identity;
  const refusal=(worker:any)=>({...scope,schema:'sams.broker.linux-guard/1',type:'refused',pid:worker.pid,startTicks:worker.startTicks,
    parent:self,cause:'linux_worker_sandbox_unavailable',stage:'filter_install',retryable:true});
  const file=join(directory,'linux-startup');
  custody.beginWorkerAttempt(ai.pid,'a'.repeat(32));custody.recordWorkerRefusal(ai.pid,'a'.repeat(32),refusal(ai));
  const stale=JSON.parse(readPrivateLinuxRecord(file,2048)!);
  expect(custody.readStartupDetail()?.cause).toBe('linux_worker_sandbox_unavailable');
  custody.beginWorkerAttempt(bi.pid,'b'.repeat(32));
  // Seed a failed clear: A's valid bytes survive after B began. No reliance on deletion.
  writePrivateLinuxRecord(file,stale,2048);expect(custody.readStartupDetail()).toBeNull();
  custody.recordWorkerRefusal(bi.pid,'b'.repeat(32),refusal(bi));
  const good=JSON.parse(readPrivateLinuxRecord(file,2048)!);
  expect(custody.readStartupDetail()?.retryable).toBe(true);
  // Actual client failure-time consumer, with only network discovery/wait
  // stubbed. A fresh borrower never enters heavy loadPlatform/preflight here.
  const profile=buildComparedCore({model:'test-model',modelArtifactManifest:'sha256:test',tokenizerArtifactManifest:'sha256:test',
    queryPrefix:'search_query: ',documentPrefix:'search_document: ',pooling:'mean',normalize:true,dimensions:768,
    dtype:'q8',executionProvider:'cpu',transformersVersion:'4.0.1',onnxruntimeVersion:'1.24.3',os:'linux',arch:'x64'});
  const client=new BrokerClient({runtimeDirectory:directory,expectedProfile:profile},{
    connect:async()=>{throw new Error('network path stubbed');},nowMs:()=>Date.now(),availability:new AvailabilitySeam(),
    autoStart:{supervisorEntry:'/owned/supervisor.ts',workerEntry:'/owned/worker.ts',cacheRoot:'/owned/models',buildIdentity:'test',
      executionProvider:'cpu',lockWaitMs:1,startWaitMs:1,failureBound:{threshold:5,windowMs:600000,cooldownMs:300000}}});
  const seam=client as any;
  seam.discoverOnce=async()=>({status:'not_ready',health:{state:'starting'}});
  seam.awaitStartedSupervisor=async()=>({status:'not_ready',health:{state:'starting'}});
  expect((await seam.establishOnce()).status).toBe('refused');
  expect(client.startup_detail?.cause).toBe('linux_worker_sandbox_unavailable');
  writeFileSync(file,'{',{mode:0o600});
  expect((await seam.establishOnce()).status).toBe('refused');expect(client.startup_detail).toBeUndefined();
  writePrivateLinuxRecord(file,good,2048);
  const variants=[{worker:{...good.worker,pid:good.worker.pid+1}},{worker:{...good.worker,startTicks:(BigInt(good.worker.startTicks)+1n).toString()}},
    {worker:{...good.worker,generation:'c'.repeat(32)}},{bootId:'00000000-0000-0000-0000-000000000000'},
    {uid:scope.uid+1},{pidNamespace:{...scope.pidNamespace,inode:(BigInt(scope.pidNamespace.inode)+1n).toString()}},
    {realmId:'0'.repeat(64)},{supervisorGeneration:2},{endpoint:'/tmp/b-'+ 'd'.repeat(32)+'.sock'},
    {cause:'invented'},{stage:'invented'},{retryable:'true'},{extra:true}];
  for(const changed of variants){writePrivateLinuxRecord(file,{...good,...changed},2048);expect(custody.readStartupDetail()).toBeNull();}
  writePrivateLinuxRecord(file,good,2048);
  const before=readFileSync(file,'utf8');
  custody.recordWorkerRefusal(ai.pid,'a'.repeat(32),refusal(ai));expect(readFileSync(file,'utf8')).toBe(before);
  class ChangedAfterRead extends LinuxCustody {
    reads=0;
    override readOwnership(){const prior=super.readOwnership();if(++this.reads===1 && prior.status==='ok')
      writePrivateLinuxRecord(join(directory,'linux-ownership'),{...prior.record,workerAttempt:{...good.worker,generation:'e'.repeat(32)}},4096);
      return prior;}
  }
  expect(new ChangedAfterRead(directory).readStartupDetail()).toBeNull();
  for(const raw of ['{','x'.repeat(2049)]){writeFileSync(file,raw,{mode:0o600});expect(custody.readStartupDetail()).toBeNull();}
  writePrivateLinuxRecord(file,good,4096);chmodSync(file,0o644);expect(custody.readStartupDetail()).toBeNull();chmodSync(file,0o600);
  unlinkSync(file);expect(custody.readStartupDetail()).toBeNull();
  symlinkSync(join(directory,'linux-ownership'),file);expect(custody.readStartupDetail()).toBeNull();unlinkSync(file);
  expect(custody.retire()).toBe(true);
  custody.recordWorkerRefusal(bi.pid,'b'.repeat(32),refusal(bi));expect(readPrivateLinuxRecord(file,2048)).toBeNull();
  await stopIdentity(ai);await stopIdentity(bi);
});

for(const handed of [false,true]) test(`dead socket cleanup is generation/inode-bound under real common election; handed lease=${handed}`,async()=>{
  const directory=qualifyLinuxRuntime(join(root,`socket-clean-${handed}`)).runtimeDirectory;
  const custody=new LinuxCustody(directory), channel=new LinuxChannel(custody), endpoint=channel.freshEndpointName();
  writePrivateLinuxRecord(join(channel.directory,'test-owner'),{owner:'cp093-b-integration',purpose:'dead socket'},1024);
  const owner=await custody.spawnSupervisor({executablePath:process.execPath,arguments:['--no-env-file',fixture,'socket-owner',directory],
    workingDirectory:directory,environment:{...process.env} as Record<string,string>},{endpoint,supervisorGeneration:1});
  try{
    const bound=await waitRecord(directory,'socket-ready');expect(bound.identity).toBeDefined();
    expect(custody.modelOwnerProof()).toBeNull();
    expect(lstatSync(endpoint).isSocket()).toBe(true);
    await stopIdentity(owner.identity);
    const proof=custody.modelOwnerProof()!;expect(proof).not.toBeNull();
    expect(custody.cleanupProvedDeadSocket({...proof,ownershipDigest:'not-the-owner'})).toBe(false);
    expect(lstatSync(endpoint).isSocket()).toBe(true);
    // A second link holds the dead listener's inode, so the replacement below gets a different
    // inode number. Once an inode's last link goes, the next file may be given the same number
    // (seen on ext4 /tmp when the run's records live on another filesystem, so no record write
    // took the freed number first). The binding exists to tell a different inode apart; a
    // same-inode, same-path replacement does not arise in production, which never re-creates an
    // endpoint path: each generation gets a fresh 128-bit name (adapter-linux freshEndpointName).
    const deadLink=`${endpoint}.held`;linkSync(endpoint,deadLink);
    writeEndpoint(directory,endpoint);writeGenerations(directory,{...initialGenerations(),generationsOpened:1});
    const lock=createCustodyElectionLock(custody), held=handed?await lock.tryAcquire(directory,1000):undefined;
    let spawned=0,cleaned=0;
    try{
      const result=await elect({runtimeDirectory:directory,executionProvider:'cpu',lockWaitMs:1000,
        ...(held?{heldLock:held,modelOwnerProof:custody.modelOwnerProof()!}:{})},{lock,
        liveness:{recordedSupervisor:async()=>({liveness:'dead',detail:'native exact-owner proof'})},
        validateModelOwnerProof:p=>custody.validateModelOwnerProof(p),beforeIssue:()=>{
          expect(custody.cleanupProvedDeadSocket(custody.modelOwnerProof()!)).toBe(true);cleaned++;},
        freshEndpoint:()=>channel.freshEndpointName(),spawn:async()=>{spawned++;},nowMs:()=>Date.now(),
        failureBound:{threshold:5,windowMs:600000,cooldownMs:300000}});
      expect(result.status).toBe('elected');expect(cleaned).toBe(1);expect(spawned).toBe(1);
      expect(()=>lstatSync(endpoint)).toThrow();
      // Same pathname after cleanup is not the dead listener's inode. A stale
      // proof must preserve this new live socket, not just its random name.
      const replacement=await channel.createEndpoint(endpoint,s=>s.destroy());
      expect(lstatSync(endpoint,{bigint:true}).ino).not.toBe(lstatSync(deadLink,{bigint:true}).ino);
      try{expect(custody.cleanupProvedDeadSocket(proof)).toBe(false);expect(lstatSync(endpoint).isSocket()).toBe(true);}
      finally{await replacement.close();}
    }finally{await held?.release();try{unlinkSync(deadLink);}catch{}}
  }finally{owner.dispose();await stopIdentity(owner.identity);}
},15000);
