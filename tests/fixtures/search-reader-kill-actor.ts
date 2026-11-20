/** T14 fixture: the owner process, not a production service or its launcher. */
import { Activation } from '../../src/host/v2/activation.js';
import { bindSearchReader } from '../../src/host/v2/search-reader.js';
import { getCurrentIsolationRoot } from '../isolation/harness.js';
import { isAbsolute, relative } from 'node:path';

const path = process.argv[2]!, rel = relative(getCurrentIsolationRoot(), path);
if (!rel || rel.startsWith('..') || isAbsolute(rel) || process.env.SAMS_TEST_PROCESS !== '1') throw new Error('isolated fixture required');
const owner = new Activation('kill-fixture');
await owner.run('tool:file_search', () => bindSearchReader(owner).read({ kind: 'test-hold',
  db: { path, route: 'file-peer' }, input: { projectId: 'fixture', ms: 20_000 } }, owner.abort.signal, () => {}));
