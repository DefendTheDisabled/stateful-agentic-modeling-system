/** Explicit GPU-lock-only regressions, launched by run.ts into an owned root.
 * Never imported by ordinary Full. Uses only the caller's disposable DB copy. */
import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeClient } from './client.js';
import { readJob, output, runRoot, within } from './owned.js';
import { scanShape, shapeAdmission } from './metrics.js';

const job = readJob(process.argv[2]!);
assert.equal(process.env.CP106_NATIVE_ADMISSION, job.hold, 'fresh operator-supplied native admission required');
assert.equal(job.mode, 'gpu'); assert(['idle_bulk', 'idle_retire'].includes(job.arm));
assert.equal(resolve(job.sourceRoot), resolve(import.meta.dir, '../../..'));
const context = await makeClient(job, true, job.arm === 'idle_retire' ? 15_000 : undefined);
const provider = context.providers.background, client = context.client as any;
let db: Database | null = null;
const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
const valid = (result: any, count: number) => {
  assert.equal(result.vectors.length, count);
  assert(result.vectors.every((v: Float32Array | null) => v !== null));
  assert(result.bindings.every((b: string) => b === 'webgpu/fp16'));
  assert(shapeAdmission(scanShape(result.vectors, result.vectors, 768)).pass);
};
try {
  const warm = await provider.embedDocumentAttributed('CP106 owned idle-regression warmup');
  assert(warm.vector && warm.binding === 'webgpu/fp16');
  const generation = client.validatedGeneration(); assert(generation);
  if (job.arm === 'idle_bulk') {
    assert.equal(client.deps.autoStart.idleShutdownMs, 300_000);
    const load = (root: string, file: string): Promise<any> => import(pathToFileURL(join(root, file)).href);
    const database = await load(job.sourceRoot, 'src/core/database.ts');
    db = new Database(within(job.root, join(job.root, 'sams.db')), { readwrite: true, create: false });
    assert(database.loadExtensions(db).vecLoaded); database.applyConnectionPragmas(db);
    const lower = await load(job.controlSourceRoot!, 'src/core/migrations.ts');
    const schema = await load(job.controlSourceRoot!, 'src/core/schema.ts');
    const stamps = () => db!.query('SELECT version,name FROM schema_migrations ORDER BY version').all();
    const manifest = lower.getMigrationManifest();
    assert.deepEqual(stamps(), manifest.slice(0, stamps().length));
    schema.ensureIndexTables(db, { vecLoaded: true }); assert(lower.runMigrations(db).success);
    assert.deepEqual(stamps(), manifest);
    const migration = await load(job.sourceRoot, 'src/core/migrations.ts');
    const migrated = migration.runMigrations(db); assert(migrated.success); assert.deepEqual(migrated.applied, [18]);
    let first: Record<string, unknown> | null = null;
    const original = provider.embedDocumentBatchAttributed.bind(provider);
    provider.embedDocumentBatchAttributed = async (texts: string[]) => {
      if (first === null) {
        const before = performance.now(); block(); const synchronousGapMs = performance.now() - before;
        const result = await original(texts); valid(result, 32);
        first = { items: texts.length, synchronousGapMs,
          generationBefore: generation, generationAfter: client.validatedGeneration(), binding: result.bindings[0] };
        return result;
      }
      return original(texts);
    };
    const { runVectorCurrencyJob } = await load(job.sourceRoot, 'src/lifecycle/vector-currency.ts');
    const result = await runVectorCurrencyJob(db, provider, { maxBatches: 0, batchSize: 32, signal: AbortSignal.timeout(180_000) });
    assert(first); assert.equal(result.checkedCohorts, 2); assert.equal(result.failed, 0);
    assert.equal(client.validatedGeneration(), generation, 'normal idle window must not retire during bulk preparation');
    assert.deepEqual(db.query('PRAGMA quick_check').all(), [{ quick_check: 'ok' }]);
    output(job, 'idle.json', { arm: job.arm, first, result, availability: context.availability,
      scope: 'both real-copy legacy cohorts checked; state refresh intentionally skipped by maxBatches:0' });
  } else {
    const exchanges: Array<{ generation: string | null; kind: string }> = [];
    const exchange = client.exchange.bind(client);
    client.exchange = async (connection: any, ...args: any[]) => {
      const result = await exchange(connection, ...args);
      exchanges.push({ generation: connection.validatedGeneration, kind: result.kind }); return result;
    };
    block(); // Parent cannot process close callbacks; the owned supervisor can retire.
    assert.equal(client.connection?.phase, 'ready', 'test must reach stale cached READY');
    const registered = readFileSync(join(runRoot(job), 'registered.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert(registered.some(row => row.kind === 'supervisor_exit' && row.code === 0), 'ordinary idle exit must precede dispatch');
    const result = await provider.embedDocumentBatchAttributed(Array.from({ length: 32 }, (_, i) => `CP106 owned idle retry ${i}`));
    valid(result, 32);
    assert.deepEqual(exchanges.map(value => value.kind), ['closed', 'ok']);
    assert.notEqual(client.validatedGeneration(), generation, 'retry must validate the successor generation');
    assert.equal(context.availability.length, 0, 'self-recovered loss must not publish a false outage');
    output(job, 'idle.json', { arm: job.arm, generationBefore: generation, generationAfter: client.validatedGeneration(),
      exchanges, items: result.vectors.length, binding: result.bindings[0], availability: context.availability });
  }
} finally { db?.close(); await context.close(); }
