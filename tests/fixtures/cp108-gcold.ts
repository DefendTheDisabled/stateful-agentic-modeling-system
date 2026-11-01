/** CP-stm-108 G-COLD (§8.3) orchestrator. Interleaves cold- and warm-file-cache runs of cp108-gcold-run.ts, each in a
 * fresh process against one persistent realm root R (as production keeps R), waiting for the realm to idle-retire
 * (supervisor, worker and llama-server gone) before every run.
 * Cold file cache: the receipt's files are copied unbuffered (robocopy /J, timestamps kept, so the same receipt
 * verifies without rehash) into a fresh models root per cold run, then deleted. The instrument is the physical-disk
 * read counter of the run's volume: calibrated first (a fresh unbuffered copy read once = positive; the same file read
 * again = confusable negative). Warm: the canonical models root after a full read of the model file.
 * Usage: bun tests/fixtures/cp108-gcold.ts --out <abs dir> --models-root <abs M> --receipt <abs> --devvec <abs>
 *          [--runs 10] [--idle-ms 5000] [--kill-warm 1] [--unit 1] [--only warm|cold]
 */
import { dirname, isAbsolute, join } from 'node:path';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const outDir = args.get('--out'), M = args.get('--models-root'), receipt = args.get('--receipt'), devvec = args.get('--devvec');
if (!outDir || !M || !receipt || !devvec || ![outDir, M, receipt, devvec].every(isAbsolute)) throw new Error('CP108_GCOLD_ARGS');
const runs = Number(args.get('--runs') ?? '10'), idleMs = args.get('--idle-ms') ?? '5000', unit = args.get('--unit') ?? '1';
const killWarm = args.get('--kill-warm') === '1', only = args.get('--only'), patience = args.get('--patience') ?? '120000';
const kind = args.get('--kind') ?? 'sams_search'; // per-kind 8B patience: 'audn' lets --patience time a whole start in one call
const R = join(outDir, 'R');
mkdirSync(R, { recursive: true });
const runner = join(import.meta.dir, 'cp108-gcold-run.ts');
const files = (JSON.parse(readFileSync(receipt, 'utf8')) as { files: { path: string; bytes: number; mtimeNs: string }[] }).files;
const gguf = files.find(f => f.path.endsWith('.gguf'))!;
const log: Record<string, unknown>[] = [];
const save = () => writeFileSync(join(outDir, 'gcold-summary.json'), JSON.stringify(log, null, 1));

