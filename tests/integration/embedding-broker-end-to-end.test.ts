// CP-stm-092 P8: keep the Windows FFI body behind a platform-only wrapper.
import { test } from 'bun:test';
if (process.platform !== 'win32') {
  test.skip('embedding-broker-end-to-end: Windows-only (loads Windows FFI)', () => {});
} else {
  await import('./embedding-broker-end-to-end.win32.js');
}
