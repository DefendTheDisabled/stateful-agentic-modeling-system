/** Execute the writer discriminants against a8615f9 production writers, on CP106 schema. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = 'a8615f925114fb33cd403ab23507310174e9d903';
const root = resolve(import.meta.dir, '../..');
const scratch = process.argv[2];
if (!scratch || !isAbsolute(scratch)) throw new Error('pass the marked, owned CP106 writers Temp root');
const owner = JSON.parse(readFileSync(resolve(scratch, 'owner.json'), 'utf8'));
if (owner.owner !== 'associate-gpt@state-model:ses_e8eb5bfbbffekF2aBrV5zn5iIj' || owner.production_data !== false) {
  throw new Error('not the assigned writer scratch root');
}
const paths = ['write/pipeline.ts', 'write/tools.ts', 'write/audn.ts', 'lifecycle/state-entry-backfill.ts',
  'files/indexer.ts', 'session/session-embeddings.ts'];
const destination = resolve(scratch, 'base-writer-sources');
if (existsSync(destination)) throw new Error('control outputs are create-only: choose a fresh marked scratch root or retain this result');
mkdirSync(destination);
const sources: Array<{ path: string; raw_sha256: string; rebound_sha256: string }> = [];
for (const name of paths) {
  const raw = execFileSync('git', ['show', `${base}:src/${name}`], { cwd: root, encoding: 'utf8' });
  // Only imports are rebound. Other dependencies are exactly the candidate's modules;
  // importing one of the six old writer modules stays within the old writer set.
  let content = raw.replace(/(\bfrom\s+|\bimport\s*\()(['"])(\.[^'"]+)\2/g, (_whole, prefix, quote, specifier) => {
    const local = resolve(root, 'src', dirname(name), specifier.replace(/\.js$/, '.ts'));
    const packageRelative = relative(resolve(root, 'src'), local).replaceAll('\\', '/');
    const next = paths.includes(packageRelative)
      ? resolve(destination, packageRelative) : resolve(root, 'src', packageRelative);
    return `${prefix}${quote}${pathToFileURL(next).href}${quote}`;
  });
  // Expose the same retained FTS writer in BOTH builds. This changes no producer
  // statement or guard; current batch indexing deliberately skips already-indexed rows.
  if (name === 'session/session-embeddings.ts') content += '\nexport { insertFtsRow };\n';
  const target = resolve(destination, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { flag: 'wx' });
  sources.push({ path: name, raw_sha256: createHash('sha256').update(raw).digest('hex'),
    rebound_sha256: createHash('sha256').update(content).digest('hex') });
}
writeFileSync(resolve(scratch, 'base-writer-sources.json'), JSON.stringify({ base, sources }, null, 2), { flag: 'wx' });
const wrapper = resolve(root, 'tests/write/cp106-writer-control.generated.test.ts');
const wrapperText = `(globalThis as any).__cp106WriterControlRoot = ${JSON.stringify(destination)};\nawait import('./cp106-writer-sinks.test.ts');\n`;
writeFileSync(wrapper, wrapperText, { flag: 'wx' });
try {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', 'tests/isolation/supervisor.ts',
    'tests/write/cp106-writer-control.generated.test.ts'], { cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
  writeFileSync(resolve(scratch, 'base-writers.stdout.txt'), result.stdout, { flag: 'wx' });
  writeFileSync(resolve(scratch, 'base-writers.stderr.txt'), result.stderr, { flag: 'wx' });
  const stderr = new TextDecoder().decode(result.stderr);
  const discriminated = result.exitCode !== 0 && /expect\(|Expected:|AssertionError/.test(stderr)
    && !/Cannot find module|Export named .* not found/.test(stderr);
  console.log(JSON.stringify({ base, exitCode: result.exitCode, discriminated, outputs: scratch }));
  if (!discriminated) process.exitCode = 1;
} finally {
  if (readFileSync(wrapper, 'utf8') !== wrapperText) throw new Error('control wrapper drifted: retained for owner review');
  unlinkSync(wrapper);
}
