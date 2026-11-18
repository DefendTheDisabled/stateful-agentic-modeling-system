// Author: Partner-GPT 2026-10-25T03:02-05:00 — host's own source-preparation path, without evaluating SAMS.
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
const [code, packet, out] = process.argv.slice(2).map((arg) => resolve(arg));
const runtime = await import(pathToFileURL(join(code, 'packages/plugin/src/runtime.ts')).href);
runtime.ensurePluginRuntime();
const { prepareSource } = await import(pathToFileURL(join(code, 'packages/plugin/src/source.bun.ts')).href);
const tracked: Array<{ path: string; directory: boolean }> = [];
const start = performance.now();
await prepareSource(pathToFileURL(join(packet, 'server.ts')).href, (file: string, directory = false) => tracked.push({ path: relative(packet, file), directory }));
const receipt = { count: tracked.length, ms: performance.now() - start, nodeModulesTracked: tracked.filter((item) => item.path.split(/[\\/]/).includes('node_modules')), promptMarkdownTracked: tracked.some((item) => item.path.endsWith('base.md')), tracked };
writeFileSync(join(out, 'source-tracking.json'), JSON.stringify(receipt, null, 2) + '\n');
console.log(JSON.stringify({ count: receipt.count, ms: receipt.ms, nodeModulesTracked: receipt.nodeModulesTracked.length, promptMarkdownTracked: receipt.promptMarkdownTracked }));
