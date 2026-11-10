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
import {
  chunkMessage,
  indexNormalizedSessionMessage,
  insertFtsRow,
  embedPendingChunks,
} from '../../session/session-embeddings.js';
import { removeSpaceFamilyVectors } from '../../embedding/space-families.js';
import { inputFingerprint, QWEN3_8B_SPACE } from '../../embedding/vector-space.js';
import { vectorFamily } from '../../embedding/vector-family.js';
import { nudgeDrains } from '../../write/embedding-route.js';

export const P7_KEY = 'session_v2_index';

export interface IndexProgress {
  version: 1;
  state: 'reconciling' | 'reconciled' | 'unavailable';
  source: string;
  epoch: string;
  after: string;
  sessions: number;
  prior_chunks: number;
  desired_chunks: number;
  reused_8b: number;
  delta_8b: number;
  retired_chunks: number;
  no_readable_text_match: number;
  work_ms: number;
  longest_slice_ms?: number;
  error?: string;
  initial?: {
    prior_chunks: number;
    desired_chunks: number;
    reused_8b: number;
    delta_8b: number;
    retired_chunks: number;
    no_readable_text_match: number;
    work_ms: number;
    held_chunks?: number;
  };
  generation?: string;
  initial_pid_max?: number;
  excluded?: Record<string, string>;
  pending?: string[];
  ignored_candidates?: Record<string, number>;
  absent_session_chunks?: number;
  counter_basis?: string;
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
    const pending = new Set<string>(p.pending ?? []);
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
          pending.add(r.session_id);
        }
    p.pending = [...pending].filter(id => p.excluded[id]);
    return p;
  } catch {
    return null;
  }
}

