// CP-stm-092 P8 (C6): this file's tests load the Windows FFI layer
// (`ffi-win32.ts` opens kernel32 at module load), so on any other platform
// the file would fail at import and register none of its tests. The bodies
// live verbatim in `./embedding-broker-lifecycle-process.win32.ts`, imported only on Windows. A
// `*.win32.ts` file is not matched by Bun's test glob; the `.js`
// specifier resolves to the `.ts` source (`allowImportingTsExtensions` is off).
import { test } from 'bun:test';

if (process.platform !== 'win32') {
  test.skip('embedding-broker-lifecycle-process: Windows-only (loads Windows FFI)', () => {});
} else {
  await import('./embedding-broker-lifecycle-process.win32.js');
}
