/** CP-stm-108 stream F harness: real 8B fills on database COPIES through the production drain, check and commit.
 * Run only through cp108-fill-run.ts (isolated XDG/home/app-data/temp under the run root). Content-free output:
 * counts, ids, timings, cosines; never entry text.
 *
 *   copy  --source <live sams.db> --dest <copy> --out <json>
 *         Read-only source connection, VACUUM INTO, integrity_check on the copy.
 *   fill  --db <copy> --consumers state[,files,sessions] --run-root <abs> --models-root <abs M> --receipt <abs owned>
 *         --out <json> [--idle-ms N] [--sample-ms N]
 *         The plugin's open sequence (ensureIndexTables, migrations, recovery startup, vec schema, startup resets);
 *         pin the named consumers to the 8B with the production command; the production drain (drainSpaceFamilies)
 *         through the production resolver (stream A's background provider); then the production supervisor step
 *         (reconcile, checks incl. the 32-vector integrity sample, BEGIN IMMEDIATE commit).
 *
 * Observation only: a forwarding proxy times each provider call; a timer samples family counts and nvidia-smi.
 * canServe is injected for the 8B until stream A's servability function lands (delegation item 1).
 * Author: Associate-Opus (CP-108 stream F, ses_e6b8d49bfffeS4rZX9DpabU8ns) 2026-10-31 */
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { loadExtensions, openDatabase } from '../../src/core/database.js';
import { applyVecSchema, ensureIndexTables } from '../../src/core/schema.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { defaultSpaceProviderResolver, drainSpaceFamilies, type SpaceProviderResolver } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, defaultCanServe, familyCounts, pinSpace, spaceSwitchStatus, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { registerSpaceContext } from '../../src/embedding/space-query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { consumerFamilies, PIECE_THRESHOLD_UNITS, readVectorConsumer, type VectorConsumer } from '../../src/embedding/space-families.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { vectorFamily } from '../../src/embedding/vector-family.js';
import { familyIntegrityGate, inputFingerprint, NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { readStateVectors, stateSpaces } from '../../src/embedding/state-vectors.js';
import { fileSourceState } from '../../src/files/source-state.js';
import { ENTRY_TYPES, type EmbeddingProvider } from '../../src/types.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const args = new Map<string, string>();
for (let i = 1; i < argv.length; i += 2) args.set(argv[i]!, argv[i + 1]!);
const need = (k: string) => { const v = args.get(k); if (!v) throw new Error(`CP108_FILL_ARG ${k}`); return v; };
const Q = QWEN3_8B_SPACE;
const ACTIVE = ENTRY_TYPES.map(t => `'${t}'`).join(',');
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const iso = () => new Date().toISOString();
const result: Record<string, unknown> = { cmd, startedAt: iso(), pid: process.pid };
// Isolation guard: the runner sets XDG_STATE_HOME under the run root; refuse to run against the live environment.
if (!process.env.CP108_FILL_ISOLATED) throw new Error('CP108_FILL_NOT_ISOLATED: run through cp108-fill-run.ts');
// The embedding operational log goes to the isolated XDG config the runner set; emit() copies its lines in.
const oplogPath = join(process.env.XDG_CONFIG_HOME ?? '', 'opencode', 'logs', 'sams', 'embedding-operational.log');
const oplogStart = fileBytes(oplogPath) ?? 0;

function emit(out: string): void {
  result.finishedAt = iso(); result.elapsedMs = ms();
  try { result.oplog = readFileSync(oplogPath, 'utf8').slice(oplogStart).split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { result.oplog = []; }
  writeFileSync(out, JSON.stringify(result, (_k, v) => v instanceof Map ? Object.fromEntries(v) : v, 1) + '\n');
}
function fileBytes(p: string): number | null { try { return statSync(p).size; } catch { return null; } }

async function gpu(): Promise<{ usedMiB: number; totalMiB: number; util: number } | null> {
  try {
    const p = Bun.spawn(['nvidia-smi', '--query-gpu=memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], { stdout: 'pipe', stderr: 'ignore' });
    const text = (await new Response(p.stdout).text()).trim().split('\n')[0] ?? '';
    const [u, t, g] = text.split(',').map(s => Number(s.trim()));
    return Number.isFinite(u) ? { usedMiB: u!, totalMiB: t!, util: g! } : null;
  } catch { return null; }
}

// ─── copy ───────────────────────────────────────────────────────────────────
if (cmd === 'copy') {
  const source = need('--source'), dest = need('--dest'), out = need('--out');
  if (existsSync(dest)) throw new Error('CP108_FILL_DEST_EXISTS');
  result.source = { path: source, bytes: fileBytes(source), walBytes: fileBytes(`${source}-wal`), at: iso() };
  const src = new Database(source, { readonly: true });
  src.exec('PRAGMA busy_timeout=10000');
  result.sourceVec = loadExtensions(src).vecLoaded;
  result.sourceSchema = src.query('SELECT MAX(version) AS v FROM schema_migrations').get();
  const s = performance.now();
  src.query('VACUUM INTO ?').run(dest);
  result.vacuumMs = Math.round(performance.now() - s);
  src.close();
  const copy = new Database(dest);
  const c = performance.now();
  const integrity = copy.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all().map(r => r.integrity_check);
  result.integrity = { ms: Math.round(performance.now() - c), ok: integrity.length === 1 && integrity[0] === 'ok', lines: integrity.slice(0, 5) };
  result.copy = { path: dest, bytes: fileBytes(dest), schema: copy.query('SELECT MAX(version) AS v FROM schema_migrations').get(),
    stateRows: copy.query(`SELECT count(*) AS n FROM state_entries WHERE type IN (${ACTIVE})`).get(),
    maxStateId: copy.query('SELECT max(id) AS n FROM state_entries').get() };
  copy.close();
  emit(out);
  process.exit(0);
}

// ─── open (the plugin's sequence, plugin/index.ts) ─────────────────────────
function openAsPlugin(path: string): { db: Database; vecLoaded: boolean } {
  const db = openDatabase(path);
  const vecLoaded = loadExtensions(db).vecLoaded;
  if (!vecLoaded) throw new Error('CP108_FILL_VEC');
  const s = performance.now();
  const ensured = ensureIndexTables(db, { vecLoaded });
  const mig = initializeProjectDatabase(db).migrationResult;
  if (!mig.success) throw new Error(`CP108_FILL_MIGRATION ${mig.error}`);
  prepareVectorRecoveryStartup(db);
  applyVecSchema(db);
  const files = db.prepare("UPDATE project_files SET embedding_status='pending' WHERE embedding_status='in_progress'").run().changes;
  const sessions = db.prepare("UPDATE session_message_embeddings SET embedding_status='pending' WHERE embedding_status='in_progress'").run().changes;
  const state = db.prepare(`UPDATE state_entries SET embedding_status='pending' WHERE embedding_status IN ('in_progress','failed') AND type IN (${ACTIVE})`).run().changes;
  result.open = { ms: Math.round(performance.now() - s), ensureIndexTables: ensured.outcome, created: ensured.created, dropped: ensured.dropped,
    migration: { current: mig.current_version, applied: mig.applied }, resets: { files, sessions, state } };
  return { db, vecLoaded };
}

/** What a complete 8B state family must hold (§12.3, §12.4): one lead per active-type row, superseded included, and
 * one piece set of splitBalancedSpans(content, 2048) per row longer than 2,048 UTF-16 units. */
function stateCensus(db: Database) {
  const rows = db.query<{ id: number; content: string; type: string; status: string | null }, []>(
    `SELECT id, content, type, epistemic_status AS status FROM state_entries WHERE type IN (${ACTIVE})`).all();
  let long = 0, pieces = 0, units = 0, maxUnits = 0;
  const byStatus: Record<string, number> = {};
  for (const r of rows) {
    units += r.content.length; maxUnits = Math.max(maxUnits, r.content.length);
    byStatus[r.status ?? 'null'] = (byStatus[r.status ?? 'null'] ?? 0) + 1;
    if (r.content.length > PIECE_THRESHOLD_UNITS) { long++; pieces += splitBalancedSpans(r.content, PIECE_THRESHOLD_UNITS).length; }
  }
  return { rows: rows.length, byStatus, long, pieces, texts: rows.length + pieces, totalUnits: units, maxUnits };
}

function counts(db: Database, consumer: VectorConsumer) {
  const row = readVectorConsumer(db, consumer);
  if (!row) return null;
  const out: Record<string, unknown> = { generation: row.generation, active: row.active_table, target: row.target_table, retained: row.retained_table,
    pinned: row.pinned_space, activeSince: row.active_since };
  for (const f of consumerFamilies(db, consumer, row)) {
    const s = performance.now();
    out[f.role] = { table: f.table, legacy: f.legacy, present: f.present, parked: f.parked,
      counts: f.present ? familyCounts(db, consumer, f) : null, countMs: Math.round(performance.now() - s) };
  }
  return out;
}

/** Per-space provenance whose fingerprint does not match its row's current text (must be 0), and gone rows. */
function staleProvenance(db: Database, consumer: VectorConsumer) {
  const set = consumerFamilies(db, consumer).find(f => f.set?.space.spaceId === Q.spaceId)?.set;
  if (!set) return null;
  const family = vectorFamily(set.lead)!;
  const rows = db.query<{ id: number; sha: string }, [string]>('SELECT vec_rowid AS id, input_sha256 AS sha FROM vector_provenance WHERE vec_table=?').all(set.lead);
  let stale = 0, gone = 0;
  for (const r of rows) { const src = family.readSource(db, r.id); if (!src) { gone++; continue; } if (inputFingerprint(src.text, Q) !== r.sha) stale++; }
  const physical = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${set.lead}`).get()!.n;
  return { lead: set.lead, provenance: rows.length, physical, stale, gone, gate: familyIntegrityGate(db, set.lead),
    pieceSets: set.pieces ? db.query<{ n: number; p: number }, []>(`SELECT count(*) AS n, coalesce(sum(n),0) AS p FROM ${set.pieces}`).get() : null };
}

// ─── fill ───────────────────────────────────────────────────────────────────
if (cmd === 'fill') {
  const dbPath = need('--db'), out = need('--out'), runRoot = need('--run-root'), modelsRoot = need('--models-root'), receipt = need('--receipt');
  if (![dbPath, runRoot, modelsRoot, receipt].every(isAbsolute)) throw new Error('CP108_FILL_ABSOLUTE');
  const consumers = need('--consumers').split(',') as VectorConsumer[];
  const idleMs = Number(args.get('--idle-ms') ?? '60000');
  const sampleMs = Number(args.get('--sample-ms') ?? '30000');
  const callsFile = join(runRoot, `calls-${consumers.join('-')}.jsonl`);
  mkdirSync(join(runRoot, 'R'), { recursive: true });
  result.db = dbPath; result.consumers = consumers; result.space = Q.spaceId;
  result.gpuBefore = await gpu();

  const { db } = openAsPlugin(dbPath);
  if (consumers.includes('state')) result.census = stateCensus(db);
  result.fileSource = (() => { const s = fileSourceState(db, { verifySpans: false }); return { state: s.state, layout: s.layout_version, generation: s.layout_generation, boundOk: s.exception_bound_ok }; })();
  result.before = Object.fromEntries(consumers.map(c => [c, counts(db, c)]));

  // The tool layer's nomic provider stand-in: only its registered composition context matters to stream A.
  const toolLayer = { embeddingMode: 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
  registerSpaceContext([toolLayer], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
    runtimeRoot: join(runRoot, 'R'), idleShutdownMs: idleMs });
  const production = defaultSpaceProviderResolver(toolLayer);
  // Observation proxy: one line per provider call (texts, UTF-16 units, ms, vectors returned).
  const proxies = new WeakMap<object, EmbeddingProvider>();
  let calls = 0, texts = 0, nulls = 0, callMsTotal = 0;
  const observe = (p: EmbeddingProvider): EmbeddingProvider => {
    let proxy = proxies.get(p);
    if (proxy) return proxy;
    proxy = new Proxy(p, { get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== 'embedDocumentBatchAttributed' || typeof value !== 'function') return value;
      return async (batch: string[]) => {
        const s = performance.now(), at = ms();
        const r = await (value as (b: string[]) => Promise<{ vectors: (Float32Array | null)[]; failureClass?: string }>).call(target, batch);
        const took = performance.now() - s;
        const got = r.vectors.filter(Boolean).length;
        calls++; texts += batch.length; nulls += batch.length - got; callMsTotal += took;
        appendFileSync(callsFile, JSON.stringify({ at, n: batch.length, units: batch.reduce((a, t) => a + t.length, 0),
          maxUnits: Math.max(...batch.map(t => t.length)), ms: Math.round(took), got, failureClass: r.failureClass ?? null }) + '\n');
        return r;
      };
    } }) as EmbeddingProvider;
    proxies.set(p, proxy);
    return proxy;
  };
  const resolver: SpaceProviderResolver = id => { const r = production(id); return r.provider ? { provider: observe(r.provider) } : r; };
  const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
    canServe: s => s === Q.spaceId || s === Q.label || defaultCanServe(s), vecLoaded: true };

  result.pin = pinSpace(db, Q.spaceId, 'CP-108 stream F real fill on a copy', env, consumers);
  result.afterPin = Object.fromEntries(consumers.map(c => [c, counts(db, c)]));
  if (args.get('--dry') === '1') { db.close(); emit(out); process.exit(0); } // open, census and pin only: no model starts

  // Sampler: family progress and GPU memory, between drain awaits (no transaction is held over an await).
  const samples: unknown[] = [];
  const gpuSeries: { at: number; usedMiB: number; util: number }[] = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await Bun.sleep(5000);
      if (!sampling) break;
      const g = await gpu(); if (g) gpuSeries.push({ at: ms(), usedMiB: g.usedMiB, util: g.util });
      if (gpuSeries.length % Math.max(1, Math.round(sampleMs / 5000)) === 0) {
        try {
          const s = performance.now();
          const snap: Record<string, unknown> = { at: ms(), calls, texts };
          for (const c of consumers) {
            const row = readVectorConsumer(db, c); const f = row ? consumerFamilies(db, c, row).find(x => x.role === 'target') : null;
            snap[c] = f?.present ? familyCounts(db, c, f) : null;
          }
          snap.sampleMs = Math.round(performance.now() - s);
          samples.push(snap);
        } catch (e) { samples.push({ at: ms(), error: e instanceof Error ? e.message : String(e) }); }
      }
    }
  })();

  const passes: unknown[] = [];
  const fillStart = ms();
  for (let pass = 0; pass < 50; pass++) {
    const s = ms();
    const r = await drainSpaceFamilies(db, toolLayer, { owner: `cp108-fill:${process.pid}`, resolver, consumers });
    const pending: Record<string, number | null> = {};
    for (const c of consumers) {
      const row = readVectorConsumer(db, c); const f = row ? consumerFamilies(db, c, row).find(x => x.role === 'target') : null;
      pending[c] = f?.present ? familyCounts(db, c, f).pending : null;
    }
    passes.push({ pass, startMs: s, ms: ms() - s, ...r, pending, health: spaceHealth(Q.spaceId).state });
    if (Object.values(pending).every(p => !p)) break;
    // Rows backing off (S2) or claims of a dead claimant: wait for the earliest retry, then drain again.
    const next = db.query<{ t: number | null }, []>("SELECT min(retry_after) AS t FROM vector_family_work WHERE state='waiting'").get()?.t;
    const waitMs = next ? Math.max(1000, Math.min(600_000, next - Date.now() + 500)) : 30_000;
    if (r.embedded === 0 && pass > 3 && !next) break;
    await Bun.sleep(waitMs);
  }
  const fillMs = ms() - fillStart;
  result.passes = passes;

  // The production supervisor step: reconcile, then the checks (incl. 32-vector integrity sample) and the commit.
  const advanceStart = ms();
  const supervisor = createSpaceSwitchSupervisor(db, env, resolver);
  const advance = await supervisor.advance();
  result.advance = { ...advance, ms: ms() - advanceStart };
  sampling = false; await sampler;

  result.after = Object.fromEntries(consumers.map(c => [c, counts(db, c)]));
  result.status = spaceSwitchStatus(db, env);
  result.stale = Object.fromEntries(consumers.map(c => [c, staleProvenance(db, c)]));
  if (consumers.includes('state')) {
    result.stateSpaces = stateSpaces(db);
    const ids = db.query<{ id: number }, []>(`SELECT id FROM state_entries WHERE type IN (${ACTIVE}) ORDER BY id`).all();
    const read = readStateVectors(db, Q.spaceId, ids);
    if (read.ok) {
      let leads = 0, sets = 0, pieceVectors = 0;
      for (const { id } of ids) { const v = read.get(id); if (v?.lead) leads++; if (v?.pieces) { sets++; pieceVectors += v.pieces.n; } }
      result.accessor = { ok: true, asked: ids.length, leads, pieceSets: sets, pieceVectors };
    } else result.accessor = read;
  }
  result.measure = {
    fillMs, calls, texts, nulls, callMsTotal: Math.round(callMsTotal),
    textsPerSecondWall: texts / (fillMs / 1000), textsPerSecondService: texts / (callMsTotal / 1000),
    msPerTextService: callMsTotal / Math.max(1, texts), samples, gpuSeries,
    gpuPeakMiB: gpuSeries.reduce((a, g) => Math.max(a, g.usedMiB), 0),
  };
  result.health = spaceHealth(Q.spaceId);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  result.quickCheck = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all().map(r => r.quick_check).slice(0, 5);
  db.close();
  result.copyBytes = fileBytes(dbPath);
  emit(out);
  process.exit(0);
}
throw new Error(`unknown command ${cmd}`);
