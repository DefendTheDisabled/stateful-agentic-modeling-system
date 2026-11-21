/** CP-stm-097 T-FETCH-6 at the job boundary: one whole install job — claim, job record, staging, the real downloadVerified,
 * verification, placement — in a fresh process whose start environment carries HTTPS_PROXY (with a credential) and
 * NODE_EXTRA_CA_CERTS (the fixture CA). There is no `download` seam and no `tls` option: what the job does with the proxy
 * is what the service would do. Prints the final job record as one JSON line.
 * Arguments: url bytes sha256 modelsRoot runtimeRoot. */
import type { SetupOption } from '../../../src/embedding/setup/catalog.js';
import { startInstall } from '../../../src/embedding/setup/install.js';
import type { PlannedOption } from '../../../src/embedding/setup/plan.js';

const [url, bytes, sha256, modelsRoot, runtimeRoot] = process.argv.slice(2) as [string, string, string, string, string];
// The smallest real option: one model file placed at its pinned path, no engine, no detection, no receipt.
const option = { id: 'nomic-cpu', kind: 'nomic', engine: null, nomicBinding: 'cpu/q8',
  models: [{ artifact: { path: 'x/file.bin', bytes: Number(bytes), sha256 }, url, name: 'file.bin' }] } as unknown as SetupOption;
const planned = { id: option.id, option, outcome: 'runs_by_default', edits: [], notes: [], install: { state: 'absent', files: [], missingBytes: 0 },
  downloadBytes: 0, diskBytes: 0, requiredFreeBytes: 0 } as unknown as PlannedOption;
try {
  const started = await startInstall({ option, platform: process.platform as 'win32' | 'linux', modelsRoot, runtimeRoot, environment: {}, planned, replan: async () => planned });
  if (started.kind !== 'started') { console.log(JSON.stringify({ refused: started.kind })); process.exit(2); }
  console.log(JSON.stringify({ record: await started.job.done }));
  process.exit(0);
} catch (error) {
  console.log(JSON.stringify({ thrown: String((error as Error)?.name ?? 'error'), text: String(error), stack: String((error as Error)?.stack) }));
  process.exit(1);
}
