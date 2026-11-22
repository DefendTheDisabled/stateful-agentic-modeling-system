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
  canServeHere, createSpaceSwitchSupervisor, defaultCanServe, familyCounts, pinSpace, reconcileVectorConsumers, rollbackSpace, spaceSwitchStatus, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { registerSpaceContext } from '../../src/embedding/space-query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { consumerFamilies, PIECE_THRESHOLD_UNITS, readVectorConsumer, type VectorConsumer } from '../../src/embedding/space-families.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { vectorFamily } from '../../src/embedding/vector-family.js';
import { familyIntegrityGate, getEligibleVectors, inputFingerprint, NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { activeReadSpace, consumerReadTable, readerCalibration } from '../../src/embedding/space-readers.js';
import { readStateVectors, stateSpaces } from '../../src/embedding/state-vectors.js';
import { ENTRY_TYPES, type EmbeddingProvider } from '../../src/types.js';
import { resolveConfigDetailed } from '../../src/plugin/config.js';
import { FileScope } from '../../src/files/scope.js';
import { planFileSourceReconciliation, processFileSourcePlan } from '../../src/files/reconcile.js';
import { backfillFileEmbeddings, cleanupFileSourceFamilies } from '../../src/files/indexer.js';
import type { FileWatcher } from '../../src/files/watcher.js';
import { fileSourceState, publishFileSourceReady } from '../../src/files/source-state.js';
import { createEmbeddingProvider } from '../../src/write/embedding.js';
import { writeEntry } from '../../src/write/tools.js';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import type { SessionIndexRunner } from '../../src/session/session-index-contract.js';
import { createHash } from 'node:crypto';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { processWritePipeline } from '../../src/write/pipeline.js';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { providerForSpace } from '../../src/embedding/space-query.js';
import { VECTOR_CONSUMERS } from '../../src/embedding/space-families.js';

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
  const env: SpaceSwitchEnvironment = { backstopFederation: { kind: 'none' }, selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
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
// ─── reconcile-files: CP-111's own reconciliation of a copy against the project's files (read-only) ─────────────
/** File config as the plugin resolves it. `--config-home` points config reading at the live config root, read-only;
 * this process's own XDG stays isolated. */
function fileConfig(project: string) {
  const configHome = args.get('--config-home');
  const { config } = resolveConfigDetailed(project, configHome ? { ...process.env, XDG_CONFIG_HOME: configHome } : process.env);
  return { config, file: { file_include_patterns: config.file_include_patterns, file_exclude_patterns: config.file_exclude_patterns,
    file_scope_exclude_patterns: config.file_scope_exclude_patterns, file_scope_allow_patterns: config.file_scope_allow_patterns,
    file_category_suffixes: config.file_category_suffixes, file_authority_patterns: config.file_authority_patterns,
    file_index_code_extensions: config.file_index_code_extensions } };
}
function fileRowsDigest(db: Database) {
  const rows = db.query<{ id: number; c: string }, []>('SELECT id, chunk_content AS c FROM project_files ORDER BY id').all();
  const h = new Bun.CryptoHasher('sha256');
  for (const r of rows) h.update(`${r.id}\u0000${new Bun.CryptoHasher('sha256').update(r.c).digest('hex')}\n`);
  return { rows: rows.length, units: rows.reduce((a, r) => a + r.c.length, 0), digest: h.digest('hex') };
}
if (cmd === 'reconcile-files') {
  const dbPath = need('--db'), out = need('--out'), project = need('--project');
  const { db } = openAsPlugin(dbPath);
  result.before = { source: fileSourceSummary(db), rows: fileRowsDigest(db) };
  const { file } = fileConfig(project);
  const scope = new FileScope(file);
  const s = performance.now();
  const plan = await planFileSourceReconciliation(db, project, scope);
  const processed = await processFileSourcePlan(db, project, plan);
  cleanupFileSourceFamilies(db);
  const published = publishFileSourceReady(db, plan.producer);
  result.reconcile = { ms: Math.round(performance.now() - s), paths: plan.paths.length, selected: plan.selected_files,
    unresolved: plan.unresolved.length, rootFailed: plan.root_failed, removed: plan.removed_from_index, processed, published };
  result.after = { source: fileSourceSummary(db), rows: fileRowsDigest(db) };
  result.nomicFiles = db.query("SELECT embedding_status AS s, count(*) AS n FROM project_files GROUP BY 1").all();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  emit(out);
  process.exit(0);
}
function fileSourceSummary(db: Database) {
  const s = fileSourceState(db, { verifySpans: false });
  return { state: s.state, layout: s.layout_version, generation: s.layout_generation, boundOk: s.exception_bound_ok,
    currentChunks: s.current_chunks, pendingFiles: s.pending_files, exceptionFiles: s.exception_files };
}

// ─── advance-cost: what one supervisor advance costs while the named consumers' 8B targets fill (no model) ──────
if (cmd === 'advance-cost') {
  const dbPath = need('--db'), out = need('--out');
  const pin = need('--pin').split(',') as VectorConsumer[];
  const { db } = openAsPlugin(dbPath);
  const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
    backstopFederation: { kind: 'none' } };
  result.pin = pinSpace(db, Q.spaceId, 'CP-108 stream F advance-cost on a scratch copy', env, pin);
  const noProvider: SpaceProviderResolver = () => ({ provider: null, reason: 'binding_not_admitted' });
  const supervisor = createSpaceSwitchSupervisor(db, env, noProvider);
  const advances: number[] = [], reconciles: number[] = [];
  for (let i = 0; i < 5; i++) {
    let s = performance.now(); const adv = await supervisor.advance(); advances.push(Math.round((performance.now() - s) * 10) / 10);
    s = performance.now(); reconcileVectorConsumers(db, env); reconciles.push(Math.round((performance.now() - s) * 10) / 10);
    if (i === 0) result.firstAdvance = adv;
  }
  result.advanceMs = advances; result.reconcileMs = reconciles;
  result.familyCountsMs = Object.fromEntries(pin.map(c => {
    const row = readVectorConsumer(db, c)!; const f = consumerFamilies(db, c, row).find(x => x.role === 'target')!;
    const t: number[] = []; let counts = null;
    for (let i = 0; i < 3; i++) { const s = performance.now(); counts = familyCounts(db, c, f); t.push(Math.round((performance.now() - s) * 10) / 10); }
    return [c, { ms: t, counts }];
  }));
  db.close();
  emit(out);
  process.exit(0);
}

// ─── pass-cost: what one pass boundary costs while a target fill runs under the per-pass budget (owner P1b; no model) ─
// The production recovery runtime with deterministic stand-in providers (nomic: one unit vector; 8B: fake8b), so the
// time between one pass's last target call and the next pass's first is the runtime's own work: eligibility counts, the
// read families' empty catch-ups, nomic's currency job, the advances and the next claim. Vectors written are stand-ins:
// the copy is scratch. Components are then timed one by one on the same copy.
if (cmd === 'pass-cost') {
  const dbPath = need('--db'), out = need('--out');
  const pin = (args.get('--pin') ?? 'files,sessions').split(',') as VectorConsumer[];
  const passes = Number(args.get('--passes') ?? '6');
  const { WriterProvider } = await import('./cp106-writer-fixture.js');
  const { fake8b, resolverFor } = await import('./cp108-families.js');
  const { TARGET_FILL_CALLS_PER_PASS } = await import('../../src/lifecycle/embedding-recovery-runtime.js');
  const { embeddingDrainWork } = await import('../../src/lifecycle/embedding-recovery.js');
  const { spaceFamilyWork } = await import('../../src/lifecycle/space-migration.js');
  const { backfillStateEntryEmbeddings } = await import('../../src/lifecycle/state-entry-backfill.js');
  const { runVectorCurrencyJob } = await import('../../src/lifecycle/vector-currency.js');
  const { EMBEDDING_BATCH_SIZE } = await import('../../src/constants.js');
  const { db } = openAsPlugin(dbPath);
  const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
    backstopFederation: { kind: 'none' } };
  result.budget = TARGET_FILL_CALLS_PER_PASS;
  result.consumersBefore = Object.fromEntries(VECTOR_CONSUMERS.map(c => { const r = readVectorConsumer(db, c); return [c, r && { active: r.active_space, target: r.target_space, pinned: r.pinned_space }]; }));
  result.pin = pinSpace(db, Q.spaceId, 'CP-108 stream F pass-cost on a scratch copy', env, pin);
  const nomic = new WriterProvider();
  // The stand-in reports the copy's declared nomic space (its recorded manifests), so its vectors store as nomic's would.
  const declared = db.query<{ id: string; m: string | null; t: string | null }, []>(`SELECT s.space_id AS id, s.model_manifest AS m,
    s.tokenizer_manifest AS t FROM vector_table_spaces d JOIN vector_spaces s ON s.space_id=d.space_id WHERE d.vec_table='vec_project_files'`).get();
  if (declared?.m && declared.t) nomic.attribution = { binding: 'webgpu/fp16', modelArtifactManifest: declared.m, tokenizerArtifactManifest: declared.t };
  result.nomicStandIn = { declaredSpace: declared?.id ?? null, manifestsMatched: !!(declared?.m && declared.t) };
  const eight = fake8b();
  const calls: { at: number; end: number; n: number; space: '8b' | 'nomic' }[] = [];
  const timed = (p: EmbeddingProvider, space: '8b' | 'nomic') => {
    const inner = p.embedDocumentBatchAttributed!.bind(p);
    p.embedDocumentBatchAttributed = async (texts: string[]) => {
      const at = performance.now(); const r = await inner(texts); calls.push({ at, end: performance.now(), n: texts.length, space }); return r;
    };
  };
  // Nomic current first (CP-111's re-cut rows, any pending state), with the stand-in: the measured passes are the
  // steady state of a long target fill, with nothing for the read families to embed.
  { const s = performance.now(); let files = 0, state = 0, n: number;
    while ((n = await backfillFileEmbeddings(db, nomic))) files += n;
    while ((n = await backfillStateEntryEmbeddings(db, nomic, EMBEDDING_BATCH_SIZE))) state += n;
    result.nomicPreCatchUp = { files, state, ms: Math.round(performance.now() - s) }; }
  timed(eight, '8b'); timed(nomic, 'nomic');
  const resolver = resolverFor(eight);
  const abort = new AbortController();
  const nomicFiles = { resumePendingEmbeddings: async () => { let total = 0;
    for (let i = 0; i < 200 && !abort.signal.aborted; i++) { const n = await backfillFileEmbeddings(db, nomic, undefined, { signal: abort.signal }); total += n; if (!n) break; }
    return total; } };
  const sessionRunner = { start: () => ({ started: false }), resumePending: () => Promise.resolve(0), whenIdle: () => Promise.resolve() } as unknown as SessionIndexRunner;
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath, owner: `cp108-pass-cost:${process.pid}`, provider: nomic, vecAvailable: true,
    signal: abort.signal, watcher: () => nomicFiles as unknown as FileWatcher, sessionRunner, spaceSwitch: env, spaceResolver: resolver });
  const fill = () => calls.filter(c => c.space === '8b' && c.n > 1);
  const run = runtime.resume('startup');
  const started = ms();
  while (fill().length < TARGET_FILL_CALLS_PER_PASS * (passes + 1) && ms() - started < 3_600_000) await Bun.sleep(250);
  runtime.dispose(); abort.abort();
  await run.catch(() => undefined);
  const f = fill();
  const nomicCalls = calls.filter(c => c.space === 'nomic');
  result.catchUp = { nomicCalls: nomicCalls.length, nomicTexts: nomicCalls.reduce((a, c) => a + c.n, 0),
    firstFillAt: f[0] ? Math.round(f[0].at - calls[0]!.at) : null };
  // Boundaries: between call k*B (last of a pass) and k*B+1 (first of the next); inside a pass, consecutive gaps.
  const B = TARGET_FILL_CALLS_PER_PASS;
  const boundary: number[] = [], inside: number[] = [], passMs: number[] = [];
  for (let i = 1; i < f.length; i++) (i % B === 0 ? boundary : inside).push(Math.round((f[i]!.at - f[i - 1]!.end) * 10) / 10);
  for (let k = 0; (k + 1) * B <= f.length; k++) passMs.push(Math.round(f[(k + 1) * B - 1]!.end - f[k * B]!.at));
  const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)]! : null; };
  const otherCallsInBoundary = boundary.map((_, j) => { const a = f[(j + 1) * B - 1]!.end, b = f[(j + 1) * B]!.at; return calls.filter(c => c.at > a && c.at < b).length; });
  result.passes = { fillCalls: f.length, boundaryGapMs: boundary, insideGapMedianMs: med(inside), insideGapMaxMs: inside.length ? Math.max(...inside) : null,
    otherCallsInBoundary, fakePassWallMs: passMs };
  // Components, timed on the same copy with the read families current (nothing to embed) and the targets still filling.
  const time = async (fn: () => unknown, n = 3) => { const t: number[] = []; for (let i = 0; i < n; i++) { const s = performance.now(); await fn(); t.push(Math.round((performance.now() - s) * 10) / 10); } return t; };
  const before = calls.length;
  const supervisor = createSpaceSwitchSupervisor(db, env, resolver);
  result.components = {
    advanceMs: await time(() => supervisor.advance()),
    eligibleNomicWorkMs: await time(() => embeddingDrainWork(db, nomic)),
    eligibleFamilyWorkMs: await time(() => spaceFamilyWork(db, resolver)),
    stateCatchUpMs: await time(() => backfillStateEntryEmbeddings(db, nomic, EMBEDDING_BATCH_SIZE)),
    filesCatchUpMs: await time(() => backfillFileEmbeddings(db, nomic)),
    familiesCatchUpMs: await time(() => drainSpaceFamilies(db, eight, { owner: 'pass-cost', resolver, roles: ['active', 'retained'] })),
    currencyJobMs: await time(() => runVectorCurrencyJob(db, nomic)),
    stateTargetDrainMs: await time(() => drainSpaceFamilies(db, eight, { owner: 'pass-cost', resolver, consumers: ['state'], roles: ['target'] })),
  };
  result.componentsMadeCalls = calls.length - before;
  result.after = Object.fromEntries(VECTOR_CONSUMERS.map(c => [c, counts(db, c)]));
  db.close();
  emit(out);
  process.exit(0);
}

