/** Test-only shim faults at the prelude/target boundary; the real packet and filter code still runs. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const mode = readFileSync(join(process.cwd(), 'cp121-audit-shim-mode'), 'utf8');
if (mode === 'early') {
  plugin({ name: 'cp121-retryable-prelude-fault', setup(build) { build.onLoad({ filter: /[/\\]linux-bootstrap\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text(), anchor = 'return prepareLinuxGuard(LINUX_SERVER_GUARD_POLICY, expectedParent, install);';
    assert.equal(source.split(anchor).length, 2, 'unique prelude fault anchor');
    return { contents: source.replace(anchor, 'return { ok: false, refusal: null }; // injected retryable prelude failure'), loader: 'ts' };
  }); } });
} else if (mode.startsWith('xattr')) {
  let text = readFileSync(new URL('../../../src/embedding/broker/linux-native.c', import.meta.url), 'utf8');
  if (mode === 'xattr-errno') {
    const old = 'if (ordinary != 0) return -4096;'; assert.equal(text.split(old).length, 2, 'unique xattr diagnosis mutant anchor');
    text = text.replace(old, 'if (ordinary != 0) return ordinary;');
  }
  const anchor = 'result = kernel_call(191, (long)path, (long)"security.capability", (long)capability, sizeof(capability), 0, 0);';
  assert.equal(text.split(anchor).length, 2, 'unique xattr fault anchor');
  const path = join(process.cwd(), 'cp121-xattr-fault.c'); writeFileSync(path, text.replace(anchor, 'result = -95; /* fixture EOPNOTSUPP */'));
  plugin({ name: 'cp121-uninspectable-xattr', setup(build) { build.onLoad({ filter: /[/\\]ffi-linux-exec\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text(), anchor = "import source from './linux-native.c' with { type: 'file' };";
    assert.equal(source.split(anchor).length, 2, 'unique target native import anchor');
    return { contents: source.replace(anchor, `const source = ${JSON.stringify(path)};`), loader: 'ts' };
  }); } });
}
const { runLlamaShim } = await import('../../../src/embedding/broker/llama-shim.js');
process.exit(await runLlamaShim(process.argv.slice(2)));
