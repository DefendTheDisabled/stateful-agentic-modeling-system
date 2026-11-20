/** P7: activation-owned native catch-up and one-time imported-coordinate reconciliation. */
import type { Database } from 'bun:sqlite';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { Activation } from './activation.js';
import type { SessionIndexRunner } from '../../session/session-index-run.js';
import { IndexSource, type IndexMessage } from './session-index-source.js';
import { SessionOwnership, admitSession, bindSessionSource, deleteCatalogRow, recordCustody } from '../../session/session-directory.js';
import { federationTenureExpected } from '../../plugin/federation-selection.js';
import { createSliceController, createBusyBackoff, type SliceController } from '../../session/background-slice.js';
import { tryBeginImmediate } from '../../core/short-busy.js';
import { tryAcquireSingleFlight, onSingleFlightRelease } from '../../core/single-flight-registry.js';
import {
  chunkMessage,
  indexNormalizedSessionMessage,
  insertFtsRow,
  deleteSessionIndexRow,
  embedPendingChunks,
  ORPHAN_CLEANUP_TX_MAX_ROWS,
  ORPHAN_CLEANUP_TX_BUDGET_MS,
} from '../../session/session-embeddings.js';
import { nudgeDrains } from '../../write/embedding-route.js';
import { canStoreInto } from '../../embedding/vector-space.js';
import { samsDebug } from '../../core/debug.js';

export const P7_KEY = 'session_v2_index';

export interface IndexProgress {
  version: 1;
  state: 'reconciling' | 'reconciled' | 'unavailable';
  source: string;
  epoch: string;
  retired_chunks: number;
  no_readable_text_match: number;
  absent_session_chunks: number;
  error?: string;
  generation?: string;
  excluded?: Record<string, string>;
}

export function indexProgress(db: Database): IndexProgress | null {
  try {
    const p = JSON.parse(
      db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(P7_KEY)?.value ?? 'null',
    );
    if (
      !(
        p?.version === 1
        && ['reconciling', 'reconciled', 'unavailable'].includes(p.state)
        && typeof p.source === 'string'
        && typeof p.epoch === 'string'
      )
    )
      return null;
    p.excluded = { ...p.excluded };
    // An address is not a generation. This witnesses other-store writers only;
    // same-path fallback needs the runbook reset.
    if (p.state === 'reconciled')
      for (const r of db
        .query<{ session_id: string }, [string]>(
          `SELECT d.session_id FROM session_index_directories d
      WHERE d.directory_key IS NOT NULL AND d.source_key IS NOT ? AND EXISTS(SELECT 1 FROM session_message_embeddings e WHERE e.session_id=d.session_id)`,
        )
        .all(p.source))
        if (!p.excluded[r.session_id]) {
          p.excluded[r.session_id] = 'recorded index source is not this v2 store; reopen to reconcile';
        }
    return p;
  } catch {
    return null;
  }
}

export function indexStatus(db: Database) {
  const p = indexProgress(db);
  if (!p) return null;
  const { excluded, ...rest } = p,
    reasons: Record<string, number> = {};
  for (const reason of Object.values(excluded ?? {})) reasons[reason] = (reasons[reason] ?? 0) + 1;
  const n = Object.keys(excluded ?? {}).length;
  return {
    ...rest,
    coordinate_coverage:
      p.state === 'reconciled' ? (n ? 'withheld_sessions' : 'complete') : 'unavailable',
    withheld_sessions: n,
    withheld_reasons: reasons,
  };
}

const save = (db: Database, key: string, value: unknown) =>
  db
    .query(
      `INSERT INTO project_meta(key,value) VALUES (?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`,
    )
    .run(key, JSON.stringify(value));

interface Chunk {
  id: number;
  message_index: number;
  chunk_index: number;
  role: string;
  content: string | null;
}

