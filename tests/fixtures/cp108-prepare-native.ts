/** Admission utility: hash the real pinned closure into an explicitly supplied, owned receipt.
 * Does not launch a process or write the immutable input model root.
 */
import { isAbsolute } from 'node:path';
import { prepareModelArtifacts } from '../../src/core/model-artifacts.js';
const [modelsRoot, receiptPath] = process.argv.slice(2);
if (!modelsRoot || !receiptPath || !isAbsolute(modelsRoot) || !isAbsolute(receiptPath)) throw new Error('CP108_EXPLICIT_ROOT_RECEIPT_REQUIRED');
const result = await prepareModelArtifacts(modelsRoot, { receiptPath });
if (!result.ok) { console.log(JSON.stringify({ ok: false, reason: result.reason })); process.exit(1); }
console.log(JSON.stringify({ ok: true, files: result.receipt.files.length, rehashed: result.rehashed }));
