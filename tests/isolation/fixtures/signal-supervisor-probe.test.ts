import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getCurrentIsolationLayout } from '../harness.js';

test('CP064_SIGNAL supervised termination probe', async () => {
  if (process.env.SAMS_TEST_SIGNAL_FIXTURE !== '1') {
    expect(true).toBe(true);
    return;
  }

  const layout = getCurrentIsolationLayout();
  const marker = join(layout.root, '.sams-test-run.json');
  console.log(`SAMS_TEST_SIGNAL_READY ${JSON.stringify({
    root: layout.root,
    marker,
    markerPresent: existsSync(marker),
    childPid: process.pid,
    supervisorPid: process.ppid,
  })}`);

  // This controlled fixture is terminated by the real package supervisor test.
  // It does not claim native Ctrl+C/Ctrl+Break or process-group behavior.
  await new Promise<void>(() => {});
});
