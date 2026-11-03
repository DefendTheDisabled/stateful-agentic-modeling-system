/** Isolated audit S1/S3 control: real CC/native operations, one transient fault,
 * no model import/election/process filter or persistent module mock in the runner.
 */
import { mock } from 'bun:test';
import * as ffi from 'bun:ffi';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const mode = process.argv[2];
const actualCC = ffi.cc;
let custodyCompiles = 0, launchCompiles = 0, filesystem: bigint | null = null;
mock.module('bun:ffi', () => ({ ...ffi, cc(options: Parameters<typeof actualCC>[0]) {
  const custody = 'sams_fd_cloexec' in options.symbols;
  const launch = 'sams_launch_pipe' in options.symbols;
  if (custody && ++custodyCompiles === 1 && mode === 'custody') throw new Error('one transient custody compile');
  if (launch && ++launchCompiles === 1 && mode === 'launch') throw new Error('one transient launch compile');
  const compiled = actualCC(options);
  if (custody && mode === 'qualification') return { ...compiled, symbols: { ...compiled.symbols,
    sams_filesystem_type: (fd: number) => filesystem ??
      (compiled.symbols.sams_filesystem_type as unknown as (value: number) => bigint)(fd) } };
  return compiled;
} }));
const nativeModule = await import('../../../src/embedding/broker/ffi-linux.js');
const launchModule = await import('../../../src/embedding/broker/ffi-linux-launch.js');
if (custodyCompiles !== 0 || launchCompiles !== 0) throw new Error('native compilation occurred during module evaluation');
const check = (value: boolean, message: string) => { if (!value) throw new Error(message); };
if (mode === 'custody') {
  let failed = false;
  try { nativeModule.linuxNative.parentPid(); } catch { failed = true; }
  check(failed, 'first custody compile did not fail');
  const again = await import('../../../src/embedding/broker/ffi-linux.js');
  check(again.linuxNative === nativeModule.linuxNative, 'cached module identity changed');
  check(again.linuxNative.parentPid() === process.ppid && again.linuxNative.parentPid() === process.ppid, 'same-process custody recovery failed');
  check(Number(custodyCompiles) === 2, 'successful custody binding was not cached');
} else if (mode === 'launch') {
  let failed = false;
  try { launchModule.createLinuxLaunchPipe(); } catch { failed = true; }
  check(failed, 'first launch compile did not fail');
  const again = await import('../../../src/embedding/broker/ffi-linux-launch.js');
  check(again.createLinuxLaunchPipe === launchModule.createLinuxLaunchPipe, 'launch module identity changed');
  for (let i = 0; i < 2; i++) {
    const pipe = again.createLinuxLaunchPipe();
    check(nativeModule.linuxNative.descriptorFlags(pipe.reader) > 0, 'actual pipe descriptor absent');
    pipe.commit();
    pipe.closeReader(); pipe.closeWriter();
  }
  check(Number(custodyCompiles) === 1 && Number(launchCompiles) === 2, 'successful launch binding was not cached');
} else if (mode === 'qualification') {
  const { composeProductionBroker } = await import('../../../src/embedding/broker/production.js');
  const { linuxRuntimeQualificationRetryable, qualifyLinuxRuntime } = await import('../../../src/embedding/broker/linux-ownership.js');
  const modelsRoot = mkdtempSync(join(process.env.TMPDIR!, 'audit-fake-cache-'));
  for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
    const path = join(modelsRoot, 'nomic-ai/nomic-embed-text-v1.5', file);
    mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'audit metadata only, never loaded');
  }
  const compose = () => composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot });
  const observations: Array<{ filesystem: string; retryable: boolean }> = [];
  // NFS (0x6969) is the positive unsupported type: btrfs and xfs are now qualified (below).
  for (const [kind, retryable] of [[0x6969n, false], [-13n, false], [-4n, true], [-12n, true]] as const) {
    filesystem = kind;
    const result = compose();
    check(!result.ok && 'startupDetail' in result, 'qualification did not reach current provider detail');
    if (!result.ok && 'startupDetail' in result) {
      check(result.startupDetail.retryable === retryable, 'qualification retryability mismatch');
      observations.push({ filesystem: String(kind), retryable: result.startupDetail.retryable });
    }
  }
  for (const code of ['EACCES', 'EPERM', 'EROFS']) check(!linuxRuntimeQualificationRetryable(Object.assign(new Error('permission'), { code })), 'permission classified transient');
  for (const code of ['EINTR', 'EMFILE', 'ENOMEM']) check(linuxRuntimeQualificationRetryable(Object.assign(new Error('transient'), { code })), 'resource observation classified definitive');
  const admitted: string[] = [];
  for (const kind of [0x58465342n, 0x9123683en]) { // xfs, btrfs
    filesystem = kind;
    const result = compose();
    check(result.ok, `qualified filesystem ${kind.toString(16)} refused`);
    if (result.ok) { admitted.push(kind.toString(16)); await result.composition.client.close(); }
  }
  filesystem = null;
  const unsafe = mkdtempSync(join(process.env.TMPDIR!, 'audit-unsafe-directory-'));
  chmodSync(unsafe, 0o755);
  let denied = false;
  try { qualifyLinuxRuntime(unsafe); } catch (error) { denied = !linuxRuntimeQualificationRetryable(error); }
  finally { chmodSync(unsafe, 0o700); }
  check(denied, 'actual unsafe directory classified transient');
  check(linuxRuntimeQualificationRetryable(new Error('linux_filesystem_unqualified')), 'raw exception text became classification authority');
  const recovered = compose(); check(recovered.ok, 'qualified filesystem did not recover in same process');
  if (recovered.ok) await recovered.composition.client.close();
  console.log(JSON.stringify({ mode, observations, admitted, recovered: recovered.ok }));
} else throw new Error('unknown owned audit mode');
console.log(JSON.stringify({ schema: 'cp093.native-transient/1', mode, custodyCompiles, launchCompiles }));
