/** Test-only source mutations of the real shim/native implementation. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2), mode = args.at(-1)!;
assert.equal(args.at(-2), '--mutation'); args.splice(-2);
const table: Record<string, [string, string, string]> = {
  generation: ['llama-shim.ts', 'packet.release.workerGeneration !== args[5]', 'false'],
  eof: ['linux-bootstrap.ts', 'storage.set(part, length); length += part.length;',
    'storage.set(part, length); length += part.length; const early = decodeLinuxServerCommit(storage.subarray(0, length)); if (early) return early;'],
};
let installed = false;
if (mode === 'outer-no-server') {
  plugin({ name: 'cp121-outer-without-server-filter', setup(build) { build.onLoad({ filter: /[/\\]linux-bootstrap\.ts$/ }, async args => {
    let source = await Bun.file(args.path).text();
    for (const [before, after] of [
      ['server ? install!() : policy', 'server ? 0 : policy'],
      ['selfGuards.filters !== baseline.filters + 1', 'selfGuards.filters !== baseline.filters + (server ? 0 : 1)'],
      ['guards.filters < (before.get(tid)?.filters ?? baseline.filters) + 1', 'guards.filters < (before.get(tid)?.filters ?? baseline.filters) + (server ? 0 : 1)'],
    ]) { assert.equal(source.split(before!).length, 2, 'unique outer-filter source anchor'); source = source.replace(before!, after!); }
    installed = true; return { contents: source, loader: 'ts' };
  }); } });
} else if (mode === 'metadata') {
  const original = new URL('../../../src/embedding/broker/linux-native.c', import.meta.url);
  const source = await Bun.file(original).text(), anchor = 'int ordinary = ordinary_exec_target(argv[0]);';
  assert.equal(source.split(anchor).length, 2, 'unique metadata source anchor');
  const path = join(process.cwd(), 'mutant-native.c'); await Bun.write(path, source.replace(anchor, 'int ordinary = 0;'));
  plugin({ name: 'cp121-metadata-mutant', setup(build) { build.onLoad({ filter: /[/\\]ffi-linux-exec\.ts$/ }, async args => {
    const text = await Bun.file(args.path).text();
    const line = "import source from './linux-native.c' with { type: 'file' };";
    assert.equal(text.split(line).length, 2, 'unique native import anchor'); installed = true;
    return { contents: text.replace(line, `const source = ${JSON.stringify(path)};`), loader: 'ts' };
  }); } });
} else {
  const change = table[mode]; assert(change, 'known shim mutant');
  plugin({ name: `cp121-shim-mutant-${mode}`, setup(build) { build.onLoad({ filter: new RegExp(change[0].replaceAll('.', '[.]') + '$') }, async args => {
    const text = await Bun.file(args.path).text(); assert.equal(text.split(change[1]).length, 2, 'unique shim source anchor'); installed = true;
    return { contents: text.replace(change[1], change[2]), loader: 'ts' };
  }); } });
}
const { runLlamaShim } = await import('../../../src/embedding/broker/llama-shim.js');
assert(installed, 'mutant source must load'); writeSync(2, `cp121_mutant_installed=${mode}\n`);
process.exit(await runLlamaShim(args));
