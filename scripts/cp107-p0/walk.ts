// Author: Partner-GPT 2026-10-25T03:02-05:00 — owned credential-free serve walk; no live home reads.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { copyTree, inventory } from './materialize.ts';

const [samsArg, codeArg, rootArg, outArg] = process.argv.slice(2);
if (!samsArg || !codeArg || !rootArg || !outArg) throw new Error('usage: walk.ts <SAMS worktree> <own v2 checkout> <new scratch root> <receipts>');
const sams = resolve(samsArg), code = resolve(codeArg), root = resolve(rootArg), out = resolve(outArg);
const bun = process.execPath;
if (Bun.version !== '1.4.2' || createHash('sha256').update(readFileSync(bun)).digest('hex').toUpperCase() !== '15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4') throw new Error('Pinned Bun version/hash required');
const owner = 'Partner-GPT@state-model:ses_e8df1f983ffeG9OL5OVMFKmra2';
if (!root.startsWith('C:\\ai-work\\testing\\_test-runs\\cp107p0-') || existsSync(root)) throw new Error('Refusing scratch root');
if (!code.includes('cp107-p0-spike') || !sams.includes('cp107-p0-spike')) throw new Error('Refusing a non-owned code checkout');
for (const name of ['', 'config/opencode', 'state', 'share', 'cache', 'tmp', 'local', 'captures', 'project-a', 'project-b']) mkdirSync(join(root, name), { recursive: true });
mkdirSync(out, { recursive: true });
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
json(join(root, 'test-root-owner.json'), { owner, created: new Date().toISOString(), purpose: 'CP107 P0 credential-free native/packet spike', retention: 'disposable after receipts and owned teardown', credentials: 'no accounts; generated loopback-only password' });
const result: any = { owner, started: new Date().toISOString(), root, code, sams, bun, bunVersion: Bun.version, checks: {}, turns: [], teardown: [] };
const env: Record<string, string> = {};
for (const name of ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) if (process.env[name]) env[name] = process.env[name]!;
Object.assign(env, {
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: join(root, 'local'), ProgramData: root,
  XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'share'),
  TEMP: join(root, 'tmp'), TMP: join(root, 'tmp'), TMPDIR: join(root, 'tmp'),
  OPENCODE_CONFIG_DIR: join(root, 'config/opencode'), OPENCODE_DB: join(root, 'share/opencode-spike.db'),
  OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost,::1',
  BUN_INSTALL_CACHE_DIR: join(root, 'cache/bun'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, 'cache/transpiler'),
  SAMS_SPIKE_EVENTS: join(root, 'spike-events.jsonl'),
  PATH: `${dirname(bun)};C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\nodejs;C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32;C:\\Windows`,
});
const port = 47764, providerPort = 47765;
const password = randomBytes(24).toString('hex');
const headers = { Authorization: `Basic ${Buffer.from('opencode:' + password).toString('base64')}` };
const children: Array<{ child: Bun.Subprocess; needle: string; role: string; creation?: string }> = [];
const gitHead = (directory: string) => {
  const read = Bun.spawnSync(['C:\\Program Files\\Git\\cmd\\git.exe', '-C', directory, 'rev-parse', 'HEAD'], { env, stdout: 'pipe', stderr: 'pipe' });
  if (read.exitCode) throw new Error('Unable to read code pin');
  return read.stdout.toString().trim();
};
result.codeHead = gitHead(code);
result.samsHead = gitHead(sams);
if (result.codeHead !== 'f4570e46c9ea5344c3cfab5b2e9df99a6180afd6') throw new Error('v2 code pin drift');
async function commandLine(pid: number) {
  const command = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($p){ @{id=$p.ProcessId;command=$p.CommandLine;created=$p.CreationDate.ToString('o')}|ConvertTo-Json -Compress }`;
  const p = Bun.spawn(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-Command', command], { env, stdout: 'pipe', stderr: 'pipe' });
  const text = await new Response(p.stdout).text();
  if (await p.exited) throw new Error('Process identity query failed');
  return text.trim() ? JSON.parse(text) : undefined;
}
async function start(role: string, args: string[], needle: string) {
  const child = Bun.spawn([bun, '--no-env-file', '--no-install', ...args], {
    cwd: root, env, stdout: Bun.file(join(root, `${role}.stdout.txt`)), stderr: Bun.file(join(root, `${role}.stderr.txt`)),
  });
  const entry = { child, needle, role, creation: undefined as string | undefined };
  children.push(entry);
  const observed = await commandLine(child.pid);
  if (!observed?.command?.includes(needle)) throw new Error('Spawned process does not match owned command');
  entry.creation = observed.created;
  result[role] = { pid: child.pid, command: observed.command, creation: observed.created };
  return child;
}
async function wait<T>(label: string, test: () => T | Promise<T>, seconds = 60): Promise<NonNullable<T>> {
  const deadline = Date.now() + seconds * 1000;
  do { const value = await test(); if (value) return value as NonNullable<T>; await Bun.sleep(200); } while (Date.now() < deadline);
  throw new Error('Timed out: ' + label);
}
async function api(method: string, route: string, body?: unknown, directory?: string) {
  const url = new URL(`http://127.0.0.1:${port}${route}`);
  if (directory) url.searchParams.set('location[directory]', directory);
  const response = await fetch(url, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
}
function events(): any[] {
  if (!existsSync(env.SAMS_SPIKE_EVENTS)) return [];
  const rows = readFileSync(env.SAMS_SPIKE_EVENTS, 'utf8').split('\n');
  rows.pop(); // record() always appends a newline; an incomplete trailing append is not a record yet.
  return rows.filter(Boolean).map((s) => JSON.parse(s));
}
const sameDirectory = (a: string | undefined, b: string) => !!a && resolve(a).toLowerCase() === resolve(b).toLowerCase();
async function nativeReady(directory: string) {
  await api('GET', '/api/plugin', undefined, directory); // first access builds the location, but activation is asynchronous
  return await wait('native-ready ' + directory, async () => {
    const mine = events().filter((e) => sameDirectory(e.directory, directory));
    const failed = mine.find((e) => e.type === 'setup-failure');
    if (failed) throw new Error('Native setup failed: ' + failed.error);
    const ready = mine.find((e) => e.type === 'setup-ready');
    if (ready) return ready;
    const inventory = await api('GET', '/api/plugin', undefined, directory);
    const rejected = (inventory.data ?? []).find((item: any) => item.state.status === 'failed' && (item.id === 'sams-spike' || String(item.source?.path).includes('cp107p0-')));
    if (rejected) throw new Error('Plugin load failed: ' + rejected.state.error);
    return undefined;
  }, 120);
}
function captures(label: string) {
  return readdirSync(join(root, 'captures')).filter((name) => /^req-\d+\.json$/.test(name)).sort().map((name) => {
    const raw = readFileSync(join(root, 'captures', name), 'utf8');
    let body: any;
    try { body = JSON.parse(raw); } catch { return undefined; } // an in-progress provider write is retried by later observations
    if (!JSON.stringify(body.messages).includes(label)) return undefined;
    return {
      name, sha256: createHash('sha256').update(raw).digest('hex'), bytes: Buffer.byteLength(raw),
      tools: (body.tools ?? []).map((t: any) => t.function.name),
      definition: (body.tools ?? []).filter((t: any) => t.function.name.includes('sams_spike_echo')),
      assistantToolCalls: (body.messages ?? []).flatMap((m: any) => m.tool_calls ?? []),
      toolMessages: (body.messages ?? []).filter((m: any) => m.role === 'tool'),
    };
  }).filter(Boolean) as any[];
}
async function turn(directory: string, label: string, args: unknown) {
  const session = (await api('POST', '/api/session', { location: { directory }, title: label, model: { providerID: 'spike', id: 'fake' } })).data.id;
  const text = `${label} ACF-CALL[sams_spike_echo]${Buffer.from(JSON.stringify(args)).toString('base64url')}`;
  await api('POST', `/api/session/${session}/prompt`, { text });
  const messages = await wait(label, async () => {
    const m = await api('GET', `/api/session/${session}/message`);
    return /fake reply \d+ after|NO TOOL sams_spike_echo OFFERED/.test(JSON.stringify(m)) ? m : undefined;
  });
  const receipt = { label, session, args, captures: captures(label), returnedMessages: messages };
  json(join(out, `${label}.json`), receipt);
  const execution = events().filter((e) => e.type === 'execute' && e.session === session);
  const directOffered = receipt.captures.some((c) => c.definition.length);
  const toolContent = receipt.captures.flatMap((c) => c.toolMessages);
  const verdict = {
    label, session, requests: receipt.captures.length, directOffered, execution, toolContent,
    inputReachedExecute: execution.map((e) => e.input),
    returnedTextReachedNextRequest: toolContent.some((m) => JSON.stringify(m).includes(label)),
    executeAdvertised: receipt.captures.some((c) => c.tools.includes('execute')),
  };
  result.turns.push(verdict);
  if (['strict-valid', 'peer-after-a-reload'].includes(label) && (!directOffered || execution.length !== 1 || execution[0].status !== 'OK' || !verdict.returnedTextReachedNextRequest)) throw new Error('Q4 positive round trip failed: ' + label);
  if (label === 'codemode-control' && (directOffered || execution.length || !verdict.executeAdvertised)) throw new Error('Q4 codemode revert control failed');
  return receipt;
}

try {
  // Refuse occupied ports without interacting with an incumbent service.
  for (const p of [port, providerPort]) {
    const listener = Bun.serve({ hostname: '127.0.0.1', port: p, fetch: () => new Response('port preflight') });
    listener.stop(true);
  }
  const typecheck = Bun.spawn([bun, '--no-env-file', '--no-install', join(sams, 'node_modules/typescript/bin/tsc'), '--noEmit'], { cwd: sams, env, stdout: Bun.file(join(out, 'baseline-tsc.stdout.txt')), stderr: Bun.file(join(out, 'baseline-tsc.stderr.txt')) });
  result.checks.baselineTypecheck = { exit: await typecheck.exited, scope: 'unchanged baseline src/tests; fixture templates under scripts are checked by materialized runtime execution, not this tsc' };
  const packet = join(root, 'packet');
  const materializer = Bun.spawn([bun, '--no-env-file', join(sams, 'scripts/cp107-p0/materialize.ts'), sams, packet, join(out, 'packet.json')], { env, stdout: 'pipe', stderr: 'pipe' });
  const materializerText = await new Response(materializer.stdout).text();
  const materializerError = await new Response(materializer.stderr).text();
  if (await materializer.exited) throw new Error('Materialization failed: ' + materializerText + materializerError);
  result.packet = JSON.parse(readFileSync(join(out, 'packet.json'), 'utf8'));
  const topologyCommand = `@(Get-ChildItem -LiteralPath '${packet.replaceAll("'", "''")}' -Recurse -Force -Attributes ReparsePoint | ForEach-Object { $_.FullName }) | ConvertTo-Json -Compress`;
  const topology = Bun.spawnSync(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-Command', topologyCommand], { env, stdout: 'pipe', stderr: 'pipe' });
  result.checks.packetReparsePoints = { text: topology.stdout.toString(), error: topology.stderr.toString(), exit: topology.exitCode };
  if (topology.exitCode || (topology.stdout.toString().trim() && topology.stdout.toString().trim() !== '[]')) throw new Error('PowerShell packet reparse-point check failed');
  const A = join(root, 'project-a'), B = join(root, 'project-b');
  for (const [directory, schema] of [[A, 'strict'], [B, 'loose']]) {
    const began = performance.now();
    copyTree(packet, join(directory, 'packet'));
    result.checks[directory.endsWith('a') ? 'copyA' : 'copyB'] = { ...inventory(join(directory, 'packet')), copyMs: performance.now() - began };
    json(join(directory, '.spike-variant.json'), { schema });
    json(join(directory, 'opencode.json'), { $schema: 'https://opencode.ai/config.json', plugins: [{ package: join(directory, 'packet'), options: {} }] });
  }
  json(join(root, 'config/opencode/opencode.json'), {
    $schema: 'https://opencode.ai/config.json', model: 'spike/fake', snapshots: false, share: 'disabled', update: 'disable',
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    providers: { spike: { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `http://127.0.0.1:${providerPort}` }, models: { fake: { name: 'CP107 loopback fake', limit: { context: 128000, output: 4096 }, capabilities: { tools: true, input: ['text'], output: ['text'] } } } } },
  });
  json(join(root, 'config/opencode/service-local.json'), { password });
  const fake = 'C:\\ai-work\\DTD\\opencode-pr\\Artifacts_Agents\\scripts\\tui-harness\\fake-provider.ts';
  result.fakeProviderSha256 = createHash('sha256').update(readFileSync(fake)).digest('hex');
  await start('provider', [fake, String(providerPort), join(root, 'captures')], join(root, 'captures'));
  const preload = join(code, 'packages/tui/node_modules/@opentui/solid/scripts/preload.js');
  const serveStart = performance.now();
  await start('serve', ['--conditions=browser', '--preload', preload, join(code, 'packages/cli/src/index.ts'), 'serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)], code);
  await wait('v2 health', async () => { try { return await api('GET', '/api/info'); } catch { return undefined; } }, 120);
  result.healthMs = performance.now() - serveStart;
  const aStart = performance.now();
  const aReady = await nativeReady(A);
  json(join(out, 'inventory-a.json'), await api('GET', '/api/plugin', undefined, A));
  result.aLocationMs = performance.now() - aStart;
  const bStart = performance.now();
  const bReady = await nativeReady(B);
  json(join(out, 'inventory-b.json'), await api('GET', '/api/plugin', undefined, B));
  result.bLocationMs = performance.now() - bStart;
  await turn(A, 'strict-valid', { marker: 'strict-valid' });
  await turn(A, 'strict-unknown', { marker: 'strict-unknown', markre: 'must-not-be-silently-lost' });
  await turn(B, 'loose-unknown', { marker: 'loose-unknown', markre: 'must-reach-validator' });
  const beforeReload = events();
  json(join(A, '.spike-variant.json'), { schema: 'strict', direct: false });
  appendFileSync(join(A, 'packet/server.ts'), '\n// CP107 A-only reload control\n');
  const replacement = await wait('A-only replacement', () => events().find((e) => e.type === 'setup-ready' && sameDirectory(e.directory, A) && e.activation !== aReady.activation));
  await turn(A, 'codemode-control', { marker: 'codemode-control' });
  await turn(B, 'peer-after-a-reload', { marker: 'peer-after-a-reload' });
  const afterReload = events();
  const cleanup = afterReload.find((e) => e.type === 'cleanup-done' && e.activation === aReady.activation);
  const replacementStart = afterReload.find((e) => e.type === 'setup-start' && e.activation === replacement.activation);
  result.checks.realm = {
    evaluationsBefore: beforeReload.filter((e) => e.type === 'module-evaluation'),
    evaluationsAfter: afterReload.filter((e) => e.type === 'module-evaluation'),
    sameRealm: new Set(afterReload.map((e) => e.realm)).size === 1,
    newModuleEvaluation: replacement.moduleEvaluation > aReady.moduleEvaluation,
    noReloadSetupFailure: !afterReload.some((e) => e.type === 'setup-failure' && sameDirectory(e.directory, A) && e.seq > beforeReload.at(-1).seq),
    newEvaluationBeforeOldCleanup: afterReload.some((e) => e.type === 'module-evaluation' && e.evaluation === replacement.moduleEvaluation && e.seq < cleanup?.seq),
    cleanupBeforeReplacement: !!cleanup && cleanup.seq < replacementStart.seq && replacement.before === null,
    bUnchanged: afterReload.filter((e) => e.type === 'setup-ready' && sameDirectory(e.directory, B)).length === 1 && !afterReload.some((e) => (e.type === 'cleanup-start' && e.activation === bReady.activation) || (e.type === 'module-evaluation' && e.seq > bReady.seq && String(e.file).toLowerCase().includes(B.replaceAll('\\', '/').toLowerCase()))),
  };
  const reloadedInventory = await api('GET', '/api/plugin', undefined, A);
  json(join(out, 'inventory-a-reloaded.json'), reloadedInventory);
  result.checks.realm.inventoryActive = (reloadedInventory.data ?? []).some((item: any) => item.id === 'sams-spike' && item.state.status === 'active' && !item.state.error);
  result.checks.realm.exactlyOneReplacement = afterReload.filter((e) => e.type === 'setup-ready' && sameDirectory(e.directory, A)).length === 2;
  const modulesCommand = `@( (Get-Process -Id ${result.serve.pid}).Modules | Where-Object { $_.ModuleName -match 'onnxruntime|vec0|libvips' } | ForEach-Object { @{name=$_.ModuleName;path=$_.FileName} }) | ConvertTo-Json -Compress`;
  const modules = Bun.spawn(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-Command', modulesCommand], { env, stdout: 'pipe', stderr: 'pipe' });
  result.loadedNativeModules = { text: await new Response(modules.stdout).text(), error: await new Response(modules.stderr).text(), exit: await modules.exited };
  for (const [name, args] of [
    ['track', [code, packet, out]],
    ['bundle', [sams, root, out]],
  ] as const) {
    const child = Bun.spawn([bun, '--no-env-file', '--no-install', join(sams, `scripts/cp107-p0/${name}.ts`), ...args], { cwd: root, env, stdout: Bun.file(join(out, `${name}.stdout.txt`)), stderr: Bun.file(join(out, `${name}.stderr.txt`)) });
    result.checks[name] = { exit: await child.exited };
  }
  const nativePass = (ready: any) => ready.native.extension.vecLoaded && !ready.native.negative.vecLoaded && ready.native.negative.error.includes('no such module') && JSON.stringify(ready.native.onnx.output) === '[7]';
  result.checks.native = nativePass(aReady) && nativePass(bReady) && nativePass(replacement);
  result.checks.packet = !result.packet.rootPackageJson && result.packet.links === 0;
  result.completed = true;
} catch (error) {
  result.failure = String(error);
  result.stack = error instanceof Error ? error.stack : null;
  process.exitCode = 1;
} finally {
  for (const entry of children.reverse()) {
    try {
      result[entry.role].exitedBeforeTeardown = entry.child.exitCode !== null;
      const observed = await commandLine(entry.child.pid);
      if (!observed) { result[entry.role].exitCode = await entry.child.exited; result.teardown.push(`${entry.role}: already exited`); continue; }
      if (!observed.command.includes(entry.needle) || observed.created !== entry.creation) throw new Error('Owned PID command/start identity drift; refusing kill');
      entry.child.kill();
      result[entry.role].exitCode = await entry.child.exited;
      result.teardown.push(`${entry.role}: stopped owned PID ${entry.child.pid}`);
    } catch (error) { result.teardown.push(String(error)); process.exitCode = 1; }
  }
  const censusCommand = `@(Get-CimInstance Win32_Process -Filter "Name='bun.exe' AND ProcessId <> ${process.pid} AND (CommandLine LIKE '%cp107-p0-spike%' OR CommandLine LIKE '%cp107p0-%')" | ForEach-Object { @{pid=$_.ProcessId;command=$_.CommandLine} }) | ConvertTo-Json -Compress`;
  const census = Bun.spawn(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-Command', censusCommand], { env, stdout: 'pipe', stderr: 'pipe' });
  result.survivingOwnedCodeCommands = { text: await new Response(census.stdout).text(), error: await new Response(census.stderr).text(), exit: await census.exited };
  if (existsSync(env.SAMS_SPIKE_EVENTS)) copyTree(env.SAMS_SPIKE_EVENTS, join(out, 'spike-events.jsonl'));
  if (existsSync(join(root, 'captures/index.jsonl'))) copyTree(join(root, 'captures/index.jsonl'), join(out, 'provider-index.jsonl'));
  for (const name of ['serve.stdout.txt', 'serve.stderr.txt', 'provider.stdout.txt', 'provider.stderr.txt']) if (existsSync(join(root, name))) copyTree(join(root, name), join(out, name));
  result.checks.invalidToolRegistration = existsSync(join(root, 'serve.stderr.txt')) && /Skipping invalid/.test(readFileSync(join(root, 'serve.stderr.txt'), 'utf8'));
  result.finished = new Date().toISOString();
  json(join(out, 'walk-result.json'), result);
  console.log(JSON.stringify(result, null, 2));
}
