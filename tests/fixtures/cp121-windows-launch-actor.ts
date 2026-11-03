/** Actual Windows branch, capture its only spawn; no executable/model/GPU run. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
assert.equal(process.platform, 'win32');
let called = 0;
const realm = globalThis as typeof globalThis & { cp121CaptureSpawn?: (argv: string[], options: unknown) => unknown };
const environment = { SystemRoot: 'C:/Windows', PROGRAMDATA: 'C:/empty', APPDATA: 'C:/empty', LLAMA_API_KEY: 'public-key' };
realm.cp121CaptureSpawn = (argv, options) => {
  called++; assert.deepEqual(argv, ['C:/models/llama-server.exe', '--help']);
  assert.deepEqual(options, { cwd: 'C:/models', env: environment, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  return { stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }),
    exitCode: 0, exited: Promise.resolve(0), kill() { throw new Error('unexpected kill'); } };
};
plugin({ name: 'cp121-windows-launch-capture', setup(build) {
  build.onLoad({ filter: /[/\\](?:ffi-linux[^/\\]*|linux-bootstrap|linux-ownership)\.ts$/ }, () => { throw new Error('Windows loaded Linux native path'); });
  build.onLoad({ filter: /[/\\]llama-native\.ts$/ }, async args => {
    const text = await Bun.file(args.path).text(); assert.equal(text.split('Bun.spawn(').length, 2, 'one creation site');
    return { contents: text.replace('Bun.spawn(', 'globalThis.cp121CaptureSpawn!(') + '\nexport { launchLlamaProcess };\n', loader: 'ts' };
  });
} });
const native = await import('../../src/embedding/broker/llama-native.js');
await Reflect.get(native, 'launchLlamaProcess')('C:/models/llama-server.exe', ['--help'], 'C:/models', environment);
assert.equal(called, 1); console.log('windows launch seam unchanged; zero Linux native loads');