const chunks = (db: Database, id: string) =>
  db
    .query<Chunk, [string]>(
      `SELECT e.id,e.message_index,e.chunk_index,e.role,f.content
  FROM session_message_embeddings e LEFT JOIN session_content_fts f ON f.rowid=e.id WHERE e.session_id=? ORDER BY e.id`,
    )
    .all(id);

interface Cursor {
  generation: string;
  source?: string;
  signature: string;
  count: number;
  publicCount?: number;
  lastPublicSeq?: number;
  revision: ReturnType<IndexSource['revision']>;
}

interface IndexPass {
  host: Database;
  source: IndexSource;
  sourceKey: string;
  ownership: SessionOwnership;
  slice: SliceController;
  progress: IndexProgress;
  needsDrain: boolean;
  publicationDirty: boolean;
}

interface SessionPass {
  id: string;
  cursor: Cursor;
  revision: Cursor['revision'];
  signature: string;
  admit: () => Extract<ReturnType<typeof admitSession>, { ok: true }>;
}

interface SessionChanges {
  delta: boolean;
  messages: IndexMessage[];
  publicCount: number;
  lastPublicSeq: number;
}

const CURSOR = 'session_v2_cursor:';

export function createSessionIndexer(
  state: SAMSPluginState,
  activation: Activation,
  getDatabase: () => Database,
  options: { slice?: Parameters<typeof createSliceController>[0]; onSlice?: () => void } = {},
): SessionIndexRunner & { changed(id: string): void } {
  const db = state.db!,
    signal = activation.abort.signal;
  let running: Promise<void> | null = null,
    scan = false,
    wake: ReturnType<typeof setTimeout> | undefined;
  let cleanupOnly = false,
    native: { host: Database; source: IndexSource; key: string; imported: boolean } | undefined;
  const dirty = new Set<string>();
  const slicer = () => createSliceController({ ...options.slice, signal });

  const count = (id: string) =>
    db
      .query<{ n: number }, [string]>('SELECT count(*) n FROM session_message_embeddings WHERE session_id=?')
      .get(id)!.n;

  const tx = async (slice: SliceController, work: () => void) => {
    slice.throwIfAborted();
    const backoff = createBusyBackoff(slice);
    while (!tryBeginImmediate(db))
      if (!(await backoff.wait())) throw new Error('native session index deferred: write lock busy');
    try {
      slice.throwIfAborted();
      work();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  async function run() {
    const slice = slicer();
    await slice.yield();
    slice.throwIfAborted();
    const host = getDatabase();
    if (!native || native.host !== host) {
      const key = bindSessionSource(host, host.filename);
      if (!key) throw new Error('native session store address unavailable');
      native = { host, source: new IndexSource(host), key, imported: false };
    }
    const { source, key: sourceKey } = native;
    if (!native.imported && !source.importReady()) {
      const p =
        indexProgress(db)
        ?? ({
          version: 1,
          source: sourceKey,
          epoch: crypto.randomUUID(),
          retired_chunks: 0,
          no_readable_text_match: 0,
          absent_session_chunks: 0,
        } as IndexProgress);
      await tx(slice, () => {
        p.state = 'unavailable';
        p.epoch = crypto.randomUUID();
        p.error = 'v1 history import is not complete';
        save(db, P7_KEY, p);
      });
      // Only an in-progress import earns this wait; no perpetual whole-home polling loop.
      do {
        await slice.backoff(1000);
      } while (!source.importReady());
    }
    native.imported = true;
    const ownership = new SessionOwnership({
      projectPath: state.projectPath,
      sourceKey,
      projectUuid: () =>
        db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get()?.value ?? null,
      federation: () => state.federationReadDb ?? state.federationDb,
      tenureExpected: () => federationTenureExpected(state.federation),
    });
    state.sessionOwnership = ownership;
    ownership.refresh();
    const previous = indexProgress(db);
    const progress: IndexProgress =
      previous?.source === sourceKey
        ? { ...previous }
        : {
            version: 1,
            state: 'reconciling',
            source: sourceKey,
            epoch: previous?.source === sourceKey ? previous.epoch : crypto.randomUUID(),
            retired_chunks: 0,
            no_readable_text_match: 0,
            absent_session_chunks: 0,
          };
    progress.generation ??= crypto.randomUUID();
    progress.excluded = { ...progress.excluded };
    const initiallyReady = previous?.source === sourceKey && previous.state === 'reconciled';
    if (!initiallyReady)
      await tx(slice, () => {
        progress.state = 'reconciling';
        save(db, P7_KEY, progress);
      });
    slice.throwIfAborted();
    const full = scan || !initiallyReady,
      onlyCleanup = cleanupOnly && initiallyReady;
    scan = false;
    cleanupOnly = false;
    const targets = new Map<string, ReturnType<IndexSource['facts']>>();
    if (full) {
      const own = db
        .query<{ session_id: string }, []>(
          'SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL',
        )
        .all()
        .map(r => r.session_id);
      let after = '';
      if (!onlyCleanup)
        do {
          slice.throwIfAborted();
          const sessions = source.sessions(after, ownership, own);
          if (!sessions.length) break;
          for (const s of sessions) targets.set(s.id, s);
          after = sessions.at(-1)!.id;
          await slice.maybeYield();
        } while (!signal.aborted);
      for (const id of own)
        if (!targets.has(id)) {
          const fact = source.facts(id);
          if (!onlyCleanup || !fact) targets.set(id, fact);
        }
    }
    for (const id of dirty) targets.set(id, source.facts(id));
    dirty.clear();
    const pass: IndexPass = {
      host,
      source,
      sourceKey,
      ownership,
      slice,
      progress,
      needsDrain: false,
      publicationDirty: false,
    };
    for (const [id, session] of targets) {
      let cursor: Cursor;
      try {
        cursor = JSON.parse(
          db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(CURSOR + id)?.value
            ?? 'null',
        );
      } catch {
        cursor = null!;
      }
      const nativeEra =
        previous?.source === sourceKey && cursor?.source === sourceKey && cursor.generation === progress.generation;
      if (cursor?.generation !== progress.generation)
        cursor = {
          generation: progress.generation,
          signature: '',
          count: 0,
          revision: { event: -1, life: '', removed: -1 },
        };
      cursor.source = sourceKey;
      try {
        slice.throwIfAborted();
        if (!session) {
          await retireAbsent(pass, id, cursor, nativeEra);
          continue;
        }
        // Core commits appends and changed-ID stamps above this pre-read watermark.
        const revision = source.revision(id);
        const signature = source.signature(session.id);
        const positionsKnown = typeof cursor.publicCount === 'number' && typeof cursor.lastPublicSeq === 'number';
        if (positionsKnown && cursor.signature === signature && cursor.count === count(id) && !progress.excluded![id]) {
          await slice.maybeYield();
          continue;
        }
        const initialAdmission = admitSession(db, session.id, ownership, source.facts(session.id));
        if (!initialAdmission.ok) {
          const reason = initialAdmission.detail ?? initialAdmission.reason;
          const indexed = count(id);
          if (!indexed) {
            if (progress.excluded![id]) await publish(pass, id);
            continue;
          }
          // CP-094: a move alone does not withdraw an own certificate or its published history.
          // Refuse foreign writes; keep only the old prefix while no old-row change/reset is known.
          if (initialAdmission.reason === 'contradictory' && nativeEra && positionsKnown && cursor.signature
            && cursor.count === indexed && !progress.excluded![id] && revision.life === cursor.revision.life
            && revision.removed <= cursor.revision.event && revision.event >= cursor.revision.event
            && !source.shifted(id, cursor.revision.event, cursor.lastPublicSeq!)
            && source.updated(id, cursor.revision.event, cursor.lastPublicSeq!).length === 0) {
            await slice.maybeYield();
            continue; // Do not advance the cursor over unadmitted foreign content.
          }
          await publish(pass, id, reason);
          continue;
        }
        const work: SessionPass = {
          id,
          cursor,
          revision,
          signature,
          admit: () => {
            const admission = admitSession(db, id, ownership, source.facts(id));
            if (!admission.ok) throw new Error('native session lost custody');
            return admission;
          },
        };
        const changes = await readChanges(pass, work, positionsKnown);
        if (changes.delta) {
          await applyDelta(pass, work, changes);
          await finishSession(pass, work, changes, false);
          continue;
        }
        const repair = await reconcile(pass, work, changes);
        await finishSession(pass, work, changes, repair.certify);
        pass.needsDrain ||= repair.changed;
        await slice.maybeYield();
      } catch (error) {
        if (signal.aborted) throw error;
        // A rolled-back write must not leak its in-memory retirement counts into later publication.
        const committed = indexProgress(db);
        if (!committed) throw error;
        for (const key of ['retired_chunks', 'no_readable_text_match', 'absent_session_chunks'] as const)
          progress[key] = committed[key] ?? 0;
        try {
          await publish(pass, id, String(error));
        } catch {
          // No row move follows a failed exclusion. Final publication retries this desired reason.
        }
      }
    }
    slice.finish();
    if (full || !initiallyReady || pass.publicationDirty)
      await tx(slice, () => {
        delete progress.error;
        progress.state = 'reconciled';
        save(db, P7_KEY, progress);
      });
    if (pass.needsDrain) nudgeDrains(db);
  }

  function exclude(pass: IndexPass, id: string, reason?: string): boolean {
    const { progress } = pass;
    if (progress.excluded![id] === reason) return false;
    pass.publicationDirty = true;
    if (reason) progress.excluded![id] = reason;
    else delete progress.excluded![id];
    progress.epoch = crypto.randomUUID();
    return true;
  }

  async function publish(pass: IndexPass, id: string, reason?: string) {
    if (exclude(pass, id, reason)) await tx(pass.slice, () => save(db, P7_KEY, pass.progress));
  }

  async function retireAbsent(pass: IndexPass, id: string, cursor: Cursor, nativeEra: boolean) {
    const { source, sourceKey, slice, progress } = pass;
    const gone = chunks(db, id);
    if (!gone.length) {
      if (progress.excluded![id]) await publish(pass, id);
      return;
    }
    const producer = db
      .query<{ source_key: string | null }, [string]>(
        'SELECT source_key FROM session_index_directories WHERE session_id=? AND directory_key IS NOT NULL',
      )
      .get(id)?.source_key;
    if (!producer || !nativeEra || producer !== sourceKey) {
      await publish(pass, id, 'absence is not established in the producing/imported store');
      return;
    }
    const absent = () => {
      if (
        source.facts(id)
        || !db.query('SELECT 1 FROM session_index_directories WHERE session_id=? AND source_key=? AND directory_key IS NOT NULL').get(id, producer)
      )
        throw new Error('native session absence/custody changed');
    };
    await publish(pass, id, 'no native-readable session');
    for (let at = 0; at < gone.length; ) {
      await tx(slice, () => {
        absent();
        const started = performance.now();
        let deleted = 0;
        do {
          deleteSessionIndexRow(db, gone[at++].id, state.vecAvailable);
          progress.absent_session_chunks = (progress.absent_session_chunks ?? 0) + 1;
          deleted++;
        } while (at < gone.length && deleted < ORPHAN_CLEANUP_TX_MAX_ROWS
          && performance.now() - started < ORPHAN_CLEANUP_TX_BUDGET_MS && !slice.shouldYield());
        save(db, P7_KEY, progress);
      });
      await slice.yield();
    }
    await tx(slice, () => {
      absent();
      if (!count(id)) {
        deleteCatalogRow(db, id);
        db.query('DELETE FROM project_meta WHERE key=?').run(CURSOR + id);
      }
    });
    await publish(pass, id);
  }

  async function readChanges(pass: IndexPass, work: SessionPass, positionsKnown: boolean): Promise<SessionChanges> {
    const { source, slice, progress } = pass;
    const { id, cursor, revision } = work;
    const messages: IndexMessage[] = [];
    const delta = positionsKnown && !!cursor.signature && cursor.count === count(id) && !progress.excluded![id]
      && revision.life === cursor.revision.life && revision.removed <= cursor.revision.event
      && revision.event >= cursor.revision.event && !source.shifted(id, cursor.revision.event, cursor.lastPublicSeq!);
    let publicCount = delta ? cursor.publicCount! : 0;
    let lastPublicSeq = delta ? cursor.lastPublicSeq! : -1;
    if (delta)
      for (const seq of source.updated(id, cursor.revision.event, lastPublicSeq)) {
        const position = source.position(id, seq, lastPublicSeq, publicCount);
        const row = source.page(id, seq - 1, position, 1, seq)[0];
        if (row) messages.push(row);
        await slice.maybeYield();
      }
    for (let seq = lastPublicSeq; ; ) {
      const page = source.page(id, seq, publicCount);
      if (!page.length) break;
      messages.push(...page);
      seq = lastPublicSeq = page.at(-1)!.seq;
      publicCount += page.length;
      await slice.maybeYield();
      slice.throwIfAborted();
    }
    return { delta, messages, publicCount, lastPublicSeq };
  }

  async function applyDelta(pass: IndexPass, work: SessionPass, changes: SessionChanges) {
    const { sourceKey, slice } = pass;
    const { id, cursor, admit } = work;
    for (const m of changes.messages) {
      if (m.role === 'assistant' && !m.completed) continue;
      await tx(slice, () => {
        if (!m.text) {
          admit();
          for (const row of db.query<{ id: number }, [string, number]>(
            'SELECT id FROM session_message_embeddings WHERE session_id=? AND message_index=?',
          ).all(id, m.position)) deleteSessionIndexRow(db, row.id, state.vecAvailable);
        }
        const out = indexNormalizedSessionMessage({
          samsDb: db,
          sessionId: id,
          messageIndex: m.position,
          role: m.role,
          fullText: m.text,
          embeddingProvider: state.backgroundEmbeddingProvider,
          vecAvailable: state.vecAvailable,
          mode: 'replace-if-changed',
          manageTransaction: false,
          custody: { admit, sourceKey },
        });
        pass.needsDrain ||= out.changed || out.embeddedQueued;
        cursor.count = count(id);
        cursor.publicCount = changes.publicCount;
        cursor.lastPublicSeq = changes.lastPublicSeq;
        save(db, CURSOR + id, cursor);
      });
      options.onSlice?.();
      await slice.maybeYield();
    }
  }

  async function reconcile(pass: IndexPass, work: SessionPass, changes: SessionChanges) {
    const { slice, sourceKey, progress } = pass;
    const { id, cursor, admit } = work;
    const old = chunks(db, id);
    const desired = changes.messages.map(message => ({ message, texts: chunkMessage(message.text) }));
    const byPosition = new Map(old.map(row => [`${row.message_index}:${row.chunk_index}`, row]));
    const rowCounts = new Map<number, number>();
    for (const row of old) rowCounts.set(row.message_index, (rowCounts.get(row.message_index) ?? 0) + 1);
    const stable = new Set<number>();
    for (const { message: m, texts } of desired) {
      if ((rowCounts.get(m.position) ?? 0) !== texts.length) continue;
      if (texts.every((text, i) => {
        const row = byPosition.get(`${m.position}:${i}`);
        return row?.role === m.role && row.content === text;
      }))
        for (let i = 0; i < texts.length; i++) stable.add(byPosition.get(`${m.position}:${i}`)!.id);
    }
    const moving = old.filter(row => !stable.has(row.id));
    const exact = old.length === desired.reduce((n, m) => n + m.texts.length, 0) && stable.size === old.length;
    if (!exact) {
      // Stage only nonstable messages, after withholding their public coordinates.
      if (moving.length) await publish(pass, id, 'coordinate reconciliation in progress');
      for (let at = 0; at < moving.length; ) {
        await tx(slice, () => {
          admit();
          do {
            const row = moving[at++];
            db.query('UPDATE session_message_embeddings SET message_index=? WHERE id=?').run(-row.id, row.id);
          } while (at < moving.length && !slice.shouldYield());
        });
        await slice.maybeYield();
      }
      const pool = new Map<string, Chunk[]>();
      for (const row of moving)
        if (row.content !== null) {
          const key = JSON.stringify([row.role, row.content]);
          const group = pool.get(key) ?? [];
          group.push(row);
          pool.set(key, group);
        }
      const retained = new Set(stable);
      for (const { message: m, texts } of desired) {
        if (texts.every((_, i) => stable.has(byPosition.get(`${m.position}:${i}`)?.id ?? -1))) continue;
        const hits = texts.map(text => pool.get(JSON.stringify([m.role, text]))?.shift());
        await tx(slice, () => {
          let fresh: number[] = [];
          if (hits.every(Boolean)) admit();
          else {
            fresh = indexNormalizedSessionMessage({
              samsDb: db,
              sessionId: id,
              messageIndex: m.position,
              role: m.role,
              fullText: m.text,
              embeddingProvider: state.backgroundEmbeddingProvider,
              vecAvailable: state.vecAvailable,
              mode: 'insert-ignore',
              manageTransaction: false,
              custody: { admit, sourceKey },
            }).rowIds;
            if (fresh.length !== texts.length) throw new Error('normalized message sink changed shape');
          }
          for (const [i, prior] of hits.entries()) {
            if (!prior) continue;
            if (fresh[i]) deleteSessionIndexRow(db, fresh[i], state.vecAvailable);
            db.query('UPDATE session_message_embeddings SET message_index=?,chunk_index=? WHERE id=?').run(
              m.position, i, prior.id,
            );
            insertFtsRow(db, prior.id, id, m.position, i, prior.content!);
            retained.add(prior.id);
          }
        });
        options.onSlice?.();
        await slice.maybeYield();
      }
      const retired = old.filter(row => !retained.has(row.id));
      const readable = changes.messages.map(m => m.text).join('\n').replace(/\s+/g, ' ');
      for (let at = 0; at < retired.length; ) {
        await tx(slice, () => {
          admit();
          const started = performance.now();
          let deleted = 0;
          do {
            const row = retired[at++];
            deleteSessionIndexRow(db, row.id, state.vecAvailable);
            progress.retired_chunks++;
            if (!row.content || !readable.includes(row.content.replace(/\s+/g, ' '))) progress.no_readable_text_match++;
            deleted++;
          } while (at < retired.length && deleted < ORPHAN_CLEANUP_TX_MAX_ROWS
            && performance.now() - started < ORPHAN_CLEANUP_TX_BUDGET_MS && !slice.shouldYield());
          save(db, P7_KEY, progress);
        });
        await slice.yield();
      }
    }
    return { certify: desired.some(m => m.texts.length > 0), changed: !exact };
  }

  async function finishSession(pass: IndexPass, work: SessionPass, changes: SessionChanges, certify: boolean) {
    const { source, sourceKey, slice, progress } = pass;
    const { id, cursor, revision, signature, admit } = work;
    await tx(slice, () => {
      const now = source.revision(id);
      const reset = now.life !== revision.life || now.removed > revision.event
        || now.event < revision.event || source.shifted(id, revision.event, changes.lastPublicSeq);
      if (reset) dirty.add(id);
      else {
        const admission = admit();
        if (certify) {
          recordCustody(db, id, admission, sourceKey);
          // An earlier sink may already have earned custody before a failed pass. Publish full-pass eligibility again.
          db.query(`INSERT INTO vector_coverage_log(vec_table,vec_rowid)
            SELECT 'vec_session_messages',id FROM session_message_embeddings WHERE session_id=?`).run(id);
          pass.needsDrain = true;
        }
      }
      if (exclude(pass, id, reset ? 'native projection reset; retry' : undefined)) save(db, P7_KEY, progress);
      if (!reset) {
        cursor.signature = signature;
        cursor.revision = revision;
        cursor.count = count(id);
        cursor.publicCount = changes.publicCount;
        cursor.lastPublicSeq = changes.lastPublicSeq;
        save(db, CURSOR + id, cursor);
      }
    });
  }

  const runner: SessionIndexRunner & { changed(id: string): void } = {
    changed(id) {
      dirty.add(id);
      kick();
    },

    start(_trigger, options) {
      if (!activation.admitting) return 'skipped_disposed';
      if (options?.pendingOnly) {
        activation.schedule('session-index-pending-request', 0, async () => {
          await runner.resumePending();
        });
        return 'background_started';
      }
      if (!scan) cleanupOnly = !!options?.cleanupOnly;
      else if (!options?.cleanupOnly) cleanupOnly = false;
      scan = true;
      return kick();
    },

    async resumePending() {
      const provider = state.backgroundEmbeddingProvider;
      if (!activation.admitting || !provider || !state.vecAvailable) return 0;
      const lease = tryAcquireSingleFlight('session-index-run', state.dbPath, activation.owner, 'pending_only');
      if (!lease) return 0;
      try {
        return await activation.run('session-index-pending', async () => {
          if (!activation.admitting) return 0;
          // Purged nomic status rows can still be pending but can never feed this legacy drain.
          const admission = canStoreInto(db, 'vec_session_messages', provider.embeddingMode ?? 'gpu');
          if (!admission.allowed) {
            samsDebug.info('session-embeddings', 'Session embedding drain not claimed', { reason: admission.reason });
            return 0;
          }
          const ids = db
            .query<{ id: number }, []>(
              `SELECT id FROM session_message_embeddings WHERE embedding_status='pending'
            AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL) ORDER BY id LIMIT 128`,
            )
            .all()
            .map(r => r.id);
          if (!ids.length) return 0;
          const release = activation.registry.claim(activation.owner, state.dbPath, 'session_message_embeddings', ids);
          try {
            return await embedPendingChunks(db, provider, ids.length, slicer(), {
              rowIds: ids,
              eligible: () => activation.admitting,
            });
          } finally {
            release();
          }
        });
      } finally {
        lease.release();
      }
    },

    whenIdle: async () => {
      if (running) await running;
    },
  };

  function kick(): ReturnType<SessionIndexRunner['start']> {
    if (!activation.admitting) return 'skipped_disposed';
    if (running) return 'background_running';
    const lease = tryAcquireSingleFlight('session-index-run', state.dbPath, activation.owner, 'v2');
    if (!lease) return 'background_running';
    running = activation.run('session-index', async () => {
      try {
        do {
          await run();
        } while ((scan || dirty.size) && activation.admitting);
      } catch (error) {
        // A failed source needs a later real trigger, never a self-handoff spin.
        scan = false;
        dirty.clear();
        if (!signal.aborted) {
          const p =
            indexProgress(db)
            ?? ({
              version: 1,
              state: 'unavailable',
              source: '',
              epoch: crypto.randomUUID(),
              retired_chunks: 0,
              no_readable_text_match: 0,
              absent_session_chunks: 0,
            } as IndexProgress);
          p.state = 'unavailable';
          p.epoch = crypto.randomUUID();
          p.error = String(error);
          try {
            await tx(slicer(), () => save(db, P7_KEY, p));
          } catch {
            /* existing publication remains authoritative */
          }
          activation.record('session-index-failed', { owner: activation.owner, error: String(error) });
        }
      } finally {
        running = null;
        lease.release();
      }
    });
    return 'background_started';
  }

  activation.register(
    onSingleFlightRelease('session-index-run', state.dbPath, () => {
      if (activation.admitting && !running && (scan || dirty.size) && !wake)
        wake = activation.schedule('session-index-handoff', 1, () => {
          wake = undefined;
          kick();
        });
    }),
  );
  return runner;
}
