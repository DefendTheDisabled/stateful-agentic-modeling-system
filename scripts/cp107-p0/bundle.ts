// Author: Partner-GPT 2026-10-25T03:02-05:00 — capped build/load alternative; intentionally no path repairs.
// Edited by: Associate-GPT 2026-10-25T06:23-05:00 — normalize build output ArrayBuffer for crypto hashing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const [sams, root, out] = process.argv.slice(2).map((arg) => resolve(arg));
if (!sams || !root || !out || !root.startsWith('C:\\ai-work\\testing\\_test-runs\\cp107p0-')) throw new Error('Owned paths required');
mkdirSync(join(root, 'bundles'), { recursive: true });
const external = ['sqlite-vec', '@huggingface/transformers', 'onnxruntime-node', 'onnxruntime-web'];
const result: any = { started: new Date().toISOString(), external, builds: [], checks: {} };
for (const [name, entry] of [['real', 'src/plugin-entry.ts'], ['resource-probe', 'scripts/cp107-p0/bundle-probe.ts']]) {
  const began = performance.now();
  const build = await Bun.build({ entrypoints: [join(sams, entry)], outdir: join(root, 'bundles', name), target: 'bun', format: 'esm', external, naming: 'server.js' });
  result.builds.push({ name, entry, success: build.success, ms: performance.now() - began, logs: build.logs.map(String), outputs: await Promise.all(build.outputs.map(async (file) => ({ path: file.path, bytes: file.size, sha256: createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex') }))) });
  if (!build.success) continue;
  try {
    const entryOutput = build.outputs.find((file) => file.kind === 'entry-point');
    if (!entryOutput) throw new Error('No entry-point output');
    const module = await import(pathToFileURL(entryOutput.path).href);
    const check: any = { importSucceeded: true, defaultType: typeof module.default };
    if (name === 'resource-probe') {
      try { check.basePromptBytes = Buffer.byteLength(module.loadBaseInstructions()); }
      catch (error) { check.basePromptError = String(error); }
      check.templatesPath = module.getTemplatesDir();
      check.templatesExist = existsSync(check.templatesPath);
      const db = module.openInternal(':memory:');
      try { check.nativeWithoutClosure = module.loadExtensions(db); } finally { db.close(); }
      check.bundleRelativeBrokerSupervisor = join(root, 'bundles', name, 'supervisor-main.ts');
      check.bundleRelativeBrokerSupervisorExists = existsSync(check.bundleRelativeBrokerSupervisor);
      check.sourceBrokerSupervisorExists = existsSync(join(sams, 'src/embedding/broker/supervisor-main.ts'));
      check.sourceHasImportMetaPaths = readFileSync(join(sams, 'src/embedding/broker/production.ts'), 'utf8').includes("supervisorEntry: join(import.meta.dir, 'supervisor-main.ts')");
    }
    result.checks[name] = check;
  } catch (error) { result.checks[name] = { importSucceeded: false, error: String(error) }; }
}
result.finished = new Date().toISOString();
writeFileSync(join(out, 'bundle-result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
