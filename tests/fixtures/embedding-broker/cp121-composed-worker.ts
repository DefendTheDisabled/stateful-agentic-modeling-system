import { installComposedSource } from '../cp121-composed-source.js';
const at = process.argv.indexOf('--models-root');
if (at < 0) throw new Error('fixture needs actual worker models-root contract');
installComposedSource(process.argv[at + 1]!);
try { await import('../../../src/embedding/broker/worker-llama.js'); }
catch (error) {
  require('node:fs').writeFileSync(require('node:path').join(process.argv[at + 1]!, 'cp121-worker-error'), String((error as Error)?.stack ?? error));
  throw error;
}
