// Native-asset packaging probe only. NOT compiled OpenCode acceptance.
import { prepareLinuxWorker } from '../../../src/embedding/broker/linux-bootstrap.js';
import { linuxNative } from '../../../src/embedding/broker/ffi-linux.js';
const guarded = prepareLinuxWorker();
if (!guarded.ok) {
  console.log(JSON.stringify({ ok: false, refusal: guarded.refusal }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, bun: Bun.version, platform: process.platform, arch: process.arch,
  schema: guarded.ack.schema, policy: guarded.ack.guardPolicy, core: linuxNative.coreIsOne(),
  nnp: linuxNative.noNewPrivileges(), parent: linuxNative.parentDeathSignal() }));
guarded.parent.close();
