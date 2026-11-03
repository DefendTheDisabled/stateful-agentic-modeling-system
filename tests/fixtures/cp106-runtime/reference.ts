/** CPU fp32 DIAGNOSTIC REFERENCE ONLY. No EmbeddingProvider, project DB or
 * storeVector is used; vectors stay in the owned test evidence directory. */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJob, assertPrivateEnvironment, output } from './owned.js';
const job = readJob(process.argv[2]!); assertPrivateEnvironment(job);
assert.equal(process.env.CP106_NATIVE_ADMISSION, job.hold);
const selected = JSON.parse(readFileSync(join(job.root, 'inputs', 'selection.json'), 'utf8'));
const tf = await import(pathToFileURL(join(job.sourceRoot, 'node_modules/@huggingface/transformers/dist/transformers.node.mjs')).href);
tf.env.allowRemoteModels = false; tf.env.allowLocalModels = true;
tf.env.cacheDir = join(job.root, 'reference-cache');
const model = join(job.root, 'models', 'nomic-ai', 'nomic-embed-text-v1.5');
const pipeline = await tf.pipeline('feature-extraction', model, { device: 'cpu', dtype: 'fp32', local_files_only: true });
// Literal incumbent preparation, base-compatible. The candidate tp1 module has
// a separate preservation control; no newer product code is injected into base.
const clean = (text: string) => text.substring(0, 2048).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
const encode = (data: ArrayLike<number>) => Buffer.from(new Float32Array(data).buffer).toString('base64');
const documents: string[] = [], queries: string[] = [];
for (const d of selected.documents) documents.push(encode((await pipeline('search_document: ' + clean(d.text), { pooling: 'mean', normalize: true })).data));
for (const q of selected.queries) queries.push(encode((await pipeline('search_query: ' + clean(q.text), { pooling: 'mean', normalize: true })).data));
output(job, 'cpu-fp32-reference.json', { scope: 'diagnostic only, never a GPU project vector', documents, queries });
process.exit(0); // Native model teardown is bounded by this owned process lifetime.
