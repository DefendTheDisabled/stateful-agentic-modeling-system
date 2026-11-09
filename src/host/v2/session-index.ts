/** P7: activation-owned native catch-up and one-time imported-coordinate reconciliation. */
import type { Database } from 'bun:sqlite';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { Activation } from './activation.js';
import type { SessionIndexRunner } from '../../session/session-index-run.js';
import { IndexSource, type IndexMessage } from './session-index-source.js';
import { SessionOwnership, admitSession, bindSessionSource, recordCustody } from '../../session/session-directory.js';
import { federationTenureExpected } from '../../plugin/federation-selection.js';
import { createSliceController, createBusyBackoff, type SliceController } from '../../session/background-slice.js';
import { tryBeginImmediate } from '../../core/short-busy.js';
import { tryAcquireSingleFlight, onSingleFlightRelease } from '../../core/single-flight-registry.js';
import { chunkMessage, indexNormalizedSessionMessage, insertFtsRow, embedPendingChunks } from '../../session/session-embeddings.js';
import { removeSpaceFamilyVectors } from '../../embedding/space-families.js';
import { inputFingerprint, QWEN3_8B_SPACE } from '../../embedding/vector-space.js';
import { vectorFamily } from '../../embedding/vector-family.js';
import { nudgeDrains } from '../../write/embedding-route.js';

