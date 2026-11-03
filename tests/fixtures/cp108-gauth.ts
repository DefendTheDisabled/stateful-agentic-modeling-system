/** CP-stm-108 §8.11 G-AUTH: the production llama-server launch (llamaServerArguments + llamaEnvironment, the
 * worker's own per-launch key) refuses the embedding and tokenize endpoints without a key and with a wrong key,
 * and serves them with the correct key. Server output is not captured (ignored). Content-free result.
 * Usage: bun tests/fixtures/cp108-gauth.ts --models-root <abs> --run-root <abs> --out <abs json> */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { LLAMA_CPP_BUILD, QWEN3_8B_GGUF } from '../../src/core/model-artifacts.js';
import { llamaEnvironment, llamaServerArguments } from '../../src/embedding/broker/llama-native.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const modelsRoot = args.get('--models-root')!, runRoot = args.get('--run-root')!, out = args.get('--out')!;
if (![modelsRoot, runRoot, out].every(p => p && isAbsolute(p))) throw new Error('CP108_GAUTH_ARGS');
mkdirSync(runRoot, { recursive: true });
const port = await new Promise<number>((resolve, reject) => {
  const s = createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const a = s.address(); if (!a || typeof a === 'string') return reject(new Error('port')); s.close(() => resolve(a.port)); });
});
const configRoot = mkdtempSync(join(runRoot, 'llama-config-')); mkdirSync(join(configRoot, 'llama.cpp'));
const key = randomBytes(32).toString('hex'), alias = `sams-${randomBytes(16).toString('hex')}`;
const cwd = join(modelsRoot, LLAMA_CPP_BUILD.directory);
const child = Bun.spawn([join(cwd, 'llama-server.exe'), ...llamaServerArguments(join(modelsRoot, QWEN3_8B_GGUF.path), alias, port, buildLlamaComparedCore(1))],
  { cwd, env: llamaEnvironment(configRoot, key), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
const result: Record<string, unknown> = { startedAt: new Date().toISOString(), keyLength: key.length };
async function call(path: string, body: unknown, auth: 'none' | 'wrong' | 'correct') {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth === 'wrong') headers.Authorization = `Bearer ${randomBytes(32).toString('hex')}`;
  if (auth === 'correct') headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let shape: string = 'other';
  try { const v = JSON.parse(text); shape = Array.isArray(v?.data) ? `data[${v.data.length}]` : Array.isArray(v?.tokens) ? `tokens[${v.tokens.length}]` : v?.error ? 'error' : 'object'; } catch { shape = 'non-json'; }
  return { status: res.status, shape };
}
try {
  const start = Date.now(); let healthy = false;
  while (Date.now() - start < 180_000 && child.exitCode === null) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).status === 200) { healthy = true; break; } } catch { /* starting */ }
    await Bun.sleep(100);
  }
  result.healthyAfterMs = healthy ? Date.now() - start : null;
  if (!healthy) throw new Error('CP108_GAUTH_NOT_HEALTHY');
  const probes: Record<string, unknown> = {};
  const endpoints: Array<[string, unknown]> = [['/tokenize', { content: 'cp108 auth probe', add_special: true }],
    ['/v1/embeddings', { input: ['cp108 auth probe'], encoding_format: 'float' }], ['/embeddings', { content: 'cp108 auth probe' }],
    ['/v1/models', undefined], ['/props', undefined], ['/health', undefined]];
  for (const [path, body] of endpoints) {
    probes[path] = { none: await call(path, body, 'none'), wrong: await call(path, body, 'wrong'), correct: await call(path, body, 'correct') };
  }
  result.probes = probes;
  const p = probes as Record<string, Record<'none' | 'wrong' | 'correct', { status: number }>>;
  result.gate = ['/tokenize', '/v1/embeddings'].every(e => p[e]!.none.status === 401 && p[e]!.wrong.status === 401 && p[e]!.correct.status === 200);
  result.ok = true;
} catch (error) {
  result.ok = false; result.error = error instanceof Error ? error.message : 'unknown';
} finally {
  if (child.exitCode === null) child.kill();
  await child.exited;
  rmSync(configRoot, { recursive: true, force: true });
  result.finishedAt = new Date().toISOString();
  writeFileSync(out, JSON.stringify(result, null, 1));
}
process.exit(result.ok ? 0 : 1);
