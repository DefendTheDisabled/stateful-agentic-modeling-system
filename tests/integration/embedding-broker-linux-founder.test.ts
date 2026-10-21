import { test } from 'bun:test';
if (process.platform === 'linux') await import('./embedding-broker-linux-founder.linux.js');
else test.skip('CP093 actual founder commit boundaries require Linux', () => {});
