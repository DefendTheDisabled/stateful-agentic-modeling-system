/** CP-stm-108 §8.11 native arms and §8.8 G-PRIV on the llama worker, one arm per fresh process.
 * The real plugin path: registerSpaceContext -> providerForSpace / spaceProviders -> queryVector -> BrokerClient ->
 * election -> runSupervisor (identity-registering fixture entry, arm custody deadline) -> real worker-llama
 * (fault fixture: faults only at llama-server's launch) -> real llama-server. Content-free output: timings,
 * reasons, record fields, counts, cosines. Development query only (devvec queries.jsonl row 50).
 * Usage: bun tests/fixtures/cp108-native-arms.ts --arm <death|server-death|hang|server-hang|oom|offload|restart|
 *   cpu-only|dup|priv|priv-verbose> --run-root <abs> --models-root <abs> --receipt <abs> --devvec <abs> --out <abs json>
 *   [--custody-ms 10000] [--idle-ms 45000]
 * The run root is the realm root (R = <run-root>/spaces/<space8>) and holds the arms descriptor. Each arm's driver
 * points XDG_CONFIG_HOME/XDG_STATE_HOME/XDG_CACHE_HOME inside the run root, so any SAMS file lands in the scan. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { providerForSpace, registerSpaceContext, spaceProviders, spaceServableHere } from '../../src/embedding/space-query.js';
import { composeSpaceBroker, spaceRuntimeDirectory, type SpaceBrokerOptions } from '../../src/embedding/broker/space-broker.js';
import { queryVector } from '../../src/embedding/query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { cosine } from '../../src/embedding/broker/llama-native.js';
import { readGenerations, readGpuRecovery, readSupervisorExit } from '../../src/embedding/broker/failure-record.js';
import { readGpuIncidents } from '../../src/embedding/broker/gpu-incidents.js';
import { readSpaceRefusal } from '../../src/embedding/broker/space-refusal.js';
import { readDiagnostics } from '../../src/embedding/broker/diagnostics.js';
import { createWindowsCustodyBackend } from '../../src/embedding/broker/adapter-win32.js';
import { createCustodyTreeOps } from '../../src/embedding/broker/monitor.js';
import * as w32 from '../../src/embedding/broker/ffi-win32.js';
import type { EmbeddingProvider } from '../../src/types.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const arm = args.get('--arm')!, runRoot = args.get('--run-root')!, modelsRoot = args.get('--models-root')!;
const receipt = args.get('--receipt')!, devvec = args.get('--devvec')!, out = args.get('--out')!;
if (!arm || ![runRoot, modelsRoot, receipt, devvec, out].every(p => p && isAbsolute(p))) throw new Error('CP108_ARMS_ARGS');
const custodyMs = Number(args.get('--custody-ms') ?? '10000'), idleMs = Number(args.get('--idle-ms') ?? '45000');
mkdirSync(runRoot, { recursive: true });
const R = spaceRuntimeDirectory(runRoot, QWEN3_8B_SPACE), SPACE = QWEN3_8B_SPACE.spaceId;
const t0 = Date.now(), ms = () => Date.now() - t0;
const result: Record<string, unknown> = { arm, startedAt: new Date().toISOString(), custodyMs, idleMs, steps: [] as unknown[] };
const steps = result.steps as unknown[];
const save = () => writeFileSync(out, JSON.stringify(result, null, 1));
const step = (name: string, facts: Record<string, unknown> = {}) => { steps.push({ name, atMs: ms(), ...facts }); save(); };

// ---- owned descriptor (supervisor + fault worker read it) ----------------------------------------------
const teeDir = join(runRoot, 'tee'), oomMarker = join(runRoot, 'oom-injected');
const descriptor: Record<string, unknown> = { owner: `cp108-arms-${process.pid}`, runRoot, custodyDeadlineMs: custodyMs };
if (arm === 'oom') { descriptor.oomMarker = oomMarker; writeFileSync(oomMarker, 'injected; process-local'); }
if (arm === 'offload') descriptor.offloadLayers = 8;
if (arm === 'priv' || arm === 'priv-verbose') { mkdirSync(teeDir, { recursive: true }); descriptor.teeDir = teeDir; }
if (arm === 'priv-verbose') descriptor.verbose = true;
writeFileSync(join(runRoot, 'cp108-arms.json'), JSON.stringify(descriptor));

// ---- the query and its reference ------------------------------------------------------------------------
const QI = 50;
const queryText = (JSON.parse(readFileSync(join(devvec, 'extract', 'queries.jsonl'), 'utf8').split('\n')[QI]!) as { query: string }).query;
const refBytes = readFileSync(join(devvec, 'delivery', 'queries-1024.f32'));
const ref = new Float32Array(refBytes.buffer.slice(refBytes.byteOffset + QI * 4096, refBytes.byteOffset + (QI + 1) * 4096));
const NO_LOG = { logMiss: () => {} };

const fixtures = join(import.meta.dir);
const options: SpaceBrokerOptions = { embeddingMode: arm === 'cpu-only' ? 'cpu_only' : 'gpu', realmShared: false, modelsRoot,
  artifactReceiptPath: receipt, runtimeRoot: runRoot, unitItems: 1, idleShutdownMs: idleMs,
  supervisorEntry: join(fixtures, 'cp108-arms-supervisor.ts'), workerEntry: join(fixtures, 'cp108-fault-llama-worker.ts') };
const toolLayer = { embeddingMode: arm === 'cpu-only' ? 'cpu_only' : 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
if (arm !== 'dup') registerSpaceContext([toolLayer], options);

interface Attempt { atMs: number; callMs: number; provider: string; attempt: string | null; vector: boolean; skipped: string | null;
  unavailable: string | null; health: string; cosine: number | null }
async function searchOnce(text = queryText, compare = true): Promise<Attempt> {
  const at = ms(), chosen = providerForSpace(toolLayer, SPACE);
  if (chosen.provider === null) return { atMs: at, callMs: 0, provider: 'null', attempt: null, vector: false, skipped: chosen.reason,
    unavailable: null, health: spaceHealth(SPACE).state, cosine: null };
  const s = Date.now(), r = await queryVector(chosen.provider, text, 'sams_search', NO_LOG);
  return { atMs: at, callMs: Date.now() - s, provider: 'ok', attempt: chosen.attempt ?? null, vector: !!r.vector,
    skipped: r.meaning_skipped ? `${r.meaning_skipped.reason}${r.meaning_skipped.detail ? `/${JSON.stringify(r.meaning_skipped.detail)}` : ''}` : null,
    unavailable: r.semantic_unavailable?.reason ?? null, health: spaceHealth(SPACE).state,
    cosine: r.vector && compare ? cosine(r.vector, ref) : null };
}
async function searchUntil(limitMs: number, gapMs = 1000): Promise<{ attempts: Attempt[]; servedAtMs: number | null }> {
  const attempts: Attempt[] = [], end = Date.now() + limitMs;
  while (Date.now() < end) {
    const a = await searchOnce(); attempts.push(a);
    if (a.vector) return { attempts, servedAtMs: ms() };
    await Bun.sleep(gapMs);
  }
  return { attempts, servedAtMs: null };
}
const compact = (attempts: Attempt[]) => {
  // Runs of identical outcomes collapse to one row with a count: the reasons, not the polling, are the evidence.
  const rows: Array<Attempt & { count: number; lastAtMs: number }> = [];
  for (const a of attempts) {
    const last = rows.at(-1);
    if (last && !a.vector && !last.vector && last.provider === a.provider && last.skipped === a.skipped && last.attempt === a.attempt
      && last.health === a.health && last.unavailable === a.unavailable) { last.count++; last.lastAtMs = a.atMs; continue; }
    rows.push({ ...a, count: 1, lastAtMs: a.atMs });
  }
  return rows;
};
async function until(check: () => boolean | Promise<boolean>, limitMs: number, gapMs = 100): Promise<number | null> {
  const end = Date.now() + limitMs;
  while (Date.now() < end) { if (await check()) return ms(); await Bun.sleep(gapMs); }
  return null;
}

// ---- owned processes ----------------------------------------------------------------------------------
interface Identity { processId: number; startToken: string }
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const currentWorker = (): { identity: Identity; generationsOpened: number | null } | null => readJson(join(runRoot, 'current-worker.json'));
const serverLines = (): Array<Record<string, unknown>> => existsSync(join(runRoot, 'servers.jsonl'))
  ? readFileSync(join(runRoot, 'servers.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const lastServer = () => serverLines().filter(l => l.kind === 'server').at(-1) as { pid: number; worker: number } | undefined;
// Exit status, not handle existence: a dead process stays openable while any handle to it is held (the supervisor holds its worker's).
const alive = (pid: number) => w32.livenessByPid(pid).state === 'alive';
function terminateIdentity(identity: Identity, code: number): void {
  const opened = w32.openProcess(identity.processId, true);
  if (opened.handle === w32.NULL_HANDLE) throw new Error('CP108_ARMS_OPEN_FAILED');
  try {
    const token = w32.processStartTokenFromHandle(opened.handle);
    if (!token.ok || token.token !== identity.startToken) throw new Error('CP108_ARMS_IDENTITY_CHANGED');
    if (!w32.terminateProcess(opened.handle, code)) throw new Error('CP108_ARMS_TERMINATE_FAILED');
  } finally { w32.closeHandle(opened.handle); }
}
async function suspend(pid: number, token?: string): Promise<void> {
  const { dlopen } = await import('bun:ffi');
  const kernel = dlopen('kernel32.dll', { OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' } });
  const native = dlopen('ntdll.dll', { NtSuspendProcess: { args: ['u64'], returns: 'i32' } });
  const handle = kernel.symbols.OpenProcess(0x100000 | 0x1000 | 0x0800 | 0x0001, 0, pid);
  try {
    if (handle === 0n) throw new Error('CP108_ARMS_OPEN_FAILED');
    if (token !== undefined) { const t = w32.processStartTokenFromHandle(handle); if (!t.ok || t.token !== token) throw new Error('CP108_ARMS_IDENTITY_CHANGED'); }
    if (native.symbols.NtSuspendProcess(handle) !== 0) throw new Error('CP108_ARMS_SUSPEND_FAILED');
  } finally { if (handle !== 0n) w32.closeHandle(handle); native.close(); kernel.close(); }
}
const backend = createWindowsCustodyBackend(), tree = createCustodyTreeOps(backend);
function records() {
  const recovery = readGpuRecovery(R), exit = readSupervisorExit(R), generations = readGenerations(R), diag = readDiagnostics(R);
  const incidents = (() => { try { return readGpuIncidents(R).incidents.map(i => ({ ...i })); } catch { return null; } })();
  const d = diag.status === 'ok' ? diag.record as unknown as Record<string, unknown> : null;
  return { recovery: recovery.status === 'ok' ? recovery.record : recovery.status,
    supervisorExit: exit.status === 'ok' ? exit.record : exit.status,
    generationsOpened: generations.status === 'ok' ? generations.record.generationsOpened : generations.status,
    incidents, refusal: readSpaceRefusal(R),
    diagnostics: d ? { events: Array.isArray(d.events) ? (d.events as Array<{ kind?: string; event?: string }>).map(e => e.kind ?? e.event ?? '?') : null,
      counters: d.counters ?? d.connectionCounters ?? null } : diag.status };
}
let tornDown = false;
async function teardown(): Promise<void> {
  tornDown = true;
  const liveness = await tree.treeLiveness(R);
  if (liveness === 'alive') await tree.terminateTree(R);
  const deadAt = await until(async () => await tree.treeLiveness(R) !== 'alive', 30_000, 250);
  const strays = serverLines().filter(l => l.kind === 'server' && alive(l.pid as number)).map(l => l.pid);
  step('teardown', { treeWas: liveness, deadAtMs: deadAt, liveServers: strays });
}

// ---- G-PRIV scanner, calibrated before use --------------------------------------------------------------
function scan(root: string, marker: string, skip: string[]): { files: number; bytes: number; hits: string[] } {
  const needles = [Buffer.from(marker, 'utf8'), Buffer.from(marker, 'utf16le')];
  let files = 0, bytes = 0; const hits: string[] = [];
  const walk = (dir: string) => {
    let entries: string[] = []; try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const path = join(dir, name);
      if (skip.some(s => path.toLowerCase().startsWith(s.toLowerCase()))) continue;
      let st; try { st = statSync(path); } catch { continue; }
      if (st.isDirectory()) { walk(path); continue; }
      let data: Buffer; try { data = readFileSync(path); } catch { continue; }
      files++; bytes += data.length;
      if (needles.some(n => data.includes(n))) hits.push(relative(root, path));
    }
  };
  walk(root); return { files, bytes, hits };
}
function calibrateScanner(marker: string) {
  const dir = join(runRoot, 'scanner-control'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'u8.bin'), Buffer.concat([randomBytes(64), Buffer.from(`x${marker}y`, 'utf8')]));
  writeFileSync(join(dir, 'u16.bin'), Buffer.from(`a${marker}b`, 'utf16le'));
  writeFileSync(join(dir, 'near-miss.bin'), Buffer.from(marker.slice(0, -1) + '_' , 'utf8'));
  const positive = scan(dir, marker, []);
  rmSync(dir, { recursive: true, force: true });
  return { positiveHits: positive.hits.sort(), passes: positive.hits.length === 2 && !positive.hits.some(h => h.includes('near-miss')) };
}

// ---- arms ---------------------------------------------------------------------------------------------
async function armDeath() {
  const first = await searchUntil(180_000); step('cold', { served: first.servedAtMs, attempts: compact(first.attempts) });
  const w1 = currentWorker()!, s1 = lastServer()!; terminateIdentity(w1.identity, 71); const k1 = ms();
  const s1Gone = await until(() => !alive(s1.pid), 15_000);
  const second = await searchUntil(120_000);
  const w2 = currentWorker()!, s2 = lastServer()!;
  step('death1', { killAtMs: k1, oldServerGoneMs: s1Gone === null ? null : s1Gone - k1, toVectorMs: second.servedAtMs === null ? null : second.servedAtMs - k1,
    newWorker: w2.identity.startToken !== w1.identity.startToken, generations: [w1.generationsOpened, w2.generationsOpened],
    newServer: s2.pid !== s1.pid, attempts: compact(second.attempts), records: records() });
  terminateIdentity(w2.identity, 71); const k2 = ms();
  const lost = await until(() => { const e = readSupervisorExit(R); return e.status === 'ok' && e.record.exitClass === 'gpu_context_lost'; }, 60_000, 250);
  const dead = await until(async () => await tree.treeLiveness(R) === 'dead', 30_000, 250);
  step('death2', { killAtMs: k2, gpuContextLostMs: lost === null ? null : lost - k2, treeDeadMs: dead === null ? null : dead - k2,
    oldServerAlive: alive(s2.pid), records: records() });
  await recoveryPhase(k2);
}
async function recoveryPhase(fromMs: number) {
  const before: Attempt[] = []; let recovery0: unknown = null, unchanged = true, firstDue: number | null = null;
  const end = Date.now() + 200_000;
  let served: number | null = null;
  while (Date.now() < end) {
    const a = await searchOnce(); before.push(a);
    const rec = readGpuRecovery(R); const now = rec.status === 'ok' ? JSON.stringify(rec.record) : rec.status;
    if (recovery0 === null && rec.status === 'ok') recovery0 = rec.record;
    else if (recovery0 !== null && a.attempt !== 'recovery' && firstDue === null && now !== JSON.stringify(recovery0)) unchanged = false;
    if (a.attempt === 'recovery' && firstDue === null) firstDue = a.atMs;
    if (a.vector) { served = ms(); break; }
    await Bun.sleep(a.provider === 'null' ? 3000 : 1000);
  }
  const r0 = recovery0 as { nextAttemptAtMs?: number; lastFailureAtMs?: number; consecutiveFailures?: number } | null;
  step('recovery', { recovery0, delayMs: r0?.nextAttemptAtMs && r0.lastFailureAtMs ? r0.nextAttemptAtMs - r0.lastFailureAtMs : null,
    recordUnchangedWhilePolling: unchanged, firstRecoveryAdmissionMs: firstDue === null ? null : firstDue - fromMs,
    dueAtRelMs: r0?.nextAttemptAtMs ? r0.nextAttemptAtMs - (t0 + fromMs) : null,
    servedMs: served === null ? null : served - fromMs, attempts: compact(before), records: records(), health: spaceHealth(SPACE) });
}
async function armServerDeath() {
  const first = await searchUntil(180_000); step('cold', { served: first.servedAtMs, attempts: compact(first.attempts) });
  const w1 = currentWorker()!, s1 = lastServer()!; process.kill(s1.pid); const k = ms();
  const gone = await until(() => !alive(s1.pid), 15_000);
  const probe = await searchOnce();
  const workerGone = await until(() => !alive(w1.identity.processId), 30_000);
  const again = await searchUntil(120_000); const w2 = currentWorker()!, s2 = lastServer()!;
  step('server-death', { killAtMs: k, serverGoneMs: gone === null ? null : gone - k, discoveringCall: probe,
    workerExitedMs: workerGone === null ? null : workerGone - k, toVectorMs: again.servedAtMs === null ? null : again.servedAtMs - k,
    newWorker: w2.identity.startToken !== w1.identity.startToken, newServer: s2.pid !== s1.pid,
    attempts: compact(again.attempts), records: records() });
}
async function armHang() {
  const first = await searchUntil(180_000); step('cold', { served: first.servedAtMs, attempts: compact(first.attempts) });
  const w1 = currentWorker()!, s1 = lastServer()!; await suspend(w1.identity.processId, w1.identity.startToken); const k = ms();
  const probe = await searchOnce();
  const workerGone = await until(() => !alive(w1.identity.processId), custodyMs + 60_000);
  const serverGone = await until(() => !alive(s1.pid), 30_000);
  const again = await searchUntil(120_000); const w2 = currentWorker()!;
  step('hang', { suspendAtMs: k, callDuringHang: probe, workerTerminatedMs: workerGone === null ? null : workerGone - k,
    serverGoneMs: serverGone === null ? null : serverGone - k, toVectorMs: again.servedAtMs === null ? null : again.servedAtMs - k,
    newWorker: w2.identity.startToken !== w1.identity.startToken, attempts: compact(again.attempts), records: records() });
}
async function armServerHang() {
  const first = await searchUntil(180_000); step('cold', { served: first.servedAtMs, attempts: compact(first.attempts) });
  const w1 = currentWorker()!, s1 = lastServer()!; await suspend(s1.pid); const k = ms();
  const probe = await searchOnce();
  const serverGone = await until(() => !alive(s1.pid), 90_000);
  const workerGone = await until(() => !alive(w1.identity.processId), 30_000);
  const again = await searchUntil(120_000); const w2 = currentWorker()!;
  step('server-hang', { suspendAtMs: k, callDuringHang: probe, serverGoneMs: serverGone === null ? null : serverGone - k,
    workerExitedMs: workerGone === null ? null : workerGone - k, toVectorMs: again.servedAtMs === null ? null : again.servedAtMs - k,
    newWorker: w2.identity.startToken !== w1.identity.startToken, attempts: compact(again.attempts), records: records() });
}
async function armOom() {
  // Sean's scenario: the GPU is held (injected OOM at model load) until "the game exits" (the marker is removed).
  const held: Attempt[] = [];
  const lost = await until(async () => { held.push(await searchOnce()); const e = readSupervisorExit(R);
    return e.status === 'ok' && e.record.exitClass === 'gpu_context_lost'; }, 90_000, 1000);
  step('oom', { gpuContextLostMs: lost, injected: serverLines().filter(l => l.kind === 'injected_oom').length,
    serversLaunched: serverLines().filter(l => l.kind === 'server').length, attempts: compact(held), records: records() });
  const r = readGpuRecovery(R);
  const dueIn = r.status === 'ok' ? r.record.nextAttemptAtMs - Date.now() : 0;
  // The game exits ten seconds before the deadline.
  await Bun.sleep(Math.max(0, dueIn - 10_000));
  unlinkSync(oomMarker); step('game-exits', { dueInMs: dueIn });
  await recoveryPhase(ms());
}
async function armOffload() {
  const attempts: Attempt[] = [];
  const refused = await until(async () => { const a = await searchOnce(); attempts.push(a);
    return a.provider === 'null' && a.skipped === 'model_setup_refused'; }, 120_000, 1000);
  const launched = serverLines().filter(l => l.kind === 'server').length;
  step('refused', { refusedAtMs: refused, attempts: compact(attempts), servable: spaceServableHere(toolLayer, SPACE),
    health: spaceHealth(SPACE), serversLaunched: launched, records: records() });
  const later: Attempt[] = []; const end = Date.now() + 30_000;
  while (Date.now() < end) { later.push(await searchOnce()); await Bun.sleep(5000); }
  step('no-retry', { attempts: compact(later), serversLaunchedSince: serverLines().filter(l => l.kind === 'server').length - launched,
    records: records() });
}
async function armRestart() {
  const before = readSpaceRefusal(R);
  const first = await searchUntil(180_000);
  step('restart', { refusalRecordPresent: before !== null, refusalKind: before?.kind ?? null, servedMs: first.servedAtMs,
    attempts: compact(first.attempts), health: spaceHealth(SPACE), records: records() });
}
async function armCpuOnly() {
  const chosen = providerForSpace(toolLayer, SPACE);
  step('cpu-only', { providerForSpace: chosen.provider === null ? chosen.reason : 'provider', servable: spaceServableHere(toolLayer, SPACE),
    realmDirectoryCreated: existsSync(R), serversLaunched: serverLines().length });
}
async function armDup() {
  const a = composeSpaceBroker(QWEN3_8B_SPACE, options), b = composeSpaceBroker(QWEN3_8B_SPACE, options);
  if (!a.ok || !b.ok) throw new Error('CP108_ARMS_COMPOSE');
  let first: unknown = null; const end = Date.now() + 180_000;
  while (Date.now() < end) {
    const r = await a.composition.providers.background.embedDocumentBatchAttributed(['cp108 duplicate-client control one']);
    if (r.vectors[0]) { first = { servedAtMs: ms() }; break; }
    await Bun.sleep(1000);
  }
  const second = await b.composition.providers.background.embedDocumentBatchAttributed(['cp108 duplicate-client control two', 'three']);
  const firstAgain = await a.composition.providers.background.embedDocumentBatchAttributed(['cp108 duplicate-client control four']);
  step('dup', { first, secondClient: { vectors: second.vectors.map(v => !!v), failureClass: second.failureClass ?? null },
    firstClientAfter: firstAgain.vectors.map(v => !!v), records: records() });
  await a.composition.client.close(); await b.composition.client.close();
}
async function armPriv(verbose: boolean) {
  const marker = `CP108PRIV${randomBytes(12).toString('hex').toUpperCase()}`;
  result.scanner = calibrateScanner(marker);
  const q = `${marker} which stream owns the broker worker for the 8B space?`;
  const doc = `${marker} The stream A worker serves the 8B space through a llama.cpp server on loopback.`;
  const providers = spaceProviders(toolLayer, SPACE);
  if (providers.foreground === null) throw new Error('CP108_ARMS_NO_PROVIDER');
  const bg = providers.background as unknown as { embedDocumentBatchAttributed(texts: string[]): Promise<{ vectors: readonly (Float32Array | null)[]; failureClass?: string }> };
  // Startup path: a question and a document submitted before READY.
  const [startQ, startDoc] = await Promise.all([searchOnce(q, false),
    bg.embedDocumentBatchAttributed([doc]).then(r => ({ vectors: r.vectors.map(v => !!v), failureClass: r.failureClass ?? null }))]);
  const served = await searchUntil(120_000);
  step('startup', { question: startQ, document: startDoc, servedAtMs: served.servedAtMs });
  // Success path.
  const okQ = await searchOnce(q, false);
  const okDoc = await bg.embedDocumentBatchAttributed([doc]);
  step('success', { question: okQ, document: okDoc.vectors.map(v => !!v) });
  if (verbose) { await finishPriv(marker); return; }
  // Error path 1: token-dense inputs within the 2,048-unit cut, sized to exceed the 4,095-token context.
  // Pseudo-random rare BMP characters (3 UTF-8 bytes, 1 UTF-16 unit each; byte-level BPE splits most into 2-3 tokens).
  const rare = (base: number, span: number, n: number) => {
    let x = 12345, s = '';
    for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2147483648; s += String.fromCharCode(base + (x % span)); }
    return s;
  };
  const dense = [`${marker} ${rare(0xA000, 0x48C, 1990)}`, `${marker} ${rare(0x3400, 0x19B5, 1990)}`, `${marker} ${rare(0x1400, 0x26A, 1990)}`];
  const denseResults = [];
  for (const text of dense) {
    const r = await bg.embedDocumentBatchAttributed([text]);
    denseResults.push({ units: text.length, vector: !!r.vectors[0], failureClass: r.failureClass ?? null });
  }
  step('error-input', { results: denseResults, health: spaceHealth(SPACE) });
  // Timeout path: the server hangs; the worker's inference deadline kills it.
  const s1 = lastServer()!; await suspend(s1.pid);
  const timeoutQ = await searchOnce(q, false);
  const gone = await until(() => !alive(s1.pid), 90_000);
  step('timeout', { question: timeoutQ, serverGoneMs: gone });
  const back = await searchUntil(120_000);
  // Error path 2: the server dies under a request carrying the marker.
  const s2 = lastServer()!; process.kill(s2.pid); await until(() => !alive(s2.pid), 15_000);
  const errQ = await searchOnce(q, false);
  const errDoc = await bg.embedDocumentBatchAttributed([doc]);
  step('error-death', { recoveredBefore: back.servedAtMs, question: errQ, document: { vectors: errDoc.vectors.map(v => !!v), failureClass: errDoc.failureClass ?? null } });
  const final = await searchUntil(120_000);
  step('served-after', { servedAtMs: final.servedAtMs, records: records() });
  await finishPriv(marker);
}
async function finishPriv(marker: string) {
  const mid = scan(runRoot, marker, [teeDir, out]);
  await teardown();
  const end = scan(runRoot, marker, [teeDir, out]);
  const tee = existsSync(teeDir) ? readdirSync(teeDir).map(name => {
    const data = readFileSync(join(teeDir, name));
    return { name, bytes: data.length, markerHits: data.toString('utf8').split(marker).length - 1 };
  }) : [];
  // The marker itself is never written to the result; only counts and file names.
  result.priv = { markerLength: marker.length, filesMidRun: { files: mid.files, bytes: mid.bytes, hits: mid.hits },
    filesAfterTeardown: { files: end.files, bytes: end.bytes, hits: end.hits }, captured: tee,
    capturedHitsTotal: tee.reduce((n, t) => n + t.markerHits, 0) };
  save();
}

try {
  switch (arm) {
    case 'death': await armDeath(); break;
    case 'server-death': await armServerDeath(); break;
    case 'hang': await armHang(); break;
    case 'server-hang': await armServerHang(); break;
    case 'oom': await armOom(); break;
    case 'offload': await armOffload(); break;
    case 'restart': await armRestart(); break;
    case 'cpu-only': await armCpuOnly(); break;
    case 'dup': await armDup(); break;
    case 'priv': await armPriv(false); break;
    case 'priv-verbose': await armPriv(true); break;
    default: throw new Error('CP108_ARMS_UNKNOWN');
  }
  result.ok = true;
} catch (error) {
  result.ok = false; result.error = error instanceof Error ? error.message : 'unknown';
} finally {
  if (arm !== 'cpu-only' && !tornDown) await teardown().catch(() => step('teardown-failed'));
  if (existsSync(oomMarker)) unlinkSync(oomMarker);
  result.finishedAt = new Date().toISOString(); save();
  process.exit(result.ok ? 0 : 1);
}
