/**
 * SAMS-01: make a broker runtime folder `R` the way SAMS does, before a test writes into it.
 *
 * The Windows broker uses an existing `R` only if SAMS made it private, and never re-permissions
 * one it finds. A fixture that pre-creates `R` with a plain `mkdirSync` and then writes records
 * into it therefore describes a folder production would refuse; on Windows this creates `R` with
 * SAMS's own creation path instead (call it first: an existing `R` must already qualify, and this
 * throws if it does not). Linux keeps the plain folder, whose qualification its own adapter performs.
 */
import { mkdirSync } from 'node:fs';

export function makeRuntimeFolder(dir: string): string {
  if (process.platform === 'win32') {
    (require('../../src/embedding/broker/adapter-win32.js') as typeof import('../../src/embedding/broker/adapter-win32.js'))
      .prepareRuntimeDirectoryForRecords(dir);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}
