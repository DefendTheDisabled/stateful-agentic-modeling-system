/** Prepared CPU/disk operation ONLY, under a fresh compatible ISC HOLD.
 * Copies one approved frozen DB/WAL/SHM unit, never opens its originals.
 * bun --no-env-file prepare.ts <owned-root> <owner> <hold> <models-source>
 * Asset paths are fixed whitelists; .env/credentials are never enumerated/read. */
import { strict as assert } from 'node:assert';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const [rootArg, owner, hold, modelsSource, additionalModelsSource] = process.argv.slice(2);
assert(rootArg && owner && /^\d+$/.test(hold ?? '') && modelsSource && isAbsolute(rootArg) && isAbsolute(modelsSource));
const root = resolve(rootArg);
assert.equal(JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8')).owner, owner);
const within = (p: string) => { const r = relative(root, resolve(p)); assert(!r.startsWith('..') && !isAbsolute(r)); return p; };
const hash = async (file: string) => {
  const h = createHash('sha256'); for await (const chunk of createReadStream(file)) h.update(chunk); return h.digest('hex');
};
const copied: Array<{ source: string; destination: string; bytes: number; sha256: string; action: string }> = [];
async function copy(source: string, destination: string) {
  within(destination);
  mkdirSync(join(destination, '..'), { recursive: true });
  const before = await hash(source), existed = existsSync(destination);
  if (!existed) copyFileSync(source, destination); // Never overwrite a prepared input.
  const after = await hash(destination); assert.equal(after, before);
  copied.push({ source, destination, bytes: statSync(destination).size, sha256: after,
    action: existed ? 'existing_identical_verified' : 'copied' });
}
const frozen = 'C:/Users/Sean/AppData/Local/Temp/opencode/relevance-parta-r70/backups/2026-10-23';
const manifest = JSON.parse(readFileSync(join(frozen, 'manifest.json'), 'utf8'));
const unit = manifest.sams.find((x: any) => x.project === 'state-model'); assert(unit);
const dbCopy = within(join(root, 'inputs', 'state-model-sams.db'));
for (const suffix of ['', '-wal', '-shm']) {
  const source = join(frozen, 'state-model-sams.db' + suffix);
  if (existsSync(source)) await copy(source, dbCopy + suffix);
}
assert.equal(copied[0]!.sha256, unit.sha256, 'frozen DB hash must match the retained manifest');
const modelFiles = ['config.json', 'tokenizer.json', 'tokenizer_config.json',
  'onnx/model.onnx', 'onnx/model_fp16.onnx', 'onnx/model_quantized.onnx'];
const modelSources = [modelsSource, ...(additionalModelsSource ? [additionalModelsSource] : [])];
const rejectedModels: Array<{ source: string; bytes: number; reason: string }> = [];
// Reference and broker closures must share EXACT config/tokenizer bytes. Do not
// silently combine a real reference with tiny synthetic public test metadata.
let additionalCompatible = true;
if (additionalModelsSource) {
  assert(isAbsolute(additionalModelsSource));
  for (const name of modelFiles.slice(0, 3)) {
    const other = join(additionalModelsSource, name);
    if (!existsSync(other) || await hash(other) !== await hash(join(modelsSource, name))) additionalCompatible = false;
  }
}
for (const file of modelFiles) {
  const selectedSource = modelSources.map((p, index) => ({ path: join(p, file), index })).find(p => existsSync(p.path));
  if (!selectedSource) continue;
  const source = selectedSource.path;
  if (selectedSource.index > 0 && !additionalCompatible) {
    rejectedModels.push({ source, bytes: statSync(source).size, reason: 'metadata_differs_from_fp32_reference' }); continue;
  }
  if (file.endsWith('.onnx') && statSync(source).size < 32 * 1024 * 1024) {
    rejectedModels.push({ source, bytes: statSync(source).size, reason: 'tiny_fixture_not_real_Nomic_payload' }); continue;
  }
  await copy(source, join(root, 'models', 'nomic-ai', 'nomic-embed-text-v1.5', file));
}
const missingModels = modelFiles.filter(f => !existsSync(join(root, 'models', 'nomic-ai', 'nomic-embed-text-v1.5', f)));
// Source schema says content and payload_json are TEXT. Assert the ACTUAL copied
// schema and value shape too; no guessed compressed/BLOB decoder.
const db = new Database(dbCopy, { readonly: true });
let selection: unknown;
try {
  for (const [table, column] of [['state_entries', 'content'], ['search_observations', 'payload_json']] as const) {
    const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>;
    assert.equal(columns.find(c => c.name === column)?.type.toUpperCase(), 'TEXT');
  }
  const rows = db.query(`SELECT id, content FROM state_entries WHERE invalid_at IS NULL ORDER BY id`).all() as Array<{ id: number; content: string }>;
  assert(rows.length >= 100 && rows.every(r => typeof r.content === 'string'));
  const chosen = Array.from({ length: 100 }, (_, i) => rows[Math.floor(i * rows.length / 100)]!);
  const extrema = [...rows].sort((a, b) => a.content.length - b.content.length || a.id - b.id);
  for (const [slot, row] of [[0, extrema[0]!], [1, extrema.at(-1)!]] as const) {
    if (!chosen.some(r => r.id === row.id)) chosen[slot] = row;
  }
  assert.equal(new Set(chosen.map(r => r.id)).size, 100);
  const documents = chosen
    .map(r => ({ id: `state-model:${r.id}`, text: r.content.substring(0, 2048), sourceUnits: r.content.length,
      sourceSha256: createHash('sha256').update(r.content).digest('hex') }));
  const observations = db.query(`SELECT observation_id, payload_version, payload_json FROM search_observations
    WHERE kind = 'search' ORDER BY event_seq`).all() as Array<{ observation_id: string; payload_version: number; payload_json: string }>;
  const queries: Array<{ id: string; text: string; payloadVersion: number }> = [], seen = new Set<string>();
  for (const row of observations) {
    // Payload versions 1-3 all carry request.values.query; version 3 (CP-stm-114) only adds JSON keys, no schema stamp.
    assert([1, 2, 3, 4, 5, 6].includes(row.payload_version) && typeof row.payload_json === 'string'); // 6: CP-stm-132, additive
    const value = JSON.parse(row.payload_json)?.request?.values?.query;
    if (typeof value === 'string' && value.trim() && !seen.has(value)) {
      seen.add(value); if (queries.length < 50) queries.push({ id: row.observation_id, text: value, payloadVersion: row.payload_version });
    }
  }
  assert.equal(queries.length, 50);
  selection = { source: 'approved frozen state-model DB/WAL/SHM copy', hold,
    selection: '100 evenly spaced current active IDs ascending with deterministic length extrema; first50 distinct nonempty production queries by event_seq',
    documents, queries, distinctProductionQueries: seen.size };
} finally { db.close(); }
const selectionPath = within(join(root, 'inputs', 'selection.json'));
writeFileSync(selectionPath, JSON.stringify(selection));
const negativeRoot = 'C:/ai-work/DTD/state-model/Artifacts_Agents/evidence/embedding-bakeoff/gate0/raw';
for (const file of ['gate0b-result.json', 'gate0b-batch-console.txt']) await copy(join(negativeRoot, file), join(root, 'inputs', file));
writeFileSync(join(root, 'inputs', 'preparation.json'), JSON.stringify({ owner, hold, copied, missingModels, rejectedModels, additionalCompatible,
  selection: { path: selectionPath, bytes: statSync(selectionPath).size, sha256: await hash(selectionPath) },
  policy: 'copies only; no original SQLite open; no model imports/inference; model.onnx is diagnostic CPUfp32 only' }, null, 2));
console.log(JSON.stringify({ prepared: true, files: copied.length, missingModels, selectionBytes: statSync(selectionPath).size }));
