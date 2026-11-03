/** CP-093 §3.5: model-free tests still perform real Linux guard/admission/GO.
 * Windows keeps the original release frame. This parent owns the child; no
 * platform guard is stubbed or installed in the test process.
 */
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { getCurrentIsolationLayout } from '../../isolation/harness.js';
import { FrameReader, encodeRequestFrame } from '../../../src/embedding/broker/framing.js';
import { encodeWorkerRelease } from '../../../src/embedding/broker/protocol.js';

export async function releaseTestWorker(child: {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly stdin: { write(bytes: Uint8Array): unknown; flush(): unknown };
  kill(): unknown;
}, generation: string): Promise<void> {
  if (process.platform !== 'linux') {
    child.stdin.write(encodeRequestFrame(encodeWorkerRelease(generation)));
    await child.stdin.flush();
    return;
  }
  const { LinuxCustody, LinuxChannel } = await import('../../../src/embedding/broker/adapter-linux.js');
  const { qualifyLinuxRuntime, readLinuxIdentity, writePrivateLinuxRecord,
    LINUX_OWNERSHIP_SCHEMA, LINUX_GUARD_POLICY } = await import('../../../src/embedding/broker/linux-ownership.js');
  const runtime = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'model-free-parent-')));
  const custody = new LinuxCustody(runtime.runtimeDirectory);
  const self = readLinuxIdentity(process.pid, runtime.scope);
  if (!self) throw new Error('test parent identity unavailable');
  writePrivateLinuxRecord(join(runtime.runtimeDirectory, 'linux-ownership'), { ...runtime.scope,
    schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: runtime.realmId,
    supervisor: self, supervisorGeneration: 1, endpoint: new LinuxChannel(custody).freshEndpointName(),
    worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'admitting' }, 4096);
  custody.beginWorkerAttempt(child.pid, generation);
  const reader = child.stdout.getReader(), frames = new FrameReader('response');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ack = await Promise.race([
      (async () => {
        for (;;) {
          const part = await reader.read();
          if (part.done) throw new Error('test worker exited before guard ACK');
          frames.push(part.value);
          const next = frames.next();
          if (next) {
            if (next.jsonBytes.byteLength > 2048 || next.payload?.length || frames.next()) throw new Error('invalid test guard frame');
            return JSON.parse(next.json) as unknown;
          }
        }
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('test guard ACK timeout')), 20_000); }),
    ]);
    const admitted = custody.admitWorkerGeneration(child.pid, generation, ack);
    if (!admitted) throw new Error('test worker guard/admission refused');
    void child.exited.then(() => admitted.dispose()).catch(() => { /* own exited-child handle cleanup */ });
    child.stdin.write(encodeRequestFrame(JSON.stringify(admitted.release)));
    await child.stdin.flush();
  } catch (error) {
    child.kill();
    await child.exited;
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    reader.releaseLock();
  }
}
