/** Admission evidence helper. Reads the frozen step-1 JSON, NEVER the model/bundle bytes or a live DB.
 * Usage: bun --no-env-file tests/fixtures/cp108-check-artifact-pins.ts <test-root-manifest.json>
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { QWEN3_8B_ARTIFACTS, type ModelArtifact } from '../../src/core/model-artifacts.js';

const path = process.argv[2];
if (!path) throw new Error('Frozen step-1 manifest path required');
const bytes = readFileSync(path);
const source = JSON.parse(bytes.toString('utf8'));
const relative = (p: string) => p.replaceAll('\\', '/').split('/M/')[1];
const expected: ModelArtifact[] = [
  ...source.copies.filter((f: { path: string }) => f.path.endsWith('Qwen3-Embedding-8B-Q8_0.gguf')),
  ...source.extracted,
].map((f: { path: string; bytes: number; sha256: string }) => ({ path: relative(f.path), bytes: f.bytes, sha256: f.sha256 }));
const canonical = (rows: readonly ModelArtifact[]) => JSON.stringify([...rows].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  .map(f => [f.path, f.bytes, f.sha256]));
const agrees = (rows: readonly ModelArtifact[]) => canonical(rows) === canonical(expected);
const pass = expected.length === 57 && agrees(QWEN3_8B_ARTIFACTS);
const confusable = QWEN3_8B_ARTIFACTS.map((f, i) => i ? f : { ...f, sha256: '0'.repeat(64) });
const controlRejected = !agrees(confusable);
console.log(JSON.stringify({ source: path, sourceSha256: createHash('sha256').update(bytes).digest('hex'),
  files: expected.length, exactPinsAgree: pass, sameShapeWrongHashRejected: controlRejected,
  pinnedManifestSha256: createHash('sha256').update(canonical(QWEN3_8B_ARTIFACTS)).digest('hex'),
  status: pass && controlRejected ? 'PASS' : 'FAIL' }, null, 2));
if (!pass || !controlRejected) process.exitCode = 1;