// ─── rehearse: the production recovery runtime with a real nomic broker and the real 8B (G-REHEARSE real arms) ──
/** Session source rows of admitted sessions: ids and content hashes per parent (state-model:1193 check). */
function sessionSourceDigest(db: Database) {
  const rows = db.query<{ id: number; sid: string; c: string | null }, []>(`SELECT e.id, e.session_id AS sid, f.content AS c
    FROM session_message_embeddings e LEFT JOIN session_content_fts f ON f.rowid = e.id ORDER BY e.id`).all();
  const h = new Bun.CryptoHasher('sha256');
  for (const r of rows) h.update(`${r.id}\u0000${r.sid}\u0000${r.c === null ? '-' : new Bun.CryptoHasher('sha256').update(r.c).digest('hex')}\n`);
  return { rows: rows.length, digest: h.digest('hex') };
}
/** Texts a consumer's 8B target or active family still needs, and has: state = leads + pieces; files, sessions = rows. */
function textProgress(db: Database, consumer: VectorConsumer, pieceCounts: Map<number, number> | null) {
  const row = readVectorConsumer(db, consumer); if (!row) return null;
  const f = consumerFamilies(db, consumer, row).find(x => x.set?.space.spaceId === Q.spaceId && x.present);
  if (!f) return null;
  const cs = performance.now();
  const c = familyCounts(db, consumer, f);
  const countMs = Math.round((performance.now() - cs) * 10) / 10;
  let texts = c.current, done = c.complete;
  if (consumer === 'state' && pieceCounts && f.set?.pieces) {
    const totalPieces = [...pieceCounts.values()].reduce((a, n) => a + n, 0);
    const donePieces = db.query<{ p: number }, []>(`SELECT coalesce(sum(n),0) AS p FROM ${f.set.pieces}`).get()!.p;
    texts += totalPieces; done += donePieces;
  }
  return { role: f.role, items: { total: c.current + (consumer === 'state' ? c.piecesComplete + c.piecesPending : 0), pending: c.pending },
    texts: { total: texts, done }, unembeddable: c.unembeddable, countMs };
}
async function descendants(rootPid: number): Promise<{ pid: number; ppid: number; name: string; cmd: string }[]> {
  const ps = Bun.spawn(['powershell', '-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'], { stdout: 'pipe', stderr: 'ignore' });
  const all = JSON.parse(await new Response(ps.stdout).text()) as { ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null }[];
  const out: { pid: number; ppid: number; name: string; cmd: string }[] = [];
  const walk = (pid: number) => { for (const p of all) if (p.ParentProcessId === pid && p.ProcessId !== pid) {
    out.push({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, cmd: (p.CommandLine ?? '').slice(0, 400) }); walk(p.ProcessId); } };
  walk(rootPid);
  return out;
}

