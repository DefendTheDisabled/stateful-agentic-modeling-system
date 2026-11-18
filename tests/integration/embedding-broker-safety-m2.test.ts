import { test } from 'bun:test';
if (process.platform === 'win32') await import('./embedding-broker-safety-m2.win32.js');
else test.skip('M2 Windows atomic custody', () => {});
