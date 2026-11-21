/** CP-stm-097 B T-BOOT runtime witness, run as a fresh process by tests/host/v2/p2-tools.test.ts so no other test
 * file can have loaded a setup module first: the composed v2 activation registers sams_model_setup without loading
 * any setup module; importing one afterwards flips the witness (positive control). Prints one JSON line. */
import { setup } from '../../../src/host/v2/server.js';
import { fixture } from '../../host/v2/p1-fixtures.js';
import { fakeHost } from '../../host/v2/fake-host.js';

const loaded = Symbol.for('sams.cp097b.setup.loaded');
const witness = () => (globalThis as Record<symbol, unknown>)[loaded] === true;
const f = fixture('cp097b-boot');
const host = fakeHost(f.directory);
const before = witness();
const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null });
const after = witness(), tool = host.tools.has('sams_model_setup'), tools = host.directTools().length;
await cleanup();
await import('../../../src/embedding/setup/catalog.js');
console.log(JSON.stringify({ before, after, tool, tools, control: witness() }));
process.exit(0);
