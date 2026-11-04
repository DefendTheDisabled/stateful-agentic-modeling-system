import { expect, test } from 'bun:test';
if (process.platform === 'linux') {
  const { custodyCheck } = await import('../fixtures/cp121-custody-checks.linux.js');
  for (const which of ['ack-race', 'publication-race', 'go-race', 'commit-race', 'delayed', 'late', 'unknown',
    'retire-race', 'retired', 'confusables', 'repair', 'repair-null', 'repair-later',
    'cpu-deadline', 'slow-death', 'repair-slow', 'outer', 'outer-no-server']) {
    test(`CP121 actual /2 custody: ${which}`, async () => { await custodyCheck(which); expect(true).toBe(true); }, 15000);
  }
} else test.skip('CP121 /2 custody needs real Linux pidfd/guards; not a Windows pass', () => {});