if (cmd === 'rehearse') {
  const dbPath = need('--db'), out = need('--out'), runRoot = need('--run-root'), modelsRoot = need('--models-root'), receipt = need('--receipt');
  const nomicModels = need('--nomic-models'), project = need('--project');
  const label = args.get('--label') ?? 'rehearse';
  const pinConsumers = (args.get('--pin') ?? '').split(',').filter(Boolean) as VectorConsumer[];
  const stateFirst = args.get('--state-first') === '1';
  const writesDuring = Number(args.get('--writes-during') ?? '0'), writeEveryMs = Number(args.get('--write-every-ms') ?? '5000');
  const writesBefore = Number(args.get('--writes-before') ?? '0'), writesAfter = Number(args.get('--writes-after') ?? '0');
  const killWorkerAt = Number(args.get('--kill-worker-at') ?? '0'), killSupervisorAt = Number(args.get('--kill-supervisor-at') ?? '0');
  const hardExitAt = Number(args.get('--hard-exit-at') ?? '0');
  const maxMs = Number(args.get('--max-ms') ?? String(3 * 3600_000));
  const idleMs = Number(args.get('--idle-ms') ?? '120000');
  const textsLog = join(runRoot, `texts-${label}.jsonl`);
  if (![dbPath, runRoot, modelsRoot, receipt, nomicModels].every(isAbsolute)) throw new Error('CP108_FILL_ABSOLUTE');
  mkdirSync(join(runRoot, 'R'), { recursive: true });
  result.label = label; result.db = dbPath; result.gpuBefore = await gpu();
  const { db } = openAsPlugin(dbPath);
  const { config } = fileConfig(project);
  result.fileSource = fileSourceSummary(db);
  result.sessionsBefore = sessionSourceDigest(db);
  const stateRows = db.query<{ id: number; content: string }, []>(`SELECT id, content FROM state_entries WHERE type IN (${ACTIVE})`).all();
  const pieceCounts = new Map<number, number>();
  for (const r of stateRows) if (r.content.length > PIECE_THRESHOLD_UNITS) pieceCounts.set(r.id, splitBalancedSpans(r.content, PIECE_THRESHOLD_UNITS).length);

  // The plugin's provider pair: a real nomic broker (isolated runtime, models copied into the run root), and stream A's
  // 8B composition registered on the pair as write/embedding.ts does, with the test root's model and owned receipt.
  const pair = createEmbeddingProvider({ embedding_mode: 'gpu', embedding_device: config.embedding_device,
    embedding_broker_enabled: true, embedding_broker_execution_provider: config.embedding_broker_execution_provider,
    embedding_broker_idle_shutdown_ms: config.embedding_broker_idle_shutdown_ms }, { modelsRoot: nomicModels });
  registerSpaceContext([pair.foreground, pair.background], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
    runtimeRoot: join(runRoot, 'R'), idleShutdownMs: idleMs });
  const env: SpaceSwitchEnvironment = { backstopFederation: { kind: 'none' }, selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
    canServe: canServeHere(pair.background), vecLoaded: true };

  // Observation: every background-class call (drains and the integrity sample), with a hash per text (two-window check).
  let texts = 0, calls = 0;
  const hashes = new Map<string, number>();
  const wrapped = new WeakMap<object, EmbeddingProvider>();
  const observe = (p: EmbeddingProvider): EmbeddingProvider => {
    let w = wrapped.get(p); if (w) return w;
    w = new Proxy(p, { get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      if (key !== 'embedDocumentBatchAttributed' || typeof v !== 'function') return v;
      return async (batch: string[]) => {
        const s = performance.now(), at = ms();
        const r = await (v as (b: string[]) => Promise<{ vectors: (Float32Array | null)[]; failureClass?: string }>).call(target, batch);
        const got = r.vectors.filter(Boolean).length;
        calls++; texts += got;
        r.vectors.forEach((vec, i) => { if (vec) { const k = new Bun.CryptoHasher('sha256').update(batch[i]!).digest('hex').slice(0, 24); hashes.set(k, (hashes.get(k) ?? 0) + 1); } });
        appendFileSync(textsLog, JSON.stringify({ at, n: batch.length, units2048: batch.reduce((a, t) => a + Math.min(t.length, 2048), 0), ms: Math.round(performance.now() - s), got, failureClass: r.failureClass ?? null }) + '\n');
        return r;
      };
    } }) as EmbeddingProvider;
    wrapped.set(p, w); return w;
  };
  const production = defaultSpaceProviderResolver(pair.background);
  const resolver: SpaceProviderResolver = id => { const r = production(id); return r.provider ? { provider: observe(r.provider) } : r; };

  // Ordinary writes through the production write tool (inline embedding into the consumer's active family).
  const writeLog: unknown[] = [];
  let writeSeq = 0;
  async function ordinaryWrite(phase: string): Promise<void> {
    const n = ++writeSeq;
    const content = n % 5 === 0
      ? `CP-108 stream F rehearsal write ${n} (${phase}). ` + 'A longer ordinary observation about the rehearsal. '.repeat(60)
      : `CP-108 stream F rehearsal write ${n} (${phase}): an ordinary short observation.`;
    const active = readVectorConsumer(db, 'state')?.active_table ?? null;
    const s = performance.now();
    let id: number | null = null, error: string | null = null;
    try {
      const w = await writeEntry(db, { type: 'observation', content, title: `Rehearsal write ${n}`, skip_audn: true }, pair.foreground) as unknown as { id?: number; entry_id?: string };
      id = typeof w.id === 'number' ? w.id : (db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(String(w.entry_id))?.id ?? null);
    } catch (e) { error = e instanceof Error ? e.message.slice(0, 200) : String(e); }
    const took = performance.now() - s;
    const vecIn = id === null ? null : db.query<{ t: string }, [number]>(
      "SELECT vec_table AS t FROM vector_provenance WHERE vec_rowid=? AND vec_table LIKE 'vec_state_entries%'").all(id).map(r => r.t);
    writeLog.push({ n, phase, at: ms(), ms: Math.round(took), units: content.length, active, inlineInto: vecIn, error, textsSoFar: texts });
  }

  // Sampler: per-consumer progress (items and texts), switch state, GPU, every 10 s.
  const samples: unknown[] = [];
  const consumers: VectorConsumer[] = ['state', 'files', 'sessions'];
  let sampling = true, processTree: unknown = null;
  const sample = async () => {
    const g = await gpu();
    const snap: Record<string, unknown> = { at: ms(), calls, texts, gpuMiB: g?.usedMiB ?? null, util: g?.util ?? null };
    for (const c of consumers) { const p = textProgress(db, c, pieceCounts); if (p) snap[c] = p; }
    snap.nomicPending = { files: db.query<{ n: number }, []>("SELECT count(*) AS n FROM project_files WHERE embedding_status='pending'").get()!.n,
      state: db.query<{ n: number }, []>(`SELECT count(*) AS n FROM state_entries WHERE embedding_status='pending' AND type IN (${ACTIVE})`).get()!.n };
    samples.push(snap);
  };
  const sampler = (async () => { while (sampling) { try { await sample(); } catch (e) { samples.push({ at: ms(), error: String(e) }); } await Bun.sleep(10_000); } })();

  for (let i = 0; i < writesBefore; i++) { await ordinaryWrite('before'); await Bun.sleep(1000); }
  if (pinConsumers.length) result.pin = pinSpace(db, Q.spaceId, `CP-108 stream F rehearsal (${label})`, env, pinConsumers);
  if (stateFirst) {
    // The proposed sequencing (ISC 14143): the state target drained and switched before the other families.
    const s = ms();
    const r = await drainSpaceFamilies(db, pair.background, { owner: `cp108-${label}:${process.pid}`, resolver, consumers: ['state'] });
    const adv = await createSpaceSwitchSupervisor(db, env, resolver).advance();
    result.stateFirst = { ms: ms() - s, drain: r, switched: adv.switched };
  }

  const abort = new AbortController();
  // Nomic's file drain as the watcher runs it (CP-111's re-cut rows lost their nomic vectors; s12.2 keeps nomic current).
  const nomicFiles = { resumePendingEmbeddings: async () => { let total = 0;
    for (let i = 0; i < 200 && !abort.signal.aborted; i++) { const n = await backfillFileEmbeddings(db, pair.background, undefined, { signal: abort.signal }); total += n; if (!n) break; }
    return total; } };
  const sessionRunner = { start: () => ({ started: false }), resumePending: () => Promise.resolve(0), whenIdle: () => Promise.resolve() } as unknown as SessionIndexRunner;
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath, owner: `cp108-${label}:${process.pid}`, provider: pair.background, vecAvailable: true,
    signal: abort.signal, watcher: () => nomicFiles as unknown as FileWatcher, sessionRunner, spaceSwitch: env, spaceResolver: resolver });
  const runStart = ms();
  runtime.start();

  // Interruptions by text count; ordinary writes during the fill.
  const events: unknown[] = [];
  let writer: Promise<void> = Promise.resolve();
  if (writesDuring > 0) writer = (async () => { for (let i = 0; i < writesDuring && sampling; i++) { await Bun.sleep(writeEveryMs); await ordinaryWrite('during'); } })();
  const kills = (async () => {
    const plan: [number, 'worker' | 'supervisor' | 'exit'][] = ([[killWorkerAt, 'worker'], [killSupervisorAt, 'supervisor'], [hardExitAt, 'exit']] as [number, 'worker' | 'supervisor' | 'exit'][])
      .filter(([n]) => n > 0).sort((a, b) => a[0] - b[0]);
    for (const [n, what] of plan) {
      while (texts < n && sampling) await Bun.sleep(200);
      if (!sampling) return;
      const tree = await descendants(process.pid);
      processTree ??= tree;
      if (what === 'exit') { events.push({ at: ms(), what, texts }); result.events = events; result.samples = samples; result.writes = writeLog;
        result.hardExit = { at: ms(), texts, tree }; emit(out); process.exit(9); }
      const target = what === 'worker' ? tree.find(p => /llama-server/i.test(p.name))
        : tree.find(p => /bun/i.test(p.name) && /3fb765ed/.test(p.cmd) && !/worker/i.test(p.cmd));
      if (!target) { events.push({ at: ms(), what, texts, error: 'not found', tree }); continue; }
      const k = Bun.spawn(['taskkill', '/F', '/PID', String(target.pid)], { stdout: 'ignore', stderr: 'ignore' }); await k.exited;
      events.push({ at: ms(), what, texts, pid: target.pid, name: target.name, cmd: target.cmd.slice(0, 200), exit: k.exitCode });
    }
  })();

  // Production resumes come from availability events, the pump, write nudges and later opens; the harness resumes
  // when the runtime goes idle with work left, as a window staying open would.
  const switchedAt: Record<string, number> = {};
  while (ms() - runStart < maxMs) {
    await runtime.whenIdle();
    await Bun.sleep(2000);
    for (const c of consumers) {
      const row = readVectorConsumer(db, c);
      if (row?.active_space === Q.spaceId && switchedAt[c] === undefined) switchedAt[c] = ms();
    }
    // Wait for every consumer this run pinned, or (on a resume) every consumer the database pins to the 8B.
    const waitFor = pinConsumers.length ? pinConsumers : consumers.filter(c => readVectorConsumer(db, c)?.pinned_space === Q.spaceId);
    const left = waitFor.filter(c => switchedAt[c] === undefined);
    if (!left.length) break;
    events.push({ at: ms(), what: 'resume', left, status: runtime.status?.() ?? null });
    await runtime.resume('maintenance');
  }
  result.switchedAt = switchedAt; result.runMs = ms() - runStart;
  { const s = performance.now(); await createSpaceSwitchSupervisor(db, env, resolver).advance(); result.steadyAdvanceMs = Math.round((performance.now() - s) * 10) / 10; }
  await writer;
  for (let i = 0; i < writesAfter; i++) { await ordinaryWrite('after'); await Bun.sleep(1000); }
  sampling = false; await sampler; await kills;
  runtime.dispose?.(); abort.abort();
  await runtime.whenIdle(); // the in-flight call returns and gives its claims back before the counts are read

  result.events = events; result.processTree = processTree; result.samples = samples; result.writes = writeLog;
  writeFileSync(join(runRoot, `hashes-${label}.txt`), [...hashes.entries()].map(([k, n]) => `${k} ${n}`).join('\n') + '\n');
  result.hashes = { distinct: hashes.size, embeddedMoreThanOnce: [...hashes.values()].filter(n => n > 1).length, calls, texts };
  result.after = Object.fromEntries(consumers.map(c => [c, counts(db, c)]));
  result.stale = Object.fromEntries(consumers.map(c => [c, staleProvenance(db, c)]));
  result.sessionsAfter = sessionSourceDigest(db);
  result.status = spaceSwitchStatus(db, env);
  result.work = db.query('SELECT vec_table, state, count(*) AS n, max(attempts) AS maxAttempts FROM vector_family_work GROUP BY 1,2').all();
  result.health = spaceHealth(Q.spaceId);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  result.quickCheck = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all().map(r => r.quick_check).slice(0, 5);
  db.close();
  emit(out);
  process.exit(0);
}