export const P7_KEY = 'session_v2_index';
export interface IndexProgress {
  version: 1; state: 'reconciling' | 'reconciled' | 'unavailable'; source: string; epoch: string; after: string; sessions: number;
  prior_chunks: number; desired_chunks: number; reused_8b: number; delta_8b: number; retired_chunks: number;
  no_readable_text_match: number; work_ms: number; longest_slice_ms?: number; error?: string;
  initial?: { prior_chunks: number; desired_chunks: number; reused_8b: number; delta_8b: number; retired_chunks: number; no_readable_text_match: number; work_ms: number };
}
export function indexProgress(db: Database): IndexProgress | null {
  try {
    const p = JSON.parse(db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(P7_KEY)?.value ?? 'null');
    return p?.version === 1 && ['reconciling','reconciled','unavailable'].includes(p.state)
      && typeof p.source === 'string' && typeof p.epoch === 'string' ? p : null;
  } catch { return null; }
}
const save = (db: Database, key: string, value: unknown) => db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`).run(key, JSON.stringify(value));
interface Chunk { id: number; message_index: number; chunk_index: number; role: string; content_hash: string; content: string | null }
const chunks = (db: Database, id: string) => db.query<Chunk, [string]>(`SELECT e.id,e.message_index,e.chunk_index,e.role,e.content_hash,f.content
  FROM session_message_embeddings e LEFT JOIN session_content_fts f ON f.rowid=e.id WHERE e.session_id=? ORDER BY e.id`).all(id);
function remove(db: Database, id: number, vec: boolean) {
  removeSpaceFamilyVectors(db, 'sessions', [id]);
  db.query("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages' AND vec_rowid=?").run(id);
  if (vec) db.query('DELETE FROM vec_session_messages WHERE rowid=?').run(id);
  db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
  db.query('DELETE FROM session_message_embeddings WHERE id=?').run(id);
}
/** Current produced inputs only. Coordinate changes never relabel a space or reset its clock. */
function reusable(db: Database, row: Chunk): { safe: boolean; qwen: boolean } {
  const provenance = db.query<{ vec_table: string; space_id: string; input_sha256: string; text_preparation: string }, [number]>(`
    SELECT p.vec_table,p.space_id,p.input_sha256,s.text_preparation FROM vector_provenance p JOIN vector_spaces s USING(space_id)
    JOIN vector_table_spaces a ON a.vec_table=p.vec_table AND a.space_id=p.space_id
    WHERE p.vec_rowid=? AND p.vec_table GLOB 'vec_session_messages*' AND p.basis='produced'`).all(row.id);
  let qwen = false;
  for (const p of provenance) {
    try { if (p.input_sha256 !== inputFingerprint(row.content!, { textPreparation: p.text_preparation })) return { safe: false, qwen: false }; }
    catch { return { safe: false, qwen: false }; }
    const family=vectorFamily(p.vec_table);
    try { if (!family || !db.query(`SELECT rowid FROM ${family.storage.table} WHERE rowid=?`).get(row.id)) return {safe:false,qwen:false}; }
    catch { return {safe:false,qwen:false}; }
    if (p.space_id === QWEN3_8B_SPACE.spaceId) qwen = true;
  }
  return { safe: true, qwen };
}
export function createSessionIndexer(state: SAMSPluginState, activation: Activation, getDatabase: () => Database,
  options: { slice?: Parameters<typeof createSliceController>[0]; onSlice?: () => void } = {}): SessionIndexRunner {
  const db = state.db!, signal = activation.abort.signal;
  let running: Promise<void> | null = null, requests = 0, served = 0, wake: ReturnType<typeof setTimeout> | undefined;
  const verified = new Map<string, { signature: string; count: number }>();
  const slicer = () => createSliceController({ ...options.slice, signal });
  const count = (id: string) => db.query<{ n: number }, [string]>('SELECT count(*) n FROM session_message_embeddings WHERE session_id=?').get(id)!.n;
  const tx = async (slice: SliceController, work: () => void) => {
    slice.throwIfAborted();
    const backoff = createBusyBackoff(slice);
    while (!tryBeginImmediate(db)) if (!(await backoff.wait())) throw new Error('native session index deferred: write lock busy');
    try { slice.throwIfAborted(); work(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  async function run() {
    const slice = slicer(); await slice.yield(); slice.throwIfAborted();
    const host = getDatabase(), source = new IndexSource(host), sourceKey = bindSessionSource(host, host.filename);
    if (!sourceKey) throw new Error('native session store address unavailable');
    const ownership = new SessionOwnership({ projectPath: state.projectPath, sourceKey,
      projectUuid: () => db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get()?.value ?? null,
      federation: () => state.federationReadDb ?? state.federationDb, tenureExpected: () => federationTenureExpected(state.federation) });
    state.sessionOwnership = ownership;
    ownership.refresh();
    if (ownership.evidence().federation === 'error') throw new Error('session tenure evidence unavailable');
    const previous = indexProgress(db);
    const progress: IndexProgress = previous?.source === sourceKey && previous.state !== 'reconciled' ? { ...previous } : {
      version: 1, state: 'reconciling', source: sourceKey, epoch: previous?.source===sourceKey?previous.epoch:crypto.randomUUID(), after: '', sessions: 0, prior_chunks: 0, desired_chunks: 0,
      reused_8b: 0, delta_8b: 0, retired_chunks: 0, no_readable_text_match: 0, work_ms: 0, ...(previous?.initial?{initial:previous.initial}:{}) };
    const initiallyReady = previous?.source === sourceKey && previous.state === 'reconciled';
    if (!initiallyReady) await tx(slice, () => { progress.state='reconciling'; save(db, P7_KEY, progress); });
    slice.throwIfAborted();
    const own = db.query<{ session_id: string }, []>('SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL').all().map(r => r.session_id);
    let after = initiallyReady ? '' : progress.after;
    do {
      slice.throwIfAborted(); const sessions = source.sessions(after, ownership, own);
      if (!sessions.length) break;
      for (const session of sessions) {
        slice.throwIfAborted();
        const signature = source.signature(session.id), cached = verified.get(session.id);
        if (cached?.signature === signature && cached.count === count(session.id)) { after = session.id; continue; }
        const initialAdmission=admitSession(db,host,session.id,ownership,source.facts(session.id));
        if (!initialAdmission.ok) {
          if (initialAdmission.reason === 'contradictory' || initialAdmission.detail === 'evidence_unavailable') throw new Error('native session custody unavailable or contradictory');
          after = session.id; continue;
        }
        const checked=()=>{ const admission=admitSession(db,host,session.id,ownership,source.facts(session.id));
          if(!admission.ok || source.signature(session.id)!==signature) throw new Error('native session changed or lost custody'); return admission; };
        const messages: IndexMessage[] = [];
        for (let seq = -1, position = 0;;) {
          const page = source.page(session.id, seq, position); if (!page.length) break;
          messages.push(...page); seq = page.at(-1)!.seq; position += page.length;
          await slice.maybeYield(); slice.throwIfAborted();
        }
        if (source.signature(session.id) !== signature) { requests++; after = session.id; continue; }
        const old = chunks(db, session.id), desired = messages.flatMap(m => chunkMessage(m.text).map((text, i) => ({ position: m.position, i, role: m.role, text })));
        const byPosition=new Map(old.map(r=>[`${r.message_index}:${r.chunk_index}`,r]));
        const exact = old.length === desired.length && desired.every(d => { const r=byPosition.get(`${d.position}:${d.i}`); return r?.role === d.role && r.content === d.text && reusable(db,r).safe; });
        if (exact) { const reused=old.filter(r=>reusable(db,r).qwen).length; progress.reused_8b+=reused; progress.delta_8b+=desired.length-reused; }
        if (!exact) {
          // All old rows become a private matching pool. Interrupted sessions restart from their text,
          // so a resumed pass preserves rowids even after some coordinates were already rewritten.
          progress.state = 'reconciling'; progress.epoch=crypto.randomUUID();
          await tx(slice, () => { checked(); save(db, P7_KEY, progress); });
          for (let at = 0; at < old.length;) {
            await tx(slice, () => { checked(); do { const r = old[at++]; db.query('UPDATE session_message_embeddings SET message_index=? WHERE id=?').run(-r.id, r.id); }
              while (at < old.length && !slice.shouldYield()); });
            await slice.maybeYield();
          }
          const pool = new Map<string, Chunk[]>();
          for (const r of old) if (r.content !== null) { const key = JSON.stringify([r.role,r.content]); const group = pool.get(key) ?? []; group.push(r); pool.set(key,group); }
          const retained = new Set<number>(); let reuse8 = 0, new8 = 0;
          for (const m of messages) {
            await tx(slice, () => {
              const admission = checked();
              const out = indexNormalizedSessionMessage({ samsDb: db, sessionId: session.id, messageIndex: m.position, role: m.role,
                fullText: m.text, embeddingProvider: state.backgroundEmbeddingProvider, vecAvailable: state.vecAvailable,
                mode: 'insert-ignore', manageTransaction: false, custody: { admit: () => admission, sourceKey } });
              for (const id of out.rowIds) {
                const fresh = db.query<Chunk,[number]>(`SELECT e.id,e.message_index,e.chunk_index,e.role,e.content_hash,f.content FROM session_message_embeddings e
                  JOIN session_content_fts f ON f.rowid=e.id WHERE e.id=?`).get(id)!;
                const candidates = pool.get(JSON.stringify([fresh.role,fresh.content])) ?? [];
                let prior: Chunk | undefined, reuse = { safe: false, qwen: false };
                while (candidates.length) { const r = candidates.pop()!; const p = reusable(db,r); if (p.safe && r.content_hash === fresh.content_hash) { prior=r; reuse=p; break; } }
                if (!prior) { new8++; continue; }
                remove(db, fresh.id, state.vecAvailable);
                db.query('UPDATE session_message_embeddings SET message_index=?,chunk_index=? WHERE id=?').run(m.position,fresh.chunk_index,prior.id);
                insertFtsRow(db,prior.id,session.id,m.position,fresh.chunk_index,prior.content!);
                retained.add(prior.id); if (reuse.qwen) reuse8++; else new8++;
              }
              if (out.rowIds.length) recordCustody(db, session.id, admission, sourceKey);
            });
            options.onSlice?.(); await slice.maybeYield();
          }
          const retired = old.filter(r => !retained.has(r.id));
          const readable = messages.map(m => m.text).join('\n').replace(/\s+/g,' ');
          for (let at = 0; at < retired.length;) {
            await tx(slice, () => { checked(); do { const r=retired[at++]; remove(db,r.id,state.vecAvailable); progress.retired_chunks++;
                if (!r.content || !readable.includes(r.content.replace(/\s+/g,' '))) progress.no_readable_text_match++;
              } while (at < retired.length && !slice.shouldYield()); save(db,P7_KEY,progress); });
            await slice.maybeYield();
          }
          progress.reused_8b += reuse8; progress.delta_8b += new8;
        }
        await tx(slice, () => {
          const admission = checked();
          if (desired.length) recordCustody(db,session.id,admission,sourceKey);
          progress.after = after = session.id; progress.sessions++; progress.prior_chunks += old.length;
          progress.desired_chunks += desired.length;
          save(db,P7_KEY,progress);
        });
        verified.set(session.id,{ signature,count: count(session.id) });
        await slice.maybeYield();
      }
    } while (!signal.aborted);
    // The approved B3 retirement covers this project's certified index, not its unique certificates.
    // A session absent from the imported/native public store has no readable counterpart.
    for (const id of own) { slice.throwIfAborted(); if (!source.facts(id)) {
      const gone=chunks(db,id);
      for (let at=0;at<gone.length;) {
        await tx(slice,()=>{ if(source.facts(id) || !db.query('SELECT 1 FROM session_index_directories WHERE session_id=? AND directory_key IS NOT NULL').get(id))
            throw new Error('native session absence/custody changed');
          progress.state='reconciling'; progress.epoch=crypto.randomUUID(); save(db,P7_KEY,progress);
          do { remove(db,gone[at++].id,state.vecAvailable); progress.retired_chunks++; progress.no_readable_text_match++; }
          while(at<gone.length && !slice.shouldYield()); save(db,P7_KEY,progress); });
        await slice.maybeYield();
      }
    } }
    const stats=slice.finish(); progress.work_ms+=stats.workMs; progress.longest_slice_ms=Math.max(progress.longest_slice_ms??0,stats.longestSliceMs);
    await tx(slice, () => { progress.state=served===requests?'reconciled':'reconciling'; progress.after=''; delete progress.error;
      if (!progress.initial && progress.state==='reconciled') { const {prior_chunks,desired_chunks,reused_8b,delta_8b,retired_chunks,no_readable_text_match,work_ms}=progress;
        progress.initial={prior_chunks,desired_chunks,reused_8b,delta_8b,retired_chunks,no_readable_text_match,work_ms}; } save(db,P7_KEY,progress); });
    nudgeDrains(db);
  }
  const runner: SessionIndexRunner = {
    start() {
      requests++; if (!activation.admitting) return 'skipped_disposed'; if (running) return 'background_running';
      const lease = tryAcquireSingleFlight('session-index-run',state.dbPath,activation.owner,'v2');
      if (!lease) return 'background_running';
      running = activation.run('session-index',async () => {
        try { do { served=requests; await run(); } while (served !== requests && activation.admitting); }
        catch (error) {
          if (!signal.aborted) { const p=indexProgress(db)??{version:1,state:'unavailable',source:'',epoch:crypto.randomUUID(),after:'',sessions:0,
              prior_chunks:0,desired_chunks:0,reused_8b:0,delta_8b:0,retired_chunks:0,no_readable_text_match:0,work_ms:0} as IndexProgress;
            p.state='unavailable'; p.error=String(error); await tx(slicer(),()=>save(db,P7_KEY,p));
            activation.record('session-index-failed',{ owner:activation.owner,error:String(error) }); }
        } finally { running=null; lease.release(); }
      });
      return 'background_started';
    },
    async resumePending() {
      if (!activation.admitting || !state.backgroundEmbeddingProvider || !state.vecAvailable) return 0;
      const lease=tryAcquireSingleFlight('session-index-run',state.dbPath,activation.owner,'pending_only'); if (!lease) return 0;
      try { return await activation.run('session-index-pending',async () => {
        let total=0;
        for (;;) {
          if (!activation.admitting) return total;
          const ids=db.query<{ id:number },[]>(`SELECT id FROM session_message_embeddings WHERE embedding_status='pending'
            AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL) ORDER BY id LIMIT 128`).all().map(r=>r.id);
          if (!ids.length) return total;
          const release=activation.registry.claim(activation.owner,state.dbPath,'session_message_embeddings',ids);
          try { const n=await embedPendingChunks(db,state.backgroundEmbeddingProvider!,ids.length,slicer(),{rowIds:ids,eligible:()=>activation.admitting});
            total+=n; if (!n) return total; }
          finally { release(); }
        }
      }); }
      finally { lease.release(); }
    },
    whenIdle: async () => { if (running) await running; },
  };
  activation.register(onSingleFlightRelease('session-index-run',state.dbPath,() => {
    if (activation.admitting && !running && served !== requests && !wake) wake=activation.schedule('session-index-handoff',1,()=>{ wake=undefined; runner.start('on_demand'); });
  }));
  activation.schedule('session-index-startup',100,()=>{ runner.start('startup'); });
  const revisit=() => { if (!activation.admitting) return; runner.start('on_demand'); activation.schedule('session-index-catchup',60_000,revisit); };
  activation.schedule('session-index-catchup',60_000,revisit);
  return runner;
}
