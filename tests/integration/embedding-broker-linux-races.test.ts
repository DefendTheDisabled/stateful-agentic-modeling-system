import { test } from 'bun:test';
if (process.platform === 'linux') await import('./embedding-broker-linux-races.linux.js');
else test.skip('CP093 Linux CPU replacement/repair race gates require Linux', () => {});