// ─── smoke: a switched copy's surfaces with real 8B queries (owner pass 2, item 4) ─────────────────────────────
// Tool texts carry content: they go to <run-root>/raw-<label>/ (run root only, never evidence). The JSON output is
// content-free: ids, ranks, phrase hashes, similarities, timings, regimes and counts.
if (cmd === 'smoke') {
  const dbPath = need('--db'), out = need('--out'), runRoot = need('--run-root'), project = need('--project');
  const dry = args.get('--dry') === '1';
  const label = args.get('--label') ?? 'smoke';
  const rawDir = join(runRoot, `raw-${label}`); mkdirSync(rawDir, { recursive: true });
  const raw = (name: string, text: string) => writeFileSync(join(rawDir, `${name}.txt`), text);
  const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex').slice(0, 16);
  result.label = label; result.db = dbPath; result.dry = dry; result.gpuBefore = await gpu();
  const { db } = openAsPlugin(dbPath);
  const { config } = fileConfig(project);
  if (args.get('--rollback') === '1') {
    // Control arm: the production rollback command makes the retained nomic families active again (pinned to nomic).
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
      backstopFederation: { kind: 'none' } };
    result.rollback = rollbackSpace(db, 'CP-108 stream F smoke control: nomic active', env, [...VECTOR_CONSUMERS]);
  }
  result.consumers = Object.fromEntries(VECTOR_CONSUMERS.map(c => [c, readVectorConsumer(db, c)]));
  let fg: EmbeddingProvider | null = null;
  if (!dry) {
    const modelsRoot = need('--models-root'), receipt = need('--receipt'), nomicModels = need('--nomic-models');
    const idleMs = Number(args.get('--idle-ms') ?? '120000');
    mkdirSync(join(runRoot, 'R'), { recursive: true });
    const pair = createEmbeddingProvider({ embedding_mode: 'gpu', embedding_device: config.embedding_device,
      embedding_broker_enabled: true, embedding_broker_execution_provider: config.embedding_broker_execution_provider,
      embedding_broker_idle_shutdown_ms: config.embedding_broker_idle_shutdown_ms }, { modelsRoot: nomicModels });
    registerSpaceContext([pair.foreground, pair.background], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
      runtimeRoot: join(runRoot, 'R'), idleShutdownMs: idleMs });
    fg = pair.foreground;
  }
  const eight = () => fg ? providerForSpace(fg, Q.spaceId).provider : null;
  const host = new Database(':memory:');
  host.exec("CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT); INSERT INTO session VALUES('ses_smoke_root',NULL),('ses_smoke','ses_smoke_root')");
  const ctx = { sessionID: 'ses_smoke', messageID: 'msg_smoke', agent: 'state-manager', callID: 'smoke', directory: project, worktree: project,
    abort: new AbortController().signal, metadata() {}, async ask() {} };
  const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: fg, sessionManager: new SessionManager(), sessionDb: host,
    projectPath: project, federationDb: null, resolvedConfig: config, vecAvailable: true });
  const run = async (name: string, tool: string, a: Record<string, unknown>) => {
    const s = performance.now();
    const text = String(await tools[tool]!.execute(a as never, ctx as never));
    const elapsed = Math.round(performance.now() - s);
    raw(name, text);
    return { text, ms: elapsed };
  };
  /** A phrase of 12 words from the middle of a stored text (the known answer is the row it came from). */
  const phrase = (text: string) => {
    const words = text.split(/\s+/).filter(Boolean);
    const at = Math.max(0, Math.floor(words.length / 2) - 6);
    return words.slice(at, at + 12).join(' ');
  };
  const picks = <T,>(rows: T[], n = 3) => rows.length <= n ? rows : [1, 2, 3].map(k => rows[Math.floor(rows.length * k / 4)]!);
  const cosine = (a: Float32Array, b: Float32Array) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; x += a[i]! * a[i]!; y += b[i]! * b[i]!; } return d / Math.sqrt(x * y); };
  const nomicVector = (id: number) => { const r = db.query<{ v: Uint8Array }, [number]>('SELECT content_embedding AS v FROM vec_state_entries WHERE rowid=?').get(id); return r ? new Float32Array(r.v.buffer.slice(r.v.byteOffset, r.v.byteOffset + r.v.byteLength)) : null; };
  const eightVector = (id: number) => { const r = readStateVectors(db, Q.spaceId, [{ id }]); return r.ok ? (r.get(id)?.lead ?? null) : null; };
  const has8b = (table: string | null, id: number) => !!table && !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id);
  const findRank = (text: string, match: (r: Record<string, unknown>) => boolean) => {
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    const list = Array.isArray(parsed) ? parsed : (parsed as { results?: unknown[] } | null)?.results
      ?? (parsed as { data?: { results?: unknown[] } } | null)?.data?.results ?? null;
    if (!list) {
      // Lined output: one JSON object per result line.
      const rows = text.split('\n').map(l => { try { return JSON.parse(l.trim().replace(/,$/, '')); } catch { return null; } }).filter(Boolean) as Record<string, unknown>[];
      const i = rows.findIndex(match); return { rank: i < 0 ? null : i + 1, results: rows.length, form: 'lines' };
    }
    const i = (list as Record<string, unknown>[]).findIndex(match);
    return { rank: i < 0 ? null : i + 1, results: list.length, form: 'json' };
  };

  // 1. Session start, cold: the 8B is not running; the match lane runs or misses within its 2 s.
  const meta = db.query<{ key: string; value: string }, []>("SELECT key, value FROM project_meta WHERE key IN ('project_uuid','project_name','project_id')").all();
  const m = Object.fromEntries(meta.map(r => [r.key, r.value]));
  const OPENING = 'Continue the OAuth token refresh work and tell me what is still open on the proxy.';
  const start = async (name: string) => {
    const s = performance.now();
    const st = await composeSessionStart(db, { projectId: m.project_id ?? m.project_uuid ?? 'p', projectName: m.project_name ?? 'anthropic-oauth',
      selectedAt: new Date().toISOString(), sessionBoundary: null, modelBudget: 25_000, indexBudget: 8_000, notifications: [],
      roster: { status: 'unknown' }, prompt: OPENING, ...(fg ? { provider: fg } : {}) });
    const ms2 = Math.round(performance.now() - s);
    const block = formatStateBlock(st);
    raw(name, block);
    const md = st.metadata as unknown as Record<string, unknown>;
    return { ms: ms2, match_list_enabled: md.match_list_enabled, matchHeads: st.snapshot?.index.filter(e => e.heads.match).length ?? null,
      indexEntries: st.snapshot?.index.length ?? null, notice: /semantic|meaning|embedding/i.test(block.split('\n').find(l => /meaning|embedding model|semantic/i.test(l)) ?? '') ? sha(block.split('\n').find(l => /meaning|embedding model|semantic/i.test(l))!) : null,
      noticeLine: block.split('\n').filter(l => /match|meaning|embedding/i.test(l) && l.length < 400 && !/^- /.test(l)).slice(0, 4),
      metadataKeys: Object.keys(md).filter(k => /match|meaning|embed|space|semantic/i.test(k)).map(k => [k, md[k]]), blockSha: sha(block), chars: block.length };
  };
  result.startCold = await start('start-cold');

  // 2. Warm the 8B query path (the realm starts on the first foreground request).
  if (!dry) {
    const s = performance.now(); let tries = 0, ok = false;
    while (performance.now() - s < 240_000) {
      tries++;
      try { const v = await eight()?.embedQuery('warm-up probe for the smoke'); if (v) { ok = true; break; } } catch { /* starting */ }
      await Bun.sleep(2000);
    }
    result.warm = { ok, tries, ms: Math.round(performance.now() - s), gpu: await gpu() };
  }
  result.startWarm = await start('start-warm');

  // 3. file_search with known answers; the A2 record's request space.
  const filesTable = readVectorConsumer(db, 'files')?.active_table ?? null;
  const fileRows = db.query<{ id: number; text: string; path: string }, []>(`SELECT f.id, f.chunk_content AS text, m.file_path AS path FROM project_files f
    JOIN project_file_manifest m ON m.id=f.file_id WHERE length(f.chunk_content) BETWEEN 400 AND 3000 ORDER BY f.id`).all().filter(r => has8b(filesTable, r.id));
  result.fileSearch = [];
  for (const [k, row] of picks(fileRows).entries()) {
    const q = phrase(row.text);
    const r = await run(`file-${k}`, 'file_search', { query: q });
    const a2 = db.query<{ p: string }, []>('SELECT payload_json AS p FROM file_search_observations ORDER BY event_seq DESC LIMIT 1').get();
    const regime = a2 ? JSON.parse(a2.p).regime : null;
    // The phrase may occur verbatim in other rows (a quoted passage): any row holding it is a correct answer.
    const holders = db.query<{ path: string }, [string]>(`SELECT DISTINCT m.file_path AS path FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id
      WHERE instr(f.chunk_content, ?) > 0`).all(q).map(h => h.path);
    (result.fileSearch as unknown[]).push({ rowid: row.id, path: row.path, phraseSha: sha(q), words: q.split(' ').length, ms: r.ms,
      picked: findRank(r.text, x => x.file_path === row.path || x.path === row.path),
      anyHolder: { holders: holders.length, ...findRank(r.text, x => holders.includes(String(x.file_path ?? x.path))) },
      request: regime?.request ?? null, read: regime?.projects?.[0]?.read ?? null, regimeKeys: regime ? Object.keys(regime) : null });
  }

  // 4. session_search with known answers.
  const sessionsTable = readVectorConsumer(db, 'sessions')?.active_table ?? null;
  const sessionRows = db.query<{ id: number; text: string; session: string; message: number }, []>(`SELECT e.id, c.content AS text, e.session_id AS session,
    e.message_index AS message FROM session_message_embeddings e JOIN session_content_fts c ON c.rowid=e.id
    WHERE length(c.content) BETWEEN 300 AND 3000 ORDER BY e.id`).all().filter(r => has8b(sessionsTable, r.id));
  result.sessionSearch = [];
  for (const [k, row] of picks(sessionRows).entries()) {
    const q = phrase(row.text);
    const r = await run(`session-${k}`, 'session_search', { query: q });
    (result.sessionSearch as unknown[]).push({ rowid: row.id, session: row.session, message: row.message, phraseSha: sha(q), ms: r.ms,
      ...findRank(r.text, x => x.session_id === row.session && (x.message_index === row.message || x.message_index === undefined)),
      fallback: /meaning_skipped|semantic_unavailable/.test(r.text) ? (r.text.match(/"(meaning_skipped|semantic_unavailable)"\s*:\s*(\{[^}]*\})/)?.[0] ?? 'present') : null });
  }

  // 5. sams_search with known answers: which table state search reads in this build.
  const ACT = "'observation','decision','guide','working_model'";
  const stateRows = db.query<{ id: number; entry_id: string; text: string; type: string; section: string | null; title: string | null }, []>(
    `SELECT id, entry_id, content AS text, type, section, title FROM state_entries WHERE type IN (${ACT}) AND invalid_at IS NULL
     AND epistemic_status <> 'superseded' AND length(content) BETWEEN 400 AND 1900 ORDER BY id`).all().filter(r => eightVector(r.id));
  result.stateSearch = [];
  for (const [k, row] of picks(stateRows).entries()) {
    const q = phrase(row.text);
    const r = await run(`state-${k}`, 'sams_search', { query: q });
    const obs = db.query<{ p: string }, []>('SELECT payload_json AS p FROM search_observations ORDER BY event_seq DESC LIMIT 1').get();
    const payload = obs ? JSON.parse(obs.p) : null;
    (result.stateSearch as unknown[]).push({ entry: row.entry_id, phraseSha: sha(q), ms: r.ms, ...findRank(r.text, x => x.entry_id === row.entry_id || x.id === row.entry_id),
      a2: payload ? { route: payload.route, family: payload.family, targets: payload.targets,
        page: (payload.page ?? []).slice(0, 3).map((p: Record<string, unknown>) => ({ id: p.canonical_id, rank: p.rank, cosine: p.cosine, word_rank: p.word_rank,
          meaning_rank: p.meaning_rank, physical_vector: p.physical_vector })) } : null });
  }
  result.searchObservationTables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%observation%'").all().map(r => r.name);

  // 6. AUDN: a near-duplicate state write reads the 8B family at 0.591.
  if (!dry && stateRows.length) {
    const e = stateRows[Math.floor(stateRows.length / 2)]!;
    const content = `${e.text}\n\n(Restated for the CP-108 switched smoke: the same finding.)`;
    const p8 = eight();
    const v8new = p8 ? await p8.embedDocument(content) : null;
    const vnNew = fg ? await fg.embedDocument(content) : null;
    const v8e = eightVector(e.id), vne = nomicVector(e.id);
    const s = performance.now();
    const outW = await processWritePipeline(db, { type: e.type as never, ...(e.section ? { section: e.section } : {}), content,
      ...(e.title ? { title: `${e.title} (restated)` } : {}) } as never, fg);
    result.audn = { target: e.entry_id, ms: Math.round(performance.now() - s), action: outW.action, similar: outW.similar_entry ?? null,
      arm: outW.similar_entries?.[0]?.arm ?? null, duplicate_check: outW.duplicate_check ?? null,
      independent8B: v8new && v8e ? cosine(new Float32Array(v8new), v8e) : null, independentNomic: vnNew && vne ? cosine(new Float32Array(vnNew), vne) : null };
  }

  // 7. Merge: the coherence check reads the 8B family.
  if (!dry) {
    const bySection = new Map<string, typeof stateRows>();
    for (const r of stateRows) if (r.section) bySection.set(r.section, [...(bySection.get(r.section) ?? []), r]);
    let best: { a: (typeof stateRows)[number]; b: (typeof stateRows)[number]; c: number } | null = null;
    for (const rows of bySection.values()) {
      if (rows.length < 2 || rows.length > 40) continue;
      for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
        const c = cosine(eightVector(rows[i]!.id)!, eightVector(rows[j]!.id)!);
        if (c < 0.98 && (!best || c > best.c)) best = { a: rows[i]!, b: rows[j]!, c };
      }
    }
    if (best) {
      const ids = [best.a.entry_id, best.b.entry_id];
      // Keep this two-source control read-only. The actual call below tests the shipped merge writer.
      const space = activeReadSpace(db, 'state');
      const family = space === 'nomic' ? 'vec_state_entries' : consumerReadTable(db, 'state', space)?.table;
      let vectors = new Map<number, Float32Array>();
      try { if (family) vectors = getEligibleVectors(db, family, [best.a.id, best.b.id]); }
      catch { /* As before, unavailable optional evidence does not stand in for a merge refusal. */ }
      const a = vectors.get(best.a.id), b = vectors.get(best.b.id);
      const similarity = a && b ? Number(cosine(a, b).toFixed(4)) : 1;
      const low = !!(a && b && similarity < (readerCalibration(space)?.mergeCoherence.value ?? 0.70));
      const check = { has_low_coherence: low, low_pair_count: Number(low),
        pair_similarities: a && b ? [{ entry_a: ids[0], entry_b: ids[1], similarity }] : [],
        min_similarity: similarity, avg_similarity: similarity };
      const vna = nomicVector(best.a.id), vnb = nomicVector(best.b.id);
      const r = await run('merge', 'sams_merge', { source_entry_ids: ids, content: `${best.a.text}\n\n${best.b.text}`, title: 'CP-108 smoke merge', type: best.a.type });
      let merged: Record<string, unknown> | null = null; try { merged = JSON.parse(r.text); } catch { merged = null; }
      result.merge = { sources: ids, independent8B: best.c, independentNomic: vna && vnb ? cosine(vna, vnb) : null, coherence: check, ms: r.ms,
        mergedEntry: merged?.entry_id ?? merged?.merged_entry_id ?? null, warning: merged?.warning ?? null, keys: merged ? Object.keys(merged) : null };
    }
  }

  // 8. sams_status and scripts/vector-space.ts status.
  const st = await run('status', 'sams_status', {});
  try { const j = JSON.parse(st.text); const p0 = j.projects?.[0] ?? {}; result.status = { ms: st.ms, vector_provenance: p0.vector_provenance ?? null, embedding_service: p0.embedding_service ?? null }; }
  catch { result.status = { ms: st.ms, parse: 'failed' }; }
  db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  const script = join(import.meta.dir, '..', '..', 'scripts', 'vector-space.ts');
  const p = Bun.spawn(['bun', '--no-env-file', script, '--db', dbPath, 'status'], { stdout: 'pipe', stderr: 'pipe' });
  const [so, se] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  result.vectorSpaceStatus = { exit: await p.exited, stdout: so.split('\n').slice(0, 60), stderr: se.split('\n').slice(0, 10) };
  result.gpuAfter = await gpu();
  result.health = spaceHealth(Q.spaceId);
  db.close();
  emit(out);
  process.exit(0);
}
// ─── rankdiag: where the known-answer file rows sit in each space's meaning lane (smoke diagnosis) ─────────────
if (cmd === 'rankdiag') {
  const dbPath = need('--db'), out = need('--out'), runRoot = need('--run-root'), project = need('--project');
  const modelsRoot = need('--models-root'), receipt = need('--receipt'), nomicModels = need('--nomic-models');
  const rows = need('--rows').split(',').map(Number);
  const { db } = openAsPlugin(dbPath);
  const { config } = fileConfig(project);
  mkdirSync(join(runRoot, 'R'), { recursive: true });
  const pair = createEmbeddingProvider({ embedding_mode: 'gpu', embedding_device: config.embedding_device,
    embedding_broker_enabled: true, embedding_broker_execution_provider: config.embedding_broker_execution_provider,
    embedding_broker_idle_shutdown_ms: config.embedding_broker_idle_shutdown_ms }, { modelsRoot: nomicModels });
  registerSpaceContext([pair.foreground, pair.background], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
    runtimeRoot: join(runRoot, 'R'), idleShutdownMs: 120000 });
  const p8 = providerForSpace(pair.foreground, Q.spaceId).provider!;
  const load = (table: string) => db.query<{ rowid: number; v: Uint8Array }, []>(`SELECT rowid, chunk_embedding AS v FROM ${table}`).all()
    .map(r => ({ id: r.rowid, v: new Float32Array(r.v.buffer.slice(r.v.byteOffset, r.v.byteOffset + r.v.byteLength)) }));
  const spaces = { nomic: { vecs: load('vec_project_files'), embed: (q: string) => pair.foreground.embedQuery(q) },
    q8: { vecs: load('vec_project_files__3fb765ed'), embed: (q: string) => p8.embedQuery(q) } };
  const cos = (a: Float32Array, b: Float32Array) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; x += a[i]! * a[i]!; y += b[i]! * b[i]!; } return d / Math.sqrt(x * y); };
  const phrase = (text: string) => { const w = text.split(/\s+/).filter(Boolean); const at = Math.max(0, Math.floor(w.length / 2) - 6); return w.slice(at, at + 12).join(' '); };
  const outRows: unknown[] = [];
  for (const id of rows) {
    const text = db.query<{ t: string }, [number]>('SELECT chunk_content AS t FROM project_files WHERE id=?').get(id)!.t;
    const q = phrase(text);
    const entry: Record<string, unknown> = { rowid: id };
    for (const [name, s] of Object.entries(spaces)) {
      let qv: Float32Array | null = null;
      for (let i = 0; i < 30 && !qv; i++) { try { qv = await s.embed(q); } catch { qv = null; } if (!qv) await Bun.sleep(2000); }
      if (!qv) { entry[name] = 'no query vector'; continue; }
      const scored = s.vecs.map(r => ({ id: r.id, c: cos(qv!, r.v) })).sort((a, b) => b.c - a.c);
      const at = scored.findIndex(r => r.id === id);
      entry[name] = { rank: at + 1, cosine: Number(scored[at]?.c.toFixed(4)), top1: Number(scored[0]!.c.toFixed(4)), tenth: Number(scored[9]!.c.toFixed(4)), of: scored.length };
    }
    outRows.push(entry);
  }
  result.rows = outRows;
  db.close();
  emit(out);
  process.exit(0);
}
throw new Error(`unknown command ${cmd}`);
