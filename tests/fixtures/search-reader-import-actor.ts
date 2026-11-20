/**
 * CP-stm-107 §6.2.6 T10 import-effects actor. A fresh Bun process dynamically imports packet roots under JS-level guards, then prints one JSON receipt.
 *   bun --no-env-file <this file> <absolute packet root> <relative root> [<relative root> ...]
 * Exit 0 clean, 1 effect found, 3 import failed or a floating rejection/throw, 2 usage. An effect is a guarded call whose stack holds a packet-root frame (fs, env, process, fact, network,
 * sql, spawn, worker, ffi, timer, listener, host) or a globalThis delta (string key: global, symbol key: host; only `__samsDebugState` is accepted).
 * Guards record before they block, so a catching importer is still seen. Not observable here: receipt.guardMisses.
 */
import { createRequire } from 'node:module';
import { isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';

const bootMs = performance.now();
const [packetArg, ...rels] = process.argv.slice(2);
if (!packetArg || !isAbsolute(packetArg) || !rels.length || rels.some(r => isAbsolute(r) || normalize(r).startsWith('..'))) {
  console.error('usage: bun --no-env-file <actor> <absolute packet root> <relative root> [<relative root> ...]');
  process.exit(2);
}
const norm = (p: string) => p.replaceAll('\\', '/').replace(/^file:\/\/\//, '').toLowerCase();
const root = norm(packetArg).replace(/\/+$/, '') + '/', self = norm(import.meta.path);
const req = createRequire(import.meta.url); // builtins by require: an ESM import of fs would fix its named exports before the guards exist
const R = (m: string): any => { try { return req(m); } catch { misses.push(`${m} (not loadable)`); return {}; } };
Error.stackTraceLimit = 40;
const uncaught: string[] = []; // a floating rejection or throw during import must end in a receipt, not a crash
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (e: unknown) => { uncaught.push(`${ev}: ${String((e as Error)?.message ?? e).slice(0, 200)}`); });
type Mode = 'throw' | 'self' | 'timer' | 'read';
type Eff = { phase: string; cat: string; api: string; at: string; n: number };
const effects = new Map<string, Eff>(), passthrough: Record<string, number> = {}, misses = ['Bun.env', 'import.meta.env', 'native loader/module/asset reads', 'native env reads (os.homedir)', 'stdio writes'];
const workerRoot = 'src/host/v2/search-reader-worker.ts', workerHooks: string[] = [];
let phase = 'cold';

/** True (and recorded) when the first packet-root stack frame exists; runtime-internal callers are passed through and only counted. */
function hit(cat: string, api: string, workerHook?: string): boolean {
  let at: string | null = null;
  for (const line of (new Error().stack ?? '').split('\n')) { // top-level module frames can lack :line:col; the actor's own frames never count
    const m = /\(([^()]+?)(?::(\d+):\d+)?\)\s*$/.exec(line) ?? /^\s*at\s+([^()\s][^()]*?)(?::(\d+):\d+)?\s*$/.exec(line), f = m ? norm(m[1]!) : '';
    if (f !== self && f.startsWith(root)) { at = f.slice(root.length) + (m![2] ? `:${m![2]}` : ''); break; }
  }
  if (!at) { passthrough[cat] = (passthrough[cat] ?? 0) + 1; return false; }
  if (workerHook && rels.includes(workerRoot) && at.split(':')[0] === workerRoot && !workerHooks.includes(workerHook)) {
    workerHooks.push(workerHook); return true;
  }
  const key = `${phase}|${cat}|${api}|${at}`, e = effects.get(key);
  if (e) e.n++; else effects.set(key, { phase, cat, api, at, n: 1 });
  return true;
}
const TIMER = { ref() { return this; }, unref() { return this; }, hasRef: () => false, refresh() { return this; }, close() {}, [Symbol.toPrimitive]: () => 0 };
function guard(cat: string, api: string, orig: any, mode: Mode, deep = true): any {
  const g: any = function (this: any, ...args: any[]) {
    if (!hit(cat, api)) return new.target ? Reflect.construct(orig, args) : Reflect.apply(orig, this, args);
    if (mode === 'throw') throw new Error(`T10 import effect blocked: ${cat} ${api}`);
    return mode === 'self' ? this : mode === 'timer' ? TIMER : Reflect.apply(orig, this, args);
  };
  if (deep) for (const p of Object.keys(orig)) if (typeof orig[p] === 'function') g[p] = guard(cat, `${api}.${p}`, orig[p], mode, false); // e.g. fs.realpathSync.native
  return g;
}
const put = (o: any, k: string, v: unknown, label: string) => { // Bun.* are writable but not configurable: assign; read-only ones (Bun.env, Bun.plugin) stay reported misses
  try { Object.defineProperty(o, k, { value: v, configurable: true, writable: true, enumerable: true }); } catch { try { o[k] = v; } catch { /* read-only */ } }
  if (o[k] !== v) misses.push(label);
};
const wrap = (o: any, names: string[], cat: string, mode: Mode, label: string) => { for (const k of names) if (typeof o?.[k] === 'function') put(o, k, guard(cat, `${label}.${k}`, o[k], mode), `${label}.${k}`); };
const lower = (m: any) => Object.keys(m).filter(k => /^[a-z]/.test(k) && typeof m[k] === 'function');
const B: any = Bun, P: any = process, G: any = globalThis, TM = ['setTimeout', 'setInterval', 'setImmediate'];
const NET = ['request', 'get', 'createServer', 'connect', 'createConnection', 'createSecureServer', 'createSocket', 'lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'reverse'];

const t1 = performance.now();
for (const m of ['node:fs', 'node:fs/promises']) wrap(R(m), lower(R(m)), 'fs', 'throw', m);
wrap(B, ['file', 'write', 'build', 'mmap'], 'fs', 'throw', 'Bun');
for (const m of ['node:net', 'node:http', 'node:https', 'node:http2', 'node:tls', 'node:dgram', 'node:dns', 'node:dns/promises']) wrap(R(m), NET, 'network', 'throw', m);
wrap(G, ['fetch', 'WebSocket', 'EventSource'], 'network', 'throw', 'globalThis'); wrap(B, ['serve', 'connect', 'listen', 'udpSocket'], 'network', 'throw', 'Bun');
wrap(R('node:child_process'), ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'], 'spawn', 'throw', 'node:child_process'); wrap(B, ['spawn', 'spawnSync', '$'], 'spawn', 'throw', 'Bun');
wrap(G, ['Worker'], 'worker', 'throw', 'globalThis'); wrap(R('node:worker_threads'), ['Worker'], 'worker', 'throw', 'node:worker_threads');
wrap(P, ['exit', 'abort', 'kill', 'reallyExit', 'chdir', 'umask', 'emitWarning', 'setUncaughtExceptionCaptureCallback', 'binding', '_linkedBinding'], 'process', 'throw', 'process');
wrap(P, ['dlopen'], 'ffi', 'throw', 'process'); wrap(R('bun:ffi'), ['dlopen'], 'ffi', 'throw', 'bun:ffi'); wrap(B, ['plugin'], 'host', 'throw', 'Bun');
wrap(P, ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener', 'off', 'removeListener', 'removeAllListeners'], 'listener', 'self', 'process');
const addEvent = G.addEventListener;
put(G, 'addEventListener', function (this: unknown, type: string, listener: unknown, ...options: unknown[]) {
  if (!hit('listener', 'globalThis.addEventListener', type === 'message' && typeof listener === 'function' && !options.length ? 'message' : undefined)) {
    return addEvent.call(this, type, listener, ...options);
  }
}, 'globalThis.addEventListener');
put(G, 'postMessage', (msg?: { ready?: unknown; protocol?: unknown; closure?: unknown }) => {
  const ready = msg?.ready === true && msg.protocol === 1 && typeof msg.closure === 'string' && /^[0-9a-f]{64}$/.test(msg.closure);
  hit('host', 'globalThis.postMessage', ready ? 'ready' : undefined);
}, 'globalThis.postMessage');
for (const [o, l] of [[G, 'globalThis'], [R('node:timers'), 'node:timers'], [R('node:timers/promises'), 'node:timers/promises']] as const) wrap(o, TM, 'timer', 'timer', l);
wrap(P, ['nextTick'], 'timer', 'timer', 'process'); wrap(B, ['sleep', 'sleepSync'], 'timer', 'timer', 'Bun');
wrap(P, ['cwd', 'uptime'], 'fact', 'read', 'process'); wrap(R('node:os'), lower(R('node:os')), 'fact', 'read', 'node:os');
for (const k of ['platform', 'pid', 'ppid', 'arch', 'execPath', 'execArgv', 'argv', 'argv0', 'version', 'versions', 'release', 'title']) { // pure facts are still reported, never whitelisted here
  const d = Object.getOwnPropertyDescriptor(P, k);
  if (d) try { Object.defineProperty(P, k, { configurable: true, enumerable: d.enumerable, get() { hit('fact', `process.${k}`); return d.get ? d.get.call(this) : d.value; }, set(v) { d.set?.call(this, v); } }); } catch { misses.push(`process.${k}`); }
}
const sqlite = R('bun:sqlite');
put(sqlite, 'Database', new Proxy(sqlite.Database, { // construction and statics; instances cannot exist without construction
  construct(t, a, nt) { if (hit('sql', 'new Database')) throw new Error('T10 import effect blocked: sql new Database'); return Reflect.construct(t, a, nt); },
  get(t, k) { const v = Reflect.get(t, k, t); return typeof v === 'function' && k !== 'constructor' ? guard('sql', `Database.${String(k)}`, v, 'throw') : v; },
}), 'bun:sqlite.Database');
const realEnv = process.env, envHit = (api: string) => hit('env', api); // key names only: values are never read or recorded for packet callers
put(P, 'env', new Proxy(realEnv, {
  get: (t, k) => envHit(`process.env.${String(k)}`) ? undefined : Reflect.get(t, k), has: (t, k) => envHit(`in process.env.${String(k)}`) ? false : Reflect.has(t, k),
  ownKeys: t => envHit('process.env keys') ? [] : Reflect.ownKeys(t), getOwnPropertyDescriptor: (t, k) => envHit(`process.env.${String(k)}`) ? undefined : Reflect.getOwnPropertyDescriptor(t, k),
  set: (t, k, v) => envHit(`set process.env.${String(k)}`) ? true : Reflect.set(t, k, v), deleteProperty: (t, k) => envHit(`delete process.env.${String(k)}`) ? true : Reflect.deleteProperty(t, k),
}), 'process.env');
const instrumentMs = performance.now() - t1;

const snap = () => new Map(Reflect.ownKeys(globalThis).map(k => { const d = Object.getOwnPropertyDescriptor(globalThis, k)!; return [k, d.get || d.set ? undefined : d.value] as const; }));
const fmt = (k: PropertyKey) => typeof k === 'symbol' ? `Symbol.for(${JSON.stringify(Symbol.keyFor(k) ?? k.description)})` : String(k);
const delta = (a: Map<PropertyKey, unknown>, b: Map<PropertyKey, unknown>) => ({
  added: [...b.keys()].filter(k => !a.has(k)), removed: [...a.keys()].filter(k => !b.has(k)),
  changed: [...b.keys()].filter(k => a.has(k) && a.get(k) !== undefined && !Object.is(a.get(k), b.get(k))),
});
const heap = () => { Bun.gc(true); return process.memoryUsage().heapUsed; };

const urls = rels.map(r => pathToFileURL(join(packetArg, r)).href), WARM = 10;
const g0 = snap(), baselineHeapUsed = heap();
let importError: { name: string; message: string } | null = null;
const c0 = performance.now();
try { for (const u of urls) await import(u); } catch (e) { importError = { name: (e as Error)?.name ?? 'Error', message: String((e as Error)?.message ?? e).slice(0, 300) }; }
const coldMs = performance.now() - c0;
await new Promise<void>(r => setImmediate(() => r())); // let floating rejections surface before the receipt
const g1 = snap(), heapUsed = heap();
phase = 'warm';
const w0 = performance.now();
for (let i = 0; i < WARM; i++) for (const u of urls) { try { await import(u); } catch { /* the cold phase already reported it */ } }
const warmMs = (performance.now() - w0) / WARM, g2 = snap();

const accepted = ['__samsDebugState'], globals: Record<string, unknown> = { accepted: [] as string[] }, list = [...effects.values()];
for (const [ph, a, b] of [['cold', g0, g1], ['warm', g1, g2]] as const) {
  const d = delta(a, b);
  globals[ph] = Object.fromEntries(Object.entries(d).map(([n, ks]) => [n, ks.map(fmt)]));
  for (const [kind, ks] of Object.entries(d)) for (const k of ks) {
    if (typeof k === 'string' && accepted.includes(k) && kind === 'added') (globals.accepted as string[]).push(k);
    else list.push({ phase: ph, cat: typeof k === 'symbol' ? 'host' : 'global', api: `${kind} ${fmt(k)}`, at: '(globalThis delta)', n: 1 });
  }
}
const categories: Record<string, number> = {};
for (const e of list) categories[e.cat] = (categories[e.cat] ?? 0) + e.n;
const count = (ph: string) => list.filter(e => e.phase === ph).reduce((n, e) => n + e.n, 0);
const code = list.length ? 1 : importError || uncaught.length ? 3 : 0;
console.log(JSON.stringify({
  ok: code === 0, bun: Bun.version, osCache: 'uncontrolled', packetRoot: packetArg, roots: rels, bootMs, instrumentMs, coldMs, warmMs, warmPasses: WARM, baselineHeapUsed, heapUsed, globals,
  effects: list, categories, workerHooks, anchors: { once: count('cold'), warm: count('warm') }, passthrough, importError, uncaught, guardMisses: misses,
}));
process.exit(code);
