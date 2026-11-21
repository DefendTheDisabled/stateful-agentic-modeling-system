import { buildIsolatedProcessEnvironment, createIsolationLayout, PROTECTED_ENV_KEYS } from './isolation/harness.js';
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
// CP-stm-107 M2b: confirm the launch, never repair it. A Worker (Bun 1.3.14) reads the environment the OS gave this
// process, so the assignments below cannot reach it: a launch that did not carry the supervised roots is refused
// here, before any test module loads. An empty value counts as unset.
const drift = PROTECTED_ENV_KEYS.filter(key => key !== SUPERVISOR_DESCRIPTOR_ENV
  && (process.env[key] ?? '') !== (isolated[key] ?? ''));
if (drift.length > 0) {
  throw new Error(`SAMS test launch environment differs from the supervised layout for: ${drift.join(', ')}; the isolated roots must be in the spawn environment, not assigned after launch`);
}

for (const key of Object.keys(process.env)) {
  if (!(key in isolated)) delete process.env[key];
}
for (const [key, value] of Object.entries(isolated)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
