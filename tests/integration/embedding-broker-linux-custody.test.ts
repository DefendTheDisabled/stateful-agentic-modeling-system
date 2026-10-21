import { test } from 'bun:test';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  test.skip('embedding-broker-linux-custody: Linux x64 native core', () => {});
} else {
  await import('./embedding-broker-linux-custody.linux.js');
}
