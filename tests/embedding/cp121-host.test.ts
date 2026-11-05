import { expect, test } from 'bun:test';
import { hostCheck } from '../fixtures/cp121-host-checks.js';
for (const which of ['control', 'null', 'wrong-go', 'dead', 'reaped', 'ready', 'stopped', 'superseded',
  'late', 'publication-race', 'stop-race', 'terminate', 'unknown', 'clean-stop', 'unwind', 'refused-start', 'wrong-go-start']) {
  test.skipIf(process.platform !== 'linux')(`CP121 real host framing/custody contract: ${which}`, async () => {
    await hostCheck(which); expect(true).toBe(true);
  });
}
