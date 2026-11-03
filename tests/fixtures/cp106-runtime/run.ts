/** Explicit runtime launcher; never auto-discovered by the ordinary test suite.
 * Fresh ISC START/RELEASE is the operator's duty. job.hold is evidence, not a
 * self-authorizing permission. --reference runs the diagnostic CPUfp32 child. */
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { childEnvironment, output, readJob, receipt, runRoot, type RuntimeJob } from './owned.js';
import { cosine, distribution, replayGate0b, scalarParity } from './metrics.js';

const job = readJob(process.argv[2]!);
const reference = process.argv.includes('--reference');
const decode = (b64: string) => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
async function emergencyTeardown(run: RuntimeJob) {
  const file = join(runRoot(run), 'registered.jsonl'); if (!existsSync(file)) return;
  const supervisors = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(x => x.kind === 'supervisor');
  const load = (name: string): Promise<any> => import(pathToFileURL(join(run.sourceRoot, 'src/embedding/broker', name)).href);
  const { createWindowsCustodyBackend } = await load('adapter-win32.ts');
  const { createCustodyElectionLock } = await load('election.ts');
  const records = await load('failure-record.ts'), backend = createWindowsCustodyBackend();
  for (const record of supervisors) {
    const fresh = await backend.verifyRecordedIdentity(record.identity);
    if (!fresh.ok) continue; // Exited/reused is not permission to signal another PID.
    const lease = await createCustodyElectionLock(backend).tryAcquire(record.runtimeDirectory, 5_000); assert(lease);
    try {
      const endpoint = records.readEndpoint(record.runtimeDirectory);
      assert(endpoint.status === 'ok' && endpoint.record.endpoint === record.endpoint);
      const generation = records.readGenerations(record.runtimeDirectory);
      assert(generation.status === 'ok' && generation.record.generationsOpened === record.generationsOpened);
      const again = await backend.verifyRecordedIdentity(record.identity); assert(again.ok);
      const address = await backend.deriveTreeAddress(record.runtimeDirectory); assert(address.ok);
      const member = await backend.containsProcess(address.value, again.value); assert(member.ok && member.value);
      const tree = await backend.openTreeByAddress(address.value); assert(tree.ok);
      try { const killed = await tree.value.terminate(71, { deathVerificationMs: 60_000 }); assert(killed.ok && killed.value.death === 'verified'); }
      finally { await tree.value.dispose(); }
      receipt(run, { kind: 'watchdog_owned_tree_reaped', identity: record.identity, runtimeDirectory: record.runtimeDirectory });
    } finally { await lease.release(); }
  }
}
async function launch(run: RuntimeJob) {
  const dir = runRoot(run), jobFile = join(dir, 'job.json'); writeFileSync(jobFile, JSON.stringify(run));
  const script = join(run.sourceRoot, 'tests/fixtures/cp106-runtime', reference ? 'reference.ts'
    : run.arm === 'idle_bulk' || run.arm === 'idle_retire' ? 'idle.ts' : 'actor.ts');
  const env = childEnvironment(run); env.CP106_NATIVE_ADMISSION = run.hold;
  const start = performance.now();
  const child = Bun.spawn([process.execPath, '--no-env-file', script, jobFile], { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  receipt(run, { kind: 'launched_client', pid: child.pid, argv: [script, jobFile], root: dir, sourceRoot: run.sourceRoot, hold: run.hold });
  const drain = async (stream: ReadableStream<Uint8Array>) => { let n = 0; for await (const b of stream) n += b.byteLength; return n; };
  const stdout = drain(child.stdout), stderr = drain(child.stderr);
  let expired = false;
  const timer = setTimeout(() => { expired = true; child.kill(); }, run.childWatchdogMs ?? 20 * 60_000); // captured OWN child, never PID lookup
  let code: number;
  try { code = await child.exited; } finally { clearTimeout(timer); }
  const [stdoutBytes, stderrBytes] = await Promise.all([stdout, stderr]);
  output(run, 'exit.json', { code, expired, elapsedMs: performance.now() - start, stdoutBytes, stderrBytes,
    stderrPolicy: 'drained/discarded; no raw native/application payload retained' });
  if (expired || code !== 0) { await emergencyTeardown(run); throw new Error('owned runtime child failed; inspect classified receipts'); }
  if (!reference) assert.equal(JSON.parse(readFileSync(join(dir, 'teardown.json'), 'utf8')).verified, true);
}

if (job.arm === 'cold') {
  assert.equal(job.mode, 'gpu'); const n = job.coldSamples ?? 10; assert(n >= 10);
  const values: number[] = [];
  for (let i = 0; i < n; i++) {
    const run = { ...job, run: `${job.run}-${String(i).padStart(2, '0')}` };
    await launch(run); const row = JSON.parse(readFileSync(join(runRoot(run), 'cold.json'), 'utf8'));
    assert.equal(row.binding, 'webgpu/fp16'); values.push(row.elapsedMs);
  }
  const d = distribution(values);
  output(job, 'cold-summary.json', { ...d, samples: values, percentile: 'nearest-rank (registered before run)',
    patienceMs: Math.min(10_000, Math.max(3_000, Math.ceil(d.p95 * 1.25))), capResidual: d.p95 > 10_000,
    scope: 'fresh realm/model worker each sample; persisted elected generation issuedAtMs to first native vector; diagnostic wait120s; no OS file-cache flush' });
} else await launch(job);

if (job.arm === 'parity' && !reference) {
  const raw = JSON.parse(readFileSync(join(runRoot(job), 'parity-vectors.json'), 'utf8'));
  const ref = join(job.root, 'runs', 'reference', 'cpu-fp32-reference.json');
  const repeatsPass = raw.repeat.pass, shapesPass = raw.shapes.every((s: any) => s.admitted.pass);
  const result: Record<string, unknown> = { mode: job.mode, shapesPass, repeatsPass };
  if (job.mode === 'gpu' && existsSync(ref)) {
    const cpu = JSON.parse(readFileSync(ref, 'utf8'));
    const compare = (kind: 'documents' | 'queries') => scalarParity(raw[kind].map((v: string, i: number) => cosine(decode(v), decode(cpu[kind][i]))));
    result.documents = compare('documents'); result.queries = compare('queries');
  } else result.reference = job.mode === 'cpu_only' ? 'own q8 scalar space, not fp32 parity' : 'UNRUN: CPUfp32 reference absent';
  const negativeFile = join(job.root, 'inputs', 'gate0b-batch-console.txt');
  if (existsSync(negativeFile)) result.frozenGate0b = replayGate0b(readFileSync(negativeFile, 'utf8'));
  output(job, 'admission-results.json', result);
}
console.log(JSON.stringify({ run: job.run, arm: job.arm, completed: true, meaning: 'execution complete; gates require inspecting result bars/scope' }));