function pwsh(script: string): string {
  const p = Bun.spawnSync(['pwsh', '-NoProfile', '-NonInteractive', '-Command', script], { stdout: 'pipe', stderr: 'pipe' });
  return p.stdout.toString().trim();
}
const drive = outDir.slice(0, 2).toUpperCase(); // e.g. "C:"
function diskReadBytes(): number {
  return Number(pwsh(`(Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -match ' ${drive}' }).DiskReadBytesPersec`));
}
const rRaw = R.replace(/'/g, "''");
function realmAlive(): number {
  // Exclude this query's own process: its command line contains the pattern.
  return Number(pwsh(`@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -eq 'llama-server.exe' -or ($_.CommandLine -like '*${rRaw}\\*')) }).Count`));
}
async function waitRetired(limitMs: number): Promise<number | null> {
  const s = performance.now();
  while (performance.now() - s < limitMs) { if (realmAlive() === 0) return Math.round(performance.now() - s); await Bun.sleep(500); }
  return null;
}
function readAll(path: string): { ms: number; diskBytes: number } {
  const d0 = diskReadBytes(), s = performance.now();
  const fd = openSync(path, 'r'), buf = Buffer.allocUnsafe(8 << 20);
  try { while (readSync(fd, buf, 0, buf.length, null) > 0) { /* stream */ } } finally { closeSync(fd); }
  return { ms: Math.round(performance.now() - s), diskBytes: diskReadBytes() - d0 };
}
/** Unbuffered, timestamp-preserving copy of the receipt's files (only those) into root. */
function coldCopy(root: string): { ms: number; ok: boolean } {
  const s = performance.now();
  const byDir = new Map<string, string[]>();
  for (const f of files) { const d = dirname(f.path); byDir.set(d, [...(byDir.get(d) ?? []), f.path.slice(d.length + 1)]); }
  let ok = true;
  for (const [d, names] of byDir) {
    const p = Bun.spawnSync(['robocopy', join(M!, d), join(root, d), ...names, '/J', '/COPY:DAT', '/DCOPY:T', '/R:0', '/W:0', '/NJH', '/NJS', '/NP', '/NFL', '/NDL'],
      { stdout: 'pipe', stderr: 'pipe' });
    if ((p.exitCode ?? 16) >= 8) ok = false;
  }
  // The receipt binds size and mtime at 100 ns; a mismatch would force a full rehash and change what is measured.
  for (const f of files) {
    const st = statSync(join(root, f.path), { bigint: true });
    if (st.size !== BigInt(f.bytes) || st.mtimeNs.toString() !== f.mtimeNs) ok = false;
  }
  return { ms: Math.round(performance.now() - s), ok };
}
async function run(label: string, models: string, receiptPath: string, kill: boolean): Promise<void> {
  const retiredMs = await waitRetired(180_000);
  const receiptMtime = statSync(receiptPath).mtimeMs;
  const d0 = diskReadBytes();
  const out = join(outDir!, `${label}.json`);
  const p = Bun.spawn(['bun', runner, '--out', out, '--runtime-root', R, '--models-root', models, '--receipt', receiptPath,
    '--devvec', devvec!, '--idle-ms', idleMs, '--unit', unit, '--patience-ms', patience, '--kind', kind, ...(kill ? ['--kill-worker', '1'] : [])], { stdout: 'ignore', stderr: 'pipe' });
  const code = await p.exited;
  const diskBytes = diskReadBytes() - d0;
  let r: Record<string, any> = {};
  try { r = JSON.parse(readFileSync(out, 'utf8')); } catch { /* recorded below */ }
  const firstAttempts = (r.firstAttempts ?? []) as { vector: boolean; cosine: number | null }[];
  log.push({ label, exit: code, priorRetireWaitMs: retiredMs, firstVectorMs: r.firstVectorMs ?? null,
    attempts: firstAttempts.length, cosine: firstAttempts.at(-1)?.cosine ?? null,
    deathVectorMs: r.death?.vectorAfterKillMs ?? null, deathServerGoneMs: r.death?.serverGoneMs ?? null,
    newWorker: r.replacement?.newWorker ?? null, diskReadMiB: Math.round(diskBytes / 1048576),
    receiptRewritten: statSync(receiptPath).mtimeMs !== receiptMtime });
  save();
}

// Calibration: the instrument must see a cold read and not see a warm one of the same file.
const cal = join(outDir, 'cal');
rmSync(cal, { recursive: true, force: true }); mkdirSync(cal, { recursive: true });
const calCopy = coldCopy(cal);
const calCold = readAll(join(cal, gguf.path));
const calWarm = readAll(join(cal, gguf.path));
log.push({ label: 'calibration', copyMs: calCopy.ms, copyOk: calCopy.ok, ggufMiB: Math.round(gguf.bytes / 1048576),
  coldRead: calCold, warmRead: calWarm });
save();
rmSync(cal, { recursive: true, force: true });
log.push({ label: 'warm-preread', read: readAll(join(M, gguf.path)) });
save();

for (let i = 1; i <= runs; i++) {
  if (only !== 'warm') {
    const root = join(outDir, `cold-${i}`);
    rmSync(root, { recursive: true, force: true }); mkdirSync(root, { recursive: true });
    const c = coldCopy(root);
    const rc = join(root, 'receipt.json'); copyFileSync(receipt, rc);
    if (!c.ok) { log.push({ label: `cold-${i}`, copyFailed: true }); save(); }
    else await run(`cold-${i}`, root, rc, false);
    await waitRetired(180_000);
    rmSync(root, { recursive: true, force: true });
  }
  if (only !== 'cold') {
    const rw = join(outDir, `warm-${i}-receipt.json`); copyFileSync(receipt, rw);
    // This machine's file cache holds about one 8 GB model: a cold run's copy evicts the canonical file, so
    // warm it immediately before each warm run (after the previous realm has retired). The run's own disk
    // reads confirm it stayed warm.
    await waitRetired(180_000);
    log.push({ label: `warm-${i}-preread`, read: readAll(join(M, gguf.path)) });
    await run(`warm-${i}`, M, rw, killWarm);
  }
}
await waitRetired(180_000);
log.push({ label: 'end', realmAlive: realmAlive() });
save();
process.exit(0);
