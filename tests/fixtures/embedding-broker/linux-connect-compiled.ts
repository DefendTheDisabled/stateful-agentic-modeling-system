/** Compiled-host Bun-mode witness leg; no model/election or live input. */
import { readlinkSync } from 'node:fs';
import { productionConnect } from '../../../src/embedding/broker/production.js';
import { linuxConnectIsUnreachable } from '../../../src/embedding/broker/ffi-linux-connect.js';
let code: string | undefined;
try { const socket = await productionConnect(process.argv[2]); socket.destroy(); code = 'unexpected_connection'; }
catch (error) { code = (error as NodeJS.ErrnoException).code; }
if (code !== 'ENOENT' || !linuxConnectIsUnreachable(process.argv[2])) throw new Error('compiled host failed native witness');
console.log(JSON.stringify({ schema: 'cp093.connect-compiled/1', code, platform: process.platform,
  arch: process.arch, bun: Bun.version, pid: process.pid, executable: readlinkSync('/proc/self/exe'),
  scope: 'actual owned compiled host, native CC and absence witness; no model' }));
