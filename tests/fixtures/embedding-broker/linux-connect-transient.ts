/** Isolated loader/CC fault control. No model, election, live input or permanent mock. */
import { mock } from 'bun:test';
import * as ffi from 'bun:ffi';
import { productionConnect } from '../../../src/embedding/broker/production.js';
const actualCC = ffi.cc;
let witnessCompiles = 0;
const replacement = { ...ffi, cc(options: Parameters<typeof actualCC>[0]) {
  if (String(options.source).endsWith('linux-connect-native.c') && ++witnessCompiles === 1) {
    throw new Error('one transient owned-fixture compiler refusal');
  }
  return actualCC(options);
} };
mock.module('bun:ffi', () => replacement);
const codes: (string | undefined)[] = [];
for (let i = 0; i < 3; i++) {
  try { const socket = await productionConnect(process.argv[2]); socket.destroy(); codes.push('unexpected_connection'); }
  catch (error) { codes.push((error as NodeJS.ErrnoException).code); }
}
if (JSON.stringify(codes) !== JSON.stringify(['ENOSYS', 'ENOENT', 'ENOENT']) || witnessCompiles !== 2) {
  throw new Error(`transient witness control failed: ${JSON.stringify({ codes, witnessCompiles })}`);
}
console.log(JSON.stringify({ schema: 'cp093.connect-transient/1', codes, witnessCompiles,
  scope: 'one isolated mock of CC; actual native result/transport after recovery, no model or health event' }));
