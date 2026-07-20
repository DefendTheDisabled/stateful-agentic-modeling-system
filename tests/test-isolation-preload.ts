import { buildIsolatedProcessEnvironment, createIsolationLayout } from './isolation/harness.js';
import {
  SUPERVISOR_DESCRIPTOR_ENV,
  validateSupervisorDescriptor,
} from './isolation/supervision.js';

// Bun loads this file before every test module. The external supervisor owns
// the exact root; this child only validates that contract and installs CP-061's
// existing spatial isolation layout.
const supervisedRun = validateSupervisorDescriptor(process.env[SUPERVISOR_DESCRIPTOR_ENV]);
const layout = createIsolationLayout(supervisedRun.exactRoot);
if (layout.root !== supervisedRun.exactRoot) {
  throw new Error('SAMS test isolation layout did not preserve the supervised exact root');
}
const isolated = buildIsolatedProcessEnvironment(layout, process.env);

for (const key of Object.keys(process.env)) {
  if (!(key in isolated)) delete process.env[key];
}
for (const [key, value] of Object.entries(isolated)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
