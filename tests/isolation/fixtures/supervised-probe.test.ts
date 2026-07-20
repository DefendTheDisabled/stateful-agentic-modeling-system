import { expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCurrentIsolationLayout } from '../harness.js';

function reportProbe(): void {
  const layout = getCurrentIsolationLayout();
  const marker = join(layout.root, '.sams-test-run.json');
  const payload = {
    root: layout.root,
    temp: realpathSync.native(tmpdir()),
    expectedTemp: realpathSync.native(layout.temp),
    argv: process.argv,
    execArgv: process.execArgv,
    bunArgv: Bun.argv,
    marker,
    markerPresent: existsSync(marker),
  };
  console.log(`SAMS_TEST_PROBE ${JSON.stringify(payload)}`);
}

test('CP064_FOCUSED supervised package probe', () => {
  reportProbe();
  const layout = getCurrentIsolationLayout();
  expect(realpathSync.native(tmpdir())).toBe(realpathSync.native(layout.temp));
});

test('CP064_OTHER ordinary package probe', () => {
  expect(true).toBe(true);
});
