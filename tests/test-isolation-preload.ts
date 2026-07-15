import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIsolatedProcessEnvironment, createIsolationLayout } from './isolation/harness.js';

// Bun loads this file before every test module. The root is always created by
// this process under the real OS temp directory; ambient path controls are not
// accepted as authority.
const systemTemp = realpathSync.native(tmpdir());
const layout = createIsolationLayout(mkdtempSync(join(systemTemp, 'sams-test-process-')));
const isolated = buildIsolatedProcessEnvironment(layout, process.env);

for (const key of Object.keys(process.env)) {
  if (!(key in isolated)) delete process.env[key];
}
for (const [key, value] of Object.entries(isolated)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

process.on('exit', () => {
  try {
    rmSync(layout.root, { recursive: true, force: true });
  } catch (error) {
    console.error('Unable to remove disposable SAMS test root', error);
    process.exitCode = 97;
  }
});
