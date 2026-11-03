/** Model-free native backlog=1 listener for the REAL Bun node:net client.
 * Bun 1.3.14's server shim did not honor the test's requested tiny backlog;
 * using the kernel boundary avoids assuming that optional server feature.
 */
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { readLinuxIdentity, readLinuxScope, writePrivateLinuxRecord } from '../../../src/embedding/broker/linux-ownership.js';
const [directory, endpoint] = process.argv.slice(2);
const native = dlopen('libc.so.6', {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});
const address = Buffer.alloc(110), path = Buffer.from(endpoint!);
if (path.length > 107) throw new Error('owned Unix path too long');
address.writeUInt16LE(1, 0); path.copy(address, 2);
const fd = native.symbols.socket(1, 1 | 0x80000, 0); // AF_UNIX, STREAM | CLOEXEC
if (fd < 0 || native.symbols.bind(fd, ptr(address), path.length + 3) !== 0 || native.symbols.listen(fd, 1) !== 0) throw new Error('owned listener qualification failed');
chmodSync(endpoint!, 0o600);
writePrivateLinuxRecord(join(directory!, 'cp093-backlog-ready'), { self: readLinuxIdentity(process.pid, readLinuxScope()) }, 1024);
setInterval(() => {}, 1000); // no accept: only this test controller releases/kills the listener
