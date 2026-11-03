import { installComposedSource } from '../cp121-composed-source.js';
const at = process.argv.indexOf('--cache-root');
if (at < 0) throw new Error('fixture needs actual supervisor cache-root contract');
installComposedSource(process.argv[at + 1]!);
await import('../../../src/embedding/broker/supervisor-main.js');
