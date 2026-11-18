// Author: Partner-GPT 2026-10-25T03:02-05:00 — tiny synthetic native smoke; no downloads.
// Template: materialized beneath packet/src without changing baseline SAMS source.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openInternal, loadExtensions } from '../core/database.js';
import { record } from './realm.js';

// An in-memory ONNX Identity graph, encoded here rather than fetched from a model repository.
// Protobuf field numbers: Model{ir_version:1,graph:7,opset_import:8}; Graph{node:1,name:2,input:11,output:12}.
function identityModel() {
  const varint = (n: number): number[] => {
    const bytes: number[] = [];
    do { bytes.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n);
    return bytes;
  };
  const integer = (tag: number, value: number) => [...varint(tag * 8), ...varint(value)];
  const field = (tag: number, value: number[] | string) => {
    const bytes = typeof value === 'string' ? [...Buffer.from(value)] : value;
    return [...varint(tag * 8 + 2), ...varint(bytes.length), ...bytes];
  };
  const info = (name: string) => [
    ...field(1, name), ...field(2, field(1, [
      ...integer(1, 1), ...field(2, field(1, integer(1, 1))),
    ])),
  ];
  const node = [...field(1, 'x'), ...field(2, 'y'), ...field(4, 'Identity')];
  const graph = [...field(1, node), ...field(2, 'sams-spike'), ...field(11, info('x')), ...field(12, info('y'))];
  return Uint8Array.from([...integer(1, 9), ...field(7, graph), ...field(8, integer(2, 13))]);
}

export async function nativeSmoke(directory: string) {
  const packetRoot = resolve(import.meta.dir, '../..');
  const resolvedDependencies = Object.fromEntries(['@huggingface/transformers', 'onnxruntime-node', 'sqlite-vec', 'zod', 'gray-matter'].map((name) => [name, Bun.resolveSync(name, import.meta.dir)]));
  for (const [name, file] of Object.entries(resolvedDependencies)) {
    if (!resolve(file).toLowerCase().startsWith(join(packetRoot, 'node_modules').toLowerCase() + '\\')) throw new Error(`Dependency escaped packet: ${name}: ${file}`);
  }
  const state = join(directory, '.state');
  mkdirSync(state, { recursive: true });
  const db = openInternal(join(state, 'sams-spike-native.db'));
  const bad = openInternal(join(state, 'sams-spike-broken-extension.db'));
  const began = performance.now();
  try {
    const extension = loadExtensions(db);
    if (!extension.vecLoaded) throw new Error('SAMS loadExtensions returned vecLoaded:false');
    db.exec('DROP TABLE IF EXISTS spike_fts; CREATE VIRTUAL TABLE spike_fts USING fts5(body)');
    db.query('INSERT INTO spike_fts(rowid,body) VALUES (?,?)').run(1, 'CP107 discriminating needle');
    db.query('INSERT INTO spike_fts(rowid,body) VALUES (?,?)').run(2, 'CP107 unrelated needling');
    const fts = db.query("SELECT rowid FROM spike_fts WHERE spike_fts MATCH 'needle'").all();
    if (JSON.stringify(fts) !== '[{"rowid":1}]') throw new Error('FTS5 positive/distractor mismatch');
    db.exec('DROP TABLE IF EXISTS spike_vec; CREATE VIRTUAL TABLE spike_vec USING vec0(embedding float[3])');
    db.query('INSERT INTO spike_vec(rowid,embedding) VALUES (?,?)').run(11, '[1,0,0]');
    db.query('INSERT INTO spike_vec(rowid,embedding) VALUES (?,?)').run(22, '[0,1,0]');
    const knn = db.query('SELECT rowid,distance FROM spike_vec WHERE embedding MATCH ? AND k = 1 ORDER BY distance')
      .all('[1,0,0]') as Array<{ rowid: number; distance: number }>;
    if (knn.length !== 1 || knn[0].rowid !== 11 || knn[0].distance !== 0) throw new Error('vec0 KNN mismatch');
    const sqliteVec = require('sqlite-vec');
    const extensionPath = sqliteVec.getLoadablePath();
    const original = bad.loadExtension.bind(bad);
    let brokenPath = '';
    bad.loadExtension = ((file: string) => {
      brokenPath = file + '.cp107-deliberately-missing';
      return original(brokenPath);
    }) as typeof bad.loadExtension;
    const broken = loadExtensions(bad);
    let brokenError = '';
    try { bad.exec('CREATE VIRTUAL TABLE must_not_work USING vec0(embedding float[3])'); }
    catch (error) { brokenError = String(error); }
    if (broken.vecLoaded || !brokenError.includes('no such module')) throw new Error('Broken-extension control falsely succeeded');
    const sqlite = db.query('SELECT sqlite_version() AS sqlite, vec_version() AS vec').get();
    record('native-sqlite', { directory, sqlite, extension, extensionPath, fts, knn, negative: { brokenPath, ...broken, error: brokenError } });
    const transformersStart = performance.now();
    const transformers = await import('@huggingface/transformers');
    const transformersMs = performance.now() - transformersStart;
    record('native-transformers', { directory, importMs: transformersMs, resolved: resolvedDependencies['@huggingface/transformers'] });
    const ortStart = performance.now();
    const ort = await import('onnxruntime-node');
    const session = await ort.InferenceSession.create(identityModel(), { executionProviders: ['cpu'] });
    let output: number[];
    try {
      const result = await session.run({ x: new ort.Tensor('float32', new Float32Array([7]), [1]) });
      output = Array.from(result.y.data as Float32Array);
      if (JSON.stringify(output) !== '[7]') throw new Error('Native ONNX Identity mismatch');
    } finally { await session.release(); }
    record('native-onnx', { directory, output });
    return {
      sqlite, extension, extensionPath, fts, knn, resolvedDependencies,
      negative: { brokenPath, ...broken, error: brokenError },
      dependencyVersions: Object.fromEntries(['@huggingface/transformers', 'onnxruntime-node', 'sqlite-vec', 'zod'].map((name) => [name, JSON.parse(readFileSync(join(import.meta.dir, '../../node_modules', name, 'package.json'), 'utf8')).version])),
      transformers: {
        resolved: Bun.resolveSync('@huggingface/transformers', import.meta.dir),
        version: transformers.env.version, backends: Object.keys(transformers.env.backends),
        importMs: transformersMs,
      },
      onnx: { resolved: Bun.resolveSync('onnxruntime-node', import.meta.dir), output, initAndRunMs: performance.now() - ortStart },
      nativeTotalMs: performance.now() - began,
    };
  } finally { bad.close(); db.close(); }
}
