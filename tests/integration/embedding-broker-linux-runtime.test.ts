import { test } from 'bun:test';
if (process.platform === 'linux') await import('./embedding-broker-linux-runtime.linux.js');
else test.skip('CP-stm-093 Linux real-CPU runtime requires Linux', () => {});