export function indexStatus(db: Database) {
  const p = indexProgress(db);
  if (!p) return null;
  const { excluded, pending, ...rest } = p,
    reasons: Record<string, number> = {};
  for (const reason of Object.values(excluded ?? {})) reasons[reason] = (reasons[reason] ?? 0) + 1;
  const n = Object.keys(excluded ?? {}).length,
    deferred = pending?.length ?? 0;
  return {
    ...rest,
    coordinate_coverage:
      p.state === 'reconciled' ? (deferred ? 'partial' : n ? 'settled_with_exclusions' : 'complete') : 'unavailable',
    pending_sessions: deferred,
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
  content_hash: string;
  content: string | null;
}

const chunks = (db: Database, id: string) =>
  db
    .query<Chunk, [string]>(
      `SELECT e.id,e.message_index,e.chunk_index,e.role,e.content_hash,f.content
  FROM session_message_embeddings e LEFT JOIN session_content_fts f ON f.rowid=e.id WHERE e.session_id=? ORDER BY e.id`,
    )
    .all(id);

const chunkById = (db: Database, id: number, session: string) =>
  db
    .query<Chunk, [number, string]>(
      `SELECT e.id,e.message_index,e.chunk_index,e.role,e.content_hash,f.content
  FROM session_message_embeddings e LEFT JOIN session_content_fts f ON f.rowid=e.id WHERE e.id=? AND e.session_id=?`,
    )
    .get(id, session);

function remove(db: Database, id: number, vec: boolean) {
  removeSpaceFamilyVectors(db, 'sessions', [id]);
  db.query("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages' AND vec_rowid=?").run(id);
  if (vec) db.query('DELETE FROM vec_session_messages WHERE rowid=?').run(id);
  db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
  db.query('DELETE FROM session_message_embeddings WHERE id=?').run(id);
}

/** Current produced inputs only. Coordinate changes never relabel a space or reset its clock. */
function reusable(
  db: Database,
  row: Chunk,
  maximum = Infinity,
): { qwen: boolean; current8b: boolean; invalid: string[] } {
  const provenance = db
    .query<
      { pid: number; vec_table: string; space_id: string; input_sha256: string; text_preparation: string },
      [number]
    >(
      `
    SELECT p.pid,p.vec_table,p.space_id,p.input_sha256,s.text_preparation FROM vector_provenance p JOIN vector_spaces s USING(space_id)
    JOIN vector_table_spaces a ON a.vec_table=p.vec_table AND a.space_id=p.space_id
    WHERE p.vec_rowid=? AND p.vec_table GLOB 'vec_session_messages__*' AND p.basis='produced'`,
    )
    .all(row.id);
  let qwen = false,
    current8b = false;
  const invalid: string[] = [];
  for (const p of provenance) {
    const family = vectorFamily(p.vec_table);
    if (!family) throw new Error('vector evidence unavailable: unknown family');
    let fingerprint: string, present: boolean;
    try {
      fingerprint = inputFingerprint(row.content!, { textPreparation: p.text_preparation });
      present = !!db.query(`SELECT rowid FROM ${family.storage.table}_rowids WHERE rowid=?`).get(row.id);
    } catch {
      throw new Error('vector evidence unavailable; retained rows were not discarded');
    }
    if (!present || p.input_sha256 !== fingerprint) {
      invalid.push(p.vec_table);
      continue;
    }
    if (p.space_id === QWEN3_8B_SPACE.spaceId) {
      current8b = true;
      if (p.pid <= maximum) qwen = true;
    }
  }
  return { qwen, current8b, invalid };
}

interface Cursor {
  generation: string;
  source?: string;
  signature: string;
  count: number;
  publicCount?: number;
  lastPublicSeq?: number;
  revision: ReturnType<IndexSource['revision']>;
  staged?: boolean;
  prior?: number;
  retired?: number;
  unmatched?: number;
  stats?: {
    prior_chunks: number;
    desired_chunks: number;
    reused_8b: number;
    delta_8b: number;
    retired_chunks: number;
    no_readable_text_match: number;
  };
}

const CURSOR = 'session_v2_cursor:';
class RetrySession extends Error {}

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
    let needsDrain = false;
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
          after: '',
          sessions: 0,
          prior_chunks: 0,
          desired_chunks: 0,
          reused_8b: 0,
          delta_8b: 0,
          retired_chunks: 0,
          no_readable_text_match: 0,
          work_ms: 0,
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
            after: '',
            sessions: 0,
            prior_chunks: 0,
            desired_chunks: 0,
            reused_8b: 0,
            delta_8b: 0,
            retired_chunks: 0,
            no_readable_text_match: 0,
            work_ms: 0,
          };
    progress.generation ??= crypto.randomUUID();
    progress.excluded = { ...progress.excluded };
    progress.pending ??= [];
    progress.counter_basis =
      "prior/desired/reuse/delta cover reconciled sessions; delta is initial deficit, not current queue. held_chunks is retained excluded history. retired_chunks counts committed removals including replacements/retries; no_readable_text_match counts retired rows whose whitespace-flattened text is absent from this session's scoped v2 text, not origin-specific or semantic loss";
    progress.initial_pid_max ??= db
      .query<{ n: number }, []>('SELECT coalesce(max(pid),0) n FROM vector_provenance')
      .get()!.n;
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
    let publicationDirty = false;
    if (full) progress.ignored_candidates = {};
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
    const publish = async (id: string, reason?: string, pending = true) =>
      tx(slice, () => {
        const before = progress.excluded![id];
        if (before === reason && progress.pending!.includes(id) === !!(reason && pending)) return;
        publicationDirty = true;
        if (reason) progress.excluded![id] = reason;
        else delete progress.excluded![id];
        progress.pending = progress.pending!.filter(v => v !== id);
        if (reason && pending) progress.pending.push(id);
        if (before !== reason) progress.epoch = crypto.randomUUID();
        save(db, P7_KEY, progress);
      });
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
          const gone = chunks(db, id);
          if (!gone.length) {
            if (progress.excluded![id]) await publish(id);
            continue;
          }
          const legacy = source.legacyFacts(id);
          if (!nativeEra && (!legacy || !admitSession(db, host, id, ownership, legacy).ok)) {
            await publish(id, 'absence is not established in the producing/imported store', false);
            continue;
          }
          cursor.prior ??= gone.length;
          await publish(id, 'no native-readable session');
          for (let at = 0; at < gone.length; ) {
            await tx(slice, () => {
              if (
                source.facts(id)
                || !db
                  .query('SELECT 1 FROM session_index_directories WHERE session_id=? AND directory_key IS NOT NULL')
                  .get(id)
                || (!nativeEra && !admitSession(db, host, id, ownership, source.legacyFacts(id)).ok)
              )
                throw new Error('native session absence/custody changed');
              do {
                remove(db, gone[at++].id, state.vecAvailable);
                cursor.retired = (cursor.retired ?? 0) + 1;
                progress.absent_session_chunks = (progress.absent_session_chunks ?? 0) + 1;
              } while (at < gone.length && !slice.shouldYield());
              save(db, CURSOR + id, cursor);
              save(db, P7_KEY, progress);
            });
            await slice.maybeYield();
          }
          await tx(slice, () => {
            if (source.facts(id)) throw new Error('native session revived');
            cursor.stats ??= {
              prior_chunks: cursor.prior!,
              desired_chunks: 0,
              reused_8b: 0,
              delta_8b: 0,
              retired_chunks: cursor.retired ?? 0,
              no_readable_text_match: 0,
            };
            cursor.count = 0;
            save(db, CURSOR + id, cursor);
          });
          await publish(id);
          continue;
        }
        const signature = source.signature(session.id);
        const positionsKnown = typeof cursor.publicCount === 'number' && typeof cursor.lastPublicSeq === 'number';
        if (positionsKnown && cursor.signature === signature && cursor.count === count(id) && !progress.excluded![id]) {
          await slice.maybeYield();
          continue;
        }
        const initialAdmission = admitSession(db, host, session.id, ownership, source.facts(session.id));
        if (!initialAdmission.ok) {
          const reason = initialAdmission.detail ?? initialAdmission.reason;
          if (!count(id)) {
            if (full) progress.ignored_candidates![reason] = (progress.ignored_candidates![reason] ?? 0) + 1;
            if (progress.excluded![id]) await publish(id);
            continue;
          }
          await publish(
            id,
            reason,
            initialAdmission.reason === 'no_source' || initialAdmission.detail === 'evidence_unavailable',
          );
          continue;
        }
        const admitted = () => {
          const admission = admitSession(db, host, session.id, ownership, source.facts(session.id));
          if (!admission.ok) throw new Error('native session lost custody');
          return admission;
        };
        const revision = source.revision(id);
        const checked = () => {
          const admission = admitted(),
            now = source.revision(id);
          if (
            now.life !== revision.life
            || now.removed > revision.event
            || now.event < revision.event
            || source.shifted(id, revision.event)
          )
            throw new RetrySession('native projection reset; retry');
          return admission;
        };
        const messages: IndexMessage[] = [];
        const delta =
          positionsKnown
          && !!cursor.signature
          && cursor.count === count(id)
          && !cursor.staged
          && !progress.excluded![id]
          && revision.life === cursor.revision.life
          && revision.removed <= cursor.revision.event
          && revision.event >= cursor.revision.event
          && !source.shifted(id, cursor.revision.event);
        let publicCount = delta ? cursor.publicCount! : 0,
          lastPublicSeq = delta ? cursor.lastPublicSeq! : -1;
        if (delta)
          for (const seq of source.updated(id, cursor.revision.event, lastPublicSeq)) {
            const position = source.position(id, seq, lastPublicSeq, publicCount),
              row = source.page(id, seq - 1, position, 1, seq)[0];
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
        checked();
        if (delta) {
          for (const m of messages) {
            if (m.role === 'assistant' && !m.completed) continue;
            await tx(slice, () => {
              const admission = checked(),
                fresh = source.page(id, m.seq - 1, m.position, 1, m.seq)[0];
              if (
                !fresh
                || fresh.id !== m.id
                || fresh.role !== m.role
                || fresh.text !== m.text
                || (fresh.role === 'assistant' && !fresh.completed)
              )
                throw new RetrySession('native message changed; retry');
              if (!m.text)
                for (const r of db
                  .query<{ id: number }, [string, number]>(
                    'SELECT id FROM session_message_embeddings WHERE session_id=? AND message_index=?',
                  )
                  .all(id, m.position))
                  remove(db, r.id, state.vecAvailable);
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
                custody: { admit: () => admission, sourceKey },
              });
              needsDrain ||= out.changed || out.embeddedQueued;
              cursor.count = count(id);
              cursor.publicCount = publicCount;
              cursor.lastPublicSeq = lastPublicSeq;
              save(db, CURSOR + id, cursor);
            });
            options.onSlice?.();
            await slice.maybeYield();
          }
          cursor.signature = signature;
          cursor.revision = revision;
          cursor.count = count(id);
          cursor.publicCount = publicCount;
          cursor.lastPublicSeq = lastPublicSeq;
          await tx(slice, () => {
            admitted();
            save(db, CURSOR + id, cursor);
          });
          continue;
        }
        const old = chunks(db, session.id),
          desired = messages.flatMap(m =>
            chunkMessage(m.text).map((text, i) => ({ position: m.position, i, role: m.role, text })),
          );
        const evidence = new Map(old.map(r => [r.id, reusable(db, r, progress.initial_pid_max)]));
        const byPosition = new Map(old.map(r => [`${r.message_index}:${r.chunk_index}`, r]));
        const stable = new Set(
          desired.flatMap(d => {
            const r = byPosition.get(`${d.position}:${d.i}`);
            return r?.role === d.role && r.content === d.text ? [r.id] : [];
          }),
        );
        const moving = old.filter(r => !stable.has(r.id)),
          exact = old.length === desired.length && stable.size === old.length;
        let reuse8 = old.filter(r => stable.has(r.id) && evidence.get(r.id)!.qwen).length,
          new8 = stable.size - reuse8;
        cursor.prior ??= old.length;
        if (!exact) {
          // Correct rows remain in place. Only a genuine move/removal earns private coordinates and exclusion.
          if (moving.length) {
            await publish(id, 'coordinate reconciliation in progress');
            cursor.staged = true;
            await tx(slice, () => {
              checked();
              save(db, CURSOR + id, cursor);
            });
          }
          for (let at = 0; at < moving.length; ) {
            await tx(slice, () => {
              checked();
              do {
                const r = moving[at++];
                db.query('UPDATE session_message_embeddings SET message_index=? WHERE id=?').run(-r.id, r.id);
              } while (at < moving.length && !slice.shouldYield());
            });
            await slice.maybeYield();
          }
          const pool = new Map<string, Chunk[]>();
          for (const r of moving)
            if (r.content !== null) {
              const key = JSON.stringify([r.role, r.content]);
              const group = pool.get(key) ?? [];
              group.push(r);
              pool.set(key, group);
            }
          for (const group of pool.values())
            group.sort(
              (a, b) =>
                Number(evidence.get(b.id)!.current8b) - Number(evidence.get(a.id)!.current8b)
                || evidence.get(a.id)!.invalid.length - evidence.get(b.id)!.invalid.length
                || a.id - b.id,
            );
          const retained = new Set(stable);
          for (const m of messages) {
            const texts = chunkMessage(m.text);
            if (texts.every((_, i) => stable.has(byPosition.get(`${m.position}:${i}`)?.id ?? -1))) continue;
            await tx(slice, () => {
              const admission = checked();
              const freshMessage = source.page(id, m.seq - 1, m.position, 1, m.seq)[0];
              if (
                !freshMessage
                || freshMessage.id !== m.id
                || freshMessage.text !== m.text
                || freshMessage.role !== m.role
              )
                throw new RetrySession('native message changed during repair; retry');
              // Normalize the WHOLE message once: chunkMessage is not idempotent on its overlap output.
              // A private position avoids the legacy partial-message INSERT OR IGNORE rule;
              // no fresh private row escapes THIS transaction.
              const temporary = db
                .query<{ n: number }, []>('SELECT -coalesce(max(id),0)-1 n FROM session_message_embeddings')
                .get()!.n;
              const out = indexNormalizedSessionMessage({
                samsDb: db,
                sessionId: session.id,
                messageIndex: temporary,
                role: m.role,
                fullText: m.text,
                embeddingProvider: state.backgroundEmbeddingProvider,
                vecAvailable: state.vecAvailable,
                mode: 'insert-ignore',
                manageTransaction: false,
                custody: { admit: () => admission, sourceKey },
              });
              if (out.rowIds.length !== texts.length) throw new Error('normalized message sink changed shape');
              for (const freshId of out.rowIds) {
                const fresh = chunkById(db, freshId, session.id)!,
                  i = fresh.chunk_index;
                if (stable.has(byPosition.get(`${m.position}:${i}`)?.id ?? -1)) {
                  remove(db, fresh.id, state.vecAvailable);
                  continue;
                }
                const candidates = pool.get(JSON.stringify([fresh.role, fresh.content])) ?? [];
                let prior: Chunk | undefined,
                  reuse: ReturnType<typeof reusable> = { qwen: false, current8b: false, invalid: [] };
                while (candidates.length) {
                  const r = candidates.shift()!;
                  const actual = chunkById(db, r.id, session.id);
                  if (!actual || actual.content !== r.content || actual.content_hash !== fresh.content_hash) continue;
                  prior = r;
                  reuse = reusable(db, actual, progress.initial_pid_max);
                  break;
                }
                if (!prior) {
                  db.query('UPDATE session_message_embeddings SET message_index=?,chunk_index=? WHERE id=?').run(
                    m.position,
                    i,
                    fresh.id,
                  );
                  insertFtsRow(db, fresh.id, session.id, m.position, i, fresh.content!);
                  new8++;
                  continue;
                }
                remove(db, fresh.id, state.vecAvailable);
                db.query('UPDATE session_message_embeddings SET message_index=?,chunk_index=? WHERE id=?').run(
                  m.position,
                  i,
                  prior.id,
                );
                insertFtsRow(db, prior.id, session.id, m.position, i, prior.content!);
                for (const table of reuse.invalid) {
                  db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(table, prior.id);
                  if (state.vecAvailable) vectorFamily(table)!.deleteVector(db, prior.id);
                }
                retained.add(prior.id);
                if (reuse.qwen) reuse8++;
                else new8++;
              }
            });
            options.onSlice?.();
            await slice.maybeYield();
          }
          const retired = old.filter(r => !retained.has(r.id));
          const readable = messages
            .map(m => m.text)
            .join('\n')
            .replace(/\s+/g, ' ');
          for (let at = 0; at < retired.length; ) {
            await tx(slice, () => {
              checked();
              do {
                const r = retired[at++];
                remove(db, r.id, state.vecAvailable);
                progress.retired_chunks++;
                cursor.retired = (cursor.retired ?? 0) + 1;
                if (!r.content || !readable.includes(r.content.replace(/\s+/g, ' ')))
                  cursor.unmatched = (cursor.unmatched ?? 0) + 1;
              } while (at < retired.length && !slice.shouldYield());
              save(db, CURSOR + id, cursor);
            });
            await slice.maybeYield();
          }
        }
        await tx(slice, () => {
          const admission = checked();
          const first = old.find(r => stable.has(r.id));
          if (first && (admission.certify || admission.retag))
            insertFtsRow(db, first.id, id, first.message_index, first.chunk_index, first.content!);
          for (const r of old)
            if (stable.has(r.id))
              for (const table of evidence.get(r.id)!.invalid) {
                db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(table, r.id);
                if (state.vecAvailable) vectorFamily(table)!.deleteVector(db, r.id);
              }
          if (desired.length) recordCustody(db, session.id, admission, sourceKey);
          cursor.signature = signature;
          cursor.count = count(id);
          cursor.revision = revision;
          cursor.publicCount = publicCount;
          cursor.lastPublicSeq = lastPublicSeq;
          delete cursor.staged;
          cursor.stats ??= {
            prior_chunks: cursor.prior!,
            desired_chunks: desired.length,
            reused_8b: reuse8,
            delta_8b: new8,
            retired_chunks: cursor.retired ?? 0,
            no_readable_text_match: cursor.unmatched ?? 0,
          };
          save(db, CURSOR + id, cursor);
        });
        await publish(id);
        needsDrain ||= new8 > 0;
        if (source.signature(id) !== signature) dirty.add(id);
        await slice.maybeYield();
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof RetrySession) {
          dirty.add(id);
          if (cursor.staged || progress.excluded![id]) await publish(id, String(error));
          await slice.backoff(25);
        } else await publish(id, String(error));
      }
    }
    const stats = slice.finish();
    progress.work_ms += stats.workMs;
    progress.longest_slice_ms = Math.max(progress.longest_slice_ms ?? 0, stats.longestSliceMs);
    if (full || !initiallyReady || publicationDirty || needsDrain)
      await tx(slice, () => {
        progress.after = '';
        delete progress.error;
        if (!progress.initial && !progress.pending!.length) {
          const total = {
            prior_chunks: 0,
            desired_chunks: 0,
            reused_8b: 0,
            delta_8b: 0,
            retired_chunks: 0,
            no_readable_text_match: 0,
            work_ms: progress.work_ms,
            held_chunks: db
              .query<{ n: number }, [string]>(
                'SELECT count(*) n FROM session_message_embeddings WHERE session_id IN (SELECT value FROM json_each(?))',
              )
              .get(JSON.stringify(Object.keys(progress.excluded!)))!.n,
          };
          for (const r of db
            .query<{ value: string }, []>("SELECT value FROM project_meta WHERE key GLOB 'session_v2_cursor:*'")
            .all()) {
            const c = JSON.parse(r.value) as Cursor;
            if (c.generation === progress.generation && c.stats)
              for (const k of Object.keys(c.stats) as (keyof typeof c.stats)[]) total[k] += c.stats[k];
          }
          progress.initial = total;
          Object.assign(progress, total);
        }
        progress.state = progress.initial ? 'reconciled' : 'reconciling';
        save(db, P7_KEY, progress);
      });
    if (needsDrain) nudgeDrains(db);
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
      if (!activation.admitting || !state.backgroundEmbeddingProvider || !state.vecAvailable) return 0;
      const lease = tryAcquireSingleFlight('session-index-run', state.dbPath, activation.owner, 'pending_only');
      if (!lease) return 0;
      try {
        return await activation.run('session-index-pending', async () => {
          if (!activation.admitting) return 0;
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
            return await embedPendingChunks(db, state.backgroundEmbeddingProvider!, ids.length, slicer(), {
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
              after: '',
              sessions: 0,
              prior_chunks: 0,
              desired_chunks: 0,
              reused_8b: 0,
              delta_8b: 0,
              retired_chunks: 0,
              no_readable_text_match: 0,
              work_ms: 0,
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
