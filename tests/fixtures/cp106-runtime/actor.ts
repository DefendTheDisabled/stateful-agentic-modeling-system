/** One owned native client process. Explicit fresh ISC admission is supplied in
 * job.hold by the launcher; NEVER an ordinary unguarded Full-suite import. */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeClient } from './client.js';
import { coldElectionTiming, cosine, scanShape, shapeAdmission } from './metrics.js';
import { readJob, output } from './owned.js';
import { faultArm } from './faults.js';

const job = readJob(process.argv[2]!);
assert.equal(process.env.CP106_NATIVE_ADMISSION, job.hold, 'explicit native admission marker required');
if (!['smoke', 'cold', 'parity'].includes(job.arm)) {
  try { await faultArm(job); process.exit(0); }
  catch (error) { output(job, 'failure.json', { errorClass: error instanceof Error ? error.name : 'non_error', arm: job.arm }); process.exit(1); }
}
const selected = JSON.parse(readFileSync(join(job.root, 'inputs', 'selection.json'), 'utf8'));
const context = await makeClient(job, job.arm === 'cold' || job.arm === 'smoke');
const fg = context.providers.foreground, bg = context.providers.background;
const vector = (v: Float32Array | null) => { assert(v && v.length === 768, 'real non-null 768-vector required'); return v; };
const encode = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
try {
  if (job.arm === 'cold' || job.arm === 'smoke') {
    const start = performance.now(), callStartedAtMs = Date.now();
    const v = vector(await fg.embedQuery(selected.queries[0].text));
    const firstVectorAtMs = Date.now(), wholeCallElapsedMs = performance.now() - start;
    const elected = JSON.parse(readFileSync(join(context.runtimeDirectory, 'diagnostics'), 'utf8'));
    assert.equal(elected.schema, 'sams.broker.diagnostics/1');
    assert.equal(elected.runtimeDirectory, context.runtimeDirectory);
    const timing = coldElectionTiming(callStartedAtMs, firstVectorAtMs, elected);
    const validity = shapeAdmission(scanShape([v], [v], 768)); assert(validity.pass);
    output(job, 'cold.json', { ...timing, wholeCallElapsedMs, validity, binding: context.client.servedBinding(),
      attributions: fg.lastProducedAttribution ?? null,
      runtimeFacts: context.observedRuntimeFacts(),
      scope: 'real elected generation issuance to first native vector; profile/interpreter qualification excluded; whole-call time separate; diagnostic waits120s',
      expectedProfile: context.expectedProfile, availability: context.availability });
  } else {
    const documents: Float32Array[] = [], queries: Float32Array[] = [];
    for (const d of selected.documents) documents.push(vector(await bg.embedDocument(d.text)));
    for (const q of selected.queries) queries.push(vector(await fg.embedQuery(q.text)));
    const scalarFacts = shapeAdmission(scanShape([...documents, ...queries], [...documents, ...queries], 768));
    assert(scalarFacts.pass, 'all scalar outputs finite, unit and dimension-correct');
    const shapes: unknown[] = [];
    const shortest = selected.documents.map((d: any, i: number) => [d.text.length, i]).sort((a: number[], b: number[]) => a[0]! - b[0]!)[0]![1]!;
    const longest = selected.documents.findIndex((d: any) => d.text.length === 2048);
    assert(longest >= 0 && selected.documents[shortest].text.length < 512, 'production selection must include short and2048-unit inputs');
    // State/files normally64, sessions32; 1/31/33 expose the worker32 boundary;
    // 128/129/257 exercise the public facade partition and ordered association.
    for (const count of [1, 31, 32, 33, 64, 128, 129, 257]) {
      const indices = Array.from({ length: count }, (_, i) => i === 0 ? shortest : i === 1 ? longest : (i * 17) % selected.documents.length);
      const texts = indices.map(i => selected.documents[i].text), expected = indices.map(i => documents[i]!);
      const started = performance.now();
      const actual = await bg.embedDocumentBatch(texts);
      const facts = scanShape(actual, expected, 768), admitted = shapeAdmission(facts);
      shapes.push({ count, indices, facts, admitted, elapsedMs: performance.now() - started });
      // Preserve failures rather than aborting the remaining shape observations.
    }
    const repeatCosines: number[] = [];
    for (let i = 0; i < documents.length; i++) repeatCosines.push(cosine(documents[i]!, vector(await bg.embedDocument(selected.documents[i].text))));
    for (let i = 0; i < queries.length; i++) repeatCosines.push(cosine(queries[i]!, vector(await fg.embedQuery(selected.queries[i].text))));
    output(job, 'parity-vectors.json', { mode: job.mode, documents: documents.map(encode), queries: queries.map(encode),
      expectedProfile: context.expectedProfile, lastProducedAttribution: fg.lastProducedAttribution ?? null,
      runtimeFacts: context.observedRuntimeFacts(),
      shapes, repeat: { n: repeatCosines.length, min: Math.min(...repeatCosines),
        pass: repeatCosines.every(c => Number.isFinite(c) && c >= 0.99999) }, availability: context.availability });
  }
} finally { await context.close(); }
